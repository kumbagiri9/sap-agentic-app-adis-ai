// Enterprise Planning & Intelligence: HTTP routes. Registered by server.ts; every route except /feature answers 404
// while ENTERPRISE_PLANNING_ENABLED is off, so the existing application is unaffected when the flag is not set.
import type express from 'express';
import { listSapSystems, getSapSystem } from '../platform/sapSystems';
import { isPlanningEnabled, hasPermission, getPlanningPolicy, savePlanningPolicy, loadRecord, listRecords, readPlanningAudit, setPlanningAuditSink, saveRecord, planningAudit, LiveRunner, requireSystem, lit, type Permission } from './planningCore';
import { listCompanyCodes, listPlanOptions } from './planningDataService';
import { buildSnapshot, runScenario, validateDrivers } from './planningEngine';
import { proposeAction, decideAction, listActions, getAction, PLANNING_TARGETS } from './planningExecution';
import type { Scenario, Snapshot } from './planningTypes';

type Req = express.Request;
const fail = (m: string, status: number) => Object.assign(new Error(m), { status });

async function identity(req: Req, perm: Permission): Promise<{ role: string; user: string }> {
  const role = String(req.get('x-user-role') || '');
  const { RBAC_PROFILES } = await import('../sapService');
  if (!role || !(role in RBAC_PROFILES)) throw fail('A valid authenticated role (x-user-role) is required.', 403);
  if (!hasPermission(role, perm)) throw fail(`Role "${role}" is not permitted to ${perm === 'model' ? 'run planning models and scenarios' : perm === 'propose' ? 'propose SAP actions' : perm === 'approve' ? 'approve SAP actions or scenarios' : perm === 'policy' ? 'change the planning policy' : 'view planning data'} (planning policy).`, 403);
  const { readSession } = await import('../platform/adminAuth');
  return { role, user: readSession(req)?.user || '' };
}

export function registerPlanningRoutes(app: express.Express, auditSink: (e: Record<string, unknown>) => void) {
  setPlanningAuditSink(auditSink);
  const h = (fn: (req: Req, res: express.Response) => Promise<unknown>) => async (req: Req, res: express.Response) => {
    try { const out = await fn(req, res); if (!res.headersSent) res.json(out); }
    catch (e: any) { if (!res.headersSent) res.status(e?.status || 500).json({ error: String(e?.message || e) }); }
  };

  app.get('/api/planning/feature', (_req, res) => res.json({ enabled: isPlanningEnabled() }));
  app.use('/api/planning', (req, res, next) => (isPlanningEnabled() ? next() : res.status(404).json({ error: 'Enterprise Planning & Intelligence is not enabled (ENTERPRISE_PLANNING_ENABLED).' })));

  app.get('/api/planning/session', h(async req => {
    const id = await identity(req, 'view');
    const perms = (['view', 'model', 'propose', 'approve', 'policy'] as Permission[]).filter(p => hasPermission(id.role, p));
    return {
      ...id, permissions: perms, policy: getPlanningPolicy(),
      systems: listSapSystems().map(s => ({ id: s.id, type: s.type, description: s.description, client: s.client, writeEnabled: s.writeEnabled }))
    };
  }));

  app.get('/api/planning/options', h(async req => {
    await identity(req, 'view');
    const sys = requireSystem(String(req.query.system || ''));
    const run = new LiveRunner(sys);
    const cc = String(req.query.companyCode || '').trim().toUpperCase();
    if (!cc) {
      const r = await listCompanyCodes(run);
      if ('error' in r) throw fail(`Company codes could not be read from ${sys.id}: ${r.error}`, 502);
      return { companyCodes: r.rows.map(x => ({ code: x.BUKRS, name: x.BUTXT, currency: x.WAERS })).sort((a, b) => a.code.localeCompare(b.code)), lineage: run.lineage };
    }
    const o = await listPlanOptions(run, cc);
    let materialTypes: { code: string; text: string }[] = [];
    if (sys.type !== 'ECC') {
      const t = await run.sql('Material types (T134/T134T)', ['T134', 'T134T'], `SELECT A~MTART, B~MTBEZ FROM T134 AS A LEFT OUTER JOIN T134T AS B ON B~MTART = A~MTART AND B~SPRAS = ${lit((sys.language || 'EN').slice(0, 1))} ORDER BY A~MTART`, 1000);
      if (!('error' in t)) materialTypes = t.rows.map(x => ({ code: x.MTART, text: x.MTBEZ }));
    }
    return { ...o, materialTypes, lineage: run.lineage };
  }));

  app.post('/api/planning/snapshot', async (req, res) => {
    let id: { role: string; user: string };
    try { id = await identity(req, 'model'); } catch (e: any) { return res.status(e.status || 403).json({ error: e.message }); }
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    const write = (o: unknown) => { if (!res.writableEnded) res.write(JSON.stringify(o) + '\n'); };
    try {
      const b = req.body || {};
      const snap = await buildSnapshot(String(b.systemId || ''), b, id.role, id.user, (agent, message) => write({ type: 'log', agent, message, at: new Date().toISOString() }));
      write({ type: 'result', snapshot: snap });
    } catch (e: any) {
      planningAudit({ event: 'snapshot_failed', role: id.role, user: id.user, error: String(e?.message || e).slice(0, 400) });
      write({ type: 'error', error: String(e?.message || e) });
    }
    res.end();
  });
  app.get('/api/planning/snapshots', h(async req => { await identity(req, 'view'); return listRecords<Snapshot>('snapshots', 50).map(s => ({ id: s.id, createdAt: s.createdAt, requestedBy: s.requestedBy, context: s.context, findings: s.findings.length, durationMs: s.durationMs })); }));
  app.get('/api/planning/snapshots/:id', h(async req => {
    await identity(req, 'view');
    const s = loadRecord<Snapshot>('snapshots', String(req.params.id));
    if (!s) throw fail('Snapshot not found.', 404);
    return s;
  }));

  app.get('/api/planning/snapshots/:id/report', h(async (req, res) => {
    const id = await identity(req, 'view');
    const s = loadRecord<Snapshot>('snapshots', String(req.params.id));
    if (!s) throw fail('Snapshot not found.', 404);
    const format = String(req.query.format || 'pdf');
    if (!['pdf', 'xlsx', 'docx'].includes(format)) throw fail('format must be pdf, xlsx or docx.', 400);
    const wanted = String(req.query.scenarios || '').split(',').filter(Boolean);
    const scenarios = wanted.map(x => loadRecord<Scenario>('scenarios', x)).filter((x): x is Scenario => !!x && x.snapshotId === s.id);
    const { buildReport } = await import('./planningReport');
    const r = await buildReport(s, scenarios, format as 'pdf' | 'xlsx' | 'docx');
    planningAudit({ event: 'report_exported', snapshot: s.id, format, scenarios: scenarios.map(x => x.id), role: id.role, user: id.user, bytes: r.data.length });
    res.setHeader('Content-Type', r.mime);
    res.setHeader('Content-Disposition', `attachment; filename="${r.filename}"`);
    res.end(r.data);
  }));

  app.post('/api/planning/scenarios', h(async req => {
    const id = await identity(req, 'model');
    const snap = loadRecord<Snapshot>('snapshots', String(req.body?.snapshotId || ''));
    if (!snap) throw fail('Load live planning data first (snapshot not found).', 400);
    return runScenario(snap, String(req.body?.name || ''), validateDrivers(req.body?.drivers), id.role, id.user);
  }));
  app.get('/api/planning/scenarios', h(async req => { await identity(req, 'view'); return listRecords<Scenario>('scenarios', 100); }));
  app.post('/api/planning/scenarios/:id/decide', h(async req => {
    const decision = String(req.body?.decision || '');
    const id = await identity(req, decision === 'submit' ? 'model' : 'approve');
    const sc = loadRecord<Scenario>('scenarios', String(req.params.id));
    if (!sc) throw fail('Scenario not found.', 404);
    const comment = String(req.body?.comment || '').slice(0, 500);
    if (decision === 'submit') { if (sc.status !== 'Draft') throw fail(`Scenario is "${sc.status}".`, 400); sc.status = 'Submitted'; }
    else if (decision === 'approve' || decision === 'reject') {
      if (sc.status !== 'Submitted') throw fail('Only submitted scenarios can be approved or rejected.', 400);
      const by = sc.decisions.find(d => d.decision === 'submit');
      if (getPlanningPolicy().requireSeparateApprover && by && ((id.user && by.user === id.user) || (!id.user && by.role === id.role))) throw fail('Separation of duties: a different approver is required.', 403);
      sc.status = decision === 'approve' ? 'Approved' : 'Rejected';
    } else throw fail('Decision must be submit, approve or reject.', 400);
    sc.decisions.push({ at: new Date().toISOString(), role: id.role, user: id.user, decision, comment });
    saveRecord('scenarios', sc);
    planningAudit({ event: `scenario_${decision}`, scenario: sc.id, role: id.role, user: id.user, comment });
    return sc;
  }));

  app.get('/api/planning/targets', h(async req => { await identity(req, 'view'); return PLANNING_TARGETS.map(t => ({ id: t.id, module: t.module, label: t.label, service: t.service, entitySet: t.entitySet })); }));
  app.post('/api/planning/actions/propose', h(async req => {
    const id = await identity(req, 'propose');
    const b = req.body || {};
    if (b.snapshotId && b.findingId) {
      const snap = loadRecord<Snapshot>('snapshots', String(b.snapshotId));
      const f = snap?.findings.find(x => x.id === b.findingId);
      if (!snap || !f?.action) throw fail('Recommendation not found or not executable.', 404);
      if (f.validation && !f.validation.ok) throw fail(`The recommendation failed business-rule validation: ${f.validation.checks.filter(c => !c.ok).map(c => c.rule).join('; ')}.`, 400);
      return proposeAction(snap.context.systemId, f.action, { snapshotId: snap.id, findingId: f.id }, id.role, id.user);
    }
    const d = b.draft || {};
    const t = PLANNING_TARGETS.find(x => x.id === d.targetId);
    if (!t) throw fail('Select a target object.', 400);
    if (!getSapSystem(String(b.systemId || ''))) throw fail('Select a connected SAP system.', 400);
    const keys = Object.fromEntries(Object.entries(d.keys || {}).map(([k, v]) => [k, String(v)]));
    const changes = Object.fromEntries(Object.entries(d.changes || {}).map(([k, v]) => [k, String(v)]));
    const rationale = String(d.rationale || '').trim();
    if (!rationale) throw fail('Enter the business rationale for the change.', 400);
    return proposeAction(String(b.systemId), { targetId: t.id, service: t.service, entitySet: t.entitySet, label: t.label, keys, changes, rationale }, { scenarioId: b.scenarioId ? String(b.scenarioId) : undefined }, id.role, id.user);
  }));
  app.get('/api/planning/actions', h(async req => { await identity(req, 'view'); return listActions(); }));
  app.get('/api/planning/actions/:id', h(async req => { await identity(req, 'view'); const a = getAction(String(req.params.id)); if (!a) throw fail('Action not found.', 404); return a; }));
  app.post('/api/planning/actions/:id/decide', h(async req => {
    const id = await identity(req, 'approve');
    const decision = req.body?.decision === 'approve' ? 'approve' : req.body?.decision === 'reject' ? 'reject' : null;
    if (!decision) throw fail('Decision must be approve or reject.', 400);
    return decideAction(String(req.params.id), decision, id.role, id.user, String(req.body?.comment || ''));
  }));

  app.get('/api/planning/policy', h(async req => { await identity(req, 'view'); return getPlanningPolicy(); }));
  app.put('/api/planning/policy', h(async req => { const id = await identity(req, 'policy'); return savePlanningPolicy(req.body || {}, id.role, id.user); }));
  app.get('/api/planning/audit', h(async req => { await identity(req, 'view'); return readPlanningAudit(Math.min(Math.max(Number(req.query.limit) || 200, 1), 2000)); }));
}

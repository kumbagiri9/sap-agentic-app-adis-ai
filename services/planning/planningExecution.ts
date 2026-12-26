// Enterprise Planning & Intelligence: planning-to-execution. A recommendation becomes a proposal validated against the
// live $metadata and the live record; after one-click human approval it is written through the released OData API,
// re-read for verification, and every step is audited. Nothing is written without approval.
import { runWithSapSystem } from '../platform/sapContext';
import { getSapSystem } from '../platform/sapSystems';
import { executeReadOnlySelect } from '../hanaDbIntelligenceService';
import { sapApi } from '../sapService';
import { UPDATE_TARGETS, fetchEntityMeta, readLiveRecord, toODataValue, type UpdateTarget, type PropMeta } from '../liveUpdateService';
import { getPlanningPolicy, newId, saveRecord, loadRecord, listRecords, planningAudit } from './planningCore';
import type { ActionDraft, ActionProposal } from './planningTypes';

/** Released S/4HANA entity sets the planning agents may change; the general live-update targets are reused as is. */
export const PLANNING_TARGETS: UpdateTarget[] = [
  { id: 'PRODUCT_SUPPLY_PLANNING', module: 'MM/PP', label: 'Product supply planning (MRP)', service: 'API_PRODUCT_SRV', entitySet: 'A_ProductSupplyPlanning', synonyms: 'safety stock, reorder point, planned delivery time, lot size' },
  ...UPDATE_TARGETS
];

const display = (v: any) => {
  const m = /\/Date\((-?\d+)/.exec(String(v ?? ''));
  return m ? new Date(Number(m[1])).toISOString().slice(0, 10) : v === null || v === undefined ? '' : String(v);
};
const same = (a: string, b: string) => {
  const na = Number(a), nb = Number(b);
  return a.trim() === b.trim() || (a.trim() !== '' && b.trim() !== '' && Number.isFinite(na) && Number.isFinite(nb) && na === nb);
};
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status });

async function writeGate(systemId: string): Promise<{ allowed: boolean; reason: string }> {
  const sys = getSapSystem(systemId);
  if (!sys) return { allowed: false, reason: `SAP system ${systemId} is not configured.` };
  if (sys.type === 'ECC') return { allowed: false, reason: `${sys.id} is an ECC system; planning actions are executed through released S/4HANA OData APIs only.` };
  if (!sys.writeEnabled) return { allowed: false, reason: `Writes are disabled for ${sys.id} in the SAP system configuration.` };
  const t: any = await runWithSapSystem(sys.id, () => executeReadOnlySelect('SELECT MANDT, CCCATEGORY FROM T000', 500));
  if ('error' in t) return { allowed: false, reason: `The client role could not be read from T000: ${t.error}` };
  const own = (t.rows || []).find((r: any) => String(r.MANDT).trim() === sys.client);
  if (!own) return { allowed: false, reason: `Client ${sys.client} was not found in T000, so its role could not be confirmed.` };
  const cat = String(own.CCCATEGORY || '').trim();
  if (cat === 'P' && !getPlanningPolicy().allowProductionClientWrites) return { allowed: false, reason: `Client ${sys.client} is a production client (T000-CCCATEGORY P); the planning policy does not allow writes to production clients.` };
  return { allowed: true, reason: `Client ${sys.client} role ${cat || '(not set)'} (T000); writes enabled for ${sys.id}.` };
}

type Prepared = { target: UpdateTarget; keyPredicate: string; current: Record<string, string>; payload: Record<string, any>; proposed: Record<string, string>; checks: ActionProposal['checks'] };

async function prepare(systemId: string, draft: ActionDraft): Promise<Prepared> {
  const target = PLANNING_TARGETS.find(t => t.id === draft.targetId && t.service === draft.service && t.entitySet === draft.entitySet);
  if (!target) throw bad(`Unknown or unsupported target ${draft.service}/${draft.entitySet}.`);
  const changes = Object.entries(draft.changes || {});
  if (!changes.length) throw bad('The action has no field changes.');
  return runWithSapSystem(systemId, async () => {
    const meta = await fetchEntityMeta(target);
    if ('error' in meta) throw bad(`Live metadata check failed: ${meta.error}.`);
    if (!meta.updatable) throw bad(`${target.label} (${target.entitySet}) is not updatable in this system's live $metadata.`);
    const rec = await readLiveRecord(target, meta, draft.keys || {});
    if ('error' in rec) throw bad(`Live record check failed: ${rec.error}.`);
    const checks: ActionProposal['checks'] = [{ rule: 'Entity set is updatable in live $metadata', ok: true, detail: `${target.service}/${target.entitySet}` }, { rule: 'Target record exists in SAP', ok: true, detail: rec.keyPredicate }];
    const payload: Record<string, any> = {}, proposed: Record<string, string> = {}, current: Record<string, string> = {};
    const policy = getPlanningPolicy();
    for (const [field, raw] of changes) {
      const prop: PropMeta | undefined = meta.props.find(p => p.name === field);
      if (!prop) throw bad(`Field ${field} does not exist on ${target.entitySet}.`);
      if (!prop.updatable) throw bad(`Field ${field} is read-only in the live $metadata.`);
      const v = toODataValue(prop, String(raw));
      if (v.error) throw bad(`${field}: ${v.error}.`);
      payload[field] = v.value;
      proposed[field] = String(raw);
      current[field] = display(rec.record[field]);
      checks.push({ rule: `${field} is updatable (${prop.type})`, ok: true, detail: `${current[field] || '(empty)'} \u2192 ${raw}` });
      if (/Quantity$/.test(field)) {
        const n = Number(raw), c = Number(current[field] || 0);
        checks.push({ rule: `${field} is not negative`, ok: n >= 0, detail: String(n) });
        if (field === 'SafetyStockQuantity' && c > 0) {
          const pct = Math.abs(n - c) / c * 100;
          checks.push({ rule: `Change \u2264 ${policy.maxSafetyStockChangePct}% (policy maxSafetyStockChangePct)`, ok: pct <= policy.maxSafetyStockChangePct, detail: `${pct.toFixed(1)}%` });
        }
      }
      if (same(current[field], proposed[field])) checks.push({ rule: `${field} differs from the current value`, ok: false, detail: 'the record already has this value' });
    }
    return { target, keyPredicate: rec.keyPredicate, current, payload, proposed, checks };
  });
}

export async function proposeAction(systemId: string, draft: ActionDraft, source: ActionProposal['source'], role: string, user: string): Promise<ActionProposal> {
  const sys = getSapSystem(systemId);
  if (!sys) throw bad(`SAP system ${systemId} is not configured.`);
  const [p, gate] = await Promise.all([prepare(sys.id, draft), writeGate(sys.id)]);
  const now = new Date().toISOString();
  const prop: ActionProposal = {
    id: newId('ACT'), createdAt: now, createdBy: { role, user }, source, systemId: sys.id, client: sys.client, draft, keyPredicate: p.keyPredicate,
    current: p.current, proposed: p.proposed, checks: p.checks, writeGate: gate,
    status: 'Pending approval', history: [{ at: now, event: 'proposed', detail: `by ${user || 'unknown user'} (${role}); ${p.checks.filter(c => !c.ok).length} failed check(s); write gate: ${gate.reason}` }]
  };
  saveRecord('actions', prop);
  planningAudit({ event: 'action_proposed', action: prop.id, role, user, system: sys.id, target: `${draft.entitySet}(${p.keyPredicate})`, changes: p.proposed, current: p.current, failedChecks: p.checks.filter(c => !c.ok).map(c => c.rule), writeGate: gate });
  return prop;
}

export const getAction = (id: string) => loadRecord<ActionProposal>('actions', id);
export const listActions = () => listRecords<ActionProposal>('actions', 200);

export async function decideAction(id: string, decision: 'approve' | 'reject', role: string, user: string, comment: string): Promise<ActionProposal> {
  const a = getAction(id);
  if (!a) throw bad('Action not found.', 404);
  if (a.status !== 'Pending approval') throw bad(`The action is already "${a.status}".`);
  const policy = getPlanningPolicy();
  if (policy.requireSeparateApprover) {
    const sameUser = !!user && !!a.createdBy.user && user === a.createdBy.user;
    const sameRoleNoUser = (!user || !a.createdBy.user) && role === a.createdBy.role;
    if (sameUser || sameRoleNoUser) throw bad(`Separation of duties: the proposal was created by ${a.createdBy.user || 'an unnamed user'} (${a.createdBy.role}); a different approver is required.`, 403);
  }
  const now = new Date().toISOString();
  a.decision = { at: now, role, user, decision, comment: String(comment || '').slice(0, 500) };
  if (decision === 'reject') {
    a.status = 'Rejected';
    a.history.push({ at: now, event: 'rejected', detail: `by ${user || 'unknown user'} (${role})${comment ? `: ${comment}` : ''}. Nothing was written to SAP.` });
    saveRecord('actions', a);
    planningAudit({ event: 'action_rejected', action: id, role, user, comment });
    return a;
  }
  const failed = a.checks.filter(c => !c.ok);
  if (failed.length) throw bad(`Business-rule validation failed: ${failed.map(c => c.rule).join('; ')}. The action cannot be approved.`);
  const gate = await writeGate(a.systemId);
  if (!gate.allowed) throw bad(`Execution is not permitted: ${gate.reason}`, 403);

  a.status = 'Executing';
  a.history.push({ at: now, event: 'approved', detail: `by ${user || 'unknown user'} (${role})${comment ? `: ${comment}` : ''}` });
  saveRecord('actions', a);
  planningAudit({ event: 'action_approved', action: id, role, user, comment });

  // Re-read immediately before writing: if SAP changed since the proposal was made, stop instead of overwriting.
  let fresh: Prepared;
  try { fresh = await prepare(a.systemId, a.draft); }
  catch (e: any) { return finish(a, 'Failed', { ok: false, message: `Pre-execution re-validation failed: ${e?.message || e}` }); }
  const drift = Object.keys(a.current).filter(f => !same(a.current[f], fresh.current[f]));
  if (drift.length) return finish(a, 'Conflict', { ok: false, message: `The record changed in SAP after the proposal (${drift.map(f => `${f}: ${a.current[f] || '(empty)'} \u2192 ${fresh.current[f] || '(empty)'}`).join(', ')}). Nothing was written; create a new proposal.` });

  const res: any = await runWithSapSystem(a.systemId, () => sapApi.writeS8HOData(fresh.target.service, fresh.target.entitySet, 'PATCH', fresh.keyPredicate, fresh.payload));
  if (!res?.success) return finish(a, 'Failed', { ok: false, message: `SAP rejected the change: ${res?.error || 'unknown error'}. Nothing was changed.`, sapStatus: res?.status });
  a.execution = { at: new Date().toISOString(), ok: true, message: `PATCH ${fresh.target.service}/${fresh.target.entitySet}(${fresh.keyPredicate}) accepted by SAP (HTTP ${res.status}).`, sapStatus: res.status };

  const after = await runWithSapSystem(a.systemId, async () => {
    const meta = await fetchEntityMeta(fresh.target);
    if ('error' in meta) return { error: meta.error };
    return readLiveRecord(fresh.target, meta, a.draft.keys);
  });
  const readBack: Record<string, string> = {};
  let mismatches: string[] = [];
  if ('error' in after) mismatches = [`read-back failed: ${after.error}`];
  else {
    for (const f of Object.keys(a.proposed)) readBack[f] = display(after.record[f]);
    mismatches = Object.keys(a.proposed).filter(f => !same(readBack[f], a.proposed[f])).map(f => `${f}: expected ${a.proposed[f]}, SAP has ${readBack[f] || '(empty)'}`);
  }
  a.verification = { at: new Date().toISOString(), ok: !mismatches.length, readBack, mismatches };
  return finish(a, mismatches.length ? 'Executed, verification mismatch' : 'Executed and verified', null);
}

function finish(a: ActionProposal, status: ActionProposal['status'], exec: { ok: boolean; message: string; sapStatus?: number } | null): ActionProposal {
  if (exec) a.execution = { at: new Date().toISOString(), ...exec };
  a.status = status;
  a.history.push({ at: new Date().toISOString(), event: status, detail: a.verification ? `read-back: ${JSON.stringify(a.verification.readBack)}${a.verification.mismatches.length ? `; mismatches: ${a.verification.mismatches.join('; ')}` : ''}` : a.execution?.message || '' });
  saveRecord('actions', a);
  planningAudit({ event: 'action_executed', action: a.id, status, execution: a.execution, verification: a.verification });
  return a;
}

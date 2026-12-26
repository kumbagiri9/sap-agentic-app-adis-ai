// Live diagnostic for the Enterprise Planning & Intelligence module (feature flag ENTERPRISE_PLANNING_ENABLED).
// Exercises the real HTTP routes against the running app; never approves a write (proposals are rejected).
// Usage: APP_PORT=3001 node scripts/planning_diagnostic.mjs [SYSTEM] [COMPANY_CODE]
const BASE = `http://localhost:${process.env.APP_PORT || 3000}`;
const SYSTEM = process.argv[2] || 'S8H';
const CC = process.argv[3] || '1710';
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` \u2014 ${detail}` : ''}`); };
const call = async (path, role, init = {}) => {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...(role ? { 'x-user-role': role } : {}), ...(init.headers || {}) } });
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, ct, body: ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
};

const feature = await call('/api/planning/feature');
check('feature flag endpoint', feature.status === 200, JSON.stringify(feature.body));
await (feature.body.enabled ? main() : flagOff());
console.log(`\n${pass} passed, ${fail} failed${feature.body.enabled ? '' : ' (flag off)'}`);
process.exitCode = fail ? 1 : 0;

async function flagOff() {
  const r = await call('/api/planning/session', 'Architect');
  check('routes answer 404 while the flag is off', r.status === 404, `HTTP ${r.status}`);
}

async function main() {
check('missing role is rejected', (await call('/api/planning/session', '')).status === 403);
check('unknown role is rejected', (await call('/api/planning/session', 'Hacker')).status === 403);
const sess = await call('/api/planning/session', 'Architect');
check('session for Architect', sess.status === 200 && sess.body.permissions.includes('approve'), `permissions ${sess.body.permissions?.join(',')}`);
const bu = await call('/api/planning/session', 'Business User');
check('Business User cannot propose/approve (policy)', bu.status === 200 && !bu.body.permissions.includes('propose') && !bu.body.permissions.includes('approve'), bu.body.permissions?.join(','));

const ccs = await call(`/api/planning/options?system=${SYSTEM}`, 'Architect');
check('company codes read live', ccs.status === 200 && ccs.body.companyCodes?.some(c => c.code === CC), `${ccs.body.companyCodes?.length} company codes, lineage ${ccs.body.lineage?.length}`);
const opts = await call(`/api/planning/options?system=${SYSTEM}&companyCode=${CC}`, 'Architect');
check('plan categories / plants / material types read live', opts.status === 200, `${opts.body.categories?.length} categories, ${opts.body.plants?.length} plants, ${opts.body.materialTypes?.length} material types`);
const cat = opts.body.categories?.[0];

const t0 = Date.now();
const snapRes = await fetch(`${BASE}/api/planning/snapshot`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user-role': 'Architect' }, body: JSON.stringify({ systemId: SYSTEM, companyCode: CC, planCategory: cat?.category || '', fiscalYear: cat?.years?.[0], historyMonths: 24, horizonMonths: 6, serviceLevel: 0.95 }) });
const lines = (await snapRes.text()).split('\n').filter(Boolean).map(l => JSON.parse(l));
const snap = lines.find(l => l.type === 'result')?.snapshot;
const logs = lines.filter(l => l.type === 'log');
check('snapshot streamed with agent log', !!snap && logs.length > 5, `${logs.length} log lines, ${((Date.now() - t0) / 1000).toFixed(1)} s${lines.find(l => l.type === 'error') ? ` ERROR ${lines.find(l => l.type === 'error').error}` : ''}`);
if (!snap) return;
const failed = snap.lineage.filter(l => !l.ok);
check('all live reads succeeded', failed.length === 0, `${snap.lineage.length} reads, ${failed.length} failed${failed.length ? `: ${failed.map(f => f.error).join(' | ').slice(0, 300)}` : ''}`);
for (const [id, d] of Object.entries(snap.domains)) console.log(`      ${id.padEnd(14)} ${d.status.padEnd(11)} kpis=${d.kpis.length} series=${d.series.length} tables=${d.tables.length} ${d.message || ''}`);
const allKpis = Object.values(snap.domains).flatMap(d => d.kpis);
check('every KPI carries nature, formula and lineage', allKpis.length > 0 && allKpis.every(k => k.nature && k.formula && Array.isArray(k.lineage)), `${allKpis.length} KPIs`);
check('KPI lineage references resolve to live reads', allKpis.every(k => k.lineage.every(r => snap.lineage.some(l => l.id === r))));
check('open as-of month excluded from forecasting', Object.values(snap.domains).flatMap(d => d.series).every(s => s.points.filter(p => p.partial).length <= 1));
check('forecast points are labelled FORECAST', snap.forecasts.every(f => f.points.every(p => p.nature === 'FORECAST')), `${snap.forecasts.filter(f => f.status === 'ok').length}/${snap.forecasts.length} forecast`);
check('forecasts state method, reliability and basis', snap.forecasts.filter(f => f.status === 'ok').every(f => f.method && f.reliability && f.basis));
check('agent findings state rule and evidence', snap.findings.length > 0 && snap.findings.every(f => f.rule && f.evidence.length), `${snap.findings.length} findings from ${new Set(snap.findings.map(f => f.agent)).size} agents`);

const sup = snap.domains.procurement?.tables?.find(t => t.id === 'proc_overdue_by_supplier')?.rows?.[0]?.supplier;
const bad = await call('/api/planning/scenarios', 'Architect', { method: 'POST', body: JSON.stringify({ snapshotId: snap.id, drivers: { demandChangePct: 10 } }) });
check('scenario validation rejects incomplete drivers', bad.status === 400, bad.body.error);
const sc = await call('/api/planning/scenarios', 'Architect', { method: 'POST', body: JSON.stringify({ snapshotId: snap.id, name: 'Diagnostic scenario', drivers: { demandChangePct: -10, procurementElasticity: 1, rawMaterialPriceChangePct: 8, rawMaterialTypes: opts.body.materialTypes?.some(m => m.code === 'ROH') ? ['ROH'] : [opts.body.materialTypes?.[0]?.code].filter(Boolean), supplierDelay: sup ? { suppliers: [sup], days: 21 } : null, hiringFreeze: { plannedHires: 3, months: 6 } } }) });
check('scenario simulated across departments', sc.status === 200 && new Set(sc.body.impacts?.map(i => i.department)).size >= 3, `${sc.body.impacts?.length} impacts, departments ${[...new Set(sc.body.impacts?.map(i => i.department) || [])].join(', ')}; net ${sc.body.summary?.netIncomeImpact}`);
check('scenario results are SIMULATION with formulas', sc.body.impacts?.every(i => i.nature === 'SIMULATION' && i.formula));
const sub = await call(`/api/planning/scenarios/${sc.body.id}/decide`, 'Architect', { method: 'POST', body: JSON.stringify({ decision: 'submit' }) });
const selfApprove = await call(`/api/planning/scenarios/${sc.body.id}/decide`, 'Architect', { method: 'POST', body: JSON.stringify({ decision: 'approve' }) });
check('scenario submit + separation of duties on approval', sub.status === 200 && selfApprove.status === 403, selfApprove.body.error);
const appr = await call(`/api/planning/scenarios/${sc.body.id}/decide`, 'Administrator', { method: 'POST', body: JSON.stringify({ decision: 'approve', comment: 'diagnostic' }) });
check('scenario approved by a different role', appr.status === 200 && appr.body.status === 'Approved');

const rec = snap.findings.find(f => f.action && f.validation?.ok);
if (rec) {
  check('Business User cannot propose', (await call('/api/planning/actions/propose', 'Business User', { method: 'POST', body: JSON.stringify({ snapshotId: snap.id, findingId: rec.id }) })).status === 403);
  const p = await call('/api/planning/actions/propose', 'Functional Consultant', { method: 'POST', body: JSON.stringify({ snapshotId: snap.id, findingId: rec.id }) });
  check('recommendation validated live and proposed', p.status === 200 && p.body.status === 'Pending approval', `${p.body.draft?.entitySet}(${p.body.keyPredicate}) ${JSON.stringify(p.body.current)} -> ${JSON.stringify(p.body.proposed)}; gate: ${p.body.writeGate?.reason}`);
  const sod = await call(`/api/planning/actions/${p.body.id}/decide`, 'Functional Consultant', { method: 'POST', body: JSON.stringify({ decision: 'approve' }) });
  check('proposer cannot approve (role/permission)', sod.status === 403, sod.body.error);
  const rej = await call(`/api/planning/actions/${p.body.id}/decide`, 'Architect', { method: 'POST', body: JSON.stringify({ decision: 'reject', comment: 'planning diagnostic: no write' }) });
  check('rejection writes nothing to SAP', rej.status === 200 && rej.body.status === 'Rejected' && !rej.body.execution);
} else console.log('INFO  no executable recommendation in this context');
const manual = await call('/api/planning/actions/propose', 'Architect', { method: 'POST', body: JSON.stringify({ systemId: SYSTEM, draft: { targetId: 'PRODUCT_SUPPLY_PLANNING', keys: { Product: '__NO_SUCH_PRODUCT__', Plant: 'XXXX' }, changes: { SafetyStockQuantity: '1' }, rationale: 'diagnostic negative test' } }) });
check('manual proposal for a non-existent record is refused', manual.status === 400, manual.body.error);

for (const f of ['pdf', 'xlsx', 'docx']) {
  const r = await call(`/api/planning/snapshots/${snap.id}/report?format=${f}&scenarios=${sc.body.id}`, 'Business User');
  const magic = r.body?.subarray?.(0, 4).toString('latin1');
  check(`${f.toUpperCase()} report downloads`, r.status === 200 && (f === 'pdf' ? magic === '%PDF' : magic?.startsWith('PK')), `${r.body?.length} bytes, ${r.ct}`);
}
const audit = await call('/api/planning/audit?limit=50', 'Architect');
const events = new Set(audit.body.map(e => e.event));
check('audit trail records the steps', ['snapshot_created', 'scenario_simulated', 'report_exported'].every(e => events.has(e)), [...events].join(', '));
}

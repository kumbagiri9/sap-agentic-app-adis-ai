// End-to-end check of the Copilot welcome dashboard metrics (/api/dashboard/metrics).
// Each metric is re-derived from its own evidence source and compared with what the endpoint reports.
// Usage: APP_PORT=3001 node scripts/dashboard_metrics_diagnostic.mjs            (healthy landscape)
//        APP_PORT=3012 node scripts/dashboard_metrics_diagnostic.mjs --expect-failures   (instance with broken SAP URLs)
import fs from 'fs';
import path from 'path';

const BASE = `http://localhost:${process.env.APP_PORT || 3000}`;
const EXPECT_FAIL = process.argv.includes('--expect-failures');
const results = [];
const check = (metric, ok, detail) => { results.push({ metric, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${metric.padEnd(18)} ${detail}`); };
const get = async (p, h = {}) => { const r = await fetch(`${BASE}${p}`, { headers: h }); return { status: r.status, body: await r.json().catch(() => ({})) }; };

const { status, body: m } = await get('/api/dashboard/metrics');
if (status !== 200) { console.log(`FAIL  endpoint HTTP ${status} ${JSON.stringify(m)}`); process.exitCode = 1; }
else {
  const pctOk = (x) => x.value === null ? x.summary === 'Not Verified' : x.value >= 0 && x.value <= 100;
  const frac = (s) => { const r = s.match(/(\d+)\/(\d+)/); return r ? Math.round(Number(r[1]) / Number(r[2]) * 1000) / 10 : null; };

  // No constants: values are consistent with their own evidence counts and never a bare literal.
  for (const [k, x] of [['System Health', m.systemHealth], ['Live Data Trust', m.liveDataTrust], ['AI Confidence', m.aiConfidence], ['Governance Score', m.governance]]) {
    check(k, pctOk(x) && x.evidence.length > 0 && (x.value === null || frac(x.summary) === x.value), `${x.value === null ? 'Not Verified' : `${x.value}%`} = ${x.summary}; ${x.evidence.length} evidence line(s)`);
  }

  // System Health: recompute from the component probes listed in the evidence.
  const comps = m.systemHealth.evidence.filter(e => /^(OK|DEGRADED|DOWN) /.test(e));
  const okN = comps.filter(e => e.startsWith('OK ')).length;
  check('System Health', comps.length && m.systemHealth.value === Math.round(okN / comps.length * 1000) / 10, `recomputed ${okN}/${comps.length} from component states`);

  // SAP ECC: independent probe of /sap/public/info through the app's ECC proxy.
  const t = Date.now();
  let eccLive = false;
  try { const r = await fetch(`${BASE}/api/sap-ecc-proxy/sap/public/info`, { signal: AbortSignal.timeout(8000) }); eccLive = r.ok && /<RFCSYSID>[^<]+</.test(await r.text()); } catch { eccLive = false; }
  check('SAP ECC', (m.ecc.state === 'ok' || m.ecc.state === 'degraded') === eccLive || m.ecc.state === 'unavailable', `endpoint ${m.ecc.state} (${m.ecc.latencyMs} ms); independent proxy probe ${eccLive ? 'live' : 'not live'} (${Date.now() - t} ms)`);

  // S/4HANA: independent authenticated probe through the existing /api/s8h/ping route.
  const ping = await get('/api/s8h/ping');
  check('S/4HANA', (m.s4.state === 'ok' || m.s4.state === 'degraded') === !!ping.body.success, `endpoint ${m.s4.state} ${m.s4.id} (${m.s4.latencyMs} ms); /api/s8h/ping success=${ping.body.success} HTTP ${ping.body.status}`);

  // Approval Engine: an approval route really answers (an unknown proposal is rejected by the engine, not 404).
  const dec = await fetch(`${BASE}/api/live-update/decide`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proposalId: '__dashboard_diagnostic_no_such_proposal__', decision: 'reject' }) });
  const decBody = await dec.json().catch(() => ({}));
  check('Approval Engine', (m.approvalEngine.state === 'ok') === (dec.status === 200 && decBody.success === false), `endpoint ${m.approvalEngine.state}: ${m.approvalEngine.detail} | live decide route HTTP ${dec.status}: "${String(decBody.message || '').slice(0, 70)}"`);

  // Audit Trail: the decision above is written to the audit file; the newest entry must be recent.
  await new Promise(r => setTimeout(r, 400));
  const dir = path.resolve('logs', 'audit');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort() : [];
  const last = files.length ? fs.readFileSync(path.join(dir, files.at(-1)), 'utf-8').trim().split('\n').at(-1) : '';
  const lastEntry = last ? JSON.parse(last) : null;
  check('Audit Trail', (m.auditTrail.state === 'ok') === (lastEntry?.event === 'live_update_decision' && lastEntry?.proposalId === '__dashboard_diagnostic_no_such_proposal__'), `endpoint ${m.auditTrail.state}; newest audit line: ${lastEntry ? `${lastEntry.event} at ${lastEntry.timestamp}` : 'none'}`);

  // Live Data Trust: recount provenance in the audit files over the same 7-day window.
  const since = new Date(Date.now() - 7 * 86400000).toISOString();
  const kinds = {};
  for (const f of files.filter(f => f.slice(6, 16) >= since.slice(0, 10))) for (const l of fs.readFileSync(path.join(dir, f), 'utf-8').split('\n')) { try { const e = JSON.parse(l); if (e.timestamp >= since && e.status === 'answered' && e.answerKind) kinds[e.answerKind] = (kinds[e.answerKind] || 0) + 1; } catch { /* skip */ } }
  const live = (kinds.live || 0) + (kinds.system || 0), data = live + (kinds.demo || 0);
  const expectTrust = data ? Math.round(live / data * 1000) / 10 : null;
  check('Live Data Trust', m.liveDataTrust.value === expectTrust, `independent recount ${live}/${data} = ${expectTrust ?? 'Not Verified'} (${JSON.stringify(kinds)})`);

  // AI Confidence: the referenced regression run exists and is the newest.
  const regRoot = path.resolve('test-results', 'regression');
  const runs = fs.existsSync(regRoot) ? fs.readdirSync(regRoot).filter(n => fs.existsSync(path.join(regRoot, n, '_summary.txt'))).map(n => ({ n, at: fs.statSync(path.join(regRoot, n, '_summary.txt')).mtimeMs })).sort((a, b) => b.at - a.at) : [];
  check('AI Confidence', runs.length ? m.aiConfidence.evidence[0].includes(`"${runs[0].n}"`) : m.aiConfidence.value === null, runs.length ? `newest run ${runs[0].n}${m.aiConfidence.stale ? ' (flagged stale)' : ''}` : 'no regression run -> Not Verified');

  // Governance Score: TLS check matches the server's actual behaviour (self-signed SAP certificate accepted or not).
  const tlsFail = m.governance.evidence.some(e => e.startsWith('FAIL TLS'));
  check('Governance Score', m.governance.value !== 100 || !tlsFail, `${m.governance.summary}; TLS verification ${tlsFail ? 'disabled (counted as failed control)' : 'active'}`);

  // Last Sync: an actual timestamp, not later than now, and fresh when a live probe succeeded.
  const anyLive = ['ok', 'degraded'].includes(m.ecc.state) || ['ok', 'degraded'].includes(m.s4.state);
  const lsAge = m.lastSync.at ? (Date.now() - Date.parse(m.lastSync.at)) / 1000 : null;
  check('Last Sync', m.lastSync.at === null ? !anyLive : (lsAge >= -1 && (!anyLive || lsAge < 120) && (anyLive || m.lastSync.stale)), `${m.lastSync.at || 'none'} (${m.lastSync.source}), age ${lsAge === null ? '-' : Math.round(lsAge)}s, stale=${m.lastSync.stale}`);

  if (EXPECT_FAIL) {
    check('Failure reflected', m.ecc.state === 'down' && m.s4.state === 'down' && m.systemHealth.value < 100 && m.lastSync.stale, `ECC ${m.ecc.state}, S/4 ${m.s4.state}, health ${m.systemHealth.value}%, last sync stale=${m.lastSync.stale}`);
  }
  const failed = results.filter(r => !r.ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

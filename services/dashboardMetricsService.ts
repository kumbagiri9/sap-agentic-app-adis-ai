// Live status metrics for the Copilot welcome dashboard. Every value is measured from evidence on request
// (live SAP probes, the audit trail, the running router, the latest regression run and the effective settings).
// When evidence is missing the value is null and the reason is returned; nothing is estimated or defaulted.
import fs from 'fs';
import path from 'path';
import type express from 'express';
import { listSapSystems, activeSapSystem, activeEccSystem, sapOrigin, sapClient, sapBasicAuth, type SapSystem } from './platform/sapSystems';
import { runWithSapSystem } from './platform/sapContext';

export type ProbeState = 'ok' | 'degraded' | 'down' | 'unavailable';
export interface Probe { id: string; label: string; state: ProbeState; latencyMs: number | null; checkedAt: string; detail: string }
export interface Metric { value: number | null; status: 'ok' | 'warn' | 'bad' | 'unverified'; summary: string; evidence: string[]; stale?: boolean; asOf?: string }
export interface DashboardMetrics {
  generatedAt: string;
  refreshSeconds: number;
  systemHealth: Metric; liveDataTrust: Metric; aiConfidence: Metric; governance: Metric;
  ecc: Probe; s4: Probe; approvalEngine: Probe; auditTrail: Probe;
  lastSync: { at: string | null; source: string; ageSeconds: number | null; stale: boolean };
}

const num = (k: string, d: number) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
const SLOW_MS = () => num('DASHBOARD_SLOW_MS', 3000);
const PROBE_TIMEOUT_MS = () => num('DASHBOARD_PROBE_TIMEOUT_MS', 8000);
const REFRESH_S = () => num('DASHBOARD_REFRESH_SECONDS', 30);
const TRUST_WINDOW_DAYS = () => num('DASHBOARD_TRUST_WINDOW_DAYS', 7);
const REGRESSION_STALE_DAYS = () => num('DASHBOARD_REGRESSION_STALE_DAYS', 7);
const pct = (a: number, b: number) => Math.round(a / b * 1000) / 10;

// ---------- last successful live synchronization per system and origin (persisted so a restart does not erase it) ----------
const syncFile = () => path.resolve(process.cwd(), 'logs', 'dashboard-last-sync.json');
let syncMap: Record<string, string> | null = null;
const syncKey = (sys: SapSystem) => `${sys.id}@${sys.url || sys.destinationName || ''}|${sys.client}`;
function loadSyncMap(): Record<string, string> {
  if (syncMap) return syncMap;
  try { const raw = JSON.parse(fs.readFileSync(syncFile(), 'utf-8')); syncMap = raw && typeof raw === 'object' && !raw.at ? raw : {}; } catch { syncMap = {}; }
  return syncMap!;
}
function recordSync(sys: SapSystem, at: string) {
  const m = loadSyncMap();
  m[syncKey(sys)] = at;
  // Re-read before writing so several server instances sharing the folder do not erase each other's systems.
  try {
    let disk: Record<string, string> = {};
    try { const raw = JSON.parse(fs.readFileSync(syncFile(), 'utf-8')); if (raw && !raw.at) disk = raw; } catch { /* first write */ }
    fs.mkdirSync(path.dirname(syncFile()), { recursive: true });
    fs.writeFileSync(syncFile(), JSON.stringify({ ...disk, [syncKey(sys)]: at }));
  } catch { /* in-memory value still served */ }
}

// ---------- live SAP probes ----------
async function timed(url: string, init: RequestInit): Promise<{ status: number; ms: number; text: string } | { error: string; ms: number }> {
  const t = Date.now();
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS()) });
    return { status: r.status, ms: Date.now() - t, text: await r.text() };
  } catch (e: any) {
    return { error: String(e?.cause?.code || e?.message || e), ms: Date.now() - t };
  }
}

async function probeS4(sys: SapSystem): Promise<Probe> {
  const checkedAt = new Date().toISOString();
  const label = `S/4HANA ${sys.id} (client ${sys.client})`;
  if (!sys.url && sys.connectivity === 'direct') return { id: sys.id, label, state: 'unavailable', latencyMs: null, checkedAt, detail: 'No URL configured.' };
  return runWithSapSystem(sys.id, async () => {
    const r = await timed(`${sapOrigin()}/sap/opu/odata/IWFND/CATALOGSERVICE;v=2/ServiceCollection?$top=1&$format=json&sap-client=${sapClient()}`, { headers: { Authorization: sapBasicAuth(), Accept: 'application/json' } });
    if ('error' in r) return { id: sys.id, label, state: 'down', latencyMs: r.ms, checkedAt, detail: `Gateway not reachable: ${r.error}` };
    if (r.status !== 200) return { id: sys.id, label, state: 'down', latencyMs: r.ms, checkedAt, detail: `Authenticated OData catalog probe returned HTTP ${r.status}.` };
    recordSync(sys, new Date().toISOString());
    const slow = r.ms > SLOW_MS();
    return { id: sys.id, label, state: slow ? 'degraded' : 'ok', latencyMs: r.ms, checkedAt, detail: `Authenticated OData catalog probe HTTP 200 in ${r.ms} ms${slow ? ` (slower than ${SLOW_MS()} ms)` : ''}.` };
  });
}

async function probeEcc(): Promise<Probe> {
  const checkedAt = new Date().toISOString();
  const sys = activeEccSystem();
  if (!sys?.url) return { id: 'ECC', label: 'SAP ECC', state: 'unavailable', latencyMs: null, checkedAt, detail: 'No ECC system is configured.' };
  const label = `SAP ECC ${sys.id === 'ECC' ? '' : `${sys.id} `}(client ${sys.client})`;
  const r = await timed(`${sys.url.replace(/\/+$/, '')}/sap/public/info`, {});
  if ('error' in r) return { id: sys.id, label, state: 'down', latencyMs: r.ms, checkedAt, detail: `ECC not reachable: ${r.error}` };
  const sid = (r.text.match(/<RFCSYSID>([^<]*)<\/RFCSYSID>/) || [])[1]?.trim();
  if (r.status !== 200 || !sid) return { id: sys.id, label, state: 'down', latencyMs: r.ms, checkedAt, detail: `RFC_SYSTEM_INFO (/sap/public/info) returned HTTP ${r.status}${sid ? '' : ' without a system ID'}.` };
  const rel = (r.text.match(/<RFCSAPRL>([^<]*)<\/RFCSAPRL>/) || [])[1]?.trim() || '';
  const { eccLogonState } = await import('./eccLiveConnector');
  const logon = runWithSapSystem(sys.id, () => eccLogonState());
  if (logon.blocked) return { id: sys.id, label, state: 'degraded', latencyMs: r.ms, checkedAt, detail: `Server ${sid} reachable, but SAP is rejecting the configured logon: ${logon.reason}` };
  recordSync(sys, new Date().toISOString());
  const slow = r.ms > SLOW_MS();
  return { id: sys.id, label, state: slow ? 'degraded' : 'ok', latencyMs: r.ms, checkedAt, detail: `RFC_SYSTEM_INFO from ${sid} (SAP_BASIS ${rel}) in ${r.ms} ms${slow ? ` (slower than ${SLOW_MS()} ms)` : ''}; no logon failure recorded. The dashboard does not log on itself, so it cannot lock the SAP user.` };
}

// ---------- local evidence ----------
function routes(app: express.Express): { method: string; path: string }[] {
  const stack: any[] = (app as any).router?.stack || (app as any)._router?.stack || [];
  return stack.filter(l => l?.route?.path).flatMap(l => Object.keys(l.route.methods || {}).map(m => ({ method: m.toUpperCase(), path: String(l.route.path) })));
}

function auditFiles(auditDir: string): string[] {
  try { return fs.readdirSync(auditDir).filter(f => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort(); } catch { return []; }
}

function auditEntries(auditDir: string, sinceIso: string): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  for (const f of auditFiles(auditDir).filter(f => f.slice(6, 16) >= sinceIso.slice(0, 10))) {
    for (const line of fs.readFileSync(path.join(auditDir, f), 'utf-8').split('\n')) {
      if (!line) continue;
      try { const e = JSON.parse(line); if (String(e.timestamp || '') >= sinceIso) out.push(e); } catch { /* skip malformed line */ }
    }
  }
  return out;
}

function writable(dir: string): boolean {
  try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); return true; } catch { return false; }
}

function regressionEvidence(): Metric {
  const root = path.resolve(process.cwd(), 'test-results', 'regression');
  let runs: { name: string; at: number }[] = [];
  try {
    runs = fs.readdirSync(root).map(name => ({ name, file: path.join(root, name, '_summary.txt') }))
      // Only completed runs count; a run in progress has no DONE line yet.
      .filter(r => fs.existsSync(r.file) && /^DONE /m.test(fs.readFileSync(r.file, 'utf-8').replace(/\u0000/g, '')))
      .map(r => ({ name: r.name, at: fs.statSync(r.file).mtimeMs }));
  } catch { /* no regression folder */ }
  if (!runs.length) return { value: null, status: 'unverified', summary: 'Not Verified', evidence: ['No live regression run found (test-results/regression). Run scripts/run_regression_suites.ps1 to measure answer accuracy.'] };
  const run = runs.sort((a, b) => b.at - a.at)[0];
  const dir = path.join(root, run.name);
  const read = (p: string) => { const b = fs.readFileSync(p); return b[0] === 0xff && b[1] === 0xfe ? b.toString('utf16le') : b.toString('utf8'); };
  const counts: Record<string, number> = {};
  const add = (k: string, n = 1) => { counts[k] = (counts[k] || 0) + n; };
  let suites = 0;
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.txt') && f !== '_summary.txt')) {
    const t = read(path.join(dir, f));
    const items = [...t.matchAll(/^\s*\[\d+\/\d+\]\s+([A-Z_]+)/gm)].map(m => m[1]);
    if (items.length) { items.forEach(s => add(s)); suites++; continue; }
    const s = t.match(/SUMMARY:\s*OK(?:\([^)]*\))?=(\d+),\s*BLANK=(\d+)(?:,\s*ERROR=(\d+))?,\s*total=(\d+)/);
    if (s) { add('OK', Number(s[1])); add('BLANK', Number(s[2])); add('ERROR', Number(s[3] || 0)); suites++; }
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (!total) return { value: null, status: 'unverified', summary: 'Not Verified', evidence: [`Regression run ${run.name} contains no classified results.`] };
  const PASS = ['PASS', 'MATCH', 'LIVE', 'OK'];
  const passed = PASS.reduce((a, k) => a + (counts[k] || 0), 0);
  const value = pct(passed, total);
  const ageDays = (Date.now() - run.at) / 86_400_000;
  const stale = ageDays > REGRESSION_STALE_DAYS();
  return {
    value, stale, asOf: new Date(run.at).toISOString(),
    status: stale ? 'warn' : value >= 95 ? 'ok' : value >= 80 ? 'warn' : 'bad',
    summary: `${passed}/${total} live test questions verified`,
    evidence: [
      `Latest live regression run "${run.name}" (${new Date(run.at).toISOString()}, ${suites} suites).`,
      `Verified (PASS/MATCH/LIVE/OK): ${passed}; not verified: ${Object.entries(counts).filter(([k]) => !PASS.includes(k)).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}.`,
      'HONEST_UNAVAILABLE answers are correct refusals but are not counted as verified answers.',
      ...(stale ? [`Older than ${REGRESSION_STALE_DAYS()} days: re-run the regression suites to refresh this figure.`] : [])
    ]
  };
}

async function governanceEvidence(app: express.Express, auditDir: string): Promise<Metric> {
  const { getAppSettings, settingsFileExists } = await import('./platform/appSettings');
  const { adminPasswordConfigured } = await import('./platform/adminAuth');
  const s = getAppSettings();
  const approvals = routes(app).filter(r => r.method === 'POST' && /\/decide$|\/execute$/.test(r.path));
  const checks: [string, boolean][] = [
    ['Role-based access control enabled (settings.security.rbac)', !!s.security.rbac],
    ['Audit logging enabled (settings.security.auditLogging)', !!s.security.auditLogging],
    ['Audit trail directory writable', writable(auditDir)],
    ['Human approval endpoints registered for SAP writes', approvals.length > 0],
    ['Administration console password configured', adminPasswordConfigured()],
    ['Multi-factor authentication required (settings.security.requireMfa)', !!s.security.requireMfa],
    ['Sensitive data masking (settings.security.maskSensitive)', !!s.security.maskSensitive],
    ['TLS certificate verification active for SAP connections', process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0']
  ];
  const passed = checks.filter(c => c[1]).length;
  const value = pct(passed, checks.length);
  return {
    value, status: value === 100 ? 'ok' : value >= 75 ? 'warn' : 'bad',
    summary: `${passed}/${checks.length} governance controls in effect`,
    evidence: [...checks.map(([n, ok]) => `${ok ? 'PASS' : 'FAIL'} ${n}`), `Settings source: ${settingsFileExists() ? 'config/app-settings.json' : 'built-in defaults (no settings saved yet)'}.`]
  };
}

// ---------- assembly ----------
let cache: { at: number; key: string; data: DashboardMetrics } | null = null;
const inflight = new Map<string, Promise<DashboardMetrics>>();

async function compute(app: express.Express, auditDir: string): Promise<DashboardMetrics> {
  const now = new Date();
  const selected = activeSapSystem();
  const s4Systems = listSapSystems().filter(x => x.type !== 'ECC');
  const [ecc, ...s4Probes] = await Promise.all([probeEcc(), ...s4Systems.map(probeS4)]);
  const s4 = s4Probes.find(p => p.id === selected.id) || s4Probes[0]
    || { id: '', label: 'S/4HANA', state: 'unavailable' as const, latencyMs: null, checkedAt: now.toISOString(), detail: 'No S/4HANA system is configured.' };

  const { getAppSettings } = await import('./platform/appSettings');
  const settings = getAppSettings();
  const auditWritable = writable(auditDir);
  const files = auditFiles(auditDir);
  let newest: string | null = null;
  if (files.length) {
    const lines = fs.readFileSync(path.join(auditDir, files[files.length - 1]), 'utf-8').split('\n').filter(Boolean);
    try { newest = JSON.parse(lines[lines.length - 1]).timestamp || null; } catch { newest = null; }
  }
  const auditTrail: Probe = {
    id: 'AUDIT', label: 'Audit trail', checkedAt: now.toISOString(), latencyMs: null,
    state: !auditWritable ? 'down' : !settings.security.auditLogging ? 'degraded' : 'ok',
    detail: !auditWritable ? `Audit directory ${auditDir} is not writable; events cannot be recorded.`
      : `${settings.security.auditLogging ? 'Audit logging enabled' : 'Audit logging is DISABLED in settings'}; directory writable; ${files.length} daily file(s); newest entry ${newest || 'none yet'}.`
  };

  const decideRoutes = routes(app).filter(r => r.method === 'POST' && /\/decide$|\/execute$/.test(r.path));
  const approvalEngine: Probe = {
    id: 'APPROVAL', label: 'Approval engine', checkedAt: now.toISOString(), latencyMs: null,
    state: !decideRoutes.length ? 'down' : !auditWritable ? 'degraded' : 'ok',
    detail: decideRoutes.length
      ? `${decideRoutes.length} human-approval endpoint(s) registered in the running server${auditWritable ? '; decisions are audited' : '; WARNING: decisions cannot be audited (audit directory not writable)'}.`
      : 'No approval endpoints are registered in the running server.'
  };

  const components = [ecc, ...s4Probes, approvalEngine, auditTrail].filter(c => c.state !== 'unavailable');
  const healthy = components.filter(c => c.state === 'ok').length;
  const hv = components.length ? pct(healthy, components.length) : null;
  const systemHealth: Metric = hv === null
    ? { value: null, status: 'unverified', summary: 'Not Verified', evidence: ['No components could be checked.'] }
    : {
      value: hv, status: hv === 100 ? 'ok' : healthy > 0 ? 'warn' : 'bad',
      summary: `${healthy}/${components.length} components healthy${components.some(c => c.state === 'degraded') ? `, ${components.filter(c => c.state === 'degraded').length} degraded` : ''}${components.some(c => c.state === 'down') ? `, ${components.filter(c => c.state === 'down').length} down` : ''}`,
      evidence: components.map(c => `${c.state.toUpperCase()} ${c.label}${c.latencyMs !== null ? ` (${c.latencyMs} ms)` : ''}: ${c.detail}`)
    };

  const since = new Date(now.getTime() - TRUST_WINDOW_DAYS() * 86_400_000).toISOString();
  const entries = auditEntries(auditDir, since);
  const answered = entries.filter(e => e.status === 'answered' && e.answerKind);
  const kinds: Record<string, number> = {};
  answered.forEach(e => { kinds[e.answerKind] = (kinds[e.answerKind] || 0) + 1; });
  const liveAnswers = (kinds.live || 0) + (kinds.system || 0);
  const dataAnswers = liveAnswers + (kinds.demo || 0);
  const failed = entries.filter(e => e.status === 'failed').length;
  const liveDataTrust: Metric = !dataAnswers
    ? { value: null, status: 'unverified', summary: 'Not Verified', evidence: [`No data answers with provenance in the audit trail in the last ${TRUST_WINDOW_DAYS()} days.`] }
    : (() => {
      const v = pct(liveAnswers, dataAnswers);
      return {
        value: v, status: v === 100 ? 'ok' : v >= 90 ? 'warn' : 'bad',
        summary: `${liveAnswers}/${dataAnswers} data answers from live SAP`,
        evidence: [
          `Audit trail, last ${TRUST_WINDOW_DAYS()} days: ${answered.length} answered question(s) with provenance; ${failed} failed.`,
          `By provenance: ${Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(', ')}.`,
          'Trust = answers backed by live SAP reads (live/system) \u00f7 answers that presented data (live/system/demo). Knowledge, not-available and error answers present no SAP data and are excluded.'
        ]
      };
    })();
  // Last Sync covers only the systems configured in this server; a timestamp is stale when the latest probe failed.
  const configured = [activeEccSystem(), ...s4Systems].filter((s): s is SapSystem => !!s);
  const map = loadSyncMap();
  const latest = configured.map(s => ({ s, at: map[syncKey(s)] })).filter(x => x.at).sort((a, b) => b.at.localeCompare(a.at))[0];
  const anyOkNow = [ecc, ...s4Probes].some(p => p.state === 'ok' || p.state === 'degraded');
  const age = latest ? Math.max(0, Math.round((Date.now() - Date.parse(latest.at)) / 1000)) : null;
  return {
    generatedAt: now.toISOString(), refreshSeconds: REFRESH_S(),
    systemHealth, liveDataTrust, aiConfidence: regressionEvidence(), governance: await governanceEvidence(app, auditDir),
    ecc, s4, approvalEngine, auditTrail,
    lastSync: {
      at: latest?.at || null,
      source: latest ? `live probe of ${latest.s.id} (client ${latest.s.client})${anyOkNow ? '' : '; every SAP probe in the latest check failed'}` : 'no successful live synchronization recorded for the configured systems',
      ageSeconds: age, stale: !anyOkNow || age === null || age > REFRESH_S() * 3
    }
  };
}

export function registerDashboardMetricsRoute(app: express.Express, auditDir: string) {
  app.get('/api/dashboard/metrics', async (_req, res) => {
    const key = activeSapSystem().id;
    try {
      if (cache && cache.key === key && Date.now() - cache.at < Math.min(15_000, REFRESH_S() * 500)) return res.json(cache.data);
      if (!inflight.has(key)) inflight.set(key, compute(app, auditDir).finally(() => inflight.delete(key)));
      const data = await inflight.get(key)!;
      cache = { at: Date.now(), key, data };
      res.json(data);
    } catch (e: any) {
      res.status(500).json({ error: `Dashboard metrics could not be computed: ${String(e?.message || e)}` });
    }
  });
}

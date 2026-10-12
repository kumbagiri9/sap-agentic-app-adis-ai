// Server-only SAP ECC Basis Administration answers from live ECC data: background jobs (TBTCO/TBTCP), short dumps (SNAP),
// SM21 system log, work processes (TH_WPINFO), locks (ENQUEUE_READ), spool (TSP01/TSP02/TSP03), RFC (RFCDES/ARFCSSTATE/
// TRFCQOUT/TRFCQIN), transports (E070/E07T/E071/TPALOG), workload (SWNCMONI/SWNC_COLLECTOR_GET_AGGREGATES/OSMON/SAPWLSERV).
// Everything is read-only; status texts come from the system (LBTCHDEF constants, DD07T, TSL1T); nothing is assumed.
import { sapEccTableGateway } from './eccTableGateway';
import { toOptionLines } from './eccLiveDataService';
import { activeEccSystem } from './platform/sapSystems';
import { eccLiveSystemInfo, eccReadAbapSource, eccReadOnlyMonitorCall, eccReadTableBulk, eccServerInstances } from './eccLiveConnector';
import { buildEccSystemLogReport, collectEccSystemLog, groupSysLog, type SysLogRow } from './eccSystemLogService';
import { parseFlist } from './abapLiveDataService';

export type Llm = (systemInstruction: string, prompt: string) => Promise<string>;
export type Update = (agent: string, action: string) => void;
export type Row = Record<string, string>;
export type Section = { title: string; columns: [string, string][]; rows: Record<string, string | number>[]; stats?: { label: string; value: string }[]; note: string; pageSize?: number };
export type Built = { sections: Section[]; facts: Record<string, unknown>; dashboard?: any; style?: 'facts' | 'explain' | 'recommend' | 'rca' | 'report' };

export type EccBasisIntent =
  'JOBS_CURRENT' | 'JOBS_COMPARE' | 'JOB_EXPLAIN' | 'TRACE' | 'DUMPS_TODAY' | 'DUMPS_COMPARE' | 'DUMPS_QUALITY' | 'DUMPS_RFC' |
  'SYSLOG' | 'SYSLOG_COUNT' | 'WP_TOP' | 'LOCKS' | 'LOCK_TREND' | 'SPOOL_ANOMALIES' | 'SPOOL_EXCEPTIONS' | 'RFC_ATTENTION' |
  'TRANSPORT_PROBLEMS' | 'TRANSPORT_EVIDENCE' | 'PERFORMANCE' | 'PERF_ERROR' | 'APP_SERVER_RISK' | 'APP_SERVER_ACTIONS' |
  'KPIS' | 'RCA' | 'EXEC_REPORT' | 'KERNEL';

/** Basis administration questions in ECC mode; null for everything else (business data keeps its existing routing). */
export function classifyEccBasisIntent(query: string): EccBasisIntent | null {
  const s = query.toLowerCase();
  const has = (re: RegExp) => re.test(s);
  const jobs = has(/\bbackground jobs?\b|\bbatch jobs?\b|\bsm37\b/) || (has(/\bjobs?\b/) && has(/\b(abort\w*|cancel\w*|fail\w*|running|scheduled|released|delayed|blocked|status(es)?)\b/));
  const dumps = has(/\bshort dumps?\b|\bst22\b|\babap dumps?\b|\bruntime errors?\b/);
  if ((has(/\bkern[ae]l\b|\bdisp\+work\b/) && !has(/\bbadis?\b|\bc-?calls?\b|\bkern[ae]l trace\b/)) || has(/\bsystem (details|info(rmation)?|version|release)\b|\babout (the )?ecc( system)?\b/)) return 'KERNEL';
  const basisWords = jobs || dumps || has(/\bbasis\b|\bwork process(es)?\b|\bspool\b|\brfc\b|\btransports?\b|\bapplication servers?\b|\bsystem logs?\b|\bsm(12|21|50|51|59|66)\b|\bsp0[12]\b|\bst0[236]n?\b|\bstms\b|\benqueue\b|\block entr(y|ies)\b|\blocks\b|system performance/);
  if (!basisWords) return null;
  if (has(/\bexecutive\b/) && has(/\b(basis|report)\b/)) return 'EXEC_REPORT';
  if (has(/root[- ]cause/)) return 'RCA';
  if (has(/\bkpis?\b/)) return 'KPIS';
  if (has(/\btrace\b/)) return 'TRACE';
  if (has(/\bperformance\b|\bworkload\b|\bresponse times?\b|\bst03n?\b|\bst06\b|\bcpu\b/)) {
    return has(/cannot be retrieved|can'?t be retrieved|not be retrieved|instead of guessing|\berror\b/) ? 'PERF_ERROR' : 'PERFORMANCE';
  }
  if (dumps || has(/\bdumps?\b/)) {
    if (has(/\brfc\b|destination/)) return 'DUMPS_RFC';
    if (has(/duplicate|anomal|data[- ]quality/)) return 'DUMPS_QUALITY';
    if (has(/\bcompare\b|\bversus\b|\bvs\.?\b|last month|previous month/)) return 'DUMPS_COMPARE';
    return 'DUMPS_TODAY';
  }
  if (has(/\btransports?\b|\bstms\b|\bse0[19]\b|\bse10\b/)) return has(/document numbers|underlying|source evidence|\bevidence\b/) ? 'TRANSPORT_EVIDENCE' : 'TRANSPORT_PROBLEMS';
  if (has(/\bsystem logs?\b|\bsm21\b|\bsyslog\b/)) return has(/\bcount\b|how many|\bcomplete\b/) ? 'SYSLOG_COUNT' : 'SYSLOG';
  if (has(/\bspool\b|\bsp0[12]\b/)) return has(/exception|configuration|expected|mismatch|do not match|don'?t match/) ? 'SPOOL_EXCEPTIONS' : 'SPOOL_ANOMALIES';
  if (has(/\brfc\b|\bsm59\b/)) return 'RFC_ATTENTION';
  if (has(/\bapplication servers?\b|\bapp servers?\b|\bsm51\b/)) return has(/recommend|corrective|actions?\b|fix/) ? 'APP_SERVER_ACTIONS' : 'APP_SERVER_RISK';
  if (has(/\blocks\b|\block entr(y|ies)\b|\block table\b|\bsm12\b|\benqueues?\b/)) return has(/\btrend\b|over the last|\bmonths?\b|\bhistory\b/) ? 'LOCK_TREND' : 'LOCKS';
  if (has(/\bwork process(es)?\b|\bsm50\b|\bsm66\b/)) return 'WP_TOP';
  if (jobs) {
    if (has(/\bcompare\b|last week|previous week|\bversus\b|\bvs\.?\b/)) return 'JOBS_COMPARE';
    if (has(/\bwhy\b|\bexplain\b|delayed|blocked|incomplete/)) return 'JOB_EXPLAIN';
    return 'JOBS_CURRENT';
  }
  return null;
}

// ---------- live helpers ----------
const AGENT = 'SAP ECC Basis System Admin AI Agent';
export const ymd = (d: Date) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
export const toDate = (s: string) => new Date(Date.UTC(Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8))));
export const addDays = (s: string, n: number) => ymd(new Date(toDate(s).getTime() + n * 86_400_000));
export const fd = (s: string) => /^\d{8}/.test(s || '') && s.slice(0, 8) !== '00000000' ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : '';
export const ft = (s: string) => /^\d{6}$/.test(s || '') ? `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}` : '';
export const n0 = (v: unknown) => Number(String(v ?? '').trim()) || 0;
export const fmt = (n: number) => n.toLocaleString('en-US');
export const pct = (a: number, b: number) => b ? `${Math.round(a / b * 1000) / 10}%` : '\u2014';
export const quote = (v: string) => `'${String(v).replace(/'/g, "''")}'`;
export const inList = (vals: string[]) => `( ${vals.map(quote).join(' , ')} )`;
export const errText = (e: any) => String(e?.message || e).replace(/^\[LIVE SAP REQUIRED\]\s*/, '');
export const sapException = (e: any) => { const m = errText(e).match(/failed \(HTTP (\d+)\):\s*([A-Z0-9_]+)/); return m ? `${m[2]} (HTTP ${m[1]})` : errText(e).slice(0, 200); };

/** All matching rows in one RFC_READ_TABLE call (ROWSKIPS paging re-scans every earlier row on large tables). */
export function readAll(table: string, fields: string[], where: string, cap = 400_000): { rows: Row[]; truncated: boolean } {
  const r = eccReadTableBulk(table, fields, where ? toOptionLines(where) : [], cap + 1);
  const rows = r.slice(0, cap).map(x => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, String(v ?? '').trim()])));
  return { rows, truncated: r.length > cap };
}
export function readIn(table: string, fields: string[], field: string, values: string[], extra = ''): Row[] {
  const out: Row[] = [];
  const uniq = [...new Set(values.filter(Boolean))];
  for (let i = 0; i < uniq.length; i += 100) out.push(...readAll(table, fields, `${field} IN ${inList(uniq.slice(i, i + 100))}${extra ? ` AND ${extra}` : ''}`).rows);
  return out;
}
/** Total rows per table (EM_GET_NUMBER_OF_ENTRIES); empty when the function is not available. */
export function rowCounts(tables: string[]): Map<string, number> {
  try {
    const r = eccReadOnlyMonitorCall('EM_GET_NUMBER_OF_ENTRIES', {}, ['IT_TABLES'], { IT_TABLES: tables.map(t => ({ TABNAME: t })) });
    return new Map((r.tables.IT_TABLES || []).map(x => [x.TABNAME, n0(x.TABROWS)]));
  } catch { return new Map(); }
}

let langCache: { key: string; spras: string } | null = null;
export function spras(): string {
  const iso = (activeEccSystem()?.language || 'EN').toUpperCase();
  if (iso.length === 1) return iso;
  if (langCache?.key === iso) return langCache.spras;
  const s = (readAll('T002', ['SPRAS', 'LAISO'], `LAISO = ${quote(iso)}`).rows[0]?.SPRAS || '').trim();
  langCache = { key: iso, spras: s };
  return s;
}
const domainCache = new Map<string, Map<string, string>>();
export function domainTexts(dom: string): Map<string, string> {
  const key = `${activeEccSystem()?.id}|${dom}`;
  const hit = domainCache.get(key);
  if (hit) return hit;
  const m = new Map<string, string>();
  if (dom && spras()) for (const r of readAll('DD07T', ['DOMVALUE_L', 'DDTEXT'], `DOMNAME = ${quote(dom)} AND DDLANGUAGE = ${quote(spras())} AND AS4LOCAL = 'A'`).rows) m.set(r.DOMVALUE_L, r.DDTEXT);
  domainCache.set(key, m);
  return m;
}
/** Value texts of a field from its domain (DD03L -> DD07T), in the logon language. */
export function fieldValueTexts(table: string, field: string): Map<string, string> {
  const dom = readAll('DD03L', ['DOMNAME'], `TABNAME = ${quote(table)} AND FIELDNAME = ${quote(field)} AND AS4LOCAL = 'A'`).rows[0]?.DOMNAME || '';
  return domainTexts(dom);
}
export const readFirst = (table: string, fields: string[], where: string): Row | undefined =>
  ((sapEccTableGateway.readTable({ table, fields, filters: toOptionLines(where), rowCount: 1, rowSkip: 0 } as any) as any).rows || [])[0];
const jobStatusCache = new Map<string, Map<string, string>>();
/** Background job status codes from SAP's own constants (include LBTCHDEF: btc_running = 'R', ...). */
function jobStatusTexts(): Map<string, string> {
  const key = activeEccSystem()?.id || '';
  const hit = jobStatusCache.get(key);
  if (hit) return hit;
  const src = eccReadAbapSource('LBTCHDEF')?.source || '';
  const m = new Map<string, string>();
  for (const x of src.matchAll(/btc_([a-z_]+)\s+TYPE\s+tbtco-status\s+VALUE\s+'(\w)'/gi)) {
    const name = x[1].toLowerCase().replace(/_/g, ' ');
    m.set(x[2], name.charAt(0).toUpperCase() + name.slice(1));
  }
  jobStatusCache.set(key, m);
  return m;
}
const statusCode = (texts: Map<string, string>, name: string) => [...texts.entries()].find(([, t]) => t.toLowerCase() === name)?.[0] || '';

/** ECC system date/time (MSS_GET_SY_DATE_TIME); the app server clock is used only when the system does not provide it. */
export function eccNow(): { date: string; time: string; source: string } {
  try {
    const r = eccReadOnlyMonitorCall('MSS_GET_SY_DATE_TIME', {}).scalars;
    const d = (r.SAPDATE || '').replace(/-/g, ''); const t = (r.SAPTIME || '').replace(/:/g, '');
    if (/^\d{8}$/.test(d)) return { date: d, time: t, source: 'ECC system date/time' };
  } catch { /* other databases do not offer this function */ }
  const now = new Date();
  return { date: ymd(new Date(now.getTime() - now.getTimezoneOffset() * 60_000)), time: '', source: 'application server clock (ECC did not return its system date)' };
}
export const secondsBetween = (d1: string, t1: string, d2: string, t2: string) => (toDate(d2).getTime() - toDate(d1).getTime()) / 1000 + (n0(t2.slice(0, 2)) * 3600 + n0(t2.slice(2, 4)) * 60 + n0(t2.slice(4, 6))) - (n0(t1.slice(0, 2)) * 3600 + n0(t1.slice(2, 4)) * 60 + n0(t1.slice(4, 6)));
export const dur = (sec: number) => sec < 0 ? '' : sec < 120 ? `${Math.round(sec)} s` : sec < 7200 ? `${Math.round(sec / 60)} min` : sec < 172_800 ? `${Math.round(sec / 360) / 10} h` : `${Math.round(sec / 8640) / 10} days`;
export const countBy = <T>(rows: T[], key: (r: T) => string) => { const m = new Map<string, number>(); for (const r of rows) { const k = key(r); m.set(k, (m.get(k) || 0) + 1); } return m; };

// ---------- domain readers ----------
type Job = Row & { STATUS_TEXT: string };
const JOB_FIELDS = ['JOBNAME', 'JOBCOUNT', 'STATUS', 'SDLSTRTDT', 'SDLSTRTTM', 'STRTDATE', 'STRTTIME', 'ENDDATE', 'ENDTIME', 'SDLUNAME', 'EXECSERVER', 'PERIODIC', 'JOBCLASS'];
function readJobs(where: string, cap = 400_000, fields = JOB_FIELDS): { jobs: Job[]; truncated: boolean } {
  const texts = jobStatusTexts();
  const r = readAll('TBTCO', fields, where, cap);
  return { jobs: r.rows.map(j => ({ ...j, STATUS_TEXT: texts.get(j.STATUS) || j.STATUS })), truncated: r.truncated };
}
type Dump = { DATE: string; TIME: string; HOST: string; USER: string; CLIENT: string; ERROR: string; EXCEPTION: string; PROGRAM: string; INCLUDE: string; LINE: string; KEPT: string };
function readDumps(from: string, to: string): Dump[] {
  return readAll('SNAP', ['DATUM', 'UZEIT', 'AHOST', 'UNAME', 'MANDT', 'FLIST', 'XHOLD'], `SEQNO = '000' AND DATUM BETWEEN ${quote(from)} AND ${quote(to)}`).rows.map(r => {
    const f = parseFlist(r.FLIST || '');
    return { DATE: fd(r.DATUM), TIME: ft(r.UZEIT), HOST: r.AHOST, USER: r.UNAME, CLIENT: r.MANDT, ERROR: (f.FC || '').trim(), EXCEPTION: (f.XC || '').trim(), PROGRAM: (f.AP || '').trim(), INCLUDE: (f.AI || '').trim(), LINE: (f.AL || '').trim().replace(/^0+/, ''), KEPT: r.XHOLD === 'X' ? 'Yes' : '' };
  }).sort((a, b) => `${b.DATE}${b.TIME}`.localeCompare(`${a.DATE}${a.TIME}`));
}
function groupDumpRows(list: Dump[]) {
  const m = new Map<string, { ERROR: string; PROGRAM: string; COUNT: number; USERS: Map<string, number>; FIRST: string; LAST: string }>();
  for (const d of list) {
    const k = `${d.ERROR}|${d.PROGRAM}`;
    const g = m.get(k) || { ERROR: d.ERROR, PROGRAM: d.PROGRAM, COUNT: 0, USERS: new Map(), FIRST: `${d.DATE} ${d.TIME}`, LAST: `${d.DATE} ${d.TIME}` };
    g.COUNT++; g.USERS.set(d.USER, (g.USERS.get(d.USER) || 0) + 1);
    const ts = `${d.DATE} ${d.TIME}`; if (ts < g.FIRST) g.FIRST = ts; if (ts > g.LAST) g.LAST = ts;
    m.set(k, g);
  }
  return [...m.values()].sort((a, b) => b.COUNT - a.COUNT).map(g => ({ ERROR: g.ERROR, PROGRAM: g.PROGRAM, COUNT: g.COUNT, USERS: [...g.USERS.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([u, c]) => `${u} (${c})`).join(', '), FIRST: g.FIRST, LAST: g.LAST }));
}
type Wp = Row & { SERVER: string };
function readWorkProcesses(instances: string[]): Wp[] {
  const out: Wp[] = [];
  for (const srv of instances) {
    for (const w of eccReadOnlyMonitorCall('TH_WPINFO', { SRVNAME: srv }, ['WPLIST']).tables.WPLIST || []) out.push({ ...w, SERVER: srv });
  }
  return out;
}
function readLocks(): Row[] {
  return (eccReadOnlyMonitorCall('ENQUEUE_READ', { GCLIENT: '', GNAME: '', GARG: '', GUNAME: '' }, ['ENQ']).tables.ENQ || []) as Row[];
}
export function readUsers(names: string[]): Map<string, Row> {
  return new Map(readIn('USR02', ['BNAME', 'UFLAG', 'GLTGV', 'GLTGB', 'USTYP', 'TRDAT'], 'BNAME', names).map(u => [u.BNAME, u]));
}
export const userProblem = (u: Row | undefined, today: string) => {
  if (!u) return 'User does not exist in USR02';
  const p: string[] = [];
  if (u.UFLAG && u.UFLAG !== '0') p.push(`locked (UFLAG ${u.UFLAG})`);
  if (u.GLTGB && u.GLTGB !== '00000000' && u.GLTGB < today) p.push(`validity ended ${fd(u.GLTGB)}`);
  if (u.GLTGV && u.GLTGV !== '00000000' && u.GLTGV > today) p.push(`valid only from ${fd(u.GLTGV)}`);
  return p.join('; ');
};
const trfcStateCache = new Map<string, string[]>();
/** tRFC error states from SM58's own program (constants named *err* / *fail*, e.g. cpicerr = 'CPICERR'). */
function trfcErrorStates(): string[] {
  const key = activeEccSystem()?.id || '';
  const hit = trfcStateCache.get(key);
  if (hit) return hit;
  const prog = (readFirst('TSTC', ['PGMNA'], `TCODE = 'SM58'`)?.PGMNA || '').trim();
  const src = prog ? eccReadAbapSource(prog)?.source || '' : '';
  const states = [...new Set([...src.matchAll(/(\w+)\s+like\s+arfcsstate-arfcstate\s+value\s+'(\w+)'/gi)].filter(m => /err|fail/i.test(m[1])).map(m => m[2]))];
  if (!states.length) throw new Error(`[LIVE SAP REQUIRED] The tRFC error states could not be read from the SM58 program (${prog || 'TSTC entry for SM58 not found'}).`);
  trfcStateCache.set(key, states);
  return states;
}
function readRfc() {
  const dests = readAll('RFCDES', ['RFCDEST', 'RFCTYPE', 'RFCOPTIONS'], `RFCDEST <> ''`).rows;
  // Equality per error state uses the ARFCSSTATE index; a "<>" filter scans the whole table.
  const arfc = trfcErrorStates().flatMap(s => readAll('ARFCSSTATE', ['ARFCDEST', 'ARFCSTATE', 'ARFCDATUM', 'ARFCUSER'], `ARFCSTATE = ${quote(s)}`).rows);
  // Error message and function only for each destination's latest failure (one small read per destination).
  const latest = new Map<string, Row>();
  for (const a of arfc) { const l = latest.get(a.ARFCDEST); if (!l || a.ARFCDATUM > l.ARFCDATUM) latest.set(a.ARFCDEST, a); }
  for (const a of latest.values()) {
    const m = readFirst('ARFCSSTATE', ['ARFCMSG', 'ARFCFNAM'], `ARFCDEST = ${quote(a.ARFCDEST)} AND ARFCSTATE = ${quote(a.ARFCSTATE)} AND ARFCDATUM = ${quote(a.ARFCDATUM)}`);
    a.ARFCMSG = (m?.ARFCMSG || '').trim(); a.ARFCFNAM = (m?.ARFCFNAM || '').trim();
  }
  const qout = readAll('TRFCQOUT', ['QNAME', 'DEST', 'QSTATE', 'QRFCDATUM', 'QRFCUSER', 'QRFCFNAM', 'ERRMESS'], `QSTATE <> 'READY'`).rows;
  const qin = readAll('TRFCQIN', ['QNAME', 'DEST', 'QSTATE', 'QRFCDATUM', 'QRFCUSER', 'QRFCFNAM', 'ERRMESS'], `QSTATE <> 'READY'`).rows;
  return { dests, arfc, qout, qin };
}

// ---------- intent builders ----------
type Ctx = { query: string; q: string; now: { date: string; time: string; source: string }; sys: string; upd: Update; llm: Llm };

function jobsCurrent(c: Ctx): Built {
  const texts = jobStatusTexts();
  const running = ['running', 'ready', 'put active'].map(n => statusCode(texts, n)).filter(Boolean);
  const released = statusCode(texts, 'released'); const aborted = statusCode(texts, 'aborted');
  c.upd(AGENT, `Reading today's background jobs (TBTCO, ${fd(c.now.date)}) and jobs running now...`);
  const today = readJobs(`SDLSTRTDT = ${quote(c.now.date)}`).jobs;
  const active = running.length ? readJobs(`STATUS IN ${inList(running)}`).jobs : [];
  const next = released ? readJobs(`STATUS = ${quote(released)} AND SDLSTRTDT >= ${quote(c.now.date)}`).jobs : [];
  const byStatus = countBy(today, j => j.STATUS_TEXT);
  const byName = new Map<string, { JOBNAME: string; TOTAL: number; ABORTED: number; FINISHED: number; LAST: string; USER: string }>();
  for (const j of today) {
    const g = byName.get(j.JOBNAME) || { JOBNAME: j.JOBNAME, TOTAL: 0, ABORTED: 0, FINISHED: 0, LAST: '', USER: j.SDLUNAME };
    g.TOTAL++; if (j.STATUS === aborted) g.ABORTED++; if (j.STATUS_TEXT === 'Finished') g.FINISHED++;
    const ts = `${fd(j.SDLSTRTDT)} ${ft(j.SDLSTRTTM)}`; if (ts > g.LAST) g.LAST = ts;
    byName.set(j.JOBNAME, g);
  }
  const top = [...byName.values()].sort((a, b) => b.ABORTED - a.ABORTED || b.TOTAL - a.TOTAL).slice(0, 25);
  const activeRows = active.map(j => ({ JOBNAME: j.JOBNAME, JOBCOUNT: j.JOBCOUNT, STATUS: j.STATUS_TEXT, STARTED: `${fd(j.STRTDATE)} ${ft(j.STRTTIME)}`.trim(), RUNTIME: j.STRTDATE && j.STRTDATE !== '00000000' && c.now.time ? dur(secondsBetween(j.STRTDATE, j.STRTTIME, c.now.date, c.now.time)) : '', SERVER: j.EXECSERVER, USER: j.SDLUNAME }));
  const nextRows = next.sort((a, b) => `${a.SDLSTRTDT}${a.SDLSTRTTM}`.localeCompare(`${b.SDLSTRTDT}${b.SDLSTRTTM}`)).slice(0, 25).map(j => ({ JOBNAME: j.JOBNAME, JOBCOUNT: j.JOBCOUNT, PLANNED: `${fd(j.SDLSTRTDT)} ${ft(j.SDLSTRTTM)}`, USER: j.SDLUNAME, PERIODIC: j.PERIODIC === 'X' ? 'Yes' : '' }));
  const statusNote = `Status texts are SAP's own job status constants (include LBTCHDEF): ${[...texts.entries()].map(([k, v]) => `${k} = ${v}`).join(', ')}.`;
  return {
    sections: [
      { title: `Background jobs scheduled for ${fd(c.now.date)} by status (SM37)`, columns: [['STATUS', 'Status'], ['COUNT', 'Jobs'], ['SHARE', 'Share']], rows: [...byStatus.entries()].sort((a, b) => b[1] - a[1]).map(([s, n]) => ({ STATUS: s, COUNT: n, SHARE: pct(n, today.length) })), stats: [{ label: 'Jobs today', value: fmt(today.length) }, { label: 'Running / ready now', value: fmt(active.length) }, { label: 'Released, waiting to start', value: fmt(next.length) }, { label: 'ECC date', value: fd(c.now.date) }], note: `Live TBTCO read for start date ${fd(c.now.date)} (${c.now.source}). ${statusNote}` },
      { title: 'Jobs today by job name (most aborted first)', columns: [['JOBNAME', 'Job'], ['TOTAL', 'Runs'], ['ABORTED', 'Aborted'], ['FINISHED', 'Finished'], ['LAST', 'Last planned start'], ['USER', 'Scheduled by']], rows: top, note: 'Live TBTCO.', pageSize: 25 },
      { title: 'Jobs running or ready now', columns: [['JOBNAME', 'Job'], ['JOBCOUNT', 'Job count'], ['STATUS', 'Status'], ['STARTED', 'Started'], ['RUNTIME', 'Runtime so far'], ['SERVER', 'Server'], ['USER', 'Scheduled by']], rows: activeRows, note: `Live TBTCO, status ${running.join('/')}.` },
      { title: 'Next released jobs (waiting for their start time)', columns: [['JOBNAME', 'Job'], ['JOBCOUNT', 'Job count'], ['PLANNED', 'Planned start'], ['USER', 'Scheduled by'], ['PERIODIC', 'Periodic']], rows: nextRows, note: `Live TBTCO, status ${released}, ${fmt(next.length)} job(s).` }
    ],
    facts: { ecc_date: fd(c.now.date), jobs_today: today.length, status_today: Object.fromEntries(byStatus), running_now: activeRows.slice(0, 10), top_jobs_today: top.slice(0, 10), released_waiting: next.length, status_codes: Object.fromEntries(texts) }
  };
}

export function weekStart(d: string) { const day = toDate(d).getUTCDay(); return addDays(d, -((day + 6) % 7)); }
function jobsCompare(c: Ctx): Built {
  const thisMon = weekStart(c.now.date); const lastMon = addDays(thisMon, -7); const lastSun = addDays(thisMon, -1);
  const elapsed = Math.round((toDate(c.now.date).getTime() - toDate(thisMon).getTime()) / 86_400_000) + 1;
  const lastSame = addDays(lastMon, elapsed - 1);
  c.upd(AGENT, `Reading all background jobs from ${fd(lastMon)} to ${fd(c.now.date)} (TBTCO)...`);
  const { jobs, truncated } = readJobs(`SDLSTRTDT BETWEEN ${quote(lastMon)} AND ${quote(c.now.date)}`, 400_000, ['JOBNAME', 'STATUS', 'SDLSTRTDT']);
  const thisW = jobs.filter(j => j.SDLSTRTDT >= thisMon); const lastW = jobs.filter(j => j.SDLSTRTDT <= lastSun); const lastWSame = lastW.filter(j => j.SDLSTRTDT <= lastSame);
  const statuses = [...new Set(jobs.map(j => j.STATUS_TEXT))];
  const st = (list: Job[], s: string) => list.filter(j => j.STATUS_TEXT === s).length;
  const statusRows = statuses.map(s => ({ STATUS: s, LAST_WEEK: st(lastW, s), LAST_WEEK_SAME_DAYS: st(lastWSame, s), THIS_WEEK: st(thisW, s), CHANGE: st(thisW, s) - st(lastWSame, s) })).sort((a, b) => Math.abs(b.CHANGE) - Math.abs(a.CHANGE));
  statusRows.push({ STATUS: 'All jobs', LAST_WEEK: lastW.length, LAST_WEEK_SAME_DAYS: lastWSame.length, THIS_WEEK: thisW.length, CHANGE: thisW.length - lastWSame.length });
  const names = [...new Set(jobs.map(j => j.JOBNAME))];
  const aborted = statusCode(jobStatusTexts(), 'aborted');
  const nameRows = names.map(n => {
    const a = lastWSame.filter(j => j.JOBNAME === n); const b = thisW.filter(j => j.JOBNAME === n);
    return { JOBNAME: n, LAST_WEEK_SAME_DAYS: a.length, THIS_WEEK: b.length, CHANGE: b.length - a.length, ABORTED_LAST: a.filter(j => j.STATUS === aborted).length, ABORTED_THIS: b.filter(j => j.STATUS === aborted).length, NOTE: !a.length ? 'New this week' : !b.length ? 'Not run this week' : '' };
  }).sort((x, y) => Math.abs(y.CHANGE) - Math.abs(x.CHANGE) || Math.abs(y.ABORTED_THIS - y.ABORTED_LAST) - Math.abs(x.ABORTED_THIS - x.ABORTED_LAST)).slice(0, 30);
  const note = `Live TBTCO, every job planned from ${fd(lastMon)} to ${fd(c.now.date)} (${fmt(jobs.length)} jobs${truncated ? ', read limit reached' : ''}). This week (${fd(thisMon)}\u2013${fd(c.now.date)}) has ${elapsed} day(s) so far; it is compared with the same ${elapsed} day(s) of last week (${fd(lastMon)}\u2013${fd(lastSame)}); the full last week (${fd(lastMon)}\u2013${fd(lastSun)}) is shown too.`;
  return {
    sections: [
      { title: 'Background jobs by status: this week vs last week', columns: [['STATUS', 'Status'], ['LAST_WEEK', 'Last week (full)'], ['LAST_WEEK_SAME_DAYS', `Last week, first ${elapsed} day(s)`], ['THIS_WEEK', 'This week so far'], ['CHANGE', 'Change (like for like)']], rows: statusRows, stats: [{ label: 'This week so far', value: fmt(thisW.length) }, { label: 'Same days last week', value: fmt(lastWSame.length) }, { label: 'Full last week', value: fmt(lastW.length) }], note },
      { title: 'Largest changes by job name (like for like)', columns: [['JOBNAME', 'Job'], ['LAST_WEEK_SAME_DAYS', 'Last week'], ['THIS_WEEK', 'This week'], ['CHANGE', 'Change'], ['ABORTED_LAST', 'Aborted last week'], ['ABORTED_THIS', 'Aborted this week'], ['NOTE', 'Note']], rows: nameRows, note, pageSize: 25 }
    ],
    facts: { periods: { this_week: `${fd(thisMon)}..${fd(c.now.date)}`, last_week_same_days: `${fd(lastMon)}..${fd(lastSame)}`, last_week_full: `${fd(lastMon)}..${fd(lastSun)}` }, by_status: statusRows, largest_changes_by_job: nameRows.slice(0, 12) }
  };
}

/** Job named in the question (checked in TBTCO), else the job with the most aborted runs in the last 7 days. */
function pickJob(c: Ctx): { name: string; reason: string } {
  const tokens = [...new Set((c.query.match(/['"]([^'"]{2,32})['"]|\b[A-Z][A-Z0-9_/]{2,31}\b/g) || []).map(t => t.replace(/['"]/g, '').toUpperCase()))]
    .filter(t => !/^(ECC|SAP|RFC|KPI|SM\d\d|ST\d\d|BASIS|PDF|AI|ID)$/.test(t));
  if (tokens.length) {
    for (const t of tokens.slice(0, 10)) {
      const hit = readFirst('TBTCO', ['JOBNAME'], `JOBNAME = ${quote(t)}`);
      if (hit) return { name: hit.JOBNAME.trim(), reason: 'named in the question' };
    }
  }
  const aborted = statusCode(jobStatusTexts(), 'aborted');
  const recent = readAll('TBTCO', ['JOBNAME'], `STATUS = ${quote(aborted)} AND SDLSTRTDT >= ${quote(addDays(c.now.date, -6))}`).rows;
  const top = [...countBy(recent, r => r.JOBNAME).entries()].sort((a, b) => b[1] - a[1])[0];
  if (top) return { name: top[0], reason: `no job was named, so the job with the most aborted runs in the last 7 days was selected (${fmt(top[1])} aborted runs)` };
  const any = readFirst('TBTCO', ['JOBNAME'], `SDLSTRTDT = ${quote(c.now.date)}`);
  return { name: any?.JOBNAME?.trim() || '', reason: 'no job was named and none aborted in the last 7 days, so a job planned for today was selected' };
}

async function jobEvidence(c: Ctx, withSpool: boolean): Promise<Built> {
  const pick = pickJob(c);
  if (!pick.name) return { sections: [], facts: { result: 'No background jobs found in TBTCO for the last 7 days.' } };
  const from = addDays(c.now.date, -6);
  c.upd(AGENT, `Collecting live evidence for job ${pick.name} (TBTCO, TBTCP, USR02, SM21, SNAP${withSpool ? ', TSP01' : ''})...`);
  const { jobs } = readJobs(`JOBNAME = ${quote(pick.name)} AND SDLSTRTDT >= ${quote(from)}`);
  const recentJobs = jobs.sort((a, b) => `${b.SDLSTRTDT}${b.SDLSTRTTM}`.localeCompare(`${a.SDLSTRTDT}${a.SDLSTRTTM}`));
  const released = statusCode(jobStatusTexts(), 'released');
  const runs = recentJobs.slice(0, 200).map(j => {
    const planned = `${j.SDLSTRTDT}${j.SDLSTRTTM}`;
    const started = j.STRTDATE && j.STRTDATE !== '00000000';
    const delay = started ? secondsBetween(j.SDLSTRTDT, j.SDLSTRTTM, j.STRTDATE, j.STRTTIME) : (j.STATUS === released && c.now.time && planned < `${c.now.date}${c.now.time}` ? secondsBetween(j.SDLSTRTDT, j.SDLSTRTTM, c.now.date, c.now.time) : -1);
    return { JOBCOUNT: j.JOBCOUNT, STATUS: j.STATUS_TEXT, PLANNED: `${fd(j.SDLSTRTDT)} ${ft(j.SDLSTRTTM)}`, STARTED: started ? `${fd(j.STRTDATE)} ${ft(j.STRTTIME)}` : '', ENDED: j.ENDDATE && j.ENDDATE !== '00000000' ? `${fd(j.ENDDATE)} ${ft(j.ENDTIME)}` : '', START_DELAY: delay >= 0 ? dur(delay) : '', RUNTIME: started && j.ENDDATE && j.ENDDATE !== '00000000' ? dur(secondsBetween(j.STRTDATE, j.STRTTIME, j.ENDDATE, j.ENDTIME)) : '', SERVER: j.EXECSERVER, SCHEDULED_BY: j.SDLUNAME };
  });
  const latest = recentJobs.slice(0, 50).map(j => j.JOBCOUNT);
  const steps = latest.length ? readAll('TBTCP', ['JOBNAME', 'JOBCOUNT', 'STEPCOUNT', 'PROGNAME', 'VARIANT', 'AUTHCKNAM', 'LISTIDENT', 'PDEST', 'STATUS', 'SDLDATE'], `JOBNAME = ${quote(pick.name)} AND JOBCOUNT IN ${inList(latest)}`).rows : [];
  const stepUsers = [...new Set(steps.map(s => s.AUTHCKNAM).filter(Boolean))];
  const programs = [...new Set(steps.map(s => s.PROGNAME).filter(Boolean))];
  const users = readUsers([...stepUsers, ...new Set(recentJobs.map(j => j.SDLUNAME))]);
  const userRows = [...users.keys(), ...stepUsers.filter(u => !users.has(u))].map(u => { const r = users.get(u); return { USER: u, ROLE: stepUsers.includes(u) ? 'Step user (runs the program)' : 'Scheduled by', TYPE: r?.USTYP || '', LOCK: r ? (r.UFLAG === '0' ? 'Unlocked' : `Locked (${r.UFLAG})`) : '', VALID_FROM: fd(r?.GLTGV || ''), VALID_TO: r?.GLTGB === '00000000' ? 'Unlimited' : fd(r?.GLTGB || ''), LAST_LOGON: fd(r?.TRDAT || ''), PROBLEM: userProblem(r, c.now.date) }; });
  const stepRows = steps.filter(s => s.JOBCOUNT === latest[0]).map(s => ({ STEP: s.STEPCOUNT, PROGRAM: s.PROGNAME, VARIANT: s.VARIANT, STEP_USER: s.AUTHCKNAM, SPOOL: s.LISTIDENT && /[1-9]/.test(s.LISTIDENT) ? s.LISTIDENT.replace(/^0+/, '') : '', PRINTER: s.PDEST }));
  let logRows: SysLogRow[] = []; let logNote = '';
  try {
    const log = await collectEccSystemLog('yesterday and today', c.upd, AGENT);
    logRows = log.entries.filter(e => e.MESSAGE.toUpperCase().includes(pick.name.toUpperCase()) || stepUsers.includes(e.USER) || (e.MESSAGE && stepUsers.some(u => e.MESSAGE.includes(u))));
    logNote = `SM21 records read: ${fmt(log.recordsRead)} covering ${log.covered}.`;
  } catch (e) { logNote = `SM21 could not be read: ${errText(e)}`; }
  const dumps = readDumps(from, c.now.date).filter(d => stepUsers.includes(d.USER) || programs.includes(d.PROGRAM));
  const sections: Section[] = [
    { title: `Job ${pick.name}: runs in the last 7 days (latest first)`, columns: [['JOBCOUNT', 'Job count'], ['STATUS', 'Status'], ['PLANNED', 'Planned start'], ['STARTED', 'Actual start'], ['START_DELAY', 'Start delay'], ['RUNTIME', 'Runtime'], ['ENDED', 'Ended'], ['SERVER', 'Server'], ['SCHEDULED_BY', 'Scheduled by']], rows: runs, stats: [...countBy(recentJobs, j => j.STATUS_TEXT).entries()].map(([k, v]) => ({ label: k, value: fmt(v) })), note: `Live TBTCO for ${pick.name} since ${fd(from)} (${pick.reason}).`, pageSize: 25 },
    { title: `Job ${pick.name}: steps of the latest run (TBTCP)`, columns: [['STEP', 'Step'], ['PROGRAM', 'Program'], ['VARIANT', 'Variant'], ['STEP_USER', 'Step user'], ['SPOOL', 'Spool request'], ['PRINTER', 'Output device']], rows: stepRows, note: 'Live TBTCP.' },
    { title: 'Users involved (USR02)', columns: [['USER', 'User'], ['ROLE', 'Role in the job'], ['TYPE', 'User type'], ['LOCK', 'Lock status'], ['VALID_FROM', 'Valid from'], ['VALID_TO', 'Valid to'], ['LAST_LOGON', 'Last logon'], ['PROBLEM', 'Problem found']], rows: userRows, note: `Live USR02; checked against ECC date ${fd(c.now.date)}.` },
    { title: `SM21 system log entries for ${pick.name} or its step user`, columns: [['TIME', 'Time'], ['MSGID', 'Message ID'], ['MESSAGE', 'Message text'], ['USER', 'User'], ['CLASS', 'Problem class']], rows: logRows.slice(0, 500).map(r => ({ TIME: r.TIME, MSGID: r.MSGID, MESSAGE: r.MESSAGE, USER: r.USER, CLASS: r.CLASS })), stats: [{ label: 'Matching SM21 entries', value: fmt(logRows.length) }], note: `Live RSLG_READ_SLG. ${logNote}`, pageSize: 25 },
    { title: 'Short dumps by the step user or the job program (last 7 days)', columns: [['DATE', 'Date'], ['TIME', 'Time'], ['USER', 'User'], ['ERROR', 'Runtime error'], ['PROGRAM', 'Program'], ['LINE', 'Line']], rows: dumps.slice(0, 200), note: 'Live SNAP (ST22).' }
  ];
  const facts: Record<string, unknown> = {
    job: pick.name, selection: pick.reason, status_last_7_days: Object.fromEntries(countBy(recentJobs, j => j.STATUS_TEXT)), latest_runs: runs.slice(0, 8), steps: stepRows, users: userRows,
    sm21_entries_for_job_or_step_user: groupSysLog(logRows).slice(0, 8), dumps_for_step_user_or_program: dumps.length
  };
  if (withSpool) {
    const listIds = [...new Set(steps.map(s => s.LISTIDENT.replace(/^0+/, '')).filter(Boolean))];
    const spool = listIds.length ? readIn('TSP01', ['RQIDENT', 'RQOWNER', 'RQCRETIME', 'RQDEST', 'RQ2NAME', 'RQPJREQ', 'RQPJDONE', 'RQPJSERR', 'RQPJHERR', 'RQFINAL'], 'RQIDENT', listIds) : [];
    const spoolRows = spool.map(s => ({ SPOOL: s.RQIDENT, OWNER: s.RQOWNER, CREATED: `${fd(s.RQCRETIME)} ${ft(s.RQCRETIME.slice(8, 14))}`, DEVICE: s.RQDEST, NAME: s.RQ2NAME, STATUS: spoolStatus(s) }));
    sections.push({ title: `Spool requests created by ${pick.name} (TSP01)`, columns: [['SPOOL', 'Spool request'], ['OWNER', 'Owner'], ['CREATED', 'Created'], ['DEVICE', 'Output device'], ['NAME', 'Name'], ['STATUS', 'Output status']], rows: spoolRows, note: `Live TSP01 for the spool numbers in TBTCP (${listIds.length} referenced; ${spoolRows.length} still exist).` });
    facts.spool_requests = { referenced_by_steps: listIds.length, still_existing: spoolRows.length, rows: spoolRows.slice(0, 10) };
  }
  return { sections, facts, style: 'explain' };
}

const spoolStatus = (s: Row) => {
  const req = n0(s.RQPJREQ), done = n0(s.RQPJDONE), err = n0(s.RQPJSERR) + n0(s.RQPJHERR);
  if (err) return `Output error (${err})`;
  if (!req) return 'No output request (not printed)';
  if (done >= req) return 'Printed / completed';
  return `Waiting / in process (${req - done} of ${req})`;
};

function dumpsToday(c: Ctx): Built {
  c.upd(AGENT, `Reading today's short dumps (SNAP, ${fd(c.now.date)}) and the last 7 days for context...`);
  const week = readDumps(addDays(c.now.date, -6), c.now.date);
  const today = week.filter(d => d.DATE === fd(c.now.date));
  const users = readUsers([...new Set(today.map(d => d.USER))]);
  const rows = today.map(d => ({ ...d, USER_STATUS: userProblem(users.get(d.USER), c.now.date) || 'OK' }));
  const perDay = [...countBy(week, d => d.DATE).entries()].sort();
  return {
    sections: [
      { title: `Short dumps created today (${fd(c.now.date)}) by error and program`, columns: [['ERROR', 'Runtime error'], ['PROGRAM', 'Program'], ['COUNT', 'Dumps'], ['USERS', 'Users'], ['FIRST', 'First'], ['LAST', 'Last']], rows: groupDumpRows(today), stats: [{ label: 'Dumps today', value: fmt(today.length) }, { label: 'Last 7 days', value: fmt(week.length) }, { label: 'Users today', value: fmt(new Set(today.map(d => d.USER)).size) }, { label: 'ECC date', value: fd(c.now.date) }], note: `Live SNAP (ST22) for ${fd(c.now.date)} (${c.now.source}). Dumps are not changed after they are written; "Kept" marks dumps protected from deletion.` },
      { title: 'Short dumps today (latest first)', columns: [['TIME', 'Time'], ['USER', 'User'], ['USER_STATUS', 'User status (USR02)'], ['CLIENT', 'Client'], ['HOST', 'Server'], ['ERROR', 'Runtime error'], ['EXCEPTION', 'Exception'], ['PROGRAM', 'Program'], ['INCLUDE', 'Include'], ['LINE', 'Line'], ['KEPT', 'Kept']], rows, note: 'Live SNAP.', pageSize: 25 },
      { title: 'Short dumps per day, last 7 days', columns: [['DATE', 'Date'], ['COUNT', 'Dumps']], rows: perDay.map(([d, n]) => ({ DATE: d, COUNT: n })), note: 'Live SNAP.' }
    ],
    facts: { ecc_date: fd(c.now.date), dumps_today: today.length, by_error_program: groupDumpRows(today).slice(0, 15), users_today: Object.fromEntries(countBy(today, d => d.USER)), per_day_last_7: Object.fromEntries(perDay) }
  };
}

export function monthStart(d: string) { return `${d.slice(0, 6)}01`; }
function dumpsCompare(c: Ctx): Built {
  const thisStart = monthStart(c.now.date); const lastEnd = addDays(thisStart, -1); const lastStart = monthStart(lastEnd);
  const day = Number(c.now.date.slice(6, 8)); const lastSame = addDays(lastStart, Math.min(day, Number(lastEnd.slice(6, 8))) - 1);
  c.upd(AGENT, `Reading every short dump from ${fd(lastStart)} to ${fd(c.now.date)} (SNAP)...`);
  const all = readDumps(lastStart, c.now.date);
  const thisM = all.filter(d => d.DATE.replace(/-/g, '') >= thisStart); const lastM = all.filter(d => d.DATE.replace(/-/g, '') <= lastEnd); const lastMSame = lastM.filter(d => d.DATE.replace(/-/g, '') <= lastSame);
  const dims: [string, (d: Dump) => string][] = [['Runtime error', d => d.ERROR], ['Program', d => d.PROGRAM], ['User', d => d.USER]];
  const sections: Section[] = [{ title: 'Short dumps: this month vs last month', columns: [['MEASURE', 'Measure'], ['LAST_MONTH', `Last month (${fd(lastStart)}\u2013${fd(lastEnd)})`], ['LAST_SAME', `Last month, days 1\u2013${day}`], ['THIS_MONTH', `This month (${fd(thisStart)}\u2013${fd(c.now.date)})`], ['CHANGE', 'Change (like for like)']], rows: [
    { MEASURE: 'Dumps', LAST_MONTH: lastM.length, LAST_SAME: lastMSame.length, THIS_MONTH: thisM.length, CHANGE: thisM.length - lastMSame.length },
    { MEASURE: 'Different runtime errors', LAST_MONTH: new Set(lastM.map(d => d.ERROR)).size, LAST_SAME: new Set(lastMSame.map(d => d.ERROR)).size, THIS_MONTH: new Set(thisM.map(d => d.ERROR)).size, CHANGE: new Set(thisM.map(d => d.ERROR)).size - new Set(lastMSame.map(d => d.ERROR)).size },
    { MEASURE: 'Users affected', LAST_MONTH: new Set(lastM.map(d => d.USER)).size, LAST_SAME: new Set(lastMSame.map(d => d.USER)).size, THIS_MONTH: new Set(thisM.map(d => d.USER)).size, CHANGE: new Set(thisM.map(d => d.USER)).size - new Set(lastMSame.map(d => d.USER)).size }
  ], stats: [{ label: 'This month', value: fmt(thisM.length) }, { label: 'Last month (full)', value: fmt(lastM.length) }, { label: 'Records read', value: fmt(all.length) }], note: `Complete dataset: every SNAP dump header (SEQNO 000) from ${fd(lastStart)} to ${fd(c.now.date)} was read; nothing is sampled.` }];
  const facts: Record<string, unknown> = { this_month: thisM.length, last_month_full: lastM.length, last_month_same_days: lastMSame.length };
  for (const [label, key] of dims) {
    const a = countBy(lastM, key), b = countBy(thisM, key);
    const rows = [...new Set([...a.keys(), ...b.keys()])].map(k => ({ KEY: k || '(blank)', LAST_MONTH: a.get(k) || 0, THIS_MONTH: b.get(k) || 0, CHANGE: (b.get(k) || 0) - (a.get(k) || 0) })).sort((x, y) => Math.abs(y.CHANGE) - Math.abs(x.CHANGE)).slice(0, 25);
    sections.push({ title: `Change by ${label.toLowerCase()} (this month vs full last month)`, columns: [['KEY', label], ['LAST_MONTH', 'Last month'], ['THIS_MONTH', 'This month'], ['CHANGE', 'Change']], rows, note: 'Live SNAP, complete dataset.' });
    facts[`by_${label.toLowerCase().replace(/ /g, '_')}`] = rows.slice(0, 10);
  }
  return { sections, facts };
}

function dumpsQuality(c: Ctx): Built {
  const from = addDays(c.now.date, -29);
  c.upd(AGENT, `Reading every short dump since ${fd(from)} (SNAP) and checking duplicates, spikes and missing data...`);
  const list = readDumps(from, c.now.date);
  const dup = new Map<string, Dump[]>();
  for (const d of list) { const k = `${d.ERROR}|${d.PROGRAM}|${d.USER}|${d.DATE}|${d.TIME.slice(0, 2)}`; dup.set(k, [...(dup.get(k) || []), d]); }
  const dupRows = [...dup.values()].filter(g => g.length > 1).sort((a, b) => b.length - a.length).map(g => ({ DATE: g[0].DATE, HOUR: `${g[0].TIME.slice(0, 2)}:00`, ERROR: g[0].ERROR, PROGRAM: g[0].PROGRAM, USER: g[0].USER, COUNT: g.length, TIMES: g.map(x => x.TIME).slice(0, 8).join(', ') }));
  const perDay = countBy(list, d => d.DATE);
  const days: string[] = []; for (let d = from; d <= c.now.date; d = addDays(d, 1)) days.push(fd(d));
  const vals = days.map(d => perDay.get(d) || 0); const mean = vals.reduce((a, b) => a + b, 0) / (vals.length || 1);
  const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (vals.length || 1));
  const spikeRows = days.map((d, i) => ({ DATE: d, COUNT: vals[i], VS_AVERAGE: mean ? `${Math.round((vals[i] / mean) * 100)}%` : '', FLAG: vals[i] > mean + 2 * sd && vals[i] > 0 ? 'Spike (> average + 2 std dev)' : '' }));
  const users = readUsers([...new Set(list.map(d => d.USER))]);
  const dq = list.filter(d => !d.ERROR || !d.PROGRAM || !d.USER || !users.has(d.USER)).map(d => ({ ...d, ISSUE: [!d.ERROR && 'No runtime error name', !d.PROGRAM && 'No program', !d.USER && 'No user', d.USER && !users.has(d.USER) && 'User not in USR02'].filter(Boolean).join('; ') }));
  return {
    sections: [
      { title: 'Potential duplicate dumps (same error, program and user within the same hour)', columns: [['DATE', 'Date'], ['HOUR', 'Hour'], ['ERROR', 'Runtime error'], ['PROGRAM', 'Program'], ['USER', 'User'], ['COUNT', 'Dumps'], ['TIMES', 'Times']], rows: dupRows, stats: [{ label: 'Dumps read (30 days)', value: fmt(list.length) }, { label: 'Duplicate groups', value: fmt(dupRows.length) }, { label: 'Dumps in duplicate groups', value: fmt(dupRows.reduce((a, b) => a + b.COUNT, 0)) }, { label: 'Data-quality issues', value: fmt(dq.length) }], note: `Live SNAP since ${fd(from)}.`, pageSize: 25 },
      { title: 'Dumps per day and spikes', columns: [['DATE', 'Date'], ['COUNT', 'Dumps'], ['VS_AVERAGE', 'vs daily average'], ['FLAG', 'Anomaly']], rows: spikeRows, note: `Daily average ${Math.round(mean * 10) / 10}, standard deviation ${Math.round(sd * 10) / 10}.`, pageSize: 31 },
      { title: 'Data-quality issues in dump records', columns: [['DATE', 'Date'], ['TIME', 'Time'], ['USER', 'User'], ['ERROR', 'Runtime error'], ['PROGRAM', 'Program'], ['ISSUE', 'Issue']], rows: dq, note: 'Live SNAP checked against USR02.', pageSize: 25 },
      { title: 'Supporting dump records (latest first)', columns: [['DATE', 'Date'], ['TIME', 'Time'], ['USER', 'User'], ['HOST', 'Server'], ['ERROR', 'Runtime error'], ['PROGRAM', 'Program'], ['INCLUDE', 'Include'], ['LINE', 'Line']], rows: list.slice(0, 1000), note: 'Live SNAP.', pageSize: 25 }
    ],
    facts: { dumps_30_days: list.length, duplicate_groups: dupRows.slice(0, 10), spikes: spikeRows.filter(r => r.FLAG), daily_average: Math.round(mean * 10) / 10, data_quality_issues: dq.slice(0, 10).map(d => ({ date: d.DATE, user: d.USER, error: d.ERROR, issue: d.ISSUE })) }
  };
}

const RFC_ERROR = /RFC|CALL_FUNCTION|COMMUNICATION|SYSTEM_FAILURE|CPIC|GATEWAY|CONNECTION/i;
function dumpsRfc(c: Ctx): Built {
  const from = addDays(c.now.date, -29);
  c.upd(AGENT, 'Reading short dumps (SNAP), RFC destinations (RFCDES) and failed tRFC/qRFC calls (ARFCSSTATE, TRFCQOUT, TRFCQIN)...');
  const dumps = readDumps(from, c.now.date);
  const rfcDumps = dumps.filter(d => RFC_ERROR.test(d.ERROR) || RFC_ERROR.test(d.EXCEPTION));
  const { dests, arfc, qout, qin } = readRfc();
  const defined = new Set(dests.map(d => d.RFCDEST));
  const fails = [...arfc.map(a => ({ DEST: a.ARFCDEST, STATE: a.ARFCSTATE, DATE: a.ARFCDATUM, USER: a.ARFCUSER, FUNC: a.ARFCFNAM, MSG: a.ARFCMSG, KIND: 'tRFC' })),
    ...qout.map(a => ({ DEST: a.DEST, STATE: a.QSTATE, DATE: a.QRFCDATUM, USER: a.QRFCUSER, FUNC: a.QRFCFNAM, MSG: a.ERRMESS, KIND: 'qRFC outbound' })),
    ...qin.map(a => ({ DEST: a.DEST, STATE: a.QSTATE, DATE: a.QRFCDATUM, USER: a.QRFCUSER, FUNC: a.QRFCFNAM, MSG: a.ERRMESS, KIND: 'qRFC inbound' }))];
  const rel = rfcDumps.map(d => {
    const day = d.DATE.replace(/-/g, '');
    const linked = fails.filter(f => f.DATE === day && (!f.USER || f.USER === d.USER));
    return { DATE: d.DATE, TIME: d.TIME, USER: d.USER, ERROR: d.ERROR, PROGRAM: d.PROGRAM, LINKED_DESTINATIONS: [...new Set(linked.map(f => f.DEST))].join(', '), LINK: linked.length ? 'Failed RFC call logged the same day by the same user' : 'Missing link: no failed tRFC/qRFC entry that day' };
  });
  const byDest = new Map<string, { DEST: string; KIND: string; FAILURES: number; LAST: string; LAST_MSG: string; DEFINED: string; DUMPS: number }>();
  for (const f of fails) {
    const g = byDest.get(f.DEST) || { DEST: f.DEST, KIND: f.KIND, FAILURES: 0, LAST: '', LAST_MSG: '', DEFINED: defined.has(f.DEST) ? 'Yes' : 'No \u2014 not in RFCDES', DUMPS: 0 };
    g.FAILURES++; if (f.DATE > g.LAST.replace(/-/g, '')) { g.LAST = fd(f.DATE); g.LAST_MSG = f.MSG; }
    byDest.set(f.DEST, g);
  }
  for (const r of rel) for (const d of r.LINKED_DESTINATIONS.split(', ').filter(Boolean)) { const g = byDest.get(d); if (g) g.DUMPS++; }
  const destRows = [...byDest.values()].sort((a, b) => b.LAST.localeCompare(a.LAST) || b.FAILURES - a.FAILURES).map(g => ({ ...g, MISMATCH: g.DEFINED.startsWith('No') ? 'Destination used but not defined' : !g.DUMPS ? 'Failures without a related dump in the last 30 days' : '' }));
  return {
    sections: [
      { title: 'RFC-related short dumps and their link to failed RFC calls (last 30 days)', columns: [['DATE', 'Date'], ['TIME', 'Time'], ['USER', 'User'], ['ERROR', 'Runtime error'], ['PROGRAM', 'Program'], ['LINKED_DESTINATIONS', 'Destinations failing that day'], ['LINK', 'Relationship']], rows: rel, stats: [{ label: 'Dumps (30 days)', value: fmt(dumps.length) }, { label: 'RFC-related dumps', value: fmt(rfcDumps.length) }, { label: 'Failed RFC entries (all dates)', value: fmt(fails.length) }, { label: 'Destinations defined', value: fmt(dests.length) }], note: `Live SNAP since ${fd(from)}; RFC-related = runtime error or exception name mentioning RFC, CALL_FUNCTION, COMMUNICATION, SYSTEM_FAILURE, CPIC, GATEWAY or CONNECTION. Links are by date and user (dumps do not store the destination).`, pageSize: 25 },
      { title: 'Destinations with failed RFC calls and mismatches', columns: [['DEST', 'Destination'], ['KIND', 'Queue type'], ['FAILURES', 'Failed entries'], ['LAST', 'Last failure'], ['LAST_MSG', 'Last error message'], ['DEFINED', 'Defined in SM59'], ['DUMPS', 'Linked dumps'], ['MISMATCH', 'Mismatch / missing link']], rows: destRows, note: `Live ARFCSSTATE (error states ${trfcErrorStates().join(', ')} as defined in the SM58 program), TRFCQOUT/TRFCQIN (state not READY) and RFCDES.`, pageSize: 25 }
    ],
    facts: { dumps_30_days: dumps.length, rfc_related_dumps: rfcDumps.length, rfc_dump_rows: rel.slice(0, 10), failing_destinations: destRows.slice(0, 15), destinations_defined: dests.length }
  };
}

async function syslogCount(c: Ctx): Promise<Built> {
  const log = await collectEccSystemLog(/\b(today|yesterday|last \d+ days?|week|\d{4}-\d\d-\d\d)\b/i.test(c.query) ? c.query : 'last 7 days', c.upd, AGENT);
  const lv = countBy(log.entries, e => e.LEVEL);
  const grouped = groupSysLog(log.entries);
  return {
    sections: [{ title: `SM21 system log \u2014 complete counts (${log.period.label})`, columns: [['MSGID', 'Message ID'], ['COUNT', 'Count'], ['MESSAGE', 'Message text (latest)'], ['CLASS', 'Problem class'], ['RATING', 'Rating'], ['USERS', 'Users'], ['FIRST', 'First'], ['LAST', 'Last']], rows: grouped.slice(0, 100), stats: [{ label: 'All entries (complete)', value: fmt(log.entries.length) }, { label: 'Errors', value: fmt(lv.get('error') || 0) }, { label: 'Warnings', value: fmt(lv.get('warning') || 0) }, { label: 'Other', value: fmt(lv.get('other') || 0) }], note: `Counts are over ALL ${fmt(log.entries.length)} entries (${fmt(log.recordsRead)} raw records incl. parameter/continuation records) read with RSLG_READ_SLG from ${log.instances.join(', ')}, covering ${log.covered}; the table lists the first 100 of ${fmt(grouped.length)} message IDs.`, pageSize: 25 }],
    facts: { total_entries: log.entries.length, raw_records: log.recordsRead, errors: lv.get('error') || 0, warnings: lv.get('warning') || 0, other: lv.get('other') || 0, message_ids: grouped.length, covered: log.covered, top_messages: grouped.slice(0, 10) }
  };
}

function wpTop(c: Ctx): Built {
  c.upd(AGENT, 'Reading the work process table of every application server (SM50, TH_WPINFO)...');
  const inst = eccServerInstances();
  const wps = readWorkProcesses(inst);
  const busy = (w: Wp) => !/^waiting$/i.test(w.WP_STATUS || '');
  const rows = wps.map(w => ({ SERVER: w.SERVER, NO: w.WP_NO, TYPE: w.WP_TYP, PID: w.WP_PID, STATUS: w.WP_STATUS, REASON: w.WP_WAITING || w.WP_WAITINF || '', RUNTIME_S: n0(w.WP_ELTIME), CPU: w.WP_CPU, CLIENT: w.WP_MANDT, USER: w.WP_BNAME, REPORT: w.WP_REPORT, ACTION: w.WP_ACTION, TABLE: w.WP_TABLE, ERRORS: w.WP_DUMPS, RESTART: w.WP_RESTART }))
    .sort((a, b) => Number(busy(wps.find(x => x.SERVER === b.SERVER && x.WP_NO === b.NO)!)) - Number(busy(wps.find(x => x.SERVER === a.SERVER && x.WP_NO === a.NO)!)) || b.RUNTIME_S - a.RUNTIME_S || n0(b.ERRORS) - n0(a.ERRORS));
  const byType = countBy(wps, w => w.WP_TYP); const byStatus = countBy(wps, w => w.WP_STATUS);
  return {
    sections: [
      { title: 'Top 20 work processes (busy first, then longest runtime, then errors)', columns: [['SERVER', 'Server'], ['NO', 'No.'], ['TYPE', 'Type'], ['STATUS', 'Status'], ['REASON', 'Reason'], ['RUNTIME_S', 'Runtime (s)'], ['CPU', 'CPU'], ['CLIENT', 'Client'], ['USER', 'User'], ['REPORT', 'Report'], ['ACTION', 'Action'], ['TABLE', 'Table'], ['ERRORS', 'Errors'], ['RESTART', 'Restart']], rows: rows.slice(0, 20), stats: [{ label: 'Work processes', value: fmt(wps.length) }, { label: 'Busy now', value: fmt(wps.filter(busy).length) }, ...[...byType.entries()].map(([k, v]) => ({ label: k, value: fmt(v) }))], note: `Live TH_WPINFO (SM50) on ${inst.join(', ')}. A work process has no business value; impact is shown by status, runtime, user/report and error count.` },
      { title: 'Work processes by type and status', columns: [['TYPE', 'Type'], ['STATUS', 'Status'], ['COUNT', 'Count']], rows: [...countBy(wps, w => `${w.WP_TYP}|${w.WP_STATUS}`).entries()].map(([k, v]) => ({ TYPE: k.split('|')[0], STATUS: k.split('|')[1], COUNT: v })), note: 'Live TH_WPINFO.' }
    ],
    facts: { servers: inst, total: wps.length, by_type: Object.fromEntries(byType), by_status: Object.fromEntries(byStatus), top20: rows.slice(0, 20) }
  };
}

function locks(c: Ctx): Built {
  c.upd(AGENT, 'Reading the lock table of all clients (SM12, ENQUEUE_READ)...');
  const all = readLocks();
  const modes = domainTexts('ENQMODE');
  const tokens = [...new Set((c.query.match(/\b[A-Z][A-Z0-9_/]{2,29}\b|\b\d{4,}\b/g) || []).filter(t => !/^(ECC|SAP|SM12)$/.test(t)))];
  const filtered = tokens.length ? all.filter(l => tokens.some(t => l.GNAME.includes(t) || l.GARG.includes(t) || l.GUNAME === t)) : all;
  const tables = [...new Set(all.map(l => l.GNAME))];
  const tableText = new Map(tables.length && spras() ? readIn('DD02T', ['TABNAME', 'DDTEXT'], 'TABNAME', tables, `DDLANGUAGE = ${quote(spras())}`).map(t => [t.TABNAME, t.DDTEXT]) : []);
  const rows = filtered.map(l => {
    const age = c.now.time && l.GTDATE ? secondsBetween(l.GTDATE.replace(/-/g, ''), l.GTTIME.replace(/:/g, ''), c.now.date, c.now.time) : -1;
    const owner = n0(l.GUSEVB) > 0 ? 'Held by the update task (V1/V2 update still running or failed \u2014 check SM13)' : n0(l.GUSE) > 0 ? 'Held by a dialog/background session' : '';
    return { TABLE: l.GNAME, TABLE_TEXT: tableText.get(l.GNAME) || '', ARGUMENT: l.GARG, MODE: `${l.GMODE} \u2014 ${modes.get(l.GMODE) || ''}`, USER: l.GUNAME, CLIENT: l.GCLIENT, TCODE: l.GTCODE, SINCE: `${l.GTDATE} ${l.GTTIME}`, AGE: age >= 0 ? dur(age) : '', OWNER: owner, PLAIN: `${l.GUNAME} has a ${(modes.get(l.GMODE) || l.GMODE).toLowerCase()} on ${tableText.get(l.GNAME) || l.GNAME} (${l.GARG.trim()}) via ${l.GTCODE || 'a program'}; other users cannot change this object until it is released.` };
  });
  return {
    sections: [{ title: tokens.length ? `Lock entries for ${tokens.join(', ')}` : 'All current lock entries (SM12)', columns: [['TABLE', 'Lock table'], ['TABLE_TEXT', 'Description'], ['ARGUMENT', 'Locked object (argument)'], ['MODE', 'Lock mode'], ['USER', 'User'], ['CLIENT', 'Client'], ['TCODE', 'T-code'], ['SINCE', 'Since (enqueue server time)'], ['AGE', 'Age'], ['OWNER', 'Held by'], ['PLAIN', 'In plain language']], rows, stats: [{ label: 'Locks (all clients)', value: fmt(all.length) }, { label: tokens.length ? `Matching ${tokens.join(', ')}` : 'Shown', value: fmt(rows.length) }], note: `Live ENQUEUE_READ (all clients). Lock mode texts are the values of domain ENQMODE (DD07T).${tokens.length ? '' : ' No business object was named in the question, so all locks are listed; name a table, document number or user to filter.'}` }],
    facts: { locks_total: all.length, filter: tokens, locks: rows.slice(0, 30), mode_texts: Object.fromEntries(modes) }
  };
}

function lockTrend(c: Ctx): Built {
  const from = `${addDays(monthStart(c.now.date), -335).slice(0, 6)}01`;
  c.upd(AGENT, `Reading current locks (ENQUEUE_READ) and lock-related short dumps since ${fd(from)} (SNAP)...`);
  const current = readLocks();
  const dumps = readDumps(from, c.now.date);
  const LOCK = /ENQUEUE|LOCK|DEADLOCK|FOREIGN_LOCK/i;
  const months: string[] = []; for (let m = from; m <= c.now.date; m = `${addDays(`${m.slice(0, 6)}28`, 5).slice(0, 6)}01`) months.push(m.slice(0, 6));
  const rows = months.map(m => { const d = dumps.filter(x => x.DATE.replace(/-/g, '').startsWith(m)); const l = d.filter(x => LOCK.test(x.ERROR) || LOCK.test(x.EXCEPTION)); return { MONTH: `${m.slice(0, 4)}-${m.slice(4, 6)}`, LOCK_DUMPS: l.length, ALL_DUMPS: d.length, ERRORS: [...new Set(l.map(x => x.ERROR))].join(', ') }; });
  const vals = rows.map(r => r.LOCK_DUMPS); const mean = vals.reduce((a, b) => a + b, 0) / (vals.length || 1);
  rows.forEach((r, i) => Object.assign(r, { FLAG: i && vals[i] > Math.max(2 * mean, vals[i - 1] * 2, 1) ? 'Spike' : i && vals[i - 1] > 0 && vals[i] < vals[i - 1] / 2 ? 'Decline' : '' }));
  return {
    sections: [
      { title: 'Lock-related short dumps per month (last 12 months)', columns: [['MONTH', 'Month'], ['LOCK_DUMPS', 'Lock-related dumps'], ['ALL_DUMPS', 'All dumps'], ['ERRORS', 'Runtime errors'], ['FLAG', 'Significant change']], rows, stats: [{ label: 'Current lock entries', value: fmt(current.length) }, { label: 'Lock-related dumps (12 months)', value: fmt(vals.reduce((a, b) => a + b, 0)) }, { label: 'All dumps (12 months)', value: fmt(dumps.length) }], note: `ECC keeps the lock table (SM12) only in enqueue server memory; there is no stored lock history, so a lock-count trend cannot be read. The trend uses the live, stored evidence instead: SNAP dumps since ${fd(from)} whose runtime error or exception mentions ENQUEUE/LOCK/DEADLOCK, plus the current lock count (ENQUEUE_READ).` },
      { title: 'Current lock entries', columns: [['GNAME', 'Lock table'], ['GARG', 'Argument'], ['GMODE', 'Mode'], ['GUNAME', 'User'], ['GCLIENT', 'Client'], ['GTCODE', 'T-code'], ['GTDATE', 'Date'], ['GTTIME', 'Time']], rows: current, note: 'Live ENQUEUE_READ.' }
    ],
    facts: { current_locks: current.length, monthly_lock_dumps: rows, note: 'No lock history is stored in ECC; trend is from lock-related dumps.' }
  };
}

function readSpool(c: Ctx) {
  c.upd(AGENT, 'Reading spool requests (TSP01), output requests (TSP02) and output devices (TSP03)...');
  const spool = readAll('TSP01', ['RQIDENT', 'RQCLIENT', 'RQOWNER', 'RQCRETIME', 'RQDELTIME', 'RQDEST', 'RQ0NAME', 'RQ1NAME', 'RQ2NAME', 'RQPJREQ', 'RQPJDONE', 'RQPJSERR', 'RQPJHERR', 'RQFINAL', 'RQTITLE'], `RQIDENT > 0`).rows;
  const out = readAll('TSP02', ['PJIDENT', 'PJNUMMER', 'PJSTATUS', 'PJDEST', 'PJCREATIME', 'PJINFOMSG'], `PJIDENT > 0`).rows;
  const devices = readAll('TSP03', ['PADEST', 'PATYPE', 'PAMETHOD', 'PAHOST'], `PADEST <> ''`).rows;
  return { spool, out, devices };
}
function spoolAnomalies(c: Ctx): Built {
  const { spool, out, devices } = readSpool(c);
  const dev = new Set(devices.map(d => d.PADEST));
  const outBy = new Map<string, Row[]>(); for (const o of out) outBy.set(o.PJIDENT, [...(outBy.get(o.PJIDENT) || []), o]);
  const nowStamp = `${c.now.date}${c.now.time || '000000'}`;
  const rows = spool.map(s => {
    const issues: string[] = [];
    const req = n0(s.RQPJREQ), done = n0(s.RQPJDONE), err = n0(s.RQPJSERR) + n0(s.RQPJHERR);
    if (err) issues.push(`Output errors (${err})`);
    if (s.RQDEST && !dev.has(s.RQDEST)) issues.push(`Device ${s.RQDEST} not defined (SPAD)`);
    if (!s.RQDEST) issues.push('No output device');
    if (!s.RQOWNER) issues.push('No owner');
    if (s.RQDELTIME && /^\d{8}/.test(s.RQDELTIME) && s.RQDELTIME.slice(0, 14) < nowStamp) issues.push(`Past deletion date ${fd(s.RQDELTIME)} (not deleted \u2014 RSPO0041/RSPO1041 not removing it)`);
    if (done > req) issues.push('More output requests done than requested');
    if (req > 0 && !outBy.has(s.RQIDENT)) issues.push('Output requested but no output request record (TSP02)');
    if (req === 0 && outBy.has(s.RQIDENT)) issues.push('Output request exists but spool shows none requested');
    return { SPOOL: s.RQIDENT, CLIENT: s.RQCLIENT, OWNER: s.RQOWNER, CREATED: fd(s.RQCRETIME), DEVICE: s.RQDEST, NAME: [s.RQ0NAME, s.RQ1NAME, s.RQ2NAME].filter(Boolean).join(' '), STATUS: spoolStatus(s), ISSUES: issues.join('; ') };
  }).filter(r => r.ISSUES);
  const cat = new Map<string, number>(); for (const r of rows) for (const i of r.ISSUES.split('; ')) { const k = i.replace(/\s*\(.*$/, '').replace(/ \S+ not defined/, ' not defined').replace(/ \d{4}-\d\d-\d\d.*/, ''); cat.set(k, (cat.get(k) || 0) + 1); }
  return {
    sections: [
      { title: 'Spool requests with unusual values, missing data or inconsistent status', columns: [['SPOOL', 'Spool request'], ['CLIENT', 'Client'], ['OWNER', 'Owner'], ['CREATED', 'Created'], ['DEVICE', 'Device'], ['NAME', 'Name'], ['STATUS', 'Output status'], ['ISSUES', 'Issues found']], rows: rows.sort((a, b) => b.CREATED.localeCompare(a.CREATED)), stats: [{ label: 'Spool requests', value: fmt(spool.length) }, { label: 'With issues', value: fmt(rows.length) }, { label: 'Output requests (TSP02)', value: fmt(out.length) }, { label: 'Output devices', value: fmt(devices.length) }], note: 'Live TSP01/TSP02/TSP03, all spool requests. Output status is derived from the request counters (requested, done, soft/hard errors).', pageSize: 25 },
      { title: 'Issues by type', columns: [['ISSUE', 'Issue'], ['COUNT', 'Spool requests']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ ISSUE: k, COUNT: v })), note: 'Live TSP01/TSP02/TSP03.' }
    ],
    facts: { spool_total: spool.length, with_issues: rows.length, by_issue: Object.fromEntries(cat), examples: rows.slice(0, 10) }
  };
}
function spoolExceptions(c: Ctx): Built {
  const { spool, devices } = readSpool(c);
  const dev = new Set(devices.map(d => d.PADEST));
  const clients = new Set(readAll('T000', ['MANDT'], `MANDT <> ''`).rows.map(r => r.MANDT));
  const owners = readUsers([...new Set(spool.map(s => s.RQOWNER))]);
  c.upd(AGENT, 'Checking job print parameters (TBTCP) against output devices (TSP03)...');
  const stepDevices = readAll('TBTCP', ['PDEST'], `PDEST <> '' AND SDLDATE >= ${quote(addDays(c.now.date, -30))}`).rows;
  const missingStepDev = [...countBy(stepDevices.filter(s => !dev.has(s.PDEST)), s => s.PDEST).entries()];
  const rows = spool.map(s => {
    const ex: string[] = [];
    if (s.RQDEST && !dev.has(s.RQDEST)) ex.push(`Output device ${s.RQDEST} is not configured in SPAD (TSP03)`);
    if (s.RQCLIENT && !clients.has(s.RQCLIENT)) ex.push(`Client ${s.RQCLIENT} does not exist (T000)`);
    if (s.RQOWNER && !owners.has(s.RQOWNER)) ex.push(`Owner ${s.RQOWNER} does not exist (USR02)`);
    else if (owners.get(s.RQOWNER) && userProblem(owners.get(s.RQOWNER), c.now.date)) ex.push(`Owner ${s.RQOWNER}: ${userProblem(owners.get(s.RQOWNER), c.now.date)}`);
    if (n0(s.RQPJSERR) + n0(s.RQPJHERR)) ex.push('Output failed on the device');
    return { SPOOL: s.RQIDENT, CLIENT: s.RQCLIENT, OWNER: s.RQOWNER, CREATED: fd(s.RQCRETIME), DEVICE: s.RQDEST, NAME: [s.RQ0NAME, s.RQ1NAME, s.RQ2NAME].filter(Boolean).join(' '), EXCEPTION: ex.join('; ') };
  }).filter(r => r.EXCEPTION);
  return {
    sections: [
      { title: 'Spool requests that do not match the configuration', columns: [['SPOOL', 'Spool request'], ['CLIENT', 'Client'], ['OWNER', 'Owner'], ['CREATED', 'Created'], ['DEVICE', 'Device'], ['NAME', 'Name'], ['EXCEPTION', 'Exception']], rows: rows.sort((a, b) => b.CREATED.localeCompare(a.CREATED)), stats: [{ label: 'Spool requests', value: fmt(spool.length) }, { label: 'Exceptions', value: fmt(rows.length) }, { label: 'Devices configured', value: fmt(devices.length) }, { label: 'Job steps printing to undefined devices (30 days)', value: fmt(missingStepDev.reduce((a, b) => a + b[1], 0)) }], note: 'Live TSP01 checked against TSP03 (SPAD devices), T000 (clients) and USR02 (owners).', pageSize: 25 },
      { title: 'Background job steps printing to devices that are not configured (last 30 days)', columns: [['DEVICE', 'Device'], ['STEPS', 'Job steps']], rows: missingStepDev.map(([d, n]) => ({ DEVICE: d, STEPS: n })), note: 'Live TBTCP print parameters vs TSP03.' }
    ],
    facts: { spool_total: spool.length, exceptions: rows.length, examples: rows.slice(0, 12), job_steps_with_missing_devices: Object.fromEntries(missingStepDev) }
  };
}

function rfcAttention(c: Ctx): Built {
  c.upd(AGENT, 'Reading RFC destinations (SM59, RFCDES) and failed tRFC/qRFC calls (SM58, SMQ1, SMQ2)...');
  const { dests, arfc, qout, qin } = readRfc();
  const types = fieldValueTexts('RFCDES', 'RFCTYPE');
  const defined = new Map(dests.map(d => [d.RFCDEST, d]));
  const fails = [...arfc.map(a => ({ DEST: a.ARFCDEST, STATE: a.ARFCSTATE, DATE: a.ARFCDATUM, MSG: a.ARFCMSG, KIND: 'tRFC (SM58)' })), ...qout.map(a => ({ DEST: a.DEST, STATE: a.QSTATE, DATE: a.QRFCDATUM, MSG: a.ERRMESS, KIND: 'qRFC out (SMQ1)' })), ...qin.map(a => ({ DEST: a.DEST, STATE: a.QSTATE, DATE: a.QRFCDATUM, MSG: a.ERRMESS, KIND: 'qRFC in (SMQ2)' }))];
  const byDest = new Map<string, any>();
  for (const f of fails) {
    const g = byDest.get(f.DEST) || { DEST: f.DEST, TYPE: '', FAILURES: 0, STATES: new Set<string>(), KINDS: new Set<string>(), LAST: '', LAST_MSG: '', ISSUE: '' };
    g.FAILURES++; g.STATES.add(f.STATE); g.KINDS.add(f.KIND); if (f.DATE > g.LAST) { g.LAST = f.DATE; g.LAST_MSG = f.MSG; }
    byDest.set(f.DEST, g);
  }
  const recent = addDays(c.now.date, -30);
  const rows = [...byDest.values()].map(g => {
    const d = defined.get(g.DEST);
    const prio = !d ? 'High' : g.LAST >= recent ? 'High' : g.LAST >= addDays(c.now.date, -365) ? 'Medium' : 'Low';
    return { DEST: g.DEST, TYPE: d ? `${d.RFCTYPE} \u2014 ${types.get(d.RFCTYPE) || ''}` : 'Not defined in SM59', FAILURES: g.FAILURES, STATES: [...g.STATES].join(', '), QUEUES: [...g.KINDS].join(', '), LAST: fd(g.LAST), LAST_MSG: g.LAST_MSG, PRIORITY: prio, ISSUE: !d ? 'Calls are queued to a destination that does not exist' : g.LAST >= recent ? 'Failed calls in the last 30 days' : 'Old failed calls never reprocessed or deleted' };
  });
  for (const d of dests) {
    if (byDest.has(d.RFCDEST)) continue;
    const o = d.RFCOPTIONS || '';
    if (d.RFCTYPE === '3' && !/(^|,)H=/.test(o) && !/(^|,)M=/.test(o) && !/(^|,)G=/.test(o)) rows.push({ DEST: d.RFCDEST, TYPE: `3 \u2014 ${types.get('3') || ''}`, FAILURES: 0, STATES: '', QUEUES: '', LAST: '', LAST_MSG: '', PRIORITY: 'Medium', ISSUE: 'ABAP connection without target host or message server' });
  }
  const order = { High: 0, Medium: 1, Low: 2 } as Record<string, number>;
  rows.sort((a, b) => order[a.PRIORITY] - order[b.PRIORITY] || b.LAST.localeCompare(a.LAST) || b.FAILURES - a.FAILURES);
  return {
    sections: [
      { title: 'RFC destinations that need attention', columns: [['PRIORITY', 'Priority'], ['DEST', 'Destination'], ['TYPE', 'Connection type'], ['ISSUE', 'Issue'], ['FAILURES', 'Failed entries'], ['STATES', 'States'], ['QUEUES', 'Where'], ['LAST', 'Last failure'], ['LAST_MSG', 'Last error message']], rows, stats: [{ label: 'Destinations (SM59)', value: fmt(dests.length) }, { label: 'Need attention', value: fmt(rows.length) }, { label: 'High priority', value: fmt(rows.filter(r => r.PRIORITY === 'High').length) }, { label: 'Failed RFC entries', value: fmt(fails.length) }], note: `Live RFCDES, ARFCSSTATE (error states ${trfcErrorStates().join(', ')} as defined in the SM58 program), TRFCQOUT and TRFCQIN (state not READY). Priority: High = destination missing or failures in the last 30 days (since ${fd(recent)}); Medium = failures within a year or incomplete ABAP connection; Low = older failures. A live connection test (SM59) is not run.`, pageSize: 25 },
      { title: 'Destinations by connection type', columns: [['TYPE', 'Connection type'], ['COUNT', 'Destinations']], rows: [...countBy(dests, d => d.RFCTYPE).entries()].map(([k, v]) => ({ TYPE: `${k} \u2014 ${types.get(k) || ''}`, COUNT: v })), note: 'Live RFCDES; type texts from DD07T.' }
    ],
    facts: { destinations: dests.length, attention: rows.slice(0, 15), failed_entries: fails.length }
  };
}

function readTransports(c: Ctx, days: number) {
  const from = addDays(c.now.date, -(days - 1));
  c.upd(AGENT, `Reading transport requests since ${fd(from)} (E070, E07T, E071) and import logs (TPALOG)...`);
  const reqs = readAll('E070', ['TRKORR', 'TRFUNCTION', 'TRSTATUS', 'AS4USER', 'AS4DATE', 'AS4TIME', 'STRKORR', 'TARSYSTEM', 'KORRDEV'], `AS4DATE >= ${quote(from)}`).rows;
  const top = reqs.filter(r => !r.STRKORR);
  const texts = new Map(spras() ? readIn('E07T', ['TRKORR', 'AS4TEXT'], 'TRKORR', top.map(r => r.TRKORR), `LANGU = ${quote(spras())}`).map(t => [t.TRKORR, t.AS4TEXT]) : []);
  const objs = readIn('E071', ['TRKORR', 'PGMID', 'OBJECT', 'OBJ_NAME'], 'TRKORR', reqs.map(r => r.TRKORR));
  const logs = readIn('TPALOG', ['TRKORR', 'TRSTEP', 'RETCODE', 'TRTIME', 'TARSYSTEM', 'TRCLI'], 'TRKORR', top.map(r => r.TRKORR));
  const fn = fieldValueTexts('E070', 'TRFUNCTION'), st = fieldValueTexts('E070', 'TRSTATUS');
  return { from, reqs, top, texts, objs, logs, fn, st };
}
function transportProblems(c: Ctx): Built {
  const t = readTransports(c, 90);
  const objCount = new Map<string, Set<string>>();
  const parentOf = new Map(t.reqs.map(r => [r.TRKORR, r.STRKORR || r.TRKORR]));
  for (const o of t.objs) { const k = `${o.PGMID} ${o.OBJECT} ${o.OBJ_NAME}`; objCount.set(k, (objCount.get(k) || new Set()).add(parentOf.get(o.TRKORR) || o.TRKORR)); }
  const recurring = [...objCount.entries()].filter(([, s]) => s.size >= 3).sort((a, b) => b[1].size - a[1].size).slice(0, 50).map(([k, s]) => ({ OBJECT: k, REQUESTS: s.size, REQUEST_LIST: [...s].slice(0, 8).join(', ') }));
  const importErr = t.logs.filter(l => n0(l.RETCODE) >= 8).map(l => ({ TRKORR: l.TRKORR, STEP: l.TRSTEP, RC: l.RETCODE, TIME: fd(l.TRTIME), TARGET: l.TARSYSTEM }));
  const modifiable = t.top.filter(r => /^[DL]$/.test(r.TRSTATUS) && r.AS4DATE < addDays(c.now.date, -14)).map(r => ({ TRKORR: r.TRKORR, TYPE: t.fn.get(r.TRFUNCTION) || r.TRFUNCTION, STATUS: t.st.get(r.TRSTATUS) || r.TRSTATUS, OWNER: r.AS4USER, LAST_CHANGED: fd(r.AS4DATE), TEXT: t.texts.get(r.TRKORR) || '' }));
  const withObjs = new Set(t.objs.map(o => parentOf.get(o.TRKORR) || o.TRKORR));
  const empty = t.top.filter(r => !withObjs.has(r.TRKORR)).map(r => ({ TRKORR: r.TRKORR, TYPE: t.fn.get(r.TRFUNCTION) || r.TRFUNCTION, STATUS: t.st.get(r.TRSTATUS) || r.TRSTATUS, OWNER: r.AS4USER, LAST_CHANGED: fd(r.AS4DATE), TEXT: t.texts.get(r.TRKORR) || '' }));
  const released = t.top.filter(r => /^[RN]$/.test(r.TRSTATUS));
  const imported = new Set(t.logs.map(l => l.TRKORR));
  const notImported = released.filter(r => !imported.has(r.TRKORR)).length;
  const ownerRepeat = [...countBy(recurring.flatMap(r => r.REQUEST_LIST.split(', ').map(k => t.reqs.find(x => x.TRKORR === k)?.AS4USER || '')), u => u).entries()].filter(([u]) => u);
  return {
    sections: [
      { title: 'Objects changed again and again (in 3 or more requests, last 90 days)', columns: [['OBJECT', 'Object (PGMID type name)'], ['REQUESTS', 'Requests'], ['REQUEST_LIST', 'Requests (first 8)']], rows: recurring, stats: [{ label: 'Requests (90 days)', value: fmt(t.top.length) }, { label: 'Tasks', value: fmt(t.reqs.length - t.top.length) }, { label: 'Recurring objects', value: fmt(recurring.length) }, { label: 'Import errors (RC \u2265 8)', value: fmt(importErr.length) }, { label: 'Released, no import logged', value: fmt(notImported) }], note: `Live E070/E071 since ${fd(t.from)}; tasks are counted under their request.`, pageSize: 25 },
      { title: 'Import errors (return code 8 or higher)', columns: [['TRKORR', 'Request'], ['STEP', 'Step'], ['RC', 'Return code'], ['TIME', 'Date'], ['TARGET', 'Target system']], rows: importErr, note: `Live TPALOG: ${fmt(t.logs.length)} import log entries for these requests.` },
      { title: 'Requests still modifiable after more than 14 days', columns: [['TRKORR', 'Request'], ['TYPE', 'Type'], ['STATUS', 'Status'], ['OWNER', 'Owner'], ['LAST_CHANGED', 'Last changed'], ['TEXT', 'Description']], rows: modifiable, note: 'Live E070/E07T; type and status texts from DD07T.', pageSize: 25 },
      { title: 'Requests without any objects', columns: [['TRKORR', 'Request'], ['TYPE', 'Type'], ['STATUS', 'Status'], ['OWNER', 'Owner'], ['LAST_CHANGED', 'Last changed'], ['TEXT', 'Description']], rows: empty, note: 'Live E070/E071.', pageSize: 25 }
    ],
    facts: { requests_90d: t.top.length, tasks: t.reqs.length - t.top.length, recurring_objects: recurring.slice(0, 10), owners_of_recurring_changes: Object.fromEntries(ownerRepeat), import_errors: importErr.length, import_log_entries: t.logs.length, released_without_import_log: notImported, modifiable_over_14_days: modifiable.length, empty_requests: empty.length }
  };
}
function transportEvidence(c: Ctx): Built {
  const t = readTransports(c, 90);
  const objN = countBy(t.objs, o => t.reqs.find(r => r.TRKORR === o.TRKORR)?.STRKORR || o.TRKORR);
  const tasks = countBy(t.reqs.filter(r => r.STRKORR), r => r.STRKORR);
  const lastLog = new Map<string, Row>(); for (const l of t.logs) if (!lastLog.has(l.TRKORR) || l.TRTIME > lastLog.get(l.TRKORR)!.TRTIME) lastLog.set(l.TRKORR, l);
  const rows = t.top.sort((a, b) => `${b.AS4DATE}${b.AS4TIME}`.localeCompare(`${a.AS4DATE}${a.AS4TIME}`)).map(r => ({ TRKORR: r.TRKORR, TYPE: `${r.TRFUNCTION} \u2014 ${t.fn.get(r.TRFUNCTION) || ''}`, STATUS: `${r.TRSTATUS} \u2014 ${t.st.get(r.TRSTATUS) || ''}`, OWNER: r.AS4USER, DATE: `${fd(r.AS4DATE)} ${ft(r.AS4TIME)}`, TARGET: r.TARSYSTEM, PACKAGE_LAYER: r.KORRDEV, TASKS: tasks.get(r.TRKORR) || 0, OBJECTS: objN.get(r.TRKORR) || 0, IMPORT: lastLog.has(r.TRKORR) ? `${lastLog.get(r.TRKORR)!.TARSYSTEM} RC ${lastLog.get(r.TRKORR)!.RETCODE}` : 'No import logged', TEXT: t.texts.get(r.TRKORR) || '', SOURCE: 'E070 / E07T / E071 / TPALOG' }));
  return {
    sections: [{ title: 'Transport requests \u2014 last 90 days (source evidence)', columns: [['TRKORR', 'Request number'], ['TYPE', 'Type'], ['STATUS', 'Status'], ['OWNER', 'Owner'], ['DATE', 'Last changed'], ['TARGET', 'Target'], ['PACKAGE_LAYER', 'Category'], ['TASKS', 'Tasks'], ['OBJECTS', 'Objects'], ['IMPORT', 'Latest import (TPALOG)'], ['TEXT', 'Description'], ['SOURCE', 'Source tables']], rows, stats: [{ label: 'Requests', value: fmt(rows.length) }, ...[...countBy(t.top, r => t.st.get(r.TRSTATUS) || r.TRSTATUS).entries()].map(([k, v]) => ({ label: k, value: fmt(v) }))], note: `Live E070 (header: number, type, status, owner, date, target), E07T (description), E071 (objects) and TPALOG (imports) since ${fd(t.from)}. Transports have no organizational fields such as company code or plant.`, pageSize: 25 }],
    facts: { requests: rows.length, by_status: Object.fromEntries(countBy(t.top, r => t.st.get(r.TRSTATUS) || r.TRSTATUS)), by_type: Object.fromEntries(countBy(t.top, r => t.fn.get(r.TRFUNCTION) || r.TRFUNCTION)), latest: rows.slice(0, 10), import_log_entries: t.logs.length }
  };
}

function parseRange(c: Ctx): { from: string; to: string; label: string } {
  const iso = [...c.query.matchAll(/\b(20\d\d)-(\d\d)-(\d\d)\b/g)].map(m => `${m[1]}${m[2]}${m[3]}`).sort();
  if (iso.length >= 2) return { from: iso[0], to: iso[iso.length - 1], label: `${fd(iso[0])} to ${fd(iso[iso.length - 1])}` };
  if (iso.length === 1) return { from: iso[0], to: iso[0], label: fd(iso[0]) };
  const m = c.q.match(/\blast (\d{1,3}) days?\b/);
  const n = m ? Number(m[1]) : 7;
  return { from: addDays(c.now.date, -(n - 1)), to: c.now.date, label: `the last ${n} days (${fd(addDays(c.now.date, -(n - 1)))} to ${fd(c.now.date)})` };
}
function performance(c: Ctx, errorFocus: boolean): Built {
  const r = parseRange(c);
  c.upd(AGENT, `Reading ST03N workload data for ${r.label} (SWNC_COLLECTOR_GET_AGGREGATES, SWNCMONI), OS monitor (OSMON) and live work processes...`);
  const attempts: { SOURCE: string; REQUEST: string; RESULT: string }[] = [];
  let workloadRows: Record<string, string | number>[] = [];
  for (let d = r.from, i = 0; d <= r.to && i < 31; d = addDays(d, 1), i++) {
    try {
      const x = eccReadOnlyMonitorCall('SWNC_COLLECTOR_GET_AGGREGATES', { COMPONENT: 'TOTAL', PERIODTYPE: 'D', PERIODSTRT: fd(d) }, ['TASKTYPE', 'TIMES']);
      const tt = x.tables.TASKTYPE || [];
      attempts.push({ SOURCE: 'SWNC_COLLECTOR_GET_AGGREGATES (ST03N)', REQUEST: `TOTAL, day ${fd(d)}`, RESULT: `${tt.length} task type rows` });
      workloadRows.push(...tt.map(t => ({ DAY: fd(d), TASKTYPE: t.TASKTYPE, STEPS: n0(t.COUNT), RESP_MS: n0(t.COUNT) ? Math.round(n0(t.RESPTI) / n0(t.COUNT)) : 0, CPU_MS: n0(t.COUNT) ? Math.round(n0(t.CPUTI) / n0(t.COUNT)) : 0, DB_MS: n0(t.COUNT) ? Math.round(n0(t.READDIRTI) / n0(t.COUNT) + n0(t.READSEQTI) / n0(t.COUNT)) : 0 })));
    } catch (e) { attempts.push({ SOURCE: 'SWNC_COLLECTOR_GET_AGGREGATES (ST03N)', REQUEST: `TOTAL, day ${fd(d)}`, RESULT: `SAP exception ${sapException(e)}` }); }
  }
  const mon = readAll('SWNCMONI', ['PERIODTYPE', 'PERIODSTRT'], `PERIODSTRT >= '19000101'`).rows;
  const lastByType = new Map<string, string>(); for (const m of mon) if ((lastByType.get(m.PERIODTYPE) || '') < m.PERIODSTRT) lastByType.set(m.PERIODTYPE, m.PERIODSTRT);
  attempts.push({ SOURCE: 'SWNCMONI (stored ST03N aggregates)', REQUEST: 'latest stored period per period type', RESULT: lastByType.size ? [...lastByType.entries()].map(([k, v]) => `${k}: ${fd(v)}`).join(', ') : 'no stored workload data' });
  const wl = readAll('SAPWLSERV', ['NAME', 'HOST', 'LASTDAY'], `NAME <> ''`).rows;
  attempts.push({ SOURCE: 'SAPWLSERV (workload collector per server)', REQUEST: 'last collected day', RESULT: wl.map(w => `${w.NAME}: ${fd(w.LASTDAY)}`).join(', ') || 'no entries' });
  const os = readAll('OSMON', ['SERVER', 'ADATE', 'CPUUSERAVG', 'CPUSYSTAVG', 'CPUIDLEAVG', 'PAGINAVG', 'MAXSWAPSIZ', 'MINSWAPFRE'], `ADATE >= '19000101'`).rows.sort((a, b) => b.ADATE.localeCompare(a.ADATE));
  const osInRange = os.filter(o => o.ADATE >= r.from && o.ADATE <= r.to);
  attempts.push({ SOURCE: 'OSMON (saposcol daily OS history, ST06)', REQUEST: `days ${fd(r.from)}..${fd(r.to)}`, RESULT: osInRange.length ? `${osInRange.length} day rows` : `no rows in range; latest stored day ${fd(os[0]?.ADATE || '') || 'none'}` });
  const inst = eccServerInstances();
  const wps = readWorkProcesses(inst);
  const dumps = readDumps(r.from, r.to);
  const sections: Section[] = [
    { title: `System performance data sources for ${r.label}`, columns: [['SOURCE', 'Source'], ['REQUEST', 'Request'], ['RESULT', 'Result returned by ECC']], rows: attempts, stats: [{ label: 'ST03N days with data', value: fmt(new Set(workloadRows.map(w => w.DAY)).size) }, { label: 'Last ST03N day stored', value: fd(lastByType.get('D') || '') || 'none' }, { label: 'Work processes busy now', value: `${wps.filter(w => !/^waiting$/i.test(w.WP_STATUS)).length} of ${wps.length}` }, { label: `Short dumps (${r.label})`, value: fmt(dumps.length) }], note: 'Every row is the actual answer or SAP exception returned by ECC just now. Organisation, plant and company code do not apply to Basis performance data (it is recorded per server and task type).' }
  ];
  if (workloadRows.length) sections.push({ title: 'ST03N workload by day and task type', columns: [['DAY', 'Day'], ['TASKTYPE', 'Task type'], ['STEPS', 'Dialog steps'], ['RESP_MS', 'Avg response (ms)'], ['CPU_MS', 'Avg CPU (ms)'], ['DB_MS', 'Avg DB (ms)']], rows: workloadRows, note: 'Live SWNC_COLLECTOR_GET_AGGREGATES.', pageSize: 25 });
  sections.push({ title: 'Live state now: work processes by type and status (SM50)', columns: [['TYPE', 'Type'], ['STATUS', 'Status'], ['COUNT', 'Count']], rows: [...countBy(wps, w => `${w.WP_TYP}|${w.WP_STATUS}`).entries()].map(([k, v]) => ({ TYPE: k.split('|')[0], STATUS: k.split('|')[1], COUNT: v })), note: `Live TH_WPINFO on ${inst.join(', ')}.` });
  if (os.length) sections.push({ title: osInRange.length ? `OS monitor (OSMON) for ${r.label}` : 'OS monitor (OSMON): latest stored days', columns: [['SERVER', 'Server'], ['ADATE', 'Day'], ['CPUUSERAVG', 'CPU user %'], ['CPUSYSTAVG', 'CPU system %'], ['CPUIDLEAVG', 'CPU idle %'], ['PAGINAVG', 'Page-in avg'], ['MAXSWAPSIZ', 'Swap size'], ['MINSWAPFRE', 'Min free swap']], rows: (osInRange.length ? osInRange : os.slice(0, 10)).map(o => ({ ...o, ADATE: fd(o.ADATE) })), note: 'Live OSMON.' });
  sections.push({ title: `Short dumps in ${r.label} by error`, columns: [['ERROR', 'Runtime error'], ['PROGRAM', 'Program'], ['COUNT', 'Dumps'], ['USERS', 'Users'], ['FIRST', 'First'], ['LAST', 'Last']], rows: groupDumpRows(dumps), note: 'Live SNAP.' });
  return {
    sections,
    facts: { range: r.label, retrieval_results: attempts, workload_rows: workloadRows.slice(0, 20), work_processes: { total: wps.length, busy: wps.filter(w => !/^waiting$/i.test(w.WP_STATUS)).length }, dumps_in_range: dumps.length, os_latest: os[0] ? { day: fd(os[0].ADATE), cpu_user: os[0].CPUUSERAVG, cpu_idle: os[0].CPUIDLEAVG } : null, filters_not_applicable: 'organization, plant, company code' },
    style: errorFocus ? 'facts' : 'facts'
  };
}

async function appServers(c: Ctx, recommend: boolean): Promise<Built> {
  c.upd(AGENT, 'Collecting live evidence per application server (SM51, SM50, ST22, SM21, SM37)...');
  const inst = eccServerInstances();
  const wps = readWorkProcesses(inst);
  const dumps = readDumps(addDays(c.now.date, -6), c.now.date);
  const aborted = statusCode(jobStatusTexts(), 'aborted');
  const jobsToday = readJobs(`SDLSTRTDT = ${quote(c.now.date)}`).jobs;
  let log: SysLogRow[] = []; let logNote = '';
  try { const l = await collectEccSystemLog('yesterday and today', c.upd, AGENT); log = l.entries; logNote = `SM21 covers ${l.covered}.`; } catch (e) { logNote = `SM21 not readable: ${errText(e)}`; }
  const wl = readAll('SAPWLSERV', ['NAME', 'HOST', 'LASTDAY'], `NAME <> ''`).rows;
  const rows = inst.map(s => {
    const host = s.split('_')[0];
    const w = wps.filter(x => x.SERVER === s);
    const d = dumps.filter(x => x.HOST === s || x.HOST.startsWith(host));
    const dToday = d.filter(x => x.DATE === fd(c.now.date));
    const e = log.filter(x => x.INSTANCE === s && x.LEVEL === 'error');
    const j = jobsToday.filter(x => x.EXECSERVER === s);
    const ab = j.filter(x => x.STATUS === aborted).length;
    const stopped = w.filter(x => /stop|hold|ended|error/i.test(x.WP_STATUS)).length;
    const risk = stopped || dToday.length >= 10 || e.length >= 100 || ab >= 50 ? 'High' : dToday.length || e.length || ab || w.some(x => n0(x.WP_DUMPS)) ? 'Medium' : 'Low';
    const topErr = groupSysLog(e)[0];
    return { SERVER: s, RISK: risk, WP_TOTAL: w.length, WP_BUSY: w.filter(x => !/^waiting$/i.test(x.WP_STATUS)).length, WP_PROBLEM: stopped, WP_ERRORS: w.reduce((a, b) => a + n0(b.WP_DUMPS), 0), DUMPS_TODAY: dToday.length, DUMPS_7D: d.length, SM21_ERRORS: e.length, TOP_SM21: topErr ? `${topErr.MSGID} ${topErr.MESSAGE} (${topErr.COUNT})` : '', JOBS_TODAY: j.length, JOBS_ABORTED: ab, WORKLOAD_LAST_DAY: fd(wl.find(x => x.HOST === host || x.NAME.startsWith(host))?.LASTDAY || '') };
  }).sort((a, b) => ({ High: 0, Medium: 1, Low: 2 } as any)[a.RISK] - ({ High: 0, Medium: 1, Low: 2 } as any)[b.RISK] || b.SM21_ERRORS - a.SM21_ERRORS);
  return {
    sections: [{ title: 'Application servers ranked by operational risk (live evidence)', columns: [['SERVER', 'Server'], ['RISK', 'Risk'], ['WP_TOTAL', 'Work processes'], ['WP_BUSY', 'Busy'], ['WP_PROBLEM', 'Stopped/ended'], ['WP_ERRORS', 'WP errors'], ['DUMPS_TODAY', 'Dumps today'], ['DUMPS_7D', 'Dumps 7 days'], ['SM21_ERRORS', 'SM21 errors'], ['TOP_SM21', 'Top SM21 error'], ['JOBS_TODAY', 'Jobs today'], ['JOBS_ABORTED', 'Aborted today'], ['WORKLOAD_LAST_DAY', 'Last ST03N day']], rows, stats: [{ label: 'Application servers', value: fmt(inst.length) }, { label: 'High risk', value: fmt(rows.filter(r => r.RISK === 'High').length) }], note: `Live TH_SERVER_LIST, TH_WPINFO, SNAP, RSLG_READ_SLG and TBTCO. ${logNote} Risk rule (stated, not AI): High = a stopped/ended work process, \u226510 dumps today, \u2265100 SM21 errors or \u226550 aborted jobs today; Medium = any of these above zero; Low = none. Financial risk is not recorded in Basis data and is not estimated.` }],
    facts: { servers: rows, sm21_top_errors: groupSysLog(log.filter(x => x.LEVEL === 'error')).slice(0, 6), dumps_top: groupDumpRows(dumps).slice(0, 6) },
    style: recommend ? 'recommend' : 'facts'
  };
}

async function kernel(c: Ctx): Promise<Built> {
  c.upd(AGENT, 'Reading the kernel release and patch level (TH_SAPREL3), system info (RFC_SYSTEM_INFO), instances (SM51) and software components (CVERS)...');
  const info = await eccLiveSystemInfo();
  const k = eccReadOnlyMonitorCall('TH_SAPREL3', {}).scalars;
  let inst: string[] = []; let instNote = '';
  try { inst = eccServerInstances(); } catch (e) { instNote = `Instance list not readable: ${errText(e)}`; }
  const comps = readAll('CVERS', ['COMPONENT', 'RELEASE', 'EXTRELEASE', 'COMP_TYPE'], '').rows;
  const rows = [
    { ITEM: 'Kernel release', VALUE: k.KERN_REL || '', SOURCE: 'TH_SAPREL3-KERN_REL' },
    { ITEM: 'Kernel patch level', VALUE: k.KERN_PATCHLEVEL || '', SOURCE: 'TH_SAPREL3-KERN_PATCHLEVEL' },
    { ITEM: 'Kernel patch number', VALUE: k.KERN_PATCHNUMBER || '', SOURCE: 'TH_SAPREL3-KERN_PATCHNUMBER' },
    { ITEM: 'Kernel support level', VALUE: k.KERN_SUPPORTLEVEL || '', SOURCE: 'TH_SAPREL3-KERN_SUPPORTLEVEL' },
    { ITEM: 'Kernel source ID', VALUE: k.KERN_SOURCEID || '', SOURCE: 'TH_SAPREL3-KERN_SOURCEID' },
    { ITEM: 'Kernel compiled on (platform)', VALUE: k.KERN_COMP_ON || '', SOURCE: 'TH_SAPREL3-KERN_COMP_ON' },
    { ITEM: 'Kernel compile time', VALUE: k.KERN_COMP_TIME || '', SOURCE: 'TH_SAPREL3-KERN_COMP_TIME' },
    { ITEM: 'Database library (DBSL)', VALUE: k.KERN_DBLIB || '', SOURCE: 'TH_SAPREL3-KERN_DBLIB' },
    { ITEM: 'Kernel release (RFC)', VALUE: info?.RFCKERNRL || '', SOURCE: 'RFC_SYSTEM_INFO-RFCKERNRL' },
    { ITEM: 'SAP release (SAP_BASIS)', VALUE: info?.RFCSAPRL || '', SOURCE: 'RFC_SYSTEM_INFO-RFCSAPRL' },
    { ITEM: 'System ID', VALUE: info?.RFCSYSID || '', SOURCE: 'RFC_SYSTEM_INFO-RFCSYSID' },
    { ITEM: 'Database system / host', VALUE: [info?.RFCDBSYS, info?.RFCDBHOST].filter(Boolean).join(' / '), SOURCE: 'RFC_SYSTEM_INFO-RFCDBSYS/RFCDBHOST' },
    { ITEM: 'Operating system', VALUE: info?.RFCOPSYS || '', SOURCE: 'RFC_SYSTEM_INFO-RFCOPSYS' },
    { ITEM: 'Application server (answered this call)', VALUE: [info?.RFCDEST, info?.RFCHOST].filter(Boolean).join(' on host ') , SOURCE: 'RFC_SYSTEM_INFO-RFCDEST/RFCHOST' },
    { ITEM: 'Character set / Unicode code page', VALUE: info?.RFCCHARTYP || '', SOURCE: 'RFC_SYSTEM_INFO-RFCCHARTYP' },
    { ITEM: 'Time zone offset (seconds from UTC)', VALUE: info?.RFCTZONE || '', SOURCE: 'RFC_SYSTEM_INFO-RFCTZONE' },
    { ITEM: 'Application server instances', VALUE: inst.length ? `${inst.length}: ${inst.join(', ')}` : instNote, SOURCE: 'TH_SERVER_LIST (SM51)' }
  ].filter(r => r.VALUE !== '');
  const key = ['SAP_BASIS', 'SAP_ABA', 'SAP_APPL', 'SAP_HR', 'SAP_BW', 'EA-APPL', 'EA-FIN', 'SAP_FIN'];
  const compRows = comps.map(r => ({ COMPONENT: r.COMPONENT, RELEASE: r.RELEASE, SUPPORT_PACKAGE: r.EXTRELEASE, TYPE: r.COMP_TYPE })).sort((a, b) => (key.includes(a.COMPONENT) ? key.indexOf(a.COMPONENT) : 99) - (key.includes(b.COMPONENT) ? key.indexOf(b.COMPONENT) : 99) || a.COMPONENT.localeCompare(b.COMPONENT));
  return {
    sections: [
      { title: `ECC kernel details \u2014 ${c.sys}`, columns: [['ITEM', 'Item'], ['VALUE', 'Value'], ['SOURCE', 'ECC source']], rows, stats: [{ label: 'Kernel', value: `${k.KERN_REL || info?.RFCKERNRL || '?'} patch ${k.KERN_PATCHLEVEL || '?'}` }, { label: 'SAP_BASIS', value: info?.RFCSAPRL || '' }, { label: 'Database', value: info?.RFCDBSYS || '' }, { label: 'OS', value: info?.RFCOPSYS || '' }], note: `Live, read-only: TH_SAPREL3 (kernel of the application server that answered), RFC_SYSTEM_INFO via /sap/public/info, TH_SERVER_LIST. The latest kernel patch SAP has released is not stored in ECC and is not stated here (check SAP for Me / Software Download Center). ECC date ${fd(c.now.date)}.` },
      { title: 'Installed software components (SPAM/SAINT \u2014 CVERS)', columns: [['COMPONENT', 'Component'], ['RELEASE', 'Release'], ['SUPPORT_PACKAGE', 'Support package level'], ['TYPE', 'Type']], rows: compRows, stats: [{ label: 'Components', value: fmt(compRows.length) }], note: 'Live CVERS.', pageSize: 25 }
    ],
    facts: { kernel: k, system_info: info, instances: inst, key_components: compRows.filter(r => key.includes(r.COMPONENT)), components_total: compRows.length }
  };
}

function jobKpis(c: Ctx, days = 30) {
  const from = addDays(c.now.date, -(days - 1));
  c.upd(AGENT, `Reading ALL background jobs planned since ${fd(from)} (TBTCO) and table totals...`);
  const { jobs, truncated } = readJobs(`SDLSTRTDT BETWEEN ${quote(from)} AND ${quote(c.now.date)}`, 400_000, ['JOBNAME', 'STATUS', 'SDLSTRTDT']);
  return { from, jobs, truncated };
}
async function kpis(c: Ctx, report: boolean): Promise<Built> {
  const { from, jobs, truncated } = jobKpis(c);
  const totals = rowCounts(['TBTCO', 'SNAP', 'TSP01', 'RFCDES', 'E070']);
  const texts = jobStatusTexts(); const aborted = statusCode(texts, 'aborted'); const finished = statusCode(texts, 'finished');
  const inst = eccServerInstances(); const wps = readWorkProcesses(inst);
  const { dests, arfc, qout, qin } = readRfc();
  const recent = addDays(c.now.date, -30);
  const failingRecent = new Set([...arfc.filter(a => a.ARFCDATUM >= recent).map(a => a.ARFCDEST), ...qout.filter(a => a.QRFCDATUM >= recent).map(a => a.DEST), ...qin.filter(a => a.QRFCDATUM >= recent).map(a => a.DEST)]);
  const failingAll = new Set([...arfc.map(a => a.ARFCDEST), ...qout.map(a => a.DEST), ...qin.map(a => a.DEST)]);
  const dumps = readDumps(from, c.now.date);
  const ab = jobs.filter(j => j.STATUS === aborted).length; const fin = jobs.filter(j => j.STATUS === finished).length;
  const busy = wps.filter(w => !/^waiting$/i.test(w.WP_STATUS)).length;
  const kpiRows = [
    { AREA: 'Background jobs', KPI: `Jobs planned ${fd(from)}\u2013${fd(c.now.date)}`, VALUE: fmt(jobs.length), BASIS: `All TBTCO rows in the period${truncated ? ' (read limit reached)' : ''}; TBTCO holds ${fmt(totals.get('TBTCO') || 0)} jobs in total` },
    { AREA: 'Background jobs', KPI: 'Aborted', VALUE: `${fmt(ab)} (${pct(ab, jobs.length)})`, BASIS: `Status ${aborted}` },
    { AREA: 'Background jobs', KPI: 'Finished', VALUE: `${fmt(fin)} (${pct(fin, jobs.length)})`, BASIS: `Status ${finished}` },
    { AREA: 'Background jobs', KPI: 'Different job names', VALUE: fmt(new Set(jobs.map(j => j.JOBNAME)).size), BASIS: 'Distinct JOBNAME' },
    { AREA: 'Work processes', KPI: 'Configured', VALUE: fmt(wps.length), BASIS: `TH_WPINFO on ${inst.length} server(s)` },
    { AREA: 'Work processes', KPI: 'Busy now', VALUE: `${fmt(busy)} (${pct(busy, wps.length)})`, BASIS: 'Status not Waiting' },
    { AREA: 'Work processes', KPI: 'By type', VALUE: [...countBy(wps, w => w.WP_TYP).entries()].map(([k, v]) => `${k} ${v}`).join(', '), BASIS: 'TH_WPINFO' },
    { AREA: 'RFC destinations', KPI: 'Defined', VALUE: fmt(dests.length), BASIS: 'All RFCDES rows' },
    { AREA: 'RFC destinations', KPI: 'With failed calls (ever)', VALUE: fmt(failingAll.size), BASIS: 'ARFCSSTATE/TRFCQOUT/TRFCQIN' },
    { AREA: 'RFC destinations', KPI: 'With failed calls (last 30 days)', VALUE: fmt(failingRecent.size), BASIS: `Since ${fd(recent)}` },
    { AREA: 'Application servers', KPI: 'Active instances', VALUE: fmt(inst.length), BASIS: 'TH_SERVER_LIST' },
    { AREA: 'Short dumps', KPI: `Dumps ${fd(from)}\u2013${fd(c.now.date)}`, VALUE: fmt(dumps.length), BASIS: `All SNAP headers; SNAP holds ${fmt(totals.get('SNAP') || 0)} rows in total` }
  ];
  const perDay = new Map<string, { total: number; ab: number }>();
  for (const j of jobs) { const g = perDay.get(j.SDLSTRTDT) || { total: 0, ab: 0 }; g.total++; if (j.STATUS === aborted) g.ab++; perDay.set(j.SDLSTRTDT, g); }
  const topAborted = [...countBy(jobs.filter(j => j.STATUS === aborted), j => j.JOBNAME).entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  const share = [...countBy(jobs, j => j.STATUS_TEXT).entries()].sort((a, b) => b[1] - a[1]);
  const sections: Section[] = [{ title: 'Basis KPIs from all matching ECC records', columns: [['AREA', 'Area'], ['KPI', 'KPI'], ['VALUE', 'Value'], ['BASIS', 'Calculated from']], rows: kpiRows, note: `Every KPI is counted over the complete live dataset named in "Calculated from" (no sampling). ECC date ${fd(c.now.date)}.` }];
  const facts: Record<string, unknown> = { kpis: kpiRows, top_aborted_jobs: Object.fromEntries(topAborted) };
  let dashboard: any;
  if (report) {
    c.upd(AGENT, 'Adding exceptions: SM21 errors, spool errors, RFC failures and modifiable transports...');
    let sm21: ReturnType<typeof groupSysLog> = []; let sm21Note = '';
    try { const l = await collectEccSystemLog('yesterday and today', c.upd, AGENT); sm21 = groupSysLog(l.entries.filter(e => e.LEVEL === 'error')); sm21Note = l.covered; } catch (e) { sm21Note = errText(e); }
    const spoolErr = readAll('TSP01', ['RQIDENT', 'RQOWNER', 'RQCRETIME', 'RQDEST', 'RQPJSERR', 'RQPJHERR'], `RQPJSERR > 0 OR RQPJHERR > 0`).rows;
    const modifiable = readAll('E070', ['TRKORR', 'TRSTATUS', 'AS4USER', 'AS4DATE'], `STRKORR = '' AND TRSTATUS IN ('D','L') AND AS4DATE < ${quote(addDays(c.now.date, -14))} AND AS4DATE >= ${quote(addDays(c.now.date, -365))}`).rows;
    const exceptions = [
      ...topAborted.map(([n, v]) => ({ AREA: 'Background jobs', EXCEPTION: `Job ${n} aborted ${fmt(v)} times`, REFERENCE: `SM37 / TBTCO JOBNAME = ${n}`, PERIOD: `${fd(from)}\u2013${fd(c.now.date)}` })),
      ...sm21.slice(0, 10).map(g => ({ AREA: 'System log', EXCEPTION: `${g.MSGID} ${g.MESSAGE} (${fmt(g.COUNT)}x)`, REFERENCE: `SM21 message ${g.MSGID}`, PERIOD: sm21Note })),
      ...groupDumpRows(dumps).slice(0, 10).map(g => ({ AREA: 'Short dumps', EXCEPTION: `${g.ERROR} in ${g.PROGRAM} (${g.COUNT}x)`, REFERENCE: `ST22 / SNAP error ${g.ERROR}`, PERIOD: `${g.FIRST} \u2013 ${g.LAST}` })),
      ...[...failingRecent].slice(0, 10).map(d => ({ AREA: 'RFC', EXCEPTION: `Failed calls to ${d}`, REFERENCE: `SM58/SMQ1/SMQ2 destination ${d}`, PERIOD: `since ${fd(recent)}` })),
      ...spoolErr.slice(0, 10).map(s => ({ AREA: 'Spool', EXCEPTION: `Spool ${s.RQIDENT} output errors (${n0(s.RQPJSERR) + n0(s.RQPJHERR)})`, REFERENCE: `SP01 spool ${s.RQIDENT}, device ${s.RQDEST}`, PERIOD: fd(s.RQCRETIME) })),
      ...modifiable.slice(0, 10).map(t => ({ AREA: 'Transports', EXCEPTION: `Request ${t.TRKORR} modifiable since ${fd(t.AS4DATE)}`, REFERENCE: `SE09 ${t.TRKORR} (owner ${t.AS4USER})`, PERIOD: fd(t.AS4DATE) }))
    ];
    sections.push({ title: 'Exceptions with drill-down references', columns: [['AREA', 'Area'], ['EXCEPTION', 'Exception'], ['REFERENCE', 'Drill-down (T-code / table / key)'], ['PERIOD', 'Period']], rows: exceptions, note: 'Live TBTCO, RSLG_READ_SLG, SNAP, ARFCSSTATE/TRFCQOUT/TRFCQIN, TSP01, E070.', pageSize: 25 });
    facts.exceptions = exceptions.slice(0, 25);
    const days = [...perDay.entries()].sort();
    dashboard = {
      type: 'live_kpi_dashboard', toolName: 'eccBasisLive', agentName: AGENT,
      data: {
        title: `Executive Basis Administration Report \u2014 ${c.sys}`,
        subtitle: `Live ECC data, ${fd(from)} to ${fd(c.now.date)}`,
        tiles: [
          { label: 'Jobs (30 days)', value: fmt(jobs.length), hint: `${pct(ab, jobs.length)} aborted` },
          { label: 'Aborted jobs', value: fmt(ab) },
          { label: 'Short dumps (30 days)', value: fmt(dumps.length) },
          { label: 'SM21 errors', value: fmt(sm21.reduce((a, b) => a + b.COUNT, 0)), hint: sm21Note },
          { label: 'Work processes busy', value: `${busy}/${wps.length}` },
          { label: 'RFC destinations failing (30 d)', value: fmt(failingRecent.size), hint: `of ${fmt(dests.length)}` },
          { label: 'Spool output errors', value: fmt(spoolErr.length) },
          { label: 'Application servers', value: fmt(inst.length) }
        ],
        trend: { title: 'Background jobs per day (aborted / all)', amountLabel: 'Aborted jobs', points: days.map(([d, g]) => ({ period: fd(d), amount: g.ab, count: g.total })) },
        top: { title: 'Most aborted jobs', valueLabel: 'Aborted runs', items: topAborted.map(([name, value]) => ({ name, value })) },
        share: { title: 'Job status share', valueLabel: 'Jobs', slices: share.map(([name, value]) => ({ name, value })) },
        insights: [
          `${fmt(ab)} of ${fmt(jobs.length)} jobs (${pct(ab, jobs.length)}) aborted between ${fd(from)} and ${fd(c.now.date)}; top: ${topAborted.slice(0, 3).map(([n, v]) => `${n} (${fmt(v)})`).join(', ')}.`,
          sm21[0] ? `Most frequent SM21 error: ${sm21[0].MSGID} \u201c${sm21[0].MESSAGE}\u201d (${fmt(sm21[0].COUNT)}x).` : 'No SM21 errors in the log period.',
          `${fmt(dumps.length)} short dumps in 30 days; ${fmt(failingRecent.size)} RFC destination(s) with failed calls in 30 days; ${fmt(spoolErr.length)} spool request(s) with output errors; ${fmt(modifiable.length)} transport request(s) modifiable for over 14 days.`
        ],
        note: 'All values counted from live ECC tables and monitoring functions; nothing sampled or estimated.',
        meta: { scope: 'SAP ECC Basis Administration', totalRecords: jobs.length, recordLabel: 'background jobs', filters: [`Planned start ${fd(from)}\u2013${fd(c.now.date)}`], dateRange: `${fd(from)} \u2013 ${fd(c.now.date)}`, sourceSystem: c.sys, dataTimestamp: new Date().toISOString(), detailShown: exceptions.length },
        exportTable: { columns: [{ key: 'AREA', label: 'Area' }, { key: 'EXCEPTION', label: 'Exception' }, { key: 'REFERENCE', label: 'Drill-down' }, { key: 'PERIOD', label: 'Period' }], rows: exceptions, caption: 'Exceptions with drill-down references' }
      }
    };
  } else {
    dashboard = {
      type: 'live_kpi_dashboard', toolName: 'eccBasisLive', agentName: AGENT,
      data: {
        title: `Basis KPIs \u2014 ${c.sys}`, subtitle: `All matching live records, ${fd(from)} to ${fd(c.now.date)}`,
        tiles: kpiRows.slice(0, 8).map(k => ({ label: `${k.AREA}: ${k.KPI}`, value: k.VALUE })),
        trend: { title: 'Background jobs per day (aborted / all)', amountLabel: 'Aborted jobs', points: [...perDay.entries()].sort().map(([d, g]) => ({ period: fd(d), amount: g.ab, count: g.total })) },
        top: { title: 'Most aborted jobs', valueLabel: 'Aborted runs', items: topAborted.map(([name, value]) => ({ name, value })) },
        share: { title: 'Job status share', valueLabel: 'Jobs', slices: share.map(([name, value]) => ({ name, value })) },
        insights: kpiRows.slice(0, 4).map(k => `${k.AREA} \u2014 ${k.KPI}: ${k.VALUE}`),
        note: 'Counted over all matching live ECC records.',
        meta: { scope: 'Background jobs, work processes, RFC destinations, application servers', totalRecords: jobs.length, recordLabel: 'background jobs', filters: [`Planned start ${fd(from)}\u2013${fd(c.now.date)}`], dateRange: `${fd(from)} \u2013 ${fd(c.now.date)}`, sourceSystem: c.sys, dataTimestamp: new Date().toISOString(), detailShown: kpiRows.length },
        exportTable: { columns: [{ key: 'AREA', label: 'Area' }, { key: 'KPI', label: 'KPI' }, { key: 'VALUE', label: 'Value' }, { key: 'BASIS', label: 'Calculated from' }], rows: kpiRows, caption: 'Basis KPIs' }
      }
    };
  }
  return { sections, facts, dashboard, style: report ? 'report' : 'facts' };
}

async function rca(c: Ctx): Promise<Built> {
  const job = await jobEvidence(c, false);
  c.upd(AGENT, 'Adding system-wide evidence: SM21 errors, short dumps, RFC failures, locks and work processes...');
  const dumps = readDumps(addDays(c.now.date, -6), c.now.date);
  let sm21: ReturnType<typeof groupSysLog> = []; let covered = '';
  try { const l = await collectEccSystemLog('yesterday and today', c.upd, AGENT); sm21 = groupSysLog(l.entries.filter(e => e.LEVEL === 'error')); covered = l.covered; } catch (e) { covered = errText(e); }
  const { arfc, qout } = readRfc();
  const recentFails = [...arfc.filter(a => a.ARFCDATUM >= addDays(c.now.date, -30)), ...qout.filter(a => a.QRFCDATUM >= addDays(c.now.date, -30))];
  const lk = readLocks(); const wps = readWorkProcesses(eccServerInstances());
  const sections: Section[] = [
    { title: 'Collected evidence (read-only)', columns: [['AREA', 'Area'], ['SOURCE', 'Source'], ['FINDING', 'Finding']], rows: [
      { AREA: 'System log', SOURCE: `RSLG_READ_SLG (${covered})`, FINDING: sm21.slice(0, 3).map(g => `${g.MSGID} ${g.MESSAGE} (${g.COUNT}x)`).join(' | ') || 'No errors' },
      { AREA: 'Short dumps', SOURCE: 'SNAP, last 7 days', FINDING: `${dumps.length} dumps; top: ${groupDumpRows(dumps).slice(0, 3).map(g => `${g.ERROR} in ${g.PROGRAM} (${g.COUNT})`).join(', ')}` },
      { AREA: 'Background jobs', SOURCE: 'TBTCO/TBTCP/USR02', FINDING: `${(job.facts as any).job}: ${JSON.stringify((job.facts as any).status_last_7_days)}; step user problems: ${((job.facts as any).users || []).filter((u: any) => u.PROBLEM).map((u: any) => `${u.USER} ${u.PROBLEM}`).join(', ') || 'none'}` },
      { AREA: 'RFC', SOURCE: 'ARFCSSTATE/TRFCQOUT, last 30 days', FINDING: `${recentFails.length} failed calls` },
      { AREA: 'Locks', SOURCE: 'ENQUEUE_READ', FINDING: `${lk.length} lock entries` },
      { AREA: 'Work processes', SOURCE: 'TH_WPINFO', FINDING: `${wps.filter(w => !/^waiting$/i.test(w.WP_STATUS)).length} of ${wps.length} busy` }
    ], note: 'Every finding was read live just now; nothing was changed in ECC.' },
    ...job.sections
  ];
  return { sections, facts: { ...job.facts, sm21_errors: sm21.slice(0, 8), dumps_7d: groupDumpRows(dumps).slice(0, 8), rfc_failures_30d: recentFails.length, locks: lk.length, work_processes_busy: wps.filter(w => !/^waiting$/i.test(w.WP_STATUS)).length, work_processes: wps.length }, style: 'rca' };
}

// ---------- answer ----------
const STYLE_PROMPT: Record<string, string> = {
  facts: 'Answer the question directly from the live facts. Start with a one-sentence answer, then short headings and bullet points with the key numbers. Name limits stated in the notes (for example data not stored in ECC) plainly.',
  explain: 'Explain the cause using only the live evidence: what happened, the evidence for it (quote statuses, times, users, validity dates and messages exactly) and the most likely cause. Then a short "Next checks" list (T-codes). Clearly label the cause as an assessment based on the evidence.',
  recommend: 'Use two clearly separated sections: "### Live ECC facts" (only values from the data) and "### AI recommendations" (standard SAP Basis guidance, labelled as recommendations, ordered by priority, each tied to a fact). Never mix the two.',
  rca: 'Write a concise root-cause analysis: "### Symptom", "### Evidence (live ECC)" with exact values, "### Root cause (assessment)", "### Impact", "### Corrective actions (AI recommendations)". Do not invent anything that is not in the evidence.',
  report: 'Write an executive summary for management: headline KPIs with exact totals, top exceptions with their drill-down references, and 3-5 recommended actions labelled as AI recommendations. Mention that the report can be exported as PDF, Excel (XLSX), Word and CSV with the buttons on the dashboard.'
};

async function answer(c: Ctx, built: Built): Promise<string> {
  const evidence = JSON.stringify({ facts: built.facts, notes: built.sections.map(s => `${s.title}: ${s.note}`) }).slice(0, 28_000);
  try {
    return (await c.llm(
      `You are a senior SAP Basis administrator answering for ${c.sys}. Use ONLY the live ECC facts provided (read just now, read-only). Never invent numbers, users, jobs, dates or causes. Status texts are given in the data; do not reinterpret codes. ${STYLE_PROMPT[built.style || 'facts']} Do not mention JSON.`,
      `Question: ${c.query}\n\nLive ECC facts:\n${evidence}`)).trim();
  } catch { return ''; }
}

export async function buildEccBasisReport(query: string, intent: EccBasisIntent, llm: Llm, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const upd: Update = (a, m) => onAgentUpdate?.(a, m);
  if (intent === 'SYSLOG') return buildEccSystemLogReport(query, llm, onAgentUpdate, AGENT);
  const sys = activeEccSystem();
  const sid = (await eccLiveSystemInfo())?.RFCSYSID || sys?.sysId || '';
  const c: Ctx = { query, q: query.toLowerCase(), now: eccNow(), sys: `SAP ECC ${sid}${sys?.client ? ` (client ${sys.client})` : ''}`.replace(/\s+/g, ' ').trim(), upd, llm };
  const built: Built = intent === 'JOBS_CURRENT' ? jobsCurrent(c)
    : intent === 'JOBS_COMPARE' ? jobsCompare(c)
    : intent === 'JOB_EXPLAIN' ? await jobEvidence(c, false)
    : intent === 'TRACE' ? await jobEvidence(c, true)
    : intent === 'DUMPS_TODAY' ? dumpsToday(c)
    : intent === 'DUMPS_COMPARE' ? dumpsCompare(c)
    : intent === 'DUMPS_QUALITY' ? dumpsQuality(c)
    : intent === 'DUMPS_RFC' ? dumpsRfc(c)
    : intent === 'SYSLOG_COUNT' ? await syslogCount(c)
    : intent === 'WP_TOP' ? wpTop(c)
    : intent === 'LOCKS' ? locks(c)
    : intent === 'LOCK_TREND' ? lockTrend(c)
    : intent === 'SPOOL_ANOMALIES' ? spoolAnomalies(c)
    : intent === 'SPOOL_EXCEPTIONS' ? spoolExceptions(c)
    : intent === 'RFC_ATTENTION' ? rfcAttention(c)
    : intent === 'TRANSPORT_PROBLEMS' ? transportProblems(c)
    : intent === 'TRANSPORT_EVIDENCE' ? transportEvidence(c)
    : intent === 'PERFORMANCE' ? performance(c, false)
    : intent === 'PERF_ERROR' ? performance(c, true)
    : intent === 'APP_SERVER_RISK' ? await appServers(c, false)
    : intent === 'APP_SERVER_ACTIONS' ? await appServers(c, true)
    : intent === 'KPIS' ? await kpis(c, false)
    : intent === 'RCA' ? await rca(c)
    : intent === 'KERNEL' ? await kernel(c)
    : await kpis(c, true);
  upd(AGENT, 'Composing the answer from the live ECC evidence...');
  const text = await answer(c, built) || built.sections.map(s => `${s.title}: ${(s.stats || []).map(x => `${x.label} ${x.value}`).join(', ')}`).join('\n');
  const toolResults: any[] = built.sections.map(s => ({
    type: 'mm_live_report', toolName: 'eccBasisLive', agentName: AGENT,
    data: { reportTitle: s.title, summaryStats: s.stats || [], columns: s.columns.map(([key, label]) => ({ key, label })), rows: s.rows, note: `${s.note} (${c.sys}, read ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`, pageSize: s.pageSize || (s.rows.length > 25 ? 25 : undefined), downloadable: true }
  }));
  if (built.dashboard) toolResults.unshift(built.dashboard);
  const firstReport = toolResults.find(r => r.type === 'mm_live_report');
  if (firstReport) firstReport.data.answer = text;
  return { text, toolResults };
}

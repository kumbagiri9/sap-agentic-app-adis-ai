// Server-only SAP ECC Plant Maintenance answers from live ECC tables (read-only, RFC_READ_TABLE): maintenance notifications (QMEL of
// notification types with TQ80-QMTYP 01, QMIH breakdown/downtime data), maintenance orders (AUFK order category 30, AFIH, AFKO),
// statuses (JEST/JSTO with TJ02T/TJ30T), equipment (EQUI/EQUZ/EQKT), functional locations (IFLOT/IFLOTX), location data (ILOA),
// maintenance plans (MPLA/MPOS/MHIS), order confirmations (AFRU, CRHD), spare-parts requirements (RESB, EBAN) and order costs
// (PMCO plan/actual by value category). The "current" date is the ECC system date. Nothing is assumed or filled in.
import { activeEccSystem } from './platform/sapSystems';
import { eccLiveSystemInfo } from './eccLiveConnector';
import {
  addDays, countBy, eccNow, errText, fd, fmt, ft, monthStart, n0, pct, quote, readAll, readIn,
  rowCounts, sapException, spras, toDate, weekStart, type Built, type Llm, type Row, type Section, type Update
} from './eccBasisLiveService';

export type EccPmIntent =
  'NOTIF_STATUS' | 'ORDERS_TODAY' | 'EQUI_ISSUES' | 'FLOC_TOP' | 'NOTIF_COMPARE' | 'ORDERS_MONTH' | 'PLANS_OBJECT' | 'TRACE' |
  'BREAKDOWN_ISSUES' | 'DOWNTIME_ATTENTION' | 'SPARES_RECURRING' | 'CONF_FILTER' | 'COST_RISK' | 'NOTIF_EXPLAIN' | 'ORDER_DOWNTIME_LINKS' |
  'EQUI_COUNT' | 'KPIS' | 'PLAN_TREND' | 'BREAKDOWN_CONFIG' | 'ORDERS_QUALITY' | 'SPARES_EVIDENCE' | 'CONF_ERROR' | 'COST_ACTIONS' | 'RCA' | 'EXEC_REPORT';

/** Plant Maintenance analysis questions in ECC mode; null for everything else (plain lookups stay with the existing handlers). */
export function classifyEccPmIntent(query: string): EccPmIntent | null {
  const s = query.toLowerCase();
  const has = (re: RegExp) => re.test(s);
  const pm = has(/plant maintenance|\beam\b|\(pm\)/);
  const notif = has(/\bmaintenance notifications?\b/);
  const orders = has(/\bmaintenance orders?\b/);
  const equi = has(/\bequipments?\b/) && !has(/\bwarehouse\b|handling unit/);
  const floc = has(/\bfunctional locations?\b/);
  const plans = has(/\bmaintenance plans?\b/);
  const bd = has(/\bbreakdowns?\b/);
  const down = has(/\bdowntimes?\b/);
  const spares = has(/\bspare[- ]parts?\b/);
  const conf = has(/\border confirmations?\b/) && !has(/production orders?|process orders?/);
  const costs = has(/\bmaintenance costs?\b/);
  if (!(pm || notif || orders || equi || floc || plans || bd || down || spares || conf || costs)) return null;
  const issue = has(/unusual|missing|inconsisten|(?<!goods )issues?\b|problems?|exceptions?|attention|risk|severity|impact|\btop \d+|duplicate|anomal|data[- ]quality|mismatch|missing links?|relationships?/);
  const retrieval = has(/cannot be retrieved|can'?t be retrieved|not be retrieved|instead of guessing|actual ecc (connection|error)/);
  if (has(/\bexecutive\b/) && pm) return 'EXEC_REPORT';
  if (has(/root[- ]cause/) && pm) return 'RCA';
  if (has(/\bkpis?\b/) && (pm || notif || floc || down || costs)) return 'KPIS';
  if (has(/\btrace\b/) && (notif || equi || bd)) return 'TRACE';
  if (conf) return retrieval ? 'CONF_ERROR' : has(/filter|date range|plant|company code|organi[sz]ation|show all|relevant/) ? 'CONF_FILTER' : null;
  if (costs) return has(/recommend/) ? 'COST_ACTIONS' : issue || has(/highest|priority/) ? 'COST_RISK' : null;
  if (spares) return has(/document numbers|underlying|source evidence|\bevidence\b/) ? 'SPARES_EVIDENCE' : has(/recurring|problems?|(?<!goods )issues?\b/) ? 'SPARES_RECURRING' : null;
  if (plans) return has(/\btrend\b|spikes?|declines?|12 months/) ? 'PLAN_TREND' : has(/specific|business object|explain|plain language|each status/) ? 'PLANS_OBJECT' : null;
  if (orders && down) return issue ? 'ORDER_DOWNTIME_LINKS' : null;
  if (down) return has(/attention|immediate|critical|issues?\b|problems?/) ? 'DOWNTIME_ATTENTION' : null;
  if (bd) return has(/expected|configuration|do not match|don'?t match|business process/) ? 'BREAKDOWN_CONFIG' : issue ? 'BREAKDOWN_ISSUES' : null;
  if (equi) return has(/\bcount\b|how many|number of/) ? 'EQUI_COUNT' : has(/open|incomplete|failed|blocked|overdue/) ? 'EQUI_ISSUES' : null;
  if (floc) return issue || has(/\bvalue\b|volume|\bage\b|rank/) ? 'FLOC_TOP' : null;
  if (notif) {
    if (has(/\bwhy\b|\bexplain\b/) && has(/delayed|blocked|failed|incomplete/)) return 'NOTIF_EXPLAIN';
    if (has(/\bcompare\b|last week|previous week|\bversus\b|\bvs\.?\b/)) return 'NOTIF_COMPARE';
    return has(/summar|statuses/) ? 'NOTIF_STATUS' : null;
  }
  if (orders) {
    if (has(/duplicate|anomal|data[- ]quality/)) return 'ORDERS_QUALITY';
    if (has(/\bcompare\b|last month|previous month|\bversus\b|\bvs\.?\b/)) return 'ORDERS_MONTH';
    return has(/today|created or changed/) ? 'ORDERS_TODAY' : null;
  }
  return null;
}

const AGENT = 'SAP ECC PM Live Agent';
type Read = { SOURCE: string; RESULT: string };
type Ctx = { query: string; q: string; now: { date: string; time: string; source: string }; sys: string; upd: Update; llm: Llm; cache: Map<string, any>; reads: Read[]; soft: boolean };
const cached = <T>(c: Ctx, key: string, load: () => T): T => { if (!c.cache.has(key)) c.cache.set(key, load()); return c.cache.get(key); };
const logErr = (c: Ctx, source: string, e: unknown) => c.reads.push({ SOURCE: source, RESULT: `ERROR \u2014 ${sapException(e)}: ${errText(e).slice(0, 220)}` });
/** One live read; every read is logged with its row count or SAP's own error text. */
function rd(c: Ctx, source: string, table: string, fields: string[], where: string): Row[] {
  try {
    const rows = readAll(table, fields, where, 2_000_000).rows;
    c.reads.push({ SOURCE: source, RESULT: `OK \u2014 ${fmt(rows.length)} rows` });
    return rows;
  } catch (e) { logErr(c, source, e); if (c.soft) return []; throw e; }
}
function rdIn(c: Ctx, source: string, table: string, fields: string[], field: string, values: string[], extra = ''): Row[] {
  const uniq = [...new Set(values.filter(Boolean))];
  if (!uniq.length) return [];
  try {
    const rows = readIn(table, fields, field, uniq, extra);
    c.reads.push({ SOURCE: source, RESULT: `OK \u2014 ${fmt(rows.length)} rows` });
    return rows;
  } catch (e) { logErr(c, source, e); if (c.soft) return []; throw e; }
}

// ---------- helpers ----------
const valid = (d: string) => !!d && d !== '00000000';
const days = (from: string, to: string) => Math.round((toDate(to).getTime() - toDate(from).getTime()) / 86_400_000);
const maxDate = <T extends Record<string, any>>(rows: T[], f: string) => rows.reduce((m, r) => (valid(r[f]) && r[f] > m ? r[f] : m), '');
const q3 = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 3 });
const h1 = (v: number) => Math.round(v * 10) / 10;
const amt = (v: number, cur: string) => `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${cur}`.trim();
const money = (rows: { v: number; cur: string }[]) => { const m = new Map<string, number>(); for (const r of rows) if (r.cur && r.v) m.set(r.cur, (m.get(r.cur) || 0) + r.v); return [...m.entries()].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map(([k, v]) => amt(v, k)).join('; ') || '0'; };
const unpad = (s: string) => String(s || '').replace(/^0+(?=\d)/, '');
const ym = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}`;
const nums = (q: string) => [...new Set((q.match(/\b\d{3,18}\b/g) || []))].filter(t => !/^(19|20)\d{2}$/.test(t));
const clean = (r: Record<string, any>) => { const o: Record<string, string | number> = {}; for (const [k, v] of Object.entries(r)) if (!k.startsWith('_')) o[k] = v; return o; };
const sortDesc = <T>(rows: T[], f: (r: T) => number) => [...rows].sort((a, b) => f(b) - f(a));
const fl = (v: string) => Number(String(v || '').trim()) || 0;
const stamp = (d: string, t: string) => toDate(d).getTime() + (/^\d{6}$/.test(t || '') ? (Number(t.slice(0, 2)) * 3600 + Number(t.slice(2, 4)) * 60 + Number(t.slice(4, 6))) * 1000 : 0);
const group = <T>(rows: T[], key: (r: T) => string) => { const m = new Map<string, T[]>(); for (const r of rows) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k)!.push(r); } return m; };

function windowOrLatest<T>(rows: T[], dateOf: (r: T) => string, from: string, to: string, label: string, unit: string) {
  const inWin = rows.filter(r => { const d = dateOf(r); return d >= from && d <= to; });
  if (inWin.length) return { rows: inWin, label: `${label} (${fd(from)}\u2013${fd(to)})`, fallback: false };
  const latest = rows.reduce((m, r) => { const d = dateOf(r); return valid(d) && d <= to && d > m ? d : m; }, '');
  if (!latest) return { rows: inWin, label: `${label}: no records`, fallback: true };
  const span = days(from, to);
  const f2 = addDays(latest, -span);
  return { rows: rows.filter(r => { const d = dateOf(r); return d >= f2 && d <= latest; }), label: `no ${unit} in ${label} (${fd(from)}\u2013${fd(to)}); the latest ${span + 1} days with ${unit} (${fd(f2)}\u2013${fd(latest)}) are shown`, fallback: true };
}

function parseFilters(c: Ctx) {
  const q = c.query;
  const range = q.match(/(\d{4}-\d{2}-\d{2})\s*(?:to|and|until|through|-|\u2013)\s*(\d{4}-\d{2}-\d{2})/i);
  const g = (re: RegExp) => (q.match(re)?.[1] || '').toUpperCase();
  return {
    range: range ? { from: range[1].replace(/-/g, ''), to: range[2].replace(/-/g, '') } : null,
    year: range ? '' : (q.match(/\b(19|20)\d{2}\b/) || [''])[0],
    werks: g(/\bplant\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    bukrs: g(/company code\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    order: g(/\border\s*(?:number|no\.?|#)?\s*[:#]?\s*(\d{5,12})\b/i),
    arbpl: g(/work ?center\s*[:#]?\s*([A-Z0-9\-_]{2,8})\b/i)
  };
}

// ---------- configuration and texts ----------
const plants = (c: Ctx) => cached(c, 'T001W', () => new Map(rd(c, 'T001W (plants)', 'T001W', ['WERKS', 'NAME1', 'BWKEY'], '').map(r => [r.WERKS, r])));
const plant = (c: Ctx, w: string) => w ? `${w} \u2014 ${plants(c).get(w)?.NAME1 || ''}`.replace(/ \u2014 $/, '') : '';
const areaCc = (c: Ctx) => cached(c, 'T001K', () => new Map(rd(c, 'T001K (valuation area \u2192 company code)', 'T001K', ['BWKEY', 'BUKRS'], '').map(r => [r.BWKEY, r.BUKRS])));
const ccOfPlant = (c: Ctx, w: string) => areaCc(c).get(plants(c).get(w)?.BWKEY || w) || '';
const notifTypes = (c: Ctx) => cached(c, 'TQ80', () => rd(c, 'TQ80 (notification types: PM category 01)', 'TQ80', ['QMART', 'QMTYP'], `QMTYP = '01'`).map(r => r.QMART));
const notifTypeT = (c: Ctx) => cached(c, 'TQ80_T', () => new Map(rd(c, 'TQ80_T (notification type texts)', 'TQ80_T', ['QMART', 'QMARTX'], `SPRAS = ${quote(spras())}`).map(r => [r.QMART, r.QMARTX])));
const orderTypeT = (c: Ctx) => cached(c, 'T003P', () => new Map(rd(c, 'T003P (order type texts)', 'T003P', ['AUART', 'TXT'], `SPRAS = ${quote(spras())}`).map(r => [r.AUART, r.TXT])));
const prioT = (c: Ctx) => cached(c, 'T356_T', () => new Map(rd(c, 'T356_T (priority texts)', 'T356_T', ['ARTPR', 'PRIOK', 'PRIOKX'], `SPRAS = ${quote(spras())}`).map(r => [`${r.ARTPR}|${r.PRIOK}`, r.PRIOKX])));
const workCenters = (c: Ctx) => cached(c, 'CRHD', () => new Map(rd(c, 'CRHD (work centers)', 'CRHD', ['OBJID', 'ARBPL', 'WERKS'], `OBJTY = 'A'`).map(r => [r.OBJID, r])));
const lab = (m: Map<string, string>, code: string) => code ? `${code} \u2014 ${m.get(code) || ''}`.replace(/ \u2014 $/, '') : '';
const prio = (c: Ctx, artpr: string, priok: string) => priok ? `${priok} ${prioT(c).get(`${artpr}|${priok}`) || ''}`.trim() : '';
function matTexts(c: Ctx, mats: string[]): Map<string, string> {
  const m: Map<string, string> = cached(c, 'MAKT', () => new Map<string, string>());
  const missing = [...new Set(mats.filter(x => x && !m.has(x)))];
  if (missing.length && spras()) for (const r of rdIn(c, 'MAKT (material descriptions)', 'MAKT', ['MATNR', 'MAKTX'], 'MATNR', missing, `SPRAS = ${quote(spras())}`)) m.set(r.MATNR, r.MAKTX);
  for (const x of missing) if (!m.has(x)) m.set(x, '');
  return m;
}
const desc = (c: Ctx, m: string) => matTexts(c, [m]).get(m) || '';

// ---------- statuses ----------
const N = { OSNO: 'I0068', NOPR: 'I0070', ORAS: 'I0071', NOCO: 'I0072', DLFL: 'I0076', OSTS: 'I0158', ATCO: 'I0159' };
const O = { CRTD: 'I0001', REL: 'I0002', MSPT: 'I0004', CNF: 'I0009', PCNF: 'I0010', DLT: 'I0013', LKD: 'I0043', TECO: 'I0045', CLSD: 'I0046', DLFL: 'I0076' };
const E = { AVLB: 'I0099', INST: 'I0100', INAC: 'I0320', DLFL: 'I0076' };
/** Active statuses with texts for every object of one object type (JEST/JSTO by object-number prefix, TJ02T/TJ30T texts). */
function statuses(c: Ctx, label: string, prefix: string): Map<string, { set: Set<string>; text: string }> {
  return cached(c, `st:${prefix}`, () => {
    const jest = rd(c, `JEST (active statuses: ${label})`, 'JEST', ['OBJNR', 'STAT'], `OBJNR LIKE '${prefix}%' AND INACT = ' '`);
    const sysT: Map<string, Row> = cached(c, 'TJ02T', () => new Map<string, Row>());
    const needSys = [...new Set(jest.map(j => j.STAT).filter(s => s.startsWith('I') && !sysT.has(s)))];
    for (const r of rdIn(c, 'TJ02T (system status texts)', 'TJ02T', ['ISTAT', 'TXT04', 'TXT30'], 'ISTAT', needSys, `SPRAS = ${quote(spras())}`)) sysT.set(r.ISTAT, r);
    const hasUser = jest.some(j => j.STAT.startsWith('E'));
    const schema = new Map(hasUser ? rd(c, `JSTO (status profiles: ${label})`, 'JSTO', ['OBJNR', 'STSMA'], `OBJNR LIKE '${prefix}%'`).map(r => [r.OBJNR, r.STSMA]) : []);
    const usrT = new Map(rdIn(c, 'TJ30T (user status texts)', 'TJ30T', ['STSMA', 'ESTAT', 'TXT04', 'TXT30'], 'STSMA', [...new Set([...schema.values()].filter(Boolean))], `SPRAS = ${quote(spras())}`).map(r => [`${r.STSMA}|${r.ESTAT}`, r]));
    const out = new Map<string, { set: Set<string>; text: string }>();
    for (const j of jest) { if (!out.has(j.OBJNR)) out.set(j.OBJNR, { set: new Set(), text: '' }); out.get(j.OBJNR)!.set.add(j.STAT); }
    for (const [o, e] of out) e.text = [...e.set].sort().map(s => s.startsWith('I') ? (sysT.get(s) ? `${sysT.get(s)!.TXT04.trim()} (${sysT.get(s)!.TXT30})` : s) : (usrT.get(`${schema.get(o)}|${s}`) ? `${usrT.get(`${schema.get(o)}|${s}`)!.TXT04.trim()} (${usrT.get(`${schema.get(o)}|${s}`)!.TXT30}, user status)` : s)).join(', ');
    return out;
  });
}
const stOf = (m: Map<string, { set: Set<string>; text: string }>, objnr: string) => m.get(objnr) || { set: new Set<string>(), text: objnr ? 'no active status in JEST' : 'no status object' };

// ---------- master data ----------
const locs = (c: Ctx) => cached(c, 'ILOA', () => new Map(rd(c, 'ILOA (location and account assignment)', 'ILOA', ['ILOAN', 'TPLNR', 'SWERK', 'BUKRS', 'KOSTL', 'ANLNR', 'GSBER', 'STORT', 'BEBER'], '').map(r => [r.ILOAN, r])));
type Equi = Row & { _st: Set<string>; _status: string; _loc?: Row; _text: string };
function equipment(c: Ctx): Map<string, Equi> {
  return cached(c, 'EQUI', () => {
    c.upd(AGENT, 'Reading equipment (EQUI/EQUZ/EQKT) and statuses...');
    const head = rd(c, 'EQUI (equipment)', 'EQUI', ['EQUNR', 'EQTYP', 'EQART', 'ERDAT', 'ERNAM', 'AEDAT', 'AENAM', 'OBJNR', 'MATNR', 'SERNR', 'ANSWT', 'WAERS', 'HERST', 'TYPBZ', 'INBDT', 'ANSDT'], '');
    const tim = new Map(rd(c, 'EQUZ (equipment time segments, current)', 'EQUZ', ['EQUNR', 'IWERK', 'ILOAN', 'HEQUI', 'INGRP', 'GEWRK', 'DATAB'], `DATBI = '99991231'`).map(r => [r.EQUNR, r]));
    const txt = new Map(rd(c, 'EQKT (equipment descriptions)', 'EQKT', ['EQUNR', 'EQKTX'], `SPRAS = ${quote(spras())}`).map(r => [r.EQUNR, r.EQKTX]));
    const st = statuses(c, 'equipment', 'IE'); const l = locs(c);
    return new Map(head.map(r => { const z = tim.get(r.EQUNR); const s = stOf(st, r.OBJNR); return [r.EQUNR, { ...r, IWERK: z?.IWERK || '', ILOAN: z?.ILOAN || '', HEQUI: z?.HEQUI || '', INGRP: z?.INGRP || '', GEWRK: z?.GEWRK || '', _st: s.set, _status: s.text, _loc: z?.ILOAN ? l.get(z.ILOAN) : undefined, _text: txt.get(r.EQUNR) || '' } as unknown as Equi]; }));
  });
}
type Floc = Row & { _st: Set<string>; _status: string; _text: string; _label: string; _loc?: Row };
function flocs(c: Ctx): Map<string, Floc> {
  return cached(c, 'IFLOT', () => {
    c.upd(AGENT, 'Reading functional locations (IFLOT/IFLOTX)...');
    const head = rd(c, 'IFLOT (functional locations)', 'IFLOT', ['TPLNR', 'FLTYP', 'IWERK', 'ILOAN', 'OBJNR', 'ERDAT', 'ERNAM', 'AEDAT', 'TPLMA', 'LVORM', 'EQART', 'INGRP'], '');
    const txt = new Map(rd(c, 'IFLOTX (functional location descriptions)', 'IFLOTX', ['TPLNR', 'PLTXT'], `SPRAS = ${quote(spras())}`).map(r => [r.TPLNR, r.PLTXT]));
    // internal keys (e.g. '?0100000000000005523') carry their user-facing label in IFLOS
    const lbl = new Map(rd(c, 'IFLOS (functional location labels, active)', 'IFLOS', ['TPLNR', 'STRNO'], `ACTVS = 'X'`).map(r => [r.TPLNR, r.STRNO]));
    const st = statuses(c, 'functional locations', 'IF'); const l = locs(c);
    return new Map(head.map(r => { const s = stOf(st, r.OBJNR); return [r.TPLNR, { ...r, _st: s.set, _status: s.text, _text: txt.get(r.TPLNR) || '', _label: lbl.get(r.TPLNR) || r.TPLNR, _loc: l.get(r.ILOAN) } as Floc]; }));
  });
}
const equiLabel = (c: Ctx, e: string) => e ? `${unpad(e)} ${equipment(c).get(e)?._text || ''}`.trim() : '';
const flocLabel = (c: Ctx, t: string) => t ? `${flocs(c).get(t)?._label || t} ${flocs(c).get(t)?._text || ''}`.trim() : '';
const tplOf = (c: Ctx, iloan: string) => (iloan && locs(c).get(iloan)?.TPLNR) || '';

// ---------- notifications ----------
type Notif = Row & { _st: Set<string>; _status: string; _open: boolean; _bd: boolean; _down: number; _tpl: string };
/** Breakdown duration in hours: from start/end date and time when both exist, else QMIH-AUSZT (stored in seconds). */
const downHours = (r: Row) => valid(r.AUSVN) && valid(r.AUSBS) ? Math.max(0, (stamp(r.AUSBS, r.AUZTB) - stamp(r.AUSVN, r.AUZTV)) / 3_600_000) : fl(r.AUSZT) / 3600;
function notifs(c: Ctx): Notif[] {
  return cached(c, 'QMEL', () => {
    c.upd(AGENT, 'Reading maintenance notifications (QMEL/QMIH) and their statuses (JEST)...');
    const types = notifTypes(c);
    const rows = types.length ? rd(c, 'QMEL (maintenance notifications: types with PM category 01)', 'QMEL', ['QMNUM', 'QMART', 'QMTXT', 'ERDAT', 'ERNAM', 'AEDAT', 'AENAM', 'QMDAT', 'MZEIT', 'ARTPR', 'PRIOK', 'STRMN', 'LTRMN', 'QMDAB', 'AUFNR', 'OBJNR', 'MATNR', 'QMGRP', 'QMCOD', 'QMKAT', 'QMNAM'], `QMART IN (${types.map(quote).join(' , ')})`) : [];
    const ids = new Set(rows.map(r => r.QMNUM));
    const ih = new Map(rd(c, 'QMIH (notification maintenance data: object, breakdown, downtime)', 'QMIH', ['QMNUM', 'EQUNR', 'ILOAN', 'IWERK', 'MSAUS', 'AUSVN', 'AUZTV', 'AUSBS', 'AUZTB', 'AUSZT', 'MAUEH', 'BTPLN', 'BEQUI', 'INGRP', 'WARPL', 'ABNUM'], '').filter(r => ids.has(r.QMNUM)).map(r => [r.QMNUM, r]));
    const st = statuses(c, 'notifications', 'QM');
    return rows.map(r => { const i = ih.get(r.QMNUM) || {} as Row; const s = stOf(st, r.OBJNR); const x = { ...i, ...r }; return { ...x, _st: s.set, _status: s.text, _open: !s.set.has(N.NOCO) && !s.set.has(N.DLFL), _bd: i.MSAUS === 'X', _down: downHours(x), _tpl: tplOf(c, i.ILOAN || '') } as Notif; });
  });
}
const notifByNo = (c: Ctx) => cached(c, 'notifByNo', () => new Map(notifs(c).map(n => [n.QMNUM, n])));
const notifPhase = (n: Notif) => n._st.has(N.DLFL) ? 'Deletion flag' : n._st.has(N.NOCO) ? 'Completed' : n._st.has(N.ORAS) ? 'Order assigned' : n._st.has(N.NOPR) ? 'In process' : n._st.has(N.OSNO) ? 'Outstanding' : 'No active status (JEST)';
const notifRow = (c: Ctx, n: Notif) => ({ NOTIFICATION: unpad(n.QMNUM), TYPE: lab(notifTypeT(c), n.QMART), DESCRIPTION: n.QMTXT, EQUIPMENT: equiLabel(c, n.EQUNR), FUNC_LOC: flocLabel(c, n._tpl), PLANT: plant(c, n.IWERK), PRIORITY: prio(c, n.ARTPR, n.PRIOK), PHASE: notifPhase(n), STATUS: n._status, CREATED: `${fd(n.ERDAT)} ${n.ERNAM}`.trim(), REQUIRED_END: fd(n.LTRMN), BREAKDOWN: n._bd ? 'yes' : '', DOWNTIME_H: n._down ? h1(n._down) : '', ORDER: n0(n.AUFNR) ? unpad(n.AUFNR) : '' });
const NOTIF_COLS: [string, string][] = [['NOTIFICATION', 'Notification'], ['TYPE', 'Type'], ['DESCRIPTION', 'Description'], ['EQUIPMENT', 'Equipment'], ['FUNC_LOC', 'Functional location'], ['PLANT', 'Maintenance plant'], ['PRIORITY', 'Priority'], ['PHASE', 'Phase'], ['STATUS', 'System / user status'], ['CREATED', 'Created'], ['REQUIRED_END', 'Required end'], ['BREAKDOWN', 'Breakdown'], ['DOWNTIME_H', 'Downtime (h)'], ['ORDER', 'Order']];
const NOTIF_RULE = 'maintenance notifications = QMEL of notification types with PM category 01 (TQ80-QMTYP); open = not completed (NOCO) and not flagged for deletion; breakdown = QMIH-MSAUS; downtime hours = breakdown end minus start (QMIH-AUSVN/AUZTV to AUSBS/AUZTB) or the recorded breakdown duration QMIH-AUSZT (seconds)';

// ---------- orders ----------
type Order = Row & { _st: Set<string>; _status: string; _open: boolean; _phase: string; _tpl: string };
function orders(c: Ctx): Order[] {
  return cached(c, 'AUFK', () => {
    c.upd(AGENT, 'Reading maintenance orders (AUFK/AFIH/AFKO) and their statuses (JEST)...');
    const head = rd(c, 'AUFK (maintenance orders, order category 30)', 'AUFK', ['AUFNR', 'AUART', 'KTEXT', 'ERDAT', 'ERNAM', 'AEDAT', 'AENAM', 'WERKS', 'BUKRS', 'OBJNR', 'WAERS', 'IDAT1', 'IDAT2', 'IDAT3', 'LOEKZ', 'KOSTV', 'VAPLZ'], `AUTYP = '30'`);
    const ids = new Set(head.map(r => r.AUFNR));
    const ih = new Map(rd(c, 'AFIH (maintenance order header: object, plan, priority)', 'AFIH', ['AUFNR', 'EQUNR', 'ILOAN', 'IWERK', 'PRIOK', 'ARTPR', 'WARPL', 'ABNUM', 'QMNUM', 'ILART', 'INGPR', 'GEWRK'], '').filter(r => ids.has(r.AUFNR)).map(r => [r.AUFNR, r]));
    const ko = new Map(rd(c, 'AFKO (order dates)', 'AFKO', ['AUFNR', 'GSTRP', 'GLTRP', 'GSTRI', 'GETRI', 'AUFPL'], '').filter(r => ids.has(r.AUFNR)).map(r => [r.AUFNR, r]));
    const st = statuses(c, 'orders', 'OR');
    return head.map(r => {
      const s = stOf(st, r.OBJNR); const h = (x: string) => s.set.has(x);
      const phase = h(O.DLFL) || h(O.DLT) ? 'Deletion flag' : h(O.CLSD) ? 'Closed' : h(O.TECO) ? 'Technically completed' : h(O.CNF) ? 'Confirmed' : h(O.PCNF) ? 'Partially confirmed' : h(O.REL) ? 'Released' : h(O.CRTD) ? 'Created (outstanding)' : 'No active status (JEST)';
      const x = { ...(ih.get(r.AUFNR) || {}), ...(ko.get(r.AUFNR) || {}), ...r };
      return { ...x, _st: s.set, _status: s.text, _open: !h(O.TECO) && !h(O.CLSD) && !h(O.DLFL) && !h(O.DLT), _phase: phase, _tpl: tplOf(c, x.ILOAN || '') } as Order;
    });
  });
}
const orderByNo = (c: Ctx) => cached(c, 'orderByNo', () => new Map(orders(c).map(o => [o.AUFNR, o])));
const orderRow = (c: Ctx, o: Order) => ({ ORDER: unpad(o.AUFNR), TYPE: lab(orderTypeT(c), o.AUART), DESCRIPTION: o.KTEXT, EQUIPMENT: equiLabel(c, o.EQUNR), FUNC_LOC: flocLabel(c, o._tpl), PLANT: plant(c, o.IWERK || o.WERKS), COMPANY: o.BUKRS, PRIORITY: prio(c, o.ARTPR, o.PRIOK), PHASE: o._phase, STATUS: o._status, BASIC_DATES: `${fd(o.GSTRP)} \u2192 ${fd(o.GLTRP)}`, CREATED: `${fd(o.ERDAT)} ${o.ERNAM}`.trim(), CHANGED: valid(o.AEDAT) ? `${fd(o.AEDAT)} ${o.AENAM}`.trim() : '', REFERENCE: [o.QMNUM && n0(o.QMNUM) ? `notification ${unpad(o.QMNUM)}` : '', o.WARPL ? `plan ${unpad(o.WARPL)} call ${unpad(o.ABNUM)}` : ''].filter(Boolean).join('; ') });
const ORDER_COLS: [string, string][] = [['ORDER', 'Order'], ['TYPE', 'Order type'], ['DESCRIPTION', 'Description'], ['EQUIPMENT', 'Equipment'], ['FUNC_LOC', 'Functional location'], ['PLANT', 'Plant'], ['COMPANY', 'Company code'], ['PRIORITY', 'Priority'], ['PHASE', 'Phase'], ['STATUS', 'System / user status'], ['BASIC_DATES', 'Basic start \u2192 finish'], ['CREATED', 'Created'], ['CHANGED', 'Changed'], ['REFERENCE', 'Reference']];
const ORDER_RULE = 'maintenance orders = AUFK order category 30 with AFIH/AFKO; phase = most advanced active system status (JEST): deletion flag, CLSD closed, TECO technically completed, CNF confirmed, PCNF partially confirmed, REL released, CRTD created; open = not TECO/CLSD/deleted';

// ---------- costs, confirmations, spare parts ----------
/** Plan (WRTTP 01) and actual (WRTTP 04) costs per order object from PMCO, all periods, per currency (COCUR). */
function costs(c: Ctx): Map<string, { plan: number; actual: number; cur: string }> {
  return cached(c, 'PMCO', () => {
    c.upd(AGENT, 'Reading maintenance order costs (PMCO)...');
    const out = new Map<string, { plan: number; actual: number; cur: string }>();
    const per = Array.from({ length: 17 }, (_, i) => `WRT${String(i).padStart(2, '0')}`);
    for (const r of rd(c, 'PMCO (maintenance order costs by value category)', 'PMCO', ['OBJNR', 'WRTTP', 'BELTP', 'COCUR', 'VERSN', ...per], `OBJNR LIKE 'OR%' AND WRTTP IN ('01', '04') AND BELTP = '1'`)) {
      if (r.WRTTP === '01' && r.VERSN && r.VERSN !== '000') continue;
      const v = per.reduce((a, k) => a + fl(r[k]), 0); if (!v) continue;
      const e = out.get(r.OBJNR) || { plan: 0, actual: 0, cur: r.COCUR }; if (r.WRTTP === '01') e.plan += v; else e.actual += v; e.cur = e.cur || r.COCUR; out.set(r.OBJNR, e);
    }
    return out;
  });
}
const COST_RULE = 'costs = PMCO (cost lines BELTP 1, all periods WRT00\u2013WRT16) per order: plan = value type 01 (version 000), actual = value type 04, in the controlling-area currency COCUR; currencies are never mixed';
function confs(c: Ctx): Row[] {
  return cached(c, 'AFRU', () => { const ids = orderByNo(c); return rd(c, 'AFRU (order confirmations)', 'AFRU', ['RUECK', 'RMZHL', 'AUFNR', 'VORNR', 'ERSDA', 'ERZET', 'ERNAM', 'BUDAT', 'ISMNW', 'ISMNE', 'ARBID', 'WERKS', 'STOKZ', 'STZHL', 'AUERU', 'LTXA1', 'ISDD', 'ISDZ', 'IEDD', 'IEDZ', 'PERNR', 'LAEDA', 'AENAM', 'GRUND'], '').filter(r => ids.has(r.AUFNR)); });
}
const confRow = (c: Ctx, r: Row) => { const o = orderByNo(c).get(r.AUFNR); const w = workCenters(c).get(r.ARBID); return { CONFIRMATION: `${unpad(r.RUECK)}/${unpad(r.RMZHL)}`, ORDER: unpad(r.AUFNR), ORDER_TYPE: o?.AUART || '', OPERATION: r.VORNR, TEXT: r.LTXA1, WORK: n0(r.ISMNW) ? `${q3(n0(r.ISMNW))} ${r.ISMNE}` : '', WORK_CENTER: w ? `${w.ARBPL}` : '', PLANT: plant(c, r.WERKS), COMPANY: ccOfPlant(c, r.WERKS), POSTED: fd(r.BUDAT), ACTUAL: valid(r.ISDD) ? `${fd(r.ISDD)} ${ft(r.ISDZ)} \u2192 ${fd(r.IEDD)} ${ft(r.IEDZ)}` : '', KIND: r.STOKZ ? 'reversed' : r.STZHL && n0(r.STZHL) ? 'reversal document' : r.AUERU ? 'final' : 'partial', ENTERED: `${fd(r.ERSDA)} ${ft(r.ERZET)} ${r.ERNAM}`.trim(), PERSONNEL: n0(r.PERNR) ? unpad(r.PERNR) : '', EQUIPMENT: o ? equiLabel(c, o.EQUNR) : '' }; };
const CONF_COLS: [string, string][] = [['CONFIRMATION', 'Confirmation'], ['ORDER', 'Order'], ['ORDER_TYPE', 'Order type'], ['OPERATION', 'Operation'], ['TEXT', 'Text'], ['WORK', 'Actual work'], ['WORK_CENTER', 'Work center'], ['PLANT', 'Plant'], ['COMPANY', 'Company code'], ['POSTED', 'Posting date'], ['ACTUAL', 'Actual start \u2192 end'], ['KIND', 'Kind'], ['ENTERED', 'Entered'], ['PERSONNEL', 'Personnel no.'], ['EQUIPMENT', 'Equipment']];
function spares(c: Ctx): Row[] {
  return cached(c, 'RESB', () => { const ids = orderByNo(c); c.upd(AGENT, 'Reading spare-parts requirements (RESB) of maintenance orders...'); return rd(c, 'RESB (order components = spare-parts requirements)', 'RESB', ['RSNUM', 'RSPOS', 'MATNR', 'WERKS', 'LGORT', 'BDMNG', 'ENMNG', 'MEINS', 'BDTER', 'XLOEK', 'KZEAR', 'POSTP', 'AUFNR', 'VORNR', 'BANFN', 'BNFPO', 'SCHGT', 'XWAOK', 'GPREIS', 'PEINH', 'WAERS', 'SOBKZ', 'POTX1'], `AUFNR <> ' '`).filter(r => ids.has(r.AUFNR)); });
}
const prs = (c: Ctx) => cached(c, 'EBAN', () => new Map(rdIn(c, 'EBAN (purchase requisitions of components)', 'EBAN', ['BANFN', 'BNFPO', 'MATNR', 'MENGE', 'BSMNG', 'EBELN', 'EBELP', 'LOEKZ', 'FRGKZ', 'BADAT', 'LFDAT'], 'BANFN', spares(c).map(r => r.BANFN).filter(Boolean)).map(r => [`${r.BANFN}|${r.BNFPO}`, r])));
const spareRow = (c: Ctx, r: Row) => { const o = orderByNo(c).get(r.AUFNR); const pr = r.BANFN ? prs(c).get(`${r.BANFN}|${r.BNFPO}`) : undefined; const open = n0(r.BDMNG) - n0(r.ENMNG); return { RESERVATION: `${unpad(r.RSNUM)}/${unpad(r.RSPOS)}`, ORDER: unpad(r.AUFNR), OPERATION: r.VORNR, MATERIAL: r.MATNR || '(text item)', DESCRIPTION: r.MATNR ? desc(c, r.MATNR) : r.POTX1, PLANT: plant(c, r.WERKS), COMPANY: ccOfPlant(c, r.WERKS), SLOC: r.LGORT, ITEM_CAT: r.POSTP, REQUIRED: `${q3(n0(r.BDMNG))} ${r.MEINS}`, WITHDRAWN: q3(n0(r.ENMNG)), OPEN_QTY: r.KZEAR || r.XLOEK ? 0 : q3(Math.max(0, open)), REQ_DATE: fd(r.BDTER), STATUS: [r.XLOEK ? 'deleted' : '', r.KZEAR ? 'final issue' : '', r.XWAOK ? 'movement allowed' : 'movement not yet allowed (order not released)', r.SCHGT ? 'bulk material' : ''].filter(Boolean).join(', '), PURCHASE_REQ: r.BANFN ? `${unpad(r.BANFN)}/${unpad(r.BNFPO)}${pr ? ` (${pr.EBELN ? `PO ${pr.EBELN}/${unpad(pr.EBELP)}` : 'no PO'}${pr.LOEKZ ? ', deleted' : ''})` : ''}` : '', VALUE: n0(r.GPREIS) ? amt(n0(r.GPREIS) * n0(r.BDMNG) / (n0(r.PEINH) || 1), r.WAERS) : '', ORDER_PHASE: o?._phase || '', EQUIPMENT: o ? equiLabel(c, o.EQUNR) : '' }; };
const SPARE_COLS: [string, string][] = [['RESERVATION', 'Reservation/item'], ['ORDER', 'Order'], ['OPERATION', 'Operation'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['COMPANY', 'Company code'], ['SLOC', 'Storage location'], ['ITEM_CAT', 'Item category'], ['REQUIRED', 'Required'], ['WITHDRAWN', 'Withdrawn'], ['OPEN_QTY', 'Open'], ['REQ_DATE', 'Requirement date'], ['STATUS', 'Status'], ['PURCHASE_REQ', 'Purchase requisition'], ['VALUE', 'Value'], ['ORDER_PHASE', 'Order phase'], ['EQUIPMENT', 'Equipment']];

// ---------- maintenance plans ----------
const plansM = (c: Ctx) => cached(c, 'MPLA', () => { c.upd(AGENT, 'Reading maintenance plans (MPLA/MPOS/MHIS)...'); return new Map(rd(c, 'MPLA (maintenance plans)', 'MPLA', ['WARPL', 'WPTXT', 'MPTYP', 'STRAT', 'OBJNR', 'ERSDT', 'ERNAM', 'AEDAT', 'AENAM', 'ABRHO', 'HUNIT', 'STICH', 'LVORM', 'EQUNR', 'TPLNR', 'START_DATE', 'HORIZ'], '').map(r => [r.WARPL, r])); });
const planItems = (c: Ctx) => cached(c, 'MPOS', () => rd(c, 'MPOS (maintenance items)', 'MPOS', ['WAPOS', 'WARPL', 'EQUNR', 'IWERK', 'AUART', 'PSTXT', 'INACT', 'ILOAN', 'PLNTY', 'PLNNR', 'PLNAL', 'QMART', 'ERSDT'], '').map((r): Row => ({ ...r, TPLNR: tplOf(c, r.ILOAN) })));
const calls = (c: Ctx) => cached(c, 'MHIS', () => rd(c, 'MHIS (maintenance plan call history)', 'MHIS', ['WARPL', 'ABNUM', 'ZAEHL', 'NPLDA', 'HORDA', 'LRMDT', 'TSTAT', 'STADT', 'TERMA'], ''));
const callPhase = (c: Ctx, h: Row) => valid(h.LRMDT) ? 'Completed' : valid(h.HORDA) ? 'Called' : valid(h.NPLDA) && h.NPLDA < c.now.date ? 'Due, not called' : 'Scheduled (waiting)';
const CALL_MEANING: Record<string, string> = {
  'Completed': 'The call was released and its order or notification was confirmed as completed (completion date MHIS-LRMDT).',
  'Called': 'The plan date was reached and the call object (order or notification) was created (call date MHIS-HORDA); completion is not yet recorded.',
  'Due, not called': 'The planned date (MHIS-NPLDA) is before the ECC date but no call object was created \u2014 deadline monitoring (IP30) has not called it.',
  'Scheduled (waiting)': 'The planned date is in the future; the plan will call it automatically within its call horizon.'
};

// ---------- builders ----------
function notifStatus(c: Ctx): Built {
  const all = notifs(c); const today = c.now.date; const open = all.filter(n => n._open);
  const byPhase = [...countBy(all, notifPhase).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ PHASE: k, NOTIFICATIONS: n, SHARE: pct(n, all.length) }));
  const byType = [...countBy(all, n => lab(notifTypeT(c), n.QMART)).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ TYPE: k, NOTIFICATIONS: n, OPEN: all.filter(x => lab(notifTypeT(c), x.QMART) === k && x._open).length, BREAKDOWNS: all.filter(x => lab(notifTypeT(c), x.QMART) === k && x._bd).length }));
  const attention = [
    { ATTENTION: 'Open notifications', COUNT: open.length },
    { ATTENTION: 'Open and past required end date', COUNT: open.filter(n => valid(n.LTRMN) && n.LTRMN < today).length },
    { ATTENTION: 'Open breakdowns', COUNT: open.filter(n => n._bd).length },
    { ATTENTION: 'Outstanding (not yet in process)', COUNT: all.filter(n => n._st.has(N.OSNO) && n._open).length },
    { ATTENTION: 'Open without order', COUNT: open.filter(n => !n0(n.AUFNR)).length },
    { ATTENTION: 'Outstanding tasks (OSTS)', COUNT: all.filter(n => n._st.has(N.OSTS)).length },
    { ATTENTION: 'Flagged for deletion', COUNT: all.filter(n => n._st.has(N.DLFL)).length }
  ];
  const list = sortDesc(all, n => (n._open ? 1e9 : 0) + n0(n.ERDAT));
  return {
    sections: [
      { title: 'Maintenance notifications \u2014 status summary', columns: [['PHASE', 'Phase'], ['NOTIFICATIONS', 'Notifications'], ['SHARE', 'Share']], rows: byPhase, stats: [{ label: 'Maintenance notifications', value: fmt(all.length) }, { label: 'Open', value: fmt(open.length) }, { label: 'Breakdowns', value: fmt(all.filter(n => n._bd).length) }, { label: 'Latest created', value: fd(maxDate(all.filter(n => n.ERDAT <= today), 'ERDAT')) }], note: `Every notification in live QMEL/QMIH. Rule: ${NOTIF_RULE}. ECC date ${fd(today)}.` },
      { title: 'Statuses needing attention', columns: [['ATTENTION', 'Status'], ['COUNT', 'Notifications']], rows: attention, note: 'Live JEST/QMEL.' },
      { title: 'By notification type', columns: [['TYPE', 'Type'], ['NOTIFICATIONS', 'Notifications'], ['OPEN', 'Open'], ['BREAKDOWNS', 'Breakdowns']], rows: byType, note: 'TQ80_T texts.' },
      { title: 'Notifications (open first, newest first)', columns: NOTIF_COLS, rows: list.map(n => notifRow(c, n)), note: 'Live QMEL/QMIH/JEST/EQKT/IFLOTX.', pageSize: 25 }
    ],
    facts: { ecc_date: fd(today), notifications: all.length, open: open.length, by_phase: byPhase, attention, by_type: byType.slice(0, 10), newest_open: list.filter(n => n._open).slice(0, 10).map(n => notifRow(c, n)) }
  };
}

function ordersToday(c: Ctx): Built {
  const all = orders(c); const today = c.now.date;
  const touched = (o: Order) => [o.ERDAT, o.AEDAT].filter(valid);
  let day = today; let sel = all.filter(o => touched(o).includes(day)); let fallback = false;
  if (!sel.length) { fallback = true; day = all.flatMap(touched).filter(d => d <= today).sort().reverse()[0] || ''; sel = all.filter(o => touched(o).includes(day)); }
  const cf = confs(c).filter(r => r.ERSDA === day && sel.some(o => o.AUFNR === r.AUFNR));
  const rows = sel.map(o => ({ EVENT: o.ERDAT === day ? 'Created' : 'Changed', ...orderRow(c, o) }));
  const users = [...countBy([...sel.flatMap(o => [o.ERDAT === day ? o.ERNAM : '', o.AEDAT === day ? o.AENAM : ''].filter(Boolean)), ...cf.map(r => r.ERNAM)], u => u).entries()].sort((a, b) => b[1] - a[1]).map(([u, n]) => ({ USER: u, EVENTS: n, KIND: /^IP\d{2}/.test(u) ? 'Background: maintenance plan scheduling (user name = transaction + date)' : 'Dialog / RFC user' }));
  const procs = [...countBy(sel, o => o.WARPL ? 'Maintenance plan call (preventive)' : o.QMNUM && n0(o.QMNUM) ? 'From notification (corrective)' : 'Created directly').entries()].map(([k, n]) => ({ PROCESS: k, ORDERS: n }));
  const byType = [...countBy(sel, o => lab(orderTypeT(c), o.AUART)).entries()].map(([k, n]) => ({ PROCESS: `Order type ${k}`, ORDERS: n }));
  const label = fallback ? `none created or changed today (${fd(today)}); the latest day with order activity is ${fd(day)}` : `today, ${fd(today)}`;
  return {
    sections: [
      { title: `Maintenance orders created or changed \u2014 ${label}`, columns: [['EVENT', 'Event'], ...ORDER_COLS], rows, stats: [{ label: 'Maintenance orders (all)', value: fmt(all.length) }, { label: `Orders on ${fd(day)}`, value: fmt(sel.length) }, { label: 'Confirmations entered that day', value: fmt(cf.length) }], note: `Live AUFK (created ERDAT/ERNAM, changed AEDAT/AENAM), AFIH, AFKO, JEST; confirmations AFRU. ${ORDER_RULE}. ECC date ${fd(today)}.`, pageSize: 25 },
      { title: 'Responsible users', columns: [['USER', 'User'], ['EVENTS', 'Events'], ['KIND', 'Kind']], rows: users, note: 'Creator, changer and confirmation entry user.' },
      { title: 'Responsible processes', columns: [['PROCESS', 'Process'], ['ORDERS', 'Orders']], rows: [...procs, ...byType], note: 'Origin from AFIH (maintenance plan WARPL / notification QMNUM); order type texts T003P.' }
    ],
    facts: { ecc_date: fd(today), scope: label, orders: rows.slice(0, 20), users, processes: [...procs, ...byType] }
  };
}

function equiIssueData(c: Ctx) {
  return cached(c, 'equiIssues', () => {
    const today = c.now.date; const eq = equipment(c);
    const nByE = group(notifs(c).filter(n => n.EQUNR), n => n.EQUNR); const oByE = group(orders(c).filter(o => o.EQUNR), o => o.EQUNR);
    const inPlan = new Set(planItems(c).map(i => i.EQUNR).filter(Boolean));
    const out: Record<string, any>[] = [];
    for (const e of eq.values()) {
      const used = nByE.has(e.EQUNR) || oByE.has(e.EQUNR) || inPlan.has(e.EQUNR);
      const ns = (nByE.get(e.EQUNR) || []).filter(n => n._open); const os = (oByE.get(e.EQUNR) || []).filter(o => o._open);
      const f: string[] = []; let cat = ''; let sev = 0;
      const bd = ns.filter(n => n._bd);
      if (bd.length) { cat = 'Failed'; sev = 5; f.push(`${bd.length} open breakdown notification(s): ${bd.slice(0, 3).map(n => unpad(n.QMNUM)).join(', ')}`); }
      const inactive = e._st.has(E.INAC) || e._st.has(E.DLFL);
      if (inactive && (ns.length || os.length)) { cat = cat || 'Blocked'; sev = Math.max(sev, 4); f.push(`equipment ${e._st.has(E.DLFL) ? 'flagged for deletion' : 'inactive'} but has ${ns.length} open notifications / ${os.length} open orders`); }
      const lk = os.filter(o => o._st.has(O.LKD)); if (lk.length) { cat = cat || 'Blocked'; sev = Math.max(sev, 4); f.push(`${lk.length} open order(s) locked (LKD)`); }
      const lateO = os.filter(o => valid(o.GLTRP) && o.GLTRP < today); const lateN = ns.filter(n => valid(n.LTRMN) && n.LTRMN < today);
      if (lateO.length || lateN.length) { cat = cat || 'Overdue'; sev = Math.max(sev, 3); f.push(`${lateO.length} open order(s) past basic finish, ${lateN.length} open notification(s) past required end`); }
      const miss = [!e.IWERK ? 'no maintenance plant' : '', !e._text ? 'no description' : '', e._st.has(E.INST) && !e._loc?.TPLNR && !e.HEQUI ? 'installed but no functional location / superior equipment' : ''].filter(Boolean);
      if (miss.length && !inactive && used) { cat = cat || 'Incomplete'; sev = Math.max(sev, 2); f.push(miss.join(', ')); }
      if (!cat && (ns.length || os.length)) { cat = 'Open'; sev = 1; f.push(`${ns.length} open notification(s), ${os.length} open order(s)`); }
      if (cat) out.push({ CATEGORY: cat, EQUIPMENT: unpad(e.EQUNR), DESCRIPTION: e._text, CATEGORY_TYPE: e.EQTYP, OBJECT_TYPE: e.EQART, PLANT: plant(c, e.IWERK), FUNC_LOC: flocLabel(c, e._loc?.TPLNR || ''), STATUS: e._status, OPEN_NOTIFS: ns.length, OPEN_ORDERS: os.length, FINDINGS: f.join('; '), _s: sev });
    }
    return sortDesc(out, r => r._s * 1000 + r.OPEN_NOTIFS + r.OPEN_ORDERS);
  });
}
const EQUI_RULE = 'failed = open breakdown notification on the equipment; blocked = equipment inactive/flagged for deletion while it has open work, or an open order locked (LKD); overdue = open order past basic finish (AFKO-GLTRP) or open notification past required end (QMEL-LTRMN); incomplete = active equipment used in maintenance (notifications, orders or maintenance plan items) without maintenance plant, description, or (when installed) functional location/superior equipment; open = other open notifications or orders';
function equiIssues(c: Ctx): Built {
  const rows = equiIssueData(c); const cat = [...countBy(rows, r => r.CATEGORY).entries()].map(([k, n]) => ({ CATEGORY: k, EQUIPMENT: n }));
  return {
    sections: [
      { title: 'Equipment that is open, incomplete, failed, blocked or overdue', columns: [['CATEGORY', 'Category'], ['EQUIPMENT', 'Equipment'], ['DESCRIPTION', 'Description'], ['CATEGORY_TYPE', 'Equipment category'], ['OBJECT_TYPE', 'Object type'], ['PLANT', 'Maintenance plant'], ['FUNC_LOC', 'Functional location'], ['STATUS', 'Status'], ['OPEN_NOTIFS', 'Open notifications'], ['OPEN_ORDERS', 'Open orders'], ['FINDINGS', 'Findings']], rows: rows.map(clean), stats: [{ label: 'Equipment (all)', value: fmt(equipment(c).size) }, { label: 'In scope', value: fmt(rows.length) }, ...cat.map(x => ({ label: x.CATEGORY, value: fmt(x.EQUIPMENT) }))], note: `Every equipment in live EQUI/EQUZ/EQKT/JEST with QMEL/QMIH and AUFK/AFIH/AFKO. Rule: ${EQUI_RULE}. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'By category', columns: [['CATEGORY', 'Category'], ['EQUIPMENT', 'Equipment']], rows: cat, note: 'Stated rule.' }
    ],
    facts: { ecc_date: fd(c.now.date), equipment: equipment(c).size, by_category: cat, top: rows.slice(0, 15).map(clean) }
  };
}

function flocScore(c: Ctx) {
  return cached(c, 'flocScore', () => {
    const today = c.now.date; const fls = flocs(c); const cs = costs(c);
    const eqT = (e: string) => equipment(c).get(e)?._loc?.TPLNR || '';
    const tOfN = (n: Notif) => n._tpl || eqT(n.EQUNR); const tOfO = (o: Order) => o._tpl || eqT(o.EQUNR);
    const nBy = group(notifs(c).filter(tOfN), tOfN); const oBy = group(orders(c).filter(tOfO), tOfO);
    const rows = [...new Set([...nBy.keys(), ...oBy.keys()])].map(t => {
      const ns = nBy.get(t) || []; const os = oBy.get(t) || []; const f = fls.get(t);
      const act = os.map(o => ({ v: cs.get(o.OBJNR)?.actual || 0, cur: cs.get(o.OBJNR)?.cur || '' }));
      const openN = ns.filter(n => n._open); const oldest = openN.filter(n => valid(n.ERDAT)).reduce((m, n) => Math.max(m, days(n.ERDAT, today)), 0);
      return { FUNC_LOC: f?._label || t, DESCRIPTION: f?._text || '', PLANT: plant(c, f?.IWERK || ''), STATUS: f?._status || 'not in IFLOT', NOTIFICATIONS: ns.length, OPEN_NOTIFS: openN.length, BREAKDOWNS: ns.filter(n => n._bd).length, DOWNTIME_H: h1(ns.reduce((a, n) => a + (n._bd ? n._down : 0), 0)), ORDERS: os.length, OPEN_ORDERS: os.filter(o => o._open).length, ACTUAL_COSTS: money(act), OLDEST_OPEN_DAYS: oldest || '', _cost: act.reduce((a, x) => a + x.v, 0), _age: oldest };
    });
    const mx = (k: string) => Math.max(1, ...rows.map((r: any) => Number(r[k]) || 0));
    const m = { n: mx('NOTIFICATIONS'), b: mx('BREAKDOWNS'), d: mx('DOWNTIME_H'), o: mx('ORDERS'), c: Math.max(1, ...rows.map(r => r._cost)), a: Math.max(1, ...rows.map(r => r._age)) };
    for (const r of rows as any[]) r.SCORE = Math.round(25 * r._cost / m.c + 20 * r.DOWNTIME_H / m.d + 15 * r.BREAKDOWNS / m.b + 15 * r.NOTIFICATIONS / m.n + 10 * r.ORDERS / m.o + 15 * r._age / m.a);
    return sortDesc(rows as any[], r => r.SCORE);
  });
}
function flocTop(c: Ctx): Built {
  const rows = flocScore(c); const top = rows.slice(0, 20);
  return {
    sections: [
      { title: 'Top 20 functional locations by business impact, value, volume, age and severity', columns: [['SCORE', 'Score'], ['FUNC_LOC', 'Functional location'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['STATUS', 'Status'], ['NOTIFICATIONS', 'Notifications'], ['OPEN_NOTIFS', 'Open'], ['BREAKDOWNS', 'Breakdowns'], ['DOWNTIME_H', 'Downtime (h)'], ['ORDERS', 'Orders'], ['OPEN_ORDERS', 'Open orders'], ['ACTUAL_COSTS', 'Actual costs'], ['OLDEST_OPEN_DAYS', 'Oldest open notification (days)']], rows: top.map(clean), stats: [{ label: 'Functional locations (all)', value: fmt(flocs(c).size) }, { label: 'With notifications or orders', value: fmt(rows.length) }], note: `Notifications and orders are assigned to a functional location from their location data (ILOA-TPLNR) or the equipment's location. Score (stated rule): 25 \u00d7 actual costs/highest (cost amounts compared numerically within the ranking only) + 20 \u00d7 downtime/highest + 15 \u00d7 breakdowns/most + 15 \u00d7 notifications/most + 10 \u00d7 orders/most + 15 \u00d7 oldest open notification age/oldest. ${COST_RULE}. ECC date ${fd(c.now.date)}.` }
    ],
    facts: { functional_locations: flocs(c).size, with_activity: rows.length, top_20: top.map(clean) }
  };
}

function compareDims<T>(cur: T[], prev: T[], dims: [string, (r: T) => string][]) {
  return dims.flatMap(([d, f]) => { const a = countBy(cur, f), b = countBy(prev, f); return [...new Set([...a.keys(), ...b.keys()])].map(k => ({ DIMENSION: d, VALUE: k, CURRENT: a.get(k) || 0, PREVIOUS: b.get(k) || 0, CHANGE: (a.get(k) || 0) - (b.get(k) || 0) })); }).sort((x, y) => Math.abs(y.CHANGE) - Math.abs(x.CHANGE));
}
function notifCompare(c: Ctx): Built {
  const all = notifs(c).filter(n => valid(n.ERDAT) && n.ERDAT <= c.now.date);
  const inW = (d: string, w: string) => d >= w && d <= addDays(w, 6);
  let cw = weekStart(c.now.date), pw = addDays(cw, -7); let label = `this week (${fd(cw)}\u2013${fd(c.now.date)}) vs last week (${fd(pw)}\u2013${fd(addDays(pw, 6))})`;
  if (!all.some(n => inW(n.ERDAT, cw) || inW(n.ERDAT, pw))) {
    cw = weekStart(maxDate(all, 'ERDAT')); const earlier = maxDate(all.filter(n => n.ERDAT < cw), 'ERDAT'); pw = earlier ? weekStart(earlier) : addDays(cw, -7);
    label = `no maintenance notifications created this week or last week; latest week with notifications (${fd(cw)}) vs the previous week with notifications (${fd(pw)})`;
  }
  const cur = all.filter(n => inW(n.ERDAT, cw)), prev = all.filter(n => inW(n.ERDAT, pw));
  const rows = compareDims<Notif>(cur, prev, [['Notification type', n => lab(notifTypeT(c), n.QMART)], ['Maintenance plant', n => plant(c, n.IWERK) || '(none)'], ['Priority', n => prio(c, n.ARTPR, n.PRIOK) || '(none)'], ['Breakdown', n => n._bd ? 'breakdown' : 'no breakdown'], ['Phase', notifPhase], ['Created by', n => n.ERNAM || '(none)']]);
  const weekly = [...countBy(all, n => weekStart(n.ERDAT)).entries()].sort().reverse().slice(0, 12).map(([w, n]) => ({ WEEK: fd(w), NOTIFICATIONS: n }));
  return {
    sections: [
      { title: `Maintenance notifications \u2014 ${label}`, columns: [['DIMENSION', 'Dimension'], ['VALUE', 'Value'], ['CURRENT', 'Current week'], ['PREVIOUS', 'Previous week'], ['CHANGE', 'Change']], rows, stats: [{ label: 'Notifications current / previous', value: `${fmt(cur.length)} / ${fmt(prev.length)}` }, { label: 'Breakdowns current / previous', value: `${fmt(cur.filter(n => n._bd).length)} / ${fmt(prev.filter(n => n._bd).length)}` }], note: `Week of a notification = creation date (QMEL-ERDAT). ${NOTIF_RULE}. ECC date ${fd(c.now.date)}.` },
      { title: 'Notifications in the compared weeks', columns: [['WEEK', 'Week'], ...NOTIF_COLS], rows: [...cur.map(n => ({ WEEK: 'Current', ...notifRow(c, n) })), ...prev.map(n => ({ WEEK: 'Previous', ...notifRow(c, n) }))], note: 'Live QMEL/QMIH/JEST.', pageSize: 25 },
      { title: 'Notifications per week (latest weeks with notifications)', columns: [['WEEK', 'Week starting'], ['NOTIFICATIONS', 'Notifications']], rows: weekly, note: 'Live QMEL.' }
    ],
    facts: { comparison: label, current: cur.length, previous: prev.length, largest_changes: rows.filter(r => r.CHANGE).slice(0, 15), recent_weeks: weekly }
  };
}

function ordersMonth(c: Ctx): Built {
  const all = orders(c).filter(o => valid(o.ERDAT) && o.ERDAT <= c.now.date); const cs = costs(c);
  const mOf = (o: Order) => o.ERDAT.slice(0, 6);
  const thisM = monthStart(c.now.date), lastM = monthStart(addDays(thisM, -1));
  let m1 = thisM.slice(0, 6), m2 = lastM.slice(0, 6); let label = `this month (${ym(thisM)}) vs last month (${ym(lastM)})`;
  if (!all.some(o => [m1, m2].includes(mOf(o)))) { const ms = [...new Set(all.map(mOf))].sort().reverse(); [m1, m2] = [ms[0] || '', ms[1] || '']; label = `no maintenance orders created this month or last month; latest month with orders (${m1 ? ym(m1 + '01') : '-'}) vs the previous month with orders (${m2 ? ym(m2 + '01') : '-'})`; }
  const a = all.filter(o => mOf(o) === m1), b = all.filter(o => mOf(o) === m2);
  const rows = compareDims<Order>(a, b, [['Order type', o => lab(orderTypeT(c), o.AUART)], ['Plant', o => plant(c, o.IWERK || o.WERKS)], ['Phase', o => o._phase], ['Origin', o => o.WARPL ? 'maintenance plan' : o.QMNUM && n0(o.QMNUM) ? 'notification' : 'direct'], ['Created by', o => o.ERNAM || '(none)']]);
  const cost = (xs: Order[], k: 'plan' | 'actual') => money(xs.map(o => ({ v: cs.get(o.OBJNR)?.[k] || 0, cur: cs.get(o.OBJNR)?.cur || '' })));
  const monthly = [...countBy(all, mOf).entries()].sort().slice(-24).map(([k, n]) => ({ MONTH: ym(k + '01'), ORDERS: n, OPEN: all.filter(o => mOf(o) === k && o._open).length }));
  return {
    sections: [
      { title: `Maintenance orders \u2014 ${label}`, columns: [['DIMENSION', 'Dimension'], ['VALUE', 'Value'], ['CURRENT', 'Current'], ['PREVIOUS', 'Previous'], ['CHANGE', 'Change']], rows, stats: [{ label: 'Orders current / previous', value: `${fmt(a.length)} / ${fmt(b.length)}` }, { label: 'Actual costs current', value: cost(a, 'actual') }, { label: 'Actual costs previous', value: cost(b, 'actual') }, { label: 'All maintenance orders (complete dataset)', value: fmt(orders(c).length) }], note: `Complete live AUFK order category 30 (${fmt(orders(c).length)} orders; month = creation date ERDAT) with AFIH, JEST and PMCO. ${COST_RULE}. ECC date ${fd(c.now.date)}.` },
      { title: 'Orders in the compared months', columns: [['PERIOD', 'Period'], ...ORDER_COLS], rows: [...a.map(o => ({ PERIOD: 'Current', ...orderRow(c, o) })), ...b.map(o => ({ PERIOD: 'Previous', ...orderRow(c, o) }))], note: 'Live AUFK/AFIH/AFKO/JEST.', pageSize: 25 },
      { title: 'Orders per month', columns: [['MONTH', 'Month'], ['ORDERS', 'Orders'], ['OPEN', 'Still open']], rows: monthly, note: 'Latest 24 months with orders.' }
    ],
    facts: { comparison: label, current: a.length, previous: b.length, actual_costs: { current: cost(a, 'actual'), previous: cost(b, 'actual') }, changes: rows.filter(r => r.CHANGE).slice(0, 20), monthly: monthly.slice(-12) }
  };
}

function plansObject(c: Ctx): Built {
  const pl = plansM(c); const items = planItems(c); const hist = calls(c); const st = statuses(c, 'maintenance plans', 'WO');
  const n = nums(c.query); const toks = (c.query.match(/\b[A-Z0-9][A-Z0-9\-_/]{2,39}\b/g) || []);
  let sel: Row[] = []; let reason = '';
  const byPlan = n.map(x => x.padStart(12, '0')).find(x => pl.has(x));
  const byEqui = !byPlan ? n.map(x => x.padStart(18, '0')).find(x => items.some(i => i.EQUNR === x)) : undefined;
  const byFloc = !byPlan && !byEqui ? toks.map(t => t.toUpperCase()).map(t => [...flocs(c).values()].find(f => f._label === t || f.TPLNR === t)?.TPLNR).find(t => t && items.some(i => i.TPLNR === t)) : undefined;
  if (byPlan) { sel = [pl.get(byPlan)!]; reason = `maintenance plan ${unpad(byPlan)} named in the question`; }
  else if (byEqui) { sel = [...new Set(items.filter(i => i.EQUNR === byEqui).map(i => i.WARPL))].map(w => pl.get(w)!).filter(Boolean); reason = `equipment ${unpad(byEqui)} named in the question`; }
  else if (byFloc) { sel = [...new Set(items.filter(i => i.TPLNR === byFloc).map(i => i.WARPL))].map(w => pl.get(w)!).filter(Boolean); reason = `functional location ${flocLabel(c, byFloc)} named in the question`; }
  else { const latest = sortDesc(hist.filter(h => pl.has(h.WARPL)), h => n0(h.HORDA) || n0(h.NPLDA))[0]; const obj = latest ? items.find(i => i.WARPL === latest.WARPL && (i.EQUNR || i.TPLNR)) : undefined; sel = obj ? [...new Set(items.filter(i => (obj.EQUNR && i.EQUNR === obj.EQUNR) || (!obj.EQUNR && i.TPLNR === obj.TPLNR)).map(i => i.WARPL))].map(w => pl.get(w)!).filter(Boolean) : latest ? [pl.get(latest.WARPL)!] : []; reason = obj ? `no object was named, so the object of the most recently called plan (${obj.EQUNR ? `equipment ${equiLabel(c, obj.EQUNR)}` : `functional location ${flocLabel(c, obj.TPLNR)}`}) was selected \u2014 name a plan, equipment or functional location to choose another` : 'no maintenance plan has calls'; }
  const ids = new Set(sel.map(p => p.WARPL));
  const planRows = sel.map(p => { const s = stOf(st, p.OBJNR); const its = items.filter(i => i.WARPL === p.WARPL); const hs = hist.filter(h => h.WARPL === p.WARPL); return { PLAN: unpad(p.WARPL), TEXT: p.WPTXT, CATEGORY: p.MPTYP, STRATEGY: p.STRAT, CYCLE: n0(p.ABRHO) ? `call horizon ${p.ABRHO}%` : '', STATUS: `${s.text}${p.LVORM ? '; flagged for deletion' : ''}`, MEANING: p.LVORM || s.set.has(E.DLFL) ? 'Plan is flagged for deletion \u2014 no further calls.' : s.set.has(E.INAC) ? 'Plan is inactive \u2014 deadline monitoring creates no calls.' : 'Plan is active \u2014 calls are generated by deadline monitoring.', ITEMS: its.map(i => `${unpad(i.WAPOS)} ${i.PSTXT} (${i.EQUNR ? `equipment ${unpad(i.EQUNR)}` : i.TPLNR ? `func. loc. ${i.TPLNR}` : 'no object'}, order type ${i.AUART || '-'})`).join('; '), CALLS: hs.length, LAST_CALL: fd(maxDate(hs, 'HORDA')), NEXT_PLANNED: fd(hs.filter(h => !valid(h.HORDA) && valid(h.NPLDA) && h.NPLDA >= c.now.date).map(h => h.NPLDA).sort()[0] || ''), OVERDUE_UNCALLED: hs.filter(h => !valid(h.HORDA) && valid(h.NPLDA) && h.NPLDA < c.now.date).length, CREATED: `${fd(p.ERSDT)} ${p.ERNAM}`.trim() }; });
  const ck = (w: string, a: string) => `${w}|${unpad(String(a || '').trim())}`;
  const callObjs = new Map<string, string[]>(); for (const o of orders(c).filter(o => ids.has(o.WARPL))) { const k = ck(o.WARPL, o.ABNUM); callObjs.set(k, [...(callObjs.get(k) || []), `order ${unpad(o.AUFNR)} (${o._phase})`]); }
  for (const nn of notifs(c).filter(n => ids.has(n.WARPL))) { const k = ck(nn.WARPL, nn.ABNUM); callObjs.set(k, [...(callObjs.get(k) || []), `notification ${unpad(nn.QMNUM)} (${notifPhase(nn)})`]); }
  const callRows = sortDesc(hist.filter(h => ids.has(h.WARPL)), h => n0(h.NPLDA)).map(h => ({ PLAN: unpad(h.WARPL), CALL: unpad(h.ABNUM), PLANNED: fd(h.NPLDA), CALLED: fd(h.HORDA), COMPLETED: fd(h.LRMDT), STATUS: callPhase(c, h), FLAG: h.TSTAT ? `MHIS-TSTAT ${h.TSTAT}` : '', CALL_OBJECTS: (callObjs.get(ck(h.WARPL, h.ABNUM)) || []).join('; ') }));
  const expl = [...new Set(callRows.map(r => r.STATUS))].map(s => ({ STATUS: s, MEANING: CALL_MEANING[s] || '' }));
  return {
    sections: [
      { title: `Maintenance plans \u2014 ${reason}`, columns: [['PLAN', 'Plan'], ['TEXT', 'Text'], ['CATEGORY', 'Category'], ['STRATEGY', 'Strategy'], ['CYCLE', 'Scheduling'], ['STATUS', 'Status'], ['MEANING', 'Meaning'], ['ITEMS', 'Maintenance items'], ['CALLS', 'Calls'], ['LAST_CALL', 'Last call'], ['NEXT_PLANNED', 'Next planned (future)'], ['OVERDUE_UNCALLED', 'Past dates never called'], ['CREATED', 'Created']], rows: planRows, stats: [{ label: 'Plans selected', value: fmt(planRows.length) }, { label: 'Maintenance plans (all)', value: fmt(pl.size) }, { label: 'Calls of selected plans', value: fmt(callRows.length) }], note: `Live MPLA/MPOS/MHIS with JEST (TJ02T), call objects from AFIH/QMIH (plan + call number). ECC date ${fd(c.now.date)}.` },
      { title: 'Call history (scheduling)', columns: [['PLAN', 'Plan'], ['CALL', 'Call no.'], ['PLANNED', 'Planned date'], ['CALLED', 'Call date'], ['COMPLETED', 'Completion date'], ['STATUS', 'Status'], ['FLAG', 'Scheduling flag'], ['CALL_OBJECTS', 'Call objects']], rows: callRows, note: 'Live MHIS; status derived from its dates (stated in the meaning table).', pageSize: 25 },
      { title: 'What each status means (plain language)', columns: [['STATUS', 'Status'], ['MEANING', 'Meaning']], rows: [...expl, ...planRows.map(p => ({ STATUS: `Plan ${p.PLAN}: ${p.STATUS}`, MEANING: p.MEANING }))], note: 'Call status from MHIS dates; plan status from JEST/MPLA-LVORM.' }
    ],
    facts: { selection: reason, plans: planRows, calls: callRows.slice(0, 20), explanations: expl },
    style: 'explain'
  };
}

function selectNotif(c: Ctx, prefer: (n: Notif) => number): { n?: Notif; reason: string } {
  const hit = nums(c.query).map(x => x.padStart(12, '0')).map(x => notifByNo(c).get(x)).find(Boolean);
  if (hit) return { n: hit, reason: `notification ${unpad(hit.QMNUM)} named in the question` };
  const n = sortDesc(notifs(c), prefer)[0];
  return { n, reason: n ? '' : 'no maintenance notifications in ECC' };
}

function trace(c: Ctx): Built {
  const { n, reason: r0 } = selectNotif(c, x => (x._bd ? 4 : 0) + (n0(x.AUFNR) ? 3 : 0) + (x.EQUNR ? 2 : 0) + n0(x.ERDAT) / 1e9);
  const reason = r0 || 'no object was named, so the most recent breakdown notification with an order and equipment was selected';
  if (!n) return { sections: [{ title: 'No maintenance notification found', columns: [['INFO', 'Info']], rows: [{ INFO: reason }], note: 'Live QMEL.' }], facts: { reason } };
  const e = n.EQUNR ? equipment(c).get(n.EQUNR) : undefined; const tpl = n._tpl || e?._loc?.TPLNR || ''; const f = tpl ? flocs(c).get(tpl) : undefined;
  const o = n0(n.AUFNR) ? orderByNo(c).get(n.AUFNR) : orders(c).find(x => x.QMNUM === n.QMNUM);
  const cf = o ? confs(c).filter(r => r.AUFNR === o.AUFNR) : []; const sp = o ? spares(c).filter(r => r.AUFNR === o.AUFNR) : []; const cs = o ? costs(c).get(o.OBJNR) : undefined;
  const otherBd = n.EQUNR ? notifs(c).filter(x => x.EQUNR === n.EQUNR && x._bd && x.QMNUM !== n.QMNUM) : [];
  matTexts(c, sp.map(r => r.MATNR));
  const chain: Record<string, string | number>[] = [
    { STEP: '1. Maintenance notification', OBJECT: `${unpad(n.QMNUM)} ${lab(notifTypeT(c), n.QMART)}`, DATE: fd(n.ERDAT), STATUS: n._status, DETAIL: `${n.QMTXT}; priority ${prio(c, n.ARTPR, n.PRIOK) || '-'}; required end ${fd(n.LTRMN) || '-'}` },
    { STEP: '2. Breakdown / downtime', OBJECT: n._bd ? 'breakdown reported' : 'no breakdown flag', DATE: valid(n.AUSVN) ? `${fd(n.AUSVN)} ${ft(n.AUZTV)}` : '', STATUS: n._bd ? (valid(n.AUSBS) ? `ended ${fd(n.AUSBS)} ${ft(n.AUZTB)}` : 'no end recorded') : '', DETAIL: n._down ? `${h1(n._down)} h downtime` : '' },
    { STEP: '3. Equipment', OBJECT: e ? equiLabel(c, e.EQUNR) : 'none', DATE: e ? fd(e.ERDAT) : '', STATUS: e?._status || '', DETAIL: e ? `category ${e.EQTYP}, object type ${e.EQART || '-'}, plant ${e.IWERK || '-'}${e.MATNR ? `, material ${e.MATNR}` : ''}${e.SERNR ? `, serial ${e.SERNR}` : ''}; ${otherBd.length} other breakdowns on this equipment` : '' },
    { STEP: '4. Functional location', OBJECT: tpl ? flocLabel(c, tpl) : 'none', DATE: f ? fd(f.ERDAT) : '', STATUS: f?._status || '', DETAIL: f ? `plant ${f.IWERK || '-'}, cost center ${f._loc?.KOSTL ? unpad(f._loc.KOSTL) : '-'}, company code ${f._loc?.BUKRS || '-'}` : '' },
    { STEP: '5. Maintenance order', OBJECT: o ? `${unpad(o.AUFNR)} ${lab(orderTypeT(c), o.AUART)}` : 'none', DATE: o ? fd(o.ERDAT) : '', STATUS: o?._status || '', DETAIL: o ? `${o.KTEXT}; basic ${fd(o.GSTRP)} \u2192 ${fd(o.GLTRP)}; costs plan ${cs ? amt(cs.plan, cs.cur) : '0'} / actual ${cs ? amt(cs.actual, cs.cur) : '0'}` : '' },
    ...cf.map(r => ({ STEP: '6. Confirmation', OBJECT: `${unpad(r.RUECK)}/${unpad(r.RMZHL)} op ${r.VORNR}`, DATE: fd(r.BUDAT), STATUS: r.STOKZ ? 'reversed' : r.AUERU ? 'final' : 'partial', DETAIL: `${q3(n0(r.ISMNW))} ${r.ISMNE} by ${r.ERNAM}${r.LTXA1 ? ` \u2014 ${r.LTXA1}` : ''}` })),
    ...sp.map(r => ({ STEP: '7. Spare part', OBJECT: `${r.MATNR} ${desc(c, r.MATNR)}`.trim(), DATE: fd(r.BDTER), STATUS: r.XLOEK ? 'deleted' : r.KZEAR ? 'final issue' : 'open', DETAIL: `required ${q3(n0(r.BDMNG))} ${r.MEINS}, withdrawn ${q3(n0(r.ENMNG))}${r.BANFN ? `, purchase req. ${unpad(r.BANFN)}` : ''}` }))
  ];
  return {
    sections: [{ title: `Trace \u2014 notification ${unpad(n.QMNUM)} across breakdown, equipment, functional location, order, confirmations and spare parts`, columns: [['STEP', 'Step'], ['OBJECT', 'Object'], ['DATE', 'Date'], ['STATUS', 'Status'], ['DETAIL', 'Detail']], rows: chain, stats: [{ label: 'Selection', value: reason }, { label: 'Other breakdowns on the equipment', value: fmt(otherBd.length) }], note: `Live QMEL/QMIH/JEST, EQUI/EQUZ/EQKT, IFLOT/IFLOTX/ILOA, AUFK/AFIH/AFKO, AFRU, RESB, PMCO. ECC date ${fd(c.now.date)}.` }],
    facts: { selection: reason, chain, other_breakdowns: otherBd.slice(0, 10).map(x => ({ notification: unpad(x.QMNUM), start: fd(x.AUSVN), hours: h1(x._down) })) },
    style: 'explain'
  };
}

function breakdownChecks(c: Ctx, config: boolean) {
  const today = c.now.date; const out: Record<string, any>[] = [];
  const add = (n: Notif, kind: string, f: string, sev: number) => out.push({ SEVERITY: sev >= 3 ? 'High' : sev === 2 ? 'Medium' : 'Low', KIND: kind, ...notifRow(c, n), FINDING: f, _s: sev });
  for (const n of notifs(c).filter(x => x._bd)) {
    const o = n0(n.AUFNR) ? orderByNo(c).get(n.AUFNR) : undefined; const e = n.EQUNR ? equipment(c).get(n.EQUNR) : undefined;
    const calc = valid(n.AUSVN) && valid(n.AUSBS) ? (stamp(n.AUSBS, n.AUZTB) - stamp(n.AUSVN, n.AUZTV)) / 3_600_000 : null; const rec = fl(n.AUSZT) / 3600;
    if (!config) {
      if (!valid(n.AUSVN)) add(n, 'Missing data', 'Breakdown without malfunction start date', 3);
      if (!n.EQUNR && !n._tpl) add(n, 'Missing data', 'Breakdown without equipment and functional location', 3);
      if (calc !== null && calc < 0) add(n, 'Unusual value', `Malfunction end ${fd(n.AUSBS)} before start ${fd(n.AUSVN)}`, 3);
      if (calc !== null && rec > 0 && Math.abs(calc - rec) > Math.max(1, 0.1 * calc)) add(n, 'Inconsistent value', `Recorded breakdown duration ${h1(rec)} h differs from start/end (${h1(calc)} h)`, 2);
      if (calc !== null && calc > 24 * 30) add(n, 'Unusual value', `Downtime of ${h1(calc / 24)} days`, 2);
      if (!n._open && !valid(n.AUSBS)) add(n, 'Inconsistent status', 'Notification completed but malfunction end not recorded', 2);
      if (n._open && valid(n.AUSBS)) add(n, 'Inconsistent status', `Malfunction ended ${fd(n.AUSBS)} but notification still open`, 1);
      if (n._open && !valid(n.AUSBS) && valid(n.AUSVN)) add(n, 'Open breakdown', `Equipment down since ${fd(n.AUSVN)} (${fmt(days(n.AUSVN, today))} days, no end recorded)`, 3);
      if (n0(n.AUFNR) && !o) add(n, 'Missing data', `Linked order ${unpad(n.AUFNR)} not found as maintenance order`, 2);
      if (!n.PRIOK) add(n, 'Missing data', 'No priority', 1);
    } else {
      if (!n0(n.AUFNR) && !orders(c).some(x => x.QMNUM === n.QMNUM)) add(n, 'Process', 'Breakdown without maintenance order (expected: breakdown \u2192 corrective order)', 3);
      if (o?.WARPL) add(n, 'Process', `Breakdown handled by a preventive plan order (plan ${unpad(o.WARPL)})`, 2);
      if (o && !o._open && n._open) add(n, 'Process', `Order ${unpad(o.AUFNR)} ${o._phase.toLowerCase()} but notification still open`, 2);
      if (o && o._open && !n._open) add(n, 'Process', `Notification completed while order ${unpad(o.AUFNR)} is still open (${o._phase})`, 2);
      if (o && n.EQUNR && o.EQUNR && o.EQUNR !== n.EQUNR) add(n, 'Configuration', `Order equipment ${unpad(o.EQUNR)} differs from notification equipment ${unpad(n.EQUNR)}`, 2);
      if (e && (e._st.has(E.INAC) || e._st.has(E.DLFL))) add(n, 'Configuration', `Breakdown on equipment that is ${e._st.has(E.DLFL) ? 'flagged for deletion' : 'inactive'}`, 2);
      if (!n.IWERK) add(n, 'Configuration', 'No maintenance planning plant', 1);
      if (o && valid(n.AUSVN) && valid(o.ERDAT) && days(n.AUSVN, o.ERDAT) > 7) add(n, 'Process', `Order created ${fmt(days(n.AUSVN, o.ERDAT))} days after breakdown start`, 1);
    }
  }
  return sortDesc(out, r => r._s * 1e9 + n0(String(r.CREATED).slice(0, 10).replace(/-/g, '')));
}
function breakdownIssues(c: Ctx, config: boolean): Built {
  const rows = breakdownChecks(c, config); const bd = notifs(c).filter(n => n._bd);
  const cat = [...countBy(rows, r => `${r.KIND}: ${String(r.FINDING).replace(/\d[\d.,]*/g, 'N').replace(/\s*\([^)]*\)\s*$/, '').trim()}`).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ FINDING: k, COUNT: n }));
  const title = config ? 'Breakdowns that do not match the expected business process or configuration' : 'Breakdowns with unusual values, missing data or inconsistent statuses';
  const rule = config ? 'Expected (stated rules): a breakdown leads to a corrective maintenance order that is not a preventive plan order, order and notification refer to the same equipment and are completed together, the equipment is active, a maintenance plant is set, and the order is created within 7 days of the malfunction start.' : 'Checks (stated rules): malfunction start present, object present, end after start, recorded duration matches start/end (10% / 1 h), downtime over 30 days, completion vs malfunction end, open breakdowns, linked order exists, priority present.';
  return {
    sections: [
      { title, columns: [['SEVERITY', 'Severity'], ['KIND', 'Kind'], ...NOTIF_COLS, ['FINDING', 'Finding']], rows: rows.map(clean), stats: [{ label: 'Breakdown notifications', value: fmt(bd.length) }, { label: 'Findings', value: fmt(rows.length) }, { label: 'High severity', value: fmt(rows.filter(r => r.SEVERITY === 'High').length) }], note: `${rule} Every breakdown (QMIH-MSAUS) in live QMEL/QMIH with JEST, AUFK/AFIH, EQUI. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Count']], rows: cat, note: 'Stated rules.' }
    ],
    facts: { breakdowns: bd.length, findings: rows.length, by_type: cat.slice(0, 12), top: rows.slice(0, 15).map(clean) }
  };
}

function downtimeData(c: Ctx) {
  return cached(c, 'downtime', () => {
    const today = c.now.date; const bd = notifs(c).filter(n => n._bd); const perEq = countBy(bd.filter(n => n.EQUNR), n => n.EQUNR);
    return sortDesc(bd.map(n => {
      const ongoing = n._open && !valid(n.AUSBS) && valid(n.AUSVN); const f: string[] = []; let s = 0;
      if (ongoing) { f.push(`ongoing \u2014 down since ${fd(n.AUSVN)} (${fmt(days(n.AUSVN, today))} days, no end recorded)`); s += 50; }
      if (n._down >= 24) { f.push(`${h1(n._down)} h recorded downtime`); s += Math.min(25, n._down / 24); }
      if (n0(n.PRIOK) && n0(n.PRIOK) <= 2) { f.push(`priority ${prio(c, n.ARTPR, n.PRIOK)}`); s += 10; }
      if ((perEq.get(n.EQUNR) || 0) >= 2) { f.push(`${perEq.get(n.EQUNR)} breakdowns on this equipment`); s += 10; }
      if (n._open && !n0(n.AUFNR)) { f.push('open without order'); s += 5; }
      return { ATTENTION: s >= 50 ? 'Immediate' : s >= 20 ? 'High' : s > 0 ? 'Watch' : 'None', SCORE: Math.round(s), ...notifRow(c, n), START: valid(n.AUSVN) ? `${fd(n.AUSVN)} ${ft(n.AUZTV)}` : '', END: valid(n.AUSBS) ? `${fd(n.AUSBS)} ${ft(n.AUZTB)}` : '', FINDINGS: f.join('; '), _s: s };
    }), r => r._s);
  });
}
const DOWN_RULE = 'attention score (stated rule): ongoing breakdown without end +50, recorded downtime \u2265 24 h + up to 25 (1 per day), priority 1\u20132 +10, equipment with \u2265 2 breakdowns +10, open without order +5; Immediate \u2265 50, High \u2265 20';
function downtimeAttention(c: Ctx): Built {
  const rows = downtimeData(c); const need = rows.filter(r => r._s > 0);
  return {
    sections: [
      { title: 'Downtime that requires immediate business or technical attention', columns: [['ATTENTION', 'Attention'], ['SCORE', 'Score'], ['NOTIFICATION', 'Notification'], ['DESCRIPTION', 'Description'], ['EQUIPMENT', 'Equipment'], ['FUNC_LOC', 'Functional location'], ['PLANT', 'Plant'], ['PRIORITY', 'Priority'], ['PHASE', 'Phase'], ['START', 'Malfunction start'], ['END', 'Malfunction end'], ['DOWNTIME_H', 'Downtime (h)'], ['ORDER', 'Order'], ['FINDINGS', 'Findings']], rows: need.map(clean), stats: [{ label: 'Breakdowns with downtime data', value: fmt(rows.length) }, { label: 'Immediate', value: fmt(rows.filter(r => r.ATTENTION === 'Immediate').length) }, { label: 'High', value: fmt(rows.filter(r => r.ATTENTION === 'High').length) }, { label: 'Total recorded downtime (h)', value: fmt(h1(rows.reduce((a, r) => a + (Number(r.DOWNTIME_H) || 0), 0))) }], note: `Rule: ${DOWN_RULE}. ${NOTIF_RULE}. ECC date ${fd(c.now.date)}.`, pageSize: 25 }
    ],
    facts: { breakdowns: rows.length, immediate: rows.filter(r => r.ATTENTION === 'Immediate').length, high: rows.filter(r => r.ATTENTION === 'High').length, top: need.slice(0, 15).map(clean) }
  };
}

function sparesRecurring(c: Ctx): Built {
  const today = c.now.date; const all = spares(c).filter(r => !r.XLOEK);
  const w = windowOrLatest(all, r => r.BDTER, addDays(today, -89), today, 'the last 90 days', 'spare-parts requirements'); const sel = w.rows;
  matTexts(c, sel.map(r => r.MATNR));
  const eqOf = (r: Row) => orderByNo(c).get(r.AUFNR)?.EQUNR || '';
  const short = sel.filter(r => !r.KZEAR && n0(r.ENMNG) < n0(r.BDMNG) && r.BDTER < today && r.POSTP === 'L');
  const problems = [
    { PROBLEM: 'Required but not (fully) withdrawn after the requirement date', COUNT: short.length, DETAIL: 'stock items (L), no final issue' },
    { PROBLEM: 'Withdrawal not yet allowed (order not released)', COUNT: sel.filter(r => !r.XWAOK && !r.KZEAR).length, DETAIL: 'RESB-XWAOK' },
    { PROBLEM: 'Non-stock items without purchase requisition', COUNT: sel.filter(r => r.POSTP === 'N' && !r.BANFN).length, DETAIL: '' },
    { PROBLEM: 'Orders with material shortage status (MSPT)', COUNT: new Set(sel.filter(r => orderByNo(c).get(r.AUFNR)?._st.has(O.MSPT)).map(r => r.AUFNR)).size, DETAIL: 'JEST' },
    { PROBLEM: 'Same material required repeatedly for the same equipment', COUNT: [...countBy(sel.filter(r => r.MATNR && eqOf(r)), r => `${eqOf(r)}|${r.MATNR}`).values()].filter(n => n >= 2).length, DETAIL: 'material/equipment pairs with \u2265 2 requirements' }
  ];
  const rec = [...group(sel.filter(r => r.MATNR), r => r.MATNR).entries()].filter(([, xs]) => xs.length >= 2).map(([m, xs]) => ({ MATERIAL: m, DESCRIPTION: desc(c, m), REQUIREMENTS: xs.length, ORDERS: new Set(xs.map(x => x.AUFNR)).size, EQUIPMENT: [...new Set(xs.map(eqOf).filter(Boolean))].slice(0, 5).map(unpad).join(', '), REQUIRED: q3(xs.reduce((a, x) => a + n0(x.BDMNG), 0)), NOT_WITHDRAWN: xs.filter(x => short.includes(x)).length })).sort((a, b) => b.REQUIREMENTS - a.REQUIREMENTS);
  return {
    sections: [
      { title: `Spare-parts requirement problems \u2014 ${w.label}`, columns: [['PROBLEM', 'Problem'], ['COUNT', 'Count'], ['DETAIL', 'Detail']], rows: problems, stats: [{ label: 'Requirements in scope', value: fmt(sel.length) }, { label: 'Requirements of maintenance orders (all)', value: fmt(all.length) }], note: `Live RESB (components of maintenance orders, not deleted; window on requirement date BDTER) with AUFK/AFIH/JEST and MAKT. ECC date ${fd(today)}.` },
      { title: 'Recurring materials (required 2 or more times)', columns: [['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['REQUIREMENTS', 'Requirements'], ['ORDERS', 'Orders'], ['EQUIPMENT', 'Equipment'], ['REQUIRED', 'Total required'], ['NOT_WITHDRAWN', 'Not withdrawn']], rows: rec, note: 'Live RESB.' },
      { title: 'Requirements in scope', columns: SPARE_COLS, rows: sortDesc(sel, r => n0(r.BDTER)).map(r => spareRow(c, r)), note: 'Live RESB/EBAN/AUFK.', pageSize: 25 }
    ],
    facts: { scope: w.label, requirements: sel.length, problems, recurring: rec.slice(0, 10) }
  };
}
function sparesEvidence(c: Ctx): Built {
  const all = sortDesc(spares(c), r => n0(r.BDTER)); matTexts(c, all.map(r => r.MATNR));
  const rows = all.map(r => ({ ...spareRow(c, r), SOURCE: `RESB ${unpad(r.RSNUM)}/${unpad(r.RSPOS)}; AUFK ${unpad(r.AUFNR)}${r.BANFN ? `; EBAN ${unpad(r.BANFN)}/${unpad(r.BNFPO)}` : ''}` }));
  const byStatus = [...countBy(all, r => r.XLOEK ? 'deleted' : r.KZEAR ? 'final issue' : n0(r.ENMNG) ? 'partially withdrawn' : 'open').entries()].map(([k, n]) => ({ STATUS: k, ITEMS: n }));
  return {
    sections: [
      { title: 'Spare-parts requirements \u2014 document numbers, statuses, dates, organizational fields and source evidence', columns: [...SPARE_COLS, ['SOURCE', 'Source records']], rows, stats: [{ label: 'Requirement items (maintenance orders)', value: fmt(all.length) }, { label: 'Orders', value: fmt(new Set(all.map(r => r.AUFNR)).size) }, { label: 'With purchase requisition', value: fmt(all.filter(r => r.BANFN).length) }, { label: 'Latest requirement date', value: fd(maxDate(all, 'BDTER')) }], note: `Live RESB (reservation/item, requirement date BDTER, plant, storage location, quantities, final issue KZEAR, deletion XLOEK, movement allowed XWAOK), EBAN, AUFK/JEST; plant \u2192 company code via T001W/T001K. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'By status', columns: [['STATUS', 'Status'], ['ITEMS', 'Items']], rows: byStatus, note: 'Live RESB.' }
    ],
    facts: { items: all.length, by_status: byStatus, newest: rows.slice(0, 15) }
  };
}

function confFilter(c: Ctx, errorMode: boolean): Built {
  if (errorMode) c.soft = true;
  const f = parseFilters(c); const all = confs(c); const wc = workCenters(c);
  const sel = all.filter(r => (!f.range || (r.BUDAT >= f.range.from && r.BUDAT <= f.range.to)) && (!f.year || r.BUDAT.startsWith(f.year)) && (!f.werks || r.WERKS === f.werks) && (!f.bukrs || ccOfPlant(c, r.WERKS) === f.bukrs) && (!f.order || unpad(r.AUFNR) === unpad(f.order)) && (!f.arbpl || wc.get(r.ARBID)?.ARBPL === f.arbpl));
  const rows = sortDesc(sel, r => n0(r.BUDAT) * 1e6 + n0(r.ERZET)).map(r => confRow(c, r));
  const filters = [f.range ? `posting date ${fd(f.range.from)}\u2013${fd(f.range.to)}` : f.year ? `year ${f.year}` : '', f.werks ? `plant ${f.werks}` : '', f.bukrs ? `company code ${f.bukrs}` : '', f.order ? `order ${f.order}` : '', f.arbpl ? `work center ${f.arbpl}` : ''].filter(Boolean).join(', ') || 'no filter given \u2014 all confirmations of maintenance orders';
  const byPlant = [...countBy(sel, r => plant(c, r.WERKS) || '(none)').entries()].map(([k, n]) => ({ BREAKDOWN: 'Plant', VALUE: k, CONFIRMATIONS: n }));
  const byYear = [...countBy(sel, r => r.BUDAT.slice(0, 4)).entries()].sort().map(([k, n]) => ({ BREAKDOWN: 'Year', VALUE: k, CONFIRMATIONS: n }));
  const sections: Section[] = [];
  if (errorMode) sections.push({ title: 'Retrieval status of every ECC source used for order confirmations', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Each read executed just now (read-only). An ERROR row quotes the exact SAP exception and text; no data is filled in for a failed source.' });
  sections.push(
    { title: `Order confirmations \u2014 ${filters}`, columns: CONF_COLS, rows, stats: [{ label: 'Matching confirmations', value: fmt(sel.length) }, { label: 'All confirmations of maintenance orders', value: fmt(all.length) }, { label: 'Actual work (matching)', value: [...group(sel.filter(r => !r.STOKZ && !n0(r.STZHL) && r.ISMNE.trim() && n0(r.ISMNW)), r => r.ISMNE).entries()].map(([u, xs]) => `${q3(xs.reduce((a, x) => a + n0(x.ISMNW), 0))} ${u}`).join('; ') || '0' }, { label: 'Filters', value: filters }], note: `Live AFRU (confirmations of maintenance orders AUFK category 30), work centers CRHD, plant \u2192 company code T001W/T001K. Supported filters: date range (YYYY-MM-DD to YYYY-MM-DD) or year on the posting date, plant, company code, order, work center. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
    { title: 'Breakdown', columns: [['BREAKDOWN', 'Breakdown'], ['VALUE', 'Value'], ['CONFIRMATIONS', 'Confirmations']], rows: [...byPlant, ...byYear], note: 'Live AFRU.' }
  );
  if (!errorMode) sections.push({ title: 'ECC sources read', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Read-only.' });
  return { sections, facts: { filters, retrieval: c.reads, matching: sel.length, all: all.length, by_plant: byPlant, by_year: byYear, newest: rows.slice(0, 12) }, style: (errorMode ? 'retrieval' : 'facts') as any };
}

function costData(c: Ctx) {
  return cached(c, 'costRisk', () => {
    const cs = costs(c); const today = c.now.date;
    const rows = orders(c).filter(o => cs.has(o.OBJNR)).map(o => {
      const k = cs.get(o.OBJNR)!; const over = k.actual - k.plan; const f: string[] = [];
      if (k.plan > 0 && over > 0) f.push(`actual exceeds plan by ${amt(over, k.cur)} (${pct(over, k.plan)})`);
      if (!k.plan && k.actual > 0) f.push('actual costs without planned costs');
      if (o._open && valid(o.GLTRP) && o.GLTRP < today && k.actual > 0) f.push(`open ${fmt(days(o.GLTRP, today))} days past basic finish with costs still accruing`);
      if (!o._open && o._phase === 'Technically completed' && k.actual > 0) f.push('technically completed, not yet closed (costs not settled/closed)');
      if (o._st.has(O.DLFL) && k.actual > 0) f.push('flagged for deletion but carries actual costs');
      return { ORDER: unpad(o.AUFNR), TYPE: lab(orderTypeT(c), o.AUART), DESCRIPTION: o.KTEXT, EQUIPMENT: equiLabel(c, o.EQUNR), FUNC_LOC: flocLabel(c, o._tpl), PLANT: plant(c, o.IWERK || o.WERKS), PHASE: o._phase, PLAN: amt(k.plan, k.cur), ACTUAL: amt(k.actual, k.cur), VARIANCE: amt(over, k.cur), CURRENCY: k.cur, FINDINGS: f.join('; '), _a: k.actual, _plan: k.plan, _over: over, _ratio: k.plan > 0 ? over / k.plan : k.actual > 0 ? 1 : 0, _open: o._open, _cur: k.cur, _f: f.length };
    });
    const byCur = group(rows, r => r._cur);
    for (const [, xs] of byCur) { const ma = Math.max(1, ...xs.map(r => r._a)), mo = Math.max(1, ...xs.map(r => Math.max(0, r._over))); for (const r of xs as any[]) { r.RISK_SCORE = Math.round(35 * r._a / ma + 30 * Math.max(0, r._over) / mo + 15 * Math.min(1, Math.max(0, r._ratio)) + (r._open ? 10 : 0) + 5 * Math.min(2, r._f)); r.RISK = r.RISK_SCORE >= 50 ? 'High' : r.RISK_SCORE >= 25 ? 'Medium' : 'Low'; } }
    return sortDesc(rows as any[], r => r.RISK_SCORE);
  });
}
const RISK_RULE = 'risk score per currency (stated rule): 35 \u00d7 actual costs/highest + 30 \u00d7 overrun/highest overrun + 15 \u00d7 overrun ratio (capped at 100%) + 10 if the order is still open + 5 per finding (max 2); High \u2265 50, Medium \u2265 25';
function costRisk(c: Ctx, recommend: boolean): Built {
  const rows = costData(c); const totals = [...group(rows, r => r._cur).entries()].map(([cur, xs]) => ({ CURRENCY: cur, ORDERS: xs.length, PLAN: amt(xs.reduce((a: number, r: any) => a + r._plan, 0), cur), ACTUAL: amt(xs.reduce((a: number, r: any) => a + r._a, 0), cur), OVERRUN_ORDERS: xs.filter((r: any) => r._plan > 0 && r._over > 0).length }));
  return {
    sections: [
      { title: 'Maintenance costs ranked by operational and financial risk', columns: [['RISK', 'Risk'], ['RISK_SCORE', 'Score'], ['ORDER', 'Order'], ['TYPE', 'Order type'], ['DESCRIPTION', 'Description'], ['EQUIPMENT', 'Equipment'], ['FUNC_LOC', 'Functional location'], ['PLANT', 'Plant'], ['PHASE', 'Phase'], ['PLAN', 'Plan costs'], ['ACTUAL', 'Actual costs'], ['VARIANCE', 'Actual \u2212 plan'], ['FINDINGS', 'Findings']], rows: rows.map(clean), stats: [{ label: 'Orders with costs', value: fmt(rows.length) }, { label: 'High risk', value: fmt(rows.filter(r => r.RISK === 'High').length) }, { label: 'Actual costs', value: money(rows.map(r => ({ v: r._a, cur: r._cur }))) }], note: `Rule: ${RISK_RULE}. ${COST_RULE}. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Totals per currency', columns: [['CURRENCY', 'Currency'], ['ORDERS', 'Orders'], ['PLAN', 'Plan'], ['ACTUAL', 'Actual'], ['OVERRUN_ORDERS', 'Orders over plan']], rows: totals, note: 'Live PMCO.' }
    ],
    facts: { orders_with_costs: rows.length, totals, high: rows.filter(r => r.RISK === 'High').length, top: rows.slice(0, 15).map(clean) },
    style: recommend ? 'recommend' : 'facts'
  };
}

function notifExplain(c: Ctx): Built {
  const today = c.now.date;
  const sev = (n: Notif) => (n._open ? 10 : 0) + (n._open && valid(n.LTRMN) && n.LTRMN < today ? 4 : 0) + (n._bd && n._open ? 4 : 0) + (n._open && !n0(n.AUFNR) ? 2 : 0) + (n0(n.PRIOK) && n0(n.PRIOK) <= 2 ? 2 : 0) + n0(n.ERDAT) / 1e9;
  const { n, reason: r0 } = selectNotif(c, sev);
  const reason = r0 || 'no notification was named, so the open notification with the most severe findings (overdue, open breakdown, no order, high priority) was selected';
  if (!n) return { sections: [{ title: 'No maintenance notification found', columns: [['INFO', 'Info']], rows: [{ INFO: reason }], note: 'Live QMEL.' }], facts: { reason } };
  const o = n0(n.AUFNR) ? orderByNo(c).get(n.AUFNR) : orders(c).find(x => x.QMNUM === n.QMNUM); const e = n.EQUNR ? equipment(c).get(n.EQUNR) : undefined;
  const ev: { FINDING: string; EVIDENCE: string }[] = [{ FINDING: 'Current status', EVIDENCE: `${notifPhase(n)}: ${n._status}` }];
  if (n._open && valid(n.LTRMN) && n.LTRMN < today) ev.push({ FINDING: 'Delayed', EVIDENCE: `required end ${fd(n.LTRMN)} passed ${fmt(days(n.LTRMN, today))} days ago` });
  if (n._st.has(N.OSNO) && n._open) ev.push({ FINDING: 'Not started', EVIDENCE: `outstanding since ${fd(n.ERDAT)} (${fmt(days(n.ERDAT, today))} days) \u2014 not put in process` });
  if (n._bd) ev.push({ FINDING: n._open && !valid(n.AUSBS) ? 'Failed: equipment down' : 'Breakdown', EVIDENCE: `malfunction start ${fd(n.AUSVN)} ${ft(n.AUZTV)}${valid(n.AUSBS) ? `, end ${fd(n.AUSBS)} ${ft(n.AUZTB)}` : ', no end recorded'}${n._down ? `; ${h1(n._down)} h downtime` : ''}` });
  if (!o) ev.push({ FINDING: n._open ? 'Incomplete: no order' : 'No order', EVIDENCE: 'no maintenance order is assigned (QMEL-AUFNR / AFIH-QMNUM)' });
  else {
    ev.push({ FINDING: 'Maintenance order', EVIDENCE: `${unpad(o.AUFNR)} ${o.KTEXT}: ${o._phase} (${o._status}); basic ${fd(o.GSTRP)} \u2192 ${fd(o.GLTRP)}` });
    if (o._open && valid(o.GLTRP) && o.GLTRP < today) ev.push({ FINDING: 'Order delayed', EVIDENCE: `basic finish ${fd(o.GLTRP)} passed ${fmt(days(o.GLTRP, today))} days ago` });
    if (o._st.has(O.LKD)) ev.push({ FINDING: 'Blocked: order locked', EVIDENCE: 'system status LKD' });
    if (o._st.has(O.MSPT)) ev.push({ FINDING: 'Blocked: material shortage', EVIDENCE: 'system status MSPT' });
    if (o._st.has(O.CRTD) && !o._st.has(O.REL)) ev.push({ FINDING: 'Not released', EVIDENCE: 'order only created (CRTD) \u2014 no work or goods issue possible' });
    const sp = spares(c).filter(r => r.AUFNR === o.AUFNR && !r.XLOEK && !r.KZEAR && n0(r.ENMNG) < n0(r.BDMNG)); matTexts(c, sp.map(r => r.MATNR));
    if (sp.length) ev.push({ FINDING: 'Spare parts outstanding', EVIDENCE: sp.slice(0, 5).map(r => `${r.MATNR} ${desc(c, r.MATNR)}: ${q3(n0(r.BDMNG) - n0(r.ENMNG))} ${r.MEINS} open (needed ${fd(r.BDTER)})`).join('; ') });
    const cf = confs(c).filter(r => r.AUFNR === o.AUFNR && !r.STOKZ);
    ev.push({ FINDING: cf.length ? 'Confirmations' : 'No confirmations', EVIDENCE: cf.length ? `${cf.length} confirmations, ${cf.filter(r => r.AUERU).length} final; last ${fd(maxDate(cf, 'BUDAT'))}` : 'no work has been confirmed (AFRU)' });
  }
  if (e && (e._st.has(E.INAC) || e._st.has(E.DLFL))) ev.push({ FINDING: 'Equipment status', EVIDENCE: e._status });
  if (n._st.has(N.OSTS)) ev.push({ FINDING: 'Outstanding tasks', EVIDENCE: 'status OSTS \u2014 at least one task not completed' });
  return {
    sections: [
      { title: `Why maintenance notification ${unpad(n.QMNUM)} (${n.QMTXT}) is delayed, blocked, failed or incomplete`, columns: [['FINDING', 'Finding'], ['EVIDENCE', 'Live ECC evidence']], rows: ev, stats: [{ label: 'Selection', value: reason }, { label: 'Type', value: lab(notifTypeT(c), n.QMART) }, { label: 'Equipment', value: equiLabel(c, n.EQUNR) || '-' }], note: `Live QMEL/QMIH/JEST (TJ02T), AUFK/AFIH/AFKO, RESB, AFRU, EQUI. ECC date ${fd(today)}.` },
      { title: 'Notification', columns: NOTIF_COLS, rows: [notifRow(c, n)], note: 'Live QMEL/QMIH.' }
    ],
    facts: { selection: reason, notification: notifRow(c, n), findings: ev },
    style: 'explain'
  };
}

function orderDowntimeLinks(c: Ctx): Built {
  const bd = notifs(c).filter(n => n._bd); const out: Record<string, any>[] = [];
  const oByQ = group(orders(c).filter(o => n0(o.QMNUM)), o => o.QMNUM);
  for (const n of bd) {
    const o = (n0(n.AUFNR) ? orderByNo(c).get(n.AUFNR) : undefined) || oByQ.get(n.QMNUM)?.[0];
    const base = { NOTIFICATION: unpad(n.QMNUM), EQUIPMENT: equiLabel(c, n.EQUNR), DOWNTIME: valid(n.AUSVN) ? `${fd(n.AUSVN)} ${ft(n.AUZTV)} \u2192 ${valid(n.AUSBS) ? `${fd(n.AUSBS)} ${ft(n.AUZTB)}` : 'open'}` : '', DOWNTIME_H: n._down ? h1(n._down) : '', ORDER: o ? unpad(o.AUFNR) : '', ORDER_PHASE: o?._phase || '', ORDER_DATES: o ? `${fd(o.GSTRP)} \u2192 ${fd(o.GLTRP)}${valid(o.IDAT2) ? `, TECO ${fd(o.IDAT2)}` : ''}` : '' };
    if (!o) { out.push({ RELATION: 'Missing link', ...base, DETAIL: n0(n.AUFNR) ? `Order ${unpad(n.AUFNR)} referenced but not a maintenance order` : 'Downtime without maintenance order' }); continue; }
    if (n.EQUNR && o.EQUNR && n.EQUNR !== o.EQUNR) out.push({ RELATION: 'Mismatch', ...base, DETAIL: `Order equipment ${unpad(o.EQUNR)} differs` });
    if (!o._open && n._open && !valid(n.AUSBS)) out.push({ RELATION: 'Mismatch', ...base, DETAIL: 'Order completed but downtime has no end' });
    if (valid(o.IDAT2) && valid(n.AUSBS) && n.AUSBS > o.IDAT2) out.push({ RELATION: 'Mismatch', ...base, DETAIL: `Downtime ended ${fd(n.AUSBS)} after order TECO ${fd(o.IDAT2)}` });
    if (valid(n.AUSVN) && valid(o.GSTRP) && o.GSTRP < n.AUSVN) out.push({ RELATION: 'Mismatch', ...base, DETAIL: `Order basic start ${fd(o.GSTRP)} before malfunction start ${fd(n.AUSVN)}` });
    if (!confs(c).some(r => r.AUFNR === o.AUFNR) && !o._open) out.push({ RELATION: 'Missing link', ...base, DETAIL: 'Order completed without any confirmation (no repair time recorded)' });
    if (!out.some(r => r.NOTIFICATION === base.NOTIFICATION)) out.push({ RELATION: 'Linked', ...base, DETAIL: 'Notification, order and downtime consistent' });
  }
  const cat = [...countBy(out, r => `${r.RELATION}: ${String(r.DETAIL).replace(/\d{4}-\d{2}-\d{2}/g, 'date').replace(/\d+/g, 'N')}`).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ FINDING: k, COUNT: n }));
  return {
    sections: [
      { title: 'Maintenance orders \u2194 downtime: relationships, mismatches and missing links', columns: [['RELATION', 'Relation'], ['NOTIFICATION', 'Breakdown notification'], ['EQUIPMENT', 'Equipment'], ['DOWNTIME', 'Downtime'], ['DOWNTIME_H', 'Hours'], ['ORDER', 'Order'], ['ORDER_PHASE', 'Order phase'], ['ORDER_DATES', 'Order dates'], ['DETAIL', 'Detail']], rows: sortDesc(out, r => r.RELATION === 'Missing link' ? 2 : r.RELATION === 'Mismatch' ? 1 : 0), stats: [{ label: 'Breakdown notifications', value: fmt(bd.length) }, { label: 'Linked to an order', value: fmt(new Set(out.filter(r => r.ORDER).map(r => r.NOTIFICATION)).size) }, { label: 'Findings (mismatch / missing link)', value: fmt(out.filter(r => r.RELATION !== 'Linked').length) }], note: `Downtime = breakdown data of the notification (QMIH-MSAUS/AUSVN/AUSBS); order link via QMEL-AUFNR or AFIH-QMNUM; TECO date AUFK-IDAT2; confirmations AFRU. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Count']], rows: cat, note: 'Live QMEL/QMIH/AUFK/AFIH/AFKO/AFRU.' }
    ],
    facts: { breakdowns: bd.length, by_type: cat, examples: out.filter(r => r.RELATION !== 'Linked').slice(0, 15) }
  };
}

function equiCount(c: Ctx): Built {
  const eq = [...equipment(c).values()]; const counts = rowCounts(['EQUI', 'EQUZ']); const f = parseFilters(c);
  const match = eq.filter(e => (!f.werks || e.IWERK === f.werks) && (!f.bukrs || e._loc?.BUKRS === f.bukrs) && (!f.year || e.ERDAT.startsWith(f.year)));
  const by = (name: string, key: (e: Equi) => string) => [...countBy(match, key).entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, n]) => ({ BREAKDOWN: name, VALUE: k, EQUIPMENT: n }));
  const filters = [f.werks ? `maintenance plant ${f.werks}` : '', f.bukrs ? `company code ${f.bukrs}` : '', f.year ? `created in ${f.year}` : ''].filter(Boolean).join(', ') || 'all equipment';
  const first = sortDesc(match, e => n0(e.ERDAT)).slice(0, 100).map(e => ({ EQUIPMENT: unpad(e.EQUNR), DESCRIPTION: e._text, CATEGORY: e.EQTYP, OBJECT_TYPE: e.EQART, PLANT: plant(c, e.IWERK), FUNC_LOC: flocLabel(c, e._loc?.TPLNR || ''), STATUS: e._status, MATERIAL: e.MATNR, SERIAL: e.SERNR, CREATED: `${fd(e.ERDAT)} ${e.ERNAM}`.trim() }));
  return {
    sections: [
      { title: `Complete count of matching equipment \u2014 ${filters}`, columns: [['BREAKDOWN', 'Breakdown'], ['VALUE', 'Value'], ['EQUIPMENT', 'Equipment']], rows: [...by('Equipment category', e => e.EQTYP || '(none)'), ...by('Maintenance plant', e => plant(c, e.IWERK) || '(none)'), ...by('System status', e => e._status.split(', ').filter(x => !x.includes('user status')).join(', ') || '(none)'), ...by('Year created', e => e.ERDAT.slice(0, 4))], stats: [{ label: 'Matching equipment', value: fmt(match.length) }, { label: 'EQUI rows read / table total', value: `${fmt(eq.length)} / ${fmt(counts.get('EQUI') || 0)}` }, { label: 'Rows listed below', value: `${fmt(first.length)} of ${fmt(match.length)}` }], note: `The count runs over every EQUI row read from ECC (cross-checked with the table total from EM_GET_NUMBER_OF_ENTRIES); only the list below is limited to the first 100. Current time segment EQUZ (valid to 9999-12-31), location ILOA, statuses JEST. ECC date ${fd(c.now.date)}.` },
      { title: `First 100 of ${fmt(match.length)} matching equipment (newest first)`, columns: [['EQUIPMENT', 'Equipment'], ['DESCRIPTION', 'Description'], ['CATEGORY', 'Category'], ['OBJECT_TYPE', 'Object type'], ['PLANT', 'Maintenance plant'], ['FUNC_LOC', 'Functional location'], ['STATUS', 'Status'], ['MATERIAL', 'Material'], ['SERIAL', 'Serial no.'], ['CREATED', 'Created']], rows: first, note: 'Live EQUI/EQUZ/EQKT.', pageSize: 25 }
    ],
    facts: { filters, matching: match.length, rows_read: eq.length, table_total: counts.get('EQUI') || 0, by_category: by('Equipment category', e => e.EQTYP || '(none)') }
  };
}

function planTrend(c: Ctx): Built {
  const h = calls(c).filter(x => valid(x.NPLDA));
  const months = (from: string) => { const out: string[] = []; let m = from; for (let k = 0; k < 12; k++) { out.push(m.slice(0, 6)); m = monthStart(addDays(m, 32)); } return out; };
  let win = months(monthStart(addDays(monthStart(c.now.date), -330))); let label = `last 12 months (${ym(win[0] + '01')} to ${ym(win[11] + '01')})`;
  if (!h.some(x => win.includes(x.NPLDA.slice(0, 6)) || win.includes((x.HORDA || '').slice(0, 6)))) { const latest = maxDate(h.filter(x => x.NPLDA <= c.now.date), 'NPLDA'); win = months(monthStart(addDays(monthStart(latest), -330))); label = `no maintenance plan calls in the last 12 months; the latest 12 months with calls (${ym(win[0] + '01')} to ${ym(win[11] + '01')})`; }
  const series = win.map(m => ({ MONTH: ym(m + '01'), PLANNED: h.filter(x => x.NPLDA.startsWith(m)).length, CALLED: h.filter(x => (x.HORDA || '').startsWith(m)).length, COMPLETED: h.filter(x => (x.LRMDT || '').startsWith(m)).length, PLANS: new Set(h.filter(x => x.NPLDA.startsWith(m)).map(x => x.WARPL)).size }));
  const avg = series.reduce((a, s) => a + s.PLANNED, 0) / 12;
  const flags = series.flatMap((s, i) => [...(avg >= 1 && s.PLANNED >= 2 * avg && s.PLANNED >= 5 ? [{ MONTH: s.MONTH, PLANNED: s.PLANNED, AVERAGE: h1(avg), SIGNAL: `Spike (${h1(s.PLANNED / avg)}\u00d7 average)` }] : []), ...(i > 0 && series[i - 1].PLANNED >= 5 && s.PLANNED <= series[i - 1].PLANNED * 0.3 ? [{ MONTH: s.MONTH, PLANNED: s.PLANNED, AVERAGE: h1(avg), SIGNAL: `Decline (\u2212${Math.round((1 - s.PLANNED / series[i - 1].PLANNED) * 100)}% vs ${series[i - 1].PLANNED})` }] : [])]);
  const pl = plansM(c);
  const byPlan = [...countBy(h.filter(x => win.includes(x.NPLDA.slice(0, 6))), x => x.WARPL).entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([w, n]) => ({ PLAN: `${unpad(w)} ${pl.get(w)?.WPTXT || ''}`.trim(), CALLS: n }));
  return {
    sections: [
      { title: `Maintenance plan trend \u2014 ${label}`, columns: [['MONTH', 'Month'], ['PLANNED', 'Calls planned'], ['CALLED', 'Calls released'], ['COMPLETED', 'Calls completed'], ['PLANS', 'Plans']], rows: series, stats: [{ label: 'Calls planned in window', value: fmt(series.reduce((a, s) => a + s.PLANNED, 0)) }, { label: 'Maintenance plans (all)', value: fmt(pl.size) }, { label: 'Call history rows (all)', value: fmt(calls(c).length) }, { label: 'Signals', value: fmt(flags.length) }], note: `Complete live MHIS (planned date NPLDA, call date HORDA, completion date LRMDT). Spike = month \u2265 2\u00d7 the 12-month average (and \u2265 5); decline = month \u2264 30% of the previous month (previous \u2265 5). ECC date ${fd(c.now.date)}.` },
      { title: 'Significant spikes and declines', columns: [['MONTH', 'Month'], ['PLANNED', 'Calls planned'], ['AVERAGE', '12-month average'], ['SIGNAL', 'Signal']], rows: flags, note: 'Rules stated above.' },
      { title: 'Plans with the most calls in the window', columns: [['PLAN', 'Maintenance plan'], ['CALLS', 'Calls']], rows: byPlan, note: 'Live MHIS/MPLA.' }
    ],
    facts: { window: label, monthly: series, signals: flags, plans: byPlan.slice(0, 8) },
    dashboard: { type: 'live_kpi_dashboard', toolName: 'eccPmLive', agentName: AGENT, data: { title: `Maintenance plan trend \u2014 ${c.sys}`, subtitle: label, tiles: [{ label: 'Calls planned', value: fmt(series.reduce((a, s) => a + s.PLANNED, 0)) }, { label: 'Calls released', value: fmt(series.reduce((a, s) => a + s.CALLED, 0)) }, { label: 'Signals', value: fmt(flags.length) }], trend: { title: 'Maintenance plan calls per month', amountLabel: 'Calls planned', points: series.map(s => ({ period: s.MONTH, amount: s.PLANNED, count: s.CALLED })) }, top: { title: 'Plans with the most calls', valueLabel: 'Calls', items: byPlan.slice(0, 10).map(x => ({ name: x.PLAN, value: x.CALLS })) }, insights: flags.slice(0, 5).map(f => `${f.MONTH}: ${f.SIGNAL}`), note: 'Live MHIS.', meta: { scope: 'SAP ECC Plant Maintenance', totalRecords: series.reduce((a, s) => a + s.PLANNED, 0), recordLabel: 'plan calls', filters: [label], sourceSystem: c.sys, dataTimestamp: new Date().toISOString() } } }
  };
}

function ordersQuality(c: Ctx): Built {
  const all = orders(c); const today = c.now.date; const cs = costs(c); const out: Record<string, any>[] = [];
  const add = (o: Order, kind: string, f: string) => out.push({ KIND: kind, ...orderRow(c, o), FINDING: f });
  const dup = group(all.filter(o => !o._st.has(O.DLFL) && (o.EQUNR || o._tpl)), o => `${o.EQUNR}|${o._tpl}|${o.AUART}|${o.KTEXT.trim().toLowerCase()}|${o.ERDAT}|${o.WARPL}|${o.ABNUM}|${o.QMNUM}`);
  for (const g of dup.values()) if (g.length > 1) for (const o of g) add(o, 'Duplicate', `Same object, order type, text and creation date as order(s) ${g.filter(x => x !== o).slice(0, 5).map(x => unpad(x.AUFNR)).join(', ')}`);
  for (const o of all) {
    if (valid(o.GSTRP) && valid(o.GLTRP) && o.GLTRP < o.GSTRP) add(o, 'Anomaly', `Basic finish ${fd(o.GLTRP)} before basic start ${fd(o.GSTRP)}`);
    if (valid(o.GSTRI) && valid(o.GETRI) && o.GETRI < o.GSTRI) add(o, 'Anomaly', `Actual finish ${fd(o.GETRI)} before actual start ${fd(o.GSTRI)}`);
    if (valid(o.ERDAT) && o.ERDAT > today) add(o, 'Anomaly', `Created in the future (${fd(o.ERDAT)})`);
    if (!o.EQUNR && !o._tpl) add(o, 'Data quality', 'No equipment and no functional location');
    if (!o._open && !o._st.has(O.DLFL) && !confs(c).some(r => r.AUFNR === o.AUFNR) && (cs.get(o.OBJNR)?.actual || 0) === 0 && o._phase !== 'Deletion flag') add(o, 'Data quality', 'Completed without confirmations and without actual costs');
    if (o._st.has(O.DLFL) && (cs.get(o.OBJNR)?.actual || 0) > 0) add(o, 'Anomaly', 'Flagged for deletion but carries actual costs');
    if (o._open && valid(o.ERDAT) && days(o.ERDAT, today) > 365 && !confs(c).some(r => r.AUFNR === o.AUFNR)) add(o, 'Data quality', `Open for ${fmt(days(o.ERDAT, today))} days without any confirmation`);
    if (n0(o.QMNUM) && !notifByNo(c).has(o.QMNUM)) add(o, 'Data quality', `Notification ${unpad(o.QMNUM)} not found as maintenance notification`);
  }
  const cat = [...countBy(out, r => `${r.KIND}: ${String(r.FINDING).replace(/\d{4}-\d{2}-\d{2}/g, 'date').replace(/order\(s\) .*/, 'order(s) \u2026').replace(/\d[\d,]*/g, 'N')}`).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ FINDING: k, COUNT: n }));
  return {
    sections: [
      { title: 'Maintenance orders: potential duplicates, anomalies and data-quality issues (supporting ECC records)', columns: [['KIND', 'Kind'], ...ORDER_COLS, ['FINDING', 'Finding']], rows: out, stats: [{ label: 'Maintenance orders checked', value: fmt(all.length) }, { label: 'Findings', value: fmt(out.length) }, { label: 'Orders with findings', value: fmt(new Set(out.map(r => r.ORDER)).size) }], note: `Every order in live AUFK (category 30) with AFIH/AFKO, JEST, AFRU, PMCO and QMEL. Duplicate rule (stated): same equipment/functional location, order type, short text, creation date, plan call and notification. ECC date ${fd(today)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Count']], rows: cat, note: 'Stated rules.' }
    ],
    facts: { checked: all.length, findings: out.length, by_finding: cat, examples: out.slice(0, 12) }
  };
}

async function kpis(c: Ctx, report: boolean): Promise<Built> {
  const ns = notifs(c); const os = orders(c); const fls = flocs(c); const cs = costs(c); const today = c.now.date;
  const counts = rowCounts(['QMEL', 'AUFK', 'EQUI', 'IFLOT', 'MPLA', 'AFRU', 'RESB', 'PMCO']);
  const bd = ns.filter(n => n._bd); const ended = bd.filter(n => n._down > 0); const fsc = flocScore(c);
  const pmOrd = os.filter(o => cs.has(o.OBJNR));
  const k = [
    { AREA: 'Maintenance notifications', KPI: 'Notifications / open', VALUE: `${fmt(ns.length)} / ${fmt(ns.filter(n => n._open).length)}`, BASIS: `QMEL PM types (QMEL total ${fmt(counts.get('QMEL') || 0)} incl. QM/service)` },
    { AREA: 'Maintenance notifications', KPI: 'Open past required end', VALUE: fmt(ns.filter(n => n._open && valid(n.LTRMN) && n.LTRMN < today).length), BASIS: 'QMEL-LTRMN vs ECC date' },
    { AREA: 'Maintenance notifications', KPI: 'Breakdowns / open breakdowns', VALUE: `${fmt(bd.length)} / ${fmt(bd.filter(n => n._open).length)}`, BASIS: 'QMIH-MSAUS' },
    { AREA: 'Functional locations', KPI: 'Functional locations / with notifications or orders', VALUE: `${fmt(fls.size)} / ${fmt(fsc.length)}`, BASIS: `IFLOT (table total ${fmt(counts.get('IFLOT') || 0)}), ILOA` },
    { AREA: 'Functional locations', KPI: 'Functional locations with breakdowns', VALUE: fmt(fsc.filter(r => r.BREAKDOWNS > 0).length), BASIS: 'QMIH via ILOA' },
    { AREA: 'Downtime', KPI: 'Total recorded downtime (h)', VALUE: fmt(h1(ended.reduce((a, n) => a + n._down, 0))), BASIS: 'QMIH breakdown start/end or AUSZT' },
    { AREA: 'Downtime', KPI: 'Mean time to repair (h per breakdown with duration)', VALUE: ended.length ? fmt(h1(ended.reduce((a, n) => a + n._down, 0) / ended.length)) : 'n/a', BASIS: `${fmt(ended.length)} breakdowns with duration` },
    { AREA: 'Downtime', KPI: 'Ongoing breakdowns (no end, open)', VALUE: fmt(bd.filter(n => n._open && !valid(n.AUSBS) && valid(n.AUSVN)).length), BASIS: 'QMIH-AUSBS empty' },
    { AREA: 'Maintenance costs', KPI: 'Actual costs', VALUE: money(pmOrd.map(o => ({ v: cs.get(o.OBJNR)!.actual, cur: cs.get(o.OBJNR)!.cur }))), BASIS: `PMCO value type 04 (${fmt(pmOrd.length)} orders with cost lines)` },
    { AREA: 'Maintenance costs', KPI: 'Planned costs', VALUE: money(pmOrd.map(o => ({ v: cs.get(o.OBJNR)!.plan, cur: cs.get(o.OBJNR)!.cur }))), BASIS: 'PMCO value type 01, version 000' },
    { AREA: 'Maintenance costs', KPI: 'Orders over plan', VALUE: fmt(pmOrd.filter(o => { const x = cs.get(o.OBJNR)!; return x.plan > 0 && x.actual > x.plan; }).length), BASIS: 'actual > plan' },
    { AREA: 'Maintenance orders', KPI: 'Orders / open / open past basic finish', VALUE: `${fmt(os.length)} / ${fmt(os.filter(o => o._open).length)} / ${fmt(os.filter(o => o._open && valid(o.GLTRP) && o.GLTRP < today).length)}`, BASIS: `AUFK category 30 (AUFK total ${fmt(counts.get('AUFK') || 0)} all categories)` }
  ];
  const byYear = [...countBy(ns, n => n.ERDAT.slice(0, 4)).entries()].filter(([y]) => /^\d{4}$/.test(y) && y !== '0000' && y <= today.slice(0, 4)).sort();
  const sections: Section[] = [
    { title: 'Plant Maintenance KPIs from all matching ECC records', columns: [['AREA', 'Area'], ['KPI', 'KPI'], ['VALUE', 'Value'], ['BASIS', 'Calculated from']], rows: k, note: `Every KPI is counted over the complete live dataset named in "Calculated from" (no sampling). ${NOTIF_RULE}; ${COST_RULE}. ECC date ${fd(today)}.` },
    { title: 'Maintenance notifications per year', columns: [['YEAR', 'Year'], ['NOTIFICATIONS', 'Notifications']], rows: byYear.map(([y, n]) => ({ YEAR: y, NOTIFICATIONS: n })), note: 'Live QMEL.' }
  ];
  const facts: Record<string, unknown> = { kpis: k, notifications_per_year: byYear.slice(-10) };
  const exceptions: Record<string, string>[] = [];
  if (report) {
    c.upd(AGENT, 'Adding exceptions with drill-down references...');
    exceptions.push(
      ...downtimeData(c).filter(r => r._s >= 20).slice(0, 6).map(r => ({ AREA: 'Downtime', EXCEPTION: `Notification ${r.NOTIFICATION} ${r.DESCRIPTION}: ${r.FINDINGS}`, REFERENCE: `IW23 ${r.NOTIFICATION}`, DATE: String(r.START).split(' ')[0] })),
      ...equiIssueData(c).filter(r => r._s >= 3).slice(0, 6).map(r => ({ AREA: `Equipment ${String(r.CATEGORY).toLowerCase()}`, EXCEPTION: `${r.EQUIPMENT} ${r.DESCRIPTION}: ${r.FINDINGS}`, REFERENCE: `IE03 ${r.EQUIPMENT}`, DATE: '' })),
      ...costData(c).filter(r => r.RISK === 'High').slice(0, 6).map(r => ({ AREA: 'Maintenance costs', EXCEPTION: `Order ${r.ORDER} ${r.DESCRIPTION}: actual ${r.ACTUAL} vs plan ${r.PLAN}${r.FINDINGS ? ` \u2014 ${r.FINDINGS}` : ''}`, REFERENCE: `IW33 ${r.ORDER}`, DATE: '' })),
      ...fsc.slice(0, 5).map(r => ({ AREA: 'Functional location', EXCEPTION: `${r.FUNC_LOC} ${r.DESCRIPTION}: ${r.BREAKDOWNS} breakdowns, ${r.DOWNTIME_H} h downtime, ${r.OPEN_NOTIFS} open notifications`, REFERENCE: `IL03 ${r.FUNC_LOC}`, DATE: '' })),
      ...ns.filter(n => n._open && valid(n.LTRMN) && n.LTRMN < today).sort((a, b) => a.LTRMN.localeCompare(b.LTRMN)).slice(0, 5).map(n => ({ AREA: 'Overdue notification', EXCEPTION: `${unpad(n.QMNUM)} ${n.QMTXT} (required end ${fd(n.LTRMN)})`, REFERENCE: `IW23 ${unpad(n.QMNUM)}`, DATE: fd(n.ERDAT) }))
    );
    sections.push({ title: 'Exceptions with drill-down references', columns: [['AREA', 'Area'], ['EXCEPTION', 'Exception'], ['REFERENCE', 'Drill-down (T-code object)'], ['DATE', 'Date']], rows: exceptions, note: 'Live QMEL/QMIH/EQUI/AUFK/PMCO/IFLOT.', pageSize: 25 });
    facts.exceptions = exceptions.slice(0, 30);
  }
  const dashboard = {
    type: 'live_kpi_dashboard', toolName: 'eccPmLive', agentName: AGENT,
    data: {
      title: report ? `Executive Plant Maintenance Report \u2014 ${c.sys}` : `Plant Maintenance KPIs \u2014 ${c.sys}`,
      subtitle: `Live ECC data, all records, ECC date ${fd(today)}`,
      tiles: k.slice(0, 8).map(x => ({ label: `${x.AREA}: ${x.KPI}`, value: x.VALUE })),
      trend: { title: 'Maintenance notifications per year', amountLabel: 'Notifications', points: byYear.map(([y, n]) => ({ period: y, amount: n, count: n })) },
      top: { title: 'Functional locations by impact score', valueLabel: 'Score', items: fsc.slice(0, 10).map(r => ({ name: `${r.FUNC_LOC} ${r.DESCRIPTION}`.trim(), value: r.SCORE })) },
      insights: k.slice(0, 6).map(x => `${x.AREA} \u2014 ${x.KPI}: ${x.VALUE}`),
      note: 'All values counted from live ECC tables; nothing sampled or estimated.',
      meta: { scope: 'SAP ECC Plant Maintenance', totalRecords: ns.length, recordLabel: 'maintenance notifications', filters: ['All records'], dateRange: `${byYear[0]?.[0] || ''} \u2013 ${byYear[byYear.length - 1]?.[0] || ''}`, sourceSystem: c.sys, dataTimestamp: new Date().toISOString(), detailShown: report ? exceptions.length : k.length },
      exportTable: report ? { columns: [{ key: 'AREA', label: 'Area' }, { key: 'EXCEPTION', label: 'Exception' }, { key: 'REFERENCE', label: 'Drill-down' }, { key: 'DATE', label: 'Date' }], rows: exceptions, caption: 'Exceptions with drill-down references' } : { columns: [{ key: 'AREA', label: 'Area' }, { key: 'KPI', label: 'KPI' }, { key: 'VALUE', label: 'Value' }, { key: 'BASIS', label: 'Calculated from' }], rows: k, caption: 'PM KPIs' }
    }
  };
  return { sections, facts, dashboard, style: report ? 'report' : 'facts' };
}

function rca(c: Ctx): Built {
  const ns = notifs(c); const os = orders(c); const today = c.now.date;
  const eqI = equiIssueData(c); const dt = downtimeData(c); const cr = costData(c); const bdc = breakdownChecks(c, true);
  const sp = spares(c).filter(r => !r.XLOEK && !r.KZEAR && n0(r.ENMNG) < n0(r.BDMNG) && valid(r.BDTER) && r.BDTER < today);
  const causes = [
    { AREA: 'Open maintenance notifications', COUNT: ns.filter(n => n._open).length, DETAIL: `${ns.filter(n => n._open && valid(n.LTRMN) && n.LTRMN < today).length} past required end` },
    { AREA: 'Open maintenance orders', COUNT: os.filter(o => o._open).length, DETAIL: `${os.filter(o => o._open && valid(o.GLTRP) && o.GLTRP < today).length} past basic finish` },
    { AREA: 'Ongoing breakdowns (no end)', COUNT: dt.filter(r => String(r.FINDINGS).startsWith('ongoing')).length, DETAIL: `${dt.length} breakdowns in total` },
    { AREA: 'Equipment failed / blocked / overdue', COUNT: eqI.filter(r => r._s >= 3).length, DETAIL: [...countBy(eqI, r => r.CATEGORY).entries()].map(([k, n]) => `${k}: ${n}`).join(', ') },
    { AREA: 'Breakdown process deviations', COUNT: bdc.length, DETAIL: [...countBy(bdc, r => String(r.FINDING).replace(/\d[\d.,]*/g, 'N').replace(/\(.*$/, '').trim()).entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k}: ${n}`).join('; ') },
    { AREA: 'High-risk maintenance costs', COUNT: cr.filter(r => r.RISK === 'High').length, DETAIL: `${cr.filter(r => r._plan > 0 && r._over > 0).length} orders over plan` },
    { AREA: 'Spare parts not withdrawn after requirement date', COUNT: sp.length, DETAIL: `${new Set(sp.map(r => r.AUFNR)).size} orders` }
  ].sort((a, b) => b.COUNT - a.COUNT);
  return {
    sections: [
      { title: 'What is holding Plant Maintenance back (live counts)', columns: [['AREA', 'Cause'], ['COUNT', 'Count'], ['DETAIL', 'Detail']], rows: causes, stats: [{ label: 'Latest notification', value: fd(maxDate(ns.filter(n => n.ERDAT <= today), 'ERDAT')) }, { label: 'Latest order', value: fd(maxDate(os.filter(o => o.ERDAT <= today), 'ERDAT')) }, { label: 'Tables read', value: fmt(c.reads.length) }], note: `Autonomous read-only collection across QMEL/QMIH, AUFK/AFIH/AFKO, JEST/JSTO, EQUI/EQUZ/EQKT, IFLOT/IFLOTX/ILOA, AFRU, RESB, PMCO and their text tables. ECC date ${fd(today)}.` },
      { title: 'Downtime needing attention', columns: [['ATTENTION', 'Attention'], ['NOTIFICATION', 'Notification'], ['DESCRIPTION', 'Description'], ['EQUIPMENT', 'Equipment'], ['START', 'Start'], ['DOWNTIME_H', 'Hours'], ['FINDINGS', 'Findings']], rows: dt.filter(r => r._s > 0).slice(0, 15).map(clean), note: 'Stated rule.' },
      { title: 'ECC sources read for this analysis', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Each read was executed just now (read-only).' }
    ],
    facts: { causes, ecc_date: fd(today), downtime_top: dt.slice(0, 6).map(clean), equipment_top: eqI.slice(0, 6).map(clean), cost_top: cr.slice(0, 5).map(clean), breakdown_deviations_top: bdc.slice(0, 5).map(clean) },
    style: 'rca'
  };
}

// ---------- answer ----------
const STYLE: Record<string, string> = {
  facts: 'Answer the question directly from the live facts. Start with a one-sentence answer, then short headings and bullet points with the key numbers and document numbers. If the requested period has no data, say so plainly and point to the most recent period with data given in the facts.',
  explain: 'Explain using only the live evidence: the object(s), their statuses, dates, quantities and links (notification, breakdown, equipment, functional location, order, confirmations, spare parts, costs, maintenance plan calls), in plain business language; then the most likely reason (labelled as an assessment) and a short "Next steps" list with PM T-codes (IW23, IW33, IE03, IL03, IP03, IP10, IW43, IW38, IW39, MB25...).',
  recommend: 'Use two clearly separated sections: "### Live ECC facts" (only values from the data) and "### AI recommendations" (standard SAP PM guidance, labelled as recommendations, ordered by priority, each tied to a fact). Never mix the two.',
  rca: 'Write a concise root-cause analysis: "### Symptom", "### Evidence (live ECC)" with exact values, "### Root cause (assessment)", "### Impact", "### Corrective actions (AI recommendations)". Do not invent anything that is not in the evidence.',
  retrieval: 'Start with the retrieval result: state per ECC source whether it was read successfully (with row counts) or quote the exact SAP error text. Only then summarise the order confirmations. Never guess if a read failed.',
  report: 'Write an executive summary for management: headline KPIs with exact totals, top exceptions with their drill-down references, and 3-5 recommended actions labelled as AI recommendations. Mention that the report can be exported as PDF, Excel (XLSX), Word and CSV with the buttons on the dashboard.'
};

export async function buildEccPmReport(query: string, intent: EccPmIntent, llm: Llm, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const upd: Update = (a, m) => onAgentUpdate?.(a, m);
  const sys = activeEccSystem();
  const sid = (await eccLiveSystemInfo())?.RFCSYSID || sys?.sysId || '';
  const c: Ctx = { query, q: query.toLowerCase(), now: eccNow(), sys: `SAP ECC ${sid}${sys?.client ? ` (client ${sys.client})` : ''}`.replace(/\s+/g, ' ').trim(), upd, llm, cache: new Map(), reads: [], soft: false };
  const built: Built = intent === 'NOTIF_STATUS' ? notifStatus(c)
    : intent === 'ORDERS_TODAY' ? ordersToday(c)
    : intent === 'EQUI_ISSUES' ? equiIssues(c)
    : intent === 'FLOC_TOP' ? flocTop(c)
    : intent === 'NOTIF_COMPARE' ? notifCompare(c)
    : intent === 'ORDERS_MONTH' ? ordersMonth(c)
    : intent === 'PLANS_OBJECT' ? plansObject(c)
    : intent === 'TRACE' ? trace(c)
    : intent === 'BREAKDOWN_ISSUES' ? breakdownIssues(c, false)
    : intent === 'BREAKDOWN_CONFIG' ? breakdownIssues(c, true)
    : intent === 'DOWNTIME_ATTENTION' ? downtimeAttention(c)
    : intent === 'SPARES_RECURRING' ? sparesRecurring(c)
    : intent === 'SPARES_EVIDENCE' ? sparesEvidence(c)
    : intent === 'CONF_FILTER' ? confFilter(c, false)
    : intent === 'CONF_ERROR' ? confFilter(c, true)
    : intent === 'COST_RISK' ? costRisk(c, false)
    : intent === 'COST_ACTIONS' ? costRisk(c, true)
    : intent === 'NOTIF_EXPLAIN' ? notifExplain(c)
    : intent === 'ORDER_DOWNTIME_LINKS' ? orderDowntimeLinks(c)
    : intent === 'EQUI_COUNT' ? equiCount(c)
    : intent === 'KPIS' ? await kpis(c, false)
    : intent === 'PLAN_TREND' ? planTrend(c)
    : intent === 'ORDERS_QUALITY' ? ordersQuality(c)
    : intent === 'RCA' ? rca(c)
    : await kpis(c, true);
  upd(AGENT, 'Composing the answer from the live ECC evidence...');
  const evidence = JSON.stringify({ facts: built.facts, notes: built.sections.map(s => `${s.title}: ${s.note}`) }).slice(0, 28_000);
  let text = '';
  try {
    text = (await llm(
      `You are a senior SAP PM/EAM consultant answering for ${c.sys}. Use ONLY the live ECC facts provided (read just now, read-only). Never invent numbers, notifications, orders, equipment, functional locations, materials, users, dates, costs or causes; quote document numbers and status texts exactly as given. Amounts in different currencies are not comparable and were not converted. ${STYLE[built.style || 'facts']} Do not mention JSON.`,
      `Question: ${query}\n\nLive ECC facts:\n${evidence}`)).trim();
  } catch { /* the tables still carry the live data */ }
  if (!text) text = built.sections.map(s => `${s.title}: ${(s.stats || []).map(x => `${x.label} ${x.value}`).join(', ')}`).join('\n');
  const toolResults: any[] = built.sections.map(s => ({
    type: 'mm_live_report', toolName: 'eccPmLive', agentName: AGENT,
    data: { reportTitle: s.title, summaryStats: s.stats || [], columns: s.columns.map(([k, l]) => ({ key: k, label: l })), rows: s.rows, note: `${s.note} (${c.sys}, read ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`, pageSize: s.pageSize || (s.rows.length > 25 ? 25 : undefined), downloadable: true }
  }));
  if (built.dashboard) toolResults.unshift(built.dashboard);
  const first = toolResults.find(r => r.type === 'mm_live_report');
  if (first) first.data.answer = text;
  return { text, toolResults };
}

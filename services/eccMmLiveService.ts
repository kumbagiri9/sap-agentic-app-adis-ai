// Server-only SAP ECC Materials Management answers from live ECC tables (read-only, RFC_READ_TABLE): material masters (MARA/MARC/
// MAKT, CDHDR/CDPOS), stock (MARD, MCHB/MCHA), valuation (MBEW/MBEWH), material documents (MKPF/MSEG), purchase orders for goods
// receipts (EKKO/EKPO/EKET, LFA1) and the configuration texts they are explained with (T156T, T134T, T023T, T025T, T141T, T16FE,
// T001W/T001K/T001/T001L, DD07T). The "current" date is the ECC system date. Nothing is assumed or filled in.
import { activeEccSystem } from './platform/sapSystems';
import { eccLiveSystemInfo } from './eccLiveConnector';
import {
  addDays, countBy, eccNow, errText, fd, fieldValueTexts, fmt, ft, inList, monthStart, n0, pct, quote, readAll, readIn,
  rowCounts, sapException, spras, toDate, weekStart, type Built, type Llm, type Row, type Section, type Update
} from './eccBasisLiveService';

export type EccMmIntent =
  'STOCK_CURRENT' | 'MAT_TODAY' | 'GR_OPEN' | 'GI_TOP' | 'STOCK_COMPARE' | 'MAT_MONTH' | 'MATDOC_OBJECT' | 'TRACE' |
  'BATCH_ISSUES' | 'BLOCKED_ATTENTION' | 'TRANSFER_RECURRING' | 'VALUATION' | 'SLOW_RISK' | 'STOCK_EXPLAIN' | 'MAT_BLOCKED_LINKS' |
  'GR_COUNT' | 'KPIS' | 'MATDOC_TREND' | 'BATCH_EXCEPTIONS' | 'MAT_QUALITY' | 'TRANSFER_EVIDENCE' | 'VALUATION_ERROR' | 'SLOW_ACTIONS' |
  'RCA' | 'EXEC_REPORT';

/** Materials Management analysis questions in ECC mode; null for everything else. */
export function classifyEccMmIntent(query: string): EccMmIntent | null {
  const s = query.toLowerCase();
  const has = (re: RegExp) => re.test(s);
  const mm = has(/materials management|\(mm\)|\bmm\b/);
  const stock = has(/\bmaterial stock\b/);
  const master = has(/\bmaterial masters?\b|\bmaterial master data\b/);
  const gr = has(/\bgoods receipts?\b/);
  const gi = has(/\bgoods issues?\b/);
  const docs = has(/\bmaterial documents?\b/);
  const batch = has(/\bbatch stock\b|\bbatches\b|\bbatch\b/) && !has(/batch jobs?|batch input|background/);
  const blocked = has(/\bblocked stock\b/);
  const transfer = has(/\bstock transfers?\b|\btransfer postings?\b/);
  const val = has(/\bvaluation data\b|\bmaterial valuation\b|\bvaluation\b/) && !has(/\bwarehouse\b/);
  const slow = has(/\bslow[- ]moving\b|\bnon[- ]moving\b|\bdead stock\b/);
  if (!(mm || stock || master || gr || gi || docs || batch || blocked || transfer || val || slow)) return null;
  // Plain list/lookup questions ("show material master of X", "list goods receipts for PO Y") stay with the existing ECC handlers.
  const issue = has(/unusual|missing|inconsisten|(?<!goods )issues?\b|problems?|exceptions?|attention|risk|severity|impact|\btop \d+|duplicate|anomal|data[- ]quality|mismatch|missing links?|relationships?/);
  const retrieval = has(/cannot be retrieved|can'?t be retrieved|not be retrieved|instead of guessing|actual ecc (connection|error)/);
  if (has(/\bexecutive\b/) && mm) return 'EXEC_REPORT';
  if (has(/root[- ]cause/) && mm) return 'RCA';
  if (has(/\bkpis?\b/)) return 'KPIS';
  if (has(/\btrace\b/)) return 'TRACE';
  if (val) return retrieval ? 'VALUATION_ERROR' : has(/date range|valid filter|organization|user[- ]specified|all relevant/) ? 'VALUATION' : null;
  if (slow) return has(/recommend|corrective/) ? 'SLOW_ACTIONS' : 'SLOW_RISK';
  if (master && blocked) return issue ? 'MAT_BLOCKED_LINKS' : null;
  if (transfer) return has(/document numbers|underlying|source evidence|\bevidence\b/) ? 'TRANSFER_EVIDENCE' : has(/recurring|problems?|issues?|errors?|failed/) ? 'TRANSFER_RECURRING' : null;
  if (blocked) return issue || has(/immediate|priority/) ? 'BLOCKED_ATTENTION' : null;
  if (batch) return has(/expected|configuration|do not match|don'?t match|business process/) ? 'BATCH_EXCEPTIONS' : issue ? 'BATCH_ISSUES' : null;
  if (gr) return has(/\bcount\b|how many|number of/) && has(/complete|matching|first 100|all/) ? 'GR_COUNT' : has(/open|incomplete|failed|blocked|overdue/) ? 'GR_OPEN' : null;
  if (gi) return issue || has(/\bvalue\b|volume|\bage\b|rank/) ? 'GI_TOP' : null;
  if (docs) return has(/\btrend\b|spikes?|declines?|12 months/) ? 'MATDOC_TREND' : has(/specific business object|explain|plain language|each status/) ? 'MATDOC_OBJECT' : null;
  if (master) {
    if (has(/duplicate|anomal|data[- ]quality/)) return 'MAT_QUALITY';
    if (has(/\bcompare\b|last month|previous month|\bversus\b|\bvs\.?\b/)) return 'MAT_MONTH';
    return has(/today|created|changed/) ? 'MAT_TODAY' : null;
  }
  if (stock) {
    if (has(/\bwhy\b|\bexplain\b/) && has(/delayed|blocked|failed|incomplete/)) return 'STOCK_EXPLAIN';
    if (has(/\bcompare\b|last week|previous week|\bversus\b|\bvs\.?\b/)) return 'STOCK_COMPARE';
    return has(/summar|statuses|overview/) ? 'STOCK_CURRENT' : null;
  }
  return null;
}

const AGENT = 'SAP ECC MM Live Agent';
type Read = { SOURCE: string; RESULT: string };
type Ctx = { query: string; q: string; now: { date: string; time: string; source: string }; sys: string; upd: Update; llm: Llm; cache: Map<string, any>; reads: Read[]; soft: boolean };
const cached = <T>(c: Ctx, key: string, load: () => T): T => { if (!c.cache.has(key)) c.cache.set(key, load()); return c.cache.get(key); };
const push = <T>(to: T[], from: T[]) => { for (const x of from) to.push(x); return to; };
const logErr = (c: Ctx, source: string, e: unknown) => c.reads.push({ SOURCE: source, RESULT: `ERROR \u2014 ${sapException(e)}: ${errText(e).slice(0, 220)}` });
/** One live read; every read is logged with its row count or SAP's own error text. */
function rd(c: Ctx, source: string, table: string, fields: string[], where: string, cap = 2_000_000): Row[] {
  try {
    const rows = readAll(table, fields, where, cap).rows;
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
/** Whole table read in several WHERE parts (e.g. key ranges) so each RFC call stays within the SOAP timeout; logged as one source. */
function rdParts(c: Ctx, source: string, table: string, fields: string[], wheres: string[]): Row[] {
  try {
    const out: Row[] = [];
    for (const w of wheres) push(out, readAll(table, fields, w, 2_000_000).rows);
    c.reads.push({ SOURCE: source, RESULT: `OK \u2014 ${fmt(out.length)} rows` });
    return out;
  } catch (e) { logErr(c, source, e); if (c.soft) return []; throw e; }
}

// ---------- helpers ----------
const valid = (d: string) => !!d && d !== '00000000';
const days = (from: string, to: string) => Math.round((toDate(to).getTime() - toDate(from).getTime()) / 86_400_000);
const maxDate = (rows: Row[], f: string) => rows.reduce((m, r) => (valid(r[f]) && r[f] > m ? r[f] : m), '');
const q3 = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 3 });
const amt = (v: number, cur: string) => `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${cur}`.trim();
const money = (rows: { v: number; cur: string }[]) => { const m = new Map<string, number>(); for (const r of rows) if (r.cur) m.set(r.cur, (m.get(r.cur) || 0) + r.v); return [...m.entries()].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map(([k, v]) => amt(v, k)).join('; ') || '0'; };
const lab = (m: Map<string, string>, code: string) => code ? `${code} \u2014 ${m.get(code) || ''}`.replace(/ \u2014 $/, '') : '';
const unpad = (s: string) => String(s || '').replace(/^0+(?=\d)/, '');
const ym = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}`;
const nums = (q: string) => [...new Set((q.match(/\b\d{3,18}\b/g) || []))].filter(t => !/^(19|20)\d{2}$/.test(t));
const docKey = (r: Row) => `${r.MBLNR}|${r.MJAHR}`;
const locKey = (m: string, w: string, l = '') => `${m}|${w}|${l}`;

// ---------- texts and configuration ----------
const textMap = (c: Ctx, table: string, keys: string[], text: string) => cached(c, `t:${table}`, () => spras()
  ? new Map(rd(c, `${table} (texts)`, table, [...keys, text], `SPRAS = ${quote(spras())}`).map(r => [keys.map(k => r[k]).join('|'), r[text]]))
  : new Map<string, string>());
const mtartT = (c: Ctx) => textMap(c, 'T134T', ['MTART'], 'MTBEZ');
const matklT = (c: Ctx) => textMap(c, 'T023T', ['MATKL'], 'WGBEZ');
const bklasT = (c: Ctx) => textMap(c, 'T025T', ['BKLAS'], 'BKBEZ');
const mstaT = (c: Ctx) => textMap(c, 'T141T', ['MMSTA'], 'MTSTB');
const frgT = (c: Ctx) => textMap(c, 'T16FE', ['FRGKE'], 'FRGET');
const dom = (c: Ctx, table: string, field: string) => cached(c, `d:${table}:${field}`, () => fieldValueTexts(table, field));
const mvtTexts = (c: Ctx) => cached(c, 'T156T', () => spras() ? rd(c, 'T156T (movement type texts)', 'T156T', ['BWART', 'SOBKZ', 'KZBEW', 'KZZUG', 'KZVBR', 'BTEXT'], `SPRAS = ${quote(spras())}`) : []);
const mvtMap = (c: Ctx) => cached(c, 'mvtMap', () => {
  const exact = new Map<string, string>(); const first = new Map<string, string>();
  for (const r of mvtTexts(c)) { exact.set(`${r.BWART}|${r.SOBKZ}|${r.KZBEW}|${r.KZZUG}|${r.KZVBR}`, r.BTEXT); if (!first.has(r.BWART) || (!r.SOBKZ && !r.KZZUG && !r.KZVBR)) first.set(r.BWART, first.get(r.BWART) && (r.SOBKZ || r.KZZUG || r.KZVBR) ? first.get(r.BWART)! : r.BTEXT); }
  return { exact, first };
});
const mvt = (c: Ctx, l: Row) => { const m = mvtMap(c); const t = m.exact.get(`${l.BWART}|${l.SOBKZ}|${l.KZBEW}|${l.KZZUG}|${l.KZVBR}`) || m.first.get(l.BWART) || ''; return `${l.BWART}${t ? ` \u2014 ${t}` : ''}`; };
const mvtCode = (c: Ctx, b: string) => `${b}${mvtMap(c).first.get(b) ? ` \u2014 ${mvtMap(c).first.get(b)}` : ''}`;
const plants = (c: Ctx) => cached(c, 'T001W', () => new Map(rd(c, 'T001W (plants)', 'T001W', ['WERKS', 'NAME1', 'BWKEY'], '').map(r => [r.WERKS, r])));
const plant = (c: Ctx, w: string) => w ? `${w} \u2014 ${plants(c).get(w)?.NAME1 || ''}`.replace(/ \u2014 $/, '') : '';
const areaCc = (c: Ctx) => cached(c, 'T001K', () => new Map(rd(c, 'T001K (valuation area \u2192 company code)', 'T001K', ['BWKEY', 'BUKRS'], '').map(r => [r.BWKEY, r.BUKRS])));
const ccCur = (c: Ctx) => cached(c, 'T001', () => new Map(rd(c, 'T001 (company codes)', 'T001', ['BUKRS', 'WAERS', 'BUTXT'], '').map(r => [r.BUKRS, r.WAERS])));
const areaCur = (c: Ctx, bwkey: string) => ccCur(c).get(areaCc(c).get(bwkey) || '') || '';
const stockType = (c: Ctx, v: string) => dom(c, 'MSEG', 'INSMK').get(v || '') || v || 'Unrestricted-use';
const isGi = (l: Row) => l.SHKZG === 'H' && (/^[26]/.test(l.BWART) || /^55[1-6]$/.test(l.BWART));
const GR_NOREF = /^(50[1-6]|51[12]|52[1-6]|53[12]|56[1-6])$/;
const isGr = (l: Row) => (/^1/.test(l.BWART) && (l.KZBEW === 'B' || l.KZBEW === 'F')) || GR_NOREF.test(l.BWART);
const isTransfer = (l: Row) => /^(30\d|31\d|35[12]|64[1-8])$/.test(l.BWART) || l.KZZUG === 'X';
const GR_RULE = 'goods receipt = material document line with movement type 1xx and movement indicator KZBEW "Goods movement for purchase order/production order", or a receipt without reference (501\u2013506, 511/512, 521\u2013526, 531/532, 561\u2013566); reversals (e.g. 102, 122, 502, 562) are counted as GR reversal lines';
const GI_RULE = 'goods issue = credit line (SHKZG H) with movement type 2xx (consumption), 6xx (delivery) or 551\u2013556 (scrapping)';
const TR_RULE = 'stock transfer = movement types 301\u2013319 (plant/storage location transfers, one- and two-step), 351/352 (stock transport order goods issue), 641\u2013648 (STO with delivery) or a receipt flagged as stock transport order (KZZUG X)';

// ---------- live datasets ----------
const MKPF_F = ['MBLNR', 'MJAHR', 'VGART', 'BLART', 'BLDAT', 'BUDAT', 'CPUDT', 'CPUTM', 'USNAM', 'TCODE', 'XBLNR', 'BKTXT'];
// RFC_READ_TABLE time grows with row width (all MSEG rows: 8 fields ~40 s, 34 fields ~300 s): whole-table reads use only the fields they need.
const MKPF_BASE = ['MBLNR', 'MJAHR', 'BUDAT', 'CPUDT', 'CPUTM', 'USNAM', 'TCODE'];
// Posted material documents are never changed in place (a reversal is a new document), so a full read stays valid while the
// live MKPF/MSEG row counts are unchanged; the counts are re-checked in ECC on every request.
const DOC_CACHE = new Map<string, { sig: string; at: string; rows: any[] }>();
const docSig = (c: Ctx) => cached(c, 'docSig', () => { const n = rowCounts(['MKPF', 'MSEG']); return n.get('MKPF') && n.get('MSEG') ? `${c.sys}|${n.get('MKPF')}|${n.get('MSEG')}` : ''; });
function docCached<T>(c: Ctx, key: string, source: string, load: () => T[]): T[] {
  const sig = docSig(c); const hit = sig ? DOC_CACHE.get(key) : undefined;
  if (hit && hit.sig === sig) { c.reads.push({ SOURCE: source, RESULT: `OK \u2014 ${fmt(hit.rows.length)} rows (full read at ${hit.at} UTC re-used: MKPF/MSEG row counts verified unchanged just now)` }); return hit.rows as T[]; }
  const rows = load();
  if (sig && rows.length) DOC_CACHE.set(key, { sig, at: new Date().toISOString().slice(0, 16).replace('T', ' '), rows });
  return rows;
}
const docs = (c: Ctx) => cached(c, 'MKPF', () => new Map(docCached(c, 'MKPF', 'MKPF (material document headers)', () => { c.upd(AGENT, 'Reading all material document headers (MKPF)...'); return rd(c, 'MKPF (material document headers)', 'MKPF', MKPF_BASE, ''); }).map(r => [docKey(r), r])));
const MSEG_F = ['MBLNR', 'MJAHR', 'ZEILE', 'BWART', 'MATNR', 'WERKS', 'LGORT', 'CHARG', 'INSMK', 'SOBKZ', 'SHKZG', 'DMBTR', 'WAERS', 'MENGE', 'MEINS', 'EBELN', 'EBELP', 'KZBEW', 'KZZUG', 'KZVBR', 'SMBLN', 'SMBLP', 'SJAHR', 'UMWRK', 'UMLGO', 'UMMAT', 'UMCHA', 'KUNNR', 'LIFNR', 'AUFNR', 'KOSTL', 'BUKRS', 'GRUND', 'BWTAR'];
type Line = Row & { BUDAT: string; USNAM: string; TCODE: string; CPUDT: string };
const joinHead = (l: Row, d?: Row): Line => ({ ...l, BUDAT: d?.BUDAT || '', USNAM: d?.USNAM || '', TCODE: d?.TCODE || '', CPUDT: d?.CPUDT || '', CPUTM: d?.CPUTM || '', BLART: d?.BLART || '', BKTXT: d?.BKTXT || '', XBLNR: d?.XBLNR || '' });
/** Headers for the given lines: the full MKPF when already read or when many documents are involved, else by document number. */
function withHeads(c: Ctx, rows: Row[]): Line[] {
  const nrs = [...new Set(rows.map(r => r.MBLNR))];
  const h = c.cache.has('MKPF') || nrs.length > 1000 ? docs(c) : new Map(rdIn(c, 'MKPF (headers of the selected lines)', 'MKPF', MKPF_F, 'MBLNR', nrs).map(r => [docKey(r), r]));
  return rows.map(l => joinHead(l, h.get(docKey(l))));
}
/** Full material document lines matching a WHERE clause (targeted read). */
const msegWhere = (c: Ctx, source: string, where: string): Line[] => withHeads(c, rd(c, source, 'MSEG', MSEG_F, where));
/** All MSEG rows (optionally filtered) with only the given fields, read in document-number ranges and joined with the header data. */
const msegAll = (c: Ctx, key: string, source: string, fields: string[], where = ''): Line[] => cached(c, key, () => docCached(c, key, source, () => {
  const h = docs(c);
  c.upd(AGENT, `Reading ${source}...`);
  const nrs = [...new Set([...h.values()].map(d => d.MBLNR))].sort();
  const cuts = [...new Set([0.25, 0.5, 0.75].map(p => nrs[Math.floor(nrs.length * p)]).filter(Boolean))];
  const ranges = cuts.length ? [`MBLNR < ${quote(cuts[0])}`, ...cuts.slice(1).map((x, i) => `MBLNR >= ${quote(cuts[i])} AND MBLNR < ${quote(x)}`), `MBLNR >= ${quote(cuts[cuts.length - 1])}`] : [''];
  const parts = ranges.map(r => [r, where].filter(Boolean).join(' AND '));
  return rdParts(c, source, 'MSEG', fields, parts).map(l => joinHead(l, h.get(docKey(l))));
}));
/** Every material document line: material, plant, storage location, batch and movement type (last movements, batch checks). */
const moves = (c: Ctx) => msegAll(c, 'moves', 'MSEG (all material document lines: material, plant, storage location, batch, movement type)', ['MBLNR', 'MJAHR', 'ZEILE', 'BWART', 'MATNR', 'WERKS', 'LGORT', 'CHARG', 'SHKZG']);
/** Every goods issue line with quantity and value. */
const giLines = (c: Ctx) => cached(c, 'gi', () => msegAll(c, 'giRaw', 'MSEG (all issue-side lines, SHKZG H)', ['MBLNR', 'MJAHR', 'ZEILE', 'BWART', 'MATNR', 'WERKS', 'LGORT', 'INSMK', 'SHKZG', 'MENGE', 'MEINS', 'DMBTR', 'WAERS'], `SHKZG = 'H'`).filter(isGi));
/** Every goods receipt line (receipt movement types 1xx/5xx). */
const grLines = (c: Ctx) => cached(c, 'gr', () => msegAll(c, 'grRaw', 'MSEG (all lines with receipt movement types 1xx/5xx)', ['MBLNR', 'MJAHR', 'ZEILE', 'BWART', 'MATNR', 'WERKS', 'LGORT', 'CHARG', 'SHKZG', 'KZBEW'], `( BWART LIKE '1%' OR BWART LIKE '5%' )`).filter(isGr));
/** Full detail (all MSEG_F fields) for lines that are listed in a table. */
function detail(c: Ctx, ls: Line[]): Line[] {
  if (!ls.length) return [];
  const k = (r: Row) => `${docKey(r)}|${r.ZEILE}`;
  const want = new Set(ls.map(k));
  const full = new Map(rdIn(c, 'MSEG (full detail of the listed lines)', 'MSEG', MSEG_F, 'MBLNR', ls.map(l => l.MBLNR)).filter(r => want.has(k(r))).map(r => [k(r), r]));
  return ls.map(l => ({ ...l, ...(full.get(k(l)) || {}) }) as Line);
}
/** Reversal lines (SMBLN set): key of the reversed line -> reversing line, and the set of reversing lines. */
const revs = (c: Ctx) => cached(c, 'revs', () => {
  const rows = rd(c, 'MSEG (reversal lines)', 'MSEG', ['MBLNR', 'MJAHR', 'ZEILE', 'SMBLN', 'SJAHR', 'SMBLP'], `SMBLN <> ' '`);
  return { by: new Map(rows.map(r => [`${r.SMBLN}|${r.SJAHR}|${r.SMBLP}`, r])), reversing: new Set(rows.map(r => `${r.MBLNR}|${r.MJAHR}|${r.ZEILE}`)) };
});
const lineKey = (l: Row) => `${l.MBLNR}|${l.MJAHR}|${l.ZEILE}`;
/** "Reversed by <doc> (<date>)" for the given lines. */
function reversedByText(c: Ctx, ls: Row[]): Map<string, string> {
  const hit = ls.map(l => [lineKey(l), revs(c).by.get(lineKey(l))] as const).filter(([, r]) => r) as [string, Row][];
  const heads = withHeads(c, hit.map(([, r]) => r));
  return new Map(hit.map(([k], i) => [k, `${heads[i].MBLNR}/${heads[i].MJAHR} (${fd(heads[i].BUDAT)})`]));
}
/** GR blocked stock movements 103-106 with their purchase order item. */
const grbLines = (c: Ctx) => cached(c, 'grb', () => rd(c, 'MSEG (GR blocked stock movements 103\u2013106)', 'MSEG', ['MBLNR', 'MJAHR', 'ZEILE', 'EBELN', 'EBELP', 'BWART', 'MENGE', 'MATNR', 'WERKS', 'LGORT', 'CHARG'], `BWART IN ('103', '104', '105', '106')`));
const mara = (c: Ctx) => cached(c, 'MARA', () => { c.upd(AGENT, 'Reading material masters (MARA)...'); return new Map(rd(c, 'MARA (material masters)', 'MARA', ['MATNR', 'ERSDA', 'ERNAM', 'LAEDA', 'AENAM', 'LVORM', 'MTART', 'MATKL', 'MEINS', 'BRGEW', 'NTGEW', 'GEWEI', 'MSTAE', 'XCHPF', 'MHDHB'], '').map(r => [r.MATNR, r])); });
const marc = (c: Ctx) => cached(c, 'MARC', () => new Map(rd(c, 'MARC (material plant data)', 'MARC', ['MATNR', 'WERKS', 'LVORM', 'MMSTA', 'XCHPF', 'XCHAR', 'DISMM', 'EKGRP', 'UMLMC', 'TRAME', 'BESKZ', 'MAABC'], '').map(r => [`${r.MATNR}|${r.WERKS}`, r])));
const mard = (c: Ctx) => cached(c, 'MARD', () => { c.upd(AGENT, 'Reading storage location stock (MARD)...'); return rd(c, 'MARD (storage location stock)', 'MARD', ['MATNR', 'WERKS', 'LGORT', 'LVORM', 'LABST', 'UMLME', 'INSME', 'EINME', 'SPEME', 'RETME', 'LFGJA', 'LFMON', 'ERSDA', 'SPERR'], ''); });
const mchb = (c: Ctx) => cached(c, 'MCHB', () => rd(c, 'MCHB (batch stock)', 'MCHB', ['MATNR', 'WERKS', 'LGORT', 'CHARG', 'LVORM', 'ERSDA', 'CLABS', 'CUMLM', 'CINSM', 'CEINM', 'CSPEM', 'CRETM', 'LFGJA', 'LFMON'], ''));
const mcha = (c: Ctx) => cached(c, 'MCHA', () => rd(c, 'MCHA (batch masters)', 'MCHA', ['MATNR', 'WERKS', 'CHARG', 'LVORM', 'ERSDA', 'ERNAM', 'ZUSTD', 'VFDAT', 'HSDAT', 'LWEDT', 'LIFNR', 'LICHA', 'QNDAT'], ''));
const mbew = (c: Ctx) => cached(c, 'MBEW', () => { c.upd(AGENT, 'Reading material valuation (MBEW)...'); return rd(c, 'MBEW (material valuation)', 'MBEW', ['MATNR', 'BWKEY', 'BWTAR', 'LVORM', 'LBKUM', 'SALK3', 'VPRSV', 'VERPR', 'STPRS', 'PEINH', 'BKLAS', 'LFGJA', 'LFMON', 'LAEPR', 'ZKPRS', 'ZKDAT'], ''); });
const priceMap = (c: Ctx) => cached(c, 'price', () => new Map(mbew(c).filter(r => !r.BWTAR).map(r => [`${r.MATNR}|${r.BWKEY}`, { price: (r.VPRSV === 'V' ? n0(r.VERPR) : n0(r.STPRS)) / (n0(r.PEINH) || 1), cur: areaCur(c, r.BWKEY) }])));
const valueOf = (c: Ctx, matnr: string, werks: string, qty: number) => { const p = priceMap(c).get(`${matnr}|${plants(c).get(werks)?.BWKEY || werks}`); return p ? { v: p.price * qty, cur: p.cur } : { v: 0, cur: '' }; };
function matTexts(c: Ctx, mats: string[]): Map<string, string> {
  const m: Map<string, string> = cached(c, 'MAKT', () => new Map<string, string>());
  const missing = [...new Set(mats.filter(x => x && !m.has(x)))];
  // Many materials: one read of all descriptions in the logon language is faster than hundreds of IN-list calls.
  if (missing.length > 300 && spras() && !c.cache.has('MAKT:all')) { c.cache.set('MAKT:all', true); for (const r of rd(c, 'MAKT (all material descriptions)', 'MAKT', ['MATNR', 'MAKTX'], `SPRAS = ${quote(spras())}`)) m.set(r.MATNR, r.MAKTX); }
  const still = missing.filter(x => !m.has(x));
  if (still.length && still.length <= 300 && spras()) for (const r of rdIn(c, 'MAKT (material descriptions)', 'MAKT', ['MATNR', 'MAKTX'], 'MATNR', still, `SPRAS = ${quote(spras())}`)) m.set(r.MATNR, r.MAKTX);
  for (const x of missing) if (!m.has(x)) m.set(x, '');
  return m;
}
const desc = (c: Ctx, m: string) => matTexts(c, [m]).get(m) || '';
// Batch-managed when MARA-XCHPF or MARC-XCHPF (batch requirement) or MARC-XCHAR (internal batch management indicator) is set.
const batchManaged = (c: Ctx, m: string, w: string) => { const p = marc(c).get(`${m}|${w}`); return !!(p?.XCHPF || p?.XCHAR || mara(c).get(m)?.XCHPF); };
const mstat = (c: Ctx, m: string, w = '') => { const a = mara(c).get(m); const p = w ? marc(c).get(`${m}|${w}`) : undefined; return [a?.LVORM ? 'flagged for deletion (client)' : '', p?.LVORM ? 'flagged for deletion (plant)' : '', a?.MSTAE ? `cross-plant status ${lab(mstaT(c), a.MSTAE)}` : '', p?.MMSTA ? `plant status ${lab(mstaT(c), p.MMSTA)}` : ''].filter(Boolean).join('; '); };

function windowOrLatest<T>(rows: T[], dateOf: (r: T) => string, from: string, to: string, label: string, unit: string) {
  const inWin = rows.filter(r => { const d = dateOf(r); return d >= from && d <= to; });
  if (inWin.length) return { rows: inWin, label: `${label} (${fd(from)}\u2013${fd(to)})`, fallback: false };
  const latest = rows.reduce((m, r) => { const d = dateOf(r); return valid(d) && d > m ? d : m; }, '');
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
    werks: g(/\bplant\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    bukrs: g(/company code\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    lgort: g(/storage location\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    bklas: g(/valuation class\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    matnr: g(/\bmaterial\s*(?:number|no\.?|#)?\s*[:#]?\s*([A-Z0-9][A-Z0-9\-_]*\d[A-Z0-9\-_]*)\b/i)
  };
}
/** A material named in the question (by keyword or as a token that exists in MARA). */
function namedMaterial(c: Ctx): string {
  const f = parseFilters(c).matnr;
  if (f && mara(c).has(f)) return f;
  for (const t of c.query.match(/\b[A-Z0-9][A-Z0-9_\-]{2,17}\b/g) || []) { const u = t.toUpperCase(); if (/\d/.test(u) && mara(c).has(u)) return u; const p = /^\d+$/.test(u) ? u.padStart(18, '0') : ''; if (p && mara(c).has(p)) return p; }
  return '';
}

// ---------- row shapes ----------
const stockRow = (c: Ctx, r: Row) => {
  const tot = n0(r.LABST) + n0(r.INSME) + n0(r.SPEME) + n0(r.RETME) + n0(r.UMLME) + n0(r.EINME);
  const v = valueOf(c, r.MATNR, r.WERKS, tot);
  return { MATERIAL: r.MATNR, DESCRIPTION: desc(c, r.MATNR), TYPE: lab(mtartT(c), mara(c).get(r.MATNR)?.MTART || ''), PLANT: plant(c, r.WERKS), SLOC: r.LGORT, UNRESTRICTED: q3(n0(r.LABST)), QUALITY: q3(n0(r.INSME)), BLOCKED: q3(n0(r.SPEME)), RETURNS: q3(n0(r.RETME)), IN_TRANSFER: q3(n0(r.UMLME)), RESTRICTED: q3(n0(r.EINME)), UNIT: mara(c).get(r.MATNR)?.MEINS || '', VALUE: v.cur ? amt(v.v, v.cur) : '', STATUS: [r.LVORM ? 'storage location flagged for deletion' : '', mstat(c, r.MATNR, r.WERKS)].filter(Boolean).join('; '), _v: v.v };
};
const STOCK_COLS: [string, string][] = [['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['TYPE', 'Material type'], ['PLANT', 'Plant'], ['SLOC', 'Storage location'], ['UNRESTRICTED', 'Unrestricted'], ['QUALITY', 'Quality inspection'], ['BLOCKED', 'Blocked'], ['RETURNS', 'Returns (blocked)'], ['IN_TRANSFER', 'Stock in transfer'], ['RESTRICTED', 'Restricted-use'], ['UNIT', 'Unit'], ['VALUE', 'Value (MBEW price)'], ['STATUS', 'Master status']];
const clean = (r: Record<string, any>) => { const o: Record<string, string | number> = {}; for (const [k, v] of Object.entries(r)) if (!k.startsWith('_')) o[k] = v; return o; };
const lineRow = (c: Ctx, l: Line) => ({
  DOCUMENT: `${l.MBLNR}/${l.MJAHR}`, ITEM: unpad(l.ZEILE), POSTED: fd(l.BUDAT), USER: l.USNAM, TCODE: l.TCODE, MOVEMENT: mvt(c, l), DIRECTION: l.SHKZG === 'S' ? 'Receipt (+)' : 'Issue (\u2212)',
  MATERIAL: l.MATNR, PLANT: l.WERKS, SLOC: l.LGORT, BATCH: l.CHARG, STOCK_TYPE: stockType(c, l.INSMK), QUANTITY: `${q3(n0(l.MENGE))} ${l.MEINS}`, VALUE: amt(n0(l.DMBTR), l.WAERS),
  REFERENCE: [l.EBELN ? `PO ${l.EBELN}/${unpad(l.EBELP)}` : '', l.AUFNR ? `order ${unpad(l.AUFNR)}` : '', l.KOSTL ? `cost center ${unpad(l.KOSTL)}` : '', l.KUNNR ? `customer ${unpad(l.KUNNR)}` : '', l.LIFNR ? `vendor ${unpad(l.LIFNR)}` : '', l.UMWRK || l.UMLGO ? `to ${l.UMWRK}/${l.UMLGO}` : ''].filter(Boolean).join('; '),
  REVERSAL: l.SMBLN ? `reverses ${l.SMBLN}/${l.SJAHR}/${unpad(l.SMBLP)}` : ''
});
const LINE_COLS: [string, string][] = [['DOCUMENT', 'Material document'], ['ITEM', 'Item'], ['POSTED', 'Posting date'], ['USER', 'User'], ['TCODE', 'Transaction'], ['MOVEMENT', 'Movement type'], ['DIRECTION', 'Direction'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['SLOC', 'Storage location'], ['BATCH', 'Batch'], ['STOCK_TYPE', 'Stock type'], ['QUANTITY', 'Quantity'], ['VALUE', 'Value'], ['REFERENCE', 'Reference'], ['REVERSAL', 'Reversal']];

// ---------- builders ----------
function stockSummary(c: Ctx) {
  return cached(c, 'stockSum', () => {
    const rows = mard(c); const b = mchb(c);
    const has = (f: string, rs: Row[] = rows) => rs.filter(r => n0(r[f]) > 0);
    const neg = rows.filter(r => ['LABST', 'INSME', 'SPEME', 'RETME', 'UMLME', 'EINME'].some(f => n0(r[f]) < 0));
    const withStock = rows.filter(r => ['LABST', 'INSME', 'SPEME', 'RETME', 'UMLME', 'EINME'].some(f => n0(r[f]) !== 0));
    const del = withStock.filter(r => r.LVORM || mara(c).get(r.MATNR)?.LVORM || marc(c).get(`${r.MATNR}|${r.WERKS}`)?.LVORM);
    const special = rowCounts(['MSKA', 'MSLB', 'MSKU', 'MKOL']);
    const val = mbew(c).filter(r => !r.BWTAR);
    const totalVal = money(val.map(r => ({ v: n0(r.SALK3), cur: areaCur(c, r.BWKEY) })));
    const statusRows = [
      { STATUS: 'Unrestricted-use stock', RECORDS: has('LABST').length, SHARE: pct(has('LABST').length, withStock.length) },
      { STATUS: 'Quality inspection stock', RECORDS: has('INSME').length, SHARE: pct(has('INSME').length, withStock.length) },
      { STATUS: 'Blocked stock', RECORDS: has('SPEME').length, SHARE: pct(has('SPEME').length, withStock.length) },
      { STATUS: 'Blocked returns stock', RECORDS: has('RETME').length, SHARE: pct(has('RETME').length, withStock.length) },
      { STATUS: 'Stock in transfer (storage location)', RECORDS: has('UMLME').length, SHARE: pct(has('UMLME').length, withStock.length) },
      { STATUS: 'Restricted-use stock', RECORDS: has('EINME').length, SHARE: pct(has('EINME').length, withStock.length) },
      { STATUS: 'Negative stock', RECORDS: neg.length, SHARE: pct(neg.length, withStock.length) },
      { STATUS: 'Stock on materials/plants/storage locations flagged for deletion', RECORDS: del.length, SHARE: pct(del.length, withStock.length) },
      { STATUS: 'Batch stock records with stock (MCHB)', RECORDS: b.filter(r => ['CLABS', 'CINSM', 'CSPEM', 'CRETM', 'CUMLM', 'CEINM'].some(f => n0(r[f]) !== 0)).length, SHARE: '' },
      { STATUS: 'Stock in transit between plants (MARC-UMLMC/TRAME)', RECORDS: [...marc(c).values()].filter(r => n0(r.UMLMC) || n0(r.TRAME)).length, SHARE: '' },
      { STATUS: 'Special stock records: sales order (MSKA) / vendor (MSLB) / customer (MSKU) / consignment (MKOL)', RECORDS: (special.get('MSKA') || 0) + (special.get('MSLB') || 0) + (special.get('MSKU') || 0) + (special.get('MKOL') || 0), SHARE: `${special.get('MSKA') || 0} / ${special.get('MSLB') || 0} / ${special.get('MSKU') || 0} / ${special.get('MKOL') || 0}` }
    ];
    return { rows, withStock, neg, del, statusRows, totalVal, val };
  });
}

function stockCurrent(c: Ctx): Built {
  const s = stockSummary(c);
  matTexts(c, s.withStock.map(r => r.MATNR));
  const detail = s.withStock.map(r => stockRow(c, r)).sort((a, b) => b._v - a._v);
  const byPlant = [...countBy(s.withStock, r => r.WERKS).entries()].map(([w, n]) => { const g = detail.filter(d => d.PLANT === plant(c, w)); return { PLANT: plant(c, w), RECORDS: n, MATERIALS: new Set(g.map(x => x.MATERIAL)).size, BLOCKED_QI: g.filter(x => n0(String(x.BLOCKED).replace(/,/g, '')) || n0(String(x.QUALITY).replace(/,/g, ''))).length, VALUE: money(g.map(x => ({ v: x._v, cur: valueOf(c, x.MATERIAL, w, 1).cur }))) }; }).sort((a, b) => b.RECORDS - a.RECORDS);
  return {
    sections: [
      { title: 'Material stock status \u2014 all storage-location stock in ECC', columns: [['STATUS', 'Status'], ['RECORDS', 'Stock records'], ['SHARE', 'Share']], rows: s.statusRows, stats: [{ label: 'Storage-location records (MARD)', value: fmt(s.rows.length) }, { label: 'Records with stock', value: fmt(s.withStock.length) }, { label: 'Materials with stock', value: fmt(new Set(s.withStock.map(r => r.MATNR)).size) }, { label: 'Total valuated stock value (MBEW)', value: s.totalVal }], note: `Every MARD/MCHB/MARC record and MBEW valuation header (total value SALK3 per company-code currency, not converted). Special-stock counts from EM_GET_NUMBER_OF_ENTRIES. ECC date ${fd(c.now.date)}.` },
      { title: 'Stock by plant', columns: [['PLANT', 'Plant'], ['RECORDS', 'Stock records'], ['MATERIALS', 'Materials'], ['BLOCKED_QI', 'With blocked/QI stock'], ['VALUE', 'Value']], rows: byPlant, note: 'Live MARD valued with MBEW price; plant names T001W.' },
      { title: 'Stock records by value (highest first)', columns: STOCK_COLS, rows: detail.slice(0, 2000).map(clean), note: 'Live MARD with MAKT/T134T/T141T; value = total stock \u00d7 MBEW price.', pageSize: 25 }
    ],
    facts: { ecc_date: fd(c.now.date), status_summary: s.statusRows, total_value: s.totalVal, by_plant: byPlant.slice(0, 15), top_by_value: detail.slice(0, 12).map(clean) }
  };
}

function matToday(c: Ctx): Built {
  const today = c.now.date;
  const all = rd(c, 'CDHDR (material change headers \u2014 dates)', 'CDHDR', ['OBJECTID', 'CHANGENR', 'UDATE', 'UTIME', 'USERNAME', 'TCODE', 'CHANGE_IND'], `OBJECTCLAS = 'MATERIAL' AND UDATE >= ${quote(addDays(today, -400))}`);
  const m = mara(c);
  const created = [...m.values()].filter(r => r.ERSDA === today);
  const changed = [...m.values()].filter(r => r.LAEDA === today && r.ERSDA !== today);
  let ch = all.filter(r => r.UDATE === today);
  let day = today; let fallback = false;
  if (!created.length && !changed.length && !ch.length) {
    fallback = true;
    const lastMara = [...m.values()].reduce((x, r) => (valid(r.LAEDA) && r.LAEDA <= today && r.LAEDA > x ? r.LAEDA : valid(r.ERSDA) && r.ERSDA <= today && r.ERSDA > x ? r.ERSDA : x), '');
    day = [maxDate(all.filter(r => r.UDATE <= today), 'UDATE'), lastMara].sort().reverse()[0] || '';
    ch = all.filter(r => r.UDATE === day);
  }
  const cr = [...m.values()].filter(r => r.ERSDA === day); const chg = [...m.values()].filter(r => r.LAEDA === day && r.ERSDA !== day);
  // VALUE_NEW and VALUE_OLD (254 characters each) do not fit one RFC_READ_TABLE row together.
  const chNrs = ch.map(r => r.CHANGENR).slice(0, 300);
  const posNew = ch.length ? rdIn(c, 'CDPOS (changed fields, new values)', 'CDPOS', ['OBJECTID', 'CHANGENR', 'TABNAME', 'TABKEY', 'FNAME', 'CHNGIND', 'VALUE_NEW'], 'CHANGENR', chNrs, `OBJECTCLAS = 'MATERIAL'`) : [];
  const posOld = ch.length ? new Map(rdIn(c, 'CDPOS (changed fields, old values)', 'CDPOS', ['CHANGENR', 'TABNAME', 'TABKEY', 'FNAME', 'VALUE_OLD'], 'CHANGENR', chNrs, `OBJECTCLAS = 'MATERIAL'`).map(r => [`${r.CHANGENR}|${r.TABNAME}|${r.TABKEY}|${r.FNAME}`, r.VALUE_OLD])) : new Map<string, string>();
  const pos: Row[] = posNew.map(r => ({ ...r, VALUE_OLD: posOld.get(`${r.CHANGENR}|${r.TABNAME}|${r.TABKEY}|${r.FNAME}`) || '' }));
  matTexts(c, [...cr, ...chg].map(r => r.MATNR).concat(ch.map(r => r.OBJECTID)));
  const matRows = [...cr.map(r => ({ EVENT: 'Created', MATERIAL: r.MATNR, DESCRIPTION: desc(c, r.MATNR), TYPE: lab(mtartT(c), r.MTART), GROUP: r.MATKL, USER: r.ERNAM, DATE: fd(r.ERSDA), STATUS: mstat(c, r.MATNR) })), ...chg.map(r => ({ EVENT: 'Changed (MARA last change)', MATERIAL: r.MATNR, DESCRIPTION: desc(c, r.MATNR), TYPE: lab(mtartT(c), r.MTART), GROUP: r.MATKL, USER: r.AENAM, DATE: fd(r.LAEDA), STATUS: mstat(c, r.MATNR) }))];
  const chRows = ch.map(r => { const p = pos.filter(x => x.CHANGENR === r.CHANGENR && x.OBJECTID === r.OBJECTID); return { MATERIAL: r.OBJECTID, DESCRIPTION: desc(c, r.OBJECTID), DATE: `${fd(r.UDATE)} ${ft(r.UTIME)}`, USER: r.USERNAME, PROCESS: r.TCODE, KIND: r.CHANGE_IND === 'I' ? 'Insert' : r.CHANGE_IND === 'U' ? 'Update' : r.CHANGE_IND === 'D' ? 'Delete' : r.CHANGE_IND, FIELDS: p.slice(0, 6).map(x => `${x.TABNAME}-${x.FNAME}${x.VALUE_OLD || x.VALUE_NEW ? `: ${x.VALUE_OLD.trim()} \u2192 ${x.VALUE_NEW.trim()}` : ''}`).join('; '), CHANGE_NO: r.CHANGENR }; });
  const users = [...countBy([...chRows.map(r => r.USER), ...matRows.map(r => r.USER)], u => u || '(none)').entries()].sort((a, b) => b[1] - a[1]).map(([u, n]) => ({ USER: u, EVENTS: n }));
  const procs = [...countBy(chRows, r => r.PROCESS || '(none)').entries()].sort((a, b) => b[1] - a[1]).map(([p, n]) => ({ PROCESS: p, CHANGES: n }));
  const label = fallback ? `none created or changed today (${fd(today)}); the latest day with material master activity is ${fd(day)}` : `today, ${fd(today)}`;
  return {
    sections: [
      { title: `Material masters created or changed \u2014 ${label}`, columns: [['EVENT', 'Event'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['TYPE', 'Material type'], ['GROUP', 'Material group'], ['USER', 'User'], ['DATE', 'Date'], ['STATUS', 'Status']], rows: matRows, stats: [{ label: 'Created today', value: fmt(created.length) }, { label: 'Changed today', value: fmt(changed.length + all.filter(r => r.UDATE === today).length) }, { label: `Created on ${fd(day)}`, value: fmt(cr.length) }, { label: `Change documents on ${fd(day)}`, value: fmt(ch.length) }], note: `Live MARA (ERSDA/ERNAM created, LAEDA/AENAM last change) and CDHDR/CDPOS change documents of object class MATERIAL. ECC date ${fd(today)}.`, pageSize: 25 },
      { title: 'Change documents (who changed what, with which transaction)', columns: [['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['DATE', 'Date/time'], ['USER', 'User'], ['PROCESS', 'Transaction / process'], ['KIND', 'Change'], ['FIELDS', 'Fields changed (old \u2192 new)'], ['CHANGE_NO', 'Change number']], rows: chRows, note: 'Live CDHDR/CDPOS.', pageSize: 25 },
      { title: 'Responsible users', columns: [['USER', 'User'], ['EVENTS', 'Events']], rows: users, note: 'MARA ERNAM/AENAM and CDHDR USERNAME.' },
      { title: 'Responsible processes (transactions)', columns: [['PROCESS', 'Transaction'], ['CHANGES', 'Change documents']], rows: procs, note: 'CDHDR TCODE.' }
    ],
    facts: { ecc_date: fd(today), scope: label, created_today: created.length, changed_today: changed.length, records: matRows.slice(0, 20), change_documents: chRows.slice(0, 20), users: users.slice(0, 10), processes: procs.slice(0, 10) }
  };
}

function grOpenData(c: Ctx) {
  return cached(c, 'grOpen', () => {
    c.upd(AGENT, 'Reading open purchase order items, schedule lines and vendors (EKPO/EKKO/EKET/LFA1)...');
    const items = rd(c, 'EKPO (PO items: not deleted, not delivery-completed, GR expected)', 'EKPO', ['EBELN', 'EBELP', 'LOEKZ', 'MATNR', 'WERKS', 'LGORT', 'MENGE', 'MEINS', 'NETPR', 'PEINH', 'ELIKZ', 'WEPOS', 'INSMK', 'AEDAT', 'BUKRS', 'RETPO', 'PSTYP'], `LOEKZ = ' ' AND ELIKZ = ' ' AND WEPOS = 'X'`);
    const pos = [...new Set(items.map(i => i.EBELN))];
    // Thousands of POs: one full read is far faster than hundreds of 100-value IN-list calls.
    const big = pos.length > 300;
    const heads = new Map((big ? rd(c, 'EKKO (purchasing document headers)', 'EKKO', ['EBELN', 'BSTYP', 'BSART', 'LOEKZ', 'LIFNR', 'EKORG', 'BEDAT', 'FRGKE', 'FRGZU', 'WAERS', 'RESWK', 'ERNAM'], '') : rdIn(c, 'EKKO (PO headers)', 'EKKO', ['EBELN', 'BSTYP', 'BSART', 'LOEKZ', 'LIFNR', 'EKORG', 'BEDAT', 'FRGKE', 'FRGZU', 'WAERS', 'RESWK', 'ERNAM'], 'EBELN', pos)).map(r => [r.EBELN, r]));
    const sched = big ? rd(c, 'EKET (schedule lines)', 'EKET', ['EBELN', 'EBELP', 'ETENR', 'EINDT', 'MENGE', 'WEMNG'], '') : rdIn(c, 'EKET (schedule lines)', 'EKET', ['EBELN', 'EBELP', 'ETENR', 'EINDT', 'MENGE', 'WEMNG'], 'EBELN', pos);
    const schedBy = new Map<string, Row[]>(); for (const s of sched) { const k = `${s.EBELN}|${s.EBELP}`; if (!schedBy.has(k)) schedBy.set(k, []); schedBy.get(k)!.push(s); }
    const vend = new Map(rdIn(c, 'LFA1 (vendor blocks)', 'LFA1', ['LIFNR', 'NAME1', 'SPERR', 'SPERM', 'LOEVM'], 'LIFNR', [...new Set(items.map(i => heads.get(i.EBELN)?.LIFNR || ''))]).map(r => [r.LIFNR, r]));
    const ln = grbLines(c);
    const grBlocked = new Map<string, number>();
    for (const l of ln) if (l.EBELN && ['103', '104', '105', '106'].includes(l.BWART)) { const k = `${l.EBELN}|${l.EBELP}`; grBlocked.set(k, (grBlocked.get(k) || 0) + (['103', '106'].includes(l.BWART) ? 1 : -1) * n0(l.MENGE)); }
    const out = items.filter(i => heads.get(i.EBELN)?.BSTYP === 'F' && !heads.get(i.EBELN)?.LOEKZ).map(i => {
      const h = heads.get(i.EBELN)!; const sl = schedBy.get(`${i.EBELN}|${i.EBELP}`) || [];
      const ordered = sl.reduce((a, s) => a + n0(s.MENGE), 0) || n0(i.MENGE); const received = sl.reduce((a, s) => a + n0(s.WEMNG), 0);
      const open = ordered - received; const due = sl.filter(s => n0(s.MENGE) > n0(s.WEMNG)).map(s => s.EINDT).sort()[0] || '';
      const v = vend.get(h.LIFNR); const blockedQty = grBlocked.get(`${i.EBELN}|${i.EBELP}`) || 0;
      const f: string[] = []; let sev = 0;
      if (open <= 0) return null;
      if (received > 0) { f.push(`Incomplete: ${q3(received)} of ${q3(ordered)} received`); sev += 1; } else { f.push('Open: nothing received yet'); sev += 1; }
      if (valid(due) && due < c.now.date) { f.push(`Overdue: delivery date ${fd(due)} (${fmt(days(due, c.now.date))} days)`); sev += 2; }
      if (h.FRGKE && /block/i.test(frgT(c).get(h.FRGKE) || '')) { f.push(`Blocked: PO release status ${lab(frgT(c), h.FRGKE)}`); sev += 3; }
      if (v?.SPERR || v?.SPERM || v?.LOEVM) { f.push(`Blocked: vendor ${unpad(h.LIFNR)} ${[v.SPERR ? 'posting block' : '', v.SPERM ? 'purchasing block' : '', v.LOEVM ? 'deletion flag' : ''].filter(Boolean).join(', ')}`); sev += 3; }
      if (blockedQty > 0) { f.push(`In GR blocked stock: ${q3(blockedQty)} ${i.MEINS} (103 not yet released by 105)`); sev += 2; }
      if (mara(c).get(i.MATNR)?.LVORM || marc(c).get(`${i.MATNR}|${i.WERKS}`)?.LVORM) { f.push('Blocked: material flagged for deletion'); sev += 2; }
      const val = open * n0(i.NETPR) / (n0(i.PEINH) || 1);
      return { PO: `${i.EBELN}/${unpad(i.EBELP)}`, VENDOR: `${unpad(h.LIFNR)} ${v?.NAME1 || ''}`.trim(), MATERIAL: i.MATNR, PLANT: i.WERKS, ORDERED: q3(ordered), RECEIVED: q3(received), OPEN: `${q3(open)} ${i.MEINS}`, OPEN_VALUE: amt(val, h.WAERS), DUE: fd(due), PO_DATE: fd(h.BEDAT), TYPE: h.BSART, FINDINGS: f.join('; '), _sev: sev, _v: val, _cur: h.WAERS };
    }).filter(Boolean) as any[];
    return { items, out: out.sort((a, b) => b._sev - a._sev || b._v - a._v) };
  });
}

function grOpen(c: Ctx): Built {
  const d = grOpenData(c);
  const cat = countBy(d.out.flatMap(r => String(r.FINDINGS).split('; ').map(x => x.split(':')[0])), x => x);
  return {
    sections: [
      { title: 'Goods receipts that are open, incomplete, overdue or blocked (purchase order items awaiting GR)', columns: [['PO', 'PO item'], ['VENDOR', 'Vendor'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['ORDERED', 'Ordered'], ['RECEIVED', 'Received'], ['OPEN', 'Open quantity'], ['OPEN_VALUE', 'Open value'], ['DUE', 'Delivery date'], ['PO_DATE', 'PO date'], ['TYPE', 'PO type'], ['FINDINGS', 'Findings']], rows: d.out.map(clean), stats: [{ label: 'Open GR items', value: fmt(d.out.length) }, { label: 'Overdue', value: fmt(cat.get('Overdue') || 0) }, { label: 'Blocked', value: fmt(d.out.filter(r => /Blocked/.test(r.FINDINGS)).length) }, { label: 'Partially received', value: fmt(cat.get('Incomplete') || 0) }, { label: 'Open value', value: money(d.out.map(r => ({ v: r._v, cur: r._cur }))) }], note: `Every purchase-order item in live EKPO that expects a goods receipt (WEPOS), is not deleted and not delivery-completed, with schedule lines (EKET ordered vs received), release status (EKKO-FRGKE, T16FE texts), vendor blocks (LFA1) and GR blocked stock (MSEG 103 minus 104/105/106). An SAP goods receipt has no "failed" status: a GR is either posted or not posted. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'PO items']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ FINDING: k, COUNT: v })), note: 'Live EKPO/EKKO/EKET/LFA1/MSEG.' }
    ],
    facts: { ecc_date: fd(c.now.date), open_items: d.out.length, by_finding: Object.fromEntries(cat), failed_status_exists: false, top: d.out.slice(0, 15).map(clean) }
  };
}

function giTop(c: Ctx): Built {
  const gi = giLines(c);
  matTexts(c, gi.map(l => l.MATNR));
  const topV = detail(c, [...gi].sort((a, b) => n0(b.DMBTR) - n0(a.DMBTR)).slice(0, 20));
  const byValue = topV.map((l, i) => ({ RANK: i + 1, ...lineRow(c, l), DESCRIPTION: desc(c, l.MATNR) }));
  const byMat = new Map<string, { n: number; qty: number; vals: { v: number; cur: string }[]; last: string; u: string }>();
  for (const l of gi) { const k = `${l.MATNR}|${l.WERKS}`; const e = byMat.get(k) || { n: 0, qty: 0, vals: [], last: '', u: l.MEINS }; e.n++; e.qty += n0(l.MENGE); e.vals.push({ v: n0(l.DMBTR), cur: l.WAERS }); if (l.BUDAT > e.last) e.last = l.BUDAT; byMat.set(k, e); }
  const vol = [...byMat.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 20).map(([k, e], i) => { const [m, w] = k.split('|'); return { RANK: i + 1, MATERIAL: m, DESCRIPTION: desc(c, m), PLANT: w, ISSUES: e.n, QUANTITY: `${q3(e.qty)} ${e.u}`, VALUE: money(e.vals), LAST_ISSUE: fd(e.last) }; });
  const rv = revs(c);
  const flagged = gi.map(l => { const f: string[] = []; if (rv.by.has(lineKey(l))) f.push('reversed later'); if (rv.reversing.has(lineKey(l))) f.push('reversal posting'); if (!n0(l.DMBTR)) f.push('posted with zero value'); if (mara(c).get(l.MATNR)?.LVORM) f.push('material flagged for deletion'); if (l.INSMK) f.push(`issued from ${stockType(c, l.INSMK)} stock`); return { l, f }; }).filter(x => x.f.length).sort((a, b) => n0(b.l.DMBTR) - n0(a.l.DMBTR)).slice(0, 20);
  const flaggedFull = detail(c, flagged.map(x => x.l));
  const sev = flagged.map((x, i) => ({ RANK: i + 1, ...lineRow(c, flaggedFull[i]), FINDINGS: x.f.join('; ') }));
  const latest = maxDate(gi, 'BUDAT');
  return {
    sections: [
      { title: 'Top 20 goods issues by value', columns: [['RANK', 'Rank'], ...LINE_COLS.slice(0, 8), ['DESCRIPTION', 'Description'], ...LINE_COLS.slice(8)], rows: byValue, stats: [{ label: 'Goods issue lines (all)', value: fmt(gi.length) }, { label: 'Total GI value', value: money(gi.map(l => ({ v: n0(l.DMBTR), cur: l.WAERS }))) }, { label: 'Latest goods issue', value: fd(latest) }, { label: 'Days since latest GI', value: latest ? fmt(days(latest, c.now.date)) : '' }], note: `Every material document line in live MKPF/MSEG; ${GI_RULE}. Values in the company-code currency of the posting (not converted). ECC date ${fd(c.now.date)}.` },
      { title: 'Top 20 materials by goods-issue volume', columns: [['RANK', 'Rank'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['ISSUES', 'GI lines'], ['QUANTITY', 'Quantity'], ['VALUE', 'Value'], ['LAST_ISSUE', 'Last issue']], rows: vol, note: 'Live MSEG aggregated per material and plant.' },
      { title: 'Top 20 goods issues by severity (reversed, zero value, deleted material, issued from QI/blocked)', columns: [['RANK', 'Rank'], ...LINE_COLS, ['FINDINGS', 'Findings']], rows: sev, note: 'Live MSEG reversal links (SMBLN) and MARA deletion flags.' }
    ],
    facts: { gi_lines: gi.length, latest_gi: fd(latest), top_by_value: byValue.slice(0, 10), top_by_volume: vol.slice(0, 10), severity: sev.slice(0, 8) }
  };
}

/** Material document lines of the given headers only (MSEG by document number), joined with the header data. */
function linesOf(c: Ctx, heads: Row[]): Line[] {
  const h = new Map(heads.map(d => [docKey(d), d]));
  return rdIn(c, 'MSEG (lines of the selected material documents)', 'MSEG', MSEG_F, 'MBLNR', heads.map(d => d.MBLNR)).filter(l => h.has(docKey(l))).map(l => joinHead(l, h.get(docKey(l))));
}

function stockCompare(c: Ctx): Built {
  const hd = [...docs(c).values()].filter(d => valid(d.BUDAT));
  const thisW = weekStart(c.now.date), lastW = addDays(thisW, -7);
  const inW = (d: string, w: string) => d >= w && d <= addDays(w, 6);
  let cw = thisW, pw = lastW;
  let label = `this week (${fd(thisW)}\u2013${fd(c.now.date)}) vs last week (${fd(lastW)}\u2013${fd(addDays(lastW, 6))})`;
  if (!hd.some(d => inW(d.BUDAT, cw) || inW(d.BUDAT, pw))) {
    const latest = maxDate(hd.filter(d => d.BUDAT <= c.now.date), 'BUDAT'); cw = weekStart(latest);
    const earlier = hd.filter(d => d.BUDAT < cw).reduce((m, d) => d.BUDAT > m ? d.BUDAT : m, ''); pw = earlier ? weekStart(earlier) : addDays(cw, -7);
    label = `no material movements this week or last week; latest week with movements (${fd(cw)}) vs the previous week with movements (${fd(pw)})`;
  }
  const sel = linesOf(c, hd.filter(d => inW(d.BUDAT, cw) || inW(d.BUDAT, pw)));
  const cur = sel.filter(l => inW(l.BUDAT, cw)), prev = sel.filter(l => inW(l.BUDAT, pw));
  const net = (rows: Line[]) => { const m = new Map<string, { q: number; v: number; cur: string; u: string }>(); for (const l of rows) { const k = `${l.MATNR}|${l.WERKS}`; const sgn = l.SHKZG === 'S' ? 1 : -1; const e = m.get(k) || { q: 0, v: 0, cur: l.WAERS, u: l.MEINS }; e.q += sgn * n0(l.MENGE); e.v += sgn * n0(l.DMBTR); m.set(k, e); } return m; };
  const a = net(cur), b = net(prev);
  matTexts(c, [...cur, ...prev].map(l => l.MATNR));
  const ch = [...new Set([...a.keys(), ...b.keys()])].map(k => { const [m, w] = k.split('|'); const x = a.get(k), y = b.get(k); const dv = (x?.v || 0) - (y?.v || 0); return { MATERIAL: m, DESCRIPTION: desc(c, m), PLANT: plant(c, w), CURRENT_QTY: q3(x?.q || 0), PREVIOUS_QTY: q3(y?.q || 0), UNIT: x?.u || y?.u || '', CURRENT_VALUE: amt(x?.v || 0, x?.cur || y?.cur || ''), PREVIOUS_VALUE: amt(y?.v || 0, y?.cur || x?.cur || ''), CHANGE_VALUE: amt(dv, x?.cur || y?.cur || ''), _d: Math.abs(dv) || Math.abs((x?.q || 0) - (y?.q || 0)) }; }).sort((p, q) => q._d - p._d);
  const weekly = [...countBy(hd.filter(d => d.BUDAT <= c.now.date), d => weekStart(d.BUDAT)).entries()].sort().reverse().slice(0, 12).map(([w, n]) => ({ WEEK: fd(w), DOCUMENTS: n }));
  const s = stockSummary(c);
  return {
    sections: [
      { title: `Material stock change \u2014 ${label}`, columns: [['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['CURRENT_QTY', 'Net change current week'], ['PREVIOUS_QTY', 'Net change previous week'], ['UNIT', 'Unit'], ['CURRENT_VALUE', 'Value change current'], ['PREVIOUS_VALUE', 'Value change previous'], ['CHANGE_VALUE', 'Difference']], rows: ch.map(clean), stats: [{ label: 'Movements current week', value: fmt(cur.length) }, { label: 'Movements previous week', value: fmt(prev.length) }, { label: 'Stock value now (MBEW)', value: s.totalVal }], note: `ECC stores current stock (MARD) and period-end history (MARDH), not weekly snapshots. The weekly change is computed from every material document line of the two weeks (all MKPF headers by posting date, then their MSEG lines): receipts +, issues \u2212. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Material documents per week (latest weeks with movements)', columns: [['WEEK', 'Week starting'], ['DOCUMENTS', 'Documents']], rows: weekly, note: 'Live MKPF.' }
    ],
    facts: { comparison: label, current_lines: cur.length, previous_lines: prev.length, largest_changes: ch.slice(0, 12).map(clean), recent_weeks: weekly }
  };
}

function matMonth(c: Ctx): Built {
  const m = [...mara(c).values()];
  c.upd(AGENT, 'Reading all material change documents (CDHDR object class MATERIAL)...');
  // 140k+ change documents exceed the 64 MB RFC response in one call: read without the 90-character OBJECTID, split by date.
  const chg = [`UDATE < '20030101'`, `UDATE >= '20030101' AND UDATE < '20100101'`, `UDATE >= '20100101'`]
    .flatMap((w, i) => rd(c, `CDHDR (material change documents, part ${i + 1} of 3)`, 'CDHDR', ['UDATE', 'USERNAME', 'TCODE', 'CHANGE_IND'], `OBJECTCLAS = 'MATERIAL' AND ${w}`));
  const thisM = monthStart(c.now.date), lastM = monthStart(addDays(thisM, -1));
  const mOf = (d: string) => d.slice(0, 6);
  let m1 = thisM.slice(0, 6), m2 = lastM.slice(0, 6);
  let label = `this month (${ym(thisM)}) vs last month (${ym(lastM)})`;
  if (!m.some(r => [m1, m2].includes(mOf(r.ERSDA))) && !chg.some(r => [m1, m2].includes(mOf(r.UDATE)))) {
    const months = [...new Set([...m.map(r => mOf(r.ERSDA)), ...chg.map(r => mOf(r.UDATE))])].filter(x => x && x !== '000000' && x <= mOf(c.now.date)).sort().reverse();
    [m1, m2] = [months[0] || '', months[1] || ''];
    label = `no material master activity this month or last month; latest month with activity (${m1 ? ym(m1 + '01') : '-'}) vs the previous month with activity (${m2 ? ym(m2 + '01') : '-'})`;
  }
  const cr1 = m.filter(r => mOf(r.ERSDA) === m1), cr2 = m.filter(r => mOf(r.ERSDA) === m2);
  const ch1 = chg.filter(r => mOf(r.UDATE) === m1), ch2 = chg.filter(r => mOf(r.UDATE) === m2);
  const dims: [string, Row[], Row[], (r: Row) => string][] = [
    ['Created \u2014 material type', cr1, cr2, r => lab(mtartT(c), r.MTART)], ['Created \u2014 material group', cr1, cr2, r => r.MATKL || '(none)'], ['Created \u2014 by user', cr1, cr2, r => r.ERNAM || '(none)'],
    ['Changed \u2014 by user', ch1, ch2, r => r.USERNAME || '(none)'], ['Changed \u2014 by transaction', ch1, ch2, r => r.TCODE || '(none)'], ['Changed \u2014 change type', ch1, ch2, r => r.CHANGE_IND === 'I' ? 'Insert' : r.CHANGE_IND === 'U' ? 'Update' : r.CHANGE_IND || '(none)']
  ];
  const rows = dims.flatMap(([d, a, b, f]) => { const x = countBy(a, f), y = countBy(b, f); return [...new Set([...x.keys(), ...y.keys()])].map(k => ({ DIMENSION: d, VALUE: k, CURRENT: x.get(k) || 0, PREVIOUS: y.get(k) || 0, CHANGE: (x.get(k) || 0) - (y.get(k) || 0) })); });
  const monthly = [...countBy(m, r => mOf(r.ERSDA)).entries()].filter(([k]) => k !== '000000').sort().slice(-24).map(([k, n]) => ({ MONTH: ym(k + '01'), CREATED: n, CHANGE_DOCS: chg.filter(r => mOf(r.UDATE) === k).length }));
  matTexts(c, [...cr1, ...cr2].map(r => r.MATNR));
  return {
    sections: [
      { title: `Material masters \u2014 ${label}`, columns: [['DIMENSION', 'Dimension'], ['VALUE', 'Value'], ['CURRENT', 'Current'], ['PREVIOUS', 'Previous'], ['CHANGE', 'Change']], rows, stats: [{ label: 'Created current / previous', value: `${fmt(cr1.length)} / ${fmt(cr2.length)}` }, { label: 'Change documents current / previous', value: `${fmt(ch1.length)} / ${fmt(ch2.length)}` }, { label: 'All material masters', value: fmt(m.length) }, { label: 'All material change documents', value: fmt(chg.length) }], note: `Complete live MARA (${fmt(m.length)} materials, creation date ERSDA) and CDHDR object class MATERIAL (${fmt(chg.length)} change documents). ECC date ${fd(c.now.date)}.` },
      { title: 'Materials created in the compared months', columns: [['PERIOD', 'Period'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['TYPE', 'Material type'], ['GROUP', 'Material group'], ['USER', 'Created by'], ['DATE', 'Created on']], rows: [...cr1.map(r => ({ PERIOD: 'Current', r })), ...cr2.map(r => ({ PERIOD: 'Previous', r }))].map(({ PERIOD, r }) => ({ PERIOD, MATERIAL: r.MATNR, DESCRIPTION: desc(c, r.MATNR), TYPE: lab(mtartT(c), r.MTART), GROUP: r.MATKL, USER: r.ERNAM, DATE: fd(r.ERSDA) })), note: 'Live MARA/MAKT.', pageSize: 25 },
      { title: 'Material masters created and changed per month (latest 24 months with data)', columns: [['MONTH', 'Month'], ['CREATED', 'Created'], ['CHANGE_DOCS', 'Change documents']], rows: monthly, note: 'Live MARA/CDHDR.' }
    ],
    facts: { comparison: label, created_current: cr1.length, created_previous: cr2.length, changes_current: ch1.length, changes_previous: ch2.length, by_dimension: rows.filter(r => r.CHANGE).slice(0, 30), monthly: monthly.slice(-12) }
  };
}

function matdocObject(c: Ctx): Built {
  const n = nums(c.query);
  const mat = namedMaterial(c);
  let sel: Line[] = []; let reason = '';
  for (const x of n) {
    const d = x.padStart(10, '0');
    sel = msegWhere(c, `MSEG (material document ${d})`, `MBLNR = ${quote(d)}`);
    if (sel.length) { reason = `material document ${d} named in the question`; break; }
    sel = msegWhere(c, `MSEG (purchase order ${d})`, `EBELN = ${quote(d)}`);
    if (sel.length) { reason = `purchase order ${d} named in the question`; break; }
  }
  if (!sel.length && mat) { sel = msegWhere(c, `MSEG (material ${mat})`, `MATNR = ${quote(mat)}`).sort((a, b) => b.BUDAT.localeCompare(a.BUDAT)).slice(0, 200); reason = `material ${mat} named in the question (latest 200 lines)`; }
  if (!sel.length) {
    const recent = [...docs(c).values()].filter(d => valid(d.BUDAT) && d.BUDAT <= c.now.date).sort((a, b) => `${b.BUDAT}${b.CPUTM}`.localeCompare(`${a.BUDAT}${a.CPUTM}`)).slice(0, 30);
    const ls = linesOf(c, recent);
    const pick = recent.find(d => ls.filter(l => docKey(l) === docKey(d)).length >= 2) || recent[0];
    sel = pick ? ls.filter(l => docKey(l) === docKey(pick)) : [];
    reason = 'no object was named, so the most recent multi-line material document was selected';
  }
  const reversedBy = reversedByText(c, sel);
  matTexts(c, sel.map(l => l.MATNR));
  const rows = sel.map(l => ({ ...lineRow(c, l), DESCRIPTION: desc(c, l.MATNR), MOVEMENT_FOR: dom(c, 'MSEG', 'KZBEW').get(l.KZBEW) || '', CONSUMPTION: dom(c, 'MSEG', 'KZVBR').get(l.KZVBR) || '', RECEIPT_KIND: dom(c, 'MSEG', 'KZZUG').get(l.KZZUG) || '', REVERSED_BY: reversedBy.get(lineKey(l)) || '' }));
  const used = new Set(sel.map(l => `${l.BWART}|${l.INSMK}|${l.KZBEW}|${l.KZVBR}|${l.SHKZG}`));
  const expl = [...used].map(k => { const [b, i, z, v, s] = k.split('|'); const l = sel.find(x => `${x.BWART}|${x.INSMK}|${x.KZBEW}|${x.KZVBR}|${x.SHKZG}` === k)!; return { STATUS: mvt(c, l), MEANING: `${s === 'S' ? 'Adds quantity to' : 'Removes quantity from'} ${stockType(c, i).toLowerCase()} stock${z ? `; ${(dom(c, 'MSEG', 'KZBEW').get(z) || '').toLowerCase()}` : '; posted without a purchase/production order reference'}${v ? `; ${(dom(c, 'MSEG', 'KZVBR').get(v) || '').toLowerCase()} posting` : ''}${l.SMBLN ? '; this line cancels an earlier posting' : ''}.`, LINES: sel.filter(x => `${x.BWART}|${x.INSMK}|${x.KZBEW}|${x.KZVBR}|${x.SHKZG}` === k).length }; });
  return {
    sections: [
      { title: `Material documents \u2014 ${reason}`, columns: [...LINE_COLS, ['DESCRIPTION', 'Description'], ['MOVEMENT_FOR', 'Movement indicator'], ['CONSUMPTION', 'Consumption'], ['RECEIPT_KIND', 'Receipt type'], ['REVERSED_BY', 'Reversed by']], rows, stats: [{ label: 'Lines', value: fmt(rows.length) }, { label: 'Documents', value: fmt(new Set(sel.map(docKey)).size) }, { label: 'Reversed lines', value: fmt(rows.filter(r => r.REVERSED_BY).length) }], note: `Live MKPF/MSEG; movement type texts from T156T, stock type/indicator texts from DD07T. Name a material document, PO or material to select another object. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'What each status means (plain language)', columns: [['STATUS', 'Movement type / status'], ['MEANING', 'Meaning'], ['LINES', 'Lines']], rows: expl, note: 'Built from the ECC texts of each line\u2019s movement type, stock type, movement and consumption indicators.' }
    ],
    facts: { selection: reason, lines: rows.slice(0, 25), explanations: expl },
    style: 'explain'
  };
}

function trace(c: Ctx): Built {
  const mat = namedMaterial(c); const n = nums(c.query);
  const grIn = (ls: Line[]) => ls.filter(l => isGr(l) && l.SHKZG === 'S');
  let po = ''; let gr: Line[] = [];
  for (const x of n) { const p = x.padStart(10, '0'); const r = msegWhere(c, `MSEG (purchase order ${p})`, `EBELN = ${quote(p)}`); if (r.length) { po = p; gr = grIn(r); break; } }
  if (!po && mat) gr = grIn(msegWhere(c, `MSEG (material ${mat})`, `MATNR = ${quote(mat)}`));
  if (!po && !mat) gr = grIn(grLines(c));
  const withBatch = gr.filter(l => l.CHARG);
  const pickFrom = withBatch.length ? withBatch : gr;
  const picked = [...pickFrom].sort((a, b) => b.BUDAT.localeCompare(a.BUDAT))[0];
  const g = picked ? detail(c, [picked])[0] : undefined;
  const reason = po ? `purchase order ${po} named in the question` : mat ? `material ${mat} named in the question` : `no object was named, so the most recent goods receipt${withBatch.length ? ' with a batch' : ''} was selected`;
  if (!g) return { sections: [{ title: 'No goods receipt found for the object', columns: [['INFO', 'Info']], rows: [{ INFO: `No goods receipt line in MSEG matches (${reason}).` }], note: 'Live MSEG.' }], facts: { reason } };
  const chainGr = (g.EBELN ? msegWhere(c, `MSEG (goods receipts of PO item ${g.EBELN}/${unpad(g.EBELP)})`, `EBELN = ${quote(g.EBELN)} AND EBELP = ${quote(g.EBELP)}`) : msegWhere(c, `MSEG (material document ${g.MBLNR})`, `MBLNR = ${quote(g.MBLNR)} AND MJAHR = ${quote(g.MJAHR)}`)).filter(isGr);
  const chainKeys = new Set(chainGr.map(lineKey));
  const batchMoves = g.CHARG ? msegWhere(c, `MSEG (movements of batch ${g.CHARG})`, `MATNR = ${quote(g.MATNR)} AND CHARG = ${quote(g.CHARG)}`) : msegWhere(c, `MSEG (movements of ${g.MATNR} in ${g.WERKS})`, `MATNR = ${quote(g.MATNR)} AND WERKS = ${quote(g.WERKS)}`).sort((a, b) => b.BUDAT.localeCompare(a.BUDAT)).slice(0, 30);
  const head = g.EBELN ? rd(c, `EKKO (PO ${g.EBELN})`, 'EKKO', ['EBELN', 'BSART', 'LIFNR', 'BEDAT', 'ERNAM', 'FRGKE', 'WAERS'], `EBELN = ${quote(g.EBELN)}`)[0] : undefined;
  const item = g.EBELN ? rd(c, `EKPO (PO item ${g.EBELN}/${g.EBELP})`, 'EKPO', ['EBELN', 'EBELP', 'MATNR', 'MENGE', 'MEINS', 'NETPR', 'PEINH', 'ELIKZ', 'LOEKZ'], `EBELN = ${quote(g.EBELN)} AND EBELP = ${quote(g.EBELP)}`)[0] : undefined;
  const bm = g.CHARG ? mcha(c).filter(b => b.MATNR === g.MATNR && b.CHARG === g.CHARG) : [];
  const bs = g.CHARG ? mchb(c).filter(b => b.MATNR === g.MATNR && b.CHARG === g.CHARG) : [];
  const st = mard(c).filter(r => r.MATNR === g.MATNR && r.WERKS === g.WERKS);
  const v = mbew(c).filter(r => r.MATNR === g.MATNR && r.BWKEY === (plants(c).get(g.WERKS)?.BWKEY || g.WERKS) && !r.BWTAR)[0];
  matTexts(c, [g.MATNR]);
  const chain: Record<string, string | number>[] = [
    ...(head ? [{ STEP: '1. Purchase order', OBJECT: `${g.EBELN}/${unpad(g.EBELP)}`, DATE: fd(head.BEDAT), STATUS: `${head.FRGKE ? lab(frgT(c), head.FRGKE) : 'no release strategy'}${item?.ELIKZ ? '; delivery completed' : ''}${item?.LOEKZ ? '; item deleted/blocked' : ''}`, DETAIL: `Type ${head.BSART}, vendor ${unpad(head.LIFNR)}, ${item ? `${q3(n0(item.MENGE))} ${item.MEINS} at ${amt(n0(item.NETPR) / (n0(item.PEINH) || 1), head.WAERS)}` : ''}, created by ${head.ERNAM}` }] : []),
    ...chainGr.map(l => ({ STEP: '2. Goods receipt', OBJECT: `${l.MBLNR}/${l.MJAHR}/${unpad(l.ZEILE)}`, DATE: fd(l.BUDAT), STATUS: `${mvt(c, l)}; ${stockType(c, l.INSMK)}${l.SMBLN ? `; reverses ${l.SMBLN}` : ''}`, DETAIL: `${q3(n0(l.MENGE))} ${l.MEINS} into ${l.WERKS}/${l.LGORT}${l.CHARG ? ` batch ${l.CHARG}` : ''}, ${amt(n0(l.DMBTR), l.WAERS)}, by ${l.USNAM}` })),
    ...bm.map(b => ({ STEP: '3. Batch master', OBJECT: `${b.MATNR} / ${b.CHARG}`, DATE: fd(b.ERSDA), STATUS: `${b.ZUSTD ? 'restricted' : 'unrestricted'}${b.LVORM ? '; flagged for deletion' : ''}`, DETAIL: `Last GR ${fd(b.LWEDT)}, shelf-life expiry ${fd(b.VFDAT) || 'not set'}, vendor batch ${b.LICHA || '-'}, created by ${b.ERNAM}` })),
    ...bs.map(b => ({ STEP: '4. Batch stock now', OBJECT: `${b.WERKS}/${b.LGORT}/${b.CHARG}`, DATE: fd(b.ERSDA), STATUS: b.LVORM ? 'flagged for deletion' : 'active', DETAIL: `Unrestricted ${q3(n0(b.CLABS))}, QI ${q3(n0(b.CINSM))}, blocked ${q3(n0(b.CSPEM))}, returns ${q3(n0(b.CRETM))}, in transfer ${q3(n0(b.CUMLM))}` })),
    ...st.map(r => ({ STEP: '5. Material stock now (storage location)', OBJECT: `${r.WERKS}/${r.LGORT}`, DATE: `${r.LFGJA}/${r.LFMON}`, STATUS: r.LVORM ? 'flagged for deletion' : 'active', DETAIL: `Unrestricted ${q3(n0(r.LABST))}, QI ${q3(n0(r.INSME))}, blocked ${q3(n0(r.SPEME))}, returns ${q3(n0(r.RETME))}` })),
    ...(v ? [{ STEP: '6. Valuation', OBJECT: `${v.MATNR} / ${v.BWKEY}`, DATE: fd(v.LAEPR), STATUS: dom(c, 'MBEW', 'VPRSV').get(v.VPRSV) || v.VPRSV, DETAIL: `Total stock ${q3(n0(v.LBKUM))}, value ${amt(n0(v.SALK3), areaCur(c, v.BWKEY))}, valuation class ${lab(bklasT(c), v.BKLAS)}` }] : []),
    ...batchMoves.filter(l => !chainKeys.has(lineKey(l))).slice(0, 25).map(l => ({ STEP: '7. Later movements of the batch/material', OBJECT: `${l.MBLNR}/${l.MJAHR}/${unpad(l.ZEILE)}`, DATE: fd(l.BUDAT), STATUS: mvt(c, l), DETAIL: `${l.SHKZG === 'S' ? '+' : '\u2212'}${q3(n0(l.MENGE))} ${l.MEINS} ${l.WERKS}/${l.LGORT}, by ${l.USNAM}` }))
  ];
  return {
    sections: [{ title: `Trace \u2014 ${g.MATNR} ${desc(c, g.MATNR)}${g.CHARG ? ` batch ${g.CHARG}` : ''} across purchase order, goods receipt, batch and material stock`, columns: [['STEP', 'Step'], ['OBJECT', 'Object'], ['DATE', 'Date'], ['STATUS', 'Status'], ['DETAIL', 'Detail']], rows: chain, stats: [{ label: 'Selection', value: reason }, { label: 'Goods receipt lines', value: fmt(chainGr.length) }, { label: 'Batch stock records', value: fmt(bs.length) }, { label: 'Storage locations', value: fmt(st.length) }], note: `Live EKKO/EKPO, MKPF/MSEG, MCHA/MCHB, MARD, MBEW with ECC texts (T156T, T16FE, T025T, DD07T). ECC date ${fd(c.now.date)}.` }],
    facts: { selection: reason, chain },
    style: 'explain'
  };
}

const batchKeyM = (b: Row) => `${b.MATNR}|${b.CHARG}`;
function batchIssueRows(c: Ctx) {
  return cached(c, 'batchIssues', () => {
    const bs = mchb(c); const bm = mcha(c);
    const masters = new Map<string, Row>(); for (const b of bm) { masters.set(`${b.MATNR}|${b.WERKS}|${b.CHARG}`, b); if (!b.WERKS) masters.set(batchKeyM(b), b); }
    const qty = (b: Row) => ['CLABS', 'CINSM', 'CSPEM', 'CRETM', 'CUMLM', 'CEINM'].reduce((a, f) => a + n0(b[f]), 0);
    const out: Record<string, any>[] = [];
    for (const b of bs) {
      const m = masters.get(`${b.MATNR}|${b.WERKS}|${b.CHARG}`) || masters.get(batchKeyM(b));
      const f: string[] = []; let sev = 0; const t = qty(b);
      if (['CLABS', 'CINSM', 'CSPEM', 'CRETM', 'CUMLM', 'CEINM'].some(x => n0(b[x]) < 0)) { f.push('Unusual value: negative batch stock'); sev += 3; }
      if (!m) { f.push('Missing data: no batch master (MCHA)'); sev += 2; }
      if (m?.LVORM && t) { f.push('Inconsistent: batch master flagged for deletion but has stock'); sev += 2; }
      if (b.LVORM && t) { f.push('Inconsistent: batch stock record flagged for deletion but has stock'); sev += 2; }
      if (m && valid(m.VFDAT) && m.VFDAT < c.now.date && n0(b.CLABS) > 0) { f.push(`Inconsistent: expired ${fd(m.VFDAT)} but ${q3(n0(b.CLABS))} unrestricted`); sev += 3; }
      if (m?.ZUSTD && n0(b.CLABS) > 0) { f.push('Inconsistent: batch status restricted but unrestricted stock'); sev += 2; }
      const p = marc(c).get(`${b.MATNR}|${b.WERKS}`); const a = mara(c).get(b.MATNR);
      if (!batchManaged(c, b.MATNR, b.WERKS)) { f.push('Inconsistent: material not batch-managed in plant/client'); sev += 2; }
      if (m && t > 0 && !valid(m.LWEDT)) { f.push('Missing data: no last goods receipt date'); sev += 1; }
      if (a?.LVORM && t) { f.push('Inconsistent: material flagged for deletion but batch has stock'); sev += 1; }
      if (f.length) out.push({ MATERIAL: b.MATNR, PLANT: b.WERKS, SLOC: b.LGORT, BATCH: b.CHARG, UNRESTRICTED: q3(n0(b.CLABS)), QUALITY: q3(n0(b.CINSM)), BLOCKED: q3(n0(b.CSPEM)), RETURNS: q3(n0(b.CRETM)), CREATED: fd(b.ERSDA), EXPIRY: fd(m?.VFDAT || ''), LAST_GR: fd(m?.LWEDT || ''), FINDINGS: f.join('; '), _sev: sev });
    }
    const md = new Map<string, number>(); for (const b of bs) { const k = locKey(b.MATNR, b.WERKS, b.LGORT); md.set(k, (md.get(k) || 0) + n0(b.CLABS) + n0(b.CINSM) + n0(b.CSPEM)); }
    const mism: Record<string, any>[] = [];
    for (const r of mard(c)) { const k = locKey(r.MATNR, r.WERKS, r.LGORT); if (!md.has(k)) continue; const mt = n0(r.LABST) + n0(r.INSME) + n0(r.SPEME); if (Math.abs(mt - md.get(k)!) > 0.0005) mism.push({ MATERIAL: r.MATNR, PLANT: r.WERKS, SLOC: r.LGORT, BATCH: '(all batches)', UNRESTRICTED: q3(n0(r.LABST)), QUALITY: q3(n0(r.INSME)), BLOCKED: q3(n0(r.SPEME)), RETURNS: q3(n0(r.RETME)), CREATED: fd(r.ERSDA), EXPIRY: '', LAST_GR: '', FINDINGS: `Inconsistent: storage-location stock ${q3(mt)} \u2260 sum of batches ${q3(md.get(k)!)}`, _sev: 3 }); }
    return { bs, bm, out: [...out, ...mism].sort((a, b) => b._sev - a._sev) };
  });
}
const BATCH_COLS: [string, string][] = [['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['SLOC', 'Storage location'], ['BATCH', 'Batch'], ['UNRESTRICTED', 'Unrestricted'], ['QUALITY', 'Quality inspection'], ['BLOCKED', 'Blocked'], ['RETURNS', 'Returns'], ['CREATED', 'Created'], ['EXPIRY', 'Shelf-life expiry'], ['LAST_GR', 'Last GR'], ['FINDINGS', 'Findings']];

function batchIssues(c: Ctx): Built {
  const d = batchIssueRows(c);
  const cat = countBy(d.out.flatMap(r => String(r.FINDINGS).split('; ').map((x: string) => x.replace(/ \d[\d,.\-]*.*$/, '').replace(/expired .*/, 'expired but unrestricted'))), x => x);
  return {
    sections: [
      { title: 'Batch stock with unusual values, missing data or inconsistent statuses', columns: BATCH_COLS, rows: d.out.map(clean), stats: [{ label: 'Batch stock records (MCHB)', value: fmt(d.bs.length) }, { label: 'Batch masters (MCHA)', value: fmt(d.bm.length) }, { label: 'Records with findings', value: fmt(d.out.length) }], note: `Every MCHB record checked against MCHA (deletion flag, restricted status, shelf-life expiry, last GR), MARA/MARC batch management (XCHPF/XCHAR) and the storage-location totals in MARD. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Records']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ FINDING: k, COUNT: v })), note: 'Live MCHB/MCHA/MARA/MARC/MARD.' }
    ],
    facts: { batch_stock_records: d.bs.length, batch_masters: d.bm.length, flagged: d.out.length, by_finding: Object.fromEntries(cat), examples: d.out.slice(0, 12).map(clean) }
  };
}

function lastMoveMap(c: Ctx) {
  return cached(c, 'lastMove', () => { const any = new Map<string, string>(), gi = new Map<string, string>(); for (const l of moves(c)) { for (const k of [locKey(l.MATNR, l.WERKS, l.LGORT), locKey(l.MATNR, l.WERKS)]) { if (l.BUDAT > (any.get(k) || '')) any.set(k, l.BUDAT); if (isGi(l) && l.BUDAT > (gi.get(k) || '')) gi.set(k, l.BUDAT); } } return { any, gi }; });
}
function blockedData(c: Ctx) {
  return cached(c, 'blocked', () => {
    const lm = lastMoveMap(c);
    const rows: Record<string, any>[] = [];
    const add = (kind: string, m: string, w: string, l: string, ch: string, qty: number, extra: string) => {
      const v = valueOf(c, m, w, qty); const last = lm.any.get(locKey(m, w, l)) || ''; const age = last ? days(last, c.now.date) : 0;
      const st = mstat(c, m, w); const tech: string[] = [];
      if (st) tech.push(st);
      if (!marc(c).has(`${m}|${w}`)) tech.push('no plant data (MARC)');
      if (!priceMap(c).has(`${m}|${plants(c).get(w)?.BWKEY || w}`)) tech.push('no valuation (MBEW)');
      if (!last) tech.push('no material document explains the stock');
      rows.push({ KIND: kind, MATERIAL: m, DESCRIPTION: '', PLANT: plant(c, w), SLOC: l, BATCH: ch, QUANTITY: `${q3(qty)} ${mara(c).get(m)?.MEINS || ''}`, VALUE: v.cur ? amt(v.v, v.cur) : '', LAST_MOVEMENT: fd(last), AGE_DAYS: last ? age : '', BUSINESS: `${v.cur ? `${amt(v.v, v.cur)} not usable` : 'value unknown'}${last ? `; unchanged for ${fmt(age)} days` : ''}${extra ? `; ${extra}` : ''}`, TECHNICAL: tech.join('; '), _v: v.v, _a: age, _t: tech.length });
    };
    for (const r of mard(c)) { if (n0(r.SPEME) > 0) add('Blocked stock', r.MATNR, r.WERKS, r.LGORT, '', n0(r.SPEME), ''); if (n0(r.RETME) > 0) add('Blocked returns stock', r.MATNR, r.WERKS, r.LGORT, '', n0(r.RETME), ''); if (n0(r.INSME) > 0) add('Quality inspection stock', r.MATNR, r.WERKS, r.LGORT, '', n0(r.INSME), 'awaiting usage decision'); }
    for (const b of mchb(c)) { if (n0(b.CSPEM) > 0) add('Blocked batch stock', b.MATNR, b.WERKS, b.LGORT, b.CHARG, n0(b.CSPEM), ''); if (n0(b.CRETM) > 0) add('Blocked returns batch stock', b.MATNR, b.WERKS, b.LGORT, b.CHARG, n0(b.CRETM), ''); }
    const grb = new Map<string, { q: number; l: Row }>(); for (const l of grbLines(c)) if (l.EBELN) { const k = `${l.EBELN}|${l.EBELP}`; const e = grb.get(k) || { q: 0, l }; e.q += (['103', '106'].includes(l.BWART) ? 1 : -1) * n0(l.MENGE); grb.set(k, e); }
    for (const [k, e] of grb) if (e.q > 0.0005) add('GR blocked stock (not yet released, 103 without 105)', e.l.MATNR, e.l.WERKS, e.l.LGORT, e.l.CHARG, e.q, `PO ${k.replace('|', '/')}`);
    matTexts(c, rows.map(r => r.MATERIAL)); for (const r of rows) r.DESCRIPTION = desc(c, r.MATERIAL);
    const maxV = Math.max(1, ...rows.map(r => r._v)), maxA = Math.max(1, ...rows.map(r => r._a));
    for (const r of rows) { r.PRIORITY_SCORE = Math.round(60 * r._v / maxV + 25 * r._a / maxA + 5 * r._t); r.PRIORITY = r.PRIORITY_SCORE >= 50 ? 'High' : r.PRIORITY_SCORE >= 20 ? 'Medium' : 'Low'; }
    return rows.sort((a, b) => b.PRIORITY_SCORE - a.PRIORITY_SCORE);
  });
}
const BLOCKED_COLS: [string, string][] = [['PRIORITY', 'Priority'], ['PRIORITY_SCORE', 'Score'], ['KIND', 'Stock'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['SLOC', 'Storage location'], ['BATCH', 'Batch'], ['QUANTITY', 'Quantity'], ['VALUE', 'Value'], ['LAST_MOVEMENT', 'Last movement'], ['AGE_DAYS', 'Days unchanged'], ['BUSINESS', 'Business attention'], ['TECHNICAL', 'Technical attention']];

function blockedAttention(c: Ctx): Built {
  const rows = blockedData(c);
  const byKind = [...countBy(rows, r => r.KIND).entries()].map(([k, n]) => ({ KIND: k, RECORDS: n, VALUE: money(rows.filter(r => r.KIND === k).map(r => ({ v: r._v, cur: valueOf(c, r.MATERIAL, String(r.PLANT).split(' ')[0], 1).cur }))) }));
  return {
    sections: [
      { title: 'Blocked stock requiring immediate business or technical attention', columns: BLOCKED_COLS, rows: rows.map(clean), stats: [{ label: 'Records', value: fmt(rows.length) }, { label: 'High priority', value: fmt(rows.filter(r => r.PRIORITY === 'High').length) }, { label: 'With technical issues', value: fmt(rows.filter(r => r.TECHNICAL).length) }], note: `Live MARD (SPEME blocked, RETME returns, INSME quality inspection), MCHB (batch blocked/returns), GR blocked stock from MSEG (103 minus 104/105/106), last movement from MSEG/MKPF, material status from MARA/MARC/T141T, value from MBEW. Priority (stated rule): 60 \u00d7 value/highest + 25 \u00d7 days unchanged/longest + 5 per technical finding. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Blocked stock by kind', columns: [['KIND', 'Stock'], ['RECORDS', 'Records'], ['VALUE', 'Value']], rows: byKind, note: 'Live MARD/MCHB/MSEG.' }
    ],
    facts: { records: rows.length, by_kind: byKind, top: rows.slice(0, 15).map(clean) }
  };
}

const TR_BWART = [...Array.from({ length: 20 }, (_, i) => String(300 + i)), '351', '352', ...Array.from({ length: 8 }, (_, i) => String(641 + i))];
function transfers(c: Ctx) { return cached(c, 'transfers', () => msegWhere(c, 'MSEG (stock transfer lines)', `BWART IN ${inList(TR_BWART)} OR KZZUG = 'X'`).filter(isTransfer)); }
function transferRecurring(c: Ctx): Built {
  const all = transfers(c);
  const w = windowOrLatest(all, l => l.BUDAT, addDays(c.now.date, -89), c.now.date, 'the last 90 days', 'stock transfers');
  const t = w.rows;
  matTexts(c, t.map(l => l.MATNR));
  const rv = revs(c);
  const isRev = (l: Line) => rv.reversing.has(lineKey(l)) || rv.by.has(lineKey(l));
  const pat: [string, (l: Line) => string][] = [['Material', l => `${l.MATNR} ${desc(c, l.MATNR)}`.trim()], ['Route (from \u2192 to)', l => `${l.WERKS}/${l.LGORT} \u2192 ${l.UMWRK || l.WERKS}/${l.UMLGO || l.LGORT}`], ['Movement type', l => mvt(c, l)], ['User', l => l.USNAM || '(none)'], ['Stock type', l => stockType(c, l.INSMK)]];
  const rec = pat.flatMap(([p, f]) => [...countBy(t, f).entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => ({ PATTERN: p, VALUE: k, OCCURRENCES: n, REVERSED: t.filter(l => f(l) === k && isRev(l)).length })));
  const inTransit = [...marc(c).values()].filter(r => n0(r.UMLMC) || n0(r.TRAME));
  const umlme = mard(c).filter(r => n0(r.UMLME));
  const problems = [
    { PROBLEM: 'Transfers that were reversed or are reversals', COUNT: t.filter(isRev).length, DETAIL: 'MSEG-SMBLN reversal links' },
    { PROBLEM: 'Materials transferred repeatedly (\u2265 3 times)', COUNT: [...countBy(t, l => l.MATNR).values()].filter(n => n >= 3).length, DETAIL: 'Same material moved again and again' },
    { PROBLEM: 'Transfers of quality-inspection or blocked stock', COUNT: t.filter(l => l.INSMK).length, DETAIL: 'MSEG-INSMK' },
    { PROBLEM: 'Transfers posted with zero value', COUNT: t.filter(l => !n0(l.DMBTR) && l.UMWRK && l.UMWRK !== l.WERKS).length, DETAIL: 'Plant-to-plant without value' },
    { PROBLEM: 'Stock currently in transit between plants (two-step / STO)', COUNT: inTransit.length, DETAIL: 'MARC-UMLMC / TRAME' },
    { PROBLEM: 'Stock currently in transfer between storage locations', COUNT: umlme.length, DETAIL: 'MARD-UMLME' }
  ];
  return {
    sections: [
      { title: `Stock transfer problems \u2014 ${w.label}`, columns: [['PROBLEM', 'Problem'], ['COUNT', 'Count'], ['DETAIL', 'Detail']], rows: problems, stats: [{ label: 'Transfer lines in scope', value: fmt(t.length) }, { label: 'Transfer lines (all time)', value: fmt(all.length) }, { label: 'Latest transfer', value: fd(maxDate(all, 'BUDAT')) }], note: `Live MKPF/MSEG; ${TR_RULE}. In-transit stock from MARC/MARD. ECC date ${fd(c.now.date)}.` },
      { title: 'Recurring patterns (2 or more occurrences)', columns: [['PATTERN', 'Pattern'], ['VALUE', 'Value'], ['OCCURRENCES', 'Occurrences'], ['REVERSED', 'Reversed']], rows: rec, note: 'Live MSEG.' },
      { title: 'Transfer lines in scope', columns: LINE_COLS, rows: t.sort((a, b) => b.BUDAT.localeCompare(a.BUDAT)).map(l => lineRow(c, l)), note: 'Live MKPF/MSEG.', pageSize: 25 }
    ],
    facts: { scope: w.label, lines: t.length, problems, recurring: rec.slice(0, 15) }
  };
}

function transferEvidence(c: Ctx): Built {
  const all = transfers(c);
  const w = windowOrLatest(all, l => l.BUDAT, addDays(c.now.date, -89), c.now.date, 'the last 90 days', 'stock transfers');
  const reversedBy = reversedByText(c, w.rows);
  const hf = new Map(rdIn(c, 'MKPF (header data of the listed documents)', 'MKPF', MKPF_F, 'MBLNR', w.rows.map(l => l.MBLNR)).map(r => [docKey(r), r]));
  const rows = [...w.rows].sort((a, b) => b.BUDAT.localeCompare(a.BUDAT)).map(l => { const r = reversedBy.get(lineKey(l)); const d = hf.get(docKey(l)); return { ...lineRow(c, l), COMPANY: l.BUKRS, FROM: `${plant(c, l.WERKS)} / ${l.LGORT}`, TO: `${plant(c, l.UMWRK || l.WERKS)} / ${l.UMLGO || l.LGORT}`, ENTERED: `${fd(d?.CPUDT || '')} ${ft(d?.CPUTM || '')}`.trim(), DOC_TYPE: d?.BLART || '', HEADER_TEXT: d?.BKTXT || '', REFERENCE_DOC: d?.XBLNR || '', STATUS: r ? `Reversed by ${r}` : l.SMBLN ? 'Reversal posting' : 'Posted', SOURCE: `MSEG ${l.MBLNR}/${l.MJAHR}/${l.ZEILE}` }; });
  const stoPos = [...new Set(w.rows.map(l => l.EBELN).filter(Boolean))];
  const sto = rdIn(c, 'EKKO (stock transport orders referenced)', 'EKKO', ['EBELN', 'BSART', 'RESWK', 'LIFNR', 'BEDAT', 'ERNAM'], 'EBELN', stoPos).map(r => ({ PO: r.EBELN, TYPE: r.BSART, SUPPLYING_PLANT: plant(c, r.RESWK), CREATED: fd(r.BEDAT), BY: r.ERNAM }));
  const status = [...countBy(rows, r => String(r.STATUS).replace(/ by .*/, '')).entries()].map(([k, n]) => ({ STATUS: k, LINES: n }));
  return {
    sections: [
      { title: `Stock transfers \u2014 underlying ECC documents and source evidence (${w.label})`, columns: [['DOCUMENT', 'Material document'], ['ITEM', 'Item'], ['POSTED', 'Posting date'], ['ENTERED', 'Entered'], ['USER', 'User'], ['TCODE', 'Transaction'], ['MOVEMENT', 'Movement type'], ['MATERIAL', 'Material'], ['BATCH', 'Batch'], ['QUANTITY', 'Quantity'], ['VALUE', 'Value'], ['COMPANY', 'Company code'], ['FROM', 'From plant / sloc'], ['TO', 'To plant / sloc'], ['STOCK_TYPE', 'Stock type'], ['STATUS', 'Status'], ['DOC_TYPE', 'Doc type'], ['REFERENCE_DOC', 'Reference'], ['HEADER_TEXT', 'Header text'], ['SOURCE', 'Source record']], rows, stats: [{ label: 'Transfer lines', value: fmt(rows.length) }, { label: 'Documents', value: fmt(new Set(w.rows.map(docKey)).size) }, { label: 'Stock transport orders', value: fmt(sto.length) }], note: `Live MKPF/MSEG (${TR_RULE}), reversal links MSEG-SMBLN, STO headers EKKO, plant names T001W. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Transfer lines by status', columns: [['STATUS', 'Status'], ['LINES', 'Lines']], rows: status, note: 'Live MSEG.' },
      { title: 'Stock transport orders referenced', columns: [['PO', 'Purchase order'], ['TYPE', 'Order type'], ['SUPPLYING_PLANT', 'Supplying plant'], ['CREATED', 'Created'], ['BY', 'Created by']], rows: sto, note: 'Live EKKO.' }
    ],
    facts: { scope: w.label, records: rows.slice(0, 25), status, stock_transport_orders: sto }
  };
}

function valuation(c: Ctx, errorMode: boolean): Built {
  if (errorMode) c.soft = true;
  const f = parseFilters(c);
  const v = mbew(c);
  const pl = plants(c); const bwOfPlant = (w: string) => pl.get(w)?.BWKEY || w;
  const ccAreas = f.bukrs ? new Set([...areaCc(c).entries()].filter(([, b]) => b === f.bukrs).map(([a]) => a)) : null;
  const ok = (r: Row) => (!f.werks || r.BWKEY === bwOfPlant(f.werks)) && (!ccAreas || ccAreas.has(r.BWKEY)) && (!f.matnr || r.MATNR === f.matnr) && (!f.bklas || r.BKLAS === f.bklas);
  const sel = v.filter(ok);
  const inRange = f.range ? sel.filter(r => valid(r.LAEPR) && r.LAEPR >= f.range!.from && r.LAEPR <= f.range!.to) : sel;
  const hist = f.range ? rd(c, `MBEWH (valuation history ${f.range.from.slice(0, 6)}\u2013${f.range.to.slice(0, 6)})`, 'MBEWH', ['MATNR', 'BWKEY', 'BWTAR', 'LFGJA', 'LFMON', 'LBKUM', 'SALK3', 'VPRSV', 'VERPR', 'STPRS', 'PEINH', 'BKLAS'], `LFGJA >= ${quote(f.range.from.slice(0, 4))} AND LFGJA <= ${quote(f.range.to.slice(0, 4))}`).filter(r => ok(r) && `${r.LFGJA}${r.LFMON}` >= f.range!.from.slice(0, 6) && `${r.LFGJA}${r.LFMON}` <= f.range!.to.slice(0, 6)) : [];
  matTexts(c, inRange.slice(0, 2000).map(r => r.MATNR));
  const vr = (r: Row) => ({ MATERIAL: r.MATNR, DESCRIPTION: desc(c, r.MATNR), VAL_AREA: r.BWKEY, COMPANY: areaCc(c).get(r.BWKEY) || '', VAL_TYPE: r.BWTAR, PRICE_CONTROL: lab(dom(c, 'MBEW', 'VPRSV'), r.VPRSV), PRICE: amt(r.VPRSV === 'V' ? n0(r.VERPR) : n0(r.STPRS), areaCur(c, r.BWKEY)), PER: n0(r.PEINH) || 1, STOCK: q3(n0(r.LBKUM)), VALUE: amt(n0(r.SALK3), areaCur(c, r.BWKEY)), CLASS: lab(bklasT(c), r.BKLAS), PERIOD: `${r.LFGJA}/${r.LFMON}`, LAST_PRICE_CHANGE: fd(r.LAEPR || ''), FUTURE_PRICE: n0(r.ZKPRS) ? `${amt(n0(r.ZKPRS), areaCur(c, r.BWKEY))} from ${fd(r.ZKDAT)}` : '', DELETION: r.LVORM ? 'flagged' : '' });
  const byCc = [...countBy(inRange, r => `${areaCc(c).get(r.BWKEY) || '?'}|${r.BWKEY}`).entries()].map(([k, n]) => { const [cc, a] = k.split('|'); const g = inRange.filter(r => r.BWKEY === a); return { COMPANY: cc, VAL_AREA: a, RECORDS: n, WITH_STOCK: g.filter(r => n0(r.LBKUM)).length, VALUE: amt(g.reduce((s, r) => s + n0(r.SALK3), 0), areaCur(c, a)) }; }).sort((a, b) => b.RECORDS - a.RECORDS);
  const byClass = [...countBy(inRange, r => r.BKLAS || '(none)').entries()].map(([k, n]) => ({ CLASS: lab(bklasT(c), k), RECORDS: n, VALUE: money(inRange.filter(r => (r.BKLAS || '(none)') === k).map(r => ({ v: n0(r.SALK3), cur: areaCur(c, r.BWKEY) }))) })).sort((a, b) => b.RECORDS - a.RECORDS);
  const filters = [f.range ? `last price change ${fd(f.range.from)}\u2013${fd(f.range.to)}` : '', f.werks ? `plant ${f.werks} (valuation area ${bwOfPlant(f.werks)})` : '', f.bukrs ? `company code ${f.bukrs}` : '', f.matnr ? `material ${f.matnr}` : '', f.bklas ? `valuation class ${f.bklas}` : ''].filter(Boolean).join(', ') || 'no filter given \u2014 all valuation records';
  const sections: Section[] = [];
  if (errorMode) sections.push({ title: 'Retrieval status of every ECC source used for valuation data', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Each read executed just now (read-only). An ERROR row quotes the exact SAP exception and text; no data is filled in for a failed source.' });
  sections.push(
    { title: `Valuation data \u2014 ${filters}`, columns: [['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['VAL_AREA', 'Valuation area'], ['COMPANY', 'Company code'], ['VAL_TYPE', 'Valuation type'], ['PRICE_CONTROL', 'Price control'], ['PRICE', 'Price'], ['PER', 'Per'], ['STOCK', 'Total stock'], ['VALUE', 'Total value'], ['CLASS', 'Valuation class'], ['PERIOD', 'Current period'], ['LAST_PRICE_CHANGE', 'Last price change'], ['FUTURE_PRICE', 'Future price'], ['DELETION', 'Deletion flag']], rows: inRange.sort((a, b) => n0(b.SALK3) - n0(a.SALK3)).slice(0, 2000).map(vr), stats: [{ label: 'Matching valuation records', value: fmt(inRange.length) }, { label: 'With stock', value: fmt(inRange.filter(r => n0(r.LBKUM)).length) }, { label: 'Total value', value: money(inRange.map(r => ({ v: n0(r.SALK3), cur: areaCur(c, r.BWKEY) }))) }, { label: 'Filters', value: filters }], note: `Live MBEW (${fmt(v.length)} records) with T001K/T001 (company code, currency), T025T (valuation class) and DD07T (price control). Supported filters: date range on the last price change (YYYY-MM-DD to YYYY-MM-DD; also reads MBEWH period history), plant, company code, material, valuation class. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
    { title: 'Valuation by company code and valuation area', columns: [['COMPANY', 'Company code'], ['VAL_AREA', 'Valuation area'], ['RECORDS', 'Records'], ['WITH_STOCK', 'With stock'], ['VALUE', 'Value']], rows: byCc, note: 'Live MBEW/T001K.' },
    { title: 'Valuation by valuation class', columns: [['CLASS', 'Valuation class'], ['RECORDS', 'Records'], ['VALUE', 'Value']], rows: byClass, note: 'Live MBEW/T025T.' }
  );
  if (hist.length) sections.push({ title: 'Period history in the date range (MBEWH)', columns: [['MATERIAL', 'Material'], ['VAL_AREA', 'Valuation area'], ['PERIOD', 'Period'], ['STOCK', 'Stock'], ['VALUE', 'Value'], ['PRICE', 'Price']], rows: hist.slice(0, 2000).map(r => ({ MATERIAL: r.MATNR, VAL_AREA: r.BWKEY, PERIOD: `${r.LFGJA}/${r.LFMON}`, STOCK: q3(n0(r.LBKUM)), VALUE: amt(n0(r.SALK3), areaCur(c, r.BWKEY)), PRICE: amt(r.VPRSV === 'V' ? n0(r.VERPR) : n0(r.STPRS), areaCur(c, r.BWKEY)) })), note: 'Live MBEWH.', pageSize: 25 });
  if (!errorMode) sections.push({ title: 'ECC sources read', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Read-only.' });
  return { sections, facts: { filters, retrieval: c.reads, records: inRange.length, by_company: byCc.slice(0, 10), by_class: byClass.slice(0, 10), top: inRange.slice(0, 10).map(vr), history_rows: hist.length }, style: (errorMode ? 'retrieval' : 'facts') as any };
}

function slowData(c: Ctx) {
  return cached(c, 'slow', () => {
    const lm = lastMoveMap(c);
    const agg = new Map<string, { m: string; w: string; qty: number }>();
    for (const r of mard(c)) { const q = n0(r.LABST) + n0(r.INSME) + n0(r.SPEME) + n0(r.RETME) + n0(r.EINME); if (q <= 0) continue; const k = `${r.MATNR}|${r.WERKS}`; const e = agg.get(k) || { m: r.MATNR, w: r.WERKS, qty: 0 }; e.qty += q; agg.set(k, e); }
    const rows = [...agg.values()].map(e => {
      const lastAny = lm.any.get(locKey(e.m, e.w)) || ''; const lastGi = lm.gi.get(locKey(e.m, e.w)) || '';
      const ref = lastGi || lastAny; const age = ref ? days(ref, c.now.date) : -1;
      const v = valueOf(c, e.m, e.w, e.qty);
      return { MATERIAL: e.m, DESCRIPTION: '', PLANT: plant(c, e.w), STOCK: `${q3(e.qty)} ${mara(c).get(e.m)?.MEINS || ''}`, VALUE: v.cur ? amt(v.v, v.cur) : '', LAST_ISSUE: fd(lastGi) || 'never', LAST_MOVEMENT: fd(lastAny) || 'never', DAYS_WITHOUT_ISSUE: age >= 0 ? age : 'no movement on record', STATUS: mstat(c, e.m, e.w), _v: v.v, _a: age < 0 ? 99999 : age, _cur: v.cur };
    }).filter(r => r._a > 180);
    matTexts(c, rows.map(r => r.MATERIAL)); for (const r of rows) r.DESCRIPTION = desc(c, r.MATERIAL);
    const maxV = Math.max(1, ...rows.map(r => r._v)), maxA = Math.max(1, ...rows.map(r => Math.min(r._a, 20000)));
    for (const r of rows as any[]) { r.RISK_SCORE = Math.round(70 * r._v / maxV + 30 * Math.min(r._a, 20000) / maxA); r.RISK = r.RISK_SCORE >= 50 ? 'High' : r.RISK_SCORE >= 25 ? 'Medium' : 'Low'; }
    return (rows as any[]).sort((a, b) => b.RISK_SCORE - a.RISK_SCORE);
  });
}
function slowRisk(c: Ctx, recommend: boolean): Built {
  const rows = slowData(c);
  return {
    sections: [
      { title: 'Slow-moving inventory ranked by operational and financial risk', columns: [['RISK', 'Risk'], ['RISK_SCORE', 'Score'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['STOCK', 'Stock on hand'], ['VALUE', 'Value'], ['LAST_ISSUE', 'Last goods issue'], ['LAST_MOVEMENT', 'Last movement'], ['DAYS_WITHOUT_ISSUE', 'Days without issue'], ['STATUS', 'Master status']], rows: rows.map(clean), stats: [{ label: 'Slow-moving material/plant combinations', value: fmt(rows.length) }, { label: 'High risk', value: fmt(rows.filter(r => r.RISK === 'High').length) }, { label: 'Value tied up', value: money(rows.map(r => ({ v: r._v, cur: r._cur }))) }, { label: 'Latest goods issue in ECC', value: fd(maxDate(moves(c).filter(isGi), 'BUDAT')) }], note: `Stock on hand from MARD (all stock types) per material and plant, last goods issue and last movement from every MSEG/MKPF line, value from MBEW. Slow-moving (stated rule): no goods issue (else no movement) for more than 180 days before the ECC date ${fd(c.now.date)}. Risk score: 70 \u00d7 value/highest + 30 \u00d7 days/longest.`, pageSize: 25 }
    ],
    facts: { count: rows.length, high: rows.filter(r => r.RISK === 'High').length, value: money(rows.map(r => ({ v: r._v, cur: r._cur }))), top: rows.slice(0, 15).map(clean) },
    style: recommend ? 'recommend' : 'facts'
  };
}

function stockExplain(c: Ctx): Built {
  const mat = namedMaterial(c); const f = parseFilters(c);
  const cand = mard(c).filter(r => mat ? r.MATNR === mat && (!f.werks || r.WERKS === f.werks) : true).map(r => { const st = mstat(c, r.MATNR, r.WERKS); const sc = (n0(r.SPEME) > 0 ? 3 : 0) + (n0(r.RETME) > 0 ? 3 : 0) + (n0(r.INSME) > 0 ? 2 : 0) + (n0(r.UMLME) > 0 ? 2 : 0) + (['LABST', 'INSME', 'SPEME'].some(x => n0(r[x]) < 0) ? 4 : 0) + (st ? 2 : 0) + (r.LVORM ? 1 : 0); const tot = n0(r.LABST) + n0(r.INSME) + n0(r.SPEME) + n0(r.RETME); return { r, sc, v: Math.abs(valueOf(c, r.MATNR, r.WERKS, tot).v) }; }).filter(x => mat || x.sc).sort((a, b) => b.sc - a.sc || b.v - a.v);
  const s = cand[0]?.r;
  const reason = mat ? `material ${mat} named in the question` : 'no object was named, so the stock record with the most severe findings (negative, blocked, returns, QI, in transfer, master status) and the highest value was selected';
  if (!s) return { sections: [{ title: 'No delayed, blocked or incomplete stock found', columns: [['INFO', 'Info']], rows: [{ INFO: mat ? `Material ${mat} has no storage-location stock record.` : 'No stock record has blocked, QI, returns, in-transfer or negative stock.' }], note: 'Live MARD.' }], facts: { reason } };
  const a = mara(c).get(s.MATNR); const p = marc(c).get(`${s.MATNR}|${s.WERKS}`);
  const moves = msegWhere(c, `MSEG (movements of ${s.MATNR} in ${s.WERKS})`, `MATNR = ${quote(s.MATNR)} AND WERKS = ${quote(s.WERKS)}`).filter(l => l.LGORT === s.LGORT || l.UMLGO === s.LGORT).sort((x, y) => `${y.BUDAT}${y.ZEILE}`.localeCompare(`${x.BUDAT}${x.ZEILE}`));
  const qiLots = n0(s.INSME) > 0 ? rd(c, `QALS (inspection lots ${s.MATNR}/${s.WERKS})`, 'QALS', ['PRUEFLOS', 'ART', 'HERKUNFT', 'ENSTEHDAT', 'MATNR', 'WERK'], `MATNR = ${quote(s.MATNR)} AND WERK = ${quote(s.WERKS)}`) : [];
  const ud = qiLots.length ? rdIn(c, 'QAVE (usage decisions)', 'QAVE', ['PRUEFLOS', 'VCODE', 'VDATUM', 'VNAME'], 'PRUEFLOS', qiLots.map(q => q.PRUEFLOS)) : [];
  const openPo = grOpenData(c).out.filter(r => r.MATERIAL === s.MATNR && r.PLANT === s.WERKS);
  matTexts(c, [s.MATNR]);
  const ev: { FINDING: string; EVIDENCE: string }[] = [];
  if (n0(s.SPEME) > 0) { const lb = moves.find(l => l.INSMK === 'S' || l.INSMK === '3' || ['344', '350', '349', '343'].includes(l.BWART)); ev.push({ FINDING: 'Blocked stock', EVIDENCE: `${q3(n0(s.SPEME))} ${a?.MEINS} blocked${lb ? `; last posting into/out of blocked: ${lb.MBLNR}/${lb.MJAHR} ${mvt(c, lb)} on ${fd(lb.BUDAT)} by ${lb.USNAM}` : '; no material document in MSEG explains the blocked quantity'}` }); }
  if (n0(s.RETME) > 0) ev.push({ FINDING: 'Blocked returns stock', EVIDENCE: `${q3(n0(s.RETME))} ${a?.MEINS} customer returns awaiting a decision` });
  if (n0(s.INSME) > 0) { const open = qiLots.filter(q => !ud.some(u => u.PRUEFLOS === q.PRUEFLOS)); ev.push({ FINDING: 'Quality inspection stock (incomplete)', EVIDENCE: `${q3(n0(s.INSME))} ${a?.MEINS} in QI; ${qiLots.length} inspection lots for this material/plant, ${open.length} without usage decision${open[0] ? ` (e.g. lot ${open[0].PRUEFLOS} from ${fd(open[0].ENSTEHDAT)})` : ''}` }); }
  if (n0(s.UMLME) > 0) ev.push({ FINDING: 'Stock in transfer (delayed)', EVIDENCE: `${q3(n0(s.UMLME))} ${a?.MEINS} removed from the issuing storage location but not yet received (two-step transfer)` });
  for (const x of ['LABST', 'INSME', 'SPEME']) if (n0(s[x]) < 0) ev.push({ FINDING: 'Negative stock (failed)', EVIDENCE: `${x} = ${q3(n0(s[x]))}: more was issued than recorded as received` });
  const st = mstat(c, s.MATNR, s.WERKS); if (st) ev.push({ FINDING: 'Material master status', EVIDENCE: st });
  if (s.LVORM) ev.push({ FINDING: 'Storage location view flagged for deletion', EVIDENCE: 'MARD-LVORM' });
  if (openPo.length) ev.push({ FINDING: 'Open goods receipts for the material', EVIDENCE: openPo.slice(0, 3).map(r => `${r.PO} open ${r.OPEN} (${r.FINDINGS})`).join('; ') });
  ev.push({ FINDING: 'Last movement', EVIDENCE: moves[0] ? `${moves[0].MBLNR}/${moves[0].MJAHR} ${mvt(c, moves[0])} on ${fd(moves[0].BUDAT)} (${fmt(days(moves[0].BUDAT, c.now.date))} days ago)` : 'no material document for this storage location' });
  return {
    sections: [
      { title: `Why stock of ${s.MATNR} ${desc(c, s.MATNR)} in ${s.WERKS}/${s.LGORT} is delayed, blocked, failed or incomplete`, columns: [['FINDING', 'Finding'], ['EVIDENCE', 'Live ECC evidence']], rows: ev, stats: [{ label: 'Selection', value: reason }, { label: 'Material type', value: lab(mtartT(c), a?.MTART || '') }, { label: 'Batch-managed', value: batchManaged(c, s.MATNR, s.WERKS) ? 'Yes' : 'No' }], note: `Live MARD, MARA/MARC (T141T status texts), MSEG/MKPF, QALS/QAVE, EKPO/EKET. ECC date ${fd(c.now.date)}.` },
      { title: 'Stock record', columns: STOCK_COLS, rows: [clean(stockRow(c, s))], note: 'Live MARD.' },
      { title: 'Material documents for this storage location (latest first)', columns: LINE_COLS, rows: moves.slice(0, 50).map(l => lineRow(c, l)), note: 'Live MSEG/MKPF.', pageSize: 25 }
    ],
    facts: { selection: reason, stock: clean(stockRow(c, s)), findings: ev, inspection_lots: qiLots.length, usage_decisions: ud.length, latest_movements: moves.slice(0, 8).map(l => lineRow(c, l)) },
    style: 'explain'
  };
}

function matBlockedLinks(c: Ctx): Built {
  const out: Record<string, string | number>[] = [];
  const add = (f: string, m: string, w: string, l: string, d: string) => out.push({ FINDING: f, MATERIAL: m, DESCRIPTION: '', PLANT: w, SLOC: l, DETAIL: d });
  const blockedLocs = mard(c).filter(r => n0(r.SPEME) > 0 || n0(r.RETME) > 0);
  const blockedBatches = mchb(c).filter(b => n0(b.CSPEM) > 0 || n0(b.CRETM) > 0);
  const lm = lastMoveMap(c);
  for (const r of [...blockedLocs, ...blockedBatches.map(b => ({ ...b, SPEME: b.CSPEM, RETME: b.CRETM }) as Row)]) {
    const a = mara(c).get(r.MATNR); const p = marc(c).get(`${r.MATNR}|${r.WERKS}`); const q = `${q3(n0(r.SPEME) + n0(r.RETME))} blocked${r.CHARG ? ` (batch ${r.CHARG})` : ''}`;
    if (!a) add('Missing link: blocked stock without material master (MARA)', r.MATNR, r.WERKS, r.LGORT, q);
    if (a && !p) add('Missing link: blocked stock without plant view (MARC)', r.MATNR, r.WERKS, r.LGORT, q);
    if (!priceMap(c).has(`${r.MATNR}|${plants(c).get(r.WERKS)?.BWKEY || r.WERKS}`)) add('Missing link: blocked stock without valuation (MBEW)', r.MATNR, r.WERKS, r.LGORT, q);
    if (a?.LVORM || p?.LVORM || r.LVORM) add('Mismatch: blocked stock on a material flagged for deletion', r.MATNR, r.WERKS, r.LGORT, `${q}; ${mstat(c, r.MATNR, r.WERKS) || 'storage location flagged'}`);
    if (!lm.any.get(locKey(r.MATNR, r.WERKS, r.LGORT))) add('Missing link: no material document explains the blocked stock', r.MATNR, r.WERKS, r.LGORT, q);
    if (r.CHARG && !batchManaged(c, r.MATNR, r.WERKS)) add('Mismatch: batch blocked stock on a material that is not batch-managed', r.MATNR, r.WERKS, r.LGORT, q);
  }
  const blockedStatus = (code: string) => !!code && /block|obsolete|not allowed/i.test(mstaT(c).get(code) || '');
  for (const r of mard(c)) {
    const a = mara(c).get(r.MATNR); const p = marc(c).get(`${r.MATNR}|${r.WERKS}`);
    if (n0(r.LABST) > 0 && (blockedStatus(a?.MSTAE || '') || blockedStatus(p?.MMSTA || ''))) add('Mismatch: material status blocked/obsolete but stock is unrestricted (not moved to blocked stock)', r.MATNR, r.WERKS, r.LGORT, `${q3(n0(r.LABST))} unrestricted; ${mstat(c, r.MATNR, r.WERKS)}`);
  }
  matTexts(c, out.map(r => String(r.MATERIAL))); for (const r of out) r.DESCRIPTION = desc(c, String(r.MATERIAL));
  const cat = countBy(out, r => String(r.FINDING));
  return {
    sections: [
      { title: 'Material masters \u2194 blocked stock: mismatches and missing links', columns: [['FINDING', 'Finding'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['SLOC', 'Storage location'], ['DETAIL', 'Detail']], rows: out, stats: [{ label: 'Blocked stock records (MARD)', value: fmt(blockedLocs.length) }, { label: 'Blocked batch records (MCHB)', value: fmt(blockedBatches.length) }, { label: 'Findings', value: fmt(out.length) }], note: `Every blocked/returns stock record (MARD-SPEME/RETME, MCHB-CSPEM/CRETM) linked to MARA, MARC, MBEW and MSEG; plus unrestricted stock on materials whose status text (T141T) says blocked/obsolete. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Records']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ FINDING: k, COUNT: v })), note: 'Live MARD/MCHB/MARA/MARC/MBEW/MSEG.' }
    ],
    facts: { blocked_records: blockedLocs.length + blockedBatches.length, findings: out.length, by_finding: Object.fromEntries(cat), examples: out.slice(0, 15) }
  };
}

function grCount(c: Ctx): Built {
  const gr = grLines(c); const ln = c.cache.get('grRaw') as Line[];
  const counts = rowCounts(['MSEG', 'MKPF']);
  const f = parseFilters(c); const year = (c.query.match(/\b(19|20)\d{2}\b/) || [''])[0];
  const match = gr.filter(l => (!f.werks || l.WERKS === f.werks) && (!year || l.BUDAT.startsWith(year)));
  const rec = match.filter(l => l.SHKZG === 'S'), rev = match.filter(l => l.SHKZG === 'H');
  const filters = [f.werks ? `plant ${f.werks}` : '', year ? `posted in ${year}` : ''].filter(Boolean).join(', ') || 'all goods receipts';
  const byMvt = [...countBy(match, l => mvtCode(c, l.BWART)).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ GROUP: 'Movement type', VALUE: k, LINES: n, DOCUMENTS: new Set(match.filter(l => mvtCode(c, l.BWART) === k).map(docKey)).size }));
  const byYear = [...countBy(match, l => l.BUDAT.slice(0, 4)).entries()].sort().map(([k, n]) => ({ GROUP: 'Posting year', VALUE: k, LINES: n, DOCUMENTS: new Set(match.filter(l => l.BUDAT.startsWith(k)).map(docKey)).size }));
  const byPlant = [...countBy(match, l => l.WERKS).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ GROUP: 'Plant', VALUE: plant(c, k), LINES: n, DOCUMENTS: new Set(match.filter(l => l.WERKS === k).map(docKey)).size }));
  const first = detail(c, [...match].sort((a, b) => `${b.BUDAT}${b.MBLNR}`.localeCompare(`${a.BUDAT}${a.MBLNR}`)).slice(0, 100));
  return {
    sections: [
      { title: `Complete count of matching goods receipts \u2014 ${filters}`, columns: [['GROUP', 'Breakdown'], ['VALUE', 'Value'], ['LINES', 'GR lines'], ['DOCUMENTS', 'Material documents']], rows: [...byMvt, ...byYear, ...byPlant], stats: [{ label: 'Matching GR lines', value: fmt(match.length) }, { label: 'Material documents', value: fmt(new Set(match.map(docKey)).size) }, { label: 'Receipts / reversals', value: `${fmt(rec.length)} / ${fmt(rev.length)}` }, { label: 'MSEG table total', value: fmt(counts.get('MSEG') || 0) }, { label: 'MSEG rows read (receipt movement types)', value: fmt(ln.length) }, { label: 'Rows listed below', value: `${fmt(first.length)} of ${fmt(match.length)}` }], note: `The count runs over every MSEG row with a receipt movement type (1xx/5xx) read from ECC (${fmt(ln.length)} of ${fmt(counts.get('MSEG') || 0)} MSEG rows); only the list below is limited to the first 100. Rule: ${GR_RULE}. ECC date ${fd(c.now.date)}.` },
      { title: `First 100 of ${fmt(match.length)} matching goods receipt lines (newest first)`, columns: LINE_COLS, rows: first.map(l => lineRow(c, l)), note: 'Live MKPF/MSEG.', pageSize: 25 }
    ],
    facts: { filters, matching_lines: match.length, documents: new Set(match.map(docKey)).size, receipts: rec.length, reversals: rev.length, table_total: counts.get('MSEG') || 0, rows_read: ln.length, by_movement_type: byMvt.slice(0, 12), by_year: byYear }
  };
}

function matdocTrend(c: Ctx): Built {
  const h = [...docs(c).values()].filter(d => valid(d.BUDAT));
  const months = (from: string) => { const out: string[] = []; let m = from; for (let k = 0; k < 12; k++) { out.push(m.slice(0, 6)); m = monthStart(addDays(m, 32)); } return out; };
  let win = months(monthStart(addDays(monthStart(c.now.date), -330)));
  let inWin = h.filter(d => win.includes(d.BUDAT.slice(0, 6)));
  let label = `last 12 months (${ym(win[0] + '01')} to ${ym(win[11] + '01')})`;
  if (!inWin.length) { const latest = maxDate(h, 'BUDAT'); win = months(monthStart(addDays(monthStart(latest), -330))); inWin = h.filter(d => win.includes(d.BUDAT.slice(0, 6))); label = `no material documents in the last 12 months; the latest 12 months with documents (${ym(win[0] + '01')} to ${ym(win[11] + '01')})`; }
  const ln = linesOf(c, inWin);
  const cat = (l: Line) => isGr(l) ? 'Goods receipts' : isGi(l) ? 'Goods issues' : isTransfer(l) ? 'Stock transfers' : 'Other movements';
  const series = win.map(m => { const d = inWin.filter(x => x.BUDAT.startsWith(m)); const l = ln.filter(x => x.BUDAT.startsWith(m)); return { MONTH: ym(m + '01'), DOCUMENTS: d.length, LINES: l.length, GR: l.filter(x => cat(x) === 'Goods receipts').length, GI: l.filter(x => cat(x) === 'Goods issues').length, TRANSFERS: l.filter(x => cat(x) === 'Stock transfers').length, OTHER: l.filter(x => cat(x) === 'Other movements').length }; });
  const avg = series.reduce((a, s) => a + s.DOCUMENTS, 0) / 12;
  const flags = series.flatMap((s, i) => [...(avg >= 1 && s.DOCUMENTS >= 2 * avg && s.DOCUMENTS >= 5 ? [{ MONTH: s.MONTH, DOCUMENTS: s.DOCUMENTS, AVERAGE: Math.round(avg * 10) / 10, SIGNAL: `Spike (${Math.round(s.DOCUMENTS / avg * 10) / 10}\u00d7 average)` }] : []), ...(i > 0 && series[i - 1].DOCUMENTS >= 10 && s.DOCUMENTS <= series[i - 1].DOCUMENTS * 0.3 ? [{ MONTH: s.MONTH, DOCUMENTS: s.DOCUMENTS, AVERAGE: Math.round(avg * 10) / 10, SIGNAL: `Decline (\u2212${Math.round((1 - s.DOCUMENTS / series[i - 1].DOCUMENTS) * 100)}% vs ${series[i - 1].DOCUMENTS})` }] : [])]);
  const byMvt = [...countBy(ln, l => mvtCode(c, l.BWART)).entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => ({ MOVEMENT: k, LINES: n }));
  return {
    sections: [
      { title: `Material document trend \u2014 ${label}`, columns: [['MONTH', 'Month'], ['DOCUMENTS', 'Documents'], ['LINES', 'Lines'], ['GR', 'Goods receipts'], ['GI', 'Goods issues'], ['TRANSFERS', 'Stock transfers'], ['OTHER', 'Other']], rows: series, stats: [{ label: 'Documents in window', value: fmt(inWin.length) }, { label: 'All material documents', value: fmt(h.length) }, { label: 'Signals', value: fmt(flags.length) }], note: `Complete live MKPF (posting date) and MSEG. Spike = month \u2265 2\u00d7 the 12-month average (and \u2265 5); decline = month \u2264 30% of the previous month (previous \u2265 10). ${GR_RULE}; ${GI_RULE}; ${TR_RULE}. ECC date ${fd(c.now.date)}.` },
      { title: 'Significant spikes and declines', columns: [['MONTH', 'Month'], ['DOCUMENTS', 'Documents'], ['AVERAGE', '12-month average'], ['SIGNAL', 'Signal']], rows: flags, note: 'Rules stated above.' },
      { title: 'Movement types in the window', columns: [['MOVEMENT', 'Movement type'], ['LINES', 'Lines']], rows: byMvt, note: 'T156T texts.' }
    ],
    facts: { window: label, monthly: series, signals: flags, movement_types: byMvt.slice(0, 8) },
    dashboard: { type: 'live_kpi_dashboard', toolName: 'eccMmLive', agentName: AGENT, data: { title: `Material document trend \u2014 ${c.sys}`, subtitle: label, tiles: [{ label: 'Documents', value: fmt(inWin.length) }, { label: 'Lines', value: fmt(ln.length) }, { label: 'Signals', value: fmt(flags.length) }], trend: { title: 'Material documents per month', amountLabel: 'Documents', points: series.map(s => ({ period: s.MONTH, amount: s.DOCUMENTS, count: s.DOCUMENTS })) }, top: { title: 'Top movement types', valueLabel: 'Lines', items: byMvt.slice(0, 10).map(x => ({ name: x.MOVEMENT, value: x.LINES })) }, insights: flags.slice(0, 5).map(f => `${f.MONTH}: ${f.SIGNAL}`), note: 'Live MKPF/MSEG.', meta: { scope: 'SAP ECC Materials Management', totalRecords: inWin.length, recordLabel: 'material documents', filters: [label], sourceSystem: c.sys, dataTimestamp: new Date().toISOString() } } }
  };
}

function batchExceptions(c: Ctx): Built {
  const out: Record<string, string | number>[] = [];
  const add = (e: string, m: string, w: string, l: string, ch: string, d: string) => out.push({ EXCEPTION: e, MATERIAL: m, PLANT: w, SLOC: l, BATCH: ch, DETAIL: d });
  const bs = mchb(c); const bm = mcha(c);
  const batchLoc = new Set(bs.map(b => locKey(b.MATNR, b.WERKS, b.LGORT)));
  const isBatch = (m: string, w: string) => batchManaged(c, m, w);
  for (const b of bs) if (!isBatch(b.MATNR, b.WERKS)) add('Batch stock for a material that is not batch-managed (MARA/MARC-XCHPF, MARC-XCHAR)', b.MATNR, b.WERKS, b.LGORT, b.CHARG, `Unrestricted ${q3(n0(b.CLABS))}`);
  for (const r of mard(c)) { const t = n0(r.LABST) + n0(r.INSME) + n0(r.SPEME); if (t > 0 && isBatch(r.MATNR, r.WERKS) && !batchLoc.has(locKey(r.MATNR, r.WERKS, r.LGORT))) add('Batch-managed material with storage-location stock but no batch stock', r.MATNR, r.WERKS, r.LGORT, '', `MARD total ${q3(t)}`); }
  const shelf = new Set([...mara(c).values()].filter(a => n0(a.MHDHB) > 0).map(a => a.MATNR));
  for (const b of bm) if (shelf.has(b.MATNR) && !valid(b.VFDAT)) add('Shelf-life material (MARA-MHDHB) but batch has no expiry date', b.MATNR, b.WERKS, '', b.CHARG, `Total shelf life ${mara(c).get(b.MATNR)?.MHDHB} days`);
  for (const l of moves(c)) {
    const bt = isBatch(l.MATNR, l.WERKS);
    if (bt && !l.CHARG && l.SHKZG === 'H' && isGi(l)) add('Goods issue of a batch-managed material posted without a batch', l.MATNR, l.WERKS, l.LGORT, '', `${l.MBLNR}/${l.MJAHR} ${mvt(c, l)} on ${fd(l.BUDAT)}`);
    if (!bt && l.CHARG && mara(c).has(l.MATNR)) add('Movement with a batch for a material that is not batch-managed', l.MATNR, l.WERKS, l.LGORT, l.CHARG, `${l.MBLNR}/${l.MJAHR} ${mvt(c, l)} on ${fd(l.BUDAT)}`);
  }
  for (const b of bm) { if (b.ZUSTD && bs.some(x => x.MATNR === b.MATNR && x.CHARG === b.CHARG && n0(x.CLABS) > 0)) add('Restricted batch (MCHA-ZUSTD) held as unrestricted stock', b.MATNR, b.WERKS, '', b.CHARG, 'Batch status does not match stock type'); }
  const cat = countBy(out, r => String(r.EXCEPTION));
  return {
    sections: [
      { title: 'Batch stock exceptions against the expected process and configuration', columns: [['EXCEPTION', 'Exception'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['SLOC', 'Storage location'], ['BATCH', 'Batch'], ['DETAIL', 'Detail']], rows: out, stats: [{ label: 'Batch stock records', value: fmt(bs.length) }, { label: 'Batch masters', value: fmt(bm.length) }, { label: 'Exceptions', value: fmt(out.length) }], note: `Live MCHB/MCHA/MARD/MSEG checked against batch-management configuration (MARA/MARC-XCHPF, MARC-XCHAR), shelf-life settings (MARA-MHDHB) and batch status (MCHA-ZUSTD). ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Exceptions by type', columns: [['EXCEPTION', 'Exception'], ['COUNT', 'Records']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ EXCEPTION: k, COUNT: v })), note: 'Live MCHB/MCHA/MARA/MARC/MARD/MSEG.' }
    ],
    facts: { exceptions: out.length, by_type: Object.fromEntries(cat), examples: out.slice(0, 15) }
  };
}

function matQuality(c: Ctx): Built {
  const m = [...mara(c).values()];
  matTexts(c, m.map(r => r.MATNR));
  const plantViews = new Set([...marc(c).keys()].map(k => k.split('|')[0]));
  const stockMats = new Set(mard(c).filter(r => n0(r.LABST) + n0(r.INSME) + n0(r.SPEME) > 0).map(r => r.MATNR));
  const groups = new Map<string, Row[]>(); for (const r of m) { const d = desc(c, r.MATNR).trim().toUpperCase(); if (!d) continue; const k = `${d}|${r.MTART}|${r.MEINS}`; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(r); }
  const out: Record<string, string | number>[] = [];
  for (const r of m) {
    const f: string[] = [];
    const g = groups.get(`${desc(c, r.MATNR).trim().toUpperCase()}|${r.MTART}|${r.MEINS}`);
    if (g && g.length > 1 && g.length <= 5) f.push(`Possible duplicate: same description, type and unit as ${g.filter(x => x !== r).map(x => x.MATNR).join(', ')}`);
    if (!desc(c, r.MATNR).trim()) f.push('Data quality: no description in logon language');
    if (!r.MATKL) f.push('Data quality: no material group');
    if (!r.MEINS) f.push('Data quality: no base unit');
    if (n0(r.NTGEW) > n0(r.BRGEW) && n0(r.BRGEW) > 0) f.push(`Anomaly: net weight ${r.NTGEW} > gross weight ${r.BRGEW}`);
    if ((n0(r.BRGEW) || n0(r.NTGEW)) && !r.GEWEI) f.push('Data quality: weight without weight unit');
    if (!plantViews.has(r.MATNR)) f.push('Data quality: no plant data (MARC)');
    if (r.LVORM && stockMats.has(r.MATNR)) f.push('Anomaly: flagged for deletion but has stock');
    if (valid(r.LAEDA) && valid(r.ERSDA) && r.LAEDA < r.ERSDA) f.push('Anomaly: last change before creation');
    if (f.length) out.push({ MATERIAL: r.MATNR, DESCRIPTION: desc(c, r.MATNR), TYPE: lab(mtartT(c), r.MTART), GROUP: r.MATKL, UNIT: r.MEINS, CREATED: `${fd(r.ERSDA)} ${r.ERNAM}`, CHANGED: `${fd(r.LAEDA)} ${r.AENAM}`.trim(), STATUS: mstat(c, r.MATNR), FINDINGS: f.join('; ') });
  }
  const cat = countBy(out.flatMap(r => String(r.FINDINGS).split('; ').map(x => x.replace(/: .*$/, (y: string) => y.startsWith(': same') ? ': same description, type and unit' : y.replace(/\d[\d.,]*/g, 'N')))), x => x);
  out.sort((a, b) => (/duplicate/.test(String(b.FINDINGS)) ? 1 : 0) - (/duplicate/.test(String(a.FINDINGS)) ? 1 : 0));
  return {
    sections: [
      { title: 'Material masters: duplicates, anomalies and data-quality issues (supporting ECC records)', columns: [['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['TYPE', 'Material type'], ['GROUP', 'Material group'], ['UNIT', 'Base unit'], ['CREATED', 'Created'], ['CHANGED', 'Last changed'], ['STATUS', 'Status'], ['FINDINGS', 'Findings']], rows: out, stats: [{ label: 'Material masters checked', value: fmt(m.length) }, { label: 'Flagged', value: fmt(out.length) }, { label: 'Possible duplicates', value: fmt(out.filter(r => /duplicate/.test(String(r.FINDINGS))).length) }], note: `Every material in live MARA with MAKT, MARC and MARD. Duplicate rule (stated): identical description (logon language), material type and base unit, groups of 2\u20135 (larger groups are generic placeholder texts). ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Materials']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ FINDING: k, COUNT: v })), note: 'Live MARA/MAKT/MARC/MARD.' }
    ],
    facts: { checked: m.length, flagged: out.length, by_finding: Object.fromEntries(cat), duplicates: out.filter(r => /duplicate/.test(String(r.FINDINGS))).slice(0, 10), other_examples: out.filter(r => !/duplicate/.test(String(r.FINDINGS))).slice(0, 8) }
  };
}

async function kpis(c: Ctx, report: boolean): Promise<Built> {
  const s = stockSummary(c); const gi = giLines(c); const gr = grLines(c);
  const blocked = blockedData(c); const slow = slowData(c); const open = grOpenData(c).out;
  const counts = rowCounts(['MARA', 'MARD', 'MSEG', 'MKPF', 'MBEW', 'MCHB']);
  const giVal = money(gi.map(l => ({ v: n0(l.DMBTR), cur: l.WAERS })));
  const latestGi = maxDate(gi, 'BUDAT');
  const k = [
    { AREA: 'Material stock', KPI: 'Stock records with stock', VALUE: `${fmt(s.withStock.length)} of ${fmt(s.rows.length)}`, BASIS: `Every MARD row (table total ${fmt(counts.get('MARD') || 0)})` },
    { AREA: 'Material stock', KPI: 'Total valuated stock value', VALUE: s.totalVal, BASIS: `MBEW-SALK3 (${fmt(s.val.length)} valuation headers)` },
    { AREA: 'Material stock', KPI: 'Materials with stock', VALUE: fmt(new Set(s.withStock.map(r => r.MATNR)).size), BASIS: 'MARD' },
    { AREA: 'Material stock', KPI: 'Negative stock records', VALUE: fmt(s.neg.length), BASIS: 'MARD' },
    { AREA: 'Goods issues', KPI: 'Goods issue lines', VALUE: fmt(gi.length), BASIS: `Every MSEG row (table total ${fmt(counts.get('MSEG') || 0)}); ${GI_RULE}` },
    { AREA: 'Goods issues', KPI: 'Goods issue value', VALUE: giVal, BASIS: 'MSEG-DMBTR per currency' },
    { AREA: 'Goods issues', KPI: 'Latest goods issue', VALUE: `${fd(latestGi)} (${latestGi ? fmt(days(latestGi, c.now.date)) : '?'} days ago)`, BASIS: 'MKPF-BUDAT' },
    { AREA: 'Goods receipts', KPI: 'GR lines / open PO items awaiting GR', VALUE: `${fmt(gr.length)} / ${fmt(open.length)}`, BASIS: 'MSEG; EKPO/EKET' },
    { AREA: 'Blocked stock', KPI: 'Blocked, returns, QI and GR-blocked records', VALUE: fmt(blocked.length), BASIS: 'MARD/MCHB/MSEG' },
    { AREA: 'Blocked stock', KPI: 'Blocked stock value', VALUE: money(blocked.map(r => ({ v: r._v, cur: valueOf(c, r.MATERIAL, String(r.PLANT).split(' ')[0], 1).cur }))), BASIS: 'MBEW price' },
    { AREA: 'Blocked stock', KPI: 'High-priority blocked records', VALUE: fmt(blocked.filter(r => r.PRIORITY === 'High').length), BASIS: 'Rule-based priority' },
    { AREA: 'Slow-moving', KPI: 'Material/plant combinations without issue > 180 days', VALUE: fmt(slow.length), BASIS: 'MARD + MSEG' },
    { AREA: 'Slow-moving', KPI: 'Value tied up in slow-moving stock', VALUE: money(slow.map(r => ({ v: r._v, cur: r._cur }))), BASIS: 'MBEW price' },
    { AREA: 'Slow-moving', KPI: 'High-risk slow-moving items', VALUE: fmt(slow.filter(r => r.RISK === 'High').length), BASIS: 'Rule-based risk' }
  ];
  const byYear = [...countBy([...docs(c).values()], d => d.BUDAT.slice(0, 4)).entries()].filter(([y]) => y !== '0000').sort();
  const sections: Section[] = [
    { title: 'Materials Management KPIs from all matching ECC records', columns: [['AREA', 'Area'], ['KPI', 'KPI'], ['VALUE', 'Value'], ['BASIS', 'Calculated from']], rows: k, note: `Every KPI is counted over the complete live dataset named in "Calculated from" (no sampling). ECC date ${fd(c.now.date)}.` },
    { title: 'Material documents per year', columns: [['YEAR', 'Year'], ['DOCUMENTS', 'Documents']], rows: byYear.map(([y, n]) => ({ YEAR: y, DOCUMENTS: n })), note: 'Every MKPF row.' }
  ];
  const facts: Record<string, unknown> = { kpis: k, documents_per_year: byYear.slice(-10) };
  const exceptions: Record<string, string>[] = [];
  if (report) {
    c.upd(AGENT, 'Adding exceptions with drill-down references...');
    exceptions.push(
      ...blocked.filter(r => r.PRIORITY === 'High').slice(0, 8).map(r => ({ AREA: 'Blocked stock', EXCEPTION: `${r.KIND}: ${r.MATERIAL} ${r.QUANTITY} in ${String(r.PLANT).split(' ')[0]}/${r.SLOC}, ${r.VALUE}`, REFERENCE: `MMBE ${r.MATERIAL}`, DATE: r.LAST_MOVEMENT })),
      ...slow.slice(0, 8).map(r => ({ AREA: 'Slow-moving', EXCEPTION: `${r.MATERIAL} ${r.STOCK}, ${r.VALUE}, no issue for ${r.DAYS_WITHOUT_ISSUE} days`, REFERENCE: `MB5B / MMBE ${r.MATERIAL}`, DATE: r.LAST_MOVEMENT })),
      ...open.filter(r => /Blocked|Overdue/.test(r.FINDINGS)).slice(0, 6).map(r => ({ AREA: 'Open goods receipt', EXCEPTION: `PO ${r.PO}: ${r.OPEN} open \u2014 ${r.FINDINGS}`, REFERENCE: `ME23N ${String(r.PO).split('/')[0]}`, DATE: r.DUE })),
      ...s.neg.slice(0, 5).map(r => ({ AREA: 'Negative stock', EXCEPTION: `${r.MATNR} ${r.WERKS}/${r.LGORT}: unrestricted ${q3(n0(r.LABST))}`, REFERENCE: `MMBE ${r.MATNR}`, DATE: '' }))
    );
    sections.push({ title: 'Exceptions with drill-down references', columns: [['AREA', 'Area'], ['EXCEPTION', 'Exception'], ['REFERENCE', 'Drill-down (T-code object)'], ['DATE', 'Date']], rows: exceptions, note: 'Live MARD/MCHB/MSEG/EKPO.', pageSize: 25 });
    facts.exceptions = exceptions.slice(0, 25);
  }
  const dashboard = {
    type: 'live_kpi_dashboard', toolName: 'eccMmLive', agentName: AGENT,
    data: {
      title: report ? `Executive Materials Management Report \u2014 ${c.sys}` : `Materials Management KPIs \u2014 ${c.sys}`,
      subtitle: `Live ECC data, all records, ECC date ${fd(c.now.date)}`,
      tiles: k.slice(0, 8).map(x => ({ label: `${x.AREA}: ${x.KPI}`, value: x.VALUE })),
      trend: { title: 'Material documents per year', amountLabel: 'Documents', points: byYear.map(([y, n]) => ({ period: y, amount: n, count: n })) },
      top: { title: 'Blocked stock by kind', valueLabel: 'Records', items: [...countBy(blocked, r => r.KIND).entries()].map(([name, value]) => ({ name, value })) },
      share: { title: 'Stock status', valueLabel: 'Records', slices: s.statusRows.filter(r => r.RECORDS && r.SHARE).map(r => ({ name: r.STATUS, value: r.RECORDS })) },
      insights: k.slice(0, 6).map(x => `${x.AREA} \u2014 ${x.KPI}: ${x.VALUE}`),
      note: 'All values counted from live ECC tables; nothing sampled or estimated.',
      meta: { scope: 'SAP ECC Materials Management', totalRecords: s.rows.length + (counts.get('MSEG') || 0), recordLabel: 'stock records and material document lines', filters: ['All records'], dateRange: `${byYear[0]?.[0] || ''} \u2013 ${byYear[byYear.length - 1]?.[0] || ''}`, sourceSystem: c.sys, dataTimestamp: new Date().toISOString(), detailShown: report ? exceptions.length : k.length },
      exportTable: report ? { columns: [{ key: 'AREA', label: 'Area' }, { key: 'EXCEPTION', label: 'Exception' }, { key: 'REFERENCE', label: 'Drill-down' }, { key: 'DATE', label: 'Date' }], rows: exceptions, caption: 'Exceptions with drill-down references' } : { columns: [{ key: 'AREA', label: 'Area' }, { key: 'KPI', label: 'KPI' }, { key: 'VALUE', label: 'Value' }, { key: 'BASIS', label: 'Calculated from' }], rows: k, caption: 'MM KPIs' }
    }
  };
  return { sections, facts, dashboard, style: report ? 'report' : 'facts' };
}

function rca(c: Ctx): Built {
  const s = stockSummary(c); const blocked = blockedData(c); const slow = slowData(c); const open = grOpenData(c).out;
  const bi = batchIssueRows(c).out; const mseg = rowCounts(['MSEG']).get('MSEG') || 0;
  const latest = maxDate([...docs(c).values()], 'BUDAT');
  const causes = [
    { AREA: 'Slow-moving stock (no goods issue > 180 days)', COUNT: slow.length, DETAIL: money(slow.map(r => ({ v: r._v, cur: r._cur }))) },
    { AREA: 'Open purchase order items awaiting goods receipt', COUNT: open.length, DETAIL: `${open.filter(r => /Overdue/.test(r.FINDINGS)).length} overdue, ${open.filter(r => /Blocked/.test(r.FINDINGS)).length} blocked` },
    { AREA: 'Blocked / returns / QI / GR-blocked stock', COUNT: blocked.length, DETAIL: `${blocked.filter(r => r.PRIORITY === 'High').length} high priority` },
    { AREA: 'Batch stock inconsistencies', COUNT: bi.length, DETAIL: Object.entries(Object.fromEntries(countBy(bi.flatMap(r => String(r.FINDINGS).split('; ').map((x: string) => x.split(':')[0])), x => x))).map(([k, n]) => `${k}: ${n}`).join(', ') },
    { AREA: 'Negative stock records', COUNT: s.neg.length, DETAIL: s.neg.slice(0, 3).map(r => `${r.MATNR} ${r.WERKS}/${r.LGORT}`).join('; ') },
    { AREA: 'Stock on materials flagged for deletion', COUNT: s.del.length, DETAIL: '' },
    { AREA: `No material movements since ${fd(latest)}`, COUNT: days(latest || c.now.date, c.now.date), DETAIL: `${fmt(mseg)} document lines in total` }
  ].sort((a, b) => b.COUNT - a.COUNT);
  return {
    sections: [
      { title: 'What is holding Materials Management back (live counts)', columns: [['AREA', 'Cause'], ['COUNT', 'Count'], ['DETAIL', 'Detail']], rows: causes, stats: [{ label: 'Latest material document', value: fd(latest) }, { label: 'Stock value', value: s.totalVal }, { label: 'Tables read', value: fmt(c.reads.length) }], note: `Autonomous read-only collection across MARA, MARC, MARD, MCHB/MCHA, MBEW, MKPF/MSEG, EKKO/EKPO/EKET, LFA1, MAKT, T001W/T001K/T001, T134T/T141T/T156T/T16FE. ECC date ${fd(c.now.date)}.` },
      { title: 'Highest-risk slow-moving stock', columns: [['RISK', 'Risk'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['STOCK', 'Stock'], ['VALUE', 'Value'], ['LAST_ISSUE', 'Last issue'], ['DAYS_WITHOUT_ISSUE', 'Days without issue']], rows: slow.slice(0, 25).map(clean), note: 'Rule-based risk score.' },
      { title: 'ECC sources read for this analysis', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Each read was executed just now (read-only).' }
    ],
    facts: { causes, latest_document: fd(latest), ecc_date: fd(c.now.date), slow_top: slow.slice(0, 6).map(clean), blocked_top: blocked.slice(0, 6).map(clean), open_gr_top: open.slice(0, 5).map(clean) },
    style: 'rca'
  };
}

// ---------- answer ----------
const STYLE: Record<string, string> = {
  facts: 'Answer the question directly from the live facts. Start with a one-sentence answer, then short headings and bullet points with the key numbers and document numbers. If the requested period has no data, say so plainly and point to the most recent period with data given in the facts.',
  explain: 'Explain using only the live evidence: the object(s), their statuses, quantities, dates and links (purchase order, material document, batch, stock record, valuation), in plain business language; then the most likely reason (labelled as an assessment) and a short "Next steps" list with MM T-codes (MMBE, MB52, MB51, MB5B, MIGO, ME23N, MSC3N, QA32, MM03, CKM3...).',
  recommend: 'Use two clearly separated sections: "### Live ECC facts" (only values from the data) and "### AI recommendations" (standard SAP MM guidance, labelled as recommendations, ordered by priority, each tied to a fact). Never mix the two.',
  rca: 'Write a concise root-cause analysis: "### Symptom", "### Evidence (live ECC)" with exact values, "### Root cause (assessment)", "### Impact", "### Corrective actions (AI recommendations)". Do not invent anything that is not in the evidence.',
  retrieval: 'Start with the retrieval result: state per ECC source whether it was read successfully (with row counts) or quote the exact SAP error text. Only then summarise the valuation data found. Never guess if a read failed.',
  report: 'Write an executive summary for management: headline KPIs with exact totals, top exceptions with their drill-down references, and 3-5 recommended actions labelled as AI recommendations. Mention that the report can be exported as PDF, Excel (XLSX), Word and CSV with the buttons on the dashboard.'
};

export async function buildEccMmReport(query: string, intent: EccMmIntent, llm: Llm, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const upd: Update = (a, m) => onAgentUpdate?.(a, m);
  const sys = activeEccSystem();
  const sid = (await eccLiveSystemInfo())?.RFCSYSID || sys?.sysId || '';
  const c: Ctx = { query, q: query.toLowerCase(), now: eccNow(), sys: `SAP ECC ${sid}${sys?.client ? ` (client ${sys.client})` : ''}`.replace(/\s+/g, ' ').trim(), upd, llm, cache: new Map(), reads: [], soft: false };
  const built: Built = intent === 'STOCK_CURRENT' ? stockCurrent(c)
    : intent === 'MAT_TODAY' ? matToday(c)
    : intent === 'GR_OPEN' ? grOpen(c)
    : intent === 'GI_TOP' ? giTop(c)
    : intent === 'STOCK_COMPARE' ? stockCompare(c)
    : intent === 'MAT_MONTH' ? matMonth(c)
    : intent === 'MATDOC_OBJECT' ? matdocObject(c)
    : intent === 'TRACE' ? trace(c)
    : intent === 'BATCH_ISSUES' ? batchIssues(c)
    : intent === 'BLOCKED_ATTENTION' ? blockedAttention(c)
    : intent === 'TRANSFER_RECURRING' ? transferRecurring(c)
    : intent === 'VALUATION' ? valuation(c, false)
    : intent === 'VALUATION_ERROR' ? valuation(c, true)
    : intent === 'SLOW_RISK' ? slowRisk(c, false)
    : intent === 'SLOW_ACTIONS' ? slowRisk(c, true)
    : intent === 'STOCK_EXPLAIN' ? stockExplain(c)
    : intent === 'MAT_BLOCKED_LINKS' ? matBlockedLinks(c)
    : intent === 'GR_COUNT' ? grCount(c)
    : intent === 'KPIS' ? await kpis(c, false)
    : intent === 'MATDOC_TREND' ? matdocTrend(c)
    : intent === 'BATCH_EXCEPTIONS' ? batchExceptions(c)
    : intent === 'MAT_QUALITY' ? matQuality(c)
    : intent === 'TRANSFER_EVIDENCE' ? transferEvidence(c)
    : intent === 'RCA' ? rca(c)
    : await kpis(c, true);
  upd(AGENT, 'Composing the answer from the live ECC evidence...');
  const evidence = JSON.stringify({ facts: built.facts, notes: built.sections.map(s => `${s.title}: ${s.note}`) }).slice(0, 28_000);
  let text = '';
  try {
    text = (await llm(
      `You are a senior SAP MM consultant answering for ${c.sys}. Use ONLY the live ECC facts provided (read just now, read-only). Never invent numbers, documents, materials, batches, users, dates or causes; quote document numbers and status texts exactly as given. Amounts in different currencies are not comparable and were not converted. ${STYLE[built.style || 'facts']} Do not mention JSON.`,
      `Question: ${query}\n\nLive ECC facts:\n${evidence}`)).trim();
  } catch { /* the tables still carry the live data */ }
  if (!text) text = built.sections.map(s => `${s.title}: ${(s.stats || []).map(x => `${x.label} ${x.value}`).join(', ')}`).join('\n');
  const toolResults: any[] = built.sections.map(s => ({
    type: 'mm_live_report', toolName: 'eccMmLive', agentName: AGENT,
    data: { reportTitle: s.title, summaryStats: s.stats || [], columns: s.columns.map(([k, l]) => ({ key: k, label: l })), rows: s.rows, note: `${s.note} (${c.sys}, read ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`, pageSize: s.pageSize || (s.rows.length > 25 ? 25 : undefined), downloadable: true }
  }));
  if (built.dashboard) toolResults.unshift(built.dashboard);
  const first = toolResults.find(r => r.type === 'mm_live_report');
  if (first) first.data.answer = text;
  return { text, toolResults };
}

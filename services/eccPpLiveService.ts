// Server-only SAP ECC Production Planning answers from live ECC tables (read-only, RFC_READ_TABLE): production and process orders
// (AUFK/AFKO/AFPO/AFVC, JEST/JSTO with TJ02T/TJ30T status texts), planned orders (PLAF), MRP lists (MDKP with T458A/T458D/T100),
// BOMs (MAST/STKO/STPO), routings (MAPL/PLKO/PLPO, T411T), work centers (CRHD/CRTX/CRCO/KAKO/CSKS, TC30T), component reservations
// (RESB vs MARD stock), confirmations (AFRU, TRUGT, AFFW) and order goods receipts (MSEG/MKPF). The "current" date is the ECC system
// date. Nothing is assumed or filled in.
import { activeEccSystem } from './platform/sapSystems';
import { eccLiveSystemInfo } from './eccLiveConnector';
import {
  addDays, countBy, eccNow, errText, fd, fieldValueTexts, fmt, ft, monthStart, n0, pct, quote, readAll, readIn,
  rowCounts, sapException, spras, toDate, weekStart, type Built, type Llm, type Row, type Section, type Update
} from './eccBasisLiveService';

export type EccPpIntent =
  'ORDERS_STATUS' | 'PLAF_TODAY' | 'MRP_EXCEPTIONS' | 'BOM_TOP' | 'ORDERS_COMPARE' | 'PLAF_MONTH' | 'ROUTING_OBJECT' | 'TRACE' |
  'WC_ISSUES' | 'SHORTAGES' | 'CONF_RECURRING' | 'GR_FILTER' | 'SCRAP_RISK' | 'ORDER_EXPLAIN' | 'PLAF_SHORTAGE_LINKS' | 'MRP_COUNT' |
  'KPIS' | 'ROUTING_TREND' | 'WC_CONFIG' | 'PLAF_QUALITY' | 'CONF_EVIDENCE' | 'GR_ERROR' | 'SCRAP_ACTIONS' | 'RCA' | 'EXEC_REPORT';

/** Production Planning analysis questions in ECC mode; null for everything else. */
export function classifyEccPpIntent(query: string): EccPpIntent | null {
  const s = query.toLowerCase();
  const has = (re: RegExp) => re.test(s);
  const pp = has(/production planning|\(pp\)|\bpp\b/);
  const prod = has(/\bproduction orders?\b|\bprocess orders?\b|\bmanufacturing orders?\b/);
  const planned = has(/\bplanned orders?\b/);
  const mrp = has(/\bmrp\b/);
  const bom = has(/\bboms?\b|\bbills? of materials?\b/);
  const routing = has(/\broutings?\b/) && !has(/\bidocs?\b|\bmessages?\b/);
  const wc = has(/\bwork ?cent(er|re)s?\b/);
  const shortage = has(/\bcomponent shortages?\b|\bmissing parts\b/);
  const conf = has(/\bconfirmations?\b/) && !has(/transfer orders?|warehouse|\bdeliver|sales|purchase|payment|\batp\b|schedule lines?/);
  const scrap = has(/\bproduction scrap\b|\bscrap\b/);
  const gr = has(/\bgoods receipts?\b/) && (pp || prod || has(/date range|valid filter|organization|cannot be retrieved|can'?t be retrieved|not be retrieved|instead of guessing/));
  if (!(pp || prod || planned || mrp || bom || routing || wc || shortage || conf || scrap || gr)) return null;
  // Plain list/lookup questions ("show BOM of material X", "list planned orders") stay with the existing ECC handlers.
  const issue = has(/unusual|missing|inconsisten|(?<!goods )issues?\b|problems?|exceptions?|attention|risk|severity|impact|\btop \d+|duplicate|anomal|data[- ]quality|mismatch|missing links?|relationships?/);
  if (has(/\bexecutive\b/) && pp) return 'EXEC_REPORT';
  if (has(/root[- ]cause/) && pp) return 'RCA';
  if (has(/\bkpis?\b/) && (pp || prod || bom || shortage || scrap)) return 'KPIS';
  if (has(/\btrace\b/) && (prod || mrp || wc || planned)) return 'TRACE';
  if (gr) return has(/cannot be retrieved|can'?t be retrieved|not be retrieved|instead of guessing|actual ecc (connection|error)/) ? 'GR_ERROR' : 'GR_FILTER';
  if (scrap) return has(/recommend|corrective/) ? 'SCRAP_ACTIONS' : issue || has(/highest|rank/) ? 'SCRAP_RISK' : null;
  if (planned && shortage) return 'PLAF_SHORTAGE_LINKS';
  if (shortage) return 'SHORTAGES';
  if (mrp) return has(/\bcount\b|how many|number of|first 100/) && has(/exceptions?/) ? 'MRP_COUNT' : has(/exceptions?/) ? 'MRP_EXCEPTIONS' : null;
  if (conf) return has(/document numbers|underlying|source evidence|\bevidence\b/) ? 'CONF_EVIDENCE' : has(/recurring|problems?|issues?|errors?|failed/) ? 'CONF_RECURRING' : null;
  if (wc) return has(/expected|configuration|do not match|don'?t match|business process/) ? 'WC_CONFIG' : issue ? 'WC_ISSUES' : null;
  if (routing) return has(/\btrend\b|spikes?|declines?|12 months/) ? 'ROUTING_TREND' : has(/status|specific|business object|explain/) ? 'ROUTING_OBJECT' : null;
  if (bom) return issue || has(/\bvalue\b|volume|\bage\b/) ? 'BOM_TOP' : null;
  if (planned) {
    if (has(/duplicate|anomal|data[- ]quality/)) return 'PLAF_QUALITY';
    if (has(/\bcompare\b|last month|previous month|\bversus\b|\bvs\.?\b/)) return 'PLAF_MONTH';
    return has(/today|created|changed/) ? 'PLAF_TODAY' : null;
  }
  if (prod) {
    if (has(/\bwhy\b|\bexplain\b/) && has(/delayed|blocked|failed|incomplete/)) return 'ORDER_EXPLAIN';
    if (has(/\bcompare\b|last week|previous week|\bversus\b|\bvs\.?\b/)) return 'ORDERS_COMPARE';
    return has(/status|summar/) ? 'ORDERS_STATUS' : null;
  }
  return null;
}

const AGENT = 'SAP ECC PP Live Agent';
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
const amt = (v: number, cur: string) => `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${cur}`.trim();
const money = (rows: { v: number; cur: string }[]) => { const m = new Map<string, number>(); for (const r of rows) if (r.cur) m.set(r.cur, (m.get(r.cur) || 0) + r.v); return [...m.entries()].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map(([k, v]) => amt(v, k)).join('; ') || '0'; };
const lab = (m: Map<string, string>, code: string) => code ? `${code} \u2014 ${m.get(code) || ''}`.replace(/ \u2014 $/, '') : '';
const unpad = (s: string) => String(s || '').replace(/^0+(?=\d)/, '');
const ym = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}`;
const nums = (q: string) => [...new Set((q.match(/\b\d{3,18}\b/g) || []))].filter(t => !/^(19|20)\d{2}$/.test(t));
const clean = (r: Record<string, any>) => { const o: Record<string, string | number> = {}; for (const [k, v] of Object.entries(r)) if (!k.startsWith('_')) o[k] = v; return o; };
const sortDesc = <T>(rows: T[], f: (r: T) => number) => [...rows].sort((a, b) => f(b) - f(a));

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
    year: (q.match(/\b(19|20)\d{2}\b/) || [''])[0],
    werks: g(/\bplant\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    bukrs: g(/company code\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    auart: g(/order type\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    matnr: g(/\bmaterial\s*(?:number|no\.?|#)?\s*[:#]?\s*([A-Z0-9][A-Z0-9\-_]*\d[A-Z0-9\-_]*)\b/i),
    order: g(/\border\s*(?:number|no\.?|#)?\s*[:#]?\s*(\d{5,12})\b/i)
  };
}

// ---------- configuration and texts ----------
const plants = (c: Ctx) => cached(c, 'T001W', () => new Map(rd(c, 'T001W (plants)', 'T001W', ['WERKS', 'NAME1', 'BWKEY'], '').map(r => [r.WERKS, r])));
const plant = (c: Ctx, w: string) => w ? `${w} \u2014 ${plants(c).get(w)?.NAME1 || ''}`.replace(/ \u2014 $/, '') : '';
const areaCc = (c: Ctx) => cached(c, 'T001K', () => new Map(rd(c, 'T001K (valuation area \u2192 company code)', 'T001K', ['BWKEY', 'BUKRS'], '').map(r => [r.BWKEY, r.BUKRS])));
const ccCur = (c: Ctx) => cached(c, 'T001', () => new Map(rd(c, 'T001 (company codes)', 'T001', ['BUKRS', 'WAERS'], '').map(r => [r.BUKRS, r.WAERS])));
const areaCur = (c: Ctx, bwkey: string) => ccCur(c).get(areaCc(c).get(bwkey) || '') || '';
const textMap = (c: Ctx, table: string, keys: string[], text: string, extra = '') => cached(c, `t:${table}`, () => spras()
  ? new Map(rd(c, `${table} (texts)`, table, [...keys, text], `SPRAS = ${quote(spras())}${extra ? ` AND ${extra}` : ''}`).map(r => [keys.map(k => r[k]).join('|'), r[text]]))
  : new Map<string, string>());
const auartT = (c: Ctx) => textMap(c, 'T003P', ['AUART'], 'TXT');
const verweT = (c: Ctx) => textMap(c, 'T411T', ['VERWE'], 'TXT');
const stlanT = (c: Ctx) => textMap(c, 'T416T', ['STLAN'], 'ANTXT');
const stlstT = (c: Ctx) => textMap(c, 'T415T', ['STLST'], 'STTXT');
const wcCatT = (c: Ctx) => textMap(c, 'TC30T', ['VERWE'], 'KTEXT');
const reasonT = (c: Ctx) => textMap(c, 'TRUGT', ['WERKS', 'GRUND'], 'GRDTX');
const dom = (c: Ctx, table: string, field: string) => cached(c, `d:${table}:${field}`, () => fieldValueTexts(table, field));

// ---------- materials, prices, stock ----------
const mara = (c: Ctx) => cached(c, 'MARA', () => { c.upd(AGENT, 'Reading material masters (MARA)...'); return new Map(rd(c, 'MARA (material masters)', 'MARA', ['MATNR', 'MTART', 'MEINS', 'LVORM', 'MSTAE'], '').map(r => [r.MATNR, r])); });
const marc = (c: Ctx) => cached(c, 'MARC', () => new Map(rd(c, 'MARC (material plant data)', 'MARC', ['MATNR', 'WERKS', 'LVORM', 'MMSTA', 'DISPO', 'BESKZ', 'DISMM', 'FEVOR'], '').map(r => [`${r.MATNR}|${r.WERKS}`, r])));
const priceMap = (c: Ctx) => cached(c, 'price', () => { c.upd(AGENT, 'Reading material valuation (MBEW)...'); return new Map(rd(c, 'MBEW (material valuation)', 'MBEW', ['MATNR', 'BWKEY', 'BWTAR', 'VPRSV', 'VERPR', 'STPRS', 'PEINH'], `BWTAR = ' '`).map(r => [`${r.MATNR}|${r.BWKEY}`, { price: (r.VPRSV === 'V' ? n0(r.VERPR) : n0(r.STPRS)) / (n0(r.PEINH) || 1), cur: areaCur(c, r.BWKEY) }])); });
const priceOf = (c: Ctx, m: string, w: string) => priceMap(c).get(`${m}|${plants(c).get(w)?.BWKEY || w}`);
const valueOf = (c: Ctx, m: string, w: string, qty: number) => { const p = priceOf(c, m, w); return p ? { v: p.price * qty, cur: p.cur } : { v: 0, cur: '' }; };
function matTexts(c: Ctx, mats: string[]): Map<string, string> {
  const m: Map<string, string> = cached(c, 'MAKT', () => new Map<string, string>());
  const missing = [...new Set(mats.filter(x => x && !m.has(x)))];
  if (missing.length > 300 && spras() && !c.cache.has('MAKT:all')) { c.cache.set('MAKT:all', true); for (const r of rd(c, 'MAKT (all material descriptions)', 'MAKT', ['MATNR', 'MAKTX'], `SPRAS = ${quote(spras())}`)) m.set(r.MATNR, r.MAKTX); }
  const still = missing.filter(x => !m.has(x));
  if (still.length && still.length <= 300 && spras()) for (const r of rdIn(c, 'MAKT (material descriptions)', 'MAKT', ['MATNR', 'MAKTX'], 'MATNR', still, `SPRAS = ${quote(spras())}`)) m.set(r.MATNR, r.MAKTX);
  for (const x of missing) if (!m.has(x)) m.set(x, '');
  return m;
}
const desc = (c: Ctx, m: string) => matTexts(c, [m]).get(m) || '';
const matIssue = (c: Ctx, m: string, w: string) => { const a = mara(c).get(m); const p = marc(c).get(`${m}|${w}`); return [!a ? 'no material master (MARA)' : '', a?.LVORM ? 'material flagged for deletion' : '', a && !p ? `no plant view in ${w} (MARC)` : '', p?.LVORM ? `flagged for deletion in plant ${w}` : '', a && !priceOf(c, m, w) ? 'no valuation (MBEW)' : ''].filter(Boolean); };
/** Unrestricted storage-location stock per material|plant (MARD), read for the given materials only. */
function stockFor(c: Ctx, mats: string[]): Map<string, number> {
  const m: Map<string, number> = cached(c, 'MARD', () => new Map<string, number>());
  const seen: Set<string> = cached(c, 'MARD:seen', () => new Set<string>());
  const need = [...new Set(mats.filter(x => x && !seen.has(x)))];
  for (const r of rdIn(c, 'MARD (unrestricted stock of the components)', 'MARD', ['MATNR', 'WERKS', 'LABST'], 'MATNR', need)) { const k = `${r.MATNR}|${r.WERKS}`; m.set(k, (m.get(k) || 0) + n0(r.LABST)); }
  for (const x of need) seen.add(x);
  return m;
}

// ---------- orders and statuses ----------
const S = { CRTD: 'I0001', REL: 'I0002', MSPT: 'I0004', CNF: 'I0009', PCNF: 'I0010', DLV: 'I0012', DLT: 'I0013', PREL: 'I0042', TECO: 'I0045', CLSD: 'I0046', RELR: 'I0055', PDLV: 'I0074', DLFL: 'I0076', CSER: 'I0115', NTUP: 'I0118', MACM: 'I0340', MANC: 'I0420' };
const ORDER_RULE = 'production orders = live AUFK order category 10 (PP production orders) and 40 (PP-PI process orders); open = not deleted (DLFL/DLT), not delivered (DLV), not technically completed (TECO) and not closed (CLSD)';
type Order = { AUFNR: string; AUTYP: string; AUART: string; KTEXT: string; WERKS: string; BUKRS: string; ERDAT: string; ERNAM: string; AEDAT: string; AENAM: string; OBJNR: string; MATNR: string; QTY: number; GR: number; PSCRAP: number; CSCRAP: number; UNIT: string; GSTRP: string; GLTRP: string; GSTRS: string; GLTRS: string; GSTRI: string; GLTRI: string; FTRMI: string; DISPO: string; FEVOR: string; PLNTY: string; PLNNR: string; PLNAL: string; STLNR: string; AUFPL: string; RSNUM: string; PLNUM: string; stat: Set<string>; open: boolean; phase: string; statusText: string };
const aufk = (c: Ctx) => cached(c, 'AUFK', () => rd(c, 'AUFK (production and process orders)', 'AUFK', ['AUFNR', 'AUART', 'AUTYP', 'KTEXT', 'ERNAM', 'ERDAT', 'AENAM', 'AEDAT', 'WERKS', 'BUKRS', 'OBJNR', 'LOEKZ'], `AUTYP = '10' OR AUTYP = '40'`));
function orders(c: Ctx): Order[] {
  return cached(c, 'orders', () => {
    c.upd(AGENT, 'Reading production and process orders (AUFK/AFKO/AFPO) with their statuses (JEST)...');
    const head = aufk(c); const ids = head.map(r => r.AUFNR);
    const afko = new Map(rdIn(c, 'AFKO (order headers: dates, quantities, routing, BOM)', 'AFKO', ['AUFNR', 'GSTRP', 'GLTRP', 'GSTRS', 'GLTRS', 'GSTRI', 'GLTRI', 'FTRMI', 'PLNBEZ', 'GAMNG', 'GMEIN', 'IGMNG', 'IASMG', 'DISPO', 'FEVOR', 'PLNTY', 'PLNNR', 'PLNAL', 'STLNR', 'AUFPL', 'RSNUM'], 'AUFNR', ids).map(r => [r.AUFNR, r]));
    const afpo = new Map<string, Row[]>(); for (const r of rdIn(c, 'AFPO (order items: material, planned/received quantity)', 'AFPO', ['AUFNR', 'POSNR', 'MATNR', 'PWERK', 'PSMNG', 'WEMNG', 'PSAMG', 'AMEIN', 'ELIKZ', 'XLOEK', 'PLNUM', 'LGORT'], 'AUFNR', ids)) { if (!afpo.has(r.AUFNR)) afpo.set(r.AUFNR, []); afpo.get(r.AUFNR)!.push(r); }
    const jest = rdIn(c, 'JEST (active system and user statuses)', 'JEST', ['OBJNR', 'STAT'], 'OBJNR', head.map(r => r.OBJNR), `INACT = ' '`);
    const stat = new Map<string, Set<string>>(); for (const j of jest) { if (!stat.has(j.OBJNR)) stat.set(j.OBJNR, new Set()); stat.get(j.OBJNR)!.add(j.STAT); }
    const codes = [...new Set(jest.map(j => j.STAT))];
    const sys = new Map(rdIn(c, 'TJ02T (system status texts)', 'TJ02T', ['ISTAT', 'TXT04', 'TXT30'], 'ISTAT', codes.filter(x => x.startsWith('I')), `SPRAS = ${quote(spras())}`).map(r => [r.ISTAT, r]));
    const schema = new Map(rdIn(c, 'JSTO (status profiles)', 'JSTO', ['OBJNR', 'STSMA'], 'OBJNR', head.map(r => r.OBJNR)).map(r => [r.OBJNR, r.STSMA]));
    const usr = new Map(rdIn(c, 'TJ30T (user status texts)', 'TJ30T', ['STSMA', 'ESTAT', 'TXT04', 'TXT30'], 'STSMA', [...new Set([...schema.values()].filter(Boolean))], `SPRAS = ${quote(spras())}`).map(r => [`${r.STSMA}|${r.ESTAT}`, r]));
    c.cache.set('statusLabel', (objnr: string, code: string) => code.startsWith('I') ? (sys.get(code) ? `${sys.get(code)!.TXT04.trim()} (${sys.get(code)!.TXT30})` : code) : (usr.get(`${schema.get(objnr)}|${code}`) ? `${usr.get(`${schema.get(objnr)}|${code}`)!.TXT04.trim()} (${usr.get(`${schema.get(objnr)}|${code}`)!.TXT30}, user status)` : code));
    return head.map(h => {
      const k = afko.get(h.AUFNR) || ({} as Row); const items = afpo.get(h.AUFNR) || []; const st = stat.get(h.OBJNR) || new Set<string>();
      const has = (x: string) => st.has(x);
      const phase = has(S.DLFL) || has(S.DLT) ? 'Deleted' : has(S.CLSD) ? 'Closed' : has(S.TECO) ? 'Technically completed' : has(S.DLV) ? 'Delivered' : has(S.PDLV) ? 'Partially delivered' : has(S.CNF) ? 'Confirmed' : has(S.PCNF) ? 'Partially confirmed' : has(S.REL) ? 'Released' : has(S.PREL) ? 'Partially released' : has(S.CRTD) ? 'Created (not released)' : 'Other';
      const label = c.cache.get('statusLabel') as (o: string, s: string) => string;
      return {
        AUFNR: h.AUFNR, AUTYP: h.AUTYP, AUART: h.AUART, KTEXT: h.KTEXT, WERKS: h.WERKS || items[0]?.PWERK || '', BUKRS: h.BUKRS, ERDAT: h.ERDAT, ERNAM: h.ERNAM, AEDAT: h.AEDAT, AENAM: h.AENAM, OBJNR: h.OBJNR,
        MATNR: items[0]?.MATNR || k.PLNBEZ || '', QTY: n0(k.GAMNG) || items.reduce((a, i) => a + n0(i.PSMNG), 0), GR: items.reduce((a, i) => a + n0(i.WEMNG), 0), PSCRAP: items.reduce((a, i) => a + n0(i.PSAMG), 0), CSCRAP: n0(k.IASMG), UNIT: k.GMEIN || items[0]?.AMEIN || '',
        GSTRP: k.GSTRP || '', GLTRP: k.GLTRP || '', GSTRS: k.GSTRS || '', GLTRS: k.GLTRS || '', GSTRI: k.GSTRI || '', GLTRI: k.GLTRI || '', FTRMI: k.FTRMI || '', DISPO: k.DISPO || '', FEVOR: k.FEVOR || '',
        PLNTY: k.PLNTY || '', PLNNR: k.PLNNR || '', PLNAL: k.PLNAL || '', STLNR: k.STLNR || '', AUFPL: k.AUFPL || '', RSNUM: k.RSNUM || '', PLNUM: items.find(i => i.PLNUM)?.PLNUM || '',
        stat: st, open: !['Deleted', 'Closed', 'Technically completed', 'Delivered'].includes(phase), phase,
        statusText: [...st].sort().map(x => label(h.OBJNR, x)).join(', ')
      } as Order;
    });
  });
}
const orderType = (c: Ctx, o: Order) => `${o.AUART}${auartT(c).get(o.AUART) ? ` \u2014 ${auartT(c).get(o.AUART)}` : ''}`;
const ordersByNo = (c: Ctx) => cached(c, 'ordersByNo', () => new Map(orders(c).map(o => [o.AUFNR, o])));
const overdue = (c: Ctx, o: Order) => o.open && valid(o.GLTRP) && o.GLTRP < c.now.date;
const orderRow = (c: Ctx, o: Order) => ({ ORDER: unpad(o.AUFNR), TYPE: orderType(c, o), MATERIAL: o.MATNR, DESCRIPTION: desc(c, o.MATNR) || o.KTEXT, PLANT: plant(c, o.WERKS), QUANTITY: `${q3(o.QTY)} ${o.UNIT}`, DELIVERED: q3(o.GR), PHASE: o.phase, STATUS: o.statusText, START: fd(o.GSTRP), FINISH: fd(o.GLTRP), ACTUAL_FINISH: fd(o.GLTRI), CREATED: `${fd(o.ERDAT)} ${o.ERNAM}`.trim(), MRP_CONTROLLER: o.DISPO, OVERDUE: overdue(c, o) ? `${fmt(days(o.GLTRP, c.now.date))} days` : '' });
const ORDER_COLS: [string, string][] = [['ORDER', 'Order'], ['TYPE', 'Order type'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['QUANTITY', 'Order quantity'], ['DELIVERED', 'Delivered'], ['PHASE', 'Lifecycle'], ['STATUS', 'System / user status'], ['START', 'Basic start'], ['FINISH', 'Basic finish'], ['ACTUAL_FINISH', 'Actual finish'], ['CREATED', 'Created'], ['MRP_CONTROLLER', 'MRP controller'], ['OVERDUE', 'Overdue (open past basic finish)']];

// ---------- operations, components, confirmations, goods receipts ----------
const ops = (c: Ctx) => cached(c, 'AFVC', () => rdIn(c, 'AFVC (order operations)', 'AFVC', ['AUFPL', 'APLZL', 'VORNR', 'ARBID', 'STEUS', 'LTXA1', 'LOEKZ'], 'AUFPL', orders(c).map(o => o.AUFPL).filter(x => n0(x))));
const resb = (c: Ctx) => cached(c, 'RESB', () => rdIn(c, 'RESB (order component reservations)', 'RESB', ['RSNUM', 'RSPOS', 'MATNR', 'WERKS', 'LGORT', 'BDTER', 'BDMNG', 'ENMNG', 'VMENG', 'MEINS', 'XLOEK', 'KZEAR', 'AUFNR', 'PLNUM', 'BWART', 'DUMPS', 'SCHGT', 'POSTP', 'SHKZG'], 'RSNUM', orders(c).map(o => o.RSNUM).filter(x => n0(x))));
const afru = (c: Ctx) => cached(c, 'AFRU', () => { c.upd(AGENT, 'Reading confirmations (AFRU)...'); const ids = ordersByNo(c); return rd(c, 'AFRU (confirmations)', 'AFRU', ['RUECK', 'RMZHL', 'ERSDA', 'ERZET', 'ERNAM', 'BUDAT', 'AUFNR', 'VORNR', 'ARBID', 'WERKS', 'LMNGA', 'XMNGA', 'RMNGA', 'GMEIN', 'AUERU', 'STOKZ', 'STZHL', 'GRUND', 'ISDD', 'IEDD', 'LTXA1', 'WABLNR'], '').filter(r => ids.has(r.AUFNR)); });
const affw = (c: Ctx) => cached(c, 'AFFW', () => rd(c, 'AFFW (goods movements with errors from confirmations)', 'AFFW', ['WEBLNR', 'MATNR', 'WERKS', 'LGORT', 'BWART', 'ERFMG', 'ERFME', 'AUFNR', 'RUECK', 'RMZHL', 'MSGID', 'MSGNO', 'MSGV1', 'MSGV2', 'ERSDA', 'ERNAM'], ''));
const msgTexts = (c: Ctx, keys: { id: string; no: string }[]) => {
  const m: Map<string, string> = cached(c, 'T100', () => new Map<string, string>());
  const ids = [...new Set(keys.filter(k => k.id && !m.has(`${k.id}|${k.no}`)).map(k => k.id))];
  for (const id of ids) for (const r of rd(c, `T100 (messages of class ${id})`, 'T100', ['ARBGB', 'MSGNR', 'TEXT'], `SPRSL = ${quote(spras())} AND ARBGB = ${quote(id)} AND MSGNR IN (${[...new Set(keys.filter(k => k.id === id).map(k => quote(k.no)))].join(' , ')})`)) m.set(`${r.ARBGB}|${r.MSGNR}`, r.TEXT);
  return m;
};
const fillMsg = (t: string, v: string[]) => { let i = 0; return (t || '').replace(/&(\d)?/g, (_, n) => (n ? v[Number(n) - 1] : v[i++]) || '').replace(/\s+/g, ' ').trim(); };
const wcs = (c: Ctx) => cached(c, 'CRHD', () => { c.upd(AGENT, 'Reading work centers (CRHD/CRTX/CRCO/KAKO)...'); return new Map(rd(c, 'CRHD (work centers)', 'CRHD', ['OBJID', 'ARBPL', 'WERKS', 'VERWE', 'VERAN', 'LVORM', 'XSPRR', 'PLANV', 'BEGDA', 'ENDDA', 'AEDAT_GRND', 'AENAM_GRND', 'KAPID', 'VGWTS', 'STEUS'], `OBJTY = 'A'`).map(r => [r.OBJID, r])); });
const wcText = (c: Ctx) => cached(c, 'CRTX', () => new Map(rd(c, 'CRTX (work center texts)', 'CRTX', ['OBJID', 'KTEXT'], `OBJTY = 'A' AND SPRAS = ${quote(spras())}`).map(r => [r.OBJID, r.KTEXT])));
const wcLabel = (c: Ctx, id: string) => { const w = wcs(c).get(id); return w ? `${w.ARBPL} (${w.WERKS})${wcText(c).get(id) ? ` \u2014 ${wcText(c).get(id)}` : ''}` : (n0(id) ? `work center object ${id}` : ''); };
const mseGr = (c: Ctx): Row[] => cached(c, 'MSEG_F', () => {
  c.upd(AGENT, 'Reading goods movements for orders (MSEG movement indicator F)...');
  return rd(c, 'MSEG (goods movements for orders, KZBEW F)', 'MSEG', ['MBLNR', 'MJAHR', 'ZEILE', 'BWART', 'MATNR', 'WERKS', 'LGORT', 'CHARG', 'SHKZG', 'DMBTR', 'WAERS', 'MENGE', 'MEINS', 'AUFNR', 'BUKRS', 'SMBLN', 'SJAHR', 'INSMK'], `KZBEW = 'F'`);
});
/** Adds the MKPF header (posting date, user, transaction) to the given lines; headers are read only for these documents. */
function withHeads(c: Ctx, lines: Row[]): Row[] {
  const h: Map<string, Row> = cached(c, 'MKPF', () => new Map<string, Row>());
  const need = [...new Set(lines.filter(x => !h.has(`${x.MBLNR}|${x.MJAHR}`)).map(x => x.MBLNR))];
  if (need.length) c.upd(AGENT, 'Reading material document headers (MKPF)...');
  for (const r of rdIn(c, 'MKPF (material document headers)', 'MKPF', ['MBLNR', 'MJAHR', 'BUDAT', 'CPUDT', 'USNAM', 'TCODE', 'BKTXT'], 'MBLNR', need)) h.set(`${r.MBLNR}|${r.MJAHR}`, r);
  return lines.map((x): Row => { const d = h.get(`${x.MBLNR}|${x.MJAHR}`); return { ...x, BUDAT: d?.BUDAT || '', CPUDT: d?.CPUDT || '', USNAM: d?.USNAM || '', TCODE: d?.TCODE || '', BKTXT: d?.BKTXT || '' }; });
}

// ---------- planned orders, MRP lists ----------
const plaf = (c: Ctx) => cached(c, 'PLAF', () => { c.upd(AGENT, 'Reading planned orders (PLAF)...'); return rd(c, 'PLAF (planned orders)', 'PLAF', ['PLNUM', 'MATNR', 'PLWRK', 'PWWRK', 'PAART', 'BESKZ', 'SOBES', 'GSMNG', 'MEINS', 'PSTTR', 'PEDTR', 'PERTR', 'AUFFX', 'STLFX', 'TRMKZ', 'DISPO', 'LGORT', 'KDAUF', 'RSNUM', 'MDACC', 'MDACD', 'MDACT', 'PUSER', 'PSTMP', 'PLSCN', 'VERID', 'KNTTP'], ''); });
const plafDate = (p: Row) => (p.PSTMP || '').slice(0, 8);
const plafRow = (c: Ctx, p: Row) => ({ PLANNED_ORDER: unpad(p.PLNUM), MATERIAL: p.MATNR, DESCRIPTION: desc(c, p.MATNR), PLANT: plant(c, p.PLWRK), TYPE: `${p.PAART} / ${lab(dom(c, 'PLAF', 'BESKZ'), p.BESKZ)}`, QUANTITY: `${q3(n0(p.GSMNG))} ${p.MEINS}`, START: fd(p.PSTTR), FINISH: fd(p.PEDTR), OPENING: fd(p.PERTR), FIRMED: [p.AUFFX ? 'order' : '', p.STLFX ? 'components' : ''].filter(Boolean).join(', '), MRP_CONTROLLER: p.DISPO, PLANNED_AT: `${fd(plafDate(p))} ${ft((p.PSTMP || '').slice(8, 14))}`.trim(), USER: p.PUSER, ACTION: p.MDACC ? `${lab(dom(c, 'PLAF', 'MDACC'), p.MDACC)} ${fd(p.MDACD)}`.trim() : '', SALES_ORDER: unpad(p.KDAUF) });
const PLAF_COLS: [string, string][] = [['PLANNED_ORDER', 'Planned order'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['TYPE', 'Order type / procurement'], ['QUANTITY', 'Quantity'], ['START', 'Start'], ['FINISH', 'Finish'], ['OPENING', 'Opening date'], ['FIRMED', 'Firmed'], ['MRP_CONTROLLER', 'MRP controller'], ['PLANNED_AT', 'Planning time stamp (PSTMP)'], ['USER', 'User (PUSER)'], ['ACTION', 'Action'], ['SALES_ORDER', 'Sales order']];
const mdkp = (c: Ctx) => cached(c, 'MDKP', () => { c.upd(AGENT, 'Reading MRP list headers with exception counts (MDKP)...'); return rd(c, 'MDKP (MRP list headers: exception group counters, termination messages)', 'MDKP', ['DTART', 'MATNR', 'PLWRK', 'PLSCN', 'DSDAT', 'DISMM', 'DISPO', 'AUSZ1', 'AUSZ2', 'AUSZ3', 'AUSZ4', 'AUSZ5', 'AUSZ6', 'AUSZ7', 'AUSZ8', 'MSGID', 'MSGNR', 'MSGV1', 'MSGV2', 'BESKZ', 'MTART'], ''); });
const mdkpFor = (c: Ctx, m: string, w: string): Row[] => c.cache.has('MDKP') ? mdkp(c).filter(r => r.MATNR === m && r.PLWRK === w) : rd(c, `MDKP (MRP lists of ${m}/${w})`, 'MDKP', ['DTART', 'MATNR', 'PLWRK', 'PLSCN', 'DSDAT', 'DISPO', 'AUSZ1', 'AUSZ2', 'AUSZ3', 'AUSZ4', 'AUSZ5', 'AUSZ6', 'AUSZ7', 'AUSZ8', 'MSGID', 'MSGNR'], `MATNR = ${quote(m)} AND PLWRK = ${quote(w)}`);
const groupT = (c: Ctx) => cached(c, 'T458D', () => new Map(rd(c, 'T458D (exception group texts)', 'T458D', ['SELGP', 'TEXT40'], `SPRAS = ${quote(spras())}`).map(r => [r.SELGP, r.TEXT40])));
const groupMsgs = (c: Ctx) => cached(c, 'T458AB', () => {
  const t = new Map(rd(c, 'T458B (exception message texts)', 'T458B', ['AUSSL', 'AUSLT'], `SPRAS = ${quote(spras())}`).map(r => [r.AUSSL, r.AUSLT]));
  const m = new Map<string, string[]>(); for (const r of rd(c, 'T458A (exception message \u2192 group)', 'T458A', ['AUSSL', 'SELGP'], '')) { if (!m.has(r.SELGP)) m.set(r.SELGP, []); m.get(r.SELGP)!.push(`${r.AUSSL} ${t.get(r.AUSSL) || ''}`.trim()); }
  return m;
});
/** Business category of an exception group (stated rule, from the group's own SAP text). */
const groupCat = (txt: string) => /past/i.test(txt) ? 'Overdue' : /termination/i.test(txt) ? 'Failed' : /bom explosion/i.test(txt) ? 'Incomplete' : /availability/i.test(txt) ? 'Blocked / availability' : /reschedul/i.test(txt) ? 'Open (rescheduling)' : 'Open (general)';
const MRP_RULE = 'MRP exceptions are counted from the live MRP list headers (MDKP-AUSZ1\u2026AUSZ8 = number of exception messages per exception group from the last planning run, group texts T458D, messages per group T458A/T458B) and the MRP termination messages stored with the list (MDKP-MSGID/MSGNR, T100). Category per group (stated rule): "date in the past" groups = Overdue, terminations and termination messages = Failed, BOM explosion = Incomplete, availability check = Blocked / availability, rescheduling = Open (rescheduling), general = Open (general)';
function mrpRows(c: Ctx) {
  return cached(c, 'mrpRows', () => {
    const g = groupT(c); const lists = mdkp(c);
    const msgs = msgTexts(c, lists.filter(r => r.MSGID).map(r => ({ id: r.MSGID, no: r.MSGNR })));
    const rows: Record<string, any>[] = [];
    for (const r of lists) {
      for (let i = 1; i <= 8; i++) { const n = n0(r[`AUSZ${i}`]); if (n) rows.push({ CATEGORY: groupCat(g.get(String(i)) || ''), GROUP: `${i} \u2014 ${g.get(String(i)) || ''}`, MATERIAL: r.MATNR, PLANT: r.PLWRK, MRP_CONTROLLER: r.DISPO, LIST_TYPE: r.DTART === 'LP' ? `Long-term planning (scenario ${r.PLSCN})` : 'MRP', PLANNING_DATE: fd(r.DSDAT), COUNT: n, MESSAGE: '' }); }
      if (r.MSGID) rows.push({ CATEGORY: 'Failed', GROUP: 'Planning termination message', MATERIAL: r.MATNR, PLANT: r.PLWRK, MRP_CONTROLLER: r.DISPO, LIST_TYPE: r.DTART === 'LP' ? `Long-term planning (scenario ${r.PLSCN})` : 'MRP', PLANNING_DATE: fd(r.DSDAT), COUNT: 1, MESSAGE: `${r.MSGID} ${r.MSGNR}: ${fillMsg(msgs.get(`${r.MSGID}|${r.MSGNR}`) || '', [r.MSGV1, r.MSGV2])}` });
    }
    return rows;
  });
}
const MRP_COLS: [string, string][] = [['CATEGORY', 'Category'], ['GROUP', 'Exception group'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['MRP_CONTROLLER', 'MRP controller'], ['LIST_TYPE', 'Planning'], ['PLANNING_DATE', 'Planning date'], ['COUNT', 'Exception messages'], ['MESSAGE', 'Termination message']];

// ---------- BOMs, routings ----------
const mast = (c: Ctx) => cached(c, 'MAST', () => rd(c, 'MAST (material \u2192 BOM)', 'MAST', ['MATNR', 'WERKS', 'STLAN', 'STLNR', 'STLAL', 'ANDAT', 'ANNAM'], ''));
const stko = (c: Ctx) => cached(c, 'STKO', () => rd(c, 'STKO (BOM headers)', 'STKO', ['STLTY', 'STLNR', 'STLAL', 'STKOZ', 'DATUV', 'LKENZ', 'LOEKZ', 'BMENG', 'BMEIN', 'STLST', 'ANDAT', 'ANNAM', 'AEDAT', 'AENAM', 'STKTX'], `STLTY = 'M'`));
const stpo = (c: Ctx) => cached(c, 'STPO', () => { c.upd(AGENT, 'Reading BOM items (STPO)...'); return rd(c, 'STPO (BOM items)', 'STPO', ['STLNR', 'STLKN', 'STPOZ', 'IDNRK', 'MENGE', 'MEINS', 'POSTP', 'LKENZ', 'DATUV', 'AUSCH'], `STLTY = 'M'`); });
const routingTypes = (c: Ctx) => cached(c, 'plnty', () => new Map([...textMap(c, 'TCA02', ['PLNTY'], 'TXT').entries()].filter(([, v]) => /routing|recipe|reference operation/i.test(v))));
const plnstT = (c: Ctx) => textMap(c, 'T412T', ['PLNST'], 'TXT');
const steusT = (c: Ctx) => cached(c, 'T430T', () => { const m = new Map<string, string>(); for (const [k, v] of textMap(c, 'T430T', ['PLNAW', 'STEUS'], 'TXT')) { const s = k.split('|')[1]; if (!m.has(s)) m.set(s, v); } return m; });
const plko = (c: Ctx) => cached(c, 'PLKO', () => {
  c.upd(AGENT, 'Reading routing headers (PLKO) and material assignments (MAPL)...');
  const types = routingTypes(c);
  const all = rd(c, 'PLKO (task list headers)', 'PLKO', ['PLNTY', 'PLNNR', 'PLNAL', 'ZAEHL', 'DATUV', 'LOEKZ', 'STATU', 'VERWE', 'WERKS', 'KTEXT', 'ANDAT', 'ANNAM', 'AEDAT', 'AENAM', 'LOSVN', 'LOSBS', 'PLNME', 'DELKZ'], '').filter(r => types.has(r.PLNTY));
  const latest = new Map<string, Row>(); for (const r of all) { const k = `${r.PLNTY}|${r.PLNNR}|${r.PLNAL}`; if (!latest.has(k) || r.ZAEHL > latest.get(k)!.ZAEHL) latest.set(k, r); }
  return { all, latest };
});
const mapl = (c: Ctx) => cached(c, 'MAPL', () => rd(c, 'MAPL (material \u2192 routing)', 'MAPL', ['MATNR', 'WERKS', 'PLNTY', 'PLNNR', 'PLNAL', 'LOEKZ', 'ANDAT', 'AEDAT'], '').filter(r => routingTypes(c).has(r.PLNTY)));

// ---------- builders ----------
function ordersStatus(c: Ctx): Built {
  const all = orders(c);
  matTexts(c, all.map(o => o.MATNR));
  const byPhase = [...countBy(all, o => o.phase).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ STATUS: k, ORDERS: n, SHARE: pct(n, all.length) }));
  const label = c.cache.get('statusLabel') as (o: string, s: string) => string;
  const byStat = [...countBy(all.flatMap(o => [...o.stat].map(s => `${s}|${o.OBJNR}`)), x => label(x.split('|')[1], x.split('|')[0])).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ STATUS: k, ORDERS: n, SHARE: pct(n, all.length) }));
  const attention = [
    { ATTENTION: 'Open orders past their basic finish date', ORDERS: all.filter(o => overdue(c, o)).length },
    { ATTENTION: 'Material shortage (MSPT)', ORDERS: all.filter(o => o.open && o.stat.has(S.MSPT)).length },
    { ATTENTION: 'Created but not released', ORDERS: all.filter(o => o.phase === 'Created (not released)').length },
    { ATTENTION: 'Error in cost calculation (CSER)', ORDERS: all.filter(o => o.open && o.stat.has(S.CSER)).length },
    { ATTENTION: 'Release rejected (RELR)', ORDERS: all.filter(o => o.stat.has(S.RELR)).length },
    { ATTENTION: 'Material availability not checked (MANC)', ORDERS: all.filter(o => o.open && o.stat.has(S.MANC)).length },
    { ATTENTION: 'Delivered but not technically completed', ORDERS: all.filter(o => o.phase === 'Delivered').length }
  ];
  const open = all.filter(o => o.open);
  const rows = [...all].sort((a, b) => Number(b.open) - Number(a.open) || (b.GLTRP || '').localeCompare(a.GLTRP || '')).map(o => orderRow(c, o));
  return {
    sections: [
      { title: 'Production and process orders \u2014 lifecycle status', columns: [['STATUS', 'Lifecycle status'], ['ORDERS', 'Orders'], ['SHARE', 'Share']], rows: byPhase, stats: [{ label: 'Orders', value: fmt(all.length) }, { label: 'Open', value: fmt(open.length) }, { label: 'Open and overdue', value: fmt(all.filter(o => overdue(c, o)).length) }, { label: 'Latest basic finish date', value: fd(maxDate(all, 'GLTRP')) }], note: `Rule: ${ORDER_RULE}. Lifecycle = the most advanced active system status (JEST, texts TJ02T). ECC date ${fd(c.now.date)}.` },
      { title: 'Statuses needing attention', columns: [['ATTENTION', 'Status'], ['ORDERS', 'Orders']], rows: attention, note: 'Live JEST statuses and AFKO basic dates.' },
      { title: 'All active system and user statuses', columns: [['STATUS', 'Status'], ['ORDERS', 'Orders'], ['SHARE', 'Share']], rows: byStat, note: 'Live JEST (INACT blank) with TJ02T/TJ30T texts.' },
      { title: 'Production and process orders (open first)', columns: ORDER_COLS, rows, note: 'Live AUFK/AFKO/AFPO/JEST, MAKT, T003P, T001W.', pageSize: 25 }
    ],
    facts: { ecc_date: fd(c.now.date), orders: all.length, open: open.length, by_lifecycle: byPhase, attention, statuses: byStat.slice(0, 15), latest_open: rows.slice(0, 12) }
  };
}

function plafToday(c: Ctx): Built {
  const all = plaf(c); const today = c.now.date;
  const touched = (p: Row) => [plafDate(p), valid(p.MDACD) ? p.MDACD : ''].filter(Boolean);
  let day = today; let rows = all.filter(p => touched(p).includes(today)); let fallback = false;
  if (!rows.length) { fallback = true; day = all.flatMap(touched).filter(d => d <= today).sort().reverse()[0] || ''; rows = all.filter(p => touched(p).includes(day)); }
  matTexts(c, rows.map(p => p.MATNR));
  const out = rows.map(p => plafRow(c, p));
  const users = [...countBy(rows, p => p.PUSER || '(not recorded in PLAF-PUSER)').entries()].map(([u, n]) => ({ USER: u, PLANNED_ORDERS: n }));
  const procs = [...countBy(rows, p => `${p.PAART} / ${lab(dom(c, 'PLAF', 'BESKZ'), p.BESKZ)}${p.MDACC ? ` / action ${lab(dom(c, 'PLAF', 'MDACC'), p.MDACC)}` : ''}${p.KDAUF ? ' / sales-order MRP' : ''}`).entries()].map(([k, n]) => ({ PROCESS: k, PLANNED_ORDERS: n }));
  const label = fallback ? `none created or changed today (${fd(today)}); the latest day with planned order activity is ${fd(day)}` : `today, ${fd(today)}`;
  return {
    sections: [
      { title: `Planned orders created or changed \u2014 ${label}`, columns: PLAF_COLS, rows: out, stats: [{ label: 'Planned orders (all)', value: fmt(all.length) }, { label: 'Created/changed today', value: fmt(all.filter(p => touched(p).includes(today)).length) }, { label: `On ${fd(day)}`, value: fmt(rows.length) }], note: `Live PLAF (${fmt(all.length)} planned orders). ECC records no change documents for planned orders (CDHDR has no object class PLAF entries); creation/change evidence = PLAF planning time stamp PSTMP, action date MDACD with action MDACC, user PUSER. ECC date ${fd(today)}.`, pageSize: 25 },
      { title: 'Responsible users', columns: [['USER', 'User'], ['PLANNED_ORDERS', 'Planned orders']], rows: users, note: 'PLAF-PUSER (empty when the order was created by the MRP run).' },
      { title: 'Responsible processes', columns: [['PROCESS', 'Order type / procurement / action'], ['PLANNED_ORDERS', 'Planned orders']], rows: procs, note: 'PLAF-PAART, BESKZ (DD07T), MDACC.' }
    ],
    facts: { ecc_date: fd(today), scope: label, records: out.slice(0, 20), users, processes: procs }
  };
}

function mrpExceptions(c: Ctx): Built {
  const rows = mrpRows(c); const today = c.now.date;
  matTexts(c, rows.map(r => r.MATERIAL)); for (const r of rows) r.DESCRIPTION = desc(c, r.MATERIAL);
  const cat = [...countBy(rows, r => r.CATEGORY).entries()].map(([k]) => ({ CATEGORY: k, MESSAGES: rows.filter(r => r.CATEGORY === k).reduce((a, r) => a + r.COUNT, 0), MATERIALS: new Set(rows.filter(r => r.CATEGORY === k).map(r => `${r.MATERIAL}|${r.PLANT}`)).size })).sort((a, b) => b.MESSAGES - a.MESSAGES);
  const gm = groupMsgs(c);
  const groups = [...countBy(rows, r => r.GROUP).entries()].map(([k]) => ({ GROUP: k, MESSAGES: rows.filter(r => r.GROUP === k).reduce((a, r) => a + r.COUNT, 0), CONTAINS: gm.get(k.split(' ')[0])?.join('; ') || '' })).sort((a, b) => b.MESSAGES - a.MESSAGES);
  const latestRun = maxDate(mdkp(c), 'DSDAT');
  const live = [
    ...plaf(c).filter(p => valid(p.PSTTR) && p.PSTTR < today).map(p => ({ CATEGORY: 'Overdue', OBJECT: `Planned order ${unpad(p.PLNUM)}`, MATERIAL: p.MATNR, PLANT: p.PLWRK, DETAIL: `start date ${fd(p.PSTTR)} is ${fmt(days(p.PSTTR, today))} days in the past; not converted` })),
    ...orders(c).filter(o => overdue(c, o)).map(o => ({ CATEGORY: 'Overdue', OBJECT: `Order ${unpad(o.AUFNR)}`, MATERIAL: o.MATNR, PLANT: o.WERKS, DETAIL: `basic finish ${fd(o.GLTRP)} passed ${fmt(days(o.GLTRP, today))} days ago; status ${o.phase}` })),
    ...orders(c).filter(o => o.open && o.stat.has(S.MSPT)).map(o => ({ CATEGORY: 'Blocked / availability', OBJECT: `Order ${unpad(o.AUFNR)}`, MATERIAL: o.MATNR, PLANT: o.WERKS, DETAIL: 'system status MSPT (material shortage)' }))
  ];
  return {
    sections: [
      { title: 'MRP exceptions by category (latest planning run per material)', columns: [['CATEGORY', 'Category'], ['MESSAGES', 'Exception messages'], ['MATERIALS', 'Material/plant combinations']], rows: cat, stats: [{ label: 'MRP lists (MDKP)', value: fmt(mdkp(c).length) }, { label: 'Lists with exceptions', value: fmt(new Set(rows.map(r => `${r.MATERIAL}|${r.PLANT}|${r.LIST_TYPE}`)).size) }, { label: 'Exception messages', value: fmt(rows.reduce((a, r) => a + r.COUNT, 0)) }, { label: 'Latest planning run', value: fd(latestRun) }], note: `${MRP_RULE}. The exceptions are those of each material's last planning run; the latest run in ECC is ${fd(latestRun)} (ECC date ${fd(today)}).` },
      { title: 'Exception groups and the SAP messages they contain', columns: [['GROUP', 'Exception group'], ['MESSAGES', 'Messages'], ['CONTAINS', 'Exception messages in the group']], rows: groups, note: 'Live T458D/T458A/T458B.' },
      { title: 'MRP exceptions per material and plant', columns: MRP_COLS, rows: sortDesc(rows, r => r.COUNT).map(clean), note: 'Live MDKP, MAKT, T100.', pageSize: 25 },
      { title: `Exceptions re-checked against today's ECC date (${fd(today)})`, columns: [['CATEGORY', 'Category'], ['OBJECT', 'Object'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['DETAIL', 'Detail']], rows: live, note: 'Rule-based on live PLAF (start date in the past = SAP exception 06/T3 logic) and production orders (open past basic finish, MSPT).', pageSize: 25 }
    ],
    facts: { ecc_date: fd(today), latest_planning_run: fd(latestRun), by_category: cat, groups, top: sortDesc(rows, r => r.COUNT).slice(0, 12).map(clean), rechecked_today: { count: live.length, examples: live.slice(0, 8) } }
  };
}

function mrpCount(c: Ctx): Built {
  const rows = mrpRows(c); const counts = rowCounts(['MDKP']);
  const f = parseFilters(c);
  const match = rows.filter(r => (!f.werks || r.PLANT === f.werks) && (!f.matnr || r.MATERIAL === f.matnr));
  matTexts(c, match.slice(0, 100).map(r => r.MATERIAL)); for (const r of match.slice(0, 100)) r.DESCRIPTION = desc(c, r.MATERIAL);
  const total = match.reduce((a, r) => a + r.COUNT, 0);
  const by = (name: string, key: (r: Record<string, any>) => string) => [...countBy(match, key).keys()].map(k => ({ BREAKDOWN: name, VALUE: k, MESSAGES: match.filter(r => key(r) === k).reduce((a, r) => a + r.COUNT, 0), ROWS: match.filter(r => key(r) === k).length })).sort((a, b) => b.MESSAGES - a.MESSAGES);
  const filters = [f.werks ? `plant ${f.werks}` : '', f.matnr ? `material ${f.matnr}` : ''].filter(Boolean).join(', ') || 'all MRP lists';
  return {
    sections: [
      { title: `Complete count of matching MRP exceptions \u2014 ${filters}`, columns: [['BREAKDOWN', 'Breakdown'], ['VALUE', 'Value'], ['MESSAGES', 'Exception messages'], ['ROWS', 'Material/group rows']], rows: [...by('Category', r => r.CATEGORY), ...by('Exception group', r => r.GROUP), ...by('Plant', r => r.PLANT).slice(0, 30), ...by('MRP controller', r => r.MRP_CONTROLLER || '(none)').slice(0, 30)], stats: [{ label: 'Exception messages', value: fmt(total) }, { label: 'Material/group rows', value: fmt(match.length) }, { label: 'Materials with exceptions', value: fmt(new Set(match.map(r => `${r.MATERIAL}|${r.PLANT}`)).size) }, { label: 'MDKP rows read / table total', value: `${fmt(mdkp(c).length)} / ${fmt(counts.get('MDKP') || 0)}` }, { label: 'Rows listed below', value: `${fmt(Math.min(100, match.length))} of ${fmt(match.length)}` }], note: `The count runs over every MDKP row read from ECC (cross-checked with the table total from EM_GET_NUMBER_OF_ENTRIES); only the list below is limited to the first 100. ${MRP_RULE}. ECC date ${fd(c.now.date)}.` },
      { title: `First 100 of ${fmt(match.length)} matching exception rows (most messages first)`, columns: MRP_COLS, rows: sortDesc(match, r => r.COUNT).slice(0, 100).map(clean), note: 'Live MDKP.', pageSize: 25 }
    ],
    facts: { filters, total_messages: total, rows: match.length, mdkp_rows_read: mdkp(c).length, mdkp_table_total: counts.get('MDKP') || 0, by_category: by('Category', r => r.CATEGORY) }
  };
}

function bomData(c: Ctx) {
  return cached(c, 'bomData', () => {
    const heads = stko(c); const items = stpo(c); const links = mast(c);
    const latest = new Map<string, Row>(); for (const h of heads) { const k = `${h.STLNR}|${h.STLAL}`; if (!latest.has(k) || h.STKOZ > latest.get(k)!.STKOZ) latest.set(k, h); }
    const itemsBy = new Map<string, Row[]>(); for (const i of items) { if (!itemsBy.has(i.STLNR)) itemsBy.set(i.STLNR, []); itemsBy.get(i.STLNR)!.push(i); }
    const useOrders = countBy(orders(c).filter(o => o.STLNR), o => o.STLNR);
    const openOrders = countBy(orders(c).filter(o => o.STLNR && o.open), o => o.STLNR);
    const rows = links.map(l => {
      const h = latest.get(`${l.STLNR}|${l.STLAL}`); const its = (itemsBy.get(l.STLNR) || []).filter(i => !i.LKENZ);
      const f: string[] = [];
      if (!h) f.push('Missing BOM header (STKO)');
      if (h?.LOEKZ || h?.LKENZ) f.push('BOM flagged for deletion');
      if (h && h.STLST && h.STLST !== '01') f.push(`Status ${lab(stlstT(c), h.STLST)}`);
      if (!its.length) f.push('No active items');
      const bad = its.filter(i => i.POSTP === 'L' && i.IDNRK && (!mara(c).has(i.IDNRK) || mara(c).get(i.IDNRK)?.LVORM));
      if (bad.length) f.push(`${bad.length} component(s) missing or flagged for deletion (e.g. ${bad[0].IDNRK})`);
      const zero = its.filter(i => !n0(i.MENGE)); if (zero.length) f.push(`${zero.length} item(s) with zero quantity`);
      const hm = mara(c).get(l.MATNR); if (!hm) f.push('Header material missing (MARA)'); else if (hm.LVORM) f.push('Header material flagged for deletion');
      const base = n0(h?.BMENG) || 1; let v = 0; let cur = ''; let priced = 0;
      for (const i of its.filter(x => x.POSTP === 'L' && x.IDNRK)) { const p = priceOf(c, i.IDNRK, l.WERKS); if (p) { v += p.price * n0(i.MENGE); cur = cur || p.cur; priced++; } }
      const age = h && valid(h.ANDAT) ? days(h.ANDAT, c.now.date) : 0;
      return { MATERIAL: l.MATNR, DESCRIPTION: '', PLANT: plant(c, l.WERKS), USAGE: lab(stlanT(c), l.STLAN), BOM: `${unpad(l.STLNR)}/${l.STLAL}`, STATUS: h ? lab(stlstT(c), h.STLST) : '', BASE_QTY: h ? `${q3(n0(h.BMENG))} ${h.BMEIN}` : '', ITEMS: its.length, COMPONENT_VALUE: cur ? amt(v, cur) : '', VALUE_COVERAGE: its.length ? `${priced} of ${its.filter(x => x.POSTP === 'L').length} stock items priced` : '', ORDERS: useOrders.get(l.STLNR) || 0, OPEN_ORDERS: openOrders.get(l.STLNR) || 0, CREATED: h ? `${fd(h.ANDAT)} ${h.ANNAM}`.trim() : '', AGE_DAYS: age, FINDINGS: f.join('; '), _v: v / base, _cur: cur, _f: f.length, _o: useOrders.get(l.STLNR) || 0 };
    });
    const mv = Math.max(1, ...rows.map(r => r._v)), mo = Math.max(1, ...rows.map(r => r._o)), ma = Math.max(1, ...rows.map(r => r.AGE_DAYS)), mf = Math.max(1, ...rows.map(r => r._f));
    for (const r of rows as any[]) r.SCORE = Math.round(40 * r._v / mv + 25 * r._o / mo + 15 * r.AGE_DAYS / ma + 20 * r._f / mf);
    return { rows: sortDesc(rows as any[], r => r.SCORE), heads: latest, items, links };
  });
}
function bomTop(c: Ctx): Built {
  const d = bomData(c); const top = d.rows.slice(0, 20);
  matTexts(c, top.map(r => r.MATERIAL)); for (const r of top) r.DESCRIPTION = desc(c, r.MATERIAL);
  const cat = countBy(d.rows.flatMap(r => String(r.FINDINGS).split('; ').filter(Boolean).map((x: string) => x.replace(/\d+ (component|item)\(s\)/, 'N $1(s)').replace(/ \(e\.g\..*$/, ''))), x => x);
  return {
    sections: [
      { title: 'Top 20 BOMs by business impact, value, volume, age and severity', columns: [['SCORE', 'Score'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['USAGE', 'BOM usage'], ['BOM', 'BOM / alt.'], ['STATUS', 'BOM status'], ['BASE_QTY', 'Base quantity'], ['ITEMS', 'Active items'], ['COMPONENT_VALUE', 'Component value per base qty'], ['VALUE_COVERAGE', 'Priced'], ['ORDERS', 'Production orders'], ['OPEN_ORDERS', 'Open orders'], ['CREATED', 'Created'], ['AGE_DAYS', 'Age (days)'], ['FINDINGS', 'Findings']], rows: top.map(clean), stats: [{ label: 'Material BOMs (MAST links)', value: fmt(d.links.length) }, { label: 'BOM items (STPO)', value: fmt(d.items.length) }, { label: 'BOMs with findings', value: fmt(d.rows.filter(r => r.FINDINGS).length) }], note: `Every material BOM in live MAST/STKO/STPO. Score (stated rule): 40 \u00d7 component value/highest + 25 \u00d7 production orders using the BOM/highest + 15 \u00d7 age/oldest + 20 \u00d7 findings/most. Component value = \u03a3 item quantity \u00d7 MBEW price (company-code currency, not converted). ECC date ${fd(c.now.date)}.` },
      { title: 'BOM findings across all BOMs', columns: [['FINDING', 'Finding'], ['BOMS', 'BOMs']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ FINDING: k, BOMS: n })), note: 'Live STKO/STPO/MARA, T415T.' }
    ],
    facts: { boms: d.links.length, items: d.items.length, top_20: top.map(r => ({ SCORE: r.SCORE, MATERIAL: r.MATERIAL, DESCRIPTION: r.DESCRIPTION, PLANT: r.PLANT, BOM: r.BOM, STATUS: r.STATUS, ITEMS: r.ITEMS, COMPONENT_VALUE: r.COMPONENT_VALUE, ORDERS: r.ORDERS, AGE_DAYS: r.AGE_DAYS, FINDINGS: r.FINDINGS })), findings: Object.fromEntries(cat) }
  };
}

function ordersCompare(c: Ctx): Built {
  const all = orders(c).filter(o => valid(o.ERDAT) || valid(o.GSTRP));
  const thisW = weekStart(c.now.date), lastW = addDays(thisW, -7);
  const inW = (d: string, w: string) => valid(d) && d >= w && d <= addDays(w, 6);
  const key = (o: Order) => valid(o.GSTRP) ? o.GSTRP : o.ERDAT;
  let cw = thisW, pw = lastW;
  let label = `this week (${fd(thisW)}\u2013${fd(c.now.date)}) vs last week (${fd(lastW)}\u2013${fd(addDays(lastW, 6))})`;
  const pick = (w: string) => all.filter(o => inW(key(o), w) || inW(o.ERDAT, w));
  let cur = pick(cw), prev = pick(pw);
  if (!cur.length && !prev.length) {
    const latest = all.map(key).filter(d => d <= c.now.date).sort().reverse()[0] || '';
    cw = weekStart(latest); const earlier = all.map(key).filter(d => d < cw).sort().reverse()[0] || ''; pw = earlier ? weekStart(earlier) : addDays(cw, -7);
    cur = pick(cw); prev = pick(pw);
    label = `no production orders started or created this week or last week; latest week with orders (${fd(cw)}) vs the previous week with orders (${fd(pw)})`;
  }
  matTexts(c, [...cur, ...prev].map(o => o.MATNR));
  const dims: [string, (o: Order) => string][] = [['Plant', o => plant(c, o.WERKS)], ['Order type', o => orderType(c, o)], ['Material', o => `${o.MATNR} ${desc(c, o.MATNR)}`.trim()], ['Lifecycle status', o => o.phase], ['MRP controller', o => o.DISPO || '(none)'], ['Created by', o => o.ERNAM || '(none)']];
  const rows = dims.flatMap(([d, f]) => { const a = countBy(cur, f), b = countBy(prev, f); return [...new Set([...a.keys(), ...b.keys()])].map(k => ({ DIMENSION: d, VALUE: k, CURRENT: a.get(k) || 0, PREVIOUS: b.get(k) || 0, CHANGE: (a.get(k) || 0) - (b.get(k) || 0) })); }).sort((x, y) => Math.abs(y.CHANGE) - Math.abs(x.CHANGE));
  const qty = (rs: Order[]) => rs.reduce((a, o) => a + o.QTY, 0);
  const weekly = [...countBy(all, o => weekStart(key(o))).entries()].filter(([w]) => w <= c.now.date).sort().reverse().slice(0, 12).map(([w, n]) => ({ WEEK: fd(w), ORDERS: n }));
  return {
    sections: [
      { title: `Production orders \u2014 ${label}`, columns: [['DIMENSION', 'Dimension'], ['VALUE', 'Value'], ['CURRENT', 'Current week'], ['PREVIOUS', 'Previous week'], ['CHANGE', 'Change']], rows, stats: [{ label: 'Orders current / previous', value: `${fmt(cur.length)} / ${fmt(prev.length)}` }, { label: 'Order quantity current / previous', value: `${q3(qty(cur))} / ${q3(qty(prev))}` }, { label: 'Open now (current week orders)', value: fmt(cur.filter(o => o.open).length) }], note: `A week's orders = orders whose basic start date (AFKO-GSTRP) or creation date (AUFK-ERDAT) falls in that week. Rule: ${ORDER_RULE}. ECC date ${fd(c.now.date)}.` },
      { title: 'Orders in the compared weeks', columns: [['WEEK', 'Week'], ...ORDER_COLS], rows: [...cur.map(o => ({ WEEK: 'Current', ...orderRow(c, o) })), ...prev.map(o => ({ WEEK: 'Previous', ...orderRow(c, o) }))], note: 'Live AUFK/AFKO/AFPO/JEST.', pageSize: 25 },
      { title: 'Orders per week (latest weeks with orders)', columns: [['WEEK', 'Week starting'], ['ORDERS', 'Orders']], rows: weekly, note: 'By basic start date (else creation date).' }
    ],
    facts: { comparison: label, current: cur.length, previous: prev.length, largest_changes: rows.filter(r => r.CHANGE).slice(0, 15), recent_weeks: weekly }
  };
}

function plafMonth(c: Ctx): Built {
  const all = plaf(c);
  const thisM = monthStart(c.now.date), lastM = monthStart(addDays(thisM, -1));
  const mOf = (p: Row) => plafDate(p).slice(0, 6);
  let m1 = thisM.slice(0, 6), m2 = lastM.slice(0, 6);
  let label = `this month (${ym(thisM)}) vs last month (${ym(lastM)})`;
  if (!all.some(p => [m1, m2].includes(mOf(p)))) {
    const months = [...new Set(all.map(mOf))].filter(x => /^\d{6}$/.test(x) && x !== '000000' && x <= c.now.date.slice(0, 6)).sort().reverse();
    [m1, m2] = [months[0] || '', months[1] || ''];
    label = `no planned orders planned this month or last month; latest month with planned orders (${m1 ? ym(m1 + '01') : '-'}) vs the previous month with planned orders (${m2 ? ym(m2 + '01') : '-'})`;
  }
  const a = all.filter(p => mOf(p) === m1), b = all.filter(p => mOf(p) === m2);
  matTexts(c, [...a, ...b].map(p => p.MATNR));
  const dims: [string, (p: Row) => string][] = [['Plant', p => plant(c, p.PLWRK)], ['Material', p => `${p.MATNR} ${desc(c, p.MATNR)}`.trim()], ['Order type', p => p.PAART], ['Procurement', p => lab(dom(c, 'PLAF', 'BESKZ'), p.BESKZ)], ['MRP controller', p => p.DISPO || '(none)'], ['Firmed', p => p.AUFFX ? 'Firmed' : 'Not firmed']];
  const rows = dims.flatMap(([d, f]) => { const x = countBy(a, f), y = countBy(b, f); return [...new Set([...x.keys(), ...y.keys()])].map(k => ({ DIMENSION: d, VALUE: k, CURRENT: x.get(k) || 0, PREVIOUS: y.get(k) || 0, CHANGE: (x.get(k) || 0) - (y.get(k) || 0) })); });
  const qty = (rs: Row[]) => rs.reduce((s, p) => s + n0(p.GSMNG), 0);
  const monthly = [...countBy(all, mOf).entries()].filter(([k]) => /^\d{6}$/.test(k)).sort().slice(-24).map(([k, n]) => ({ MONTH: ym(k + '01'), PLANNED_ORDERS: n, QUANTITY: q3(all.filter(p => mOf(p) === k).reduce((s, p) => s + n0(p.GSMNG), 0)) }));
  return {
    sections: [
      { title: `Planned orders \u2014 ${label}`, columns: [['DIMENSION', 'Dimension'], ['VALUE', 'Value'], ['CURRENT', 'Current'], ['PREVIOUS', 'Previous'], ['CHANGE', 'Change']], rows, stats: [{ label: 'Planned orders current / previous', value: `${fmt(a.length)} / ${fmt(b.length)}` }, { label: 'Quantity current / previous', value: `${q3(qty(a))} / ${q3(qty(b))}` }, { label: 'All planned orders (complete dataset)', value: fmt(all.length) }], note: `Complete live PLAF (${fmt(all.length)} planned orders); month = date of the planning time stamp PSTMP (when MRP or the planner created/last planned the order). ECC date ${fd(c.now.date)}.` },
      { title: 'Planned orders in the compared months', columns: [['PERIOD', 'Period'], ...PLAF_COLS], rows: [...a.map(p => ({ PERIOD: 'Current', ...plafRow(c, p) })), ...b.map(p => ({ PERIOD: 'Previous', ...plafRow(c, p) }))], note: 'Live PLAF.', pageSize: 25 },
      { title: 'Planned orders per month', columns: [['MONTH', 'Month'], ['PLANNED_ORDERS', 'Planned orders'], ['QUANTITY', 'Quantity']], rows: monthly, note: 'By PSTMP date.' }
    ],
    facts: { comparison: label, current: a.length, previous: b.length, changes: rows.filter(r => r.CHANGE).slice(0, 20), monthly }
  };
}

function routingObject(c: Ctx): Built {
  const { latest } = plko(c); const links = mapl(c); const f = parseFilters(c); const n = nums(c.query);
  const tokens = (c.query.match(/\b[A-Z0-9][A-Z0-9_\-]{2,17}\b/g) || []).map(t => t.toUpperCase());
  const matHit = [f.matnr, ...tokens].find(t => t && /\d/.test(t) && links.some(l => l.MATNR === t || l.MATNR === t.padStart(18, '0')));
  const ord = n.map(x => x.padStart(12, '0')).map(x => ordersByNo(c).get(x)).find(Boolean);
  const grp = !matHit && !ord ? n.map(x => x.padStart(8, '0')).find(x => [...latest.values()].some(h => h.PLNNR === x)) : undefined;
  let keys: string[] = []; let reason = '';
  if (ord) { keys = [`${ord.PLNTY}|${ord.PLNNR}|${ord.PLNAL}`]; reason = `production order ${unpad(ord.AUFNR)} named in the question (its routing)`; }
  else if (matHit) { const m = links.some(l => l.MATNR === matHit) ? matHit : matHit.padStart(18, '0'); keys = links.filter(l => l.MATNR === m).map(l => `${l.PLNTY}|${l.PLNNR}|${l.PLNAL}`); reason = `material ${matHit} named in the question`; }
  else if (grp) { keys = [...latest.keys()].filter(k => k.split('|')[1] === grp); reason = `routing group ${unpad(grp)} named in the question`; }
  else {
    const o = [...orders(c)].filter(x => x.PLNNR).sort((a, b) => (b.GSTRP || '').localeCompare(a.GSTRP || ''))[0];
    keys = o ? [`${o.PLNTY}|${o.PLNNR}|${o.PLNAL}`] : [];
    reason = o ? `no object was named, so the routing of the most recent production order (${unpad(o.AUFNR)}, material ${o.MATNR}) was selected \u2014 name a material, routing group or order to choose another` : 'no object was named and no production order has a routing';
  }
  keys = [...new Set(keys)];
  const heads = keys.map(k => latest.get(k)).filter(Boolean) as Row[];
  const plpo = heads.length ? rd(c, 'PLPO (routing operations)', 'PLPO', ['PLNTY', 'PLNNR', 'PLNKN', 'VORNR', 'ARBID', 'STEUS', 'LTXA1', 'LOEKZ', 'WERKS', 'VGW01', 'VGE01', 'BMSCH', 'DATUV'], `PLNTY = ${quote(heads[0].PLNTY)} AND PLNNR = ${quote(heads[0].PLNNR)}`) : [];
  const plas = heads.length ? rd(c, 'PLAS (operation \u2192 alternative assignment)', 'PLAS', ['PLNTY', 'PLNNR', 'PLNAL', 'PLNKN', 'LOEKZ'], `PLNTY = ${quote(heads[0].PLNTY)} AND PLNNR = ${quote(heads[0].PLNNR)}`) : [];
  const st = plnstT(c); const ty = routingTypes(c);
  const mats = links.filter(l => keys.includes(`${l.PLNTY}|${l.PLNNR}|${l.PLNAL}`));
  matTexts(c, mats.map(m => m.MATNR));
  const hdr = heads.map(h => ({ ROUTING: `${h.PLNTY} ${unpad(h.PLNNR)}/${h.PLNAL}`, TYPE: lab(ty, h.PLNTY), DESCRIPTION: h.KTEXT, PLANT: plant(c, h.WERKS), STATUS: lab(st, h.STATU), USAGE: lab(verweT(c), h.VERWE), VALID_FROM: fd(h.DATUV), LOT_SIZE: `${q3(n0(h.LOSVN))}\u2013${q3(n0(h.LOSBS))} ${h.PLNME}`, DELETION: h.LOEKZ || h.DELKZ ? 'flagged for deletion' : '', CREATED: `${fd(h.ANDAT)} ${h.ANNAM}`, CHANGED: `${fd(h.AEDAT)} ${h.AENAM}`.trim(), MATERIALS: mats.filter(m => m.PLNNR === h.PLNNR && m.PLNAL === h.PLNAL).map(m => `${m.MATNR} ${desc(c, m.MATNR)}`.trim()).join('; ') }));
  const opRows = plpo.filter(p => !heads[0] || plas.some(a => a.PLNKN === p.PLNKN && keys.includes(`${a.PLNTY}|${a.PLNNR}|${a.PLNAL}`))).sort((a, b) => a.VORNR.localeCompare(b.VORNR)).map(p => { const w = wcs(c).get(p.ARBID); return { OPERATION: p.VORNR, TEXT: p.LTXA1, WORK_CENTER: wcLabel(c, p.ARBID), CONTROL_KEY: lab(steusT(c), p.STEUS), STANDARD_VALUE: n0(p.VGW01) ? `${q3(n0(p.VGW01))} ${p.VGE01} per ${q3(n0(p.BMSCH))}` : '', STATUS: [p.LOEKZ ? 'operation flagged for deletion' : 'active', w?.LVORM ? 'work center flagged for deletion' : '', w?.XSPRR ? 'work center locked' : ''].filter(Boolean).join('; ') }; });
  const expl = [
    ...[...new Set(heads.map(h => h.STATU))].map(s => ({ STATUS: `Routing status ${lab(st, s)}`, MEANING: `The routing status (PLKO-STATU) controls where the routing may be used: "${st.get(s) || s}". Only routings with a status released for orders can be selected when a production order is created; costing uses the status released for costing.` })),
    ...[...new Set(heads.map(h => h.VERWE))].map(v => ({ STATUS: `Usage ${lab(verweT(c), v)}`, MEANING: `Task list usage (PLKO-VERWE, T411T) defines the business area that may use the routing: "${verweT(c).get(v) || v}".` })),
    ...(heads.some(h => h.LOEKZ || h.DELKZ) ? [{ STATUS: 'Deletion flag', MEANING: 'The routing is flagged for deletion and is no longer selected for new orders.' }] : []),
    ...(opRows.some(o => /locked|deletion/.test(o.STATUS)) ? [{ STATUS: 'Work center locked / flagged for deletion', MEANING: 'At least one operation points to a work center that is locked (CRHD-XSPRR) or flagged for deletion (CRHD-LVORM); scheduling and new orders using it will fail or need a different work center.' }] : [])
  ];
  return {
    sections: [
      { title: `Routings \u2014 ${reason}`, columns: [['ROUTING', 'Routing'], ['TYPE', 'Task list type'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['STATUS', 'Status'], ['USAGE', 'Usage'], ['VALID_FROM', 'Valid from'], ['LOT_SIZE', 'Lot size range'], ['DELETION', 'Deletion'], ['CREATED', 'Created'], ['CHANGED', 'Changed'], ['MATERIALS', 'Assigned materials']], rows: hdr, stats: [{ label: 'Routings found', value: fmt(hdr.length) }, { label: 'Operations', value: fmt(opRows.length) }], note: `Live PLKO (latest change counter), MAPL, PLAS/PLPO, CRHD/CRTX; task list types TCA02, status texts T412T, usage T411T, control keys T430T. ECC date ${fd(c.now.date)}.` },
      { title: 'Operations', columns: [['OPERATION', 'Operation'], ['TEXT', 'Text'], ['WORK_CENTER', 'Work center'], ['CONTROL_KEY', 'Control key'], ['STANDARD_VALUE', 'Standard value 1'], ['STATUS', 'Status']], rows: opRows, note: 'Live PLPO/PLAS.', pageSize: 25 },
      { title: 'What each status means (plain language)', columns: [['STATUS', 'Status'], ['MEANING', 'Meaning']], rows: expl, note: 'Built from the ECC texts of each status.' }
    ],
    facts: { selection: reason, routings: hdr, operations: opRows.slice(0, 20), explanations: expl },
    style: 'explain'
  };
}

function selectOrder(c: Ctx, prefer: (o: Order) => number): { o?: Order; reason: string } {
  const n = nums(c.query).map(x => x.padStart(12, '0'));
  const hit = n.map(x => ordersByNo(c).get(x)).find(Boolean);
  if (hit) return { o: hit, reason: `order ${unpad(hit.AUFNR)} named in the question` };
  const o = sortDesc(orders(c), prefer)[0];
  return { o, reason: o ? '' : 'no production orders in ECC' };
}

function trace(c: Ctx): Built {
  const conf = afru(c); const gr = mseGr(c);
  const { o, reason: r0 } = selectOrder(c, x => (x.phase === 'Deleted' ? 0 : 8) + (conf.some(f => f.AUFNR === x.AUFNR) ? 4 : 0) + (gr.some(g => g.AUFNR === x.AUFNR) ? 2 : 0) + (x.PLNUM ? 1 : 0) + Number((x.GSTRP || '0').slice(0, 8)) / 1e9);
  const reason = r0 || 'no order was named, so the most recent order (not deleted) with confirmations, goods movements and operations was selected';
  if (!o) return { sections: [{ title: 'No production order found', columns: [['INFO', 'Info']], rows: [{ INFO: reason }], note: 'Live AUFK.' }], facts: { reason } };
  matTexts(c, [o.MATNR]);
  const opl = ops(c).filter(x => x.AUFPL === o.AUFPL); const comps = resb(c).filter(x => x.RSNUM === o.RSNUM);
  const p = o.PLNUM ? plaf(c).find(x => x.PLNUM === o.PLNUM) : undefined;
  const lists = mdkpFor(c, o.MATNR, o.WERKS); const g = groupT(c);
  const crco = rdIn(c, 'CRCO (work center \u2192 cost center)', 'CRCO', ['OBJID', 'KOKRS', 'KOSTL', 'BEGDA', 'ENDDA', 'LSTAR'], 'OBJID', opl.map(x => x.ARBID), `OBJTY = 'A'`);
  const kako = new Map(rdIn(c, 'KAKO (capacity headers)', 'KAKO', ['KAPID', 'NAME', 'KAPAR', 'NGRAD', 'AZNOR'], 'KAPID', opl.map(x => wcs(c).get(x.ARBID)?.KAPID || '').filter(x => n0(x))).map(r => [r.KAPID, r]));
  const chain: Record<string, string | number>[] = [
    ...(o.PLNUM ? [{ STEP: '1. Planned order', OBJECT: unpad(o.PLNUM), DATE: p ? fd(p.PSTTR) : '', STATUS: p ? 'still exists in PLAF' : 'converted (no longer in PLAF)', DETAIL: p ? `${q3(n0(p.GSMNG))} ${p.MEINS}, ${p.PAART}` : 'AFPO-PLNUM reference' }] : []),
    { STEP: '2. Production order', OBJECT: `${unpad(o.AUFNR)} (${orderType(c, o)})`, DATE: `${fd(o.GSTRP)} \u2192 ${fd(o.GLTRP)}`, STATUS: o.statusText, DETAIL: `${o.MATNR} ${desc(c, o.MATNR)}, ${q3(o.QTY)} ${o.UNIT}, delivered ${q3(o.GR)}, plant ${o.WERKS}, created ${fd(o.ERDAT)} by ${o.ERNAM}` },
    ...(lists.length ? lists.map(m => ({ STEP: '3. MRP list of the material', OBJECT: `${m.MATNR} / ${m.PLWRK}${m.DTART === 'LP' ? ` (LTP ${m.PLSCN})` : ''}`, DATE: fd(m.DSDAT), STATUS: [1, 2, 3, 4, 5, 6, 7, 8].filter(i => n0(m[`AUSZ${i}`])).map(i => `${n0(m[`AUSZ${i}`])} \u00d7 ${g.get(String(i))}`).join('; ') || 'no exceptions', DETAIL: m.MSGID ? `termination message ${m.MSGID} ${m.MSGNR}` : `MRP controller ${m.DISPO}` })) : [{ STEP: '3. MRP list of the material', OBJECT: `${o.MATNR} / ${o.WERKS}`, DATE: '', STATUS: 'no MRP list in MDKP', DETAIL: '' }]),
    ...opl.map(x => { const w = wcs(c).get(x.ARBID); const cc = crco.filter(r => r.OBJID === x.ARBID); const k = kako.get(w?.KAPID || ''); return { STEP: '4. Operation / work center', OBJECT: `${x.VORNR} ${x.LTXA1}`.trim(), DATE: '', STATUS: [w ? '' : 'work center not found', w?.LVORM ? 'work center flagged for deletion' : '', w?.XSPRR ? 'work center locked' : '', x.LOEKZ ? 'operation deleted' : ''].filter(Boolean).join('; ') || 'ok', DETAIL: `${wcLabel(c, x.ARBID)}; category ${lab(wcCatT(c), w?.VERWE || '')}; cost center ${cc.map(r => `${r.KOKRS}/${unpad(r.KOSTL)} (${fd(r.BEGDA)}\u2013${fd(r.ENDDA)})`).join(', ') || 'none'}; capacity ${k ? `${k.NAME} ${k.KAPAR}, utilization ${k.NGRAD}%` : 'none'}; control key ${x.STEUS}` }; }),
    ...comps.map(x => ({ STEP: '5. Component', OBJECT: `${x.MATNR} (item ${x.RSPOS})`, DATE: fd(x.BDTER), STATUS: x.XLOEK ? 'deleted' : x.KZEAR ? 'final issue' : n0(x.ENMNG) ? 'partially issued' : 'open', DETAIL: `required ${q3(n0(x.BDMNG))} ${x.MEINS}, withdrawn ${q3(n0(x.ENMNG))}, plant ${x.WERKS}/${x.LGORT}` })),
    ...conf.filter(f => f.AUFNR === o.AUFNR).map(f => ({ STEP: '6. Confirmation', OBJECT: `${f.RUECK}/${unpad(f.RMZHL)} op ${f.VORNR}`, DATE: fd(f.BUDAT), STATUS: f.STOKZ ? 'reversed' : n0(f.STZHL) ? 'reversal document' : f.AUERU ? 'final' : 'partial', DETAIL: `yield ${q3(n0(f.LMNGA))}, scrap ${q3(n0(f.XMNGA))}, rework ${q3(n0(f.RMNGA))} ${f.GMEIN}; ${wcLabel(c, f.ARBID)}; by ${f.ERNAM}` })),
    ...withHeads(c, gr.filter(x => x.AUFNR === o.AUFNR)).map(x => ({ STEP: '7. Goods movement for the order', OBJECT: `${x.MBLNR}/${x.MJAHR}/${unpad(x.ZEILE)}`, DATE: fd(x.BUDAT), STATUS: `movement type ${x.BWART}${x.SMBLN ? ` (reverses ${x.SMBLN})` : ''}`, DETAIL: `${x.SHKZG === 'S' ? '+' : '\u2212'}${q3(n0(x.MENGE))} ${x.MEINS} ${x.MATNR} into ${x.WERKS}/${x.LGORT}, ${amt(n0(x.DMBTR), x.WAERS)}, by ${x.USNAM}` })),
    ...affw(c).filter(x => x.AUFNR === o.AUFNR).map(x => ({ STEP: '8. Failed goods movement (COGI)', OBJECT: `${x.MATNR} ${x.BWART}`, DATE: fd(x.ERSDA), STATUS: `${x.MSGID} ${x.MSGNO}`, DETAIL: `${q3(n0(x.ERFMG))} ${x.ERFME}; ${x.MSGV1} ${x.MSGV2}`.trim() }))
  ];
  return {
    sections: [{ title: `Trace \u2014 order ${unpad(o.AUFNR)} (${o.MATNR} ${desc(c, o.MATNR)}) across planned order, MRP list, operations/work centers, components, confirmations and goods movements`, columns: [['STEP', 'Step'], ['OBJECT', 'Object'], ['DATE', 'Date'], ['STATUS', 'Status'], ['DETAIL', 'Detail']], rows: chain, stats: [{ label: 'Selection', value: reason }, { label: 'Operations', value: fmt(opl.length) }, { label: 'Components', value: fmt(comps.length) }, { label: 'MRP lists', value: fmt(lists.length) }], note: `Live AUFK/AFKO/AFPO/JEST, PLAF, MDKP (T458D), AFVC + CRHD/CRTX/CRCO/KAKO, RESB, AFRU, MSEG/MKPF, AFFW. ECC date ${fd(c.now.date)}.` }],
    facts: { selection: reason, chain },
    style: 'explain'
  };
}

function wcData(c: Ctx) {
  return cached(c, 'wcData', () => {
    const w = wcs(c); const today = c.now.date;
    const crco = rd(c, 'CRCO (work center \u2192 cost center)', 'CRCO', ['OBJID', 'KOKRS', 'KOSTL', 'BEGDA', 'ENDDA', 'LSTAR'], `OBJTY = 'A'`);
    const cc = new Map<string, Row[]>(); for (const r of crco) { if (!cc.has(r.OBJID)) cc.set(r.OBJID, []); cc.get(r.OBJID)!.push(r); }
    const csks = new Map<string, Row[]>(); for (const r of rd(c, 'CSKS (cost centers)', 'CSKS', ['KOKRS', 'KOSTL', 'DATAB', 'DATBI'], '')) { const k = `${r.KOKRS}|${r.KOSTL}`; if (!csks.has(k)) csks.set(k, []); csks.get(k)!.push(r); }
    const kako = new Map(rd(c, 'KAKO (capacity headers)', 'KAKO', ['KAPID', 'NAME', 'KAPAR', 'NGRAD', 'AZNOR', 'BEGZT', 'ENDZT', 'PAUSE', 'KAPLPL'], '').map(r => [r.KAPID, r]));
    const plpoUse = rd(c, 'PLPO (routing operations \u2192 work center)', 'PLPO', ['PLNTY', 'ARBID', 'LOEKZ', 'WERKS'], `LOEKZ = ' '`).filter(p => routingTypes(c).has(p.PLNTY));
    const ordUse = new Map<string, Order[]>(); const byPlan = new Map(orders(c).map(o => [o.AUFPL, o])); for (const op of ops(c)) { const o = byPlan.get(op.AUFPL); if (!o) continue; if (!ordUse.has(op.ARBID)) ordUse.set(op.ARBID, []); ordUse.get(op.ARBID)!.push(o); }
    const rtUse = countBy(plpoUse, p => p.ARBID); const rtPlant = new Map<string, Set<string>>(); for (const p of plpoUse) { if (!rtPlant.has(p.ARBID)) rtPlant.set(p.ARBID, new Set()); if (p.WERKS) rtPlant.get(p.ARBID)!.add(p.WERKS); }
    return { w, cc, csks, kako, ordUse, rtUse, rtPlant, today };
  });
}
function wcIssues(c: Ctx, config: boolean): Built {
  const d = wcData(c); const out: Record<string, any>[] = [];
  const add = (id: string, kind: string, f: string, sev: number) => { const w = d.w.get(id)!; const uses = d.ordUse.get(id) || []; out.push({ SEVERITY: sev >= 3 ? 'High' : sev === 2 ? 'Medium' : 'Low', KIND: kind, WORK_CENTER: w.ARBPL, PLANT: plant(c, w.WERKS), TEXT: wcText(c).get(id) || '', CATEGORY: lab(wcCatT(c), w.VERWE), FINDING: f, ROUTING_OPS: d.rtUse.get(id) || 0, ORDERS: new Set(uses.map(o => o.AUFNR)).size, OPEN_ORDERS: new Set(uses.filter(o => o.open).map(o => o.AUFNR)).size, CHANGED: `${fd(w.AEDAT_GRND)} ${w.AENAM_GRND}`.trim(), _s: sev }); };
  for (const [id, w] of d.w) {
    const used = (d.rtUse.get(id) || 0) > 0 || (d.ordUse.get(id) || []).length > 0; const openUse = (d.ordUse.get(id) || []).some(o => o.open);
    const ccs = d.cc.get(id) || []; const curCc = ccs.filter(r => r.BEGDA <= d.today && r.ENDDA >= d.today);
    const k = d.kako.get(w.KAPID);
    if (!config) {
      if (!wcText(c).get(id)) add(id, 'Missing data', 'No description in the logon language (CRTX)', 1);
      if (!w.VERAN) add(id, 'Missing data', 'No person responsible (CRHD-VERAN)', 1);
      if (!w.VGWTS) add(id, 'Missing data', 'No standard value key (CRHD-VGWTS)', used ? 2 : 1);
      if (!ccs.length) add(id, 'Missing data', 'No cost center assignment (CRCO)', used ? 2 : 1);
      if (!n0(w.KAPID)) add(id, 'Missing data', 'No capacity assigned (CRHD-KAPID)', used ? 2 : 1);
      else if (!k) add(id, 'Missing data', `Capacity ${w.KAPID} not found in KAKO`, 2);
      if (k) {
        const hrs = (n0(k.ENDZT) - n0(k.BEGZT) - n0(k.PAUSE)) / 3600;
        if (hrs <= 0 || hrs > 24) add(id, 'Unusual value', `Capacity ${k.NAME}: operating time ${Math.round(hrs * 100) / 100} h per day (start ${n0(k.BEGZT) / 3600} h, finish ${n0(k.ENDZT) / 3600} h, break ${n0(k.PAUSE) / 3600} h)`, 2);
        if (!n0(k.NGRAD) || n0(k.NGRAD) > 100) add(id, 'Unusual value', `Capacity ${k.NAME}: utilization ${k.NGRAD}%`, 2);
        if (!n0(k.AZNOR)) add(id, 'Unusual value', `Capacity ${k.NAME}: 0 individual capacities`, 1);
      }
      if (valid(w.ENDDA) && w.ENDDA < d.today) add(id, 'Inconsistent status', `Validity ended ${fd(w.ENDDA)}${used ? ' but still used in routings/orders' : ''}`, used ? 3 : 1);
      if (w.LVORM && used) add(id, 'Inconsistent status', 'Flagged for deletion but used in routings/orders', openUse ? 3 : 2);
      if (w.XSPRR && openUse) add(id, 'Inconsistent status', 'Locked (CRHD-XSPRR) but used by open orders', 3);
    } else if (used) {
      const rtPlants = d.rtPlant.get(id) || new Set<string>(); const ordPlants = new Set((d.ordUse.get(id) || []).map(o => o.WERKS));
      const wrong = [...new Set([...rtPlants, ...ordPlants])].filter(p => p && p !== w.WERKS);
      if (wrong.length) add(id, 'Plant mismatch', `Work center plant ${w.WERKS} but used by routings/orders of plant(s) ${wrong.join(', ')}`, 3);
      if (/maintenance|project/i.test(wcCatT(c).get(w.VERWE) || '') && (d.ordUse.get(id) || []).length) add(id, 'Category mismatch', `Category ${lab(wcCatT(c), w.VERWE)} used in production/process orders`, 2);
      if (!ccs.length) add(id, 'Costing not configured', 'Used in production but no cost center/activity type (CRCO) \u2014 activities cannot be costed', 3);
      else if (!curCc.length) add(id, 'Costing not configured', `Cost center link expired (latest valid to ${fd(ccs.map(r => r.ENDDA).sort().reverse()[0])})`, 3);
      else for (const r of curCc) { const cs = d.csks.get(`${r.KOKRS}|${r.KOSTL}`) || []; if (!cs.length) add(id, 'Costing not configured', `Cost center ${r.KOKRS}/${unpad(r.KOSTL)} does not exist (CSKS)`, 3); else if (!cs.some(x => x.DATAB <= d.today && x.DATBI >= d.today)) add(id, 'Costing not configured', `Cost center ${r.KOKRS}/${unpad(r.KOSTL)} not valid today (CSKS)`, 2); }
      if (!n0(w.KAPID) || !d.kako.get(w.KAPID)) add(id, 'Scheduling not configured', 'Used in production but no capacity \u2014 capacity planning/scheduling has no basis', 2);
      if (!w.STEUS) add(id, 'Default missing', 'No default control key (CRHD-STEUS)', 1);
      if (w.LVORM) add(id, 'Status mismatch', 'Flagged for deletion but still in routings/orders', 3);
      if (w.XSPRR) add(id, 'Status mismatch', 'Locked but still in routings/orders', 3);
      if (valid(w.ENDDA) && w.ENDDA < d.today) add(id, 'Status mismatch', `Validity ended ${fd(w.ENDDA)} but still in routings/orders`, 3);
    }
  }
  const rows = out.sort((a, b) => b._s - a._s || b.OPEN_ORDERS - a.OPEN_ORDERS || b.ROUTING_OPS - a.ROUTING_OPS);
  const cat = [...countBy(rows, r => `${r.KIND}: ${String(r.FINDING).replace(/\d[\d.,]*/g, 'N').replace(/ \(.*$/, '').replace(/plant\(s\) .*/, 'plant(s) \u2026').replace(/Cost center \S+/, 'Cost center \u2026').replace(/Capacity \S+/, 'Capacity \u2026')}`).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ FINDING: k, COUNT: n }));
  const title = config ? 'Work centers that do not match the expected business process or configuration' : 'Work centers with unusual values, missing data or inconsistent statuses';
  const rule = config ? 'Checked only work centers used in production routings (PLPO, routing task list types per TCA02) or production/process order operations (AFVC). Expected (stated rules): work center plant = plant of the routing/order; category not plant maintenance/project for production orders; valid cost center link (CRCO) to an existing, currently valid cost center (CSKS); a capacity (KAKO) for scheduling; default control key; not locked, deleted or expired.' : 'Every work center in live CRHD checked for missing master data (CRTX text, person responsible, standard value key, CRCO cost center, KAKO capacity), unusual capacity values (operating time \u2264 0 or > 24 h, utilization 0 or > 100%, 0 individual capacities) and inconsistent statuses (expired validity, deletion flag or lock while used).';
  return {
    sections: [
      { title, columns: [['SEVERITY', 'Severity'], ['KIND', 'Kind'], ['WORK_CENTER', 'Work center'], ['PLANT', 'Plant'], ['TEXT', 'Description'], ['CATEGORY', 'Category'], ['FINDING', 'Finding'], ['ROUTING_OPS', 'Routing operations'], ['ORDERS', 'Orders'], ['OPEN_ORDERS', 'Open orders'], ['CHANGED', 'Last changed']], rows: rows.map(clean), stats: [{ label: 'Work centers (CRHD)', value: fmt(d.w.size) }, { label: 'Work centers with findings', value: fmt(new Set(rows.map(r => `${r.WORK_CENTER}|${r.PLANT}`)).size) }, { label: 'Findings', value: fmt(rows.length) }, { label: 'High severity', value: fmt(rows.filter(r => r.SEVERITY === 'High').length) }], note: `${rule} ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Count']], rows: cat, note: 'Live CRHD/CRTX/CRCO/CSKS/KAKO/PLPO/AFVC, TC30T.' }
    ],
    facts: { work_centers: d.w.size, findings: rows.length, by_type: cat.slice(0, 15), top: rows.slice(0, 15).map(clean) }
  };
}

/** Open component requirements allocated against unrestricted stock in requirement-date order (stated rule). */
function shortageData(c: Ctx) {
  return cached(c, 'shortage', () => {
    const today = c.now.date;
    const openOrd = new Map(orders(c).filter(o => o.open).map(o => [o.AUFNR, o]));
    const pl = plaf(c); const plBy = new Map(pl.map(p => [p.PLNUM, p]));
    const plRes = rdIn(c, 'RESB (planned order components)', 'RESB', ['RSNUM', 'RSPOS', 'MATNR', 'WERKS', 'LGORT', 'BDTER', 'BDMNG', 'ENMNG', 'VMENG', 'MEINS', 'XLOEK', 'KZEAR', 'AUFNR', 'PLNUM', 'BWART', 'DUMPS', 'SCHGT', 'POSTP', 'SHKZG'], 'RSNUM', pl.map(p => p.RSNUM).filter(x => n0(x)));
    c.cache.set('plRes', plRes);
    const reqs = [...resb(c).filter(r => openOrd.has(r.AUFNR)), ...plRes].filter(r => !r.XLOEK && !r.KZEAR && !r.DUMPS && !r.SCHGT && r.SHKZG !== 'S' && r.MATNR && n0(r.BDMNG) - n0(r.ENMNG) > 0);
    const stock = stockFor(c, reqs.map(r => r.MATNR));
    matTexts(c, reqs.map(r => r.MATNR));
    const left = new Map<string, number>();
    const rows = [...reqs].sort((a, b) => (a.BDTER || '').localeCompare(b.BDTER || '')).map(r => {
      const k = `${r.MATNR}|${r.WERKS}`; if (!left.has(k)) left.set(k, stock.get(k) || 0);
      const open = n0(r.BDMNG) - n0(r.ENMNG); const av = Math.max(0, left.get(k)!); const short = Math.max(0, open - av); left.set(k, av - open);
      const o = openOrd.get(r.AUFNR); const p = r.PLNUM ? plBy.get(r.PLNUM) : undefined;
      const v = valueOf(c, r.MATNR, r.WERKS, short); const late = valid(r.BDTER) && r.BDTER < today ? days(r.BDTER, today) : 0;
      const tech = matIssue(c, r.MATNR, r.WERKS);
      const atp = n0(r.VMENG) < open && !short ? `ATP-confirmed ${q3(n0(r.VMENG))} of ${q3(open)}` : '';
      return { OBJECT: o ? `Order ${unpad(o.AUFNR)} (${o.phase})` : `Planned order ${unpad(r.PLNUM)}`, MATERIAL: r.MATNR, DESCRIPTION: desc(c, r.MATNR), PLANT: plant(c, r.WERKS), SLOC: r.LGORT, REQUIRED_ON: fd(r.BDTER), OPEN_QTY: `${q3(open)} ${r.MEINS}`, AVAILABLE: q3(av), SHORTAGE: short ? `${q3(short)} ${r.MEINS}` : '', SHORTAGE_VALUE: v.cur ? amt(v.v, v.cur) : '', DAYS_LATE: late || '', BUSINESS: [short ? 'not covered by unrestricted stock' : '', atp, late ? `requirement date passed ${fmt(late)} days ago` : '', o?.stat.has(S.MSPT) ? 'order has status MSPT' : ''].filter(Boolean).join('; '), TECHNICAL: tech.join('; '), RESERVATION: `${r.RSNUM}/${r.RSPOS}`, _short: short, _v: v.v, _late: late, _t: tech.length, _plnum: r.PLNUM, _aufnr: r.AUFNR, _p: p };
    });
    const mv = Math.max(1, ...rows.map(r => r._v)), ml = Math.max(1, ...rows.map(r => r._late));
    for (const r of rows as any[]) { r.SCORE = Math.round((r._short ? 25 : 0) + 45 * r._v / mv + 20 * r._late / ml + 5 * r._t); r.PRIORITY = r.SCORE >= 60 ? 'High' : r.SCORE >= 35 ? 'Medium' : 'Low'; }
    return { rows: sortDesc(rows as any[], r => r.SCORE), reqs, stock };
  });
}
const SHORT_RULE = 'open requirement = reservation quantity minus withdrawn quantity (RESB BDMNG \u2212 ENMNG) of open production/process orders and planned orders, excluding deleted, finally issued, phantom, bulk and receipt items; allocated against unrestricted storage-location stock (MARD-LABST, all storage locations of the plant) in requirement-date order; shortage = part not covered. Score (stated rule): 25 if short + 45 \u00d7 shortage value/highest + 20 \u00d7 days late/latest + 5 per technical finding; High \u2265 60, Medium \u2265 35';
const SHORT_COLS: [string, string][] = [['PRIORITY', 'Priority'], ['SCORE', 'Score'], ['OBJECT', 'Order / planned order'], ['MATERIAL', 'Component'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['SLOC', 'Storage location'], ['REQUIRED_ON', 'Requirement date'], ['OPEN_QTY', 'Open requirement'], ['AVAILABLE', 'Available when allocated'], ['SHORTAGE', 'Shortage'], ['SHORTAGE_VALUE', 'Shortage value'], ['DAYS_LATE', 'Days late'], ['BUSINESS', 'Business attention'], ['TECHNICAL', 'Technical attention'], ['RESERVATION', 'Reservation/item']];
function shortages(c: Ctx): Built {
  const d = shortageData(c); const att = d.rows.filter(r => r._short || r.TECHNICAL || r.DAYS_LATE);
  return {
    sections: [
      { title: 'Component shortages requiring immediate business or technical attention', columns: SHORT_COLS, rows: att.map(clean), stats: [{ label: 'Open component requirements', value: fmt(d.reqs.length) }, { label: 'Short', value: fmt(d.rows.filter(r => r._short).length) }, { label: 'High priority', value: fmt(att.filter(r => r.PRIORITY === 'High').length) }, { label: 'Shortage value', value: money(d.rows.map(r => ({ v: r._v, cur: valueOf(c, r.MATERIAL, String(r.PLANT).split(' ')[0], 1).cur }))) }], note: `Rule: ${SHORT_RULE}. ECC date ${fd(c.now.date)}.`, pageSize: 25 }
    ],
    facts: { open_requirements: d.reqs.length, short: d.rows.filter(r => r._short).length, attention: att.length, top: att.slice(0, 15).map(clean) }
  };
}

function plafShortageLinks(c: Ctx): Built {
  const d = shortageData(c); const pl = plaf(c); const plRes: Row[] = c.cache.get('plRes') || [];
  const plSet = new Set(pl.map(p => p.PLNUM)); const resBy = countBy(plRes, r => r.RSNUM);
  const bomMat = new Set(mast(c).map(m => `${m.MATNR}|${m.WERKS}`));
  const converted = new Map(orders(c).filter(o => o.PLNUM).map(o => [o.PLNUM, o]));
  const orphan = rd(c, 'RESB (all reservations that reference a planned order)', 'RESB', ['RSNUM', 'RSPOS', 'MATNR', 'WERKS', 'PLNUM', 'BDMNG', 'MEINS', 'BDTER'], `PLNUM <> ' '`).filter(r => !plSet.has(r.PLNUM));
  matTexts(c, [...pl.map(p => p.MATNR), ...orphan.map(r => r.MATNR)]);
  const out: Record<string, any>[] = [];
  for (const p of pl) {
    const short = d.rows.filter(r => r._plnum === p.PLNUM && r._short);
    const base = { PLANNED_ORDER: unpad(p.PLNUM), MATERIAL: p.MATNR, DESCRIPTION: desc(c, p.MATNR), PLANT: plant(c, p.PLWRK), START: fd(p.PSTTR), QUANTITY: `${q3(n0(p.GSMNG))} ${p.MEINS}` };
    if (short.length) out.push({ ...base, RELATION: 'Component shortage', DETAIL: short.map(s => `${s.MATERIAL} short ${s.SHORTAGE}`).join('; ') });
    if (n0(p.RSNUM) && !resBy.get(p.RSNUM)) out.push({ ...base, RELATION: 'Missing link', DETAIL: `Reservation ${p.RSNUM} on the planned order has no component lines in RESB` });
    if (p.BESKZ === 'E' && !n0(p.RSNUM) && bomMat.has(`${p.MATNR}|${p.PLWRK}`)) out.push({ ...base, RELATION: 'Missing link', DETAIL: 'In-house planned order without components although a BOM exists for the material/plant (BOM not exploded)' });
    if (p.BESKZ === 'E' && !bomMat.has(`${p.MATNR}|${p.PLWRK}`)) out.push({ ...base, RELATION: 'Mismatch', DETAIL: 'In-house production planned but no BOM exists for the material/plant (MAST)' });
    if (converted.has(p.PLNUM)) out.push({ ...base, RELATION: 'Mismatch', DETAIL: `Already converted to order ${unpad(converted.get(p.PLNUM)!.AUFNR)} but the planned order still exists` });
    if (short.length && valid(p.PSTTR) && p.PSTTR < c.now.date) out.push({ ...base, RELATION: 'Mismatch', DETAIL: `Start date ${fd(p.PSTTR)} already passed while components are short` });
  }
  for (const r of orphan) out.push({ PLANNED_ORDER: unpad(r.PLNUM), MATERIAL: r.MATNR, DESCRIPTION: desc(c, r.MATNR), PLANT: plant(c, r.WERKS), START: fd(r.BDTER), QUANTITY: `${q3(n0(r.BDMNG))} ${r.MEINS}`, RELATION: 'Missing link', DETAIL: `Reservation ${r.RSNUM}/${r.RSPOS} refers to planned order ${unpad(r.PLNUM)}, which does not exist in PLAF` });
  const cat = [...countBy(out, r => r.RELATION === 'Component shortage' ? 'Component shortage: planned order components not covered by stock' : `${r.RELATION}: ${String(r.DETAIL).replace(/\d{4}-\d{2}-\d{2}/g, 'date').replace(/\d[\d.,/]*/g, 'N').replace(/order N.*/, 'order \u2026')}`).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ FINDING: k, COUNT: n }));
  return {
    sections: [
      { title: 'Planned orders \u2194 component shortages: relationships, mismatches and missing links', columns: [['RELATION', 'Relation'], ['PLANNED_ORDER', 'Planned order'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['START', 'Start'], ['QUANTITY', 'Quantity'], ['DETAIL', 'Detail']], rows: out, stats: [{ label: 'Planned orders', value: fmt(pl.length) }, { label: 'Planned order components', value: fmt(plRes.length) }, { label: 'Planned orders with short components', value: fmt(new Set(d.rows.filter(r => r._plnum && r._short).map(r => r._plnum)).size) }, { label: 'Findings', value: fmt(out.length) }], note: `Live PLAF linked to its reservation (PLAF-RSNUM \u2192 RESB), MAST (BOM), AFPO-PLNUM (conversion) and MARD stock. Shortage rule: ${SHORT_RULE}. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Count']], rows: cat, note: 'Live PLAF/RESB/MAST/AFPO/MARD.' }
    ],
    facts: { planned_orders: pl.length, components: plRes.length, findings: out.length, by_type: cat, examples: out.slice(0, 15) }
  };
}

function plafQuality(c: Ctx): Built {
  const pl = plaf(c); const today = c.now.date;
  const bomMat = new Set(mast(c).map(m => `${m.MATNR}|${m.WERKS}`)); const rtMat = new Set(mapl(c).map(m => `${m.MATNR}|${m.WERKS}`));
  const dupKey = (p: Row) => `${p.MATNR}|${p.PLWRK}|${p.PSTTR}|${p.PEDTR}|${n0(p.GSMNG)}|${p.PAART}|${p.KDAUF}`;
  const groups = new Map<string, Row[]>(); for (const p of pl) { const k = dupKey(p); if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(p); }
  matTexts(c, pl.map(p => p.MATNR));
  const out: Record<string, any>[] = [];
  for (const p of pl) {
    const f: string[] = []; const g = groups.get(dupKey(p))!;
    if (g.length > 1) f.push(`Possible duplicate of ${g.filter(x => x !== p).slice(0, 5).map(x => unpad(x.PLNUM)).join(', ')}${g.length > 6 ? ` (+${g.length - 6})` : ''} (same material, plant, dates, quantity, order type)`);
    if (n0(p.GSMNG) <= 0) f.push('Anomaly: zero or negative quantity');
    if (valid(p.PEDTR) && valid(p.PSTTR) && p.PEDTR < p.PSTTR) f.push('Anomaly: finish before start');
    if (valid(p.PERTR) && valid(p.PSTTR) && p.PERTR > p.PSTTR) f.push('Anomaly: opening date after start');
    if (valid(p.PSTTR) && p.PSTTR < today) f.push(`Stale: start ${fd(p.PSTTR)} is ${fmt(days(p.PSTTR, today))} days in the past and the order was not converted`);
    if (p.BESKZ === 'E' && !bomMat.has(`${p.MATNR}|${p.PLWRK}`)) f.push('Data quality: in-house planned order without BOM (MAST)');
    if (p.BESKZ === 'E' && !rtMat.has(`${p.MATNR}|${p.PLWRK}`)) f.push('Data quality: in-house planned order without routing (MAPL)');
    for (const t of matIssue(c, p.MATNR, p.PLWRK).filter(x => !/valuation/.test(x))) f.push(`Data quality: ${t}`);
    if (!p.DISPO) f.push('Data quality: no MRP controller');
    if (p.KNTTP && !n0(p.KDAUF)) f.push('Data quality: account assignment without sales order');
    if (f.length) out.push({ ...plafRow(c, p), FINDINGS: f.join('; ') });
  }
  const cat = [...countBy(out.flatMap(r => String(r.FINDINGS).split('; ').map((x: string) => x.replace(/ of [\d, ()+]+ \(.*\)$/, '').replace(/: start .*/, ': start date in the past, not converted'))), x => x).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ FINDING: k, COUNT: n }));
  return {
    sections: [
      { title: 'Planned orders: potential duplicates, anomalies and data-quality issues (supporting ECC records)', columns: [...PLAF_COLS, ['FINDINGS', 'Findings']], rows: out, stats: [{ label: 'Planned orders checked', value: fmt(pl.length) }, { label: 'Flagged', value: fmt(out.length) }, { label: 'Possible duplicates', value: fmt(out.filter(r => /duplicate/.test(r.FINDINGS)).length) }], note: `Every planned order in live PLAF checked against MAST, MAPL, MARA/MARC. Duplicate rule (stated): identical material, plant, start and finish date, quantity, order type and sales order. ECC date ${fd(today)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Planned orders']], rows: cat, note: 'Live PLAF/MAST/MAPL/MARA/MARC.' }
    ],
    facts: { checked: pl.length, flagged: out.length, by_finding: cat, examples: out.slice(0, 12) }
  };
}

const confRow = (c: Ctx, f: Row) => { const o = ordersByNo(c).get(f.AUFNR); return { CONFIRMATION: `${f.RUECK}/${unpad(f.RMZHL)}`, ORDER: unpad(f.AUFNR), OPERATION: f.VORNR, WORK_CENTER: wcLabel(c, f.ARBID), PLANT: plant(c, f.WERKS), COMPANY: o?.BUKRS || '', POSTED: fd(f.BUDAT), ENTERED: `${fd(f.ERSDA)} ${ft(f.ERZET)}`.trim(), USER: f.ERNAM, YIELD: q3(n0(f.LMNGA)), SCRAP: q3(n0(f.XMNGA)), REWORK: q3(n0(f.RMNGA)), UNIT: f.GMEIN, KIND: f.STOKZ ? 'Reversed' : n0(f.STZHL) ? `Reversal of ${unpad(f.STZHL)}` : f.AUERU ? 'Final confirmation' : 'Partial confirmation', REASON: f.GRUND ? `${f.GRUND} \u2014 ${reasonT(c).get(`${f.WERKS}|${f.GRUND}`) || ''}`.replace(/ \u2014 $/, '') : '', ACTUAL: `${fd(f.ISDD)} \u2192 ${fd(f.IEDD)}`, TEXT: f.LTXA1, ORDER_STATUS: o?.phase || '', SOURCE: `AFRU RUECK ${f.RUECK} RMZHL ${f.RMZHL}` }; };
const CONF_COLS: [string, string][] = [['CONFIRMATION', 'Confirmation'], ['ORDER', 'Order'], ['OPERATION', 'Operation'], ['WORK_CENTER', 'Work center'], ['PLANT', 'Plant'], ['COMPANY', 'Company code'], ['POSTED', 'Posting date'], ['ENTERED', 'Entered'], ['USER', 'User'], ['YIELD', 'Yield'], ['SCRAP', 'Scrap'], ['REWORK', 'Rework'], ['UNIT', 'Unit'], ['KIND', 'Status'], ['REASON', 'Variance reason'], ['ACTUAL', 'Actual execution'], ['TEXT', 'Text'], ['ORDER_STATUS', 'Order status'], ['SOURCE', 'Source record']];
function confWindow(c: Ctx) { return windowOrLatest(afru(c), f => f.ERSDA, addDays(c.now.date, -89), c.now.date, 'the last 90 days', 'confirmations of production/process orders'); }
function confRecurring(c: Ctx): Built {
  const w = confWindow(c); const t = w.rows;
  const fails = affw(c).filter(a => ordersByNo(c).has(a.AUFNR));
  const failMsgs = msgTexts(c, fails.map(a => ({ id: a.MSGID, no: a.MSGNO })));
  const problems = [
    { PROBLEM: 'Reversed confirmations / reversal documents', COUNT: t.filter(f => f.STOKZ || n0(f.STZHL)).length, DETAIL: 'AFRU-STOKZ / STZHL' },
    { PROBLEM: 'Confirmations reporting scrap', COUNT: t.filter(f => n0(f.XMNGA) > 0).length, DETAIL: `scrap quantity ${q3(t.reduce((a, f) => a + n0(f.XMNGA), 0))}` },
    { PROBLEM: 'Confirmations reporting rework', COUNT: t.filter(f => n0(f.RMNGA) > 0).length, DETAIL: 'AFRU-RMNGA' },
    { PROBLEM: 'Confirmations with a variance reason', COUNT: t.filter(f => f.GRUND).length, DETAIL: 'AFRU-GRUND (TRUGT)' },
    { PROBLEM: 'Confirmations with zero yield, scrap and rework', COUNT: t.filter(f => !n0(f.LMNGA) && !n0(f.XMNGA) && !n0(f.RMNGA) && !f.STOKZ).length, DETAIL: 'activity-only or empty confirmations' },
    { PROBLEM: 'Failed goods movements from confirmations (COGI, all time)', COUNT: fails.length, DETAIL: [...countBy(fails, a => `${a.MSGID} ${a.MSGNO} ${fillMsg(failMsgs.get(`${a.MSGID}|${a.MSGNO}`) || '', [a.MSGV1, a.MSGV2])}`).entries()].map(([k, n]) => `${n} \u00d7 ${k}`).join('; ') }
  ];
  const pat: [string, (f: Row) => string][] = [['Work center', f => wcLabel(c, f.ARBID)], ['Order', f => unpad(f.AUFNR)], ['User', f => f.ERNAM], ['Variance reason', f => f.GRUND ? `${f.GRUND} ${reasonT(c).get(`${f.WERKS}|${f.GRUND}`) || ''}`.trim() : ''], ['Reversals per order', f => f.STOKZ || n0(f.STZHL) ? unpad(f.AUFNR) : ''], ['Scrap per work center', f => n0(f.XMNGA) ? wcLabel(c, f.ARBID) : '']];
  const rec = pat.flatMap(([p, fn]) => [...countBy(t, fn).entries()].filter(([k, n]) => k && n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => ({ PATTERN: p, VALUE: k, OCCURRENCES: n })));
  return {
    sections: [
      { title: `Confirmation problems \u2014 ${w.label}`, columns: [['PROBLEM', 'Problem'], ['COUNT', 'Count'], ['DETAIL', 'Detail']], rows: problems, stats: [{ label: 'Confirmations in scope', value: fmt(t.length) }, { label: 'Confirmations (all, production/process orders)', value: fmt(afru(c).length) }, { label: 'Latest confirmation', value: fd(maxDate(afru(c), 'ERSDA')) }], note: `Live AFRU for production/process orders (${ORDER_RULE}), TRUGT reasons, AFFW failed goods movements. ECC date ${fd(c.now.date)}.` },
      { title: 'Recurring patterns (2 or more occurrences)', columns: [['PATTERN', 'Pattern'], ['VALUE', 'Value'], ['OCCURRENCES', 'Occurrences']], rows: rec, note: 'Live AFRU.' },
      { title: 'Confirmations in scope', columns: CONF_COLS, rows: sortDesc(t, f => n0(f.ERSDA)).map(f => confRow(c, f)), note: 'Live AFRU.', pageSize: 25 }
    ],
    facts: { scope: w.label, confirmations: t.length, problems, recurring: rec.slice(0, 15) }
  };
}
function confEvidence(c: Ctx): Built {
  const w = confWindow(c); const rows = sortDesc(w.rows, f => n0(f.ERSDA)).map(f => confRow(c, f));
  const status = [...countBy(rows, r => String(r.KIND).replace(/ of .*/, '')).entries()].map(([k, n]) => ({ STATUS: k, CONFIRMATIONS: n }));
  return {
    sections: [
      { title: `Confirmations \u2014 underlying ECC document numbers, statuses, dates, organizational fields and source evidence (${w.label})`, columns: CONF_COLS, rows, stats: [{ label: 'Confirmations', value: fmt(rows.length) }, { label: 'Orders', value: fmt(new Set(w.rows.map(f => f.AUFNR)).size) }], note: `Live AFRU (confirmation number RUECK + counter RMZHL), order header AUFK (company code), work centers CRHD/CRTX, reasons TRUGT. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Confirmations by status', columns: [['STATUS', 'Status'], ['CONFIRMATIONS', 'Confirmations']], rows: status, note: 'AFRU-AUERU (final), STOKZ (reversed), STZHL (reversal).' }
    ],
    facts: { scope: w.label, records: rows.slice(0, 25), status }
  };
}

function grFilter(c: Ctx, errorMode: boolean): Built {
  if (errorMode) c.soft = true;
  const f = parseFilters(c);
  const l = mseGr(c);
  const auf = new Map(rdIn(c, 'AUFK (orders of the goods movements)', 'AUFK', ['AUFNR', 'AUTYP', 'AUART', 'WERKS', 'BUKRS'], 'AUFNR', l.map(x => x.AUFNR)).map(r => [r.AUFNR, r]));
  const typeT = dom(c, 'AUFK', 'AUTYP');
  const gr = withHeads(c, l.filter(x => /^1/.test(x.BWART)));
  const sel = gr.filter(x => (!f.range || (x.BUDAT >= f.range.from && x.BUDAT <= f.range.to)) && (!f.range && f.year ? x.BUDAT.startsWith(f.year) : true) && (!f.werks || x.WERKS === f.werks) && (!f.bukrs || x.BUKRS === f.bukrs) && (!f.matnr || x.MATNR === f.matnr) && (!f.order || x.AUFNR === f.order.padStart(12, '0')) && (!f.auart || auf.get(x.AUFNR)?.AUART === f.auart));
  matTexts(c, sel.slice(0, 3000).map(x => x.MATNR));
  const rows = sortDesc(sel, x => n0(x.BUDAT)).slice(0, 3000).map(x => { const a = auf.get(x.AUFNR); return { DOCUMENT: `${x.MBLNR}/${x.MJAHR}`, ITEM: unpad(x.ZEILE), POSTED: fd(x.BUDAT), USER: x.USNAM, TCODE: x.TCODE, MOVEMENT: `${x.BWART}${x.SHKZG === 'H' ? ' (reversal)' : ''}`, ORDER: unpad(x.AUFNR), ORDER_TYPE: a ? `${a.AUART} / ${lab(typeT, a.AUTYP)}` : '', MATERIAL: x.MATNR, DESCRIPTION: desc(c, x.MATNR), PLANT: plant(c, x.WERKS), SLOC: x.LGORT, BATCH: x.CHARG, COMPANY: x.BUKRS, QUANTITY: `${x.SHKZG === 'H' ? '\u2212' : ''}${q3(n0(x.MENGE))} ${x.MEINS}`, VALUE: amt((x.SHKZG === 'H' ? -1 : 1) * n0(x.DMBTR), x.WAERS), REVERSES: x.SMBLN ? `${x.SMBLN}/${x.SJAHR}` : '' }; });
  const by = (name: string, key: (x: Row) => string) => [...countBy(sel, key).entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, n]) => ({ BREAKDOWN: name, VALUE: k, LINES: n, VALUE_TOTAL: money(sel.filter(x => key(x) === k).map(x => ({ v: (x.SHKZG === 'H' ? -1 : 1) * n0(x.DMBTR), cur: x.WAERS }))) }));
  const filters = [f.range ? `posting date ${fd(f.range.from)}\u2013${fd(f.range.to)}` : f.year ? `posted in ${f.year}` : '', f.werks ? `plant ${f.werks}` : '', f.bukrs ? `company code ${f.bukrs}` : '', f.matnr ? `material ${f.matnr}` : '', f.order ? `order ${f.order}` : '', f.auart ? `order type ${f.auart}` : ''].filter(Boolean).join(', ') || 'no filter given \u2014 all goods receipts for orders';
  const sections: Section[] = [];
  if (errorMode) sections.push({ title: 'Retrieval status of every ECC source used for goods receipts', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Each read executed just now (read-only). An ERROR row quotes the exact SAP exception and text; no data is filled in for a failed source.' });
  sections.push(
    { title: `Goods receipts for production/process orders \u2014 ${filters}`, columns: [['DOCUMENT', 'Material document'], ['ITEM', 'Item'], ['POSTED', 'Posting date'], ['USER', 'User'], ['TCODE', 'Transaction'], ['MOVEMENT', 'Movement type'], ['ORDER', 'Order'], ['ORDER_TYPE', 'Order type / category'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['SLOC', 'Storage location'], ['BATCH', 'Batch'], ['COMPANY', 'Company code'], ['QUANTITY', 'Quantity'], ['VALUE', 'Value'], ['REVERSES', 'Reverses']], rows, stats: [{ label: 'Matching GR lines', value: fmt(sel.length) }, { label: 'All order GR lines', value: fmt(gr.length) }, { label: 'Value', value: money(sel.map(x => ({ v: (x.SHKZG === 'H' ? -1 : 1) * n0(x.DMBTR), cur: x.WAERS }))) }, { label: 'Latest posting', value: fd(maxDate(gr, 'BUDAT')) }, { label: 'Filters', value: filters }], note: `Live MSEG lines with movement indicator F (goods movement for an order) and movement type 1xx (101 GR for order, 102 reversal, 131/132 run-schedule GR) with MKPF posting date/user/transaction and AUFK order type. Supported filters: date range (YYYY-MM-DD to YYYY-MM-DD) or year, plant, company code, material, order, order type. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
    { title: 'Breakdown', columns: [['BREAKDOWN', 'Breakdown'], ['VALUE', 'Value'], ['LINES', 'Lines'], ['VALUE_TOTAL', 'Value']], rows: [...by('Plant', x => plant(c, x.WERKS)), ...by('Company code', x => x.BUKRS), ...by('Movement type', x => x.BWART), ...by('Posting year', x => x.BUDAT.slice(0, 4))], note: 'Live MSEG/MKPF.' }
  );
  if (!errorMode) sections.push({ title: 'ECC sources read', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Read-only.' });
  return { sections, facts: { filters, retrieval: c.reads, matching_lines: sel.length, all_order_gr_lines: gr.length, latest: fd(maxDate(gr, 'BUDAT')), top: rows.slice(0, 10) }, style: (errorMode ? 'retrieval' : 'facts') as any };
}

function scrapData(c: Ctx) {
  return cached(c, 'scrap', () => {
    const conf = afru(c).filter(f => !f.STOKZ && !n0(f.STZHL));
    const byOrd = new Map<string, Row[]>(); for (const f of conf) { if (!byOrd.has(f.AUFNR)) byOrd.set(f.AUFNR, []); byOrd.get(f.AUFNR)!.push(f); }
    const rows = orders(c).map(o => {
      const fs = byOrd.get(o.AUFNR) || []; const confScrap = fs.reduce((a, f) => a + n0(f.XMNGA), 0); const yieldQ = fs.reduce((a, f) => a + n0(f.LMNGA), 0);
      const scrap = Math.max(confScrap, o.CSCRAP); const rate = scrap + yieldQ > 0 ? scrap / (scrap + yieldQ) : 0;
      const v = valueOf(c, o.MATNR, o.WERKS, scrap);
      const reasons = [...countBy(fs.filter(f => n0(f.XMNGA) && f.GRUND), f => `${f.GRUND} ${reasonT(c).get(`${f.WERKS}|${f.GRUND}`) || ''}`.trim()).keys()].join('; ');
      const wcsS = [...countBy(fs.filter(f => n0(f.XMNGA)), f => wcLabel(c, f.ARBID)).entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k).join('; ');
      return { ORDER: unpad(o.AUFNR), TYPE: orderType(c, o), MATERIAL: o.MATNR, DESCRIPTION: '', PLANT: plant(c, o.WERKS), STATUS: o.phase, ORDER_QTY: `${q3(o.QTY)} ${o.UNIT}`, PLANNED_SCRAP: q3(o.PSCRAP), CONFIRMED_SCRAP: q3(scrap), YIELD: q3(yieldQ), SCRAP_RATE: rate ? `${Math.round(rate * 1000) / 10}%` : '', SCRAP_VALUE: v.cur ? amt(v.v, v.cur) : '', OVER_PLAN: scrap > o.PSCRAP ? q3(scrap - o.PSCRAP) : '', REASONS: reasons, WORK_CENTERS: wcsS, LAST_CONFIRMATION: fd(maxDate(fs, 'ERSDA')), _v: v.v, _cur: v.cur, _rate: rate, _s: scrap, _open: o.open, _m: o.MATNR };
    }).filter(r => r._s > 0 || n0(String(r.PLANNED_SCRAP).replace(/,/g, '')) > 0);
    matTexts(c, rows.map(r => r._m)); for (const r of rows) r.DESCRIPTION = desc(c, r._m);
    const mv = Math.max(1, ...rows.map(r => r._v)), mr = Math.max(0.0001, ...rows.map(r => r._rate));
    for (const r of rows as any[]) { r.RISK_SCORE = Math.round(60 * r._v / mv + 30 * r._rate / mr + (r._open ? 10 : 0)); r.RISK = r.RISK_SCORE >= 50 ? 'High' : r.RISK_SCORE >= 25 ? 'Medium' : 'Low'; }
    return sortDesc(rows as any[], r => r.RISK_SCORE);
  });
}
const SCRAP_RULE = 'confirmed scrap = \u03a3 AFRU-XMNGA of the order\u2019s confirmations that are not reversed (or AFKO-IASMG when higher); planned scrap = AFPO-PSAMG; scrap rate = scrap / (scrap + yield); scrap value = scrap \u00d7 MBEW price of the order material (company-code currency, not converted). Risk score (stated rule): 60 \u00d7 value/highest + 30 \u00d7 rate/highest + 10 if the order is still open';
function scrapRisk(c: Ctx, recommend: boolean): Built {
  const rows = scrapData(c);
  const wcOf = (f: Row) => wcLabel(c, f.ARBID) || '(order header confirmation \u2014 no work center)';
  const byWc = [...countBy(afru(c).filter(f => n0(f.XMNGA) && !f.STOKZ && !n0(f.STZHL)), wcOf).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ WORK_CENTER: k, CONFIRMATIONS_WITH_SCRAP: n, SCRAP: q3(afru(c).filter(f => wcOf(f) === k && !f.STOKZ && !n0(f.STZHL)).reduce((a, f) => a + n0(f.XMNGA), 0)) }));
  return {
    sections: [
      { title: 'Production scrap ranked by operational and financial risk', columns: [['RISK', 'Risk'], ['RISK_SCORE', 'Score'], ['ORDER', 'Order'], ['TYPE', 'Order type'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['STATUS', 'Order status'], ['ORDER_QTY', 'Order quantity'], ['PLANNED_SCRAP', 'Planned scrap'], ['CONFIRMED_SCRAP', 'Confirmed scrap'], ['YIELD', 'Confirmed yield'], ['SCRAP_RATE', 'Scrap rate'], ['SCRAP_VALUE', 'Scrap value'], ['OVER_PLAN', 'Above planned scrap'], ['REASONS', 'Variance reasons'], ['WORK_CENTERS', 'Work centers reporting scrap'], ['LAST_CONFIRMATION', 'Last confirmation']], rows: rows.map(clean), stats: [{ label: 'Orders with scrap', value: fmt(rows.length) }, { label: 'High risk', value: fmt(rows.filter(r => r.RISK === 'High').length) }, { label: 'Scrap value', value: money(rows.map(r => ({ v: r._v, cur: r._cur }))) }, { label: 'Latest confirmation with scrap', value: fd(maxDate(afru(c).filter(f => n0(f.XMNGA)), 'ERSDA')) }], note: `Rule: ${SCRAP_RULE}. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Scrap by work center', columns: [['WORK_CENTER', 'Work center'], ['CONFIRMATIONS_WITH_SCRAP', 'Confirmations with scrap'], ['SCRAP', 'Scrap quantity']], rows: byWc, note: 'Live AFRU/CRHD/CRTX.' }
    ],
    facts: { orders_with_scrap: rows.length, high: rows.filter(r => r.RISK === 'High').length, value: money(rows.map(r => ({ v: r._v, cur: r._cur }))), top: rows.slice(0, 12).map(clean), by_work_center: byWc.slice(0, 8) },
    style: recommend ? 'recommend' : 'facts'
  };
}

function orderExplain(c: Ctx): Built {
  const sh = shortageData(c).rows; const conf = afru(c);
  const sev = (o: Order) => (o.open ? 10 : 0) + (overdue(c, o) ? 4 : 0) + (o.stat.has(S.MSPT) ? 4 : 0) + (sh.some(r => r._aufnr === o.AUFNR && r._short) ? 3 : 0) + (o.stat.has(S.CSER) ? 2 : 0) + (o.phase === 'Created (not released)' ? 2 : 0) + Number((o.GLTRP || '0').slice(0, 8)) / 1e9;
  const { o, reason: r0 } = selectOrder(c, sev);
  const reason = r0 || 'no order was named, so the open order with the most severe findings (overdue, material shortage, short components, costing error, not released) was selected';
  if (!o) return { sections: [{ title: 'No production order found', columns: [['INFO', 'Info']], rows: [{ INFO: reason }], note: 'Live AUFK.' }], facts: { reason } };
  matTexts(c, [o.MATNR]);
  const opl = ops(c).filter(x => x.AUFPL === o.AUFPL); const fs = conf.filter(f => f.AUFNR === o.AUFNR && !f.STOKZ && !n0(f.STZHL));
  const comps = sh.filter(r => r._aufnr === o.AUFNR); const fails = affw(c).filter(a => a.AUFNR === o.AUFNR);
  const lists = mdkpFor(c, o.MATNR, o.WERKS); const g = groupT(c);
  const ev: { FINDING: string; EVIDENCE: string }[] = [];
  ev.push({ FINDING: 'Current status', EVIDENCE: `${o.phase}: ${o.statusText}` });
  if (overdue(c, o)) ev.push({ FINDING: 'Delayed', EVIDENCE: `basic finish ${fd(o.GLTRP)} passed ${fmt(days(o.GLTRP, c.now.date))} days ago; scheduled finish ${fd(o.GLTRS)}; delivered ${q3(o.GR)} of ${q3(o.QTY)} ${o.UNIT}` });
  if (o.phase === 'Created (not released)') ev.push({ FINDING: 'Blocked / not started', EVIDENCE: `order created ${fd(o.ERDAT)} by ${o.ERNAM} but never released (no REL status)` });
  if (o.stat.has(S.RELR)) ev.push({ FINDING: 'Blocked', EVIDENCE: 'release rejected (RELR)' });
  if (o.stat.has(S.MSPT)) ev.push({ FINDING: 'Blocked by material shortage', EVIDENCE: 'system status MSPT from the availability check' });
  for (const r of comps.filter(x => x._short || x.TECHNICAL)) ev.push({ FINDING: r._short ? 'Component short' : 'Component master data', EVIDENCE: `${r.MATERIAL} ${r.DESCRIPTION}: ${r.OPEN_QTY} open, ${r.AVAILABLE} available${r._short ? `, short ${r.SHORTAGE}` : ''}${r.TECHNICAL ? `; ${r.TECHNICAL}` : ''}` });
  if (o.stat.has(S.CSER)) ev.push({ FINDING: 'Failed: costing', EVIDENCE: 'error in cost calculation (CSER)' });
  if (o.stat.has(S.MANC)) ev.push({ FINDING: 'Incomplete', EVIDENCE: 'material availability not checked (MANC)' });
  const unconf = opl.filter(x => !fs.some(f => f.VORNR === x.VORNR && f.AUERU) && !x.LOEKZ);
  if (opl.length) ev.push({ FINDING: unconf.length ? 'Incomplete: operations not finally confirmed' : 'Operations', EVIDENCE: unconf.length ? `${unconf.length} of ${opl.length} operations without final confirmation: ${unconf.slice(0, 6).map(x => `${x.VORNR} ${x.LTXA1} (${wcLabel(c, x.ARBID)})`).join('; ')}` : `all ${opl.length} operations finally confirmed` });
  for (const x of opl) { const w = wcs(c).get(x.ARBID); if (w?.LVORM || w?.XSPRR) ev.push({ FINDING: 'Blocked work center', EVIDENCE: `operation ${x.VORNR} uses ${wcLabel(c, x.ARBID)} which is ${w.LVORM ? 'flagged for deletion' : 'locked'}` }); }
  for (const a of fails) ev.push({ FINDING: 'Failed goods movement (COGI)', EVIDENCE: `${a.MATNR} movement ${a.BWART} ${q3(n0(a.ERFMG))} ${a.ERFME} on ${fd(a.ERSDA)}: message ${a.MSGID} ${a.MSGNO} ${fillMsg(msgTexts(c, [{ id: a.MSGID, no: a.MSGNO }]).get(`${a.MSGID}|${a.MSGNO}`) || '', [a.MSGV1, a.MSGV2])}` });
  if (o.open && o.GR < o.QTY) ev.push({ FINDING: 'Incomplete delivery', EVIDENCE: `goods receipt ${q3(o.GR)} of ${q3(o.QTY)} ${o.UNIT}` });
  for (const m of lists) { const ex = [1, 2, 3, 4, 5, 6, 7, 8].filter(i => n0(m[`AUSZ${i}`])).map(i => `${n0(m[`AUSZ${i}`])} \u00d7 ${g.get(String(i))}`); if (ex.length || m.MSGID) ev.push({ FINDING: 'MRP exceptions for the material', EVIDENCE: `${m.DTART === 'LP' ? `LTP scenario ${m.PLSCN}` : 'MRP'} run ${fd(m.DSDAT)}: ${ex.join('; ')}${m.MSGID ? `; termination ${m.MSGID} ${m.MSGNR}` : ''}` }); }
  return {
    sections: [
      { title: `Why production order ${unpad(o.AUFNR)} (${o.MATNR} ${desc(c, o.MATNR)}) is delayed, blocked, failed or incomplete`, columns: [['FINDING', 'Finding'], ['EVIDENCE', 'Live ECC evidence']], rows: ev, stats: [{ label: 'Selection', value: reason }, { label: 'Order type', value: orderType(c, o) }, { label: 'Plant', value: plant(c, o.WERKS) }, { label: 'Dates', value: `${fd(o.GSTRP)} \u2192 ${fd(o.GLTRP)}` }], note: `Live AUFK/AFKO/AFPO/JEST (TJ02T), AFVC/AFRU, RESB vs MARD, CRHD, AFFW (T100), MDKP. Shortage rule: ${SHORT_RULE}. ECC date ${fd(c.now.date)}.` },
      { title: 'Order', columns: ORDER_COLS, rows: [orderRow(c, o)], note: 'Live AUFK/AFKO/AFPO/JEST.' },
      { title: 'Confirmations of the order', columns: CONF_COLS, rows: conf.filter(f => f.AUFNR === o.AUFNR).map(f => confRow(c, f)), note: 'Live AFRU.', pageSize: 25 }
    ],
    facts: { selection: reason, order: orderRow(c, o), findings: ev },
    style: 'explain'
  };
}

function routingTrend(c: Ctx): Built {
  const { all } = plko(c);
  const chg = rd(c, 'CDHDR (routing change documents, object class PLAN)', 'CDHDR', ['OBJECTID', 'UDATE', 'USERNAME', 'TCODE', 'CHANGE_IND'], `OBJECTCLAS = 'PLAN'`);
  const months = (from: string) => { const out: string[] = []; let m = from; for (let k = 0; k < 12; k++) { out.push(m.slice(0, 6)); m = monthStart(addDays(m, 32)); } return out; };
  const created = all.filter(r => valid(r.ANDAT)); const changed = all.filter(r => valid(r.AEDAT) && r.AEDAT !== r.ANDAT);
  const act = (m: string) => created.filter(r => r.ANDAT.startsWith(m)).length + changed.filter(r => r.AEDAT.startsWith(m)).length + chg.filter(r => r.UDATE.startsWith(m)).length;
  let win = months(monthStart(addDays(monthStart(c.now.date), -330)));
  let label = `last 12 months (${ym(win[0] + '01')} to ${ym(win[11] + '01')})`;
  if (!win.some(m => act(m))) {
    const latest = [maxDate(created, 'ANDAT'), maxDate(changed, 'AEDAT'), maxDate(chg, 'UDATE')].filter(d => d <= c.now.date).sort().reverse()[0] || c.now.date;
    win = months(monthStart(addDays(monthStart(latest), -330)));
    label = `no routing activity in the last 12 months; the latest 12 months with activity (${ym(win[0] + '01')} to ${ym(win[11] + '01')})`;
  }
  const series = win.map(m => ({ MONTH: ym(m + '01'), CREATED: created.filter(r => r.ANDAT.startsWith(m)).length, CHANGED: changed.filter(r => r.AEDAT.startsWith(m)).length, CHANGE_DOCUMENTS: chg.filter(r => r.UDATE.startsWith(m)).length, TOTAL: act(m) }));
  const avg = series.reduce((a, s) => a + s.TOTAL, 0) / 12;
  const flags = series.flatMap((s, i) => [...(avg >= 1 && s.TOTAL >= 2 * avg && s.TOTAL >= 5 ? [{ MONTH: s.MONTH, ACTIVITY: s.TOTAL, AVERAGE: Math.round(avg * 10) / 10, SIGNAL: `Spike (${Math.round(s.TOTAL / avg * 10) / 10}\u00d7 average)` }] : []), ...(i > 0 && series[i - 1].TOTAL >= 10 && s.TOTAL <= series[i - 1].TOTAL * 0.3 ? [{ MONTH: s.MONTH, ACTIVITY: s.TOTAL, AVERAGE: Math.round(avg * 10) / 10, SIGNAL: `Decline (\u2212${Math.round((1 - s.TOTAL / series[i - 1].TOTAL) * 100)}% vs ${series[i - 1].TOTAL})` }] : [])]);
  const inWin = (d: string) => win.includes(d.slice(0, 6));
  const users = [...countBy([...created.filter(r => inWin(r.ANDAT)).map(r => r.ANNAM), ...changed.filter(r => inWin(r.AEDAT)).map(r => r.AENAM), ...chg.filter(r => inWin(r.UDATE)).map(r => r.USERNAME)], u => u || '(none)').entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([u, n]) => ({ USER: u, EVENTS: n }));
  const byYear = [...countBy(created, r => r.ANDAT.slice(0, 4)).entries()].sort().map(([y, n]) => ({ YEAR: y, CREATED: n }));
  return {
    sections: [
      { title: `Routing trend \u2014 ${label}`, columns: [['MONTH', 'Month'], ['CREATED', 'Routing headers created'], ['CHANGED', 'Routing headers changed'], ['CHANGE_DOCUMENTS', 'Change documents (PLAN)'], ['TOTAL', 'Total activity']], rows: series, stats: [{ label: 'Routing headers (all change counters)', value: fmt(all.length) }, { label: 'Routing change documents', value: fmt(chg.length) }, { label: 'Signals', value: fmt(flags.length) }], note: `Complete live PLKO (routing task list types per TCA02: ${[...routingTypes(c).entries()].map(([k, v]) => `${k} ${v}`).join(', ')}; ANDAT created, AEDAT changed) and CDHDR object class PLAN. Spike = month \u2265 2\u00d7 the 12-month average (and \u2265 5); decline = month \u2264 30% of the previous month (previous \u2265 10). ECC date ${fd(c.now.date)}.` },
      { title: 'Significant spikes and declines', columns: [['MONTH', 'Month'], ['ACTIVITY', 'Activity'], ['AVERAGE', '12-month average'], ['SIGNAL', 'Signal']], rows: flags, note: 'Rules stated above.' },
      { title: 'Most active users in the window', columns: [['USER', 'User'], ['EVENTS', 'Events']], rows: users, note: 'PLKO ANNAM/AENAM, CDHDR USERNAME.' },
      { title: 'Routing headers created per year (all years)', columns: [['YEAR', 'Year'], ['CREATED', 'Created']], rows: byYear, note: 'Live PLKO.' }
    ],
    facts: { window: label, monthly: series, signals: flags, users, by_year: byYear.slice(-10) },
    dashboard: { type: 'live_kpi_dashboard', toolName: 'eccPpLive', agentName: AGENT, data: { title: `Routing trend \u2014 ${c.sys}`, subtitle: label, tiles: [{ label: 'Activity in window', value: fmt(series.reduce((a, s) => a + s.TOTAL, 0)) }, { label: 'Routing headers', value: fmt(all.length) }, { label: 'Signals', value: fmt(flags.length) }], trend: { title: 'Routing activity per month', amountLabel: 'Events', points: series.map(s => ({ period: s.MONTH, amount: s.TOTAL, count: s.TOTAL })) }, insights: flags.slice(0, 5).map(f => `${f.MONTH}: ${f.SIGNAL}`), note: 'Live PLKO/CDHDR.', meta: { scope: 'SAP ECC Production Planning', totalRecords: all.length, recordLabel: 'routing headers', filters: [label], sourceSystem: c.sys, dataTimestamp: new Date().toISOString() } } }
  };
}

async function kpis(c: Ctx, report: boolean): Promise<Built> {
  const all = orders(c); const open = all.filter(o => o.open); const today = c.now.date;
  const bom = bomData(c); const sh = shortageData(c); const sc = scrapData(c); const mrp = mrpRows(c); const pl = plaf(c); const conf = afru(c);
  const counts = rowCounts(['AUFK', 'AFKO', 'MAST', 'STKO', 'STPO', 'RESB', 'AFRU', 'PLAF', 'MDKP']);
  const done = all.filter(o => valid(o.GLTRI) && valid(o.GLTRP)); const onTime = done.filter(o => o.GLTRI <= o.GLTRP);
  const lead = done.filter(o => valid(o.GSTRI)).map(o => days(o.GSTRI, o.GLTRI)).filter(d => d >= 0);
  const scrapQ = sc.reduce((a, r) => a + r._s, 0); const yieldQ = conf.filter(f => !f.STOKZ && !n0(f.STZHL)).reduce((a, f) => a + n0(f.LMNGA), 0);
  const k = [
    { AREA: 'Production orders', KPI: 'Orders (production + process)', VALUE: fmt(all.length), BASIS: `AUFK categories 10/40 (AUFK table total ${fmt(counts.get('AUFK') || 0)} incl. other order categories)` },
    { AREA: 'Production orders', KPI: 'Open orders / open and overdue', VALUE: `${fmt(open.length)} / ${fmt(all.filter(o => overdue(c, o)).length)}`, BASIS: 'JEST statuses, AFKO-GLTRP vs ECC date' },
    { AREA: 'Production orders', KPI: 'On-time completion (actual finish \u2264 basic finish)', VALUE: `${pct(onTime.length, done.length)} (${fmt(onTime.length)} of ${fmt(done.length)})`, BASIS: 'AFKO-GLTRI vs GLTRP' },
    { AREA: 'Production orders', KPI: 'Average actual lead time', VALUE: lead.length ? `${Math.round(lead.reduce((a, d) => a + d, 0) / lead.length * 10) / 10} days` : 'no orders with actual start and finish', BASIS: 'AFKO-GSTRI \u2192 GLTRI' },
    { AREA: 'Production orders', KPI: 'Orders with material shortage status (open)', VALUE: fmt(open.filter(o => o.stat.has(S.MSPT)).length), BASIS: 'JEST MSPT' },
    { AREA: 'BOMs', KPI: 'Material BOMs / BOM items', VALUE: `${fmt(bom.links.length)} / ${fmt(bom.items.length)}`, BASIS: `MAST (total ${fmt(counts.get('MAST') || 0)}), STPO material BOM items` },
    { AREA: 'BOMs', KPI: 'BOMs with findings', VALUE: fmt(bom.rows.filter(r => r.FINDINGS).length), BASIS: 'deletion, status, missing/deleted components, zero quantities' },
    { AREA: 'Component shortages', KPI: 'Open component requirements / short', VALUE: `${fmt(sh.reqs.length)} / ${fmt(sh.rows.filter(r => r._short).length)}`, BASIS: 'RESB vs MARD (stated allocation rule)' },
    { AREA: 'Component shortages', KPI: 'Shortage value', VALUE: money(sh.rows.map(r => ({ v: r._v, cur: valueOf(c, r.MATERIAL, String(r.PLANT).split(' ')[0], 1).cur }))), BASIS: 'MBEW price' },
    { AREA: 'Production scrap', KPI: 'Orders with scrap / scrap quantity', VALUE: `${fmt(sc.length)} / ${q3(scrapQ)}`, BASIS: 'AFRU-XMNGA (not reversed), AFKO-IASMG, AFPO-PSAMG' },
    { AREA: 'Production scrap', KPI: 'Scrap rate (all confirmations)', VALUE: pct(scrapQ, scrapQ + yieldQ), BASIS: 'scrap / (scrap + yield)' },
    { AREA: 'Production scrap', KPI: 'Scrap value', VALUE: money(sc.map(r => ({ v: r._v, cur: r._cur }))), BASIS: 'MBEW price of the order material' },
    { AREA: 'Planning', KPI: 'Planned orders / start date in the past', VALUE: `${fmt(pl.length)} / ${fmt(pl.filter(p => valid(p.PSTTR) && p.PSTTR < today).length)}`, BASIS: 'PLAF' },
    { AREA: 'Planning', KPI: 'MRP exception messages', VALUE: fmt(mrp.reduce((a, r) => a + r.COUNT, 0)), BASIS: `MDKP (${fmt(mdkp(c).length)} MRP lists)` },
    { AREA: 'Execution', KPI: 'Confirmations / reversed', VALUE: `${fmt(conf.length)} / ${fmt(conf.filter(f => f.STOKZ).length)}`, BASIS: 'AFRU' }
  ];
  const byYear = [...countBy(all, o => (valid(o.GSTRP) ? o.GSTRP : o.ERDAT).slice(0, 4)).entries()].filter(([y]) => /^\d{4}$/.test(y) && y !== '0000').sort();
  const sections: Section[] = [
    { title: 'Production Planning KPIs from all matching ECC records', columns: [['AREA', 'Area'], ['KPI', 'KPI'], ['VALUE', 'Value'], ['BASIS', 'Calculated from']], rows: k, note: `Every KPI is counted over the complete live dataset named in "Calculated from" (no sampling). Rules: ${ORDER_RULE}; ${SCRAP_RULE}. ECC date ${fd(today)}.` },
    { title: 'Production orders per year (basic start date)', columns: [['YEAR', 'Year'], ['ORDERS', 'Orders']], rows: byYear.map(([y, n]) => ({ YEAR: y, ORDERS: n })), note: 'Live AUFK/AFKO.' }
  ];
  const facts: Record<string, unknown> = { kpis: k, orders_per_year: byYear.slice(-10) };
  const exceptions: Record<string, string>[] = [];
  if (report) {
    c.upd(AGENT, 'Adding exceptions with drill-down references...');
    exceptions.push(
      ...all.filter(o => overdue(c, o)).slice(0, 8).map(o => ({ AREA: 'Overdue order', EXCEPTION: `Order ${unpad(o.AUFNR)} ${o.MATNR}: ${o.phase}, finish ${fd(o.GLTRP)}`, REFERENCE: `CO03 ${unpad(o.AUFNR)}`, DATE: fd(o.GLTRP) })),
      ...sh.rows.filter(r => r._short).slice(0, 6).map(r => ({ AREA: 'Component shortage', EXCEPTION: `${r.OBJECT}: ${r.MATERIAL} short ${r.SHORTAGE}`, REFERENCE: `MD04 ${r.MATERIAL} / CO24`, DATE: String(r.REQUIRED_ON) })),
      ...sc.slice(0, 6).map(r => ({ AREA: 'Production scrap', EXCEPTION: `Order ${r.ORDER} ${r.MATERIAL}: scrap ${r.CONFIRMED_SCRAP} (${r.SCRAP_RATE}), ${r.SCRAP_VALUE}`, REFERENCE: `CO03 ${r.ORDER} / CO14`, DATE: String(r.LAST_CONFIRMATION) })),
      ...bom.rows.filter(r => r.FINDINGS).slice(0, 5).map(r => ({ AREA: 'BOM', EXCEPTION: `${r.MATERIAL} BOM ${r.BOM}: ${r.FINDINGS}`, REFERENCE: `CS03 ${r.MATERIAL}`, DATE: String(r.CREATED).split(' ')[0] })),
      ...sortDesc(mrp, r => r.COUNT).slice(0, 5).map(r => ({ AREA: 'MRP exception', EXCEPTION: `${r.MATERIAL} ${r.PLANT}: ${r.COUNT} \u00d7 ${r.GROUP}${r.MESSAGE ? ` \u2014 ${r.MESSAGE}` : ''}`, REFERENCE: `MD04 ${r.MATERIAL}`, DATE: r.PLANNING_DATE })),
      ...affw(c).filter(a => ordersByNo(c).has(a.AUFNR)).slice(0, 4).map(a => ({ AREA: 'Failed goods movement', EXCEPTION: `Order ${unpad(a.AUFNR)} ${a.MATNR} ${a.BWART}: ${a.MSGID} ${a.MSGNO}`, REFERENCE: 'COGI', DATE: fd(a.ERSDA) }))
    );
    sections.push({ title: 'Exceptions with drill-down references', columns: [['AREA', 'Area'], ['EXCEPTION', 'Exception'], ['REFERENCE', 'Drill-down (T-code object)'], ['DATE', 'Date']], rows: exceptions, note: 'Live AUFK/AFKO/RESB/MARD/AFRU/STKO/MDKP/AFFW.', pageSize: 25 });
    facts.exceptions = exceptions.slice(0, 30);
  }
  const dashboard = {
    type: 'live_kpi_dashboard', toolName: 'eccPpLive', agentName: AGENT,
    data: {
      title: report ? `Executive Production Planning Report \u2014 ${c.sys}` : `Production Planning KPIs \u2014 ${c.sys}`,
      subtitle: `Live ECC data, all records, ECC date ${fd(today)}`,
      tiles: k.slice(0, 8).map(x => ({ label: `${x.AREA}: ${x.KPI}`, value: x.VALUE })),
      trend: { title: 'Production orders per year', amountLabel: 'Orders', points: byYear.map(([y, n]) => ({ period: y, amount: n, count: n })) },
      top: { title: 'Orders by lifecycle status', valueLabel: 'Orders', items: [...countBy(all, o => o.phase).entries()].map(([name, value]) => ({ name, value })) },
      insights: k.slice(0, 6).map(x => `${x.AREA} \u2014 ${x.KPI}: ${x.VALUE}`),
      note: 'All values counted from live ECC tables; nothing sampled or estimated.',
      meta: { scope: 'SAP ECC Production Planning', totalRecords: all.length, recordLabel: 'production/process orders', filters: ['All records'], dateRange: `${byYear[0]?.[0] || ''} \u2013 ${byYear[byYear.length - 1]?.[0] || ''}`, sourceSystem: c.sys, dataTimestamp: new Date().toISOString(), detailShown: report ? exceptions.length : k.length },
      exportTable: report ? { columns: [{ key: 'AREA', label: 'Area' }, { key: 'EXCEPTION', label: 'Exception' }, { key: 'REFERENCE', label: 'Drill-down' }, { key: 'DATE', label: 'Date' }], rows: exceptions, caption: 'Exceptions with drill-down references' } : { columns: [{ key: 'AREA', label: 'Area' }, { key: 'KPI', label: 'KPI' }, { key: 'VALUE', label: 'Value' }, { key: 'BASIS', label: 'Calculated from' }], rows: k, caption: 'PP KPIs' }
    }
  };
  return { sections, facts, dashboard, style: report ? 'report' : 'facts' };
}

function rca(c: Ctx): Built {
  const all = orders(c); const sh = shortageData(c); const sc = scrapData(c); const mrp = mrpRows(c); const bom = bomData(c);
  const wcF = wcIssues(c, true).facts as any; const pl = plaf(c);
  const latestOrder = maxDate(all, 'GSTRP'); const latestConf = maxDate(afru(c), 'ERSDA');
  const causes = [
    { AREA: 'Open production/process orders past basic finish', COUNT: all.filter(o => overdue(c, o)).length, DETAIL: `${all.filter(o => o.open).length} open orders` },
    { AREA: 'Component requirements not covered by stock', COUNT: sh.rows.filter(r => r._short).length, DETAIL: `${sh.reqs.length} open requirements` },
    { AREA: 'Orders with material shortage status (MSPT)', COUNT: all.filter(o => o.open && o.stat.has(S.MSPT)).length, DETAIL: '' },
    { AREA: 'Planned orders with start date in the past (not converted)', COUNT: pl.filter(p => valid(p.PSTTR) && p.PSTTR < c.now.date).length, DETAIL: `${pl.length} planned orders` },
    { AREA: 'MRP exception messages (last planning runs)', COUNT: mrp.reduce((a, r) => a + r.COUNT, 0), DETAIL: [...new Set(mrp.map(r => r.CATEGORY))].map(k => `${k}: ${fmt(mrp.filter(r => r.CATEGORY === k).reduce((a, r) => a + r.COUNT, 0))} messages`).join(', ') },
    { AREA: 'Orders with production scrap', COUNT: sc.length, DETAIL: money(sc.map(r => ({ v: r._v, cur: r._cur }))) },
    { AREA: 'BOMs with findings', COUNT: bom.rows.filter(r => r.FINDINGS).length, DETAIL: '' },
    { AREA: 'Work centers misconfigured for production use', COUNT: wcF.findings, DETAIL: (wcF.by_type || []).slice(0, 3).map((x: any) => `${x.FINDING}: ${x.COUNT}`).join(', ') },
    { AREA: 'Failed goods movements from confirmations (COGI)', COUNT: affw(c).filter(a => ordersByNo(c).has(a.AUFNR)).length, DETAIL: '' }
  ].sort((a, b) => b.COUNT - a.COUNT);
  return {
    sections: [
      { title: 'What is holding Production Planning back (live counts)', columns: [['AREA', 'Cause'], ['COUNT', 'Count'], ['DETAIL', 'Detail']], rows: causes, stats: [{ label: 'Latest order start', value: fd(latestOrder) }, { label: 'Latest PP confirmation', value: fd(latestConf) }, { label: 'Tables read', value: fmt(c.reads.length) }], note: `Autonomous read-only collection across AUFK/AFKO/AFPO/JEST, AFVC, RESB/MARD, AFRU/AFFW, PLAF, MDKP, MAST/STKO/STPO, PLKO/PLPO, CRHD/CRCO/CSKS/KAKO, MBEW, MSEG/MKPF and their text tables. ECC date ${fd(c.now.date)}.` },
      { title: 'Highest-priority component shortages', columns: SHORT_COLS, rows: sh.rows.filter(r => r._short).slice(0, 15).map(clean), note: 'Stated allocation rule.' },
      { title: 'ECC sources read for this analysis', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Each read was executed just now (read-only).' }
    ],
    facts: { causes, latest_order_start: fd(latestOrder), latest_confirmation: fd(latestConf), ecc_date: fd(c.now.date), shortages_top: sh.rows.filter(r => r._short).slice(0, 6).map(clean), scrap_top: sc.slice(0, 5).map(clean), overdue_orders: all.filter(o => overdue(c, o)).slice(0, 6).map(o => orderRow(c, o)) },
    style: 'rca'
  };
}

// ---------- answer ----------
const STYLE: Record<string, string> = {
  facts: 'Answer the question directly from the live facts. Start with a one-sentence answer, then short headings and bullet points with the key numbers and document numbers. If the requested period has no data, say so plainly and point to the most recent period with data given in the facts.',
  explain: 'Explain using only the live evidence: the object(s), their statuses, quantities, dates and links (planned order, production order, operations, work centers, components, confirmations, goods movements, MRP exceptions), in plain business language; then the most likely reason (labelled as an assessment) and a short "Next steps" list with PP T-codes (CO03, CO02, MD04, CO24, CS03, CA03, CR03, CO14, COGI, MB51, MIGO...).',
  recommend: 'Use two clearly separated sections: "### Live ECC facts" (only values from the data) and "### AI recommendations" (standard SAP PP guidance, labelled as recommendations, ordered by priority, each tied to a fact). Never mix the two.',
  rca: 'Write a concise root-cause analysis: "### Symptom", "### Evidence (live ECC)" with exact values, "### Root cause (assessment)", "### Impact", "### Corrective actions (AI recommendations)". Do not invent anything that is not in the evidence.',
  retrieval: 'Start with the retrieval result: state per ECC source whether it was read successfully (with row counts) or quote the exact SAP error text. Only then summarise the goods receipts found. Never guess if a read failed.',
  report: 'Write an executive summary for management: headline KPIs with exact totals, top exceptions with their drill-down references, and 3-5 recommended actions labelled as AI recommendations. Mention that the report can be exported as PDF, Excel (XLSX), Word and CSV with the buttons on the dashboard.'
};

export async function buildEccPpReport(query: string, intent: EccPpIntent, llm: Llm, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const upd: Update = (a, m) => onAgentUpdate?.(a, m);
  const sys = activeEccSystem();
  const sid = (await eccLiveSystemInfo())?.RFCSYSID || sys?.sysId || '';
  const c: Ctx = { query, q: query.toLowerCase(), now: eccNow(), sys: `SAP ECC ${sid}${sys?.client ? ` (client ${sys.client})` : ''}`.replace(/\s+/g, ' ').trim(), upd, llm, cache: new Map(), reads: [], soft: false };
  const built: Built = intent === 'ORDERS_STATUS' ? ordersStatus(c)
    : intent === 'PLAF_TODAY' ? plafToday(c)
    : intent === 'MRP_EXCEPTIONS' ? mrpExceptions(c)
    : intent === 'BOM_TOP' ? bomTop(c)
    : intent === 'ORDERS_COMPARE' ? ordersCompare(c)
    : intent === 'PLAF_MONTH' ? plafMonth(c)
    : intent === 'ROUTING_OBJECT' ? routingObject(c)
    : intent === 'TRACE' ? trace(c)
    : intent === 'WC_ISSUES' ? wcIssues(c, false)
    : intent === 'SHORTAGES' ? shortages(c)
    : intent === 'CONF_RECURRING' ? confRecurring(c)
    : intent === 'GR_FILTER' ? grFilter(c, false)
    : intent === 'GR_ERROR' ? grFilter(c, true)
    : intent === 'SCRAP_RISK' ? scrapRisk(c, false)
    : intent === 'SCRAP_ACTIONS' ? scrapRisk(c, true)
    : intent === 'ORDER_EXPLAIN' ? orderExplain(c)
    : intent === 'PLAF_SHORTAGE_LINKS' ? plafShortageLinks(c)
    : intent === 'MRP_COUNT' ? mrpCount(c)
    : intent === 'KPIS' ? await kpis(c, false)
    : intent === 'ROUTING_TREND' ? routingTrend(c)
    : intent === 'WC_CONFIG' ? wcIssues(c, true)
    : intent === 'PLAF_QUALITY' ? plafQuality(c)
    : intent === 'CONF_EVIDENCE' ? confEvidence(c)
    : intent === 'RCA' ? rca(c)
    : await kpis(c, true);
  upd(AGENT, 'Composing the answer from the live ECC evidence...');
  const evidence = JSON.stringify({ facts: built.facts, notes: built.sections.map(s => `${s.title}: ${s.note}`) }).slice(0, 28_000);
  let text = '';
  try {
    text = (await llm(
      `You are a senior SAP PP consultant answering for ${c.sys}. Use ONLY the live ECC facts provided (read just now, read-only). Never invent numbers, orders, materials, work centers, users, dates or causes; quote document numbers and status texts exactly as given. Amounts in different currencies are not comparable and were not converted. ${STYLE[built.style || 'facts']} Do not mention JSON.`,
      `Question: ${query}\n\nLive ECC facts:\n${evidence}`)).trim();
  } catch { /* the tables still carry the live data */ }
  if (!text) text = built.sections.map(s => `${s.title}: ${(s.stats || []).map(x => `${x.label} ${x.value}`).join(', ')}`).join('\n');
  const toolResults: any[] = built.sections.map(s => ({
    type: 'mm_live_report', toolName: 'eccPpLive', agentName: AGENT,
    data: { reportTitle: s.title, summaryStats: s.stats || [], columns: s.columns.map(([k, l]) => ({ key: k, label: l })), rows: s.rows, note: `${s.note} (${c.sys}, read ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`, pageSize: s.pageSize || (s.rows.length > 25 ? 25 : undefined), downloadable: true }
  }));
  if (built.dashboard) toolResults.unshift(built.dashboard);
  const first = toolResults.find(r => r.type === 'mm_live_report');
  if (first) first.data.answer = text;
  return { text, toolResults };
}

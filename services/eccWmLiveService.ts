// Server-only SAP ECC Warehouse Management (LE-WM) answers from live ECC tables (read-only, RFC_READ_TABLE): quants (LQUA),
// storage bins (LAGP), transfer requirements (LTBK/LTBP), transfer orders (LTAK/LTAP), posting changes (LUBU), physical
// inventory (LINK/LINV), deliveries (LIKP/VBUK) and the WM configuration they are checked against (T300T, T301T, T308T,
// T330T, T333, T333T). Status texts come from ECC domains; values from MBEW; the "current" date is the ECC system date.
import { activeEccSystem } from './platform/sapSystems';
import { eccLiveSystemInfo } from './eccLiveConnector';
import { eccTableSchema } from './eccLiveDataService';
import {
  addDays, countBy, eccNow, errText, fd, fieldValueTexts, fmt, ft, monthStart, n0, pct, quote, readAll, readIn,
  rowCounts, sapException, spras, toDate, weekStart, type Built, type Llm, type Row, type Section, type Update
} from './eccBasisLiveService';

export type EccWmIntent =
  'STOCK_CURRENT' | 'TR_TODAY' | 'TO_ISSUES' | 'TOP_BINS' | 'STOCK_COMPARE' | 'TR_MONTH' | 'STORAGE_TYPES' | 'TRACE' |
  'PICKING_ISSUES' | 'PUTAWAY_ATTENTION' | 'PI_RECURRING' | 'DIFFERENCES' | 'MOVE_RISK' | 'STOCK_EXPLAIN' | 'TR_PUTAWAY' |
  'TO_COUNT' | 'KPIS' | 'STYPE_TREND' | 'PICKING_EXCEPTIONS' | 'TR_QUALITY' | 'PI_EVIDENCE' | 'DIFF_ERROR' | 'MOVE_ACTIONS' |
  'RCA' | 'EXEC_REPORT';

/** Warehouse Management analysis questions in ECC mode; null for everything else. */
export function classifyEccWmIntent(query: string): EccWmIntent | null {
  const s = query.toLowerCase();
  const has = (re: RegExp) => re.test(s);
  const wm = has(/warehouse management|\(wm\)|\bwm\b/);
  const whs = has(/\bwarehouse\b/);
  const tr = has(/\btransfer requirements?\b/);
  const to = has(/\btransfer orders?\b/);
  const bin = has(/\bstorage bins?\b/);
  const stype = has(/\bstorage types?\b/);
  const put = has(/\bput-?\s?aways?\b/);
  const pick = has(/\bpicking\b/);
  const pi = has(/\bphysical inventor(y|ies)\b/);
  const stock = has(/\bwarehouse stock\b|\bquants?\b/);
  const moves = has(/\bwarehouse movements?\b/);
  const diffs = has(/\bwarehouse differences?\b/);
  // Physical inventory without a WM word stays here unless it is clearly IM (plant/storage-location) inventory.
  const imPi = has(/storage locations?|material documents?|\bikpf\b|\biseg\b|\bmi\d\d\b|inventory management|\bim\b/);
  if (!(wm || tr || to || bin || stype || put || pick || (pi && (whs || !imPi)) || stock || moves || diffs)) return null;
  if (has(/\bexecutive\b/) && (wm || whs)) return 'EXEC_REPORT';
  if (has(/root[- ]cause/) && (wm || whs)) return 'RCA';
  if (has(/\bkpis?\b/)) return 'KPIS';
  if (has(/\btrace\b/)) return 'TRACE';
  if (diffs) return has(/cannot be retrieved|can'?t be retrieved|not be retrieved|instead of guessing|actual ecc (connection|error)/) ? 'DIFF_ERROR' : 'DIFFERENCES';
  if (moves) return has(/recommend|corrective/) ? 'MOVE_ACTIONS' : 'MOVE_RISK';
  if (pi) return has(/document numbers|underlying|source evidence|\bevidence\b/) ? 'PI_EVIDENCE' : 'PI_RECURRING';
  if (tr && put) return 'TR_PUTAWAY';
  if (tr) {
    if (has(/duplicate|anomal|data[- ]quality/)) return 'TR_QUALITY';
    if (has(/\bcompare\b|last month|previous month|\bversus\b|\bvs\.?\b/)) return 'TR_MONTH';
    return 'TR_TODAY';
  }
  if (to) return has(/\bcount\b|how many|number of/) ? 'TO_COUNT' : 'TO_ISSUES';
  if (pick) return has(/expected|configuration|do not match|don'?t match|business process/) ? 'PICKING_EXCEPTIONS' : 'PICKING_ISSUES';
  if (put) return 'PUTAWAY_ATTENTION';
  if (stype) return has(/\btrend\b|spikes?|declines?|12 months/) ? 'STYPE_TREND' : 'STORAGE_TYPES';
  if (bin) return 'TOP_BINS';
  if (stock) {
    if (has(/\bwhy\b|\bexplain\b/) && has(/delayed|blocked|failed|incomplete/)) return 'STOCK_EXPLAIN';
    if (has(/\bcompare\b|last week|previous week|\bversus\b|\bvs\.?\b/)) return 'STOCK_COMPARE';
    return 'STOCK_CURRENT';
  }
  return null;
}

const AGENT = 'SAP ECC WM Live Agent';
type Read = { SOURCE: string; RESULT: string };
type Ctx = { query: string; q: string; now: { date: string; time: string; source: string }; sys: string; upd: Update; llm: Llm; cache: Map<string, any>; reads: Read[]; soft: boolean };
const cached = <T>(c: Ctx, key: string, load: () => T): T => { if (!c.cache.has(key)) c.cache.set(key, load()); return c.cache.get(key); };
/** One live read; every read is logged with its row count or SAP's own error text. */
function rd(c: Ctx, source: string, table: string, fields: string[], where: string, cap = 2_000_000): Row[] {
  try {
    const rows = readAll(table, fields, where, cap).rows;
    c.reads.push({ SOURCE: source, RESULT: `OK \u2014 ${fmt(rows.length)} rows` });
    return rows;
  } catch (e) {
    c.reads.push({ SOURCE: source, RESULT: `ERROR \u2014 ${sapException(e)}: ${errText(e).slice(0, 220)}` });
    if (c.soft) return [];
    throw e;
  }
}
function rdIn(c: Ctx, source: string, table: string, fields: string[], field: string, values: string[], extra = ''): Row[] {
  const uniq = [...new Set(values.filter(Boolean))];
  if (!uniq.length) return [];
  try {
    const rows = readIn(table, fields, field, uniq, extra);
    c.reads.push({ SOURCE: source, RESULT: `OK \u2014 ${fmt(rows.length)} rows` });
    return rows;
  } catch (e) {
    c.reads.push({ SOURCE: source, RESULT: `ERROR \u2014 ${sapException(e)}: ${errText(e).slice(0, 220)}` });
    if (c.soft) return [];
    throw e;
  }
}
/** Whole table read in warehouse-number ranges (leading key LGNUM) so each RFC call stays small; logged as one source. */
function rdByWarehouse(c: Ctx, source: string, table: string, fields: string[]): Row[] {
  try {
    const lgs = cached(c, 'T300', () => readAll('T300', ['LGNUM'], '').rows.map(r => r.LGNUM).sort());
    const out: Row[] = [];
    const step = 20;
    for (let i = 0; i < lgs.length; i += step) push(out, readAll(table, fields, `LGNUM >= ${quote(lgs[i])} AND LGNUM <= ${quote(lgs[Math.min(i + step, lgs.length) - 1])}`).rows);
    if (lgs.length) push(out, readAll(table, fields, `LGNUM < ${quote(lgs[0])} OR LGNUM > ${quote(lgs[lgs.length - 1])}`).rows);
    else push(out, readAll(table, fields, '').rows);
    c.reads.push({ SOURCE: source, RESULT: `OK \u2014 ${fmt(out.length)} rows` });
    return out;
  } catch (e) {
    c.reads.push({ SOURCE: source, RESULT: `ERROR \u2014 ${sapException(e)}: ${errText(e).slice(0, 220)}` });
    if (c.soft) return [];
    throw e;
  }
}

// ---------- helpers ----------
const valid = (d: string) => !!d && d !== '00000000';
const days = (from: string, to: string) => Math.round((toDate(to).getTime() - toDate(from).getTime()) / 86_400_000);
const maxDate = (rows: Row[], f: string) => rows.reduce((m, r) => (valid(r[f]) && r[f] > m ? r[f] : m), '');
const minDate = (rows: Row[], f: string) => rows.reduce((m, r) => (valid(r[f]) && (!m || r[f] < m) ? r[f] : m), '');
const q3 = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 3 });
const amt = (v: number, cur: string) => `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${cur}`.trim();
const money = (rows: { v: number; cur: string }[]) => { const m = new Map<string, number>(); for (const r of rows) if (r.cur) m.set(r.cur, (m.get(r.cur) || 0) + r.v); return [...m.entries()].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map(([k, v]) => amt(v, k)).join('; ') || '0'; };
const push = <T>(to: T[], from: T[]) => { for (const x of from) to.push(x); return to; };
const lab = (m: Map<string, string>, code: string) => code ? `${code} \u2014 ${m.get(code) || ''}`.replace(/ \u2014 $/, '') : '';
const fieldText = (t: string, f: string) => { try { return eccTableSchema(t).get(f)?.text || f; } catch { return f; } };
const pad10 = (s: string) => /^\d+$/.test(s) ? s.padStart(10, '0') : s;
const unpad = (s: string) => String(s || '').replace(/^0+(?=\d)/, '');
const nums = (q: string) => [...new Set((q.match(/\b\d{3,12}\b/g) || []))].filter(t => !/^(19|20)\d{2}$/.test(t));
/** SAP reserves storage types 9xx for interim storage areas (goods receipt, goods issue, differences, posting change...). */
const interim = (t: string) => /^9\d\d$/.test(t || '');
const ym = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}`;

// ---------- texts and configuration ----------
const textMap = (c: Ctx, table: string, keys: string[], text: string) => cached(c, `t:${table}`, () => spras()
  ? new Map(rd(c, `${table} (texts)`, table, [...keys, text], `SPRAS = ${quote(spras())}`).map(r => [keys.map(k => r[k]).join('|'), r[text]]))
  : new Map<string, string>());
const whsT = (c: Ctx) => textMap(c, 'T300T', ['LGNUM'], 'LNUMT');
const stypeT = (c: Ctx) => textMap(c, 'T301T', ['LGNUM', 'LGTYP'], 'LTYPT');
const mvtT = (c: Ctx) => textMap(c, 'T333T', ['LGNUM', 'BWLVS'], 'LBWAT');
const betypT = (c: Ctx) => textMap(c, 'T308T', ['LGNUM', 'BETYP'], 'BTYPT');
const spgruT = (c: Ctx) => textMap(c, 'T330T', ['LGNUM', 'SPGRU'], 'SPGTX');
const dom = (c: Ctx, table: string, field: string) => cached(c, `d:${table}:${field}`, () => fieldValueTexts(table, field));
const whs = (c: Ctx, lg: string) => lg ? `${lg} \u2014 ${whsT(c).get(lg) || ''}`.replace(/ \u2014 $/, '') : '';
const stype = (c: Ctx, lg: string, t: string) => t ? `${t} \u2014 ${stypeT(c).get(`${lg}|${t}`) || ''}`.replace(/ \u2014 $/, '') : '';
const mvt = (c: Ctx, lg: string, b: string) => b ? `${unpad(b)} \u2014 ${mvtT(c).get(`${lg}|${b}`) || ''}`.replace(/ \u2014 $/, '') : '';
const req = (c: Ctx, lg: string, t: string, n: string) => t ? `${betypT(c).get(`${lg}|${t}`) || t}${n ? ` ${n}` : ''}` : (n || '');
const bestq = (c: Ctx, v: string) => dom(c, 'LQUA', 'BESTQ').get(v || '') || (v ? v : 'Available stock');
const trStatus = (c: Ctx, v: string) => v ? (dom(c, 'LTBK', 'STATU').get(v) || v) : 'Open \u2014 not yet processed (status blank)';
const ubStatus = (c: Ctx, v: string) => dom(c, 'LUBU', 'STATU').get(v || '') || v || 'Open';
const piStatus = (c: Ctx, v: string) => dom(c, 'LINV', 'ISTAT').get(v || '') || v;
const piType = (c: Ctx, v: string) => dom(c, 'LINV', 'KZINV').get(v || '') || v;
const toStatus = (r: Row) => r.KQUIT === 'X' ? 'Confirmed' : 'Open \u2014 not confirmed';

// ---------- live datasets ----------
const Q_F = ['LGNUM', 'LQNUM', 'MATNR', 'WERKS', 'LGORT', 'CHARG', 'BESTQ', 'SOBKZ', 'SONUM', 'LGTYP', 'LGPLA', 'VERME', 'GESME', 'EINME', 'AUSME', 'MEINS', 'WDATU', 'BDATU', 'EDATU', 'ADATU', 'IDATU', 'SKZUA', 'SKZUE', 'SKZSA', 'SKZSE', 'SKZSI', 'SPGRU', 'BTANR', 'BENUM', 'BETYP', 'TBNUM', 'IVNUM', 'VFDAT'];
const quants = (c: Ctx) => cached(c, 'LQUA', () => { c.upd(AGENT, 'Reading all quants (LQUA)...'); return rdByWarehouse(c, 'LQUA (quants \u2014 warehouse stock)', 'LQUA', Q_F); });
const TO_F = ['LGNUM', 'TANUM', 'BDATU', 'BZEIT', 'BNAME', 'BWLVS', 'TBNUM', 'BETYP', 'BENUM', 'VBELN', 'KQUIT', 'PLDAT', 'STDAT', 'ENDAT', 'TAPRI', 'TRART', 'MBLNR', 'MJAHR', 'UBNUM', 'REFNR', 'QDATU', 'NOITM'];
const tos = (c: Ctx) => cached(c, 'LTAK', () => { c.upd(AGENT, 'Reading all transfer order headers (LTAK)...'); return rdByWarehouse(c, 'LTAK (transfer order headers)', 'LTAK', TO_F); });
const TI_F = ['LGNUM', 'TANUM', 'TAPOS', 'MATNR', 'WERKS', 'LGORT', 'CHARG', 'BESTQ', 'PQUIT', 'VLTYP', 'VLPLA', 'VLQNR', 'NLTYP', 'NLPLA', 'NLQNR', 'VSOLM', 'VISTM', 'NISTM', 'NDIFM', 'VDIFM', 'RDIFM', 'MEINS', 'QDATU', 'QZEIT', 'QNAME', 'EDATU', 'VBELN', 'POSNR', 'KZDIF', 'TBPOS', 'IVNUM'];
const toItems = (c: Ctx) => cached(c, 'LTAP', () => { c.upd(AGENT, 'Reading all transfer order items (LTAP)...'); return rdByWarehouse(c, 'LTAP (transfer order items)', 'LTAP', TI_F); });
const TR_F = ['LGNUM', 'TBNUM', 'STATU', 'BWLVS', 'BWART', 'TRART', 'BETYP', 'BENUM', 'BDATU', 'BZEIT', 'BNAME', 'PDATU', 'PZEIT', 'TBPRI', 'ANZPS', 'MBLNR', 'MJAHR', 'TBKTX', 'NLTYP', 'VLTYP'];
const trs = (c: Ctx) => cached(c, 'LTBK', () => { c.upd(AGENT, 'Reading all transfer requirement headers (LTBK)...'); return rd(c, 'LTBK (transfer requirement headers)', 'LTBK', TR_F, ''); });
const trItems = (c: Ctx) => cached(c, 'LTBP', () => rd(c, 'LTBP (transfer requirement items)', 'LTBP', ['LGNUM', 'TBNUM', 'TBPOS', 'MATNR', 'WERKS', 'LGORT', 'CHARG', 'BESTQ', 'MENGE', 'MENGA', 'TAMEN', 'TANUM', 'ELIKZ', 'TDATU', 'TZEIT', 'MEINS'], ''));
const postChanges = (c: Ctx) => cached(c, 'LUBU', () => rd(c, 'LUBU (posting change notices)', 'LUBU', ['LGNUM', 'UBNUM', 'STATU', 'BWLVS', 'BWART', 'BDATU', 'BZEIT', 'BNAME', 'MATN1', 'WERK1', 'LGOR1', 'MATN2', 'WERK2', 'MENGE', 'MNGA1', 'TAMEN', 'MEINS', 'MBLNR', 'MJAHR', 'TANUM', 'UBTXT'], ''));
const piItems = (c: Ctx) => cached(c, 'LINV', () => rd(c, 'LINV (physical inventory items)', 'LINV', ['LGNUM', 'IVNUM', 'IVPOS', 'LGTYP', 'LGPLA', 'MATNR', 'WERKS', 'CHARG', 'BESTQ', 'ISTAT', 'KZINV', 'GESME', 'MENGA', 'MENGE', 'MEINS', 'IDATU', 'WDATU', 'UNAME', 'TANUM', 'TAPOS', 'LQNUM', 'IRNUM', 'NVERS'], ''));
const piHeads = (c: Ctx) => cached(c, 'LINK', () => rd(c, 'LINK (physical inventory documents)', 'LINK', ['LGNUM', 'IVNUM', 'LGTYP', 'ISTAT', 'DSTAT', 'IRNUM', 'IVAKT', 'NVERS', 'PDATU', 'QUINV', 'UNAME'], ''));
const bins = (c: Ctx) => cached(c, 'LAGP', () => { c.upd(AGENT, 'Reading all storage bins (LAGP)...'); return rdByWarehouse(c, 'LAGP (storage bins)', 'LAGP', ['LGNUM', 'LGTYP', 'LGPLA', 'SKZUA', 'SKZUE', 'SKZSA', 'SKZSE', 'SKZSI', 'SPGRU', 'KZLER', 'ANZQU', 'MAXQU', 'MGEWI', 'LGEWI', 'IDATU', 'KZINV', 'BDATU', 'LAEDT', 'LPTYP', 'LGBER']); });
const binKey = (lg: string, t: string, p: string) => `${lg}|${t}|${p}`;
const binMap = (c: Ctx) => cached(c, 'binMap', () => new Map(bins(c).map(b => [binKey(b.LGNUM, b.LGTYP, b.LGPLA), b])));
const binBlock = (c: Ctx, b?: Row) => {
  if (!b) return '';
  const f: string[] = [];
  if (b.SKZUE === 'X' || b.SKZUA === 'X') f.push(`blocked for ${[b.SKZUE === 'X' ? 'putaway' : '', b.SKZUA === 'X' ? 'removal' : ''].filter(Boolean).join(' and ')}`);
  if (b.SKZSE === 'X' || b.SKZSA === 'X') f.push('system block (open TO)');
  if (b.SKZSI === 'X') f.push('blocked by physical inventory');
  if (b.SPGRU) f.push(`blocking reason ${lab(spgruT(c), `${b.LGNUM}|${b.SPGRU}`).replace(/^[^|]*\|/, '')}`);
  return f.join('; ');
};
const quantBlock = (q: Row) => [q.SKZUE === 'X' || q.SKZUA === 'X' ? 'quant blocked' : '', q.SKZSE === 'X' || q.SKZSA === 'X' ? 'system block' : '', q.SKZSI === 'X' ? 'inventory block' : ''].filter(Boolean).join('; ');

/** Material descriptions (MAKT). */
function materialTexts(c: Ctx, mats: string[]): Map<string, string> {
  const m: Map<string, string> = cached(c, 'MAKT', () => new Map<string, string>());
  const missing = [...new Set(mats.filter(x => x && !m.has(x)))];
  if (missing.length && spras()) for (const r of rdIn(c, 'MAKT (material descriptions)', 'MAKT', ['MATNR', 'MAKTX'], 'MATNR', missing, `SPRAS = ${quote(spras())}`)) m.set(r.MATNR, r.MAKTX);
  for (const x of missing) if (!m.has(x)) m.set(x, '');
  return m;
}
/** Unit price per material and plant from MBEW (standard price for S, moving average for V) with the company-code currency. */
function prices(c: Ctx, pairs: Record<string, string>[]): (matnr: string, werks: string) => { price: number; cur: string } | undefined {
  const plants: Map<string, string> = cached(c, 'T001W', () => new Map<string, string>());
  const needPlants = [...new Set(pairs.map(p => p.WERKS).filter(w => w && !plants.has(w)))];
  for (const r of rdIn(c, 'T001W (plants \u2192 valuation area)', 'T001W', ['WERKS', 'BWKEY'], 'WERKS', needPlants)) plants.set(r.WERKS, r.BWKEY);
  const area: Map<string, string> = cached(c, 'T001K', () => new Map<string, string>());
  const needAreas = [...new Set([...plants.values()].filter(b => b && !area.has(b)))];
  for (const r of rdIn(c, 'T001K (valuation area \u2192 company code)', 'T001K', ['BWKEY', 'BUKRS'], 'BWKEY', needAreas)) area.set(r.BWKEY, r.BUKRS);
  const curr: Map<string, string> = cached(c, 'T001', () => new Map<string, string>());
  const needCc = [...new Set([...area.values()].filter(b => b && !curr.has(b)))];
  for (const r of rdIn(c, 'T001 (company code currency)', 'T001', ['BUKRS', 'WAERS'], 'BUKRS', needCc)) curr.set(r.BUKRS, r.WAERS);
  const pm: Map<string, { price: number; cur: string }> = cached(c, 'MBEW', () => new Map());
  const done: Set<string> = cached(c, 'MBEW:mats', () => new Set<string>());
  const needMats = [...new Set(pairs.map(p => p.MATNR).filter(m => m && !done.has(m)))];
  for (const r of rdIn(c, 'MBEW (material valuation)', 'MBEW', ['MATNR', 'BWKEY', 'VPRSV', 'VERPR', 'STPRS', 'PEINH'], 'MATNR', needMats, `BWTAR = ' '`)) {
    const per = n0(r.PEINH) || 1;
    pm.set(`${r.MATNR}|${r.BWKEY}`, { price: (r.VPRSV === 'V' ? n0(r.VERPR) : n0(r.STPRS)) / per, cur: curr.get(area.get(r.BWKEY) || '') || '' });
  }
  for (const m of needMats) done.add(m);
  return (matnr, werks) => pm.get(`${matnr}|${plants.get(werks) || werks}`);
}
const valueOf = (pf: ReturnType<typeof prices>, matnr: string, werks: string, qty: number) => { const p = pf(matnr, werks); return p ? { v: p.price * qty, cur: p.cur } : { v: 0, cur: '' }; };

/** Movement direction of a TO item: putaway = from an interim area into a storage type; picking = from a storage type into an interim area. */
const direction = (i: Row) => interim(i.VLTYP) && !interim(i.NLTYP) ? 'Putaway' : !interim(i.VLTYP) && interim(i.NLTYP) ? 'Picking' : !interim(i.VLTYP) && !interim(i.NLTYP) ? 'Bin-to-bin transfer' : 'Interim-to-interim';
const toKey = (r: Row) => `${r.LGNUM}|${r.TANUM}`;
const trKey = (r: Row) => `${r.LGNUM}|${r.TBNUM}`;
const toHeadMap = (c: Ctx) => cached(c, 'toHead', () => new Map(tos(c).map(t => [toKey(t), t])));
const itemsByTo = (c: Ctx) => cached(c, 'itemsByTo', () => { const m = new Map<string, Row[]>(); for (const i of toItems(c)) { const k = toKey(i); if (!m.has(k)) m.set(k, []); m.get(k)!.push(i); } return m; });

function parseFilters(c: Ctx) {
  const q = c.query;
  const range = q.match(/(\d{4}-\d{2}-\d{2})\s*(?:to|and|until|through|-|\u2013)\s*(\d{4}-\d{2}-\d{2})/i);
  const g = (re: RegExp) => (q.match(re)?.[1] || '').toUpperCase();
  return {
    range: range ? { from: range[1].replace(/-/g, ''), to: range[2].replace(/-/g, '') } : null,
    lgnum: g(/\bwarehouse(?: number)?\s*[:#]?\s*([A-Z0-9]{3})\b/i),
    werks: g(/\bplant\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    bukrs: g(/company code\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    lgtyp: g(/storage type\s*[:#]?\s*([A-Z0-9]{3})\b/i),
    matnr: g(/\bmaterial\s*(?:number|no\.?|#)?\s*[:#]?\s*([A-Z0-9][A-Z0-9\-_]*\d[A-Z0-9\-_]*)\b/i)
  };
}
/** Plants of a company code (T001K valuation areas -> T001W plants). */
function plantsOfCompany(c: Ctx, bukrs: string): string[] {
  const areas = rd(c, `T001K (valuation areas of company code ${bukrs})`, 'T001K', ['BWKEY'], `BUKRS = ${quote(bukrs)}`).map(r => r.BWKEY);
  return rdIn(c, 'T001W (plants of those valuation areas)', 'T001W', ['WERKS'], 'BWKEY', areas).map(r => r.WERKS);
}

// ---------- row shapes ----------
const quantRow = (c: Ctx, q: Row, pf?: ReturnType<typeof prices>) => {
  const qty = n0(q.GESME);
  const val = pf ? valueOf(pf, q.MATNR, q.WERKS, qty) : { v: 0, cur: '' };
  return {
    WAREHOUSE: whs(c, q.LGNUM), STORAGE_TYPE: stype(c, q.LGNUM, q.LGTYP), BIN: q.LGPLA, QUANT: unpad(q.LQNUM), MATERIAL: q.MATNR, DESCRIPTION: materialTexts(c, [q.MATNR]).get(q.MATNR) || '',
    PLANT: q.WERKS, SLOC: q.LGORT, BATCH: q.CHARG, CATEGORY: bestq(c, q.BESTQ), SPECIAL: q.SOBKZ ? `${q.SOBKZ} ${q.SONUM}`.trim() : '',
    TOTAL: q3(qty), AVAILABLE: q3(n0(q.VERME)), PUTAWAY_PENDING: n0(q.EINME) ? q3(n0(q.EINME)) : '', PICK_PENDING: n0(q.AUSME) ? q3(n0(q.AUSME)) : '', UNIT: q.MEINS,
    VALUE: val.cur ? amt(val.v, val.cur) : '', GR_DATE: fd(q.WDATU), LAST_MOVEMENT: fd(q.BDATU), LAST_TO: unpad(q.BTANR), REQUIREMENT: req(c, q.LGNUM, q.BETYP, q.BENUM), BLOCKS: quantBlock(q)
  };
};
const QUANT_COLS: [string, string][] = [['WAREHOUSE', 'Warehouse'], ['STORAGE_TYPE', 'Storage type'], ['BIN', 'Storage bin'], ['QUANT', 'Quant'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['SLOC', 'Storage location'], ['BATCH', 'Batch'], ['CATEGORY', 'Stock category'], ['TOTAL', 'Total stock'], ['AVAILABLE', 'Available'], ['PUTAWAY_PENDING', 'Stock for putaway'], ['PICK_PENDING', 'Pick quantity'], ['UNIT', 'Unit'], ['VALUE', 'Value'], ['GR_DATE', 'GR date'], ['LAST_MOVEMENT', 'Last movement'], ['LAST_TO', 'Last TO'], ['REQUIREMENT', 'Requirement'], ['BLOCKS', 'Blocks']];
const toRow = (c: Ctx, t: Row, extra: Record<string, string | number> = {}) => {
  const items = itemsByTo(c).get(toKey(t)) || [];
  const open = items.filter(i => i.PQUIT !== 'X');
  const ref = valid(t.PLDAT) ? t.PLDAT : t.BDATU;
  return {
    WAREHOUSE: whs(c, t.LGNUM), TO: unpad(t.TANUM), CREATED: `${fd(t.BDATU)} ${ft(t.BZEIT)}`.trim(), USER: t.BNAME, MOVEMENT: mvt(c, t.LGNUM, t.BWLVS),
    REQUIREMENT: req(c, t.LGNUM, t.BETYP, t.BENUM), TR: t.TBNUM && n0(t.TBNUM) ? unpad(t.TBNUM) : '', DELIVERY: t.VBELN, MAT_DOC: t.MBLNR ? `${t.MBLNR}/${t.MJAHR}` : '', STATUS: toStatus(t),
    ITEMS: items.length, OPEN_ITEMS: open.length, TYPE: [...new Set(items.map(direction))].join(', '), PRIORITY: t.TAPRI, AGE_DAYS: t.KQUIT === 'X' ? '' : days(ref, c.now.date), ...extra
  };
};
const TO_COLS: [string, string][] = [['WAREHOUSE', 'Warehouse'], ['TO', 'Transfer order'], ['CREATED', 'Created'], ['USER', 'Created by'], ['MOVEMENT', 'WM movement type'], ['REQUIREMENT', 'Requirement'], ['TR', 'Transfer requirement'], ['DELIVERY', 'Delivery'], ['MAT_DOC', 'Material document'], ['STATUS', 'Status'], ['ITEMS', 'Items'], ['OPEN_ITEMS', 'Unconfirmed items'], ['TYPE', 'Movement'], ['PRIORITY', 'Priority'], ['AGE_DAYS', 'Open for (days)']];
const itemRow = (c: Ctx, i: Row, extra: Record<string, string | number> = {}) => ({
  WAREHOUSE: whs(c, i.LGNUM), TO: unpad(i.TANUM), ITEM: unpad(i.TAPOS), MATERIAL: i.MATNR, PLANT: i.WERKS, MOVE: direction(i),
  FROM: `${stype(c, i.LGNUM, i.VLTYP)} / ${i.VLPLA}`, TO_BIN: `${stype(c, i.LGNUM, i.NLTYP)} / ${i.NLPLA}`, TARGET: q3(n0(i.VSOLM)), ACTUAL: q3(n0(i.NISTM)), DIFF: q3(n0(i.NDIFM) || n0(i.VDIFM) || n0(i.RDIFM)), UNIT: i.MEINS,
  CONFIRMED: i.PQUIT === 'X' ? `Yes${valid(i.QDATU) ? ` ${fd(i.QDATU)} ${ft(i.QZEIT)}` : ''}${i.QNAME ? ` by ${i.QNAME}` : ''}` : 'No', DELIVERY: i.VBELN ? `${i.VBELN}/${unpad(i.POSNR)}` : '', ...extra
});
const ITEM_COLS: [string, string][] = [['WAREHOUSE', 'Warehouse'], ['TO', 'Transfer order'], ['ITEM', 'Item'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['MOVE', 'Movement'], ['FROM', 'Source type / bin'], ['TO_BIN', 'Destination type / bin'], ['TARGET', 'Target qty'], ['ACTUAL', 'Actual qty'], ['DIFF', 'Difference'], ['UNIT', 'Unit'], ['CONFIRMED', 'Confirmed'], ['DELIVERY', 'Delivery item']];
const trRow = (c: Ctx, t: Row, extra: Record<string, string | number> = {}) => ({
  WAREHOUSE: whs(c, t.LGNUM), TR: unpad(t.TBNUM), CREATED: `${fd(t.BDATU)} ${ft(t.BZEIT)}`.trim(), USER: t.BNAME, MOVEMENT: mvt(c, t.LGNUM, t.BWLVS), IM_MVT: t.BWART,
  REQUIREMENT: req(c, t.LGNUM, t.BETYP, t.BENUM), MAT_DOC: t.MBLNR ? `${t.MBLNR}/${t.MJAHR}` : '', PLANNED: fd(t.PDATU), STATUS: trStatus(c, t.STATU), ITEMS: n0(t.ANZPS), TEXT: t.TBKTX, ...extra
});
const TR_COLS: [string, string][] = [['WAREHOUSE', 'Warehouse'], ['TR', 'Transfer requirement'], ['CREATED', 'Created'], ['USER', 'Created by'], ['MOVEMENT', 'WM movement type'], ['IM_MVT', 'IM movement type'], ['REQUIREMENT', 'Requirement (process)'], ['MAT_DOC', 'Material document'], ['PLANNED', 'Planned date'], ['STATUS', 'Status'], ['ITEMS', 'Items'], ['TEXT', 'Text']];

// ---------- builders ----------
function stockSummary(c: Ctx) {
  return cached(c, 'stockSummary', () => {
    const qs = quants(c);
    const pf = prices(c, qs);
    let total: { v: number; cur: string }[] = [];
    const byWhs = new Map<string, { q: number; mats: Set<string>; bins: Set<string>; vals: { v: number; cur: string }[] }>();
    for (const q of qs) {
      const val = valueOf(pf, q.MATNR, q.WERKS, n0(q.GESME));
      total.push(val);
      const w = byWhs.get(q.LGNUM) || { q: 0, mats: new Set<string>(), bins: new Set<string>(), vals: [] };
      w.q++; w.mats.add(q.MATNR); w.bins.add(`${q.LGTYP}|${q.LGPLA}`); w.vals.push(val); byWhs.set(q.LGNUM, w);
    }
    const neg = qs.filter(q => n0(q.GESME) < 0);
    const inInterim = qs.filter(q => interim(q.LGTYP));
    const pending = qs.filter(q => n0(q.EINME) > 0 || n0(q.AUSME) > 0);
    const blocked = qs.filter(q => quantBlock(q));
    const statusRows = [
      ...[...countBy(qs, q => bestq(c, q.BESTQ)).entries()].map(([k, n]) => ({ STATUS: `Stock category: ${k}`, QUANTS: n, SHARE: pct(n, qs.length) })),
      ...[...countBy(qs.filter(q => q.SOBKZ), q => `Special stock ${q.SOBKZ}`).entries()].map(([k, n]) => ({ STATUS: k, QUANTS: n, SHARE: pct(n, qs.length) })),
      { STATUS: 'Negative stock (quant total below zero)', QUANTS: neg.length, SHARE: pct(neg.length, qs.length) },
      { STATUS: 'In interim storage types (9xx: GR/GI/differences/posting change areas)', QUANTS: inInterim.length, SHARE: pct(inInterim.length, qs.length) },
      { STATUS: 'Putaway or pick quantity still pending (open TO)', QUANTS: pending.length, SHARE: pct(pending.length, qs.length) },
      { STATUS: 'Blocked quants (putaway/removal/system/inventory block)', QUANTS: blocked.length, SHARE: pct(blocked.length, qs.length) }
    ];
    const interimRows = [...countBy(inInterim, q => `${q.LGNUM}|${q.LGTYP}`).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => { const [lg, t] = k.split('|'); const g = inInterim.filter(q => q.LGNUM === lg && q.LGTYP === t); return { WAREHOUSE: whs(c, lg), STORAGE_TYPE: stype(c, lg, t), QUANTS: n, NEGATIVE: g.filter(q => n0(q.GESME) < 0).length, OLDEST: fd(minDate(g, 'WDATU') || minDate(g, 'BDATU')), VALUE: money(g.map(q => valueOf(pf, q.MATNR, q.WERKS, n0(q.GESME)))) }; });
    const whsRows = [...byWhs.entries()].sort((a, b) => b[1].q - a[1].q).map(([lg, w]) => ({ WAREHOUSE: whs(c, lg), QUANTS: w.q, MATERIALS: w.mats.size, BINS: w.bins.size, VALUE: money(w.vals) }));
    return { qs, pf, neg, inInterim, pending, blocked, statusRows, interimRows, whsRows, totalValue: money(total), latestGr: maxDate(qs, 'WDATU'), latestMove: maxDate(qs, 'BDATU') };
  });
}

function stockCurrent(c: Ctx): Built {
  const s = stockSummary(c);
  materialTexts(c, s.qs.map(q => q.MATNR));
  const detail = [...s.qs].sort((a, b) => (valueOf(s.pf, b.MATNR, b.WERKS, n0(b.GESME)).v - valueOf(s.pf, a.MATNR, a.WERKS, n0(a.GESME)).v)).slice(0, 2000).map(q => quantRow(c, q, s.pf));
  return {
    sections: [
      { title: 'Warehouse stock status \u2014 all quants in ECC', columns: [['STATUS', 'Status'], ['QUANTS', 'Quants'], ['SHARE', 'Share']], rows: s.statusRows, stats: [{ label: 'Quants (LQUA)', value: fmt(s.qs.length) }, { label: 'Materials', value: fmt(new Set(s.qs.map(q => q.MATNR)).size) }, { label: 'Warehouses with stock', value: fmt(s.whsRows.length) }, { label: 'Stock value', value: s.totalValue }, { label: 'Latest goods receipt', value: fd(s.latestGr) }, { label: 'Latest stock movement', value: fd(s.latestMove) }], note: `Every quant in live LQUA. Stock categories from domain BESTQ (DD07T), storage types from T301T, values = total stock \u00d7 MBEW price per plant (company-code currency, not converted). ECC date ${fd(c.now.date)}.` },
      { title: 'Stock by warehouse', columns: [['WAREHOUSE', 'Warehouse'], ['QUANTS', 'Quants'], ['MATERIALS', 'Materials'], ['BINS', 'Occupied bins'], ['VALUE', 'Value']], rows: s.whsRows, note: 'Live LQUA, warehouse names from T300T.' },
      { title: 'Stock in interim storage types (not in a final bin)', columns: [['WAREHOUSE', 'Warehouse'], ['STORAGE_TYPE', 'Interim storage type'], ['QUANTS', 'Quants'], ['NEGATIVE', 'Negative quants'], ['OLDEST', 'Oldest'], ['VALUE', 'Value']], rows: s.interimRows, note: 'SAP reserves storage types 9xx for interim areas; texts from T301T.' },
      { title: 'Quants by value (highest first)', columns: QUANT_COLS, rows: detail, note: 'Live LQUA with MAKT descriptions and MBEW values.', pageSize: 25 }
    ],
    facts: { ecc_date: fd(c.now.date), quants: s.qs.length, materials: new Set(s.qs.map(q => q.MATNR)).size, stock_value: s.totalValue, status_summary: s.statusRows, by_warehouse: s.whsRows.slice(0, 15), interim_stock: s.interimRows.slice(0, 15), latest_goods_receipt: fd(s.latestGr), latest_movement: fd(s.latestMove), top_quants_by_value: detail.slice(0, 10) }
  };
}

function trToday(c: Ctx): Built {
  const all = trs(c); const items = trItems(c);
  const today = c.now.date;
  const created = all.filter(t => t.BDATU === today);
  const changedKeys = new Set(items.filter(i => i.TDATU === today).map(trKey));
  const changed = all.filter(t => changedKeys.has(trKey(t)) && t.BDATU !== today);
  const latestCreated = maxDate(all, 'BDATU'); const latestChanged = maxDate(items, 'TDATU');
  const fallback = !created.length && !changed.length;
  const latestDay = latestCreated > latestChanged ? latestCreated : latestChanged;
  const fbKeys = new Set(items.filter(i => i.TDATU === latestDay).map(trKey));
  const scope = fallback ? all.filter(t => t.BDATU === latestDay || fbKeys.has(trKey(t))) : [...created, ...changed];
  const why = (t: Row) => (fallback ? t.BDATU === latestDay : t.BDATU === today) ? 'Created' : 'Processed into a transfer order (LTBP-TDATU)';
  const rows = scope.map(t => trRow(c, t, { EVENT: why(t), PROCESS: `${mvt(c, t.LGNUM, t.BWLVS)}${t.BETYP ? ` for ${req(c, t.LGNUM, t.BETYP, t.BENUM)}` : ''}` }));
  const recent = all.filter(t => t.BDATU >= addDays(latestCreated, -365));
  const byUser = [...countBy(recent, t => t.BNAME || '(no user recorded)').entries()].sort((a, b) => b[1] - a[1]).map(([u, n]) => ({ USER: u, TRS: n }));
  const byProc = [...countBy(recent, t => `${mvt(c, t.LGNUM, t.BWLVS)}${t.BETYP ? ` / ${betypT(c).get(`${t.LGNUM}|${t.BETYP}`) || t.BETYP}` : ''}`).entries()].sort((a, b) => b[1] - a[1]).map(([p, n]) => ({ PROCESS: p, TRS: n }));
  const scopeLabel = fallback ? `none created or changed today (${fd(today)}); the latest day with transfer-requirement activity is ${fd(latestDay)}` : `today, ${fd(today)}`;
  return {
    sections: [
      { title: `Transfer requirements created or changed \u2014 ${scopeLabel}`, columns: [['EVENT', 'Event'], ...TR_COLS, ['PROCESS', 'Responsible process']], rows, stats: [{ label: 'Created today', value: fmt(created.length) }, { label: 'Processed today', value: fmt(changed.length) }, { label: 'Transfer requirements in ECC', value: fmt(all.length) }, { label: 'Latest created', value: fd(latestCreated) }, { label: 'Latest processed', value: fd(latestChanged) }], note: `Live LTBK (creation date BDATU, user BNAME) and LTBP (TO creation date TDATU). LTBK has no separate change log; "changed" means a transfer order was created for the requirement. Movement types from T333T, requirement types from T308T. ECC date ${fd(today)}.`, pageSize: 25 },
      { title: `Responsible users \u2014 transfer requirements created in the 12 months up to ${fd(latestCreated)}`, columns: [['USER', 'User'], ['TRS', 'Transfer requirements']], rows: byUser, note: 'Live LTBK-BNAME.' },
      { title: 'Responsible processes (WM movement type / requirement type)', columns: [['PROCESS', 'Process'], ['TRS', 'Transfer requirements']], rows: byProc, note: 'Live LTBK with T333T/T308T texts.' }
    ],
    facts: { ecc_date: fd(today), created_today: created.length, processed_today: changed.length, shown_scope: scopeLabel, records: rows.slice(0, 25), users: byUser.slice(0, 10), processes: byProc.slice(0, 10), total_trs: all.length }
  };
}

function toIssueRows(c: Ctx) {
  return cached(c, 'toIssues', () => {
    const heads = tos(c); const byTo = itemsByTo(c); const bm = binMap(c);
    const out: (ReturnType<typeof toRow> & { ISSUES: string; SEV: number })[] = [];
    for (const t of heads) {
      const items = byTo.get(toKey(t)) || [];
      const f: string[] = []; let sev = 0;
      const openItems = items.filter(i => i.PQUIT !== 'X');
      if (t.KQUIT !== 'X') {
        const ref = valid(t.PLDAT) ? t.PLDAT : t.BDATU;
        f.push(`Open: not confirmed (${openItems.length} of ${items.length} items unconfirmed)`); sev += 2;
        if (ref < c.now.date) { f.push(`Overdue: ${fmt(days(ref, c.now.date))} days since ${valid(t.PLDAT) ? 'planned date' : 'creation'}`); sev += 2; }
        if (!items.length) { f.push('Incomplete: header without items'); sev += 2; }
      }
      if (t.KQUIT === 'X' && openItems.length) { f.push(`Inconsistent: header confirmed but ${openItems.length} items unconfirmed`); sev += 3; }
      if (t.KQUIT !== 'X' && items.length && !openItems.length) { f.push('Inconsistent: all items confirmed but header still open'); sev += 3; }
      const diffs = items.filter(i => n0(i.NDIFM) || n0(i.VDIFM) || n0(i.RDIFM));
      if (diffs.length) { f.push(`Confirmed with differences on ${diffs.length} items`); sev += 1; }
      if (t.KQUIT !== 'X') for (const i of openItems) {
        const b = [binBlock(c, bm.get(binKey(i.LGNUM, i.VLTYP, i.VLPLA))), binBlock(c, bm.get(binKey(i.LGNUM, i.NLTYP, i.NLPLA)))].filter(Boolean);
        if (b.length) { f.push(`Blocked bin: ${b.join('; ')}`); sev += 2; break; }
      }
      if (f.length) out.push({ ...toRow(c, t), ISSUES: f.join('; '), SEV: sev });
    }
    return out.sort((a, b) => b.SEV - a.SEV || n0(b.AGE_DAYS) - n0(a.AGE_DAYS));
  });
}

function toIssues(c: Ctx): Built {
  const rows = toIssueRows(c); const heads = tos(c);
  const open = rows.filter(r => r.STATUS !== 'Confirmed');
  const cat = countBy(rows.flatMap(r => r.ISSUES.split('; ').map(x => x.split(':')[0])), x => x);
  const bm = binMap(c);
  const openItems = toItems(c).filter(i => i.PQUIT !== 'X');
  const blockedBins = openItems.filter(i => binBlock(c, bm.get(binKey(i.LGNUM, i.VLTYP, i.VLPLA))) || binBlock(c, bm.get(binKey(i.LGNUM, i.NLTYP, i.NLPLA))));
  return {
    sections: [
      { title: 'Transfer orders that are open, incomplete, overdue, blocked or confirmed with differences', columns: [...TO_COLS, ['ISSUES', 'Findings']], rows: rows.map(({ SEV, ...r }) => r), stats: [{ label: 'Transfer orders in ECC', value: fmt(heads.length) }, { label: 'Open (not confirmed)', value: fmt(open.length) }, { label: 'Overdue', value: fmt(rows.filter(r => /Overdue/.test(r.ISSUES)).length) }, { label: 'Open items in blocked bins', value: fmt(blockedBins.length) }, { label: 'Confirmed with differences', value: fmt(rows.filter(r => /differences/.test(r.ISSUES)).length) }], note: `Every TO in live LTAK/LTAP. Open = confirmation indicator LTAK-KQUIT not set; overdue = open and planned date (PLDAT, else creation date) before ECC date ${fd(c.now.date)}; blocked = source or destination bin blocked in LAGP. WM has no "failed" TO status: a TO is either open or confirmed; confirmation differences (LTAP-NDIFM/VDIFM/RDIFM) are shown instead.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Transfer orders']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ FINDING: k, COUNT: v })), note: 'Live LTAK/LTAP/LAGP.' },
      { title: 'Unconfirmed transfer order items', columns: ITEM_COLS, rows: openItems.map(i => itemRow(c, i)), note: 'Live LTAP with PQUIT not set.', pageSize: 25 }
    ],
    facts: { ecc_date: fd(c.now.date), transfer_orders: heads.length, open: open.length, by_finding: Object.fromEntries(cat), open_items: openItems.length, items_in_blocked_bins: blockedBins.length, failed_status_exists: false, top: rows.slice(0, 15).map(({ SEV, ...r }) => r) }
  };
}

function binAgg(c: Ctx) {
  return cached(c, 'binAgg', () => {
    const s = stockSummary(c); const bm = binMap(c);
    const m = new Map<string, { lg: string; t: string; p: string; qs: Row[]; vals: { v: number; cur: string }[] }>();
    for (const q of s.qs) {
      const k = binKey(q.LGNUM, q.LGTYP, q.LGPLA);
      const e = m.get(k) || { lg: q.LGNUM, t: q.LGTYP, p: q.LGPLA, qs: [], vals: [] };
      e.qs.push(q); e.vals.push(valueOf(s.pf, q.MATNR, q.WERKS, n0(q.GESME))); m.set(k, e);
    }
    return [...m.values()].map(e => {
      const b = bm.get(binKey(e.lg, e.t, e.p));
      const neg = e.qs.filter(q => n0(q.GESME) < 0).length;
      const oldest = minDate(e.qs, 'WDATU') || minDate(e.qs, 'BDATU');
      const sevF: string[] = [];
      if (neg) sevF.push(`${neg} negative quants`);
      if (interim(e.t)) sevF.push('interim area');
      if (e.qs.some(q => q.BESTQ)) sevF.push(`${e.qs.filter(q => q.BESTQ).length} quants not in available stock`);
      const bl = binBlock(c, b); if (bl) sevF.push(bl);
      if (e.qs.some(q => n0(q.EINME) || n0(q.AUSME))) sevF.push('open putaway/pick quantity');
      const units = [...countBy(e.qs, q => q.MEINS).keys()];
      const qtyByUnit = units.map(u => `${q3(e.qs.filter(q => q.MEINS === u).reduce((a, q) => a + n0(q.GESME), 0))} ${u}`).join('; ');
      const valNum = e.vals.reduce((a, x) => a + Math.abs(x.v), 0);
      return {
        WAREHOUSE: whs(c, e.lg), STORAGE_TYPE: stype(c, e.lg, e.t), BIN: e.p, QUANTS: e.qs.length, MATERIALS: new Set(e.qs.map(q => q.MATNR)).size, QUANTITY: qtyByUnit, VALUE: money(e.vals),
        OLDEST_STOCK: fd(oldest), AGE_DAYS: oldest ? days(oldest, c.now.date) : '', LAST_INVENTORY: fd(b?.IDATU || ''), WEIGHT_USED: b && n0(b.LGEWI) ? pct(n0(b.MGEWI), n0(b.LGEWI)) : '', SEVERITY: sevF.join('; '),
        _val: valNum, _sev: neg * 3 + (interim(e.t) ? 1 : 0) + (bl ? 2 : 0) + (sevF.length ? 1 : 0), _age: oldest ? days(oldest, c.now.date) : 0, _q: e.qs.length
      };
    });
  });
}
const BIN_COLS: [string, string][] = [['RANK', 'Rank'], ['WAREHOUSE', 'Warehouse'], ['STORAGE_TYPE', 'Storage type'], ['BIN', 'Storage bin'], ['QUANTS', 'Quants'], ['MATERIALS', 'Materials'], ['QUANTITY', 'Quantity'], ['VALUE', 'Value'], ['OLDEST_STOCK', 'Oldest stock'], ['AGE_DAYS', 'Age (days)'], ['LAST_INVENTORY', 'Last inventory'], ['WEIGHT_USED', 'Weight capacity used'], ['SEVERITY', 'Severity findings']];
const strip = (r: any) => { const { _val, _sev, _age, _q, ...x } = r; return x; };

function topBins(c: Ctx): Built {
  const agg = binAgg(c);
  const byVal = [...agg].sort((a, b) => b._val - a._val).slice(0, 20).map((r, i) => ({ RANK: i + 1, ...strip(r) }));
  const bySev = [...agg].filter(r => r._sev).sort((a, b) => b._sev - a._sev || b._val - a._val).slice(0, 20).map((r, i) => ({ RANK: i + 1, ...strip(r) }));
  const byAge = [...agg].sort((a, b) => b._age - a._age).slice(0, 20).map((r, i) => ({ RANK: i + 1, ...strip(r) }));
  const byVol = [...agg].sort((a, b) => b._q - a._q).slice(0, 20).map((r, i) => ({ RANK: i + 1, ...strip(r) }));
  const bm = bins(c);
  return {
    sections: [
      { title: 'Top 20 storage bins by stock value (business impact)', columns: BIN_COLS, rows: byVal, stats: [{ label: 'Storage bins (LAGP)', value: fmt(bm.length) }, { label: 'Occupied bins', value: fmt(agg.length) }, { label: 'Empty bins', value: fmt(bm.filter(b => b.KZLER === 'X').length) }, { label: 'Blocked bins', value: fmt(bm.filter(b => binBlock(c, b)).length) }], note: `Every quant in live LQUA aggregated per bin; value = stock \u00d7 MBEW price (company-code currency, not converted); bin data from LAGP. ECC date ${fd(c.now.date)}.` },
      { title: 'Top 20 storage bins by severity', columns: BIN_COLS, rows: bySev, note: 'Severity rule (stated): negative quants \u00d73, blocked bin \u00d72, interim area +1, any other finding +1; ties by value.' },
      { title: 'Top 20 storage bins by age of stock', columns: BIN_COLS, rows: byAge, note: 'Age = days since the oldest goods-receipt date (LQUA-WDATU) in the bin.' },
      { title: 'Top 20 storage bins by volume (number of quants)', columns: BIN_COLS, rows: byVol, note: 'Live LQUA.' }
    ],
    facts: { bins_total: bm.length, occupied: agg.length, top_by_value: byVal.slice(0, 10), top_by_severity: bySev.slice(0, 10), top_by_age: byAge.slice(0, 5), top_by_volume: byVol.slice(0, 5) }
  };
}

/** Confirmed TO items as signed stock movements per storage type (into the destination +, out of the source -). */
function movements(c: Ctx) {
  return cached(c, 'moves', () => toItems(c).filter(i => i.PQUIT === 'X').map(i => {
    const h = toHeadMap(c).get(toKey(i));
    const date = valid(i.QDATU) ? i.QDATU : (h?.BDATU || '');
    return { i, date };
  }).filter(x => valid(x.date)));
}

function stockCompare(c: Ctx): Built {
  const mv = movements(c);
  const thisW = weekStart(c.now.date); const lastW = addDays(thisW, -7);
  const inWeek = (d: string, ws: string) => d >= ws && d <= addDays(ws, 6);
  let cur = mv.filter(x => inWeek(x.date, thisW)); let prev = mv.filter(x => inWeek(x.date, lastW));
  let label = `this week (${fd(thisW)}\u2013${fd(c.now.date)}) vs last week (${fd(lastW)}\u2013${fd(addDays(lastW, 6))})`;
  const hadCurrent = cur.length + prev.length > 0;
  let cw = thisW, pw = lastW;
  if (!hadCurrent) {
    const latest = mv.reduce((m, x) => x.date > m ? x.date : m, '');
    cw = weekStart(latest);
    const earlier = mv.filter(x => x.date < cw).reduce((m, x) => x.date > m ? x.date : m, '');
    pw = earlier ? weekStart(earlier) : addDays(cw, -7);
    cur = mv.filter(x => inWeek(x.date, cw)); prev = mv.filter(x => inWeek(x.date, pw));
    label = `no confirmed warehouse movements this week or last week; latest week with movements (${fd(cw)}) vs the previous week with movements (${fd(pw)})`;
  }
  const net = (rows: typeof mv) => {
    const m = new Map<string, number>();
    for (const { i } of rows) {
      const qty = n0(i.NISTM) || n0(i.VSOLM);
      m.set(`${i.LGNUM}|${i.NLTYP}|${i.MATNR}|${i.MEINS}`, (m.get(`${i.LGNUM}|${i.NLTYP}|${i.MATNR}|${i.MEINS}`) || 0) + qty);
      m.set(`${i.LGNUM}|${i.VLTYP}|${i.MATNR}|${i.MEINS}`, (m.get(`${i.LGNUM}|${i.VLTYP}|${i.MATNR}|${i.MEINS}`) || 0) - qty);
    }
    return m;
  };
  const a = net(cur), b = net(prev);
  materialTexts(c, [...cur, ...prev].map(x => x.i.MATNR));
  const keys = [...new Set([...a.keys(), ...b.keys()])];
  const changes = keys.map(k => { const [lg, t, mat, u] = k.split('|'); const x = a.get(k) || 0, y = b.get(k) || 0; return { WAREHOUSE: whs(c, lg), STORAGE_TYPE: stype(c, lg, t), MATERIAL: mat, DESCRIPTION: materialTexts(c, [mat]).get(mat) || '', CURRENT: q3(x), PREVIOUS: q3(y), CHANGE: q3(x - y), UNIT: u, _d: Math.abs(x - y) }; }).filter(r => r._d).sort((p, q) => q._d - p._d);
  const weekly = [...countBy(mv, x => weekStart(x.date)).entries()].sort().reverse().slice(0, 12).map(([w, n]) => ({ WEEK: fd(w), MOVEMENTS: n }));
  const s = stockSummary(c);
  return {
    sections: [
      { title: `Warehouse stock change \u2014 ${label}`, columns: [['WAREHOUSE', 'Warehouse'], ['STORAGE_TYPE', 'Storage type'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['CURRENT', 'Net change (current week)'], ['PREVIOUS', 'Net change (previous week)'], ['CHANGE', 'Difference'], ['UNIT', 'Unit']], rows: changes.map(({ _d, ...r }) => r), stats: [{ label: 'Movements current week', value: fmt(cur.length) }, { label: 'Movements previous week', value: fmt(prev.length) }, { label: 'Quants on hand now', value: fmt(s.qs.length) }, { label: 'Stock value now', value: s.totalValue }], note: `WM stores current quants (LQUA), not weekly stock snapshots. The weekly change is therefore computed from every confirmed transfer order item (LTAP, confirmation date QDATU, else TO creation date): + into the destination storage type, \u2212 out of the source storage type. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Confirmed warehouse movements per week (latest weeks with movements)', columns: [['WEEK', 'Week starting'], ['MOVEMENTS', 'Confirmed TO items']], rows: weekly, note: 'Live LTAP/LTAK.' }
    ],
    facts: { ecc_date: fd(c.now.date), comparison: label, current_week_movements: cur.length, previous_week_movements: prev.length, largest_changes: changes.slice(0, 12).map(({ _d, ...r }) => r), recent_weeks: weekly, stock_now: { quants: s.qs.length, value: s.totalValue } }
  };
}

function trMonth(c: Ctx): Built {
  const all = trs(c); const items = trItems(c);
  const thisM = monthStart(c.now.date); const lastM = monthStart(addDays(thisM, -1));
  const inM = (d: string, m: string) => d.slice(0, 6) === m.slice(0, 6);
  let cur = all.filter(t => inM(t.BDATU, thisM)), prev = all.filter(t => inM(t.BDATU, lastM));
  let label = `this month (${ym(thisM)}) vs last month (${ym(lastM)})`;
  if (!cur.length && !prev.length) {
    const months = [...new Set(all.map(t => t.BDATU.slice(0, 6)))].filter(m => m && m !== '000000').sort().reverse();
    const [m1, m2] = [months[0] || '', months[1] || ''];
    cur = all.filter(t => t.BDATU.slice(0, 6) === m1); prev = all.filter(t => t.BDATU.slice(0, 6) === m2);
    label = `no transfer requirements this month or last month; latest month with data (${m1 ? ym(m1 + '01') : '-'}) vs the previous month with data (${m2 ? ym(m2 + '01') : '-'})`;
  }
  const itemCount = (rows: Row[]) => { const k = new Set(rows.map(trKey)); return items.filter(i => k.has(trKey(i))).length; };
  const dims: [string, (t: Row) => string][] = [['Warehouse', t => whs(c, t.LGNUM)], ['WM movement type', t => mvt(c, t.LGNUM, t.BWLVS)], ['Status', t => trStatus(c, t.STATU)], ['Requirement type', t => t.BETYP ? (betypT(c).get(`${t.LGNUM}|${t.BETYP}`) || t.BETYP) : '(none)'], ['Created by', t => t.BNAME || '(none)']];
  const cmp = dims.flatMap(([d, f]) => { const x = countBy(cur, f), y = countBy(prev, f); return [...new Set([...x.keys(), ...y.keys()])].map(k => ({ DIMENSION: d, VALUE: k, CURRENT: x.get(k) || 0, PREVIOUS: y.get(k) || 0, CHANGE: (x.get(k) || 0) - (y.get(k) || 0) })); });
  const monthly = [...countBy(all, t => t.BDATU.slice(0, 6)).entries()].filter(([m]) => m !== '000000').sort().map(([m, n]) => ({ MONTH: ym(m + '01'), TRS: n }));
  return {
    sections: [
      { title: `Transfer requirements \u2014 ${label}`, columns: [['DIMENSION', 'Dimension'], ['VALUE', 'Value'], ['CURRENT', 'Current'], ['PREVIOUS', 'Previous'], ['CHANGE', 'Change']], rows: cmp, stats: [{ label: 'Current period', value: `${fmt(cur.length)} TRs / ${fmt(itemCount(cur))} items` }, { label: 'Previous period', value: `${fmt(prev.length)} TRs / ${fmt(itemCount(prev))} items` }, { label: 'Change', value: `${cur.length - prev.length >= 0 ? '+' : ''}${fmt(cur.length - prev.length)} (${prev.length ? pct(cur.length - prev.length, prev.length) : 'n/a'})` }, { label: 'All transfer requirements', value: fmt(all.length) }], note: `Complete live LTBK (${fmt(all.length)} headers) and LTBP (${fmt(items.length)} items), counted by creation date BDATU. ECC date ${fd(c.now.date)}.` },
      { title: 'Transfer requirements in the compared periods', columns: [['PERIOD', 'Period'], ...TR_COLS], rows: [...cur.map(t => trRow(c, t, { PERIOD: 'Current' })), ...prev.map(t => trRow(c, t, { PERIOD: 'Previous' }))], note: 'Live LTBK.', pageSize: 25 },
      { title: 'Transfer requirements per month (all months with data)', columns: [['MONTH', 'Month'], ['TRS', 'Transfer requirements']], rows: monthly, note: 'Live LTBK, complete.' }
    ],
    facts: { ecc_date: fd(c.now.date), comparison: label, current: cur.length, previous: prev.length, current_items: itemCount(cur), previous_items: itemCount(prev), by_dimension: cmp.filter(r => r.CHANGE).slice(0, 30), total_trs: all.length, months_with_data: monthly.slice(-12) }
  };
}

function storageTypes(c: Ctx): Built {
  const s = stockSummary(c); const f = parseFilters(c);
  const n = nums(c.query);
  let obj = f.matnr ? { kind: 'Material', id: f.matnr, reason: 'named in the question' } : null;
  if (!obj) {
    const tokenMat = (c.query.match(/\b[A-Z0-9]+(?:-[A-Z0-9]+)+\b|\b[A-Z]+\d+[A-Z0-9]*\b/g) || []).find(t => s.qs.some(q => q.MATNR === t.toUpperCase()));
    if (tokenMat) obj = { kind: 'Material', id: tokenMat.toUpperCase(), reason: 'named in the question' };
  }
  if (!obj && n.length) {
    const d = n.map(pad10).find(x => tos(c).some(t => t.VBELN === x));
    if (d) obj = { kind: 'Delivery', id: d, reason: 'named in the question' };
  }
  if (!obj) {
    const best = [...countBy(s.qs, q => q.MATNR).entries()].map(([m]) => ({ m, types: new Set(s.qs.filter(q => q.MATNR === m).map(q => `${q.LGNUM}|${q.LGTYP}`)).size, qs: s.qs.filter(q => q.MATNR === m).length })).sort((a, b) => b.types - a.types || b.qs - a.qs)[0];
    obj = { kind: 'Material', id: best?.m || '', reason: `no object was named, so the material stored in the most storage types (${best?.types || 0}) was selected` };
  }
  const qs = obj.kind === 'Material' ? s.qs.filter(q => q.MATNR === obj!.id) : s.qs.filter(q => toItems(c).some(i => i.VBELN === obj!.id && i.MATNR === q.MATNR && i.LGNUM === q.LGNUM));
  materialTexts(c, qs.map(q => q.MATNR));
  const byType = [...countBy(qs, q => `${q.LGNUM}|${q.LGTYP}`).entries()].map(([k]) => {
    const [lg, t] = k.split('|'); const g = qs.filter(q => q.LGNUM === lg && q.LGTYP === t);
    const meaning = interim(t) ? `Interim area (${stypeT(c).get(`${lg}|${t}`) || 'interim'}): stock waits here between an inventory posting and the putaway/removal transfer order; it is not in a final bin.` : `Physical storage type (${stypeT(c).get(`${lg}|${t}`) || ''}): stock in final storage bins.`;
    return { WAREHOUSE: whs(c, lg), STORAGE_TYPE: stype(c, lg, t), QUANTS: g.length, BINS: new Set(g.map(q => q.LGPLA)).size, QUANTITY: [...countBy(g, q => q.MEINS).keys()].map(u => `${q3(g.filter(q => q.MEINS === u).reduce((a, q) => a + n0(q.GESME), 0))} ${u}`).join('; '), CATEGORIES: [...countBy(g, q => bestq(c, q.BESTQ)).entries()].map(([k2, v]) => `${k2}: ${v}`).join('; '), NEGATIVE: g.filter(q => n0(q.GESME) < 0).length, PENDING: g.filter(q => n0(q.EINME) || n0(q.AUSME)).length, MEANING: meaning };
  });
  const statusExpl = [
    ...[...dom(c, 'LQUA', 'BESTQ').entries()].map(([k, v]) => ({ STATUS: `Stock category "${v}"${k ? ` (${k})` : ''}`, PRESENT: qs.filter(q => (q.BESTQ || '') === k).length, MEANING: k === '' ? 'Freely usable stock.' : k === 'Q' ? 'In quality inspection; cannot be used or shipped until the inspection lot decision releases it.' : k === 'S' ? 'Blocked stock; not usable until it is released by a posting change.' : k === 'R' ? 'Customer returns stock awaiting a decision.' : '' })),
    { STATUS: 'Negative quant', PRESENT: qs.filter(q => n0(q.GESME) < 0).length, MEANING: 'More was removed than was recorded; typically in an interim area after a goods issue posted before the stock was put away. Needs clearing.' },
    { STATUS: 'Stock for putaway / pick quantity', PRESENT: qs.filter(q => n0(q.EINME) || n0(q.AUSME)).length, MEANING: 'A transfer order is open for this quant; the quantity is reserved until the TO is confirmed.' },
    { STATUS: 'Blocked quant or bin', PRESENT: qs.filter(q => quantBlock(q)).length, MEANING: 'Putaway/removal blocked manually, by an open TO (system block) or by physical inventory.' }
  ];
  return {
    sections: [
      { title: `Storage types for ${obj.kind.toLowerCase()} ${obj.id} ${materialTexts(c, [obj.id]).get(obj.id) ? `(${materialTexts(c, [obj.id]).get(obj.id)})` : ''}`.trim(), columns: [['WAREHOUSE', 'Warehouse'], ['STORAGE_TYPE', 'Storage type'], ['QUANTS', 'Quants'], ['BINS', 'Bins'], ['QUANTITY', 'Quantity'], ['CATEGORIES', 'Stock categories'], ['NEGATIVE', 'Negative quants'], ['PENDING', 'Open TO quantity'], ['MEANING', 'What it means']], rows: byType, stats: [{ label: 'Object', value: `${obj.kind} ${obj.id}` }, { label: 'Selection', value: obj.reason }, { label: 'Storage types', value: fmt(byType.length) }, { label: 'Quants', value: fmt(qs.length) }], note: `Live LQUA for the object; storage type names from T301T, stock categories from domain BESTQ (DD07T). Name a material (e.g. "material 100-100") to choose another object.` },
      { title: 'Status explanations (plain language)', columns: [['STATUS', 'Status'], ['PRESENT', 'Quants with this status'], ['MEANING', 'Meaning']], rows: statusExpl, note: 'Status names from ECC (DD07T); counts from live LQUA.' },
      { title: 'Quants of the object', columns: QUANT_COLS, rows: qs.map(q => quantRow(c, q, s.pf)), note: 'Live LQUA.', pageSize: 25 }
    ],
    facts: { object: obj, storage_types: byType, status_explanations: statusExpl.filter(x => x.PRESENT) }
  };
}

function trace(c: Ctx): Built {
  const heads = tos(c); const items = toItems(c);
  const n = nums(c.query).map(pad10);
  let delivery = n.find(x => heads.some(t => t.VBELN === x)) || '';
  let toHit = !delivery ? heads.find(t => n.includes(t.TANUM)) : undefined;
  let reason = delivery || toHit ? 'named in the question' : '';
  if (!delivery && !toHit) {
    const withDel = heads.filter(t => t.VBELN).sort((a, b) => (a.KQUIT === 'X' ? 1 : 0) - (b.KQUIT === 'X' ? 1 : 0) || `${b.BDATU}${b.BZEIT}`.localeCompare(`${a.BDATU}${a.BZEIT}`));
    delivery = withDel[0]?.VBELN || '';
    reason = `no object was named, so the most recent ${withDel[0]?.KQUIT === 'X' ? '' : 'open '}picking transfer order with a delivery was selected`;
  }
  const chainTos = delivery ? heads.filter(t => t.VBELN === delivery) : toHit ? [toHit] : [];
  const keys = new Set(chainTos.map(toKey));
  const chainItems = items.filter(i => keys.has(toKey(i)));
  const lg = chainTos[0]?.LGNUM || '';
  const mats = [...new Set(chainItems.map(i => i.MATNR))];
  materialTexts(c, mats);
  const s = stockSummary(c);
  const binsUsed = new Set(chainItems.flatMap(i => [binKey(i.LGNUM, i.VLTYP, i.VLPLA), binKey(i.LGNUM, i.NLTYP, i.NLPLA)]));
  const quantsNow = s.qs.filter(q => binsUsed.has(binKey(q.LGNUM, q.LGTYP, q.LGPLA)) && mats.includes(q.MATNR));
  const trKeys = new Set(chainTos.filter(t => n0(t.TBNUM)).map(t => `${t.LGNUM}|${t.TBNUM}`));
  const chainTrs = trs(c).filter(t => trKeys.has(trKey(t)));
  const likp = delivery ? rd(c, `LIKP (delivery ${delivery})`, 'LIKP', ['VBELN', 'LFART', 'KUNNR', 'WADAT', 'WADAT_IST', 'ERDAT', 'ERNAM', 'LGNUM', 'VSTEL'], `VBELN = ${quote(delivery)}`) : [];
  const vbuk = delivery ? rd(c, `VBUK (delivery ${delivery} status)`, 'VBUK', ['VBELN', 'KOSTK', 'LVSTK', 'WBSTK', 'GBSTK'], `VBELN = ${quote(delivery)}`) : [];
  const statusOf = (f: string) => vbuk[0] ? `${vbuk[0][f] || '-'} \u2014 ${dom(c, 'VBUK', f).get(vbuk[0][f]) || ''}` : '';
  const chain = [
    ...(likp[0] ? [{ STEP: '1. Delivery', OBJECT: delivery, DATE: fd(likp[0].ERDAT), STATUS: `Picking ${statusOf('KOSTK')}; WM ${statusOf('LVSTK')}; Goods movement ${statusOf('WBSTK')}`, DETAIL: `Type ${likp[0].LFART}, ship-to ${likp[0].KUNNR}, planned GI ${fd(likp[0].WADAT)}${valid(likp[0].WADAT_IST) ? `, actual GI ${fd(likp[0].WADAT_IST)}` : ''}, created by ${likp[0].ERNAM}` }] : delivery ? [{ STEP: '1. Delivery', OBJECT: delivery, DATE: '', STATUS: 'Not found in LIKP', DETAIL: 'The delivery referenced by the TO does not exist (archived or deleted).' }] : []),
    ...chainTrs.map(t => ({ STEP: '2. Transfer requirement', OBJECT: unpad(t.TBNUM), DATE: fd(t.BDATU), STATUS: trStatus(c, t.STATU), DETAIL: `${mvt(c, t.LGNUM, t.BWLVS)}; ${req(c, t.LGNUM, t.BETYP, t.BENUM)}` })),
    ...chainTos.map(t => ({ STEP: '3. Transfer order (picking)', OBJECT: unpad(t.TANUM), DATE: `${fd(t.BDATU)} ${ft(t.BZEIT)}`, STATUS: toStatus(t), DETAIL: `${mvt(c, t.LGNUM, t.BWLVS)}; created by ${t.BNAME}; ${(itemsByTo(c).get(toKey(t)) || []).length} items` })),
    ...chainItems.map(i => ({ STEP: '4. TO item (pick)', OBJECT: `${unpad(i.TANUM)}/${unpad(i.TAPOS)}`, DATE: fd(i.QDATU), STATUS: i.PQUIT === 'X' ? 'Confirmed' : 'Not confirmed', DETAIL: `${i.MATNR}: ${q3(n0(i.VSOLM))} ${i.MEINS} from ${stype(c, i.LGNUM, i.VLTYP)}/${i.VLPLA} to ${stype(c, i.LGNUM, i.NLTYP)}/${i.NLPLA}${n0(i.NDIFM) || n0(i.VDIFM) ? `; difference ${q3(n0(i.NDIFM) || n0(i.VDIFM))}` : ''}` })),
    ...quantsNow.map(q => ({ STEP: '5. Warehouse stock now (quant)', OBJECT: unpad(q.LQNUM), DATE: fd(q.BDATU), STATUS: bestq(c, q.BESTQ), DETAIL: `${q.MATNR}: ${q3(n0(q.GESME))} ${q.MEINS} in ${stype(c, q.LGNUM, q.LGTYP)}/${q.LGPLA}${n0(q.AUSME) ? `; pick quantity ${q3(n0(q.AUSME))}` : ''}` }))
  ];
  return {
    sections: [
      { title: `Trace \u2014 ${delivery ? `delivery ${delivery}` : `transfer order ${unpad(toHit?.TANUM || '')}`} across warehouse stock, transfer orders and picking`, columns: [['STEP', 'Step'], ['OBJECT', 'Object'], ['DATE', 'Date'], ['STATUS', 'Status'], ['DETAIL', 'Detail']], rows: chain, stats: [{ label: 'Selection', value: reason }, { label: 'Warehouse', value: whs(c, lg) }, { label: 'Transfer orders', value: fmt(chainTos.length) }, { label: 'TO items', value: fmt(chainItems.length) }, { label: 'Quants now in the bins used', value: fmt(quantsNow.length) }], note: `Live LIKP/VBUK (status texts DD07T), LTBK, LTAK/LTAP and LQUA. Name a delivery or TO number to trace another object. ECC date ${fd(c.now.date)}.` },
      { title: 'Transfer order items of the trace', columns: ITEM_COLS, rows: chainItems.map(i => itemRow(c, i)), note: 'Live LTAP.' }
    ],
    facts: { object: delivery ? { delivery } : { transfer_order: unpad(toHit?.TANUM || '') }, selection: reason, chain, materials: mats.map(m => `${m} ${materialTexts(c, [m]).get(m) || ''}`.trim()) },
    style: 'explain'
  };
}

const pickItems = (c: Ctx) => cached(c, 'pick', () => toItems(c).filter(i => direction(i) === 'Picking' || !!toHeadMap(c).get(toKey(i))?.VBELN));
function pickingIssueRows(c: Ctx) {
  return cached(c, 'pickIssues', () => {
    const items = pickItems(c);
    const dels = [...new Set(items.map(i => i.VBELN || toHeadMap(c).get(toKey(i))?.VBELN || '').filter(Boolean))];
    const likp = new Set(rdIn(c, 'LIKP (deliveries referenced by picking TOs)', 'LIKP', ['VBELN'], 'VBELN', dels).map(r => r.VBELN));
    const stats = new Map<string, { n: number; s: number; s2: number }>();
    for (const i of items) { const v = n0(i.VSOLM); const e = stats.get(i.MATNR) || { n: 0, s: 0, s2: 0 }; e.n++; e.s += v; e.s2 += v * v; stats.set(i.MATNR, e); }
    const out: (ReturnType<typeof itemRow> & { FINDINGS: string; SEV: number })[] = [];
    for (const i of items) {
      const h = toHeadMap(c).get(toKey(i)); const f: string[] = []; let sev = 0;
      const del = i.VBELN || h?.VBELN || '';
      if (!i.MATNR) { f.push('Missing data: no material'); sev += 3; }
      if (!n0(i.VSOLM)) { f.push('Unusual value: zero target quantity'); sev += 2; }
      if (i.PQUIT === 'X' && !valid(i.QDATU)) { f.push('Missing data: confirmed without confirmation date'); sev += 1; }
      if (i.PQUIT === 'X' && !i.QNAME) { f.push('Missing data: confirmed without confirming user'); sev += 1; }
      if (h && h.KQUIT === 'X' && i.PQUIT !== 'X') { f.push('Inconsistent status: TO confirmed, item not confirmed'); sev += 3; }
      if (h && h.KQUIT !== 'X' && i.PQUIT === 'X' && (itemsByTo(c).get(toKey(i)) || []).every(x => x.PQUIT === 'X')) { f.push('Inconsistent status: all items confirmed, TO still open'); sev += 3; }
      if (n0(i.NDIFM) || n0(i.VDIFM) || n0(i.RDIFM)) { f.push(`Unusual value: confirmation difference ${q3(n0(i.NDIFM) || n0(i.VDIFM) || n0(i.RDIFM))} ${i.MEINS}`); sev += 2; }
      if (i.PQUIT === 'X' && n0(i.NISTM) !== n0(i.VSOLM) && !(n0(i.NDIFM) || n0(i.VDIFM) || n0(i.RDIFM))) { f.push(`Unusual value: actual ${q3(n0(i.NISTM))} \u2260 target ${q3(n0(i.VSOLM))}`); sev += 2; }
      if (h?.BETYP === 'L' && !del) { f.push('Missing data: requirement type sales document but no delivery'); sev += 2; }
      if (del && !likp.has(del)) { f.push(`Inconsistent: delivery ${del} not found in LIKP`); sev += 2; }
      const st = stats.get(i.MATNR);
      if (st && st.n >= 10) { const mean = st.s / st.n; const sd = Math.sqrt(Math.max(0, st.s2 / st.n - mean * mean)); if (sd && n0(i.VSOLM) > mean + 3 * sd) { f.push(`Unusual value: quantity above material mean + 3 std dev (${q3(mean)})`); sev += 1; } }
      if (f.length) out.push({ ...itemRow(c, i), FINDINGS: f.join('; '), SEV: sev });
    }
    return { items, out: out.sort((a, b) => b.SEV - a.SEV) };
  });
}

function pickingIssues(c: Ctx): Built {
  const { items, out } = pickingIssueRows(c);
  const cat = countBy(out.flatMap(r => r.FINDINGS.split('; ').map(x => x.replace(/ \d[\d,.]*.*$/, '').replace(/delivery \S+/, 'delivery'))), x => x);
  return {
    sections: [
      { title: 'Picking items with unusual values, missing data or inconsistent statuses', columns: [...ITEM_COLS, ['FINDINGS', 'Findings']], rows: out.map(({ SEV, ...r }) => r), stats: [{ label: 'Picking TO items checked', value: fmt(items.length) }, { label: 'Items with findings', value: fmt(out.length) }, { label: 'Inconsistent statuses', value: fmt(out.filter(r => /Inconsistent status/.test(r.FINDINGS)).length) }, { label: 'Missing data', value: fmt(out.filter(r => /Missing data/.test(r.FINDINGS)).length) }], note: `Every picking TO item in live LTAP (stock removal from a storage type into an interim area, or a TO with a delivery reference), checked against its LTAK header and LIKP. Outlier rule (stated): above the material's mean + 3 std dev (materials with \u2265 10 picks). ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Items']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ FINDING: k, COUNT: v })), note: 'Live LTAP/LTAK/LIKP.' }
    ],
    facts: { checked: items.length, flagged: out.length, by_finding: Object.fromEntries(cat), examples: out.slice(0, 15).map(({ SEV, ...r }) => r) }
  };
}

function putawayData(c: Ctx) {
  return cached(c, 'putaway', () => {
    const s = stockSummary(c);
    const items = toItems(c).filter(i => direction(i) === 'Putaway');
    const openItems = items.filter(i => i.PQUIT !== 'X');
    const waiting = s.qs.filter(q => interim(q.LGTYP) && n0(q.GESME) > 0 && /\bGR\b|receipt|r\u00e9cep|wareneing/i.test(stypeT(c).get(`${q.LGNUM}|${q.LGTYP}`) || ''));
    const pending = s.qs.filter(q => n0(q.EINME) > 0);
    const openTrs = trs(c).filter(t => t.STATU !== 'E' && (t.TRART === 'E' || /^1|^5/.test(unpad(t.BWLVS))));
    const rows: Record<string, string | number>[] = [];
    for (const i of openItems) { const h = toHeadMap(c).get(toKey(i)); const age = days(h?.BDATU || c.now.date, c.now.date); const val = valueOf(s.pf, i.MATNR, i.WERKS, n0(i.VSOLM)); rows.push({ KIND: 'Open putaway TO item', OBJECT: `TO ${unpad(i.TANUM)}/${unpad(i.TAPOS)}`, WAREHOUSE: whs(c, i.LGNUM), MATERIAL: i.MATNR, QUANTITY: `${q3(n0(i.VSOLM))} ${i.MEINS}`, WHERE: `${stype(c, i.LGNUM, i.VLTYP)}/${i.VLPLA} \u2192 ${stype(c, i.LGNUM, i.NLTYP)}/${i.NLPLA}`, SINCE: fd(h?.BDATU || ''), AGE_DAYS: age, VALUE: val.cur ? amt(val.v, val.cur) : '', REFERENCE: req(c, i.LGNUM, h?.BETYP || '', h?.BENUM || ''), ATTENTION: `Business: stock not available in a bin for ${fmt(age)} days; Technical: confirm or cancel TO (LT12/LT15)`, _p: age + val.v / 1000 }); }
    for (const q of waiting) { const age = days(q.WDATU || q.BDATU, c.now.date); const val = valueOf(s.pf, q.MATNR, q.WERKS, n0(q.GESME)); rows.push({ KIND: 'Stock waiting in GR interim area', OBJECT: `Quant ${unpad(q.LQNUM)}`, WAREHOUSE: whs(c, q.LGNUM), MATERIAL: q.MATNR, QUANTITY: `${q3(n0(q.GESME))} ${q.MEINS}`, WHERE: `${stype(c, q.LGNUM, q.LGTYP)}/${q.LGPLA}`, SINCE: fd(q.WDATU || q.BDATU), AGE_DAYS: age, VALUE: val.cur ? amt(val.v, val.cur) : '', REFERENCE: req(c, q.LGNUM, q.BETYP, q.BENUM), ATTENTION: n0(q.EINME) ? 'Putaway TO open; confirm it' : 'No putaway TO: create TO from the transfer requirement (LB10/LT06)', _p: age + val.v / 1000 }); }
    for (const t of openTrs) { const age = days(t.BDATU, c.now.date); rows.push({ KIND: 'Unprocessed putaway transfer requirement', OBJECT: `TR ${unpad(t.TBNUM)}`, WAREHOUSE: whs(c, t.LGNUM), MATERIAL: '', QUANTITY: `${n0(t.ANZPS)} items`, WHERE: mvt(c, t.LGNUM, t.BWLVS), SINCE: fd(t.BDATU), AGE_DAYS: age, VALUE: '', REFERENCE: req(c, t.LGNUM, t.BETYP, t.BENUM) || (t.MBLNR ? `Material doc ${t.MBLNR}/${t.MJAHR}` : ''), ATTENTION: `${trStatus(c, t.STATU)}; create the putaway TO (LB10)`, _p: age }); }
    rows.sort((a, b) => n0(b._p) - n0(a._p));
    return { items, openItems, waiting, pending, openTrs, rows: rows.map(({ _p, ...r }) => r) };
  });
}

function putawayAttention(c: Ctx): Built {
  const p = putawayData(c);
  return {
    sections: [
      { title: 'Putaway requiring immediate business or technical attention', columns: [['KIND', 'Issue'], ['OBJECT', 'Object'], ['WAREHOUSE', 'Warehouse'], ['MATERIAL', 'Material'], ['QUANTITY', 'Quantity'], ['WHERE', 'Where'], ['SINCE', 'Since'], ['AGE_DAYS', 'Age (days)'], ['VALUE', 'Value'], ['REFERENCE', 'Reference'], ['ATTENTION', 'Attention needed']], rows: p.rows, stats: [{ label: 'Putaway TO items (all)', value: fmt(p.items.length) }, { label: 'Open putaway TO items', value: fmt(p.openItems.length) }, { label: 'Quants waiting in GR interim areas', value: fmt(p.waiting.length) }, { label: 'Open putaway TRs', value: fmt(p.openTrs.length) }], note: `Putaway = TO item from an interim (9xx) storage type into a storage type (live LTAP); GR interim areas identified by their T301T name; open TRs = LTBK status not "Processing complete" for putaway movements (shipment type E, or WM movement types 1xx/5xx = goods receipts). Priority = age in days + value/1000. ECC date ${fd(c.now.date)}.`, pageSize: 25 }
    ],
    facts: { putaway_items: p.items.length, open_putaway_items: p.openItems.length, waiting_in_gr_area: p.waiting.length, open_putaway_trs: p.openTrs.length, top: p.rows.slice(0, 15) }
  };
}

function piData(c: Ctx) {
  return cached(c, 'pi', () => {
    const it = piItems(c); const hd = piHeads(c);
    const bm = bins(c);
    return { it, hd, bm };
  });
}
function piRecurring(c: Ctx): Built {
  const { it, hd, bm } = piData(c);
  const from = addDays(c.now.date, -90);
  const recent = it.filter(r => (r.IDATU || '') >= from);
  const latest = maxDate(it, 'IDATU');
  const scope = recent.length ? recent : it;
  const scopeLabel = recent.length ? `last 90 days (${fd(from)}\u2013${fd(c.now.date)})` : `no physical inventory in the last 90 days (since ${fd(from)}); all ${fmt(it.length)} inventory items in ECC are analysed (latest ${fd(latest)})`;
  const groups: [string, (r: Row) => string][] = [['Storage bin', r => `${whs(c, r.LGNUM)} / ${stype(c, r.LGNUM, r.LGTYP)} / ${r.LGPLA}`], ['Storage type', r => `${whs(c, r.LGNUM)} / ${stype(c, r.LGNUM, r.LGTYP)}`], ['Status', r => piStatus(c, r.ISTAT)], ['Inventory method', r => piType(c, r.KZINV)], ['Triggering transfer order', r => n0(r.TANUM) ? `TO ${unpad(r.TANUM)}` : '(none)'], ['Material', r => r.MATNR || '(empty bin)']];
  const rec = groups.flatMap(([g, f]) => [...countBy(scope, f).entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ PATTERN: g, VALUE: k, OCCURRENCES: n, CANCELED: scope.filter(r => f(r) === k && r.ISTAT === 'S').length, WITH_DIFFERENCE: scope.filter(r => f(r) === k && n0(r.MENGA) !== n0(r.GESME)).length })));
  const neverCounted = bm.filter(b => !valid(b.IDATU) && !interim(b.LGTYP));
  const binsCounted = new Set(it.map(r => binKey(r.LGNUM, r.LGTYP, r.LGPLA)));
  const problems = [
    { PROBLEM: 'Inventory documents canceled instead of counted', COUNT: scope.filter(r => r.ISTAT === 'S').length, DETAIL: `${pct(scope.filter(r => r.ISTAT === 'S').length, scope.length)} of inventory items` },
    { PROBLEM: 'Counted quantity differs from book quantity', COUNT: scope.filter(r => n0(r.MENGA) !== n0(r.GESME)).length, DETAIL: 'LINV-MENGA vs GESME' },
    { PROBLEM: 'Inventory not completed (not counted / partially counted)', COUNT: scope.filter(r => ['N', 'A'].includes(r.ISTAT)).length, DETAIL: 'Status N or A' },
    { PROBLEM: 'Bins inventoried more than once', COUNT: [...countBy(scope, r => binKey(r.LGNUM, r.LGTYP, r.LGPLA)).values()].filter(n => n > 1).length, DETAIL: 'Same bin in several inventory items' },
    { PROBLEM: 'Storage bins never inventoried (no last inventory date)', COUNT: neverCounted.length, DETAIL: `${pct(neverCounted.length, bm.filter(b => !interim(b.LGTYP)).length)} of non-interim bins (LAGP-IDATU)` }
  ];
  return {
    sections: [
      { title: `Physical inventory problems \u2014 ${scopeLabel}`, columns: [['PROBLEM', 'Problem'], ['COUNT', 'Count'], ['DETAIL', 'Detail']], rows: problems, stats: [{ label: 'Inventory items (LINV)', value: fmt(it.length) }, { label: 'Inventory documents (LINK)', value: fmt(hd.length) }, { label: 'In last 90 days', value: fmt(recent.length) }, { label: 'Latest inventory', value: fd(latest) }, { label: 'Bins ever inventoried', value: fmt(binsCounted.size) }], note: `Live LINV/LINK and LAGP. Status and inventory method texts from ECC domains LVS_ISTAT/LVS_KZINV (DD07T). ECC date ${fd(c.now.date)}.` },
      { title: 'Recurring patterns (2 or more occurrences)', columns: [['PATTERN', 'Pattern'], ['VALUE', 'Value'], ['OCCURRENCES', 'Occurrences'], ['CANCELED', 'Canceled'], ['WITH_DIFFERENCE', 'With difference']], rows: rec, note: 'Live LINV.' },
      { title: 'Physical inventory items', columns: [['WAREHOUSE', 'Warehouse'], ['DOC', 'Inventory document'], ['ITEM', 'Item'], ['STORAGE_TYPE', 'Storage type'], ['BIN', 'Bin'], ['MATERIAL', 'Material'], ['STATUS', 'Status'], ['METHOD', 'Method'], ['BOOK', 'Book qty'], ['COUNTED', 'Counted qty'], ['DATE', 'Inventory date'], ['TO', 'Transfer order']], rows: scope.map(r => ({ WAREHOUSE: whs(c, r.LGNUM), DOC: r.IVNUM, ITEM: unpad(r.IVPOS), STORAGE_TYPE: stype(c, r.LGNUM, r.LGTYP), BIN: r.LGPLA, MATERIAL: r.MATNR, STATUS: lab(dom(c, 'LINV', 'ISTAT'), r.ISTAT), METHOD: lab(dom(c, 'LINV', 'KZINV'), r.KZINV), BOOK: q3(n0(r.GESME)), COUNTED: q3(n0(r.MENGA)), DATE: fd(r.IDATU), TO: unpad(r.TANUM) })), note: 'Live LINV.', pageSize: 25 }
    ],
    facts: { scope: scopeLabel, items_total: it.length, documents_total: hd.length, recent_90_days: recent.length, latest_inventory: fd(latest), problems, recurring: rec.slice(0, 15) }
  };
}

function piEvidence(c: Ctx): Built {
  const { it, hd, bm } = piData(c);
  const bmap = binMap(c);
  const rows = it.map(r => { const b = bmap.get(binKey(r.LGNUM, r.LGTYP, r.LGPLA)); const t = n0(r.TANUM) ? toHeadMap(c).get(`${r.LGNUM}|${r.TANUM}`) : undefined; return { WAREHOUSE: whs(c, r.LGNUM), DOC: r.IVNUM, ITEM: unpad(r.IVPOS), STORAGE_TYPE: stype(c, r.LGNUM, r.LGTYP), BIN: r.LGPLA, MATERIAL: r.MATNR, PLANT: r.WERKS, BATCH: r.CHARG, STATUS: lab(dom(c, 'LINV', 'ISTAT'), r.ISTAT), METHOD: lab(dom(c, 'LINV', 'KZINV'), r.KZINV), BOOK: q3(n0(r.GESME)), COUNTED: q3(n0(r.MENGA)), UNIT: r.MEINS, DATE: fd(r.IDATU), USER: r.UNAME, QUANT: unpad(r.LQNUM), TO: t ? `${unpad(t.TANUM)} (${fd(t.BDATU)}, ${mvt(c, t.LGNUM, t.BWLVS)}, ${toStatus(t)})` : unpad(r.TANUM), BIN_LAST_INV: fd(b?.IDATU || ''), SOURCE: `LINV ${r.LGNUM}/${r.IVNUM}/${r.IVPOS}` }; });
  const statusRows = [...countBy(it, r => lab(dom(c, 'LINV', 'ISTAT'), r.ISTAT)).entries()].map(([k, n]) => ({ STATUS: k, ITEMS: n }));
  return {
    sections: [
      { title: 'Physical inventory \u2014 underlying ECC documents and source evidence', columns: [['WAREHOUSE', 'Warehouse (org.)'], ['DOC', 'Inventory document'], ['ITEM', 'Item'], ['STORAGE_TYPE', 'Storage type'], ['BIN', 'Storage bin'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['BATCH', 'Batch'], ['STATUS', 'Status'], ['METHOD', 'Inventory method'], ['BOOK', 'Book qty'], ['COUNTED', 'Counted qty'], ['UNIT', 'Unit'], ['DATE', 'Inventory date'], ['USER', 'User'], ['QUANT', 'Quant'], ['TO', 'Triggering TO'], ['BIN_LAST_INV', 'Bin last inventory'], ['SOURCE', 'Source record']], rows, stats: [{ label: 'Inventory items (LINV)', value: fmt(it.length) }, { label: 'Inventory document headers (LINK)', value: fmt(hd.length) }, { label: 'Warehouses', value: fmt(new Set(it.map(r => r.LGNUM)).size) }, { label: 'Bins with last-inventory date', value: fmt(bm.filter(b => valid(b.IDATU)).length) }], note: `Live LINV (all items), LINK (headers), LAGP (bin inventory date) and LTAK (triggering TO). Status/method texts from DD07T. ${hd.length ? '' : 'LINK holds no header records in this system; the item records (LINV) carry document number, status and dates. '}ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Inventory items by status', columns: [['STATUS', 'Status'], ['ITEMS', 'Items']], rows: statusRows, note: 'Live LINV-ISTAT.' }
    ],
    facts: { items: rows.slice(0, 25), status_summary: statusRows, headers_in_link: hd.length }
  };
}

function diffData(c: Ctx) {
  const f = parseFilters(c);
  const s = stockSummary(c);
  const plantSet = f.bukrs ? new Set(plantsOfCompany(c, f.bukrs)) : null;
  const ok = (lg: string, werks: string, lgtyp: string, matnr: string, date: string) =>
    (!f.lgnum || lg === f.lgnum) && (!f.werks || werks === f.werks) && (!plantSet || plantSet.has(werks)) && (!f.lgtyp || lgtyp === f.lgtyp) && (!f.matnr || matnr === f.matnr) && (!f.range || (date >= f.range.from && date <= f.range.to));
  const diffTypes = new Set([...stypeT(c).entries()].filter(([, t]) => /differ|inventor|initial entry|init\.? ?entry/i.test(t)).map(([k]) => k));
  const quantDiffs = s.qs.filter(q => interim(q.LGTYP) && diffTypes.has(`${q.LGNUM}|${q.LGTYP}`) && ok(q.LGNUM, q.WERKS, q.LGTYP, q.MATNR, q.BDATU || q.WDATU));
  const toDiffs = toItems(c).filter(i => (n0(i.NDIFM) || n0(i.VDIFM) || n0(i.RDIFM)) && ok(i.LGNUM, i.WERKS, i.VLTYP, i.MATNR, i.QDATU));
  const piDiffs = piItems(c).filter(r => n0(r.MENGA) !== n0(r.GESME) && r.ISTAT !== 'S' && ok(r.LGNUM, r.WERKS, r.LGTYP, r.MATNR, r.IDATU));
  const rows: Record<string, string | number>[] = [
    ...quantDiffs.map(q => { const v = valueOf(s.pf, q.MATNR, q.WERKS, n0(q.GESME)); return { SOURCE: 'Stock in difference/inventory interim area (LQUA)', OBJECT: `Quant ${unpad(q.LQNUM)}`, WAREHOUSE: whs(c, q.LGNUM), PLANT: q.WERKS, STORAGE_TYPE: stype(c, q.LGNUM, q.LGTYP), BIN: q.LGPLA, MATERIAL: q.MATNR, DIFFERENCE: `${q3(n0(q.GESME))} ${q.MEINS}`, VALUE: v.cur ? amt(v.v, v.cur) : '', DATE: fd(q.BDATU || q.WDATU), REFERENCE: req(c, q.LGNUM, q.BETYP, q.BENUM) || (n0(q.BTANR) ? `TO ${unpad(q.BTANR)}` : '') }; }),
    ...toDiffs.map(i => ({ SOURCE: 'Transfer order confirmed with difference (LTAP)', OBJECT: `TO ${unpad(i.TANUM)}/${unpad(i.TAPOS)}`, WAREHOUSE: whs(c, i.LGNUM), PLANT: i.WERKS, STORAGE_TYPE: stype(c, i.LGNUM, i.VLTYP), BIN: i.VLPLA, MATERIAL: i.MATNR, DIFFERENCE: `${q3(n0(i.NDIFM) || n0(i.VDIFM) || n0(i.RDIFM))} ${i.MEINS}`, VALUE: (() => { const v = valueOf(s.pf, i.MATNR, i.WERKS, n0(i.NDIFM) || n0(i.VDIFM) || n0(i.RDIFM)); return v.cur ? amt(v.v, v.cur) : ''; })(), DATE: fd(i.QDATU), REFERENCE: i.QNAME ? `confirmed by ${i.QNAME}` : '' })),
    ...piDiffs.map(r => ({ SOURCE: 'Physical inventory count difference (LINV)', OBJECT: `Inventory ${r.IVNUM}/${unpad(r.IVPOS)}`, WAREHOUSE: whs(c, r.LGNUM), PLANT: r.WERKS, STORAGE_TYPE: stype(c, r.LGNUM, r.LGTYP), BIN: r.LGPLA, MATERIAL: r.MATNR, DIFFERENCE: `${q3(n0(r.MENGA) - n0(r.GESME))} ${r.MEINS}`, VALUE: '', DATE: fd(r.IDATU), REFERENCE: piStatus(c, r.ISTAT) }))
  ];
  const filtersLabel = [f.range ? `dates ${fd(f.range.from)}\u2013${fd(f.range.to)}` : '', f.lgnum ? `warehouse ${f.lgnum}` : '', f.werks ? `plant ${f.werks}` : '', f.bukrs ? `company code ${f.bukrs} (plants ${plantSet ? [...plantSet].join(', ') || 'none' : ''})` : '', f.lgtyp ? `storage type ${f.lgtyp}` : '', f.matnr ? `material ${f.matnr}` : ''].filter(Boolean).join(', ') || 'no filter given \u2014 all records';
  return { rows, filtersLabel, quantDiffs, toDiffs, piDiffs, diffTypes };
}
const DIFF_COLS: [string, string][] = [['SOURCE', 'Source'], ['OBJECT', 'Object'], ['WAREHOUSE', 'Warehouse'], ['PLANT', 'Plant'], ['STORAGE_TYPE', 'Storage type'], ['BIN', 'Bin'], ['MATERIAL', 'Material'], ['DIFFERENCE', 'Difference'], ['VALUE', 'Value'], ['DATE', 'Date'], ['REFERENCE', 'Reference']];

function differences(c: Ctx, errorMode: boolean): Built {
  if (errorMode) c.soft = true;
  const d = diffData(c);
  const sections: Section[] = [];
  if (errorMode) sections.push({ title: 'Retrieval status of every ECC source used for warehouse differences', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Each read executed just now (read-only). An ERROR row quotes the exact SAP exception and text; no data is filled in for a failed source.' });
  sections.push(
    { title: `Warehouse differences \u2014 ${d.filtersLabel}`, columns: DIFF_COLS, rows: d.rows, stats: [{ label: 'Stock in difference/inventory interim areas', value: fmt(d.quantDiffs.length) }, { label: 'TO items confirmed with difference', value: fmt(d.toDiffs.length) }, { label: 'Inventory count differences', value: fmt(d.piDiffs.length) }, { label: 'Filters', value: d.filtersLabel }], note: `Live LQUA (interim storage types whose T301T name indicates differences/inventory: ${[...d.diffTypes].map(k => k.replace('|', '/')).slice(0, 12).join(', ') || 'none found'}), LTAP (NDIFM/VDIFM/RDIFM) and LINV (counted vs book, canceled items excluded). Supported filters: date range (YYYY-MM-DD to YYYY-MM-DD), warehouse, plant, company code (via T001K/T001W), storage type, material. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
    { title: 'Differences by warehouse and source', columns: [['WAREHOUSE', 'Warehouse'], ['SOURCE', 'Source'], ['COUNT', 'Records']], rows: [...countBy(d.rows, r => `${r.WAREHOUSE}||${r.SOURCE}`).entries()].map(([k, n]) => { const [w, s] = k.split('||'); return { WAREHOUSE: w, SOURCE: s, COUNT: n }; }).sort((a, b) => b.COUNT - a.COUNT), note: 'Live LQUA/LTAP/LINV.' }
  );
  if (!errorMode) sections.push({ title: 'ECC sources read', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Read-only.' });
  return { sections, facts: { filters: d.filtersLabel, retrieval: c.reads, records: d.rows.length, stock_in_difference_areas: d.quantDiffs.length, to_confirmation_differences: d.toDiffs.length, inventory_differences: d.piDiffs.length, examples: d.rows.slice(0, 15) }, style: (errorMode ? 'retrieval' : 'facts') as any };
}

function moveRiskRows(c: Ctx) {
  return cached(c, 'moveRisk', () => {
    const s = stockSummary(c);
    const openItems = toItems(c).filter(i => i.PQUIT !== 'X');
    const openTrs = trs(c).filter(t => t.STATU !== 'E');
    const trIt = trItems(c);
    const openUb = postChanges(c).filter(u => u.STATU !== 'U');
    prices(c, [...openItems, ...trIt.map(i => ({ MATNR: i.MATNR, WERKS: i.WERKS })), ...openUb.map(u => ({ MATNR: u.MATN1, WERKS: u.WERK1 }))]);
    const rows: Record<string, string | number>[] = [];
    for (const i of openItems) {
      const h = toHeadMap(c).get(toKey(i)); const age = days(valid(h?.PLDAT || '') ? h!.PLDAT : (h?.BDATU || c.now.date), c.now.date);
      const v = valueOf(s.pf, i.MATNR, i.WERKS, n0(i.VSOLM)); const cust = !!(i.VBELN || h?.VBELN);
      rows.push({ MOVEMENT: `Open TO item (${direction(i)})`, OBJECT: `TO ${unpad(i.TANUM)}/${unpad(i.TAPOS)}`, WAREHOUSE: whs(c, i.LGNUM), MATERIAL: i.MATNR, QUANTITY: `${q3(n0(i.VSOLM))} ${i.MEINS}`, VALUE: v.cur ? amt(v.v, v.cur) : '', AGE_DAYS: age, REFERENCE: cust ? `Delivery ${i.VBELN || h?.VBELN}` : req(c, i.LGNUM, h?.BETYP || '', h?.BENUM || ''), RISK_FACTORS: [cust ? 'customer delivery waiting' : '', age > 365 ? 'open over 1 year' : age > 30 ? 'open over 30 days' : '', v.v > 10000 ? 'high value' : ''].filter(Boolean).join('; '), _v: v.v, _a: age, _c: cust ? 1 : 0, _cur: v.cur });
    }
    for (const t of openTrs) {
      const items = trIt.filter(i => trKey(i) === trKey(t) && n0(i.MENGA) > 0);
      const vals = items.map(i => valueOf(s.pf, i.MATNR, i.WERKS, n0(i.MENGA)));
      const vv = vals.reduce((a, x) => a + x.v, 0); const age = days(valid(t.PDATU) ? t.PDATU : t.BDATU, c.now.date);
      rows.push({ MOVEMENT: `Open transfer requirement (${trStatus(c, t.STATU)})`, OBJECT: `TR ${unpad(t.TBNUM)}`, WAREHOUSE: whs(c, t.LGNUM), MATERIAL: [...new Set(items.map(i => i.MATNR))].join(', '), QUANTITY: items.map(i => `${q3(n0(i.MENGA))} ${i.MEINS}`).join('; ') || `${n0(t.ANZPS)} items`, VALUE: money(vals), AGE_DAYS: age, REFERENCE: req(c, t.LGNUM, t.BETYP, t.BENUM) || (t.MBLNR ? `Material doc ${t.MBLNR}/${t.MJAHR}` : mvt(c, t.LGNUM, t.BWLVS)), RISK_FACTORS: [age > 365 ? 'open over 1 year' : age > 30 ? 'open over 30 days' : '', vv > 10000 ? 'high value' : '', t.BETYP === 'P' || t.BETYP === 'F' ? 'production supply' : ''].filter(Boolean).join('; '), _v: vv, _a: age, _c: t.BETYP === 'P' || t.BETYP === 'F' ? 1 : 0, _cur: vals.find(x => x.cur)?.cur || '' });
    }
    for (const u of openUb) {
      const v = valueOf(s.pf, u.MATN1, u.WERK1, n0(u.MNGA1) || n0(u.MENGE)); const age = days(u.BDATU, c.now.date);
      rows.push({ MOVEMENT: `Open posting change (${ubStatus(c, u.STATU)})`, OBJECT: `Posting change ${unpad(u.UBNUM)}`, WAREHOUSE: whs(c, u.LGNUM), MATERIAL: `${u.MATN1}${u.MATN2 && u.MATN2 !== u.MATN1 ? ` \u2192 ${u.MATN2}` : ''}`, QUANTITY: `${q3(n0(u.MNGA1) || n0(u.MENGE))} ${u.MEINS}`, VALUE: v.cur ? amt(v.v, v.cur) : '', AGE_DAYS: age, REFERENCE: `${mvt(c, u.LGNUM, u.BWLVS)}; IM ${u.BWART}; material doc ${u.MBLNR}/${u.MJAHR}`, RISK_FACTORS: [age > 365 ? 'open over 1 year' : '', v.v > 10000 ? 'high value' : '', 'stock category/plant not changed in WM'].filter(Boolean).join('; '), _v: v.v, _a: age, _c: 0, _cur: v.cur });
    }
    const maxV = Math.max(1, ...rows.map(r => n0(r._v))); const maxA = Math.max(1, ...rows.map(r => n0(r._a)));
    for (const r of rows) { const score = Math.round(50 * n0(r._v) / maxV + 30 * n0(r._a) / maxA + 20 * n0(r._c)); r.RISK_SCORE = score; r.RISK = score >= 60 ? 'High' : score >= 35 ? 'Medium' : 'Low'; }
    rows.sort((a, b) => n0(b.RISK_SCORE) - n0(a.RISK_SCORE));
    return { rows, openItems, openTrs, openUb };
  });
}
const RISK_COLS: [string, string][] = [['RISK', 'Risk'], ['RISK_SCORE', 'Score'], ['MOVEMENT', 'Open movement'], ['OBJECT', 'Object'], ['WAREHOUSE', 'Warehouse'], ['MATERIAL', 'Material'], ['QUANTITY', 'Open quantity'], ['VALUE', 'Value'], ['AGE_DAYS', 'Open for (days)'], ['REFERENCE', 'Reference'], ['RISK_FACTORS', 'Risk factors']];
const cleanRisk = (r: Record<string, string | number>) => { const { _v, _a, _c, _cur, ...x } = r; return x; };

function moveRisk(c: Ctx, recommend: boolean): Built {
  const m = moveRiskRows(c);
  const rows = m.rows.map(cleanRisk);
  return {
    sections: [
      { title: 'Open warehouse movements ranked by operational and financial risk', columns: RISK_COLS, rows, stats: [{ label: 'Open TO items', value: fmt(m.openItems.length) }, { label: 'Open transfer requirements', value: fmt(m.openTrs.length) }, { label: 'Open posting changes', value: fmt(m.openUb.length) }, { label: 'High risk', value: fmt(rows.filter(r => r.RISK === 'High').length) }], note: `Every open movement in live LTAP (unconfirmed), LTBK/LTBP (not "Processing complete", open quantity MENGA) and LUBU (not processed). Risk score (stated rule): 50 \u00d7 value / highest value + 30 \u00d7 age / oldest age + 20 if a customer delivery or production supply waits; values from MBEW (company-code currency, not converted). ECC date ${fd(c.now.date)}.`, pageSize: 25 }
    ],
    facts: { open_to_items: m.openItems.length, open_trs: m.openTrs.length, open_posting_changes: m.openUb.length, top: rows.slice(0, 15), high: rows.filter(r => r.RISK === 'High').length },
    style: recommend ? 'recommend' : 'facts'
  };
}

function stockExplain(c: Ctx): Built {
  const s = stockSummary(c); const f = parseFilters(c);
  const n = nums(c.query).map(pad10);
  let q = s.qs.find(x => n.includes(x.LQNUM)) || (f.matnr ? s.qs.filter(x => x.MATNR === f.matnr).sort((a, b) => n0(a.GESME) - n0(b.GESME))[0] : undefined);
  let reason = q ? 'named in the question' : '';
  if (!q) {
    const cands = s.qs.map(x => { const v = Math.abs(valueOf(s.pf, x.MATNR, x.WERKS, n0(x.GESME)).v); const sc = (n0(x.GESME) < 0 ? 3 : 0) + (quantBlock(x) ? 3 : 0) + (n0(x.EINME) || n0(x.AUSME) ? 2 : 0) + (interim(x.LGTYP) ? 1 : 0); return { x, v, sc }; }).filter(o => o.sc).sort((a, b) => b.sc - a.sc || b.v - a.v);
    q = cands[0]?.x; reason = 'no quant was named, so the quant with the most severe findings (negative, blocked, open TO, interim) and the highest value was selected';
  }
  if (!q) return { sections: [{ title: 'No delayed, blocked or incomplete quant found', columns: [['INFO', 'Info']], rows: [{ INFO: `None of the ${fmt(s.qs.length)} quants is negative, blocked, waiting for a TO or in an interim area.` }], note: 'Live LQUA.' }], facts: { quants: s.qs.length, finding: 'none' } };
  materialTexts(c, [q.MATNR]);
  const b = binMap(c).get(binKey(q.LGNUM, q.LGTYP, q.LGPLA));
  const touching = toItems(c).filter(i => i.LGNUM === q!.LGNUM && (i.VLQNR === q!.LQNUM || i.NLQNR === q!.LQNUM || (i.MATNR === q!.MATNR && ((i.VLTYP === q!.LGTYP && i.VLPLA === q!.LGPLA) || (i.NLTYP === q!.LGTYP && i.NLPLA === q!.LGPLA)))));
  const relTrs = trs(c).filter(t => t.LGNUM === q!.LGNUM && ((n0(q!.TBNUM) && t.TBNUM === q!.TBNUM) || (q!.BENUM && t.BENUM === q!.BENUM) || (q!.BENUM && t.MBLNR === q!.BENUM)));
  const ubs = postChanges(c).filter(u => u.LGNUM === q!.LGNUM && u.MATN1 === q!.MATNR && u.STATU !== 'U');
  const findings: { FINDING: string; EVIDENCE: string }[] = [];
  if (n0(q.GESME) < 0) findings.push({ FINDING: 'Negative stock (failed/incomplete)', EVIDENCE: `Quant total ${q3(n0(q.GESME))} ${q.MEINS} in ${stype(c, q.LGNUM, q.LGTYP)}: more was removed or posted out than was recorded as received in WM.` });
  if (interim(q.LGTYP)) findings.push({ FINDING: 'Stock not in a final bin (delayed)', EVIDENCE: `Quant sits in interim storage type ${stype(c, q.LGNUM, q.LGTYP)} since ${fd(q.WDATU || q.BDATU)} (${fmt(days(q.WDATU || q.BDATU, c.now.date))} days).` });
  if (n0(q.EINME)) findings.push({ FINDING: 'Putaway pending (incomplete)', EVIDENCE: `Stock for putaway ${q3(n0(q.EINME))} ${q.MEINS}: an open TO has not been confirmed.` });
  if (n0(q.AUSME)) findings.push({ FINDING: 'Pick pending (incomplete)', EVIDENCE: `Pick quantity ${q3(n0(q.AUSME))} ${q.MEINS}: an open TO has not been confirmed.` });
  const qb = quantBlock(q); if (qb) findings.push({ FINDING: 'Quant blocked', EVIDENCE: qb });
  const bb = binBlock(c, b); if (bb) findings.push({ FINDING: 'Bin blocked', EVIDENCE: bb });
  if (q.BESTQ) findings.push({ FINDING: `Stock category: ${bestq(c, q.BESTQ)}`, EVIDENCE: 'Not freely usable until released.' });
  if (relTrs.some(t => t.STATU !== 'E')) findings.push({ FINDING: 'Transfer requirement not processed', EVIDENCE: relTrs.filter(t => t.STATU !== 'E').map(t => `TR ${unpad(t.TBNUM)} ${trStatus(c, t.STATU)} since ${fd(t.BDATU)}`).join('; ') });
  if (ubs.length) findings.push({ FINDING: 'Posting change not processed', EVIDENCE: ubs.map(u => `${unpad(u.UBNUM)} (${ubStatus(c, u.STATU)}, ${fd(u.BDATU)})`).join('; ') });
  if (!touching.some(i => i.PQUIT !== 'X') && (n0(q.GESME) < 0 || interim(q.LGTYP))) findings.push({ FINDING: 'No open transfer order exists to clear it', EVIDENCE: `${touching.length} TO items touched this quant/bin, none open.` });
  return {
    sections: [
      { title: `Why quant ${unpad(q.LQNUM)} (${q.MATNR} ${materialTexts(c, [q.MATNR]).get(q.MATNR) || ''}) is delayed, blocked or incomplete`.replace(/\s+\)/, ')'), columns: [['FINDING', 'Finding'], ['EVIDENCE', 'Live ECC evidence']], rows: findings, stats: [{ label: 'Selection', value: reason }, { label: 'Warehouse', value: whs(c, q.LGNUM) }, { label: 'Bin', value: `${stype(c, q.LGNUM, q.LGTYP)} / ${q.LGPLA}` }, { label: 'Quantity', value: `${q3(n0(q.GESME))} ${q.MEINS}` }], note: `Live LQUA, LAGP, LTAK/LTAP, LTBK, LUBU. ECC date ${fd(c.now.date)}.` },
      { title: 'Quant record', columns: QUANT_COLS, rows: [quantRow(c, q, s.pf)], note: 'Live LQUA.' },
      { title: 'Transfer order items that moved this stock', columns: ITEM_COLS, rows: touching.map(i => itemRow(c, i)), note: 'Live LTAP (by quant number or same material and bin).' },
      { title: 'Related transfer requirements', columns: TR_COLS, rows: relTrs.map(t => trRow(c, t)), note: 'Live LTBK (by TR number or requirement/material document reference).' }
    ],
    facts: { quant: quantRow(c, q, s.pf), selection: reason, findings, transfer_order_items: touching.slice(0, 10).map(i => itemRow(c, i)), transfer_requirements: relTrs.map(t => trRow(c, t)), posting_changes: ubs.length },
    style: 'explain'
  };
}

function trPutaway(c: Ctx): Built {
  const heads = trs(c); const items = trItems(c); const toH = toHeadMap(c); const byTo = itemsByTo(c);
  const trSet = new Set(heads.map(trKey));
  const findings: Record<string, string | number>[] = [];
  const add = (kind: string, obj: string, lg: string, detail: string, links: string) => findings.push({ FINDING: kind, OBJECT: obj, WAREHOUSE: whs(c, lg), DETAIL: detail, LINKS: links });
  for (const t of heads) {
    const its = items.filter(i => trKey(i) === trKey(t));
    if (!its.length) add('TR header without items', `TR ${unpad(t.TBNUM)}`, t.LGNUM, `${trStatus(c, t.STATU)}, ${n0(t.ANZPS)} items expected`, '');
    if (t.STATU === 'E' && its.some(i => n0(i.MENGA) > 0)) add('TR "Processing complete" but open quantity remains', `TR ${unpad(t.TBNUM)}`, t.LGNUM, its.filter(i => n0(i.MENGA) > 0).map(i => `item ${unpad(i.TBPOS)} open ${q3(n0(i.MENGA))} ${i.MEINS}`).join('; '), its.map(i => n0(i.TANUM) ? `TO ${unpad(i.TANUM)}` : '').filter(Boolean).join(', '));
    if (t.STATU !== 'E' && its.length && its.every(i => n0(i.TANUM) && !n0(i.MENGA))) add('All TR items have TOs but TR still open', `TR ${unpad(t.TBNUM)}`, t.LGNUM, trStatus(c, t.STATU), its.map(i => `TO ${unpad(i.TANUM)}`).join(', '));
    if (t.STATU !== 'E' && !its.some(i => n0(i.TANUM))) add('Open TR with no transfer order (missing putaway/removal)', `TR ${unpad(t.TBNUM)}`, t.LGNUM, `${mvt(c, t.LGNUM, t.BWLVS)}; created ${fd(t.BDATU)} (${fmt(days(t.BDATU, c.now.date))} days)`, t.MBLNR ? `Material doc ${t.MBLNR}/${t.MJAHR}` : '');
    if (n0(t.ANZPS) && its.length && n0(t.ANZPS) !== its.length) add('Item count mismatch', `TR ${unpad(t.TBNUM)}`, t.LGNUM, `Header says ${n0(t.ANZPS)} items, ${its.length} found in LTBP`, '');
    for (const i of its) {
      if (n0(i.TANUM) && !toH.has(`${i.LGNUM}|${i.TANUM}`)) add('TR item points to a missing transfer order', `TR ${unpad(i.TBNUM)}/${unpad(i.TBPOS)}`, i.LGNUM, `TO ${unpad(i.TANUM)} not in LTAK`, `TO ${unpad(i.TANUM)}`);
      if (n0(i.TANUM)) {
        const toIts = (byTo.get(`${i.LGNUM}|${i.TANUM}`) || []).filter(x => x.MATNR === i.MATNR);
        const toQty = toIts.reduce((a, x) => a + n0(x.VSOLM), 0);
        if (toIts.length && Math.abs(toQty - n0(i.TAMEN)) > 0.0005 && Math.abs(toQty - n0(i.MENGE)) > 0.0005) add('Quantity mismatch TR \u2194 TO', `TR ${unpad(i.TBNUM)}/${unpad(i.TBPOS)}`, i.LGNUM, `TR requested ${q3(n0(i.MENGE))}, TO quantity per TR ${q3(n0(i.TAMEN))}, TO ${unpad(i.TANUM)} items total ${q3(toQty)} ${i.MEINS}`, `TO ${unpad(i.TANUM)}`);
        if (toIts.length && toIts[0].MATNR !== i.MATNR) add('Material mismatch TR \u2194 TO', `TR ${unpad(i.TBNUM)}/${unpad(i.TBPOS)}`, i.LGNUM, `${i.MATNR} vs ${toIts[0].MATNR}`, `TO ${unpad(i.TANUM)}`);
      }
    }
  }
  const putawayTos = tos(c).filter(t => (byTo.get(toKey(t)) || []).some(i => direction(i) === 'Putaway'));
  for (const t of putawayTos) {
    if (n0(t.TBNUM) && !trSet.has(`${t.LGNUM}|${t.TBNUM}`)) add('Putaway TO references a missing TR', `TO ${unpad(t.TANUM)}`, t.LGNUM, `TR ${unpad(t.TBNUM)} not in LTBK`, `TR ${unpad(t.TBNUM)}`);
  }
  const noTr = putawayTos.filter(t => !n0(t.TBNUM));
  const linked = putawayTos.filter(t => n0(t.TBNUM) && trSet.has(`${t.LGNUM}|${t.TBNUM}`));
  const cat = countBy(findings, r => String(r.FINDING));
  const noTrByMvt = [...countBy(noTr, t => `${whs(c, t.LGNUM)} | ${mvt(c, t.LGNUM, t.BWLVS)}`).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ WAREHOUSE_MOVEMENT: k, PUTAWAY_TOS: n }));
  return {
    sections: [
      { title: 'Transfer requirements \u2194 putaway: mismatches and missing links', columns: [['FINDING', 'Finding'], ['OBJECT', 'Object'], ['WAREHOUSE', 'Warehouse'], ['DETAIL', 'Detail'], ['LINKS', 'Linked documents']], rows: findings, stats: [{ label: 'Transfer requirements', value: fmt(heads.length) }, { label: 'TR items', value: fmt(items.length) }, { label: 'Putaway TOs', value: fmt(putawayTos.length) }, { label: 'Putaway TOs linked to a TR', value: fmt(linked.length) }, { label: 'Putaway TOs without TR', value: fmt(noTr.length) }, { label: 'Findings', value: fmt(findings.length) }], note: `Every LTBK/LTBP record matched to LTAK/LTAP (LTBP-TANUM, LTAK-TBNUM). Putaway = TO item from an interim (9xx) storage type into a storage type. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Count']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ FINDING: k, COUNT: v })), note: 'Live LTBK/LTBP/LTAK/LTAP.' },
      { title: 'Putaway transfer orders created without a transfer requirement (by movement type)', columns: [['WAREHOUSE_MOVEMENT', 'Warehouse | WM movement type'], ['PUTAWAY_TOS', 'Putaway TOs']], rows: noTrByMvt, note: 'Direct TO creation (e.g. from a material document) is valid in WM; shown so missing TR links can be judged per process.' }
    ],
    facts: { trs: heads.length, tr_items: items.length, putaway_tos: putawayTos.length, linked: linked.length, without_tr: noTr.length, by_finding: Object.fromEntries(cat), examples: findings.slice(0, 15) }
  };
}

function toCount(c: Ctx): Built {
  const heads = tos(c); const f = parseFilters(c);
  const counts = rowCounts(['LTAK', 'LTAP']);
  const open = /\bopen\b|not confirmed|unconfirmed/.test(c.q), conf = /\bconfirmed\b/.test(c.q) && !open;
  const year = (c.query.match(/\b(19|20)\d{2}\b/) || [''])[0];
  const match = heads.filter(t => (!f.lgnum || t.LGNUM === f.lgnum) && (!open || t.KQUIT !== 'X') && (!conf || t.KQUIT === 'X') && (!year || t.BDATU.startsWith(year)));
  const filters = [f.lgnum ? `warehouse ${f.lgnum}` : '', open ? 'open' : '', conf ? 'confirmed' : '', year ? `created in ${year}` : ''].filter(Boolean).join(', ') || 'all transfer orders';
  const byStatus = [...countBy(match, toStatus).entries()].map(([k, n]) => ({ GROUP: 'Status', VALUE: k, TOS: n }));
  const byWhs = [...countBy(match, t => whs(c, t.LGNUM)).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ GROUP: 'Warehouse', VALUE: k, TOS: n }));
  const byYear = [...countBy(match, t => t.BDATU.slice(0, 4)).entries()].sort().map(([k, n]) => ({ GROUP: 'Year created', VALUE: k, TOS: n }));
  const first = [...match].sort((a, b) => `${b.BDATU}${b.BZEIT}`.localeCompare(`${a.BDATU}${a.BZEIT}`)).slice(0, 100);
  return {
    sections: [
      { title: `Complete count of matching transfer orders \u2014 ${filters}`, columns: [['GROUP', 'Breakdown'], ['VALUE', 'Value'], ['TOS', 'Transfer orders']], rows: [...byStatus, ...byWhs, ...byYear], stats: [{ label: 'Matching transfer orders', value: fmt(match.length) }, { label: 'LTAK table total (EM_GET_NUMBER_OF_ENTRIES)', value: fmt(counts.get('LTAK') || 0) }, { label: 'Rows read from LTAK', value: fmt(heads.length) }, { label: 'TO items (LTAP total)', value: fmt(counts.get('LTAP') || 0) }, { label: 'Rows listed below', value: `${fmt(first.length)} of ${fmt(match.length)}` }], note: `The count is over every LTAK row read from ECC (${fmt(heads.length)}) and cross-checked with the table total; only the list below is limited to the first 100. ECC date ${fd(c.now.date)}.` },
      { title: `First 100 of ${fmt(match.length)} matching transfer orders (newest first)`, columns: TO_COLS, rows: first.map(t => toRow(c, t)), note: 'Live LTAK/LTAP.', pageSize: 25 }
    ],
    facts: { filters, matching: match.length, table_total: counts.get('LTAK') || 0, rows_read: heads.length, by_status: byStatus, by_warehouse: byWhs.slice(0, 10), by_year: byYear }
  };
}

function stypeTrend(c: Ctx): Built {
  const mv = movements(c);
  const endM = monthStart(c.now.date); const startM = monthStart(addDays(endM, -330));
  const months = (from: string) => { const out: string[] = []; let m = from; for (let k = 0; k < 12; k++) { out.push(m.slice(0, 6)); m = monthStart(addDays(m, 32)); } return out; };
  let win = months(startM); let inWin = mv.filter(x => win.includes(x.date.slice(0, 6)));
  let label = `last 12 months (${ym(win[0] + '01')} to ${ym(win[11] + '01')})`;
  if (!inWin.length) {
    const latest = mv.reduce((m, x) => x.date > m ? x.date : m, '');
    const s0 = monthStart(addDays(monthStart(latest), -330)); win = months(s0); inWin = mv.filter(x => win.includes(x.date.slice(0, 6)));
    label = `no confirmed movements in the last 12 months; the latest 12 months with movements (${ym(win[0] + '01')} to ${ym(win[11] + '01')})`;
  }
  const st = new Map<string, Map<string, number>>();
  for (const { i, date } of inWin) for (const t of new Set([`${i.LGNUM}|${i.VLTYP}`, `${i.LGNUM}|${i.NLTYP}`])) { const m = st.get(t) || new Map(); m.set(date.slice(0, 6), (m.get(date.slice(0, 6)) || 0) + 1); st.set(t, m); }
  const rows: Record<string, string | number>[] = [];
  const flags: Record<string, string | number>[] = [];
  for (const [k, m] of [...st.entries()].sort((a, b) => [...b[1].values()].reduce((x, y) => x + y, 0) - [...a[1].values()].reduce((x, y) => x + y, 0))) {
    const [lg, t] = k.split('|'); const vals = win.map(x => m.get(x) || 0); const avg = vals.reduce((a, b) => a + b, 0) / 12;
    const r: Record<string, string | number> = { STORAGE_TYPE: `${whs(c, lg)} / ${stype(c, lg, t)}`, TOTAL: vals.reduce((a, b) => a + b, 0) };
    win.forEach((x, idx) => { r[`M${idx}`] = vals[idx]; });
    rows.push(r);
    vals.forEach((v, idx) => { if (avg >= 2 && v >= 2 * avg && v >= 5) flags.push({ STORAGE_TYPE: r.STORAGE_TYPE, MONTH: ym(win[idx] + '01'), MOVEMENTS: v, AVERAGE: Math.round(avg * 10) / 10, SIGNAL: `Spike (${Math.round(v / avg * 10) / 10}\u00d7 average)` }); if (idx > 0 && vals[idx - 1] >= 10 && v <= vals[idx - 1] * 0.3) flags.push({ STORAGE_TYPE: r.STORAGE_TYPE, MONTH: ym(win[idx] + '01'), MOVEMENTS: v, AVERAGE: Math.round(avg * 10) / 10, SIGNAL: `Decline (\u2212${Math.round((1 - v / vals[idx - 1]) * 100)}% vs previous month ${vals[idx - 1]})` }); });
  }
  const monthCols: [string, string][] = win.map((x, idx) => [`M${idx}`, ym(x + '01')]);
  const totals = win.map(x => ({ period: ym(x + '01'), amount: inWin.filter(y => y.date.startsWith(x)).length, count: inWin.filter(y => y.date.startsWith(x)).length }));
  return {
    sections: [
      { title: `Storage type activity trend \u2014 ${label}`, columns: [['STORAGE_TYPE', 'Warehouse / storage type'], ...monthCols, ['TOTAL', 'Total']], rows, stats: [{ label: 'Confirmed TO items in window', value: fmt(inWin.length) }, { label: 'Storage types active', value: fmt(rows.length) }, { label: 'Spikes / declines flagged', value: fmt(flags.length) }], note: `Movements = confirmed TO items (LTAP, confirmation date QDATU, else TO date) counted for both source and destination storage type. Spike = month \u2265 2\u00d7 the 12-month average (and \u2265 5); decline = month \u2264 30% of the previous month (previous \u2265 10). ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Significant spikes and declines', columns: [['STORAGE_TYPE', 'Warehouse / storage type'], ['MONTH', 'Month'], ['MOVEMENTS', 'Movements'], ['AVERAGE', '12-month average'], ['SIGNAL', 'Signal']], rows: flags, note: 'Rules stated above.' }
    ],
    facts: { window: label, monthly_totals: totals, storage_types: rows.slice(0, 10).map(r => ({ type: r.STORAGE_TYPE, total: r.TOTAL })), signals: flags.slice(0, 20) },
    dashboard: { type: 'live_kpi_dashboard', toolName: 'eccWmLive', agentName: AGENT, data: { title: `Storage type trend \u2014 ${c.sys}`, subtitle: label, tiles: [{ label: 'Confirmed TO items', value: fmt(inWin.length) }, { label: 'Storage types', value: fmt(rows.length) }, { label: 'Signals', value: fmt(flags.length) }], trend: { title: 'Confirmed warehouse movements per month', amountLabel: 'TO items', points: totals }, top: { title: 'Most active storage types', valueLabel: 'Movements', items: rows.slice(0, 10).map(r => ({ name: String(r.STORAGE_TYPE), value: n0(r.TOTAL) })) }, insights: flags.slice(0, 5).map(f => `${f.STORAGE_TYPE} ${f.MONTH}: ${f.SIGNAL}`), note: 'Live LTAP/LTAK.', meta: { scope: 'SAP ECC Warehouse Management', totalRecords: inWin.length, recordLabel: 'TO items', filters: [label], sourceSystem: c.sys, dataTimestamp: new Date().toISOString() } } }
  };
}

function pickingExceptions(c: Ctx): Built {
  const items = pickItems(c);
  const t333 = cached(c, 'T333', () => new Map(rd(c, 'T333 (WM movement type configuration)', 'T333', ['LGNUM', 'BWLVS', 'VLTYP', 'NLTYP', 'NLPLA', 'BETYP', 'TRART', 'VQUIT'], '').map(r => [`${r.LGNUM}|${r.BWLVS}`, r])));
  const out: Record<string, string | number>[] = [];
  for (const i of items) {
    const h = toHeadMap(c).get(toKey(i)); if (!h) continue;
    const cfg = t333.get(`${h.LGNUM}|${h.BWLVS}`);
    const f: string[] = [];
    if (!cfg) f.push(`Movement type ${unpad(h.BWLVS)} not configured in T333 for warehouse ${h.LGNUM}`);
    else {
      if (cfg.NLTYP && i.NLTYP && cfg.NLTYP !== i.NLTYP) f.push(`Destination type ${i.NLTYP} \u2260 configured ${cfg.NLTYP} (${stype(c, h.LGNUM, cfg.NLTYP)})`);
      if (cfg.VLTYP && i.VLTYP && cfg.VLTYP !== i.VLTYP) f.push(`Source type ${i.VLTYP} \u2260 configured ${cfg.VLTYP}`);
      if (cfg.NLPLA && i.NLPLA && cfg.NLPLA !== i.NLPLA && !i.VBELN) f.push(`Destination bin ${i.NLPLA} \u2260 configured ${cfg.NLPLA}`);
      if (cfg.BETYP && h.BETYP && cfg.BETYP !== h.BETYP) f.push(`Requirement type ${h.BETYP} \u2260 configured ${cfg.BETYP}`);
    }
    if (interim(i.VLTYP)) f.push(`Picked from interim area ${stype(c, i.LGNUM, i.VLTYP)} instead of a storage type`);
    if (i.BESTQ) f.push(`Picked ${bestq(c, i.BESTQ)}`);
    if (h.VBELN && h.BETYP && h.BETYP !== 'L') f.push(`Delivery ${h.VBELN} but requirement type ${req(c, h.LGNUM, h.BETYP, '')}`);
    if (f.length) out.push({ ...itemRow(c, i), MVT: mvt(c, h.LGNUM, h.BWLVS), EXPECTED: cfg ? `${stype(c, h.LGNUM, cfg.VLTYP) || 'any'} \u2192 ${stype(c, h.LGNUM, cfg.NLTYP) || 'any'}${cfg.NLPLA ? ` / ${cfg.NLPLA}` : ''}` : 'not configured', EXCEPTIONS: f.join('; ') });
  }
  const cat = countBy(out.flatMap(r => String(r.EXCEPTIONS).split('; ').map(x => x.replace(/\d+/g, 'N').replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim())), x => x);
  return {
    sections: [
      { title: 'Picking that does not match the configured process', columns: [...ITEM_COLS, ['MVT', 'WM movement type'], ['EXPECTED', 'Configured (T333)'], ['EXCEPTIONS', 'Exceptions']], rows: out, stats: [{ label: 'Picking TO items checked', value: fmt(items.length) }, { label: 'Items with exceptions', value: fmt(out.length) }, { label: 'Movement types configured (T333)', value: fmt(t333.size) }], note: `Every picking TO item in live LTAP compared with its WM movement type configuration in T333 (default source/destination storage type and bin, requirement type), its stock category and its delivery reference. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Exceptions by type', columns: [['EXCEPTION', 'Exception'], ['COUNT', 'Items']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ EXCEPTION: k, COUNT: v })), note: 'Live LTAP/LTAK/T333.' }
    ],
    facts: { checked: items.length, exceptions: out.length, by_type: Object.fromEntries(cat), examples: out.slice(0, 12) }
  };
}

function trQuality(c: Ctx): Built {
  const heads = trs(c); const items = trItems(c);
  const out: Record<string, string | number>[] = [];
  const itemsOf = new Map<string, Row[]>(); for (const i of items) { const k = trKey(i); if (!itemsOf.has(k)) itemsOf.set(k, []); itemsOf.get(k)!.push(i); }
  const sig = (t: Row) => { const its = (itemsOf.get(trKey(t)) || []).map(i => `${i.MATNR}:${n0(i.MENGE)}`).sort().join(','); return `${t.LGNUM}|${t.BWLVS}|${t.BETYP}|${t.BENUM}|${t.BDATU}|${its}`; };
  const groups = new Map<string, Row[]>(); for (const t of heads) { const s = sig(t); if (!groups.has(s)) groups.set(s, []); groups.get(s)!.push(t); }
  const dupOf = new Map<string, string>();
  for (const g of groups.values()) if (g.length > 1 && (itemsOf.get(trKey(g[0])) || []).length) for (const t of g) dupOf.set(trKey(t), g.filter(x => x !== t).map(x => unpad(x.TBNUM)).join(', '));
  const refDup = new Map<string, Row[]>(); for (const t of heads.filter(x => x.BENUM)) { const k = `${t.LGNUM}|${t.BETYP}|${t.BENUM}|${t.BWLVS}`; if (!refDup.has(k)) refDup.set(k, []); refDup.get(k)!.push(t); }
  for (const t of heads) {
    const its = itemsOf.get(trKey(t)) || []; const f: string[] = [];
    if (dupOf.has(trKey(t))) f.push(`Duplicate: same warehouse, movement, reference, date and items as TR ${dupOf.get(trKey(t))}`);
    else if (t.BENUM && (refDup.get(`${t.LGNUM}|${t.BETYP}|${t.BENUM}|${t.BWLVS}`) || []).length > 1) f.push(`Possible duplicate: reference ${t.BENUM} also on TR ${(refDup.get(`${t.LGNUM}|${t.BETYP}|${t.BENUM}|${t.BWLVS}`) || []).filter(x => x !== t).map(x => unpad(x.TBNUM)).join(', ')}`);
    if (!its.length) f.push('Data quality: header without items');
    if (n0(t.ANZPS) && its.length && n0(t.ANZPS) !== its.length) f.push(`Data quality: header item count ${n0(t.ANZPS)} \u2260 ${its.length} items`);
    if (its.some(i => !n0(i.MENGE))) f.push('Anomaly: item with zero requested quantity');
    if (its.some(i => !i.MATNR)) f.push('Data quality: item without material');
    if (t.STATU === 'E' && its.some(i => n0(i.MENGA) > 0)) f.push('Anomaly: status "Processing complete" with open quantity');
    if (t.BETYP && !t.BENUM) f.push('Data quality: requirement type without requirement number');
    if (!t.BNAME) f.push('Data quality: no creating user');
    if (!valid(t.BDATU)) f.push('Data quality: no creation date');
    if (f.length) out.push({ ...trRow(c, t), MATERIALS: [...new Set(its.map(i => i.MATNR))].join(', '), QUANTITY: its.map(i => `${q3(n0(i.MENGE))} ${i.MEINS}`).join('; '), FINDINGS: f.join('; ') });
  }
  const cat = countBy(out.flatMap(r => String(r.FINDINGS).split('; ').map(x => x.replace(/ (TR|reference) .*$/, '').replace(/\d+/g, 'N'))), x => x);
  return {
    sections: [
      { title: 'Transfer requirements: duplicates, anomalies and data-quality issues (supporting ECC records)', columns: [...TR_COLS, ['MATERIALS', 'Materials'], ['QUANTITY', 'Requested quantity'], ['FINDINGS', 'Findings']], rows: out.sort((a, b) => (/Duplicate/.test(String(b.FINDINGS)) ? 1 : 0) - (/Duplicate/.test(String(a.FINDINGS)) ? 1 : 0)), stats: [{ label: 'Transfer requirements checked', value: fmt(heads.length) }, { label: 'Flagged', value: fmt(out.length) }, { label: 'Duplicates (exact)', value: fmt(out.filter(r => /^Duplicate/.test(String(r.FINDINGS))).length) }], note: `Every TR in live LTBK/LTBP. Rules (stated): duplicate = same warehouse, WM movement type, requirement type/number, creation date and identical items (material + quantity); possible duplicate = same requirement reference and movement type. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Transfer requirements']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ FINDING: k, COUNT: v })), note: 'Live LTBK/LTBP.' }
    ],
    facts: { checked: heads.length, flagged: out.length, by_finding: Object.fromEntries(cat), examples: out.slice(0, 15) }
  };
}

async function kpis(c: Ctx, report: boolean): Promise<Built> {
  const s = stockSummary(c); const bm = bins(c); const agg = binAgg(c);
  const p = putawayData(c); const m = moveRiskRows(c); const issues = toIssueRows(c);
  const heads = tos(c); const it = toItems(c); const trAll = trs(c);
  const counts = rowCounts(['LQUA', 'LAGP', 'LTAK', 'LTAP', 'LTBK', 'LTBP', 'LUBU', 'LINV']);
  const nonInterimBins = bm.filter(b => !interim(b.LGTYP));
  const occupied = new Set(s.qs.filter(q => !interim(q.LGTYP)).map(q => binKey(q.LGNUM, q.LGTYP, q.LGPLA)));
  const confirmedPut = p.items.filter(i => i.PQUIT === 'X');
  const putDur = confirmedPut.map(i => { const h = toHeadMap(c).get(toKey(i)); return h && valid(i.QDATU) ? days(h.BDATU, i.QDATU) : NaN; }).filter(x => Number.isFinite(x) && x >= 0);
  const kpiRows = [
    { AREA: 'Warehouse stock', KPI: 'Quants', VALUE: fmt(s.qs.length), BASIS: `Every LQUA row (table total ${fmt(counts.get('LQUA') || 0)})` },
    { AREA: 'Warehouse stock', KPI: 'Stock value', VALUE: s.totalValue, BASIS: 'LQUA \u00d7 MBEW price, per currency' },
    { AREA: 'Warehouse stock', KPI: 'Quants not in available stock', VALUE: `${fmt(s.qs.filter(q => q.BESTQ).length)} (${pct(s.qs.filter(q => q.BESTQ).length, s.qs.length)})`, BASIS: 'LQUA-BESTQ' },
    { AREA: 'Warehouse stock', KPI: 'Negative quants', VALUE: fmt(s.neg.length), BASIS: 'LQUA-GESME < 0' },
    { AREA: 'Warehouse stock', KPI: 'Quants in interim areas', VALUE: `${fmt(s.inInterim.length)} (${pct(s.inInterim.length, s.qs.length)})`, BASIS: 'LQUA storage type 9xx' },
    { AREA: 'Storage bins', KPI: 'Storage bins', VALUE: fmt(bm.length), BASIS: `Every LAGP row (table total ${fmt(counts.get('LAGP') || 0)})` },
    { AREA: 'Storage bins', KPI: 'Bin occupancy (non-interim)', VALUE: `${fmt(occupied.size)} of ${fmt(nonInterimBins.length)} (${pct(occupied.size, nonInterimBins.length)})`, BASIS: 'LAGP vs LQUA' },
    { AREA: 'Storage bins', KPI: 'Blocked bins', VALUE: fmt(bm.filter(b => binBlock(c, b)).length), BASIS: 'LAGP-SKZUA/SKZUE/SKZSA/SKZSE/SKZSI/SPGRU' },
    { AREA: 'Storage bins', KPI: 'Bins with severity findings', VALUE: fmt(agg.filter(a => a._sev).length), BASIS: 'Bin aggregation of LQUA' },
    { AREA: 'Putaway', KPI: 'Putaway TO items / confirmed', VALUE: `${fmt(p.items.length)} / ${fmt(confirmedPut.length)} (${pct(confirmedPut.length, p.items.length)})`, BASIS: 'LTAP interim \u2192 storage type' },
    { AREA: 'Putaway', KPI: 'Average days TO creation \u2192 confirmation', VALUE: putDur.length ? String(Math.round(putDur.reduce((a, b) => a + b, 0) / putDur.length * 10) / 10) : '\u2014', BASIS: `${fmt(putDur.length)} confirmed putaway items (LTAK-BDATU \u2192 LTAP-QDATU)` },
    { AREA: 'Putaway', KPI: 'Quants waiting in GR interim areas', VALUE: fmt(p.waiting.length), BASIS: 'LQUA in GR interim types (T301T)' },
    { AREA: 'Open movements', KPI: 'Open transfer orders', VALUE: `${fmt(heads.filter(t => t.KQUIT !== 'X').length)} of ${fmt(heads.length)}`, BASIS: `Every LTAK row (table total ${fmt(counts.get('LTAK') || 0)})` },
    { AREA: 'Open movements', KPI: 'Unconfirmed TO items', VALUE: `${fmt(it.filter(i => i.PQUIT !== 'X').length)} of ${fmt(it.length)}`, BASIS: 'LTAP-PQUIT' },
    { AREA: 'Open movements', KPI: 'Open transfer requirements', VALUE: `${fmt(trAll.filter(t => t.STATU !== 'E').length)} of ${fmt(trAll.length)}`, BASIS: 'LTBK-STATU' },
    { AREA: 'Open movements', KPI: 'Open posting changes', VALUE: fmt(m.openUb.length), BASIS: 'LUBU-STATU' },
    { AREA: 'Open movements', KPI: 'High-risk open movements', VALUE: fmt(m.rows.filter(r => r.RISK === 'High').length), BASIS: 'Rule-based risk score' }
  ];
  const byYear = [...countBy(heads, t => t.BDATU.slice(0, 4)).entries()].sort();
  const sections: Section[] = [
    { title: 'Warehouse Management KPIs from all matching ECC records', columns: [['AREA', 'Area'], ['KPI', 'KPI'], ['VALUE', 'Value'], ['BASIS', 'Calculated from']], rows: kpiRows, note: `Every KPI is counted over the complete live dataset named in "Calculated from" (no sampling). ECC date ${fd(c.now.date)}.` },
    { title: 'Stock by warehouse', columns: [['WAREHOUSE', 'Warehouse'], ['QUANTS', 'Quants'], ['MATERIALS', 'Materials'], ['BINS', 'Occupied bins'], ['VALUE', 'Value']], rows: s.whsRows, note: 'Live LQUA.' },
    { title: 'Transfer orders per year', columns: [['YEAR', 'Year'], ['TOS', 'Transfer orders']], rows: byYear.map(([y, n]) => ({ YEAR: y, TOS: n })), note: 'Every LTAK row.' }
  ];
  const facts: Record<string, unknown> = { kpis: kpiRows, by_warehouse: s.whsRows.slice(0, 10), tos_per_year: byYear.slice(-10) };
  const exceptions: Record<string, string>[] = [];
  if (report) {
    c.upd(AGENT, 'Adding exceptions with drill-down references...');
    exceptions.push(
      ...m.rows.filter(r => r.RISK === 'High').slice(0, 8).map(r => ({ AREA: 'High-risk open movement', EXCEPTION: `${r.OBJECT}: ${r.MATERIAL} ${r.QUANTITY}, ${r.VALUE}, open ${r.AGE_DAYS} days`, REFERENCE: String(r.OBJECT).startsWith('TO') ? `LT21 ${String(r.OBJECT).replace(/^TO /, '').split('/')[0]}` : String(r.OBJECT).startsWith('TR') ? `LB03 ${String(r.OBJECT).replace(/^TR /, '')}` : `LU03 ${String(r.OBJECT).replace(/^Posting change /, '')}`, DATE: '' })),
      ...issues.filter(r => /Inconsistent/.test(r.ISSUES)).slice(0, 5).map(r => ({ AREA: 'Inconsistent TO', EXCEPTION: `TO ${r.TO}: ${r.ISSUES}`, REFERENCE: `LT21 ${r.TO}`, DATE: r.CREATED })),
      ...s.neg.slice(0, 8).map(q => ({ AREA: 'Negative quant', EXCEPTION: `${q.MATNR} ${q3(n0(q.GESME))} ${q.MEINS} in ${stype(c, q.LGNUM, q.LGTYP)}/${q.LGPLA}`, REFERENCE: `LS26 ${q.MATNR} / LS33 ${q.LGNUM} ${q.LGTYP} ${q.LGPLA}`, DATE: fd(q.BDATU) })),
      ...p.waiting.slice(0, 5).map(q => ({ AREA: 'Stock not put away', EXCEPTION: `${q.MATNR} ${q3(n0(q.GESME))} ${q.MEINS} in ${stype(c, q.LGNUM, q.LGTYP)} since ${fd(q.WDATU)}`, REFERENCE: `LS26 ${q.MATNR}`, DATE: fd(q.WDATU) }))
    );
    sections.push({ title: 'Exceptions with drill-down references', columns: [['AREA', 'Area'], ['EXCEPTION', 'Exception'], ['REFERENCE', 'Drill-down (T-code object)'], ['DATE', 'Date']], rows: exceptions, note: 'Live LTAK/LTAP/LTBK/LUBU/LQUA.', pageSize: 25 });
    facts.exceptions = exceptions.slice(0, 25);
  }
  const dashboard = {
    type: 'live_kpi_dashboard', toolName: 'eccWmLive', agentName: AGENT,
    data: {
      title: report ? `Executive Warehouse Management Report \u2014 ${c.sys}` : `Warehouse Management KPIs \u2014 ${c.sys}`,
      subtitle: `Live ECC data, all records, ECC date ${fd(c.now.date)}`,
      tiles: kpiRows.filter((_, i) => [0, 1, 6, 9, 12, 14, 16, 3].includes(i)).map(k => ({ label: `${k.AREA}: ${k.KPI}`, value: k.VALUE })),
      trend: { title: 'Transfer orders per year', amountLabel: 'Transfer orders', points: byYear.map(([y, n]) => ({ period: y, amount: n, count: n })) },
      top: { title: 'Quants by warehouse', valueLabel: 'Quants', items: s.whsRows.slice(0, 10).map(w => ({ name: w.WAREHOUSE, value: w.QUANTS })) },
      share: { title: 'Stock status', valueLabel: 'Quants', slices: s.statusRows.filter(r => r.QUANTS).map(r => ({ name: r.STATUS, value: r.QUANTS })) },
      insights: kpiRows.slice(0, 6).map(k => `${k.AREA} \u2014 ${k.KPI}: ${k.VALUE}`),
      note: 'All values counted from live ECC tables; nothing sampled or estimated.',
      meta: { scope: 'SAP ECC Warehouse Management', totalRecords: s.qs.length + heads.length + trAll.length, recordLabel: 'quants, transfer orders and requirements', filters: ['All records'], dateRange: `${byYear[0]?.[0] || ''} \u2013 ${byYear[byYear.length - 1]?.[0] || ''}`, sourceSystem: c.sys, dataTimestamp: new Date().toISOString(), detailShown: report ? exceptions.length : kpiRows.length },
      exportTable: report ? { columns: [{ key: 'AREA', label: 'Area' }, { key: 'EXCEPTION', label: 'Exception' }, { key: 'REFERENCE', label: 'Drill-down' }, { key: 'DATE', label: 'Date' }], rows: exceptions, caption: 'Exceptions with drill-down references' } : { columns: [{ key: 'AREA', label: 'Area' }, { key: 'KPI', label: 'KPI' }, { key: 'VALUE', label: 'Value' }, { key: 'BASIS', label: 'Calculated from' }], rows: kpiRows, caption: 'WM KPIs' }
    }
  };
  return { sections, facts, dashboard, style: report ? 'report' : 'facts' };
}

function rca(c: Ctx): Built {
  const s = stockSummary(c); const p = putawayData(c); const m = moveRiskRows(c); const issues = toIssueRows(c);
  const pk = pickingIssueRows(c); const pi = piData(c); const d = diffData(c);
  const heads = tos(c); const trAll = trs(c);
  const lastTo = maxDate(heads, 'BDATU'); const lastTr = maxDate(trAll, 'BDATU');
  const causes = [
    { AREA: 'Open transfer orders never confirmed', COUNT: heads.filter(t => t.KQUIT !== 'X').length, DETAIL: `oldest ${fd(minDate(heads.filter(t => t.KQUIT !== 'X'), 'BDATU'))}; ${issues.filter(r => /Overdue/.test(r.ISSUES)).length} overdue` },
    { AREA: 'Transfer requirements not processed', COUNT: trAll.filter(t => t.STATU !== 'E').length, DETAIL: `${pct(trAll.filter(t => t.STATU !== 'E').length, trAll.length)} of ${fmt(trAll.length)} TRs` },
    { AREA: 'Stock waiting in GR interim areas (not put away)', COUNT: p.waiting.length, DETAIL: money(p.waiting.map(q => valueOf(s.pf, q.MATNR, q.WERKS, n0(q.GESME)))) },
    { AREA: 'Negative quants', COUNT: s.neg.length, DETAIL: [...countBy(s.neg, q => stype(c, q.LGNUM, q.LGTYP)).entries()].map(([k, n]) => `${k}: ${n}`).slice(0, 5).join('; ') },
    { AREA: 'Warehouse differences not cleared', COUNT: d.rows.length, DETAIL: `${d.quantDiffs.length} in difference areas, ${d.toDiffs.length} TO differences, ${d.piDiffs.length} count differences` },
    { AREA: 'Picking items with findings', COUNT: pk.out.length, DETAIL: `of ${fmt(pk.items.length)} picking items` },
    { AREA: 'Physical inventory canceled', COUNT: pi.it.filter(r => r.ISTAT === 'S').length, DETAIL: `of ${fmt(pi.it.length)} inventory items` },
    { AREA: 'Open posting changes', COUNT: m.openUb.length, DETAIL: m.openUb.map(u => unpad(u.UBNUM)).join(', ') }
  ].sort((x, y) => y.COUNT - x.COUNT);
  return {
    sections: [
      { title: 'What is holding Warehouse Management back (live counts)', columns: [['AREA', 'Cause'], ['COUNT', 'Count'], ['DETAIL', 'Detail']], rows: causes, stats: [{ label: 'Quants', value: fmt(s.qs.length) }, { label: 'Latest TO created', value: fd(lastTo) }, { label: 'Latest TR created', value: fd(lastTr) }, { label: 'Tables read', value: fmt(c.reads.length) }], note: `Autonomous read-only collection across LQUA, LAGP, LTAK/LTAP, LTBK/LTBP, LUBU, LINV/LINK, LIKP, MBEW, T001W/T001K/T001, T300T/T301T/T308T/T333T. ECC date ${fd(c.now.date)}.` },
      { title: 'Highest-risk open movements', columns: RISK_COLS, rows: m.rows.slice(0, 25).map(cleanRisk), note: 'Rule-based risk score (value, age, waiting delivery/production).' },
      { title: 'ECC sources read for this analysis', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Each read was executed just now (read-only).' }
    ],
    facts: { causes, latest_to: fd(lastTo), latest_tr: fd(lastTr), ecc_date: fd(c.now.date), top_risks: m.rows.slice(0, 8).map(cleanRisk), negative_quants: s.neg.slice(0, 5).map(q => quantRow(c, q, s.pf)), open_tos: issues.slice(0, 5) },
    style: 'rca'
  };
}

// ---------- answer ----------
const STYLE: Record<string, string> = {
  facts: 'Answer the question directly from the live facts. Start with a one-sentence answer, then short headings and bullet points with the key numbers and document numbers. If the requested period has no data, say so plainly and point to the most recent period with data given in the facts.',
  explain: 'Explain using only the live evidence: the object(s), their statuses, quantities, dates and links (delivery, transfer requirement, transfer order, quant, bin), in plain business language; then the most likely reason (labelled as an assessment) and a short "Next steps" list with WM T-codes (LT21/LT12/LT15, LB10/LB03, LS26/LS33, LU04, LI01N/LI11N, LX02...).',
  recommend: 'Use two clearly separated sections: "### Live ECC facts" (only values from the data) and "### AI recommendations" (standard SAP WM guidance, labelled as recommendations, ordered by priority, each tied to a fact). Never mix the two.',
  rca: 'Write a concise root-cause analysis: "### Symptom", "### Evidence (live ECC)" with exact values, "### Root cause (assessment)", "### Impact", "### Corrective actions (AI recommendations)". Do not invent anything that is not in the evidence.',
  retrieval: 'Start with the retrieval result: state per ECC source whether it was read successfully (with row counts) or quote the exact SAP error text. Only then summarise the warehouse differences found. Never guess if a read failed.',
  report: 'Write an executive summary for management: headline KPIs with exact totals, top exceptions with their drill-down references, and 3-5 recommended actions labelled as AI recommendations. Mention that the report can be exported as PDF, Excel (XLSX), Word and CSV with the buttons on the dashboard.'
};

export async function buildEccWmReport(query: string, intent: EccWmIntent, llm: Llm, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const upd: Update = (a, m) => onAgentUpdate?.(a, m);
  const sys = activeEccSystem();
  const sid = (await eccLiveSystemInfo())?.RFCSYSID || sys?.sysId || '';
  const c: Ctx = { query, q: query.toLowerCase(), now: eccNow(), sys: `SAP ECC ${sid}${sys?.client ? ` (client ${sys.client})` : ''}`.replace(/\s+/g, ' ').trim(), upd, llm, cache: new Map(), reads: [], soft: false };
  const built: Built = intent === 'STOCK_CURRENT' ? stockCurrent(c)
    : intent === 'TR_TODAY' ? trToday(c)
    : intent === 'TO_ISSUES' ? toIssues(c)
    : intent === 'TOP_BINS' ? topBins(c)
    : intent === 'STOCK_COMPARE' ? stockCompare(c)
    : intent === 'TR_MONTH' ? trMonth(c)
    : intent === 'STORAGE_TYPES' ? storageTypes(c)
    : intent === 'TRACE' ? trace(c)
    : intent === 'PICKING_ISSUES' ? pickingIssues(c)
    : intent === 'PUTAWAY_ATTENTION' ? putawayAttention(c)
    : intent === 'PI_RECURRING' ? piRecurring(c)
    : intent === 'DIFFERENCES' ? differences(c, false)
    : intent === 'DIFF_ERROR' ? differences(c, true)
    : intent === 'MOVE_RISK' ? moveRisk(c, false)
    : intent === 'MOVE_ACTIONS' ? moveRisk(c, true)
    : intent === 'STOCK_EXPLAIN' ? stockExplain(c)
    : intent === 'TR_PUTAWAY' ? trPutaway(c)
    : intent === 'TO_COUNT' ? toCount(c)
    : intent === 'KPIS' ? await kpis(c, false)
    : intent === 'STYPE_TREND' ? stypeTrend(c)
    : intent === 'PICKING_EXCEPTIONS' ? pickingExceptions(c)
    : intent === 'TR_QUALITY' ? trQuality(c)
    : intent === 'PI_EVIDENCE' ? piEvidence(c)
    : intent === 'RCA' ? rca(c)
    : await kpis(c, true);
  upd(AGENT, 'Composing the answer from the live ECC evidence...');
  const evidence = JSON.stringify({ facts: built.facts, notes: built.sections.map(s => `${s.title}: ${s.note}`) }).slice(0, 28_000);
  let text = '';
  try {
    text = (await llm(
      `You are a senior SAP WM (LE-WM) consultant answering for ${c.sys}. Use ONLY the live ECC facts provided (read just now, read-only). Never invent numbers, documents, materials, bins, users, dates or causes; quote document numbers and status texts exactly as given. Amounts in different currencies are not comparable and were not converted. ${STYLE[built.style || 'facts']} Do not mention JSON.`,
      `Question: ${query}\n\nLive ECC facts:\n${evidence}`)).trim();
  } catch { /* the tables still carry the live data */ }
  if (!text) text = built.sections.map(s => `${s.title}: ${(s.stats || []).map(x => `${x.label} ${x.value}`).join(', ')}`).join('\n');
  const toolResults: any[] = built.sections.map(s => ({
    type: 'mm_live_report', toolName: 'eccWmLive', agentName: AGENT,
    data: { reportTitle: s.title, summaryStats: s.stats || [], columns: s.columns.map(([k, l]) => ({ key: k, label: l })), rows: s.rows, note: `${s.note} (${c.sys}, read ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`, pageSize: s.pageSize || (s.rows.length > 25 ? 25 : undefined), downloadable: true }
  }));
  if (built.dashboard) toolResults.unshift(built.dashboard);
  const first = toolResults.find(r => r.type === 'mm_live_report');
  if (first) first.data.answer = text;
  return { text, toolResults };
}

// Server-only SAP ECC Quality Management answers from live ECC tables (read-only, RFC_READ_TABLE): inspection lots (QALS, JEST/JSTO with
// TJ02T/TJ30T status texts, TQ30T types), usage decisions (QAVE), inspection characteristics and results (QAMV/QAMR/QASE), QM notifications
// (QMEL of notification types with TQ80-QMTYP 02, QMFE defects, QMUR causes, QMSM tasks = corrective actions, TQ80_T/T356_T), code texts
// (QPCT), inspection plans (PLKO/PLMK/MAPL task list type Q), quality info records (QINF, CDHDR QINF) and stock on quality hold
// (QALS quantity to be posted, MCHB/MARD QI and blocked stock, MCH1/MCHA restricted batches). The "current" date is the ECC system date.
// Nothing is assumed or filled in.
import { activeEccSystem } from './platform/sapSystems';
import { eccLiveSystemInfo } from './eccLiveConnector';
import {
  addDays, countBy, eccNow, errText, fd, fieldValueTexts, fmt, ft, monthStart, n0, pct, quote, readAll, readIn,
  rowCounts, sapException, spras, toDate, weekStart, type Built, type Llm, type Row, type Section, type Update
} from './eccBasisLiveService';

export type EccQmIntent =
  'LOTS_STATUS' | 'RESULTS_TODAY' | 'UD_OPEN' | 'NOTIF_TOP' | 'LOTS_COMPARE' | 'RESULTS_MONTH' | 'DEFECTS_OBJECT' | 'TRACE' |
  'CHAR_ISSUES' | 'PLANS_ATTENTION' | 'QINF_RECURRING' | 'HOLD_FILTER' | 'CAPA_RISK' | 'LOT_EXPLAIN' | 'RESULTS_PLAN_LINKS' |
  'UD_COUNT' | 'KPIS' | 'DEFECT_TREND' | 'CHAR_CONFIG' | 'RESULTS_QUALITY' | 'QINF_EVIDENCE' | 'HOLD_ERROR' | 'CAPA_ACTIONS' | 'RCA' | 'EXEC_REPORT';

/** Quality Management analysis questions in ECC mode; null for everything else (plain lookups stay with the existing handlers). */
export function classifyEccQmIntent(query: string): EccQmIntent | null {
  const s = query.toLowerCase();
  const has = (re: RegExp) => re.test(s);
  const qm = has(/quality management|\(qm\)|\bqm\b/);
  const lots = has(/\binspection lots?\b/);
  const results = has(/\binspection results?\b/);
  const ud = has(/\busage decisions?\b/);
  const notif = has(/\bquality notifications?\b|\bqm notifications?\b/);
  const defects = has(/\bdefects?\b/);
  const chars = has(/\binspection characteristics?\b/);
  const plans = has(/\binspection plans?\b/);
  const qinf = has(/\bquality info(rmation)? records?\b/);
  const hold = has(/\bquality hold\b/);
  const capaHits = (s.match(/\bcorrective actions?\b/g) || []).length;
  const capa = (capaHits >= 2 || (capaHits === 1 && !has(/recommend/))) && !has(/scrap|slow[- ]moving|inventory|\bstock\b|sales|deliver|billing|invoice|warehouse|transfer orders?|payment|receivable|payable|job|transport|idoc/);
  if (!(qm || lots || results || ud || notif || defects || chars || plans || qinf || hold || capa)) return null;
  const issue = has(/unusual|missing|inconsisten|(?<!goods )issues?\b|problems?|exceptions?|attention|risk|severity|impact|\btop \d+|duplicate|anomal|data[- ]quality|mismatch|missing links?|relationships?/);
  const retrieval = has(/cannot be retrieved|can'?t be retrieved|not be retrieved|instead of guessing|actual ecc (connection|error)/);
  if (has(/\bexecutive\b/) && qm) return 'EXEC_REPORT';
  if (has(/root[- ]cause/) && qm) return 'RCA';
  if (has(/\bkpis?\b/) && (qm || lots || notif || plans || capa)) return 'KPIS';
  if (has(/\btrace\b/) && (lots || ud || chars)) return 'TRACE';
  if (hold) return retrieval ? 'HOLD_ERROR' : 'HOLD_FILTER';
  if (capa) return has(/recommend/) ? 'CAPA_ACTIONS' : issue || has(/highest|priority/) ? 'CAPA_RISK' : null;
  if (qinf) return has(/document numbers|underlying|source evidence|\bevidence\b/) ? 'QINF_EVIDENCE' : has(/recurring|problems?|(?<!goods )issues?\b|errors?|blocked/) ? 'QINF_RECURRING' : null;
  if (results && plans) return issue ? 'RESULTS_PLAN_LINKS' : null;
  if (ud) return has(/\bcount\b|how many|number of/) ? 'UD_COUNT' : has(/open|incomplete|failed|blocked|overdue/) ? 'UD_OPEN' : null;
  if (chars) return has(/expected|configuration|do not match|don'?t match|business process/) ? 'CHAR_CONFIG' : issue ? 'CHAR_ISSUES' : null;
  if (plans) return issue ? 'PLANS_ATTENTION' : null;
  if (defects && !notif && !results) return has(/\btrend\b|spikes?|declines?|12 months/) ? 'DEFECT_TREND' : has(/specific|business object|explain|plain language|each status/) ? 'DEFECTS_OBJECT' : null;
  if (notif) return issue || has(/\bvalue\b|volume|\bage\b|rank/) ? 'NOTIF_TOP' : null;
  if (results) {
    if (has(/duplicate|anomal|data[- ]quality/)) return 'RESULTS_QUALITY';
    if (has(/\bcompare\b|last month|previous month|\bversus\b|\bvs\.?\b/)) return 'RESULTS_MONTH';
    return has(/today|created|changed/) ? 'RESULTS_TODAY' : null;
  }
  if (lots) {
    if (has(/\bwhy\b|\bexplain\b/) && has(/delayed|blocked|failed|incomplete/)) return 'LOT_EXPLAIN';
    if (has(/\bcompare\b|last week|previous week|\bversus\b|\bvs\.?\b/)) return 'LOTS_COMPARE';
    return has(/summar|statuses/) ? 'LOTS_STATUS' : null;
  }
  return null;
}

const AGENT = 'SAP ECC QM Live Agent';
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
const fl = (v: string) => Number(String(v || '').trim()) || 0;
const num = (v: string) => { const x = fl(v); return Math.abs(x) >= 1e6 || (x !== 0 && Math.abs(x) < 1e-3) ? x.toExponential(3) : String(Math.round(x * 1e6) / 1e6); };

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
    matnr: g(/\bmaterial\s*(?:number|no\.?|#)?\s*[:#]?\s*([A-Z0-9][A-Z0-9\-_]*\d[A-Z0-9\-_]*)\b/i),
    charg: g(/\bbatch\s*(?:number|no\.?|#)?\s*[:#]?\s*([A-Z0-9]{3,10})\b/i)
  };
}

// ---------- configuration and texts ----------
const plants = (c: Ctx) => cached(c, 'T001W', () => new Map(rd(c, 'T001W (plants)', 'T001W', ['WERKS', 'NAME1', 'BWKEY'], '').map(r => [r.WERKS, r])));
const plant = (c: Ctx, w: string) => w ? `${w} \u2014 ${plants(c).get(w)?.NAME1 || ''}`.replace(/ \u2014 $/, '') : '';
const areaCc = (c: Ctx) => cached(c, 'T001K', () => new Map(rd(c, 'T001K (valuation area \u2192 company code)', 'T001K', ['BWKEY', 'BUKRS'], '').map(r => [r.BWKEY, r.BUKRS])));
const ccOfPlant = (c: Ctx, w: string) => areaCc(c).get(plants(c).get(w)?.BWKEY || w) || '';
const ccCur = (c: Ctx) => cached(c, 'T001', () => new Map(rd(c, 'T001 (company codes)', 'T001', ['BUKRS', 'WAERS'], '').map(r => [r.BUKRS, r.WAERS])));
const lotTypeT = (c: Ctx) => cached(c, 'TQ30T', () => new Map(rd(c, 'TQ30T (inspection type texts)', 'TQ30T', ['ART', 'KURZTEXT'], `SPRACHE = ${quote(spras())}`).map(r => [r.ART, r.KURZTEXT])));
const notifTypes = (c: Ctx) => cached(c, 'TQ80', () => rd(c, 'TQ80 (notification types: QM category 02)', 'TQ80', ['QMART', 'QMTYP'], `QMTYP = '02'`).map(r => r.QMART));
const notifTypeT = (c: Ctx) => cached(c, 'TQ80_T', () => new Map(rd(c, 'TQ80_T (notification type texts)', 'TQ80_T', ['QMART', 'QMARTX'], `SPRAS = ${quote(spras())}`).map(r => [r.QMART, r.QMARTX])));
const prioT = (c: Ctx) => cached(c, 'T356_T', () => new Map(rd(c, 'T356_T (priority texts)', 'T356_T', ['ARTPR', 'PRIOK', 'PRIOKX'], `SPRAS = ${quote(spras())}`).map(r => [`${r.ARTPR}|${r.PRIOK}`, r.PRIOKX])));
/** Catalog code texts (QPCT) in the logon language, latest version per code. */
const codeT = (c: Ctx) => cached(c, 'QPCT', () => { const m = new Map<string, { v: string; t: string }>(); for (const r of rd(c, 'QPCT (catalog code texts)', 'QPCT', ['KATALOGART', 'CODEGRUPPE', 'CODE', 'VERSION', 'KURZTEXT'], `SPRACHE = ${quote(spras())} AND KATALOGART IN ('1', '2', '3', '5', '9', 'D')`)) { const k = `${r.KATALOGART}|${r.CODEGRUPPE}|${r.CODE}`; if (!m.has(k) || r.VERSION > m.get(k)!.v) m.set(k, { v: r.VERSION, t: r.KURZTEXT }); } return m; });
const code = (c: Ctx, kat: string, grp: string, cd: string) => cd ? `${grp ? `${grp}/` : ''}${cd}${codeT(c).get(`${kat}|${grp}|${cd}`)?.t ? ` \u2014 ${codeT(c).get(`${kat}|${grp}|${cd}`)!.t}` : ''}` : '';
const dom = (c: Ctx, table: string, field: string) => cached(c, `d:${table}:${field}`, () => fieldValueTexts(table, field));
function matTexts(c: Ctx, mats: string[]): Map<string, string> {
  const m: Map<string, string> = cached(c, 'MAKT', () => new Map<string, string>());
  const missing = [...new Set(mats.filter(x => x && !m.has(x)))];
  if (missing.length && spras()) for (const r of rdIn(c, 'MAKT (material descriptions)', 'MAKT', ['MATNR', 'MAKTX'], 'MATNR', missing, `SPRAS = ${quote(spras())}`)) m.set(r.MATNR, r.MAKTX);
  for (const x of missing) if (!m.has(x)) m.set(x, '');
  return m;
}
const desc = (c: Ctx, m: string) => matTexts(c, [m]).get(m) || '';
function vendors(c: Ctx, ids: string[]): Map<string, Row> {
  const m: Map<string, Row> = cached(c, 'LFA1', () => new Map<string, Row>());
  const need = [...new Set(ids.filter(x => x && !m.has(x)))];
  for (const r of rdIn(c, 'LFA1 (vendors)', 'LFA1', ['LIFNR', 'NAME1', 'SPERR', 'SPERM', 'LOEVM'], 'LIFNR', need)) m.set(r.LIFNR, r);
  return m;
}
const vendor = (c: Ctx, l: string) => l ? `${unpad(l)} ${vendors(c, [l]).get(l)?.NAME1 || ''}`.trim() : '';
const priceOf = (c: Ctx, m: string, w: string) => {
  const map: Map<string, { p: number; cur: string }> = cached(c, 'MBEW', () => new Map<string, { p: number; cur: string }>());
  const k = `${m}|${plants(c).get(w)?.BWKEY || w}`;
  if (!map.has(k)) { const r = m ? rd(c, `MBEW (price of ${m})`, 'MBEW', ['MATNR', 'BWKEY', 'VPRSV', 'VERPR', 'STPRS', 'PEINH'], `MATNR = ${quote(m)} AND BWKEY = ${quote(plants(c).get(w)?.BWKEY || w)} AND BWTAR = ' '`)[0] : undefined; map.set(k, r ? { p: (r.VPRSV === 'V' ? n0(r.VERPR) : n0(r.STPRS)) / (n0(r.PEINH) || 1), cur: ccCur(c).get(areaCc(c).get(r.BWKEY) || '') || '' } : { p: 0, cur: '' }); }
  return map.get(k)!;
};

// ---------- statuses ----------
const L = { CRTD: 'I0001', REL: 'I0002', PREQ: 'I0201', CHCR: 'I0202', SPRQ: 'I0203', INSP: 'I0212', RREC: 'I0213', DEF: 'I0214', STIC: 'I0216', ICCO: 'I0217', UD: 'I0218', SPCO: 'I0220', LTCA: 'I0224', ARBL: 'I0225', BREQ: 'I0284' };
const N = { OSNO: 'I0068', NOPR: 'I0070', NOCO: 'I0072', DLFL: 'I0076', OSTS: 'I0158', ATCO: 'I0159' };
const T = { TSOS: 'I0154', TSRL: 'I0155', TSCO: 'I0156', TSSC: 'I0157', DLFL: 'I0076' };
/** Active statuses with texts for the given object numbers (JEST, TJ02T system / TJ30T user statuses). */
function statuses(c: Ctx, label: string, objnrs: string[]): Map<string, { set: Set<string>; text: string }> {
  const jest = rdIn(c, `JEST (active statuses: ${label})`, 'JEST', ['OBJNR', 'STAT'], 'OBJNR', objnrs, `INACT = ' '`);
  const sysT: Map<string, Row> = cached(c, 'TJ02T', () => new Map<string, Row>());
  const needSys = [...new Set(jest.map(j => j.STAT).filter(s => s.startsWith('I') && !sysT.has(s)))];
  for (const r of rdIn(c, 'TJ02T (system status texts)', 'TJ02T', ['ISTAT', 'TXT04', 'TXT30'], 'ISTAT', needSys, `SPRAS = ${quote(spras())}`)) sysT.set(r.ISTAT, r);
  const user = jest.filter(j => j.STAT.startsWith('E'));
  const schema = new Map(user.length ? rdIn(c, 'JSTO (status profiles)', 'JSTO', ['OBJNR', 'STSMA'], 'OBJNR', user.map(j => j.OBJNR)).map(r => [r.OBJNR, r.STSMA]) : []);
  const usrT = new Map(rdIn(c, 'TJ30T (user status texts)', 'TJ30T', ['STSMA', 'ESTAT', 'TXT04', 'TXT30'], 'STSMA', [...new Set([...schema.values()].filter(Boolean))], `SPRAS = ${quote(spras())}`).map(r => [`${r.STSMA}|${r.ESTAT}`, r]));
  const out = new Map<string, { set: Set<string>; text: string }>();
  for (const o of objnrs) out.set(o, { set: new Set(), text: '' });
  for (const j of jest) out.get(j.OBJNR)?.set.add(j.STAT);
  for (const [o, e] of out) e.text = [...e.set].sort().map(s => s.startsWith('I') ? (sysT.get(s) ? `${sysT.get(s)!.TXT04.trim()} (${sysT.get(s)!.TXT30})` : s) : (usrT.get(`${schema.get(o)}|${s}`) ? `${usrT.get(`${schema.get(o)}|${s}`)!.TXT04.trim()} (${usrT.get(`${schema.get(o)}|${s}`)!.TXT30}, user status)` : s)).join(', ');
  return out;
}

// ---------- inspection lots and usage decisions ----------
type Lot = Row & { _st: Set<string>; _status: string; _phase: string; _open: boolean };
const LOT_RULE = 'lot lifecycle = most advanced active system status (JEST): LTCA lot cancelled, UD usage decision made (or a usage decision code in QAVE), ICCO all inspections completed, RREC results confirmed / INSP inspection active, REL released, CRTD created; open = not cancelled and no usage decision';
function lots(c: Ctx): Lot[] {
  return cached(c, 'QALS', () => {
    c.upd(AGENT, 'Reading inspection lots (QALS) and their statuses (JEST)...');
    const rows = rd(c, 'QALS (inspection lots)', 'QALS', ['PRUEFLOS', 'WERK', 'ART', 'HERKUNFT', 'MATNR', 'CHARG', 'LOSMENGE', 'MENGENEINH', 'LMENGEZUB', 'ENSTEHDAT', 'ENTSTEZEIT', 'ERSTELLER', 'AENDERDAT', 'AENDERER', 'PASTRTERM', 'PAENDTERM', 'PLNTY', 'PLNNR', 'PLNAL', 'EBELN', 'EBELP', 'AUFNR', 'LIFNR', 'KUNNR', 'OBJNR', 'KTEXTLOS', 'INSMK', 'MBLNR', 'MJAHR', 'LS_VBELN'], '');
    const st = statuses(c, 'inspection lots', rows.map(r => r.OBJNR));
    const u = udOf(c);
    return rows.map(r => {
      const s = st.get(r.OBJNR)?.set || new Set<string>(); const h = (x: string) => s.has(x);
      const ud = h(L.UD) || !!u.get(r.PRUEFLOS)?.VCODE;
      const phase = h(L.LTCA) ? 'Lot cancelled' : ud ? 'Usage decision made' : h(L.ICCO) ? 'Inspection completed, no usage decision' : h(L.RREC) || h(L.INSP) ? 'Inspection in process' : h(L.REL) ? 'Released, inspection not started' : h(L.CRTD) ? 'Created (not released)' : 'No active status (JEST)';
      return { ...r, _st: s, _status: st.get(r.OBJNR)?.text || (r.OBJNR ? 'no active status in JEST' : 'no status object (QALS-OBJNR empty)'), _phase: phase, _open: !h(L.LTCA) && !ud } as Lot;
    });
  });
}
const lotsByNo = (c: Ctx) => cached(c, 'lotsByNo', () => new Map(lots(c).map(l => [l.PRUEFLOS, l])));
const lotType = (c: Ctx, a: string) => lab(lotTypeT(c), a);
const lotRow = (c: Ctx, l: Lot) => ({ LOT: unpad(l.PRUEFLOS), TYPE: lotType(c, l.ART), MATERIAL: l.MATNR, DESCRIPTION: desc(c, l.MATNR) || l.KTEXTLOS, PLANT: plant(c, l.WERK), BATCH: l.CHARG, QUANTITY: `${q3(n0(l.LOSMENGE))} ${l.MENGENEINH}`, TO_POST: n0(l.LMENGEZUB) ? q3(n0(l.LMENGEZUB)) : '', PHASE: l._phase, STATUS: l._status, CREATED: `${fd(l.ENSTEHDAT)} ${l.ERSTELLER}`.trim(), PLANNED_END: fd(l.PAENDTERM), REFERENCE: [l.EBELN ? `PO ${l.EBELN}/${unpad(l.EBELP)}` : '', n0(l.AUFNR) ? `order ${unpad(l.AUFNR)}` : '', l.LS_VBELN ? `delivery ${unpad(l.LS_VBELN)}` : '', l.LIFNR ? `vendor ${unpad(l.LIFNR)}` : ''].filter(Boolean).join('; ') });
const LOT_COLS: [string, string][] = [['LOT', 'Inspection lot'], ['TYPE', 'Inspection type'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['BATCH', 'Batch'], ['QUANTITY', 'Lot quantity'], ['TO_POST', 'Still to post from QI stock'], ['PHASE', 'Lifecycle'], ['STATUS', 'System / user status'], ['CREATED', 'Created'], ['PLANNED_END', 'Planned end'], ['REFERENCE', 'Reference']];
const uds = (c: Ctx) => cached(c, 'QAVE', () => rd(c, 'QAVE (usage decisions)', 'QAVE', ['PRUEFLOS', 'KZART', 'ZAEHLER', 'VKATART', 'VCODEGRP', 'VCODE', 'VBEWERTUNG', 'VDATUM', 'VEZEITERF', 'VNAME', 'VAEDATUM', 'VAENAME', 'QKENNZAHL', 'VWERKS'], ''));
const udOf = (c: Ctx) => cached(c, 'udOf', () => { const m = new Map<string, Row>(); for (const u of uds(c)) if (u.KZART === 'L' || !m.has(u.PRUEFLOS)) m.set(u.PRUEFLOS, u); return m; });
const udText = (c: Ctx, u?: Row) => u ? `${code(c, u.VKATART || '3', u.VCODEGRP, u.VCODE)} (${u.VBEWERTUNG === 'A' ? 'accepted' : u.VBEWERTUNG === 'R' ? 'rejected' : u.VBEWERTUNG || 'no valuation'})` : '';

// ---------- characteristics and results ----------
const chars = (c: Ctx) => cached(c, 'QAMV', () => { c.upd(AGENT, 'Reading inspection characteristics (QAMV) and results (QAMR)...'); return rd(c, 'QAMV (inspection lot characteristics)', 'QAMV', ['PRUEFLOS', 'VORGLFNR', 'MERKNR', 'KURZTEXT', 'VERWMERKM', 'TOLERANZUN', 'TOLUNNI', 'TOLERANZOB', 'TOLOBNI', 'SOLLWERT', 'SOLLWNI', 'MASSEINHSW', 'STICHPRVER', 'KATALGART1', 'AUSWMENGE1', 'PLAUSIUNTE', 'PLAUSIUNNI', 'PLAUSIOBEN', 'PLAUSIOBNI', 'SATZSTATUS', 'PMETHODE', 'ERSTELLDAT', 'ERSTELLER'], ''); });
const results = (c: Ctx) => cached(c, 'QAMR', () => rd(c, 'QAMR (characteristic results)', 'QAMR', ['PRUEFLOS', 'VORGLFNR', 'MERKNR', 'MBEWERTG', 'MITTELWERT', 'MITTELWNI', 'MINWERT', 'MINWERTNI', 'MAXWERT', 'MAXWERTNI', 'ANZFEHLER', 'ISTSTPUMF', 'PRUEFER', 'PRUEFDATUV', 'PRUEFDATUB', 'ERSTELLDAT', 'ZEITERSTL', 'ERSTELLER', 'AENDERDAT', 'ZEITAEND', 'AENDERER', 'SATZSTATUS', 'KATALGART1', 'GRUPPE1', 'CODE1'], ''));
const singles = (c: Ctx) => cached(c, 'QASE', () => rd(c, 'QASE (single results)', 'QASE', ['PRUEFLOS', 'VORGLFNR', 'MERKNR', 'PROBENR', 'DETAILERG', 'MESSWERT', 'MESSWERTNI', 'MBEWERTG', 'PRUEFER', 'PRUEFDATUV', 'PRUEFZEITV', 'ERSTELLDAT', 'ZEITERSTL', 'ERSTELLER', 'AENDERDAT', 'AENDERER', 'GRUPPE1', 'CODE1'], ''));
const ckey = (r: Row) => `${r.PRUEFLOS}|${r.VORGLFNR}|${r.MERKNR}`;
const resultOf = (c: Ctx) => cached(c, 'resultOf', () => new Map(results(c).map(r => [ckey(r), r])));
const charOf = (c: Ctx) => cached(c, 'charOf', () => new Map(chars(c).map(r => [ckey(r), r])));
const satzT = (c: Ctx) => dom(c, 'QAMV', 'SATZSTATUS');
const valT = (v: string) => v === 'A' ? 'accepted' : v === 'R' ? 'rejected' : v === 'F' ? 'failed (error)' : v ? v : 'not valuated';
const isQuant = (m: Row) => m.TOLUNNI === 'X' || m.TOLOBNI === 'X' || m.SOLLWNI === 'X' || !!m.MASSEINHSW;
const isQual = (m: Row) => !!m.KATALGART1;
const singlesOf = (c: Ctx) => cached(c, 'singlesOf', () => { const g = new Map<string, Row[]>(); for (const s of singles(c)) { const k = ckey(s); if (!g.has(k)) g.set(k, []); g.get(k)!.push(s); } return g; });
const singleText = (c: Ctx, r: Row, m?: Row) => { const v = (singlesOf(c).get(ckey(r)) || []).map(s => s.MESSWERTNI === 'X' ? num(s.MESSWERT) : s.CODE1 ? `${s.GRUPPE1}/${s.CODE1}` : '').filter(Boolean); return v.length ? `single values ${v.slice(0, 5).join(', ')}${v.length > 5 ? ` … (${v.length})` : ''} ${m?.MASSEINHSW || ''}`.trim() : ''; };
const resultRow = (c: Ctx, r: Row) => { const m = charOf(c).get(ckey(r)); const l = lotsByNo(c).get(r.PRUEFLOS); return { LOT: unpad(r.PRUEFLOS), OPERATION: unpad(r.VORGLFNR), CHARACTERISTIC: `${r.MERKNR} ${m?.KURZTEXT || ''}`.trim(), MATERIAL: l?.MATNR || '', PLANT: l?.WERK || '', RESULT: r.MITTELWNI === 'X' ? `${num(r.MITTELWERT)} ${m?.MASSEINHSW || ''}`.trim() : r.CODE1 ? code(c, r.KATALGART1 || '1', r.GRUPPE1, r.CODE1) : singleText(c, r, m), TOLERANCE: m && (m.TOLUNNI === 'X' || m.TOLOBNI === 'X') ? `${m.TOLUNNI === 'X' ? num(m.TOLERANZUN) : '\u2212\u221e'} \u2026 ${m.TOLOBNI === 'X' ? num(m.TOLERANZOB) : '+\u221e'}` : '', VALUATION: valT(r.MBEWERTG), DEFECTS: n0(r.ANZFEHLER) || '', STATUS: lab(satzT(c), r.SATZSTATUS), INSPECTOR: r.PRUEFER, CREATED: `${fd(r.ERSTELLDAT)} ${ft(r.ZEITERSTL)} ${r.ERSTELLER}`.trim(), CHANGED: valid(r.AENDERDAT) ? `${fd(r.AENDERDAT)} ${ft(r.ZEITAEND)} ${r.AENDERER}`.trim() : '' }; };
const RESULT_COLS: [string, string][] = [['LOT', 'Inspection lot'], ['OPERATION', 'Operation'], ['CHARACTERISTIC', 'Characteristic'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['RESULT', 'Result'], ['TOLERANCE', 'Tolerance'], ['VALUATION', 'Valuation'], ['DEFECTS', 'Defects'], ['STATUS', 'Record status (QAMR-SATZSTATUS)'], ['INSPECTOR', 'Inspector'], ['CREATED', 'Created'], ['CHANGED', 'Changed']];

// ---------- notifications, defects, tasks ----------
type Notif = Row & { _st: Set<string>; _status: string; _open: boolean };
function notifs(c: Ctx): Notif[] {
  return cached(c, 'QMEL', () => {
    c.upd(AGENT, 'Reading quality notifications (QMEL), defects (QMFE), causes (QMUR) and tasks (QMSM)...');
    const types = notifTypes(c);
    const rows = types.length ? rd(c, 'QMEL (quality notifications: types with QM category 02)', 'QMEL', ['QMNUM', 'QMART', 'QMTXT', 'ERDAT', 'ERNAM', 'AEDAT', 'AENAM', 'QMDAT', 'ARTPR', 'PRIOK', 'MATNR', 'MAWERK', 'CHARG', 'PRUEFLOS', 'LIFNUM', 'KUNUM', 'RKMNG', 'MGEIG', 'MGEIN', 'ESTIMATED_COSTS', 'CLAIMED_COSTS', 'WAERS', 'OBJNR', 'STRMN', 'LTRMN', 'QMDAB', 'EBELN', 'AUFNR', 'QMGRP', 'QMCOD', 'QMKAT'], `QMART IN (${types.map(quote).join(' , ')})`) : [];
    const st = statuses(c, 'quality notifications', rows.map(r => r.OBJNR));
    return rows.map(r => { const s = st.get(r.OBJNR)?.set || new Set<string>(); return { ...r, _st: s, _status: st.get(r.OBJNR)?.text || '', _open: !s.has(N.NOCO) && !s.has(N.DLFL) } as Notif; });
  });
}
const notifByNo = (c: Ctx) => cached(c, 'notifByNo', () => new Map(notifs(c).map(n => [n.QMNUM, n])));
const defects = (c: Ctx) => cached(c, 'QMFE', () => { const ids = notifByNo(c); return rd(c, 'QMFE (defect items)', 'QMFE', ['QMNUM', 'FENUM', 'FEKAT', 'FEGRP', 'FECOD', 'FETXT', 'OTKAT', 'OTGRP', 'OTEIL', 'ANZFEHLER', 'FEQKLAS', 'MATNR', 'WERKS', 'ERDAT', 'ERNAM', 'AEDAT', 'AENAM', 'KZLOESCH', 'MERKNR', 'PRUEFLINR'], '').filter(d => ids.has(d.QMNUM)); });
const causes = (c: Ctx) => cached(c, 'QMUR', () => { const ids = notifByNo(c); return rd(c, 'QMUR (causes)', 'QMUR', ['QMNUM', 'FENUM', 'URNUM', 'URKAT', 'URGRP', 'URCOD', 'URTXT', 'KZLOESCH'], '').filter(d => ids.has(d.QMNUM)); });
type Task = Row & { _st: Set<string>; _status: string; _open: boolean };
function tasks(c: Ctx): Task[] {
  return cached(c, 'QMSM', () => {
    const ids = notifByNo(c);
    const rows = rd(c, 'QMSM (notification tasks = corrective actions)', 'QMSM', ['QMNUM', 'MANUM', 'MNKAT', 'MNGRP', 'MNCOD', 'MATXT', 'PSTER', 'PETER', 'ERLDAT', 'ERLNAM', 'PARNR', 'PARVW', 'ERDAT', 'ERNAM', 'OBJNR', 'KZLOESCH', 'FENUM', 'URNUM'], '').filter(t => ids.has(t.QMNUM));
    const st = statuses(c, 'tasks', rows.map(r => r.OBJNR));
    return rows.map(r => { const s = st.get(r.OBJNR)?.set || new Set<string>(); return { ...r, _st: s, _status: st.get(r.OBJNR)?.text || '', _open: !s.has(T.TSCO) && !s.has(T.TSSC) && !s.has(T.DLFL) && !r.KZLOESCH } as Task; });
  });
}
const notifRow = (c: Ctx, n: Notif) => ({ NOTIFICATION: unpad(n.QMNUM), TYPE: lab(notifTypeT(c), n.QMART), DESCRIPTION: n.QMTXT, MATERIAL: n.MATNR, PLANT: plant(c, n.MAWERK), PRIORITY: n.PRIOK ? `${n.PRIOK} ${prioT(c).get(`${n.ARTPR}|${n.PRIOK}`) || ''}`.trim() : '', STATUS: n._status, CREATED: `${fd(n.ERDAT)} ${n.ERNAM}`.trim(), REQUIRED_END: fd(n.LTRMN), LOT: n.PRUEFLOS && n0(n.PRUEFLOS) ? unpad(n.PRUEFLOS) : '', PARTNER: [n.LIFNUM ? `vendor ${vendor(c, n.LIFNUM)}` : '', n.KUNUM ? `customer ${unpad(n.KUNUM)}` : ''].filter(Boolean).join('; '), COMPLAINT_QTY: n0(n.RKMNG) ? `${q3(n0(n.RKMNG))} ${n.MGEIN}` : '', COSTS: n0(n.ESTIMATED_COSTS) || n0(n.CLAIMED_COSTS) ? amt(Math.max(n0(n.ESTIMATED_COSTS), n0(n.CLAIMED_COSTS)), n.WAERS) : '' });
const NOTIF_COLS: [string, string][] = [['NOTIFICATION', 'Notification'], ['TYPE', 'Type'], ['DESCRIPTION', 'Description'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['PRIORITY', 'Priority'], ['STATUS', 'Status'], ['CREATED', 'Created'], ['REQUIRED_END', 'Required end'], ['LOT', 'Inspection lot'], ['PARTNER', 'Vendor / customer'], ['COMPLAINT_QTY', 'Complaint quantity'], ['COSTS', 'Estimated / claimed costs']];

// ---------- inspection plans, info records, quality hold ----------
const plans = (c: Ctx) => cached(c, 'PLKO', () => { c.upd(AGENT, 'Reading inspection plans (PLKO/PLMK/MAPL, task list type Q)...'); const all = rd(c, 'PLKO (inspection plan headers, type Q)', 'PLKO', ['PLNNR', 'PLNAL', 'ZAEHL', 'DATUV', 'LOEKZ', 'STATU', 'VERWE', 'WERKS', 'KTEXT', 'ANDAT', 'ANNAM', 'AEDAT', 'AENAM', 'LOSVN', 'LOSBS', 'PLNME', 'DELKZ'], `PLNTY = 'Q'`); const latest = new Map<string, Row>(); for (const r of all) { const k = `${r.PLNNR}|${r.PLNAL}`; if (!latest.has(k) || r.ZAEHL > latest.get(k)!.ZAEHL) latest.set(k, r); } return latest; });
const planChars = (c: Ctx) => cached(c, 'PLMK', () => rd(c, 'PLMK (inspection plan characteristics)', 'PLMK', ['PLNNR', 'PLNKN', 'MERKNR', 'ZAEHL', 'KURZTEXT', 'VERWMERKM', 'LOEKZ', 'TOLUNNI', 'TOLOBNI', 'STICHPRVER', 'KATALGART1', 'MASSEINHSW'], `PLNTY = 'Q'`));
const planMats = (c: Ctx) => cached(c, 'MAPL', () => rd(c, 'MAPL (material \u2192 inspection plan)', 'MAPL', ['MATNR', 'WERKS', 'PLNNR', 'PLNAL', 'LOEKZ'], `PLNTY = 'Q'`));
const planSeq = (c: Ctx) => cached(c, 'PLAS', () => rd(c, 'PLAS (plan alternative \u2192 operations)', 'PLAS', ['PLNNR', 'PLNAL', 'PLNKN', 'ZAEHL', 'LOEKZ'], `PLNTY = 'Q'`));
/** Non-deleted plan characteristics per plan alternative (latest change counter of PLMK and PLAS). */
const planCharsPerAlt = (c: Ctx) => cached(c, 'planCharsPerAlt', () => {
  const latest = <T extends Row>(rows: T[], key: (r: T) => string) => { const m = new Map<string, T>(); for (const r of rows) { const k = key(r); if (!m.has(k) || r.ZAEHL > m.get(k)!.ZAEHL) m.set(k, r); } return [...m.values()]; };
  const ops = new Map<string, string[]>(); for (const s of latest(planSeq(c), r => `${r.PLNNR}|${r.PLNAL}|${r.PLNKN}`).filter(r => !r.LOEKZ)) { const k = `${s.PLNNR}|${s.PLNKN}`; if (!ops.has(k)) ops.set(k, []); ops.get(k)!.push(s.PLNAL); }
  const out = new Map<string, number>();
  for (const m of latest(planChars(c), r => `${r.PLNNR}|${r.PLNKN}|${r.MERKNR}`).filter(r => !r.LOEKZ)) for (const al of ops.get(`${m.PLNNR}|${m.PLNKN}`) || []) out.set(`${m.PLNNR}|${al}`, (out.get(`${m.PLNNR}|${al}`) || 0) + 1);
  return out;
});
const plnstT = (c: Ctx) => cached(c, 'T412T', () => new Map(rd(c, 'T412T (task list status texts)', 'T412T', ['PLNST', 'TXT'], `SPRAS = ${quote(spras())}`).map(r => [r.PLNST, r.TXT])));
const verweT = (c: Ctx) => cached(c, 'T411T', () => new Map(rd(c, 'T411T (task list usage texts)', 'T411T', ['VERWE', 'TXT'], `SPRAS = ${quote(spras())}`).map(r => [r.VERWE, r.TXT])));
const qinfs = (c: Ctx) => cached(c, 'QINF', () => rd(c, 'QINF (quality info records)', 'QINF', ['MATNR', 'LIEFERANT', 'WERK', 'ZAEHL', 'REVLV', 'FREI_DAT', 'FREI_MGKZ', 'FREI_MNG', 'BEST_MG', 'SPERRFKT', 'SPERRGRUND', 'LOEKZ', 'QSSYSFAM', 'QSSYSDAT', 'NOINSP', 'NOINSPABN', 'ERSTELLDAT', 'ERSTELLER', 'AENDERDAT', 'AENDERER', 'STSMA', 'OBJNR'], ''));
const qinfChanges = (c: Ctx) => cached(c, 'CDHDR_QINF', () => rd(c, 'CDHDR (quality info record change documents)', 'CDHDR', ['OBJECTID', 'CHANGENR', 'UDATE', 'UTIME', 'USERNAME', 'TCODE', 'CHANGE_IND'], `OBJECTCLAS = 'QINF'`));
const qinfKey = (q: Row) => `${q.MATNR}|${q.LIEFERANT}|${q.WERK}`;
const qinfBlockT = (c: Ctx) => dom(c, 'QINF', 'SPERRFKT');

function holdData(c: Ctx) {
  return cached(c, 'hold', () => {
    c.upd(AGENT, 'Reading stock on quality hold (QALS, MCHB, MARD, MCH1/MCHA)...');
    const out: Record<string, any>[] = [];
    const lotRows = lots(c).filter(l => n0(l.LMENGEZUB) > 0 && !l._st.has(L.LTCA));
    for (const l of lotRows) out.push({ SOURCE: 'Inspection lot stock not yet posted (QALS)', MATERIAL: l.MATNR, PLANT: l.WERK, SLOC: '', BATCH: l.CHARG, QUANTITY: `${q3(n0(l.LMENGEZUB))} ${l.MENGENEINH}`, SINCE: fd(l.ENSTEHDAT), REFERENCE: `lot ${unpad(l.PRUEFLOS)} (${l._phase})`, STATUS: l._status, _d: l.ENSTEHDAT, _q: n0(l.LMENGEZUB) });
    for (const b of rd(c, 'MCHB (batch quality-inspection / blocked stock)', 'MCHB', ['MATNR', 'WERKS', 'LGORT', 'CHARG', 'CINSM', 'CSPEM', 'ERSDA'], `CINSM <> 0 OR CSPEM <> 0`)) {
      if (n0(b.CINSM)) out.push({ SOURCE: 'Batch in quality inspection stock (MCHB-CINSM)', MATERIAL: b.MATNR, PLANT: b.WERKS, SLOC: b.LGORT, BATCH: b.CHARG, QUANTITY: q3(n0(b.CINSM)), SINCE: fd(b.ERSDA), REFERENCE: '', STATUS: '', _d: b.ERSDA, _q: n0(b.CINSM) });
      if (n0(b.CSPEM)) out.push({ SOURCE: 'Batch in blocked stock (MCHB-CSPEM)', MATERIAL: b.MATNR, PLANT: b.WERKS, SLOC: b.LGORT, BATCH: b.CHARG, QUANTITY: q3(n0(b.CSPEM)), SINCE: fd(b.ERSDA), REFERENCE: '', STATUS: '', _d: b.ERSDA, _q: n0(b.CSPEM) });
    }
    for (const t of ['MCH1', 'MCHA']) for (const b of rd(c, `${t} (restricted batches, status ZUSTD)`, t, t === 'MCHA' ? ['MATNR', 'WERKS', 'CHARG', 'ZUSTD', 'ERSDA', 'LAEDA', 'VFDAT', 'LVORM'] : ['MATNR', 'CHARG', 'ZUSTD', 'ERSDA', 'LAEDA', 'VFDAT', 'LVORM'], `ZUSTD <> ' '`)) out.push({ SOURCE: `Restricted batch (${t}-ZUSTD)`, MATERIAL: b.MATNR, PLANT: b.WERKS || '', SLOC: '', BATCH: b.CHARG, QUANTITY: '', SINCE: fd(valid(b.LAEDA) ? b.LAEDA : b.ERSDA), REFERENCE: valid(b.VFDAT) ? `shelf-life expiry ${fd(b.VFDAT)}` : '', STATUS: b.LVORM ? 'batch flagged for deletion' : 'restricted', _d: valid(b.LAEDA) ? b.LAEDA : b.ERSDA, _q: 0 });
    const batchLoc = new Set(out.filter(r => r.BATCH).map(r => `${r.MATERIAL}|${r.PLANT}|${r.SLOC}`));
    for (const r of rd(c, 'MARD (storage-location quality-inspection / blocked stock)', 'MARD', ['MATNR', 'WERKS', 'LGORT', 'INSME', 'SPEME', 'ERSDA'], `INSME <> 0 OR SPEME <> 0`)) {
      if (batchLoc.has(`${r.MATNR}|${r.WERKS}|${r.LGORT}`)) continue;
      if (n0(r.INSME)) out.push({ SOURCE: 'Quality inspection stock, not batch-managed (MARD-INSME)', MATERIAL: r.MATNR, PLANT: r.WERKS, SLOC: r.LGORT, BATCH: '', QUANTITY: q3(n0(r.INSME)), SINCE: fd(r.ERSDA), REFERENCE: '', STATUS: '', _d: r.ERSDA, _q: n0(r.INSME) });
      if (n0(r.SPEME)) out.push({ SOURCE: 'Blocked stock, not batch-managed (MARD-SPEME)', MATERIAL: r.MATNR, PLANT: r.WERKS, SLOC: r.LGORT, BATCH: '', QUANTITY: q3(n0(r.SPEME)), SINCE: fd(r.ERSDA), REFERENCE: '', STATUS: '', _d: r.ERSDA, _q: n0(r.SPEME) });
    }
    return out;
  });
}
const HOLD_RULE = 'quality hold = inspection lot quantity still to be posted from quality-inspection stock (QALS-LMENGEZUB, lot not cancelled), batch quality-inspection or blocked stock (MCHB-CINSM/CSPEM), restricted batches (MCH1/MCHA-ZUSTD) and quality-inspection or blocked stock of non-batch materials (MARD-INSME/SPEME)';

// ---------- builders ----------
function lotsStatus(c: Ctx): Built {
  const all = lots(c); const u = udOf(c); const today = c.now.date;
  matTexts(c, all.map(l => l.MATNR));
  const byPhase = [...countBy(all, l => l._phase).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ STATUS: k, LOTS: n, SHARE: pct(n, all.length) }));
  const byType = [...countBy(all, l => lotType(c, l.ART)).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ TYPE: k, LOTS: n, OPEN: all.filter(l => lotType(c, l.ART) === k && l._open).length }));
  const open = all.filter(l => l._open);
  const attention = [
    { ATTENTION: 'Open lots without usage decision', LOTS: open.length },
    { ATTENTION: 'Open lots past planned end date', LOTS: open.filter(l => valid(l.PAENDTERM) && l.PAENDTERM < today).length },
    { ATTENTION: 'Quantity posting required (SPRQ) / stock still in QI', LOTS: all.filter(l => n0(l.LMENGEZUB) > 0 && !l._st.has(L.LTCA)).length },
    { ATTENTION: 'Plan/specification required (PREQ)', LOTS: all.filter(l => l._st.has(L.PREQ)).length },
    { ATTENTION: 'Characteristics must be created (CHCR)', LOTS: all.filter(l => l._st.has(L.CHCR)).length },
    { ATTENTION: 'Defects recorded (DEF)', LOTS: all.filter(l => l._st.has(L.DEF)).length },
    { ATTENTION: 'Usage decision = rejected', LOTS: [...u.values()].filter(x => x.VBEWERTUNG === 'R').length },
    { ATTENTION: 'Lots cancelled (LTCA)', LOTS: all.filter(l => l._st.has(L.LTCA)).length }
  ];
  return {
    sections: [
      { title: 'Inspection lots \u2014 lifecycle status', columns: [['STATUS', 'Lifecycle'], ['LOTS', 'Lots'], ['SHARE', 'Share']], rows: byPhase, stats: [{ label: 'Inspection lots', value: fmt(all.length) }, { label: 'Open (no usage decision)', value: fmt(open.length) }, { label: 'Latest lot created', value: fd(maxDate(all, 'ENSTEHDAT')) }], note: `Every lot in live QALS. Rule: ${LOT_RULE}. ECC date ${fd(today)}.` },
      { title: 'Statuses needing attention', columns: [['ATTENTION', 'Status'], ['LOTS', 'Lots']], rows: attention, note: 'Live JEST, QALS, QAVE.' },
      { title: 'Lots by inspection type', columns: [['TYPE', 'Inspection type'], ['LOTS', 'Lots'], ['OPEN', 'Open']], rows: byType, note: 'TQ30T texts.' },
      { title: 'Inspection lots (open first)', columns: LOT_COLS, rows: [...all].sort((a, b) => Number(b._open) - Number(a._open) || b.ENSTEHDAT.localeCompare(a.ENSTEHDAT)).map(l => lotRow(c, l)), note: 'Live QALS/JEST/MAKT.', pageSize: 25 }
    ],
    facts: { ecc_date: fd(today), lots: all.length, open: open.length, by_lifecycle: byPhase, attention, by_type: byType.slice(0, 10), open_lots: open.slice(0, 12).map(l => lotRow(c, l)) }
  };
}

function resultsToday(c: Ctx): Built {
  const res = results(c); const sg = singles(c); const today = c.now.date;
  const touched = (r: Row) => [r.ERSTELLDAT, r.AENDERDAT].filter(valid);
  let day = today; let fallback = false;
  let sel = res.filter(r => touched(r).includes(day)); let selS = sg.filter(r => touched(r).includes(day));
  if (!sel.length && !selS.length) { fallback = true; day = [...res, ...sg].flatMap(touched).filter(d => d <= today).sort().reverse()[0] || ''; sel = res.filter(r => touched(r).includes(day)); selS = sg.filter(r => touched(r).includes(day)); }
  matTexts(c, sel.map(r => lotsByNo(c).get(r.PRUEFLOS)?.MATNR || ''));
  const rows = sel.map(r => ({ EVENT: r.ERSTELLDAT === day ? 'Created' : 'Changed', ...resultRow(c, r) }));
  const users = [...countBy([...sel.flatMap(r => [r.ERSTELLDAT === day ? r.ERSTELLER : '', r.AENDERDAT === day ? r.AENDERER : '', r.PRUEFER].filter(Boolean)), ...selS.map(r => r.ERSTELLER)], u => u).entries()].sort((a, b) => b[1] - a[1]).map(([u, n]) => ({ USER: u, EVENTS: n }));
  const procs = [...countBy(sel, r => lotType(c, lotsByNo(c).get(r.PRUEFLOS)?.ART || '')).entries()].map(([k, n]) => ({ PROCESS: k || '(lot not found)', RESULTS: n }));
  const label = fallback ? `none recorded or changed today (${fd(today)}); the latest day with result activity is ${fd(day)}` : `today, ${fd(today)}`;
  return {
    sections: [
      { title: `Inspection results created or changed \u2014 ${label}`, columns: [['EVENT', 'Event'], ...RESULT_COLS], rows, stats: [{ label: 'Characteristic results (QAMR)', value: fmt(res.length) }, { label: 'Single results (QASE)', value: fmt(sg.length) }, { label: `Results on ${fd(day)}`, value: fmt(sel.length) }, { label: `Single values on ${fd(day)}`, value: fmt(selS.length) }], note: `Live QAMR/QASE (created ERSTELLDAT/ERSTELLER, changed AENDERDAT/AENDERER, inspector PRUEFER), lots QALS, characteristics QAMV. ECC date ${fd(today)}.`, pageSize: 25 },
      { title: 'Responsible users', columns: [['USER', 'User'], ['EVENTS', 'Events']], rows: users, note: 'Creator, changer and inspector.' },
      { title: 'Responsible processes (inspection type of the lot)', columns: [['PROCESS', 'Inspection type'], ['RESULTS', 'Results']], rows: procs, note: 'TQ30T.' }
    ],
    facts: { ecc_date: fd(today), scope: label, results: rows.slice(0, 20), single_values: selS.length, users, processes: procs }
  };
}

function udOpenData(c: Ctx) {
  return cached(c, 'udOpen', () => {
    const today = c.now.date; const u = udOf(c); const q = qinfs(c);
    vendors(c, lots(c).map(l => l.LIFNR));
    const out: Record<string, any>[] = [];
    for (const l of lots(c)) {
      if (l._st.has(L.LTCA)) continue;
      const d = u.get(l.PRUEFLOS); const f: string[] = []; let cat = '';
      if (l._open) {
        cat = 'Open'; f.push('No usage decision');
        if (valid(l.PAENDTERM) && l.PAENDTERM < today) { cat = 'Overdue'; f.push(`planned end ${fd(l.PAENDTERM)} passed ${fmt(days(l.PAENDTERM, today))} days ago`); }
        if (!l._st.has(L.ICCO)) f.push('inspection not completed (no ICCO)');
        if (l._st.has(L.PREQ) || l._st.has(L.CHCR)) { cat = 'Incomplete'; f.push(l._st.has(L.PREQ) ? 'plan/specification still required (PREQ)' : 'characteristics must be created (CHCR)'); }
      } else {
        if (d?.VBEWERTUNG === 'R') { cat = 'Failed'; f.push(`usage decision ${udText(c, d)} on ${fd(d.VDATUM)} by ${d.VNAME}`); }
        if (n0(l.LMENGEZUB) > 0) { cat = cat || 'Incomplete'; f.push(`usage decision made but ${q3(n0(l.LMENGEZUB))} ${l.MENGENEINH} not yet posted from QI stock`); }
      }
      const qi = q.find(x => x.MATNR === l.MATNR && x.LIEFERANT === l.LIFNR && x.WERK === l.WERK);
      const v = vendors(c, [l.LIFNR]).get(l.LIFNR);
      if (qi?.SPERRFKT || v?.SPERR || v?.SPERM) { cat = cat || 'Blocked'; f.push(qi?.SPERRFKT ? `quality info record blocked (${lab(qinfBlockT(c), qi.SPERRFKT)}${qi.SPERRGRUND ? `: ${qi.SPERRGRUND}` : ''})` : 'vendor blocked (LFA1)'); }
      if (cat) out.push({ CATEGORY: cat, ...lotRow(c, l), USAGE_DECISION: udText(c, d), FINDINGS: f.join('; '), _age: days(l.ENSTEHDAT, today) });
    }
    return sortDesc(out, r => ({ Failed: 5, Blocked: 4, Overdue: 3, Incomplete: 2, Open: 1 } as Record<string, number>)[r.CATEGORY] * 1e6 + r._age);
  });
}
const UD_RULE = 'open = lot not cancelled and no usage decision (QAVE / status UD); overdue = open and planned end date (QALS-PAENDTERM) before the ECC date; incomplete = plan or characteristics still required, or usage decision made with quantity still to post from QI stock; failed = usage decision valuated as rejected; blocked = blocked quality info record (QINF-SPERRFKT) or blocked vendor (LFA1)';
function udOpen(c: Ctx): Built {
  const rows = udOpenData(c); matTexts(c, rows.map(r => r.MATERIAL));
  const cat = [...countBy(rows, r => r.CATEGORY).entries()].map(([k, n]) => ({ CATEGORY: k, LOTS: n }));
  return {
    sections: [
      { title: 'Usage decisions that are open, incomplete, failed, blocked or overdue', columns: [['CATEGORY', 'Category'], ...LOT_COLS, ['USAGE_DECISION', 'Usage decision'], ['FINDINGS', 'Findings']], rows: rows.map(clean), stats: [{ label: 'Lots in scope', value: fmt(rows.length) }, ...cat.map(x => ({ label: x.CATEGORY, value: fmt(x.LOTS) }))], note: `Every lot in live QALS with QAVE, JEST, QINF and LFA1. Rule: ${UD_RULE}. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'By category', columns: [['CATEGORY', 'Category'], ['LOTS', 'Lots']], rows: cat, note: 'Stated rule.' }
    ],
    facts: { ecc_date: fd(c.now.date), by_category: cat, top: rows.slice(0, 15).map(clean) }
  };
}

function notifScore(c: Ctx) {
  return cached(c, 'notifScore', () => {
    const today = c.now.date; const df = countBy(defects(c).filter(d => !d.KZLOESCH), d => d.QMNUM); const tk = tasks(c);
    const rows = notifs(c).map(n => {
      const cost = Math.max(n0(n.ESTIMATED_COSTS), n0(n.CLAIMED_COSTS)); const qty = n0(n.RKMNG) || n0(n.MGEIG);
      const age = n._open && valid(n.ERDAT) ? days(n.ERDAT, today) : 0; const openT = tk.filter(t => t.QMNUM === n.QMNUM && t._open).length;
      const prio = n0(n.PRIOK) ? 5 - Math.min(4, n0(n.PRIOK)) : 0;
      return { ...notifRow(c, n), DEFECTS: df.get(n.QMNUM) || 0, OPEN_TASKS: openT, AGE_DAYS: age || '', _cost: cost, _qty: qty, _age: age, _prio: prio, _def: df.get(n.QMNUM) || 0, _open: n._open, _cur: n.WAERS };
    });
    const mc = Math.max(1, ...rows.map(r => r._cost)), mq = Math.max(1, ...rows.map(r => r._qty)), ma = Math.max(1, ...rows.map(r => r._age)), md = Math.max(1, ...rows.map(r => r._def));
    for (const r of rows as any[]) r.SCORE = Math.round(30 * r._cost / mc + 20 * r._qty / mq + 20 * r._age / ma + 15 * r._def / md + 3 * r._prio + (r._open ? 3 : 0));
    return sortDesc(rows as any[], r => r.SCORE);
  });
}
function notifTop(c: Ctx): Built {
  const rows = notifScore(c); const top = rows.slice(0, 20); matTexts(c, top.map(r => r.MATERIAL));
  for (const r of top) r.MATERIAL = `${r.MATERIAL} ${desc(c, r.MATERIAL)}`.trim();
  const byType = [...countBy(notifs(c), n => lab(notifTypeT(c), n.QMART)).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ TYPE: k, NOTIFICATIONS: n, OPEN: notifs(c).filter(x => lab(notifTypeT(c), x.QMART) === k && x._open).length }));
  return {
    sections: [
      { title: 'Top 20 quality notifications by business impact, value, volume, age and severity', columns: [['SCORE', 'Score'], ...NOTIF_COLS, ['DEFECTS', 'Defect items'], ['OPEN_TASKS', 'Open tasks'], ['AGE_DAYS', 'Days open']], rows: top.map(clean), stats: [{ label: 'Quality notifications', value: fmt(rows.length) }, { label: 'Open', value: fmt(notifs(c).filter(n => n._open).length) }, { label: 'Latest created', value: fd(maxDate(notifs(c), 'ERDAT')) }], note: `Every QM notification in live QMEL (notification types with TQ80 category 02: ${notifTypes(c).join(', ')}) with QMFE, QMSM and JEST. Score (stated rule): 30 \u00d7 costs/highest + 20 \u00d7 complaint quantity/highest + 20 \u00d7 days open/longest + 15 \u00d7 defect items/most + 3 per priority step (1 = highest) + 3 if open. ECC date ${fd(c.now.date)}.` },
      { title: 'Quality notifications by type', columns: [['TYPE', 'Type'], ['NOTIFICATIONS', 'Notifications'], ['OPEN', 'Open']], rows: byType, note: 'TQ80_T.' }
    ],
    facts: { notifications: rows.length, top_20: top.map(clean), by_type: byType }
  };
}

function lotsCompare(c: Ctx): Built {
  const all = lots(c).filter(l => valid(l.ENSTEHDAT));
  const thisW = weekStart(c.now.date), lastW = addDays(thisW, -7);
  const inW = (d: string, w: string) => d >= w && d <= addDays(w, 6);
  let cw = thisW, pw = lastW; let label = `this week (${fd(thisW)}\u2013${fd(c.now.date)}) vs last week (${fd(lastW)}\u2013${fd(addDays(lastW, 6))})`;
  if (!all.some(l => inW(l.ENSTEHDAT, cw) || inW(l.ENSTEHDAT, pw))) {
    const latest = maxDate(all.filter(l => l.ENSTEHDAT <= c.now.date), 'ENSTEHDAT'); cw = weekStart(latest);
    const earlier = all.filter(l => l.ENSTEHDAT < cw).reduce((m, l) => l.ENSTEHDAT > m ? l.ENSTEHDAT : m, ''); pw = earlier ? weekStart(earlier) : addDays(cw, -7);
    label = `no inspection lots created this week or last week; latest week with lots (${fd(cw)}) vs the previous week with lots (${fd(pw)})`;
  }
  const cur = all.filter(l => inW(l.ENSTEHDAT, cw)), prev = all.filter(l => inW(l.ENSTEHDAT, pw));
  matTexts(c, [...cur, ...prev].map(l => l.MATNR));
  const u = udOf(c);
  const dims: [string, (l: Lot) => string][] = [['Plant', l => plant(c, l.WERK)], ['Inspection type', l => lotType(c, l.ART)], ['Material', l => `${l.MATNR} ${desc(c, l.MATNR)}`.trim()], ['Lifecycle', l => l._phase], ['Usage decision', l => u.get(l.PRUEFLOS) ? valT(u.get(l.PRUEFLOS)!.VBEWERTUNG) : 'none'], ['Created by', l => l.ERSTELLER || '(none)']];
  const rows = dims.flatMap(([d, f]) => { const a = countBy(cur, f), b = countBy(prev, f); return [...new Set([...a.keys(), ...b.keys()])].map(k => ({ DIMENSION: d, VALUE: k, CURRENT: a.get(k) || 0, PREVIOUS: b.get(k) || 0, CHANGE: (a.get(k) || 0) - (b.get(k) || 0) })); }).sort((x, y) => Math.abs(y.CHANGE) - Math.abs(x.CHANGE));
  const weekly = [...countBy(all.filter(l => l.ENSTEHDAT <= c.now.date), l => weekStart(l.ENSTEHDAT)).entries()].sort().reverse().slice(0, 12).map(([w, n]) => ({ WEEK: fd(w), LOTS: n }));
  return {
    sections: [
      { title: `Inspection lots \u2014 ${label}`, columns: [['DIMENSION', 'Dimension'], ['VALUE', 'Value'], ['CURRENT', 'Current week'], ['PREVIOUS', 'Previous week'], ['CHANGE', 'Change']], rows, stats: [{ label: 'Lots current / previous', value: `${fmt(cur.length)} / ${fmt(prev.length)}` }, { label: 'Lot quantity current / previous', value: `${q3(cur.reduce((a, l) => a + n0(l.LOSMENGE), 0))} / ${q3(prev.reduce((a, l) => a + n0(l.LOSMENGE), 0))}` }], note: `Week of a lot = lot creation date (QALS-ENSTEHDAT). ECC date ${fd(c.now.date)}.` },
      { title: 'Lots in the compared weeks', columns: [['WEEK', 'Week'], ...LOT_COLS], rows: [...cur.map(l => ({ WEEK: 'Current', ...lotRow(c, l) })), ...prev.map(l => ({ WEEK: 'Previous', ...lotRow(c, l) }))], note: 'Live QALS/JEST.', pageSize: 25 },
      { title: 'Lots per week (latest weeks with lots)', columns: [['WEEK', 'Week starting'], ['LOTS', 'Lots']], rows: weekly, note: 'Live QALS.' }
    ],
    facts: { comparison: label, current: cur.length, previous: prev.length, largest_changes: rows.filter(r => r.CHANGE).slice(0, 15), recent_weeks: weekly }
  };
}

function resultsMonth(c: Ctx): Built {
  const res = results(c).filter(r => valid(r.ERSTELLDAT));
  const thisM = monthStart(c.now.date), lastM = monthStart(addDays(thisM, -1));
  const mOf = (r: Row) => r.ERSTELLDAT.slice(0, 6);
  let m1 = thisM.slice(0, 6), m2 = lastM.slice(0, 6); let label = `this month (${ym(thisM)}) vs last month (${ym(lastM)})`;
  if (!res.some(r => [m1, m2].includes(mOf(r)))) {
    const months = [...new Set(res.map(mOf))].filter(m => m <= c.now.date.slice(0, 6)).sort().reverse(); [m1, m2] = [months[0] || '', months[1] || ''];
    label = `no inspection results recorded this month or last month; latest month with results (${m1 ? ym(m1 + '01') : '-'}) vs the previous month with results (${m2 ? ym(m2 + '01') : '-'})`;
  }
  const a = res.filter(r => mOf(r) === m1), b = res.filter(r => mOf(r) === m2);
  const lt = (r: Row) => lotsByNo(c).get(r.PRUEFLOS);
  const dims: [string, (r: Row) => string][] = [['Valuation', r => valT(r.MBEWERTG)], ['Plant', r => plant(c, lt(r)?.WERK || '')], ['Inspection type', r => lotType(c, lt(r)?.ART || '')], ['Inspector', r => r.PRUEFER || '(none)'], ['Record status', r => lab(satzT(c), r.SATZSTATUS)]];
  const rows = dims.flatMap(([d, f]) => { const x = countBy(a, f), y = countBy(b, f); return [...new Set([...x.keys(), ...y.keys()])].map(k => ({ DIMENSION: d, VALUE: k, CURRENT: x.get(k) || 0, PREVIOUS: y.get(k) || 0, CHANGE: (x.get(k) || 0) - (y.get(k) || 0) })); });
  const monthly = [...countBy(res, mOf).entries()].sort().slice(-24).map(([k, n]) => ({ MONTH: ym(k + '01'), RESULTS: n, REJECTED: res.filter(r => mOf(r) === k && r.MBEWERTG === 'R').length }));
  matTexts(c, [...a, ...b].map(r => lt(r)?.MATNR || ''));
  return {
    sections: [
      { title: `Inspection results \u2014 ${label}`, columns: [['DIMENSION', 'Dimension'], ['VALUE', 'Value'], ['CURRENT', 'Current'], ['PREVIOUS', 'Previous'], ['CHANGE', 'Change']], rows, stats: [{ label: 'Results current / previous', value: `${fmt(a.length)} / ${fmt(b.length)}` }, { label: 'Rejected current / previous', value: `${fmt(a.filter(r => r.MBEWERTG === 'R').length)} / ${fmt(b.filter(r => r.MBEWERTG === 'R').length)}` }, { label: 'All characteristic results (complete dataset)', value: fmt(results(c).length) }], note: `Complete live QAMR (${fmt(results(c).length)} characteristic results; month = creation date ERSTELLDAT) with lot data QALS and record-status texts DD07T. ECC date ${fd(c.now.date)}.` },
      { title: 'Results in the compared months', columns: [['PERIOD', 'Period'], ...RESULT_COLS], rows: [...a.map(r => ({ PERIOD: 'Current', ...resultRow(c, r) })), ...b.map(r => ({ PERIOD: 'Previous', ...resultRow(c, r) }))], note: 'Live QAMR/QAMV.', pageSize: 25 },
      { title: 'Results per month', columns: [['MONTH', 'Month'], ['RESULTS', 'Results'], ['REJECTED', 'Rejected']], rows: monthly, note: 'Latest 24 months with results.' }
    ],
    facts: { comparison: label, current: a.length, previous: b.length, changes: rows.filter(r => r.CHANGE).slice(0, 20), monthly: monthly.slice(-12) }
  };
}

const defectRow = (c: Ctx, d: Row) => { const n = notifByNo(c).get(d.QMNUM); return { NOTIFICATION: unpad(d.QMNUM), ITEM: unpad(d.FENUM), DEFECT: code(c, d.FEKAT || '9', d.FEGRP, d.FECOD), TEXT: d.FETXT, LOCATION: d.OTEIL ? code(c, d.OTKAT || 'E', d.OTGRP, d.OTEIL) : '', QUANTITY: n0(d.ANZFEHLER) || '', DEFECT_CLASS: d.FEQKLAS, MATERIAL: d.MATNR || n?.MATNR || '', PLANT: d.WERKS || n?.MAWERK || '', CREATED: `${fd(d.ERDAT)} ${d.ERNAM}`.trim(), DELETED: d.KZLOESCH ? 'yes' : '', NOTIFICATION_STATUS: n?._status || '', LOT: n && n0(n.PRUEFLOS) ? unpad(n.PRUEFLOS) : '' }; };
const DEFECT_COLS: [string, string][] = [['NOTIFICATION', 'Notification'], ['ITEM', 'Item'], ['DEFECT', 'Defect type'], ['TEXT', 'Text'], ['LOCATION', 'Defect location'], ['QUANTITY', 'Number of defects'], ['DEFECT_CLASS', 'Defect class'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['CREATED', 'Created'], ['DELETED', 'Deleted'], ['NOTIFICATION_STATUS', 'Notification status'], ['LOT', 'Inspection lot']];
function defectsObject(c: Ctx): Built {
  const df = defects(c); const n = nums(c.query); const f = parseFilters(c);
  const notifHit = n.map(x => x.padStart(12, '0')).find(x => notifByNo(c).has(x));
  const lotHit = !notifHit ? n.map(x => x.padStart(12, '0')).find(x => notifs(c).some(nn => nn.PRUEFLOS === x)) : undefined;
  const mat = f.matnr || (c.query.match(/\b[A-Z0-9][A-Z0-9_\-]{2,17}\b/g) || []).find(t => /\d/.test(t) && df.some(d => d.MATNR === t.toUpperCase() || notifByNo(c).get(d.QMNUM)?.MATNR === t.toUpperCase()))?.toUpperCase() || '';
  let sel: Row[] = []; let reason = '';
  if (notifHit) { sel = df.filter(d => d.QMNUM === notifHit); reason = `notification ${unpad(notifHit)} named in the question`; }
  else if (lotHit) { const ns = new Set(notifs(c).filter(x => x.PRUEFLOS === lotHit).map(x => x.QMNUM)); sel = df.filter(d => ns.has(d.QMNUM)); reason = `inspection lot ${unpad(lotHit)} named in the question`; }
  else if (mat) { sel = df.filter(d => (d.MATNR || notifByNo(c).get(d.QMNUM)?.MATNR) === mat); reason = `material ${mat} named in the question`; }
  else { const latest = sortDesc(notifs(c).filter(x => df.some(d => d.QMNUM === x.QMNUM)), x => n0(x.ERDAT))[0]; sel = latest ? df.filter(d => d.QMNUM === latest.QMNUM) : []; reason = latest ? `no object was named, so the most recent quality notification with defects (${unpad(latest.QMNUM)}) was selected \u2014 name a notification, inspection lot or material to choose another` : 'no quality notification has defect items'; }
  const ns = new Set(sel.map(d => d.QMNUM));
  const cs = causes(c).filter(x => ns.has(x.QMNUM)); const tk = tasks(c).filter(x => ns.has(x.QMNUM));
  matTexts(c, sel.map(d => d.MATNR));
  const rows = sel.map(d => defectRow(c, d));
  const expl: { STATUS: string; MEANING: string }[] = [];
  for (const nn of [...ns].map(x => notifByNo(c).get(x)!).filter(Boolean)) for (const s of [...nn._st]) { const t = nn._status.split(', ').find(x => x.startsWith(({ I0068: 'OSNO', I0070: 'NOPR', I0071: 'ORAS', I0072: 'NOCO', I0076: 'DLFL', I0158: 'OSTS', I0159: 'ATCO', I0162: 'DEFR' } as Record<string, string>)[s] || '\u0000')); if (t && !expl.some(e => e.STATUS === t)) expl.push({ STATUS: t, MEANING: ({ I0068: 'The notification is outstanding: it was created but processing has not started.', I0070: 'The notification is being processed.', I0071: 'An order has been assigned to the notification.', I0072: 'The notification is completed; no further processing.', I0076: 'The notification is flagged for deletion.', I0158: 'At least one task (corrective action) of the notification is still open.', I0159: 'All tasks of the notification are completed.', I0162: 'Defects were recorded for the notification.' } as Record<string, string>)[s] || '' }); }
  for (const t of tk) if (t._status && !expl.some(e => e.STATUS === `Task ${t._status}`)) expl.push({ STATUS: `Task ${t._status}`, MEANING: t._open ? 'This task (corrective action) is not yet completed.' : 'This task is completed.' });
  return {
    sections: [
      { title: `Defects \u2014 ${reason}`, columns: DEFECT_COLS, rows, stats: [{ label: 'Defect items', value: fmt(rows.length) }, { label: 'Notifications', value: fmt(ns.size) }, { label: 'Causes', value: fmt(cs.length) }, { label: 'Tasks', value: fmt(tk.length) }], note: `Live QMFE with QMEL, JEST/TJ02T statuses and QPCT code texts. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Causes and corrective actions (tasks)', columns: [['KIND', 'Kind'], ['NOTIFICATION', 'Notification'], ['ITEM', 'Item'], ['CODE', 'Code'], ['TEXT', 'Text'], ['STATUS', 'Status'], ['DATES', 'Dates']], rows: [...cs.map(x => ({ KIND: 'Cause', NOTIFICATION: unpad(x.QMNUM), ITEM: `${unpad(x.FENUM)}/${unpad(x.URNUM)}`, CODE: code(c, x.URKAT || '5', x.URGRP, x.URCOD), TEXT: x.URTXT, STATUS: x.KZLOESCH ? 'deleted' : '', DATES: '' })), ...tk.map(x => ({ KIND: 'Task', NOTIFICATION: unpad(x.QMNUM), ITEM: unpad(x.MANUM), CODE: code(c, x.MNKAT || '2', x.MNGRP, x.MNCOD), TEXT: x.MATXT, STATUS: x._status, DATES: `planned ${fd(x.PSTER)} \u2192 ${fd(x.PETER)}${valid(x.ERLDAT) ? `, completed ${fd(x.ERLDAT)} by ${x.ERLNAM}` : ''}` }))], note: 'Live QMUR/QMSM.' },
      { title: 'What each status means (plain language)', columns: [['STATUS', 'Status'], ['MEANING', 'Meaning']], rows: expl, note: 'From the ECC status texts (TJ02T).' }
    ],
    facts: { selection: reason, defects: rows.slice(0, 20), causes: cs.length, tasks: tk.length, explanations: expl },
    style: 'explain'
  };
}

function selectLot(c: Ctx, prefer: (l: Lot) => number): { l?: Lot; reason: string } {
  const hit = nums(c.query).map(x => x.padStart(12, '0')).map(x => lotsByNo(c).get(x)).find(Boolean);
  if (hit) return { l: hit, reason: `inspection lot ${unpad(hit.PRUEFLOS)} named in the question` };
  const l = sortDesc(lots(c), prefer)[0];
  return { l, reason: l ? '' : 'no inspection lots in ECC' };
}

function trace(c: Ctx): Built {
  const res = results(c); const u = udOf(c);
  const { l, reason: r0 } = selectLot(c, x => (u.has(x.PRUEFLOS) ? 4 : 0) + (res.some(r => r.PRUEFLOS === x.PRUEFLOS) ? 4 : 0) + (x._st.has(L.LTCA) ? -8 : 0) + n0(x.ENSTEHDAT) / 1e9);
  const reason = r0 || 'no lot was named, so the most recent lot with results and a usage decision was selected';
  if (!l) return { sections: [{ title: 'No inspection lot found', columns: [['INFO', 'Info']], rows: [{ INFO: reason }], note: 'Live QALS.' }], facts: { reason } };
  matTexts(c, [l.MATNR]);
  const plan = l.PLNNR ? plans(c).get(`${l.PLNNR}|${l.PLNAL}`) : undefined;
  const cs = chars(c).filter(m => m.PRUEFLOS === l.PRUEFLOS); const d = u.get(l.PRUEFLOS);
  const ns = notifs(c).filter(n => n.PRUEFLOS === l.PRUEFLOS); const q = qinfs(c).filter(x => x.MATNR === l.MATNR && x.WERK === l.WERK && (!l.LIFNR || x.LIEFERANT === l.LIFNR));
  const chain: Record<string, string | number>[] = [
    { STEP: '1. Inspection lot', OBJECT: `${unpad(l.PRUEFLOS)} (${lotType(c, l.ART)})`, DATE: fd(l.ENSTEHDAT), STATUS: l._status, DETAIL: `${l.MATNR} ${desc(c, l.MATNR)}, ${q3(n0(l.LOSMENGE))} ${l.MENGENEINH}, plant ${l.WERK}${l.CHARG ? `, batch ${l.CHARG}` : ''}${l.EBELN ? `, PO ${l.EBELN}` : ''}${l.LIFNR ? `, vendor ${vendor(c, l.LIFNR)}` : ''}` },
    { STEP: '2. Inspection plan', OBJECT: l.PLNNR ? `Q ${unpad(l.PLNNR)}/${l.PLNAL}` : 'none assigned', DATE: plan ? fd(plan.DATUV) : '', STATUS: plan ? `${lab(plnstT(c), plan.STATU)}${plan.LOEKZ || plan.DELKZ ? '; flagged for deletion' : ''}` : l.PLNNR ? 'plan not found in PLKO' : '', DETAIL: plan ? `${plan.KTEXT}, usage ${lab(verweT(c), plan.VERWE)}` : '' },
    ...cs.map(m => { const r = resultOf(c).get(ckey(m)); return { STEP: '3. Inspection characteristic', OBJECT: `${unpad(m.VORGLFNR)}/${m.MERKNR} ${m.KURZTEXT}`.trim(), DATE: r ? fd(r.ERSTELLDAT) : '', STATUS: r ? `${valT(r.MBEWERTG)}; ${lab(satzT(c), r.SATZSTATUS)}` : `no result; ${lab(satzT(c), m.SATZSTATUS)}`, DETAIL: r ? `result ${resultRow(c, r).RESULT}${resultRow(c, r).TOLERANCE ? ` (tolerance ${resultRow(c, r).TOLERANCE})` : ''}, inspector ${r.PRUEFER}` : (isQuant(m) ? `tolerance ${m.TOLUNNI === 'X' ? num(m.TOLERANZUN) : '\u2212\u221e'} \u2026 ${m.TOLOBNI === 'X' ? num(m.TOLERANZOB) : '+\u221e'} ${m.MASSEINHSW}` : 'qualitative') }; }),
    { STEP: '4. Usage decision', OBJECT: d ? udText(c, d) : 'none', DATE: d ? fd(d.VDATUM) : '', STATUS: d ? `quality score ${d.QKENNZAHL}` : 'open', DETAIL: d ? `by ${d.VNAME}${n0(l.LMENGEZUB) ? `; ${q3(n0(l.LMENGEZUB))} still to post from QI stock` : ''}` : '' },
    ...ns.map(n => ({ STEP: '5. Quality notification', OBJECT: `${unpad(n.QMNUM)} ${lab(notifTypeT(c), n.QMART)}`, DATE: fd(n.ERDAT), STATUS: n._status, DETAIL: `${n.QMTXT}; ${defects(c).filter(x => x.QMNUM === n.QMNUM).length} defect items, ${tasks(c).filter(x => x.QMNUM === n.QMNUM).length} tasks` })),
    ...q.map(x => ({ STEP: '6. Quality info record', OBJECT: `${x.MATNR} / vendor ${vendor(c, x.LIEFERANT)} / ${x.WERK}`, DATE: fd(x.AENDERDAT), STATUS: x.SPERRFKT ? `blocked: ${lab(qinfBlockT(c), x.SPERRFKT)}` : x.LOEKZ ? 'flagged for deletion' : 'active', DETAIL: `release until ${fd(x.FREI_DAT) || 'not limited'}${x.QSSYSFAM ? `, QM system ${x.QSSYSFAM} valid to ${fd(x.QSSYSDAT)}` : ''}` }))
  ];
  return {
    sections: [{ title: `Trace \u2014 inspection lot ${unpad(l.PRUEFLOS)} across plan, characteristics/results, usage decision, notifications and quality info record`, columns: [['STEP', 'Step'], ['OBJECT', 'Object'], ['DATE', 'Date'], ['STATUS', 'Status'], ['DETAIL', 'Detail']], rows: chain, stats: [{ label: 'Selection', value: reason }, { label: 'Characteristics', value: fmt(cs.length) }, { label: 'Notifications', value: fmt(ns.length) }], note: `Live QALS/JEST, PLKO (T412T/T411T), QAMV/QAMR (DD07T), QAVE (QPCT), QMEL/QMFE/QMSM, QINF, LFA1. ECC date ${fd(c.now.date)}.` }],
    facts: { selection: reason, chain },
    style: 'explain'
  };
}

function charChecks(c: Ctx, config: boolean) {
  const out: Record<string, any>[] = []; const u = udOf(c);
  const add = (m: Row, kind: string, f: string, sev: number) => { const l = lotsByNo(c).get(m.PRUEFLOS); out.push({ SEVERITY: sev >= 3 ? 'High' : sev === 2 ? 'Medium' : 'Low', KIND: kind, LOT: unpad(m.PRUEFLOS), CHARACTERISTIC: `${unpad(m.VORGLFNR)}/${m.MERKNR} ${m.KURZTEXT}`.trim(), MASTER_CHAR: m.VERWMERKM, MATERIAL: l?.MATNR || '', PLANT: l?.WERK || '', LOT_STATUS: l?._phase || 'lot not found', FINDING: f, _s: sev }); };
  for (const m of chars(c)) {
    const r = resultOf(c).get(ckey(m)); const l = lotsByNo(c).get(m.PRUEFLOS); const d = u.get(m.PRUEFLOS);
    const lo = m.TOLUNNI === 'X' ? fl(m.TOLERANZUN) : null, hi = m.TOLOBNI === 'X' ? fl(m.TOLERANZOB) : null;
    if (!config) {
      if (lo !== null && hi !== null && lo > hi) add(m, 'Unusual value', `Lower tolerance ${num(m.TOLERANZUN)} above upper ${num(m.TOLERANZOB)}`, 3);
      if (m.SOLLWNI === 'X' && ((lo !== null && fl(m.SOLLWERT) < lo) || (hi !== null && fl(m.SOLLWERT) > hi))) add(m, 'Unusual value', `Target value ${num(m.SOLLWERT)} outside tolerance`, 2);
      if (r?.MITTELWNI === 'X' && ((lo !== null && fl(r.MITTELWERT) < lo) || (hi !== null && fl(r.MITTELWERT) > hi)) && r.MBEWERTG === 'A') add(m, 'Inconsistent status', `Result ${num(r.MITTELWERT)} outside tolerance but valuated accepted`, 3);
      if (r?.MITTELWNI === 'X' && ((m.PLAUSIUNNI === 'X' && fl(r.MITTELWERT) < fl(m.PLAUSIUNTE)) || (m.PLAUSIOBNI === 'X' && fl(r.MITTELWERT) > fl(m.PLAUSIOBEN)))) add(m, 'Unusual value', `Result ${num(r.MITTELWERT)} outside plausibility limits`, 3);
      if (r?.MBEWERTG === 'R' && d?.VBEWERTUNG === 'A') add(m, 'Inconsistent status', `Characteristic rejected but lot usage decision ${udText(c, d)}`, 2);
      if (!r && (d || l?._st.has(L.ICCO))) add(m, 'Missing data', 'No result recorded although the lot has a usage decision / inspection completed', 2);
      if (!m.KURZTEXT) add(m, 'Missing data', 'No short text', 1);
      if (r && !r.PRUEFER) add(m, 'Missing data', 'Result without inspector', 1);
      if (r && !r.MBEWERTG && r.SATZSTATUS >= '5') add(m, 'Inconsistent status', `Result closed (${lab(satzT(c), r.SATZSTATUS)}) without valuation`, 2);
    } else {
      if (!isQuant(m) && !isQual(m)) add(m, 'Configuration', 'No tolerance, target value, unit or catalog \u2014 qualitative characteristic without codes (valuated manually or by number of defects)', 1);
      if (isQuant(m) && lo === null && hi === null) add(m, 'Configuration', 'Quantitative characteristic without tolerance limits', 2);
      if (isQual(m) && !m.AUSWMENGE1) add(m, 'Configuration', 'Qualitative characteristic without selected set', 2);
      if (!m.STICHPRVER) add(m, 'Configuration', 'No sampling procedure', 1);
      if (!m.VERWMERKM) add(m, 'Configuration', 'Not based on a master inspection characteristic (QPMK)', 1);
      if (l && /^(04|03|13)/.test(l.ART) && !n0(l.LOSMENGE)) add(m, 'Process', 'Production inspection lot with zero lot quantity', 2);
      if (l?._st.has(L.LTCA) && r) add(m, 'Process', 'Results recorded on a cancelled lot', 2);
      if (r && l && !l._st.has(L.UD) && !l._open) add(m, 'Process', 'Results exist but lot has no usage decision status', 1);
      if (l && valid(l.ENSTEHDAT) && r && valid(r.ERSTELLDAT) && r.ERSTELLDAT < l.ENSTEHDAT) add(m, 'Process', `Result recorded ${fd(r.ERSTELLDAT)} before lot creation ${fd(l.ENSTEHDAT)}`, 3);
      if (d && r && valid(r.ERSTELLDAT) && valid(d.VDATUM) && r.ERSTELLDAT > d.VDATUM) add(m, 'Process', `Result recorded ${fd(r.ERSTELLDAT)} after usage decision ${fd(d.VDATUM)}`, 2);
    }
  }
  return sortDesc(out, r => r._s);
}
function charIssues(c: Ctx, config: boolean): Built {
  const rows = charChecks(c, config); matTexts(c, rows.map(r => r.MATERIAL));
  const cat = [...countBy(rows, r => `${r.KIND}: ${String(r.FINDING).replace(/-?\d[\d.,E+\-]*/g, 'N').replace(/usage decision .*/, 'usage decision \u2026').replace(/\(.*\)/, '').trim()}`).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ FINDING: k, COUNT: n }));
  const title = config ? 'Inspection characteristics that do not match the expected business process or configuration' : 'Inspection characteristics with unusual values, missing data or inconsistent statuses';
  const rule = config ? 'Expected (stated rules): every characteristic is quantitative (tolerance/target/unit) or qualitative (catalog with selected set), quantitative ones have tolerance limits, a sampling procedure is assigned, it references a master inspection characteristic, results are recorded after lot creation and before the usage decision, and no results exist on cancelled lots.' : 'Checks (stated rules): tolerance order, target inside tolerance, result vs tolerance and plausibility limits, characteristic valuation vs usage decision, missing results on decided lots, short text/inspector present, closed results valuated.';
  return {
    sections: [
      { title, columns: [['SEVERITY', 'Severity'], ['KIND', 'Kind'], ['LOT', 'Inspection lot'], ['CHARACTERISTIC', 'Characteristic'], ['MASTER_CHAR', 'Master characteristic'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['LOT_STATUS', 'Lot lifecycle'], ['FINDING', 'Finding']], rows: rows.map(clean), stats: [{ label: 'Lot characteristics (QAMV)', value: fmt(chars(c).length) }, { label: 'Results (QAMR)', value: fmt(results(c).length) }, { label: 'Findings', value: fmt(rows.length) }, { label: 'High severity', value: fmt(rows.filter(r => r.SEVERITY === 'High').length) }], note: `${rule} Every characteristic of every lot in live QAMV with QAMR, QALS/JEST, QAVE. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Count']], rows: cat, note: 'Live QAMV/QAMR/QALS/QAVE.' }
    ],
    facts: { characteristics: chars(c).length, findings: rows.length, by_type: cat.slice(0, 15), top: rows.slice(0, 15).map(clean) }
  };
}

function plansAttention(c: Ctx): Built {
  const p = plans(c); const pm = planChars(c); const ml = planMats(c); const today = c.now.date;
  const charsBy = planCharsPerAlt(c); const matsBy = new Map<string, Row[]>(); for (const m of ml) { const k = `${m.PLNNR}|${m.PLNAL}`; if (!matsBy.has(k)) matsBy.set(k, []); matsBy.get(k)!.push(m); }
  const mara = new Map(rdIn(c, 'MARA (assigned materials)', 'MARA', ['MATNR', 'LVORM'], 'MATNR', ml.filter(m => !m.LOEKZ).map(m => m.MATNR)).map(r => [r.MATNR, r]));
  const lotsBy = new Map<string, Lot[]>(); for (const l of lots(c).filter(x => x.PLNTY === 'Q' && x.PLNNR)) { const k = `${l.PLNNR}|${l.PLNAL}`; if (!lotsBy.has(k)) lotsBy.set(k, []); lotsBy.get(k)!.push(l); }
  const out: Record<string, any>[] = [];
  const add = (k: string, h: Row | undefined, kind: string, f: string, sev: number) => { const [nr, al] = k.split('|'); const ls = lotsBy.get(k) || []; out.push({ SEVERITY: sev >= 3 ? 'High' : sev === 2 ? 'Medium' : 'Low', KIND: kind, PLAN: `Q ${unpad(nr)}/${al}`, DESCRIPTION: h?.KTEXT || '', PLANT: plant(c, h?.WERKS || ''), STATUS: h ? lab(plnstT(c), h.STATU) : 'not in PLKO', USAGE: h ? lab(verweT(c), h.VERWE) : '', MATERIALS: (matsBy.get(k) || []).map(m => m.MATNR).slice(0, 5).join(', '), LOTS: ls.length, OPEN_LOTS: ls.filter(l => l._open).length, FINDING: f, _s: sev }); };
  for (const [k, h] of p) {
    const ls = lotsBy.get(k) || []; const mats = matsBy.get(k) || [];
    if ((h.LOEKZ || h.DELKZ) && (mats.some(m => !m.LOEKZ) || ls.some(l => l._open))) add(k, h, 'Inconsistent status', 'Plan flagged for deletion but still assigned to materials or used by open lots', 3);
    if (h.STATU === '1' && ls.length) add(k, h, 'Inconsistent status', `Plan in creation phase (${lab(plnstT(c), h.STATU)}) but used by ${ls.length} lots`, 3);
    if (!h.LOEKZ && !h.DELKZ && !charsBy.get(k)) add(k, h, 'Missing data', 'No (non-deleted) inspection characteristics in this plan alternative (PLMK/PLAS)', 3);
    if (!h.LOEKZ && !h.DELKZ && !mats.length) add(k, h, 'Missing data', 'No material assignment (MAPL)', 2);
    for (const m of mats.filter(x => !x.LOEKZ)) { const a = mara.get(m.MATNR); if (!a) add(k, h, 'Missing data', `Assigned material ${m.MATNR} does not exist (MARA)`, 2); else if (a.LVORM) add(k, h, 'Inconsistent status', `Assigned material ${m.MATNR} flagged for deletion`, 1); }
    if (valid(h.DATUV) && h.DATUV > today) add(k, h, 'Unusual value', `Valid from ${fd(h.DATUV)} is in the future`, 1);
  }
  for (const [k, ls] of lotsBy) if (!p.has(k)) add(k, undefined, 'Missing link', `${ls.length} inspection lots reference a plan that does not exist in PLKO`, 3);
  for (const l of lots(c).filter(x => x._st.has(L.PREQ) && x._open)) out.push({ SEVERITY: 'High', KIND: 'Missing plan', PLAN: '(none)', DESCRIPTION: '', PLANT: plant(c, l.WERK), STATUS: '', USAGE: '', MATERIALS: l.MATNR, LOTS: 1, OPEN_LOTS: 1, FINDING: `Open lot ${unpad(l.PRUEFLOS)} waits for a plan/specification (PREQ)`, _s: 3 });
  const rows = sortDesc(out, r => r._s * 1000 + r.OPEN_LOTS * 10 + r.LOTS);
  const cat = [...countBy(rows, r => `${r.KIND}: ${String(r.FINDING).replace(/\d[\d.,]*/g, 'N').replace(/material \S+/, 'material \u2026').replace(/lot N/, 'lot \u2026').replace(/\s*\([^)]*\)\s*$/, '').trim()}`).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ FINDING: k, COUNT: n }));
  return {
    sections: [
      { title: 'Inspection plans that require immediate business or technical attention', columns: [['SEVERITY', 'Severity'], ['KIND', 'Kind'], ['PLAN', 'Plan'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['STATUS', 'Status'], ['USAGE', 'Usage'], ['MATERIALS', 'Materials'], ['LOTS', 'Lots'], ['OPEN_LOTS', 'Open lots'], ['FINDING', 'Finding']], rows: rows.map(clean), stats: [{ label: 'Inspection plans (PLKO type Q)', value: fmt(p.size) }, { label: 'Plan characteristics (PLMK)', value: fmt(pm.length) }, { label: 'Material assignments (MAPL)', value: fmt(ml.length) }, { label: 'Findings', value: fmt(rows.length) }], note: `Every inspection plan (task list type Q, latest change counter) in live PLKO with PLMK, MAPL, MARA, QALS/JEST; status texts T412T, usage T411T. ECC date ${fd(today)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Count']], rows: cat, note: 'Live PLKO/PLMK/MAPL/QALS.' }
    ],
    facts: { plans: p.size, findings: rows.length, by_type: cat, top: rows.slice(0, 15).map(clean) }
  };
}

const qinfRow = (c: Ctx, q: Row) => ({ MATERIAL: q.MATNR, DESCRIPTION: desc(c, q.MATNR), VENDOR: vendor(c, q.LIEFERANT), PLANT: plant(c, q.WERK), COMPANY: ccOfPlant(c, q.WERK), RELEASE_UNTIL: fd(q.FREI_DAT), RELEASE_QTY: q.FREI_MGKZ ? `${q3(n0(q.FREI_MNG))} (ordered ${q3(n0(q.BEST_MG))})` : '', BLOCK: q.SPERRFKT ? `${lab(qinfBlockT(c), q.SPERRFKT)}${q.SPERRGRUND ? `: ${q.SPERRGRUND}` : ''}` : '', QM_SYSTEM: q.QSSYSFAM ? `${q.QSSYSFAM} valid to ${fd(q.QSSYSDAT)}` : '', INSPECTION: q.NOINSP ? 'inspection inactive' : '', DELETION: q.LOEKZ ? 'flagged' : '', CREATED: `${fd(q.ERSTELLDAT)} ${q.ERSTELLER}`.trim(), CHANGED: `${fd(q.AENDERDAT)} ${q.AENDERER}`.trim(), SOURCE: `QINF ${q.MATNR}/${unpad(q.LIEFERANT)}/${q.WERK}/${q.ZAEHL}` });
const QINF_COLS: [string, string][] = [['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['VENDOR', 'Vendor'], ['PLANT', 'Plant'], ['COMPANY', 'Company code'], ['RELEASE_UNTIL', 'Release valid until'], ['RELEASE_QTY', 'Release quantity'], ['BLOCK', 'Block'], ['QM_SYSTEM', 'Vendor QM system'], ['INSPECTION', 'Inspection'], ['DELETION', 'Deletion'], ['CREATED', 'Created'], ['CHANGED', 'Changed'], ['SOURCE', 'Source record']];
function qinfWindow(c: Ctx) {
  const ch = qinfChanges(c); const all = qinfs(c);
  // CDHDR object key of class QINF = material (18 chars) + info record counter
  const byKey = new Map<string, Row[]>(); for (const x of ch) { const k = x.OBJECTID.trim().replace(/\s+/g, ' '); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k)!.push(x); }
  const act = all.map(q => { const docs = byKey.get(`${q.MATNR.trim()} ${q.ZAEHL}`) || []; return { q, docs, last: [q.AENDERDAT, q.ERSTELLDAT, ...docs.map(x => x.UDATE)].filter(valid).sort().reverse()[0] || '' }; });
  return { act, w: windowOrLatest(act, a => a.last, addDays(c.now.date, -89), c.now.date, 'the last 90 days', 'quality info record activity') };
}
function qinfRecurring(c: Ctx): Built {
  const { w } = qinfWindow(c); const today = c.now.date; const sel = w.rows;
  vendors(c, sel.map(a => a.q.LIEFERANT)); matTexts(c, sel.map(a => a.q.MATNR));
  const u = udOf(c);
  const rejected = (q: Row) => lots(c).filter(l => l.MATNR === q.MATNR && l.LIFNR === q.LIEFERANT && u.get(l.PRUEFLOS)?.VBEWERTUNG === 'R').length;
  const problems = [
    { PROBLEM: 'Blocked info records (SPERRFKT)', COUNT: sel.filter(a => a.q.SPERRFKT).length, DETAIL: [...countBy(sel.filter(a => a.q.SPERRFKT), a => lab(qinfBlockT(c), a.q.SPERRFKT)).entries()].map(([k, n]) => `${n} \u00d7 ${k}`).join('; ') },
    { PROBLEM: 'Release date expired (FREI_DAT before ECC date)', COUNT: sel.filter(a => valid(a.q.FREI_DAT) && a.q.FREI_DAT < today).length, DETAIL: 'deliveries no longer released' },
    { PROBLEM: 'Vendor QM system certificate expired (QSSYSDAT)', COUNT: sel.filter(a => a.q.QSSYSFAM && valid(a.q.QSSYSDAT) && a.q.QSSYSDAT < today).length, DETAIL: '' },
    { PROBLEM: 'Release quantity exceeded (BEST_MG > FREI_MNG)', COUNT: sel.filter(a => a.q.FREI_MGKZ && n0(a.q.BEST_MG) > n0(a.q.FREI_MNG)).length, DETAIL: '' },
    { PROBLEM: 'Flagged for deletion', COUNT: sel.filter(a => a.q.LOEKZ).length, DETAIL: '' },
    { PROBLEM: 'Changed repeatedly (\u2265 2 change documents)', COUNT: sel.filter(a => a.docs.length >= 2).length, DETAIL: 'CDHDR object class QINF' },
    { PROBLEM: 'Material/vendor with rejected inspection lots', COUNT: sel.filter(a => rejected(a.q) > 0).length, DETAIL: 'QAVE valuation R' }
  ];
  const rows = sel.map(a => ({ ...qinfRow(c, a.q), CHANGE_DOCS: a.docs.length, REJECTED_LOTS: rejected(a.q), LAST_ACTIVITY: fd(a.last) }));
  const pat = [...countBy(sel, a => vendor(c, a.q.LIEFERANT)).entries()].filter(([, n]) => n >= 2).map(([k, n]) => ({ PATTERN: 'Vendor', VALUE: k, OCCURRENCES: n })).concat([...countBy(sel.flatMap(a => a.docs), d => d.USERNAME).entries()].filter(([, n]) => n >= 2).map(([k, n]) => ({ PATTERN: 'Changed by user', VALUE: k, OCCURRENCES: n })));
  return {
    sections: [
      { title: `Quality info record problems \u2014 ${w.label}`, columns: [['PROBLEM', 'Problem'], ['COUNT', 'Records'], ['DETAIL', 'Detail']], rows: problems, stats: [{ label: 'Info records in scope', value: fmt(sel.length) }, { label: 'Info records (all)', value: fmt(qinfs(c).length) }, { label: 'Change documents (all)', value: fmt(qinfChanges(c).length) }], note: `Live QINF with CDHDR (object class QINF), QALS/QAVE, LFA1; block texts DD07T. Activity date = latest of creation, change and change-document date. ECC date ${fd(today)}.` },
      { title: 'Recurring patterns (2 or more)', columns: [['PATTERN', 'Pattern'], ['VALUE', 'Value'], ['OCCURRENCES', 'Occurrences']], rows: pat, note: 'Live QINF/CDHDR.' },
      { title: 'Info records in scope', columns: [...QINF_COLS, ['CHANGE_DOCS', 'Change documents'], ['REJECTED_LOTS', 'Rejected lots'], ['LAST_ACTIVITY', 'Last activity']], rows, note: 'Live QINF.', pageSize: 25 }
    ],
    facts: { scope: w.label, records: sel.length, problems, recurring: pat.slice(0, 10) }
  };
}
function qinfEvidence(c: Ctx): Built {
  const { act } = qinfWindow(c); const sel = sortDesc(act, a => n0(a.last));
  const w = { label: `all ${fmt(sel.length)} quality info records, latest activity first` };
  vendors(c, sel.map(a => a.q.LIEFERANT)); matTexts(c, sel.map(a => a.q.MATNR));
  const rows = sel.map(a => qinfRow(c, a.q));
  const docs = sel.flatMap(a => a.docs.map(d => ({ RECORD: `${a.q.MATNR}/${unpad(a.q.LIEFERANT)}/${a.q.WERK}`, CHANGE_NO: d.CHANGENR, DATE: `${fd(d.UDATE)} ${ft(d.UTIME)}`, USER: d.USERNAME, TCODE: d.TCODE, KIND: d.CHANGE_IND === 'I' ? 'Created' : d.CHANGE_IND === 'U' ? 'Changed' : d.CHANGE_IND, SOURCE: `CDHDR QINF ${d.OBJECTID.trim()}` })));
  return {
    sections: [
      { title: `Quality info records \u2014 document keys, statuses, dates, organizational fields and source evidence (${w.label})`, columns: QINF_COLS, rows, stats: [{ label: 'Info records', value: fmt(rows.length) }, { label: 'Change documents', value: fmt(docs.length) }], note: `Live QINF (key material/vendor/plant/counter), plant \u2192 company code via T001W/T001K, vendors LFA1. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Change documents (CDHDR object class QINF)', columns: [['RECORD', 'Info record'], ['CHANGE_NO', 'Change number'], ['DATE', 'Date/time'], ['USER', 'User'], ['TCODE', 'Transaction'], ['KIND', 'Change'], ['SOURCE', 'Source']], rows: docs, note: 'Live CDHDR.', pageSize: 25 }
    ],
    facts: { scope: w.label, records: rows.slice(0, 20), change_documents: docs.slice(0, 20) }
  };
}

function holdFilter(c: Ctx, errorMode: boolean): Built {
  if (errorMode) c.soft = true;
  const f = parseFilters(c); const all = holdData(c);
  const sel = all.filter(r => (!f.range || (r._d >= f.range.from && r._d <= f.range.to)) && (!f.year || String(r._d).startsWith(f.year)) && (!f.werks || r.PLANT === f.werks) && (!f.bukrs || ccOfPlant(c, r.PLANT) === f.bukrs) && (!f.matnr || r.MATERIAL === f.matnr) && (!f.charg || r.BATCH === f.charg));
  matTexts(c, sel.map(r => r.MATERIAL));
  const rows = sortDesc(sel, r => n0(r._d)).map(r => ({ ...clean(r), DESCRIPTION: desc(c, r.MATERIAL), PLANT: plant(c, r.PLANT), COMPANY: ccOfPlant(c, r.PLANT) }));
  const filters = [f.range ? `date ${fd(f.range.from)}\u2013${fd(f.range.to)}` : f.year ? `year ${f.year}` : '', f.werks ? `plant ${f.werks}` : '', f.bukrs ? `company code ${f.bukrs}` : '', f.matnr ? `material ${f.matnr}` : '', f.charg ? `batch ${f.charg}` : ''].filter(Boolean).join(', ') || 'no filter given \u2014 all stock on quality hold';
  const bySrc = [...countBy(sel, r => r.SOURCE).entries()].map(([k, n]) => ({ SOURCE: k, RECORDS: n }));
  const sections: Section[] = [];
  if (errorMode) sections.push({ title: 'Retrieval status of every ECC source used for batches on quality hold', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Each read executed just now (read-only). An ERROR row quotes the exact SAP exception and text; no data is filled in for a failed source.' });
  sections.push(
    { title: `Batches and stock on quality hold \u2014 ${filters}`, columns: [['SOURCE', 'Hold type'], ['MATERIAL', 'Material'], ['DESCRIPTION', 'Description'], ['PLANT', 'Plant'], ['COMPANY', 'Company code'], ['SLOC', 'Storage location'], ['BATCH', 'Batch'], ['QUANTITY', 'Quantity'], ['SINCE', 'Since'], ['REFERENCE', 'Reference'], ['STATUS', 'Status']], rows, stats: [{ label: 'Matching records', value: fmt(sel.length) }, { label: 'All records on hold', value: fmt(all.length) }, { label: 'Filters', value: filters }], note: `Rule: ${HOLD_RULE}. Supported filters: date range (YYYY-MM-DD to YYYY-MM-DD) or year on the hold date, plant, company code, material, batch. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
    { title: 'By hold type', columns: [['SOURCE', 'Hold type'], ['RECORDS', 'Records']], rows: bySrc, note: 'Live QALS/MCHB/MCH1/MCHA/MARD.' }
  );
  if (!errorMode) sections.push({ title: 'ECC sources read', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Read-only.' });
  return { sections, facts: { filters, retrieval: c.reads, matching: sel.length, all: all.length, by_source: bySrc, top: rows.slice(0, 12) }, style: (errorMode ? 'retrieval' : 'facts') as any };
}

function capaData(c: Ctx) {
  return cached(c, 'capa', () => {
    const today = c.now.date; const sc = new Map(notifScore(c).map(r => [r.NOTIFICATION, r]));
    const rows = tasks(c).filter(t => !t.KZLOESCH).map(t => {
      const n = notifByNo(c).get(t.QMNUM)!; const s = sc.get(unpad(t.QMNUM));
      const late = t._open && valid(t.PETER) && t.PETER < today ? days(t.PETER, today) : 0;
      const age = t._open && valid(t.ERDAT) ? days(t.ERDAT, today) : 0;
      return { TASK: `${unpad(t.QMNUM)}/${unpad(t.MANUM)}`, ACTION: code(c, t.MNKAT || '2', t.MNGRP, t.MNCOD), TEXT: t.MATXT, STATUS: t._status, OPEN: t._open ? 'open' : 'completed', PLANNED_END: fd(t.PETER), DAYS_LATE: late || '', COMPLETED: valid(t.ERLDAT) ? `${fd(t.ERLDAT)} ${t.ERLNAM}`.trim() : '', RESPONSIBLE: t.PARNR ? `${t.PARVW} ${unpad(t.PARNR)}` : '', NOTIFICATION: `${unpad(n.QMNUM)} ${n.QMTXT}`, MATERIAL: n.MATNR, PLANT: n.MAWERK, NOTIF_COSTS: s?.COSTS || '', NOTIF_SCORE: s?.SCORE || 0, _late: late, _age: age, _open: t._open, _ns: s?.SCORE || 0, _cost: s?._cost || 0, _cur: n.WAERS };
    });
    const ml = Math.max(1, ...rows.map(r => r._late)), ma = Math.max(1, ...rows.map(r => r._age)), mn = Math.max(1, ...rows.map(r => r._ns));
    for (const r of rows as any[]) { r.RISK_SCORE = Math.round((r._open ? 30 : 0) + 25 * r._late / ml + 15 * r._age / ma + 30 * r._ns / mn); r.RISK = r.RISK_SCORE >= 60 ? 'High' : r.RISK_SCORE >= 35 ? 'Medium' : 'Low'; }
    return sortDesc(rows as any[], r => r.RISK_SCORE);
  });
}
const CAPA_RULE = 'corrective actions = tasks (QMSM) of quality notifications, not deleted; open = not completed/successful (TSCO/TSSC); risk score (stated rule): 30 if open + 25 \u00d7 days past planned end/latest + 15 \u00d7 days open/longest + 30 \u00d7 notification impact score/highest (costs, complaint quantity, age, defects, priority); High \u2265 60, Medium \u2265 35';
function capaRisk(c: Ctx, recommend: boolean): Built {
  const rows = capaData(c); matTexts(c, rows.map(r => r.MATERIAL));
  return {
    sections: [
      { title: 'Corrective actions ranked by operational and financial risk', columns: [['RISK', 'Risk'], ['RISK_SCORE', 'Score'], ['TASK', 'Task'], ['ACTION', 'Action code'], ['TEXT', 'Text'], ['STATUS', 'Status'], ['OPEN', 'Open'], ['PLANNED_END', 'Planned end'], ['DAYS_LATE', 'Days late'], ['COMPLETED', 'Completed'], ['RESPONSIBLE', 'Responsible'], ['NOTIFICATION', 'Notification'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['NOTIF_COSTS', 'Notification costs']], rows: rows.map(clean), stats: [{ label: 'Corrective actions', value: fmt(rows.length) }, { label: 'Open', value: fmt(rows.filter(r => r._open).length) }, { label: 'Open and late', value: fmt(rows.filter(r => r._late).length) }, { label: 'High risk', value: fmt(rows.filter(r => r.RISK === 'High').length) }], note: `Rule: ${CAPA_RULE}. Live QMSM/QMEL/JEST, QPCT texts. ECC date ${fd(c.now.date)}.`, pageSize: 25 }
    ],
    facts: { actions: rows.length, open: rows.filter(r => r._open).length, late: rows.filter(r => r._late).length, top: rows.slice(0, 15).map(clean) },
    style: recommend ? 'recommend' : 'facts'
  };
}

function lotExplain(c: Ctx): Built {
  const u = udOf(c); const today = c.now.date;
  const sev = (l: Lot) => (l._open ? 10 : 0) + (valid(l.PAENDTERM) && l.PAENDTERM < today && l._open ? 4 : 0) + (l._st.has(L.PREQ) || l._st.has(L.CHCR) ? 3 : 0) + (u.get(l.PRUEFLOS)?.VBEWERTUNG === 'R' ? 3 : 0) + (n0(l.LMENGEZUB) > 0 ? 2 : 0) + n0(l.ENSTEHDAT) / 1e9;
  const { l, reason: r0 } = selectLot(c, sev);
  const reason = r0 || 'no lot was named, so the open lot with the most severe findings (overdue, plan/characteristics missing, rejected, stock not posted) was selected';
  if (!l) return { sections: [{ title: 'No inspection lot found', columns: [['INFO', 'Info']], rows: [{ INFO: reason }], note: 'Live QALS.' }], facts: { reason } };
  matTexts(c, [l.MATNR]);
  const cs = chars(c).filter(m => m.PRUEFLOS === l.PRUEFLOS); const rs = cs.map(m => resultOf(c).get(ckey(m)));
  const d = u.get(l.PRUEFLOS); const ns = notifs(c).filter(n => n.PRUEFLOS === l.PRUEFLOS); const plan = l.PLNNR ? plans(c).get(`${l.PLNNR}|${l.PLNAL}`) : undefined;
  const q = qinfs(c).find(x => x.MATNR === l.MATNR && x.LIEFERANT === l.LIFNR && x.WERK === l.WERK);
  const ev: { FINDING: string; EVIDENCE: string }[] = [{ FINDING: 'Current status', EVIDENCE: `${l._phase}: ${l._status}` }];
  if (l._open && valid(l.PAENDTERM) && l.PAENDTERM < today) ev.push({ FINDING: 'Delayed', EVIDENCE: `planned inspection end ${fd(l.PAENDTERM)} passed ${fmt(days(l.PAENDTERM, today))} days ago without usage decision` });
  if (l._st.has(L.PREQ)) ev.push({ FINDING: 'Blocked: plan missing', EVIDENCE: 'status PREQ \u2014 an inspection plan or specification must be assigned before results can be recorded' });
  if (l._st.has(L.CHCR)) ev.push({ FINDING: 'Blocked: characteristics missing', EVIDENCE: 'status CHCR \u2014 inspection characteristics must be created' });
  if (l.PLNNR && !plan) ev.push({ FINDING: 'Plan not found', EVIDENCE: `lot references plan Q ${unpad(l.PLNNR)}/${l.PLNAL}, which is not in PLKO` });
  if (plan && (plan.LOEKZ || plan.DELKZ)) ev.push({ FINDING: 'Plan flagged for deletion', EVIDENCE: `Q ${unpad(l.PLNNR)}/${l.PLNAL}` });
  const missing = cs.filter((m, i) => !rs[i]);
  if (cs.length) ev.push({ FINDING: missing.length ? 'Incomplete: characteristics without results' : 'Characteristics', EVIDENCE: missing.length ? `${missing.length} of ${cs.length} characteristics without result: ${missing.slice(0, 6).map(m => `${m.MERKNR} ${m.KURZTEXT}`).join('; ')}` : `all ${cs.length} characteristics have results` });
  const rej = rs.filter(r => r?.MBEWERTG === 'R');
  if (rej.length) ev.push({ FINDING: 'Failed characteristics', EVIDENCE: rej.slice(0, 6).map(r => { const x = resultRow(c, r!); return `${x.CHARACTERISTIC}: ${x.RESULT}${x.TOLERANCE ? ` (tolerance ${x.TOLERANCE})` : ''}`; }).join('; ') });
  ev.push({ FINDING: d ? (d.VBEWERTUNG === 'R' ? 'Failed: usage decision rejected' : 'Usage decision') : 'No usage decision', EVIDENCE: d ? `${udText(c, d)} on ${fd(d.VDATUM)} by ${d.VNAME}, quality score ${d.QKENNZAHL}` : 'the lot is still open in quality inspection' });
  if (n0(l.LMENGEZUB) > 0) ev.push({ FINDING: 'Incomplete: stock not posted', EVIDENCE: `${q3(n0(l.LMENGEZUB))} ${l.MENGENEINH} still in quality-inspection stock (QALS-LMENGEZUB)` });
  if (q?.SPERRFKT) ev.push({ FINDING: 'Blocked: quality info record', EVIDENCE: `${lab(qinfBlockT(c), q.SPERRFKT)}${q.SPERRGRUND ? ` \u2014 ${q.SPERRGRUND}` : ''}` });
  for (const n of ns) ev.push({ FINDING: 'Quality notification', EVIDENCE: `${unpad(n.QMNUM)} ${n.QMTXT}: ${n._status}; ${tasks(c).filter(t => t.QMNUM === n.QMNUM && t._open).length} open tasks` });
  return {
    sections: [
      { title: `Why inspection lot ${unpad(l.PRUEFLOS)} (${l.MATNR} ${desc(c, l.MATNR)}) is delayed, blocked, failed or incomplete`, columns: [['FINDING', 'Finding'], ['EVIDENCE', 'Live ECC evidence']], rows: ev, stats: [{ label: 'Selection', value: reason }, { label: 'Inspection type', value: lotType(c, l.ART) }, { label: 'Plant', value: plant(c, l.WERK) }], note: `Live QALS/JEST (TJ02T), PLKO, QAMV/QAMR, QAVE (QPCT), QINF, QMEL/QMSM. ECC date ${fd(today)}.` },
      { title: 'Lot', columns: LOT_COLS, rows: [lotRow(c, l)], note: 'Live QALS.' },
      { title: 'Characteristics and results', columns: RESULT_COLS, rows: cs.map((m, i) => rs[i] ? resultRow(c, rs[i]!) : { LOT: unpad(m.PRUEFLOS), OPERATION: unpad(m.VORGLFNR), CHARACTERISTIC: `${m.MERKNR} ${m.KURZTEXT}`, MATERIAL: l.MATNR, PLANT: l.WERK, RESULT: '(no result)', TOLERANCE: '', VALUATION: '', DEFECTS: '', STATUS: lab(satzT(c), m.SATZSTATUS), INSPECTOR: '', CREATED: '', CHANGED: '' }), note: 'Live QAMV/QAMR.', pageSize: 25 }
    ],
    facts: { selection: reason, lot: lotRow(c, l), findings: ev },
    style: 'explain'
  };
}

function resultsPlanLinks(c: Ctx): Built {
  const p = plans(c); const res = results(c); const cs = chars(c);
  const planCount = planCharsPerAlt(c); const lotChars = countBy(cs, m => m.PRUEFLOS); const lotRes = countBy(res, r => r.PRUEFLOS);
  const out: Record<string, any>[] = [];
  for (const l of lots(c).filter(x => lotRes.get(x.PRUEFLOS) || lotChars.get(x.PRUEFLOS))) {
    const base = { LOT: unpad(l.PRUEFLOS), TYPE: lotType(c, l.ART), MATERIAL: l.MATNR, PLANT: l.WERK, PLAN: l.PLNNR ? `${l.PLNTY} ${unpad(l.PLNNR)}/${l.PLNAL}` : '', RESULTS: lotRes.get(l.PRUEFLOS) || 0, LOT_CHARS: lotChars.get(l.PRUEFLOS) || 0 };
    if (!l.PLNNR) { out.push({ ...base, RELATION: 'Missing link', PLAN_CHARS: '', DETAIL: 'Results recorded without an inspection plan (no task list on the lot)' }); continue; }
    if (l.PLNTY !== 'Q') { out.push({ ...base, RELATION: 'Information', PLAN_CHARS: '', DETAIL: `Lot specification from task list type ${l.PLNTY}, not an inspection plan` }); continue; }
    const h = p.get(`${l.PLNNR}|${l.PLNAL}`); const n = planCount.get(`${l.PLNNR}|${l.PLNAL}`) || 0;
    if (!h) out.push({ ...base, RELATION: 'Missing link', PLAN_CHARS: '', DETAIL: 'Referenced inspection plan does not exist in PLKO' });
    else {
      if (h.LOEKZ || h.DELKZ) out.push({ ...base, RELATION: 'Mismatch', PLAN_CHARS: n, DETAIL: 'Inspection plan flagged for deletion' });
      if (n && base.LOT_CHARS && n !== base.LOT_CHARS) out.push({ ...base, RELATION: 'Mismatch', PLAN_CHARS: n, DETAIL: `Plan alternative has ${n} characteristics, lot has ${base.LOT_CHARS}` });
      if (!n) out.push({ ...base, RELATION: 'Missing link', PLAN_CHARS: 0, DETAIL: 'Inspection plan has no characteristics (PLMK)' });
      if (valid(h.DATUV) && valid(l.ENSTEHDAT) && h.DATUV > l.ENSTEHDAT) out.push({ ...base, RELATION: 'Mismatch', PLAN_CHARS: n, DETAIL: `Plan valid from ${fd(h.DATUV)} but lot created ${fd(l.ENSTEHDAT)}` });
    }
    const noMaster = cs.filter(m => m.PRUEFLOS === l.PRUEFLOS && !m.VERWMERKM).length;
    if (noMaster) out.push({ ...base, RELATION: 'Information', PLAN_CHARS: n || '', DETAIL: `${noMaster} lot characteristics not linked to a master inspection characteristic` });
  }
  matTexts(c, out.map(r => r.MATERIAL));
  const cat = [...countBy(out, r => `${r.RELATION}: ${String(r.DETAIL).replace(/\d[\d.,-]*/g, 'N').replace(/type \S+/, 'type \u2026')}`).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ FINDING: k, COUNT: n }));
  return {
    sections: [
      { title: 'Inspection results \u2194 inspection plans: relationships, mismatches and missing links', columns: [['RELATION', 'Relation'], ['LOT', 'Inspection lot'], ['TYPE', 'Inspection type'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['PLAN', 'Task list on lot'], ['RESULTS', 'Results'], ['LOT_CHARS', 'Lot characteristics'], ['PLAN_CHARS', 'Plan characteristics'], ['DETAIL', 'Detail']], rows: out, stats: [{ label: 'Lots with characteristics/results', value: fmt(lots(c).filter(x => lotRes.get(x.PRUEFLOS) || lotChars.get(x.PRUEFLOS)).length) }, { label: 'Inspection plans', value: fmt(p.size) }, { label: 'Findings', value: fmt(out.length) }], note: `Live QALS (task list on the lot PLNTY/PLNNR/PLNAL), QAMV/QAMR, PLKO/PLMK (type Q, latest change counter). ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Count']], rows: cat, note: 'Live QALS/QAMV/QAMR/PLKO/PLMK.' }
    ],
    facts: { findings: out.length, by_type: cat, examples: out.slice(0, 15) }
  };
}

function udCount(c: Ctx): Built {
  const all = uds(c); const counts = rowCounts(['QAVE', 'QALS']); const f = parseFilters(c);
  const match = all.filter(u => (!f.werks || u.VWERKS === f.werks) && (!f.year || u.VDATUM.startsWith(f.year)));
  const by = (name: string, key: (u: Row) => string) => [...countBy(match, key).entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, n]) => ({ BREAKDOWN: name, VALUE: k, DECISIONS: n }));
  const filters = [f.werks ? `plant ${f.werks}` : '', f.year ? `decided in ${f.year}` : ''].filter(Boolean).join(', ') || 'all usage decisions';
  const first = sortDesc(match, u => n0(u.VDATUM)).slice(0, 100).map(u => { const l = lotsByNo(c).get(u.PRUEFLOS); return { LOT: unpad(u.PRUEFLOS), DECISION: udText(c, u), DATE: fd(u.VDATUM), USER: u.VNAME, QUALITY_SCORE: u.QKENNZAHL, PLANT: plant(c, u.VWERKS), MATERIAL: l?.MATNR || '', TYPE: l ? lotType(c, l.ART) : '', CHANGED: valid(u.VAEDATUM) ? `${fd(u.VAEDATUM)} ${u.VAENAME}` : '' }; });
  return {
    sections: [
      { title: `Complete count of matching usage decisions \u2014 ${filters}`, columns: [['BREAKDOWN', 'Breakdown'], ['VALUE', 'Value'], ['DECISIONS', 'Usage decisions']], rows: [...by('Valuation', u => valT(u.VBEWERTUNG)), ...by('Decision code', u => code(c, u.VKATART || '3', u.VCODEGRP, u.VCODE)), ...by('Plant', u => plant(c, u.VWERKS)), ...by('Year', u => u.VDATUM.slice(0, 4))], stats: [{ label: 'Matching usage decisions', value: fmt(match.length) }, { label: 'QAVE rows read / table total', value: `${fmt(all.length)} / ${fmt(counts.get('QAVE') || 0)}` }, { label: 'Inspection lots (QALS total)', value: fmt(counts.get('QALS') || 0) }, { label: 'Rows listed below', value: `${fmt(first.length)} of ${fmt(match.length)}` }], note: `The count runs over every QAVE row read from ECC (cross-checked with the table total from EM_GET_NUMBER_OF_ENTRIES); only the list below is limited to the first 100. Code texts QPCT. ECC date ${fd(c.now.date)}.` },
      { title: `First 100 of ${fmt(match.length)} matching usage decisions (newest first)`, columns: [['LOT', 'Inspection lot'], ['DECISION', 'Usage decision'], ['DATE', 'Date'], ['USER', 'User'], ['QUALITY_SCORE', 'Quality score'], ['PLANT', 'Plant'], ['MATERIAL', 'Material'], ['TYPE', 'Inspection type'], ['CHANGED', 'Changed']], rows: first, note: 'Live QAVE/QALS.', pageSize: 25 }
    ],
    facts: { filters, matching: match.length, rows_read: all.length, table_total: counts.get('QAVE') || 0, by_valuation: by('Valuation', u => valT(u.VBEWERTUNG)) }
  };
}

function defectTrend(c: Ctx): Built {
  const df = defects(c).filter(d => valid(d.ERDAT) && !d.KZLOESCH);
  const months = (from: string) => { const out: string[] = []; let m = from; for (let k = 0; k < 12; k++) { out.push(m.slice(0, 6)); m = monthStart(addDays(m, 32)); } return out; };
  let win = months(monthStart(addDays(monthStart(c.now.date), -330))); let label = `last 12 months (${ym(win[0] + '01')} to ${ym(win[11] + '01')})`;
  if (!df.some(d => win.includes(d.ERDAT.slice(0, 6)))) { const latest = maxDate(df.filter(d => d.ERDAT <= c.now.date), 'ERDAT'); win = months(monthStart(addDays(monthStart(latest), -330))); label = `no defects recorded in the last 12 months; the latest 12 months with defects (${ym(win[0] + '01')} to ${ym(win[11] + '01')})`; }
  const inWin = df.filter(d => win.includes(d.ERDAT.slice(0, 6)));
  const series = win.map(m => { const x = inWin.filter(d => d.ERDAT.startsWith(m)); return { MONTH: ym(m + '01'), DEFECT_ITEMS: x.length, DEFECTS: x.reduce((a, d) => a + (n0(d.ANZFEHLER) || 1), 0), NOTIFICATIONS: new Set(x.map(d => d.QMNUM)).size }; });
  const avg = series.reduce((a, s) => a + s.DEFECT_ITEMS, 0) / 12;
  const flags = series.flatMap((s, i) => [...(avg >= 1 && s.DEFECT_ITEMS >= 2 * avg && s.DEFECT_ITEMS >= 5 ? [{ MONTH: s.MONTH, DEFECT_ITEMS: s.DEFECT_ITEMS, AVERAGE: Math.round(avg * 10) / 10, SIGNAL: `Spike (${Math.round(s.DEFECT_ITEMS / avg * 10) / 10}\u00d7 average)` }] : []), ...(i > 0 && series[i - 1].DEFECT_ITEMS >= 10 && s.DEFECT_ITEMS <= series[i - 1].DEFECT_ITEMS * 0.3 ? [{ MONTH: s.MONTH, DEFECT_ITEMS: s.DEFECT_ITEMS, AVERAGE: Math.round(avg * 10) / 10, SIGNAL: `Decline (\u2212${Math.round((1 - s.DEFECT_ITEMS / series[i - 1].DEFECT_ITEMS) * 100)}% vs ${series[i - 1].DEFECT_ITEMS})` }] : [])]);
  const byType = [...countBy(inWin, d => code(c, d.FEKAT || '9', d.FEGRP, d.FECOD) || '(no code)').entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => ({ DEFECT: k, ITEMS: n }));
  return {
    sections: [
      { title: `Defect trend \u2014 ${label}`, columns: [['MONTH', 'Month'], ['DEFECT_ITEMS', 'Defect items'], ['DEFECTS', 'Number of defects'], ['NOTIFICATIONS', 'Notifications']], rows: series, stats: [{ label: 'Defect items in window', value: fmt(inWin.length) }, { label: 'Defect items (all, QM notifications)', value: fmt(df.length) }, { label: 'Signals', value: fmt(flags.length) }], note: `Complete live QMFE of QM notifications (creation date ERDAT, deleted items excluded). Spike = month \u2265 2\u00d7 the 12-month average (and \u2265 5); decline = month \u2264 30% of the previous month (previous \u2265 10). ECC date ${fd(c.now.date)}.` },
      { title: 'Significant spikes and declines', columns: [['MONTH', 'Month'], ['DEFECT_ITEMS', 'Defect items'], ['AVERAGE', '12-month average'], ['SIGNAL', 'Signal']], rows: flags, note: 'Rules stated above.' },
      { title: 'Defect types in the window', columns: [['DEFECT', 'Defect type'], ['ITEMS', 'Items']], rows: byType, note: 'QPCT texts.' }
    ],
    facts: { window: label, monthly: series, signals: flags, defect_types: byType.slice(0, 8) },
    dashboard: { type: 'live_kpi_dashboard', toolName: 'eccQmLive', agentName: AGENT, data: { title: `Defect trend \u2014 ${c.sys}`, subtitle: label, tiles: [{ label: 'Defect items', value: fmt(inWin.length) }, { label: 'Signals', value: fmt(flags.length) }], trend: { title: 'Defect items per month', amountLabel: 'Defect items', points: series.map(s => ({ period: s.MONTH, amount: s.DEFECT_ITEMS, count: s.DEFECT_ITEMS })) }, top: { title: 'Top defect types', valueLabel: 'Items', items: byType.slice(0, 10).map(x => ({ name: x.DEFECT, value: x.ITEMS })) }, insights: flags.slice(0, 5).map(f => `${f.MONTH}: ${f.SIGNAL}`), note: 'Live QMFE.', meta: { scope: 'SAP ECC Quality Management', totalRecords: inWin.length, recordLabel: 'defect items', filters: [label], sourceSystem: c.sys, dataTimestamp: new Date().toISOString() } } }
  };
}

function resultsQuality(c: Ctx): Built {
  const res = results(c); const sg = singles(c); const out: Record<string, any>[] = [];
  const add = (r: Row, f: string, kind: string) => out.push({ KIND: kind, ...resultRow(c, r), FINDINGS: f });
  const sigOf = new Map<string, string>(); for (const [k, g] of singlesOf(c)) { const v = g.map(s => s.MESSWERTNI === 'X' ? s.MESSWERT.trim() : `${s.GRUPPE1}/${s.CODE1}`).sort(); if (v.length >= 3) sigOf.set(k, v.join(',')); }
  const sigGroups = new Map<string, string[]>(); for (const [k, sig] of sigOf) { const [lot, , mk] = k.split('|'); const m = charOf(c).get(k); const g = `${lotsByNo(c).get(lot)?.MATNR || ''}|${m?.VERWMERKM || m?.KURZTEXT || mk}|${sig}`; if (!sigGroups.has(g)) sigGroups.set(g, []); sigGroups.get(g)!.push(k); }
  const dupOf = new Map<string, string[]>(); for (const ks of sigGroups.values()) if (new Set(ks.map(k => k.split('|')[0])).size > 1) for (const k of ks) dupOf.set(k, ks.filter(x => x !== k).map(x => unpad(x.split('|')[0])));
  for (const r of res) {
    const m = charOf(c).get(ckey(r)); const l = lotsByNo(c).get(r.PRUEFLOS); const d = udOf(c).get(r.PRUEFLOS);
    if (dupOf.has(ckey(r))) add(r, `Possible duplicate: identical set of ${(sigOf.get(ckey(r)) || '').split(',').length} single values as the same characteristic of the same material in lot(s) ${dupOf.get(ckey(r))!.slice(0, 5).join(', ')} (QASE)`, 'Duplicate');
    if (!m) add(r, 'Result without lot characteristic (QAMV)', 'Data quality');
    if (!l) add(r, 'Result for a lot that does not exist (QALS)', 'Data quality');
    if (valid(r.PRUEFDATUB) && valid(r.PRUEFDATUV) && r.PRUEFDATUB < r.PRUEFDATUV) add(r, `Inspection end ${fd(r.PRUEFDATUB)} before start ${fd(r.PRUEFDATUV)}`, 'Anomaly');
    if (r.MITTELWNI === 'X' && r.MINWERTNI === 'X' && r.MAXWERTNI === 'X' && (fl(r.MITTELWERT) < fl(r.MINWERT) || fl(r.MITTELWERT) > fl(r.MAXWERT))) add(r, 'Mean value outside min/max of the same result', 'Anomaly');
    if (m && r.MITTELWNI === 'X' && ((m.PLAUSIUNNI === 'X' && fl(r.MITTELWERT) < fl(m.PLAUSIUNTE)) || (m.PLAUSIOBNI === 'X' && fl(r.MITTELWERT) > fl(m.PLAUSIOBEN)))) add(r, 'Value outside plausibility limits', 'Anomaly');
    if (m && r.MITTELWNI === 'X' && r.MBEWERTG === 'A' && ((m.TOLUNNI === 'X' && fl(r.MITTELWERT) < fl(m.TOLERANZUN)) || (m.TOLOBNI === 'X' && fl(r.MITTELWERT) > fl(m.TOLERANZOB)))) add(r, 'Out of tolerance but accepted', 'Anomaly');
    if (l && valid(r.ERSTELLDAT) && valid(l.ENSTEHDAT) && r.ERSTELLDAT < l.ENSTEHDAT) add(r, `Recorded ${fd(r.ERSTELLDAT)} before lot creation ${fd(l.ENSTEHDAT)}`, 'Anomaly');
    if (d && valid(r.ERSTELLDAT) && valid(d.VDATUM) && r.ERSTELLDAT > d.VDATUM) add(r, `Recorded ${fd(r.ERSTELLDAT)} after usage decision ${fd(d.VDATUM)}`, 'Anomaly');
    if (!r.PRUEFER && !r.ERSTELLER) add(r, 'No inspector and no creator', 'Data quality');
    if (r.MBEWERTG === 'F') add(r, 'Valuation F (error during valuation)', 'Data quality');
    if (n0(r.ISTSTPUMF) === 0 && r.SATZSTATUS >= '5') add(r, 'Closed result with inspected sample size 0', 'Data quality');
  }
  matTexts(c, out.map(r => r.MATERIAL));
  const cat = [...countBy(out, r => `${r.KIND}: ${String(r.FINDINGS).replace(/\d{4}-\d{2}-\d{2}/g, 'date').replace(/\(.*\)/, '').trim()}`).entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ FINDING: k, COUNT: n }));
  return {
    sections: [
      { title: 'Inspection results: potential duplicates, anomalies and data-quality issues (supporting ECC records)', columns: [['KIND', 'Kind'], ...RESULT_COLS, ['FINDINGS', 'Finding']], rows: out, stats: [{ label: 'Characteristic results checked (QAMR)', value: fmt(res.length) }, { label: 'Single results checked (QASE)', value: fmt(sg.length) }, { label: 'Findings', value: fmt(out.length) }], note: `Every result in live QAMR/QASE checked against QAMV (tolerance/plausibility), QALS (lot dates) and QAVE (usage decision date). Duplicate rule (stated): the same characteristic of the same material has an identical set of at least 3 single values in different lots (possible copied entry). ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Results']], rows: cat, note: 'Live QAMR/QASE/QAMV/QALS/QAVE.' }
    ],
    facts: { checked: res.length, findings: out.length, by_finding: cat, examples: out.slice(0, 12) }
  };
}

async function kpis(c: Ctx, report: boolean): Promise<Built> {
  const all = lots(c); const u = udOf(c); const ns = notifs(c); const p = plans(c); const capa = capaData(c); const today = c.now.date;
  const counts = rowCounts(['QALS', 'QAVE', 'QMEL', 'PLKO', 'QMSM', 'QAMR']);
  const decided = [...u.values()]; const rej = decided.filter(d => d.VBEWERTUNG === 'R');
  const lt = all.filter(l => u.get(l.PRUEFLOS) && valid(l.ENSTEHDAT) && valid(u.get(l.PRUEFLOS)!.VDATUM)).map(l => days(l.ENSTEHDAT, u.get(l.PRUEFLOS)!.VDATUM)).filter(d => d >= 0);
  const pa = plansAttention(c).facts as any; const nOpen = ns.filter(n => n._open);
  const k = [
    { AREA: 'Inspection lots', KPI: 'Lots / open (no usage decision)', VALUE: `${fmt(all.length)} / ${fmt(all.filter(l => l._open).length)}`, BASIS: `QALS (table total ${fmt(counts.get('QALS') || 0)}), JEST` },
    { AREA: 'Inspection lots', KPI: 'Open lots past planned end', VALUE: fmt(all.filter(l => l._open && valid(l.PAENDTERM) && l.PAENDTERM < today).length), BASIS: 'QALS-PAENDTERM vs ECC date' },
    { AREA: 'Inspection lots', KPI: 'Rejection rate (usage decisions)', VALUE: `${pct(rej.length, decided.length)} (${fmt(rej.length)} of ${fmt(decided.length)})`, BASIS: 'QAVE-VBEWERTUNG' },
    { AREA: 'Inspection lots', KPI: 'Average days lot creation \u2192 usage decision', VALUE: lt.length ? `${Math.round(lt.reduce((a, d) => a + d, 0) / lt.length * 10) / 10}` : 'n/a', BASIS: 'QALS-ENSTEHDAT \u2192 QAVE-VDATUM' },
    { AREA: 'Quality notifications', KPI: 'Notifications / open', VALUE: `${fmt(ns.length)} / ${fmt(nOpen.length)}`, BASIS: `QMEL types with QM category 02 (QMEL total ${fmt(counts.get('QMEL') || 0)} incl. PM/service)` },
    { AREA: 'Quality notifications', KPI: 'Defect items', VALUE: fmt(defects(c).filter(d => !d.KZLOESCH).length), BASIS: 'QMFE' },
    { AREA: 'Quality notifications', KPI: 'Estimated/claimed costs', VALUE: money(ns.map(n => ({ v: Math.max(n0(n.ESTIMATED_COSTS), n0(n.CLAIMED_COSTS)), cur: n.WAERS }))), BASIS: 'QMEL costs per currency' },
    { AREA: 'Inspection plans', KPI: 'Inspection plans / plan findings', VALUE: `${fmt(p.size)} / ${fmt(pa.findings || 0)}`, BASIS: 'PLKO type Q (latest counter), PLMK, MAPL' },
    { AREA: 'Inspection plans', KPI: 'Plan characteristics', VALUE: fmt(planChars(c).filter(x => !x.LOEKZ).length), BASIS: 'PLMK' },
    { AREA: 'Corrective actions', KPI: 'Corrective actions / open / late', VALUE: `${fmt(capa.length)} / ${fmt(capa.filter(r => r._open).length)} / ${fmt(capa.filter(r => r._late).length)}`, BASIS: `QMSM (table total ${fmt(counts.get('QMSM') || 0)} incl. non-QM)` },
    { AREA: 'Corrective actions', KPI: 'High-risk corrective actions', VALUE: fmt(capa.filter(r => r.RISK === 'High').length), BASIS: 'Rule-based risk' }
  ];
  const byYear = [...countBy(all, l => l.ENSTEHDAT.slice(0, 4)).entries()].filter(([y]) => /^\d{4}$/.test(y) && y !== '0000').sort();
  const sections: Section[] = [
    { title: 'Quality Management KPIs from all matching ECC records', columns: [['AREA', 'Area'], ['KPI', 'KPI'], ['VALUE', 'Value'], ['BASIS', 'Calculated from']], rows: k, note: `Every KPI is counted over the complete live dataset named in "Calculated from" (no sampling). Rules: ${LOT_RULE}; ${CAPA_RULE}. ECC date ${fd(today)}.` },
    { title: 'Inspection lots per year', columns: [['YEAR', 'Year'], ['LOTS', 'Lots']], rows: byYear.map(([y, n]) => ({ YEAR: y, LOTS: n })), note: 'Live QALS.' }
  ];
  const facts: Record<string, unknown> = { kpis: k, lots_per_year: byYear.slice(-10) };
  const exceptions: Record<string, string>[] = [];
  if (report) {
    c.upd(AGENT, 'Adding exceptions with drill-down references...');
    exceptions.push(
      ...udOpenData(c).slice(0, 8).map(r => ({ AREA: `Usage decision ${r.CATEGORY.toLowerCase()}`, EXCEPTION: `Lot ${r.LOT} ${r.MATERIAL}: ${r.FINDINGS}`, REFERENCE: `QA03 ${r.LOT}`, DATE: String(r.CREATED).split(' ')[0] })),
      ...notifScore(c).filter(r => r._open).slice(0, 6).map(r => ({ AREA: 'Open quality notification', EXCEPTION: `${r.NOTIFICATION} ${r.DESCRIPTION} (score ${r.SCORE})`, REFERENCE: `QM03 ${r.NOTIFICATION}`, DATE: String(r.CREATED).split(' ')[0] })),
      ...capa.filter(r => r._open).slice(0, 6).map(r => ({ AREA: 'Open corrective action', EXCEPTION: `Task ${r.TASK} ${r.TEXT || r.ACTION}${r.DAYS_LATE ? `, ${r.DAYS_LATE} days late` : ''}`, REFERENCE: `QM03 ${String(r.TASK).split('/')[0]}`, DATE: String(r.PLANNED_END) })),
      ...(pa.top || []).slice(0, 5).map((r: any) => ({ AREA: 'Inspection plan', EXCEPTION: `${r.PLAN}: ${r.FINDING}`, REFERENCE: `QP03 ${String(r.PLAN).replace(/^Q /, '').split('/')[0]}`, DATE: '' })),
      ...holdData(c).slice(0, 5).map(r => ({ AREA: 'Quality hold', EXCEPTION: `${r.SOURCE}: ${r.MATERIAL}${r.BATCH ? ` batch ${r.BATCH}` : ''} ${r.QUANTITY}`, REFERENCE: `MMBE ${r.MATERIAL}`, DATE: r.SINCE }))
    );
    sections.push({ title: 'Exceptions with drill-down references', columns: [['AREA', 'Area'], ['EXCEPTION', 'Exception'], ['REFERENCE', 'Drill-down (T-code object)'], ['DATE', 'Date']], rows: exceptions, note: 'Live QALS/QAVE/QMEL/QMSM/PLKO/MCHB.', pageSize: 25 });
    facts.exceptions = exceptions.slice(0, 30);
  }
  const dashboard = {
    type: 'live_kpi_dashboard', toolName: 'eccQmLive', agentName: AGENT,
    data: {
      title: report ? `Executive Quality Management Report \u2014 ${c.sys}` : `Quality Management KPIs \u2014 ${c.sys}`,
      subtitle: `Live ECC data, all records, ECC date ${fd(today)}`,
      tiles: k.slice(0, 8).map(x => ({ label: `${x.AREA}: ${x.KPI}`, value: x.VALUE })),
      trend: { title: 'Inspection lots per year', amountLabel: 'Lots', points: byYear.map(([y, n]) => ({ period: y, amount: n, count: n })) },
      top: { title: 'Lots by lifecycle', valueLabel: 'Lots', items: [...countBy(all, l => l._phase).entries()].map(([name, value]) => ({ name, value })) },
      insights: k.slice(0, 6).map(x => `${x.AREA} \u2014 ${x.KPI}: ${x.VALUE}`),
      note: 'All values counted from live ECC tables; nothing sampled or estimated.',
      meta: { scope: 'SAP ECC Quality Management', totalRecords: all.length, recordLabel: 'inspection lots', filters: ['All records'], dateRange: `${byYear[0]?.[0] || ''} \u2013 ${byYear[byYear.length - 1]?.[0] || ''}`, sourceSystem: c.sys, dataTimestamp: new Date().toISOString(), detailShown: report ? exceptions.length : k.length },
      exportTable: report ? { columns: [{ key: 'AREA', label: 'Area' }, { key: 'EXCEPTION', label: 'Exception' }, { key: 'REFERENCE', label: 'Drill-down' }, { key: 'DATE', label: 'Date' }], rows: exceptions, caption: 'Exceptions with drill-down references' } : { columns: [{ key: 'AREA', label: 'Area' }, { key: 'KPI', label: 'KPI' }, { key: 'VALUE', label: 'Value' }, { key: 'BASIS', label: 'Calculated from' }], rows: k, caption: 'QM KPIs' }
    }
  };
  return { sections, facts, dashboard, style: report ? 'report' : 'facts' };
}

function rca(c: Ctx): Built {
  const all = lots(c); const ud = udOpenData(c); const ns = notifs(c); const capa = capaData(c); const hold = holdData(c);
  const ch = charChecks(c, false); const pa = plansAttention(c).facts as any;
  const causes = [
    { AREA: 'Inspection lots without usage decision (open)', COUNT: all.filter(l => l._open).length, DETAIL: `${ud.filter(r => r.CATEGORY === 'Overdue').length} overdue` },
    { AREA: 'Usage decisions rejected', COUNT: [...udOf(c).values()].filter(d => d.VBEWERTUNG === 'R').length, DETAIL: '' },
    { AREA: 'Open quality notifications', COUNT: ns.filter(n => n._open).length, DETAIL: `${ns.length} in total` },
    { AREA: 'Open corrective actions', COUNT: capa.filter(r => r._open).length, DETAIL: `${capa.filter(r => r._late).length} past planned end` },
    { AREA: 'Inspection characteristic findings', COUNT: ch.length, DETAIL: `${ch.filter(r => r.SEVERITY === 'High').length} high severity` },
    { AREA: 'Inspection plan findings', COUNT: pa.findings || 0, DETAIL: (pa.by_type || []).slice(0, 3).map((x: any) => `${x.FINDING}: ${x.COUNT}`).join(', ') },
    { AREA: 'Stock / batches on quality hold', COUNT: hold.length, DETAIL: [...countBy(hold, r => r.SOURCE).entries()].map(([k, n]) => `${k}: ${n}`).join(', ') }
  ].sort((a, b) => b.COUNT - a.COUNT);
  return {
    sections: [
      { title: 'What is holding Quality Management back (live counts)', columns: [['AREA', 'Cause'], ['COUNT', 'Count'], ['DETAIL', 'Detail']], rows: causes, stats: [{ label: 'Latest lot', value: fd(maxDate(all, 'ENSTEHDAT')) }, { label: 'Latest notification', value: fd(maxDate(ns, 'ERDAT')) }, { label: 'Tables read', value: fmt(c.reads.length) }], note: `Autonomous read-only collection across QALS/JEST, QAVE, QAMV/QAMR, QMEL/QMFE/QMUR/QMSM, PLKO/PLMK/MAPL, QINF, MCHB/MARD/MCH1/MCHA and their text tables. ECC date ${fd(c.now.date)}.` },
      { title: 'Highest-priority open usage decisions', columns: [['CATEGORY', 'Category'], ...LOT_COLS, ['FINDINGS', 'Findings']], rows: ud.slice(0, 15).map(clean), note: 'Stated rule.' },
      { title: 'ECC sources read for this analysis', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Each read was executed just now (read-only).' }
    ],
    facts: { causes, ecc_date: fd(c.now.date), open_ud_top: ud.slice(0, 6).map(clean), capa_top: capa.slice(0, 5).map(clean), char_findings_top: ch.slice(0, 5).map(clean) },
    style: 'rca'
  };
}

// ---------- answer ----------
const STYLE: Record<string, string> = {
  facts: 'Answer the question directly from the live facts. Start with a one-sentence answer, then short headings and bullet points with the key numbers and document numbers. If the requested period has no data, say so plainly and point to the most recent period with data given in the facts.',
  explain: 'Explain using only the live evidence: the object(s), their statuses, quantities, dates and links (inspection lot, plan, characteristics and results, usage decision, notification, defects, tasks, quality info record), in plain business language; then the most likely reason (labelled as an assessment) and a short "Next steps" list with QM T-codes (QA03, QA32, QE51N, QA11, QM03, QP03, QI03, MMBE, MSC3N...).',
  recommend: 'Use two clearly separated sections: "### Live ECC facts" (only values from the data) and "### AI recommendations" (standard SAP QM guidance, labelled as recommendations, ordered by priority, each tied to a fact). Never mix the two.',
  rca: 'Write a concise root-cause analysis: "### Symptom", "### Evidence (live ECC)" with exact values, "### Root cause (assessment)", "### Impact", "### Corrective actions (AI recommendations)". Do not invent anything that is not in the evidence.',
  retrieval: 'Start with the retrieval result: state per ECC source whether it was read successfully (with row counts) or quote the exact SAP error text. Only then summarise the stock on quality hold. Never guess if a read failed.',
  report: 'Write an executive summary for management: headline KPIs with exact totals, top exceptions with their drill-down references, and 3-5 recommended actions labelled as AI recommendations. Mention that the report can be exported as PDF, Excel (XLSX), Word and CSV with the buttons on the dashboard.'
};

export async function buildEccQmReport(query: string, intent: EccQmIntent, llm: Llm, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const upd: Update = (a, m) => onAgentUpdate?.(a, m);
  const sys = activeEccSystem();
  const sid = (await eccLiveSystemInfo())?.RFCSYSID || sys?.sysId || '';
  const c: Ctx = { query, q: query.toLowerCase(), now: eccNow(), sys: `SAP ECC ${sid}${sys?.client ? ` (client ${sys.client})` : ''}`.replace(/\s+/g, ' ').trim(), upd, llm, cache: new Map(), reads: [], soft: false };
  const built: Built = intent === 'LOTS_STATUS' ? lotsStatus(c)
    : intent === 'RESULTS_TODAY' ? resultsToday(c)
    : intent === 'UD_OPEN' ? udOpen(c)
    : intent === 'NOTIF_TOP' ? notifTop(c)
    : intent === 'LOTS_COMPARE' ? lotsCompare(c)
    : intent === 'RESULTS_MONTH' ? resultsMonth(c)
    : intent === 'DEFECTS_OBJECT' ? defectsObject(c)
    : intent === 'TRACE' ? trace(c)
    : intent === 'CHAR_ISSUES' ? charIssues(c, false)
    : intent === 'PLANS_ATTENTION' ? plansAttention(c)
    : intent === 'QINF_RECURRING' ? qinfRecurring(c)
    : intent === 'HOLD_FILTER' ? holdFilter(c, false)
    : intent === 'HOLD_ERROR' ? holdFilter(c, true)
    : intent === 'CAPA_RISK' ? capaRisk(c, false)
    : intent === 'CAPA_ACTIONS' ? capaRisk(c, true)
    : intent === 'LOT_EXPLAIN' ? lotExplain(c)
    : intent === 'RESULTS_PLAN_LINKS' ? resultsPlanLinks(c)
    : intent === 'UD_COUNT' ? udCount(c)
    : intent === 'KPIS' ? await kpis(c, false)
    : intent === 'DEFECT_TREND' ? defectTrend(c)
    : intent === 'CHAR_CONFIG' ? charIssues(c, true)
    : intent === 'RESULTS_QUALITY' ? resultsQuality(c)
    : intent === 'QINF_EVIDENCE' ? qinfEvidence(c)
    : intent === 'RCA' ? rca(c)
    : await kpis(c, true);
  upd(AGENT, 'Composing the answer from the live ECC evidence...');
  const evidence = JSON.stringify({ facts: built.facts, notes: built.sections.map(s => `${s.title}: ${s.note}`) }).slice(0, 28_000);
  let text = '';
  try {
    text = (await llm(
      `You are a senior SAP QM consultant answering for ${c.sys}. Use ONLY the live ECC facts provided (read just now, read-only). Never invent numbers, lots, notifications, materials, vendors, users, dates or causes; quote document numbers and status texts exactly as given. Amounts in different currencies are not comparable and were not converted. ${STYLE[built.style || 'facts']} Do not mention JSON.`,
      `Question: ${query}\n\nLive ECC facts:\n${evidence}`)).trim();
  } catch { /* the tables still carry the live data */ }
  if (!text) text = built.sections.map(s => `${s.title}: ${(s.stats || []).map(x => `${x.label} ${x.value}`).join(', ')}`).join('\n');
  const toolResults: any[] = built.sections.map(s => ({
    type: 'mm_live_report', toolName: 'eccQmLive', agentName: AGENT,
    data: { reportTitle: s.title, summaryStats: s.stats || [], columns: s.columns.map(([k, l]) => ({ key: k, label: l })), rows: s.rows, note: `${s.note} (${c.sys}, read ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`, pageSize: s.pageSize || (s.rows.length > 25 ? 25 : undefined), downloadable: true }
  }));
  if (built.dashboard) toolResults.unshift(built.dashboard);
  const first = toolResults.find(r => r.type === 'mm_live_report');
  if (first) first.data.answer = text;
  return { text, toolResults };
}

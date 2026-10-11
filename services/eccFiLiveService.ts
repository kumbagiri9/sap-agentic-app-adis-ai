// Server-only SAP ECC Financial Accounting answers from live ECC tables (read-only, RFC_READ_TABLE): documents (BKPF), G/L,
// customer and vendor line items (BSIS/BSAS, BSID/BSAD, BSIK/BSAK), parked documents (VBKPF/VBSEG*), payments (TBSL payment
// keys, REGUH/REGUV, PAYR), assets (ANLA/ANLZ/ANEK/ANEP), cross-company documents (BVOR) and the FI configuration they are
// checked against (T001, T001B, T003, SKB1, LFA1/LFB1, KNA1/KNB1, T007A). Status, reason and type texts come from ECC; the
// "current" date is the ECC system date. Nothing is assumed or filled in.
import { activeEccSystem } from './platform/sapSystems';
import { eccLiveSystemInfo } from './eccLiveConnector';
import { eccTableSchema } from './eccLiveDataService';
import {
  addDays, countBy, eccNow, errText, fd, fieldValueTexts, fmt, ft, inList, monthStart, n0, pct, quote, readAll, readIn,
  readUsers, rowCounts, sapException, spras, toDate, weekStart, type Built, type Llm, type Row, type Section, type Update
} from './eccBasisLiveService';

export type EccFiIntent =
  'GL_CURRENT' | 'CUST_TODAY' | 'VENDOR_ISSUES' | 'TOP_JE' | 'GL_COMPARE' | 'CUST_MONTH' | 'PAYMENTS' | 'TRACE' |
  'PARKED_ISSUES' | 'REVERSALS' | 'ASSETS_PROBLEMS' | 'AGING' | 'IC_RISK' | 'GL_EXPLAIN' | 'CUST_REVERSALS' | 'VENDOR_COUNT' |
  'KPIS' | 'PAYMENTS_TREND' | 'PARKED_EXCEPTIONS' | 'CUST_QUALITY' | 'ASSETS_EVIDENCE' | 'AGING_ERROR' | 'IC_ACTIONS' | 'RCA' | 'EXEC_REPORT';

/** FI analysis questions in ECC mode; null for everything else (simple lists and lookups keep their existing tools). */
export function classifyEccFiIntent(query: string): EccFiIntent | null {
  const s = query.toLowerCase();
  const has = (re: RegExp) => re.test(s);
  const gl = has(/\bg\s*\/\s*l (postings?|documents?|entries)\b|\bgl postings?\b|\bgeneral ledger postings?\b/);
  const je = has(/\bjournal entr(y|ies)\b/);
  const cust = has(/\bcustomer open items?\b|\breceivables? open items?\b/);
  const vend = has(/\b(vendor|supplier) open items?\b|\bpayables? open items?\b/);
  const pay = has(/\bpayments?\b/);
  const parked = has(/\bparked (documents?|items?|invoices?)\b/);
  const rev = has(/\breversals?\b|\breversed (fi |accounting )?documents?\b/);
  const fa = has(/\bfixed assets?\b|\basset accounting\b/);
  const aging = has(/\bage?ing (balances?|report|analysis|buckets?)\b/);
  const ic = has(/\binter-?company\b/);
  const fi = has(/financial accounting|\(fi\)|\bfi\b/);
  if (!(gl || je || cust || vend || pay || parked || rev || fa || aging || ic || fi)) return null;
  if (has(/\bexecutive\b/) && (fi || gl || je)) return 'EXEC_REPORT';
  if (has(/root[- ]cause/) && (fi || gl || je)) return 'RCA';
  if (has(/\bkpis?\b/) && (fi || gl || je || rev || ic)) return 'KPIS';
  if (has(/\btrace\b/)) return 'TRACE';
  if (aging) return has(/cannot be retrieved|can'?t be retrieved|not be retrieved|instead of guessing|actual ecc (connection|error)/) ? 'AGING_ERROR' : 'AGING';
  if (ic) return has(/recommend|corrective/) ? 'IC_ACTIONS' : has(/risk|exposure|mismatch|issues?|problems?|attention/) ? 'IC_RISK' : null;
  if (fa) return has(/document numbers|underlying|source evidence|\bevidence\b/) ? 'ASSETS_EVIDENCE' : has(/recurring|problems?|issues?|errors?|exceptions?/) ? 'ASSETS_PROBLEMS' : null;
  if (parked) return has(/expected|configuration|do not match|don'?t match|mismatch|business process/) ? 'PARKED_EXCEPTIONS' : has(/unusual|missing|inconsistent|anomal|incomplete|problems?|issues?/) ? 'PARKED_ISSUES' : null;
  if (rev && cust) return 'CUST_REVERSALS';
  if (rev) return has(/attention|urgent|immediate|problems?|issues?|risk/) ? 'REVERSALS' : null;
  if (cust) {
    if (has(/duplicate|anomal|data[- ]quality/)) return 'CUST_QUALITY';
    if (has(/\bcompare\b|last month|previous month|\bversus\b|\bvs\.?\b/)) return 'CUST_MONTH';
    if (has(/created or changed|changed today|created today|\btoday\b/)) return 'CUST_TODAY';
    return null;
  }
  if (vend) {
    if (has(/\bcount\b|how many|number of/)) return 'VENDOR_COUNT';
    if (has(/overdue|blocked|incomplete|failed/)) return 'VENDOR_ISSUES';
    return null;
  }
  if (pay) {
    if (has(/\btrend\b|spikes?|declines?/)) return 'PAYMENTS_TREND';
    if (has(/explain|status|specific|business object/)) return 'PAYMENTS';
    return null;
  }
  if (je) return has(/\btop\b|\blargest\b|\bhighest\b|business impact|by value/) ? 'TOP_JE' : null;
  if (gl) {
    if (has(/\bwhy\b|\bexplain\b/) && has(/delayed|blocked|failed|incomplete/)) return 'GL_EXPLAIN';
    if (has(/\bcompare\b|last week|previous week|\bversus\b|\bvs\.?\b/)) return 'GL_COMPARE';
    if (has(/\bcurrent\b|\blive\b|summari[sz]e|statuses/)) return 'GL_CURRENT';
  }
  return null;
}

const AGENT = 'SAP ECC FI Live Agent';
type Read = { SOURCE: string; RESULT: string };
type Ctx = { query: string; q: string; now: { date: string; time: string; source: string }; sys: string; upd: Update; llm: Llm; cache: Map<string, any>; reads: Read[]; soft: boolean };
const cached = <T>(c: Ctx, key: string, load: () => T): T => { if (!c.cache.has(key)) c.cache.set(key, load()); return c.cache.get(key); };
/** One live read; every read is logged with its row count or SAP's own error text. */
function rd(c: Ctx, source: string, table: string, fields: string[], where: string, cap = 3_000_000): Row[] {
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

// ---------- helpers ----------
const days = (from: string, to: string) => Math.round((toDate(to).getTime() - toDate(from).getTime()) / 86_400_000);
const valid = (d: string) => !!d && d !== '00000000';
const maxDate = (rows: Row[], f: string) => rows.reduce((m, r) => (valid(r[f]) && r[f] > m ? r[f] : m), '');
const money = (rows: { v: number; cur: string }[]) => { const m = new Map<string, number>(); for (const r of rows) m.set(r.cur || '?', (m.get(r.cur || '?') || 0) + r.v); return [...m.entries()].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map(([k, v]) => `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${k}`).join('; ') || '0'; };
const amt = (v: number, cur: string) => `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${cur}`;
const tokens = (q: string) => [...new Set((q.match(/\b\d{4,10}\b/g) || []))].filter(t => !/^(19|20)\d{2}$/.test(t));
const pad10 = (s: string) => /^\d+$/.test(s) ? s.padStart(10, '0') : s;
const key = (r: Row) => `${r.BUKRS}|${r.BELNR}|${r.GJAHR}`;
const lab = (m: Map<string, string>, code: string) => code ? `${code} \u2014 ${m.get(code) || ''}`.replace(/ \u2014 $/, '') : '';
const fieldText = (t: string, f: string) => { try { return eccTableSchema(t).get(f)?.text || f; } catch { return f; } };
const push = <T>(to: T[], from: T[]) => { for (const x of from) to.push(x); return to; };
const objectOf = (r: Row) => `${r.BUKRS}/${r.BELNR}/${r.GJAHR}`;

const textMap = (c: Ctx, table: string, k: string, text: string, extra = '') => cached(c, `t:${table}:${k}`, () => spras()
  ? new Map(rd(c, `${table} (texts)`, table, [k, text], `SPRAS = ${quote(spras())}${extra ? ` AND ${extra}` : ''}`).map(r => [r[k], r[text]]))
  : new Map<string, string>());
const blartT = (c: Ctx) => textMap(c, 'T003T', 'BLART', 'LTEXT');
const stgrdT = (c: Ctx) => textMap(c, 'T041CT', 'STGRD', 'TXT40');
const zlsprT = (c: Ctx) => textMap(c, 'T008T', 'ZAHLS', 'TEXTL');
const bwaslT = (c: Ctx) => textMap(c, 'TABWT', 'BWASL', 'BWATXT');
const anlklT = (c: Ctx) => textMap(c, 'ANKT', 'ANLKL', 'TXK50');
const dom = (c: Ctx, table: string, field: string) => cached(c, `d:${table}:${field}`, () => fieldValueTexts(table, field));
const bstat = (c: Ctx, code: string) => { const m = dom(c, 'BKPF', 'BSTAT'); return code ? `${code} \u2014 ${m.get(code) || ''}` : (m.get('') || 'Normal document'); };
const companies = (c: Ctx) => cached(c, 'T001', () => new Map(rd(c, 'T001 (company codes)', 'T001', ['BUKRS', 'BUTXT', 'WAERS', 'RCOMP', 'OPVAR', 'LAND1'], '').map(r => [r.BUKRS, r])));
const lc = (c: Ctx, b: string) => companies(c).get(b)?.WAERS || '';
const payKeys = (c: Ctx) => cached(c, 'TBSL', () => rd(c, 'TBSL (payment posting keys, XZAHL)', 'TBSL', ['BSCHL', 'KOART', 'SHKZG'], `XZAHL = 'X'`).map(r => r.BSCHL));
const allKeys = (c: Ctx) => cached(c, 'TBSL:all', () => new Map(rd(c, 'TBSL (posting keys)', 'TBSL', ['BSCHL', 'KOART', 'SHKZG'], '').map(r => [r.BSCHL, r])));

// ---------- live datasets ----------
const DOC_F = ['BUKRS', 'BELNR', 'GJAHR', 'BLART', 'BLDAT', 'BUDAT', 'MONAT', 'CPUDT', 'CPUTM', 'USNAM', 'TCODE', 'BSTAT', 'STBLG', 'STJAH', 'STGRD', 'XREVERSAL', 'BVORG', 'AWTYP', 'HWAER', 'WAERS', 'XBLNR', 'BKTXT'];
const POSTED = (r: Row) => !['V', 'W', 'Z', 'S', 'M', 'D'].includes(r.BSTAT);
/** Documents of the latest fiscal years that have postings (newest first) until at least 2,000 documents are collected. */
function activity(c: Ctx) {
  return cached(c, 'activity', () => {
    c.upd(AGENT, 'Finding the latest fiscal years with FI documents (BKPF)...');
    const y0 = n0(c.now.date.slice(0, 4));
    const docs: Row[] = []; const years: string[] = [];
    for (let y = y0 + 1; y >= y0 - 40 && docs.length < 2000; y--) {
      const r = rd(c, `BKPF fiscal year ${y}`, 'BKPF', DOC_F, `GJAHR = ${quote(String(y))}`);
      if (r.length) { years.push(`${y} (${fmt(r.length)})`); push(docs, r); }
    }
    return { docs, years, latestEntry: maxDate(docs, 'CPUDT'), latestPost: maxDate(docs, 'BUDAT'), yearsLabel: years.join(', ') };
  });
}
const reversals = (c: Ctx) => cached(c, 'rev', () => { c.upd(AGENT, 'Reading all reversed and reversal documents (BKPF-STBLG)...'); return rd(c, 'BKPF (reversed / reversal documents)', 'BKPF', DOC_F, `STBLG <> ' '`); });
const OI_F = ['BUKRS', 'BELNR', 'GJAHR', 'BUZEI', 'BUDAT', 'BLDAT', 'CPUDT', 'BLART', 'BSCHL', 'SHKZG', 'DMBTR', 'WAERS', 'WRBTR', 'ZFBDT', 'ZBD1T', 'ZBD2T', 'ZBD3T', 'ZLSPR', 'ZTERM', 'UMSKZ', 'BSTAT', 'VBUND', 'XBLNR', 'REBZG', 'GSBER', 'PRCTR'];
const vendorOpen = (c: Ctx) => cached(c, 'BSIK', () => { c.upd(AGENT, 'Reading all vendor open items (BSIK)...'); return rd(c, 'BSIK (vendor open items)', 'BSIK', ['LIFNR', ...OI_F], ''); });
const customerOpen = (c: Ctx) => cached(c, 'BSID', () => { c.upd(AGENT, 'Reading all customer open items (BSID)...'); return rd(c, 'BSID (customer open items)', 'BSID', ['KUNNR', ...OI_F], ''); });
const parkedHeads = (c: Ctx) => cached(c, 'VBKPF', () => { c.upd(AGENT, 'Reading parked documents (VBKPF, VBSEGS/D/K/A)...'); return rd(c, 'VBKPF (parked document headers)', 'VBKPF', ['BUKRS', 'BELNR', 'GJAHR', 'BSTAT', 'BLART', 'BLDAT', 'BUDAT', 'MONAT', 'CPUDT', 'USNAM', 'TCODE', 'WAERS', 'HWAER', 'XBLNR', 'BKTXT', 'XFRGE', 'XPRFG', 'XWFFR', 'USCMP', 'USREL', 'RELDT', 'AWTYP'], ''); });
type PLine = Row & { KIND: 'G/L' | 'Customer' | 'Vendor' | 'Asset'; ACCOUNT: string };
const parkedLines = (c: Ctx): PLine[] => cached(c, 'VBSEG', () => [
  ...rd(c, 'VBSEGS (parked G/L lines)', 'VBSEGS', ['AUSBK', 'BUKRS', 'BELNR', 'GJAHR', 'BZKEY', 'SAKNR', 'SHKZG', 'DMBTR', 'WRBTR', 'KOSTL', 'MWSKZ', 'BSCHL'], '').map(r => ({ ...r, KIND: 'G/L' as const, ACCOUNT: r.SAKNR })),
  ...rd(c, 'VBSEGD (parked customer lines)', 'VBSEGD', ['AUSBK', 'BUKRS', 'BELNR', 'GJAHR', 'BZKEY', 'KUNNR', 'SHKZG', 'DMBTR', 'WRBTR', 'ZFBDT', 'ZTERM', 'MWSKZ', 'BSCHL'], '').map(r => ({ ...r, KIND: 'Customer' as const, ACCOUNT: r.KUNNR })),
  ...rd(c, 'VBSEGK (parked vendor lines)', 'VBSEGK', ['AUSBK', 'BUKRS', 'BELNR', 'GJAHR', 'BZKEY', 'LIFNR', 'SHKZG', 'DMBTR', 'WRBTR', 'ZFBDT', 'ZTERM', 'MWSKZ', 'BSCHL', 'ZLSPR'], '').map(r => ({ ...r, KIND: 'Vendor' as const, ACCOUNT: r.LIFNR })),
  ...rd(c, 'VBSEGA (parked asset lines)', 'VBSEGA', ['AUSBK', 'BUKRS', 'BELNR', 'GJAHR', 'BZKEY', 'ANLN1', 'ANLN2', 'SHKZG', 'DMBTR', 'BSCHL'], '').map(r => ({ ...r, KIND: 'Asset' as const, ACCOUNT: `${r.ANLN1}-${r.ANLN2}` }))
]);
const LINE_SRC: [string, string, string, boolean][] = [['BSIS', 'HKONT', 'G/L', true], ['BSAS', 'HKONT', 'G/L', false], ['BSID', 'KUNNR', 'Customer', true], ['BSAD', 'KUNNR', 'Customer', false], ['BSIK', 'LIFNR', 'Vendor', true], ['BSAK', 'LIFNR', 'Vendor', false]];
type Line = Record<string, any> & { SRC: string; KIND: string; ACCOUNT: string; OPEN: boolean };
/** Every line item (G/L, customer, vendor; open and cleared) of the given fiscal years. */
function lineItems(c: Ctx, years: string[]): Line[] {
  const out: Line[] = [];
  for (const y of [...new Set(years)].sort()) {
    push(out, cached(c, `lines:${y}`, () => {
      c.upd(AGENT, `Reading all line items of fiscal year ${y} (BSIS/BSAS/BSID/BSAD/BSIK/BSAK)...`);
      const r: Line[] = [];
      for (const [t, acct, kind, open] of LINE_SRC) {
        const f = ['BUKRS', 'BELNR', 'GJAHR', 'BUZEI', 'BSCHL', 'SHKZG', 'DMBTR', acct, 'AUGBL', 'AUGDT', 'BUDAT', ...(t === 'BSIS' ? ['XOPVW'] : [])];
        for (const x of rd(c, `${t} fiscal year ${y}`, t, f, `GJAHR = ${quote(y)}`)) r.push({ ...x, SRC: t, KIND: kind, ACCOUNT: x[acct], OPEN: open && (t !== 'BSIS' || x.XOPVW === 'X') });
      }
      return r;
    }));
  }
  return out;
}
type Val = { debit: number; lines: number; open: number; kinds: Set<string> };
function docValues(c: Ctx, docs: Row[]): Map<string, Val> {
  const keys = new Set(docs.map(key));
  const m = new Map<string, Val>();
  for (const l of lineItems(c, docs.map(d => d.GJAHR))) {
    const k = key(l); if (!keys.has(k)) continue;
    const v = m.get(k) || { debit: 0, lines: 0, open: 0, kinds: new Set<string>() };
    v.lines++; if (l.SHKZG === 'S') v.debit += n0(l.DMBTR); if (l.OPEN) v.open++; v.kinds.add(l.KIND);
    m.set(k, v);
  }
  return m;
}
/** Net due date as SAP computes it: baseline + the last payment-term period used; credit memos without invoice reference are due on the baseline date. */
function dueDate(r: Row, koart: 'D' | 'K') {
  const base = valid(r.ZFBDT) ? r.ZFBDT : r.BUDAT;
  const credit = koart === 'K' ? r.SHKZG === 'S' : r.SHKZG === 'H';
  if (credit && !r.REBZG) return base;
  return addDays(base, n0(r.ZBD3T) || n0(r.ZBD2T) || n0(r.ZBD1T));
}
const signed = (r: Row, koart: 'D' | 'K' | 'S') => (koart === 'K' ? (r.SHKZG === 'H' ? 1 : -1) : (r.SHKZG === 'S' ? 1 : -1)) * n0(r.DMBTR);
const BUCKETS = ['Not due', '1-30 days', '31-60 days', '61-90 days', '91-180 days', '181-365 days', 'Over 365 days'];
const bucket = (od: number) => od <= 0 ? BUCKETS[0] : od <= 30 ? BUCKETS[1] : od <= 60 ? BUCKETS[2] : od <= 90 ? BUCKETS[3] : od <= 180 ? BUCKETS[4] : od <= 365 ? BUCKETS[5] : BUCKETS[6];

function parseFilters(c: Ctx) {
  const q = c.query;
  const range = q.match(/(\d{4}-\d{2}-\d{2})\s*(?:to|and|until|through|-|\u2013)\s*(\d{4}-\d{2}-\d{2})/i);
  const asOf = q.match(/\b(?:as of|as at|key date)\s*(\d{4}-\d{2}-\d{2})/i);
  const g = (re: RegExp) => (q.match(re)?.[1] || '').toUpperCase();
  return {
    range: range ? { from: range[1].replace(/-/g, ''), to: range[2].replace(/-/g, '') } : null,
    keyDate: asOf ? asOf[1].replace(/-/g, '') : '',
    bukrs: g(/company code\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    gsber: g(/business area\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    werks: g(/\bplant\s*[:#]?\s*([A-Z0-9]{4})\b/i),
    kunnr: g(/\bcustomer\s*(?:number|no\.?|#)?\s*[:#]?\s*([A-Z0-9]*\d[A-Z0-9]*)\b/i),
    lifnr: g(/\b(?:vendor|supplier)\s*(?:number|no\.?|#)?\s*[:#]?\s*([A-Z0-9]*\d[A-Z0-9]*)\b/i)
  };
}
const docRow = (c: Ctx, d: Row, v?: Val) => ({
  DOCUMENT: d.BELNR, CC: d.BUKRS, YEAR: d.GJAHR, TYPE: lab(blartT(c), d.BLART), POSTED: fd(d.BUDAT), ENTERED: `${fd(d.CPUDT)} ${ft(d.CPUTM)}`.trim(), USER: d.USNAM, TCODE: d.TCODE,
  STATUS: bstat(c, d.BSTAT), REVERSAL: d.STBLG ? `${lab(dom(c, 'BKPF', 'XREVERSAL'), d.XREVERSAL) || 'Reversal link'}: ${d.STBLG}/${d.STJAH}${d.STGRD ? ` (${lab(stgrdT(c), d.STGRD)})` : ''}` : '',
  CROSS_CC: d.BVORG, REFERENCE: d.XBLNR, VALUE: v ? amt(v.debit, d.HWAER || lc(c, d.BUKRS)) : '', LINES: v?.lines ?? '', OPEN_LINES: v?.open ?? ''
});
const DOC_COLS: [string, string][] = [['DOCUMENT', 'Document'], ['CC', 'Company code'], ['YEAR', 'Year'], ['TYPE', 'Document type'], ['POSTED', 'Posting date'], ['ENTERED', 'Entered'], ['USER', 'User'], ['TCODE', 'Transaction'], ['STATUS', 'Document status'], ['REVERSAL', 'Reversal'], ['CROSS_CC', 'Cross-company no.'], ['REFERENCE', 'Reference'], ['VALUE', 'Value (local currency, debit total)'], ['LINES', 'Lines'], ['OPEN_LINES', 'Open lines']];

// ---------- builders ----------
function glCurrent(c: Ctx): Built {
  const a = activity(c);
  const from = addDays(c.now.date, -29);
  const win = a.docs.filter(d => d.CPUDT >= from && d.CPUDT <= c.now.date);
  const scope = win.length ? win : a.docs.filter(d => d.CPUDT >= addDays(a.latestEntry, -29));
  const scopeLabel = win.length ? `entered in the last 30 days (${fd(from)}\u2013${fd(c.now.date)})` : `none entered in the last 30 days; the latest 30 days with postings (${fd(addDays(a.latestEntry, -29))}\u2013${fd(a.latestEntry)}) are shown`;
  const counts = rowCounts(['BKPF', 'BSIS', 'BSAS', 'VBKPF']);
  const special = rd(c, 'BKPF (documents with a non-normal status)', 'BKPF', ['BSTAT'], `BSTAT <> ' '`);
  const revs = reversals(c);
  const total = counts.get('BKPF') || 0;
  const statusRows = [{ STATUS: bstat(c, ''), DOCUMENTS: total - special.length, SHARE: pct(total - special.length, total) }, ...[...countBy(special, r => r.BSTAT).entries()].sort((x, y) => y[1] - x[1]).map(([k, v]) => ({ STATUS: bstat(c, k), DOCUMENTS: v, SHARE: pct(v, total) }))];
  const revRows = [...countBy(revs, r => lab(dom(c, 'BKPF', 'XREVERSAL'), r.XREVERSAL) || 'Reversal link (indicator not set)').entries()].map(([k, v]) => ({ STATUS: k, DOCUMENTS: v, SHARE: pct(v, total) }));
  const vals = docValues(c, scope);
  const months = [...countBy(a.docs, d => d.BUDAT.slice(0, 6)).entries()].sort().reverse().slice(0, 24).map(([m, n]) => ({ MONTH: `${m.slice(0, 4)}-${m.slice(4)}`, DOCUMENTS: n }));
  const rows = scope.sort((x, y) => `${y.CPUDT}${y.CPUTM}`.localeCompare(`${x.CPUDT}${x.CPUTM}`)).map(d => docRow(c, d, vals.get(key(d))));
  return {
    sections: [
      { title: 'FI document status \u2014 all documents in ECC', columns: [['STATUS', 'Status'], ['DOCUMENTS', 'Documents'], ['SHARE', 'Share']], rows: [...statusRows, ...revRows], stats: [{ label: 'FI documents (BKPF)', value: fmt(total) }, { label: 'G/L line items (BSIS+BSAS)', value: fmt((counts.get('BSIS') || 0) + (counts.get('BSAS') || 0)) }, { label: 'Parked documents', value: fmt(counts.get('VBKPF') || 0) }, { label: 'Reversed / reversal documents', value: fmt(revs.length) }, { label: 'Latest posting entered', value: fd(a.latestEntry) }], note: `Complete live counts: BKPF total (EM_GET_NUMBER_OF_ENTRIES), every document with a non-normal status (BKPF-BSTAT, texts from DD07T) and every reversal link (BKPF-STBLG/XREVERSAL). ECC date ${fd(c.now.date)}.` },
      { title: `Latest G/L postings \u2014 ${scopeLabel}`, columns: DOC_COLS, rows, note: `Live BKPF with values summed from BSIS/BSAS/BSID/BSAD/BSIK/BSAK (debit side, local currency). Document types from T003T, reversal reasons from T041CT.`, pageSize: 25 },
      { title: 'Postings per month (latest months with documents)', columns: [['MONTH', 'Posting month'], ['DOCUMENTS', 'Documents']], rows: months, note: `Live BKPF, fiscal years ${a.yearsLabel}.` }
    ],
    facts: { ecc_date: fd(c.now.date), scope: scopeLabel, documents_total: total, status_summary: [...statusRows, ...revRows], parked: counts.get('VBKPF') || 0, latest_entered: fd(a.latestEntry), latest_posting_date: fd(a.latestPost), latest_documents: rows.slice(0, 15), months_with_postings: months.slice(0, 12) }
  };
}

function custToday(c: Ctx): Built {
  const open = customerOpen(c);
  const today = open.filter(r => r.CPUDT === c.now.date);
  const clearedToday = rd(c, 'BSAD (customer items entered today, already cleared)', 'BSAD', ['KUNNR', 'BUKRS', 'BELNR', 'GJAHR', 'BUZEI', 'BUDAT', 'CPUDT', 'BLART', 'SHKZG', 'DMBTR', 'WAERS', 'AUGBL', 'AUGDT'], `CPUDT = ${quote(c.now.date)}`);
  const chFields = ['OBJECTID', 'CHANGENR', 'USERNAME', 'UDATE', 'UTIME', 'TCODE', 'CHANGE_IND'];
  const changesToday = rd(c, 'CDHDR (FI document changes today)', 'CDHDR', chFields, `OBJECTCLAS = 'BELEG' AND UDATE = ${quote(c.now.date)}`);
  let changesRecent = changesToday;
  for (const back of [400, 365 * 5]) { if (changesRecent.length) break; changesRecent = rd(c, `CDHDR (FI document changes, last ${back} days)`, 'CDHDR', chFields, `OBJECTCLAS = 'BELEG' AND UDATE >= ${quote(addDays(c.now.date, -back))}`); }
  const docOf = (oid: string) => ({ BUKRS: oid.slice(3, 7), BELNR: oid.slice(7, 17), GJAHR: oid.slice(17, 21) });
  const lastChangeDay = maxDate(changesRecent, 'UDATE');
  const changes = changesToday.length ? changesToday : changesRecent.filter(x => x.UDATE === lastChangeDay);
  const changedKeys = changes.map(x => key(docOf(x.OBJECTID) as Row));
  const custDocKeys = new Set([...open.map(key), ...rdIn(c, 'BSAD (customer lines of changed documents)', 'BSAD', ['BUKRS', 'BELNR', 'GJAHR'], 'BELNR', changedKeys.map(k => k.split('|')[1])).map(key)]);
  const fields = rdIn(c, 'CDPOS (changed fields)', 'CDPOS', ['OBJECTID', 'CHANGENR', 'TABNAME', 'FNAME', 'CHNGIND'], 'CHANGENR', changes.map(x => x.CHANGENR), `OBJECTCLAS = 'BELEG'`);
  const chRows = changes.map(x => { const d = docOf(x.OBJECTID); return { DOCUMENT: `${d.BUKRS}/${d.BELNR}/${d.GJAHR}`, CUSTOMER_ITEM: custDocKeys.has(key(d as Row)) ? 'Yes' : 'No', USER: x.USERNAME, DATE: fd(x.UDATE), TIME: ft(x.UTIME), TCODE: x.TCODE, FIELDS: fields.filter(f => f.CHANGENR === x.CHANGENR && f.OBJECTID === x.OBJECTID).map(f => `${f.TABNAME}-${f.FNAME} (${fieldText(f.TABNAME, f.FNAME)})`).join(', ') }; });
  const lastCreate = maxDate(open, 'CPUDT');
  const shown = today.length ? today : open.filter(r => r.CPUDT === lastCreate);
  const heads = new Map(rdIn(c, 'BKPF (who entered the documents)', 'BKPF', ['BUKRS', 'BELNR', 'GJAHR', 'USNAM', 'TCODE', 'CPUTM', 'AWTYP'], 'BELNR', [...shown, ...clearedToday].map(r => r.BELNR)).map(h => [key(h), h]));
  const itemRow = (r: Row, status: string) => { const h = heads.get(key(r)); return { CUSTOMER: r.KUNNR, CC: r.BUKRS, DOCUMENT: r.BELNR, YEAR: r.GJAHR, ITEM: r.BUZEI, TYPE: lab(blartT(c), r.BLART), POSTED: fd(r.BUDAT), ENTERED: `${fd(r.CPUDT)} ${ft(h?.CPUTM || '')}`.trim(), AMOUNT: amt(signed(r, 'D'), lc(c, r.BUKRS)), USER: h?.USNAM || '', PROCESS: [h?.TCODE, h?.AWTYP].filter(Boolean).join(' / '), STATUS: status }; };
  const cols: [string, string][] = [['CUSTOMER', 'Customer'], ['CC', 'Company code'], ['DOCUMENT', 'Document'], ['YEAR', 'Year'], ['ITEM', 'Item'], ['TYPE', 'Document type'], ['POSTED', 'Posting date'], ['ENTERED', 'Entered'], ['AMOUNT', 'Amount (local)'], ['USER', 'Entered by'], ['PROCESS', 'Transaction / origin'], ['STATUS', 'Status']];
  const chCols: [string, string][] = [['DOCUMENT', 'Document (CC/no./year)'], ['CUSTOMER_ITEM', 'Has customer items'], ['USER', 'Changed by'], ['DATE', 'Date'], ['TIME', 'Time'], ['TCODE', 'Transaction'], ['FIELDS', 'Fields changed']];
  const sections: Section[] = [
    { title: `Customer open items created today (${fd(c.now.date)})`, columns: cols, rows: [...today.map(r => itemRow(r, 'Open')), ...clearedToday.map(r => itemRow(r, `Cleared ${fd(r.AUGDT)} by ${r.AUGBL}`))], stats: [{ label: 'Created today (open)', value: fmt(today.length) }, { label: 'Created today (already cleared)', value: fmt(clearedToday.length) }, { label: 'FI document changes today', value: fmt(changesToday.length) }, { label: 'Customer open items (all)', value: fmt(open.length) }], note: `Live BSID/BSAD (entry date CPUDT = ECC date ${fd(c.now.date)}, ${c.now.source}); user and transaction from BKPF.` },
    { title: changesToday.length ? 'FI documents changed today (who, which transaction, which fields)' : `No FI document changes today \u2014 latest change day ${fd(lastChangeDay) || 'none found'}`, columns: chCols, rows: chRows, note: 'Live CDHDR/CDPOS object class BELEG; "Has customer items" checked against BSID/BSAD.' }
  ];
  if (!today.length && lastCreate) sections.push({ title: `No customer open items created today \u2014 latest creation day ${fd(lastCreate)}`, columns: cols, rows: shown.map(r => itemRow(r, 'Open')), note: 'Shown for context: the most recent entry date among all open customer items (BSID).' });
  return { sections, facts: { ecc_date: fd(c.now.date), created_today: today.length, created_today_cleared: clearedToday.length, changed_today: changesToday.length, users_today: Object.fromEntries(countBy([...today, ...clearedToday].map(r => heads.get(key(r))?.USNAM || ''), x => x)), latest_creation_day: fd(lastCreate), latest_creation_items: shown.slice(0, 10).map(r => itemRow(r, 'Open')), latest_change_day: fd(lastChangeDay), changes: chRows.slice(0, 15) } };
}

function vendorIssueRows(c: Ctx) {
  return cached(c, 'vendorIssues', () => vendorOpen(c).map(r => {
    const due = dueDate(r, 'K'); const od = due < c.now.date ? days(due, c.now.date) : 0;
    const issues: string[] = [];
    if (r.ZLSPR) issues.push(`Payment block ${lab(zlsprT(c), r.ZLSPR)}`);
    if (od > 0) issues.push(`Overdue ${fmt(od)} days`);
    if (r.BSTAT === 'S') issues.push('Noted item (no posting)');
    if (r.UMSKZ) issues.push(`Special G/L item ${r.UMSKZ}`);
    return { VENDOR: r.LIFNR, CC: r.BUKRS, DOCUMENT: r.BELNR, YEAR: r.GJAHR, ITEM: r.BUZEI, TYPE: lab(blartT(c), r.BLART), POSTED: fd(r.BUDAT), DUE: fd(due), OVERDUE_DAYS: od, AMOUNT: signed(r, 'K'), CURRENCY: lc(c, r.BUKRS), BLOCK: lab(zlsprT(c), r.ZLSPR), REFERENCE: r.XBLNR, ISSUES: issues.join('; '), BUCKET: bucket(od) };
  }));
}
function vendorIssues(c: Ctx): Built {
  const all = vendorIssueRows(c);
  const heads = parkedHeads(c); const pl = parkedLines(c).filter(l => l.KIND === 'Vendor');
  const headOf = new Map(heads.map(h => [key(h), h]));
  const parked = pl.map(l => { const h = headOf.get(`${l.AUSBK}|${l.BELNR}|${l.GJAHR}`); return { VENDOR: l.LIFNR, CC: l.AUSBK, DOCUMENT: l.BELNR, YEAR: l.GJAHR, ITEM: l.BZKEY, TYPE: lab(blartT(c), h?.BLART || ''), POSTED: fd(h?.BUDAT || ''), DUE: '', OVERDUE_DAYS: 0, AMOUNT: signed(l, 'K'), CURRENCY: lc(c, l.AUSBK), BLOCK: lab(zlsprT(c), l.ZLSPR), REFERENCE: h?.XBLNR || '', ISSUES: `Parked, not posted (incomplete) since ${fd(h?.CPUDT || '')} by ${h?.USNAM || ''}`, BUCKET: '' }; });
  const flagged = [...all.filter(r => r.ISSUES), ...parked].sort((a, b) => (b.BLOCK ? 1 : 0) - (a.BLOCK ? 1 : 0) || b.OVERDUE_DAYS - a.OVERDUE_DAYS);
  const cat = countBy(flagged.flatMap(r => r.ISSUES.split('; ').map(i => i.replace(/ \d[\d,]* days$/, '').replace(/ since .*$/, '').replace(/^Payment block .*$/, 'Payment block'))), x => x);
  const byCc = new Map<string, any>();
  for (const r of all) { const g = byCc.get(r.CC) || { CC: r.CC, ITEMS: 0, OVERDUE: 0, BLOCKED: 0, vals: [] as { v: number; cur: string }[] }; g.ITEMS++; if (r.OVERDUE_DAYS) { g.OVERDUE++; g.vals.push({ v: r.AMOUNT, cur: r.CURRENCY }); } if (r.BLOCK) g.BLOCKED++; byCc.set(r.CC, g); }
  const ccRows = [...byCc.values()].sort((a, b) => b.OVERDUE - a.OVERDUE).map(g => ({ CC: g.CC, NAME: companies(c).get(g.CC)?.BUTXT || '', ITEMS: g.ITEMS, OVERDUE: g.OVERDUE, BLOCKED: g.BLOCKED, OVERDUE_AMOUNT: money(g.vals) }));
  const runs = rd(c, 'REGUV (payment program runs)', 'REGUV', ['LAUFD', 'LAUFI', 'XVORE', 'XECHT', 'XBELG', 'XDELE'], '').sort((a, b) => `${b.LAUFD}${b.LAUFI}`.localeCompare(`${a.LAUFD}${a.LAUFI}`));
  const notExec = runs.filter(r => r.XVORE && !r.XECHT);
  const yn = (v: string) => v ? 'Yes' : 'No';
  return {
    sections: [
      { title: 'Vendor open items that are overdue, payment-blocked, noted, special G/L or parked (incomplete)', columns: [['VENDOR', 'Vendor'], ['CC', 'Company code'], ['DOCUMENT', 'Document'], ['YEAR', 'Year'], ['ITEM', 'Item'], ['TYPE', 'Document type'], ['POSTED', 'Posting date'], ['DUE', 'Net due date'], ['OVERDUE_DAYS', 'Days overdue'], ['AMOUNT', 'Amount (local)'], ['CURRENCY', 'Currency'], ['BLOCK', 'Payment block'], ['REFERENCE', 'Reference'], ['ISSUES', 'Issues']], rows: flagged.slice(0, 1000), stats: [{ label: 'Vendor open items (all)', value: fmt(all.length) }, { label: 'Overdue', value: fmt(all.filter(r => r.OVERDUE_DAYS).length) }, { label: 'Payment-blocked', value: fmt(all.filter(r => r.BLOCK).length) }, { label: 'Parked vendor items', value: fmt(parked.length) }, { label: 'Overdue amount', value: money(all.filter(r => r.OVERDUE_DAYS).map(r => ({ v: r.AMOUNT, cur: r.CURRENCY }))) }], note: `Live BSIK (all ${fmt(all.length)} items; net due date = baseline date + last payment-term period, as in SAP) and VBSEGK/VBKPF for parked vendor items. Payment block texts from T008T. ECC date ${fd(c.now.date)}. ${flagged.length > 1000 ? `The table shows the first 1,000 of ${fmt(flagged.length)} flagged items (blocked first, then most overdue); all counts use every item.` : ''}`, pageSize: 25 },
      { title: 'Issues by type', columns: [['ISSUE', 'Issue'], ['COUNT', 'Items']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ ISSUE: k, COUNT: v })), note: 'Live BSIK/VBSEGK.' },
      { title: 'By company code', columns: [['CC', 'Company code'], ['NAME', 'Name'], ['ITEMS', 'Open items'], ['OVERDUE', 'Overdue'], ['BLOCKED', 'Payment-blocked'], ['OVERDUE_AMOUNT', 'Overdue amount']], rows: ccRows, note: 'Live BSIK/T001.' },
      { title: 'Latest payment program runs (F110) and their status', columns: [['LAUFD', 'Run date'], ['LAUFI', 'Run ID'], ['XVORE', fieldText('REGUV', 'XVORE')], ['XECHT', fieldText('REGUV', 'XECHT')], ['XBELG', fieldText('REGUV', 'XBELG')], ['XDELE', fieldText('REGUV', 'XDELE')]], rows: runs.slice(0, 20).map(r => ({ LAUFD: fd(r.LAUFD), LAUFI: r.LAUFI, XVORE: yn(r.XVORE), XECHT: yn(r.XECHT), XBELG: yn(r.XBELG), XDELE: yn(r.XDELE) })), stats: [{ label: 'Payment runs', value: fmt(runs.length) }, { label: 'Proposal only, never executed', value: fmt(notExec.length) }, { label: 'Latest run', value: fd(runs[0]?.LAUFD || '') }], note: 'Live REGUV; column headings are the ECC field texts. ECC open items have no "failed" status \u2014 items are not paid because of a payment block, a proposal that was never executed, or because they are not due.' }
    ],
    facts: { ecc_date: fd(c.now.date), vendor_open_items: all.length, overdue: all.filter(r => r.OVERDUE_DAYS).length, blocked: all.filter(r => r.BLOCK).length, parked_vendor_items: parked.length, by_issue: Object.fromEntries(cat), by_company_code: ccRows.slice(0, 10), most_overdue: flagged.filter(r => r.OVERDUE_DAYS).slice(0, 8), blocked_examples: flagged.filter(r => r.BLOCK).slice(0, 8), parked_examples: parked.slice(0, 5), payment_runs: { total: runs.length, latest: fd(runs[0]?.LAUFD || ''), proposals_not_executed: notExec.length } }
  };
}

function topJournalEntries(c: Ctx): Built {
  const a = activity(c);
  const yearAgo = addDays(c.now.date, -364);
  const recent = a.docs.filter(d => POSTED(d) && d.BUDAT >= yearAgo);
  const scope = recent.length >= 20 ? recent : a.docs.filter(POSTED);
  const scopeLabel = recent.length >= 20 ? `posted in the last 12 months (${fd(yearAgo)}\u2013${fd(c.now.date)})` : `only ${recent.length} journal entries were posted in the last 12 months, so the latest fiscal years with postings are used: ${a.yearsLabel}`;
  const vals = docValues(c, scope);
  const curCount = countBy(scope, d => d.HWAER || lc(c, d.BUKRS));
  const main = [...curCount.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] || '';
  const ranked = scope.map(d => ({ d, v: vals.get(key(d)) })).filter(x => x.v);
  const severity = (d: Row, v: Val) => [v.open && days(d.BUDAT, c.now.date) > 365 ? `${v.open} line(s) still open after ${fmt(days(d.BUDAT, c.now.date))} days` : v.open ? `${v.open} open line(s)` : '', d.STBLG ? 'Reversed / reversal' : '', d.BVORG ? 'Cross-company' : ''].filter(Boolean).join('; ');
  const row = (x: { d: Row; v?: Val }, i: number) => ({ RANK: i + 1, ...docRow(c, x.d, x.v), AGE_DAYS: days(x.d.BUDAT, c.now.date), FLAGS: severity(x.d, x.v!) });
  const byValue = ranked.filter(x => (x.d.HWAER || lc(c, x.d.BUKRS)) === main).sort((p, q) => q.v!.debit - p.v!.debit).slice(0, 20).map(row);
  const byVolume = [...ranked].sort((p, q) => q.v!.lines - p.v!.lines).slice(0, 20).map(row);
  const otherCur = [...curCount.keys()].filter(k => k !== main).map(k => ranked.filter(x => (x.d.HWAER || lc(c, x.d.BUKRS)) === k).sort((p, q) => q.v!.debit - p.v!.debit)[0]).filter(Boolean).map(row);
  const cols: [string, string][] = [['RANK', 'Rank'], ...DOC_COLS, ['AGE_DAYS', 'Age (days)'], ['FLAGS', 'Severity flags']];
  return {
    sections: [
      { title: `Top 20 journal entries by value (${main}, largest currency group)`, columns: cols, rows: byValue, stats: [{ label: 'Journal entries in scope', value: fmt(scope.length) }, { label: 'With line items found', value: fmt(ranked.length) }, { label: 'Currencies', value: [...curCount.entries()].map(([k, v]) => `${k} ${fmt(v)}`).join(', ') }], note: `Scope: ${scopeLabel}. Value = sum of debit lines in local currency from live BSIS/BSAS/BSID/BSAD/BSIK/BSAK; amounts in different currencies are not converted, so value ranking is within ${main}. Severity flags are rule-based (open lines, age, reversal, cross-company).` },
      { title: 'Top 20 journal entries by volume (number of line items)', columns: cols, rows: byVolume, note: 'Live line items, same scope.' },
      { title: 'Largest journal entry in each other currency', columns: cols, rows: otherCur, note: 'Live, same scope.' }
    ],
    facts: { scope: scopeLabel, entries_in_scope: scope.length, main_currency: main, top_by_value: byValue.slice(0, 10), top_by_volume: byVolume.slice(0, 5), other_currencies: otherCur.slice(0, 6) }
  };
}

function glCompare(c: Ctx): Built {
  const a = activity(c);
  const posted = a.docs.filter(POSTED);
  const thisMon = weekStart(c.now.date), lastMon = addDays(thisMon, -7), lastSun = addDays(thisMon, -1);
  let curFrom = thisMon, curTo = c.now.date, prevFrom = lastMon, prevTo = lastSun, basis = `this week (${fd(thisMon)}\u2013${fd(c.now.date)}) vs last week (${fd(lastMon)}\u2013${fd(lastSun)}) by posting date`;
  const inW = (from: string, to: string) => posted.filter(d => d.BUDAT >= from && d.BUDAT <= to);
  const thisW = inW(curFrom, curTo), lastW = inW(prevFrom, prevTo);
  const weeks = [...countBy(posted, d => weekStart(d.BUDAT)).entries()].sort().reverse();
  let cur = thisW, prev = lastW, fallback = false;
  if (!thisW.length && !lastW.length && weeks.length) {
    fallback = true;
    curFrom = weeks[0][0]; curTo = addDays(curFrom, 6); prevFrom = weeks[1]?.[0] || addDays(curFrom, -7); prevTo = addDays(prevFrom, 6);
    cur = inW(curFrom, curTo); prev = inW(prevFrom, prevTo);
    basis = `no G/L postings this week or last week; the latest week with postings (${fd(curFrom)}\u2013${fd(curTo)}) is compared with the previous week that has postings (${fd(prevFrom)}\u2013${fd(prevTo)})`;
  }
  const vals = docValues(c, [...cur, ...prev]);
  const val = (docs: Row[]) => money(docs.map(d => ({ v: vals.get(key(d))?.debit || 0, cur: d.HWAER || lc(c, d.BUKRS) })));
  const dims: [string, (d: Row) => string][] = [['Company code', d => d.BUKRS], ['Document type', d => lab(blartT(c), d.BLART)], ['User', d => d.USNAM], ['Transaction', d => d.TCODE], ['Document status', d => bstat(c, d.BSTAT)]];
  const sections: Section[] = [{ title: 'G/L postings: current vs previous week', columns: [['MEASURE', 'Measure'], ['PREVIOUS', `Previous (${fd(prevFrom)}\u2013${fd(prevTo)})`], ['CURRENT', `Current (${fd(curFrom)}\u2013${fd(curTo)})`], ['CHANGE', 'Change']], rows: [
    { MEASURE: 'Documents', PREVIOUS: prev.length, CURRENT: cur.length, CHANGE: cur.length - prev.length },
    { MEASURE: 'Value (debit total, local currency)', PREVIOUS: val(prev), CURRENT: val(cur), CHANGE: '' },
    { MEASURE: 'Reversed / reversal documents', PREVIOUS: prev.filter(d => d.STBLG).length, CURRENT: cur.filter(d => d.STBLG).length, CHANGE: cur.filter(d => d.STBLG).length - prev.filter(d => d.STBLG).length }
  ], stats: [{ label: 'This week (ECC date)', value: fmt(thisW.length) }, { label: 'Last week', value: fmt(lastW.length) }, { label: 'Latest posting date', value: fd(a.latestPost) }], note: `Basis: ${basis}. Live BKPF (posted documents, fiscal years ${a.yearsLabel}) with values from live line items. ECC date ${fd(c.now.date)}.` }];
  const changes: any[] = [];
  for (const [title, f] of dims) {
    const p = countBy(prev, f), q = countBy(cur, f);
    const rows = [...new Set([...p.keys(), ...q.keys()])].map(k => ({ KEY: k || '(blank)', PREVIOUS: p.get(k) || 0, CURRENT: q.get(k) || 0, CHANGE: (q.get(k) || 0) - (p.get(k) || 0) })).sort((x, y) => Math.abs(y.CHANGE) - Math.abs(x.CHANGE)).slice(0, 15);
    sections.push({ title: `Change by ${title.toLowerCase()}`, columns: [['KEY', title], ['PREVIOUS', 'Previous'], ['CURRENT', 'Current'], ['CHANGE', 'Change']], rows, note: 'Live BKPF.' });
    changes.push({ dimension: title, largest: rows.slice(0, 5) });
  }
  sections.push({ title: 'Weeks with G/L postings (latest 12)', columns: [['WEEK', 'Week starting'], ['DOCUMENTS', 'Documents']], rows: weeks.slice(0, 12).map(([w, n]) => ({ WEEK: fd(w), DOCUMENTS: n })), note: 'Live BKPF; shows where posting activity actually is.' });
  return { sections, facts: { basis, fallback, this_week: thisW.length, last_week: lastW.length, current: { documents: cur.length, value: val(cur) }, previous: { documents: prev.length, value: val(prev) }, largest_changes: changes, latest_weeks: weeks.slice(0, 8).map(([w, n]) => ({ week: fd(w), documents: n })) } };
}

function custMonth(c: Ctx): Built {
  const open = customerOpen(c);
  const thisM = monthStart(c.now.date), lastM = monthStart(addDays(thisM, -1));
  const CF = ['KUNNR', 'BUKRS', 'BELNR', 'GJAHR', 'BUZEI', 'BUDAT', 'BLART', 'SHKZG', 'DMBTR', 'AUGBL', 'AUGDT'];
  let cleared = rd(c, 'BSAD (cleared customer items, this and last month)', 'BSAD', CF, `BUDAT >= ${quote(lastM)} AND BUDAT <= ${quote(c.now.date)}`);
  const inM = (r: Row, m: string) => r.BUDAT.slice(0, 6) === m.slice(0, 6);
  let curM = thisM, prevM = lastM, fallback = false;
  if (!open.some(r => inM(r, thisM) || inM(r, lastM)) && !cleared.length) {
    fallback = true;
    const openMonths = [...new Set(open.map(r => r.BUDAT.slice(0, 6)))].sort().reverse();
    const fromYear = (openMonths[1] || openMonths[0] || c.now.date).slice(0, 4);
    const later = rd(c, `BSAD (cleared customer items, fiscal years ${fromYear}+)`, 'BSAD', ['BUDAT'], `GJAHR >= ${quote(fromYear)}`);
    const months = [...new Set([...openMonths, ...later.map(r => r.BUDAT.slice(0, 6))])].sort().reverse();
    curM = `${months[0] || thisM.slice(0, 6)}01`; prevM = `${months[1] || lastM.slice(0, 6)}01`;
    cleared = rd(c, 'BSAD (cleared customer items of the two compared months)', 'BSAD', CF, `( BUDAT >= ${quote(prevM)} AND BUDAT <= ${quote(addDays(monthStart(addDays(prevM, 40)), -1))} ) OR ( BUDAT >= ${quote(curM)} AND BUDAT <= ${quote(addDays(monthStart(addDays(curM, 40)), -1))} )`);
  }
  const items: Row[] = [...open.map(r => ({ ...r, ST: 'Open' })), ...cleared.map(r => ({ ...r, ST: 'Cleared' }))];
  const cur = items.filter(r => inM(r, curM)), prev = items.filter(r => inM(r, prevM));
  const m = (rows: Row[]) => money(rows.map(r => ({ v: signed(r, 'D'), cur: lc(c, r.BUKRS) })));
  const ml = (x: string) => `${x.slice(0, 4)}-${x.slice(4, 6)}`;
  const dimRows = (f: (r: Row) => string) => { const p = countBy(prev, f), q = countBy(cur, f); return [...new Set([...p.keys(), ...q.keys()])].map(k => ({ KEY: k || '(blank)', PREVIOUS: p.get(k) || 0, CURRENT: q.get(k) || 0, CHANGE: (q.get(k) || 0) - (p.get(k) || 0) })).sort((x, y) => Math.abs(y.CHANGE) - Math.abs(x.CHANGE)).slice(0, 15); };
  const basis = fallback ? `no customer items were posted this month or last month; the latest two months with customer items are compared (${ml(prevM)} vs ${ml(curM)})` : `this month (${ml(thisM)}) vs last month (${ml(lastM)})`;
  return {
    sections: [
      { title: `Customer items: ${ml(curM)} vs ${ml(prevM)} (complete dataset)`, columns: [['MEASURE', 'Measure'], ['PREVIOUS', ml(prevM)], ['CURRENT', ml(curM)], ['CHANGE', 'Change']], rows: [
        { MEASURE: 'Items posted', PREVIOUS: prev.length, CURRENT: cur.length, CHANGE: cur.length - prev.length },
        { MEASURE: '\u2026 still open', PREVIOUS: prev.filter(r => r.ST === 'Open').length, CURRENT: cur.filter(r => r.ST === 'Open').length, CHANGE: cur.filter(r => r.ST === 'Open').length - prev.filter(r => r.ST === 'Open').length },
        { MEASURE: '\u2026 already cleared', PREVIOUS: prev.filter(r => r.ST === 'Cleared').length, CURRENT: cur.filter(r => r.ST === 'Cleared').length, CHANGE: cur.filter(r => r.ST === 'Cleared').length - prev.filter(r => r.ST === 'Cleared').length },
        { MEASURE: 'Balance (debit +, credit \u2212)', PREVIOUS: m(prev), CURRENT: m(cur), CHANGE: '' },
        { MEASURE: 'Customers', PREVIOUS: new Set(prev.map(r => r.KUNNR)).size, CURRENT: new Set(cur.map(r => r.KUNNR)).size, CHANGE: new Set(cur.map(r => r.KUNNR)).size - new Set(prev.map(r => r.KUNNR)).size }
      ], stats: [{ label: 'Customer open items (all)', value: fmt(open.length) }, { label: 'Cleared items read for the months', value: fmt(cleared.length) }], note: `Basis: ${basis}. Complete dataset = every customer line item posted in the month (open in BSID + cleared in BSAD), by posting date. ECC date ${fd(c.now.date)}.` },
      { title: 'Change by company code', columns: [['KEY', 'Company code'], ['PREVIOUS', 'Previous'], ['CURRENT', 'Current'], ['CHANGE', 'Change']], rows: dimRows(r => r.BUKRS), note: 'Live BSID/BSAD.' },
      { title: 'Change by customer', columns: [['KEY', 'Customer'], ['PREVIOUS', 'Previous'], ['CURRENT', 'Current'], ['CHANGE', 'Change']], rows: dimRows(r => r.KUNNR), note: 'Live BSID/BSAD.' },
      { title: 'Change by document type', columns: [['KEY', 'Document type'], ['PREVIOUS', 'Previous'], ['CURRENT', 'Current'], ['CHANGE', 'Change']], rows: dimRows(r => lab(blartT(c), r.BLART)), note: 'Live BSID/BSAD, texts T003T.' }
    ],
    facts: { basis, fallback, current_month: ml(curM), previous_month: ml(prevM), current: { items: cur.length, open: cur.filter(r => r.ST === 'Open').length, balance: m(cur) }, previous: { items: prev.length, open: prev.filter(r => r.ST === 'Open').length, balance: m(prev) }, by_company_code: dimRows(r => r.BUKRS).slice(0, 8), by_customer: dimRows(r => r.KUNNR).slice(0, 8) }
  };
}

function paymentLines(c: Ctx) {
  return cached(c, 'payLines', () => {
    c.upd(AGENT, 'Reading payment line items (payment posting keys from TBSL) in BSAK/BSIK/BSAD/BSID...');
    const w = `BSCHL IN ${inList(payKeys(c))}`;
    const f = ['BUKRS', 'BELNR', 'GJAHR', 'BUZEI', 'BUDAT', 'CPUDT', 'BLART', 'BSCHL', 'SHKZG', 'DMBTR', 'WAERS', 'WRBTR', 'AUGBL', 'AUGDT', 'XBLNR'];
    const out: (Record<string, any> & { PARTNER: string; KIND: string; OPEN: boolean })[] = [];
    for (const [t, acct, kind, open] of [['BSAK', 'LIFNR', 'Vendor', false], ['BSIK', 'LIFNR', 'Vendor', true], ['BSAD', 'KUNNR', 'Customer', false], ['BSID', 'KUNNR', 'Customer', true]] as [string, string, string, boolean][])
      for (const r of rd(c, `${t} payment lines`, t, [...f, acct], w)) out.push({ ...r, PARTNER: r[acct], KIND: kind, OPEN: open });
    return out;
  });
}
function payments(c: Ctx): Built {
  const all = paymentLines(c);
  const toks = tokens(c.query).map(pad10);
  let sel = all.filter(p => toks.includes(p.BELNR) || toks.includes(p.PARTNER));
  let reason = sel.length ? `matching ${toks.join(', ')} named in the question` : '';
  if (!sel.length && toks.length) {
    const inv = [...rdIn(c, 'BSAK (vendor invoice named in the question)', 'BSAK', ['BUKRS', 'BELNR', 'GJAHR', 'AUGBL'], 'BELNR', toks), ...rdIn(c, 'BSAD (customer invoice named in the question)', 'BSAD', ['BUKRS', 'BELNR', 'GJAHR', 'AUGBL'], 'BELNR', toks)];
    const augbl = new Set(inv.map(i => i.AUGBL));
    sel = all.filter(p => augbl.has(p.BELNR));
    if (sel.length) reason = `payments that cleared invoice ${toks.join(', ')}`;
  }
  if (!sel.length) {
    const latestDocs = [...new Set(all.sort((a, b) => `${b.BUDAT}${b.CPUDT}`.localeCompare(`${a.BUDAT}${a.CPUDT}`)).map(key))].slice(0, 10);
    sel = all.filter(p => latestDocs.includes(key(p)));
    reason = toks.length ? `nothing named in the question (${toks.join(', ')}) is a payment, vendor, customer or paid invoice; the 10 most recent payment documents are shown` : 'no vendor, customer or document number was named, so the 10 most recent payment documents are shown \u2014 name one to narrow it down';
  }
  const docs = [...new Set(sel.map(key))];
  const belnrs = docs.map(k => k.split('|')[1]);
  const heads = new Map(rdIn(c, 'BKPF (payment document headers)', 'BKPF', DOC_F, 'BELNR', belnrs).map(h => [key(h), h]));
  const runs = rdIn(c, 'REGUH (payment run data)', 'REGUH', ['LAUFD', 'LAUFI', 'XVORL', 'ZBUKR', 'LIFNR', 'KUNNR', 'VBLNR', 'RBETR', 'WAERS', 'RZAWE', 'HBKID', 'ZALDT', 'NAME1'], 'VBLNR', belnrs, `XVORL = ' '`);
  const cheques = rdIn(c, 'PAYR (cheques)', 'PAYR', ['ZBUKR', 'HBKID', 'CHECT', 'VBLNR', 'GJAHR', 'ZALDT', 'VOIDR', 'VOIDD', 'BANCD', 'RWBTR', 'WAERS'], 'VBLNR', belnrs);
  const docSet = new Set(docs);
  const ofPayment = (x: Row) => docSet.has(`${x.BUKRS}|${x.AUGBL}|${x.AUGGJ}`);
  const paidK = rdIn(c, 'BSAK (vendor items cleared by these payments)', 'BSAK', ['BUKRS', 'BELNR', 'GJAHR', 'BUZEI', 'LIFNR', 'BLART', 'BSCHL', 'SHKZG', 'DMBTR', 'AUGBL', 'AUGGJ', 'XBLNR'], 'AUGBL', belnrs).filter(ofPayment);
  const paidD = rdIn(c, 'BSAD (customer items cleared by these payments)', 'BSAD', ['BUKRS', 'BELNR', 'GJAHR', 'BUZEI', 'KUNNR', 'BLART', 'BSCHL', 'SHKZG', 'DMBTR', 'AUGBL', 'AUGGJ', 'XBLNR'], 'AUGBL', belnrs).filter(ofPayment);
  const voidT = cached(c, 't:TVOIT', () => { try { return spras() && cheques.length ? new Map(readAll('TVOIT', ['VOIDR', 'VOIDT'], `LANGU = ${quote(spras())}`).rows.map(r => [r.VOIDR, r.VOIDT])) : new Map<string, string>(); } catch { return new Map<string, string>(); } });
  const pk = new Set(payKeys(c));
  const rows = docs.map(k => {
    const [bukrs, belnr, gjahr] = k.split('|');
    const lines = sel.filter(p => key(p) === k); const h = heads.get(k);
    const run = runs.find(r => r.VBLNR === belnr && r.ZBUKR === bukrs);
    const chq = cheques.find(x => x.VBLNR === belnr && x.ZBUKR === bukrs && (!x.GJAHR || x.GJAHR === gjahr || x.GJAHR === '0000'));
    const paid = [...paidK, ...paidD].filter(x => x.AUGBL === belnr && x.BUKRS === bukrs && x.AUGGJ === gjahr && x.BELNR !== belnr && !pk.has(x.BSCHL));
    const l = lines[0];
    const plain: string[] = [];
    plain.push(`${l.KIND} payment of ${amt(n0(l.DMBTR), lc(c, bukrs))} to/from ${l.PARTNER}, posted ${fd(l.BUDAT)}${h ? ` with ${h.TCODE || 'unknown transaction'} by ${h.USNAM}` : ''}.`);
    if (run) plain.push(`Created by the automatic payment program run ${fd(run.LAUFD)}/${run.LAUFI} (payment method ${run.RZAWE}, house bank ${run.HBKID}).`);
    else plain.push('Not created by the payment program (no REGUH record) \u2014 posted manually or by another process.');
    if (lines.some(x => x.OPEN)) plain.push('Still OPEN: the payment is on account and has not yet been cleared against invoices.');
    else plain.push(`CLEARED on ${fd(l.AUGDT)} by document ${l.AUGBL}${paid.length ? `, together with ${paid.length} item(s) it paid (${paid.slice(0, 5).map(x => x.BELNR).join(', ')}${paid.length > 5 ? ', \u2026' : ''})` : ''}.`);
    if (chq) plain.push(`Cheque ${chq.CHECT} issued ${fd(chq.ZALDT)}${chq.VOIDR && chq.VOIDR !== '00' ? ` \u2014 VOIDED (${lab(voidT, chq.VOIDR)}) on ${fd(chq.VOIDD)}` : ''}${valid(chq.BANCD) ? `, cashed ${fd(chq.BANCD)}` : chq.VOIDR && chq.VOIDR !== '00' ? '' : ', not yet cashed'}.`);
    if (h?.STBLG) plain.push(`REVERSED: reversal link to document ${h.STBLG}/${h.STJAH}${h.STGRD ? ` (${lab(stgrdT(c), h.STGRD)})` : ''}.`);
    return { DOCUMENT: belnr, CC: bukrs, YEAR: gjahr, TYPE: lab(blartT(c), l.BLART), PARTNER: `${l.KIND} ${l.PARTNER}`, POSTED: fd(l.BUDAT), AMOUNT: amt(lines.reduce((s, x) => s + n0(x.DMBTR), 0), lc(c, bukrs)), STATUS: lines.some(x => x.OPEN) ? 'Open (on account)' : `Cleared ${fd(l.AUGDT)}`, PAYMENT_RUN: run ? `${fd(run.LAUFD)}/${run.LAUFI} ${run.RZAWE}` : '', CHEQUE: chq ? `${chq.CHECT}${chq.VOIDR && chq.VOIDR !== '00' ? ' (void)' : valid(chq.BANCD) ? ' (cashed)' : ''}` : '', ITEMS_PAID: paid.length, PLAIN: plain.join(' ') };
  });
  return {
    sections: [
      { title: 'Payments and their status in plain language', columns: [['DOCUMENT', 'Payment document'], ['CC', 'Company code'], ['YEAR', 'Year'], ['TYPE', 'Document type'], ['PARTNER', 'Paid to / received from'], ['POSTED', 'Posting date'], ['AMOUNT', 'Amount'], ['STATUS', 'Status'], ['PAYMENT_RUN', 'Payment run'], ['CHEQUE', 'Cheque'], ['ITEMS_PAID', 'Items cleared'], ['PLAIN', 'What it means']], rows, stats: [{ label: 'Payment documents shown', value: fmt(rows.length) }, { label: 'Payment lines in ECC', value: fmt(all.length) }, { label: 'Latest payment', value: fd(maxDate(all, 'BUDAT')) }], note: `Selection: ${reason}. Payment lines = vendor/customer items with a payment posting key (TBSL-XZAHL = X: ${payKeys(c).join(', ')}); live BKPF, REGUH, PAYR and the items each payment cleared (BSAK/BSAD-AUGBL).` },
      { title: 'Items cleared by these payments', columns: [['PAYMENT', 'Payment'], ['CC', 'Company code'], ['DOCUMENT', 'Cleared document'], ['ITEM', 'Item'], ['PARTNER', 'Partner'], ['TYPE', 'Document type'], ['AMOUNT', 'Amount'], ['REFERENCE', 'Reference']], rows: [...paidK, ...paidD].filter(x => !pk.has(x.BSCHL) && x.BELNR !== x.AUGBL).map(x => ({ PAYMENT: x.AUGBL, CC: x.BUKRS, DOCUMENT: x.BELNR, ITEM: x.BUZEI, PARTNER: x.LIFNR || x.KUNNR, TYPE: lab(blartT(c), x.BLART), AMOUNT: amt(n0(x.DMBTR), lc(c, x.BUKRS)), REFERENCE: x.XBLNR })), note: 'Live BSAK/BSAD.', pageSize: 25 }
    ],
    facts: { selection: reason, payments: rows, payment_lines_total: all.length },
    style: 'explain'
  };
}

function findDoc(c: Ctx, belnr: string): Row | undefined {
  return rd(c, `BKPF (document ${belnr})`, 'BKPF', DOC_F, `BELNR = ${quote(pad10(belnr))}`).sort((a, b) => b.GJAHR.localeCompare(a.GJAHR))[0];
}
function docLines(c: Ctx, d: Row): Line[] {
  const out: Line[] = [];
  for (const [t, acct, kind, open] of LINE_SRC) {
    const f = ['BUKRS', 'BELNR', 'GJAHR', 'BUZEI', 'BSCHL', 'SHKZG', 'DMBTR', acct, 'AUGBL', 'AUGDT', 'BUDAT', ...(t === 'BSIS' ? ['XOPVW'] : [])];
    for (const x of rd(c, `${t} lines of ${d.BELNR}`, t, f, `BUKRS = ${quote(d.BUKRS)} AND BELNR = ${quote(d.BELNR)} AND GJAHR = ${quote(d.GJAHR)}`)) out.push({ ...x, SRC: t, KIND: kind, ACCOUNT: x[acct], OPEN: open && (t !== 'BSIS' || x.XOPVW === 'X') });
  }
  return out.sort((a, b) => a.BUZEI.localeCompare(b.BUZEI));
}
function trace(c: Ctx): Built {
  let d: Row | undefined; let reason = '';
  for (const t of tokens(c.query)) { d = findDoc(c, t); if (d) { reason = 'named in the question'; break; } }
  if (!d) {
    const pv = new Set(parkedLines(c).filter(l => l.KIND === 'Vendor').map(l => l.LIFNR));
    const cand = vendorOpen(c).filter(r => pv.has(r.LIFNR) && !payKeys(c).includes(r.BSCHL)).sort((a, b) => b.CPUDT.localeCompare(a.CPUDT))[0]
      || vendorOpen(c).filter(r => !payKeys(c).includes(r.BSCHL)).sort((a, b) => b.CPUDT.localeCompare(a.CPUDT))[0];
    if (cand) { d = findDoc(c, cand.BELNR); if (d && d.BUKRS !== cand.BUKRS) d = rd(c, 'BKPF (selected vendor document)', 'BKPF', DOC_F, `BUKRS = ${quote(cand.BUKRS)} AND BELNR = ${quote(cand.BELNR)} AND GJAHR = ${quote(cand.GJAHR)}`)[0]; }
    reason = 'no document was named, so the most recent open vendor invoice of a vendor that also has parked documents was selected';
  }
  if (!d) return { sections: [], facts: { result: 'No FI document could be selected from live BKPF/BSIK.' } };
  c.upd(AGENT, `Tracing document ${d.BUKRS}/${d.BELNR}/${d.GJAHR} across G/L, vendor/customer items, clearing, payment and parked documents...`);
  const lines = docLines(c, d);
  const vendors = [...new Set(lines.filter(l => l.KIND === 'Vendor').map(l => l.ACCOUNT))];
  const clearDocs = [...new Set(lines.filter(l => l.AUGBL && l.AUGBL !== d!.BELNR).map(l => l.AUGBL))];
  const clearHeads = rdIn(c, 'BKPF (clearing documents)', 'BKPF', DOC_F, 'BELNR', clearDocs, `BUKRS = ${quote(d.BUKRS)}`);
  const runs = rdIn(c, 'REGUH (payment runs of clearing documents)', 'REGUH', ['LAUFD', 'LAUFI', 'ZBUKR', 'VBLNR', 'RZAWE', 'HBKID'], 'VBLNR', clearDocs, `XVORL = ' '`);
  const rev = d.STBLG ? rd(c, 'BKPF (reversal partner)', 'BKPF', DOC_F, `BUKRS = ${quote(d.BUKRS)} AND BELNR = ${quote(d.STBLG)} AND GJAHR = ${quote(d.STJAH)}`)[0] : undefined;
  const pl = parkedLines(c);
  const heads = new Map(parkedHeads(c).map(h => [key(h), h]));
  const parkedRel = [...new Set(pl.filter(l => l.KIND === 'Vendor' && vendors.includes(l.LIFNR)).map(l => `${l.AUSBK}|${l.BELNR}|${l.GJAHR}`))].map(k => heads.get(k)).filter(Boolean) as Row[];
  const parkedRef = d.XBLNR ? parkedHeads(c).filter(h => h.XBLNR === d!.XBLNR && !parkedRel.includes(h)) : [];
  const path: any[] = [
    { STEP: 1, OBJECT: 'FI document (BKPF)', DOCUMENT: objectOf(d), DATE: fd(d.BUDAT), STATUS: bstat(c, d.BSTAT), LINK: reason, DETAIL: `${lab(blartT(c), d.BLART)}, entered ${fd(d.CPUDT)} by ${d.USNAM} with ${d.TCODE}, reference ${d.XBLNR || '-'}` },
    ...lines.map(l => ({ STEP: 2, OBJECT: l.KIND === 'G/L' ? `G/L posting (${l.SRC})` : `${l.KIND} item (${l.SRC})`, DOCUMENT: `${objectOf(l)} item ${l.BUZEI}`, DATE: fd(l.BUDAT), STATUS: l.OPEN ? 'Open' : l.AUGBL ? `Cleared ${fd(l.AUGDT)} by ${l.AUGBL}` : 'Posted (no open-item management)', LINK: 'Line of the document', DETAIL: `Account ${l.ACCOUNT}, key ${l.BSCHL}, ${l.SHKZG === 'S' ? 'debit' : 'credit'} ${amt(n0(l.DMBTR), lc(c, l.BUKRS))}` })),
    ...clearHeads.map(h => { const r = runs.find(x => x.VBLNR === h.BELNR); return { STEP: 3, OBJECT: 'Clearing / payment document', DOCUMENT: objectOf(h), DATE: fd(h.BUDAT), STATUS: bstat(c, h.BSTAT), LINK: 'Cleared lines of the document (AUGBL)', DETAIL: `${lab(blartT(c), h.BLART)} by ${h.USNAM} with ${h.TCODE}${r ? `; payment run ${fd(r.LAUFD)}/${r.LAUFI} method ${r.RZAWE}` : ''}` }; }),
    ...(rev ? [{ STEP: 4, OBJECT: 'Reversal partner', DOCUMENT: objectOf(rev), DATE: fd(rev.BUDAT), STATUS: lab(dom(c, 'BKPF', 'XREVERSAL'), rev.XREVERSAL), LINK: 'BKPF-STBLG', DETAIL: lab(stgrdT(c), d.STGRD || rev.STGRD) }] : []),
    ...[...parkedRel, ...parkedRef].map(h => ({ STEP: 5, OBJECT: 'Parked document (VBKPF)', DOCUMENT: objectOf(h), DATE: fd(h.BUDAT), STATUS: bstat(c, h.BSTAT), LINK: parkedRel.includes(h) ? `Same vendor ${vendors.join(', ')}` : `Same reference ${d!.XBLNR}`, DETAIL: `Parked ${fd(h.CPUDT)} by ${h.USNAM}, ${lab(blartT(c), h.BLART)}, reference ${h.XBLNR || '-'}` }))
  ];
  const deb = lines.filter(l => l.SHKZG === 'S').reduce((s, l) => s + n0(l.DMBTR), 0), cre = lines.filter(l => l.SHKZG === 'H').reduce((s, l) => s + n0(l.DMBTR), 0);
  return {
    sections: [{ title: `Trace of document ${objectOf(d)} across G/L postings, vendor/customer items, clearing and parked documents`, columns: [['STEP', 'Step'], ['OBJECT', 'Object'], ['DOCUMENT', 'Document'], ['DATE', 'Date'], ['STATUS', 'Status'], ['LINK', 'How it is linked'], ['DETAIL', 'Details']], rows: path, stats: [{ label: 'Line items', value: fmt(lines.length) }, { label: 'Debit / credit', value: `${amt(deb, lc(c, d.BUKRS))} / ${amt(cre, lc(c, d.BUKRS))}` }, { label: 'Clearing documents', value: fmt(clearHeads.length) }, { label: 'Related parked documents', value: fmt(parkedRel.length + parkedRef.length) }], note: `Selection: ${reason}. Live BKPF, BSIS/BSAS/BSID/BSAD/BSIK/BSAK, REGUH and VBKPF/VBSEGK.` }],
    facts: { selection: reason, document: docRow(c, d), lines: lines.length, balanced: Math.abs(deb - cre) < 0.005, trace: path.slice(0, 30) },
    style: 'explain'
  };
}

function parkedAnalysis(c: Ctx) {
  return cached(c, 'parkedAnalysis', () => {
    const heads = parkedHeads(c); const pl = parkedLines(c);
    const linesOf = new Map<string, PLine[]>(); for (const l of pl) { const k = `${l.AUSBK}|${l.BELNR}|${l.GJAHR}`; linesOf.set(k, [...(linesOf.get(k) || []), l]); }
    const bk = new Map(rdIn(c, 'BKPF (status of parked documents)', 'BKPF', ['BUKRS', 'BELNR', 'GJAHR', 'BSTAT'], 'BELNR', heads.map(h => h.BELNR)).map(r => [key(r), r]));
    const totals = heads.map(h => (linesOf.get(key(h)) || []).filter(l => l.SHKZG === 'S').reduce((s, l) => s + n0(l.DMBTR), 0));
    const mean = totals.reduce((a, b) => a + b, 0) / (totals.length || 1); const sd = Math.sqrt(totals.reduce((a, b) => a + (b - mean) ** 2, 0) / (totals.length || 1));
    const users = readUsers([...new Set(heads.map(h => h.USNAM))]);
    const rows = heads.map((h, i) => {
      const ls = linesOf.get(key(h)) || []; const deb = totals[i]; const cre = ls.filter(l => l.SHKZG === 'H').reduce((s, l) => s + n0(l.DMBTR), 0);
      const b = bk.get(key(h)); const issues: string[] = []; const cur = lc(c, h.BUKRS) || h.HWAER;
      if (!ls.length) issues.push('Missing data: no line items');
      if (ls.length && Math.abs(deb - cre) >= 0.01) issues.push(`Not balanced: difference ${amt(deb - cre, cur)}`);
      if (ls.length && deb === 0 && cre === 0) issues.push('Unusual value: zero amount');
      if (sd && deb > mean + 3 * sd) issues.push(`Unusual value: ${amt(deb, cur)} is above the parked-document average + 3 std dev (${amt(mean + 3 * sd, cur)})`);
      if (ls.some(l => l.KIND === 'Vendor' || l.KIND === 'Customer') && !h.XBLNR) issues.push('Missing data: no reference (invoice number) on a vendor/customer document');
      if (!valid(h.BUDAT)) issues.push('Missing data: no posting date');
      if (!b) issues.push('Inconsistent status: no BKPF header for the parked document');
      else if (!['V', 'W'].includes(b.BSTAT)) issues.push(`Inconsistent status: BKPF status is ${bstat(c, b.BSTAT)} but the document is still in the parking tables`);
      if (h.XPRFG && ls.length && Math.abs(deb - cre) >= 0.01) issues.push(`Inconsistent status: flagged "${fieldText('VBKPF', 'XPRFG')}" but not balanced`);
      if (h.XFRGE && valid(h.CPUDT) && days(h.CPUDT, c.now.date) > 30) issues.push(`Inconsistent status: "${fieldText('VBKPF', 'XFRGE')}" set but still not posted after ${fmt(days(h.CPUDT, c.now.date))} days`);
      const u = users.get(h.USNAM);
      if (!u) issues.push(`Parked by ${h.USNAM}, who no longer exists in USR02`);
      return { DOCUMENT: h.BELNR, CC: h.BUKRS, YEAR: h.GJAHR, TYPE: lab(blartT(c), h.BLART), PARKED: fd(h.CPUDT), AGE_DAYS: valid(h.CPUDT) ? days(h.CPUDT, c.now.date) : '', BY: h.USNAM, TCODE: h.TCODE, POSTING_DATE: fd(h.BUDAT), LINES: ls.length, DEBIT: amt(deb, cur), CREDIT: amt(cre, cur), REFERENCE: h.XBLNR, FLAGS: [h.XPRFG && fieldText('VBKPF', 'XPRFG'), h.XFRGE && fieldText('VBKPF', 'XFRGE'), h.XWFFR && fieldText('VBKPF', 'XWFFR')].filter(Boolean).join(', '), ISSUES: issues.join('; ') };
    });
    return { heads, pl, linesOf, rows, mean, sd };
  });
}
const PARKED_COLS: [string, string][] = [['DOCUMENT', 'Parked document'], ['CC', 'Company code'], ['YEAR', 'Year'], ['TYPE', 'Document type'], ['PARKED', 'Parked on'], ['AGE_DAYS', 'Age (days)'], ['BY', 'Parked by'], ['TCODE', 'Transaction'], ['POSTING_DATE', 'Posting date'], ['LINES', 'Lines'], ['DEBIT', 'Debit'], ['CREDIT', 'Credit'], ['REFERENCE', 'Reference'], ['FLAGS', 'Workflow flags'], ['ISSUES', 'Issues']];
function parkedIssues(c: Ctx): Built {
  const a = parkedAnalysis(c);
  const flagged = a.rows.filter(r => r.ISSUES).sort((x, y) => n0(y.AGE_DAYS) - n0(x.AGE_DAYS));
  const cat = countBy(flagged.flatMap(r => r.ISSUES.split('; ').map(i => i.replace(/: .*$/, ': ' + i.split(': ')[1]?.replace(/ \d.*$|difference .*$|[\d,.]+ [A-Z]{3}.*$/, '').trim()).replace(/: $/, '').replace(/Parked by \S+,/, 'Parked by a user'))), x => x);
  return {
    sections: [
      { title: 'Parked documents with unusual values, missing data or inconsistent statuses', columns: PARKED_COLS, rows: flagged, stats: [{ label: 'Parked documents', value: fmt(a.heads.length) }, { label: 'Parked line items', value: fmt(a.pl.length) }, { label: 'With issues', value: fmt(flagged.length) }, { label: 'Oldest parked', value: `${fmt(Math.max(0, ...a.rows.map(r => n0(r.AGE_DAYS))))} days` }], note: `Live VBKPF and VBSEGS/VBSEGD/VBSEGK/VBSEGA (all records), checked against BKPF status and USR02. Outlier rule: debit total above mean + 3 std dev of all parked documents (mean ${a.mean.toFixed(2)}). Flag texts are the ECC field texts. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Issues by type', columns: [['ISSUE', 'Issue'], ['COUNT', 'Documents']], rows: [...cat.entries()].sort((x, y) => y[1] - x[1]).map(([k, v]) => ({ ISSUE: k, COUNT: v })), note: 'Live VBKPF/VBSEG*/BKPF/USR02.' }
    ],
    facts: { parked: a.heads.length, with_issues: flagged.length, by_issue: Object.fromEntries(cat), examples: flagged.slice(0, 12) }
  };
}

function reversalPairs(c: Ctx) {
  return cached(c, 'revPairs', () => {
    const revs = reversals(c);
    const byKey = new Map(revs.map(r => [key(r), r]));
    const missing = revs.filter(r => !byKey.has(`${r.BUKRS}|${r.STBLG}|${r.STJAH}`));
    const extra = new Map(rdIn(c, 'BKPF (reversal partners not flagged)', 'BKPF', DOC_F, 'BELNR', missing.map(r => r.STBLG)).map(r => [key(r), r]));
    const partner = (r: Row) => byKey.get(`${r.BUKRS}|${r.STBLG}|${r.STJAH}`) || extra.get(`${r.BUKRS}|${r.STBLG}|${r.STJAH}`);
    const isRev = (r: Row, p?: Row) => r.XREVERSAL === '2' || (!r.XREVERSAL && !!p && `${r.CPUDT}${r.CPUTM}` > `${p.CPUDT}${p.CPUTM}`);
    const seen = new Set<string>(); const pairs: { orig: Row; rev?: Row; broken?: string }[] = [];
    for (const r of revs) {
      if (seen.has(key(r))) continue;
      const p = partner(r);
      seen.add(key(r)); if (p) seen.add(key(p));
      if (!p) { pairs.push({ orig: r, broken: `Link to ${r.STBLG}/${r.STJAH} points to a document that does not exist` }); continue; }
      const [orig, rev] = isRev(r, p) ? [p, r] : [r, p];
      pairs.push({ orig, rev, broken: p.STBLG !== r.BELNR ? `Links are not reciprocal (${r.BELNR} \u2192 ${r.STBLG}, but ${p.BELNR} \u2192 ${p.STBLG || 'nothing'})` : undefined });
    }
    return { revs, pairs };
  });
}
function reversalAttention(c: Ctx): Built {
  const { revs, pairs } = reversalPairs(c);
  const openKeys = new Set([...vendorOpen(c), ...customerOpen(c)].map(key));
  const users = readUsers([...new Set(revs.map(r => r.USNAM))]);
  let rows = pairs.map(p => {
    const f: { t: string; w: number }[] = [];
    if (p.broken) f.push({ t: p.broken, w: 3 });
    if (openKeys.has(key(p.orig))) f.push({ t: 'Reversed document still has open customer/vendor items (not cleared with its reversal)', w: 3 });
    if (p.rev && openKeys.has(key(p.rev))) f.push({ t: 'Reversal document still has open customer/vendor items', w: 3 });
    const reason = p.rev?.STGRD || p.orig.STGRD;
    if (/closed period/i.test(stgrdT(c).get(reason) || '')) f.push({ t: `Reversed in a closed period (${lab(stgrdT(c), reason)})`, w: 2 });
    if (p.rev && !p.rev.STGRD) f.push({ t: 'No reversal reason recorded', w: 1 });
    if (p.rev && p.rev.MONAT !== p.orig.MONAT || p.rev && p.rev.GJAHR !== p.orig.GJAHR) f.push({ t: `Reversal posted in a different period (${p.orig.GJAHR}/${p.orig.MONAT} \u2192 ${p.rev!.GJAHR}/${p.rev!.MONAT})`, w: 1 });
    if (p.rev && days(p.rev.CPUDT, c.now.date) <= 30) f.push({ t: 'Reversed within the last 30 days', w: 2 });
    if (p.rev && !users.has(p.rev.USNAM)) f.push({ t: `Reversed by ${p.rev.USNAM}, who no longer exists in USR02`, w: 1 });
    const score = f.reduce((s, x) => s + x.w, 0);
    const top = Math.max(0, ...f.map(x => x.w));
    return { PRIORITY: top >= 3 ? 'High' : top >= 2 ? 'Medium' : 'Low', SCORE: score, CC: p.orig.BUKRS, ORIGINAL: `${p.orig.BELNR}/${p.orig.GJAHR}`, ORIG_TYPE: lab(blartT(c), p.orig.BLART), ORIG_POSTED: fd(p.orig.BUDAT), REVERSAL: p.rev ? `${p.rev.BELNR}/${p.rev.GJAHR}` : '', REV_POSTED: fd(p.rev?.BUDAT || ''), REVERSED_BY: p.rev?.USNAM || '', TCODE: p.rev?.TCODE || '', REASON: lab(stgrdT(c), reason), FINDINGS: f.map(x => x.t).join('; ') };
  }).filter(r => r.FINDINGS);
  const low = rows.filter(r => r.PRIORITY === 'Low').length;
  rows = rows.filter(r => r.PRIORITY !== 'Low').sort((a, b) => b.SCORE - a.SCORE || b.REV_POSTED.localeCompare(a.REV_POSTED));
  const cat = countBy(rows.flatMap(r => r.FINDINGS.split('; ').map(x => x.replace(/ \(.*$/, '').replace(/ by \S+, who/, ' by a user who').replace(/ to \S+ points/, ' points').replace(/^Links are not reciprocal.*/, 'Links are not reciprocal'))), x => x);
  return {
    sections: [
      { title: 'Reversals that need business or technical attention', columns: [['PRIORITY', 'Priority'], ['CC', 'Company code'], ['ORIGINAL', 'Reversed document'], ['ORIG_TYPE', 'Type'], ['ORIG_POSTED', 'Posted'], ['REVERSAL', 'Reversal document'], ['REV_POSTED', 'Reversal posted'], ['REVERSED_BY', 'Reversed by'], ['TCODE', 'Transaction'], ['REASON', 'Reason'], ['FINDINGS', 'Why it needs attention']], rows: rows.slice(0, 1000), stats: [{ label: 'Reversal pairs', value: fmt(pairs.length) }, { label: 'Needing attention (High/Medium)', value: fmt(rows.length) }, { label: 'High priority', value: fmt(rows.filter(r => r.PRIORITY === 'High').length) }, { label: 'Low-priority findings only (not listed)', value: fmt(low) }, { label: 'Latest reversal', value: fd(maxDate(revs.filter(r => r.XREVERSAL === '2'), 'CPUDT')) }], note: `Every reversal link in live BKPF (STBLG/STJAH/XREVERSAL, reasons T041CT), checked against open items in BSID/BSIK and users in USR02. Priority rule (stated, not AI), by the most serious finding: High = broken link or open items left; Medium = closed period or reversed in the last 30 days; pairs with only low findings (no reason, other period, user deleted) are counted but not listed. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Reversal pairs']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ FINDING: k, COUNT: v })), note: 'Live BKPF/BSID/BSIK/USR02.' }
    ],
    facts: { pairs: pairs.length, attention: rows.length, high: rows.filter(r => r.PRIORITY === 'High').length, low_only_not_listed: low, by_finding: Object.fromEntries(cat), top: rows.slice(0, 12) }
  };
}

function assetData(c: Ctx) {
  return cached(c, 'assets', () => {
    c.upd(AGENT, 'Reading asset master and asset documents (ANLA, ANLZ, ANEK, ANEP)...');
    const anla = new Map(rd(c, 'ANLA (asset master)', 'ANLA', ['BUKRS', 'ANLN1', 'ANLN2', 'ANLKL', 'TXT50', 'AKTIV', 'DEAKT', 'ZUGDT', 'ERDAT', 'ERNAM', 'XSPEB', 'XLOEV', 'INVNR', 'VBUND'], '').map(r => [`${r.BUKRS}|${r.ANLN1}|${r.ANLN2}`, r]));
    const anlz = new Map<string, Row>(); for (const z of rd(c, 'ANLZ (asset organisational assignment)', 'ANLZ', ['BUKRS', 'ANLN1', 'ANLN2', 'BDATU', 'ADATU', 'KOSTL', 'WERKS', 'GSBER'], '')) { const k = `${z.BUKRS}|${z.ANLN1}|${z.ANLN2}`; if (!anlz.has(k) || z.BDATU > anlz.get(k)!.BDATU) anlz.set(k, z); }
    const anek = rd(c, 'ANEK (asset document headers)', 'ANEK', ['BUKRS', 'ANLN1', 'ANLN2', 'GJAHR', 'LNRAN', 'BELNR', 'BUZEI', 'BLDAT', 'BUDAT', 'BZDAT', 'CPUDT', 'USNAM', 'TCODE', 'STBLG', 'STJAH', 'AWTYP', 'XBLNR', 'SGTXT', 'VBUND', 'MONAT'], '');
    const anep = new Map<string, Row>(); for (const p of rd(c, 'ANEP (asset line items)', 'ANEP', ['BUKRS', 'ANLN1', 'ANLN2', 'GJAHR', 'LNRAN', 'AFABE', 'BWASL', 'ANBTR', 'BZDAT', 'BELNR'], '')) { const k = `${p.BUKRS}|${p.ANLN1}|${p.ANLN2}|${p.GJAHR}|${p.LNRAN}`; if (!anep.has(k) || p.AFABE < anep.get(k)!.AFABE) anep.set(k, p); }
    const latest = maxDate(anek, 'BUDAT'); const from = addDays(c.now.date, -89);
    const inWin = anek.filter(e => e.BUDAT >= from && e.BUDAT <= c.now.date);
    const scope = inWin.length ? inWin : anek.filter(e => latest && e.BUDAT >= addDays(latest, -89));
    const scopeLabel = inWin.length ? `last 90 days (${fd(from)}\u2013${fd(c.now.date)})` : `no asset postings in the last 90 days; the latest 90 days with asset postings are used (${fd(addDays(latest, -89))}\u2013${fd(latest)})`;
    const dupKey = countBy(anek, e => { const p = anep.get(`${e.BUKRS}|${e.ANLN1}|${e.ANLN2}|${e.GJAHR}|${e.LNRAN}`); return `${e.BUKRS}|${e.ANLN1}|${e.ANLN2}|${p?.BWASL}|${p?.ANBTR}|${e.BZDAT}`; });
    const rows = scope.map(e => {
      const ak = `${e.BUKRS}|${e.ANLN1}|${e.ANLN2}`; const a = anla.get(ak); const z = anlz.get(ak); const p = anep.get(`${ak}|${e.GJAHR}|${e.LNRAN}`);
      const issues: string[] = [];
      if (!a) issues.push('Asset master missing');
      if (e.STBLG) issues.push('Asset transaction reversed');
      if (a && valid(a.DEAKT) && e.BZDAT > a.DEAKT) issues.push('Posting after the asset was deactivated');
      if (a && valid(a.AKTIV) && valid(e.BZDAT) && e.BZDAT < a.AKTIV) issues.push('Value date before the capitalization date');
      if (a && !valid(a.AKTIV)) issues.push('Asset has postings but no capitalization date');
      if (a && (a.XSPEB || a.XLOEV)) issues.push('Posting on an asset blocked or marked for deletion');
      if ((dupKey.get(`${ak}|${p?.BWASL}|${p?.ANBTR}|${e.BZDAT}`) || 0) > 1) issues.push('Possible duplicate (same asset, transaction type, amount and value date)');
      return { CC: e.BUKRS, ASSET: `${e.ANLN1}-${e.ANLN2}`, DESCRIPTION: a?.TXT50 || '', CLASS: lab(anlklT(c), a?.ANLKL || ''), COST_CENTER: z?.KOSTL || '', PLANT: z?.WERKS || '', BUS_AREA: z?.GSBER || '', ASSET_DOC: `${e.GJAHR}/${e.LNRAN}`, FI_DOC: e.BELNR, TTYPE: lab(bwaslT(c), p?.BWASL || ''), AMOUNT: p ? amt(n0(p.ANBTR), lc(c, e.BUKRS)) : '', AREA: p?.AFABE || '', POSTED: fd(e.BUDAT), VALUE_DATE: fd(e.BZDAT), ENTERED: fd(e.CPUDT), USER: e.USNAM, TCODE: e.TCODE, CAPITALIZED: fd(a?.AKTIV || ''), DEACTIVATED: fd(a?.DEAKT || ''), REVERSAL: e.STBLG ? `${e.STBLG}/${e.STJAH}` : '', ISSUES: issues.join('; ') };
    });
    return { anla, anek, scope, scopeLabel, rows, latest };
  });
}
const ASSET_COLS: [string, string][] = [['CC', 'Company code'], ['ASSET', 'Asset'], ['DESCRIPTION', 'Description'], ['CLASS', 'Asset class'], ['COST_CENTER', 'Cost center'], ['PLANT', 'Plant'], ['BUS_AREA', 'Business area'], ['ASSET_DOC', 'Asset doc (year/seq.)'], ['FI_DOC', 'Document'], ['TTYPE', 'Transaction type'], ['AMOUNT', 'Amount'], ['AREA', 'Depr. area'], ['POSTED', 'Posting date'], ['VALUE_DATE', 'Value date'], ['ENTERED', 'Entered'], ['USER', 'User'], ['TCODE', 'Transaction'], ['CAPITALIZED', 'Capitalized'], ['DEACTIVATED', 'Deactivated'], ['REVERSAL', 'Reversal'], ['ISSUES', 'Issues']];
function assetsProblems(c: Ctx): Built {
  const a = assetData(c);
  const flagged = a.rows.filter(r => r.ISSUES);
  const groups = new Map<string, { n: number; assets: Set<string>; first: string; last: string; classes: Map<string, number> }>();
  for (const r of flagged) for (const i of r.ISSUES.split('; ')) { const g = groups.get(i) || { n: 0, assets: new Set(), first: r.POSTED, last: r.POSTED, classes: new Map() }; g.n++; g.assets.add(`${r.CC}/${r.ASSET}`); if (r.POSTED < g.first) g.first = r.POSTED; if (r.POSTED > g.last) g.last = r.POSTED; g.classes.set(r.CLASS, (g.classes.get(r.CLASS) || 0) + 1); groups.set(i, g); }
  const rec = [...groups.entries()].map(([k, g]) => ({ PROBLEM: k, OCCURRENCES: g.n, ASSETS: g.assets.size, RECURRING: g.n > 1 ? 'Yes' : 'No', FIRST: g.first, LAST: g.last, CLASSES: [...g.classes.entries()].sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k2, v]) => `${k2} (${v})`).join(', ') })).sort((x, y) => y.OCCURRENCES - x.OCCURRENCES);
  return {
    sections: [
      { title: 'Recurring fixed-asset problems', columns: [['PROBLEM', 'Problem'], ['OCCURRENCES', 'Occurrences'], ['ASSETS', 'Assets'], ['RECURRING', 'Recurring'], ['FIRST', 'First'], ['LAST', 'Last'], ['CLASSES', 'Main asset classes']], rows: rec, stats: [{ label: 'Asset documents in scope', value: fmt(a.scope.length) }, { label: 'With problems', value: fmt(flagged.length) }, { label: 'Assets (all)', value: fmt(a.anla.size) }, { label: 'Latest asset posting', value: fd(a.latest) }], note: `Scope: ${a.scopeLabel}. Live ANEK/ANEP checked against ANLA (capitalization, deactivation, blocks) and ANLZ; transaction types from TABWT, classes from ANKT. "Recurring" = the same problem occurs more than once. ECC date ${fd(c.now.date)}.` },
      { title: 'Asset documents with problems', columns: ASSET_COLS, rows: flagged, note: 'Live ANEK/ANEP/ANLA/ANLZ.', pageSize: 25 }
    ],
    facts: { scope: a.scopeLabel, documents_in_scope: a.scope.length, with_problems: flagged.length, recurring: rec, examples: flagged.slice(0, 10) }
  };
}
function assetsEvidence(c: Ctx): Built {
  const a = assetData(c);
  return {
    sections: [
      { title: 'Fixed-asset documents with numbers, statuses, dates and organisational fields', columns: ASSET_COLS, rows: a.rows, stats: [{ label: 'Asset documents in scope', value: fmt(a.scope.length) }, { label: 'Assets involved', value: fmt(new Set(a.rows.map(r => `${r.CC}/${r.ASSET}`)).size) }, { label: 'Latest asset posting', value: fd(a.latest) }], note: `Scope: ${a.scopeLabel}. Source evidence: ANEK (asset document header: document, dates, user, transaction, reversal), ANEP (transaction type, amount, depreciation area), ANLA (asset master: class, capitalization/deactivation), ANLZ (cost center, plant, business area), TABWT/ANKT texts.`, pageSize: 25 },
      { title: 'Source tables read for this answer', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads.filter(r => /^(ANLA|ANLZ|ANEK|ANEP|TABWT|ANKT)/.test(r.SOURCE)), note: 'Each read was executed just now.' }
    ],
    facts: { scope: a.scopeLabel, documents: a.rows.length, rows: a.rows.slice(0, 15), sources: c.reads.slice(0, 12) }
  };
}

function aging(c: Ctx, errorMode: boolean): Built {
  if (errorMode) c.soft = true;
  const f = parseFilters(c);
  const keyDate = f.keyDate || c.now.date;
  const filt = (r: Row) => (!f.bukrs || r.BUKRS === f.bukrs) && (!f.gsber || r.GSBER === f.gsber) && (!f.range || (r.BUDAT >= f.range.from && r.BUDAT <= f.range.to));
  const cust = customerOpen(c).filter(r => filt(r) && (!f.kunnr || r.KUNNR === pad10(f.kunnr)) && !f.lifnr);
  const vend = vendorOpen(c).filter(r => filt(r) && (!f.lifnr || r.LIFNR === pad10(f.lifnr)) && !f.kunnr);
  const grp = new Map<string, any>(); const partners = new Map<string, any>();
  const add = (r: Row, koart: 'D' | 'K') => {
    const due = dueDate(r, koart); const od = due < keyDate ? days(due, keyDate) : 0; const b = bucket(od); const v = signed(r, koart); const cur = lc(c, r.BUKRS);
    const k = `${koart}|${r.BUKRS}|${cur}`; const g = grp.get(k) || { TYPE: koart === 'D' ? 'Customers (receivables)' : 'Vendors (payables)', CC: r.BUKRS, CURRENCY: cur, ITEMS: 0, TOTAL: 0, ...Object.fromEntries(BUCKETS.map(x => [x, 0])) };
    g.ITEMS++; g.TOTAL += v; g[b] += v; grp.set(k, g);
    const pk = `${koart}|${r.BUKRS}|${koart === 'D' ? r.KUNNR : r.LIFNR}`; const p = partners.get(pk) || { TYPE: koart === 'D' ? 'Customer' : 'Vendor', PARTNER: koart === 'D' ? r.KUNNR : r.LIFNR, CC: r.BUKRS, CURRENCY: cur, OVERDUE: 0, TOTAL: 0, MAX_DAYS: 0, ITEMS: 0 };
    p.ITEMS++; p.TOTAL += v; if (od > 0) { p.OVERDUE += v; p.MAX_DAYS = Math.max(p.MAX_DAYS, od); } partners.set(pk, p);
  };
  for (const r of cust) add(r, 'D'); for (const r of vend) add(r, 'K');
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const rows = [...grp.values()].sort((a, b) => a.TYPE.localeCompare(b.TYPE) || a.CC.localeCompare(b.CC)).map(g => Object.fromEntries(Object.entries(g).map(([k, v]) => [k, typeof v === 'number' && k !== 'ITEMS' ? r2(v) : v])) as Record<string, string | number>);
  const top = [...partners.values()].filter(p => p.OVERDUE).sort((a, b) => Math.abs(b.OVERDUE) - Math.abs(a.OVERDUE)).slice(0, 20).map(p => ({ ...p, OVERDUE: r2(p.OVERDUE), TOTAL: r2(p.TOTAL) }));
  const applied = [f.bukrs && `company code ${f.bukrs}`, f.gsber && `business area ${f.gsber}`, f.range && `posting date ${fd(f.range.from)}\u2013${fd(f.range.to)}`, f.kunnr && `customer ${f.kunnr}`, f.lifnr && `vendor ${f.lifnr}`].filter(Boolean).join(', ');
  const plantNote = f.werks ? ` A plant (${f.werks}) was named, but FI open items carry no plant field, so no plant filter could be applied.` : '';
  const sections: Section[] = [
    { title: `Aging balances by company code (key date ${fd(keyDate)})`, columns: [['TYPE', 'Account type'], ['CC', 'Company code'], ['CURRENCY', 'Currency'], ['ITEMS', 'Items'], ...BUCKETS.map(b => [b, b] as [string, string]), ['TOTAL', 'Balance']], rows, stats: [{ label: 'Customer open items', value: fmt(cust.length) }, { label: 'Vendor open items', value: fmt(vend.length) }, { label: 'Filters', value: applied || 'none' }, { label: 'Key date', value: fd(keyDate) }], note: `Live BSID/BSIK, every open item matching the filters (${applied || 'none named \u2014 add a company code, business area, posting-date range, customer or vendor to filter'}). Days overdue = key date minus net due date (baseline + last payment-term period). Customer balances debit +; vendor balances credit +; local currency per company code (T001), not converted.${plantNote}`, pageSize: 25 },
    { title: 'Top 20 customers and vendors by overdue balance', columns: [['TYPE', 'Type'], ['PARTNER', 'Customer / vendor'], ['CC', 'Company code'], ['CURRENCY', 'Currency'], ['ITEMS', 'Open items'], ['OVERDUE', 'Overdue balance'], ['MAX_DAYS', 'Oldest overdue (days)'], ['TOTAL', 'Total balance']], rows: top, note: 'Live BSID/BSIK.' }
  ];
  if (errorMode || c.reads.some(r => r.RESULT.startsWith('ERROR'))) sections.unshift({ title: 'Retrieval result per ECC source', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result returned by ECC']], rows: c.reads, note: 'Each read was executed just now; any error is SAP\'s own exception text, not a guess.' });
  return { sections, style: errorMode ? 'retrieval' as any : 'facts', facts: { retrieval_result: c.reads.some(r => r.RESULT.startsWith('ERROR')) ? 'Some ECC reads failed \u2014 see the errors' : `All ${c.reads.length} ECC reads succeeded \u2014 no connection, authorization, configuration or object error occurred`, retrieval: c.reads, key_date: fd(keyDate), filters: applied || 'none', plant_note: plantNote.trim(), aging: rows.slice(0, 30), top_overdue: top.slice(0, 10) } };
}

function icData(c: Ctx) {
  return cached(c, 'ic', () => {
    const comp = companies(c);
    const t880 = new Map(rd(c, 'T880 (companies / trading partners)', 'T880', ['RCOMP', 'NAME1'], '').map(r => [r.RCOMP, r.NAME1]));
    const gl = rd(c, 'BSIS (G/L items with trading partner)', 'BSIS', ['BUKRS', 'BELNR', 'GJAHR', 'BUZEI', 'HKONT', 'BUDAT', 'BLART', 'SHKZG', 'DMBTR', 'VBUND', 'XOPVW', 'ZFBDT'], `VBUND <> ' '`);
    type It = { SRC: string; KIND: string; CC: string; COMPANY: string; PARTNER: string; ACCOUNT: string; DOC: string; POSTED: string; DUE: string; OD: number; AMOUNT: number; CUR: string; OPEN: boolean };
    const items: It[] = [];
    for (const r of customerOpen(c).filter(x => x.VBUND)) { const due = dueDate(r, 'D'); items.push({ SRC: 'BSID', KIND: 'Receivable', CC: r.BUKRS, COMPANY: comp.get(r.BUKRS)?.RCOMP || '', PARTNER: r.VBUND, ACCOUNT: r.KUNNR, DOC: objectOf(r), POSTED: r.BUDAT, DUE: due, OD: due < c.now.date ? days(due, c.now.date) : 0, AMOUNT: signed(r, 'D'), CUR: lc(c, r.BUKRS), OPEN: true }); }
    for (const r of vendorOpen(c).filter(x => x.VBUND)) { const due = dueDate(r, 'K'); items.push({ SRC: 'BSIK', KIND: 'Payable', CC: r.BUKRS, COMPANY: comp.get(r.BUKRS)?.RCOMP || '', PARTNER: r.VBUND, ACCOUNT: r.LIFNR, DOC: objectOf(r), POSTED: r.BUDAT, DUE: due, OD: due < c.now.date ? days(due, c.now.date) : 0, AMOUNT: -signed(r, 'K'), CUR: lc(c, r.BUKRS), OPEN: true }); }
    for (const r of gl) items.push({ SRC: 'BSIS', KIND: r.XOPVW === 'X' ? 'G/L open item' : 'G/L posting', CC: r.BUKRS, COMPANY: comp.get(r.BUKRS)?.RCOMP || '', PARTNER: r.VBUND, ACCOUNT: r.HKONT, DOC: objectOf(r), POSTED: r.BUDAT, DUE: '', OD: 0, AMOUNT: signed(r, 'S'), CUR: lc(c, r.BUKRS), OPEN: r.XOPVW === 'X' });
    const pairs = new Map<string, { A: string; B: string; CUR: string; NET: number; N: number; MAXOD: number }>();
    for (const i of items) { const k = `${i.COMPANY}|${i.PARTNER}|${i.CUR}`; const p = pairs.get(k) || { A: i.COMPANY, B: i.PARTNER, CUR: i.CUR, NET: 0, N: 0, MAXOD: 0 }; p.NET += i.AMOUNT; p.N++; p.MAXOD = Math.max(p.MAXOD, i.OD); pairs.set(k, p); }
    const amounts = [...pairs.values()].map(p => Math.abs(p.NET)).sort((a, b) => a - b); const q3 = amounts[Math.floor(amounts.length * 0.75)] || 0;
    const pairRows = [...pairs.values()].map(p => {
      const back = [...pairs.values()].filter(x => x.A === p.B && x.B === p.A);
      const sameCur = back.find(x => x.CUR === p.CUR);
      const f: { t: string; w: number }[] = [];
      if (!p.A) f.push({ t: 'Company code has no company (T001-RCOMP) \u2014 cannot be reconciled', w: 3 });
      if (!t880.has(p.B)) f.push({ t: `Trading partner ${p.B} does not exist in T880`, w: 3 });
      if (!back.length) f.push({ t: 'No counterpart balance in the partner company', w: 3 });
      else if (sameCur && Math.abs(p.NET + sameCur.NET) >= 0.01) f.push({ t: `Mismatch with partner: ${amt(p.NET, p.CUR)} vs ${amt(sameCur.NET, sameCur.CUR)} (difference ${amt(p.NET + sameCur.NET, p.CUR)})`, w: 2 });
      else if (!sameCur) f.push({ t: `Partner balance is in ${back.map(x => x.CUR).join('/')}, not ${p.CUR}: needs translation before matching`, w: 1 });
      if (p.MAXOD > 365) f.push({ t: `Oldest item overdue ${fmt(p.MAXOD)} days`, w: 3 }); else if (p.MAXOD > 90) f.push({ t: `Oldest item overdue ${fmt(p.MAXOD)} days`, w: 2 }); else if (p.MAXOD > 0) f.push({ t: `Overdue ${fmt(p.MAXOD)} days`, w: 1 });
      if (Math.abs(p.NET) >= q3 && q3 > 0) f.push({ t: 'Balance in the top quarter of intercompany balances', w: 2 });
      const score = f.reduce((s, x) => s + x.w, 0);
      return { RISK: score >= 6 ? 'High' : score >= 3 ? 'Medium' : 'Low', SCORE: score, COMPANY: `${p.A} ${t880.get(p.A) || ''}`.trim(), PARTNER: `${p.B} ${t880.get(p.B) || ''}`.trim(), CURRENCY: p.CUR, BALANCE: Math.round(p.NET * 100) / 100, ITEMS: p.N, OLDEST_OVERDUE: p.MAXOD, FINDINGS: f.map(x => x.t).join('; ') };
    }).sort((a, b) => b.SCORE - a.SCORE || Math.abs(b.BALANCE) - Math.abs(a.BALANCE));
    const bvor = rd(c, 'BVOR (cross-company transactions)', 'BVOR', ['BVORG', 'BUKRS', 'BELNR', 'GJAHR'], '');
    const bk = new Map(rdIn(c, 'BKPF (cross-company documents)', 'BKPF', DOC_F, 'BVORG', [...new Set(bvor.map(b => b.BVORG))]).map(r => [key(r), r]));
    const openKeys = new Set([...customerOpen(c), ...vendorOpen(c)].map(key));
    const cc = [...new Set(bvor.map(b => b.BVORG))].map(g => {
      const mem = bvor.filter(b => b.BVORG === g); const docs = mem.map(m => bk.get(key(m)));
      const f: string[] = [];
      if (docs.some(d => !d)) f.push('Member document missing in BKPF');
      const rev = docs.filter(d => d?.STBLG).length;
      if (rev && rev < docs.length) f.push(`Reversed in ${rev} of ${docs.length} company codes only`);
      const op = mem.filter(m => openKeys.has(key(m))).length;
      if (op && op < mem.length) f.push(`Open items in ${op} of ${mem.length} company codes, cleared in the others`);
      return { RISK: f.some(x => /missing|Reversed/.test(x)) ? 'High' : f.length ? 'Medium' : 'Low', CROSS_CC: g, DOCUMENTS: mem.map(m => `${m.BUKRS}/${m.BELNR}/${m.GJAHR}`).join(', '), POSTED: fd(docs.find(Boolean)?.BUDAT || ''), USER: docs.find(Boolean)?.USNAM || '', FINDINGS: f.join('; ') };
    }).sort((a, b) => (a.RISK === b.RISK ? 0 : a.RISK === 'High' ? -1 : b.RISK === 'High' ? 1 : a.RISK === 'Medium' ? -1 : 1));
    const topItems = items.filter(i => i.OPEN).sort((a, b) => b.OD - a.OD || Math.abs(b.AMOUNT) - Math.abs(a.AMOUNT)).slice(0, 200).map(i => ({ SOURCE: i.SRC, TYPE: i.KIND, CC: i.CC, COMPANY: i.COMPANY, PARTNER: i.PARTNER, ACCOUNT: i.ACCOUNT, DOCUMENT: i.DOC, POSTED: fd(i.POSTED), DUE: fd(i.DUE), OVERDUE_DAYS: i.OD, AMOUNT: amt(i.AMOUNT, i.CUR) }));
    return { items, pairRows, cc, topItems, bvor };
  });
}
function icRisk(c: Ctx, recommend: boolean): Built {
  const d = icData(c);
  return {
    sections: [
      { title: 'Intercompany balances by company and trading partner, ranked by risk', columns: [['RISK', 'Risk'], ['SCORE', 'Score'], ['COMPANY', 'Company'], ['PARTNER', 'Trading partner'], ['CURRENCY', 'Currency'], ['BALANCE', 'Net balance (receivable +)'], ['ITEMS', 'Items'], ['OLDEST_OVERDUE', 'Oldest overdue (days)'], ['FINDINGS', 'Why']], rows: d.pairRows, stats: [{ label: 'Items with trading partner', value: fmt(d.items.length) }, { label: 'Company / partner balances', value: fmt(d.pairRows.length) }, { label: 'High risk', value: fmt(d.pairRows.filter(r => r.RISK === 'High').length) }, { label: 'Cross-company transactions', value: fmt(d.cc.length) }], note: `Live BSID/BSIK (open items) and BSIS (G/L items) with trading partner (VBUND), companies from T001-RCOMP/T880. Each balance is compared with the partner's balance towards this company. Risk score is rule-based (stated, not AI): no counterpart 3, mismatch 2, overdue >365 days 3 / >90 days 2 / any 1, top-quarter balance 2, unknown partner 3; High \u2265 6, Medium \u2265 3. ECC date ${fd(c.now.date)}.` },
      { title: 'Cross-company transactions (BVOR) and their consistency', columns: [['RISK', 'Risk'], ['CROSS_CC', 'Cross-company no.'], ['DOCUMENTS', 'Documents (CC/no./year)'], ['POSTED', 'Posted'], ['USER', 'User'], ['FINDINGS', 'Findings']], rows: d.cc, note: 'Live BVOR/BKPF/BSID/BSIK.', pageSize: 25 },
      { title: 'Open intercompany items (oldest first)', columns: [['SOURCE', 'Table'], ['TYPE', 'Type'], ['CC', 'Company code'], ['COMPANY', 'Company'], ['PARTNER', 'Trading partner'], ['ACCOUNT', 'Account'], ['DOCUMENT', 'Document'], ['POSTED', 'Posted'], ['DUE', 'Due'], ['OVERDUE_DAYS', 'Days overdue'], ['AMOUNT', 'Amount']], rows: d.topItems, note: 'Live BSID/BSIK/BSIS.', pageSize: 25 }
    ],
    facts: { items: d.items.length, balances: d.pairRows.slice(0, 15), cross_company: { total: d.cc.length, with_findings: d.cc.filter(x => x.FINDINGS).slice(0, 8) }, oldest_items: d.topItems.slice(0, 8) },
    style: recommend ? 'recommend' : 'facts'
  };
}

function periodOpen(c: Ctx, bukrs: string, koart: string, gjahr: string, monat: string): { open: boolean; text: string } {
  const opvar = companies(c).get(bukrs)?.OPVAR || '';
  const t001b = cached(c, 'T001B', () => rd(c, 'T001B (posting periods)', 'T001B', ['BUKRS', 'MKOAR', 'VKONT', 'BKONT', 'FRYE1', 'FRPE1', 'TOYE1', 'TOPE1', 'FRYE2', 'FRPE2', 'TOYE2', 'TOPE2'], ''));
  const rows = t001b.filter(r => r.BUKRS === opvar && (r.MKOAR === koart || r.MKOAR === '+'));
  if (!rows.length) return { open: false, text: `no posting-period entry for variant ${opvar || '(none)'} and account type ${koart}` };
  const p = n0(gjahr) * 1000 + n0(monat);
  const r = rows.find(x => x.MKOAR === koart) || rows[0];
  const in1 = p >= n0(r.FRYE1) * 1000 + n0(r.FRPE1) && p <= n0(r.TOYE1) * 1000 + n0(r.TOPE1);
  const in2 = n0(r.FRYE2) > 0 && p >= n0(r.FRYE2) * 1000 + n0(r.FRPE2) && p <= n0(r.TOYE2) * 1000 + n0(r.TOPE2);
  return { open: in1 || in2, text: `variant ${opvar}, account type ${r.MKOAR}: open ${r.FRYE1}/${r.FRPE1}\u2013${r.TOYE1}/${r.TOPE1}${n0(r.FRYE2) ? ` and ${r.FRYE2}/${r.FRPE2}\u2013${r.TOYE2}/${r.TOPE2}` : ''}` };
}
const KOART: Record<string, string> = { 'G/L': 'S', Customer: 'D', Vendor: 'K', Asset: 'A' };
function parkedExceptions(c: Ctx): Built {
  const a = parkedAnalysis(c);
  const t003 = cached(c, 'T003', () => new Map(rd(c, 'T003 (document types)', 'T003', ['BLART', 'XKOAA', 'XKOAD', 'XKOAK', 'XKOAM', 'XKOAS', 'STBLA', 'XNETB'], '').map(r => [r.BLART, r])));
  const keys = allKeys(c);
  const gl = a.pl.filter(l => l.KIND === 'G/L'), vl = a.pl.filter(l => l.KIND === 'Vendor'), cl = a.pl.filter(l => l.KIND === 'Customer');
  const skb1 = new Map(rdIn(c, 'SKB1 (G/L accounts in company codes)', 'SKB1', ['BUKRS', 'SAKNR', 'XSPEB', 'XOPVW'], 'SAKNR', gl.map(l => l.SAKNR)).map(r => [`${r.BUKRS}|${r.SAKNR}`, r]));
  const lfa1 = new Map(rdIn(c, 'LFA1 (vendors)', 'LFA1', ['LIFNR', 'NAME1', 'SPERR', 'SPERM', 'LOEVM'], 'LIFNR', vl.map(l => l.LIFNR)).map(r => [r.LIFNR, r]));
  const lfb1 = new Map(rdIn(c, 'LFB1 (vendors in company codes)', 'LFB1', ['LIFNR', 'BUKRS', 'SPERR', 'LOEVM', 'ZAHLS'], 'LIFNR', vl.map(l => l.LIFNR)).map(r => [`${r.BUKRS}|${r.LIFNR}`, r]));
  const kna1 = new Map(rdIn(c, 'KNA1 (customers)', 'KNA1', ['KUNNR', 'NAME1', 'SPERR', 'LOEVM'], 'KUNNR', cl.map(l => l.KUNNR)).map(r => [r.KUNNR, r]));
  const knb1 = new Map(rdIn(c, 'KNB1 (customers in company codes)', 'KNB1', ['KUNNR', 'BUKRS', 'SPERR', 'LOEVM', 'ZTERM'], 'KUNNR', cl.map(l => l.KUNNR)).map(r => [`${r.BUKRS}|${r.KUNNR}`, r]));
  const lands = [...new Set([...companies(c).values()].map(x => x.LAND1))];
  const t005 = new Map(rdIn(c, 'T005 (tax procedures)', 'T005', ['LAND1', 'KALSM'], 'LAND1', lands).map(r => [r.LAND1, r.KALSM]));
  const t007a = new Set(rdIn(c, 'T007A (tax codes)', 'T007A', ['KALSM', 'MWSKZ'], 'KALSM', [...t005.values()]).map(r => `${r.KALSM}|${r.MWSKZ}`));
  const allowed: Record<string, string> = { 'G/L': 'XKOAS', Customer: 'XKOAD', Vendor: 'XKOAK', Asset: 'XKOAA' };
  const rows: any[] = [];
  for (const h of a.heads) {
    const ls = a.linesOf.get(key(h)) || []; const comp = companies(c).get(h.BUKRS); const t = t003.get(h.BLART);
    const ex: string[] = [];
    if (!comp) ex.push(`Company code ${h.BUKRS} is not configured (T001)`);
    if (!t) ex.push(`Document type ${h.BLART} is not configured (T003)`);
    for (const kind of [...new Set(ls.map(l => l.KIND))]) {
      if (t && !t[allowed[kind]]) ex.push(`Document type ${lab(blartT(c), h.BLART)} does not allow ${kind.toLowerCase()} lines (T003-${allowed[kind]})`);
      const ps = periodOpen(c, h.BUKRS, KOART[kind], h.GJAHR, h.MONAT);
      if (!ps.open) ex.push(`Posting period ${h.GJAHR}/${h.MONAT} is closed for ${kind.toLowerCase()} lines (${ps.text})`);
    }
    for (const l of ls) {
      const k = keys.get(l.BSCHL);
      if (k && k.KOART !== KOART[l.KIND]) ex.push(`Line ${l.BZKEY}: posting key ${l.BSCHL} is for account type ${k.KOART}, used on a ${l.KIND.toLowerCase()} line`);
      if (l.KIND === 'G/L') { const s = skb1.get(`${l.AUSBK}|${l.SAKNR}`); if (!s) ex.push(`Line ${l.BZKEY}: G/L account ${l.SAKNR} is not created in company code ${l.AUSBK} (SKB1)`); else if (s.XSPEB) ex.push(`Line ${l.BZKEY}: G/L account ${l.SAKNR} is blocked for posting`); }
      if (l.KIND === 'Vendor') { const v1 = lfa1.get(l.LIFNR), v2 = lfb1.get(`${l.AUSBK}|${l.LIFNR}`); if (!v1) ex.push(`Line ${l.BZKEY}: vendor ${l.LIFNR} does not exist (LFA1)`); else if (!v2) ex.push(`Line ${l.BZKEY}: vendor ${l.LIFNR} is not created in company code ${l.AUSBK} (LFB1)`); if (v1?.SPERR || v2?.SPERR) ex.push(`Line ${l.BZKEY}: vendor ${l.LIFNR} is blocked for posting`); if (v1?.LOEVM || v2?.LOEVM) ex.push(`Line ${l.BZKEY}: vendor ${l.LIFNR} is marked for deletion`); }
      if (l.KIND === 'Customer') { const k1 = kna1.get(l.KUNNR), k2 = knb1.get(`${l.AUSBK}|${l.KUNNR}`); if (!k1) ex.push(`Line ${l.BZKEY}: customer ${l.KUNNR} does not exist (KNA1)`); else if (!k2) ex.push(`Line ${l.BZKEY}: customer ${l.KUNNR} is not created in company code ${l.AUSBK} (KNB1)`); if (k1?.SPERR || k2?.SPERR) ex.push(`Line ${l.BZKEY}: customer ${l.KUNNR} is blocked for posting`); if (k1?.LOEVM || k2?.LOEVM) ex.push(`Line ${l.BZKEY}: customer ${l.KUNNR} is marked for deletion`); }
      const kalsm = t005.get(comp?.LAND1 || '');
      if (l.MWSKZ && kalsm && !t007a.has(`${kalsm}|${l.MWSKZ}`)) ex.push(`Line ${l.BZKEY}: tax code ${l.MWSKZ} is not defined in tax procedure ${kalsm}`);
    }
    if (ex.length) rows.push({ DOCUMENT: h.BELNR, CC: h.BUKRS, YEAR: h.GJAHR, TYPE: lab(blartT(c), h.BLART), PERIOD: `${h.GJAHR}/${h.MONAT}`, PARKED: fd(h.CPUDT), BY: h.USNAM, LINES: ls.length, EXCEPTIONS: [...new Set(ex)].join('; ') });
  }
  const cat = countBy(rows.flatMap(r => r.EXCEPTIONS.split('; ').map((x: string) => x.replace(/^Line \d+: /, '').replace(/ \d[\w/]*\b/g, ' \u2026').replace(/\(.*\)$/, '').trim())), x => x);
  return {
    sections: [
      { title: 'Parked documents that do not match the expected process or configuration', columns: [['DOCUMENT', 'Parked document'], ['CC', 'Company code'], ['YEAR', 'Year'], ['TYPE', 'Document type'], ['PERIOD', 'Period'], ['PARKED', 'Parked on'], ['BY', 'Parked by'], ['LINES', 'Lines'], ['EXCEPTIONS', 'Exceptions']], rows, stats: [{ label: 'Parked documents', value: fmt(a.heads.length) }, { label: 'With exceptions', value: fmt(rows.length) }, { label: 'Exception types', value: fmt(cat.size) }], note: `Every parked document (VBKPF/VBSEG*) checked against live configuration: T001 company codes, T003 allowed account types per document type, T001B posting periods (open today?), TBSL posting-key account types, SKB1 G/L accounts, LFA1/LFB1 and KNA1/KNB1 masters and blocks, T005/T007A tax codes. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Exceptions by type', columns: [['EXCEPTION', 'Exception'], ['COUNT', 'Occurrences']], rows: [...cat.entries()].sort((x, y) => y[1] - x[1]).map(([k, v]) => ({ EXCEPTION: k, COUNT: v })), note: 'Live configuration checks.' }
    ],
    facts: { parked: a.heads.length, with_exceptions: rows.length, by_type: Object.fromEntries([...cat.entries()].sort((x, y) => y[1] - x[1]).slice(0, 15)), examples: rows.slice(0, 10) }
  };
}

function glExplain(c: Ctx): Built {
  let head: Row | undefined; let parked = false; let reason = '';
  for (const t of tokens(c.query)) {
    const ph = parkedHeads(c).find(h => h.BELNR === pad10(t));
    if (ph) { head = ph; parked = true; reason = 'named in the question (parked document)'; break; }
    const d = findDoc(c, t); if (d) { head = d; reason = 'named in the question'; break; }
  }
  if (!head) {
    const a = parkedAnalysis(c);
    const best = a.rows.filter(r => r.ISSUES).sort((x, y) => y.PARKED.localeCompare(x.PARKED))[0] || a.rows.sort((x, y) => y.PARKED.localeCompare(x.PARKED))[0];
    head = best && a.heads.find(h => h.BELNR === best.DOCUMENT && h.BUKRS === best.CC && h.GJAHR === best.YEAR);
    parked = !!head;
    reason = 'no document was named, so the most recently parked (not yet posted) document with findings was selected \u2014 parked documents are the FI postings that are incomplete or held back';
  }
  if (!head) return { sections: [], facts: { result: 'No FI document could be selected.' } };
  const h = head;
  c.upd(AGENT, `Collecting live evidence for document ${objectOf(h)}...`);
  const lines: (Row & { KIND: string; ACCOUNT: string })[] = parked ? (parkedAnalysis(c).linesOf.get(key(h)) || []) : docLines(c, h);
  const deb = lines.filter(l => l.SHKZG === 'S').reduce((s, l) => s + n0(l.DMBTR), 0), cre = lines.filter(l => l.SHKZG === 'H').reduce((s, l) => s + n0(l.DMBTR), 0);
  const cur = lc(c, h.BUKRS);
  const ev: { CHECK: string; RESULT: string; SOURCE: string }[] = [];
  ev.push({ CHECK: 'Document status', RESULT: parked ? `Parked (${bstat(c, h.BSTAT)}) since ${fd(h.CPUDT)} by ${h.USNAM} with ${h.TCODE}; not posted to the ledger` : bstat(c, h.BSTAT), SOURCE: parked ? 'VBKPF' : 'BKPF' });
  if (parked) for (const f of ['XPRFG', 'XFRGE', 'XWFFR']) ev.push({ CHECK: fieldText('VBKPF', f), RESULT: h[f] ? 'Yes' : 'No', SOURCE: `VBKPF-${f}` });
  ev.push({ CHECK: 'Balance', RESULT: Math.abs(deb - cre) < 0.01 ? `Balanced (${amt(deb, cur)})` : `Not balanced: debit ${amt(deb, cur)}, credit ${amt(cre, cur)}, difference ${amt(deb - cre, cur)}`, SOURCE: parked ? 'VBSEG*' : 'BSIS/BSID/BSIK...' });
  ev.push({ CHECK: 'Line items', RESULT: lines.length ? `${lines.length}: ${[...countBy(lines, l => l.KIND).entries()].map(([k, v]) => `${v} ${k}`).join(', ')}` : 'None', SOURCE: parked ? 'VBSEG*' : 'BSIS/BSAS/BSID/BSAD/BSIK/BSAK' });
  for (const kind of [...new Set(lines.map(l => l.KIND))]) { const ps = periodOpen(c, h.BUKRS, KOART[kind] || 'S', h.GJAHR, h.MONAT); ev.push({ CHECK: `Posting period ${h.GJAHR}/${h.MONAT} for ${kind.toLowerCase()} lines`, RESULT: `${ps.open ? 'Open' : 'Closed'} (${ps.text})`, SOURCE: 'T001/T001B' }); }
  if (parked) { const pe = parkedAnalysis(c).rows.find(r => r.DOCUMENT === h.BELNR && r.CC === h.BUKRS && r.YEAR === h.GJAHR); if (pe?.ISSUES) ev.push({ CHECK: 'Findings on the parked document', RESULT: pe.ISSUES, SOURCE: 'VBKPF/VBSEG*/BKPF/USR02' }); }
  const vendors = [...new Set(lines.filter(l => l.KIND === 'Vendor').map(l => l.ACCOUNT))];
  for (const v of rdIn(c, 'LFA1 (vendors of the document)', 'LFA1', ['LIFNR', 'NAME1', 'SPERR', 'SPERM', 'LOEVM'], 'LIFNR', vendors)) ev.push({ CHECK: `Vendor ${v.LIFNR} ${v.NAME1}`, RESULT: [v.SPERR && 'blocked for posting', v.SPERM && 'blocked for purchasing', v.LOEVM && 'marked for deletion'].filter(Boolean).join(', ') || 'No block', SOURCE: 'LFA1' });
  if (!parked) {
    const open = [...vendorOpen(c), ...customerOpen(c)].filter(r => key(r) === key(h));
    for (const o of open) { const koart = o.LIFNR ? 'K' : 'D'; const due = dueDate(o, koart); ev.push({ CHECK: `Open item ${o.BUZEI} (${o.LIFNR || o.KUNNR})`, RESULT: `${due < c.now.date ? `Overdue ${fmt(days(due, c.now.date))} days (due ${fd(due)})` : `Due ${fd(due)}`}${o.ZLSPR ? `; payment block ${lab(zlsprT(c), o.ZLSPR)}` : ''}`, SOURCE: koart === 'K' ? 'BSIK' : 'BSID' }); }
    if (h.STBLG) ev.push({ CHECK: 'Reversal', RESULT: `${lab(dom(c, 'BKPF', 'XREVERSAL'), h.XREVERSAL)} ${h.STBLG}/${h.STJAH} ${lab(stgrdT(c), h.STGRD)}`, SOURCE: 'BKPF' });
  }
  const u = readUsers([h.USNAM]).get(h.USNAM);
  ev.push({ CHECK: `User ${h.USNAM}`, RESULT: u ? (u.UFLAG && u.UFLAG !== '0' ? `Locked (UFLAG ${u.UFLAG})` : valid(u.GLTGB) && u.GLTGB < c.now.date ? `Validity ended ${fd(u.GLTGB)}` : 'Active') : 'Does not exist in USR02', SOURCE: 'USR02' });
  const changes = rd(c, 'CDHDR (changes of the document)', 'CDHDR', ['USERNAME', 'UDATE', 'UTIME', 'TCODE', 'CHANGE_IND'], `OBJECTCLAS = 'BELEG' AND OBJECTID = ${quote(`${activeEccSystem()?.client || ''}${h.BUKRS}${h.BELNR}${h.GJAHR}`)}`);
  ev.push({ CHECK: 'Change history', RESULT: changes.length ? changes.map(x => `${fd(x.UDATE)} ${x.USERNAME} ${x.TCODE}`).join('; ') : 'No change documents', SOURCE: 'CDHDR' });
  return {
    sections: [
      { title: `Why document ${objectOf(h)} is ${parked ? 'not posted (incomplete)' : 'in its current state'}: live evidence`, columns: [['CHECK', 'Check'], ['RESULT', 'Live result'], ['SOURCE', 'ECC source']], rows: ev, stats: [{ label: 'Document', value: objectOf(h) }, { label: 'Type', value: lab(blartT(c), h.BLART) }, { label: 'Entered', value: `${fd(h.CPUDT)} by ${h.USNAM}` }], note: `Selection: ${reason}. ECC date ${fd(c.now.date)}.` },
      { title: 'Line items', columns: [['ITEM', 'Item'], ['KIND', 'Account type'], ['ACCOUNT', 'Account'], ['KEY', 'Posting key'], ['DC', 'Debit/credit'], ['AMOUNT', 'Amount (local)'], ['STATUS', 'Status']], rows: lines.map(l => ({ ITEM: l.BUZEI || l.BZKEY, KIND: l.KIND, ACCOUNT: l.ACCOUNT, KEY: l.BSCHL, DC: l.SHKZG === 'S' ? 'Debit' : 'Credit', AMOUNT: amt(n0(l.DMBTR), cur), STATUS: parked ? 'Parked' : (l as any).OPEN ? 'Open' : l.AUGBL ? `Cleared ${fd(l.AUGDT)}` : 'Posted' })), note: parked ? 'Live VBSEGS/VBSEGD/VBSEGK/VBSEGA.' : 'Live BSIS/BSAS/BSID/BSAD/BSIK/BSAK.' }
    ],
    facts: { selection: reason, document: objectOf(h), parked, evidence: ev },
    style: 'explain'
  };
}

function custReversals(c: Ctx): Built {
  const { pairs } = reversalPairs(c);
  const open = customerOpen(c);
  const docs = pairs.flatMap(p => [p.orig, p.rev].filter(Boolean) as Row[]);
  const cleared = rdIn(c, 'BSAD (customer lines of reversed / reversal documents)', 'BSAD', ['KUNNR', 'BUKRS', 'BELNR', 'GJAHR', 'BUZEI', 'SHKZG', 'DMBTR', 'AUGBL', 'AUGDT'], 'BELNR', docs.map(d => d.BELNR));
  const keys = new Set(docs.map(key));
  const custLines = new Map<string, Row[]>();
  for (const r of [...open.map(x => ({ ...x, ST: 'Open' })), ...cleared.map(x => ({ ...x, ST: 'Cleared' }))]) { const k = key(r); if (!keys.has(k)) continue; custLines.set(k, [...(custLines.get(k) || []), r]); }
  const rows: any[] = [];
  for (const p of pairs) {
    const o = custLines.get(key(p.orig)) || []; const r = p.rev ? custLines.get(key(p.rev)) || [] : [];
    if (!o.length && !r.length) continue;
    const f: string[] = [];
    if (p.broken) f.push(`Missing link: ${p.broken}`);
    if (o.some(x => x.ST === 'Open')) f.push('Mismatch: reversed document still has an open customer item (BSID)');
    if (r.some(x => x.ST === 'Open')) f.push('Mismatch: reversal document still has an open customer item');
    if (o.length && p.rev && !r.length) f.push('Missing link: reversal has no customer line');
    if (r.length && !o.length) f.push('Missing link: reversed document has no customer line');
    const oc = new Set(o.map(x => x.KUNNR)), rc = new Set(r.map(x => x.KUNNR));
    if (o.length && r.length && [...oc].some(k => !rc.has(k))) f.push('Mismatch: different customers on original and reversal');
    const ov = o.reduce((s, x) => s + signed(x, 'D'), 0), rv = r.reduce((s, x) => s + signed(x, 'D'), 0);
    if (o.length && r.length && Math.abs(ov + rv) >= 0.01) f.push(`Mismatch: amounts do not offset (${amt(ov, lc(c, p.orig.BUKRS))} vs ${amt(rv, lc(c, p.orig.BUKRS))})`);
    const oa = new Set(o.filter(x => x.ST === 'Cleared').map(x => x.AUGBL)), ra = new Set(r.filter(x => x.ST === 'Cleared').map(x => x.AUGBL));
    if (oa.size && ra.size && ![...oa].some(x => ra.has(x))) f.push('Missing link: original and reversal were cleared by different documents');
    rows.push({ CC: p.orig.BUKRS, ORIGINAL: `${p.orig.BELNR}/${p.orig.GJAHR}`, REVERSAL: p.rev ? `${p.rev.BELNR}/${p.rev.GJAHR}` : '', CUSTOMERS: [...new Set([...oc, ...rc])].join(', '), ORIG_ITEMS: o.map(x => `${x.BUZEI} ${x.ST}${x.AUGBL ? ` (${x.AUGBL})` : ''}`).join(', '), REV_ITEMS: r.map(x => `${x.BUZEI} ${x.ST}${x.AUGBL ? ` (${x.AUGBL})` : ''}`).join(', '), REASON: lab(stgrdT(c), p.rev?.STGRD || p.orig.STGRD), FINDINGS: f.join('; ') || 'Consistent: original and reversal offset and were cleared together' });
  }
  const bad = rows.filter(r => !r.FINDINGS.startsWith('Consistent'));
  const cat = countBy(bad.flatMap(r => r.FINDINGS.split('; ').map((x: string) => x.replace(/ \(.*$/, '').replace(/Links are not reciprocal.*/, 'Links are not reciprocal').replace(/Link to .*points/, 'Link points'))), x => x);
  return {
    sections: [
      { title: 'Customer open items and reversals: mismatches and missing links', columns: [['CC', 'Company code'], ['ORIGINAL', 'Reversed document'], ['REVERSAL', 'Reversal document'], ['CUSTOMERS', 'Customer(s)'], ['ORIG_ITEMS', 'Customer items of original'], ['REV_ITEMS', 'Customer items of reversal'], ['REASON', 'Reversal reason'], ['FINDINGS', 'Findings']], rows: [...bad, ...rows.filter(r => r.FINDINGS.startsWith('Consistent'))], stats: [{ label: 'Reversal pairs with customer items', value: fmt(rows.length) }, { label: 'With mismatches / missing links', value: fmt(bad.length) }, { label: 'Consistent', value: fmt(rows.length - bad.length) }], note: 'Every reversal link in live BKPF (STBLG) joined to customer items in BSID (open) and BSAD (cleared, clearing document AUGBL). Consistent = both sides offset and were cleared by the same document.', pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Pairs']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ FINDING: k, COUNT: v })), note: 'Live BKPF/BSID/BSAD.' }
    ],
    facts: { pairs_with_customer_items: rows.length, with_findings: bad.length, by_finding: Object.fromEntries(cat), examples: bad.slice(0, 12) }
  };
}

function vendorCount(c: Ctx): Built {
  const f = parseFilters(c);
  const all = vendorIssueRows(c);
  const m = all.filter(r => (!f.bukrs || r.CC === f.bukrs) && (!f.lifnr || r.VENDOR === pad10(f.lifnr)) && (!f.range || (r.POSTED.replace(/-/g, '') >= f.range.from && r.POSTED.replace(/-/g, '') <= f.range.to)));
  const em = rowCounts(['BSIK']).get('BSIK');
  const applied = [f.bukrs && `company code ${f.bukrs}`, f.lifnr && `vendor ${f.lifnr}`, f.range && `posting date ${fd(f.range.from)}\u2013${fd(f.range.to)}`].filter(Boolean).join(', ');
  const by = (fn: (r: any) => string) => [...countBy(m, fn).entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ KEY: k, COUNT: v, SHARE: pct(v, m.length) }));
  return {
    sections: [
      { title: `Vendor open items: complete count ${fmt(m.length)}`, columns: [['MEASURE', 'Measure'], ['VALUE', 'Value']], rows: [{ MEASURE: 'Matching vendor open items (every row read)', VALUE: fmt(m.length) }, { MEASURE: 'Table total BSIK (EM_GET_NUMBER_OF_ENTRIES, cross-check)', VALUE: em === undefined ? 'not available' : fmt(em) }, { MEASURE: 'Vendors', VALUE: fmt(new Set(m.map(r => r.VENDOR)).size) }, { MEASURE: 'Overdue', VALUE: fmt(m.filter(r => r.OVERDUE_DAYS).length) }, { MEASURE: 'Payment-blocked', VALUE: fmt(m.filter(r => r.BLOCK).length) }, { MEASURE: 'Balance', VALUE: money(m.map(r => ({ v: r.AMOUNT, cur: r.CURRENCY }))) }, { MEASURE: 'Filters', VALUE: applied || 'none \u2014 all vendor open items' }], stats: [{ label: 'Complete count', value: fmt(m.length) }, { label: 'Rows in table below', value: fmt(Math.min(500, m.length)) }], note: `The count is computed from every matching BSIK row read live (no sampling); the item table below is limited to 500 rows for display, the count is not. ECC date ${fd(c.now.date)}.` },
      { title: 'Count by company code', columns: [['KEY', 'Company code'], ['COUNT', 'Items'], ['SHARE', 'Share']], rows: by(r => r.CC), note: 'Live BSIK.' },
      { title: 'Count by aging bucket', columns: [['KEY', 'Bucket'], ['COUNT', 'Items'], ['SHARE', 'Share']], rows: by(r => r.BUCKET), note: 'Live BSIK; days overdue against the net due date.' },
      { title: 'Matching vendor open items (first 500, oldest due first)', columns: [['VENDOR', 'Vendor'], ['CC', 'Company code'], ['DOCUMENT', 'Document'], ['YEAR', 'Year'], ['ITEM', 'Item'], ['POSTED', 'Posting date'], ['DUE', 'Due'], ['OVERDUE_DAYS', 'Days overdue'], ['AMOUNT', 'Amount'], ['CURRENCY', 'Currency'], ['BLOCK', 'Payment block']], rows: [...m].sort((a, b) => a.DUE.localeCompare(b.DUE)).slice(0, 500), note: 'Live BSIK.', pageSize: 25 }
    ],
    facts: { complete_count: m.length, table_total: em, filters: applied || 'none', by_company_code: by(r => r.CC).slice(0, 10), by_bucket: by(r => r.BUCKET) }
  };
}

function paymentsTrend(c: Ctx): Built {
  const all = paymentLines(c);
  const latest = maxDate(all, 'BUDAT');
  const from = monthStart(addDays(c.now.date, -330));
  const recent = all.filter(p => p.BUDAT >= from);
  const scopeFrom = recent.length ? from : monthStart(addDays(latest, -330));
  const scopeTo = recent.length ? c.now.date : latest;
  const scopeLabel = recent.length ? `last 12 months (${fd(from)}\u2013${fd(c.now.date)})` : `no payments in the last 12 months; the latest 12 months with payments are used (${fd(scopeFrom)}\u2013${fd(scopeTo)})`;
  const months: string[] = []; for (let m = scopeFrom.slice(0, 6); m <= scopeTo.slice(0, 6); m = monthStart(addDays(`${m}01`, 40)).slice(0, 6)) months.push(m);
  const runs = rd(c, 'REGUV (payment runs)', 'REGUV', ['LAUFD', 'LAUFI', 'XECHT'], `LAUFD >= ${quote(scopeFrom)} AND LAUFD <= ${quote(scopeTo)}`);
  const inScope = all.filter(p => p.BUDAT >= scopeFrom && p.BUDAT <= scopeTo);
  const main = [...countBy(inScope, p => lc(c, p.BUKRS)).entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  const series = months.map(m => { const ps = inScope.filter(p => p.BUDAT.startsWith(m)); return { MONTH: `${m.slice(0, 4)}-${m.slice(4)}`, PAYMENTS: new Set(ps.map(key)).size, OUTGOING: ps.filter(p => p.KIND === 'Vendor').length, INCOMING: ps.filter(p => p.KIND === 'Customer').length, AMOUNT_MAIN: Math.round(ps.filter(p => lc(c, p.BUKRS) === main).reduce((s, p) => s + n0(p.DMBTR), 0) * 100) / 100, ALL_CURRENCIES: money(ps.map(p => ({ v: n0(p.DMBTR), cur: lc(c, p.BUKRS) }))), RUNS: runs.filter(r => r.LAUFD.startsWith(m)).length }; });
  const vals = series.map(s => s.PAYMENTS); const mean = vals.reduce((a, b) => a + b, 0) / (vals.length || 1); const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (vals.length || 1));
  const flagged = series.map((s, i) => { const prev = series[i - 1]; const notes: string[] = []; if (sd && s.PAYMENTS > mean + 2 * sd) notes.push(`Spike: ${s.PAYMENTS} payments vs average ${mean.toFixed(1)} (+2 std dev = ${(mean + 2 * sd).toFixed(1)})`); if (sd && s.PAYMENTS < mean - 2 * sd) notes.push(`Drop: ${s.PAYMENTS} vs average ${mean.toFixed(1)}`); if (prev && prev.PAYMENTS >= 5 && s.PAYMENTS <= prev.PAYMENTS * 0.5) notes.push(`Decline of ${pct(prev.PAYMENTS - s.PAYMENTS, prev.PAYMENTS)} vs ${prev.MONTH}`); if (prev && prev.PAYMENTS >= 5 && s.PAYMENTS >= prev.PAYMENTS * 1.5) notes.push(`Increase of ${pct(s.PAYMENTS - prev.PAYMENTS, prev.PAYMENTS)} vs ${prev.MONTH}`); return { ...s, SIGNAL: notes.join('; ') }; });
  const dashboard = { type: 'live_kpi_dashboard', toolName: 'eccFiLive', agentName: AGENT, data: { title: `Payment trend \u2014 ${c.sys}`, subtitle: scopeLabel, tiles: [{ label: 'Payment documents in scope', value: fmt(new Set(inScope.map(key)).size) }, { label: 'Outgoing (vendor) lines', value: fmt(inScope.filter(p => p.KIND === 'Vendor').length) }, { label: 'Incoming (customer) lines', value: fmt(inScope.filter(p => p.KIND === 'Customer').length) }, { label: 'Payment runs', value: fmt(runs.length) }, { label: 'Latest payment', value: fd(latest) }], trend: { title: `Payments per month (${scopeLabel})`, amountLabel: `Amount ${main}`, points: series.map(s => ({ period: s.MONTH, amount: s.AMOUNT_MAIN, count: s.PAYMENTS })) }, insights: flagged.filter(s => s.SIGNAL).map(s => `${s.MONTH}: ${s.SIGNAL}`), note: 'All payment lines from live ECC; nothing sampled or estimated.', meta: { scope: 'SAP ECC payments', totalRecords: inScope.length, recordLabel: 'payment lines', filters: [scopeLabel], dateRange: `${fd(scopeFrom)} \u2013 ${fd(scopeTo)}`, sourceSystem: c.sys, dataTimestamp: new Date().toISOString(), detailShown: series.length }, exportTable: { columns: [{ key: 'MONTH', label: 'Month' }, { key: 'PAYMENTS', label: 'Payments' }, { key: 'OUTGOING', label: 'Outgoing' }, { key: 'INCOMING', label: 'Incoming' }, { key: 'ALL_CURRENCIES', label: 'Amount' }, { key: 'RUNS', label: 'Payment runs' }, { key: 'SIGNAL', label: 'Signal' }], rows: flagged, caption: 'Payment trend' } } };
  return {
    sections: [{ title: 'Payments per month with spikes and declines', columns: [['MONTH', 'Month'], ['PAYMENTS', 'Payment documents'], ['OUTGOING', 'Outgoing lines (vendors)'], ['INCOMING', 'Incoming lines (customers)'], ['AMOUNT_MAIN', `Amount ${main}`], ['ALL_CURRENCIES', 'Amount (all currencies)'], ['RUNS', 'Payment runs (F110)'], ['SIGNAL', 'Signal']], rows: flagged, stats: [{ label: 'Payment lines in ECC', value: fmt(all.length) }, { label: 'In scope', value: fmt(inScope.length) }, { label: 'Latest payment', value: fd(latest) }], note: `Scope: ${scopeLabel}. Payment lines = vendor/customer items with a payment posting key (TBSL-XZAHL = X), open and cleared (BSAK/BSIK/BSAD/BSID); payment runs from REGUV. Signals (stated rules): month above/below average \u00b1 2 std dev, or a change of 50% or more vs the previous month (previous month \u2265 5 payments).` }],
    facts: { scope: scopeLabel, latest_payment: fd(latest), series: flagged, signals: flagged.filter(s => s.SIGNAL) },
    dashboard
  };
}

function custQuality(c: Ctx): Built {
  const open = customerOpen(c);
  const kna1 = new Map(rdIn(c, 'KNA1 (customers)', 'KNA1', ['KUNNR', 'NAME1', 'SPERR', 'LOEVM'], 'KUNNR', open.map(r => r.KUNNR)).map(r => [r.KUNNR, r]));
  const knb1 = new Map(rdIn(c, 'KNB1 (customers in company codes)', 'KNB1', ['KUNNR', 'BUKRS', 'SPERR', 'LOEVM', 'ZTERM'], 'KUNNR', open.map(r => r.KUNNR)).map(r => [`${r.BUKRS}|${r.KUNNR}`, r]));
  const dupRef = countBy(open.filter(r => r.XBLNR), r => `${r.BUKRS}|${r.KUNNR}|${r.XBLNR}|${r.DMBTR}`);
  const dupAmt = countBy(open, r => `${r.BUKRS}|${r.KUNNR}|${r.DMBTR}|${r.BLDAT}|${r.SHKZG}`);
  const per = new Map<string, number[]>(); for (const r of open) per.set(r.KUNNR, [...(per.get(r.KUNNR) || []), n0(r.DMBTR)]);
  const band = new Map([...per.entries()].filter(([, v]) => v.length >= 10).map(([k, v]) => { const m = v.reduce((a, b) => a + b, 0) / v.length; const s = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length); return [k, { m, s }]; }));
  const rows = open.map(r => {
    const f: string[] = []; const k1 = kna1.get(r.KUNNR), k2 = knb1.get(`${r.BUKRS}|${r.KUNNR}`);
    if ((dupRef.get(`${r.BUKRS}|${r.KUNNR}|${r.XBLNR}|${r.DMBTR}`) || 0) > 1) f.push('Duplicate candidate: same customer, reference and amount');
    else if ((dupAmt.get(`${r.BUKRS}|${r.KUNNR}|${r.DMBTR}|${r.BLDAT}|${r.SHKZG}`) || 0) > 1) f.push('Duplicate candidate: same customer, amount and document date');
    const b = band.get(r.KUNNR); if (b && b.s && n0(r.DMBTR) > b.m + 3 * b.s) f.push(`Anomaly: amount above the customer's average + 3 std dev (${(b.m + 3 * b.s).toFixed(2)})`);
    if (n0(r.DMBTR) === 0) f.push('Anomaly: zero amount');
    if (!k1) f.push('Data quality: customer missing in KNA1'); else if (!k2) f.push(`Data quality: customer not created in company code ${r.BUKRS} (KNB1)`);
    if (k1?.SPERR || k2?.SPERR) f.push('Data quality: customer blocked for posting'); if (k1?.LOEVM || k2?.LOEVM) f.push('Data quality: customer marked for deletion');
    if (!valid(r.ZFBDT)) f.push('Data quality: no baseline date');
    if (valid(r.ZFBDT) && valid(r.BLDAT) && r.ZFBDT < r.BLDAT && days(r.ZFBDT, r.BLDAT) > 365) f.push('Data quality: baseline date more than a year before the document date');
    if (!r.XBLNR && r.SHKZG === 'S' && !payKeys(c).includes(r.BSCHL)) f.push('Data quality: invoice without reference');
    const age = days(r.BUDAT, c.now.date); if (age > 365 * 3) f.push(`Anomaly: open for ${fmt(age)} days`);
    return { CUSTOMER: r.KUNNR, NAME: k1?.NAME1 || '', CC: r.BUKRS, DOCUMENT: r.BELNR, YEAR: r.GJAHR, ITEM: r.BUZEI, TYPE: lab(blartT(c), r.BLART), DOC_DATE: fd(r.BLDAT), POSTED: fd(r.BUDAT), BASELINE: fd(r.ZFBDT), AMOUNT: amt(signed(r, 'D'), lc(c, r.BUKRS)), REFERENCE: r.XBLNR, FINDINGS: f.join('; ') };
  }).filter(r => r.FINDINGS);
  const cat = countBy(rows.flatMap(r => r.FINDINGS.split('; ').map(x => x.replace(/ \(.*$/, '').replace(/ \d[\d,]* days$/, ' N days').replace(/company code \S+/, 'company code'))), x => x);
  const order = (r: any) => /Duplicate/.test(r.FINDINGS) ? 0 : /Data quality: customer/.test(r.FINDINGS) ? 1 : /Anomaly: amount/.test(r.FINDINGS) ? 2 : 3;
  return {
    sections: [
      { title: 'Customer open items: duplicates, anomalies and data-quality issues (supporting ECC records)', columns: [['CUSTOMER', 'Customer'], ['NAME', 'Name'], ['CC', 'Company code'], ['DOCUMENT', 'Document'], ['YEAR', 'Year'], ['ITEM', 'Item'], ['TYPE', 'Document type'], ['DOC_DATE', 'Document date'], ['POSTED', 'Posting date'], ['BASELINE', 'Baseline date'], ['AMOUNT', 'Amount'], ['REFERENCE', 'Reference'], ['FINDINGS', 'Findings']], rows: rows.sort((a, b) => order(a) - order(b) || a.CUSTOMER.localeCompare(b.CUSTOMER)).slice(0, 2000), stats: [{ label: 'Customer open items checked', value: fmt(open.length) }, { label: 'Flagged items', value: fmt(rows.length) }, { label: 'Duplicate candidates', value: fmt(rows.filter(r => /Duplicate/.test(r.FINDINGS)).length) }], note: `Every open customer item in live BSID checked against KNA1/KNB1. Rules (stated): duplicate = same company code, customer, reference and amount (or amount and document date); outlier = above the customer's mean + 3 std dev (customers with \u2265 10 items); long-open = more than 3 years. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Items']], rows: [...cat.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ FINDING: k, COUNT: v })), note: 'Live BSID/KNA1/KNB1.' }
    ],
    facts: { checked: open.length, flagged: rows.length, by_finding: Object.fromEntries(cat), duplicates: rows.filter(r => /Duplicate/.test(r.FINDINGS)).slice(0, 10), other_examples: rows.filter(r => !/Duplicate/.test(r.FINDINGS)).slice(0, 8) }
  };
}

async function kpis(c: Ctx, report: boolean): Promise<Built> {
  c.upd(AGENT, 'Counting every FI document by fiscal year (BKPF, complete table in company-code key ranges)...');
  const ccs = [...companies(c).keys()].sort();
  const step = Math.max(1, Math.ceil(ccs.length / 6));
  const years: Row[] = [];
  // Ranges on the leading key (BUKRS) are index seeks and keep each RFC call well below the SOAP timeout.
  for (let i = 0; i < ccs.length; i += step) { const lo = ccs[i], hi = ccs[Math.min(i + step, ccs.length) - 1]; push(years, rd(c, `BKPF (company codes ${lo}\u2013${hi})`, 'BKPF', ['GJAHR'], `BUKRS >= ${quote(lo)} AND BUKRS <= ${quote(hi)}`)); }
  push(years, rd(c, 'BKPF (company codes not in T001)', 'BKPF', ['GJAHR'], `BUKRS < ${quote(ccs[0] || '')} OR BUKRS > ${quote(ccs[ccs.length - 1] || '')}`));
  const counts = rowCounts(['BKPF', 'BSIS', 'BSAS', 'BSID', 'BSAD', 'BSIK', 'BSAK', 'VBKPF', 'BVOR']);
  const special = rd(c, 'BKPF (non-normal status)', 'BKPF', ['BSTAT', 'BUKRS', 'BELNR', 'GJAHR'], `BSTAT <> ' '`);
  const revs = reversals(c);
  const pairs = reversalPairs(c).pairs;
  const ic = icData(c);
  const v = vendorIssueRows(c);
  const cust = customerOpen(c);
  const parked = parkedAnalysis(c);
  const byYear = [...countBy(years, r => r.GJAHR).entries()].sort();
  const total = years.length;
  const bst = countBy(special, r => r.BSTAT);
  const nonPosted = ['V', 'W', 'Z', 'S', 'M', 'D'].reduce((s, k) => s + (bst.get(k) || 0), 0);
  const latestYear = byYear[byYear.length - 1]?.[0] || '';
  const custOverdue = cust.filter(r => dueDate(r, 'D') < c.now.date);
  const kpiRows = [
    { AREA: 'G/L postings', KPI: 'FI documents (all)', VALUE: fmt(total), BASIS: `Every BKPF row read (table total ${fmt(counts.get('BKPF') || 0)})` },
    { AREA: 'G/L postings', KPI: 'G/L line items', VALUE: fmt((counts.get('BSIS') || 0) + (counts.get('BSAS') || 0)), BASIS: 'BSIS + BSAS table totals' },
    { AREA: 'G/L postings', KPI: `Documents in latest fiscal year (${latestYear})`, VALUE: fmt(byYear[byYear.length - 1]?.[1] || 0), BASIS: 'BKPF-GJAHR' },
    { AREA: 'Journal entries', KPI: 'Posted journal entries', VALUE: `${fmt(total - nonPosted)} (${pct(total - nonPosted, total)})`, BASIS: 'BKPF without parked/noted/sample/recurring/deleted status' },
    { AREA: 'Journal entries', KPI: 'Parked documents', VALUE: fmt(parked.heads.length), BASIS: 'VBKPF' },
    { AREA: 'Journal entries', KPI: 'Clearing documents', VALUE: fmt(bst.get('A') || 0), BASIS: 'BKPF-BSTAT A' },
    { AREA: 'Reversals', KPI: 'Reversal pairs', VALUE: fmt(pairs.length), BASIS: 'BKPF-STBLG links' },
    { AREA: 'Reversals', KPI: 'Documents with a reversal link', VALUE: `${fmt(revs.length)} (${pct(revs.length, total)})`, BASIS: 'BKPF-STBLG' },
    { AREA: 'Reversals', KPI: 'Broken / non-reciprocal links', VALUE: fmt(pairs.filter(p => p.broken).length), BASIS: 'BKPF-STBLG checked both ways' },
    { AREA: 'Intercompany', KPI: 'Cross-company transactions', VALUE: fmt(ic.cc.length), BASIS: `BVOR (${fmt(ic.bvor.length)} documents)` },
    { AREA: 'Intercompany', KPI: 'Items with trading partner', VALUE: fmt(ic.items.length), BASIS: 'BSID/BSIK/BSIS-VBUND' },
    { AREA: 'Intercompany', KPI: 'High-risk company/partner balances', VALUE: fmt(ic.pairRows.filter(r => r.RISK === 'High').length), BASIS: 'Rule-based score' },
    { AREA: 'Open items', KPI: 'Vendor open items / overdue', VALUE: `${fmt(v.length)} / ${fmt(v.filter(r => r.OVERDUE_DAYS).length)}`, BASIS: 'BSIK, net due date' },
    { AREA: 'Open items', KPI: 'Customer open items / overdue', VALUE: `${fmt(cust.length)} / ${fmt(custOverdue.length)}`, BASIS: 'BSID, net due date' }
  ];
  const sections: Section[] = [
    { title: 'FI KPIs from all matching ECC records', columns: [['AREA', 'Area'], ['KPI', 'KPI'], ['VALUE', 'Value'], ['BASIS', 'Calculated from']], rows: kpiRows, note: `Every KPI is counted over the complete live dataset named in "Calculated from" (no sampling). ECC date ${fd(c.now.date)}.` },
    { title: 'FI documents per fiscal year', columns: [['YEAR', 'Fiscal year'], ['DOCUMENTS', 'Documents']], rows: byYear.map(([y, n]) => ({ YEAR: y, DOCUMENTS: n })), note: 'Every BKPF row.' },
    { title: 'Documents by status', columns: [['STATUS', 'Status'], ['DOCUMENTS', 'Documents']], rows: [{ STATUS: bstat(c, ''), DOCUMENTS: total - special.length }, ...[...bst.entries()].map(([k, n]) => ({ STATUS: bstat(c, k), DOCUMENTS: n }))], note: 'BKPF-BSTAT, texts DD07T.' }
  ];
  const facts: Record<string, unknown> = { kpis: kpiRows, documents_per_year: byYear.slice(-10) };
  const exceptions: any[] = [];
  if (report) {
    c.upd(AGENT, 'Adding exceptions with drill-down references...');
    const rv = reversalAttention(c);
    exceptions.push(
      ...v.filter(r => r.BLOCK).slice(0, 8).map(r => ({ AREA: 'Payment block', EXCEPTION: `Vendor ${r.VENDOR} item ${r.DOCUMENT}/${r.YEAR} blocked (${r.BLOCK}), ${amt(r.AMOUNT, r.CURRENCY)}`, REFERENCE: `FBL1N ${r.VENDOR} / FB03 ${r.DOCUMENT} ${r.CC} ${r.YEAR}`, DATE: r.POSTED })),
      ...[...v].sort((a, b) => b.OVERDUE_DAYS - a.OVERDUE_DAYS).slice(0, 8).map(r => ({ AREA: 'Vendor overdue', EXCEPTION: `Vendor ${r.VENDOR} item ${r.DOCUMENT}/${r.YEAR} overdue ${fmt(r.OVERDUE_DAYS)} days, ${amt(r.AMOUNT, r.CURRENCY)}`, REFERENCE: `FBL1N ${r.VENDOR} / FB03 ${r.DOCUMENT} ${r.CC} ${r.YEAR}`, DATE: r.DUE })),
      ...parked.rows.filter(r => r.ISSUES).slice(0, 8).map(r => ({ AREA: 'Parked document', EXCEPTION: `${r.DOCUMENT}/${r.YEAR}: ${r.ISSUES}`, REFERENCE: `FBV3 ${r.DOCUMENT} ${r.CC} ${r.YEAR}`, DATE: r.PARKED })),
      ...((rv.facts as any).top || []).slice(0, 8).map((r: any) => ({ AREA: 'Reversal', EXCEPTION: `${r.ORIGINAL} \u2192 ${r.REVERSAL || '?'}: ${r.FINDINGS}`, REFERENCE: `FB03 ${r.ORIGINAL.split('/')[0]} ${r.CC}`, DATE: r.REV_POSTED || r.ORIG_POSTED })),
      ...ic.pairRows.filter(r => r.RISK === 'High').slice(0, 8).map(r => ({ AREA: 'Intercompany', EXCEPTION: `${r.COMPANY} \u2194 ${r.PARTNER}: ${amt(r.BALANCE, r.CURRENCY)} \u2014 ${r.FINDINGS}`, REFERENCE: 'FBL1N/FBL5N/FBL3N with trading partner', DATE: '' }))
    );
    kpiRows.push({ AREA: 'Exceptions', KPI: 'Reversal pairs needing attention', VALUE: fmt((rv.facts as any).attention), BASIS: 'Reversal checks' }, { AREA: 'Exceptions', KPI: 'Parked documents with issues', VALUE: fmt(parked.rows.filter(r => r.ISSUES).length), BASIS: 'VBKPF/VBSEG checks' });
    sections.push({ title: 'Exceptions with drill-down references', columns: [['AREA', 'Area'], ['EXCEPTION', 'Exception'], ['REFERENCE', 'Drill-down (T-code document)'], ['DATE', 'Date']], rows: exceptions, note: 'Live BSIK/VBKPF/BKPF/BSID/BVOR.', pageSize: 25 });
    facts.exceptions = exceptions.slice(0, 25);
  }
  const dashboard = {
    type: 'live_kpi_dashboard', toolName: 'eccFiLive', agentName: AGENT,
    data: {
      title: report ? `Executive Financial Accounting Report \u2014 ${c.sys}` : `FI KPIs \u2014 ${c.sys}`,
      subtitle: `Live ECC data, all records, ECC date ${fd(c.now.date)}`,
      tiles: kpiRows.slice(0, 8).map(k => ({ label: `${k.AREA}: ${k.KPI}`, value: k.VALUE })),
      trend: { title: 'FI documents per fiscal year', amountLabel: 'Documents', points: byYear.map(([y, n]) => ({ period: y, amount: n, count: n })) },
      top: { title: 'Vendor open items by aging bucket', valueLabel: 'Items', items: BUCKETS.map(b => ({ name: b, value: v.filter(r => r.BUCKET === b).length })).filter(x => x.value) },
      share: { title: 'Documents by status', valueLabel: 'Documents', slices: [{ name: bstat(c, ''), value: total - special.length }, ...[...bst.entries()].map(([k, n]) => ({ name: bstat(c, k), value: n }))] },
      insights: kpiRows.slice(0, 6).map(k => `${k.AREA} \u2014 ${k.KPI}: ${k.VALUE}`),
      note: 'All values counted from live ECC tables; nothing sampled or estimated.',
      meta: { scope: 'SAP ECC Financial Accounting', totalRecords: total, recordLabel: 'FI documents', filters: ['All records'], dateRange: `${byYear[0]?.[0] || ''} \u2013 ${latestYear}`, sourceSystem: c.sys, dataTimestamp: new Date().toISOString(), detailShown: report ? exceptions.length : kpiRows.length },
      exportTable: report ? { columns: [{ key: 'AREA', label: 'Area' }, { key: 'EXCEPTION', label: 'Exception' }, { key: 'REFERENCE', label: 'Drill-down' }, { key: 'DATE', label: 'Date' }], rows: exceptions, caption: 'Exceptions with drill-down references' } : { columns: [{ key: 'AREA', label: 'Area' }, { key: 'KPI', label: 'KPI' }, { key: 'VALUE', label: 'Value' }, { key: 'BASIS', label: 'Calculated from' }], rows: kpiRows, caption: 'FI KPIs' }
    }
  };
  return { sections, facts, dashboard, style: report ? 'report' : 'facts' };
}

function rca(c: Ctx): Built {
  const counts = rowCounts(['BKPF', 'VBKPF', 'BSIK', 'BSID']);
  const v = vendorIssueRows(c);
  const cust = customerOpen(c);
  const parked = parkedAnalysis(c);
  const rv = reversalAttention(c);
  const ic = icData(c);
  const a = activity(c);
  const custOver = cust.filter(r => dueDate(r, 'D') < c.now.date);
  const cc = [...new Set(a.docs.filter(d => d.BUDAT >= addDays(a.latestPost, -365)).map(d => d.BUKRS))];
  const ym = { y: c.now.date.slice(0, 4), m: c.now.date.slice(4, 6) };
  const periods = cc.map(b => ({ CC: b, ...periodOpen(c, b, 'S', ym.y, ym.m) }));
  const causes = [
    { AREA: 'Vendor open items overdue', COUNT: v.filter(r => r.OVERDUE_DAYS).length, DETAIL: `${pct(v.filter(r => r.OVERDUE_DAYS).length, v.length)} of ${fmt(v.length)} vendor open items` },
    { AREA: 'Customer open items overdue', COUNT: custOver.length, DETAIL: `${pct(custOver.length, cust.length)} of ${fmt(cust.length)} customer open items` },
    { AREA: 'Payment-blocked vendor items', COUNT: v.filter(r => r.BLOCK).length, DETAIL: Object.entries(Object.fromEntries(countBy(v.filter(r => r.BLOCK), r => r.BLOCK))).map(([k, n]) => `${k}: ${n}`).join(', ') },
    { AREA: 'Parked documents not posted', COUNT: parked.heads.length, DETAIL: `${parked.rows.filter(r => r.ISSUES).length} with issues; oldest ${fmt(Math.max(0, ...parked.rows.map(r => n0(r.AGE_DAYS))))} days` },
    { AREA: 'Reversals needing attention', COUNT: (rv.facts as any).attention, DETAIL: `${(rv.facts as any).high} high priority` },
    { AREA: 'Intercompany balances at high risk', COUNT: ic.pairRows.filter(r => r.RISK === 'High').length, DETAIL: `${ic.items.length} items with trading partner` },
    { AREA: `Company codes with recent postings whose current period ${ym.y}/${ym.m} is closed`, COUNT: periods.filter(p => !p.open).length, DETAIL: periods.filter(p => !p.open).map(p => `${p.CC} (${p.text})`).slice(0, 5).join('; ') }
  ].sort((x, y) => y.COUNT - x.COUNT);
  return {
    sections: [
      { title: 'What is holding FI back (live counts)', columns: [['AREA', 'Cause'], ['COUNT', 'Count'], ['DETAIL', 'Detail']], rows: causes, stats: [{ label: 'FI documents', value: fmt(counts.get('BKPF') || 0) }, { label: 'Latest posting', value: fd(a.latestPost) }, { label: 'Tables read', value: fmt(c.reads.length) }], note: `Autonomous read-only collection across BKPF, BSIK, BSID, VBKPF/VBSEG*, BVOR, BSIS, T001/T001B, T880, REGUV, USR02. ECC date ${fd(c.now.date)}.` },
      { title: 'Posting-period status for company codes with postings in the latest year', columns: [['CC', 'Company code'], ['open', 'Current period open'], ['text', 'Posting period setting']], rows: periods.map(p => ({ ...p, open: p.open ? 'Yes' : 'No' })), note: 'Live T001/T001B.' },
      ...rv.sections.slice(0, 1).map(s => ({ ...s, rows: s.rows.slice(0, 50) })),
      { title: 'ECC sources read for this analysis', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result']], rows: c.reads, note: 'Each read was executed just now (read-only).' }
    ],
    facts: { causes, latest_posting: fd(a.latestPost), posting_periods: periods.slice(0, 10), vendor_most_overdue: [...v].sort((x, y) => y.OVERDUE_DAYS - x.OVERDUE_DAYS).slice(0, 5), parked_examples: parked.rows.filter(r => r.ISSUES).slice(0, 5), reversal_examples: ((rv.facts as any).top || []).slice(0, 5), intercompany: ic.pairRows.slice(0, 5) },
    style: 'rca'
  };
}

// ---------- answer ----------
const STYLE: Record<string, string> = {
  facts: 'Answer the question directly from the live facts. Start with a one-sentence answer, then short headings and bullet points with the key numbers and document numbers. If the requested period has no data, say so plainly and point to the most recent period with data given in the facts.',
  explain: 'Explain using only the live evidence: the document(s), their statuses, amounts, links (clearing, payment run, cheque, reversal, parked documents) and the findings, in plain business language; then the most likely reason (labelled as an assessment) and a short "Next steps" list with FI T-codes (FB03, FBV0/FBV3, FBL1N/FBL5N/FBL3N, F110, FCH1, FB08, OB52...).',
  recommend: 'Use two clearly separated sections: "### Live ECC facts" (only values from the data) and "### AI recommendations" (standard SAP FI guidance, labelled as recommendations, ordered by priority, each tied to a fact). Never mix the two.',
  rca: 'Write a concise root-cause analysis: "### Symptom", "### Evidence (live ECC)" with exact values, "### Root cause (assessment)", "### Impact", "### Corrective actions (AI recommendations)". Do not invent anything that is not in the evidence.',
  retrieval: 'Start with the retrieval result: state per ECC source whether it was read successfully (with row counts) or quote the exact SAP error text. Only then summarise the aging balances (totals per bucket and company code, top overdue partners). Never guess if a read failed.',
  report: 'Write an executive summary for management: headline KPIs with exact totals, top exceptions with their drill-down references, and 3-5 recommended actions labelled as AI recommendations. Mention that the report can be exported as PDF, Excel (XLSX), Word and CSV with the buttons on the dashboard.'
};

export async function buildEccFiReport(query: string, intent: EccFiIntent, llm: Llm, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const upd: Update = (a, m) => onAgentUpdate?.(a, m);
  const sys = activeEccSystem();
  const sid = (await eccLiveSystemInfo())?.RFCSYSID || sys?.sysId || '';
  const c: Ctx = { query, q: query.toLowerCase(), now: eccNow(), sys: `SAP ECC ${sid}${sys?.client ? ` (client ${sys.client})` : ''}`.replace(/\s+/g, ' ').trim(), upd, llm, cache: new Map(), reads: [], soft: false };
  const built: Built = intent === 'GL_CURRENT' ? glCurrent(c)
    : intent === 'CUST_TODAY' ? custToday(c)
    : intent === 'VENDOR_ISSUES' ? vendorIssues(c)
    : intent === 'TOP_JE' ? topJournalEntries(c)
    : intent === 'GL_COMPARE' ? glCompare(c)
    : intent === 'CUST_MONTH' ? custMonth(c)
    : intent === 'PAYMENTS' ? payments(c)
    : intent === 'TRACE' ? trace(c)
    : intent === 'PARKED_ISSUES' ? parkedIssues(c)
    : intent === 'REVERSALS' ? reversalAttention(c)
    : intent === 'ASSETS_PROBLEMS' ? assetsProblems(c)
    : intent === 'AGING' ? aging(c, false)
    : intent === 'AGING_ERROR' ? aging(c, true)
    : intent === 'IC_RISK' ? icRisk(c, false)
    : intent === 'IC_ACTIONS' ? icRisk(c, true)
    : intent === 'GL_EXPLAIN' ? glExplain(c)
    : intent === 'CUST_REVERSALS' ? custReversals(c)
    : intent === 'VENDOR_COUNT' ? vendorCount(c)
    : intent === 'KPIS' ? await kpis(c, false)
    : intent === 'PAYMENTS_TREND' ? paymentsTrend(c)
    : intent === 'PARKED_EXCEPTIONS' ? parkedExceptions(c)
    : intent === 'CUST_QUALITY' ? custQuality(c)
    : intent === 'ASSETS_EVIDENCE' ? assetsEvidence(c)
    : intent === 'RCA' ? rca(c)
    : await kpis(c, true);
  upd(AGENT, 'Composing the answer from the live ECC evidence...');
  const evidence = JSON.stringify({ facts: built.facts, notes: built.sections.map(s => `${s.title}: ${s.note}`) }).slice(0, 28_000);
  let text = '';
  try {
    text = (await llm(
      `You are a senior SAP FI consultant answering for ${c.sys}. Use ONLY the live ECC facts provided (read just now, read-only). Never invent numbers, documents, accounts, customers, vendors, dates or causes; quote document numbers and status texts exactly as given. Amounts in different currencies are not comparable and were not converted. ${STYLE[built.style || 'facts']} Do not mention JSON.`,
      `Question: ${query}\n\nLive ECC facts:\n${evidence}`)).trim();
  } catch { /* the tables still carry the live data */ }
  if (!text) text = built.sections.map(s => `${s.title}: ${(s.stats || []).map(x => `${x.label} ${x.value}`).join(', ')}`).join('\n');
  const toolResults: any[] = built.sections.map(s => ({
    type: 'mm_live_report', toolName: 'eccFiLive', agentName: AGENT,
    data: { reportTitle: s.title, summaryStats: s.stats || [], columns: s.columns.map(([k, l]) => ({ key: k, label: l })), rows: s.rows, note: `${s.note} (${c.sys}, read ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`, pageSize: s.pageSize || (s.rows.length > 25 ? 25 : undefined), downloadable: true }
  }));
  if (built.dashboard) toolResults.unshift(built.dashboard);
  const first = toolResults.find(r => r.type === 'mm_live_report');
  if (first) first.data.answer = text;
  return { text, toolResults };
}

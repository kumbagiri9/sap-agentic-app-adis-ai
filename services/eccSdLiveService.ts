// Server-only SAP ECC Sales & Distribution answers from live ECC tables (read-only, RFC_READ_TABLE): sales documents
// (VBAK/VBAP/VBUK/VBUP/VBEP/VBUV), deliveries (LIKP/LIPS), billing (VBRK/VBRP, BSID), document flow (VBFA), pricing (KONV,
// T683S), credit (KNKK), change documents (CDHDR). Every status, block, reason and category text comes from ECC (DD07T and
// the SD text tables); the "current" date is the ECC system date. Nothing is assumed or filled in.
import { activeEccSystem } from './platform/sapSystems';
import { eccLiveSystemInfo } from './eccLiveConnector';
import { eccTableSchema } from './eccLiveDataService';
import {
  addDays, countBy, eccNow, errText, fd, fieldValueTexts, fmt, ft, inList, monthStart, n0, pct, quote, readAll, readIn,
  readUsers, rowCounts, sapException, spras, toDate, weekStart, type Built, type Llm, type Row, type Section, type Update
} from './eccBasisLiveService';

export type EccSdIntent =
  'ORDERS_CURRENT' | 'DELIVERIES_TODAY' | 'BILLING_OPEN' | 'CREDIT_BLOCKS' | 'ORDERS_COMPARE' | 'DELIVERIES_COMPARE' |
  'DELIVERY_BLOCKS' | 'TRACE' | 'PRICING_ANOMALIES' | 'ATP_ATTENTION' | 'RETURNS_PROBLEMS' | 'INCOMPLETE_ORDERS' |
  'SHIPPING_RISK' | 'ORDER_EXPLAIN' | 'DELIVERY_ATP' | 'BILLING_COUNT' | 'KPIS' | 'DELIVERY_BLOCK_TREND' |
  'PRICING_EXCEPTIONS' | 'DELIVERY_QUALITY' | 'RETURNS_EVIDENCE' | 'INCOMPLETE_ERROR' | 'SHIPPING_ACTIONS' | 'RCA' | 'EXEC_REPORT';

/** SD analysis questions in ECC mode; null for everything else (simple lists and lookups keep their existing tools). */
export function classifyEccSdIntent(query: string): EccSdIntent | null {
  const s = query.toLowerCase();
  const has = (re: RegExp) => re.test(s);
  const sd = has(/\bsales (orders?|documents?)\b|\bdeliver(y|ies)\b|\bbilling documents?\b|\binvoices?\b|\bcredit blocks?\b|\bdelivery blocks?\b|\bpricing\b|\bcondition records?\b|\batp\b|\bavailability check\b|\bschedule lines?\b|\bcustomer returns?\b|\breturns orders?\b|\bincomplete orders?\b|\bincompletion\b|\bshipping status\b|sales (&|and) distribution|\bsd\b/);
  if (!sd) return null;
  if (has(/\bexecutive\b/)) return 'EXEC_REPORT';
  if (has(/root[- ]cause/)) return 'RCA';
  if (has(/\bkpis?\b/)) return 'KPIS';
  if (has(/\btrace\b/)) return 'TRACE';
  if (has(/\bincomplete orders?\b|\bincompletion\b/)) return has(/cannot be retrieved|can'?t be retrieved|not be retrieved|instead of guessing/) ? 'INCOMPLETE_ERROR' : 'INCOMPLETE_ORDERS';
  if (has(/\bcustomer returns?\b|\breturns orders?\b/)) return has(/document numbers|underlying|source evidence|\bevidence\b/) ? 'RETURNS_EVIDENCE' : 'RETURNS_PROBLEMS';
  if (has(/\bpricing\b|\bcondition records?\b/)) return has(/exception|expected|configuration|do not match|don'?t match|mismatch/) ? 'PRICING_EXCEPTIONS' : 'PRICING_ANOMALIES';
  if (has(/\batp\b|\bavailability check\b|\bschedule lines?\b/)) return has(/\bdeliver(y|ies)\b/) ? 'DELIVERY_ATP' : 'ATP_ATTENTION';
  if (has(/\bcredit blocks?\b/)) return 'CREDIT_BLOCKS';
  if (has(/\bdelivery blocks?\b/)) return has(/\btrend\b|over the last|\bmonths?\b/) ? 'DELIVERY_BLOCK_TREND' : 'DELIVERY_BLOCKS';
  if (has(/\bshipping status\b/)) return has(/recommend|corrective|actions?\b/) ? 'SHIPPING_ACTIONS' : 'SHIPPING_RISK';
  if (has(/\bbilling documents?\b|\binvoices?\b/)) {
    if (has(/\bcount\b|how many/)) return 'BILLING_COUNT';
    if (has(/\bopen\b|incomplete|failed|blocked|overdue|not posted/)) return 'BILLING_OPEN';
    return null;
  }
  if (has(/\bdeliver(y|ies)\b/)) {
    if (has(/\bcompare\b|last month|previous month|\bversus\b|\bvs\.?\b/)) return 'DELIVERIES_COMPARE';
    if (has(/duplicate|anomal|data[- ]quality/)) return 'DELIVERY_QUALITY';
    if (has(/created or changed|changed today|created today|\btoday\b/)) return 'DELIVERIES_TODAY';
    return null;
  }
  if (has(/\bsales orders?\b/)) {
    if (has(/\bcompare\b|last week|previous week|\bversus\b|\bvs\.?\b/)) return 'ORDERS_COMPARE';
    if (has(/\bwhy\b|\bexplain\b|delayed|blocked|failed|incomplete/)) return 'ORDER_EXPLAIN';
    if (has(/\bcurrent\b|\blive\b|summari[sz]e|statuses/)) return 'ORDERS_CURRENT';
  }
  return null;
}

const AGENT = 'SAP ECC SD Live Agent';
type Ctx = { query: string; q: string; now: { date: string; time: string; source: string }; sys: string; upd: Update; llm: Llm; cache: Map<string, any> };
const cached = <T>(c: Ctx, key: string, load: () => T): T => { if (!c.cache.has(key)) c.cache.set(key, load()); return c.cache.get(key); };
const textTable = (c: Ctx, table: string, key: string, text: string, lang = 'SPRAS') => cached(c, `t:${table}`, () =>
  new Map(spras() ? readAll(table, [key, text], `${lang} = ${quote(spras())}`).rows.map(r => [r[key], r[text]]) : []));
const codeWithText = (m: Map<string, string>, re: RegExp) => [...m.entries()].filter(([, t]) => re.test(t)).map(([k]) => k);
const label = (m: Map<string, string>, code: string) => code ? `${code} \u2014 ${m.get(code) || ''}`.replace(/ \u2014 $/, '') : '';
const days = (from: string, to: string) => Math.round((toDate(to).getTime() - toDate(from).getTime()) / 86_400_000);
const money = (rows: { v: number; cur: string }[]) => { const m = new Map<string, number>(); for (const r of rows) m.set(r.cur || '?', (m.get(r.cur || '?') || 0) + r.v); return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${k}`).join('; ') || '0'; };
const tokens = (q: string) => [...new Set((q.match(/\b\d{4,10}\b/g) || []))];
const pad10 = (s: string) => s.padStart(10, '0');

// ---------- cached live datasets ----------
const VBAK_F = ['VBELN', 'AUART', 'VBTYP', 'ERDAT', 'ERNAM', 'AEDAT', 'VKORG', 'VTWEG', 'SPART', 'KUNNR', 'NETWR', 'WAERK', 'LIFSK', 'FAKSK', 'KNUMV', 'AUGRU', 'BUKRS_VF', 'VDATU', 'KALSM', 'KKBER', 'VGBEL'];
const salesDocs = (c: Ctx): Row[] => cached(c, 'vbak', () => { c.upd(AGENT, 'Reading all sales documents (VBAK)...'); return readAll('VBAK', VBAK_F, `VBELN <> ''`).rows; });
const vbuk = (c: Ctx): Map<string, Row> => cached(c, 'vbuk', () => { c.upd(AGENT, 'Reading document statuses (VBUK)...'); return new Map(readAll('VBUK', ['VBELN', 'VBTYP', 'GBSTK', 'LFSTK', 'LFGSK', 'FKSTK', 'FKSAK', 'CMGST', 'UVALL', 'WBSTK', 'KOSTK', 'BUCHK', 'ABSTK'], `VBELN <> ''`).rows.map(r => [r.VBELN, r])); });
const items = (c: Ctx): Row[] => cached(c, 'vbap', () => { c.upd(AGENT, 'Reading sales document items (VBAP)...'); return readAll('VBAP', ['VBELN', 'POSNR', 'MATNR', 'WERKS', 'KWMENG', 'VRKME', 'NETWR', 'WAERK', 'ABGRU', 'PSTYV', 'ERDAT'], `VBELN <> ''`).rows; });
const vbup = (c: Ctx): Map<string, Row> => cached(c, 'vbup', () => new Map(readAll('VBUP', ['VBELN', 'POSNR', 'GBSTA', 'LFSTA', 'FKSTA', 'UVALL'], `VBELN <> ''`).rows.map(r => [`${r.VBELN}|${r.POSNR}`, r])));
const schedLines = (c: Ctx): Row[] => cached(c, 'vbep', () => { c.upd(AGENT, 'Reading schedule lines / ATP confirmations (VBEP)...'); return readAll('VBEP', ['VBELN', 'POSNR', 'ETENR', 'EDATU', 'WMENG', 'BMENG', 'LMENG', 'LIFSP', 'MBDAT', 'WADAT'], `VBELN <> ''`).rows; });
const deliveries = (c: Ctx): Row[] => cached(c, 'likp', () => { c.upd(AGENT, 'Reading deliveries (LIKP)...'); return readAll('LIKP', ['VBELN', 'LFART', 'ERDAT', 'ERZET', 'ERNAM', 'AEDAT', 'AENAM', 'VSTEL', 'VKORG', 'KUNNR', 'LFDAT', 'WADAT', 'WADAT_IST', 'LIFSK', 'ROUTE'], `VBELN <> ''`).rows; });
const delItems = (c: Ctx): Row[] => cached(c, 'lips', () => { c.upd(AGENT, 'Reading delivery items (LIPS)...'); return readAll('LIPS', ['VBELN', 'POSNR', 'MATNR', 'WERKS', 'LFIMG', 'VRKME', 'VGBEL', 'VGPOS', 'ERDAT'], `VBELN <> ''`).rows; });
const billing = (c: Ctx): Row[] => cached(c, 'vbrk', () => { c.upd(AGENT, 'Reading billing documents (VBRK)...'); return readAll('VBRK', ['VBELN', 'FKART', 'VBTYP', 'FKDAT', 'ERDAT', 'ERNAM', 'RFBSK', 'FKSTO', 'SFAKN', 'NETWR', 'WAERK', 'KUNAG', 'VKORG', 'BUKRS', 'KNUMV', 'BELNR', 'ZTERM'], `VBELN <> ''`).rows; });
const st = (c: Ctx, field: string) => cached(c, `dom:VBUK:${field}`, () => fieldValueTexts('VBUK', field));
const cats = (c: Ctx) => cached(c, 'cats', () => fieldValueTexts('VBAK', 'VBTYP'));
const orderCats = (c: Ctx) => codeWithText(cats(c), /^order\b/i);
const returnCats = (c: Ctx) => codeWithText(cats(c), /^returns$/i);
const doneCode = (c: Ctx, field: string) => codeWithText(st(c, field), /^completely/i);
const isOpen = (c: Ctx, field: string, v: string | undefined) => !!v && v.trim() !== '' && !doneCode(c, field).includes(v);
const maxDate = (rows: Row[], f: string) => rows.reduce((m, r) => (r[f] && r[f] > m && r[f] !== '00000000' ? r[f] : m), '');
const orders = (c: Ctx) => salesDocs(c).filter(d => orderCats(c).includes(d.VBTYP));
const textsLifsk = (c: Ctx) => textTable(c, 'TVLST', 'LIFSP', 'VTEXT');
const textsFaksk = (c: Ctx) => textTable(c, 'TVFST', 'FAKSP', 'VTEXT');
const textsAuart = (c: Ctx) => textTable(c, 'TVAKT', 'AUART', 'BEZEI');
const textsFkart = (c: Ctx) => textTable(c, 'TVFKT', 'FKART', 'VTEXT');
const textsLfart = (c: Ctx) => textTable(c, 'TVLKT', 'LFART', 'VTEXT');
const textsAugru = (c: Ctx) => textTable(c, 'TVAUT', 'AUGRU', 'BEZEI');
const textsKschl = (c: Ctx) => cached(c, 't:T685T', () => new Map(spras() ? readAll('T685T', ['KSCHL', 'VTEXT'], `SPRAS = ${quote(spras())} AND KVEWE = 'A' AND KAPPL = 'V'`).rows.map(r => [r.KSCHL, r.VTEXT]) : []));
const credit = (c: Ctx) => codeWithText(st(c, 'CMGST'), /not ok/i);
const orderRow = (c: Ctx, d: Row) => {
  const u = vbuk(c).get(d.VBELN);
  return { VBELN: d.VBELN, TYPE: label(textsAuart(c), d.AUART), CREATED: fd(d.ERDAT), BY: d.ERNAM, SALES_ORG: `${d.VKORG}/${d.VTWEG}/${d.SPART}`, CUSTOMER: d.KUNNR, VALUE: `${n0(d.NETWR).toLocaleString('en-US')} ${d.WAERK}`, OVERALL: label(st(c, 'GBSTK'), u?.GBSTK || ''), DELIVERY: label(st(c, 'LFSTK'), u?.LFSTK || ''), BILLING: label(st(c, 'FKSTK'), u?.FKSTK || ''), CREDIT: label(st(c, 'CMGST'), u?.CMGST || ''), INCOMPLETE: label(st(c, 'UVALL'), u?.UVALL || ''), DELIVERY_BLOCK: label(textsLifsk(c), d.LIFSK), BILLING_BLOCK: label(textsFaksk(c), d.FAKSK) };
};
const ORDER_COLS: [string, string][] = [['VBELN', 'Sales document'], ['TYPE', 'Type'], ['CREATED', 'Created'], ['BY', 'Created by'], ['SALES_ORG', 'Sales area'], ['CUSTOMER', 'Sold-to'], ['VALUE', 'Net value'], ['OVERALL', 'Overall status'], ['DELIVERY', 'Delivery status'], ['BILLING', 'Billing status'], ['CREDIT', 'Credit status'], ['INCOMPLETE', 'Incompletion'], ['DELIVERY_BLOCK', 'Delivery block'], ['BILLING_BLOCK', 'Billing block']];
const statusTable = (c: Ctx, docs: Row[], fields: [string, string][]) => fields.flatMap(([f, lab]) => [...countBy(docs, d => vbuk(c).get(d.VBELN)?.[f] || '').entries()].map(([k, n]) => ({ STATUS: lab, VALUE: label(st(c, f), k) || '(not set)', COUNT: n, SHARE: pct(n, docs.length) })));
/** Records in [from,to]; when there are none, the most recent records are added and labelled as such. */
function windowOrLatest(rows: Row[], f: string, from: string, to: string) {
  const inWin = rows.filter(r => r[f] >= from && r[f] <= to);
  const latest = maxDate(rows, f);
  return { inWin, latest, recent: inWin.length ? [] : rows.filter(r => r[f] && r[f] !== '00000000').sort((a, b) => b[f].localeCompare(a[f])).slice(0, 50) };
}

// ---------- builders ----------
function ordersCurrent(c: Ctx): Built {
  const all = orders(c);
  const open = all.filter(d => isOpen(c, 'GBSTK', vbuk(c).get(d.VBELN)?.GBSTK));
  const blocked = open.filter(d => d.LIFSK || d.FAKSK || credit(c).includes(vbuk(c).get(d.VBELN)?.CMGST || ''));
  const latest = maxDate(all, 'ERDAT');
  return {
    sections: [
      { title: 'Open sales orders \u2014 status summary', columns: [['STATUS', 'Status field'], ['VALUE', 'Status'], ['COUNT', 'Open orders'], ['SHARE', 'Share']], rows: statusTable(c, open, [['GBSTK', 'Overall'], ['LFSTK', 'Delivery'], ['FKSTK', 'Billing'], ['CMGST', 'Credit check'], ['UVALL', 'Incompletion']]), stats: [{ label: 'Sales orders (all)', value: fmt(all.length) }, { label: 'Open (not completely processed)', value: fmt(open.length) }, { label: 'Open with a block', value: fmt(blocked.length) }, { label: 'Latest order created', value: fd(latest) }], note: `Live VBAK + VBUK, document categories ${orderCats(c).map(k => label(cats(c), k)).join(', ')}; status texts from DD07T. ECC date ${fd(c.now.date)}.` },
      { title: 'Open sales orders (latest first)', columns: ORDER_COLS, rows: open.sort((a, b) => b.ERDAT.localeCompare(a.ERDAT)).slice(0, 500).map(d => orderRow(c, d)), note: 'Live VBAK/VBUK.', pageSize: 25 }
    ],
    facts: { ecc_date: fd(c.now.date), orders_total: all.length, open: open.length, open_blocked: blocked.length, latest_order_date: fd(latest), open_value: money(open.map(d => ({ v: n0(d.NETWR), cur: d.WAERK }))), status_summary: statusTable(c, open, [['GBSTK', 'Overall'], ['LFSTK', 'Delivery'], ['FKSTK', 'Billing'], ['CMGST', 'Credit'], ['UVALL', 'Incompletion']]), newest_open: open.slice(0, 8).map(d => orderRow(c, d)) }
  };
}

function deliveriesToday(c: Ctx): Built {
  const dl = deliveries(c);
  const today = dl.filter(d => d.ERDAT === c.now.date || d.AEDAT === c.now.date);
  c.upd(AGENT, 'Reading delivery change documents (CDHDR, object LIEFERUNG)...');
  const changes = readAll('CDHDR', ['OBJECTID', 'USERNAME', 'UDATE', 'UTIME', 'TCODE', 'CHANGE_IND'], `OBJECTCLAS = 'LIEFERUNG' AND UDATE = ${quote(c.now.date)}`).rows;
  const latestCreate = maxDate(dl, 'ERDAT'); const latestChange = maxDate(dl, 'AEDAT');
  const lastDay = latestChange > latestCreate ? latestChange : latestCreate;
  const recent = today.length ? [] : dl.filter(d => d.ERDAT === lastDay || d.AEDAT === lastDay);
  const recentChanges = today.length || !lastDay ? [] : readAll('CDHDR', ['OBJECTID', 'USERNAME', 'UDATE', 'UTIME', 'TCODE', 'CHANGE_IND'], `OBJECTCLAS = 'LIEFERUNG' AND UDATE = ${quote(lastDay)}`).rows;
  const row = (d: Row) => ({ VBELN: d.VBELN, TYPE: label(textsLfart(c), d.LFART), CREATED: `${fd(d.ERDAT)} ${ft(d.ERZET)}`, CREATED_BY: d.ERNAM, CHANGED: fd(d.AEDAT), CHANGED_BY: d.AENAM, SHIP_POINT: d.VSTEL, SHIP_TO: d.KUNNR, PLANNED_GI: fd(d.WADAT), ACTUAL_GI: fd(d.WADAT_IST) });
  const cols: [string, string][] = [['VBELN', 'Delivery'], ['TYPE', 'Type'], ['CREATED', 'Created'], ['CREATED_BY', 'Created by'], ['CHANGED', 'Changed on'], ['CHANGED_BY', 'Changed by'], ['SHIP_POINT', 'Shipping point'], ['SHIP_TO', 'Ship-to'], ['PLANNED_GI', 'Planned GI'], ['ACTUAL_GI', 'Actual GI']];
  const chCols: [string, string][] = [['OBJECTID', 'Delivery'], ['USERNAME', 'User'], ['UDATE', 'Date'], ['UTIME', 'Time'], ['TCODE', 'Transaction / process'], ['CHANGE_IND', 'Change type']];
  const sections: Section[] = [
    { title: `Deliveries created or changed today (${fd(c.now.date)})`, columns: cols, rows: today.map(row), stats: [{ label: 'Today', value: fmt(today.length) }, { label: 'Change documents today', value: fmt(changes.length) }, { label: 'Deliveries (all)', value: fmt(dl.length) }, { label: 'Latest creation / change', value: `${fd(latestCreate)} / ${fd(latestChange)}` }], note: `Live LIKP (ERDAT/AEDAT = ECC date ${fd(c.now.date)}, ${c.now.source}) and CDHDR object class LIEFERUNG.` },
    { title: 'Delivery change documents today (who and which transaction)', columns: chCols, rows: changes.map(x => ({ ...x, UDATE: fd(x.UDATE), UTIME: ft(x.UTIME) })), note: 'Live CDHDR.' }
  ];
  if (!today.length && lastDay) sections.push({ title: `No deliveries today \u2014 most recent activity day ${fd(lastDay)}`, columns: cols, rows: recent.map(row), note: `Shown for context: the latest day with delivery creations or changes in LIKP. Change documents that day: ${recentChanges.length}.` }, { title: `Delivery change documents on ${fd(lastDay)}`, columns: chCols, rows: recentChanges.map(x => ({ ...x, UDATE: fd(x.UDATE), UTIME: ft(x.UTIME) })), note: 'Live CDHDR.' });
  return { sections, facts: { ecc_date: fd(c.now.date), today: today.length, today_rows: today.slice(0, 20).map(row), today_changes: changes.slice(0, 20), users_today: Object.fromEntries(countBy([...today.map(d => d.ERNAM), ...changes.map(x => x.USERNAME)], u => u)), latest_activity_day: fd(lastDay), latest_day_rows: recent.slice(0, 10).map(row), latest_day_changes: recentChanges.slice(0, 10) } };
}

function billingOpen(c: Ctx): Built {
  const bills = billing(c);
  const rf = cached(c, 'dom:RFBSK', () => fieldValueTexts('VBRK', 'RFBSK'));
  const posted = codeWithText(rf, /posting document has been created|posted via invoice list$|not relevant for accounting|canceled/i);
  c.upd(AGENT, 'Reading open customer items for billing documents (BSID)...');
  const ar = readAll('BSID', ['BUKRS', 'KUNNR', 'BELNR', 'GJAHR', 'VBELN', 'ZFBDT', 'ZBD1T', 'ZBD2T', 'ZBD3T', 'DMBTR', 'SHKZG', 'WAERS'], `VBELN <> ''`).rows;
  const arBy = new Map<string, Row[]>(); for (const a of ar) arBy.set(a.VBELN, [...(arBy.get(a.VBELN) || []), a]);
  const rows = bills.map(b => {
    const u = vbuk(c).get(b.VBELN);
    const issues: string[] = [];
    if (!posted.includes(b.RFBSK) && b.FKSTO !== 'X') issues.push(`Not posted to accounting: ${label(rf, b.RFBSK) || '(blank) ' + (rf.get('') || '')}`);
    if (u && isOpen(c, 'UVALL', u.UVALL)) issues.push(`Incomplete: ${label(st(c, 'UVALL'), u.UVALL)}`);
    const open = arBy.get(b.VBELN) || [];
    let overdueDays = 0;
    for (const a of open) { const due = addDays(a.ZFBDT, Math.max(n0(a.ZBD1T), n0(a.ZBD2T), n0(a.ZBD3T))); if (due < c.now.date) overdueDays = Math.max(overdueDays, days(due, c.now.date)); }
    if (open.length) issues.push(overdueDays ? `Overdue ${fmt(overdueDays)} days (open item ${open[0].BELNR})` : `Open receivable (not yet due)`);
    return { VBELN: b.VBELN, TYPE: label(textsFkart(c), b.FKART), DATE: fd(b.FKDAT), BY: b.ERNAM, PAYER: b.KUNAG, VALUE: `${n0(b.NETWR).toLocaleString('en-US')} ${b.WAERK}`, POSTING: label(rf, b.RFBSK) || rf.get('') || '', CANCELLED: b.FKSTO === 'X' ? 'Yes' : '', OPEN_AMOUNT: open.length ? open.map(a => `${a.DMBTR} ${a.WAERS}`).join('; ') : '', OVERDUE_DAYS: overdueDays || '', ISSUES: issues.join('; ') };
  }).filter(r => r.ISSUES);
  const cat = countBy(rows.flatMap(r => r.ISSUES.split('; ').map(i => i.replace(/:.*$| \d.*$| \(.*$/, ''))), x => x);
  return {
    sections: [
      { title: 'Billing documents that are open, incomplete, not posted, blocked or overdue', columns: [['VBELN', 'Billing document'], ['TYPE', 'Type'], ['DATE', 'Billing date'], ['BY', 'Created by'], ['PAYER', 'Payer'], ['VALUE', 'Net value'], ['POSTING', 'Posting status (RFBSK)'], ['OPEN_AMOUNT', 'Open receivable'], ['OVERDUE_DAYS', 'Days overdue'], ['ISSUES', 'Issues']], rows: rows.sort((a, b) => n0(b.OVERDUE_DAYS) - n0(a.OVERDUE_DAYS) || b.DATE.localeCompare(a.DATE)), stats: [{ label: 'Billing documents (all)', value: fmt(bills.length) }, { label: 'With issues', value: fmt(rows.length) }, ...[...cat.entries()].map(([k, v]) => ({ label: k, value: fmt(v) }))], note: `Live VBRK, VBUK and BSID (open items with the billing document in VBELN; due date = baseline date + longest payment term days). Posting status texts from DD07T (RFBSK); "posted" = ${posted.map(k => label(rf, k)).join(', ')}. ECC date ${fd(c.now.date)}.`, pageSize: 25 },
      { title: 'Issues by type', columns: [['ISSUE', 'Issue'], ['COUNT', 'Billing documents']], rows: [...cat.entries()].map(([k, v]) => ({ ISSUE: k, COUNT: v })), note: 'Live VBRK/VBUK/BSID.' }
    ],
    facts: { billing_total: bills.length, with_issues: rows.length, by_issue: Object.fromEntries(cat), most_overdue: rows.filter(r => r.OVERDUE_DAYS).slice(0, 10), not_posted_examples: rows.filter(r => r.ISSUES.includes('Not posted')).slice(0, 8) }
  };
}

function creditBlocks(c: Ctx): Built {
  const codes = credit(c);
  const docs = salesDocs(c).filter(d => codes.includes(vbuk(c).get(d.VBELN)?.CMGST || '') && isOpen(c, 'GBSTK', vbuk(c).get(d.VBELN)?.GBSTK));
  c.upd(AGENT, 'Reading customer credit limits (KNKK)...');
  const knkk = new Map(readIn('KNKK', ['KUNNR', 'KKBER', 'KLIMK', 'SKFOR', 'SSOBL', 'CTLPC', 'CRBLB'], 'KUNNR', [...new Set(docs.map(d => d.KUNNR))]).map(k => [`${k.KUNNR}|${k.KKBER}`, k]));
  const rows = docs.map(d => {
    const k = knkk.get(`${d.KUNNR}|${d.KKBER}`);
    const exposure = k ? n0(k.SKFOR) + n0(k.SSOBL) : 0;
    return { VBELN: d.VBELN, TYPE: label(textsAuart(c), d.AUART), CREATED: fd(d.ERDAT), AGE_DAYS: d.ERDAT ? days(d.ERDAT, c.now.date) : '', CUSTOMER: d.KUNNR, VALUE: n0(d.NETWR), CURRENCY: d.WAERK, CREDIT_STATUS: label(st(c, 'CMGST'), vbuk(c).get(d.VBELN)?.CMGST || ''), CREDIT_AREA: d.KKBER, LIMIT: k ? k.KLIMK : 'No credit master (KNKK)', RECEIVABLES: k ? k.SKFOR : '', EXPOSURE_PCT: k && n0(k.KLIMK) ? pct(exposure, n0(k.KLIMK)) : '', BLOCKED_CUSTOMER: k?.CRBLB === 'X' ? 'Yes' : '' };
  }).sort((a, b) => b.VALUE - a.VALUE || n0(b.AGE_DAYS) - n0(a.AGE_DAYS));
  return {
    sections: [{ title: 'Top 20 credit-blocked open sales documents (by value, then age)', columns: [['VBELN', 'Sales document'], ['TYPE', 'Type'], ['CREATED', 'Created'], ['AGE_DAYS', 'Age (days)'], ['CUSTOMER', 'Customer'], ['VALUE', 'Net value'], ['CURRENCY', 'Currency'], ['CREDIT_STATUS', 'Credit status'], ['CREDIT_AREA', 'Credit control area'], ['LIMIT', 'Credit limit'], ['RECEIVABLES', 'Receivables'], ['EXPOSURE_PCT', 'Exposure vs limit'], ['BLOCKED_CUSTOMER', 'Customer blocked in credit mgmt']], rows: rows.slice(0, 20), stats: [{ label: 'Credit-blocked open documents', value: fmt(rows.length) }, { label: 'Blocked value', value: money(rows.map(r => ({ v: r.VALUE, cur: r.CURRENCY }))) }, { label: 'Customers affected', value: fmt(new Set(rows.map(r => r.CUSTOMER)).size) }], note: `Live VBUK credit status ${codes.map(k => label(st(c, 'CMGST'), k)).join(' / ')} (texts from DD07T) on open documents, VBAK values and KNKK credit data. Values in different currencies are not converted; ranking uses the document value.` }],
    facts: { credit_blocked: rows.length, value: money(rows.map(r => ({ v: r.VALUE, cur: r.CURRENCY }))), top20: rows.slice(0, 20) }
  };
}

function ordersCompare(c: Ctx): Built {
  const all = orders(c);
  const thisMon = weekStart(c.now.date), lastMon = addDays(thisMon, -7), lastSun = addDays(thisMon, -1);
  const elapsed = days(thisMon, c.now.date) + 1; const lastSame = addDays(lastMon, elapsed - 1);
  const thisW = all.filter(d => d.ERDAT >= thisMon && d.ERDAT <= c.now.date), lastW = all.filter(d => d.ERDAT >= lastMon && d.ERDAT <= lastSun), lastWS = lastW.filter(d => d.ERDAT <= lastSame);
  const dims: [string, (d: Row) => string][] = [['Order type', d => label(textsAuart(c), d.AUART)], ['Sales organization', d => d.VKORG], ['Sold-to', d => d.KUNNR], ['Created by', d => d.ERNAM]];
  const sections: Section[] = [{ title: 'Sales orders: this week vs last week', columns: [['MEASURE', 'Measure'], ['LAST_WEEK', `Last week (${fd(lastMon)}\u2013${fd(lastSun)})`], ['LAST_SAME', `Last week, first ${elapsed} day(s)`], ['THIS_WEEK', `This week (${fd(thisMon)}\u2013${fd(c.now.date)})`], ['CHANGE', 'Change (like for like)']], rows: [
    { MEASURE: 'Orders', LAST_WEEK: lastW.length, LAST_SAME: lastWS.length, THIS_WEEK: thisW.length, CHANGE: thisW.length - lastWS.length },
    { MEASURE: 'Net value', LAST_WEEK: money(lastW.map(d => ({ v: n0(d.NETWR), cur: d.WAERK }))), LAST_SAME: money(lastWS.map(d => ({ v: n0(d.NETWR), cur: d.WAERK }))), THIS_WEEK: money(thisW.map(d => ({ v: n0(d.NETWR), cur: d.WAERK }))), CHANGE: '' }
  ], stats: [{ label: 'This week', value: fmt(thisW.length) }, { label: 'Last week', value: fmt(lastW.length) }, { label: 'Latest order created', value: fd(maxDate(all, 'ERDAT')) }], note: `Live VBAK, every sales order (categories ${orderCats(c).join(', ')}) by creation date; complete dataset. ECC date ${fd(c.now.date)}.` }];
  for (const [lab, key] of dims) {
    const a = countBy(lastW, key), b = countBy(thisW, key);
    sections.push({ title: `Change by ${lab.toLowerCase()}`, columns: [['KEY', lab], ['LAST_WEEK', 'Last week'], ['THIS_WEEK', 'This week'], ['CHANGE', 'Change']], rows: [...new Set([...a.keys(), ...b.keys()])].map(k => ({ KEY: k || '(blank)', LAST_WEEK: a.get(k) || 0, THIS_WEEK: b.get(k) || 0, CHANGE: (b.get(k) || 0) - (a.get(k) || 0) })).sort((x, y) => Math.abs(y.CHANGE) - Math.abs(x.CHANGE)).slice(0, 15), note: 'Live VBAK.' });
  }
  const recentWeeks = [...countBy(all.filter(d => d.ERDAT >= addDays(c.now.date, -365)), d => weekStart(d.ERDAT)).entries()].sort().reverse().slice(0, 12).map(([w, n]) => ({ WEEK: fd(w), ORDERS: n }));
  sections.push({ title: 'Weeks with sales orders in the last 12 months', columns: [['WEEK', 'Week starting'], ['ORDERS', 'Orders']], rows: recentWeeks, note: 'Live VBAK; shows where order activity actually is.' });
  return { sections, facts: { this_week: thisW.map(d => orderRow(c, d)), last_week: lastW.map(d => orderRow(c, d)), last_week_same_days: lastWS.length, weeks_with_orders_last_12_months: recentWeeks } };
}

function deliveriesCompare(c: Ctx): Built {
  const dl = deliveries(c);
  const thisStart = monthStart(c.now.date), lastEnd = addDays(thisStart, -1), lastStart = monthStart(lastEnd);
  const thisM = dl.filter(d => d.ERDAT >= thisStart && d.ERDAT <= c.now.date), lastM = dl.filter(d => d.ERDAT >= lastStart && d.ERDAT <= lastEnd);
  const byMonth = [...countBy(dl, d => d.ERDAT.slice(0, 6)).entries()].sort().reverse();
  const lastTwo = byMonth.slice(0, 2);
  const dims: [string, (d: Row) => string][] = [['Delivery type', d => label(textsLfart(c), d.LFART)], ['Shipping point', d => d.VSTEL], ['Ship-to', d => d.KUNNR], ['Goods issue', d => d.WADAT_IST && d.WADAT_IST !== '00000000' ? 'Goods issue posted' : 'No goods issue yet']];
  const sections: Section[] = [{ title: 'Deliveries: this month vs last month (complete dataset)', columns: [['MEASURE', 'Measure'], ['LAST', `Last month (${fd(lastStart)}\u2013${fd(lastEnd)})`], ['THIS', `This month (${fd(thisStart)}\u2013${fd(c.now.date)})`], ['CHANGE', 'Change']], rows: [{ MEASURE: 'Deliveries created', LAST: lastM.length, THIS: thisM.length, CHANGE: thisM.length - lastM.length }, { MEASURE: 'Goods issue posted', LAST: lastM.filter(d => d.WADAT_IST && d.WADAT_IST !== '00000000').length, THIS: thisM.filter(d => d.WADAT_IST && d.WADAT_IST !== '00000000').length, CHANGE: '' }], stats: [{ label: 'Deliveries read (all)', value: fmt(dl.length) }, { label: 'This month', value: fmt(thisM.length) }, { label: 'Last month', value: fmt(lastM.length) }, { label: 'Latest delivery month', value: lastTwo[0] ? `${lastTwo[0][0].slice(0, 4)}-${lastTwo[0][0].slice(4)}` : 'none' }], note: `Every LIKP delivery was read (${fmt(dl.length)}); nothing is sampled. ECC date ${fd(c.now.date)}.` }];
  for (const [lab, key] of dims) {
    const a = countBy(lastM, key), b = countBy(thisM, key);
    sections.push({ title: `Change by ${lab.toLowerCase()}`, columns: [['KEY', lab], ['LAST', 'Last month'], ['THIS', 'This month'], ['CHANGE', 'Change']], rows: [...new Set([...a.keys(), ...b.keys()])].map(k => ({ KEY: k || '(blank)', LAST: a.get(k) || 0, THIS: b.get(k) || 0, CHANGE: (b.get(k) || 0) - (a.get(k) || 0) })).sort((x, y) => Math.abs(y.CHANGE) - Math.abs(x.CHANGE)).slice(0, 15), note: 'Live LIKP.' });
  }
  sections.push({ title: 'Deliveries per month (most recent months with data)', columns: [['MONTH', 'Month'], ['COUNT', 'Deliveries']], rows: byMonth.slice(0, 24).map(([m, n]) => ({ MONTH: `${m.slice(0, 4)}-${m.slice(4)}`, COUNT: n })), note: 'Live LIKP; shows where delivery activity actually is.' });
  return { sections, facts: { this_month: thisM.length, last_month: lastM.length, months_with_data: byMonth.slice(0, 12).map(([m, n]) => `${m}: ${n}`) } };
}

function deliveryBlocks(c: Ctx): Built {
  const tx = textsLifsk(c);
  const toks = tokens(c.query).map(pad10);
  const ord = salesDocs(c).filter(d => d.LIFSK && isOpen(c, 'GBSTK', vbuk(c).get(d.VBELN)?.GBSTK));
  const sl = schedLines(c).filter(s => s.LIFSP && n0(s.WMENG) > 0);
  const dl = deliveries(c).filter(d => d.LIFSK);
  const match = (...vals: string[]) => !toks.length || vals.some(v => toks.includes(pad10(v || '')));
  const rows = [
    ...ord.filter(d => match(d.VBELN, d.KUNNR)).map(d => ({ LEVEL: 'Sales document header', DOCUMENT: d.VBELN, ITEM: '', CUSTOMER: d.KUNNR, CREATED: fd(d.ERDAT), BLOCK: label(tx, d.LIFSK), DELIVERY_STATUS: label(st(c, 'LFSTK'), vbuk(c).get(d.VBELN)?.LFSTK || ''), PLAIN: `No delivery can be created for sales document ${d.VBELN} while delivery block "${tx.get(d.LIFSK) || d.LIFSK}" is set on the header; remove it in VA02 once the reason is cleared.` })),
    ...sl.filter(s => match(s.VBELN)).map(s => ({ LEVEL: 'Schedule line', DOCUMENT: s.VBELN, ITEM: `${s.POSNR}/${s.ETENR}`, CUSTOMER: salesDocs(c).find(d => d.VBELN === s.VBELN)?.KUNNR || '', CREATED: '', BLOCK: label(tx, s.LIFSP), DELIVERY_STATUS: '', PLAIN: `Only schedule line ${s.ETENR} of item ${s.POSNR} (${s.WMENG} ordered, due ${fd(s.EDATU)}) is blocked: "${tx.get(s.LIFSP) || s.LIFSP}"; other lines can still be delivered.` })),
    ...dl.filter(d => match(d.VBELN, d.KUNNR)).map(d => ({ LEVEL: 'Delivery', DOCUMENT: d.VBELN, ITEM: '', CUSTOMER: d.KUNNR, CREATED: fd(d.ERDAT), BLOCK: label(tx, d.LIFSK), DELIVERY_STATUS: label(st(c, 'WBSTK'), vbuk(c).get(d.VBELN)?.WBSTK || ''), PLAIN: `Delivery ${d.VBELN} exists but is blocked ("${tx.get(d.LIFSK) || d.LIFSK}"); picking/goods issue cannot be completed until the block is removed in VL02N.` }))
  ];
  return {
    sections: [
      { title: toks.length ? `Delivery blocks for ${toks.join(', ')}` : 'Delivery blocks on open sales documents, schedule lines and deliveries', columns: [['LEVEL', 'Where'], ['DOCUMENT', 'Document'], ['ITEM', 'Item / line'], ['CUSTOMER', 'Customer'], ['CREATED', 'Created'], ['BLOCK', 'Delivery block'], ['DELIVERY_STATUS', 'Status'], ['PLAIN', 'In plain language']], rows, stats: [{ label: 'Blocked open documents (header)', value: fmt(ord.length) }, { label: 'Blocked schedule lines', value: fmt(sl.length) }, { label: 'Blocked deliveries', value: fmt(dl.length) }, { label: toks.length ? 'Matching the requested object' : 'Shown', value: fmt(rows.length) }], note: `Live VBAK-LIFSK, VBEP-LIFSP and LIKP-LIFSK; block texts from TVLST.${toks.length ? '' : ' No document or customer number was named, so all blocks are listed; name one to filter.'}`, pageSize: 25 },
      { title: 'Delivery blocks by reason', columns: [['BLOCK', 'Delivery block'], ['COUNT', 'Count']], rows: [...countBy(rows, r => r.BLOCK).entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ BLOCK: k, COUNT: v })), note: 'Live VBAK/VBEP/LIKP with TVLST texts.' }
    ],
    facts: { filter: toks, header_blocks: ord.length, schedule_line_blocks: sl.length, delivery_blocks: dl.length, by_reason: Object.fromEntries(countBy(rows, r => r.BLOCK)), examples: rows.slice(0, 12) }
  };
}

function conditions(c: Ctx, knumvs: string[]): Row[] {
  if (!knumvs.length) return [];
  c.upd(AGENT, `Reading pricing conditions (KONV) for ${fmt(knumvs.length)} document(s)...`);
  return readIn('KONV', ['KNUMV', 'KPOSN', 'STUNR', 'KSCHL', 'KBETR', 'KWERT', 'KAWRT', 'WAERS', 'KINAK', 'KSTAT', 'KHERK', 'KOAID', 'KRECH'], 'KNUMV', knumvs);
}
const koaid = (c: Ctx) => cached(c, 'f:KOAID', () => fieldValueTexts('KONV', 'KOAID'));
const condRow = (c: Ctx, k: Row, doc: string) => ({ DOCUMENT: doc, ITEM: k.KPOSN, STEP: k.STUNR, CONDITION: label(textsKschl(c), k.KSCHL), RATE: k.KBETR, VALUE: k.KWERT, CURRENCY: k.WAERS, CLASS: label(koaid(c), k.KOAID), INACTIVE: label(cached(c, 'f:KINAK', () => fieldValueTexts('KONV', 'KINAK')), k.KINAK), STATISTICAL: k.KSTAT === 'X' ? 'Yes' : '', ORIGIN: label(cached(c, 'f:KHERK', () => fieldValueTexts('KONV', 'KHERK')), k.KHERK) });
const COND_COLS: [string, string][] = [['DOCUMENT', 'Document'], ['ITEM', 'Item'], ['STEP', 'Step'], ['CONDITION', 'Condition type'], ['RATE', 'Rate'], ['VALUE', 'Value'], ['CURRENCY', 'Currency'], ['CLASS', 'Condition class'], ['INACTIVE', 'Inactive'], ['STATISTICAL', 'Statistical'], ['ORIGIN', 'Origin']];
function pricingScope(c: Ctx) {
  const ord = orders(c); const bills = billing(c);
  const lastO = maxDate(ord, 'ERDAT'), lastB = maxDate(bills, 'FKDAT');
  const o = ord.filter(d => d.KNUMV && d.ERDAT >= addDays(lastO, -365));
  const b = bills.filter(d => d.KNUMV && d.FKDAT >= addDays(lastB, -365));
  return { o, b, label: `sales orders created ${fd(addDays(lastO, -365))}\u2013${fd(lastO)} (${o.length}) and billing documents ${fd(addDays(lastB, -365))}\u2013${fd(lastB)} (${b.length}) \u2014 the latest 12 months that have SD activity` };
}
function pricingAnomalies(c: Ctx): Built {
  const sc = pricingScope(c);
  const docOf = new Map<string, { doc: string; cur: string; value: number }>();
  for (const d of [...sc.o, ...sc.b]) docOf.set(d.KNUMV, { doc: d.VBELN, cur: d.WAERK, value: n0(d.NETWR) });
  const kv = conditions(c, [...docOf.keys()]);
  const byDoc = countBy(kv, k => k.KNUMV);
  const priceClass = codeWithText(koaid(c), /^price/i);
  const stats = new Map<string, number[]>(); for (const k of kv) if (n0(k.KBETR)) stats.set(k.KSCHL, [...(stats.get(k.KSCHL) || []), n0(k.KBETR)]);
  const band = new Map([...stats.entries()].filter(([, v]) => v.length >= 10).map(([k, v]) => { const m = v.reduce((a, b) => a + b, 0) / v.length; const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length); return [k, { m, sd }]; }));
  const rows: any[] = [];
  for (const k of kv) {
    const d = docOf.get(k.KNUMV)!;
    const issues: string[] = [];
    if (k.KINAK && n0(k.KWERT) !== 0) issues.push('Inactive condition still carries a value');
    if (priceClass.includes(k.KOAID) && !k.KSTAT && !k.KINAK && n0(k.KWERT) === 0 && n0(k.KBETR) === 0) issues.push('Active price condition with zero rate and value');
    if (priceClass.includes(k.KOAID) && !k.KSTAT && n0(k.KWERT) < 0) issues.push('Negative price value');
    if (k.WAERS && d.cur && k.WAERS !== d.cur && priceClass.includes(k.KOAID)) issues.push(`Condition currency ${k.WAERS} differs from document currency ${d.cur}`);
    const b = band.get(k.KSCHL);
    if (b && b.sd && Math.abs(n0(k.KBETR) - b.m) > 3 * b.sd) issues.push(`Rate outlier for ${k.KSCHL} (mean ${b.m.toFixed(2)}, \u00b13 std dev ${(3 * b.sd).toFixed(2)})`);
    if (issues.length) rows.push({ ...condRow(c, k, d.doc), ISSUES: issues.join('; ') });
  }
  const missing = [...docOf.entries()].filter(([kn, d]) => !byDoc.has(kn) && d.value !== 0).map(([kn, d]) => ({ DOCUMENT: d.doc, KNUMV: kn, VALUE: `${d.value} ${d.cur}`, ISSUE: 'Document has a net value but no pricing conditions (KONV)' }));
  const cat = countBy(rows.flatMap(r => r.ISSUES.split('; ').map((i: string) => i.replace(/ \(.*$| for .*$| [A-Z]{3} differs.*$/, ''))), x => x);
  return {
    sections: [
      { title: 'Pricing conditions with unusual values, missing data or inconsistent status', columns: [...COND_COLS, ['ISSUES', 'Issues']], rows, stats: [{ label: 'Documents in scope', value: fmt(docOf.size) }, { label: 'Condition records read', value: fmt(kv.length) }, { label: 'Flagged conditions', value: fmt(rows.length) }, { label: 'Documents without pricing', value: fmt(missing.length) }], note: `Live KONV for ${sc.label}. Condition, class, inactive-reason and origin texts from T685T and DD07T; outliers use the live mean and standard deviation per condition type (types with at least 10 rates).`, pageSize: 25 },
      { title: 'Documents with a value but no pricing records', columns: [['DOCUMENT', 'Document'], ['KNUMV', 'Condition number'], ['VALUE', 'Net value'], ['ISSUE', 'Issue']], rows: missing, note: 'Live VBAK/VBRK vs KONV.' },
      { title: 'Issues by type', columns: [['ISSUE', 'Issue'], ['COUNT', 'Conditions']], rows: [...cat.entries()].map(([k, v]) => ({ ISSUE: k, COUNT: v })), note: 'Live KONV.' }
    ],
    facts: { scope: sc.label, conditions_read: kv.length, flagged: rows.length, by_issue: Object.fromEntries(cat), examples: rows.slice(0, 12), documents_without_pricing: missing.slice(0, 8) }
  };
}

function atpLines(c: Ctx) {
  const open = new Set(orders(c).filter(d => isOpen(c, 'GBSTK', vbuk(c).get(d.VBELN)?.GBSTK)).map(d => d.VBELN));
  const it = new Map(items(c).filter(i => open.has(i.VBELN)).map(i => [`${i.VBELN}|${i.POSNR}`, i]));
  const byItem = new Map<string, Row[]>();
  for (const s of schedLines(c)) { const k = `${s.VBELN}|${s.POSNR}`; if (it.has(k)) byItem.set(k, [...(byItem.get(k) || []), s]); }
  return { open, it, byItem };
}
function atpAttention(c: Ctx): Built {
  const { it, byItem } = atpLines(c);
  const rows: any[] = [];
  for (const [k, lines] of byItem) {
    const i = it.get(k)!; const up = vbup(c).get(k);
    if (i.ABGRU || !isOpen(c, 'LFSTK', up?.LFSTA)) continue;
    const ordered = lines.reduce((a, s) => a + n0(s.WMENG), 0), confirmed = lines.reduce((a, s) => a + n0(s.BMENG), 0);
    const pastDue = lines.filter(s => n0(s.BMENG) > 0 && s.EDATU && s.EDATU < c.now.date);
    const issues: string[] = [];
    if (ordered > 0 && confirmed === 0) issues.push('Not confirmed at all');
    else if (confirmed < ordered) issues.push(`Partially confirmed (${confirmed} of ${ordered})`);
    if (pastDue.length) issues.push(`Confirmed date passed, not delivered (${fd(pastDue[0].EDATU)}, ${days(pastDue[0].EDATU, c.now.date)} days)`);
    if (lines.some(s => s.LIFSP)) issues.push(`Schedule line delivery block ${label(textsLifsk(c), lines.find(s => s.LIFSP)!.LIFSP)}`);
    if (issues.length) rows.push({ ORDER: i.VBELN, ITEM: i.POSNR, MATERIAL: i.MATNR, PLANT: i.WERKS, ORDERED: ordered, CONFIRMED: confirmed, UNIT: i.VRKME, FIRST_DATE: fd(lines.map(s => s.EDATU).sort()[0] || ''), DELIVERY_STATUS: label(st(c, 'LFSTK'), up?.LFSTA || ''), ISSUES: issues.join('; '), PRIORITY: pastDue.length || confirmed === 0 ? 'High' : 'Medium' });
  }
  rows.sort((a, b) => (a.PRIORITY === b.PRIORITY ? b.FIRST_DATE.localeCompare(a.FIRST_DATE) : a.PRIORITY === 'High' ? -1 : 1));
  return {
    sections: [{ title: 'ATP confirmations that need attention (open, not fully delivered items)', columns: [['PRIORITY', 'Priority'], ['ORDER', 'Sales order'], ['ITEM', 'Item'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['ORDERED', 'Ordered'], ['CONFIRMED', 'Confirmed'], ['UNIT', 'Unit'], ['FIRST_DATE', 'First requested date'], ['DELIVERY_STATUS', 'Delivery status'], ['ISSUES', 'Issues']], rows, stats: [{ label: 'Open order items checked', value: fmt(byItem.size) }, { label: 'Need attention', value: fmt(rows.length) }, { label: 'High priority', value: fmt(rows.filter(r => r.PRIORITY === 'High').length) }], note: `Live VBEP (WMENG ordered / BMENG confirmed / EDATU date), VBAP and VBUP for open, not rejected items. High = nothing confirmed or confirmed date already passed (ECC date ${fd(c.now.date)}).`, pageSize: 25 }],
    facts: { items_checked: byItem.size, attention: rows.length, high: rows.filter(r => r.PRIORITY === 'High').length, by_issue: Object.fromEntries(countBy(rows.flatMap(r => r.ISSUES.split('; ').map((x: string) => x.replace(/ \(.*$/, ''))), x => x)), examples: rows.slice(0, 12) }
  };
}

function returnsData(c: Ctx) {
  const rets = salesDocs(c).filter(d => returnCats(c).includes(d.VBTYP));
  const from = addDays(c.now.date, -89);
  const w = windowOrLatest(rets, 'ERDAT', from, c.now.date);
  const latest = w.latest;
  const scope = w.inWin.length ? w.inWin : rets.filter(d => latest && d.ERDAT >= addDays(latest, -89));
  const scopeLabel = w.inWin.length ? `last 90 days (${fd(from)}\u2013${fd(c.now.date)})` : `no returns in the last 90 days; the latest 90 days with returns are used (${fd(addDays(latest, -89))}\u2013${fd(latest)})`;
  return { rets, scope, scopeLabel };
}
function returnsProblems(c: Ctx): Built {
  const { rets, scope, scopeLabel } = returnsData(c);
  const keys = new Set(scope.map(d => d.VBELN));
  const it = items(c).filter(i => keys.has(i.VBELN));
  const dims: [string, string, (d: Row) => string][] = [['REASON', 'Order reason', d => label(textsAugru(c), d.AUGRU) || '(no reason entered)'], ['CUSTOMER', 'Customer', d => d.KUNNR], ['TYPE', 'Return type', d => label(textsAuart(c), d.AUART)]];
  const sections: Section[] = dims.map(([k, lab, f]) => ({ title: `Returns by ${lab.toLowerCase()}`, columns: [[k, lab], ['COUNT', 'Returns'], ['VALUE', 'Value']], rows: [...countBy(scope, f).entries()].sort((a, b) => b[1] - a[1]).map(([v, n]) => ({ [k]: v, COUNT: n, VALUE: money(scope.filter(d => f(d) === v).map(d => ({ v: n0(d.NETWR), cur: d.WAERK }))) })), note: `Live VBAK, returns category ${returnCats(c).map(x => label(cats(c), x)).join(', ')}; ${scopeLabel}. Reason texts from TVAUT.` }));
  const byCustMat = countBy(it.map(i => ({ k: `${scope.find(d => d.VBELN === i.VBELN)?.KUNNR}|${i.MATNR}` })), x => x.k);
  sections.unshift({ title: 'Recurring returns: same customer and material returned more than once', columns: [['CUSTOMER', 'Customer'], ['MATERIAL', 'Material'], ['RETURNS', 'Return items']], rows: [...byCustMat.entries()].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ CUSTOMER: k.split('|')[0], MATERIAL: k.split('|')[1], RETURNS: n })), stats: [{ label: 'Returns in scope', value: fmt(scope.length) }, { label: 'Returns (all time)', value: fmt(rets.length) }, { label: 'Return items', value: fmt(it.length) }, { label: 'Latest return', value: fd(maxDate(rets, 'ERDAT')) }], note: `Live VBAK/VBAP; ${scopeLabel}.` });
  sections.push({ title: 'Open returns (not completely processed)', columns: ORDER_COLS, rows: scope.filter(d => isOpen(c, 'GBSTK', vbuk(c).get(d.VBELN)?.GBSTK)).map(d => orderRow(c, d)), note: 'Live VBAK/VBUK.', pageSize: 25 });
  return { sections, facts: { scope: scopeLabel, returns: scope.length, all_time: rets.length, by_reason: Object.fromEntries(countBy(scope, dims[0][2])), by_customer: Object.fromEntries([...countBy(scope, d => d.KUNNR).entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)), recurring_customer_material: [...byCustMat.entries()].filter(([, n]) => n > 1).slice(0, 10) } };
}
function returnsEvidence(c: Ctx): Built {
  const { scope, scopeLabel } = returnsData(c);
  c.upd(AGENT, 'Reading the document flow of the returns (VBFA)...');
  const flow = readIn('VBFA', ['VBELV', 'VBELN', 'VBTYP_N', 'ERDAT'], 'VBELV', scope.map(d => d.VBELN));
  const rows = scope.map(d => {
    const f = flow.filter(x => x.VBELV === d.VBELN);
    return { ...orderRow(c, d), REASON: label(textsAugru(c), d.AUGRU), COMPANY_CODE: d.BUKRS_VF, REFERENCE: d.VGBEL, FOLLOW_ON: [...new Set(f.map(x => `${x.VBELN} (${cats(c).get(x.VBTYP_N) || x.VBTYP_N})`))].join(', '), SOURCE: 'VBAK / VBUK / VBFA' };
  });
  return {
    sections: [{ title: 'Customer returns \u2014 document evidence', columns: [...ORDER_COLS, ['REASON', 'Order reason'], ['COMPANY_CODE', 'Company code'], ['REFERENCE', 'Reference document'], ['FOLLOW_ON', 'Follow-on documents'], ['SOURCE', 'Source tables']], rows, stats: [{ label: 'Returns', value: fmt(rows.length) }, { label: 'Value', value: money(scope.map(d => ({ v: n0(d.NETWR), cur: d.WAERK }))) }], note: `Live VBAK (number, type, dates, sales area, customer, value, reason, company code, reference), VBUK (statuses, DD07T texts) and VBFA (follow-on documents); ${scopeLabel}.`, pageSize: 25 }],
    facts: { scope: scopeLabel, returns: rows.length, rows: rows.slice(0, 15) }
  };
}

function parseFilters(c: Ctx) {
  const iso = [...c.query.matchAll(/\b(20\d\d|19\d\d)-(\d\d)-(\d\d)\b/g)].map(m => `${m[1]}${m[2]}${m[3]}`).sort();
  const yr = c.query.match(/\b(19|20)\d\d\b/);
  const n = c.q.match(/\blast (\d{1,3}) days?\b/);
  const range = iso.length >= 2 ? { from: iso[0], to: iso[iso.length - 1] } : iso.length === 1 ? { from: iso[0], to: iso[0] } : n ? { from: addDays(c.now.date, -(Number(n[1]) - 1)), to: c.now.date } : yr ? { from: `${yr[0]}0101`, to: `${yr[0]}1231` } : null;
  const grab = (re: RegExp) => (c.query.match(re) || [])[1];
  return { range, vkorg: grab(/sales org(?:anization)?\s+([A-Z0-9]{4})\b/i) || grab(/\borganization\s+([A-Z0-9]{4})\b/i), werks: grab(/\bplant\s+([A-Z0-9]{4})\b/i), bukrs: grab(/company code\s+([A-Z0-9]{4})\b/i) };
}
function incompleteOrders(c: Ctx, errorMode: boolean): Built {
  const attempts: { SOURCE: string; RESULT: string }[] = [];
  const tryRead = <T>(label: string, f: () => T, empty: T): T => { try { const r = f(); attempts.push({ SOURCE: label, RESULT: `OK \u2014 ${Array.isArray(r) ? `${fmt(r.length)} rows` : r instanceof Map ? `${fmt(r.size)} rows` : 'read'}` }); return r; } catch (e) { attempts.push({ SOURCE: label, RESULT: `ERROR \u2014 ${sapException(e)}: ${errText(e).slice(0, 220)}` }); return empty; } };
  const uv = tryRead('VBUV (incompletion log)', () => readAll('VBUV', ['VBELN', 'POSNR', 'ETENR', 'TBNAM', 'FDNAM', 'FEHGR', 'STATG', 'PARVW'], `VBELN <> ''`).rows, [] as Row[]);
  const docs = tryRead('VBAK (sales documents)', () => salesDocs(c), [] as Row[]);
  tryRead('VBUK (document status)', () => vbuk(c), new Map());
  const itemsAll = tryRead('VBAP (items, plant)', () => items(c), [] as Row[]);
  const f = parseFilters(c);
  const byDoc = new Map(docs.map(d => [d.VBELN, d]));
  const plantOf = new Map(itemsAll.map(i => [`${i.VBELN}|${i.POSNR}`, i.WERKS]));
  const fieldText = (t: string, fn: string) => { try { return eccTableSchema(t).get(fn)?.text || ''; } catch { return ''; } };
  const rows = uv.map(u => { const d = byDoc.get(u.VBELN); return { VBELN: u.VBELN, ITEM: u.POSNR === '000000' ? 'Header' : u.POSNR, CATEGORY: d ? label(cats(c), d.VBTYP) : '', CREATED: fd(d?.ERDAT || ''), SALES_ORG: d?.VKORG || '', COMPANY_CODE: d?.BUKRS_VF || '', PLANT: plantOf.get(`${u.VBELN}|${u.POSNR}`) || '', MISSING: `${fieldText(u.TBNAM, u.FDNAM) || u.FDNAM} (${u.TBNAM}-${u.FDNAM})`, PARTNER: u.PARVW, OVERALL: label(st(c, 'GBSTK'), vbuk(c).get(u.VBELN)?.GBSTK || ''), _d: d?.ERDAT || '' }; })
    .filter(r => (!f.range || (r._d >= f.range.from && r._d <= f.range.to)) && (!f.vkorg || r.SALES_ORG === f.vkorg.toUpperCase()) && (!f.werks || r.PLANT === f.werks.toUpperCase()) && (!f.bukrs || r.COMPANY_CODE === f.bukrs.toUpperCase()))
    .map(({ _d, ...r }) => r).sort((a, b) => b.CREATED.localeCompare(a.CREATED));
  const filters = [f.range && `created ${fd(f.range.from)}\u2013${fd(f.range.to)}`, f.vkorg && `sales org ${f.vkorg}`, f.werks && `plant ${f.werks}`, f.bukrs && `company code ${f.bukrs}`].filter(Boolean).join(', ') || 'none named \u2014 all incomplete documents are shown; add a date range, sales organization, plant or company code to filter';
  const sections: Section[] = [
    { title: 'Incomplete sales documents (incompletion log)', columns: [['VBELN', 'Sales document'], ['ITEM', 'Item'], ['CATEGORY', 'Category'], ['CREATED', 'Created'], ['SALES_ORG', 'Sales org'], ['COMPANY_CODE', 'Company code'], ['PLANT', 'Plant'], ['MISSING', 'Missing field'], ['PARTNER', 'Partner function'], ['OVERALL', 'Overall status']], rows, stats: [{ label: 'Missing entries', value: fmt(rows.length) }, { label: 'Documents', value: fmt(new Set(rows.map(r => r.VBELN)).size) }, { label: 'Filters', value: filters.length > 60 ? 'none' : filters }], note: `Live VBUV joined with VBAK/VBAP/VBUK; field names from DD03L/DD04T. Filters: ${filters}.`, pageSize: 25 },
    { title: 'Missing fields by frequency', columns: [['MISSING', 'Missing field'], ['COUNT', 'Entries']], rows: [...countBy(rows, r => r.MISSING).entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ MISSING: k, COUNT: v })), note: 'Live VBUV.' }
  ];
  if (errorMode || attempts.some(a => a.RESULT.startsWith('ERROR'))) sections.unshift({ title: 'Retrieval result per ECC source', columns: [['SOURCE', 'ECC source'], ['RESULT', 'Result returned by ECC']], rows: attempts, note: 'Each read was executed just now; errors are SAP\'s own exception text, not a guess.' });
  return { sections, facts: { retrieval: attempts, filters, entries: rows.length, documents: new Set(rows.map(r => r.VBELN)).size, top_missing: [...countBy(rows, r => r.MISSING).entries()].sort((a, b) => b[1] - a[1]).slice(0, 10), examples: rows.slice(0, 10) } };
}

function shippingData(c: Ctx) {
  const dl = deliveries(c);
  const done = doneCode(c, 'WBSTK');
  const open = dl.filter(d => { const u = vbuk(c).get(d.VBELN); return u && u.WBSTK && !done.includes(u.WBSTK); });
  const it = delItems(c);
  const vbapBy = new Map(items(c).map(i => [`${i.VBELN}|${i.POSNR}`, i]));
  const valueOf = (v: string) => { const r: { v: number; cur: string }[] = []; for (const l of it.filter(x => x.VBELN === v)) { const o = vbapBy.get(`${l.VGBEL}|${l.VGPOS}`); if (o && n0(o.KWMENG)) r.push({ v: n0(o.NETWR) * n0(l.LFIMG) / n0(o.KWMENG), cur: o.WAERK }); } return r; };
  const rows = open.map(d => { const u = vbuk(c).get(d.VBELN)!; const overdue = d.WADAT && d.WADAT !== '00000000' && d.WADAT < c.now.date ? days(d.WADAT, c.now.date) : 0; const val = valueOf(d.VBELN); return { VBELN: d.VBELN, SHIP_POINT: d.VSTEL, SHIP_TO: d.KUNNR, CREATED: fd(d.ERDAT), PLANNED_GI: fd(d.WADAT), OVERDUE_DAYS: overdue, PICKING: label(st(c, 'KOSTK'), u.KOSTK), GOODS_ISSUE: label(st(c, 'WBSTK'), u.WBSTK), BILLING: label(st(c, 'FKSTK'), u.FKSTK), BLOCK: label(textsLifsk(c), d.LIFSK), VALUE: money(val), _v: val }; });
  const groups = new Map<string, any>();
  for (const r of rows) { const k = `${r.GOODS_ISSUE} | ${r.PICKING}`; const g = groups.get(k) || { STATUS: k, DELIVERIES: 0, OVERDUE: 0, MAX_OVERDUE: 0, vals: [] as { v: number; cur: string }[], BLOCKED: 0 }; g.DELIVERIES++; if (r.OVERDUE_DAYS) g.OVERDUE++; g.MAX_OVERDUE = Math.max(g.MAX_OVERDUE, r.OVERDUE_DAYS); g.vals.push(...r._v); if (r.BLOCK) g.BLOCKED++; groups.set(k, g); }
  const groupRows = [...groups.values()].map(g => ({ STATUS: g.STATUS, DELIVERIES: g.DELIVERIES, OVERDUE: g.OVERDUE, MAX_OVERDUE: g.MAX_OVERDUE, BLOCKED: g.BLOCKED, VALUE: money(g.vals), RISK: g.OVERDUE && g.MAX_OVERDUE > 30 ? 'High' : g.OVERDUE || g.BLOCKED ? 'Medium' : 'Low' })).sort((a, b) => ({ High: 0, Medium: 1, Low: 2 } as any)[a.RISK] - ({ High: 0, Medium: 1, Low: 2 } as any)[b.RISK] || b.OVERDUE - a.OVERDUE);
  return { dl, open, rows: rows.map(({ _v, ...r }) => r).sort((a, b) => b.OVERDUE_DAYS - a.OVERDUE_DAYS), groupRows };
}
function shippingRisk(c: Ctx, recommend: boolean): Built {
  const s = shippingData(c);
  return {
    sections: [
      { title: 'Shipping status of open deliveries ranked by risk', columns: [['RISK', 'Risk'], ['STATUS', 'Goods issue | picking status'], ['DELIVERIES', 'Deliveries'], ['OVERDUE', 'Past planned GI date'], ['MAX_OVERDUE', 'Max days overdue'], ['BLOCKED', 'With delivery block'], ['VALUE', 'Order value of delivered quantity']], rows: s.groupRows, stats: [{ label: 'Deliveries (all)', value: fmt(s.dl.length) }, { label: 'Goods issue not complete', value: fmt(s.open.length) }, { label: 'Past planned GI date', value: fmt(s.rows.filter(r => r.OVERDUE_DAYS).length) }], note: `Live LIKP, VBUK (status texts from DD07T), LIPS and VBAP (value = item net value x delivery quantity / order quantity). Risk rule (stated, not AI): High = deliveries more than 30 days past the planned goods-issue date; Medium = any overdue or blocked; Low = none. ECC date ${fd(c.now.date)}.` },
      { title: 'Open deliveries (most overdue first)', columns: [['VBELN', 'Delivery'], ['SHIP_POINT', 'Shipping point'], ['SHIP_TO', 'Ship-to'], ['CREATED', 'Created'], ['PLANNED_GI', 'Planned GI'], ['OVERDUE_DAYS', 'Days overdue'], ['PICKING', 'Picking'], ['GOODS_ISSUE', 'Goods issue'], ['BILLING', 'Billing'], ['BLOCK', 'Delivery block'], ['VALUE', 'Value']], rows: s.rows.slice(0, 1000), note: 'Live LIKP/VBUK/LIPS/VBAP.', pageSize: 25 }
    ],
    facts: { deliveries: s.dl.length, open_gi: s.open.length, by_status: s.groupRows, most_overdue: s.rows.slice(0, 10) },
    style: recommend ? 'recommend' : 'facts'
  };
}

/** Document number named in the question (checked live), else the most suitable open order for the question. */
function pickOrder(c: Ctx, prefer: 'problems' | 'flow'): { vbeln: string; reason: string } {
  const all = salesDocs(c);
  for (const t of tokens(c.query)) { const d = all.find(x => x.VBELN === pad10(t)); if (d) return { vbeln: d.VBELN, reason: 'named in the question' }; }
  if (prefer === 'flow') {
    const billedOrders = new Set(readAll('VBRP', ['AUBEL'], `AUBEL <> ''`).rows.map(r => r.AUBEL));
    const d = orders(c).filter(x => billedOrders.has(x.VBELN) && n0(x.NETWR) > 0).sort((a, b) => b.ERDAT.localeCompare(a.ERDAT))[0];
    if (d) return { vbeln: d.VBELN, reason: 'no document was named, so the most recent sales order that has been billed and has a value was selected' };
  }
  const score = (d: Row) => { const u = vbuk(c).get(d.VBELN); return (d.LIFSK ? 2 : 0) + (d.FAKSK ? 1 : 0) + (credit(c).includes(u?.CMGST || '') ? 3 : 0) + (isOpen(c, 'UVALL', u?.UVALL) ? 2 : 0); };
  const d = orders(c).filter(x => isOpen(c, 'GBSTK', vbuk(c).get(x.VBELN)?.GBSTK)).sort((a, b) => score(b) - score(a) || b.ERDAT.localeCompare(a.ERDAT))[0];
  return { vbeln: d?.VBELN || '', reason: 'no document was named, so the open sales order with the most blocking conditions (credit, delivery/billing block, incompletion) was selected' };
}
function orderEvidence(c: Ctx, mode: 'explain' | 'trace'): Built {
  const pick = pickOrder(c, mode === 'trace' ? 'flow' : 'problems');
  if (!pick.vbeln) return { sections: [], facts: { result: 'No sales orders found in VBAK.' } };
  const d = salesDocs(c).find(x => x.VBELN === pick.vbeln)!;
  c.upd(AGENT, `Collecting live evidence for sales document ${d.VBELN} (VBAK, VBAP, VBUK, VBUP, VBEP, VBUV, VBFA, KONV)...`);
  const it = readAll('VBAP', ['VBELN', 'POSNR', 'MATNR', 'WERKS', 'KWMENG', 'VRKME', 'NETWR', 'WAERK', 'ABGRU', 'PSTYV'], `VBELN = ${quote(d.VBELN)}`).rows;
  const up = readAll('VBUP', ['POSNR', 'GBSTA', 'LFSTA', 'FKSTA', 'UVALL'], `VBELN = ${quote(d.VBELN)}`).rows;
  const sl = readAll('VBEP', ['POSNR', 'ETENR', 'EDATU', 'WMENG', 'BMENG', 'LIFSP'], `VBELN = ${quote(d.VBELN)}`).rows;
  const uv = readAll('VBUV', ['POSNR', 'TBNAM', 'FDNAM', 'PARVW'], `VBELN = ${quote(d.VBELN)}`).rows;
  const flow = readAll('VBFA', ['VBELN', 'POSNN', 'VBTYP_N', 'POSNV', 'RFMNG', 'RFWRT', 'ERDAT'], `VBELV = ${quote(d.VBELN)}`).rows;
  const knkk = readAll('KNKK', ['KKBER', 'KLIMK', 'SKFOR', 'SSOBL', 'CRBLB'], `KUNNR = ${quote(d.KUNNR)}`).rows;
  const tvagt = textTable(c, 'TVAGT', 'ABGRU', 'BEZEI');
  const itemRows = it.map(i => { const u = up.find(x => x.POSNR === i.POSNR); const lines = sl.filter(s => s.POSNR === i.POSNR); return { ITEM: i.POSNR, MATERIAL: i.MATNR, PLANT: i.WERKS, QTY: `${i.KWMENG} ${i.VRKME}`, VALUE: `${i.NETWR} ${i.WAERK}`, REJECTION: label(tvagt, i.ABGRU), CONFIRMED: `${lines.reduce((a, s) => a + n0(s.BMENG), 0)} of ${lines.reduce((a, s) => a + n0(s.WMENG), 0)}`, FIRST_DATE: fd(lines.map(s => s.EDATU).sort()[0] || ''), DELIVERY: label(st(c, 'LFSTK'), u?.LFSTA || ''), BILLING: label(st(c, 'FKSTK'), u?.FKSTA || ''), INCOMPLETE: label(st(c, 'UVALL'), u?.UVALL || '') }; });
  const flowRows = flow.map(f => ({ DOCUMENT: f.VBELN, ITEM: f.POSNN, CATEGORY: label(cats(c), f.VBTYP_N), FROM_ITEM: f.POSNV, QUANTITY: f.RFMNG, VALUE: f.RFWRT, DATE: fd(f.ERDAT) }));
  const sections: Section[] = [
    { title: `Sales document ${d.VBELN}: header and status`, columns: ORDER_COLS, rows: [orderRow(c, d)], note: `Live VBAK/VBUK (${pick.reason}).` },
    { title: 'Items, ATP confirmation and item status', columns: [['ITEM', 'Item'], ['MATERIAL', 'Material'], ['PLANT', 'Plant'], ['QTY', 'Order qty'], ['VALUE', 'Net value'], ['REJECTION', 'Rejection reason'], ['CONFIRMED', 'Confirmed qty'], ['FIRST_DATE', 'Requested date'], ['DELIVERY', 'Delivery'], ['BILLING', 'Billing'], ['INCOMPLETE', 'Incompletion']], rows: itemRows, note: 'Live VBAP, VBEP, VBUP.' },
    { title: 'Missing data (incompletion log)', columns: [['ITEM', 'Item'], ['FIELD', 'Missing field'], ['PARTNER', 'Partner function']], rows: uv.map(u => ({ ITEM: u.POSNR === '000000' ? 'Header' : u.POSNR, FIELD: `${(() => { try { return eccTableSchema(u.TBNAM).get(u.FDNAM)?.text || u.FDNAM; } catch { return u.FDNAM; } })()} (${u.TBNAM}-${u.FDNAM})`, PARTNER: u.PARVW })), note: 'Live VBUV.' },
    { title: 'Document flow (follow-on documents)', columns: [['DOCUMENT', 'Document'], ['ITEM', 'Item'], ['CATEGORY', 'Category'], ['FROM_ITEM', 'From order item'], ['QUANTITY', 'Quantity'], ['VALUE', 'Value'], ['DATE', 'Created']], rows: flowRows, note: 'Live VBFA.' },
    { title: `Credit data of customer ${d.KUNNR}`, columns: [['KKBER', 'Credit control area'], ['KLIMK', 'Credit limit'], ['SKFOR', 'Receivables'], ['SSOBL', 'Special liabilities'], ['CRBLB', 'Blocked in credit mgmt']], rows: knkk, note: 'Live KNKK.' }
  ];
  const facts: Record<string, unknown> = { document: orderRow(c, d), selection: pick.reason, items: itemRows, incompletion: uv.length, missing_fields: sections[2].rows.slice(0, 10), follow_on: flowRows.slice(0, 15), credit: knkk };
  if (mode === 'trace') {
    const billDocs = [...new Set(flow.filter(f => billing(c).some(b => b.VBELN === f.VBELN)).map(f => f.VBELN))];
    const bills = billing(c).filter(b => billDocs.includes(b.VBELN));
    const rf = cached(c, 'dom:RFBSK', () => fieldValueTexts('VBRK', 'RFBSK'));
    const kv = conditions(c, [d.KNUMV, ...bills.map(b => b.KNUMV)].filter(Boolean));
    const docOf = new Map([[d.KNUMV, d.VBELN], ...bills.map(b => [b.KNUMV, b.VBELN] as [string, string])]);
    sections.push({ title: 'Billing documents for this order', columns: [['VBELN', 'Billing document'], ['TYPE', 'Type'], ['DATE', 'Billing date'], ['VALUE', 'Net value'], ['POSTING', 'Posting status'], ['ACCOUNTING', 'Accounting document']], rows: bills.map(b => ({ VBELN: b.VBELN, TYPE: label(textsFkart(c), b.FKART), DATE: fd(b.FKDAT), VALUE: `${b.NETWR} ${b.WAERK}`, POSTING: label(rf, b.RFBSK), ACCOUNTING: b.BELNR })), note: 'Live VBRK.' });
    sections.push({ title: 'Pricing conditions of the order and its billing documents', columns: COND_COLS, rows: kv.map(k => condRow(c, k, docOf.get(k.KNUMV) || k.KNUMV)), note: 'Live KONV; condition texts from T685T.', pageSize: 25 });
    const ordVal = new Map<string, number>(); const billVal = new Map<string, number>();
    for (const k of kv) { const m = k.KNUMV === d.KNUMV ? ordVal : billVal; m.set(k.KSCHL, (m.get(k.KSCHL) || 0) + n0(k.KWERT)); }
    facts.billing = bills.map(b => ({ doc: b.VBELN, date: fd(b.FKDAT), value: `${b.NETWR} ${b.WAERK}`, posting: label(rf, b.RFBSK) }));
    facts.pricing_order_vs_billing = [...new Set([...ordVal.keys(), ...billVal.keys()])].map(k => ({ condition: label(textsKschl(c), k), order: ordVal.get(k) ?? null, billing: billVal.get(k) ?? null }));
  }
  return { sections, facts, style: 'explain' };
}

function deliveryAtp(c: Ctx): Built {
  const it = delItems(c); const sl = schedLines(c);
  const conf = new Map<string, { ordered: number; confirmed: number; first: string }>();
  for (const s of sl) { const k = `${s.VBELN}|${s.POSNR}`; const g = conf.get(k) || { ordered: 0, confirmed: 0, first: '' }; g.ordered += n0(s.WMENG); g.confirmed += n0(s.BMENG); if (n0(s.BMENG) > 0 && (!g.first || s.EDATU < g.first)) g.first = s.EDATU; conf.set(k, g); }
  const delivered = new Map<string, number>(); const delDocs = new Map<string, string[]>();
  for (const l of it) { if (!l.VGBEL) continue; const k = `${l.VGBEL}|${l.VGPOS}`; delivered.set(k, (delivered.get(k) || 0) + n0(l.LFIMG)); delDocs.set(k, [...(delDocs.get(k) || []), l.VBELN]); }
  const orderSet = new Set(orders(c).map(d => d.VBELN));
  const rows: any[] = [];
  for (const [k, q] of delivered) {
    const g = conf.get(k); const [o, p] = k.split('|');
    if (!orderSet.has(o)) continue;
    if (!g) rows.push({ ORDER: o, ITEM: p, DELIVERIES: delDocs.get(k)!.join(', '), DELIVERED: q, CONFIRMED: '', ORDERED: '', FINDING: 'Delivered, but the order item has no schedule line (no ATP record)' });
    else if (g.confirmed === 0) rows.push({ ORDER: o, ITEM: p, DELIVERIES: delDocs.get(k)!.join(', '), DELIVERED: q, CONFIRMED: 0, ORDERED: g.ordered, FINDING: 'Delivered although nothing was confirmed by ATP' });
    else if (q > g.confirmed) rows.push({ ORDER: o, ITEM: p, DELIVERIES: delDocs.get(k)!.join(', '), DELIVERED: q, CONFIRMED: g.confirmed, ORDERED: g.ordered, FINDING: 'Delivered quantity exceeds confirmed quantity' });
  }
  const open = new Set(orders(c).filter(d => isOpen(c, 'GBSTK', vbuk(c).get(d.VBELN)?.GBSTK)).map(d => d.VBELN));
  for (const [k, g] of conf) { const [o, p] = k.split('|'); if (open.has(o) && g.confirmed > 0 && g.first && g.first < c.now.date && !delivered.has(k)) rows.push({ ORDER: o, ITEM: p, DELIVERIES: '', DELIVERED: 0, CONFIRMED: g.confirmed, ORDERED: g.ordered, FINDING: `Missing link: confirmed for ${fd(g.first)} but no delivery exists` }); }
  const noRef = it.filter(l => !l.VGBEL).length;
  return {
    sections: [
      { title: 'Deliveries vs ATP confirmations: mismatches and missing links', columns: [['ORDER', 'Sales order'], ['ITEM', 'Item'], ['DELIVERIES', 'Deliveries'], ['ORDERED', 'Ordered'], ['CONFIRMED', 'Confirmed (ATP)'], ['DELIVERED', 'Delivered'], ['FINDING', 'Finding']], rows, stats: [{ label: 'Delivery items', value: fmt(it.length) }, { label: 'Schedule lines', value: fmt(sl.length) }, { label: 'Findings', value: fmt(rows.length) }, { label: 'Delivery items without order reference', value: fmt(noRef) }], note: `Live LIPS (reference VGBEL/VGPOS) vs VBEP (WMENG/BMENG/EDATU), all records; missing links only for open orders past their confirmed date (ECC date ${fd(c.now.date)}).`, pageSize: 25 },
      { title: 'Findings by type', columns: [['FINDING', 'Finding'], ['COUNT', 'Items']], rows: [...countBy(rows, r => r.FINDING.replace(/ for \d.*$/, '')).entries()].map(([k, v]) => ({ FINDING: k, COUNT: v })), note: 'Live LIPS/VBEP.' }
    ],
    facts: { delivery_items: it.length, schedule_lines: sl.length, findings: rows.length, by_type: Object.fromEntries(countBy(rows, r => r.FINDING.replace(/ for \d.*$/, ''))), examples: rows.slice(0, 12), delivery_items_without_reference: noRef }
  };
}

function billingCount(c: Ctx): Built {
  const bills = billing(c);
  const total = rowCounts(['VBRK']).get('VBRK');
  const rf = cached(c, 'dom:RFBSK', () => fieldValueTexts('VBRK', 'RFBSK'));
  const rows = bills.sort((a, b) => b.FKDAT.localeCompare(a.FKDAT)).slice(0, 100).map(b => ({ VBELN: b.VBELN, TYPE: label(textsFkart(c), b.FKART), DATE: fd(b.FKDAT), PAYER: b.KUNAG, VALUE: `${b.NETWR} ${b.WAERK}`, POSTING: label(rf, b.RFBSK), CANCELLED: b.FKSTO === 'X' ? 'Yes' : '' }));
  const dim = (f: (b: Row) => string) => [...countBy(bills, f).entries()].sort((a, b) => b[1] - a[1]);
  return {
    sections: [
      { title: 'Billing documents \u2014 complete counts', columns: [['DIMENSION', 'Dimension'], ['VALUE', 'Value'], ['COUNT', 'Billing documents']], rows: [...dim(b => label(textsFkart(c), b.FKART)).map(([k, v]) => ({ DIMENSION: 'Billing type', VALUE: k, COUNT: v })), ...dim(b => label(rf, b.RFBSK) || '(blank)').map(([k, v]) => ({ DIMENSION: 'Posting status', VALUE: k, COUNT: v })), ...dim(b => b.FKDAT.slice(0, 4)).sort().reverse().map(([k, v]) => ({ DIMENSION: 'Year', VALUE: k, COUNT: v }))], stats: [{ label: 'Billing documents read (complete)', value: fmt(bills.length) }, { label: 'VBRK table total', value: total != null ? fmt(total) : '\u2014' }, { label: 'Cancelled', value: fmt(bills.filter(b => b.FKSTO === 'X').length) }, { label: 'Shown below', value: '100 newest' }], note: `Counts are over ALL ${fmt(bills.length)} VBRK records read just now${total != null ? ` (EM_GET_NUMBER_OF_ENTRIES reports ${fmt(total)} rows in VBRK)` : ''}; the list shows only the newest 100.`, pageSize: 50 },
      { title: 'Newest 100 billing documents', columns: [['VBELN', 'Billing document'], ['TYPE', 'Type'], ['DATE', 'Billing date'], ['PAYER', 'Payer'], ['VALUE', 'Net value'], ['POSTING', 'Posting status'], ['CANCELLED', 'Cancelled']], rows, note: 'Live VBRK.', pageSize: 25 }
    ],
    facts: { complete_count: bills.length, table_total: total, cancelled: bills.filter(b => b.FKSTO === 'X').length, by_type: Object.fromEntries(dim(b => label(textsFkart(c), b.FKART)).slice(0, 10)), by_posting_status: Object.fromEntries(dim(b => label(rf, b.RFBSK) || '(blank)')), by_year: Object.fromEntries(dim(b => b.FKDAT.slice(0, 4)).sort().reverse().slice(0, 10)) }
  };
}

function deliveryBlockTrend(c: Ctx): Built {
  const from = `${addDays(monthStart(c.now.date), -335).slice(0, 6)}01`;
  const ord = salesDocs(c), dl = deliveries(c);
  const months: string[] = []; for (let m = from; m <= c.now.date; m = `${addDays(`${m.slice(0, 6)}28`, 5).slice(0, 6)}01`) months.push(m.slice(0, 6));
  const build = (mm: string[]) => mm.map(m => { const o = ord.filter(d => d.ERDAT.startsWith(m)); const l = dl.filter(d => d.ERDAT.startsWith(m)); return { MONTH: `${m.slice(0, 4)}-${m.slice(4)}`, ORDERS: o.length, ORDERS_BLOCKED: o.filter(d => d.LIFSK).length, DELIVERIES: l.length, DELIVERIES_BLOCKED: l.filter(d => d.LIFSK).length, REASONS: [...new Set([...o, ...l].filter(d => d.LIFSK).map(d => label(textsLifsk(c), d.LIFSK)))].join(', ') }; });
  const flag = (rows: any[]) => { const v = rows.map(r => r.ORDERS_BLOCKED + r.DELIVERIES_BLOCKED); const mean = v.reduce((a, b) => a + b, 0) / (v.length || 1); rows.forEach((r, i) => { r.FLAG = i && v[i] > Math.max(2 * mean, v[i - 1] * 2, 1) ? 'Spike' : i && v[i - 1] > 0 && v[i] < v[i - 1] / 2 ? 'Decline' : ''; }); return rows; };
  const rows = flag(build(months));
  const sections: Section[] = [{ title: 'Delivery blocks per month \u2014 last 12 months', columns: [['MONTH', 'Month'], ['ORDERS', 'Sales docs created'], ['ORDERS_BLOCKED', 'With delivery block'], ['DELIVERIES', 'Deliveries created'], ['DELIVERIES_BLOCKED', 'With delivery block'], ['REASONS', 'Block reasons'], ['FLAG', 'Significant change']], rows, stats: [{ label: 'Blocked sales docs (12 months)', value: fmt(rows.reduce((a, r) => a + r.ORDERS_BLOCKED, 0)) }, { label: 'Blocked deliveries (12 months)', value: fmt(rows.reduce((a, r) => a + r.DELIVERIES_BLOCKED, 0)) }], note: `Live VBAK and LIKP by creation month with the delivery block currently set (LIFSK, texts TVLST). Spike = more than twice the average and the previous month; decline = below half of the previous month. The time a block was set or removed is not stored in these tables.` }];
  const all = [...ord, ...dl].filter(d => d.LIFSK).map(d => d.ERDAT.slice(0, 6)).sort();
  const lastM = all[all.length - 1];
  if (rows.every(r => !r.ORDERS_BLOCKED && !r.DELIVERIES_BLOCKED) && lastM) {
    const back: string[] = []; for (let i = 11, m = `${lastM}01`; i >= 0; i--) { back.unshift(m.slice(0, 6)); m = `${addDays(m, -1).slice(0, 6)}01`; }
    sections.push({ title: `No delivery blocks in the last 12 months \u2014 the 12 months up to the latest block (${lastM.slice(0, 4)}-${lastM.slice(4)})`, columns: sections[0].columns, rows: flag(build(back)), note: 'Shown for context from the same live tables.' });
  }
  return { sections, facts: { last_12_months: rows, latest_month_with_block: lastM ? `${lastM.slice(0, 4)}-${lastM.slice(4)}` : null, context_months: sections[1]?.rows || [] } };
}

function pricingExceptions(c: Ctx): Built {
  const sc = pricingScope(c);
  const kv = conditions(c, [...sc.o.map(d => d.KNUMV), ...sc.b.map(d => d.KNUMV)]);
  c.upd(AGENT, 'Reading pricing procedures (T683S)...');
  const procs = [...new Set(sc.o.map(d => d.KALSM).filter(Boolean))];
  const proc = new Map<string, Set<string>>(); for (const p of readIn('T683S', ['KALSM', 'KSCHL'], 'KALSM', procs, `KVEWE = 'A' AND KAPPL = 'V'`)) proc.set(p.KALSM, (proc.get(p.KALSM) || new Set()).add(p.KSCHL));
  const ordByKnumv = new Map(sc.o.map(d => [d.KNUMV, d]));
  const billByKnumv = new Map(sc.b.map(d => [d.KNUMV, d]));
  const origin = cached(c, 'f:KHERK', () => fieldValueTexts('KONV', 'KHERK'));
  const manual = codeWithText(origin, /manual/i);
  const rows: any[] = [];
  for (const k of kv) {
    const o = ordByKnumv.get(k.KNUMV);
    if (o && k.KSCHL && proc.has(o.KALSM) && !proc.get(o.KALSM)!.has(k.KSCHL)) rows.push({ ...condRow(c, k, o.VBELN), EXCEPTION: `Condition type ${k.KSCHL} is not in the order's pricing procedure ${o.KALSM} (T683S)` });
    else if (manual.includes(k.KHERK) && n0(k.KWERT) !== 0) rows.push({ ...condRow(c, k, (o || billByKnumv.get(k.KNUMV))?.VBELN || k.KNUMV), EXCEPTION: `Manually changed condition (${label(origin, k.KHERK)})` });
  }
  c.upd(AGENT, 'Comparing order pricing with billed pricing (VBRP -> order)...');
  const vbrp = readIn('VBRP', ['VBELN', 'AUBEL'], 'VBELN', sc.b.map(b => b.VBELN));
  const sum = (kn: string) => { const m = new Map<string, number>(); for (const k of kv.filter(x => x.KNUMV === kn && !x.KSTAT)) m.set(k.KSCHL, (m.get(k.KSCHL) || 0) + n0(k.KWERT)); return m; };
  const allOrders = new Map(orders(c).map(d => [d.VBELN, d]));
  const extraKnumv = [...new Set(vbrp.map(r => allOrders.get(r.AUBEL)?.KNUMV).filter((x): x is string => !!x && !ordByKnumv.has(x)))];
  if (extraKnumv.length) kv.push(...conditions(c, extraKnumv));
  const mism: any[] = [];
  for (const b of sc.b) {
    const ordNo = vbrp.find(r => r.VBELN === b.VBELN)?.AUBEL; const o = ordNo ? allOrders.get(ordNo) : undefined;
    if (!o?.KNUMV) continue;
    const ov = sum(o.KNUMV), bv = sum(b.KNUMV);
    for (const t of new Set([...ov.keys(), ...bv.keys()])) { const a = ov.get(t) || 0, z = bv.get(t) || 0; if (Math.abs(a - z) > 0.01 && Math.abs(a) + Math.abs(z) > 0) mism.push({ BILLING: b.VBELN, ORDER: o.VBELN, CONDITION: label(textsKschl(c), t), ORDER_VALUE: a, BILLED_VALUE: z, DIFFERENCE: Math.round((z - a) * 100) / 100, CURRENCY: b.WAERK }); }
  }
  return {
    sections: [
      { title: 'Pricing conditions that do not match the configuration', columns: [...COND_COLS, ['EXCEPTION', 'Exception']], rows, stats: [{ label: 'Condition records checked', value: fmt(kv.length) }, { label: 'Configuration exceptions', value: fmt(rows.length) }, { label: 'Order vs billing differences', value: fmt(mism.length) }, { label: 'Pricing procedures', value: procs.join(', ') || '\u2014' }], note: `Live KONV vs the pricing procedure of each order (VBAK-KALSM, T683S usage A/application V) and condition origin texts (DD07T KHERK); scope: ${sc.label}.`, pageSize: 25 },
      { title: 'Billed pricing differs from order pricing (non-statistical conditions)', columns: [['BILLING', 'Billing document'], ['ORDER', 'Sales order'], ['CONDITION', 'Condition type'], ['ORDER_VALUE', 'Order value'], ['BILLED_VALUE', 'Billed value'], ['DIFFERENCE', 'Difference'], ['CURRENCY', 'Currency']], rows: mism, note: 'Live KONV of the order (via VBRP-AUBEL) and of the billing document. Differences can be expected (partial billing, price date) and need checking.', pageSize: 25 }
    ],
    facts: { scope: sc.label, checked: kv.length, config_exceptions: rows.length, by_exception: Object.fromEntries(countBy(rows, r => r.EXCEPTION.replace(/ \d.*$|type \S+ /, 'type '))), examples: rows.slice(0, 10), order_vs_billing: mism.slice(0, 10) }
  };
}

function deliveryQuality(c: Ctx): Built {
  const dl = deliveries(c); const it = delItems(c);
  const itemsOf = new Map<string, Row[]>(); for (const l of it) itemsOf.set(l.VBELN, [...(itemsOf.get(l.VBELN) || []), l]);
  const refKey = new Map<string, string[]>(); for (const l of it) if (l.VGBEL) { const k = `${l.VGBEL}|${l.VGPOS}|${l.LFIMG}`; refKey.set(k, [...new Set([...(refKey.get(k) || []), l.VBELN])]); }
  const dupRows = [...refKey.entries()].filter(([, v]) => v.length > 1).map(([k, v]) => ({ REFERENCE: `${k.split('|')[0]}/${k.split('|')[1]}`, QUANTITY: k.split('|')[2], DELIVERIES: v.join(', '), COUNT: v.length }));
  const users = readUsers([...new Set(dl.map(d => d.ERNAM))]);
  const dq = dl.map(d => {
    const u = vbuk(c).get(d.VBELN); const issues: string[] = [];
    if (!itemsOf.has(d.VBELN)) issues.push('No delivery items');
    if (d.WADAT_IST && d.WADAT_IST !== '00000000' && d.WADAT_IST < d.ERDAT) issues.push('Goods issue date before creation date');
    if (!d.VSTEL) issues.push('No shipping point');
    if (!d.ROUTE) issues.push('No route');
    if (!d.KUNNR) issues.push('No ship-to party');
    if (d.ERNAM && !users.has(d.ERNAM)) issues.push(`Creator ${d.ERNAM} not in USR02`);
    if (u && doneCode(c, 'WBSTK').includes(u.WBSTK) && isOpen(c, 'FKSTK', u.FKSTK) && d.WADAT_IST && d.WADAT_IST < addDays(c.now.date, -30)) issues.push('Goods issued more than 30 days ago but not billed');
    return { VBELN: d.VBELN, TYPE: label(textsLfart(c), d.LFART), CREATED: fd(d.ERDAT), BY: d.ERNAM, SHIP_POINT: d.VSTEL, ROUTE: d.ROUTE, SHIP_TO: d.KUNNR, ACTUAL_GI: fd(d.WADAT_IST), ITEMS: itemsOf.get(d.VBELN)?.length || 0, ISSUES: issues.join('; ') };
  }).filter(r => r.ISSUES);
  const perDay = countBy(dl, d => d.ERDAT); const vals = [...perDay.values()]; const mean = vals.reduce((a, b) => a + b, 0) / (vals.length || 1); const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (vals.length || 1));
  const spikes = [...perDay.entries()].filter(([, n]) => n > mean + 3 * sd).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([d, n]) => ({ DATE: fd(d), DELIVERIES: n, AVERAGE: Math.round(mean * 10) / 10 }));
  return {
    sections: [
      { title: 'Potential duplicate deliveries (same order item and quantity in more than one delivery)', columns: [['REFERENCE', 'Order/item'], ['QUANTITY', 'Quantity'], ['DELIVERIES', 'Deliveries'], ['COUNT', 'Count']], rows: dupRows, stats: [{ label: 'Deliveries checked', value: fmt(dl.length) }, { label: 'Duplicate groups', value: fmt(dupRows.length) }, { label: 'Data-quality issues', value: fmt(dq.length) }, { label: 'Volume spike days', value: fmt(spikes.length) }], note: 'Live LIPS (VGBEL/VGPOS/LFIMG), all deliveries.', pageSize: 25 },
      { title: 'Data-quality issues in delivery records', columns: [['VBELN', 'Delivery'], ['TYPE', 'Type'], ['CREATED', 'Created'], ['BY', 'Created by'], ['SHIP_POINT', 'Shipping point'], ['ROUTE', 'Route'], ['SHIP_TO', 'Ship-to'], ['ACTUAL_GI', 'Actual GI'], ['ITEMS', 'Items'], ['ISSUES', 'Issues']], rows: dq.sort((a, b) => b.CREATED.localeCompare(a.CREATED)), note: 'Live LIKP/LIPS/VBUK checked against USR02.', pageSize: 25 },
      { title: 'Anomalous delivery volume days (more than average + 3 std dev)', columns: [['DATE', 'Date'], ['DELIVERIES', 'Deliveries created'], ['AVERAGE', 'Daily average']], rows: spikes, note: 'Live LIKP.' },
      { title: 'Issues by type', columns: [['ISSUE', 'Issue'], ['COUNT', 'Deliveries']], rows: [...countBy(dq.flatMap(r => r.ISSUES.split('; ').map(x => x.replace(/ \S+ not in USR02/, ' not in USR02'))), x => x).entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ ISSUE: k, COUNT: v })), note: 'Live LIKP/LIPS/VBUK/USR02.' }
    ],
    facts: { deliveries: dl.length, duplicate_groups: dupRows.length, duplicates: dupRows.slice(0, 10), issues: dq.length, by_issue: Object.fromEntries(countBy(dq.flatMap(r => r.ISSUES.split('; ').map(x => x.replace(/ \S+ not in USR02/, ' not in USR02'))), x => x)), spikes: spikes.slice(0, 5) }
  };
}

async function kpis(c: Ctx, report: boolean): Promise<Built> {
  const all = orders(c);
  const open = all.filter(d => isOpen(c, 'GBSTK', vbuk(c).get(d.VBELN)?.GBSTK));
  const cb = all.filter(d => credit(c).includes(vbuk(c).get(d.VBELN)?.CMGST || '') && isOpen(c, 'GBSTK', vbuk(c).get(d.VBELN)?.GBSTK));
  const { byItem } = atpLines(c);
  let ord = 0, conf = 0, unconf = 0; for (const lines of byItem.values()) { const o = lines.reduce((a, s) => a + n0(s.WMENG), 0), k = lines.reduce((a, s) => a + n0(s.BMENG), 0); ord += o; conf += Math.min(k, o); if (o > 0 && k === 0) unconf++; }
  const sh = shippingData(c);
  const overdue = sh.rows.filter(r => r.OVERDUE_DAYS).length;
  const kpiRows = [
    { AREA: 'Sales orders', KPI: 'Sales orders (all)', VALUE: fmt(all.length), BASIS: `All VBAK documents of categories ${orderCats(c).join(', ')}` },
    { AREA: 'Sales orders', KPI: 'Open (not completely processed)', VALUE: `${fmt(open.length)} (${pct(open.length, all.length)})`, BASIS: 'VBUK overall status' },
    { AREA: 'Sales orders', KPI: 'Open order value', VALUE: money(open.map(d => ({ v: n0(d.NETWR), cur: d.WAERK }))), BASIS: 'VBAK-NETWR, no currency conversion' },
    { AREA: 'Sales orders', KPI: 'Latest order created', VALUE: fd(maxDate(all, 'ERDAT')), BASIS: 'VBAK-ERDAT' },
    { AREA: 'Credit blocks', KPI: 'Credit-blocked open documents', VALUE: fmt(cb.length), BASIS: `VBUK-CMGST ${credit(c).join('/')}` },
    { AREA: 'Credit blocks', KPI: 'Credit-blocked value', VALUE: money(cb.map(d => ({ v: n0(d.NETWR), cur: d.WAERK }))), BASIS: 'VBAK-NETWR' },
    { AREA: 'ATP confirmations', KPI: 'Open items with schedule lines', VALUE: fmt(byItem.size), BASIS: 'VBEP for open orders' },
    { AREA: 'ATP confirmations', KPI: 'Confirmed quantity rate', VALUE: pct(conf, ord), BASIS: 'sum BMENG / sum WMENG' },
    { AREA: 'ATP confirmations', KPI: 'Items with nothing confirmed', VALUE: fmt(unconf), BASIS: 'BMENG = 0' },
    { AREA: 'Shipping status', KPI: 'Deliveries (all)', VALUE: fmt(sh.dl.length), BASIS: 'All LIKP' },
    { AREA: 'Shipping status', KPI: 'Goods issue not complete', VALUE: fmt(sh.open.length), BASIS: 'VBUK-WBSTK' },
    { AREA: 'Shipping status', KPI: 'Past planned GI date', VALUE: fmt(overdue), BASIS: `LIKP-WADAT before ${fd(c.now.date)}` }
  ];
  const sections: Section[] = [{ title: 'SD KPIs from all matching ECC records', columns: [['AREA', 'Area'], ['KPI', 'KPI'], ['VALUE', 'Value'], ['BASIS', 'Calculated from']], rows: kpiRows, note: `Every KPI is counted over the complete live dataset named in "Calculated from" (no sampling). ECC date ${fd(c.now.date)}.` }];
  const facts: Record<string, unknown> = { kpis: kpiRows, shipping_by_status: sh.groupRows };
  const perMonth = [...countBy(all.filter(d => d.ERDAT >= addDays(maxDate(all, 'ERDAT'), -365 * 2)), d => d.ERDAT.slice(0, 6)).entries()].sort();
  const exceptions: any[] = [];
  if (report) {
    c.upd(AGENT, 'Adding exceptions: billing not posted, incompletion, delivery blocks...');
    const rf = cached(c, 'dom:RFBSK', () => fieldValueTexts('VBRK', 'RFBSK'));
    const posted = codeWithText(rf, /posting document has been created|posted via invoice list$|not relevant for accounting|canceled/i);
    const notPosted = billing(c).filter(b => !posted.includes(b.RFBSK) && b.FKSTO !== 'X');
    const incompl = open.filter(d => isOpen(c, 'UVALL', vbuk(c).get(d.VBELN)?.UVALL));
    exceptions.push(
      ...cb.sort((a, b) => n0(b.NETWR) - n0(a.NETWR)).slice(0, 10).map(d => ({ AREA: 'Credit block', EXCEPTION: `Order ${d.VBELN} credit-blocked, ${d.NETWR} ${d.WAERK}`, REFERENCE: `VKM1 / VA03 ${d.VBELN}`, DATE: fd(d.ERDAT) })),
      ...sh.rows.filter(r => r.OVERDUE_DAYS).slice(0, 10).map(r => ({ AREA: 'Shipping', EXCEPTION: `Delivery ${r.VBELN} ${r.OVERDUE_DAYS} days past planned GI`, REFERENCE: `VL03N ${r.VBELN}`, DATE: r.PLANNED_GI })),
      ...notPosted.slice(0, 10).map(b => ({ AREA: 'Billing', EXCEPTION: `Billing ${b.VBELN} not posted: ${label(rf, b.RFBSK) || rf.get('') || ''}`, REFERENCE: `VFX3 / VF03 ${b.VBELN}`, DATE: fd(b.FKDAT) })),
      ...incompl.slice(0, 10).map(d => ({ AREA: 'Incompletion', EXCEPTION: `Order ${d.VBELN} incomplete`, REFERENCE: `V.02 / VA02 ${d.VBELN}`, DATE: fd(d.ERDAT) })),
      ...open.filter(d => d.LIFSK).slice(0, 10).map(d => ({ AREA: 'Delivery block', EXCEPTION: `Order ${d.VBELN} blocked: ${label(textsLifsk(c), d.LIFSK)}`, REFERENCE: `VA02 ${d.VBELN}`, DATE: fd(d.ERDAT) }))
    );
    kpiRows.push({ AREA: 'Billing', KPI: 'Billing documents not posted to accounting', VALUE: fmt(notPosted.length), BASIS: 'VBRK-RFBSK' }, { AREA: 'Sales orders', KPI: 'Open orders incomplete', VALUE: fmt(incompl.length), BASIS: 'VBUK-UVALL' });
    sections.push({ title: 'Exceptions with drill-down references', columns: [['AREA', 'Area'], ['EXCEPTION', 'Exception'], ['REFERENCE', 'Drill-down (T-code document)'], ['DATE', 'Date']], rows: exceptions, note: 'Live VBAK/VBUK/LIKP/VBRK.', pageSize: 25 });
    facts.exceptions = exceptions.slice(0, 25);
  }
  const dashboard = {
    type: 'live_kpi_dashboard', toolName: 'eccSdLive', agentName: AGENT,
    data: {
      title: report ? `Executive Sales & Distribution Report \u2014 ${c.sys}` : `SD KPIs \u2014 ${c.sys}`,
      subtitle: `Live ECC data, all records, ECC date ${fd(c.now.date)}`,
      tiles: kpiRows.slice(0, 8).map(k => ({ label: `${k.AREA}: ${k.KPI}`, value: k.VALUE })),
      trend: { title: 'Sales orders created per month (latest 24 months with data)', amountLabel: 'Orders', points: perMonth.map(([m, n]) => ({ period: `${m.slice(0, 4)}-${m.slice(4)}`, amount: n, count: n })) },
      top: { title: 'Open deliveries by shipping status', valueLabel: 'Deliveries', items: sh.groupRows.slice(0, 10).map(g => ({ name: g.STATUS, value: g.DELIVERIES })) },
      share: { title: 'Open orders by overall status', valueLabel: 'Orders', slices: [...countBy(open, d => label(st(c, 'GBSTK'), vbuk(c).get(d.VBELN)?.GBSTK || '')).entries()].map(([name, value]) => ({ name, value })) },
      insights: kpiRows.slice(0, 6).map(k => `${k.AREA} \u2014 ${k.KPI}: ${k.VALUE}`),
      note: 'All values counted from live ECC tables; nothing sampled or estimated.',
      meta: { scope: 'SAP ECC Sales & Distribution', totalRecords: all.length, recordLabel: 'sales orders', filters: ['All records'], dateRange: `${fd(all.map(d => d.ERDAT).filter(x => x && x !== '00000000').sort()[0] || '')} \u2013 ${fd(maxDate(all, 'ERDAT'))}`, sourceSystem: c.sys, dataTimestamp: new Date().toISOString(), detailShown: report ? exceptions.length : kpiRows.length },
      exportTable: report ? { columns: [{ key: 'AREA', label: 'Area' }, { key: 'EXCEPTION', label: 'Exception' }, { key: 'REFERENCE', label: 'Drill-down' }, { key: 'DATE', label: 'Date' }], rows: exceptions, caption: 'Exceptions with drill-down references' } : { columns: [{ key: 'AREA', label: 'Area' }, { key: 'KPI', label: 'KPI' }, { key: 'VALUE', label: 'Value' }, { key: 'BASIS', label: 'Calculated from' }], rows: kpiRows, caption: 'SD KPIs' }
    }
  };
  return { sections, facts, dashboard, style: report ? 'report' : 'facts' };
}

async function rca(c: Ctx): Promise<Built> {
  const k = await kpis(c, false);
  const ex = orderEvidence(c, 'explain');
  const atp = atpAttention(c); const bill = billingOpen(c);
  const open = orders(c).filter(d => isOpen(c, 'GBSTK', vbuk(c).get(d.VBELN)?.GBSTK));
  const reasons = [
    { AREA: 'Credit block', COUNT: open.filter(d => credit(c).includes(vbuk(c).get(d.VBELN)?.CMGST || '')).length },
    { AREA: 'Delivery block', COUNT: open.filter(d => d.LIFSK).length },
    { AREA: 'Billing block', COUNT: open.filter(d => d.FAKSK).length },
    { AREA: 'Incompletion', COUNT: open.filter(d => isOpen(c, 'UVALL', vbuk(c).get(d.VBELN)?.UVALL)).length },
    { AREA: 'ATP not / partly confirmed', COUNT: (atp.facts as any).attention },
    { AREA: 'Billing not posted / overdue', COUNT: (bill.facts as any).with_issues }
  ].sort((a, b) => b.COUNT - a.COUNT);
  return {
    sections: [{ title: 'What is holding open SD documents (live counts)', columns: [['AREA', 'Cause'], ['COUNT', 'Documents / items']], rows: reasons, note: 'Live VBAK/VBUK/VBEP/VBRK/BSID; read-only.' }, ...k.sections, ...ex.sections.slice(0, 3)],
    facts: { causes: reasons, kpis: (k.facts as any).kpis, example_order: ex.facts, atp: atp.facts, billing: { with_issues: (bill.facts as any).with_issues, by_issue: (bill.facts as any).by_issue } },
    style: 'rca'
  };
}

// ---------- answer ----------
const STYLE: Record<string, string> = {
  facts: 'Answer the question directly from the live facts. Start with a one-sentence answer, then short headings and bullet points with the key numbers and document numbers. If the requested period has no data, say so plainly and point to the most recent period with data given in the facts.',
  explain: 'Explain using only the live evidence: the document, its statuses and blocks (quote the status texts), the missing data, confirmations and follow-on documents, then the most likely reason (labelled as an assessment) and a short "Next steps" list with SD T-codes (VA02, VKM1, V.02, VL02N, VF01...).',
  recommend: 'Use two clearly separated sections: "### Live ECC facts" (only values from the data) and "### AI recommendations" (standard SAP SD guidance, labelled as recommendations, ordered by priority, each tied to a fact). Never mix the two.',
  rca: 'Write a concise root-cause analysis: "### Symptom", "### Evidence (live ECC)" with exact values, "### Root cause (assessment)", "### Impact", "### Corrective actions (AI recommendations)". Do not invent anything that is not in the evidence.',
  report: 'Write an executive summary for management: headline KPIs with exact totals, top exceptions with their drill-down references, and 3-5 recommended actions labelled as AI recommendations. Mention that the report can be exported as PDF, Excel (XLSX), Word and CSV with the buttons on the dashboard.'
};

export async function buildEccSdReport(query: string, intent: EccSdIntent, llm: Llm, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const upd: Update = (a, m) => onAgentUpdate?.(a, m);
  const sys = activeEccSystem();
  const sid = (await eccLiveSystemInfo())?.RFCSYSID || sys?.sysId || '';
  const c: Ctx = { query, q: query.toLowerCase(), now: eccNow(), sys: `SAP ECC ${sid}${sys?.client ? ` (client ${sys.client})` : ''}`.replace(/\s+/g, ' ').trim(), upd, llm, cache: new Map() };
  const built: Built = intent === 'ORDERS_CURRENT' ? ordersCurrent(c)
    : intent === 'DELIVERIES_TODAY' ? deliveriesToday(c)
    : intent === 'BILLING_OPEN' ? billingOpen(c)
    : intent === 'CREDIT_BLOCKS' ? creditBlocks(c)
    : intent === 'ORDERS_COMPARE' ? ordersCompare(c)
    : intent === 'DELIVERIES_COMPARE' ? deliveriesCompare(c)
    : intent === 'DELIVERY_BLOCKS' ? deliveryBlocks(c)
    : intent === 'TRACE' ? orderEvidence(c, 'trace')
    : intent === 'PRICING_ANOMALIES' ? pricingAnomalies(c)
    : intent === 'ATP_ATTENTION' ? atpAttention(c)
    : intent === 'RETURNS_PROBLEMS' ? returnsProblems(c)
    : intent === 'INCOMPLETE_ORDERS' ? incompleteOrders(c, false)
    : intent === 'INCOMPLETE_ERROR' ? incompleteOrders(c, true)
    : intent === 'SHIPPING_RISK' ? shippingRisk(c, false)
    : intent === 'SHIPPING_ACTIONS' ? shippingRisk(c, true)
    : intent === 'ORDER_EXPLAIN' ? orderEvidence(c, 'explain')
    : intent === 'DELIVERY_ATP' ? deliveryAtp(c)
    : intent === 'BILLING_COUNT' ? billingCount(c)
    : intent === 'KPIS' ? await kpis(c, false)
    : intent === 'DELIVERY_BLOCK_TREND' ? deliveryBlockTrend(c)
    : intent === 'PRICING_EXCEPTIONS' ? pricingExceptions(c)
    : intent === 'DELIVERY_QUALITY' ? deliveryQuality(c)
    : intent === 'RETURNS_EVIDENCE' ? returnsEvidence(c)
    : intent === 'RCA' ? await rca(c)
    : await kpis(c, true);
  upd(AGENT, 'Composing the answer from the live ECC evidence...');
  const evidence = JSON.stringify({ facts: built.facts, notes: built.sections.map(s => `${s.title}: ${s.note}`) }).slice(0, 28_000);
  let text = '';
  try {
    text = (await llm(
      `You are a senior SAP SD consultant answering for ${c.sys}. Use ONLY the live ECC facts provided (read just now, read-only). Never invent numbers, documents, customers, dates or causes; quote document numbers and status texts exactly as given. Amounts in different currencies are not comparable and were not converted. ${STYLE[built.style || 'facts']} Do not mention JSON.`,
      `Question: ${query}\n\nLive ECC facts:\n${evidence}`)).trim();
  } catch { /* the tables still carry the live data */ }
  if (!text) text = built.sections.map(s => `${s.title}: ${(s.stats || []).map(x => `${x.label} ${x.value}`).join(', ')}`).join('\n');
  const toolResults: any[] = built.sections.map(s => ({
    type: 'mm_live_report', toolName: 'eccSdLive', agentName: AGENT,
    data: { reportTitle: s.title, summaryStats: s.stats || [], columns: s.columns.map(([key, lab]) => ({ key, label: lab })), rows: s.rows, note: `${s.note} (${c.sys}, read ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`, pageSize: s.pageSize || (s.rows.length > 25 ? 25 : undefined), downloadable: true }
  }));
  if (built.dashboard) toolResults.unshift(built.dashboard);
  const first = toolResults.find(r => r.type === 'mm_live_report');
  if (first) first.data.answer = text;
  return { text, toolResults };
}

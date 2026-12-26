// Enterprise Planning & Intelligence: live actuals and plan data per planning domain (server only).
// S/4HANA: aggregated read-only Open SQL through ADT Data Preview. ECC: RFC_READ_TABLE with in-process aggregation.
// Every figure is computed from rows returned by the connected system; nothing is estimated, defaulted or cached.
import type { SapSystem } from '../platform/sapSystems';
import { LiveRunner, sapNum, round2, ymd, lit, monthKey, addMonths, monthRange, type Row } from './planningCore';
import type { DataTable, DomainId, DomainResult, Kpi, PlanningContext, Series, SeriesPoint } from './planningTypes';
import { DOMAIN_LABELS } from './planningTypes';

export const DOMAIN_AGENTS: Record<DomainId, string> = {
  finance: 'Finance Planning Agent',
  budget: 'Budget Control Agent',
  sales: 'Sales Planning Agent',
  procurement: 'Procurement Planning Agent',
  inventory: 'Inventory Optimization Agent',
  supply: 'Supply Chain Planning Agent',
  workforce: 'Workforce Planning Agent',
  consolidation: 'Consolidation Agent'
};

type Log = (agent: string, message: string) => void;
type Q = { rows: Row[]; ref: string; truncated: boolean } | { error: string; ref: string };
const isErr = (r: object): r is { error: string; ref: string } => 'error' in r;
const isS4 = (s: SapSystem) => s.type !== 'ECC';
const fmtN = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

function blank(domain: DomainId): DomainResult {
  return { domain, title: DOMAIN_LABELS[domain], agent: DOMAIN_AGENTS[domain], status: 'ok', kpis: [], series: [], tables: [], lineage: [], notes: [] };
}
function fail(d: DomainResult, r: { error: string; ref: string }, what: string): DomainResult {
  d.status = 'error';
  d.message = `${what}: ${r.error}`;
  d.lineage.push(r.ref);
  return d;
}

export function windowOf(ctx: PlanningContext) {
  const end = monthKey(ctx.asOf);
  const start = addMonths(end, -(ctx.historyMonths - 1));
  return { start, end, startDate: `${start.replace('-', '')}01`, endDate: ctx.asOf, periods: monthRange(start, end) };
}
/** The as-of month is still open unless the as-of date is its last day. */
function partialMonth(ctx: PlanningContext): string | null {
  const d = new Date(Date.UTC(Number(ctx.asOf.slice(0, 4)), Number(ctx.asOf.slice(4, 6)) - 1, Number(ctx.asOf.slice(6, 8)) + 1));
  return d.getUTCDate() === 1 ? null : monthKey(ctx.asOf);
}
function monthlySeries(id: string, label: string, unit: string, ctx: PlanningContext, values: Map<string, number>, lineage: string[], note?: string): Series {
  const w = windowOf(ctx);
  const partial = partialMonth(ctx);
  const points: SeriesPoint[] = w.periods.map(p => ({ period: p, value: round2(values.get(p) || 0), nature: 'ACTUAL', ...(p === partial ? { partial: true } : {}) }));
  return { id, label, unit, nature: 'ACTUAL', points, lineage, note };
}
const kpi = (id: string, label: string, value: number | null, unit: string, formula: string, lineage: string[], nature: Kpi['nature'] = 'ACTUAL', note?: string): Kpi =>
  ({ id, label, value: value === null ? null : round2(value), unit, nature, formula, lineage, note });
const lastFull12 = (s: Series) => s.points.filter(p => !p.partial).slice(-12).reduce((a, p) => a + p.value, 0);

// ---------- context ----------
export async function listCompanyCodes(run: LiveRunner): Promise<{ rows: Row[]; ref: string } | { error: string; ref: string }> {
  const r = isS4(run.sys)
    ? await run.sql('Company codes (selection list)', ['T001'], 'SELECT BUKRS, BUTXT, WAERS, PERIV, KTOPL FROM T001', 5000)
    : await run.ecc('Company codes (selection list)', 'T001', ['BUKRS', 'BUTXT', 'WAERS', 'PERIV', 'KTOPL'], '', 5000);
  return isErr(r) ? r : { rows: r.rows.filter(x => x.WAERS), ref: r.ref };
}

export async function listPlanOptions(run: LiveRunner, companyCode: string): Promise<{ categories: { category: string; years: string[]; rows: number }[]; plants: Row[]; errors: string[] }> {
  const errors: string[] = [];
  if (!isS4(run.sys)) {
    const pl = await run.ecc('Plants of the company code', 'T001K', ['BWKEY'], `BUKRS = ${lit(companyCode)}`, 2000);
    if (isErr(pl)) return { categories: [], plants: [], errors: [pl.error] };
    const keys = pl.rows.map(r => r.BWKEY);
    const w = keys.length ? await run.ecc('Plants of the company code', 'T001W', ['WERKS', 'NAME1', 'BWKEY'], '', 20000) : { rows: [], ref: '', truncated: false };
    if (isErr(w)) errors.push(w.error);
    return { categories: [], plants: isErr(w) ? [] : w.rows.filter(r => keys.includes(r.BWKEY)), errors };
  }
  const [c, p] = await Promise.all([
    run.sql('Plan categories with data (ACDOCP)', ['ACDOCP'], `SELECT CATEGORY, RYEAR, COUNT( * ) AS N FROM ACDOCP WHERE RBUKRS = ${lit(companyCode)} GROUP BY CATEGORY, RYEAR`, 2000),
    run.sql('Plants of the company code', ['T001W', 'T001K'], `SELECT W~WERKS, W~NAME1 FROM T001W AS W INNER JOIN T001K AS K ON K~BWKEY = W~BWKEY WHERE K~BUKRS = ${lit(companyCode)}`, 2000)
  ]);
  const cats = new Map<string, { years: Set<string>; rows: number }>();
  if (isErr(c)) errors.push(c.error);
  else for (const r of c.rows) { const e = cats.get(r.CATEGORY) || { years: new Set<string>(), rows: 0 }; e.years.add(r.RYEAR); e.rows += sapNum(r.N); cats.set(r.CATEGORY, e); }
  if (isErr(p)) errors.push(p.error);
  return {
    categories: [...cats].map(([category, e]) => ({ category, years: [...e.years].sort().reverse(), rows: e.rows })).sort((a, b) => b.rows - a.rows),
    plants: isErr(p) ? [] : p.rows,
    errors
  };
}

export interface ContextInput { companyCode: string; asOf?: string; historyMonths?: number; horizonMonths?: number; planCategory?: string; fiscalYear?: string; serviceLevel?: number; plant?: string }

export async function resolveContext(run: LiveRunner, input: ContextInput): Promise<PlanningContext> {
  const bad = (m: string) => Object.assign(new Error(m), { status: 400 });
  const cc = String(input.companyCode || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{1,4}$/.test(cc)) throw bad('Select a company code.');
  const today = ymd(new Date());
  const asOf = String(input.asOf || today).replace(/-/g, '');
  if (!/^\d{8}$/.test(asOf) || asOf > today) throw bad('The as-of date must be a valid date that is not in the future.');
  const historyMonths = Math.trunc(Number(input.historyMonths ?? 24));
  const horizonMonths = Math.trunc(Number(input.horizonMonths ?? 6));
  if (!(historyMonths >= 6 && historyMonths <= 60)) throw bad('History must be between 6 and 60 months.');
  if (!(horizonMonths >= 1 && horizonMonths <= 24)) throw bad('Forecast horizon must be between 1 and 24 months.');
  const serviceLevel = Number(input.serviceLevel ?? 0.95);
  if (!(serviceLevel >= 0.5 && serviceLevel < 1)) throw bad('Service level must be between 0.50 and 0.99.');
  const s4 = isS4(run.sys);

  const t001 = s4
    ? await run.sql('Company code master (T001)', ['T001'], `SELECT BUKRS, BUTXT, WAERS, PERIV, KTOPL FROM T001 WHERE BUKRS = ${lit(cc)}`, 1)
    : await run.ecc('Company code master (T001)', 'T001', ['BUKRS', 'BUTXT', 'WAERS', 'PERIV', 'KTOPL'], `BUKRS = ${lit(cc)}`, 1);
  if (isErr(t001)) throw bad(`Company code ${cc} could not be read from ${run.sys.id}: ${t001.error}`);
  const c = t001.rows[0];
  if (!c) throw bad(`Company code ${cc} does not exist in ${run.sys.id} (T001).`);
  if (!c.WAERS) throw bad(`Company code ${cc} has no local currency in ${run.sys.id} (T001-WAERS), so amounts cannot be planned.`);

  const led = s4
    ? await run.sql('Leading ledger (FINSC_LEDGER)', ['FINSC_LEDGER'], "SELECT RLDNR FROM FINSC_LEDGER WHERE XLEADING = 'X'", 10)
    : await run.ecc('Leading ledger (T881)', 'T881', ['RLDNR'], "XLEADING = 'X'", 10);
  if (isErr(led)) throw bad(`The leading ledger could not be read: ${led.error}`);
  const ledgers = led.rows.map(r => r.RLDNR).sort();
  if (!ledgers.length) throw bad(`No leading ledger is flagged in ${run.sys.id}.`);

  const iso = (run.sys.language || 'EN').toUpperCase();
  let languageKey = iso.length === 1 ? iso : '';
  if (!languageKey) {
    const l = s4 ? await run.sql('Language key (T002)', ['T002'], `SELECT SPRAS FROM T002 WHERE LAISO = ${lit(iso)}`, 1) : await run.ecc('Language key (T002)', 'T002', ['SPRAS'], `LAISO = ${lit(iso)}`, 1);
    languageKey = !isErr(l) && l.rows[0]?.SPRAS ? l.rows[0].SPRAS : '';
  }

  const plant = String(input.plant || '').trim().toUpperCase();
  return {
    systemId: run.sys.id, systemType: run.sys.type, client: run.sys.client,
    companyCode: cc, companyName: c.BUTXT, currency: c.WAERS, fiscalYearVariant: c.PERIV, chartOfAccounts: c.KTOPL,
    fiscalYear: /^\d{4}$/.test(String(input.fiscalYear || '')) ? String(input.fiscalYear) : asOf.slice(0, 4),
    ledger: ledgers[0], languageKey, asOf, historyMonths, horizonMonths,
    planCategory: String(input.planCategory || '').trim().toUpperCase(), serviceLevel, plant: /^[A-Z0-9]{1,4}$/.test(plant) ? plant : ''
  };
}

// ---------- S/4HANA extractors ----------
async function s4Finance(run: LiveRunner, ctx: PlanningContext): Promise<DomainResult> {
  const d = blank('finance');
  const w = windowOf(ctx);
  const r = await run.sql('Monthly P&L postings (credits = income, debits = expense)', ['ACDOCA'],
    `SELECT SUBSTRING( BUDAT, 1, 6 ) AS YM, SUM( CASE WHEN HSL < 0 THEN HSL ELSE 0 END ) AS CR, SUM( CASE WHEN HSL > 0 THEN HSL ELSE 0 END ) AS DR, COUNT( * ) AS N FROM ACDOCA WHERE RLDNR = ${lit(ctx.ledger)} AND RBUKRS = ${lit(ctx.companyCode)} AND GLACCOUNT_TYPE IN ( 'P', 'N' ) AND BUDAT BETWEEN ${lit(w.startDate)} AND ${lit(w.endDate)} GROUP BY SUBSTRING( BUDAT, 1, 6 )`, 1000);
  if (isErr(r)) return fail(d, r, 'P&L actuals could not be read');
  d.lineage.push(r.ref);
  const inc = new Map<string, number>(), exp = new Map<string, number>(), net = new Map<string, number>();
  let lines = 0;
  for (const x of r.rows) {
    const p = `${x.YM.slice(0, 4)}-${x.YM.slice(4, 6)}`;
    inc.set(p, -sapNum(x.CR)); exp.set(p, sapNum(x.DR)); net.set(p, -(sapNum(x.CR) + sapNum(x.DR))); lines += sapNum(x.N);
  }
  if (!lines) { d.status = 'empty'; d.message = `No P&L postings in ledger ${ctx.ledger} for company code ${ctx.companyCode} between ${w.start} and ${w.end}.`; return d; }
  const sIncome = monthlySeries('fin_income', 'P&L income (credits)', ctx.currency, ctx, inc, [r.ref]);
  const sExpense = monthlySeries('fin_expense', 'P&L expense (debits)', ctx.currency, ctx, exp, [r.ref]);
  const sNet = monthlySeries('fin_net', 'Net result (income \u2212 expense)', ctx.currency, ctx, net, [r.ref]);
  d.series.push(sIncome, sExpense, sNet);
  const def = `ACDOCA, ledger ${ctx.ledger}, P&L account types P (primary costs/revenue) and N (non-operating); secondary cost allocations (type S) are excluded because they net out within the company code`;
  d.kpis.push(
    kpi('fin_income_12', 'Income, last 12 full months', lastFull12(sIncome), ctx.currency, `\u2212\u03a3 HSL where HSL < 0 (${def})`, [r.ref]),
    kpi('fin_expense_12', 'Expense, last 12 full months', lastFull12(sExpense), ctx.currency, `\u03a3 HSL where HSL > 0 (${def})`, [r.ref]),
    kpi('fin_net_12', 'Net result, last 12 full months', lastFull12(sNet), ctx.currency, 'income \u2212 expense', [r.ref]),
    kpi('fin_lines', 'P&L line items in window', lines, 'lines', 'COUNT(*) of the ACDOCA lines above', [r.ref])
  );
  d.notes.push(`Postings by posting date (BUDAT) in ${ctx.currency} (company code currency, HSL). ${partialMonth(ctx) ? `${partialMonth(ctx)} is still open on the as-of date and is excluded from forecasting.` : ''}`);
  return d;
}

async function s4Budget(run: LiveRunner, ctx: PlanningContext): Promise<DomainResult> {
  const d = blank('budget');
  if (!ctx.planCategory) { d.status = 'empty'; d.message = 'Select a plan category (read live from ACDOCP) to compare plan with actuals.'; return d; }
  const [plan, act] = await Promise.all([
    run.sql(`Plan by account and period (category ${ctx.planCategory})`, ['ACDOCP'],
      `SELECT RACCT, POPER, SUM( HSL ) AS HSL FROM ACDOCP WHERE RLDNR = ${lit(ctx.ledger)} AND RBUKRS = ${lit(ctx.companyCode)} AND CATEGORY = ${lit(ctx.planCategory)} AND RYEAR = ${lit(ctx.fiscalYear)} GROUP BY RACCT, POPER`, 20000),
    run.sql(`Actuals by account and period (fiscal year ${ctx.fiscalYear})`, ['ACDOCA'],
      `SELECT RACCT, POPER, SUM( HSL ) AS HSL FROM ACDOCA WHERE RLDNR = ${lit(ctx.ledger)} AND RBUKRS = ${lit(ctx.companyCode)} AND GJAHR = ${lit(ctx.fiscalYear)} AND GLACCOUNT_TYPE IN ( 'P', 'N' ) GROUP BY RACCT, POPER`, 50000)
  ]);
  if (isErr(plan)) return fail(d, plan, 'Plan data could not be read');
  if (isErr(act)) return fail(d, act, 'Actuals could not be read');
  d.lineage.push(plan.ref, act.ref);
  if (!plan.rows.length) { d.status = 'empty'; d.message = `No plan data in category ${ctx.planCategory} for company code ${ctx.companyCode}, fiscal year ${ctx.fiscalYear}, ledger ${ctx.ledger}.`; return d; }
  const planAccts = new Set(plan.rows.map(r => r.RACCT));
  const pByPer = new Map<string, number>(), aByPer = new Map<string, number>(), pByAcct = new Map<string, number>(), aByAcct = new Map<string, number>();
  for (const r of plan.rows) { pByPer.set(r.POPER, (pByPer.get(r.POPER) || 0) + sapNum(r.HSL)); pByAcct.set(r.RACCT, (pByAcct.get(r.RACCT) || 0) + sapNum(r.HSL)); }
  for (const r of act.rows.filter(x => planAccts.has(x.RACCT))) { aByPer.set(r.POPER, (aByPer.get(r.POPER) || 0) + sapNum(r.HSL)); aByAcct.set(r.RACCT, (aByAcct.get(r.RACCT) || 0) + sapNum(r.HSL)); }
  const pers = [...new Set([...pByPer.keys(), ...aByPer.keys()])].sort();
  const label = (p: string) => `${ctx.fiscalYear}-P${p.slice(-2)}`;
  d.series.push(
    { id: 'bud_plan', label: `Plan (${ctx.planCategory})`, unit: ctx.currency, nature: 'PLAN', points: pers.map(p => ({ period: label(p), value: round2(pByPer.get(p) || 0), nature: 'PLAN' })), lineage: [plan.ref] },
    { id: 'bud_actual', label: 'Actual (same accounts)', unit: ctx.currency, nature: 'ACTUAL', points: pers.map(p => ({ period: label(p), value: round2(aByPer.get(p) || 0), nature: 'ACTUAL' })), lineage: [act.ref] }
  );
  const texts = new Map<string, string>();
  if (ctx.languageKey && planAccts.size <= 400) {
    const t = await run.sql('G/L account texts (SKAT)', ['SKAT'], `SELECT SAKNR, TXT20 FROM SKAT WHERE KTOPL = ${lit(ctx.chartOfAccounts)} AND SPRAS = ${lit(ctx.languageKey)} AND SAKNR IN ( ${[...planAccts].map(lit).join(', ')} )`, 1000);
    if (!isErr(t)) { t.rows.forEach(x => texts.set(x.SAKNR, x.TXT20)); d.lineage.push(t.ref); }
  }
  const rows = [...planAccts].map(a => {
    const p = pByAcct.get(a) || 0, ac = aByAcct.get(a) || 0;
    return { account: a, text: texts.get(a) || '', plan: round2(p), actual: round2(ac), variance: round2(ac - p), variancePct: p ? round2((ac - p) / Math.abs(p) * 100) : '' as any };
  }).sort((x, y) => Math.abs(y.variance) - Math.abs(x.variance));
  d.tables.push({ id: 'bud_variance', title: `Plan vs actual by G/L account \u2014 ${ctx.planCategory}, FY ${ctx.fiscalYear}`, nature: 'ACTUAL', lineage: [plan.ref, act.ref],
    columns: [{ key: 'account', label: 'G/L account' }, { key: 'text', label: 'Description' }, { key: 'plan', label: `Plan (${ctx.currency})`, numeric: true }, { key: 'actual', label: `Actual (${ctx.currency})`, numeric: true }, { key: 'variance', label: 'Variance', numeric: true }, { key: 'variancePct', label: 'Variance %', numeric: true }],
    rows, note: 'Variance = actual \u2212 plan on the accounts that carry plan data. Signs follow SAP (credits negative).' });
  const pt = [...pByAcct.values()].reduce((a, b) => a + b, 0), at = [...aByAcct.values()].reduce((a, b) => a + b, 0);
  d.kpis.push(
    kpi('bud_plan_total', `Plan total (${ctx.planCategory})`, pt, ctx.currency, '\u03a3 ACDOCP.HSL', [plan.ref], 'PLAN'),
    kpi('bud_actual_total', 'Actual total (same accounts)', at, ctx.currency, '\u03a3 ACDOCA.HSL on plan accounts', [act.ref]),
    kpi('bud_variance', 'Variance (actual \u2212 plan)', at - pt, ctx.currency, 'actual \u2212 plan', [plan.ref, act.ref])
  );
  return d;
}

/** SD document categories (domain VBTYP): invoice/debit memo count positive, credit memos negative; cancellations are excluded via FKSTO. */
const BILLING_SIGN: Record<string, number> = { M: 1, P: 1, '5': 1, O: -1, '6': -1 };

async function s4Sales(run: LiveRunner, ctx: PlanningContext): Promise<DomainResult> {
  const d = blank('sales');
  const w = windowOf(ctx);
  const [bill, intake, backlog, top] = await Promise.all([
    run.sql('Monthly billing by document category and currency', ['VBRK'],
      `SELECT SUBSTRING( FKDAT, 1, 6 ) AS YM, VBTYP, WAERK, SUM( NETWR ) AS NETWR, COUNT( * ) AS N FROM VBRK WHERE BUKRS = ${lit(ctx.companyCode)} AND FKSTO = '' AND FKDAT BETWEEN ${lit(w.startDate)} AND ${lit(w.endDate)} GROUP BY SUBSTRING( FKDAT, 1, 6 ), VBTYP, WAERK`, 5000),
    run.sql('Monthly sales order intake', ['VBAK'],
      `SELECT SUBSTRING( ERDAT, 1, 6 ) AS YM, WAERK, SUM( NETWR ) AS NETWR, COUNT( * ) AS N FROM VBAK WHERE BUKRS_VF = ${lit(ctx.companyCode)} AND VBTYP = 'C' AND ERDAT BETWEEN ${lit(w.startDate)} AND ${lit(w.endDate)} GROUP BY SUBSTRING( ERDAT, 1, 6 ), WAERK`, 5000),
    run.sql('Open sales order backlog (not fully processed, not rejected)', ['VBAP', 'VBAK'],
      `SELECT K~WAERK, SUM( P~NETWR ) AS NETWR, COUNT( * ) AS N FROM VBAP AS P INNER JOIN VBAK AS K ON K~VBELN = P~VBELN WHERE K~BUKRS_VF = ${lit(ctx.companyCode)} AND K~VBTYP = 'C' AND P~GBSTA <> 'C' AND P~ABGRU = '' AND K~ERDAT <= ${lit(ctx.asOf)} GROUP BY K~WAERK`, 100),
    run.sql('Billing by customer, last 12 months', ['VBRK'],
      `SELECT KUNAG, WAERK, VBTYP, SUM( NETWR ) AS NETWR FROM VBRK WHERE BUKRS = ${lit(ctx.companyCode)} AND FKSTO = '' AND FKDAT BETWEEN ${lit(`${addMonths(w.end, -11).replace('-', '')}01`)} AND ${lit(w.endDate)} GROUP BY KUNAG, WAERK, VBTYP`, 20000)
  ]);
  if (isErr(bill)) return fail(d, bill, 'Billing documents could not be read');
  d.lineage.push(bill.ref);
  const excluded = new Map<string, number>();
  const rev = new Map<string, number>();
  for (const x of bill.rows) {
    const sign = BILLING_SIGN[x.VBTYP];
    if (sign === undefined) continue;
    if (x.WAERK !== ctx.currency) { excluded.set(x.WAERK, (excluded.get(x.WAERK) || 0) + sapNum(x.N)); continue; }
    const p = `${x.YM.slice(0, 4)}-${x.YM.slice(4, 6)}`;
    rev.set(p, (rev.get(p) || 0) + sign * sapNum(x.NETWR));
  }
  const sRev = monthlySeries('sales_revenue', 'Billed revenue (net)', ctx.currency, ctx, rev, [bill.ref]);
  d.series.push(sRev);
  d.kpis.push(kpi('sales_rev_12', 'Billed revenue, last 12 full months', lastFull12(sRev), ctx.currency,
    'Invoices + debit memos \u2212 credit memos (VBRK.NETWR, SD document categories M, P, 5 positive; O, 6 negative), cancelled documents excluded (FKSTO)', [bill.ref]));
  if (!isErr(intake)) {
    d.lineage.push(intake.ref);
    const m = new Map<string, number>();
    for (const x of intake.rows) { if (x.WAERK !== ctx.currency) { excluded.set(x.WAERK, (excluded.get(x.WAERK) || 0) + sapNum(x.N)); continue; } const p = `${x.YM.slice(0, 4)}-${x.YM.slice(4, 6)}`; m.set(p, (m.get(p) || 0) + sapNum(x.NETWR)); }
    const s = monthlySeries('sales_intake', 'Sales order intake', ctx.currency, ctx, m, [intake.ref]);
    d.series.push(s);
    d.kpis.push(kpi('sales_intake_12', 'Order intake, last 12 full months', lastFull12(s), ctx.currency, '\u03a3 VBAK.NETWR of sales orders (document category C) by creation date', [intake.ref]));
  } else d.notes.push(`Order intake not available: ${intake.error}`);
  if (!isErr(backlog)) {
    d.lineage.push(backlog.ref);
    const b = backlog.rows.find(x => x.WAERK === ctx.currency);
    d.kpis.push(kpi('sales_backlog', 'Open order backlog', b ? sapNum(b.NETWR) : 0, ctx.currency, '\u03a3 VBAP.NETWR where overall status (GBSTA) is not completed and no rejection reason', [backlog.ref], 'ACTUAL', b ? `${fmtN(sapNum(b.N))} open item(s)` : 'No open items in company currency'));
  } else d.notes.push(`Backlog not available: ${backlog.error}`);
  if (!isErr(top)) {
    d.lineage.push(top.ref);
    const byCust = new Map<string, number>();
    for (const x of top.rows) { const s = BILLING_SIGN[x.VBTYP]; if (s === undefined || x.WAERK !== ctx.currency) continue; byCust.set(x.KUNAG, (byCust.get(x.KUNAG) || 0) + s * sapNum(x.NETWR)); }
    const ranked = [...byCust].sort((a, b) => b[1] - a[1]).slice(0, 10);
    const names = new Map<string, string>();
    if (ranked.length) {
      const n = await run.sql('Customer names (KNA1)', ['KNA1'], `SELECT KUNNR, NAME1 FROM KNA1 WHERE KUNNR IN ( ${ranked.map(r => lit(r[0])).join(', ')} )`, 20);
      if (!isErr(n)) { n.rows.forEach(x => names.set(x.KUNNR, x.NAME1)); d.lineage.push(n.ref); }
    }
    const total = [...byCust.values()].reduce((a, b) => a + b, 0);
    d.tables.push({ id: 'sales_top_customers', title: 'Top customers by billed revenue, last 12 months', nature: 'ACTUAL', lineage: [top.ref],
      columns: [{ key: 'customer', label: 'Customer' }, { key: 'name', label: 'Name' }, { key: 'revenue', label: `Revenue (${ctx.currency})`, numeric: true }, { key: 'share', label: 'Share %', numeric: true }],
      rows: ranked.map(([c, v]) => ({ customer: c, name: names.get(c) || '', revenue: round2(v), share: total ? round2(v / total * 100) : 0 })) });
  }
  if (excluded.size) d.notes.push(`Documents in other currencies are not converted and are excluded: ${[...excluded].map(([c, n]) => `${fmtN(n)} in ${c || '(none)'}`).join(', ')}.`);
  if (!sRev.points.some(p => p.value !== 0)) { d.status = 'empty'; d.message = `No billing documents in ${ctx.currency} for company code ${ctx.companyCode} between ${w.start} and ${w.end}.`; }
  return d;
}

export interface OverdueLine { ebeln: string; ebelp: string; etenr: string; eindt: string; openQty: number; openValue: number; matnr: string; werks: string; lifnr: string; daysLate: number }

export async function s4OverdueLines(run: LiveRunner, ctx: PlanningContext, untilDate: string, fromDate?: string, purpose = 'Open purchase order schedule lines'): Promise<{ lines: OverdueLine[]; ref: string; truncated: boolean; excludedCurrencies: string[] } | { error: string; ref: string }> {
  const r = await run.sql(purpose, ['EKET', 'EKPO', 'EKKO'],
    `SELECT E~EBELN, E~EBELP, E~ETENR, E~EINDT, E~MENGE, E~WEMNG, P~NETPR, P~PEINH, P~MATNR, P~WERKS, K~LIFNR, K~WAERS FROM EKET AS E INNER JOIN EKPO AS P ON P~EBELN = E~EBELN AND P~EBELP = E~EBELP INNER JOIN EKKO AS K ON K~EBELN = E~EBELN WHERE K~BUKRS = ${lit(ctx.companyCode)} AND K~BSTYP = 'F' AND P~LOEKZ = '' AND P~ELIKZ = '' AND E~WEMNG < E~MENGE AND E~EINDT <= ${lit(untilDate)}${fromDate ? ` AND E~EINDT >= ${lit(fromDate)}` : ''}`, 50000);
  if (isErr(r)) return r;
  const asOf = Date.UTC(Number(ctx.asOf.slice(0, 4)), Number(ctx.asOf.slice(4, 6)) - 1, Number(ctx.asOf.slice(6, 8)));
  const excluded = new Set<string>();
  const lines: OverdueLine[] = [];
  for (const x of r.rows) {
    if (x.WAERS !== ctx.currency) { excluded.add(x.WAERS); continue; }
    const openQty = sapNum(x.MENGE) - sapNum(x.WEMNG);
    const per = sapNum(x.PEINH) || 1;
    const due = Date.UTC(Number(x.EINDT.slice(0, 4)), Number(x.EINDT.slice(4, 6)) - 1, Number(x.EINDT.slice(6, 8)));
    lines.push({ ebeln: x.EBELN, ebelp: x.EBELP, etenr: x.ETENR, eindt: x.EINDT, openQty, openValue: round2(openQty * sapNum(x.NETPR) / per), matnr: x.MATNR, werks: x.WERKS, lifnr: x.LIFNR, daysLate: Math.round((asOf - due) / 86_400_000) });
  }
  return { lines, ref: r.ref, truncated: r.truncated, excludedCurrencies: [...excluded] };
}

async function supplierNames(run: LiveRunner, ids: string[]): Promise<Map<string, string>> {
  const m = new Map<string, string>();
  if (!ids.length) return m;
  const r = isS4(run.sys)
    ? await run.sql('Supplier names (LFA1)', ['LFA1'], `SELECT LIFNR, NAME1 FROM LFA1 WHERE LIFNR IN ( ${ids.slice(0, 200).map(lit).join(', ')} )`, 200)
    : await run.ecc('Supplier names (LFA1)', 'LFA1', ['LIFNR', 'NAME1'], `LIFNR IN ( ${ids.slice(0, 200).map(lit).join(', ')} )`, 200);
  if (!isErr(r)) r.rows.forEach(x => m.set(x.LIFNR, x.NAME1));
  return m;
}

function overdueTable(lines: OverdueLine[], names: Map<string, string>, ctx: PlanningContext, lineage: string[], truncated: boolean): DataTable {
  const by = new Map<string, { n: number; qty: number; val: number; days: number; maxDays: number; mats: Set<string> }>();
  for (const l of lines) {
    const e = by.get(l.lifnr) || { n: 0, qty: 0, val: 0, days: 0, maxDays: 0, mats: new Set<string>() };
    e.n++; e.qty += l.openQty; e.val += l.openValue; e.days += l.daysLate; e.maxDays = Math.max(e.maxDays, l.daysLate); e.mats.add(l.matnr);
    by.set(l.lifnr, e);
  }
  return {
    id: 'proc_overdue_by_supplier', title: 'Overdue open purchase order schedule lines by supplier', nature: 'ACTUAL', lineage, truncated,
    columns: [{ key: 'supplier', label: 'Supplier' }, { key: 'name', label: 'Name' }, { key: 'lines', label: 'Overdue lines', numeric: true }, { key: 'openValue', label: `Open value (${ctx.currency})`, numeric: true }, { key: 'avgDaysLate', label: 'Avg days late', numeric: true }, { key: 'maxDaysLate', label: 'Max days late', numeric: true }, { key: 'materials', label: 'Materials', numeric: true }],
    rows: [...by].sort((a, b) => b[1].val - a[1].val).map(([s, e]) => ({ supplier: s, name: names.get(s) || '', lines: e.n, openValue: round2(e.val), avgDaysLate: Math.round(e.days / e.n), maxDaysLate: e.maxDays, materials: e.mats.size })),
    note: 'A schedule line is overdue when its delivery date (EKET-EINDT) is before the as-of date and the goods-receipt quantity is below the scheduled quantity; deleted or delivery-completed items are excluded. Open value = open quantity \u00d7 net price \u00f7 price unit.'
  };
}

async function s4Procurement(run: LiveRunner, ctx: PlanningContext): Promise<DomainResult> {
  const d = blank('procurement');
  const w = windowOf(ctx);
  const [spend, overdue] = await Promise.all([
    run.sql('Monthly purchase order value', ['EKKO', 'EKPO'],
      `SELECT SUBSTRING( K~BEDAT, 1, 6 ) AS YM, K~WAERS, SUM( P~NETWR ) AS NETWR, COUNT( * ) AS N FROM EKKO AS K INNER JOIN EKPO AS P ON P~EBELN = K~EBELN WHERE K~BUKRS = ${lit(ctx.companyCode)} AND K~BSTYP = 'F' AND P~LOEKZ = '' AND K~BEDAT BETWEEN ${lit(w.startDate)} AND ${lit(w.endDate)} GROUP BY SUBSTRING( K~BEDAT, 1, 6 ), K~WAERS`, 5000),
    s4OverdueLines(run, ctx, ymd(new Date(Date.UTC(Number(ctx.asOf.slice(0, 4)), Number(ctx.asOf.slice(4, 6)) - 1, Number(ctx.asOf.slice(6, 8)) - 1))), undefined, 'Overdue purchase order schedule lines')
  ]);
  if (isErr(spend)) return fail(d, spend, 'Purchase orders could not be read');
  d.lineage.push(spend.ref);
  const m = new Map<string, number>(); const excluded = new Set<string>();
  for (const x of spend.rows) { if (x.WAERS !== ctx.currency) { excluded.add(x.WAERS); continue; } const p = `${x.YM.slice(0, 4)}-${x.YM.slice(4, 6)}`; m.set(p, (m.get(p) || 0) + sapNum(x.NETWR)); }
  const s = monthlySeries('proc_spend', 'Purchase order value', ctx.currency, ctx, m, [spend.ref]);
  d.series.push(s);
  d.kpis.push(kpi('proc_spend_12', 'PO value, last 12 full months', lastFull12(s), ctx.currency, '\u03a3 EKPO.NETWR of standard POs (EKKO-BSTYP F) by document date, deleted items excluded', [spend.ref]));
  if (isErr(overdue)) d.notes.push(`Overdue schedule lines not available: ${overdue.error}`);
  else {
    d.lineage.push(overdue.ref);
    const names = await supplierNames(run, [...new Set(overdue.lines.map(l => l.lifnr))]);
    const t = overdueTable(overdue.lines, names, ctx, [overdue.ref], overdue.truncated);
    d.tables.push(t);
    const val = overdue.lines.reduce((a, l) => a + l.openValue, 0);
    d.kpis.push(
      kpi('proc_overdue_lines', 'Overdue schedule lines', overdue.lines.length, 'lines', 'COUNT of open schedule lines with EINDT < as-of date', [overdue.ref]),
      kpi('proc_overdue_value', 'Overdue open value', val, ctx.currency, '\u03a3 open qty \u00d7 net price \u00f7 price unit', [overdue.ref]),
      kpi('proc_overdue_suppliers', 'Suppliers with overdue lines', t.rows.length, 'suppliers', 'COUNT DISTINCT supplier', [overdue.ref])
    );
    overdue.excludedCurrencies.forEach(c => excluded.add(c));
  }
  if (excluded.size) d.notes.push(`Purchase orders in other currencies are not converted and are excluded: ${[...excluded].join(', ') || '(none)'}.`);
  if (!s.points.some(p => p.value !== 0) && !d.tables[0]?.rows.length) { d.status = 'empty'; d.message = `No purchase orders in ${ctx.currency} for company code ${ctx.companyCode} between ${w.start} and ${w.end}.`; }
  return d;
}

async function s4Inventory(run: LiveRunner, ctx: PlanningContext): Promise<DomainResult> {
  const d = blank('inventory');
  const [byPlant, topMat] = await Promise.all([
    run.sql('Valuated stock by valuation area', ['MBEW', 'T001K'],
      `SELECT M~BWKEY, SUM( M~SALK3 ) AS VAL, SUM( M~LBKUM ) AS QTY, COUNT( * ) AS N FROM MBEW AS M INNER JOIN T001K AS K ON K~BWKEY = M~BWKEY WHERE K~BUKRS = ${lit(ctx.companyCode)} GROUP BY M~BWKEY`, 500),
    run.sql('Top materials by stock value', ['MBEW', 'T001K', 'MAKT'],
      `SELECT M~MATNR, M~BWKEY, M~LBKUM, M~SALK3, T~MAKTX FROM MBEW AS M INNER JOIN T001K AS K ON K~BWKEY = M~BWKEY LEFT OUTER JOIN MAKT AS T ON T~MATNR = M~MATNR AND T~SPRAS = ${lit(ctx.languageKey || 'E')} WHERE K~BUKRS = ${lit(ctx.companyCode)} AND M~SALK3 > 0 ORDER BY M~SALK3 DESCENDING`, 15)
  ]);
  if (isErr(byPlant)) return fail(d, byPlant, 'Stock values could not be read');
  d.lineage.push(byPlant.ref);
  const total = byPlant.rows.reduce((a, x) => a + sapNum(x.VAL), 0);
  if (!byPlant.rows.length) { d.status = 'empty'; d.message = `No valuated stock records (MBEW) for the valuation areas of company code ${ctx.companyCode}.`; return d; }
  d.kpis.push(kpi('inv_value', 'Valuated stock value (current)', total, ctx.currency, '\u03a3 MBEW.SALK3 over the valuation areas assigned to the company code (T001K)', [byPlant.ref], 'ACTUAL', 'Current value at the time of the query; SAP keeps no historical value in MBEW.'));
  d.tables.push({ id: 'inv_by_area', title: 'Valuated stock by valuation area (current)', nature: 'ACTUAL', lineage: [byPlant.ref],
    columns: [{ key: 'area', label: 'Valuation area' }, { key: 'value', label: `Value (${ctx.currency})`, numeric: true }, { key: 'qty', label: 'Quantity (mixed units)', numeric: true }, { key: 'materials', label: 'Valuation records', numeric: true }],
    rows: byPlant.rows.map(x => ({ area: x.BWKEY, value: round2(sapNum(x.VAL)), qty: round2(sapNum(x.QTY)), materials: sapNum(x.N) })).sort((a, b) => b.value - a.value) });
  if (!isErr(topMat)) {
    d.lineage.push(topMat.ref);
    d.tables.push({ id: 'inv_top_materials', title: 'Top 15 materials by stock value (current)', nature: 'ACTUAL', lineage: [topMat.ref],
      columns: [{ key: 'material', label: 'Material' }, { key: 'text', label: 'Description' }, { key: 'area', label: 'Valuation area' }, { key: 'qty', label: 'Stock qty', numeric: true }, { key: 'value', label: `Value (${ctx.currency})`, numeric: true }],
      rows: topMat.rows.map(x => ({ material: x.MATNR, text: x.MAKTX, area: x.BWKEY, qty: round2(sapNum(x.LBKUM)), value: round2(sapNum(x.SALK3)) })) });
  }
  const w = windowOf(ctx);
  const cons = await run.sql('Monthly consumption quantity (MATDOC.CONSUMPTION_QTY) for company plants', ['MATDOC', 'T001W', 'T001K'],
    `SELECT SUBSTRING( D~BUDAT, 1, 6 ) AS YM, SUM( D~CONSUMPTION_QTY ) AS Q, COUNT( * ) AS N FROM MATDOC AS D INNER JOIN T001W AS W ON W~WERKS = D~WERKS INNER JOIN T001K AS K ON K~BWKEY = W~BWKEY WHERE K~BUKRS = ${lit(ctx.companyCode)} AND D~RECORD_TYPE = 'MDOC' AND D~BUDAT BETWEEN ${lit(w.startDate)} AND ${lit(w.endDate)} GROUP BY SUBSTRING( D~BUDAT, 1, 6 )`, 500);
  if (!isErr(cons)) {
    d.lineage.push(cons.ref);
    const m = new Map<string, number>(cons.rows.map(x => [`${x.YM.slice(0, 4)}-${x.YM.slice(4, 6)}`, sapNum(x.Q)]));
    d.series.push(monthlySeries('inv_consumption', 'Consumption quantity (all materials, mixed units)', 'qty', ctx, m, [cons.ref], 'Mixed units of measure; used for trend and anomaly detection only, never as a value.'));
  } else d.notes.push(`Consumption history not available: ${cons.error}`);
  return d;
}

async function s4Supply(run: LiveRunner, ctx: PlanningContext): Promise<DomainResult> {
  const d = blank('supply');
  const w = windowOf(ctx);
  const plantJoin = `INNER JOIN T001W AS W ON W~WERKS = X~PLANT INNER JOIN T001K AS K ON K~BWKEY = W~BWKEY`;
  const [planned, overdueProd] = await Promise.all([
    run.sql('Planned orders by planned start month', ['PLAF', 'T001W', 'T001K'],
      `SELECT SUBSTRING( X~PSTTR, 1, 6 ) AS YM, COUNT( * ) AS N, SUM( X~GSMNG ) AS Q FROM PLAF AS X INNER JOIN T001W AS W ON W~WERKS = X~PLWRK INNER JOIN T001K AS K ON K~BWKEY = W~BWKEY WHERE K~BUKRS = ${lit(ctx.companyCode)} AND X~PSTTR >= ${lit(w.startDate)} GROUP BY SUBSTRING( X~PSTTR, 1, 6 )`, 1000),
    run.sql('Production orders past scheduled finish and not delivered', ['AFKO', 'AFPO', 'AUFK', 'T001W', 'T001K'],
      `SELECT A~WERKS, COUNT( * ) AS N, SUM( P~PSMNG - P~WEMNG ) AS OPENQ FROM AFKO AS F INNER JOIN AFPO AS P ON P~AUFNR = F~AUFNR INNER JOIN AUFK AS A ON A~AUFNR = F~AUFNR INNER JOIN T001W AS W ON W~WERKS = A~WERKS INNER JOIN T001K AS K ON K~BWKEY = W~BWKEY WHERE K~BUKRS = ${lit(ctx.companyCode)} AND F~GLTRP < ${lit(ctx.asOf)} AND P~ELIKZ = '' AND P~WEMNG < P~PSMNG AND A~LOEKZ = '' GROUP BY A~WERKS`, 500)
  ]);
  void plantJoin;
  if (isErr(planned)) return fail(d, planned, 'Planned orders could not be read');
  d.lineage.push(planned.ref);
  const cnt = new Map<string, number>();
  let pastDue = 0, future = 0;
  const cur = monthKey(ctx.asOf);
  for (const x of planned.rows) {
    const p = `${x.YM.slice(0, 4)}-${x.YM.slice(4, 6)}`;
    cnt.set(p, sapNum(x.N));
    if (p < cur) pastDue += sapNum(x.N); else future += sapNum(x.N);
  }
  const periods = [...cnt.keys()].sort();
  d.series.push({ id: 'supply_planned_orders', label: 'Planned orders by planned start month (MRP output)', unit: 'orders', nature: 'PLAN',
    points: periods.map(p => ({ period: p, value: cnt.get(p) || 0, nature: 'PLAN' })), lineage: [planned.ref], note: 'Planned orders are MRP planning objects in SAP (not executed transactions).' });
  d.kpis.push(
    kpi('supply_planned_past', 'Planned orders with start date already passed', pastDue, 'orders', 'COUNT PLAF where planned start month < as-of month (within the history window); not yet converted', [planned.ref], 'PLAN'),
    kpi('supply_planned_future', 'Planned orders starting from the as-of month', future, 'orders', 'COUNT PLAF where planned start month >= as-of month', [planned.ref], 'PLAN')
  );
  if (!isErr(overdueProd)) {
    d.lineage.push(overdueProd.ref);
    const n = overdueProd.rows.reduce((a, x) => a + sapNum(x.N), 0);
    d.kpis.push(kpi('supply_prod_overdue', 'Production orders past scheduled finish', n, 'orders', 'COUNT orders with AFKO-GLTRP < as-of, not delivery-completed, delivered qty < order qty, not deletion-flagged', [overdueProd.ref]));
    d.tables.push({ id: 'supply_prod_overdue', title: 'Production orders past scheduled finish by plant', nature: 'ACTUAL', lineage: [overdueProd.ref],
      columns: [{ key: 'plant', label: 'Plant' }, { key: 'orders', label: 'Orders', numeric: true }, { key: 'openQty', label: 'Open quantity (mixed units)', numeric: true }],
      rows: overdueProd.rows.map(x => ({ plant: x.WERKS, orders: sapNum(x.N), openQty: round2(sapNum(x.OPENQ)) })).sort((a, b) => b.orders - a.orders) });
  } else d.notes.push(`Production orders not available: ${overdueProd.error}`);
  if (!planned.rows.length && !d.tables.length) { d.status = 'empty'; d.message = `No planned or overdue production orders for the plants of company code ${ctx.companyCode}.`; }
  return d;
}

async function s4Workforce(run: LiveRunner, ctx: PlanningContext): Promise<DomainResult> {
  const d = blank('workforce');
  const w = windowOf(ctx);
  const org = await run.sql('Organizational assignments (PA0001) overlapping the window', ['PA0001'],
    `SELECT PERNR, BEGDA, ENDDA, ORGEH FROM PA0001 WHERE BUKRS = ${lit(ctx.companyCode)} AND ENDDA >= ${lit(w.startDate)} AND BEGDA <= ${lit(ctx.asOf)}`, 50000);
  if (isErr(org)) return fail(d, org, 'Organizational assignments could not be read');
  d.lineage.push(org.ref);
  const pernrs = [...new Set(org.rows.map(r => r.PERNR))];
  if (!pernrs.length) { d.status = 'empty'; d.message = `No employees assigned to company code ${ctx.companyCode} (PA0001) in the window.`; return d; }
  const status: Row[] = [];
  const pay: Row[] = [];
  for (let i = 0; i < pernrs.length; i += 300) {
    const chunk = pernrs.slice(i, i + 300).map(lit).join(', ');
    const [s, p] = await Promise.all([
      run.sql('Employment status (PA0000)', ['PA0000'], `SELECT PERNR, BEGDA, ENDDA, STAT2 FROM PA0000 WHERE PERNR IN ( ${chunk} ) AND ENDDA >= ${lit(w.startDate)} AND BEGDA <= ${lit(ctx.asOf)}`, 50000),
      run.sql('Basic pay (PA0008) valid on the as-of date', ['PA0008'], `SELECT PERNR, ANSAL, WAERS FROM PA0008 WHERE PERNR IN ( ${chunk} ) AND BEGDA <= ${lit(ctx.asOf)} AND ENDDA >= ${lit(ctx.asOf)}`, 50000)
    ]);
    if (isErr(s)) return fail(d, s, 'Employment status could not be read');
    d.lineage.push(s.ref);
    status.push(...s.rows);
    if (!isErr(p)) { pay.push(...p.rows); d.lineage.push(p.ref); } else d.notes.push(`Basic pay not available: ${p.error}`);
  }
  // STAT2 = 3 is SAP's "active" employment status (domain STAT2).
  const activeOn = (day: string) => {
    const inCc = new Set(org.rows.filter(r => r.BEGDA <= day && r.ENDDA >= day).map(r => r.PERNR));
    return new Set(status.filter(r => r.STAT2 === '3' && r.BEGDA <= day && r.ENDDA >= day && inCc.has(r.PERNR)).map(r => r.PERNR));
  };
  const monthEnd = (p: string) => { const n = addMonths(p, 1); return ymd(new Date(Date.UTC(Number(n.slice(0, 4)), Number(n.slice(5, 7)) - 1, 0))); };
  const hc = new Map<string, number>();
  for (const p of w.periods) hc.set(p, activeOn(p === w.end ? ctx.asOf : monthEnd(p)).size);
  const s = monthlySeries('wf_headcount', 'Active headcount (month end)', 'employees', ctx, hc, [...d.lineage]);
  s.measure = 'stock';
  s.points.forEach(pt => { if (pt.partial) delete pt.partial; });
  d.series.push(s);
  const active = activeOn(ctx.asOf);
  d.kpis.push(kpi('wf_headcount', 'Active headcount on the as-of date', active.size, 'employees', 'Distinct PERNR with PA0001 in the company code and PA0000 employment status 3 (active) on the date', [...d.lineage]));
  const salary = new Map<string, { sum: number; n: number }>();
  for (const p of pay.filter(x => active.has(x.PERNR))) { const e = salary.get(p.WAERS) || { sum: 0, n: 0 }; e.sum += sapNum(p.ANSAL); e.n++; salary.set(p.WAERS, e); }
  const local = salary.get(ctx.currency);
  if (local && local.sum > 0) {
    d.kpis.push(
      kpi('wf_salary_total', 'Annual salary run-rate', local.sum, ctx.currency, '\u03a3 PA0008.ANSAL of active employees paid in company currency', [...d.lineage]),
      kpi('wf_salary_avg', 'Average annual salary', local.n ? local.sum / local.n : null, ctx.currency, 'annual salary run-rate \u00f7 employees with basic pay in company currency', [...d.lineage], 'ACTUAL', `${local.n} employee(s) with basic pay in ${ctx.currency}`)
    );
  } else d.notes.push(local ? `Basic pay records (PA0008) exist for ${local.n} active employee(s) in ${ctx.currency}, but the annual salary field (ANSAL) is not maintained, so the salary run-rate is not calculated.` : `No basic pay (PA0008) in ${ctx.currency} for active employees; salary run-rate is not calculated.`);
  const other = [...salary].filter(([c]) => c !== ctx.currency);
  if (other.length) d.notes.push(`Basic pay in other currencies is not converted: ${other.map(([c, e]) => `${e.n} employee(s) in ${c || '(none)'}`).join(', ')}.`);
  const byOrg = new Map<string, number>();
  for (const r of org.rows.filter(x => x.BEGDA <= ctx.asOf && x.ENDDA >= ctx.asOf && active.has(x.PERNR))) byOrg.set(r.ORGEH, (byOrg.get(r.ORGEH) || 0) + 1);
  const orgTexts = new Map<string, string>();
  if (byOrg.size) {
    const t = await run.sql('Org unit names (HRP1000)', ['HRP1000'], `SELECT OBJID, STEXT FROM HRP1000 WHERE OTYPE = 'O' AND OBJID IN ( ${[...byOrg.keys()].slice(0, 300).map(lit).join(', ')} ) AND BEGDA <= ${lit(ctx.asOf)} AND ENDDA >= ${lit(ctx.asOf)}`, 1000);
    if (!isErr(t)) { t.rows.forEach(x => orgTexts.set(x.OBJID, x.STEXT)); d.lineage.push(t.ref); }
  }
  d.tables.push({ id: 'wf_by_org', title: 'Active headcount by organizational unit', nature: 'ACTUAL', lineage: [...d.lineage],
    columns: [{ key: 'orgUnit', label: 'Org unit' }, { key: 'name', label: 'Name' }, { key: 'headcount', label: 'Headcount', numeric: true }],
    rows: [...byOrg].sort((a, b) => b[1] - a[1]).map(([o, n]) => ({ orgUnit: o, name: orgTexts.get(o) || '', headcount: n })) });
  return d;
}

async function s4Consolidation(run: LiveRunner, ctx: PlanningContext): Promise<DomainResult> {
  const d = blank('consolidation');
  const [ic, comps] = await Promise.all([
    run.sql(`Intercompany balances by trading partner (fiscal year ${ctx.fiscalYear})`, ['ACDOCA'],
      `SELECT RBUKRS, RASSC, RKCUR, SUM( KSL ) AS KSL, COUNT( * ) AS N FROM ACDOCA WHERE RLDNR = ${lit(ctx.ledger)} AND GJAHR = ${lit(ctx.fiscalYear)} AND RASSC <> '' GROUP BY RBUKRS, RASSC, RKCUR`, 20000),
    run.sql('Company code to company (T001-RCOMP)', ['T001'], 'SELECT BUKRS, RCOMP FROM T001', 5000)
  ]);
  if (isErr(ic)) return fail(d, ic, 'Intercompany balances could not be read');
  if (isErr(comps)) return fail(d, comps, 'Company assignments could not be read');
  d.lineage.push(ic.ref, comps.ref);
  if (!ic.rows.length) { d.status = 'empty'; d.message = `No postings with a trading partner in ledger ${ctx.ledger}, fiscal year ${ctx.fiscalYear}.`; return d; }
  const compOf = new Map(comps.rows.map(r => [r.BUKRS, r.RCOMP]));
  const myComp = compOf.get(ctx.companyCode) || '';
  const pair = new Map<string, { a: number; b: number; cur: string }>();
  for (const r of ic.rows) {
    const from = compOf.get(r.RBUKRS) || '';
    const to = r.RASSC;
    if (!from || from === to) continue;
    const [x, y] = [from, to].sort();
    const key = `${x}|${y}|${r.RKCUR}`;
    const e = pair.get(key) || { a: 0, b: 0, cur: r.RKCUR };
    if (from === x) e.a += sapNum(r.KSL); else e.b += sapNum(r.KSL);
    pair.set(key, e);
  }
  const rows = [...pair].map(([k, e]) => { const [x, y] = k.split('|'); return { companyA: x, companyB: y, currency: e.cur, aWithB: round2(e.a), bWithA: round2(e.b), difference: round2(e.a + e.b) }; })
    .sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference));
  const mine = rows.filter(r => r.companyA === myComp || r.companyB === myComp);
  d.tables.push({ id: 'cons_ic_pairs', title: `Intercompany reconciliation by company pair (group currency), FY ${ctx.fiscalYear}`, nature: 'ACTUAL', lineage: [ic.ref, comps.ref],
    columns: [{ key: 'companyA', label: 'Company A' }, { key: 'companyB', label: 'Company B' }, { key: 'currency', label: 'Group currency' }, { key: 'aWithB', label: 'A with partner B', numeric: true }, { key: 'bWithA', label: 'B with partner A', numeric: true }, { key: 'difference', label: 'Elimination difference', numeric: true }],
    rows, note: 'Postings of each company with the other as trading partner (ACDOCA-RASSC), in group currency (KSL). For a full elimination the two sides net to zero; the difference is what would remain. This is a reconciliation preview, not a legal consolidation.' });
  d.kpis.push(
    kpi('cons_pairs', 'Intercompany company pairs', rows.length, 'pairs', 'Distinct company pairs with trading-partner postings', [ic.ref]),
    kpi('cons_unreconciled', 'Pairs with a difference', rows.filter(r => Math.abs(r.difference) >= 0.01).length, 'pairs', '|A with B + B with A| \u2265 0.01', [ic.ref]),
    kpi('cons_my_pairs', `Pairs involving company ${myComp || ctx.companyCode}`, mine.length, 'pairs', 'Pairs where the selected company code\u2019s company is A or B', [ic.ref, comps.ref])
  );
  return d;
}

// ---------- ECC extractors ----------
async function eccFinance(run: LiveRunner, ctx: PlanningContext): Promise<DomainResult> {
  const d = blank('finance');
  const w = windowOf(ctx);
  const fyv = await run.ecc('Fiscal year variant (T009)', 'T009', ['PERIV', 'XKALE', 'ANZBP'], `PERIV = ${lit(ctx.fiscalYearVariant)}`, 1);
  if (isErr(fyv)) return fail(d, fyv, 'Fiscal year variant could not be read');
  d.lineage.push(fyv.ref);
  if (fyv.rows[0]?.XKALE !== 'X') {
    d.status = 'unsupported';
    d.message = `Fiscal year variant ${ctx.fiscalYearVariant} is not calendar-based, so FAGLFLEXT periods cannot be mapped to calendar months without the period definitions; ECC P&L is limited to calendar-year variants in this module.`;
    return d;
  }
  const accts = await run.ecc('P&L accounts of the chart of accounts (SKA1, XBILK blank)', 'SKA1', ['SAKNR'], `KTOPL = ${lit(ctx.chartOfAccounts)} AND XBILK = ' '`, 200000);
  if (isErr(accts)) return fail(d, accts, 'Chart of accounts could not be read');
  d.lineage.push(accts.ref);
  const pl = new Set(accts.rows.map(r => r.SAKNR));
  const years = [...new Set(w.periods.map(p => p.slice(0, 4)))];
  const fields = ['RYEAR', 'RACCT', 'DRCRK', ...Array.from({ length: 12 }, (_, i) => `HSL${String(i + 1).padStart(2, '0')}`)];
  const t = await run.ecc('G/L totals (FAGLFLEXT) of the leading ledger', 'FAGLFLEXT', fields, `RLDNR = ${lit(ctx.ledger)} AND RBUKRS = ${lit(ctx.companyCode)} AND RYEAR IN ( ${years.map(lit).join(', ')} )`, 400000);
  if (isErr(t)) return fail(d, t, 'G/L totals could not be read');
  d.lineage.push(t.ref);
  const inc = new Map<string, number>(), exp = new Map<string, number>(), net = new Map<string, number>();
  for (const r of t.rows.filter(x => pl.has(x.RACCT))) {
    for (let i = 1; i <= 12; i++) {
      const p = `${r.RYEAR}-${String(i).padStart(2, '0')}`;
      if (p < w.start || p > w.end) continue;
      const v = sapNum(r[`HSL${String(i).padStart(2, '0')}`]);
      if (r.DRCRK === 'H') inc.set(p, (inc.get(p) || 0) - v); else exp.set(p, (exp.get(p) || 0) + v);
      net.set(p, (net.get(p) || 0) - v);
    }
  }
  if (![...inc.values(), ...exp.values()].some(v => v !== 0)) { d.status = 'empty'; d.message = `No P&L balances in FAGLFLEXT (ledger ${ctx.ledger}) for company code ${ctx.companyCode} between ${w.start} and ${w.end}.`; return d; }
  const sI = monthlySeries('fin_income', 'P&L income (credits)', ctx.currency, ctx, inc, [t.ref, accts.ref]);
  const sE = monthlySeries('fin_expense', 'P&L expense (debits)', ctx.currency, ctx, exp, [t.ref, accts.ref]);
  const sN = monthlySeries('fin_net', 'Net result (income \u2212 expense)', ctx.currency, ctx, net, [t.ref, accts.ref]);
  d.series.push(sI, sE, sN);
  d.kpis.push(
    kpi('fin_income_12', 'Income, last 12 full months', lastFull12(sI), ctx.currency, '\u2212\u03a3 FAGLFLEXT HSLnn with DRCRK = H on P&L accounts (SKA1-XBILK blank)', [t.ref, accts.ref]),
    kpi('fin_expense_12', 'Expense, last 12 full months', lastFull12(sE), ctx.currency, '\u03a3 FAGLFLEXT HSLnn with DRCRK = S on P&L accounts', [t.ref, accts.ref]),
    kpi('fin_net_12', 'Net result, last 12 full months', lastFull12(sN), ctx.currency, 'income \u2212 expense', [t.ref, accts.ref])
  );
  d.notes.push('ECC new G/L totals table FAGLFLEXT; special periods 13\u201316 are not mapped to calendar months.');
  return d;
}

async function eccSales(run: LiveRunner, ctx: PlanningContext): Promise<DomainResult> {
  const d = blank('sales');
  const w = windowOf(ctx);
  const r = await run.ecc('Billing documents (VBRK)', 'VBRK', ['FKDAT', 'NETWR', 'WAERK', 'VBTYP', 'KUNAG'], `BUKRS = ${lit(ctx.companyCode)} AND FKSTO = ' ' AND FKDAT BETWEEN ${lit(w.startDate)} AND ${lit(w.endDate)}`, 300000);
  if (isErr(r)) return fail(d, r, 'Billing documents could not be read');
  d.lineage.push(r.ref);
  const rev = new Map<string, number>(); const excluded = new Map<string, number>();
  for (const x of r.rows) {
    const s = BILLING_SIGN[x.VBTYP]; if (s === undefined) continue;
    if (x.WAERK !== ctx.currency) { excluded.set(x.WAERK, (excluded.get(x.WAERK) || 0) + 1); continue; }
    const p = monthKey(x.FKDAT); rev.set(p, (rev.get(p) || 0) + s * sapNum(x.NETWR));
  }
  const sRev = monthlySeries('sales_revenue', 'Billed revenue (net)', ctx.currency, ctx, rev, [r.ref]);
  d.series.push(sRev);
  d.kpis.push(kpi('sales_rev_12', 'Billed revenue, last 12 full months', lastFull12(sRev), ctx.currency, 'Invoices + debit memos \u2212 credit memos (VBRK.NETWR), cancelled documents excluded', [r.ref]));
  if (r.truncated) d.notes.push('The billing read reached its row cap; totals cover the rows returned only.');
  if (excluded.size) d.notes.push(`Documents in other currencies are not converted and are excluded: ${[...excluded].map(([c, n]) => `${n} in ${c}`).join(', ')}.`);
  if (!sRev.points.some(p => p.value !== 0)) { d.status = 'empty'; d.message = `No billing documents in ${ctx.currency} for company code ${ctx.companyCode} between ${w.start} and ${w.end}.`; }
  return d;
}

async function eccProcurement(run: LiveRunner, ctx: PlanningContext): Promise<DomainResult> {
  const d = blank('procurement');
  const w = windowOf(ctx);
  const h = await run.ecc('Purchase order headers (EKKO)', 'EKKO', ['EBELN', 'BEDAT', 'WAERS', 'LIFNR'], `BUKRS = ${lit(ctx.companyCode)} AND BSTYP = 'F' AND BEDAT BETWEEN ${lit(w.startDate)} AND ${lit(w.endDate)}`, 200000);
  if (isErr(h)) return fail(d, h, 'Purchase orders could not be read');
  d.lineage.push(h.ref);
  const heads = new Map(h.rows.filter(x => x.WAERS === ctx.currency).map(x => [x.EBELN, x]));
  const m = new Map<string, number>();
  const ids = [...heads.keys()];
  let truncated = h.truncated;
  for (let i = 0; i < ids.length; i += 100) {
    const it = await run.ecc('Purchase order items (EKPO)', 'EKPO', ['EBELN', 'NETWR'], `EBELN IN ( ${ids.slice(i, i + 100).map(lit).join(', ')} ) AND LOEKZ = ' '`, 100000);
    if (isErr(it)) return fail(d, it, 'Purchase order items could not be read');
    if (i === 0) d.lineage.push(it.ref);
    truncated = truncated || it.truncated;
    for (const x of it.rows) { const p = monthKey(heads.get(x.EBELN)!.BEDAT); m.set(p, (m.get(p) || 0) + sapNum(x.NETWR)); }
  }
  const s = monthlySeries('proc_spend', 'Purchase order value', ctx.currency, ctx, m, [...d.lineage]);
  d.series.push(s);
  d.kpis.push(kpi('proc_spend_12', 'PO value, last 12 full months', lastFull12(s), ctx.currency, '\u03a3 EKPO.NETWR of standard POs by document date, deleted items excluded', [...d.lineage]));
  if (truncated) d.notes.push('A purchase order read reached its row cap; totals cover the rows returned only.');
  if (!ids.length) { d.status = 'empty'; d.message = `No purchase orders in ${ctx.currency} for company code ${ctx.companyCode} between ${w.start} and ${w.end}.`; }
  return d;
}

async function eccWorkforce(run: LiveRunner, ctx: PlanningContext): Promise<DomainResult> {
  const d = blank('workforce');
  const org = await run.ecc('Organizational assignments (PA0001) on the as-of date', 'PA0001', ['PERNR'], `BUKRS = ${lit(ctx.companyCode)} AND BEGDA <= ${lit(ctx.asOf)} AND ENDDA >= ${lit(ctx.asOf)}`, 200000);
  if (isErr(org)) return fail(d, org, 'Organizational assignments could not be read');
  d.lineage.push(org.ref);
  const inCc = new Set(org.rows.map(r => r.PERNR));
  if (!inCc.size) { d.status = 'empty'; d.message = `No employees assigned to company code ${ctx.companyCode} on ${ctx.asOf} (PA0001).`; return d; }
  const st = await run.ecc('Active employment status (PA0000, STAT2 = 3)', 'PA0000', ['PERNR'], `STAT2 = '3' AND BEGDA <= ${lit(ctx.asOf)} AND ENDDA >= ${lit(ctx.asOf)}`, 400000);
  if (isErr(st)) return fail(d, st, 'Employment status could not be read');
  d.lineage.push(st.ref);
  const active = new Set(st.rows.map(r => r.PERNR).filter(p => inCc.has(p)));
  d.kpis.push(kpi('wf_headcount', 'Active headcount on the as-of date', active.size, 'employees', 'Distinct PERNR with PA0001 in the company code and PA0000 status 3 (active)', [...d.lineage]));
  const pay = await run.ecc('Basic pay (PA0008) valid on the as-of date', 'PA0008', ['PERNR', 'ANSAL', 'WAERS'], `BEGDA <= ${lit(ctx.asOf)} AND ENDDA >= ${lit(ctx.asOf)}`, 400000);
  if (!isErr(pay)) {
    d.lineage.push(pay.ref);
    const local = pay.rows.filter(p => active.has(p.PERNR) && p.WAERS === ctx.currency);
    const sum = local.reduce((a, p) => a + sapNum(p.ANSAL), 0);
    if (sum > 0) {
      d.kpis.push(kpi('wf_salary_total', 'Annual salary run-rate', sum, ctx.currency, '\u03a3 PA0008.ANSAL of active employees paid in company currency', [...d.lineage]),
        kpi('wf_salary_avg', 'Average annual salary', sum / local.length, ctx.currency, 'run-rate \u00f7 employees with basic pay', [...d.lineage]));
    } else d.notes.push(local.length ? `Basic pay records exist for ${local.length} active employee(s), but the annual salary field (ANSAL) is not maintained; salary run-rate is not calculated.` : `No basic pay in ${ctx.currency} for active employees; salary run-rate is not calculated.`);
  } else d.notes.push(`Basic pay not available: ${pay.error}`);
  d.notes.push('ECC: headcount is reported for the as-of date only (no monthly history in this module).');
  return d;
}

async function eccInventory(run: LiveRunner, ctx: PlanningContext): Promise<DomainResult> {
  const d = blank('inventory');
  const k = await run.ecc('Valuation areas of the company code (T001K)', 'T001K', ['BWKEY'], `BUKRS = ${lit(ctx.companyCode)}`, 2000);
  if (isErr(k)) return fail(d, k, 'Valuation areas could not be read');
  d.lineage.push(k.ref);
  const keys = k.rows.map(r => r.BWKEY);
  if (!keys.length) { d.status = 'empty'; d.message = `No valuation areas are assigned to company code ${ctx.companyCode}.`; return d; }
  const m = await run.ecc('Valuated stock (MBEW)', 'MBEW', ['BWKEY', 'SALK3', 'LBKUM'], `BWKEY IN ( ${keys.slice(0, 100).map(lit).join(', ')} )`, 400000);
  if (isErr(m)) return fail(d, m, 'Stock values could not be read');
  d.lineage.push(m.ref);
  const by = new Map<string, { v: number; q: number; n: number }>();
  for (const r of m.rows) { const e = by.get(r.BWKEY) || { v: 0, q: 0, n: 0 }; e.v += sapNum(r.SALK3); e.q += sapNum(r.LBKUM); e.n++; by.set(r.BWKEY, e); }
  const total = [...by.values()].reduce((a, e) => a + e.v, 0);
  d.kpis.push(kpi('inv_value', 'Valuated stock value (current)', total, ctx.currency, '\u03a3 MBEW.SALK3 over the valuation areas of the company code', [...d.lineage]));
  d.tables.push({ id: 'inv_by_area', title: 'Valuated stock by valuation area (current)', nature: 'ACTUAL', lineage: [...d.lineage], truncated: m.truncated,
    columns: [{ key: 'area', label: 'Valuation area' }, { key: 'value', label: `Value (${ctx.currency})`, numeric: true }, { key: 'qty', label: 'Quantity (mixed units)', numeric: true }, { key: 'materials', label: 'Valuation records', numeric: true }],
    rows: [...by].map(([a, e]) => ({ area: a, value: round2(e.v), qty: round2(e.q), materials: e.n })).sort((a, b) => b.value - a.value) });
  return d;
}

const unsupported = (domain: DomainId, sys: SapSystem): DomainResult => ({ ...blank(domain), status: 'unsupported', message: `${DOMAIN_LABELS[domain]} is implemented for S/4HANA systems; ${sys.id} is an ECC system.` });

export async function extractDomains(run: LiveRunner, ctx: PlanningContext, log: Log): Promise<Partial<Record<DomainId, DomainResult>>> {
  const s4 = isS4(run.sys);
  const jobs: [DomainId, () => Promise<DomainResult>][] = s4
    ? [['finance', () => s4Finance(run, ctx)], ['budget', () => s4Budget(run, ctx)], ['sales', () => s4Sales(run, ctx)], ['procurement', () => s4Procurement(run, ctx)],
      ['inventory', () => s4Inventory(run, ctx)], ['supply', () => s4Supply(run, ctx)], ['workforce', () => s4Workforce(run, ctx)], ['consolidation', () => s4Consolidation(run, ctx)]]
    : [['finance', () => eccFinance(run, ctx)], ['sales', () => eccSales(run, ctx)], ['procurement', () => eccProcurement(run, ctx)], ['inventory', () => eccInventory(run, ctx)],
      ['workforce', () => eccWorkforce(run, ctx)], ['budget', async () => unsupported('budget', run.sys)], ['supply', async () => unsupported('supply', run.sys)], ['consolidation', async () => unsupported('consolidation', run.sys)]];
  const out: Partial<Record<DomainId, DomainResult>> = {};
  // S/4 reads run two at a time to keep the load on the ADT endpoint moderate; ECC RFC reads are sequential by nature.
  const queue = [...jobs];
  const worker = async () => {
    while (queue.length) {
      const [id, fn] = queue.shift()!;
      log(DOMAIN_AGENTS[id], `Reading live ${DOMAIN_LABELS[id]} data from ${run.sys.id}...`);
      try { out[id] = await fn(); }
      catch (e: any) { out[id] = { ...blank(id), status: 'error', message: String(e?.message || e) }; }
      const r = out[id]!;
      log(DOMAIN_AGENTS[id], r.status === 'ok' ? `${r.kpis.length} KPI(s), ${r.series.length} series, ${r.tables.length} table(s) from ${r.lineage.length} live read(s).` : `${r.status.toUpperCase()}: ${r.message}`);
    }
  };
  await Promise.all(s4 ? [worker(), worker()] : [worker()]);
  return out;
}

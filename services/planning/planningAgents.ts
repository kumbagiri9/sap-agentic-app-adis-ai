// Enterprise Planning & Intelligence: departmental agents and the orchestrator that makes them collaborate.
// Agents are deterministic rules over live actuals and statistical forecasts; every finding states its rule and evidence.
import { LiveRunner, sapNum, round2, lit, monthKey, addMonths, getPlanningPolicy, type Row } from './planningCore';
import { detectAnomalies, invNorm } from './planningForecast';
import { DOMAIN_AGENTS, s4OverdueLines } from './planningDataService';
import type { ActionDraft, AgentFinding, DomainId, DomainResult, Evidence, ForecastResult, PlanningContext, PlanningPolicy, Series, Severity } from './planningTypes';

type Log = (agent: string, message: string) => void;
export const ORCHESTRATOR = 'Planning Orchestrator Agent';
const fmt = (n: number, d = 2) => n.toLocaleString('en-US', { maximumFractionDigits: d });
let seq = 0;
const fid = () => `F${++seq}`;
const isErr = (r: any): r is { error: string; ref: string } => 'error' in r;

function find(domains: Partial<Record<DomainId, DomainResult>>, id: string): Series | undefined {
  for (const d of Object.values(domains)) { const s = d?.series.find(x => x.id === id); if (s) return s; }
  return undefined;
}

function anomalyFindings(domain: DomainId, s: Series | undefined, policy: PlanningPolicy, unitLabel: string): AgentFinding[] {
  if (!s) return [];
  const list = detectAnomalies(s, policy.anomalyZ);
  if (!list.length) return [];
  const worst = [...list].sort((a, b) => Math.abs(b.robustZ) - Math.abs(a.robustZ))[0];
  return [{
    id: fid(), agent: DOMAIN_AGENTS[domain], department: domain, type: 'anomaly', severity: Math.abs(worst.robustZ) >= policy.anomalyZ * 2 ? 'high' : 'medium',
    title: `${s.label}: ${list.length} unusual month(s) (${list.map(a => a.period).join(', ')})`,
    explanation: `Against a median of ${fmt(worst.median)} ${unitLabel} per month over the window, ${list.length} month(s) deviate strongly; the largest is ${worst.period} at ${fmt(worst.value)} ${unitLabel} (robust z-score ${worst.robustZ}). Review the postings of those months for one-off items, reversals, timing shifts or missing accruals before using them as a planning base.`,
    rule: `|0.6745 \u00d7 (x \u2212 median) / MAD| \u2265 ${policy.anomalyZ} (policy anomalyZ); high severity at twice the threshold.`,
    evidence: [
      { label: 'Median of full months', value: `${fmt(worst.median)} ${unitLabel}`, nature: 'ACTUAL', lineage: s.lineage },
      ...list.slice(0, 8).map(a => ({ label: `${a.period} (z ${a.robustZ})`, value: `${fmt(a.value)} ${unitLabel}`, nature: 'ACTUAL' as const, lineage: s.lineage }))
    ],
    collaborators: domain === 'finance' ? [] : [DOMAIN_AGENTS.finance]
  }];
}

function trendFinding(domain: DomainId, f: ForecastResult | undefined, s: Series | undefined, unit: string, positiveIsGood: boolean): AgentFinding | null {
  if (!f || f.status !== 'ok' || !s || f.horizonTotal === null) return null;
  const full = s.points.filter(p => !p.partial);
  const h = f.points.length;
  const trailing = full.slice(-h).reduce((a, p) => a + p.value, 0);
  if (!trailing) return null;
  const change = (f.horizonTotal - trailing) / Math.abs(trailing) * 100;
  const adverse = positiveIsGood ? change < 0 : change > 0;
  const smape = f.scores.find(x => x.method === f.method)?.smape;
  const reliable = f.reliability !== 'low';
  return {
    id: fid(), agent: DOMAIN_AGENTS[domain], department: domain, type: adverse ? 'risk' : 'insight',
    severity: !adverse ? 'info' : !reliable ? 'low' : Math.abs(change) >= 20 ? 'high' : 'medium',
    title: `${s.label}: next ${h} month(s) forecast ${change >= 0 ? 'up' : 'down'} ${fmt(Math.abs(change), 1)}% vs the last ${h} month(s)${reliable ? '' : ' (low forecast reliability)'}`,
    explanation: `Forecast (${f.method}) for the next ${h} month(s) totals ${fmt(f.horizonTotal)} ${unit}, compared with ${fmt(trailing)} ${unit} actual in the last ${h} full month(s). ${adverse ? 'This is an adverse trend that should be reflected in the plan.' : 'No adverse trend.'}${reliable ? '' : ` The hold-out error of the best method was ${smape}% (low reliability): the history is too volatile for a dependable projection, so treat this as a signal to investigate, not as a planning figure.`}`,
    rule: 'Change % = (forecast horizon total \u2212 trailing actual of equal length) \u00f7 |trailing actual|; adverse when the direction is unfavourable; high severity at \u2265 20% only when forecast reliability is not low.',
    evidence: [
      { label: `Forecast total, next ${h} month(s)`, value: `${fmt(f.horizonTotal)} ${unit}`, nature: 'FORECAST', lineage: f.lineage },
      { label: `Actual, last ${h} full month(s)`, value: `${fmt(trailing)} ${unit}`, nature: 'ACTUAL', lineage: s.lineage },
      { label: 'Method / hold-out sMAPE / reliability', value: `${f.method} / ${smape ?? '\u2014'}% / ${f.reliability}`, nature: 'FORECAST' }
    ],
    collaborators: []
  };
}

// ---------- inventory: safety stock (S/4) ----------
async function safetyStockAnalysis(run: LiveRunner, ctx: PlanningContext, policy: PlanningPolicy, log: Log): Promise<AgentFinding[]> {
  const agent = DOMAIN_AGENTS.inventory;
  const end = monthKey(ctx.asOf);
  const lastFull = addMonths(end, -1);
  const start = addMonths(lastFull, -11);
  const from = `${start.replace('-', '')}01`;
  const to = `${addMonths(lastFull, 1).replace('-', '')}01`;
  let plant = ctx.plant;
  if (!plant) {
    const p = await run.sql('Plant with the most consumption postings (safety stock scope)', ['MATDOC', 'T001W', 'T001K'],
      `SELECT D~WERKS, COUNT( * ) AS N FROM MATDOC AS D INNER JOIN T001W AS W ON W~WERKS = D~WERKS INNER JOIN T001K AS K ON K~BWKEY = W~BWKEY WHERE K~BUKRS = ${lit(ctx.companyCode)} AND D~RECORD_TYPE = 'MDOC' AND D~CONSUMPTION_QTY <> 0 AND D~BUDAT >= ${lit(from)} AND D~BUDAT < ${lit(to)} GROUP BY D~WERKS ORDER BY N DESCENDING`, 1);
    if (isErr(p)) { log(agent, `Safety stock analysis skipped: ${p.error}`); return []; }
    plant = p.rows[0]?.WERKS || '';
    if (!plant) { log(agent, `No consumption postings in ${start}\u2013${lastFull} for the plants of ${ctx.companyCode}; safety stock analysis skipped.`); return []; }
  }
  log(agent, `Analysing demand variability and lead times in plant ${plant} (${start} \u2013 ${lastFull}, service level ${Math.round(ctx.serviceLevel * 100)}%).`);
  const c = await run.sql(`Monthly consumption per material, plant ${plant}`, ['MATDOC'],
    `SELECT MATBF, SUBSTRING( BUDAT, 1, 6 ) AS YM, SUM( CONSUMPTION_QTY ) AS Q FROM MATDOC WHERE WERKS = ${lit(plant)} AND RECORD_TYPE = 'MDOC' AND CONSUMPTION_QTY <> 0 AND BUDAT >= ${lit(from)} AND BUDAT < ${lit(to)} GROUP BY MATBF, SUBSTRING( BUDAT, 1, 6 )`, 50000);
  if (isErr(c)) { log(agent, `Consumption could not be read: ${c.error}`); return []; }
  const byMat = new Map<string, Map<string, number>>();
  for (const r of c.rows) { const m = byMat.get(r.MATBF) || new Map<string, number>(); m.set(`${r.YM.slice(0, 4)}-${r.YM.slice(4, 6)}`, Math.abs(sapNum(r.Q))); byMat.set(r.MATBF, m); }
  const months = Array.from({ length: 12 }, (_, i) => addMonths(start, i));
  const candidates = [...byMat].map(([m, mm]) => ({ m, v: months.map(p => mm.get(p) || 0) })).filter(x => x.v.filter(v => v > 0).length >= policy.minHistoryPoints)
    .sort((a, b) => b.v.filter(v => v > 0).length - a.v.filter(v => v > 0).length).slice(0, 60);
  if (!candidates.length) { log(agent, `No material in plant ${plant} has consumption in at least ${policy.minHistoryPoints} of the last 12 months.`); return []; }
  const marc = await run.sql(`MRP data (MARC) for ${candidates.length} materials in plant ${plant}`, ['MARC', 'MARA'],
    `SELECT C~MATNR, C~EISBE, C~PLIFZ, C~WEBAZ, C~DISMM, A~MEINS FROM MARC AS C INNER JOIN MARA AS A ON A~MATNR = C~MATNR WHERE C~WERKS = ${lit(plant)} AND C~MATNR IN ( ${candidates.map(x => lit(x.m)).join(', ')} )`, 100);
  if (isErr(marc)) { log(agent, `MRP data could not be read: ${marc.error}`); return []; }
  const z = invNorm(ctx.serviceLevel);
  const out: AgentFinding[] = [];
  for (const r of marc.rows) {
    if (!r.DISMM || r.DISMM === 'ND') continue;
    const lt = sapNum(r.PLIFZ) + sapNum(r.WEBAZ);
    if (lt <= 0) continue;
    const v = candidates.find(x => x.m === r.MATNR)!.v;
    const mean = v.reduce((a, b) => a + b, 0) / v.length;
    const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (v.length - 1));
    const rec = Math.ceil(z * sd * Math.sqrt(lt / 30.4375));
    const cur = sapNum(r.EISBE);
    const deltaPct = cur ? (rec - cur) / cur * 100 : null;
    if (rec <= 0 || (deltaPct !== null && Math.abs(deltaPct) < policy.safetyStockMinDeltaPct) || rec === cur) continue;
    const checks = [
      { rule: 'Recommended safety stock is a non-negative whole number', ok: rec >= 0 && Number.isInteger(rec), detail: `${rec} ${r.MEINS}` },
      { rule: `Change within policy limit (\u2264 ${policy.maxSafetyStockChangePct}% when a safety stock exists)`, ok: deltaPct === null || Math.abs(deltaPct) <= policy.maxSafetyStockChangePct, detail: deltaPct === null ? 'no current safety stock' : `${fmt(deltaPct, 1)}%` },
      { rule: `At least ${policy.minHistoryPoints} months with consumption`, ok: v.filter(x => x > 0).length >= policy.minHistoryPoints, detail: `${v.filter(x => x > 0).length} months` },
      { rule: 'Material is MRP-planned with a lead time', ok: true, detail: `MRP type ${r.DISMM}, lead time ${lt} day(s)` }
    ];
    const draft: ActionDraft = {
      targetId: 'PRODUCT_SUPPLY_PLANNING', service: 'API_PRODUCT_SRV', entitySet: 'A_ProductSupplyPlanning', label: 'Product supply planning (MRP)',
      keys: { Product: r.MATNR, Plant: plant }, changes: { SafetyStockQuantity: String(rec) },
      rationale: `Safety stock for ${Math.round(ctx.serviceLevel * 100)}% service level from 12 months of live consumption and the material's lead time.`
    };
    out.push({
      id: fid(), agent: DOMAIN_AGENTS.inventory, department: 'inventory', type: 'recommendation', severity: deltaPct === null || Math.abs(deltaPct) >= 50 ? 'medium' : 'low',
      title: `Set safety stock of ${r.MATNR} in plant ${plant} to ${fmt(rec, 0)} ${r.MEINS} (currently ${fmt(cur, 3)})`,
      explanation: `Monthly consumption averaged ${fmt(mean)} ${r.MEINS} with a standard deviation of ${fmt(sd)} over ${start}\u2013${lastFull}. With a replenishment lead time of ${lt} day(s) (planned delivery ${sapNum(r.PLIFZ)} + GR processing ${sapNum(r.WEBAZ)}) and a ${Math.round(ctx.serviceLevel * 100)}% service level (z = ${fmt(z, 3)}), the statistical safety stock is ${fmt(rec, 0)} ${r.MEINS}.`,
      rule: 'SS = \u2308 z(service level) \u00d7 \u03c3(monthly consumption) \u00d7 \u221a(lead time days \u00f7 30.4375) \u2309; proposed when it differs from MARC-EISBE by \u2265 policy safetyStockMinDeltaPct.',
      evidence: [
        { label: 'Mean monthly consumption', value: `${fmt(mean)} ${r.MEINS}`, nature: 'ACTUAL', lineage: [c.ref] },
        { label: '\u03c3 monthly consumption', value: `${fmt(sd)} ${r.MEINS}`, nature: 'ACTUAL', lineage: [c.ref] },
        { label: 'Lead time (MARC-PLIFZ + WEBAZ)', value: `${lt} day(s)`, nature: 'ACTUAL', lineage: [marc.ref] },
        { label: 'Current safety stock (MARC-EISBE)', value: `${fmt(cur, 3)} ${r.MEINS}`, nature: 'ACTUAL', lineage: [marc.ref] },
        { label: 'Recommended safety stock', value: `${fmt(rec, 0)} ${r.MEINS}`, nature: 'FORECAST' }
      ],
      collaborators: [DOMAIN_AGENTS.supply, DOMAIN_AGENTS.procurement],
      action: draft,
      validation: { ok: checks.every(x => x.ok), checks }
    });
  }
  out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'medium' ? -1 : 1));
  log(agent, `${out.length} safety stock recommendation(s) in plant ${plant} from ${marc.rows.length} MRP-planned candidate(s).`);
  return out.slice(0, 15);
}

async function excessStock(run: LiveRunner, ctx: PlanningContext, policy: PlanningPolicy, log: Log): Promise<AgentFinding[]> {
  const agent = DOMAIN_AGENTS.inventory;
  const lastFull = addMonths(monthKey(ctx.asOf), -1);
  const start = addMonths(lastFull, -11);
  const [stock, cons] = await Promise.all([
    run.sql('Stock value per material and valuation area (largest 200)', ['MBEW', 'T001K'],
      `SELECT M~MATNR, M~BWKEY, M~LBKUM, M~SALK3 FROM MBEW AS M INNER JOIN T001K AS K ON K~BWKEY = M~BWKEY WHERE K~BUKRS = ${lit(ctx.companyCode)} AND M~SALK3 > 0 ORDER BY M~SALK3 DESCENDING`, 200),
    run.sql('12-month consumption per material and plant', ['MATDOC', 'T001W', 'T001K'],
      `SELECT D~MATBF, W~BWKEY, SUM( D~CONSUMPTION_QTY ) AS Q FROM MATDOC AS D INNER JOIN T001W AS W ON W~WERKS = D~WERKS INNER JOIN T001K AS K ON K~BWKEY = W~BWKEY WHERE K~BUKRS = ${lit(ctx.companyCode)} AND D~RECORD_TYPE = 'MDOC' AND D~CONSUMPTION_QTY <> 0 AND D~BUDAT >= ${lit(`${start.replace('-', '')}01`)} AND D~BUDAT < ${lit(`${addMonths(lastFull, 1).replace('-', '')}01`)} GROUP BY D~MATBF, W~BWKEY`, 50000)
  ]);
  if (isErr(stock) || isErr(cons)) { log(agent, `Excess stock check skipped: ${isErr(stock) ? stock.error : (cons as any).error}`); return []; }
  const q = new Map(cons.rows.map(r => [`${r.MATBF}|${r.BWKEY}`, Math.abs(sapNum(r.Q))]));
  const rows = stock.rows.map(r => {
    const yearQty = q.get(`${r.MATNR}|${r.BWKEY}`) || 0;
    const qty = sapNum(r.LBKUM);
    const days = yearQty > 0 ? qty / (yearQty / 365) : Infinity;
    return { m: r.MATNR, area: r.BWKEY, qty, value: sapNum(r.SALK3), yearQty, days };
  }).filter(x => x.days > policy.excessStockDays);
  if (!rows.length) return [];
  const value = rows.reduce((a, x) => a + x.value, 0);
  const noMove = rows.filter(x => x.yearQty === 0);
  log(agent, `${rows.length} of the 200 highest-value stock records exceed ${policy.excessStockDays} days of supply.`);
  return [{
    id: fid(), agent, department: 'inventory', type: 'risk', severity: 'medium',
    title: `${rows.length} high-value stock records exceed ${policy.excessStockDays} days of supply (${fmt(value)} ${ctx.currency})`,
    explanation: `Among the 200 highest-value valuated stock records of ${ctx.companyCode}, ${rows.length} hold more than ${policy.excessStockDays} days of supply at the last 12 months' consumption rate; ${noMove.length} had no consumption at all. Review for slow-moving or obsolete stock, reduce open replenishment and consider provisions.`,
    rule: `Days of supply = stock qty \u00f7 (12-month consumption \u00f7 365) > policy excessStockDays (${policy.excessStockDays}); scope: top 200 MBEW records by value.`,
    evidence: [
      { label: 'Stock value above threshold', value: `${fmt(value)} ${ctx.currency}`, nature: 'ACTUAL', lineage: [stock.ref, cons.ref] },
      { label: 'Records without consumption in 12 months', value: String(noMove.length), nature: 'ACTUAL', lineage: [cons.ref] },
      ...rows.sort((a, b) => b.value - a.value).slice(0, 5).map(x => ({ label: `${x.m} (${x.area})`, value: `${fmt(x.value)} ${ctx.currency}, ${x.days === Infinity ? 'no consumption' : `${fmt(x.days, 0)} days`}`, nature: 'ACTUAL' as const, lineage: [stock.ref, cons.ref] }))
    ],
    collaborators: [DOMAIN_AGENTS.procurement, DOMAIN_AGENTS.finance]
  }];
}

// ---------- orchestrator collaboration ----------
async function supplierDelayRevenueRisk(run: LiveRunner, ctx: PlanningContext, domains: Partial<Record<DomainId, DomainResult>>, policy: PlanningPolicy, log: Log): Promise<AgentFinding[]> {
  const t = domains.procurement?.tables.find(x => x.id === 'proc_overdue_by_supplier');
  if (!t?.rows.length) return [];
  const risky = t.rows.filter(r => Number(r.lines) >= policy.overdueSupplierMinLines).slice(0, 5);
  if (!risky.length) return [];
  log(ORCHESTRATOR, `Procurement Agent flagged ${risky.length} supplier(s) with \u2265 ${policy.overdueSupplierMinLines} overdue lines; asking Sales and Supply Chain agents for exposure on the affected materials.`);
  const yesterday = (() => { const d = new Date(Date.UTC(Number(ctx.asOf.slice(0, 4)), Number(ctx.asOf.slice(4, 6)) - 1, Number(ctx.asOf.slice(6, 8)) - 1)); return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`; })();
  const lines = await s4OverdueLines(run, ctx, yesterday, undefined, 'Overdue lines for collaboration (materials per supplier)');
  if (isErr(lines)) return [];
  const out: AgentFinding[] = [];
  for (const s of risky) {
    const mats = [...new Set(lines.lines.filter(l => l.lifnr === s.supplier && l.matnr).map(l => l.matnr))].slice(0, 100);
    let exposure = 0, items = 0, ref = '';
    if (mats.length) {
      const so = await run.sql(`Open sales order items for materials of supplier ${s.supplier}`, ['VBAP', 'VBAK'],
        `SELECT K~WAERK, SUM( P~NETWR ) AS NETWR, COUNT( * ) AS N FROM VBAP AS P INNER JOIN VBAK AS K ON K~VBELN = P~VBELN WHERE K~BUKRS_VF = ${lit(ctx.companyCode)} AND K~VBTYP = 'C' AND P~GBSTA <> 'C' AND P~ABGRU = '' AND P~MATNR IN ( ${mats.map(lit).join(', ')} ) GROUP BY K~WAERK`, 50);
      if (!isErr(so)) { const r = so.rows.find(x => x.WAERK === ctx.currency); exposure = r ? sapNum(r.NETWR) : 0; items = r ? sapNum(r.N) : 0; ref = so.ref; }
    }
    out.push({
      id: fid(), agent: ORCHESTRATOR, department: 'procurement', type: 'risk', severity: exposure > 0 ? 'high' : 'medium',
      title: `Supplier ${s.supplier}${s.name ? ` (${s.name})` : ''}: ${s.lines} overdue lines, ${fmt(Number(s.openValue))} ${ctx.currency} open${exposure ? `; ${fmt(exposure)} ${ctx.currency} of open sales orders depend on the same materials` : ''}`,
      explanation: `${s.lines} schedule line(s) are on average ${s.avgDaysLate} day(s) late (max ${s.maxDaysLate}). ${mats.length} affected material(s). ${exposure ? `${items} open sales order item(s) worth ${fmt(exposure)} ${ctx.currency} contain these materials and are exposed to the delay.` : 'No open sales order items in company currency contain these materials.'} Recommended: expedite with the supplier, check alternative sources of supply (source list / info records), and re-confirm customer delivery dates.`,
      rule: `Supplier overdue lines \u2265 policy overdueSupplierMinLines (${policy.overdueSupplierMinLines}); exposure = \u03a3 open sales order item value (GBSTA \u2260 C, no rejection) for the same materials.`,
      evidence: [
        { label: 'Overdue lines / open value', value: `${s.lines} / ${fmt(Number(s.openValue))} ${ctx.currency}`, nature: 'ACTUAL', lineage: t.lineage },
        { label: 'Affected materials', value: mats.slice(0, 8).join(', ') + (mats.length > 8 ? ` +${mats.length - 8}` : ''), nature: 'ACTUAL', lineage: [lines.ref] },
        { label: 'Open sales orders on these materials', value: `${items} item(s), ${fmt(exposure)} ${ctx.currency}`, nature: 'ACTUAL', lineage: ref ? [ref] : [] }
      ],
      collaborators: [DOMAIN_AGENTS.procurement, DOMAIN_AGENTS.sales, DOMAIN_AGENTS.supply]
    });
  }
  return out;
}

export async function runAgents(run: LiveRunner, ctx: PlanningContext, domains: Partial<Record<DomainId, DomainResult>>, forecasts: ForecastResult[], log: Log): Promise<AgentFinding[]> {
  seq = 0;
  const policy = getPlanningPolicy();
  const fc = (id: string) => forecasts.find(f => f.seriesId === id);
  const findings: AgentFinding[] = [];
  const add = (xs: (AgentFinding | null)[]) => xs.forEach(x => { if (x) findings.push(x); });

  log(DOMAIN_AGENTS.finance, 'Screening P&L series for anomalies and forecasting the net result.');
  add(anomalyFindings('finance', find(domains, 'fin_net'), policy, ctx.currency));
  add([trendFinding('finance', fc('fin_net'), find(domains, 'fin_net'), ctx.currency, true)]);

  const bud = domains.budget?.tables.find(t => t.id === 'bud_variance');
  if (bud?.rows.length) {
    log(DOMAIN_AGENTS.budget, `Ranking ${bud.rows.length} plan accounts by absolute variance.`);
    const totalAbs = bud.rows.reduce((a, r) => a + Math.abs(Number(r.variance)), 0);
    for (const r of bud.rows.slice(0, 3)) {
      const share = totalAbs ? Math.abs(Number(r.variance)) / totalAbs * 100 : 0;
      findings.push({ id: fid(), agent: DOMAIN_AGENTS.budget, department: 'budget', type: 'risk', severity: share >= 25 ? 'high' : share >= 10 ? 'medium' : 'low',
        title: `Account ${r.account}${r.text ? ` (${r.text})` : ''}: variance ${fmt(Number(r.variance))} ${ctx.currency}`,
        explanation: `Actual ${fmt(Number(r.actual))} vs plan ${fmt(Number(r.plan))} ${ctx.currency} (${r.variancePct === '' ? 'no plan base' : `${r.variancePct}%`}) in category ${ctx.planCategory}, FY ${ctx.fiscalYear}. This account carries ${fmt(share, 1)}% of the total absolute variance; review the driver and re-forecast or adjust the plan.`,
        rule: 'Top 3 accounts by |actual \u2212 plan|; severity by share of total absolute variance (\u2265 25% high, \u2265 10% medium).',
        evidence: [{ label: 'Plan', value: `${fmt(Number(r.plan))} ${ctx.currency}`, nature: 'PLAN', lineage: bud.lineage }, { label: 'Actual', value: `${fmt(Number(r.actual))} ${ctx.currency}`, nature: 'ACTUAL', lineage: bud.lineage }],
        collaborators: [DOMAIN_AGENTS.finance] });
    }
  }

  log(DOMAIN_AGENTS.sales, 'Screening revenue for anomalies, forecasting revenue and checking customer concentration.');
  add(anomalyFindings('sales', find(domains, 'sales_revenue'), policy, ctx.currency));
  add([trendFinding('sales', fc('sales_revenue'), find(domains, 'sales_revenue'), ctx.currency, true)]);
  const topC = domains.sales?.tables.find(t => t.id === 'sales_top_customers');
  if (topC?.rows.length) {
    const r = topC.rows[0];
    findings.push({ id: fid(), agent: DOMAIN_AGENTS.sales, department: 'sales', type: 'insight', severity: 'info',
      title: `Largest customer ${r.customer}${r.name ? ` (${r.name})` : ''} accounts for ${r.share}% of 12-month revenue`,
      explanation: `Revenue concentration: the top customer billed ${fmt(Number(r.revenue))} ${ctx.currency}; the top 3 together ${fmt(topC.rows.slice(0, 3).reduce((a, x) => a + Number(x.share), 0), 1)}%.`,
      rule: 'Share = customer revenue \u00f7 total revenue of the last 12 months.', evidence: [{ label: 'Top customer revenue', value: `${fmt(Number(r.revenue))} ${ctx.currency}`, nature: 'ACTUAL', lineage: topC.lineage }], collaborators: [DOMAIN_AGENTS.finance] });
  }

  log(DOMAIN_AGENTS.procurement, 'Forecasting purchase spend and reviewing supplier delivery performance.');
  add(anomalyFindings('procurement', find(domains, 'proc_spend'), policy, ctx.currency));
  add([trendFinding('procurement', fc('proc_spend'), find(domains, 'proc_spend'), ctx.currency, false)]);

  const sup = domains.supply;
  const pastStart = sup?.kpis.find(k => k.id === 'supply_planned_past');
  const prodOver = sup?.kpis.find(k => k.id === 'supply_prod_overdue');
  if (pastStart?.value || prodOver?.value) {
    log(DOMAIN_AGENTS.supply, 'Checking MRP planned orders and production orders against their dates.');
    findings.push({ id: fid(), agent: DOMAIN_AGENTS.supply, department: 'supply', type: 'risk', severity: (prodOver?.value || 0) > 0 ? 'medium' : 'low',
      title: `${fmt(pastStart?.value || 0, 0)} planned orders past their start date; ${fmt(prodOver?.value || 0, 0)} production orders past scheduled finish`,
      explanation: 'Planned orders whose start date has passed should be converted or rescheduled by an MRP run; late production orders delay finished-goods availability for sales orders. Re-run MRP for the affected plants and review capacity.',
      rule: 'PLAF planned start < as-of month; AFKO-GLTRP < as-of date with open quantity.',
      evidence: [pastStart && { label: pastStart.label, value: fmt(pastStart.value || 0, 0), nature: pastStart.nature, lineage: pastStart.lineage }, prodOver && { label: prodOver.label, value: fmt(prodOver.value || 0, 0), nature: prodOver.nature, lineage: prodOver.lineage }].filter(Boolean) as Evidence[],
      collaborators: [DOMAIN_AGENTS.inventory, DOMAIN_AGENTS.sales] });
  }

  log(DOMAIN_AGENTS.workforce, 'Reviewing the headcount trend.');
  const hc = find(domains, 'wf_headcount');
  if (hc && hc.points.length >= 2) {
    const first = hc.points[0], last = hc.points[hc.points.length - 1];
    if (first.value !== last.value) findings.push({ id: fid(), agent: DOMAIN_AGENTS.workforce, department: 'workforce', type: 'insight', severity: 'info',
      title: `Active headcount ${last.value > first.value ? 'grew' : 'fell'} from ${first.value} (${first.period}) to ${last.value} (${last.period})`,
      explanation: 'Month-end active headcount from PA0001/PA0000. Use the hiring-freeze scenario to quantify cost effects of planned hiring changes.',
      rule: 'Compare first and last month-end headcount of the window.', evidence: [{ label: 'Headcount change', value: String(last.value - first.value), nature: 'ACTUAL', lineage: hc.lineage }], collaborators: [DOMAIN_AGENTS.finance] });
  }

  const ic = domains.consolidation?.tables.find(t => t.id === 'cons_ic_pairs');
  if (ic?.rows.length) {
    const open = ic.rows.filter(r => Math.abs(Number(r.difference)) >= 0.01);
    if (open.length) {
      log(DOMAIN_AGENTS.consolidation, `${open.length} intercompany pair(s) do not eliminate to zero.`);
      findings.push({ id: fid(), agent: DOMAIN_AGENTS.consolidation, department: 'consolidation', type: 'risk', severity: 'medium',
        title: `${open.length} intercompany pair(s) would not eliminate (largest difference ${fmt(Number(open[0].difference))} ${open[0].currency})`,
        explanation: `Largest: companies ${open[0].companyA} and ${open[0].companyB}. Reconcile intercompany postings (trading partner, timing, currency) before period-end consolidation.`,
        rule: 'Sum of both sides of a company pair in group currency \u2260 0.', evidence: open.slice(0, 5).map(r => ({ label: `${r.companyA} \u2194 ${r.companyB}`, value: `${fmt(Number(r.difference))} ${r.currency}`, nature: 'ACTUAL' as const, lineage: ic.lineage })),
        collaborators: [DOMAIN_AGENTS.finance] });
    }
  }

  if (run.sys.type !== 'ECC') {
    findings.push(...await safetyStockAnalysis(run, ctx, policy, log));
    findings.push(...await excessStock(run, ctx, policy, log));
    findings.push(...await supplierDelayRevenueRisk(run, ctx, domains, policy, log));
  } else log(ORCHESTRATOR, 'Inventory optimisation and cross-functional delay analysis run on S/4HANA systems only; executable actions use released S/4HANA APIs.');

  // Margin squeeze: the orchestrator links the sales and procurement forecasts.
  const fr = fc('sales_revenue'), fp = fc('proc_spend');
  const sr = find(domains, 'sales_revenue'), sp = find(domains, 'proc_spend');
  if (fr?.status === 'ok' && fp?.status === 'ok' && sr && sp && fr.horizonTotal !== null && fp.horizonTotal !== null) {
    const h = fr.points.length;
    const tr = sr.points.filter(p => !p.partial).slice(-h).reduce((a, p) => a + p.value, 0);
    const tp = sp.points.filter(p => !p.partial).slice(-h).reduce((a, p) => a + p.value, 0);
    if (tr && tp && fr.horizonTotal / tr < fp.horizonTotal / tp) {
      findings.push({ id: fid(), agent: ORCHESTRATOR, department: 'finance', type: 'risk', severity: fr.reliability !== 'low' && fp.reliability !== 'low' ? 'medium' : 'low',
        title: `Purchase spend is forecast to grow faster than revenue${fr.reliability === 'low' || fp.reliability === 'low' ? ' (low forecast reliability)' : ''}`,
        explanation: `Revenue forecast ratio ${fmt(fr.horizonTotal / tr * 100, 1)}% vs purchase spend ratio ${fmt(fp.horizonTotal / tp * 100, 1)}% of the trailing ${h} month(s). If sustained this compresses gross margin; Procurement should review price agreements and Sales the pricing.`,
        rule: '(forecast revenue \u00f7 trailing revenue) < (forecast spend \u00f7 trailing spend) over equal horizons.',
        evidence: [{ label: 'Revenue forecast', value: `${fmt(fr.horizonTotal)} ${ctx.currency}`, nature: 'FORECAST', lineage: fr.lineage }, { label: 'Spend forecast', value: `${fmt(fp.horizonTotal)} ${ctx.currency}`, nature: 'FORECAST', lineage: fp.lineage }],
        collaborators: [DOMAIN_AGENTS.sales, DOMAIN_AGENTS.procurement, DOMAIN_AGENTS.finance] });
    }
  }
  const order: Record<Severity, number> = { high: 0, medium: 1, low: 2, info: 3 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);
  log(ORCHESTRATOR, `${findings.length} finding(s): ${findings.filter(f => f.type === 'risk').length} risk(s), ${findings.filter(f => f.type === 'anomaly').length} anomaly(ies), ${findings.filter(f => f.action).length} executable recommendation(s).`);
  return findings;
}

export type { Row };

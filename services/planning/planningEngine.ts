// Enterprise Planning & Intelligence: snapshot orchestration (live actuals -> forecasts -> agents) and what-if scenarios.
// Scenario results are SIMULATION values: they are never posted to SAP and are always shown next to the live baseline.
import { LiveRunner, getPlanningPolicy, newId, saveRecord, planningAudit, requireSystem, sapNum, round2, lit, monthKey, addMonths, ymd } from './planningCore';
import { extractDomains, resolveContext, windowOf, s4OverdueLines, type ContextInput } from './planningDataService';
import { forecastSeries } from './planningForecast';
import { runAgents, ORCHESTRATOR } from './planningAgents';
import type { DomainId, ForecastResult, Scenario, ScenarioDrivers, ScenarioImpact, Snapshot } from './planningTypes';

const FORECAST_SERIES = ['sales_revenue', 'sales_intake', 'fin_income', 'fin_expense', 'fin_net', 'proc_spend', 'wf_headcount', 'inv_consumption'];
const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });
const isErr = (r: any): r is { error: string; ref: string } => 'error' in r;

export async function buildSnapshot(systemId: string, input: ContextInput, role: string, user: string, onLog?: (agent: string, msg: string) => void): Promise<Snapshot> {
  const started = Date.now();
  const sys = requireSystem(systemId);
  const run = new LiveRunner(sys);
  const agentLog: Snapshot['agentLog'] = [];
  const log = (agent: string, message: string) => { agentLog.push({ at: new Date().toISOString(), agent, message }); onLog?.(agent, message); };
  log(ORCHESTRATOR, `Resolving the planning context on ${sys.id} (client ${sys.client}).`);
  const ctx = await resolveContext(run, input);
  log(ORCHESTRATOR, `Company code ${ctx.companyCode} (${ctx.companyName}), currency ${ctx.currency}, leading ledger ${ctx.ledger}, as of ${ctx.asOf}, ${ctx.historyMonths} months history, ${ctx.horizonMonths}-month horizon.`);
  const domains = await extractDomains(run, ctx, log);
  const policy = getPlanningPolicy();
  const forecasts: ForecastResult[] = [];
  for (const id of FORECAST_SERIES) {
    const s = Object.values(domains).flatMap(d => d?.series || []).find(x => x.id === id);
    if (s) forecasts.push(forecastSeries(s, ctx.horizonMonths, { minPoints: policy.minHistoryPoints, level: policy.forecastIntervalLevel }));
  }
  log(ORCHESTRATOR, `${forecasts.filter(f => f.status === 'ok').length} of ${forecasts.length} series forecast; the rest lack enough history and have no forecast.`);
  const findings = await runAgents(run, ctx, domains, forecasts, log);
  const snap: Snapshot = { id: newId('SNP'), createdAt: new Date().toISOString(), requestedBy: `${user || 'unknown user'} (${role})`, context: ctx, domains, forecasts, findings, agentLog, lineage: run.lineage, durationMs: Date.now() - started, policyVersion: policy.version };
  saveRecord('snapshots', snap);
  planningAudit({ event: 'snapshot_created', snapshot: snap.id, role, user, system: sys.id, companyCode: ctx.companyCode, liveReads: run.lineage.length, failedReads: run.lineage.filter(l => !l.ok).length, findings: findings.length, durationMs: snap.durationMs });
  return snap;
}

// ---------- what-if scenarios ----------
export function validateDrivers(d: any): ScenarioDrivers {
  const bad = (m: string) => Object.assign(new Error(m), { status: 400 });
  const num = (v: any, name: string, min: number, max: number): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw bad(`${name} must be between ${min} and ${max}.`);
    return n;
  };
  const drivers: ScenarioDrivers = {
    demandChangePct: num(d?.demandChangePct, 'Demand change %', -100, 500),
    procurementElasticity: num(d?.procurementElasticity, 'Procurement elasticity', 0, 5),
    rawMaterialPriceChangePct: num(d?.rawMaterialPriceChangePct, 'Raw material price change %', -100, 500),
    rawMaterialTypes: Array.isArray(d?.rawMaterialTypes) ? d.rawMaterialTypes.map((x: any) => String(x).trim().toUpperCase()).filter((x: string) => /^[A-Z0-9]{1,4}$/.test(x)) : [],
    supplierDelay: d?.supplierDelay && d.supplierDelay.days !== '' && d.supplierDelay.days !== null && d.supplierDelay.days !== undefined
      ? { suppliers: (Array.isArray(d.supplierDelay.suppliers) ? d.supplierDelay.suppliers : []).map((x: any) => String(x).trim().toUpperCase()).filter(Boolean), days: num(d.supplierDelay.days, 'Supplier delay days', 1, 365)! }
      : null,
    hiringFreeze: d?.hiringFreeze && d.hiringFreeze.plannedHires !== '' && d.hiringFreeze.plannedHires !== null && d.hiringFreeze.plannedHires !== undefined
      ? { plannedHires: num(d.hiringFreeze.plannedHires, 'Planned hires', 1, 100000)!, months: num(d.hiringFreeze.months, 'Freeze months', 1, 24)! }
      : null
  };
  if (drivers.demandChangePct !== null && drivers.procurementElasticity === null) throw bad('Enter the procurement elasticity (how strongly purchase volume follows demand; 1 = proportional).');
  if (drivers.rawMaterialPriceChangePct !== null && !drivers.rawMaterialTypes.length) throw bad('Select at least one material type for the raw material price change.');
  if (drivers.supplierDelay && !drivers.supplierDelay.suppliers.length) throw bad('Enter the supplier(s) affected by the delay, or ALL.');
  if (drivers.demandChangePct === null && drivers.rawMaterialPriceChangePct === null && !drivers.supplierDelay && !drivers.hiringFreeze) throw bad('Set at least one scenario driver.');
  return drivers;
}

export async function runScenario(snap: Snapshot, name: string, drivers: ScenarioDrivers, role: string, user: string): Promise<Scenario> {
  const ctx = snap.context;
  const sys = requireSystem(ctx.systemId);
  const run = new LiveRunner(sys);
  const impacts: ScenarioImpact[] = [];
  const warnings: string[] = [];
  const fc = (id: string) => snap.forecasts.find(f => f.seriesId === id && f.status === 'ok');
  const kpi = (d: DomainId, id: string) => snap.domains[d]?.kpis.find(k => k.id === id);
  const H = ctx.horizonMonths;
  // The horizon starts where the forecasts start: the open as-of month if it is not complete, otherwise the next month.
  const asOfMonth = monthKey(ctx.asOf);
  const monthComplete = new Date(Date.UTC(Number(ctx.asOf.slice(0, 4)), Number(ctx.asOf.slice(4, 6)) - 1, Number(ctx.asOf.slice(6, 8)) + 1)).getUTCDate() === 1;
  const hStart = monthComplete ? addMonths(asOfMonth, 1) : asOfMonth;
  const hEnd = addMonths(hStart, H - 1);
  const hEndDate = ymd(new Date(Date.UTC(Number(hEnd.slice(0, 4)), Number(hEnd.slice(5, 7)), 0)));
  const ref = (ids: string[]) => ids.map(i => `${snap.id}:${i}`);
  let revenueImpact: number | null = null, costImpact = 0, costKnown = false;
  const cur = ctx.currency;

  if (drivers.demandChangePct !== null) {
    const d = drivers.demandChangePct / 100;
    const rev = fc('sales_revenue');
    if (rev?.horizonTotal != null) {
      const delta = rev.horizonTotal * d;
      revenueImpact = delta;
      impacts.push({ department: 'Sales', metric: `Revenue, ${hStart} \u2013 ${hEnd}`, baseline: rev.horizonTotal, scenario: round2(rev.horizonTotal + delta), delta: round2(delta), unit: cur, nature: 'SIMULATION', formula: `forecast revenue \u00d7 (1 + ${drivers.demandChangePct}%)`, lineage: ref(rev.lineage) });
    } else warnings.push('Demand change: no revenue forecast is available (insufficient billing history), so the revenue effect is not calculated.');
    const sp = fc('proc_spend');
    if (sp?.horizonTotal != null) {
      const delta = sp.horizonTotal * d * drivers.procurementElasticity!;
      costImpact += delta; costKnown = true;
      impacts.push({ department: 'Procurement', metric: `Purchase spend, ${hStart} \u2013 ${hEnd}`, baseline: sp.horizonTotal, scenario: round2(sp.horizonTotal + delta), delta: round2(delta), unit: cur, nature: 'SIMULATION', formula: `forecast spend \u00d7 ${drivers.demandChangePct}% \u00d7 elasticity ${drivers.procurementElasticity}`, lineage: ref(sp.lineage) });
    } else warnings.push('Demand change: no purchase spend forecast is available, so the procurement effect is not calculated.');
    if (sys.type !== 'ECC') {
      const pl = await run.sql('Planned order quantity in the horizon', ['PLAF', 'T001W', 'T001K'],
        `SELECT COUNT( * ) AS N, SUM( X~GSMNG ) AS Q FROM PLAF AS X INNER JOIN T001W AS W ON W~WERKS = X~PLWRK INNER JOIN T001K AS K ON K~BWKEY = W~BWKEY WHERE K~BUKRS = ${lit(ctx.companyCode)} AND X~PSTTR BETWEEN ${lit(`${hStart.replace('-', '')}01`)} AND ${lit(hEndDate)}`, 1);
      if (!isErr(pl) && pl.rows[0]) {
        const n = sapNum(pl.rows[0].N);
        impacts.push({ department: 'Supply chain', metric: `Planned orders starting ${hStart} \u2013 ${hEnd}`, baseline: n, scenario: round2(n * (1 + d)), delta: round2(n * d), unit: 'orders', nature: 'SIMULATION', formula: `MRP planned orders in horizon \u00d7 (1 + ${drivers.demandChangePct}%) \u2014 indicative until MRP is re-run`, lineage: [pl.ref] });
      }
    }
  }

  if (drivers.rawMaterialPriceChangePct !== null) {
    const p = drivers.rawMaterialPriceChangePct / 100;
    const from = `${addMonths(monthKey(ctx.asOf), -12).replace('-', '')}01`;
    const to = `${monthKey(ctx.asOf).replace('-', '')}01`;
    const types = drivers.rawMaterialTypes;
    const r = sys.type !== 'ECC'
      ? await run.sql(`PO value of material types ${types.join(', ')}, last 12 full months`, ['EKKO', 'EKPO', 'MARA'],
        `SELECT K~WAERS, SUM( P~NETWR ) AS NETWR, COUNT( * ) AS N FROM EKKO AS K INNER JOIN EKPO AS P ON P~EBELN = K~EBELN INNER JOIN MARA AS M ON M~MATNR = P~MATNR WHERE K~BUKRS = ${lit(ctx.companyCode)} AND K~BSTYP = 'F' AND P~LOEKZ = '' AND M~MTART IN ( ${types.map(lit).join(', ')} ) AND K~BEDAT >= ${lit(from)} AND K~BEDAT < ${lit(to)} GROUP BY K~WAERS`, 50)
      : { error: 'Raw material spend by material type is implemented for S/4HANA systems.', ref: '' };
    if (isErr(r)) warnings.push(`Raw material price: ${r.error}`);
    else {
      const row = r.rows.find(x => x.WAERS === cur);
      const annual = row ? sapNum(row.NETWR) : 0;
      if (!annual) warnings.push(`Raw material price: no purchase orders in ${cur} for material types ${types.join(', ')} in the last 12 full months; no effect calculated.`);
      else {
        const base = annual / 12 * H;
        const delta = base * p;
        costImpact += delta; costKnown = true;
        impacts.push({ department: 'Procurement', metric: `Spend on material types ${types.join(', ')}, ${hStart} \u2013 ${hEnd}`, baseline: round2(base), scenario: round2(base + delta), delta: round2(delta), unit: cur, nature: 'SIMULATION', formula: `12-month PO value (${fmt(annual)}) \u00f7 12 \u00d7 ${H} months \u00d7 ${drivers.rawMaterialPriceChangePct}%`, lineage: [r.ref], note: `${sapNum(row!.N)} PO item(s) in the base period` });
        impacts.push({ department: 'Finance', metric: 'Gross margin effect of raw material prices', baseline: 0, scenario: round2(-delta), delta: round2(-delta), unit: cur, nature: 'SIMULATION', formula: '\u2212 additional raw material spend (assumes prices are not passed on to customers)', lineage: [r.ref] });
      }
    }
  }

  if (drivers.supplierDelay) {
    const { suppliers, days } = drivers.supplierDelay;
    const all = suppliers.includes('ALL');
    if (sys.type === 'ECC') warnings.push('Supplier delay: schedule-line analysis is implemented for S/4HANA systems.');
    else {
      const lines = await s4OverdueLines(run, ctx, hEndDate, ctx.asOf, 'Open schedule lines due in the horizon');
      if (isErr(lines)) warnings.push(`Supplier delay: ${lines.error}`);
      else {
        const affected = lines.lines.filter(l => all || suppliers.includes(l.lifnr) || suppliers.includes(l.lifnr.replace(/^0+/, '')));
        const shift = (d: string) => ymd(new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(4, 6)) - 1, Number(d.slice(6, 8)) + days)));
        const due = affected.reduce((a, l) => a + l.openValue, 0);
        const pushed = affected.filter(l => shift(l.eindt) > hEndDate).reduce((a, l) => a + l.openValue, 0);
        impacts.push({ department: 'Procurement', metric: `Receipts due ${ctx.asOf} \u2013 ${hEndDate} from ${all ? 'all suppliers' : suppliers.join(', ')}`, baseline: round2(due), scenario: round2(due - pushed), delta: round2(-pushed), unit: cur, nature: 'SIMULATION', formula: `open schedule-line value; lines whose due date + ${days} days falls after the horizon move out`, lineage: [lines.ref], note: `${affected.length} schedule line(s), ${new Set(affected.map(l => l.matnr)).size} material(s)` });
        impacts.push({ department: 'Procurement', metric: `Receipt value arriving ${days} days late`, baseline: 0, scenario: round2(due), delta: round2(due), unit: cur, nature: 'SIMULATION', formula: `\u03a3 open value of the affected schedule lines due in the horizon (each shifted by ${days} days)`, lineage: [lines.ref] });
        const mats = [...new Set(affected.map(l => l.matnr).filter(Boolean))].slice(0, 200);
        if (mats.length) {
          const so = await run.sql('Open sales order schedule lines for the delayed materials in the horizon', ['VBEP', 'VBAP', 'VBAK'],
            `SELECT K~WAERK, SUM( P~NETWR ) AS NETWR, COUNT( DISTINCT P~VBELN ) AS N FROM VBAP AS P INNER JOIN VBAK AS K ON K~VBELN = P~VBELN INNER JOIN VBEP AS E ON E~VBELN = P~VBELN AND E~POSNR = P~POSNR AND E~ETENR = '0001' WHERE K~BUKRS_VF = ${lit(ctx.companyCode)} AND K~VBTYP = 'C' AND P~GBSTA <> 'C' AND P~ABGRU = '' AND P~MATNR IN ( ${mats.map(lit).join(', ')} ) AND E~EDATU BETWEEN ${lit(ctx.asOf)} AND ${lit(hEndDate)} GROUP BY K~WAERK`, 50);
          if (isErr(so)) warnings.push(`Supplier delay: open sales orders could not be read: ${so.error}`);
          else {
            const row = so.rows.find(x => x.WAERK === cur);
            const exposed = row ? sapNum(row.NETWR) : 0;
            impacts.push({ department: 'Sales', metric: 'Open order value exposed to the delayed materials (upper bound)', baseline: round2(exposed), scenario: round2(exposed), delta: null, unit: cur, nature: 'SIMULATION', formula: 'open sales order items (not completed, not rejected) for the delayed materials with first requested delivery in the horizon', lineage: [so.ref], note: `${row ? sapNum(row.N) : 0} sales order(s); upper bound \u2014 stock on hand and alternative sources are not netted, so it is not added to the net-income effect` });
          }
        }
        impacts.push({ department: 'Supply chain', metric: 'Materials with delayed inbound supply', baseline: mats.length, scenario: mats.length, delta: null, unit: 'materials', nature: 'SIMULATION', formula: `distinct materials on the affected schedule lines (delay ${days} days)`, lineage: [lines.ref] });
      }
    }
  }

  if (drivers.hiringFreeze) {
    const { plannedHires, months } = drivers.hiringFreeze;
    const avg = kpi('workforce', 'wf_salary_avg');
    const hc = kpi('workforce', 'wf_headcount');
    if (!avg?.value) warnings.push('Hiring freeze: no average salary is available from live basic pay (PA0008), so the cost effect is not calculated.');
    else {
      const m = Math.min(months, H);
      const saving = plannedHires * avg.value * m / 12;
      costImpact -= saving; costKnown = true;
      impacts.push({ department: 'Workforce', metric: `Personnel cost, ${hStart} \u2013 ${hEnd}`, baseline: round2(saving), scenario: 0, delta: round2(-saving), unit: cur, nature: 'SIMULATION', formula: `${plannedHires} planned hire(s) \u00d7 average annual salary ${fmt(avg.value)} \u00d7 ${m} month(s) \u00f7 12`, lineage: ref(avg.lineage), note: 'Baseline = cost of the planned hires you entered (a plan assumption), at the live average salary.' });
    }
    if (hc?.value != null) impacts.push({ department: 'Workforce', metric: 'Headcount at end of freeze', baseline: hc.value + plannedHires, scenario: hc.value, delta: -plannedHires, unit: 'employees', nature: 'SIMULATION', formula: 'live active headcount + planned hires vs live active headcount', lineage: ref(hc.lineage) });
  }

  const netIncomeImpact = revenueImpact === null && !costKnown ? null : round2((revenueImpact || 0) - costImpact);
  if (netIncomeImpact !== null) impacts.push({ department: 'Finance', metric: `Net income effect, ${hStart} \u2013 ${hEnd}`, baseline: 0, scenario: netIncomeImpact, delta: netIncomeImpact, unit: cur, nature: 'SIMULATION', formula: 'revenue effect \u2212 cost effects (procurement, raw material prices, hiring)', lineage: [] });
  const sc: Scenario = {
    id: newId('SCN'), name: String(name || '').trim().slice(0, 80) || `Scenario ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
    createdAt: new Date().toISOString(), createdBy: `${user || 'unknown user'} (${role})`, snapshotId: snap.id, context: ctx, drivers, impacts,
    summary: { netIncomeImpact, revenueImpact: revenueImpact === null ? null : round2(revenueImpact), costImpact: costKnown ? round2(costImpact) : null, currency: cur },
    warnings, lineage: run.lineage, status: 'Draft', decisions: []
  };
  saveRecord('scenarios', sc);
  planningAudit({ event: 'scenario_simulated', scenario: sc.id, snapshot: snap.id, role, user, drivers, netIncomeImpact });
  return sc;
}

export { windowOf };

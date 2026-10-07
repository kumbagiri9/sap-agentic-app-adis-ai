// SAP ECC forecasts built only from live history read with RFC_READ_TABLE (server-only).
// Sales: VBRK billing documents (cancelled ones excluded, credit memos negative), per currency.
// Material demand: MVER consumption history per material (one unit of measure per material).
import { sapEccTableGateway } from './eccTableGateway';

type Point = { date: string; value: number };
type Forecast = { text: string; toolResults: any[] };

const read = (table: string, fields: string[], filters: string[], rowCount: number, rowSkip = 0) =>
  sapEccTableGateway.readTable({ table, fields, filters, rowCount, rowSkip, pageCap: 20000 }) as any;

function readAll(table: string, fields: string[], filters: string[], max = 300000): any[] {
  const rows: any[] = [];
  for (let skip = 0; rows.length < max; skip += 20000) {
    const page = read(table, fields, filters, 20000, skip).rows || [];
    rows.push(...page);
    if (page.length < 20000) break;
  }
  return rows;
}

const num = (v: any) => { const s = String(v ?? '').trim(); const neg = s.endsWith('-'); const n = Number(s.replace(/-$/, '').replace(/,/g, '')); return Number.isFinite(n) ? (neg ? -n : n) : 0; };
const fmt = (v: number) => Math.round(v).toLocaleString('en-US');

/** Compound growth between the first and last basis value, plus volatility of the period-over-period changes. */
function trend(values: number[]) {
  const changes: number[] = [];
  for (let i = 1; i < values.length; i++) if (values[i - 1] > 0) changes.push((values[i] - values[i - 1]) / values[i - 1]);
  const first = values[0], last = values[values.length - 1];
  const growth = first > 0 && values.length > 1 && last > 0 ? Math.pow(last / first, 1 / (values.length - 1)) - 1 : 0;
  const mean = changes.length ? changes.reduce((a, b) => a + b, 0) / changes.length : 0;
  const volatility = changes.length ? Math.sqrt(changes.reduce((a, b) => a + (b - mean) ** 2, 0) / changes.length) : 0;
  return { growth, volatility: Math.min(volatility, 1) };
}

function project(last: number, labels: string[], growth: number, volatility: number) {
  let v = last;
  return labels.map(date => {
    v = v * (1 + growth);
    const value = Math.round(v);
    return { date, value, confidenceLow: Math.max(0, Math.round(value * (1 - volatility))), confidenceHigh: Math.round(value * (1 + volatility)) };
  });
}

const monthKey = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}`;
function nextMonths(lastKey: string, n: number): string[] {
  let [y, m] = lastKey.split('-').map(Number);
  return Array.from({ length: n }, () => { m++; if (m > 12) { m = 1; y++; } return `${y}-${String(m).padStart(2, '0')}`; });
}

/** Periods with regular activity: document count at least 10% of the median period (min 3); returns the last continuous run. */
function lastRegularRun(keys: string[], counts: Map<string, number>, isNext: (a: string, b: string) => boolean): { run: string[]; sparse: string[] } {
  const sorted = [...counts.values()].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 0;
  const regular = keys.filter(k => (counts.get(k) || 0) >= Math.max(3, median * 0.1));
  const run: string[] = [];
  for (let i = regular.length - 1; i >= 0; i--) { if (run.length && !isNext(regular[i], run[0])) break; run.unshift(regular[i]); }
  const last = run[run.length - 1];
  return { run, sparse: keys.filter(k => last && k > last) };
}
const nextYear = (a: string, b: string) => Number(b) === Number(a) + 1;
const nextMonth = (a: string, b: string) => nextMonths(a, 1)[0] === b;

/** Sales revenue forecast from live VBRK history. */
export function buildEccSalesForecast(query: string): Forecast | null {
  const all = readAll('VBRK', ['FKDAT', 'NETWR', 'WAERK', 'VBTYP'], ["FKSTO <> 'X'"]);
  // Cancelled documents and their cancellation documents (N, S) both drop out; pro forma (U) is not revenue; credit memos (O) reduce it.
  const docs = all.filter(r => !['N', 'S', 'U'].includes(String(r.VBTYP).trim()));
  if (!docs.length) return null;
  const signed = (r: any) => (String(r.VBTYP).trim() === 'O' ? -1 : 1) * num(r.NETWR);
  const byCur = new Map<string, any[]>();
  for (const r of docs) { const c = String(r.WAERK || '').trim(); if (!byCur.has(c)) byCur.set(c, []); byCur.get(c)!.push(r); }
  // Currency named in the question, else the one whose regular yearly billing runs latest (ties: more documents).
  const named = [...byCur.keys()].find(c => c && new RegExp(`\\b${c}\\b`, 'i').test(query));
  const runOf = (rs: any[]) => { const c = new Map<string, number>(); for (const r of rs) { const y = String(r.FKDAT || '').slice(0, 4); if (/^\d{4}$/.test(y) && y > '1900') c.set(y, (c.get(y) || 0) + 1); } return lastRegularRun([...c.keys()].sort(), c, nextYear).run; };
  const ranked = [...byCur.entries()].map(([c, rs]) => ({ c, rs, run: runOf(rs) })).filter(x => x.run.length >= 2)
    .sort((a, b) => (b.run[b.run.length - 1] || '').localeCompare(a.run[a.run.length - 1] || '') || b.rs.length - a.rs.length);
  const pick = (named && ranked.find(x => x.c === named)) || ranked[0];
  if (!pick) return null;
  if (pick.run.length < 3) {
    const alt = ranked.filter(x => x.run.length >= 3).slice(0, 3).map(x => `${x.c} ${x.run[0]}\u2013${x.run[x.run.length - 1]}`).join(', ');
    return textOnly(`A ${pick.c} revenue forecast needs at least 3 consecutive years of regular billing; this ECC system has regular ${pick.c} billing only in ${pick.run.join(' and ')}. ${alt ? `Currencies with enough history: ${alt}. Ask e.g. "forecast ${ranked.find(x => x.run.length >= 3)?.c} sales revenue for 2027".` : 'No currency has enough regular billing history for a trend.'}`);
  }
  const currency = pick.c, rows = pick.rs;
  const otherCurrencies = [...byCur.keys()].filter(c => c !== currency);

  const q = query.toLowerCase();
  const monthly = /\b(month|monthly|next \d+ months?|quarter)\b/.test(q) && !/\b20\d{2}\b/.test(q.replace(/this month|next month/g, ''));
  const today = new Date();
  const currentYear = today.getFullYear();

  if (monthly) {
    const byMonth = new Map<string, number>(), cnt = new Map<string, number>();
    for (const r of rows) { const d = String(r.FKDAT || ''); if (/^\d{8}$/.test(d)) { const k = monthKey(d); byMonth.set(k, (byMonth.get(k) || 0) + signed(r)); cnt.set(k, (cnt.get(k) || 0) + 1); } }
    const keys = [...byMonth.keys()].sort();
    const { run, sparse } = lastRegularRun(keys, cnt, nextMonth);
    if (run.length < 3) return null;
    const basisKeys = run.slice(-12);
    const { growth, volatility } = trend(basisKeys.map(k => byMonth.get(k)!));
    const horizon = Math.min(Math.max(Number((q.match(/next (\d+) months?/) || [])[1]) || 3, 1), 12);
    const avg = basisKeys.slice(-3).reduce((a, k) => a + byMonth.get(k)!, 0) / Math.min(3, basisKeys.length);
    const lastDataMonth = basisKeys[basisKeys.length - 1];
    const predicted = project(avg, nextMonths(lastDataMonth, horizon), Math.max(-0.2, Math.min(0.2, growth)), volatility);
    const stale = Number(lastDataMonth.slice(0, 4)) < currentYear;
    return result({
      title: `Sales Revenue Forecast (${currency}, monthly)`,
      currency,
      historical: basisKeys.map(k => ({ date: k, value: Math.round(byMonth.get(k)!) })),
      predicted,
      insights: [
        `Live basis: ${rows.length.toLocaleString('en-US')} billing documents in ${currency} (VBRK; cancelled, cancellation and pro forma documents excluded, credit memos subtracted); last 12 months with data ${basisKeys[0]} to ${lastDataMonth}.`,
        stale ? `The last month with regular billing activity in this ECC system is ${lastDataMonth}, so the projection continues from ${lastDataMonth}, not from today.` : '',
        sparse.length ? `Isolated later billing (${sparse.slice(0, 6).join(', ')}) has too few documents to be a trend basis and is not used.` : '',
        `Average month-over-month change in the basis months: ${(growth * 100).toFixed(1)}% (capped at \u00b120% for the projection); volatility ${(volatility * 100).toFixed(1)}% (used for the range).`,
        ...predicted.map(p => `Projected ${p.date}: ${fmt(p.value)} ${currency} (range ${fmt(p.confidenceLow)}\u2013${fmt(p.confidenceHigh)}).`),
        otherCurrencies.length ? `Not included (different currencies, no conversion applied): ${otherCurrencies.slice(0, 8).join(', ')}.` : ''
      ].filter(Boolean),
      recommendations: [growth < 0 ? 'Revenue is declining month over month in the live history; review pricing, volume and customer churn.' : 'Revenue is growing in the live history; check capacity and inventory against the projected volume.']
    }, `Forecast built from live ECC billing history (${basisKeys[0]}\u2013${lastDataMonth}, ${currency}). It projects ${predicted.map(p => p.date).join(', ')} with a growth-rate trend derived from that history (not a trained model).`);
  }

  const byYear = new Map<number, number>(), cntY = new Map<string, number>();
  for (const r of rows) { const y = Number(String(r.FKDAT || '').slice(0, 4)); if (y > 1900) { byYear.set(y, (byYear.get(y) || 0) + signed(r)); cntY.set(String(y), (cntY.get(String(y)) || 0) + 1); } }
  const years = [...byYear.keys()].sort((a, b) => a - b);
  const { run, sparse } = lastRegularRun(years.map(String), cntY, nextYear);
  if (run.length < 2) return null;
  const mentioned = [...new Set((query.match(/\b(19|20)\d{2}\b/g) || []).map(Number))];
  const lastYear = Number(run[run.length - 1]);
  const targets = mentioned.filter(y => y > lastYear).sort((a, b) => a - b);
  const targetYears = targets.length ? Array.from({ length: Math.min(targets[targets.length - 1] - lastYear, 15) }, (_, i) => lastYear + i + 1) : [lastYear + 1, lastYear + 2];
  const basisYears = run.slice(-5).map(Number);
  const { growth, volatility } = trend(basisYears.map(y => byYear.get(y)!));
  const predicted = project(byYear.get(lastYear)!, targetYears.map(String), growth, volatility);
  const askedBasis = mentioned.filter(y => y <= currentYear && !run.includes(String(y)));
  const gapYears = targetYears.length > 3 ? targetYears.length : 0;
  return result({
    title: `Sales Revenue Forecast (${currency}, annual)`,
    currency,
    historical: run.map(y => ({ date: y, value: Math.round(byYear.get(Number(y))!) })),
    predicted,
    insights: [
      `Live basis: ${rows.length.toLocaleString('en-US')} billing documents in ${currency} (VBRK; cancelled, cancellation and pro forma documents excluded, credit memos subtracted); regular billing activity ${run[0]}\u2013${lastYear}.`,
      askedBasis.length ? `There is no regular ${currency} billing activity for ${askedBasis.join(', ')} in this ECC system; the last year with regular billing is ${lastYear}, so the projection starts from ${lastYear}.` : '',
      sparse.length ? `Isolated later billing (${sparse.map(y => `${y}: ${cntY.get(y)} document(s)`).join(', ')}) is too thin to be a trend basis and is not used.` : '',
      gapYears ? `Projecting ${gapYears} years beyond the last regular year is a long extrapolation; treat the later values as indicative only.` : '',
      `Growth rate over ${basisYears[0]}\u2013${lastYear} derived from live data: ${(growth * 100).toFixed(1)}% per year; volatility ${(volatility * 100).toFixed(1)}% (used for the range).`,
      ...predicted.filter(p => !targets.length || targets.includes(Number(p.date))).map(p => `Projected ${p.date}: ${fmt(p.value)} ${currency} (range ${fmt(p.confidenceLow)}\u2013${fmt(p.confidenceHigh)}).`),
      otherCurrencies.length ? `Not included (different currencies, no conversion applied): ${otherCurrencies.slice(0, 8).join(', ')}.` : ''
    ].filter(Boolean),
    recommendations: [growth < 0 ? 'Revenue is declining year over year in the live history; review pricing, volume and customer churn before planning.' : 'Revenue is growing year over year in the live history; validate capacity and inventory plans against the projection.']
  }, `Forecast built from live ECC billing history ${run[0]}\u2013${lastYear} (${currency}, the last period with regular billing). It projects ${(targets.length ? targets : targetYears).join(', ')} with a growth-rate trend derived from that history (not a trained model).`);
}

/** Material demand forecast from live MVER consumption history (per material, its own unit). */
export function buildEccDemandForecast(query: string): Forecast | null {
  const matMatch = query.match(/\bmaterial\s+(?:number\s+|no\.?\s+)?([A-Z0-9_\-/]*\d[A-Z0-9_\-/]*)\b/i);
  const plantMatch = query.match(/\bplant\s+([A-Z0-9]{4})\b/i);
  const filters: string[] = [];
  if (matMatch) filters.push(`MATNR = '${(/^\d+$/.test(matMatch[1]) ? matMatch[1].padStart(18, '0') : matMatch[1].toUpperCase()).replace(/'/g, "''")}'`);
  if (plantMatch) filters.push(`${filters.length ? 'AND ' : ''}WERKS = '${plantMatch[1].toUpperCase()}'`);
  const fields = ['MATNR', 'WERKS', 'GJAHR', ...Array.from({ length: 12 }, (_, i) => `GSV${String(i + 1).padStart(2, '0')}`)];
  const rows = readAll('MVER', fields, filters, 100000);
  if (!rows.length) return null;
  // Most consumed material (by total history) unless the question names one.
  const totals = new Map<string, number>();
  for (const r of rows) { const k = `${String(r.MATNR).trim()}|${String(r.WERKS).trim()}`; totals.set(k, (totals.get(k) || 0) + fields.slice(3).reduce((a, f) => a + num(r[f]), 0)); }
  const [key] = [...totals.entries()].sort((a, b) => b[1] - a[1])[0];
  const [matnr, werks] = key.split('|');
  const series = new Map<string, number>();
  for (const r of rows.filter(r => String(r.MATNR).trim() === matnr && String(r.WERKS).trim() === werks)) {
    for (let m = 1; m <= 12; m++) series.set(`${String(r.GJAHR).trim()}-${String(m).padStart(2, '0')}`, num(r[`GSV${String(m).padStart(2, '0')}`]));
  }
  const keys = [...series.keys()].sort();
  const firstNonZero = keys.findIndex(k => series.get(k)! !== 0);
  let lastNonZero = keys.length - 1; while (lastNonZero > 0 && series.get(keys[lastNonZero]) === 0) lastNonZero--;
  if (firstNonZero < 0) return null;
  const hist = keys.slice(Math.max(firstNonZero, lastNonZero - 23), lastNonZero + 1);
  if (hist.filter(k => series.get(k)! !== 0).length < 6) {
    return textOnly(`Material ${matnr.replace(/^0+/, '')} in plant ${werks} has consumption in only ${hist.filter(k => series.get(k)! !== 0).length} month(s) of its live MVER history (${hist[0]}\u2013${hist[hist.length - 1]}); a demand forecast needs at least 6 months with consumption. Ask without a material number to use the material with the most consumption history.`);
  }
  let unit = '', text = '';
  try {
    unit = String(read('MARA', ['MEINS'], [`MATNR = '${matnr.replace(/'/g, "''")}'`], 1).rows?.[0]?.MEINS || '').trim();
    text = String(read('MAKT', ['MAKTX'], [`MATNR = '${matnr.replace(/'/g, "''")}' AND SPRAS = 'E'`], 1).rows?.[0]?.MAKTX || '').trim();
  } catch { /* unit/text are optional */ }
  const values = hist.map(k => series.get(k)!);
  const recent = values.slice(-6);
  const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
  const { growth, volatility } = trend(values.slice(-12));
  const horizon = Math.min(Math.max(Number((query.match(/next (\d+) months?/i) || [])[1]) || 3, 1), 12);
  const g = Math.max(-0.2, Math.min(0.2, growth));
  const predicted = project(avg, nextMonths(hist[hist.length - 1], horizon), g, volatility);
  const matLabel = `${matnr.replace(/^0+/, '')}${text ? ` (${text})` : ''}`;
  return result({
    title: `Material Demand Forecast \u2013 ${matLabel}, plant ${werks}`,
    unit,
    historical: hist.map(k => ({ date: k, value: Math.round(series.get(k)!) })),
    predicted,
    insights: [
      `Live basis: MVER total consumption of material ${matLabel} in plant ${werks}, ${hist[0]} to ${hist[hist.length - 1]}${unit ? ` (unit ${unit})` : ''}.`,
      !matMatch ? `No material was named, so the material with the highest recorded consumption was used; ask e.g. "forecast demand for material <number>" for another one.` : '',
      `Projection = average of the last ${recent.length} months with a trend of ${(g * 100).toFixed(1)}% per month (capped at \u00b120%); range from live volatility ${(volatility * 100).toFixed(1)}%.`,
      ...predicted.map(p => `Projected ${p.date}: ${fmt(p.value)}${unit ? ` ${unit}` : ''} (range ${fmt(p.confidenceLow)}\u2013${fmt(p.confidenceHigh)}).`)
    ].filter(Boolean),
    recommendations: ['Compare the projection with open purchase orders and planned orders (MD04) before changing MRP parameters.']
  }, `Demand forecast for material ${matLabel} (plant ${werks}) built from its live ECC consumption history (MVER), ${hist[0]}\u2013${hist[hist.length - 1]}.`);
}

function textOnly(text: string): Forecast {
  return { text, toolResults: [{ type: 'mm_live_report', toolName: 'eccLiveForecast', agentName: 'SAP ECC Predictive Agent', data: { reportTitle: 'Forecast not possible with the available history', summaryStats: [], columns: [], rows: [], note: text } }] };
}

function result(data: any, text: string): Forecast {
  return {
    text,
    toolResults: [{ type: 'forecast', toolName: 'eccLiveForecast', agentName: 'SAP ECC Predictive Agent', data: { metric: data.title, ...data } }]
  };
}

export const isEccForecastQuestion = (q: string) => /\b(forecast|forecasting|predict|prediction|projection)\b/i.test(q);
export const isEccDemandQuestion = (q: string) => /\b(demand|consumption|material requirement|stock requirement)\b/i.test(q);

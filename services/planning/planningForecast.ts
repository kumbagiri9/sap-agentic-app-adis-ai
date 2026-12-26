// Enterprise Planning & Intelligence: deterministic statistical forecasting and anomaly detection.
// Same inputs always give the same outputs: closed-form fits, fixed parameter grids, no randomness, no LLM.
import type { ForecastMethodScore, ForecastResult, Series, SeriesPoint } from './planningTypes';
import { addMonths, round2 } from './planningCore';

type Method = { name: string; fit: (y: number[], h: number) => { forecast: number[]; params: string } };

function linear(y: number[], h: number) {
  const n = y.length;
  const xm = (n - 1) / 2, ym = y.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0;
  y.forEach((v, i) => { sxy += (i - xm) * (v - ym); sxx += (i - xm) ** 2; });
  const b = sxx ? sxy / sxx : 0, a = ym - b * xm;
  return { forecast: Array.from({ length: h }, (_, k) => a + b * (n + k)), params: `intercept ${round2(a)}, slope ${round2(b)} per month` };
}
function movingAverage(y: number[], h: number) {
  const k = Math.min(3, y.length);
  const m = y.slice(-k).reduce((a, b) => a + b, 0) / k;
  return { forecast: Array(h).fill(m), params: `mean of last ${k} months = ${round2(m)}` };
}
function holtRun(y: number[], alpha: number, beta: number) {
  let level = y[0], trend = y.length > 1 ? y[1] - y[0] : 0, sse = 0;
  for (let t = 1; t < y.length; t++) {
    const pred = level + trend;
    sse += (y[t] - pred) ** 2;
    const prev = level;
    level = alpha * y[t] + (1 - alpha) * (level + trend);
    trend = beta * (level - prev) + (1 - beta) * trend;
  }
  return { level, trend, sse };
}
function holt(y: number[], h: number) {
  const grid = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
  let best = { alpha: 0.5, beta: 0.1, level: 0, trend: 0, sse: Infinity };
  for (const alpha of grid) for (const beta of grid) {
    const r = holtRun(y, alpha, beta);
    if (r.sse < best.sse) best = { alpha, beta, ...r };
  }
  return { forecast: Array.from({ length: h }, (_, k) => best.level + best.trend * (k + 1)), params: `\u03b1 ${best.alpha}, \u03b2 ${best.beta} (grid-searched, min SSE)` };
}
function seasonalNaive(y: number[], h: number) {
  return { forecast: Array.from({ length: h }, (_, k) => y[y.length - 12 + (k % 12)]), params: 'value of the same month one year earlier' };
}

const METHODS: Method[] = [
  { name: 'Linear trend (least squares)', fit: linear },
  { name: 'Holt double exponential smoothing', fit: holt },
  { name: '3-month moving average', fit: movingAverage },
  { name: 'Seasonal naive (12 months)', fit: seasonalNaive }
];

const smape = (a: number[], f: number[]) => {
  let s = 0, n = 0;
  a.forEach((v, i) => { const d = Math.abs(v) + Math.abs(f[i]); if (d) { s += 2 * Math.abs(v - f[i]) / d; n++; } });
  return n ? s / n * 100 : 0;
};

/** Inverse standard normal CDF (Acklam's rational approximation, |error| < 1.15e-9). */
export function invNorm(p: number): number {
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/**
 * Fits every eligible method on the history minus a hold-out, picks the lowest sMAPE on the hold-out,
 * refits it on the full history and projects the horizon. The interval is z \u00d7 hold-out RMSE \u00d7 \u221astep.
 */
export function forecastSeries(series: Series, horizon: number, opts: { minPoints: number; level: number }): ForecastResult {
  const hist = series.points.filter(p => !p.partial);
  const base: ForecastResult = {
    seriesId: series.id, label: series.label, unit: series.unit, status: 'ok', method: '', params: '', scores: [], intervalLevel: opts.level, reliability: null, measure: series.measure || 'flow',
    points: [], horizonTotal: null, basis: `${hist.length} full month(s) of live actuals${hist.length ? ` (${hist[0].period} \u2013 ${hist[hist.length - 1].period})` : ''}`, lineage: series.lineage
  };
  if (hist.length < opts.minPoints || !hist.some(p => p.value !== 0)) {
    return { ...base, status: 'insufficient_history', message: `At least ${opts.minPoints} full months with activity are needed; ${hist.length} full month(s) available${hist.some(p => p.value !== 0) ? '' : ', all zero'}. No forecast is produced.` };
  }
  const y = hist.map(p => p.value);
  const hold = Math.max(1, Math.min(3, Math.floor(y.length / 4)));
  const train = y.slice(0, -hold), test = y.slice(-hold);
  const scores: (ForecastMethodScore & { m: Method; errs: number[] })[] = [];
  for (const m of METHODS) {
    const needs = m.name.startsWith('Seasonal') ? 24 : 3;
    if (train.length < needs) { scores.push({ method: m.name, smape: null, params: `needs ${needs}+ months of training data`, m, errs: [] }); continue; }
    const f = m.fit(train, hold);
    scores.push({ method: m.name, smape: round2(smape(test, f.forecast)), params: f.params, m, errs: test.map((v, i) => v - f.forecast[i]) });
  }
  const best = scores.filter(s => s.smape !== null).sort((a, b) => a.smape! - b.smape! || METHODS.indexOf(a.m) - METHODS.indexOf(b.m))[0];
  const full = best.m.fit(y, horizon);
  const rmse = Math.sqrt(best.errs.reduce((a, e) => a + e * e, 0) / best.errs.length);
  const z = invNorm(0.5 + opts.level / 2);
  // A series whose live history never went below zero (revenue, spend, headcount) is not projected below zero.
  const floor = y.every(v => v >= 0) ? 0 : -Infinity;
  let period = hist[hist.length - 1].period;
  const partial = series.points.find(p => p.partial);
  const pts: SeriesPoint[] = full.forecast.map((v, k) => {
    period = addMonths(period, 1);
    const band = z * rmse * Math.sqrt(k + 1);
    return { period, value: round2(Math.max(floor, v)), nature: 'FORECAST', lower: round2(Math.max(floor, v - band)), upper: round2(Math.max(floor, v + band)) };
  });
  return {
    ...base,
    method: best.method, params: full.params,
    // Reliability from the hold-out error of the selected method: < 20% high, < 50% medium, otherwise low.
    reliability: best.smape! < 20 ? 'high' : best.smape! < 50 ? 'medium' : 'low',
    scores: scores.map(({ method, smape, params }) => ({ method, smape, params })),
    points: pts,
    horizonTotal: round2(base.measure === 'stock' ? pts[pts.length - 1].value : pts.reduce((a, p) => a + p.value, 0)),
    basis: `${base.basis}; hold-out of last ${hold} month(s) for method selection${partial ? `; open month ${partial.period} excluded` : ''}. Interval: ${Math.round(opts.level * 100)}% = z ${round2(z)} \u00d7 hold-out RMSE ${round2(rmse)} \u00d7 \u221astep.${floor === 0 ? ' The history has no negative values, so the projection is floored at zero.' : ''}${base.measure === 'stock' ? ' Stock measure: the horizon value is the last forecast month, not a sum.' : ''}`
  };
}

export interface Anomaly { period: string; value: number; median: number; robustZ: number }

/** Robust z-score = 0.6745 \u00d7 (x \u2212 median) / MAD over the full months of a series. */
export function detectAnomalies(series: Series, threshold: number): Anomaly[] {
  const pts = series.points.filter(p => !p.partial);
  if (pts.length < 6) return [];
  const sorted = (a: number[]) => [...a].sort((x, y) => x - y);
  const med = (a: number[]) => { const s = sorted(a); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const vals = pts.map(p => p.value);
  const md = med(vals);
  const mad = med(vals.map(v => Math.abs(v - md)));
  if (!mad) return [];
  return pts.map(p => ({ period: p.period, value: p.value, median: round2(md), robustZ: round2(0.6745 * (p.value - md) / mad) })).filter(a => Math.abs(a.robustZ) >= threshold);
}

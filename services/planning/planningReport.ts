// Enterprise Planning & Intelligence: downloadable reports (PDF, Excel, Word) built on the server from a persisted
// snapshot and its scenarios, so the file contains exactly the governed numbers, natures and lineage shown on screen.
import { jsPDF } from 'jspdf';
// Named import: the default import resolves to the module object in the CommonJS server bundle.
import { autoTable } from 'jspdf-autotable';
import { buildDocx, type DocBlock } from '../docxWriter';
import { DOMAIN_LABELS, type DataNature, type Scenario, type Snapshot, type ForecastResult, type Series } from './planningTypes';

export type ReportFormat = 'pdf' | 'xlsx' | 'docx';
type Table = { title: string; head: string[]; rows: (string | number)[][]; note?: string };

const NATURE_TEXT: Record<DataNature, string> = {
  ACTUAL: 'ACTUAL \u2014 read live from the connected SAP system',
  PLAN: 'PLAN \u2014 plan data stored in SAP (ACDOCP / MRP planning objects)',
  FORECAST: 'FORECAST \u2014 deterministic statistical projection, not a transaction',
  SIMULATION: 'SIMULATION \u2014 what-if result, never posted to SAP'
};
const n2 = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : v === null || v === undefined ? '' : v) as string | number;
const fmt = (v: number | null | undefined) => (v === null || v === undefined ? '\u2014' : v.toLocaleString('en-US', { maximumFractionDigits: 2 }));
const fd = (d: string) => (/^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : d);

function seriesOf(s: Snapshot, id: string): Series | undefined {
  for (const d of Object.values(s.domains)) { const x = d?.series.find(y => y.id === id); if (x) return x; }
  return undefined;
}

function sections(s: Snapshot, scenarios: Scenario[]) {
  const c = s.context;
  const info: Table = { title: 'Report information', head: ['Item', 'Value'], rows: [
    ['SAP system', `${c.systemId} (${c.systemType}), client ${c.client}`], ['Company code', `${c.companyCode} ${c.companyName}`], ['Currency', c.currency],
    ['As-of date', fd(c.asOf)], ['History / horizon', `${c.historyMonths} months / ${c.horizonMonths} months`], ['Leading ledger', c.ledger], ['Plan category / fiscal year', `${c.planCategory || '\u2014'} / ${c.fiscalYear}`],
    ['Snapshot', `${s.id}, created ${s.createdAt} by ${s.requestedBy}`], ['Live reads', `${s.lineage.length} (${s.lineage.filter(l => !l.ok).length} failed)`], ['Planning policy version', s.policyVersion]
  ] };
  const kpis: Table = { title: 'Key figures', head: ['Domain', 'KPI', 'Value', 'Unit', 'Nature', 'Calculation'], rows: [] };
  const domainStatus: Table = { title: 'Domain status', head: ['Domain', 'Agent', 'Status', 'Message / notes'], rows: [] };
  const tables: Table[] = [];
  for (const [id, d] of Object.entries(s.domains)) {
    if (!d) continue;
    domainStatus.rows.push([DOMAIN_LABELS[id as keyof typeof DOMAIN_LABELS], d.agent, d.status.toUpperCase(), [d.message, ...d.notes].filter(Boolean).join(' ')]);
    d.kpis.forEach(k => kpis.rows.push([d.title, k.label, n2(k.value), k.unit, k.nature, k.formula]));
    d.tables.forEach(t => tables.push({ title: `${t.title} [${t.nature}]`, head: t.columns.map(x => x.label), rows: t.rows.map(r => t.columns.map(x => n2(r[x.key]))), note: t.note }));
  }
  const forecasts: Table[] = s.forecasts.map((f: ForecastResult) => {
    const act = seriesOf(s, f.seriesId);
    const rows: (string | number)[][] = (act?.points || []).map(p => [p.period, n2(p.value), p.partial ? 'ACTUAL (open month)' : 'ACTUAL', '', '']);
    f.points.forEach(p => rows.push([p.period, n2(p.value), 'FORECAST', n2(p.lower), n2(p.upper)]));
    return { title: `${f.label} (${f.unit}) \u2014 ${f.status === 'ok' ? `${f.method}, reliability ${f.reliability}` : 'no forecast'}`, head: ['Period', 'Value', 'Nature', 'Lower', 'Upper'], rows,
      note: f.status === 'ok' ? `${f.basis} Method scores (hold-out sMAPE %): ${f.scores.map(x => `${x.method} ${x.smape ?? 'n/a'}`).join('; ')}.` : f.message };
  });
  const findings: Table = { title: 'Agent findings and recommendations', head: ['Severity', 'Type', 'Agent', 'Finding', 'Explanation', 'Rule', 'Evidence', 'Collaborating agents', 'Executable action'], rows: s.findings.map(f => [
    f.severity, f.type, f.agent, f.title, f.explanation, f.rule, f.evidence.map(e => `${e.label}: ${e.value} [${e.nature}]`).join('; '), f.collaborators.join(', '),
    f.action ? `${f.action.service}/${f.action.entitySet} ${JSON.stringify(f.action.keys)} \u2192 ${JSON.stringify(f.action.changes)}${f.validation ? ` (validation ${f.validation.ok ? 'passed' : 'failed'})` : ''}` : ''
  ]) };
  const metrics = [...new Set(scenarios.flatMap(sc => sc.impacts.map(i => `${i.department} | ${i.metric} | ${i.unit}`)))];
  const scenarioTable: Table = { title: 'Scenario comparison (SIMULATION \u2014 not posted to SAP)', head: ['Department | metric | unit', 'Baseline', ...scenarios.map(sc => `${sc.name} (${sc.status})`)], rows: metrics.map(m => {
    const base = scenarios.map(sc => sc.impacts.find(i => `${i.department} | ${i.metric} | ${i.unit}` === m)?.baseline).find(v => v !== undefined && v !== null);
    return [m, n2(base ?? ''), ...scenarios.map(sc => { const i = sc.impacts.find(x => `${x.department} | ${x.metric} | ${x.unit}` === m); return i ? `${fmt(i.scenario)} (\u0394 ${fmt(i.delta)})` : '\u2014'; })];
  }) };
  const drivers: Table = { title: 'Scenario drivers and warnings', head: ['Scenario', 'Drivers', 'Net income effect', 'Warnings'], rows: scenarios.map(sc => [`${sc.name} (${sc.id})`, JSON.stringify(sc.drivers), fmt(sc.summary.netIncomeImpact), sc.warnings.join(' ')]) };
  const lineage: Table = { title: 'Data lineage register', head: ['Ref', 'System', 'Channel', 'Purpose', 'Objects', 'Rows', 'ms', 'OK', 'Statement / error'], rows: [
    ...s.lineage.map(l => [l.id, `${l.system}/${l.client}`, l.channel, l.purpose, l.objects.join(', '), l.rows, l.ms, l.ok ? 'yes' : 'NO', l.ok ? l.statement : `${l.error} | ${l.statement}`]),
    ...scenarios.flatMap(sc => sc.lineage.map(l => [`${sc.id}:${l.id}`, `${l.system}/${l.client}`, l.channel, l.purpose, l.objects.join(', '), l.rows, l.ms, l.ok ? 'yes' : 'NO', l.ok ? l.statement : `${l.error} | ${l.statement}`]))
  ] };
  return { info, kpis, domainStatus, tables, forecasts, findings, scenarioTable, drivers, lineage };
}

function fileBase(s: Snapshot) { return `Enterprise_Planning_${s.context.systemId}_${s.context.companyCode}_${s.context.asOf}_${s.id}`; }

async function xlsx(s: Snapshot, scenarios: Scenario[]): Promise<Buffer> {
  const XLSX: any = await import('xlsx');
  const x = sections(s, scenarios);
  const wb = XLSX.utils.book_new();
  const used = new Set<string>();
  const add = (name: string, t: Table | Table[]) => {
    const list = Array.isArray(t) ? t : [t];
    const aoa: (string | number)[][] = [];
    list.forEach(tb => { aoa.push([tb.title], tb.head, ...tb.rows); if (tb.note) aoa.push([tb.note]); aoa.push([]); });
    let n = name.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31);
    for (let i = 2; used.has(n); i++) n = `${name.slice(0, 28)} ${i}`;
    used.add(n);
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), n);
  };
  add('Summary', [x.info, { title: 'Data natures', head: ['Nature', 'Meaning'], rows: Object.entries(NATURE_TEXT) }, x.domainStatus, x.kpis]);
  add('Forecasts', x.forecasts);
  add('Agent findings', x.findings);
  if (scenarios.length) add('Scenarios', [x.scenarioTable, x.drivers]);
  x.tables.forEach(t => add(t.title.replace(/\s*\[.*$/, ''), t));
  add('Lineage', x.lineage);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

function docx(s: Snapshot, scenarios: Scenario[]): Buffer {
  const x = sections(s, scenarios);
  const blocks: DocBlock[] = [
    { kind: 'title', text: 'Enterprise Planning & Intelligence Report' },
    { kind: 'subtitle', text: `${s.context.companyCode} ${s.context.companyName} \u2014 ${s.context.systemId} client ${s.context.client} \u2014 as of ${fd(s.context.asOf)}` },
    { kind: 'note', runs: 'Every figure is labelled with its nature. Only ACTUAL values are SAP transactions; PLAN values are SAP plan data; FORECAST and SIMULATION values are calculations of this module and were not posted to SAP.' },
    { kind: 'bullets', items: Object.values(NATURE_TEXT) }
  ];
  const table = (t: Table, max = 60) => {
    const w = Math.floor(100 / Math.max(1, t.head.length));
    blocks.push({ kind: 'h2', text: t.title }, { kind: 'table', small: t.head.length > 5, columns: t.head.map(h => ({ label: h, width: w })), rows: t.rows.slice(0, max).map(r => r.map(v => String(v))) });
    if (t.rows.length > max) blocks.push({ kind: 'note', runs: `First ${max} of ${t.rows.length} rows; the Excel report contains all rows.` });
    if (t.note) blocks.push({ kind: 'note', runs: t.note });
  };
  blocks.push({ kind: 'h1', text: '1. Context' }); table(x.info); table(x.domainStatus);
  blocks.push({ kind: 'h1', text: '2. Key figures' }); table(x.kpis);
  blocks.push({ kind: 'h1', text: '3. Actual vs forecast' }); x.forecasts.forEach(f => table(f, 40));
  blocks.push({ kind: 'h1', text: '4. Agent findings and recommendations' });
  s.findings.forEach(f => {
    blocks.push({ kind: 'h3', text: `[${f.severity.toUpperCase()} ${f.type}] ${f.title}` }, { kind: 'p', runs: [{ text: `${f.agent}: `, bold: true }, f.explanation] }, { kind: 'note', runs: `Rule: ${f.rule}` });
    blocks.push({ kind: 'bullets', items: f.evidence.map(e => `${e.label}: ${e.value} [${e.nature}]`) });
    if (f.action) blocks.push({ kind: 'note', runs: `Executable action (requires approval): ${f.action.service}/${f.action.entitySet} ${JSON.stringify(f.action.keys)} \u2192 ${JSON.stringify(f.action.changes)}` });
  });
  if (scenarios.length) { blocks.push({ kind: 'h1', text: '5. What-if scenarios' }); table(x.scenarioTable, 100); table(x.drivers); }
  blocks.push({ kind: 'h1', text: `${scenarios.length ? 6 : 5}. Detail tables` }); x.tables.forEach(t => table(t, 30));
  blocks.push({ kind: 'pagebreak' }, { kind: 'h1', text: 'Data lineage register' }); table(x.lineage, 400);
  return buildDocx(blocks, { title: 'Enterprise Planning & Intelligence Report', creator: 'SAP MINDS Enterprise Planning', footer: `Snapshot ${s.id} \u2014 ${s.context.systemId}/${s.context.client} ${s.context.companyCode}` });
}

function pdf(s: Snapshot, scenarios: Scenario[]): Buffer {
  const x = sections(s, scenarios);
  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
  const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight();
  const txt = (v: unknown) => String(v ?? '').replace(/\u2192/g, '->').replace(/[\u2013\u2014]/g, '-').replace(/\u0394/g, 'D').replace(/\u03a3/g, 'Sum').replace(/\u00d7/g, 'x').replace(/\u00f7/g, '/').replace(/\u2212/g, '-').replace(/\u221a/g, 'sqrt').replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[^\x00-\xFF]/g, '?');
  let y = 0;
  const after = () => (doc as any).lastAutoTable.finalY + 14;
  const ensure = (h: number) => { if (y + h > H - 30) { doc.addPage(); y = 36; } };
  const table = (t: Table, max = 60, font = 7) => {
    ensure(40);
    doc.setFontSize(10); doc.setTextColor(30, 58, 138); doc.text(txt(t.title), 30, y); doc.setTextColor(0, 0, 0);
    autoTable(doc, { startY: y + 6, head: [t.head.map(txt)], body: t.rows.slice(0, max).map(r => r.map(v => (typeof v === 'number' ? v.toLocaleString('en-US', { maximumFractionDigits: 2 }) : txt(v)))), styles: { fontSize: font, cellPadding: 2, overflow: 'linebreak' }, headStyles: { fillColor: [12, 35, 64] }, theme: 'striped', margin: { left: 30, right: 30 } });
    y = after();
    const note = [t.rows.length > max ? `First ${max} of ${t.rows.length} rows; the Excel report has all rows.` : '', t.note || ''].filter(Boolean).join(' ');
    if (note) { doc.setFontSize(7); doc.setTextColor(100, 116, 139); const l = doc.splitTextToSize(txt(note), W - 60); ensure(l.length * 9); doc.text(l, 30, y); y += l.length * 9 + 6; doc.setTextColor(0, 0, 0); }
  };
  const chart = (f: ForecastResult) => {
    const act = seriesOf(s, f.seriesId);
    if (!act || f.status !== 'ok') return;
    const pts = [...act.points.map(p => ({ p: p.period, v: p.value, f: false })), ...f.points.map(p => ({ p: p.period, v: p.value, f: true, lo: p.lower!, hi: p.upper! }))];
    const vals = pts.flatMap((p: any) => [p.v, p.lo ?? p.v, p.hi ?? p.v]);
    const min = Math.min(0, ...vals), max = Math.max(...vals) || 1;
    const cw = W - 120, ch = 130;
    ensure(ch + 40);
    doc.setFontSize(10); doc.setTextColor(30, 58, 138); doc.text(txt(`${f.label} (${f.unit}) - actual (green) vs forecast (amber, ${Math.round(f.intervalLevel * 100)}% interval shaded); reliability ${f.reliability}`), 30, y); doc.setTextColor(0, 0, 0);
    const x0 = 70, y0 = y + 12;
    const X = (i: number) => x0 + (i / Math.max(1, pts.length - 1)) * cw, Y = (v: number) => y0 + ch - ((v - min) / (max - min || 1)) * ch;
    doc.setDrawColor(203, 213, 225); doc.rect(x0, y0, cw, ch);
    doc.setFontSize(6); doc.text(fmt(max), 32, y0 + 4); doc.text(fmt(min), 32, y0 + ch);
    pts.forEach((p, i) => { if (i % Math.ceil(pts.length / 12) === 0) doc.text(p.p, X(i) - 10, y0 + ch + 9); });
    const fi = pts.findIndex(p => p.f);
    doc.setFillColor(254, 243, 199);
    for (let i = fi; i < pts.length - 1 && fi >= 0; i++) {
      const a: any = pts[i], b: any = pts[i + 1];
      doc.triangle(X(i), Y(a.hi), X(i + 1), Y(b.hi), X(i + 1), Y(b.lo), 'F'); doc.triangle(X(i), Y(a.hi), X(i), Y(a.lo), X(i + 1), Y(b.lo), 'F');
    }
    doc.setLineWidth(1.2);
    for (let i = 0; i < pts.length - 1; i++) {
      const toF = pts[i + 1].f;
      if (toF) doc.setDrawColor(217, 119, 6); else doc.setDrawColor(5, 150, 105);
      doc.line(X(i), Y(pts[i].v), X(i + 1), Y(pts[i + 1].v));
    }
    doc.setLineWidth(0.5);
    y = y0 + ch + 22;
  };
  doc.setFillColor(12, 35, 64); doc.rect(0, 0, W, 58, 'F');
  doc.setTextColor(255, 255, 255); doc.setFontSize(15); doc.text('Enterprise Planning & Intelligence Report', 30, 26);
  doc.setFontSize(9); doc.text(txt(`${s.context.companyCode} ${s.context.companyName} - ${s.context.systemId} client ${s.context.client} - as of ${fd(s.context.asOf)} - snapshot ${s.id}`), 30, 44);
  doc.setTextColor(0, 0, 0); y = 76;
  doc.setFontSize(8); doc.text(doc.splitTextToSize(txt(`Data natures: ${Object.values(NATURE_TEXT).join(' | ')}`), W - 60), 30, y); y += 26;
  table(x.info); table(x.domainStatus, 20); table(x.kpis, 80);
  ['sales_revenue', 'fin_net', 'proc_spend', 'wf_headcount'].forEach(id => { const f = s.forecasts.find(z => z.seriesId === id); if (f) chart(f); });
  table(x.findings, 60, 6);
  if (scenarios.length) { table(x.scenarioTable, 100); table(x.drivers); }
  x.forecasts.forEach(f => table(f, 40));
  x.tables.forEach(t => table(t, 30));
  table(x.lineage, 300, 5.5);
  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) { doc.setPage(i); doc.setFontSize(7); doc.setTextColor(100, 116, 139); doc.text(txt(`Generated ${new Date().toISOString()} - SAP MINDS Enterprise Planning - page ${i}/${pages}`), 30, H - 14); }
  return Buffer.from(doc.output('arraybuffer'));
}

export async function buildReport(s: Snapshot, scenarios: Scenario[], format: ReportFormat): Promise<{ data: Buffer; mime: string; filename: string }> {
  const base = fileBase(s);
  if (format === 'xlsx') return { data: await xlsx(s, scenarios), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: `${base}.xlsx` };
  if (format === 'docx') return { data: docx(s, scenarios), mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', filename: `${base}.docx` };
  return { data: pdf(s, scenarios), mime: 'application/pdf', filename: `${base}.pdf` };
}

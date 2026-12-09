import React, { useMemo, useRef, useState } from 'react';
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Cell, PieChart, Pie, Legend } from 'recharts';
import { captureCharts, downloadKpiDocx, downloadKpiPdf, downloadKpiXlsx, type KpiExportData } from './kpiReportExport';

type Cat = { id: number; label: string; short: string; color: string };
const pct = (v: number | null | undefined) => (v === null || v === undefined ? 'n/a' : `${v}%`);
const num = (v: number | null | undefined) => (v === null || v === undefined ? 'n/a' : v.toLocaleString('en-US'));
const TABS = ['Overview', 'Process Flow', 'Comparison', 'Customizations', 'Risk Heatmap', 'Verification', 'Methodology'] as const;
type Tab = typeof TABS[number];

export const ProcessFitToStandardCard: React.FC<{ data: any }> = ({ data }) => {
  const [tab, setTab] = useState<Tab>('Overview');
  const [flow, setFlow] = useState<'AS-IS' | 'TO-BE'>('AS-IS');
  const [exporting, setExporting] = useState('');
  const chartsRef = useRef<HTMLDivElement>(null);
  const cats: Cat[] = data.categories || [];
  const catOf = (k: number) => cats.find(c => c.id === k) || { id: k, label: String(k), short: String(k), color: '#64748b' };
  const steps: any[] = data.steps || [];
  const units: any[] = data.units || [];
  const s = data.scores || {};

  const coverageBars = steps.filter(x => x.used !== false).map(x => ({ name: x.name, value: x.coverage ?? 0, verified: x.coverage !== null, fill: x.coverage === null ? '#cbd5e1' : catOf(x.category).color }));
  const catShare = cats.map(c => ({ name: c.short, value: units.filter(u => u.category === c.id).length, fill: c.color })).filter(x => x.value > 0);

  const exportData = (): KpiExportData => ({
    title: `Process Fit-to-Standard \u2014 ${data.process.name}`,
    subtitle: `${data.ecc.label} \u2192 S/4HANA ${data.deployment} (${data.s4.label} ${data.s4.release || ''})`,
    tiles: [
      { label: 'Overall S/4HANA coverage (weighted)', value: pct(s.overallCoverage) }, { label: 'ECC standard / custom process', value: `${pct(s.eccStandardPct)} / ${pct(s.eccCustomPct)}` },
      { label: 'Partial fit', value: pct(s.partialPct) }, { label: 'Functional gap', value: pct(s.gapPct) }, { label: 'Elimination potential', value: pct(s.eliminationPct) },
      { label: 'Clean Core readiness', value: pct(s.cleanCore) }, { label: 'Complexity', value: `${s.complexity} (${s.risk})` }, { label: 'Analysis confidence', value: pct(s.confidence) }
    ],
    top: { title: 'Fit coverage by process step (%)', valueLabel: 'Coverage %', items: coverageBars.map(b => ({ name: b.name, value: b.value })) },
    share: { title: 'Implementation units by classification', valueLabel: 'Units', slices: catShare.map(c => ({ name: c.name, value: c.value })) },
    insights: steps.map(x => `${x.name}: ${x.used === false ? 'not used' : pct(x.coverage)} \u2014 ${x.recommendation}`),
    note: `Read-only live discovery; ${units.length} units, independently verified. Unverified items are reported separately and not counted as covered or uncovered.`,
    meta: { scope: `${data.process.name} fit-to-standard`, totalRecords: units.length, recordLabel: 'implementation units', filters: [`Deployment: ${data.deployment}`], sourceSystem: `${data.ecc.label} / ${data.s4.label}`, dataTimestamp: data.generatedAt, detailShown: units.length },
    exportTable: {
      caption: 'Customization inventory',
      columns: [{ key: 'id', label: 'ID' }, { key: 'step', label: 'Step' }, { key: 'kind', label: 'Type' }, { key: 'object', label: 'Object' }, { key: 'text', label: 'Description' }, { key: 'sapObject', label: 'SAP object / scope' }, { key: 'active', label: 'Status' }, { key: 'usage', label: 'Usage' }, { key: 's4Check', label: 'S/4HANA check' }, { key: 'classification', label: 'Classification' }, { key: 'basis', label: 'Basis' }, { key: 'rationale', label: 'Rationale' }],
      rows: units.map(u => ({ ...u, step: steps.find(x => x.id === u.stepId)?.name, classification: catOf(u.category).label }))
    }
  });
  const doExport = async (kind: 'PDF' | 'XLSX' | 'DOCX') => {
    setExporting(kind);
    try {
      const d = exportData();
      if (kind === 'XLSX') downloadKpiXlsx(d);
      else {
        const prev = tab;
        if (prev !== 'Overview') { setTab('Overview'); await new Promise(r => setTimeout(r, 400)); }
        const charts = await captureCharts(chartsRef.current);
        if (kind === 'PDF') downloadKpiPdf(d, charts); else downloadKpiDocx(d, charts);
        if (prev !== 'Overview') setTab(prev);
      }
    } finally { setExporting(''); }
  };

  return (
    <div className="mt-4 rounded-2xl border border-slate-200 bg-white shadow-lg overflow-hidden">
      <div className="bg-gradient-to-r from-[#0c2340] to-indigo-900 text-white p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="text-[10px] font-black uppercase tracking-widest text-indigo-300">Process Intelligence &amp; Fit-to-Standard</div>
            <div className="text-lg font-black">{data.process.name}{data.process.kind === 'Sub-process' && <span className="ml-2 text-[10px] font-bold px-2 py-0.5 rounded-full bg-white/15 align-middle">{data.process.module} sub-process{data.process.parents?.length ? ` of ${data.process.parents.join(' / ')}` : ''}</span>}</div>
            <div className="text-[11px] text-indigo-200">{data.ecc.label}{data.ecc.release ? ` (${data.ecc.release})` : ''} → S/4HANA {data.deployment}{data.deploymentStated ? '' : ' (not specified)'} • target {data.s4.label}{data.s4.release ? ` \u2022 ${data.s4.release}` : ''}</div>
            <div className="text-[10px] text-indigo-300 mt-1">Read-only live discovery • {new Date(data.generatedAt).toLocaleString()} • {data.durationSec}s • {data.reads?.length || 0} live reads</div>
          </div>
          <div className="flex gap-2">
            {(['PDF', 'XLSX', 'DOCX'] as const).map(k => (
              <button key={k} onClick={() => doExport(k)} disabled={!!exporting} className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-[11px] font-bold disabled:opacity-50">
                <i className={`fas ${k === 'PDF' ? 'fa-file-pdf' : k === 'XLSX' ? 'fa-file-excel' : 'fa-file-word'} mr-1`}></i>{exporting === k ? '...' : k === 'XLSX' ? 'Excel' : k === 'DOCX' ? 'Word' : 'PDF'}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-5 gap-2 p-3 bg-slate-50 border-b border-slate-200">
        {[
          ['S/4HANA coverage (weighted)', pct(s.overallCoverage), s.unverifiedSteps?.length ? `${s.unverifiedSteps.length} step(s) unverified` : 'all steps verified'],
          ['ECC standard / custom', `${pct(s.eccStandardPct)} / ${pct(s.eccCustomPct)}`, `${num(s.surroundingPrograms)} custom programs around the process`],
          ['Partial fit / gap', `${pct(s.partialPct)} / ${pct(s.gapPct)}`, 'of scored units'],
          ['Elimination potential', pct(s.eliminationPct), `of ${num(s.customUnits)} custom units`],
          ['Clean Core readiness', pct(s.cleanCore), ''],
          ['Complexity / risk', `${s.complexity} / ${s.risk}`, ''],
          ['Needs validation', num(s.unverifiedUnits), 'units (reported separately)'],
          ['Analysis confidence', pct(s.confidence), 'live reads succeeded'],
          ['Evidence completeness', pct(s.evidenceCompleteness), 'units Verified'],
          ['Effort saved', data.effort ? `${num(data.effort.savedHours)} h` : 'n/a', data.effort ? (data.effort.savedCost !== null ? `${num(data.effort.savedCost)} ${data.effort.currency}` : pct(data.effort.savedPct)) : 'supply effort rates']
        ].map(([l, v, h]) => (
          <div key={l} className="bg-white rounded-xl border border-slate-200 p-2">
            <div className="text-[9px] font-black uppercase tracking-wide text-slate-400">{l}</div>
            <div className="text-base font-black text-[#0c2340]">{v}</div>
            {h && <div className="text-[9px] text-slate-500">{h}</div>}
          </div>
        ))}
      </div>

      <div className="flex flex-wrap gap-1 px-3 pt-3 border-b border-slate-200">
        {TABS.map(t => (
          <button key={t} onClick={() => setTab(t)} className={`px-3 py-1.5 text-[11px] font-bold rounded-t-lg ${tab === t ? 'bg-[#0c2340] text-white' : 'text-slate-600 hover:bg-slate-100'}`}>{t}</button>
        ))}
      </div>

      <div className="p-3">
        <div className="flex flex-wrap gap-2 mb-3">
          {cats.map(c => <span key={c.id} className="text-[9px] font-bold px-2 py-0.5 rounded-full text-white" style={{ background: c.color }}>{c.id}. {c.short}</span>)}
          <span className="text-[9px] font-bold px-2 py-0.5 rounded-full bg-slate-200 text-slate-600">Not used in ECC</span>
        </div>

        {tab === 'Overview' && (
          <div>
            {data.executiveSummary && <p className="text-sm text-slate-700 mb-3"><b>Executive summary (AI, Inferred):</b> {data.executiveSummary}</p>}
            <div ref={chartsRef} className="grid md:grid-cols-2 gap-3">
              <div className="border border-slate-200 rounded-xl p-2">
                <div className="text-[11px] font-black text-slate-600 mb-1">Fit coverage by process step (%)</div>
                <ResponsiveContainer width="100%" height={Math.max(220, coverageBars.length * 26)}>
                  <BarChart data={coverageBars} layout="vertical" margin={{ left: 10, right: 20 }}>
                    <CartesianGrid strokeDasharray="3 3" />
                    <XAxis type="number" domain={[0, 100]} tick={{ fontSize: 10 }} />
                    <YAxis type="category" dataKey="name" width={150} tick={{ fontSize: 10 }} />
                    <Tooltip formatter={(v: any, _n: any, p: any) => (p?.payload?.verified ? `${v}%` : 'not verifiable')} />
                    <Bar dataKey="value">{coverageBars.map((b, i) => <Cell key={i} fill={b.fill} />)}</Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
              <div className="border border-slate-200 rounded-xl p-2">
                <div className="text-[11px] font-black text-slate-600 mb-1">Implementation units by classification</div>
                <ResponsiveContainer width="100%" height={260}>
                  <PieChart>
                    <Pie data={catShare} dataKey="value" nameKey="name" outerRadius={90} label={(p: any) => `${p.name} ${p.value}`}>{catShare.map((c, i) => <Cell key={i} fill={c.fill} />)}</Pie>
                    <Tooltip /><Legend wrapperStyle={{ fontSize: 10 }} />
                  </PieChart>
                </ResponsiveContainer>
              </div>
            </div>
            <div className="mt-3 text-[11px] text-slate-600">
              <b>Agents activated:</b> {(data.agents || []).map((a: any) => `${a.agent} (${a.steps ? `${a.steps} step${a.steps > 1 ? 's' : ''}, ` : ''}${a.reads} own reads${a.failed ? `, ${a.failed} failed` : ''})`).join(' \u2022 ')}
            </div>
            {s.unverifiedSteps?.length > 0 && <div className="mt-2 text-[11px] text-violet-700"><b>Unverified steps (excluded from coverage):</b> {s.unverifiedSteps.join(', ')}</div>}
            {s.notUsedSteps?.length > 0 && <div className="mt-1 text-[11px] text-slate-500"><b>Not used in ECC:</b> {s.notUsedSteps.join(', ')}</div>}
          </div>
        )}

        {tab === 'Process Flow' && <ProcessFlow steps={steps} mode={flow} setMode={setFlow} catOf={catOf} />}

        {tab === 'Comparison' && (
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead><tr className="bg-slate-100 text-slate-600">{['Process step', 'ECC implementation', 'S/4HANA alternative', 'Fit coverage', 'Classification', 'Recommendation'].map(h => <th key={h} className="text-left p-2 font-black">{h}</th>)}</tr></thead>
              <tbody>
                {steps.map(x => (
                  <tr key={x.id} className="border-t border-slate-100 align-top">
                    <td className="p-2 font-bold">{x.name}<div className="text-[9px] text-slate-400">{x.agentName}</div></td>
                    <td className="p-2">{x.eccImplementation}<div className="text-[9px] text-slate-400">{x.volumes.map((v: any) => `${v.label}: ${num(v.count)}${v.truncated ? '+' : ''}`).join('; ')}</div></td>
                    <td className="p-2">{x.s4Alternative}<div className="text-[9px] text-slate-400">{x.s4Evidence}</div></td>
                    <td className="p-2 font-black">{x.used === false ? 'Not used' : pct(x.coverage)}</td>
                    <td className="p-2"><span className="px-2 py-0.5 rounded-full text-white text-[9px] font-bold" style={{ background: x.used === false ? '#94a3b8' : catOf(x.category).color }}>{x.used === false ? 'Not used' : catOf(x.category).short}</span></td>
                    <td className="p-2">{x.recommendation}{x.aiRecommendation && <div className="text-[10px] text-indigo-700 mt-1"><b>AI (Inferred):</b> {x.aiRecommendation}</div>}{x.aiPurpose && <div className="text-[10px] text-slate-500 mt-1"><b>Purpose:</b> {x.aiPurpose}</div>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {tab === 'Customizations' && <Inventory units={units} steps={steps} catOf={catOf} cats={cats} />}

        {tab === 'Risk Heatmap' && <Heatmap steps={steps} />}

        {tab === 'Verification' && (
          <div className="space-y-3">
            <SimpleTable cols={[['check', 'Check'], ['result', 'Result'], ['status', 'Status']]} rows={data.verification || []} />
            {(data.dependencies || []).length > 0 && <><div className="text-[11px] font-black text-slate-600">Cross-functional dependencies</div><SimpleTable cols={[['object', 'Custom program'], ['steps', 'Process steps'], ['agents', 'Agents'], ['tables', 'Tables']]} rows={data.dependencies} limit={50} /></>}
            {(data.errors || []).length > 0 && <><div className="text-[11px] font-black text-rose-600">Reads not completed (Requires Validation)</div><SimpleTable cols={[['agent', 'Agent'], ['step', 'Read'], ['error', 'System message']]} rows={data.errors} /></>}
            <div className="text-[11px] font-black text-slate-600">Agent execution log</div>
            <SimpleTable cols={[['agent', 'Agent'], ['source', 'Source'], ['result', 'Result'], ['ms', 'ms']]} rows={data.reads || []} limit={200} />
          </div>
        )}

        {tab === 'Methodology' && (
          <div className="space-y-3">
            <SimpleTable cols={[['0', 'Measure'], ['1', 'Formula']]} rows={(data.formulas || []).map((f: string[]) => ({ 0: f[0], 1: f[1] }))} />
            {data.effort && <SimpleTable cols={[['k', 'Effort item'], ['v', 'Value']]} rows={[{ k: 'Baseline (1:1 redevelopment)', v: `${num(data.effort.baselineHours)} h` }, { k: 'Fit-to-standard target', v: `${num(data.effort.targetHours)} h` }, { k: 'Saved', v: `${num(data.effort.savedHours)} h (${pct(data.effort.savedPct)})` }, { k: 'Saved cost', v: data.effort.savedCost === null ? 'n/a' : `${num(data.effort.savedCost)} ${data.effort.currency}` }]} />}
          </div>
        )}
      </div>
    </div>
  );
};

const ProcessFlow: React.FC<{ steps: any[]; mode: 'AS-IS' | 'TO-BE'; setMode: (m: 'AS-IS' | 'TO-BE') => void; catOf: (k: number) => Cat }> = ({ steps, mode, setMode, catOf }) => {
  const lanes = useMemo(() => [...new Map(steps.map(s => [s.agent, s.agentName])).entries()], [steps]);
  const [open, setOpen] = useState<string | null>(null);
  const color = (s: any) => s.used === false ? '#94a3b8' : mode === 'TO-BE' ? (s.coverage === null ? '#7c3aed' : catOf(s.category).color) : (s.inProcessUnits ? '#ea580c' : '#16a34a');
  const asIsLabel = (s: any) => s.used === false ? 'Not used' : `${s.inProcessUnits ? `${s.inProcessUnits} active customization${s.inProcessUnits > 1 ? 's' : ''}` : 'Standard'}${s.programUnits ? ` \u2022 ${s.programUnits} custom programs` : ''}`;
  return (
    <div>
      <div className="flex items-center gap-2 mb-2">
        {(['AS-IS', 'TO-BE'] as const).map(m => <button key={m} onClick={() => setMode(m)} className={`px-3 py-1 rounded-lg text-[11px] font-bold ${mode === m ? 'bg-[#0c2340] text-white' : 'bg-slate-100 text-slate-600'}`}>{m === 'AS-IS' ? 'AS-IS (ECC)' : 'TO-BE (S/4HANA)'}</button>)}
        <span className="text-[10px] text-slate-500">{mode === 'AS-IS' ? 'Green = standard (no active in-process customization), orange = active exits/BAdIs/modifications/routines/forms, grey = not used' : 'Colored by classification; violet = not verifiable'}</span>
      </div>
      <div className="overflow-x-auto border border-slate-200 rounded-xl">
        <div className="grid" style={{ gridTemplateColumns: `170px repeat(${steps.length}, minmax(150px, 1fr))`, minWidth: 170 + steps.length * 150 }}>
          {lanes.map(([agent, name], li) => (
            <React.Fragment key={agent}>
              <div className={`p-2 text-[10px] font-black text-slate-600 border-r border-slate-200 flex items-center ${li % 2 ? 'bg-slate-50' : 'bg-white'} ${li ? 'border-t' : ''}`}>{name}</div>
              {steps.map((s, i) => (
                <div key={s.id} className={`p-2 relative ${li % 2 ? 'bg-slate-50' : 'bg-white'} ${li ? 'border-t border-slate-200' : ''}`}>
                  {s.agent === agent && (
                    <button onClick={() => setOpen(open === s.id ? null : s.id)} className="w-full text-left rounded-lg border-2 p-2 bg-white shadow-sm hover:shadow-md" style={{ borderColor: color(s) }}>
                      <div className="text-[9px] font-black" style={{ color: color(s) }}>{i + 1}. {mode === 'AS-IS' ? asIsLabel(s) : (s.used === false ? 'Not used' : `${pct(s.coverage)} \u2022 ${catOf(s.category).short}`)}</div>
                      <div className="text-[11px] font-bold text-slate-800">{s.name}</div>
                      <div className="text-[9px] text-slate-500 line-clamp-2">{mode === 'AS-IS' ? s.eccStandard : s.s4Alternative}</div>
                      {i < steps.length - 1 && <i className="fas fa-arrow-right absolute -right-1 top-1/2 -translate-y-1/2 text-slate-300 text-[10px]"></i>}
                    </button>
                  )}
                </div>
              ))}
            </React.Fragment>
          ))}
        </div>
      </div>
      {open && (() => {
        const s = steps.find(x => x.id === open);
        return (
          <div className="mt-2 border border-slate-200 rounded-xl p-3 text-[11px] bg-slate-50">
            <div className="font-black text-slate-700">{s.name} — {s.agentName}</div>
            <div><b>ECC:</b> {s.eccImplementation}</div>
            <div><b>Live volume:</b> {s.volumes.map((v: any) => `${v.label}: ${num(v.count)}${v.recent12m !== null ? ` (${num(v.recent12m)} in 12 months)` : ''}`).join('; ') || 'interface usage only'}</div>
            <div><b>S/4HANA:</b> {s.s4Alternative} — {s.s4Evidence}</div>
            <div><b>Units:</b> {Object.entries(s.counts).map(([k, v]) => `${catOf(Number(k)).short} ${v}`).join(', ') || 'none'}</div>
            <div><b>Recommendation:</b> {s.recommendation}</div>
          </div>
        );
      })()}
    </div>
  );
};

const Inventory: React.FC<{ units: any[]; steps: any[]; catOf: (k: number) => Cat; cats: Cat[] }> = ({ units, steps, catOf, cats }) => {
  const [step, setStep] = useState(''); const [kind, setKind] = useState(''); const [cat, setCat] = useState(''); const [q, setQ] = useState(''); const [page, setPage] = useState(0); const [open, setOpen] = useState<string | null>(null);
  const kinds = [...new Set(units.map(u => u.kind))];
  const rows = units.filter(u => (!step || u.stepId === step) && (!kind || u.kind === kind) && (!cat || String(u.category) === cat) && (!q || `${u.object} ${u.text} ${u.sapObject}`.toLowerCase().includes(q.toLowerCase())));
  const size = 25; const pages = Math.max(1, Math.ceil(rows.length / size));
  const sel = 'border border-slate-200 rounded-lg px-2 py-1 text-[11px]';
  return (
    <div>
      <div className="flex flex-wrap gap-2 mb-2">
        <select className={sel} value={step} onChange={e => { setStep(e.target.value); setPage(0); }}><option value="">All steps</option>{steps.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
        <select className={sel} value={kind} onChange={e => { setKind(e.target.value); setPage(0); }}><option value="">All types</option>{kinds.map(k => <option key={k}>{k}</option>)}</select>
        <select className={sel} value={cat} onChange={e => { setCat(e.target.value); setPage(0); }}><option value="">All classifications</option>{cats.map(c => <option key={c.id} value={c.id}>{c.short}</option>)}</select>
        <input className={sel} placeholder="Search object / text" value={q} onChange={e => { setQ(e.target.value); setPage(0); }} />
        <span className="text-[11px] text-slate-500 self-center">{rows.length.toLocaleString('en-US')} of {units.length.toLocaleString('en-US')} units</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-[11px]">
          <thead><tr className="bg-slate-100 text-slate-600">{['ID', 'Step', 'Type', 'Object', 'Description', 'Status / usage', 'Classification', 'Basis'].map(h => <th key={h} className="text-left p-2 font-black">{h}</th>)}</tr></thead>
          <tbody>
            {rows.slice(page * size, page * size + size).map(u => (
              <React.Fragment key={u.id}>
                <tr className="border-t border-slate-100 cursor-pointer hover:bg-slate-50" onClick={() => setOpen(open === u.id ? null : u.id)}>
                  <td className="p-2 text-slate-400">{u.id}</td>
                  <td className="p-2">{steps.find(s => s.id === u.stepId)?.name}</td>
                  <td className="p-2">{u.kind}</td>
                  <td className="p-2 font-mono font-bold">{u.object}</td>
                  <td className="p-2">{u.text || <span className="text-slate-400">not documented</span>}</td>
                  <td className="p-2">{u.active}{u.usage ? ` \u2022 ${u.usage}` : ''}</td>
                  <td className="p-2"><span className="px-2 py-0.5 rounded-full text-white text-[9px] font-bold" style={{ background: catOf(u.category).color }}>{catOf(u.category).short}</span></td>
                  <td className="p-2">{u.basis}</td>
                </tr>
                {open === u.id && (
                  <tr className="bg-slate-50"><td colSpan={8} className="p-3 text-[11px] space-y-0.5">
                    <div><b>SAP object / scope:</b> {u.sapObject}</div>
                    <div><b>Last changed:</b> {u.lastChanged || 'n/a'} • <b>Evidence:</b> {u.source}</div>
                    <div><b>S/4HANA check:</b> {u.s4Check}</div>
                    <div><b>Classification:</b> {catOf(u.category).label} — {u.rationale}</div>
                    <div><b>Verification:</b> {u.verification}</div>
                    {u.steps?.length > 1 && <div><b>Also used in:</b> {u.steps.map((id: string) => steps.find(s => s.id === id)?.name).join(', ')}</div>}
                  </td></tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center gap-2 mt-2 text-[11px]">
        <button disabled={page === 0} onClick={() => setPage(p => p - 1)} className="px-2 py-1 rounded bg-slate-100 disabled:opacity-40">Prev</button>
        <span>Page {page + 1} / {pages}</span>
        <button disabled={page >= pages - 1} onClick={() => setPage(p => p + 1)} className="px-2 py-1 rounded bg-slate-100 disabled:opacity-40">Next</button>
      </div>
    </div>
  );
};

const Heatmap: React.FC<{ steps: any[] }> = ({ steps }) => {
  const cols: [string, (s: any) => number][] = [
    ['Criticality (weight)', s => s.weight], ['Custom units', s => s.customUnits], ['Redevelop', s => s.counts[5] || 0], ['Extension', s => s.counts[4] || 0],
    ['Partial', s => s.counts[3] || 0], ['Needs validation', s => s.unverifiedUnits], ['Coverage gap %', s => (s.coverage === null ? 0 : 100 - s.coverage)]
  ];
  const max = cols.map(([, f]) => Math.max(1e-9, ...steps.map(f)));
  const shade = (v: number, m: number) => { const a = Math.min(1, v / m); return `rgba(220, 38, 38, ${0.08 + a * 0.75})`; };
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[11px]">
        <thead><tr className="bg-slate-100 text-slate-600"><th className="text-left p-2 font-black">Step</th>{cols.map(([h]) => <th key={h} className="p-2 font-black">{h}</th>)}<th className="p-2 font-black">Risk</th></tr></thead>
        <tbody>
          {steps.map(s => (
            <tr key={s.id} className="border-t border-white">
              <td className="p-2 font-bold">{s.name}</td>
              {cols.map(([h, f], i) => { const v = f(s); return <td key={h} className="p-2 text-center font-bold" style={{ background: shade(v, max[i]), color: v / max[i] > 0.6 ? '#fff' : '#1f2937' }}>{h === 'Criticality (weight)' ? v.toFixed(2) : Math.round(v).toLocaleString('en-US')}</td>; })}
              <td className="p-2 text-center font-black" style={{ color: s.risk === 'High' ? '#dc2626' : s.risk === 'Medium' ? '#d97706' : '#16a34a' }}>{s.risk}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="text-[10px] text-slate-500 mt-1">Darker = higher relative to the other steps. Criticality is log10(1 + live document volume).</div>
    </div>
  );
};

const SimpleTable: React.FC<{ cols: [string, string][]; rows: any[]; limit?: number }> = ({ cols, rows, limit }) => (
  <div className="overflow-x-auto">
    <table className="w-full text-[11px]">
      <thead><tr className="bg-slate-100 text-slate-600">{cols.map(([, l]) => <th key={l} className="text-left p-2 font-black">{l}</th>)}</tr></thead>
      <tbody>{(limit ? rows.slice(0, limit) : rows).map((r, i) => <tr key={i} className="border-t border-slate-100 align-top">{cols.map(([k]) => <td key={k} className={`p-2 ${r[k] === 'Failed' ? 'text-rose-600 font-bold' : r[k] === 'Warning' ? 'text-amber-600 font-bold' : r[k] === 'Passed' ? 'text-emerald-600 font-bold' : ''}`}>{String(r[k] ?? '')}</td>)}</tr>)}</tbody>
    </table>
    {limit && rows.length > limit && <div className="text-[10px] text-slate-500 mt-1">{rows.length - limit} more rows are in the Word report.</div>}
  </div>
);

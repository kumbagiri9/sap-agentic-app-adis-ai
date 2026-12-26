import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ResponsiveContainer, ComposedChart, Line, Area, XAxis, YAxis, Tooltip, Legend, CartesianGrid, BarChart, Bar, ReferenceLine } from 'recharts';
import type { ActionProposal, AgentFinding, DataNature, DomainId, DomainResult, ForecastResult, LineageRef, PlanningPolicy, Scenario, Series, Snapshot } from '../../services/planning/planningTypes';
import { DOMAIN_LABELS } from '../../services/planning/planningTypes';

type Session = { role: string; user: string; permissions: string[]; policy: PlanningPolicy; systems: { id: string; type: string; description: string; client: string; writeEnabled: boolean }[] };
type Tab = 'overview' | 'planning' | 'scenarios' | 'agents' | 'execution' | 'governance';

const NATURE_STYLE: Record<DataNature, string> = {
  ACTUAL: 'bg-emerald-100 text-emerald-800 border-emerald-300',
  PLAN: 'bg-blue-100 text-blue-800 border-blue-300',
  FORECAST: 'bg-amber-100 text-amber-800 border-amber-300',
  SIMULATION: 'bg-violet-100 text-violet-800 border-violet-300'
};
const NATURE_HELP: Record<DataNature, string> = {
  ACTUAL: 'Read live from the connected SAP system',
  PLAN: 'Plan data stored in SAP (ACDOCP plan line items / MRP planned orders)',
  FORECAST: 'Deterministic statistical projection — not a transaction',
  SIMULATION: 'What-if result — never posted to SAP'
};
const SEV_STYLE: Record<string, string> = { high: 'bg-red-600 text-white', medium: 'bg-orange-500 text-white', low: 'bg-yellow-400 text-slate-900', info: 'bg-slate-200 text-slate-700' };
const fmt = (v: number | null | undefined, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toLocaleString('en-US', { maximumFractionDigits: d }));
const fd = (d: string) => (/^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : d);
const today = () => new Date().toISOString().slice(0, 10);

export const NatureBadge: React.FC<{ n: DataNature }> = ({ n }) => (
  <span title={NATURE_HELP[n]} className={`inline-block px-1.5 py-0.5 rounded border text-[9px] font-black tracking-wider ${NATURE_STYLE[n]}`}>{n}</span>
);

const card = 'bg-white rounded-xl border border-slate-200 shadow-sm';
const label = 'text-[10px] font-black uppercase tracking-widest text-slate-500';
const field = 'w-full border border-slate-200 rounded-lg px-2 py-1.5 text-sm bg-white';
const btn = 'px-3 py-1.5 rounded-lg text-xs font-bold disabled:opacity-50 disabled:cursor-not-allowed';

export const EnterprisePlanningWorkspace: React.FC<{ userRole: string }> = ({ userRole }) => {
  const headers = useMemo(() => ({ 'Content-Type': 'application/json', 'x-user-role': userRole }), [userRole]);
  const api = useCallback(async (url: string, init?: RequestInit) => {
    const res = await fetch(url, { ...init, headers: { ...headers, ...(init?.headers || {}) } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    return data;
  }, [headers]);

  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Tab>('overview');
  const [systemId, setSystemId] = useState('');
  const [companyCodes, setCompanyCodes] = useState<{ code: string; name: string; currency: string }[]>([]);
  const [form, setForm] = useState({ companyCode: '', asOf: today(), historyMonths: '24', horizonMonths: '6', planCategory: '', fiscalYear: String(new Date().getFullYear()), serviceLevel: '0.95', plant: '' });
  const [options, setOptions] = useState<{ categories: { category: string; years: string[]; rows: number }[]; plants: { WERKS: string; NAME1: string }[]; materialTypes: { code: string; text: string }[]; errors: string[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [log, setLog] = useState<{ at: string; agent: string; message: string }[]>([]);
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [compare, setCompare] = useState<string[]>([]);
  const [actions, setActions] = useState<ActionProposal[]>([]);
  const [busy, setBusy] = useState('');
  const can = (p: string) => !!session?.permissions.includes(p);

  useEffect(() => {
    setSession(null); setError('');
    api('/api/planning/session').then((s: Session) => {
      setSession(s);
      setSystemId(prev => prev || s.systems.find(x => x.type !== 'ECC')?.id || s.systems[0]?.id || '');
    }).catch(e => setError(e.message));
  }, [api]);

  useEffect(() => {
    if (!systemId || !session) return;
    setCompanyCodes([]); setOptions(null);
    api(`/api/planning/options?system=${encodeURIComponent(systemId)}`).then(r => setCompanyCodes(r.companyCodes || [])).catch(e => setError(e.message));
  }, [systemId, session, api]);

  useEffect(() => {
    if (!systemId || !form.companyCode) return;
    setOptions(null);
    api(`/api/planning/options?system=${encodeURIComponent(systemId)}&companyCode=${encodeURIComponent(form.companyCode)}`).then(setOptions).catch(e => setError(e.message));
  }, [systemId, form.companyCode, api]);

  const refreshLists = useCallback(async () => {
    try {
      const [sc, ac] = await Promise.all([api('/api/planning/scenarios'), api('/api/planning/actions')]);
      setScenarios(sc); setActions(ac);
    } catch (e: any) { setError(e.message); }
  }, [api]);
  useEffect(() => { if (session) refreshLists(); }, [session, refreshLists]);

  const loadSnapshot = async () => {
    setLoading(true); setError(''); setLog([]);
    try {
      const res = await fetch('/api/planning/snapshot', { method: 'POST', headers, body: JSON.stringify({ systemId, ...form, asOf: form.asOf.replace(/-/g, ''), historyMonths: Number(form.historyMonths), horizonMonths: Number(form.horizonMonths), serviceLevel: Number(form.serviceLevel) }) });
      if (!res.ok || !res.body) { const d = await res.json().catch(() => ({})); throw new Error(d.error || `HTTP ${res.status}`); }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n'); buf = lines.pop() || '';
        for (const l of lines.filter(Boolean)) {
          const m = JSON.parse(l);
          if (m.type === 'log') setLog(x => [...x, m]);
          if (m.type === 'result') { setSnap(m.snapshot); setCompare([]); }
          if (m.type === 'error') throw new Error(m.error);
        }
      }
    } catch (e: any) { setError(e.message); }
    finally { setLoading(false); refreshLists(); }
  };

  const download = async (format: 'pdf' | 'xlsx' | 'docx') => {
    if (!snap) return;
    setBusy(format);
    try {
      const res = await fetch(`/api/planning/snapshots/${snap.id}/report?format=${format}&scenarios=${compare.join(',')}`, { headers });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || `HTTP ${res.status}`); }
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || `planning.${format}`;
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } catch (e: any) { setError(e.message); } finally { setBusy(''); }
  };

  if (error && !session) return <div className="p-8"><div className="bg-red-50 border border-red-200 text-red-800 rounded-xl p-4 text-sm"><i className="fas fa-lock mr-2"></i>{error}</div></div>;
  if (!session) return <div className="p-8 text-sm text-slate-500"><i className="fas fa-spinner fa-spin mr-2"></i>Loading Enterprise Planning &amp; Intelligence...</div>;

  const snapScenarios = snap ? scenarios.filter(s => s.snapshotId === snap.id) : [];
  const sys = session.systems.find(s => s.id === systemId);

  return (
    <div className="max-w-7xl mx-auto p-4 md:p-6 space-y-4" id="enterprise-planning-workspace">
      <div className="bg-gradient-to-r from-[#0c2340] to-indigo-900 text-white rounded-2xl p-4 flex flex-wrap gap-3 items-center justify-between">
        <div>
          <div className="text-[10px] font-black uppercase tracking-widest text-indigo-300">Enterprise Planning &amp; Intelligence</div>
          <div className="text-lg font-black">Unified planning on live SAP actuals</div>
          <div className="text-[11px] text-indigo-200">Role {session.role}{session.user ? ` (${session.user})` : ''} · permissions: {session.permissions.join(', ') || 'none'} · policy v{session.policy.version}</div>
        </div>
        <div className="flex flex-wrap gap-1.5 items-center">
          {(['ACTUAL', 'PLAN', 'FORECAST', 'SIMULATION'] as DataNature[]).map(n => <NatureBadge key={n} n={n} />)}
          {snap && (['pdf', 'xlsx', 'docx'] as const).map(f => (
            <button key={f} onClick={() => download(f)} disabled={!!busy} className={`${btn} bg-white/10 hover:bg-white/20 text-white ml-1`} title={compare.length ? `Includes ${compare.length} selected scenario(s)` : 'Select scenarios on the Scenarios tab to include them'}>
              <i className={`fas ${busy === f ? 'fa-spinner fa-spin' : f === 'pdf' ? 'fa-file-pdf' : f === 'xlsx' ? 'fa-file-excel' : 'fa-file-word'} mr-1`}></i>{f === 'pdf' ? 'PDF' : f === 'xlsx' ? 'Excel' : 'Word'}
            </button>
          ))}
        </div>
      </div>

      <div className={`${card} p-3`}>
        <div className="grid grid-cols-2 md:grid-cols-5 lg:grid-cols-10 gap-2 items-end">
          <div className="col-span-2 md:col-span-1 lg:col-span-1"><div className={label}>SAP system</div>
            <select className={field} value={systemId} onChange={e => { setSystemId(e.target.value); setForm(f => ({ ...f, companyCode: '', planCategory: '', plant: '' })); setSnap(null); }}>
              {session.systems.map(s => <option key={s.id} value={s.id}>{s.id} ({s.type}, {s.client})</option>)}
            </select></div>
          <div className="col-span-2"><div className={label}>Company code (live T001)</div>
            <select className={field} value={form.companyCode} onChange={e => setForm(f => ({ ...f, companyCode: e.target.value, planCategory: '', plant: '' }))}>
              <option value="">{companyCodes.length ? 'Select…' : 'Reading live list…'}</option>
              {companyCodes.map(c => <option key={c.code} value={c.code}>{c.code} — {c.name} ({c.currency})</option>)}
            </select></div>
          <div><div className={label}>As of</div><input type="date" className={field} max={today()} value={form.asOf} onChange={e => setForm(f => ({ ...f, asOf: e.target.value }))} /></div>
          <div><div className={label}>History (mo)</div><input className={field} value={form.historyMonths} onChange={e => setForm(f => ({ ...f, historyMonths: e.target.value.replace(/\D/g, '') }))} /></div>
          <div><div className={label}>Horizon (mo)</div><input className={field} value={form.horizonMonths} onChange={e => setForm(f => ({ ...f, horizonMonths: e.target.value.replace(/\D/g, '') }))} /></div>
          <div><div className={label}>Plan category</div>
            <select className={field} value={form.planCategory} onChange={e => { const c = options?.categories.find(x => x.category === e.target.value); setForm(f => ({ ...f, planCategory: e.target.value, fiscalYear: c?.years.includes(f.fiscalYear) ? f.fiscalYear : c?.years[0] || f.fiscalYear })); }} disabled={!options?.categories.length}>
              <option value="">{options ? (options.categories.length ? 'None' : 'No plan data') : '—'}</option>
              {options?.categories.map(c => <option key={c.category} value={c.category}>{c.category} ({c.rows} lines)</option>)}
            </select></div>
          <div><div className={label}>Fiscal year</div>
            <select className={field} value={form.fiscalYear} onChange={e => setForm(f => ({ ...f, fiscalYear: e.target.value }))}>
              {[...new Set([form.fiscalYear, ...(options?.categories.find(c => c.category === form.planCategory)?.years || [])])].sort().reverse().map(y => <option key={y} value={y}>{y}</option>)}
            </select></div>
          <div><div className={label}>Plant (opt.)</div>
            <select className={field} value={form.plant} onChange={e => setForm(f => ({ ...f, plant: e.target.value }))}>
              <option value="">Auto</option>
              {options?.plants.map(p => <option key={p.WERKS} value={p.WERKS}>{p.WERKS} {p.NAME1}</option>)}
            </select></div>
          <div><div className={label}>Service level</div><input className={field} value={form.serviceLevel} onChange={e => setForm(f => ({ ...f, serviceLevel: e.target.value.replace(/[^0-9.]/g, '') }))} /></div>
          <div className="col-span-2 md:col-span-1">
            <button onClick={loadSnapshot} disabled={!form.companyCode || loading || !can('model')} className={`${btn} w-full bg-[#0c2340] text-white hover:bg-indigo-900 py-2`} id="planning-load-btn">
              <i className={`fas ${loading ? 'fa-spinner fa-spin' : 'fa-bolt'} mr-1`}></i>{loading ? 'Reading SAP…' : 'Load live data'}
            </button>
          </div>
        </div>
        {options?.errors.length ? <div className="text-[11px] text-amber-700 mt-2">{options.errors.join(' ')}</div> : null}
        {sys && !sys.writeEnabled && <div className="text-[11px] text-slate-500 mt-1"><i className="fas fa-circle-info mr-1"></i>{sys.id} is configured read-only: recommendations can be reviewed but not executed.</div>}
      </div>

      {error && <div className="bg-red-50 border border-red-200 text-red-800 rounded-xl p-3 text-sm flex justify-between"><span><i className="fas fa-triangle-exclamation mr-2"></i>{error}</span><button onClick={() => setError('')}><i className="fas fa-xmark"></i></button></div>}

      {(loading || (log.length > 0 && !snap)) && <AgentLog log={log} live={loading} />}

      <div className="flex flex-wrap gap-1 border-b border-slate-200">
        {([['overview', 'Overview', 'fa-gauge-high'], ['planning', 'Planning', 'fa-layer-group'], ['scenarios', 'What-if Scenarios', 'fa-code-branch'], ['agents', 'AI Agents', 'fa-robot'], ['execution', 'Planning-to-Execution', 'fa-circle-check'], ['governance', 'Governance', 'fa-shield-halved']] as [Tab, string, string][]).map(([id, l, ic]) => (
          <button key={id} onClick={() => setTab(id)} className={`px-3 py-2 text-xs font-black uppercase tracking-tight border-b-2 -mb-px ${tab === id ? 'border-[#0c2340] text-[#0c2340]' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>
            <i className={`fas ${ic} mr-1.5`}></i>{l}{id === 'agents' && snap ? ` (${snap.findings.length})` : ''}{id === 'execution' && actions.filter(a => a.status === 'Pending approval').length ? ` (${actions.filter(a => a.status === 'Pending approval').length})` : ''}
          </button>
        ))}
      </div>

      {tab === 'governance' ? <GovernanceTab api={api} session={session} snap={snap} onPolicy={p => setSession(s => s ? { ...s, policy: p } : s)} />
        : tab === 'execution' ? <ExecutionTab api={api} session={session} actions={actions} refresh={refreshLists} systemId={systemId} setError={setError} />
        : !snap ? <div className={`${card} p-8 text-center text-sm text-slate-500`}><i className="fas fa-database text-3xl text-slate-300 mb-3 block"></i>Select a company code and load live data. Actuals are read directly from {systemId || 'the connected SAP system'}; nothing is shown until SAP returns it.</div>
        : tab === 'overview' ? <OverviewTab snap={snap} log={log} />
        : tab === 'planning' ? <PlanningTab snap={snap} />
        : tab === 'scenarios' ? <ScenarioTab api={api} snap={snap} scenarios={snapScenarios} compare={compare} setCompare={setCompare} materialTypes={options?.materialTypes || []} can={can} refresh={refreshLists} setError={setError} />
        : <AgentsTab api={api} snap={snap} can={can} onProposed={() => { refreshLists(); setTab('execution'); }} setError={setError} />}
    </div>
  );
};

// ---------- shared pieces ----------
const AgentLog: React.FC<{ log: { at: string; agent: string; message: string }[]; live?: boolean }> = ({ log, live }) => (
  <div className={`${card} p-3`}>
    <div className={`${label} mb-2`}>{live ? <><i className="fas fa-circle text-emerald-500 animate-pulse mr-1"></i>Agents working (live)</> : 'Agent collaboration log'}</div>
    <div className="max-h-56 overflow-y-auto space-y-1 text-[11px] font-mono">
      {log.map((l, i) => <div key={i}><span className="text-slate-400">{l.at.slice(11, 19)}</span> <span className="font-bold text-indigo-800">[{l.agent}]</span> {l.message}</div>)}
    </div>
  </div>
);

const LineageChips: React.FC<{ ids: string[]; snap: Snapshot }> = ({ ids, snap }) => {
  const refs = ids.map(id => snap.lineage.find(l => l.id === id || `${snap.id}:${l.id}` === id)).filter(Boolean) as LineageRef[];
  if (!refs.length) return null;
  return <span className="inline-flex flex-wrap gap-1">{refs.map(r => <span key={r.id} title={`${r.purpose}\n${r.channel} on ${r.system}/${r.client}\n${r.rows} row(s), ${r.ms} ms${r.truncated ? ', TRUNCATED' : ''}\n\n${r.statement}`} className={`px-1 rounded text-[9px] font-mono border ${r.ok ? 'border-slate-300 text-slate-500' : 'border-red-300 text-red-600'} cursor-help`}>{r.id}</span>)}</span>;
};

const ForecastChart: React.FC<{ series: Series; forecast?: ForecastResult; height?: number }> = ({ series, forecast, height = 240 }) => {
  const data = [
    ...series.points.map(p => ({ period: p.period, actual: p.value, partial: p.partial })),
    ...(forecast?.status === 'ok' ? forecast.points.map(p => ({ period: p.period, forecast: p.value, band: [p.lower, p.upper] })) : [])
  ] as any[];
  if (forecast?.status === 'ok' && data.length > forecast.points.length) {
    const lastActual = series.points.filter(p => !p.partial).slice(-1)[0];
    const i = data.findIndex(d => d.period === lastActual?.period);
    if (i >= 0) data[i].forecast = data[i].actual;
  }
  return (
    <div data-kpi-chart={series.label}>
      <ResponsiveContainer width="100%" height={height}>
        <ComposedChart data={data} margin={{ top: 8, right: 12, left: 8, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
          <XAxis dataKey="period" tick={{ fontSize: 10 }} />
          <YAxis tick={{ fontSize: 10 }} tickFormatter={v => Math.abs(v) >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : Math.abs(v) >= 1e3 ? `${(v / 1e3).toFixed(0)}k` : String(v)} />
          <Tooltip formatter={(v: any, n: any) => [Array.isArray(v) ? `${fmt(v[0])} – ${fmt(v[1])}` : fmt(Number(v)), n]} />
          <Legend wrapperStyle={{ fontSize: 10 }} />
          {forecast?.status === 'ok' && <Area dataKey="band" name={`Forecast interval (${Math.round(forecast.intervalLevel * 100)}%)`} fill="#fde68a" stroke="none" fillOpacity={0.6} isAnimationActive={false} />}
          <Line dataKey="actual" name="Actual (live SAP)" stroke="#059669" strokeWidth={2} dot={{ r: 2 }} isAnimationActive={false} />
          {forecast?.status === 'ok' && <Line dataKey="forecast" name={`Forecast — ${forecast.method}`} stroke="#d97706" strokeWidth={2} strokeDasharray="6 4" dot={{ r: 2 }} isAnimationActive={false} />}
          <ReferenceLine y={0} stroke="#94a3b8" />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
};

const ForecastMeta: React.FC<{ f?: ForecastResult }> = ({ f }) => {
  if (!f) return null;
  if (f.status !== 'ok') return <div className="text-[11px] text-slate-500"><NatureBadge n="FORECAST" /> {f.message}</div>;
  const rel = f.reliability === 'high' ? 'text-emerald-700' : f.reliability === 'medium' ? 'text-amber-700' : 'text-red-700';
  return (
    <div className="text-[11px] text-slate-600 space-y-0.5">
      <div><NatureBadge n="FORECAST" /> <b>{f.method}</b> ({f.params}) · next {f.points.length} mo {f.measure === 'stock' ? 'end value' : 'total'} <b>{fmt(f.horizonTotal)} {f.unit}</b> · reliability <b className={rel}>{f.reliability}</b></div>
      <div className="text-slate-500">Method selection (hold-out sMAPE): {f.scores.map(s => `${s.method} ${s.smape === null ? 'n/a' : `${s.smape}%`}`).join(' · ')}</div>
      <div className="text-slate-400">{f.basis}</div>
    </div>
  );
};

const DataTableView: React.FC<{ t: DomainResult['tables'][number]; snap: Snapshot; max?: number }> = ({ t, snap, max = 25 }) => {
  const [all, setAll] = useState(false);
  const rows = all ? t.rows : t.rows.slice(0, max);
  return (
    <div className={`${card} p-3`}>
      <div className="flex items-center justify-between mb-2 gap-2"><div className="text-sm font-black text-slate-800">{t.title} <NatureBadge n={t.nature} /></div><LineageChips ids={t.lineage} snap={snap} /></div>
      <div className="overflow-x-auto"><table className="w-full text-[11px]">
        <thead><tr>{t.columns.map(c => <th key={c.key} className={`px-2 py-1 bg-slate-100 font-black text-slate-600 ${c.numeric ? 'text-right' : 'text-left'}`}>{c.label}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i} className="border-b border-slate-100">{t.columns.map(c => <td key={c.key} className={`px-2 py-1 ${c.numeric ? 'text-right tabular-nums' : ''}`}>{c.numeric && typeof r[c.key] === 'number' ? fmt(r[c.key] as number) : String(r[c.key] ?? '')}</td>)}</tr>)}</tbody>
      </table></div>
      {t.rows.length > max && <button onClick={() => setAll(a => !a)} className="text-[11px] text-indigo-700 font-bold mt-1">{all ? 'Show fewer' : `Show all ${t.rows.length} rows`}</button>}
      {t.truncated && <div className="text-[11px] text-amber-700">The live read reached its row cap; figures cover the returned rows only.</div>}
      {t.note && <div className="text-[10px] text-slate-500 mt-1">{t.note}</div>}
    </div>
  );
};

// ---------- Overview ----------
const OVERVIEW_SERIES = ['sales_revenue', 'fin_net', 'proc_spend', 'wf_headcount', 'fin_income', 'fin_expense', 'sales_intake', 'inv_consumption'];
const OverviewTab: React.FC<{ snap: Snapshot; log: { at: string; agent: string; message: string }[] }> = ({ snap, log }) => {
  const all = Object.values(snap.domains).filter(Boolean) as DomainResult[];
  const series = OVERVIEW_SERIES.map(id => all.flatMap(d => d.series).find(s => s.id === id)).filter(Boolean) as Series[];
  const [sel, setSel] = useState(series[0]?.id || '');
  const s = series.find(x => x.id === sel);
  const f = snap.forecasts.find(x => x.seriesId === sel);
  const tiles = all.flatMap(d => d.kpis.slice(0, 2).map(k => ({ ...k, domain: d.title })));
  const bud = snap.domains.budget;
  const failed = snap.lineage.filter(l => !l.ok).length;
  return (
    <div className="space-y-4">
      <div className="text-[11px] text-slate-500">Snapshot <b>{snap.id}</b> · {snap.context.systemId} client {snap.context.client} · {snap.context.companyCode} {snap.context.companyName} ({snap.context.currency}) · as of {fd(snap.context.asOf)} · {snap.lineage.length} live reads{failed ? <b className="text-red-600"> ({failed} failed)</b> : ' (all succeeded)'} in {(snap.durationMs / 1000).toFixed(1)} s</div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        {tiles.map(k => (
          <div key={`${k.domain}-${k.id}`} className={`${card} p-3`} title={`${k.formula}${k.note ? `\n${k.note}` : ''}`}>
            <div className="flex justify-between items-start gap-1"><div className="text-[10px] font-bold text-slate-500 leading-tight">{k.label}</div><NatureBadge n={k.nature} /></div>
            <div className="text-lg font-black text-slate-800 tabular-nums">{fmt(k.value)} <span className="text-[10px] text-slate-400 font-bold">{k.unit}</span></div>
            <div className="text-[9px] text-slate-400">{k.domain}</div>
          </div>
        ))}
      </div>
      <div className="grid md:grid-cols-3 gap-4">
        <div className={`${card} p-3 md:col-span-2`}>
          <div className="flex justify-between items-center mb-2 gap-2">
            <div className="text-sm font-black text-slate-800">Actual vs forecast</div>
            <select className="border border-slate-200 rounded-lg px-2 py-1 text-xs" value={sel} onChange={e => setSel(e.target.value)}>{series.map(x => <option key={x.id} value={x.id}>{x.label}</option>)}</select>
          </div>
          {s ? <><ForecastChart series={s} forecast={f} /><ForecastMeta f={f} />{s.note && <div className="text-[10px] text-slate-400">{s.note}</div>}<div className="mt-1"><LineageChips ids={s.lineage} snap={snap} /></div></> : <div className="text-sm text-slate-500">No time series returned by SAP for this context.</div>}
        </div>
        <div className={`${card} p-3`}>
          <div className="text-sm font-black text-slate-800 mb-2">Planning domains</div>
          <div className="space-y-1.5">
            {all.map(d => (
              <div key={d.domain} className="text-[11px] flex gap-2 items-start">
                <i className={`fas mt-0.5 ${d.status === 'ok' ? 'fa-circle-check text-emerald-600' : d.status === 'empty' ? 'fa-circle-minus text-slate-400' : d.status === 'unsupported' ? 'fa-ban text-slate-400' : 'fa-circle-xmark text-red-600'}`}></i>
                <div><b>{d.title}</b> <span className="text-slate-400">— {d.agent}</span>{d.message && <div className="text-slate-500">{d.message}</div>}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
      {bud?.status === 'ok' && bud.series.length === 2 && (
        <div className={`${card} p-3`}>
          <div className="text-sm font-black text-slate-800 mb-1">Plan vs actual by period — {snap.context.planCategory}, FY {snap.context.fiscalYear} <NatureBadge n="PLAN" /> <NatureBadge n="ACTUAL" /></div>
          <div data-kpi-chart="Plan vs actual">
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={bud.series[0].points.map((p, i) => ({ period: p.period, plan: p.value, actual: bud.series[1].points[i]?.value ?? 0 }))}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" /><XAxis dataKey="period" tick={{ fontSize: 10 }} /><YAxis tick={{ fontSize: 10 }} /><Tooltip formatter={(v: any) => fmt(Number(v))} /><Legend wrapperStyle={{ fontSize: 10 }} />
                <Bar dataKey="plan" name="Plan (SAP)" fill="#3b82f6" isAnimationActive={false} /><Bar dataKey="actual" name="Actual (SAP)" fill="#059669" isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
      <AgentLog log={snap.agentLog.length ? snap.agentLog : log} />
    </div>
  );
};

// ---------- Planning ----------
const PlanningTab: React.FC<{ snap: Snapshot }> = ({ snap }) => {
  const ids = Object.keys(snap.domains) as DomainId[];
  const [dom, setDom] = useState<DomainId>(ids[0]);
  const d = snap.domains[dom]!;
  return (
    <div className="grid md:grid-cols-5 gap-4">
      <div className="space-y-1">
        {ids.map(id => { const x = snap.domains[id]!; return (
          <button key={id} onClick={() => setDom(id)} className={`w-full text-left px-3 py-2 rounded-lg text-xs font-bold border ${dom === id ? 'bg-[#0c2340] text-white border-[#0c2340]' : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'}`}>
            {DOMAIN_LABELS[id]}<div className={`text-[9px] font-black uppercase ${dom === id ? 'text-indigo-200' : x.status === 'ok' ? 'text-emerald-600' : 'text-slate-400'}`}>{x.status}</div>
          </button>); })}
      </div>
      <div className="md:col-span-4 space-y-3">
        <div className={`${card} p-3`}>
          <div className="flex justify-between items-start gap-2"><div><div className="text-base font-black text-slate-800">{d.title}</div><div className="text-[11px] text-slate-500">{d.agent} · {d.lineage.length} live read(s)</div></div><LineageChips ids={d.lineage} snap={snap} /></div>
          {d.message && <div className={`mt-2 text-sm rounded-lg p-2 ${d.status === 'error' ? 'bg-red-50 text-red-800' : 'bg-slate-50 text-slate-700'}`}>{d.message}</div>}
          {d.notes.map((n, i) => <div key={i} className="text-[11px] text-slate-500 mt-1"><i className="fas fa-circle-info mr-1"></i>{n}</div>)}
        </div>
        {d.kpis.length > 0 && <div className="grid grid-cols-2 md:grid-cols-4 gap-2">{d.kpis.map(k => (
          <div key={k.id} className={`${card} p-3`}><div className="flex justify-between gap-1"><div className="text-[10px] font-bold text-slate-500">{k.label}</div><NatureBadge n={k.nature} /></div>
            <div className="text-base font-black tabular-nums">{fmt(k.value)} <span className="text-[10px] text-slate-400">{k.unit}</span></div>
            <div className="text-[9px] text-slate-400 leading-tight mt-1">{k.formula}</div>{k.note && <div className="text-[9px] text-slate-500">{k.note}</div>}<LineageChips ids={k.lineage} snap={snap} /></div>))}</div>}
        {d.series.map(s => (
          <div key={s.id} className={`${card} p-3`}>
            <div className="text-sm font-black text-slate-800 mb-1">{s.label} <NatureBadge n={s.nature} /> <span className="text-[10px] text-slate-400">{s.unit}</span></div>
            <ForecastChart series={s} forecast={snap.forecasts.find(f => f.seriesId === s.id)} height={200} />
            <ForecastMeta f={snap.forecasts.find(f => f.seriesId === s.id)} />
            {s.note && <div className="text-[10px] text-slate-400">{s.note}</div>}
          </div>
        ))}
        {d.tables.map(t => <DataTableView key={t.id} t={t} snap={snap} />)}
      </div>
    </div>
  );
};

// ---------- Scenarios ----------
const ScenarioTab: React.FC<{ api: (u: string, i?: RequestInit) => Promise<any>; snap: Snapshot; scenarios: Scenario[]; compare: string[]; setCompare: (f: (x: string[]) => string[]) => void; materialTypes: { code: string; text: string }[]; can: (p: string) => boolean; refresh: () => void; setError: (e: string) => void }> = ({ api, snap, scenarios, compare, setCompare, materialTypes, can, refresh, setError }) => {
  const [d, setD] = useState({ name: '', demand: '', elasticity: '', raw: '', rawTypes: [] as string[], suppliers: '', delay: '', hires: '', months: '' });
  const [running, setRunning] = useState(false);
  const suppliers = (snap.domains.procurement?.tables.find(t => t.id === 'proc_overdue_by_supplier')?.rows || []).slice(0, 12);
  const cur = snap.context.currency;
  const run = async () => {
    setRunning(true);
    try {
      const sc: Scenario = await api('/api/planning/scenarios', { method: 'POST', body: JSON.stringify({ snapshotId: snap.id, name: d.name, drivers: {
        demandChangePct: d.demand === '' ? null : Number(d.demand), procurementElasticity: d.elasticity === '' ? null : Number(d.elasticity),
        rawMaterialPriceChangePct: d.raw === '' ? null : Number(d.raw), rawMaterialTypes: d.rawTypes,
        supplierDelay: d.delay === '' ? null : { suppliers: d.suppliers.split(/[\s,;]+/).filter(Boolean), days: Number(d.delay) },
        hiringFreeze: d.hires === '' ? null : { plannedHires: Number(d.hires), months: Number(d.months) }
      } }) });
      setCompare(x => [...x, sc.id]); refresh();
    } catch (e: any) { setError(e.message); } finally { setRunning(false); }
  };
  const decide = async (id: string, decision: string) => {
    const comment = decision === 'submit' ? '' : window.prompt(`Comment for ${decision}`) ?? null;
    if (comment === null) return;
    try { await api(`/api/planning/scenarios/${id}/decide`, { method: 'POST', body: JSON.stringify({ decision, comment }) }); refresh(); } catch (e: any) { setError(e.message); }
  };
  const chosen = scenarios.filter(s => compare.includes(s.id));
  const metrics = [...new Set(chosen.flatMap(s => s.impacts.map(i => `${i.department}|${i.metric}|${i.unit}`)))];
  const num = (v: string, set: (s: string) => void, ph: string) => <input className={field} placeholder={ph} value={v} onChange={e => set(e.target.value.replace(/[^0-9.\-]/g, ''))} />;
  return (
    <div className="space-y-4">
      <div className={`${card} p-4 space-y-3`}>
        <div className="flex justify-between items-center"><div className="text-sm font-black text-slate-800">New what-if scenario <NatureBadge n="SIMULATION" /></div><div className="text-[11px] text-slate-500">Baseline: live actuals and forecasts of snapshot {snap.id}. Results are never posted to SAP.</div></div>
        <div><div className={label}>Scenario name</div><input className={field} value={d.name} onChange={e => setD({ ...d, name: e.target.value })} placeholder="e.g. Q1 downturn with supplier delay" /></div>
        <div className="grid md:grid-cols-4 gap-3">
          <div className="border border-slate-200 rounded-lg p-2 space-y-1"><div className={label}><i className="fas fa-chart-line mr-1"></i>Demand fluctuation</div>{num(d.demand, v => setD({ ...d, demand: v }), 'Demand change % (e.g. -15)')}{num(d.elasticity, v => setD({ ...d, elasticity: v }), 'Procurement elasticity (1 = proportional)')}</div>
          <div className="border border-slate-200 rounded-lg p-2 space-y-1"><div className={label}><i className="fas fa-industry mr-1"></i>Raw material price</div>{num(d.raw, v => setD({ ...d, raw: v }), 'Price change % (e.g. 12)')}
            <select multiple className={`${field} h-20`} value={d.rawTypes} onChange={e => setD({ ...d, rawTypes: [...e.target.selectedOptions].map(o => o.value) })}>{materialTypes.map(m => <option key={m.code} value={m.code}>{m.code} {m.text}</option>)}</select>
            <div className="text-[9px] text-slate-400">Material types from live T134 (Ctrl-click for several)</div></div>
          <div className="border border-slate-200 rounded-lg p-2 space-y-1"><div className={label}><i className="fas fa-truck mr-1"></i>Supplier delay</div>
            <input className={field} placeholder="Supplier numbers or ALL" value={d.suppliers} onChange={e => setD({ ...d, suppliers: e.target.value.toUpperCase() })} />{num(d.delay, v => setD({ ...d, delay: v }), 'Delay in days')}
            {suppliers.length > 0 && <div className="flex flex-wrap gap-1">{suppliers.map(s => <button key={String(s.supplier)} title={`${s.name} — ${s.lines} overdue lines`} onClick={() => setD(x => ({ ...x, suppliers: [...new Set([...x.suppliers.split(/[\s,;]+/).filter(Boolean), String(s.supplier)])].join(', ') }))} className="text-[9px] px-1 rounded bg-slate-100 hover:bg-slate-200">{String(s.supplier)}</button>)}</div>}</div>
          <div className="border border-slate-200 rounded-lg p-2 space-y-1"><div className={label}><i className="fas fa-user-slash mr-1"></i>Hiring freeze</div>{num(d.hires, v => setD({ ...d, hires: v }), 'Planned hires frozen')}{num(d.months, v => setD({ ...d, months: v }), 'Freeze duration (months)')}</div>
        </div>
        <button onClick={run} disabled={running || !can('model')} className={`${btn} bg-violet-700 text-white hover:bg-violet-800`}><i className={`fas ${running ? 'fa-spinner fa-spin' : 'fa-play'} mr-1`}></i>Simulate and recalculate all departments</button>
      </div>

      {scenarios.length > 0 && <div className={`${card} p-3`}>
        <div className="text-sm font-black text-slate-800 mb-2">Scenarios of this snapshot — select to compare and to include in exports</div>
        <div className="space-y-1">{scenarios.map(s => (
          <div key={s.id} className="flex flex-wrap items-center gap-2 text-xs border-b border-slate-100 py-1">
            <input type="checkbox" checked={compare.includes(s.id)} onChange={e => setCompare(x => e.target.checked ? [...x, s.id] : x.filter(y => y !== s.id))} />
            <b>{s.name}</b><span className="text-slate-400">{s.id} · {s.createdBy}</span>
            <span className={`px-1.5 rounded text-[10px] font-black ${s.status === 'Approved' ? 'bg-emerald-100 text-emerald-800' : s.status === 'Rejected' ? 'bg-red-100 text-red-800' : s.status === 'Submitted' ? 'bg-blue-100 text-blue-800' : 'bg-slate-100 text-slate-600'}`}>{s.status}</span>
            <span className="tabular-nums">Net income effect: <b>{fmt(s.summary.netIncomeImpact)} {cur}</b></span>
            {s.status === 'Draft' && can('model') && <button onClick={() => decide(s.id, 'submit')} className={`${btn} bg-blue-600 text-white`}>Submit for approval</button>}
            {s.status === 'Submitted' && can('approve') && <><button onClick={() => decide(s.id, 'approve')} className={`${btn} bg-emerald-600 text-white`}>Approve</button><button onClick={() => decide(s.id, 'reject')} className={`${btn} bg-red-600 text-white`}>Reject</button></>}
          </div>))}</div>
      </div>}

      {chosen.length > 0 && <>
        <div className={`${card} p-3`}>
          <div className="text-sm font-black text-slate-800 mb-1">Net income effect by scenario <NatureBadge n="SIMULATION" /></div>
          <div data-kpi-chart="Scenario comparison"><ResponsiveContainer width="100%" height={200}>
            <BarChart data={chosen.map(s => ({ name: s.name, net: s.summary.netIncomeImpact ?? 0, revenue: s.summary.revenueImpact ?? 0, cost: s.summary.costImpact ?? 0 }))}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" /><XAxis dataKey="name" tick={{ fontSize: 10 }} /><YAxis tick={{ fontSize: 10 }} /><Tooltip formatter={(v: any) => `${fmt(Number(v))} ${cur}`} /><Legend wrapperStyle={{ fontSize: 10 }} /><ReferenceLine y={0} stroke="#94a3b8" />
              <Bar dataKey="revenue" name="Revenue effect" fill="#059669" isAnimationActive={false} /><Bar dataKey="cost" name="Cost effect" fill="#dc2626" isAnimationActive={false} /><Bar dataKey="net" name="Net income effect" fill="#7c3aed" isAnimationActive={false} />
            </BarChart></ResponsiveContainer></div>
        </div>
        <div className={`${card} p-3 overflow-x-auto`}>
          <div className="text-sm font-black text-slate-800 mb-2">Cross-department impact comparison</div>
          <table className="w-full text-[11px]"><thead><tr><th className="text-left px-2 py-1 bg-slate-100">Department</th><th className="text-left px-2 py-1 bg-slate-100">Metric</th><th className="text-right px-2 py-1 bg-slate-100">Baseline</th>{chosen.map(s => <th key={s.id} className="text-right px-2 py-1 bg-violet-50">{s.name}</th>)}</tr></thead>
            <tbody>{metrics.map(m => { const [dep, met, unit] = m.split('|'); const first = chosen.map(s => s.impacts.find(i => `${i.department}|${i.metric}|${i.unit}` === m)).find(Boolean)!; return (
              <tr key={m} className="border-b border-slate-100 align-top">
                <td className="px-2 py-1 font-bold">{dep}</td><td className="px-2 py-1">{met} <span className="text-slate-400">({unit})</span><div className="text-[9px] text-slate-400">{first.formula}</div>{first.note && <div className="text-[9px] text-slate-500">{first.note}</div>}</td>
                <td className="px-2 py-1 text-right tabular-nums">{fmt(first.baseline)}</td>
                {chosen.map(s => { const i = s.impacts.find(x => `${x.department}|${x.metric}|${x.unit}` === m); return <td key={s.id} className="px-2 py-1 text-right tabular-nums">{i ? <>{fmt(i.scenario)}{i.delta !== null && <div className={`text-[10px] ${i.delta < 0 ? 'text-red-600' : 'text-emerald-700'}`}>Δ {fmt(i.delta)}</div>}</> : '—'}</td>; })}
              </tr>); })}</tbody></table>
          {chosen.some(s => s.warnings.length) && <div className="mt-2 space-y-0.5">{chosen.flatMap(s => s.warnings.map((w, i) => <div key={s.id + i} className="text-[11px] text-amber-700"><i className="fas fa-triangle-exclamation mr-1"></i>{s.name}: {w}</div>))}</div>}
        </div>
      </>}
    </div>
  );
};

// ---------- Agents ----------
const AgentsTab: React.FC<{ api: (u: string, i?: RequestInit) => Promise<any>; snap: Snapshot; can: (p: string) => boolean; onProposed: () => void; setError: (e: string) => void }> = ({ api, snap, can, onProposed, setError }) => {
  const agents = [...new Set(snap.findings.map(f => f.agent))];
  const [agent, setAgent] = useState('');
  const [sev, setSev] = useState('');
  const [busy, setBusy] = useState('');
  const list = snap.findings.filter(f => (!agent || f.agent === agent || f.collaborators.includes(agent)) && (!sev || f.severity === sev));
  const propose = async (f: AgentFinding) => {
    setBusy(f.id);
    try { await api('/api/planning/actions/propose', { method: 'POST', body: JSON.stringify({ snapshotId: snap.id, findingId: f.id }) }); onProposed(); }
    catch (e: any) { setError(e.message); } finally { setBusy(''); }
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2 items-center">
        <select className="border border-slate-200 rounded-lg px-2 py-1 text-xs" value={agent} onChange={e => setAgent(e.target.value)}><option value="">All agents ({snap.findings.length})</option>{agents.map(a => <option key={a} value={a}>{a} ({snap.findings.filter(f => f.agent === a).length})</option>)}</select>
        <select className="border border-slate-200 rounded-lg px-2 py-1 text-xs" value={sev} onChange={e => setSev(e.target.value)}><option value="">All severities</option>{['high', 'medium', 'low', 'info'].map(s => <option key={s} value={s}>{s}</option>)}</select>
        <span className="text-[11px] text-slate-500">Deterministic rules over live SAP data and statistical forecasts. Each finding states its rule and evidence; executable recommendations need human approval.</span>
      </div>
      {list.map(f => (
        <div key={f.id} className={`${card} p-3`}>
          <div className="flex flex-wrap items-center gap-2">
            <span className={`px-1.5 py-0.5 rounded text-[9px] font-black uppercase ${SEV_STYLE[f.severity]}`}>{f.severity}</span>
            <span className="text-[9px] font-black uppercase text-slate-500">{f.type}</span>
            <span className="text-[11px] font-bold text-indigo-800"><i className="fas fa-robot mr-1"></i>{f.agent}</span>
            {f.collaborators.length > 0 && <span className="text-[10px] text-slate-500"><i className="fas fa-people-arrows mr-1"></i>with {f.collaborators.join(', ')}</span>}
          </div>
          <div className="text-sm font-black text-slate-800 mt-1">{f.title}</div>
          <div className="text-xs text-slate-700 mt-1">{f.explanation}</div>
          <div className="text-[10px] text-slate-500 mt-1"><b>Rule:</b> {f.rule}</div>
          <div className="flex flex-wrap gap-1.5 mt-2">{f.evidence.map((e, i) => <span key={i} className="text-[10px] bg-slate-50 border border-slate-200 rounded px-1.5 py-0.5"><NatureBadge n={e.nature} /> {e.label}: <b>{e.value}</b> {e.lineage && <LineageChips ids={e.lineage} snap={snap} />}</span>)}</div>
          {f.validation && <div className="mt-2 text-[10px] space-y-0.5">{f.validation.checks.map((c, i) => <div key={i} className={c.ok ? 'text-emerald-700' : 'text-red-700'}><i className={`fas ${c.ok ? 'fa-check' : 'fa-xmark'} mr-1`}></i>{c.rule} — {c.detail}</div>)}</div>}
          {f.action && <div className="mt-2 flex flex-wrap items-center gap-2 bg-indigo-50 border border-indigo-100 rounded-lg p-2">
            <span className="text-[11px]"><i className="fas fa-bolt text-indigo-700 mr-1"></i>SAP action: <b>{f.action.label}</b> {f.action.service}/{f.action.entitySet} {Object.entries(f.action.keys).map(([k, v]) => `${k}=${v}`).join(', ')} → {Object.entries(f.action.changes).map(([k, v]) => `${k} = ${v}`).join(', ')}</span>
            <button onClick={() => propose(f)} disabled={!can('propose') || busy === f.id || f.validation?.ok === false} className={`${btn} bg-indigo-700 text-white`} title={can('propose') ? 'Validates live against SAP and creates a proposal for approval' : 'Your role may not propose SAP actions'}>
              <i className={`fas ${busy === f.id ? 'fa-spinner fa-spin' : 'fa-paper-plane'} mr-1`}></i>Propose for approval</button>
          </div>}
        </div>
      ))}
      {!list.length && <div className="text-sm text-slate-500">No findings for this filter.</div>}
      <AgentLog log={snap.agentLog} />
    </div>
  );
};

// ---------- Execution ----------
const STATUS_STYLE: Record<string, string> = { 'Pending approval': 'bg-blue-100 text-blue-800', Rejected: 'bg-slate-200 text-slate-700', Executing: 'bg-amber-100 text-amber-800', 'Executed and verified': 'bg-emerald-100 text-emerald-800', 'Executed, verification mismatch': 'bg-orange-100 text-orange-800', Failed: 'bg-red-100 text-red-800', Conflict: 'bg-red-100 text-red-800' };
const ExecutionTab: React.FC<{ api: (u: string, i?: RequestInit) => Promise<any>; session: Session; actions: ActionProposal[]; refresh: () => void; systemId: string; setError: (e: string) => void }> = ({ api, session, actions, refresh, systemId, setError }) => {
  const [busy, setBusy] = useState('');
  const [targets, setTargets] = useState<{ id: string; module: string; label: string; service: string; entitySet: string }[]>([]);
  const [m, setM] = useState({ targetId: '', keys: '', changes: '', rationale: '' });
  const can = (p: string) => session.permissions.includes(p);
  useEffect(() => { api('/api/planning/targets').then(setTargets).catch(() => {}); }, [api]);
  const parse = (s: string) => Object.fromEntries(s.split(/\n|;/).map(x => x.split('=')).filter(x => x.length === 2 && x[0].trim()).map(([k, v]) => [k.trim(), v.trim()]));
  const decide = async (a: ActionProposal, decision: 'approve' | 'reject') => {
    const comment = window.prompt(decision === 'approve' ? `Approve and execute in ${a.systemId} client ${a.client}? Optional comment:` : 'Reason for rejection:');
    if (comment === null) return;
    setBusy(a.id);
    try { await api(`/api/planning/actions/${a.id}/decide`, { method: 'POST', body: JSON.stringify({ decision, comment }) }); } catch (e: any) { setError(e.message); }
    finally { setBusy(''); refresh(); }
  };
  const proposeManual = async () => {
    setBusy('manual');
    try { await api('/api/planning/actions/propose', { method: 'POST', body: JSON.stringify({ systemId, draft: { targetId: m.targetId, keys: parse(m.keys), changes: parse(m.changes), rationale: m.rationale } }) }); setM({ targetId: '', keys: '', changes: '', rationale: '' }); refresh(); }
    catch (e: any) { setError(e.message); } finally { setBusy(''); }
  };
  return (
    <div className="space-y-3">
      <div className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-2"><i className="fas fa-shield-halved mr-1"></i>Every action is validated against the live SAP $metadata and record, checked against the planning policy and the client role (T000), re-read before writing (no overwrite if SAP changed meanwhile), written only through released OData APIs after approval by a different approver, then re-read from SAP to verify. All steps are in the audit trail.</div>
      {actions.map(a => (
        <div key={a.id} className={`${card} p-3`}>
          <div className="flex flex-wrap items-center gap-2"><span className={`px-1.5 py-0.5 rounded text-[10px] font-black ${STATUS_STYLE[a.status] || ''}`}>{a.status}</span><b className="text-sm">{a.draft.label}</b><span className="text-[11px] text-slate-500">{a.draft.service}/{a.draft.entitySet}({a.keyPredicate}) · {a.systemId}/{a.client} · {a.id} · proposed by {a.createdBy.user || 'unnamed user'} ({a.createdBy.role})</span></div>
          <div className="text-xs text-slate-700 mt-1">{a.draft.rationale}</div>
          <table className="text-[11px] mt-2"><thead><tr><th className="text-left pr-4">Field</th><th className="text-left pr-4">Current (live SAP)</th><th className="text-left pr-4">Proposed</th>{a.verification && <th className="text-left">Read back after execution</th>}</tr></thead>
            <tbody>{Object.keys(a.proposed).map(k => <tr key={k}><td className="pr-4 font-mono">{k}</td><td className="pr-4">{a.current[k] || '(empty)'}</td><td className="pr-4 font-bold">{a.proposed[k]}</td>{a.verification && <td className={a.verification.ok ? 'text-emerald-700 font-bold' : 'text-red-700 font-bold'}>{a.verification.readBack[k] ?? '—'}</td>}</tr>)}</tbody></table>
          <div className="mt-2 text-[10px] space-y-0.5">{a.checks.map((c, i) => <div key={i} className={c.ok ? 'text-emerald-700' : 'text-red-700'}><i className={`fas ${c.ok ? 'fa-check' : 'fa-xmark'} mr-1`}></i>{c.rule} — {c.detail}</div>)}
            <div className={a.writeGate.allowed ? 'text-emerald-700' : 'text-red-700'}><i className={`fas ${a.writeGate.allowed ? 'fa-unlock' : 'fa-lock'} mr-1`}></i>Write gate: {a.writeGate.reason}</div></div>
          {a.execution && <div className={`mt-2 text-[11px] ${a.execution.ok ? 'text-emerald-800' : 'text-red-800'}`}><b>Execution:</b> {a.execution.message}</div>}
          {a.verification && !a.verification.ok && <div className="text-[11px] text-red-700"><b>Verification:</b> {a.verification.mismatches.join('; ')}</div>}
          {a.status === 'Pending approval' && can('approve') && <div className="mt-2 flex gap-2">
            <button onClick={() => decide(a, 'approve')} disabled={busy === a.id || !a.writeGate.allowed || a.checks.some(c => !c.ok)} className={`${btn} bg-emerald-600 text-white`}><i className={`fas ${busy === a.id ? 'fa-spinner fa-spin' : 'fa-check'} mr-1`}></i>Approve &amp; execute in SAP</button>
            <button onClick={() => decide(a, 'reject')} disabled={busy === a.id} className={`${btn} bg-slate-200 text-slate-700`}>Reject</button></div>}
          <details className="mt-2"><summary className="text-[10px] text-slate-500 cursor-pointer">Audit history ({a.history.length})</summary><div className="text-[10px] font-mono text-slate-600 space-y-0.5 mt-1">{a.history.map((h, i) => <div key={i}>{h.at} — <b>{h.event}</b> — {h.detail}</div>)}</div></details>
        </div>
      ))}
      {!actions.length && <div className="text-sm text-slate-500">No proposals yet. Propose a recommendation on the AI Agents tab, or build one below.</div>}
      {can('propose') && <div className={`${card} p-3 space-y-2`}>
        <div className="text-sm font-black text-slate-800">Manual action from an approved plan</div>
        <div className="grid md:grid-cols-4 gap-2">
          <div><div className={label}>Target object (released API)</div><select className={field} value={m.targetId} onChange={e => setM({ ...m, targetId: e.target.value })}><option value="">Select…</option>{targets.map(t => <option key={t.id} value={t.id}>[{t.module}] {t.label}</option>)}</select></div>
          <div><div className={label}>Keys (Field=Value per line)</div><textarea className={field} rows={2} value={m.keys} onChange={e => setM({ ...m, keys: e.target.value })} placeholder={'Product=TG11\nPlant=1710'} /></div>
          <div><div className={label}>Changes (Field=Value per line)</div><textarea className={field} rows={2} value={m.changes} onChange={e => setM({ ...m, changes: e.target.value })} placeholder="SafetyStockQuantity=425" /></div>
          <div><div className={label}>Business rationale</div><textarea className={field} rows={2} value={m.rationale} onChange={e => setM({ ...m, rationale: e.target.value })} /></div>
        </div>
        <button onClick={proposeManual} disabled={busy === 'manual' || !m.targetId} className={`${btn} bg-indigo-700 text-white`}><i className={`fas ${busy === 'manual' ? 'fa-spinner fa-spin' : 'fa-paper-plane'} mr-1`}></i>Validate live and propose</button>
      </div>}
    </div>
  );
};

// ---------- Governance ----------
const GovernanceTab: React.FC<{ api: (u: string, i?: RequestInit) => Promise<any>; session: Session; snap: Snapshot | null; onPolicy: (p: PlanningPolicy) => void }> = ({ api, session, snap, onPolicy }) => {
  const [audit, setAudit] = useState<Record<string, any>[]>([]);
  const [policy, setPolicy] = useState(session.policy);
  const [msg, setMsg] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => { api('/api/planning/audit?limit=300').then(setAudit).catch(e => setMsg(e.message)); }, [api]);
  const canEdit = session.permissions.includes('policy');
  const save = async () => {
    try { const p = await api('/api/planning/policy', { method: 'PUT', body: JSON.stringify(policy) }); setPolicy(p); onPolicy(p); setMsg(`Saved as version ${p.version}.`); } catch (e: any) { setMsg(e.message); }
  };
  const numField = (k: keyof PlanningPolicy, l: string) => (
    <div><div className={label}>{l}</div><input className={field} disabled={!canEdit} value={String(policy[k])} onChange={e => setPolicy({ ...policy, [k]: Number(e.target.value.replace(/[^0-9.]/g, '')) } as any)} /></div>
  );
  const lineage = (snap?.lineage || []).filter(l => !q || `${l.purpose} ${l.objects.join(' ')} ${l.statement}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="space-y-4">
      <div className={`${card} p-3 space-y-2`}>
        <div className="text-sm font-black text-slate-800">Planning policy v{policy.version} <span className="text-[11px] font-normal text-slate-500">updated {policy.updatedAt || '—'} by {policy.updatedBy}</span></div>
        <div className="grid md:grid-cols-4 gap-2">
          {numField('anomalyZ', 'Anomaly threshold (robust z)')}{numField('forecastIntervalLevel', 'Forecast interval level')}{numField('minHistoryPoints', 'Min. months for forecast')}{numField('excessStockDays', 'Excess stock (days of supply)')}
          {numField('safetyStockMinDeltaPct', 'Safety stock min. change %')}{numField('maxSafetyStockChangePct', 'Safety stock max. change %')}{numField('overdueSupplierMinLines', 'Supplier risk: overdue lines')}
          <div className="text-[11px] space-y-1 pt-3"><label className="block"><input type="checkbox" disabled={!canEdit} checked={policy.requireSeparateApprover} onChange={e => setPolicy({ ...policy, requireSeparateApprover: e.target.checked })} /> Separate approver required</label><label className="block"><input type="checkbox" disabled={!canEdit} checked={policy.allowProductionClientWrites} onChange={e => setPolicy({ ...policy, allowProductionClientWrites: e.target.checked })} /> Allow writes to production clients</label></div>
        </div>
        <div className="overflow-x-auto"><table className="text-[11px]"><thead><tr><th className="text-left pr-4">Permission</th><th className="text-left">Roles</th></tr></thead><tbody>
          {(Object.keys(policy.permissions) as (keyof PlanningPolicy['permissions'])[]).map(p => <tr key={p}><td className="pr-4 font-bold">{p}</td><td><input className="border border-slate-200 rounded px-1 w-[28rem]" disabled={!canEdit} value={policy.permissions[p].join(', ')} onChange={e => setPolicy({ ...policy, permissions: { ...policy.permissions, [p]: e.target.value.split(',').map(x => x.trim()).filter(Boolean) } })} /></td></tr>)}
        </tbody></table></div>
        {canEdit ? <button onClick={save} className={`${btn} bg-[#0c2340] text-white`}>Save policy (new version)</button> : <div className="text-[11px] text-slate-500">Only roles with the policy permission can change it.</div>}
        {msg && <div className="text-[11px] text-slate-600">{msg}</div>}
      </div>
      <div className={`${card} p-3`}>
        <div className="text-sm font-black text-slate-800 mb-1">Methodology (deterministic)</div>
        <ul className="text-[11px] text-slate-600 list-disc pl-5 space-y-0.5">
          <li>Actuals: aggregated read-only Open SQL (S/4HANA, ADT Data Preview) or RFC_READ_TABLE (ECC). Amounts in company-code currency; other currencies are excluded and reported, never converted.</li>
          <li>Forecast: linear trend, Holt (grid-searched), 3-month moving average and seasonal naive are scored on a hold-out of the last 1–3 months (sMAPE); the best is refitted on full history. Interval = z × hold-out RMSE × √step. Reliability: &lt;20% high, &lt;50% medium, otherwise low. The open as-of month is excluded.</li>
          <li>Anomalies: robust z-score 0.6745 × (x − median)/MAD against the policy threshold.</li>
          <li>Safety stock: ⌈z(service level) × σ(monthly consumption, MATDOC.CONSUMPTION_QTY) × √(lead time/30.4375)⌉ with lead time = MARC-PLIFZ + WEBAZ.</li>
          <li>Scenarios: drivers act on the live baseline and forecasts with the formula shown on every result line; results are SIMULATION and never posted.</li>
        </ul>
      </div>
      <div className={`${card} p-3`}>
        <div className="flex justify-between items-center mb-2 gap-2"><div className="text-sm font-black text-slate-800">Data lineage register {snap ? `— snapshot ${snap.id}` : ''}</div><input className="border border-slate-200 rounded-lg px-2 py-1 text-xs" placeholder="Filter table / purpose" value={q} onChange={e => setQ(e.target.value)} /></div>
        {!snap ? <div className="text-[11px] text-slate-500">Load live data to see the reads behind every figure.</div> :
          <div className="overflow-x-auto max-h-96"><table className="w-full text-[10px]"><thead className="sticky top-0 bg-slate-100"><tr>{['Ref', 'Purpose', 'Channel', 'Objects', 'Rows', 'ms', 'OK', 'Statement'].map(h => <th key={h} className="text-left px-1 py-1">{h}</th>)}</tr></thead>
            <tbody>{lineage.map(l => <tr key={l.id} className="border-b border-slate-100 align-top"><td className="px-1 font-mono">{l.id}</td><td className="px-1">{l.purpose}</td><td className="px-1">{l.channel}<div className="text-slate-400">{l.system}/{l.client}</div></td><td className="px-1">{l.objects.join(', ')}</td><td className="px-1 text-right">{l.rows}{l.truncated ? '+' : ''}</td><td className="px-1 text-right">{l.ms}</td><td className={`px-1 font-bold ${l.ok ? 'text-emerald-700' : 'text-red-700'}`}>{l.ok ? 'yes' : 'NO'}</td><td className="px-1 font-mono break-all">{l.ok ? l.statement : `${l.error} — ${l.statement}`}</td></tr>)}</tbody></table></div>}
      </div>
      <div className={`${card} p-3`}>
        <div className="text-sm font-black text-slate-800 mb-2">Audit trail (latest {audit.length})</div>
        <div className="overflow-x-auto max-h-80"><table className="w-full text-[10px]"><thead className="sticky top-0 bg-slate-100"><tr><th className="text-left px-1">Time</th><th className="text-left px-1">Event</th><th className="text-left px-1">Role / user</th><th className="text-left px-1">Details</th></tr></thead>
          <tbody>{audit.map((e, i) => { const { timestamp, event, role, user, module: _m, ...rest } = e; return <tr key={i} className="border-b border-slate-100 align-top"><td className="px-1 whitespace-nowrap">{String(timestamp).replace('T', ' ').slice(0, 19)}</td><td className="px-1 font-bold">{event}</td><td className="px-1">{role || ''}{user ? ` / ${user}` : ''}</td><td className="px-1 font-mono break-all">{JSON.stringify(rest).slice(0, 400)}</td></tr>; })}</tbody></table></div>
      </div>
    </div>
  );
};

export default EnterprisePlanningWorkspace;

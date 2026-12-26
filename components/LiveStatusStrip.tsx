import React, { useCallback, useEffect, useRef, useState } from 'react';

type ProbeState = 'ok' | 'degraded' | 'down' | 'unavailable';
type Probe = { id: string; label: string; state: ProbeState; latencyMs: number | null; checkedAt: string; detail: string };
type Metric = { value: number | null; status: 'ok' | 'warn' | 'bad' | 'unverified'; summary: string; evidence: string[]; stale?: boolean; asOf?: string };
type Metrics = {
  generatedAt: string; refreshSeconds: number;
  systemHealth: Metric; liveDataTrust: Metric; aiConfidence: Metric; governance: Metric;
  ecc: Probe; s4: Probe; approvalEngine: Probe; auditTrail: Probe;
  lastSync: { at: string | null; source: string; ageSeconds: number | null; stale: boolean };
};

const TILE = {
  emerald: { box: 'border-emerald-200 bg-emerald-50/80', label: 'text-emerald-700', value: 'text-emerald-600', track: 'bg-emerald-200', bar: 'bg-emerald-500' },
  violet: { box: 'border-violet-200 bg-violet-50/80', label: 'text-violet-700', value: 'text-violet-600', track: 'bg-violet-200', bar: 'bg-violet-500' },
  indigo: { box: 'border-indigo-200 bg-indigo-50/80', label: 'text-indigo-700', value: 'text-indigo-600', track: 'bg-indigo-200', bar: 'bg-indigo-500' },
  amber: { box: 'border-amber-200 bg-amber-50/80', label: 'text-amber-700', value: 'text-amber-600', track: 'bg-amber-200', bar: 'bg-amber-500' }
} as const;

const ago = (s: number) => (s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`);

const Tip: React.FC<{ title: string; lines: string[]; children: React.ReactNode; className?: string; right?: boolean }> = ({ title, lines, children, className = '', right }) => (
  <div tabIndex={0} className={`relative group outline-none ${className}`} aria-label={`${title}: ${lines.join(' ')}`}>
    {children}
    <div role="tooltip" className={`pointer-events-none absolute ${right ? 'right-0' : 'left-0'} top-full z-50 mt-1 hidden w-72 max-w-[85vw] rounded-lg border border-slate-200 bg-white p-2 text-left text-[10px] leading-snug text-slate-700 shadow-xl group-hover:block group-focus:block`}>
      <div className="mb-1 font-black uppercase tracking-wider text-slate-500">{title}</div>
      {lines.map((l, i) => <div key={i} className="mb-0.5 break-words">{l}</div>)}
    </div>
  </div>
);

export const LiveStatusStrip: React.FC = () => {
  const [data, setData] = useState<Metrics | null>(null);
  const [error, setError] = useState<string>('');
  const [fetchedAt, setFetchedAt] = useState<number>(0);
  const [, setTick] = useState(0);
  const timer = useRef<number | undefined>(undefined);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/dashboard/metrics', { cache: 'no-store' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
      setData(body); setError(''); setFetchedAt(Date.now());
    } catch (e: any) {
      setError(`Metrics endpoint unreachable: ${e?.message || e}`);
    }
  }, []);

  useEffect(() => {
    load();
    const onChange = () => load();
    window.addEventListener('sap-system-changed', onChange);
    window.addEventListener('focus', onChange);
    const tick = window.setInterval(() => setTick(t => t + 1), 5000);
    return () => { window.removeEventListener('sap-system-changed', onChange); window.removeEventListener('focus', onChange); window.clearInterval(tick); };
  }, [load]);

  useEffect(() => {
    window.clearTimeout(timer.current);
    // Retry sooner after a failure so a recovered backend shows up quickly.
    timer.current = window.setTimeout(load, (error ? 10 : data?.refreshSeconds || 30) * 1000);
    return () => window.clearTimeout(timer.current);
  }, [data, error, load]);

  const refresh = data?.refreshSeconds || 30;
  const stale = !!error || !data || Date.now() - fetchedAt > refresh * 3000;

  const metricCell = (title: string, m: Metric | undefined, tone: keyof typeof TILE, about: string, right = false) => {
    const t = TILE[tone];
    const missing = !m || m.value === null || !!error;
    const text = !m ? 'Unavailable' : m.value === null || error ? 'Not Verified' : `${m.value}%`;
    const valueColor = missing ? 'text-slate-400' : m!.status === 'bad' ? 'text-red-600' : m!.status === 'warn' ? 'text-amber-600' : t.value;
    const barColor = m?.status === 'bad' ? 'bg-red-500' : m?.status === 'warn' ? 'bg-amber-500' : t.bar;
    return (
      <Tip title={title} lines={[about, ...(m ? [...(error && m.value !== null ? [`Last verified value ${m.value}% (no longer current).`] : []), m.summary, ...m.evidence] : [error || 'No data received yet.']), ...(stale ? [`STALE: last update ${fetchedAt ? ago(Math.round((Date.now() - fetchedAt) / 1000)) : 'never'}.`] : []), ...(error ? [error] : [])]}
        className={`rounded-lg border ${t.box} px-2.5 py-1.5 shadow-sm ${stale ? 'opacity-60' : ''}`} right={right}>
        <div className="flex items-center justify-between gap-2">
          <span className={`min-w-0 break-words text-[9px] font-black uppercase leading-tight tracking-wider ${t.label}`}>{title}</span>
          <span className={`whitespace-nowrap text-xs font-black tabular-nums ${valueColor}`} data-metric={title}>{text}{m?.stale && !error ? '*' : ''}</span>
        </div>
        <div className={`mt-1 h-[3px] w-full overflow-hidden rounded-full ${t.track}`}>
          {!missing && <div className={`h-full rounded-full ${barColor}`} style={{ width: `${Math.max(0, Math.min(100, m!.value!))}%` }} />}
        </div>
      </Tip>
    );
  };

  const probeCell = (title: string, p: Probe | undefined, okText: string) => {
    const state: ProbeState | undefined = error ? undefined : p?.state;
    const dot = !state ? 'bg-slate-300' : state === 'ok' ? 'bg-emerald-500' : state === 'degraded' ? 'bg-amber-500' : state === 'down' ? 'bg-red-500' : 'bg-slate-300';
    const text = error && p ? 'Not Verified' : !p ? 'Unavailable' : state === 'ok' ? okText : state === 'degraded' ? 'Degraded' : state === 'down' ? (p.latencyMs === null ? 'Down' : 'Unreachable') : 'Unavailable';
    return (
      <Tip title={title} lines={p ? [p.label, `${error ? 'Last known: ' : ''}${p.detail}`, `Checked ${new Date(p.checkedAt).toLocaleTimeString()}.`, ...(error ? [`STALE: ${error}`] : [])] : [error || 'No data received yet.']} className={stale ? 'opacity-60' : ''}>
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="whitespace-nowrap text-[9px] font-black uppercase tracking-wider text-slate-400">{title}</span>
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot} ${state === 'ok' && !stale ? 'animate-pulse' : ''}`} />
          <span className="truncate text-[9px] font-bold text-slate-700" data-probe={title}>{text}{state === 'ok' && p?.latencyMs != null ? ` \u00b7 ${p.latencyMs} ms` : ''}</span>
        </div>
      </Tip>
    );
  };

  const ls = data?.lastSync;
  const lsAge = ls?.at ? Math.max(0, Math.round((Date.now() - Date.parse(ls.at)) / 1000)) : null;
  const lsStale = !ls?.at || stale || !!ls?.stale || (lsAge !== null && lsAge > refresh * 3);

  return (
    <div className="space-y-1.5" id="live-status-strip">
      <div className="grid grid-cols-2 gap-1.5 lg:grid-cols-4">
        {metricCell('System Health', data?.systemHealth, 'emerald', 'Share of checked components (each connected SAP system, approval engine, audit trail) that are up and not degraded.')}
        {metricCell('Live Data Trust', data?.liveDataTrust, 'violet', 'Share of data answers in the audit trail that were backed by live SAP reads rather than illustrative content.', true)}
        {metricCell('AI Confidence', data?.aiConfidence, 'indigo', 'Pass rate of the latest live regression run of the module test questions. * = older than the freshness limit.')}
        {metricCell('Governance Score', data?.governance, 'amber', 'Share of governance controls currently in effect, checked against the running configuration.', true)}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-lg border border-slate-200 bg-slate-50/60 px-2.5 py-1 shadow-sm">
        {probeCell('SAP ECC', data?.ecc, 'Live')}
        {probeCell('S/4HANA', data?.s4, 'Live')}
        {probeCell('Approval Engine', data?.approvalEngine, 'Ready')}
        {probeCell('Audit Trail', data?.auditTrail, 'Active')}
        <Tip right title="Last Sync" lines={[ls?.at ? `Last successful live SAP synchronization: ${new Date(ls.at).toLocaleString()} (${ls.source}).` : 'No successful live SAP synchronization has been recorded.', `Metrics refresh every ${refresh}s${fetchedAt ? `; last refresh ${ago(Math.round((Date.now() - fetchedAt) / 1000))}` : ''}.`, ...(error ? [error] : [])]}>
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="whitespace-nowrap text-[9px] font-black uppercase tracking-wider text-slate-400">Last Sync</span>
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${!ls?.at ? 'bg-slate-300' : lsStale ? 'bg-amber-500' : 'bg-emerald-500'}`} />
            <span className={`truncate text-[9px] font-bold ${lsStale ? 'text-amber-700' : 'text-slate-700'}`} data-probe="Last Sync">
              {ls?.at ? `${new Date(ls.at).toLocaleTimeString()} \u00b7 ${ago(lsAge!)}${lsStale ? ' \u00b7 Stale' : ''}` : 'Not Verified'}
            </span>
          </div>
        </Tip>
      </div>
    </div>
  );
};

export default LiveStatusStrip;

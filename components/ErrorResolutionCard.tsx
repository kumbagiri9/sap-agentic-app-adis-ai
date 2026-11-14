import React, { useState } from 'react';

interface Fix {
  fixId: string;
  title: string;
  mode: 'EXECUTABLE' | 'MANUAL';
  risk: 'Low' | 'Medium' | 'High';
  recommended: boolean;
  interfaceUsed?: string;
  current?: Record<string, string>;
  proposed?: Record<string, string>;
  steps: string[];
  rollback?: string;
  whyManual?: string;
}
interface ResolutionCase {
  caseId: string;
  agent: string;
  module: string;
  objectType: string;
  objectId: string;
  system: string;
  createdAt: string;
  status: 'ERROR_FOUND' | 'NO_ERROR' | 'NOT_FOUND';
  error: { headline: string; details: string[] };
  rootCause: { headline: string; evidence: string[] };
  dependencies: string[];
  businessImpact: string[];
  fixes: Fix[];
  sources: string[];
}
interface Outcome { success: boolean; message: string; state: string; canRetry: boolean; canRollback: boolean; log: string[] }

const riskColor: Record<string, string> = { Low: 'bg-emerald-100 text-emerald-800', Medium: 'bg-amber-100 text-amber-800', High: 'bg-rose-100 text-rose-800' };

const Section: React.FC<{ icon: string; title: string; tone: string; headline?: string; items: string[] }> = ({ icon, title, tone, headline, items }) => (
  (headline || items.length) ? (
    <div className="px-4 py-3 border-b border-slate-100">
      <div className={`text-[10px] font-black uppercase tracking-widest mb-1 ${tone}`}><i className={`fas ${icon} mr-1.5`}></i>{title}</div>
      {headline && <div className="text-[12px] text-slate-800 font-semibold leading-relaxed">{headline}</div>}
      {items.length > 0 && <ul className="mt-1 space-y-0.5 list-disc pl-5 text-[11px] text-slate-600 leading-relaxed">{items.map((t, i) => <li key={i}>{t}</li>)}</ul>}
    </div>
  ) : null
);

const FixPanel: React.FC<{ caseId: string; fix: Fix }> = ({ caseId, fix }) => {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [confirmRollback, setConfirmRollback] = useState(false);

  const send = async (decision: 'approve' | 'reject' | 'retry' | 'rollback') => {
    setBusy(true);
    try {
      const res = await fetch('/api/error-resolution/decide', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ caseId, fixId: fix.fixId, decision }) });
      setOutcome(await res.json());
    } catch (e: any) {
      setOutcome({ success: false, message: e?.message || 'The approval service could not be reached; nothing was executed.', state: 'unknown', canRetry: false, canRollback: false, log: [] });
    } finally {
      setBusy(false);
      setConfirmRollback(false);
    }
  };

  const done = outcome && ['executed', 'rejected', 'rolled_back', 'unverified'].includes(outcome.state);
  return (
    <div className={`rounded-xl border ${fix.recommended ? 'border-indigo-300 bg-indigo-50/40' : 'border-slate-200 bg-white'} p-3`}>
      <div className="flex flex-wrap items-center gap-2 mb-1">
        <span className="text-[12px] font-bold text-slate-800">{fix.title}</span>
        {fix.recommended && <span className="text-[9px] font-black uppercase tracking-wider bg-indigo-600 text-white px-2 py-0.5 rounded-full">Recommended</span>}
        <span className={`text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full ${riskColor[fix.risk]}`}>Risk {fix.risk}</span>
        <span className={`text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full ${fix.mode === 'EXECUTABLE' ? 'bg-sky-100 text-sky-800' : 'bg-slate-100 text-slate-600'}`}>{fix.mode === 'EXECUTABLE' ? 'One-click after approval' : 'Manual'}</span>
      </div>
      {fix.interfaceUsed && <div className="text-[10px] text-slate-500 mb-1">Interface: {fix.interfaceUsed}</div>}
      {(fix.current || fix.proposed) && (
        <div className="grid grid-cols-2 gap-2 my-2 text-[11px]">
          <div className="bg-white border border-slate-200 rounded-lg p-2"><div className="text-[9px] font-black text-slate-400 uppercase">Current (live)</div>{Object.entries(fix.current || {}).map(([k, v]) => <div key={k}><span className="text-slate-500">{k}:</span> <span className="font-semibold text-slate-800">{v}</span></div>)}</div>
          <div className="bg-white border border-slate-200 rounded-lg p-2"><div className="text-[9px] font-black text-slate-400 uppercase">After fix</div>{Object.entries(fix.proposed || {}).map(([k, v]) => <div key={k}><span className="text-slate-500">{k}:</span> <span className="font-semibold text-emerald-700">{v}</span></div>)}</div>
        </div>
      )}
      <ol className="list-decimal pl-5 text-[11px] text-slate-700 space-y-0.5">{fix.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
      {fix.whyManual && <div className="mt-1 text-[10px] text-slate-500 italic">Why manual: {fix.whyManual}</div>}
      {fix.rollback && <div className="mt-1 text-[10px] text-slate-500">Rollback: {fix.rollback}</div>}

      {fix.mode === 'EXECUTABLE' && (
        <div className="mt-3">
          {!outcome && !busy && (
            <div className="flex gap-2">
              <button onClick={() => send('approve')} className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-black uppercase tracking-wider py-2 rounded-lg">Approve &amp; Execute</button>
              <button onClick={() => send('reject')} className="flex-1 bg-slate-200 hover:bg-slate-300 text-slate-700 text-[11px] font-black uppercase tracking-wider py-2 rounded-lg">Reject</button>
            </div>
          )}
          {busy && <div className="text-[11px] text-slate-500 font-bold"><i className="fas fa-spinner fa-spin mr-1"></i>Working against the live SAP system...</div>}
          {outcome && !busy && (
            <div className={`mt-1 p-2.5 rounded-lg text-[11px] ${outcome.success ? 'bg-emerald-50 text-emerald-800' : outcome.state === 'rejected' ? 'bg-slate-50 text-slate-700' : 'bg-rose-50 text-rose-800'}`}>
              <div className="font-bold">{outcome.message}</div>
              {outcome.log.length > 0 && <ul className="mt-1 list-disc pl-5 text-[10px] opacity-80">{outcome.log.map((l, i) => <li key={i}>{l}</li>)}</ul>}
              <div className="flex gap-2 mt-2">
                {outcome.canRetry && <button onClick={() => send('retry')} className="bg-amber-600 hover:bg-amber-700 text-white text-[10px] font-black uppercase tracking-wider px-3 py-1.5 rounded-lg">Retry</button>}
                {outcome.canRollback && !confirmRollback && <button onClick={() => setConfirmRollback(true)} className="bg-slate-700 hover:bg-slate-800 text-white text-[10px] font-black uppercase tracking-wider px-3 py-1.5 rounded-lg">Roll back</button>}
                {confirmRollback && (
                  <>
                    <span className="text-[10px] font-bold self-center">Approve the rollback?</span>
                    <button onClick={() => send('rollback')} className="bg-rose-600 hover:bg-rose-700 text-white text-[10px] font-black uppercase tracking-wider px-3 py-1.5 rounded-lg">Approve rollback</button>
                    <button onClick={() => setConfirmRollback(false)} className="bg-slate-200 text-slate-700 text-[10px] font-black uppercase tracking-wider px-3 py-1.5 rounded-lg">Cancel</button>
                  </>
                )}
              </div>
              {done && outcome.state === 'executed' && !outcome.canRollback && <div className="mt-1 text-[10px] opacity-70">No automatic rollback exists for this fix.</div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export const ErrorResolutionCard: React.FC<{ data: ResolutionCase }> = ({ data }) => {
  const [showSources, setShowSources] = useState(false);
  if (!data) return null;
  const ok = data.status === 'NO_ERROR';
  return (
    <div className="bg-white border border-slate-200 rounded-2xl shadow-xl mb-6 overflow-hidden w-full animate-in zoom-in-95">
      <div className={`p-4 flex items-center justify-between text-white ${ok ? 'bg-emerald-800' : 'bg-gradient-to-r from-rose-800 to-indigo-900'}`}>
        <div className="flex items-center space-x-3">
          <div className="w-9 h-9 bg-white/10 rounded-xl flex items-center justify-center border border-white/20"><i className={`fas ${ok ? 'fa-circle-check' : 'fa-screwdriver-wrench'}`}></i></div>
          <div>
            <span className="font-black text-[11px] uppercase tracking-widest block leading-tight">Analyze &amp; Fix {'\u2014'} {data.agent}</span>
            <span className="text-[9px] text-white/70 font-bold uppercase tracking-tighter">{data.objectType} {data.objectId} {'\u00b7'} {data.system} {'\u00b7'} case {data.caseId}</span>
          </div>
        </div>
        <span className="text-[9px] font-black uppercase tracking-wider bg-white/15 px-2 py-1 rounded-full">{ok ? 'No error' : 'Error found'}</span>
      </div>
      <Section icon="fa-circle-exclamation" title={ok ? 'Status' : 'Error'} tone={ok ? 'text-emerald-700' : 'text-rose-700'} headline={data.error.headline} items={data.error.details} />
      {!ok && <Section icon="fa-magnifying-glass" title="Root cause" tone="text-indigo-700" headline={data.rootCause.headline} items={data.rootCause.evidence} />}
      <Section icon="fa-diagram-project" title="Cross-module checks" tone="text-slate-600" items={data.dependencies} />
      <Section icon="fa-chart-line" title="Business impact" tone="text-amber-700" items={data.businessImpact} />
      {data.fixes.length > 0 && (
        <div className="px-4 py-3 border-b border-slate-100">
          <div className="text-[10px] font-black uppercase tracking-widest mb-2 text-emerald-700"><i className="fas fa-wrench mr-1.5"></i>Proposed fix {'\u2192'} Approve / Reject</div>
          <div className="space-y-2">{[...data.fixes].sort((a, b) => Number(b.recommended) - Number(a.recommended)).map(f => <FixPanel key={f.fixId} caseId={data.caseId} fix={f} />)}</div>
          <div className="mt-2 text-[10px] text-slate-500">Nothing is changed in SAP until you approve. Every decision, execution, verification and rollback is written to the audit log.</div>
        </div>
      )}
      <div className="px-4 py-2 bg-slate-50">
        <button onClick={() => setShowSources(s => !s)} className="text-[10px] font-bold text-slate-500 hover:text-slate-700"><i className={`fas fa-chevron-${showSources ? 'up' : 'down'} mr-1`}></i>Live sources read ({data.sources.length})</button>
        {showSources && <ul className="mt-1 list-disc pl-5 text-[10px] text-slate-500 space-y-0.5">{data.sources.map((s, i) => <li key={i}>{s}</li>)}</ul>}
      </div>
    </div>
  );
};

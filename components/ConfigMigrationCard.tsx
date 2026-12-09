import React, { useEffect, useMemo, useState } from 'react';
import { downloadKpiDocx, downloadKpiPdf, downloadKpiXlsx, type KpiExportData } from './kpiReportExport';

const OK_DONE = ['Successfully configured and verified', 'Configured but functional validation pending', 'Already configured'];
const EXECUTABLE = ['Pending approval', 'Needs mapping', 'Dry run passed', 'Dry run failed', 'Approved', 'Failed', 'Stopped', 'Partially configured', 'Skipped due to dependency'];
const STATUS_COLOR: Record<string, string> = {
  'Successfully configured and verified': '#16a34a', 'Configured but functional validation pending': '#65a30d', 'Already configured': '#0d9488', 'Dry run passed': '#0891b2',
  'Pending approval': '#2563eb', 'Approved': '#4f46e5', 'Running': '#7c3aed', 'Needs mapping': '#d97706', 'Partially configured': '#ea580c', 'Failed': '#dc2626', 'Dry run failed': '#dc2626',
  'Skipped due to dependency': '#9333ea', 'Manual configuration required': '#475569', 'Not applicable in S/4HANA': '#94a3b8', 'Rejected': '#64748b', 'Stopped': '#be123c'
};
const LEVEL: Record<string, number> = { BD54: 1, SM59: 1, T001: 1, TKA01: 2, T009: 1, T024E: 2, T300: 1, T301: 2, WE21: 2, BD64: 3 };
const levelOf = (it: any) => it.objectId === 'WE20' ? (it.objectName === 'Partner profile header' ? 3 : 4) : LEVEL[it.objectId] ?? 2;

export const ConfigMigrationCard: React.FC<{ data: any; role: string }> = ({ data, role }) => {
  const [plan, setPlan] = useState<any>(data.plan);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);
  const [filter, setFilter] = useState({ object: '', status: '', q: '' });
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [maps, setMaps] = useState(plan.mappings);
  const [edits, setEdits] = useState<Record<string, Record<string, string>>>({});
  const [minutes, setMinutes] = useState('');

  const api = async (path: string, body?: any) => {
    const r = await fetch(`/api/config-migration/${plan.id}${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'x-user-role': role }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  };
  const refresh = async () => { try { const p = await api(''); setPlan(p); } catch (e: any) { setMsg(e.message); } };
  useEffect(() => { refresh(); }, []);
  useEffect(() => {
    if (plan.status !== 'Running') return;
    const t = setInterval(refresh, 2000);
    return () => clearInterval(t);
  }, [plan.status]);

  const items: any[] = plan.items || [];
  const count = (st: string) => items.filter(i => i.status === st).length;
  const applicable = items.filter(i => !['Not applicable in S/4HANA', 'Rejected'].includes(i.status)).length;
  const completion = applicable ? Math.round(items.filter(i => OK_DONE.includes(i.status)).length / applicable * 1000) / 10 : 0;
  const automatedDone = items.filter(i => ['Successfully configured and verified', 'Configured but functional validation pending'].includes(i.status)).length;
  const objects = [...new Set(items.map(i => i.objectName))];
  const rows = items.filter(i => (!filter.object || i.objectName === filter.object) && (!filter.status || i.status === filter.status) && (!filter.q || `${i.key} ${i.reason}`.toLowerCase().includes(filter.q.toLowerCase())));
  const size = 25; const pages = Math.max(1, Math.ceil(rows.length / size));
  const canRun = (i: any) => i.automatable && EXECUTABLE.includes(i.status);
  const running = plan.status === 'Running';
  const levels = useMemo(() => [1, 2, 3, 4].map(l => ({ l, items: items.filter(i => levelOf(i) === l) })).filter(x => x.items.length), [items]);

  const act = async (label: string, fn: () => Promise<any>) => {
    setBusy(label); setMsg('');
    try { const p = await fn(); if (p?.id) setPlan(p); else await refresh(); } catch (e: any) { setMsg(e.message); } finally { setBusy(''); }
  };
  const saveChanges = () => act('save', () => api('/update', { mappings: maps, overrides: edits }));
  const execute = (dryRun: boolean, onlySelected: boolean) => {
    const ids = onlySelected ? [...sel] : items.filter(canRun).map(i => i.id);
    if (!ids.length) { setMsg('No executable items selected.'); return; }
    if (!dryRun && !window.confirm(`Approve and execute ${ids.length} configuration item(s) in ${plan.s4.label} as ${role}?\n\nWrites run through SAP's WE20 functions; existing entries are never overwritten, and every result is read back from the target.`)) return;
    act(dryRun ? 'dry' : 'run', async () => { await api('/update', { mappings: maps, overrides: edits }); return api('/execute', { itemIds: ids, dryRun }); });
  };

  const exportData = (): KpiExportData => ({
    title: `Configuration Migration Plan ${plan.id}`, subtitle: `${plan.ecc.label} \u2192 S/4HANA ${plan.deployment} (${plan.s4.label})`,
    tiles: [{ label: 'Items', value: String(items.length) }, { label: 'Completion', value: `${completion}%` }, { label: 'Verified by agents', value: String(automatedDone) }, { label: 'Already configured', value: String(count('Already configured')) }, { label: 'Manual', value: String(count('Manual configuration required')) }, { label: 'Failed', value: String(count('Failed')) }],
    share: { title: 'Items by status', valueLabel: 'Items', slices: Object.keys(STATUS_COLOR).map(s => ({ name: s, value: count(s) })).filter(x => x.value) },
    insights: [`Execution gate: ${plan.writeGate.allowed ? 'open' : 'closed'} \u2014 ${plan.writeGate.reason}`, ...(plan.transport ? [`Transport ${plan.transport.request}: ${plan.transport.status}`] : []), ...plan.approvals.map((a: any) => `${a.dryRun ? 'Dry run' : 'Execution'} approved by ${a.role} at ${a.at} for ${a.items} item(s)`)],
    note: 'All values were read live from the connected ECC and S/4HANA systems. Manual items were not executed.',
    meta: { scope: plan.request, totalRecords: items.length, recordLabel: 'configuration items', filters: [`Mode: ${plan.mode}`], sourceSystem: `${plan.ecc.label} / ${plan.s4.label}`, dataTimestamp: plan.createdAt, detailShown: items.length },
    exportTable: { caption: 'Configuration items', columns: [{ key: 'id', label: 'ID' }, { key: 'agent', label: 'Agent' }, { key: 'objectName', label: 'Object' }, { key: 'key', label: 'Key' }, { key: 'category', label: 'Classification' }, { key: 'status', label: 'Status' }, { key: 'mechanism', label: 'Mechanism' }, { key: 'reason', label: 'Reason' }, { key: 'changes', label: 'ECC \u2192 proposed S/4HANA' }, { key: 'manual', label: 'Manual steps' }, { key: 'verify', label: 'Verification' }],
      rows: items.map(i => ({ ...i, changes: i.rows.filter((r: any) => r.ecc || r.proposed).map((r: any) => `${r.field}: ${r.ecc} \u2192 ${r.proposed || '(map)'} [${r.action}]`).join('; '), manual: i.manualSteps.join(' | '), verify: (i.verification || []).map((v: any) => `${v.channel}: ${v.result}`).join(' | ') })) }
  });

  const btn = 'px-3 py-1.5 rounded-lg text-[11px] font-bold disabled:opacity-40';
  return (
    <div className="mt-4 rounded-2xl border border-slate-200 bg-white shadow-lg overflow-hidden">
      <div className="bg-gradient-to-r from-[#0c2340] to-emerald-900 text-white p-4 flex flex-wrap justify-between gap-3">
        <div>
          <div className="text-[10px] font-black uppercase tracking-widest text-emerald-300">SAP Configuration Intelligence &amp; Execution</div>
          <div className="text-lg font-black">Plan {plan.id}</div>
          <div className="text-[11px] text-emerald-100">{plan.ecc.label} → S/4HANA {plan.deployment}{plan.deploymentStated ? '' : ' (not specified)'} • target {plan.s4.label}{plan.s4.release ? ` • ${plan.s4.release}` : ''}</div>
          <div className="text-[10px] text-emerald-200 mt-1">Mode: {plan.mode === 'compare' ? 'read-only comparison' : plan.mode === 'missing' ? 'only missing settings' : 'configure'} • {plan.reads?.length || 0} live reads • status {plan.status}</div>
        </div>
        <div className="flex flex-col items-end gap-2">
          <span className={`text-[10px] font-black px-2 py-1 rounded-full ${plan.writeGate.allowed ? 'bg-emerald-500/30 text-emerald-100' : 'bg-rose-500/30 text-rose-100'}`}>Execution gate {plan.writeGate.allowed ? 'OPEN' : 'CLOSED'}</span>
          <div className="text-[10px] text-emerald-100 max-w-xs text-right">{plan.writeGate.reason}</div>
          <div className="flex gap-1">
            {(['PDF', 'Excel', 'Word'] as const).map(k => <button key={k} onClick={() => { const d = exportData(); k === 'Excel' ? downloadKpiXlsx(d) : k === 'PDF' ? downloadKpiPdf(d, []) : downloadKpiDocx(d, []); }} className="px-2 py-1 rounded bg-white/10 hover:bg-white/20 text-[10px] font-bold">{k}</button>)}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-6 gap-2 p-3 bg-slate-50 border-b border-slate-200">
        {[['Items', items.length], ['Completion', `${completion}%`], ['Verified by agents', automatedDone], ['Already configured', count('Already configured')], ['Executable', items.filter(canRun).length], ['Needs mapping', count('Needs mapping')],
          ['Manual', count('Manual configuration required')], ['Dependency blocked', count('Skipped due to dependency')], ['Failed', count('Failed') + count('Dry run failed')], ['Not applicable', count('Not applicable in S/4HANA')], ['Rejected', count('Rejected')], ['Transport', plan.transport?.request || '\u2014']].map(([l, v]) => (
          <div key={String(l)} className="bg-white rounded-xl border border-slate-200 p-2"><div className="text-[9px] font-black uppercase text-slate-400">{l}</div><div className="text-base font-black text-[#0c2340]">{v}</div></div>
        ))}
      </div>

      <div className="p-3 space-y-3">
        <div>
          <div className="text-[11px] font-black text-slate-600 mb-1">Dependency graph (execution order)</div>
          <div className="flex flex-wrap items-stretch gap-2">
            {levels.map(({ l, items: li }, idx) => (
              <React.Fragment key={l}>
                <div className="border border-slate-200 rounded-xl p-2 min-w-[180px] bg-slate-50">
                  <div className="text-[10px] font-black text-slate-500">Level {l}: {l === 1 ? 'Organizational / system prerequisites' : l === 2 ? 'Technical & dependent settings' : l === 3 ? 'Partner profiles' : 'Message-type parameters'}</div>
                  {[...new Set(li.map(i => i.objectName))].map(o => <div key={o} className="text-[10px] text-slate-700">{o}: {li.filter(i => i.objectName === o).length}</div>)}
                  <div className="flex flex-wrap gap-1 mt-1">{Object.keys(STATUS_COLOR).map(s => { const n = li.filter(i => i.status === s).length; return n ? <span key={s} title={s} className="text-[9px] text-white px-1.5 rounded" style={{ background: STATUS_COLOR[s] }}>{n}</span> : null; })}</div>
                </div>
                {idx < levels.length - 1 && <i className="fas fa-arrow-right self-center text-slate-300"></i>}
              </React.Fragment>
            ))}
          </div>
        </div>

        {(Object.keys(maps.ports).length + Object.keys(maps.logsys).length + Object.keys(maps.agents).length > 0) && (
          <div className="border border-amber-200 bg-amber-50 rounded-xl p-2">
            <div className="text-[11px] font-black text-amber-800 mb-1">Target mappings (environment-specific values are never copied from ECC)</div>
            <div className="grid md:grid-cols-3 gap-2">
              {(['ports', 'logsys', 'agents'] as const).map(t => Object.keys(maps[t]).length ? (
                <div key={t}>
                  <div className="text-[10px] font-black text-amber-700">{t === 'ports' ? 'ECC port \u2192 S/4HANA port (EDIPOA)' : t === 'logsys' ? 'ECC logical-system partner \u2192 S/4HANA logical system' : 'ECC agent \u2192 S/4HANA user / org object'}</div>
                  <datalist id={`cfg-${t}-${plan.id}`}>{(t === 'ports' ? plan.targetOptions.ports : t === 'logsys' ? plan.targetOptions.logsys : plan.targetOptions.users).map((v: string) => <option key={v} value={v} />)}</datalist>
                  {Object.entries(maps[t]).map(([k, v]) => (
                    <div key={k} className="flex items-center gap-1 text-[10px] mt-0.5">
                      <span className="w-28 truncate font-mono">{k}</span><span>→</span>
                      <input list={`cfg-${t}-${plan.id}`} value={String(v)} onChange={e => setMaps((m: any) => ({ ...m, [t]: { ...m[t], [k]: e.target.value.toUpperCase() } }))} className="flex-1 border border-amber-200 rounded px-1 py-0.5 font-mono" placeholder="choose target value" disabled={running} />
                    </div>
                  ))}
                </div>) : null)}
            </div>
            <button onClick={saveChanges} disabled={!!busy || running} className={`${btn} mt-2 bg-amber-600 text-white`}>{busy === 'save' ? 'Validating...' : 'Save & validate mappings in target'}</button>
          </div>
        )}

        <div className="flex flex-wrap gap-2 items-center">
          <button onClick={() => execute(false, false)} disabled={!!busy || running || !plan.writeGate.allowed} className={`${btn} bg-emerald-700 text-white`}><i className="fas fa-check-double mr-1"></i>Approve &amp; Execute</button>
          <button onClick={() => execute(false, true)} disabled={!!busy || running || !plan.writeGate.allowed || !sel.size} className={`${btn} bg-emerald-600 text-white`}>Approve Selected ({sel.size})</button>
          <button onClick={() => execute(true, sel.size > 0)} disabled={!!busy || running} className={`${btn} bg-cyan-700 text-white`}><i className="fas fa-flask mr-1"></i>Dry Run{sel.size ? ' Selected' : ''}</button>
          <button onClick={() => act('reject', () => api('/update', { reject: [...sel] }))} disabled={!!busy || running || !sel.size} className={`${btn} bg-slate-600 text-white`}>Reject Selected</button>
          <button onClick={() => act('stop', () => api('/stop', {}))} disabled={!running} className={`${btn} bg-rose-700 text-white`}><i className="fas fa-stop mr-1"></i>Stop Execution</button>
          <button onClick={() => act('tr', () => api('/transport', { description: `SAPMINDS ${plan.id}` }))} disabled={!!busy || running || !plan.writeGate.allowed || !!plan.transport} className={`${btn} bg-indigo-700 text-white`}>Create customizing transport</button>
          {Object.keys(edits).length > 0 && <button onClick={saveChanges} disabled={!!busy || running} className={`${btn} bg-amber-600 text-white`}>Save modifications ({Object.keys(edits).length})</button>}
          {busy && <span className="text-[11px] text-slate-500"><i className="fas fa-circle-notch fa-spin mr-1"></i>{busy}</span>}
          {running && <span className="text-[11px] text-violet-700 font-bold">Executing… {items.filter(i => i.status === 'Running' || i.status === 'Approved').length} remaining</span>}
        </div>
        {msg && <div className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded p-2">{msg}</div>}
        {plan.transport && <div className="text-[11px] text-indigo-800 bg-indigo-50 border border-indigo-200 rounded p-2">Transport request <b>{plan.transport.request}</b> — {plan.transport.status} ({plan.transport.description})</div>}
        <div className="text-[11px] text-slate-600 flex items-center gap-2">Effort saved: manual minutes per configuration
          <input value={minutes} onChange={e => setMinutes(e.target.value.replace(/[^0-9.]/g, ''))} className="w-16 border rounded px-1" placeholder="min" />
          {minutes ? <b>{automatedDone} verified automated item(s) × {minutes} min = {Math.round(automatedDone * Number(minutes) / 6) / 10} h</b> : <span className="text-slate-400">enter your manual effort per item to calculate savings</span>}
        </div>

        <div className="flex flex-wrap gap-2">
          <select className="border rounded-lg px-2 py-1 text-[11px]" value={filter.object} onChange={e => { setFilter(f => ({ ...f, object: e.target.value })); setPage(0); }}><option value="">All objects</option>{objects.map(o => <option key={o}>{o}</option>)}</select>
          <select className="border rounded-lg px-2 py-1 text-[11px]" value={filter.status} onChange={e => { setFilter(f => ({ ...f, status: e.target.value })); setPage(0); }}><option value="">All statuses</option>{Object.keys(STATUS_COLOR).filter(count).map(s => <option key={s}>{s}</option>)}</select>
          <input className="border rounded-lg px-2 py-1 text-[11px]" placeholder="Search key / reason" value={filter.q} onChange={e => { setFilter(f => ({ ...f, q: e.target.value })); setPage(0); }} />
          <button className="text-[11px] underline text-slate-500" onClick={() => setSel(new Set(rows.filter(canRun).map(i => i.id)))}>Select all executable in view ({rows.filter(canRun).length})</button>
          <button className="text-[11px] underline text-slate-500" onClick={() => setSel(new Set())}>Clear</button>
          <span className="text-[11px] text-slate-500 self-center">{rows.length.toLocaleString('en-US')} of {items.length.toLocaleString('en-US')}</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-[11px]">
            <thead><tr className="bg-slate-100 text-slate-600">{['', 'Agent / object', 'Key', 'Classification', 'Status', 'Mechanism'].map(h => <th key={h} className="text-left p-2 font-black">{h}</th>)}</tr></thead>
            <tbody>
              {rows.slice(page * size, page * size + size).map(i => (
                <React.Fragment key={i.id}>
                  <tr className="border-t border-slate-100 hover:bg-slate-50 cursor-pointer align-top" onClick={() => setOpen(open === i.id ? null : i.id)}>
                    <td className="p-2" onClick={e => e.stopPropagation()}><input type="checkbox" disabled={!canRun(i) || running} checked={sel.has(i.id)} onChange={e => setSel(s => { const n = new Set(s); e.target.checked ? n.add(i.id) : n.delete(i.id); return n; })} /></td>
                    <td className="p-2"><div className="font-bold">{i.objectName}</div><div className="text-[9px] text-slate-400">{i.agent}</div></td>
                    <td className="p-2 font-mono">{i.key}</td>
                    <td className="p-2">{i.category}</td>
                    <td className="p-2"><span className="px-2 py-0.5 rounded-full text-white text-[9px] font-bold" style={{ background: STATUS_COLOR[i.status] || '#334155' }}>{i.status}</span></td>
                    <td className="p-2 text-[10px] text-slate-500">{i.mechanism}</td>
                  </tr>
                  {open === i.id && (
                    <tr className="bg-slate-50"><td colSpan={6} className="p-3 space-y-2">
                      <div className="text-[11px]"><b>Reason:</b> {i.reason}</div>
                      {i.rows.length > 0 && (
                        <table className="w-full text-[10px] border border-slate-200">
                          <thead><tr className="bg-white text-slate-500">{['Configuration', 'ECC value', 'Current S/4HANA value', 'Proposed S/4HANA value', 'Action'].map(h => <th key={h} className="text-left p-1">{h}</th>)}</tr></thead>
                          <tbody>{i.rows.map((r: any) => {
                            const editable = i.payload && canRun(i) && !r.mappable && !['PARNUM', 'PARTYP', 'RCVPRN', 'RCVPRT', 'SNDPRN', 'SNDPRT', 'MESTYP'].includes(r.field);
                            return (
                              <tr key={r.field} className="border-t border-slate-100">
                                <td className="p-1 font-mono">{r.field}</td><td className="p-1">{r.ecc}</td><td className="p-1">{r.s4 || <span className="text-slate-300">—</span>}</td>
                                <td className="p-1">{editable ? <input className="border rounded px-1 w-28" value={edits[i.id]?.[r.field] ?? r.proposed} onChange={e => setEdits(x => ({ ...x, [i.id]: { ...(x[i.id] || {}), [r.field]: e.target.value } }))} /> : (r.proposed || <span className="text-amber-600">{r.mappable ? 'map in Target mappings' : ''}</span>)}</td>
                                <td className="p-1">{r.action}</td>
                              </tr>
                            );
                          })}</tbody>
                        </table>
                      )}
                      {i.manualSteps.length > 0 && <div className="text-[11px]"><b>Manual configuration steps:</b><ol className="list-decimal ml-5">{i.manualSteps.map((m: string, k: number) => <li key={k}>{m}</li>)}</ol></div>}
                      {i.snapshot && <div className="text-[11px]"><b>Pre-change snapshot:</b> {i.snapshot}</div>}
                      {i.verification?.length > 0 && <div className="text-[11px]"><b>Verification Agent:</b>{i.verification.map((v: any, k: number) => <div key={k} className={v.ok ? 'text-emerald-700' : 'text-rose-700'}>{v.ok ? '\u2714' : '\u2716'} {v.channel}: {v.result}</div>)}</div>}
                      {i.dependsOn.length > 0 && <div className="text-[10px] text-slate-500">Depends on: {i.dependsOn.map((d: string) => items.find(x => x.id === d)?.key).join(', ')}</div>}
                      {i.log.length > 0 && <div className="text-[10px] text-slate-600"><b>Execution log:</b>{i.log.map((l: any, k: number) => <div key={k}>{l.at.slice(11, 19)} {l.msg}</div>)}</div>}
                    </td></tr>
                  )}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex items-center gap-2 text-[11px]">
          <button disabled={page === 0} onClick={() => setPage(p => p - 1)} className="px-2 py-1 rounded bg-slate-100 disabled:opacity-40">Prev</button>
          <span>Page {page + 1} / {pages}</span>
          <button disabled={page >= pages - 1} onClick={() => setPage(p => p + 1)} className="px-2 py-1 rounded bg-slate-100 disabled:opacity-40">Next</button>
        </div>
        <details className="text-[11px]"><summary className="cursor-pointer font-bold text-slate-600">Discovery details ({plan.objects.length} configuration objects, {plan.reads.length} live reads{plan.errors.length ? `, ${plan.errors.length} errors` : ''})</summary>
          {plan.objects.map((o: any) => <div key={o.id}>{o.agent}: <b>{o.name}</b> — ECC {o.eccCount ?? 'n/a'} / S/4HANA {o.s4Count ?? 'n/a'} {o.note}</div>)}
          {plan.errors.map((e: any, k: number) => <div key={k} className="text-rose-700">{e.step}: {e.error}</div>)}
          {plan.approvals.map((a: any, k: number) => <div key={k} className="text-slate-500">{a.at} {a.dryRun ? 'Dry run' : 'Execution'} approved by {a.role} ({a.items} items)</div>)}
        </details>
      </div>
    </div>
  );
};

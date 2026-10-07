import React, { useCallback, useEffect, useState } from 'react';
import { api, Card, Check, Input, Btn, ResultLine, FieldLabel, type Result } from './adminUi';
import { RBAC_PROFILES } from '../services/sapService';

type Folder = { id: string; path: string; label: string; enabled: boolean; recursive: boolean; extensions: string[]; maxFileSizeMB: number; allowedRoles: string[] };
type Status = { running: boolean; startedAt?: string; finishedAt?: string; scanned: number; parsed: number; unchanged: number; skipped: number; failed: number; removed: number; current?: string; message?: string };
type Doc = { id: string; folderId: string; file: string; relPath: string; kind: string; size: number; modified: string; chunks: number; error?: string; summary?: string };
type Source = { n: number; file: string; relPath: string; folder: string; kind: string; locator: string; text: string; score: number };

const FORMAT_GROUPS: [string, string[]][] = [
  ['PDF', ['.pdf']], ['Word', ['.doc', '.docx']], ['Excel', ['.xls', '.xlsx', '.xlsm']], ['CSV', ['.csv', '.tsv']], ['JSON', ['.json']], ['XML / IDoc XML', ['.xml']],
  ['Text', ['.txt', '.log', '.md']], ['IDoc flat file', ['.idoc']], ['EDI X12 / EDIFACT', ['.edi', '.x12', '.edifact', '.edf', '.dat']]
];
const fmtSize = (b: number) => b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;

export const LocalAgentPanel: React.FC = () => {
  const [folders, setFolders] = useState<Folder[]>([]);
  const [autoMinutes, setAutoMinutes] = useState(60);
  const [status, setStatus] = useState<Status | null>(null);
  const [stats, setStats] = useState<{ id: string; documents: number; failed: number; skipped: number; passages: number }[]>([]);
  const [inv, setInv] = useState<{ documents: number; passages: number; byKind: Record<string, number> } | null>(null);
  const [docs, setDocs] = useState<Doc[]>([]);
  const [docFilter, setDocFilter] = useState('');
  const [newPath, setNewPath] = useState('');
  const [tests, setTests] = useState<Record<string, Result & { byExt?: Record<string, number> }>>({});
  const [result, setResult] = useState<Result>(null);
  const [dirty, setDirty] = useState(false);
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<{ text: string; sources: Source[] } | null>(null);
  const [busy, setBusy] = useState('');
  const roles = Object.keys(RBAC_PROFILES || {});

  const loadDocs = useCallback(() => api(`/api/admin/local-agent/documents${docFilter ? `?q=${encodeURIComponent(docFilter)}` : ''}`).then(d => setDocs(d.documents)).catch(() => {}), [docFilter]);
  const load = useCallback(async () => {
    const d = await api('/api/admin/local-agent');
    setFolders(d.config.folders); setAutoMinutes(d.config.autoReindexMinutes); setStatus(d.status); setStats(d.stats); setInv(d.inventory); setDirty(false);
  }, []);
  useEffect(() => { load().catch(e => setResult({ ok: false, message: e.message })); }, [load]);
  useEffect(() => { loadDocs(); }, [loadDocs]);

  // Poll while indexing so progress is visible in real time.
  useEffect(() => {
    if (!status?.running) return;
    const t = setInterval(async () => {
      const d = await api('/api/admin/local-agent/status').catch(() => null);
      if (!d) return;
      setStatus(d.status); setStats(d.stats); setInv(d.inventory);
      if (!d.status.running) loadDocs();
    }, 1500);
    return () => clearInterval(t);
  }, [status?.running, loadDocs]);

  const update = (i: number, patch: Partial<Folder>) => { setFolders(prev => prev.map((f, j) => j === i ? { ...f, ...patch } : f)); setDirty(true); };
  const testFolder = async (key: string, path: string, recursive = true) => {
    setTests(prev => ({ ...prev, [key]: { ok: true, message: 'Checking access…' } }));
    const r = await api('/api/admin/local-agent/test-folder', { method: 'POST', body: JSON.stringify({ path, recursive }) }).catch(e => ({ ok: false, message: e.message }));
    setTests(prev => ({ ...prev, [key]: r }));
    return r;
  };
  const addFolder = async () => {
    const r = await testFolder('new', newPath.trim());
    if (!r.ok) return;
    setFolders(prev => [...prev, { id: '', path: newPath.trim(), label: newPath.trim().split(/[\\/]/).filter(Boolean).pop() || newPath.trim(), enabled: true, recursive: true, extensions: [], maxFileSizeMB: 25, allowedRoles: [] }]);
    setNewPath(''); setDirty(true);
  };
  const save = async (thenIndex: boolean) => {
    setBusy('save');
    try {
      await api('/api/admin/local-agent', { method: 'PUT', body: JSON.stringify({ folders, autoReindexMinutes: autoMinutes }) });
      await load();
      setResult({ ok: true, message: 'Local Agent settings saved.' });
      if (thenIndex) await reindex(false);
    } catch (e: any) { setResult({ ok: false, message: e.message }); }
    finally { setBusy(''); }
  };
  const reindex = async (full: boolean) => {
    const r = await api('/api/admin/local-agent/reindex', { method: 'POST', body: JSON.stringify({ full }) });
    setStatus({ ...r.status, running: true });
  };
  const ask = async () => {
    setBusy('ask'); setAnswer(null);
    try {
      const r = await api('/api/local-agent/ask', { method: 'POST', body: JSON.stringify({ question, userRole: 'Administrator' }) });
      setAnswer({ text: r.text, sources: r.toolResults?.[0]?.data?.sources || [] });
    } catch (e: any) { setAnswer({ text: e.message, sources: [] }); }
    finally { setBusy(''); }
  };
  const toggle = <T,>(list: T[], v: T, all: T[]) => { const cur = list.length ? list : all; const next = cur.includes(v) ? cur.filter(x => x !== v) : [...cur, v]; return next.length === all.length ? [] : next; };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[['Folders', folders.length], ['Documents indexed', inv?.documents ?? 0], ['Searchable passages', inv?.passages ?? 0], ['Failed / skipped', stats.reduce((a, s) => a + s.failed + s.skipped, 0)]].map(([l, v]) => (
          <div key={String(l)} className="bg-slate-50 border border-slate-200 rounded-2xl px-4 py-3">
            <div className="text-[10px] font-black uppercase tracking-wider text-slate-500">{l}</div>
            <div className="text-xl font-black text-[#002f5a]">{v}</div>
          </div>
        ))}
      </div>
      {inv && Object.keys(inv.byKind).length > 0 && <div className="flex flex-wrap gap-1.5">{Object.entries(inv.byKind).map(([k, n]) => <span key={k} className="text-[10px] font-black uppercase bg-slate-100 text-slate-600 rounded px-2 py-1">{k}: {n}</span>)}</div>}

      <Card title="Indexing">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs text-slate-600">
            {status?.running
              ? <>Indexing… {status.parsed} read, {status.unchanged} unchanged, {status.failed} failed of {status.scanned} scanned{status.current && <div className="text-[11px] text-slate-400 truncate max-w-xl">{status.current}</div>}</>
              : status?.finishedAt ? `${status.message || ''} Last run ${new Date(status.finishedAt).toLocaleString()} — ${status.parsed} read, ${status.unchanged} unchanged, ${status.failed} failed, ${status.skipped} skipped, ${status.removed} removed.` : 'Not indexed yet.'}
          </div>
          <div className="flex gap-1.5">
            <Btn disabled={!!status?.running || dirty} onClick={() => reindex(false)}>Index new &amp; changed files</Btn>
            <Btn disabled={!!status?.running || dirty} onClick={() => reindex(true)}>Full re-index</Btn>
          </div>
        </div>
        {status?.running && <div className="h-1.5 bg-slate-200 rounded-full overflow-hidden"><div className="h-full bg-[#002f5a] animate-pulse" style={{ width: `${Math.min(100, ((status.parsed + status.unchanged + status.failed + status.skipped) / Math.max(status.scanned, 1)) * 100)}%` }} /></div>}
        <div className="flex items-center gap-2 text-xs text-slate-600">
          <span>Re-index automatically every</span>
          <div className="w-20"><Input value={String(autoMinutes)} onChange={v => { setAutoMinutes(Number(v.replace(/\D/g, '')) || 0); setDirty(true); }} placeholder="60" /></div>
          <span>minutes (0 = off).</span>
        </div>
      </Card>

      <Card title="Archive folders">
        {!folders.length && <div className="text-sm text-slate-500">No folders yet. Add a local path (e.g. D:\archive\edi) or a network share (e.g. \\fileserver\sap\idoc-archive).</div>}
        {folders.map((f, i) => {
          const key = f.id || `new${i}`;
          const st = stats.find(s => s.id === f.id);
          const t = tests[key];
          return (
            <div key={key} className="bg-white border border-slate-200 rounded-xl p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm text-slate-700 min-w-0">
                  <span className="font-black">{f.label}</span> <span className="text-slate-500 break-all">{f.path}</span>
                  {f.path.startsWith('\\\\') && <span className="ml-2 text-[10px] font-black uppercase bg-indigo-100 text-indigo-700 rounded px-1.5 py-0.5">Network share</span>}
                  {st && <span className="ml-2 text-[11px] text-slate-500">{st.documents} indexed · {st.passages} passages{st.failed ? ` · ${st.failed} failed` : ''}{st.skipped ? ` · ${st.skipped} skipped` : ''}</span>}
                </div>
                <div className="flex gap-1.5">
                  <Btn onClick={() => testFolder(key, f.path, f.recursive)}>Test access</Btn>
                  <Btn onClick={() => { setFolders(prev => prev.filter((_, j) => j !== i)); setDirty(true); }}>Remove</Btn>
                </div>
              </div>
              {t && <ResultLine r={t} />}
              {t?.byExt && Object.keys(t.byExt).length > 0 && <div className="text-[11px] text-slate-500">{Object.entries(t.byExt).map(([e, n]) => `${e} ${n}`).join(' · ')}</div>}
              <div className="grid md:grid-cols-4 gap-2">
                <FieldLabel label="Display name"><Input value={f.label} onChange={v => update(i, { label: v })} placeholder="EDI archive" /></FieldLabel>
                <FieldLabel label="Max file size (MB)"><Input value={String(f.maxFileSizeMB)} onChange={v => update(i, { maxFileSizeMB: Number(v.replace(/\D/g, '')) || 1 })} placeholder="25" /></FieldLabel>
                <FieldLabel label="Status"><Check label="Enabled" checked={f.enabled} onChange={v => update(i, { enabled: v })} /></FieldLabel>
                <FieldLabel label="Sub-folders"><Check label="Include sub-folders" checked={f.recursive} onChange={v => update(i, { recursive: v })} /></FieldLabel>
              </div>
              <FieldLabel label="File formats" hint="All highlighted = every supported format.">
                <div className="flex flex-wrap gap-1.5">
                  {FORMAT_GROUPS.map(([label, exts]) => {
                    const on = !f.extensions.length || exts.every(e => f.extensions.includes(e));
                    const allExts = FORMAT_GROUPS.flatMap(g => g[1]);
                    return <button key={label} type="button" onClick={() => { let cur = f.extensions.length ? f.extensions : allExts; cur = on ? cur.filter(e => !exts.includes(e)) : [...new Set([...cur, ...exts])]; update(i, { extensions: cur.length === allExts.length ? [] : cur }); }}
                      className={`px-2 py-1 rounded-lg text-[11px] font-bold border ${on ? 'bg-[#002f5a] text-white border-[#002f5a]' : 'bg-white text-slate-500 border-slate-300'}`}>{label}</button>;
                  })}
                </div>
              </FieldLabel>
              <FieldLabel label="Roles that can ask about this folder" hint="All highlighted = every role.">
                <div className="flex flex-wrap gap-1.5">
                  {roles.map(r => {
                    const on = !f.allowedRoles.length || f.allowedRoles.includes(r);
                    return <button key={r} type="button" onClick={() => update(i, { allowedRoles: toggle(f.allowedRoles, r, roles) })} className={`px-2 py-1 rounded-lg text-[11px] font-bold border ${on ? 'bg-[#002f5a] text-white border-[#002f5a]' : 'bg-white text-slate-500 border-slate-300'}`}>{r}</button>;
                  })}
                </div>
              </FieldLabel>
            </div>
          );
        })}
        <div className="flex flex-wrap gap-2 items-end">
          <div className="flex-1 min-w-[260px]"><FieldLabel label="Add folder" hint="Absolute path on this server, or a UNC network share the server's service account can read."><Input value={newPath} onChange={setNewPath} placeholder="D:\archive\edi   or   \\fileserver\sap\idoc-archive" /></FieldLabel></div>
          <Btn disabled={!newPath.trim()} onClick={addFolder}>Test &amp; add</Btn>
        </div>
        <ResultLine r={tests.new && !tests.new.ok ? tests.new : null} />
        <div className="flex justify-end gap-2">
          {dirty && <span className="text-[11px] text-amber-700 self-center">Unsaved changes</span>}
          <Btn disabled={busy === 'save' || !dirty} onClick={() => save(false)}>Save</Btn>
          <Btn primary disabled={busy === 'save' || !dirty} onClick={() => save(true)}>Save &amp; index</Btn>
        </div>
        <ResultLine r={result} />
      </Card>

      <Card title="Ask the Local Agent">
        <div className="text-[11px] text-slate-500">In the chat, start a question with “Local Agent:”, mention “local files” / “archive”, a file name, X12 / EDIFACT, or a file type such as “in the PDF files”.</div>
        <div className="flex gap-2">
          <div className="flex-1"><Input value={question} onChange={setQuestion} placeholder="e.g. Which IDocs in the archive have status 51?" /></div>
          <Btn primary disabled={!question.trim() || busy === 'ask'} onClick={ask}>{busy === 'ask' ? 'Searching…' : 'Ask'}</Btn>
        </div>
        {answer && (
          <div className="space-y-2">
            <div className="bg-white border border-slate-200 rounded-xl p-3 text-sm text-slate-700 whitespace-pre-wrap">{answer.text}</div>
            {answer.sources.map(s => (
              <details key={s.n} className="bg-white border border-slate-200 rounded-lg px-3 py-2 text-xs">
                <summary className="cursor-pointer text-slate-700"><span className="font-black">[{s.n}] {s.file}</span> <span className="text-slate-400">{s.kind} · {s.locator} · {s.folder}</span></summary>
                <pre className="mt-2 whitespace-pre-wrap text-[11px] text-slate-600 max-h-48 overflow-auto">{s.text}</pre>
              </details>
            ))}
          </div>
        )}
      </Card>

      <Card title="Indexed documents">
        <div className="w-72"><Input value={docFilter} onChange={setDocFilter} placeholder="Filter by name or type" /></div>
        <div className="max-h-72 overflow-auto">
          <table className="w-full text-xs">
            <thead><tr className="text-left text-[10px] uppercase text-slate-500"><th className="py-1 pr-2">File</th><th className="pr-2">Type</th><th className="pr-2">Size</th><th className="pr-2">Modified</th><th className="pr-2">Passages</th><th>Details</th></tr></thead>
            <tbody>{docs.map(d => (
              <tr key={d.id} className="border-t border-slate-100 align-top">
                <td className="py-1 pr-2 text-slate-700 break-all">{d.relPath}</td>
                <td className={`pr-2 whitespace-nowrap font-bold ${d.kind === 'Failed' ? 'text-rose-600' : d.kind === 'Skipped' ? 'text-amber-600' : 'text-slate-600'}`}>{d.kind}</td>
                <td className="pr-2 whitespace-nowrap text-slate-500">{fmtSize(d.size)}</td>
                <td className="pr-2 whitespace-nowrap text-slate-500">{new Date(d.modified).toLocaleDateString()}</td>
                <td className="pr-2 text-slate-500">{d.chunks}</td>
                <td className="text-slate-500">{d.error || d.summary}</td>
              </tr>))}</tbody>
          </table>
          {!docs.length && <div className="text-xs text-slate-500 py-2">No documents indexed yet.</div>}
        </div>
      </Card>
    </div>
  );
};

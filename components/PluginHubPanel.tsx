import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, Card, Check, Input, Select, Btn, ResultLine, FieldLabel, type Result } from './adminUi';

type Field = { key: string; label: string; type: 'text' | 'secret' | 'select'; options?: [string, string][]; placeholder?: string; required: boolean; hint?: string; env?: string; source: 'console' | 'environment' | ''; value: string; secretSet?: boolean };
type Status = { state: 'connected' | 'error' | 'not-configured' | 'disabled'; message: string; details: [string, string][]; latencyMs?: number; checkedAt?: string };
type Plugin = { id: string; label: string; category: string; description: string; enabled: boolean; configured: boolean; fields: Field[]; status: Status | null };

const STYLE: Record<string, string> = { connected: 'bg-emerald-100 text-emerald-700', error: 'bg-rose-100 text-rose-700', 'not-configured': 'bg-amber-100 text-amber-700', disabled: 'bg-slate-200 text-slate-600', testing: 'bg-blue-100 text-blue-700' };
const LABEL: Record<string, string> = { connected: 'Connected', error: 'Error', 'not-configured': 'Not configured', disabled: 'Disabled', testing: 'Testing…' };
const BAR: Record<string, string> = { connected: 'bg-emerald-500', error: 'bg-rose-500', 'not-configured': 'bg-amber-400', disabled: 'bg-slate-300', testing: 'bg-blue-400 animate-pulse' };
const REFRESH_MS = 60_000;

export const PluginHubPanel: React.FC<{ focus?: string }> = ({ focus }) => {
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [testing, setTesting] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<string | null>(focus || null);
  const [form, setForm] = useState<{ enabled: boolean; fields: Record<string, string>; secrets: Record<string, string>; clearSecrets: string[] }>({ enabled: true, fields: {}, secrets: {}, clearSecrets: [] });
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [result, setResult] = useState<Result>(null);
  const [busy, setBusy] = useState('');
  const [lastRun, setLastRun] = useState<string>('');
  const mounted = useRef(true);

  const replace = (p: Plugin) => setPlugins(prev => prev.map(x => x.id === p.id ? p : x));
  const testOne = useCallback(async (id: string) => {
    setTesting(prev => new Set(prev).add(id));
    try { const r = await api(`/api/admin/plugins/${id}/test`, { method: 'POST' }); if (mounted.current) replace(r.plugin); }
    catch (e: any) { setResult({ ok: false, message: e.message }); }
    finally { if (mounted.current) setTesting(prev => { const n = new Set(prev); n.delete(id); return n; }); }
  }, []);
  const testAll = useCallback(async (list: Plugin[]) => {
    await Promise.all(list.map(p => testOne(p.id)));
    if (mounted.current) setLastRun(new Date().toLocaleTimeString());
  }, [testOne]);

  useEffect(() => {
    mounted.current = true;
    api('/api/admin/plugins').then(d => { setPlugins(d.plugins); testAll(d.plugins); }).catch(e => setResult({ ok: false, message: e.message }));
    return () => { mounted.current = false; };
  }, [testAll]);

  useEffect(() => {
    if (!autoRefresh || !plugins.length) return;
    const t = setInterval(() => testAll(plugins), REFRESH_MS);
    return () => clearInterval(t);
  }, [autoRefresh, plugins.length, testAll]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const p = plugins.find(x => x.id === editing);
    if (p) setForm({ enabled: p.enabled, fields: Object.fromEntries(p.fields.filter(f => f.type !== 'secret').map(f => [f.key, f.value || ''])), secrets: {}, clearSecrets: [] });
  }, [editing, plugins.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = (p: Plugin) => {
    setBusy('save');
    api(`/api/admin/plugins/${p.id}`, { method: 'POST', body: JSON.stringify(form) })
      .then(r => { replace(r.plugin); setResult({ ok: r.plugin.status?.state === 'connected', message: `${p.label} saved. Live test: ${r.plugin.status?.message || 'not run'}` }); setEditing(null); })
      .catch(e => setResult({ ok: false, message: e.message }))
      .finally(() => setBusy(''));
  };

  const stateOf = (p: Plugin) => testing.has(p.id) ? 'testing' : p.status?.state || (p.configured ? 'not-configured' : 'not-configured');
  const counts = plugins.reduce((a, p) => { const s = p.status?.state || 'not-configured'; a[s] = (a[s] || 0) + 1; return a; }, {} as Record<string, number>);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {(['connected', 'error', 'not-configured', 'disabled'] as const).map(s => (
          <div key={s} className="bg-slate-50 border border-slate-200 rounded-2xl px-4 py-3">
            <div className="text-[10px] font-black uppercase tracking-wider text-slate-500">{LABEL[s]}</div>
            <div className="text-xl font-black text-[#002f5a]">{counts[s] || 0}</div>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-[11px] text-slate-500">{testing.size ? `Running ${testing.size} live test(s)…` : lastRun ? `Last live check ${lastRun}` : ''}</div>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-[11px] text-slate-600 cursor-pointer"><input type="checkbox" checked={autoRefresh} onChange={e => setAutoRefresh(e.target.checked)} className="accent-[#002f5a]" />Re-test every 60 s</label>
          <Btn disabled={testing.size > 0} onClick={() => testAll(plugins)}>Test all now</Btn>
        </div>
      </div>
      <ResultLine r={result} />

      <div className="space-y-3">
        {plugins.map(p => {
          const st = stateOf(p);
          const open = editing === p.id;
          return (
            <div key={p.id} className={`bg-white border rounded-2xl overflow-hidden ${focus === p.id ? 'border-[#002f5a]' : 'border-slate-200'}`}>
              <div className="flex items-stretch">
                <div className={`w-1.5 ${BAR[st]}`} />
                <div className="flex-1 p-3 space-y-1.5 min-w-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-sm text-slate-700">
                      <span className="font-black">{p.label}</span>
                      <span className="ml-2 text-[10px] font-black uppercase bg-slate-100 text-slate-600 rounded px-1.5 py-0.5">{p.category}</span>
                      <span className={`ml-2 text-[10px] font-black uppercase rounded px-1.5 py-0.5 ${STYLE[st]}`}>{LABEL[st]}</span>
                      {p.status?.latencyMs !== undefined && st !== 'testing' && <span className="ml-2 text-[10px] text-slate-400">{p.status.latencyMs} ms</span>}
                    </div>
                    <div className="flex gap-1.5">
                      <Btn disabled={testing.has(p.id)} onClick={() => testOne(p.id)}>Test</Btn>
                      <Btn onClick={() => setEditing(open ? null : p.id)}>{open ? 'Close' : 'Configure'}</Btn>
                    </div>
                  </div>
                  <div className={`text-xs ${st === 'error' ? 'text-rose-700' : 'text-slate-600'} break-words`}>{st === 'testing' ? 'Contacting the platform…' : p.status?.message || p.description}</div>
                  {p.status?.details?.length ? (
                    <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-slate-500">
                      {p.status.details.map(([k, v]) => <span key={k}><span className="font-bold text-slate-600">{k}:</span> {v}</span>)}
                    </div>
                  ) : null}
                  {p.status?.checkedAt && <div className="text-[10px] text-slate-400">Checked {new Date(p.status.checkedAt).toLocaleTimeString()}</div>}
                </div>
              </div>

              {open && (
                <div className="border-t border-slate-100 p-4 bg-slate-50/60 space-y-3">
                  <div className="text-[11px] text-slate-500">{p.description}</div>
                  <Check label={`Use ${p.label}`} checked={form.enabled} onChange={v => setForm({ ...form, enabled: v })} />
                  <div className="grid md:grid-cols-2 gap-2">
                    {p.fields.map(f => {
                      const envNote = f.source === 'environment' ? ` (currently from deployment variable ${f.env})` : '';
                      if (f.type === 'select') return (
                        <FieldLabel key={f.key} label={f.label}><Select value={form.fields[f.key] || f.options?.[0][0] || ''} onChange={v => setForm({ ...form, fields: { ...form.fields, [f.key]: v } })} options={f.options || []} /></FieldLabel>
                      );
                      if (f.type === 'secret') return (
                        <FieldLabel key={f.key} label={`${f.label}${f.required ? ' *' : ''}`} hint={`Stored encrypted; never shown again.${envNote}`}>
                          {f.key === 'serviceAccountJson'
                            ? <textarea value={form.secrets[f.key] || ''} onChange={e => setForm({ ...form, secrets: { ...form.secrets, [f.key]: e.target.value } })} rows={3} placeholder={f.secretSet ? 'Saved — paste a new key to replace' : 'Paste the JSON key'} className="w-full font-mono text-xs bg-white border border-slate-200 rounded-xl px-3 py-2" />
                            : <Input value={form.secrets[f.key] || ''} onChange={v => setForm({ ...form, secrets: { ...form.secrets, [f.key]: v } })} type="password" placeholder={f.secretSet ? 'Saved — leave blank to keep' : f.label} />}
                          {f.secretSet && f.source === 'console' && (
                            <label className="flex items-center gap-1.5 text-[10px] text-slate-500 mt-1"><input type="checkbox" checked={form.clearSecrets.includes(f.key)} onChange={e => setForm({ ...form, clearSecrets: e.target.checked ? [...form.clearSecrets, f.key] : form.clearSecrets.filter(k => k !== f.key) })} />Remove the saved value</label>
                          )}
                        </FieldLabel>
                      );
                      return (
                        <FieldLabel key={f.key} label={`${f.label}${f.required ? ' *' : ''}`} hint={envNote ? envNote.trim() : f.hint}>
                          <Input value={form.fields[f.key] || ''} onChange={v => setForm({ ...form, fields: { ...form.fields, [f.key]: v } })} placeholder={f.placeholder || f.label} />
                        </FieldLabel>
                      );
                    })}
                  </div>
                  <div className="flex gap-2 justify-end">
                    <Btn onClick={() => setEditing(null)}>Cancel</Btn>
                    <Btn primary disabled={busy === 'save'} onClick={() => save(p)}>{busy === 'save' ? 'Saving & testing…' : 'Save & test'}</Btn>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <Card title="Other connections">
        <div className="text-[11px] text-slate-600">SAP systems are configured on the SAP Connection and ECC tabs; MCP servers on the MCP Servers tab. All of them appear with their live status in the chat “Plugin Connectivity Hub” card.</div>
      </Card>
    </div>
  );
};

import React, { useCallback, useEffect, useState } from 'react';
import { api, Card, Check, Input, Select, Btn, ResultLine, FieldLabel, secretPlaceholder, type Result } from './adminUi';
import { RBAC_PROFILES } from '../services/sapService';

type McpTool = { name: string; description: string; inputSchema: any };
type McpServer = {
  id: string; name: string; description: string; enabled: boolean; builtin: boolean;
  transport: 'streamable-http' | 'sse' | 'stdio' | 'local'; url: string; command: string; args: string[]; cwd: string; env: Record<string, string>; secretEnvName: string;
  auth: 'none' | 'bearer' | 'api-key' | 'basic' | 'oauth2-client-credentials'; apiKeyHeader: string; username: string; tokenUrl: string; clientId: string; scope: string;
  timeoutMs: number; allowedTools: string[]; allowedRoles: string[]; secretSet?: boolean;
  status?: { state: 'connected' | 'builtin' | 'error' | 'disabled' | 'not-checked'; message: string; checkedAt?: string; serverInfo?: string; tools: McpTool[] };
};
type Form = Omit<McpServer, 'args' | 'env'> & { argsText: string; envText: string; secret: string; isNew: boolean };

const BLANK: Omit<Form, 'id' | 'name'> = {
  description: '', enabled: true, builtin: false, transport: 'streamable-http', url: '', command: '', argsText: '', cwd: '', envText: '', secretEnvName: '',
  auth: 'none', apiKeyHeader: 'X-API-Key', username: '', tokenUrl: '', clientId: '', scope: '', timeoutMs: 30000, allowedTools: [], allowedRoles: [], secret: '', isNew: true
};

// Starting points only — every field stays editable and nothing is reported as working until the live test succeeds.
const TEMPLATES: { label: string; form: Partial<Form> }[] = [
  { label: 'Custom server — Streamable HTTP', form: { transport: 'streamable-http' } },
  { label: 'Custom server — HTTP + SSE (legacy)', form: { transport: 'sse' } },
  { label: 'Custom server — local process (stdio)', form: { transport: 'stdio', timeoutMs: 60000 } },
  { label: 'GitHub (remote MCP server)', form: { id: 'github', name: 'GitHub', transport: 'streamable-http', url: 'https://api.githubcopilot.com/mcp/', auth: 'bearer', description: 'Repositories, issues and pull requests. Secret = GitHub personal access token.' } },
  { label: 'GitHub (local npx server)', form: { id: 'github_local', name: 'GitHub (local)', transport: 'stdio', command: 'npx', argsText: '-y\n@modelcontextprotocol/server-github', secretEnvName: 'GITHUB_PERSONAL_ACCESS_TOKEN', timeoutMs: 60000, description: 'Runs the GitHub MCP server on this host. Secret = GitHub personal access token.' } },
  { label: 'File system (local npx server)', form: { id: 'filesystem', name: 'File system', transport: 'stdio', command: 'npx', argsText: '-y\n@modelcontextprotocol/server-filesystem\nC:/sap', timeoutMs: 60000, description: 'Read files in the listed folder(s).' } }
];

const toForm = (s: McpServer): Form => ({ ...s, argsText: (s.args || []).join('\n'), envText: Object.entries(s.env || {}).map(([k, v]) => `${k}=${v}`).join('\n'), secret: '', isNew: false });
const fromForm = (f: Form) => ({
  ...f, args: f.argsText.split('\n').map(x => x.trim()).filter(Boolean),
  env: Object.fromEntries(f.envText.split('\n').map(l => l.trim()).filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1)])),
  argsText: undefined, envText: undefined, isNew: undefined, status: undefined, secret: f.secret || undefined
});

const STATE_STYLE: Record<string, string> = { connected: 'bg-emerald-100 text-emerald-700', builtin: 'bg-indigo-100 text-indigo-700', error: 'bg-rose-100 text-rose-700', disabled: 'bg-slate-200 text-slate-600', 'not-checked': 'bg-amber-100 text-amber-700' };
const STATE_LABEL: Record<string, string> = { connected: 'Connected', builtin: 'Enabled', error: 'Error', disabled: 'Disabled', 'not-checked': 'Not checked' };
const TRANSPORT_LABEL: Record<string, string> = { 'streamable-http': 'Streamable HTTP', sse: 'HTTP + SSE', stdio: 'stdio (local process)', local: 'In-process' };

const schemaProps = (schema: any): { name: string; type: string; required: boolean; description: string }[] => {
  const props = schema?.properties || {};
  const req: string[] = schema?.required || [];
  return Object.entries(props).map(([name, p]: [string, any]) => ({ name, type: String(p?.type || 'any').toLowerCase(), required: req.includes(name), description: p?.description || '' }));
};
const argSkeleton = (schema: any) => JSON.stringify(Object.fromEntries(schemaProps(schema).filter(p => p.required).map(p => [p.name, p.type === 'number' || p.type === 'integer' ? 0 : p.type === 'boolean' ? false : p.type === 'array' ? [] : p.type === 'object' ? {} : ''])), null, 2);

export const McpServersPanel: React.FC<{ focus?: string }> = ({ focus }) => {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [stdioAllowed, setStdioAllowed] = useState(true);
  const [form, setForm] = useState<Form | null>(null);
  const [expanded, setExpanded] = useState<string | null>(focus || null);
  const [results, setResults] = useState<Record<string, Result>>({});
  const [busy, setBusy] = useState('');
  const [tryTool, setTryTool] = useState<{ server: string; tool: string; args: string; output?: string; ok?: boolean; ms?: number } | null>(null);
  const roles = Object.keys(RBAC_PROFILES || {});

  const setResult = (k: string, r: Result) => setResults(prev => ({ ...prev, [k]: r }));
  const run = async (key: string, fn: () => Promise<void>) => { setBusy(key); try { await fn(); } catch (e: any) { setResult(key, { ok: false, message: e.message }); } finally { setBusy(''); } };
  const load = useCallback(async () => { const d = await api('/api/admin/mcp'); setServers(d.servers); setStdioAllowed(d.stdioAllowed); return d.servers as McpServer[]; }, []);

  useEffect(() => {
    load().then(list => { const f = focus && list.find(s => s.id === focus); if (f) setForm(toForm(f)); }).catch(e => setResult('list', { ok: false, message: e.message }));
  }, [load, focus]);

  const replace = (s: McpServer) => setServers(prev => prev.some(x => x.id === s.id) ? prev.map(x => x.id === s.id ? s : x) : [...prev, s]);
  const test = (id: string) => run(`test:${id}`, async () => {
    const r = await api(`/api/admin/mcp/${id}/test`, { method: 'POST' });
    replace(r.server);
    setResult(`test:${id}`, { ok: r.server.status.state === 'connected', message: r.server.status.message });
  });
  const save = () => form && run('save', async () => {
    const r = await api('/api/admin/mcp', { method: 'POST', body: JSON.stringify(fromForm(form)) });
    replace(r.server);
    const st = r.server.status;
    setResult(`test:${r.server.id}`, { ok: r.server.builtin || st.state === 'connected', message: r.server.builtin ? 'Saved.' : `Saved. Live check: ${st.message}` });
    setExpanded(r.server.id);
    setForm(null);
  });
  const remove = (id: string) => run(`remove:${id}`, async () => {
    if (!window.confirm(`Remove MCP server ${id}? Its stored secret is deleted too.`)) return;
    await api(`/api/admin/mcp/${id}`, { method: 'DELETE' });
    setServers(prev => prev.filter(s => s.id !== id));
    if (form?.id === id) setForm(null);
  });
  const callTool = () => tryTool && run('call', async () => {
    let args: any;
    try { args = tryTool.args.trim() ? JSON.parse(tryTool.args) : {}; } catch { setTryTool({ ...tryTool, ok: false, output: 'Arguments must be valid JSON.' }); return; }
    const r = await api(`/api/admin/mcp/${tryTool.server}/call`, { method: 'POST', body: JSON.stringify({ tool: tryTool.tool, args }) });
    const out = r.result?.text ?? r.result;
    setTryTool({ ...tryTool, ok: r.ok, ms: r.ms, output: (typeof out === 'string' ? out : JSON.stringify(out, null, 2)).slice(0, 20000) });
  });

  const isUp = (s: McpServer) => s.enabled && (s.status?.state === 'connected' || s.status?.state === 'builtin');
  const liveTools = servers.reduce((n, s) => n + (isUp(s) ? s.status!.tools.filter(t => !s.allowedTools.length || s.allowedTools.includes(t.name)).length : 0), 0);
  const f = form;
  const setF = (patch: Partial<Form>) => setForm(prev => prev ? { ...prev, ...patch } : prev);
  const toggleList = (key: 'allowedTools' | 'allowedRoles', value: string, all: string[]) => {
    if (!f) return;
    const current = f[key].length ? f[key] : all;
    const next = current.includes(value) ? current.filter(x => x !== value) : [...current, value];
    setF({ [key]: next.length === all.length ? [] : next } as any);
  };
  const formTools = f ? (servers.find(s => s.id === f.id)?.status?.tools || []).map(t => t.name) : [];

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-3">
        {[['MCP servers', servers.length], ['Ready / enabled', `${servers.filter(isUp).length} / ${servers.filter(s => s.enabled).length}`], ['Tools available to agents', liveTools]].map(([l, v]) => (
          <div key={String(l)} className="bg-slate-50 border border-slate-200 rounded-2xl px-4 py-3">
            <div className="text-[10px] font-black uppercase tracking-wider text-slate-500">{l}</div>
            <div className="text-xl font-black text-[#002f5a]">{v}</div>
          </div>
        ))}
      </div>
      <ResultLine r={results.list || null} />

      <Card title="Registered MCP servers">
        {servers.map(s => {
          const st = s.status || { state: 'not-checked', message: '', tools: [] };
          const open = expanded === s.id;
          return (
            <div key={s.id} className={`bg-white border rounded-xl p-3 space-y-2 ${focus === s.id ? 'border-[#002f5a]' : 'border-slate-200'}`}>
              <div className="flex flex-wrap items-center gap-2 justify-between">
                <div className="text-sm text-slate-700 min-w-0">
                  <span className="font-black">{s.name}</span> <span className="text-slate-400">({s.id})</span>
                  <span className={`ml-2 text-[10px] font-black uppercase rounded px-1.5 py-0.5 ${STATE_STYLE[s.enabled ? st.state : 'disabled']}`}>{STATE_LABEL[s.enabled ? st.state : 'disabled']}</span>
                  <span className="ml-2 text-[10px] font-black uppercase bg-slate-100 text-slate-600 rounded px-1.5 py-0.5">{TRANSPORT_LABEL[s.transport]}</span>
                  {s.builtin && <span className="ml-2 text-[10px] font-black uppercase bg-indigo-100 text-indigo-700 rounded px-1.5 py-0.5">Built-in</span>}
                  <div className="text-[11px] text-slate-500 truncate">{s.transport === 'stdio' ? [s.command, ...s.args].join(' ') : s.url}{s.auth !== 'none' && ` · auth: ${s.auth}${s.secretSet ? ' (secret stored)' : ' (no secret stored)'}`}{st.serverInfo && ` · ${st.serverInfo}`}</div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {!s.builtin && <Btn disabled={!!busy} onClick={() => test(s.id)}>{busy === `test:${s.id}` ? 'Testing…' : 'Test connection'}</Btn>}
                  <Btn disabled={!!busy} onClick={() => setExpanded(open ? null : s.id)}>{open ? 'Hide tools' : `Tools (${st.tools.length})`}</Btn>
                  <Btn disabled={!!busy} onClick={() => setForm(toForm(s))}>Configure</Btn>
                  {!s.builtin && <Btn disabled={!!busy} onClick={() => remove(s.id)}>Remove</Btn>}
                </div>
              </div>
              {s.description && <div className="text-[11px] text-slate-500">{s.description}</div>}
              <ResultLine r={results[`test:${s.id}`] || (st.state === 'error' ? { ok: false, message: st.message } : null)} />
              {open && (
                <div className="border-t border-slate-100 pt-2 space-y-2">
                  {!st.tools.length && <div className="text-xs text-slate-500">{s.builtin ? 'No tools.' : 'No tools discovered yet — run Test connection.'}</div>}
                  {st.tools.map(t => {
                    const blocked = s.allowedTools.length > 0 && !s.allowedTools.includes(t.name);
                    return (
                      <div key={t.name} className="bg-slate-50 border border-slate-200 rounded-lg p-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-xs font-black text-slate-800">{t.name}{blocked && <span className="ml-2 text-[10px] font-black uppercase bg-slate-200 text-slate-600 rounded px-1.5 py-0.5">Not allowed</span>}</div>
                          <Btn disabled={!!busy || !s.enabled} onClick={() => setTryTool({ server: s.id, tool: t.name, args: argSkeleton(t.inputSchema) })}>Run test call</Btn>
                        </div>
                        <div className="text-[11px] text-slate-600 mt-1 line-clamp-3">{t.description}</div>
                        {schemaProps(t.inputSchema).length > 0 && (
                          <table className="w-full text-[11px] mt-1.5">
                            <tbody>{schemaProps(t.inputSchema).map(p => (
                              <tr key={p.name} className="border-t border-slate-200/70">
                                <td className="py-0.5 pr-2 font-mono text-slate-700 whitespace-nowrap">{p.name}{p.required && <span className="text-rose-500">*</span>}</td>
                                <td className="py-0.5 pr-2 text-slate-500 whitespace-nowrap">{p.type}</td>
                                <td className="py-0.5 text-slate-500">{p.description}</td>
                              </tr>))}</tbody>
                          </table>
                        )}
                        {tryTool?.server === s.id && tryTool.tool === t.name && (
                          <div className="mt-2 space-y-1.5">
                            <textarea value={tryTool.args} onChange={e => setTryTool({ ...tryTool, args: e.target.value })} rows={4} className="w-full font-mono text-xs bg-white border border-slate-200 rounded-lg px-2 py-1.5" />
                            <div className="flex gap-2 items-center">
                              <Btn primary disabled={busy === 'call'} onClick={callTool}>{busy === 'call' ? 'Calling…' : 'Call tool (live)'}</Btn>
                              <Btn onClick={() => setTryTool(null)}>Close</Btn>
                              {tryTool.ms !== undefined && <span className={`text-[11px] font-bold ${tryTool.ok ? 'text-emerald-600' : 'text-rose-600'}`}>{tryTool.ok ? 'Succeeded' : 'Failed'} in {tryTool.ms} ms</span>}
                            </div>
                            {tryTool.output !== undefined && <pre className="max-h-60 overflow-auto text-[11px] bg-slate-900 text-slate-100 rounded-lg p-2 whitespace-pre-wrap">{tryTool.output}</pre>}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        <div className="flex flex-wrap justify-end gap-2 items-center">
          <span className="text-[10px] font-black uppercase tracking-wider text-slate-500">Add MCP server</span>
          <div className="w-72">
            <Select value="" onChange={v => { const t = TEMPLATES[Number(v)]; if (t) setForm({ ...BLANK, id: '', name: '', ...t.form } as Form); }}
              options={[['', 'Choose a starting point…'], ...TEMPLATES.map((t, i) => [String(i), t.label] as [string, string]).filter(([i]) => stdioAllowed || TEMPLATES[Number(i)].form.transport !== 'stdio')]} />
          </div>
        </div>
      </Card>

      {f && (
        <Card title={f.isNew ? 'Add MCP server' : `Configure ${f.name} (${f.id})`}>
          {f.builtin && <div className="text-[11px] text-indigo-700 bg-indigo-50 rounded-lg px-3 py-2">Built-in server: connection is managed by this application (SAP system settings). You can enable/disable it and restrict which tools and roles may use it.</div>}
          <div className="text-[10px] font-black uppercase tracking-[0.18em] text-slate-500 pt-1">General</div>
          <div className="grid md:grid-cols-3 gap-2">
            <FieldLabel label="Server ID" hint="Lowercase letters, digits, underscores. Prefixes tool names."><Input value={f.id} disabled={!f.isNew} onChange={v => setF({ id: v.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} placeholder="e.g. servicenow" /></FieldLabel>
            <FieldLabel label="Display name"><Input value={f.name} disabled={f.builtin} onChange={v => setF({ name: v })} placeholder="e.g. ServiceNow ITSM" /></FieldLabel>
            <FieldLabel label="Status"><Check label="Enabled for agents" checked={f.enabled} onChange={v => setF({ enabled: v })} /></FieldLabel>
          </div>
          {!f.builtin && <FieldLabel label="Description"><Input value={f.description} onChange={v => setF({ description: v })} placeholder="What this server provides (shown to administrators)" /></FieldLabel>}

          {!f.builtin && <>
            <div className="text-[10px] font-black uppercase tracking-[0.18em] text-slate-500 pt-2">Connection</div>
            <div className="grid md:grid-cols-3 gap-2">
              <FieldLabel label="Transport">
                <Select value={f.transport} onChange={v => setF({ transport: v as Form['transport'] })}
                  options={[['streamable-http', 'Streamable HTTP (MCP 2025-03-26+)'], ['sse', 'HTTP + SSE (MCP 2024-11-05)'], ...(stdioAllowed || f.transport === 'stdio' ? [['stdio', 'stdio — local process on this server'] as [string, string]] : [])]} />
              </FieldLabel>
              {f.transport !== 'stdio' ? (
                <div className="md:col-span-2"><FieldLabel label="Server URL" hint="The MCP endpoint, e.g. https://host/mcp (Streamable HTTP) or https://host/sse (SSE)."><Input value={f.url} onChange={v => setF({ url: v })} placeholder="https://mcp.example.com/mcp" /></FieldLabel></div>
              ) : (<>
                <FieldLabel label="Command" hint="Executable on this server's PATH."><Input value={f.command} onChange={v => setF({ command: v })} placeholder="npx / node / python / uvx" /></FieldLabel>
                <FieldLabel label="Working directory (optional)"><Input value={f.cwd} onChange={v => setF({ cwd: v })} placeholder="C:/mcp/server" /></FieldLabel>
                <FieldLabel label="Arguments" hint="One per line.">
                  <textarea value={f.argsText} onChange={e => setF({ argsText: e.target.value })} rows={3} className="w-full font-mono text-xs bg-white border border-slate-200 rounded-xl px-3 py-2" placeholder={'-y\n@scope/mcp-server'} />
                </FieldLabel>
                <FieldLabel label="Environment variables" hint="KEY=VALUE per line. Not for secrets — use the secret field.">
                  <textarea value={f.envText} onChange={e => setF({ envText: e.target.value })} rows={3} className="w-full font-mono text-xs bg-white border border-slate-200 rounded-xl px-3 py-2" placeholder="LOG_LEVEL=info" />
                </FieldLabel>
                <FieldLabel label="Secret environment variable" hint="The stored secret is passed to the process under this name."><Input value={f.secretEnvName} onChange={v => setF({ secretEnvName: v })} placeholder="e.g. GITHUB_PERSONAL_ACCESS_TOKEN" /></FieldLabel>
              </>)}
            </div>

            <div className="text-[10px] font-black uppercase tracking-[0.18em] text-slate-500 pt-2">Authentication</div>
            <div className="grid md:grid-cols-3 gap-2">
              {f.transport !== 'stdio' && (
                <FieldLabel label="Method">
                  <Select value={f.auth} onChange={v => setF({ auth: v as Form['auth'] })} options={[['none', 'None'], ['bearer', 'Bearer token'], ['api-key', 'API key header'], ['basic', 'Basic (user + password)'], ['oauth2-client-credentials', 'OAuth 2.0 client credentials']]} />
                </FieldLabel>
              )}
              {f.transport !== 'stdio' && f.auth === 'api-key' && <FieldLabel label="Header name"><Input value={f.apiKeyHeader} onChange={v => setF({ apiKeyHeader: v })} placeholder="X-API-Key" /></FieldLabel>}
              {f.transport !== 'stdio' && f.auth === 'basic' && <FieldLabel label="User"><Input value={f.username} onChange={v => setF({ username: v })} placeholder="Technical user" /></FieldLabel>}
              {f.transport !== 'stdio' && f.auth === 'oauth2-client-credentials' && <>
                <FieldLabel label="Token URL"><Input value={f.tokenUrl} onChange={v => setF({ tokenUrl: v })} placeholder="https://idp/oauth/token" /></FieldLabel>
                <FieldLabel label="Client ID"><Input value={f.clientId} onChange={v => setF({ clientId: v })} placeholder="Client ID" /></FieldLabel>
                <FieldLabel label="Scope (optional)"><Input value={f.scope} onChange={v => setF({ scope: v })} placeholder="mcp.read" /></FieldLabel>
              </>}
              {(f.transport === 'stdio' || f.auth !== 'none') && (
                <FieldLabel label={f.transport === 'stdio' ? 'Secret value' : f.auth === 'bearer' ? 'Token' : f.auth === 'api-key' ? 'API key' : f.auth === 'basic' ? 'Password' : 'Client secret'} hint="Stored encrypted on the server; never shown again.">
                  <Input value={f.secret} onChange={v => setF({ secret: v })} type="password" placeholder={secretPlaceholder(!!f.secretSet, 'Secret')} />
                </FieldLabel>
              )}
            </div>
          </>}

          <div className="text-[10px] font-black uppercase tracking-[0.18em] text-slate-500 pt-2">Governance</div>
          <div className="grid md:grid-cols-3 gap-2">
            <FieldLabel label="Timeout (ms)" hint="Per connect and per tool call."><Input value={String(f.timeoutMs)} onChange={v => setF({ timeoutMs: Number(v.replace(/\D/g, '')) || 0 })} placeholder="30000" /></FieldLabel>
            <div className="md:col-span-2">
              <FieldLabel label="Roles allowed to use this server" hint="Click to exclude/include. All highlighted = every role.">
                <div className="flex flex-wrap gap-1.5">
                  {roles.map(r => {
                    const on = !f.allowedRoles.length || f.allowedRoles.includes(r);
                    return <button key={r} type="button" onClick={() => toggleList('allowedRoles', r, roles)} className={`px-2 py-1 rounded-lg text-[11px] font-bold border ${on ? 'bg-[#002f5a] text-white border-[#002f5a]' : 'bg-white text-slate-500 border-slate-300'}`}>{r}</button>;
                  })}
                </div>
              </FieldLabel>
            </div>
          </div>
          <FieldLabel label="Tools exposed to agents" hint={formTools.length ? 'Click to exclude/include. All highlighted = every tool the server offers, including ones it adds later.' : 'Save and test the connection to list this server\'s tools.'}>
            <div className="flex flex-wrap gap-1.5">
              {formTools.map(t => {
                const on = !f.allowedTools.length || f.allowedTools.includes(t);
                return <button key={t} type="button" onClick={() => toggleList('allowedTools', t, formTools)} className={`px-2 py-1 rounded-lg text-[11px] font-mono border ${on ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-slate-500 border-slate-300'}`}>{t}</button>;
              })}
            </div>
          </FieldLabel>

          <ResultLine r={results.save || null} />
          <div className="flex gap-2 justify-end">
            <Btn onClick={() => setForm(null)}>Cancel</Btn>
            <Btn primary disabled={busy === 'save' || !f.id} onClick={save}>{busy === 'save' ? 'Saving & testing…' : f.builtin ? 'Save' : 'Save & test connection'}</Btn>
          </div>
        </Card>
      )}
    </div>
  );
};

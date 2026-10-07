import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

type Tab = 'ldap' | 'sap' | 'ecc' | 'local' | 'external' | 'ai';
const TABS: { id: Tab; label: string }[] = [
  { id: 'ldap', label: 'LDAP + Bootstrap' }, { id: 'sap', label: 'SAP Connection' }, { id: 'ecc', label: 'ECC' },
  { id: 'local', label: 'Local' }, { id: 'external', label: 'External Systems' }, { id: 'ai', label: 'AI Model' }
];

type SystemForm = {
  id: string; type: string; description: string; url: string; client: string; connectivity: string; auth: string; user: string;
  destinationName: string; webgui: string; fiori: string; oauthTokenUrl: string; oauthClientId: string;
  hanaAccess: string; cdsFirst: boolean; hanaGuardrails: boolean; writeEnabled: boolean; language: string;
  password?: string; apiKey?: string; oauthClientSecret?: string; passwordSet?: boolean; apiKeySet?: boolean;
  source?: string; isDefault?: boolean; lastDiscovery?: { at: string; items: Capability[] } | null;
};
type Capability = { capability: string; status: string; detail: string };
type Result = { ok: boolean; message: string } | null;

const NEW_SYSTEM: SystemForm = {
  id: '', type: 'S4HANA', description: '', url: '', client: '', connectivity: 'direct', auth: 'basic', user: '', destinationName: '',
  webgui: '', fiori: '', oauthTokenUrl: '', oauthClientId: '', hanaAccess: 'adt-freestyle', cdsFirst: true, hanaGuardrails: true, writeEnabled: false, language: 'EN'
};

const api = async (url: string, init?: RequestInit) => {
  const res = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', 'x-sap-system': '', ...(init?.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
};

const Card: React.FC<{ title: string; children: React.ReactNode; className?: string }> = ({ title, children, className }) => (
  <div className={`bg-slate-50 border border-slate-200 rounded-2xl p-4 ${className || ''}`}>
    <div className="text-[10px] font-black uppercase tracking-[0.18em] text-slate-700 mb-3">{title}</div>
    <div className="space-y-2">{children}</div>
  </div>
);
const Check: React.FC<{ label: string; checked: boolean; onChange: (v: boolean) => void; hint?: string }> = ({ label, checked, onChange, hint }) => (
  <label className="flex items-center justify-between bg-white border border-slate-200 rounded-xl px-3 py-2.5 text-sm text-slate-700 cursor-pointer" title={hint}>
    <span>{label}</span><input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} className="w-4 h-4 accent-[#002f5a]" />
  </label>
);
const Input: React.FC<{ value: string; onChange: (v: string) => void; placeholder: string; type?: string; disabled?: boolean }> = ({ value, onChange, placeholder, type, disabled }) => (
  <input type={type || 'text'} value={value} disabled={disabled} onChange={e => onChange(e.target.value)} placeholder={placeholder} autoComplete={type === 'password' ? 'new-password' : 'off'}
    className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2.5 text-sm text-slate-700 placeholder:text-slate-400 disabled:bg-slate-100" />
);
const Select: React.FC<{ value: string; onChange: (v: string) => void; options: [string, string][] }> = ({ value, onChange, options }) => (
  <select value={value} onChange={e => onChange(e.target.value)} className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2.5 text-sm text-slate-700">
    {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
  </select>
);
const Btn: React.FC<{ onClick: () => void; children: React.ReactNode; primary?: boolean; disabled?: boolean }> = ({ onClick, children, primary, disabled }) => (
  <button type="button" onClick={onClick} disabled={disabled}
    className={`px-4 py-2 rounded-xl text-[11px] font-black uppercase tracking-wider border transition disabled:opacity-50 ${primary ? 'bg-[#002f5a] text-white border-[#002f5a] hover:bg-[#003d75]' : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'}`}>{children}</button>
);
const ResultLine: React.FC<{ r: Result }> = ({ r }) => r ? <div className={`text-xs rounded-lg px-3 py-2 ${r.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>{r.message}</div> : null;
const secretPlaceholder = (set: boolean, label: string) => set ? `${label} (saved — leave blank to keep)` : label;

export const SystemAdministrationModal: React.FC<{ open: boolean; onClose: () => void }> = (props) =>
  props.open ? createPortal(<SystemAdministrationWindow {...props} />, document.body) : null;

const SystemAdministrationWindow: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  const [tab, setTab] = useState<Tab>('ldap');
  const [session, setSession] = useState<{ authenticated: boolean; setupMode: boolean; adminPasswordConfigured: boolean; user: string | null } | null>(null);
  const [login, setLogin] = useState({ username: 'admin', password: '' });
  const [data, setData] = useState<any>(null);
  const [settings, setSettings] = useState<any>(null);
  const [secrets, setSecrets] = useState<Record<string, any>>({ external: {} });
  const [roleText, setRoleText] = useState('');
  const [systemForm, setSystemForm] = useState<SystemForm | null>(null);
  const [results, setResults] = useState<Record<string, Result>>({});
  const [discovery, setDiscovery] = useState<Record<string, Capability[]>>({});
  const [busy, setBusy] = useState('');
  const [banner, setBanner] = useState<Result>(null);
  const [ldapTestUser, setLdapTestUser] = useState('');

  const setResult = (k: string, r: Result) => setResults(prev => ({ ...prev, [k]: r }));
  const load = useCallback(async () => {
    const s = await api('/api/admin/session');
    setSession(s);
    if (!s.authenticated) return;
    const d = await api('/api/admin/settings');
    setData(d); setSettings(d.settings); setRoleText(d.settings.roleAccess.join(', ')); setSecrets({ external: {} });
  }, []);

  useEffect(() => { if (open) load().catch(e => setBanner({ ok: false, message: e.message })); }, [open, load]);
  if (!open) return null;

  const upd = (path: string, value: any) => setSettings((prev: any) => {
    const next = structuredClone(prev);
    const keys = path.split('.');
    let o = next; for (const k of keys.slice(0, -1)) o = o[k] ??= {};
    o[keys[keys.length - 1]] = value;
    return next;
  });
  const run = async (key: string, fn: () => Promise<void>) => { setBusy(key); try { await fn(); } catch (e: any) { setResult(key, { ok: false, message: e.message }); } finally { setBusy(''); } };

  const saveSettings = () => run('save', async () => {
    const r = await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify({ settings: { ...settings, roleAccess: roleText.split(',').map(s => s.trim()).filter(Boolean) }, secrets }) });
    setBanner({ ok: true, message: r.note || 'Settings saved.' });
    await load();
  });

  const saveSystem = () => systemForm && run('system', async () => {
    await api('/api/admin/systems', { method: 'POST', body: JSON.stringify(systemForm) });
    setResult('system', { ok: true, message: `System ${systemForm.id.toUpperCase()} saved. Use Test and Discover to verify it.` });
    setSystemForm(null);
    await load();
  });
  const sysAction = (id: string, action: 'test' | 'discover' | 'default' | 'delete') => run(`${action}:${id}`, async () => {
    if (action === 'delete') { await api(`/api/admin/systems/${id}`, { method: 'DELETE' }); await load(); return; }
    if (action === 'default') { await api(`/api/admin/systems/${id}/default`, { method: 'POST' }); await load(); return; }
    const r = await api(`/api/admin/systems/${id}/${action}`, { method: 'POST' });
    if (action === 'test') setResult(`test:${id}`, { ok: r.success, message: r.message });
    else setDiscovery(prev => ({ ...prev, [id]: r.items }));
  });

  const header = (
    <div className="bg-[#002f5a] text-white px-6 py-4 flex items-center justify-between rounded-t-2xl">
      <div>
        <div className="text-sm font-black uppercase tracking-[0.2em]">System Administration</div>
        <div className="text-[11px] text-blue-100">Bootstrap, LDAP, SAP connections, roles, and enterprise settings</div>
      </div>
      <button type="button" onClick={onClose} className="px-3 py-1.5 border border-blue-200/60 rounded-lg text-[10px] font-black uppercase tracking-wider hover:bg-white/10">Close</button>
    </div>
  );

  if (!session?.authenticated) {
    return (
      <div className="fixed inset-0 z-[10000] bg-slate-900/60 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md">
          {header}
          <div className="p-6 space-y-3">
            <div className="text-sm text-slate-600">Sign in with the bootstrap admin or a directory account that has administration access.</div>
            <Input value={login.username} onChange={v => setLogin({ ...login, username: v })} placeholder="User" />
            <Input value={login.password} onChange={v => setLogin({ ...login, password: v })} placeholder="Password" type="password" />
            <ResultLine r={results.login || null} />
            <div className="flex justify-end"><Btn primary disabled={busy === 'login'} onClick={() => run('login', async () => { await api('/api/admin/login', { method: 'POST', body: JSON.stringify(login) }); setLogin({ ...login, password: '' }); await load(); })}>Sign in</Btn></div>
          </div>
        </div>
      </div>
    );
  }

  const systems: SystemForm[] = data?.systems || [];
  const s4Systems = systems.filter(x => x.type !== 'ECC');

  return (
    <div className="fixed inset-0 z-[10000] bg-slate-900/60 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl max-h-[92vh] flex flex-col">
        {header}
        <div className="p-6 overflow-y-auto space-y-4">
          <div className="flex flex-wrap gap-1 bg-slate-50 border border-slate-200 rounded-2xl p-1.5">
            {TABS.map(t => (
              <button key={t.id} type="button" onClick={() => setTab(t.id)}
                className={`px-4 py-2 rounded-xl text-[11px] font-black uppercase tracking-wider ${tab === t.id ? 'bg-[#002f5a] text-white' : 'text-slate-600 hover:bg-slate-200/60'}`}>{t.label}</button>
            ))}
          </div>

          {session.setupMode && <div className="bg-amber-50 border border-amber-300 text-amber-800 rounded-xl px-4 py-3 text-sm font-semibold">First-run setup: set an admin password below. Until then this console is only reachable from this machine.</div>}
          {!s4Systems.length && <div className="bg-amber-50 border border-amber-300 text-amber-800 rounded-xl px-4 py-3 text-sm font-semibold">No SAP connection is configured yet. Please complete the SAP Connection tab and save.</div>}
          {banner && <ResultLine r={banner} />}

          {settings && tab === 'ldap' && (
            <div className="grid md:grid-cols-2 gap-4">
              <Card title="Authentication">
                <Check label="Bootstrap admin enabled" checked={settings.security.bootstrapAdmin} onChange={v => upd('security.bootstrapAdmin', v)} />
                <Check label="LDAP authentication enabled" checked={settings.security.ldapEnabled} onChange={v => upd('security.ldapEnabled', v)} />
                <Check label="Require MFA" checked={settings.security.requireMfa} onChange={v => upd('security.requireMfa', v)} hint="When on, the local bootstrap admin cannot sign in; use a directory/SSO account whose identity provider enforces MFA." />
                <Input value={secrets.adminPassword || ''} onChange={v => setSecrets({ ...secrets, adminPassword: v })} type="password" placeholder={secretPlaceholder(!!data?.secrets?.adminPassword, 'Bootstrap admin password (min. 12 characters)')} />
              </Card>
              <Card title="Security">
                <Check label="Enable RBAC" checked={settings.security.rbac} onChange={v => upd('security.rbac', v)} />
                <Check label="Enable audit logging" checked={settings.security.auditLogging} onChange={v => upd('security.auditLogging', v)} />
                <Check label="Mask sensitive data" checked={settings.security.maskSensitive} onChange={v => upd('security.maskSensitive', v)} />
              </Card>
              <Card title="LDAP / SSO">
                <div className="grid grid-cols-2 gap-2">
                  <Input value={settings.ldap.url} onChange={v => upd('ldap.url', v)} placeholder="Server URL (ldaps://host:636)" />
                  <Input value={settings.ldap.baseDn} onChange={v => upd('ldap.baseDn', v)} placeholder="Base DN" />
                  <Input value={settings.ldap.bindDn} onChange={v => upd('ldap.bindDn', v)} placeholder="Bind DN (service account)" />
                  <Input value={secrets.ldapBindPassword || ''} onChange={v => setSecrets({ ...secrets, ldapBindPassword: v })} type="password" placeholder={secretPlaceholder(!!data?.secrets?.ldapBindPassword, 'Bind password')} />
                  <Input value={settings.ldap.userFilter} onChange={v => upd('ldap.userFilter', v)} placeholder="User filter, e.g. (uid={username})" />
                  <Input value={settings.ldap.adminGroup} onChange={v => upd('ldap.adminGroup', v)} placeholder="Admin group" />
                </div>
                <div className="flex gap-2 items-center">
                  <div className="flex-1"><Input value={ldapTestUser} onChange={setLdapTestUser} placeholder="Optional: user to look up" /></div>
                  <Btn disabled={busy === 'ldap'} onClick={() => run('ldap', async () => {
                    const r = await api('/api/admin/ldap/test', { method: 'POST', body: JSON.stringify({ ...settings.ldap, bindPassword: secrets.ldapBindPassword, username: ldapTestUser }) });
                    setResult('ldap', { ok: r.ok, message: r.message });
                  })}>Test LDAP connection</Btn>
                </div>
                <ResultLine r={results.ldap || null} />
              </Card>
              <Card title="Role access">
                <textarea value={roleText} onChange={e => setRoleText(e.target.value)} rows={5} className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2.5 text-sm text-slate-700" />
                <div className="text-[11px] text-slate-500">Comma-separated roles (directory groups) that can open this settings console.</div>
              </Card>
            </div>
          )}

          {settings && tab === 'sap' && (
            <div className="space-y-4">
              <Card title="Connected SAP systems">
                {!systems.length && <div className="text-sm text-slate-500">No systems yet.</div>}
                {systems.map(sys => (
                  <div key={sys.id} className="bg-white border border-slate-200 rounded-xl p-3 space-y-2">
                    <div className="flex flex-wrap items-center gap-2 justify-between">
                      <div className="text-sm text-slate-700">
                        <span className="font-black">{sys.id}</span> · {sys.type} · {sys.connectivity === 'btp-destination' ? `BTP destination ${sys.destinationName}` : sys.url} · client {sys.client || '-'}
                        {sys.isDefault && <span className="ml-2 text-[10px] font-black uppercase bg-emerald-100 text-emerald-700 rounded px-1.5 py-0.5">Default</span>}
                        <span className="ml-2 text-[10px] font-black uppercase bg-slate-100 text-slate-600 rounded px-1.5 py-0.5">{sys.source === 'environment' ? 'From deployment env' : 'Added in console'}</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        <Btn disabled={!!busy} onClick={() => sysAction(sys.id, 'test')}>Test</Btn>
                        {sys.type !== 'ECC' && <Btn disabled={!!busy} onClick={() => sysAction(sys.id, 'discover')}>{busy === `discover:${sys.id}` ? 'Discovering…' : 'Discover'}</Btn>}
                        {sys.type !== 'ECC' && !sys.isDefault && <Btn disabled={!!busy} onClick={() => sysAction(sys.id, 'default')}>Set default</Btn>}
                        <Btn disabled={!!busy} onClick={() => setSystemForm({ ...NEW_SYSTEM, ...sys, password: '', apiKey: '', oauthClientSecret: '' })}>Edit</Btn>
                        {sys.source === 'console' && <Btn disabled={!!busy} onClick={() => sysAction(sys.id, 'delete')}>Remove</Btn>}
                      </div>
                    </div>
                    <ResultLine r={results[`test:${sys.id}`] || null} />
                    {discovery[sys.id] && (
                      <table className="w-full text-xs">
                        <tbody>{discovery[sys.id].map(c => (
                          <tr key={c.capability} className="border-t border-slate-100">
                            <td className="py-1 pr-2 font-semibold text-slate-700 whitespace-nowrap">{c.capability}</td>
                            <td className={`py-1 pr-2 font-black uppercase text-[10px] whitespace-nowrap ${c.status === 'available' ? 'text-emerald-600' : c.status === 'partial' ? 'text-amber-600' : 'text-rose-600'}`}>{c.status}</td>
                            <td className="py-1 text-slate-600">{c.detail}</td>
                          </tr>))}</tbody>
                      </table>
                    )}
                  </div>
                ))}
                <div className="flex justify-between items-center">
                  <ResultLine r={results.system || null} />
                  <Btn primary onClick={() => setSystemForm({ ...NEW_SYSTEM })}>Add SAP system</Btn>
                </div>
              </Card>

              {systemForm && (
                <Card title={systemForm.source ? `Edit system ${systemForm.id}` : 'Add SAP system'}>
                  <div className="grid md:grid-cols-3 gap-2">
                    <Input value={systemForm.id} disabled={!!systemForm.source} onChange={v => setSystemForm({ ...systemForm, id: v.toUpperCase() })} placeholder="System ID (e.g. S4P)" />
                    <Input value={systemForm.description} onChange={v => setSystemForm({ ...systemForm, description: v })} placeholder="Description" />
                    <Select value={systemForm.type} onChange={v => setSystemForm({ ...systemForm, type: v })} options={[['S4HANA', 'S/4HANA (on-premise / private cloud)'], ['S4HANA_CLOUD', 'S/4HANA Cloud (public edition)'], ['ECC', 'SAP ECC']]} />
                    <Select value={systemForm.connectivity} onChange={v => setSystemForm({ ...systemForm, connectivity: v, auth: v === 'btp-destination' ? 'destination' : systemForm.auth === 'destination' ? 'basic' : systemForm.auth })} options={[['direct', 'Direct (URL reachable from this server)'], ['btp-destination', 'SAP BTP Destination / Cloud Connector']]} />
                    {systemForm.connectivity === 'direct'
                      ? <Input value={systemForm.url} onChange={v => setSystemForm({ ...systemForm, url: v })} placeholder="Gateway URL (https://host:port)" />
                      : <Input value={systemForm.destinationName} onChange={v => setSystemForm({ ...systemForm, destinationName: v })} placeholder="BTP destination name" />}
                    <Input value={systemForm.client} onChange={v => setSystemForm({ ...systemForm, client: v })} placeholder="SAP client (e.g. 100)" />
                    {systemForm.connectivity === 'direct' && (
                      <Select value={systemForm.auth} onChange={v => setSystemForm({ ...systemForm, auth: v })} options={[['basic', 'Basic (technical user)'], ['oauth2_client_credentials', 'OAuth 2.0 client credentials'], ['apikey', 'API key']]} />
                    )}
                    {systemForm.auth === 'basic' && <>
                      <Input value={systemForm.user} onChange={v => setSystemForm({ ...systemForm, user: v })} placeholder="User" />
                      <Input value={systemForm.password || ''} onChange={v => setSystemForm({ ...systemForm, password: v })} type="password" placeholder={secretPlaceholder(!!systemForm.passwordSet, 'Password')} />
                    </>}
                    {systemForm.auth === 'oauth2_client_credentials' && <>
                      <Input value={systemForm.oauthTokenUrl} onChange={v => setSystemForm({ ...systemForm, oauthTokenUrl: v })} placeholder="Token URL" />
                      <Input value={systemForm.oauthClientId} onChange={v => setSystemForm({ ...systemForm, oauthClientId: v })} placeholder="Client ID" />
                      <Input value={systemForm.oauthClientSecret || ''} onChange={v => setSystemForm({ ...systemForm, oauthClientSecret: v })} type="password" placeholder="Client secret" />
                    </>}
                    {systemForm.auth === 'apikey' && <Input value={systemForm.apiKey || ''} onChange={v => setSystemForm({ ...systemForm, apiKey: v })} type="password" placeholder={secretPlaceholder(!!systemForm.apiKeySet, 'API key')} />}
                    <Input value={systemForm.fiori} onChange={v => setSystemForm({ ...systemForm, fiori: v })} placeholder="Fiori launchpad URL (optional)" />
                    <Input value={systemForm.webgui} onChange={v => setSystemForm({ ...systemForm, webgui: v })} placeholder="WebGUI URL (optional)" />
                  </div>
                  <div className="grid md:grid-cols-3 gap-2">
                    <Check label="CDS views first (live SQL)" checked={systemForm.cdsFirst} onChange={v => setSystemForm({ ...systemForm, cdsFirst: v })} hint="Plan live SQL against SAP-released CDS views before raw tables." />
                    <Check label="Production guardrails" checked={systemForm.hanaGuardrails} onChange={v => setSystemForm({ ...systemForm, hanaGuardrails: v })} hint="Row cap, timeout, concurrency limit and mandatory filters on large tables." />
                    <Check label="Allow write actions" checked={systemForm.writeEnabled} onChange={v => setSystemForm({ ...systemForm, writeEnabled: v })} hint="Human-approved create/change actions. Off = read-only." />
                  </div>
                  <div className="flex gap-2 justify-end">
                    <Btn onClick={() => setSystemForm(null)}>Cancel</Btn>
                    <Btn primary disabled={busy === 'system' || !systemForm.id} onClick={saveSystem}>Save system</Btn>
                  </div>
                </Card>
              )}
            </div>
          )}

          {settings && tab === 'ecc' && (
            <Card title="SAP ECC connection">
              <Check label="ECC connection enabled" checked={settings.ecc.enabled} onChange={v => upd('ecc.enabled', v)} />
              <div className="grid md:grid-cols-3 gap-2">
                <Select value={settings.ecc.connector} onChange={v => upd('ecc.connector', v)} options={[['rfc-sdk', 'RFC (SAP NetWeaver RFC SDK)'], ['gateway-odata', 'SAP Gateway OData on ECC'], ['soap', 'SOAP RFC web service (SOAMANAGER)']]} />
                <Input value={settings.ecc.url} onChange={v => upd('ecc.url', v)} placeholder="URL (http://host:port) — Gateway/SOAP" />
                <Input value={settings.ecc.host} onChange={v => upd('ecc.host', v)} placeholder="Application server host" />
                <Input value={settings.ecc.port} onChange={v => upd('ecc.port', v)} placeholder="Port (e.g. 3300 for RFC, 8000 for HTTP)" />
                <Input value={settings.ecc.client} onChange={v => upd('ecc.client', v)} placeholder="Client (e.g. 800)" />
                <Input value={settings.ecc.systemId} onChange={v => upd('ecc.systemId', v)} placeholder="System ID" />
                <Input value={settings.ecc.user} onChange={v => upd('ecc.user', v)} placeholder="Technical user" />
                <Input value={secrets.eccPassword || ''} onChange={v => setSecrets({ ...secrets, eccPassword: v })} type="password" placeholder={secretPlaceholder(!!data?.secrets?.eccPassword, 'Password')} />
                <Input value={settings.ecc.language} onChange={v => upd('ecc.language', v)} placeholder="Language (EN)" />
              </div>
              <div className="text-[11px] text-slate-500">RFC needs the SAP NetWeaver RFC SDK on this server and a technical user with S_RFC + table read authorizations. Gateway/SOAP need the service activated in SICF/SOAMANAGER. Changes apply after a restart.</div>
              <div className="flex gap-2 items-center">
                <Btn disabled={busy === 'ecc'} onClick={() => run('ecc', async () => { const r = await api('/api/admin/ecc/test', { method: 'POST', body: JSON.stringify(settings.ecc) }); setResult('ecc', r); })}>Test network reachability</Btn>
                <ResultLine r={results.ecc || null} />
              </div>
            </Card>
          )}

          {settings && tab === 'local' && (
            <Card title="Local settings">
              <Input value={settings.local.knowledgePath} onChange={v => upd('local.knowledgePath', v)} placeholder="Local knowledge folder (e.g. C:/sap or /data/knowledge)" />
              <Input value={String(settings.local.auditRetentionDays)} onChange={v => upd('local.auditRetentionDays', Number(v) || 0)} placeholder="Audit log retention (days)" />
              <div className="text-[11px] text-slate-500">Applied after a restart.</div>
            </Card>
          )}

          {settings && tab === 'external' && (
            <div className="grid md:grid-cols-2 gap-4">
              {Object.entries(data?.externalCatalog || {}).map(([id, c]: [string, any]) => {
                const v = settings.external[id] || { enabled: false, url: '', account: '', clientId: '' };
                const set = (k: string, val: any) => upd(`external.${id}`, { ...v, [k]: val });
                return (
                  <Card key={id} title={c.label}>
                    <Check label={`Use ${c.label}${c.configuredFromEnv ? ' (also set in deployment env)' : ''}`} checked={!!v.enabled} onChange={x => set('enabled', x)} />
                    {c.fields.includes('url') && <Input value={v.url} onChange={x => set('url', x)} placeholder="URL / bucket / workspace" />}
                    {c.fields.includes('account') && <Input value={v.account} onChange={x => set('account', x)} placeholder="Account / project" />}
                    {c.fields.includes('clientId') && <Input value={v.clientId} onChange={x => set('clientId', x)} placeholder="Client / access key ID" />}
                    {c.fields.includes('secret') && <Input value={secrets.external?.[id] || ''} onChange={x => setSecrets({ ...secrets, external: { ...secrets.external, [id]: x } })} type="password" placeholder={secretPlaceholder(!!data?.secrets?.external?.[id], 'Secret / token')} />}
                  </Card>
                );
              })}
            </div>
          )}

          {settings && tab === 'ai' && (
            <Card title="AI model">
              <div className="grid md:grid-cols-2 gap-2">
                <Select value={settings.ai.provider} onChange={v => upd('ai.provider', v)} options={[['gemini', 'Google Gemini'], ['azure-openai', 'Azure OpenAI'], ['openai-compatible', 'OpenAI-compatible (OpenAI, Ollama, SAP AI Core proxy, …)']]} />
                <Input value={settings.ai.model} onChange={v => upd('ai.model', v)} placeholder={settings.ai.provider === 'gemini' ? 'Model (blank = built-in default)' : 'Model name'} />
                {settings.ai.provider !== 'gemini' && <Input value={settings.ai.endpoint} onChange={v => upd('ai.endpoint', v)} placeholder={settings.ai.provider === 'azure-openai' ? 'https://<resource>.openai.azure.com' : 'Base URL, e.g. http://localhost:11434/v1'} />}
                {settings.ai.provider === 'azure-openai' && <>
                  <Input value={settings.ai.deployment} onChange={v => upd('ai.deployment', v)} placeholder="Deployment name" />
                  <Input value={settings.ai.apiVersion} onChange={v => upd('ai.apiVersion', v)} placeholder="API version" />
                </>}
                <Input value={secrets.aiApiKey || ''} onChange={v => setSecrets({ ...secrets, aiApiKey: v })} type="password" placeholder={secretPlaceholder(!!data?.secrets?.aiApiKey, settings.ai.provider === 'gemini' ? 'API key (blank = deployment env key)' : 'API key')} />
              </div>
              <div className="flex gap-2 items-center">
                <Btn disabled={busy === 'ai'} onClick={() => run('ai', async () => { const r = await api('/api/admin/ai/test', { method: 'POST' }); setResult('ai', r); })}>Test saved model</Btn>
                <ResultLine r={results.ai || null} />
              </div>
              <div className="text-[11px] text-slate-500">Save first, then test. Agents, tools and SQL planning use the selected provider.</div>
            </Card>
          )}

          <div className="flex justify-between items-center pt-2">
            <button type="button" className="text-[11px] text-slate-500 underline" onClick={() => run('logout', async () => { await api('/api/admin/logout', { method: 'POST' }); await load(); })}>Sign out</button>
            <div className="flex gap-2">
              <Btn onClick={onClose}>Cancel</Btn>
              {tab !== 'sap' && <Btn primary disabled={busy === 'save'} onClick={saveSettings}>Save Settings</Btn>}
            </div>
          </div>
          <ResultLine r={results.save || null} />
        </div>
      </div>
    </div>
  );
};

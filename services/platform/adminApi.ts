// Server-only REST API behind the System Administration console. All routes except session/login
// require an administrator (or first-run setup mode from this machine). Secrets are write-only.
import net from 'net';
import express, { type Express, type Request } from 'express';
import { getAppSettings, saveAppSettings, EXTERNAL_SYSTEMS, type AppSettings } from './appSettings';
import { getSecret, setSecret, hasSecret, deleteSecret } from './secretStore';
import { adminPasswordConfigured, clearSession, inSetupMode, issueSession, ldapAuthenticate, login, readSession, requireAdmin, setAdminPassword } from './adminAuth';
import { listSapSystems, getSapSystem, defaultSapSystemId, sapOrigin, sapBasicAuth, type SapSystem } from './sapSystems';
import { readSystemsFile, saveSystemToFile, removeSystemFromFile, setDefaultSystemInFile } from './sapSystemsConfig';
import { testSapConnection } from './systemsApi';
import { runWithSapSystem } from './sapContext';
import { isProductionProfile } from './sapSystems';
import { listMcpServers, getMcpServer, getMcpStatus, saveMcpServer, deleteMcpServer, checkMcpServer, callMcpTool, mcpSecretSet } from './mcpServers';
import { listPluginDefs, getPluginDef, pluginView, savePlugin, testPlugin, testAllPlugins } from './pluginHub';

// Launching local processes is powerful; production deployments must opt in explicitly.
const stdioAllowed = () => process.env.MCP_ALLOW_STDIO ? /^(1|true|yes)$/i.test(process.env.MCP_ALLOW_STDIO) : !isProductionProfile();

const STANDARD_APIS = ['API_SALES_ORDER_SRV', 'API_BILLING_DOCUMENT_SRV', 'API_BUSINESS_PARTNER', 'API_PRODUCT_SRV', 'API_PURCHASEORDER_PROCESS_SRV', 'API_MATERIAL_STOCK_SRV', 'API_SUPPLIERINVOICE_PROCESS_SRV', 'API_JOURNALENTRYITEMBASIC_SRV', 'API_OUTBOUND_DELIVERY_SRV', 'API_GLACCOUNTINCHARTOFACCOUNTS_SRV'];

type Capability = { capability: string; status: 'available' | 'not available' | 'partial'; detail: string };
const lastDiscovery = new Map<string, { at: string; items: Capability[] }>();

async function discover(system: SapSystem): Promise<Capability[]> {
  return runWithSapSystem(system.id, async () => {
    const items: Capability[] = [];
    const auth = { Authorization: sapBasicAuth(system) };
    const client = system.client ? `sap-client=${system.client}` : '';
    const get = (path: string, accept = 'application/json') => fetch(`${sapOrigin(system)}${path}${path.includes('?') ? '&' : '?'}${client}`, { headers: { ...auth, Accept: accept }, signal: AbortSignal.timeout(30_000) });
    const conn = await testSapConnection(system);
    items.push({ capability: 'Connection', status: conn.success ? 'available' : 'not available', detail: conn.message });
    if (!conn.success) return items;
    try {
      const res = await get('/sap/public/info', 'application/xml');
      const xml = await res.text();
      const rel = (xml.match(/<RFCSAPRL>([^<]*)</) || [])[1];
      const sid = (xml.match(/<RFCSYSID>([^<]*)</) || [])[1];
      const db = (xml.match(/<RFCDBSYS>([^<]*)</) || [])[1];
      items.push({ capability: 'System information', status: rel ? 'available' : 'not available', detail: rel ? `SID ${sid}, release ${rel}, database ${db}` : `HTTP ${res.status}` });
    } catch (e: any) { items.push({ capability: 'System information', status: 'not available', detail: e?.message || String(e) }); }
    try {
      const res = await get('/sap/opu/odata/IWFND/CATALOGSERVICE;v=2/ServiceCollection/$count', 'text/plain');
      items.push({ capability: 'OData V2 service catalog', status: res.ok ? 'available' : 'not available', detail: res.ok ? `${(await res.text()).trim()} registered services` : `HTTP ${res.status}` });
    } catch (e: any) { items.push({ capability: 'OData V2 service catalog', status: 'not available', detail: e?.message || String(e) }); }
    try {
      const res = await get('/sap/opu/odata4/iwfnd/config/default/iwfnd/catalog/0002/ServiceGroups?$count=true&$top=0');
      const json: any = res.ok ? await res.json() : null;
      items.push({ capability: 'OData V4 service catalog', status: res.ok ? 'available' : 'not available', detail: res.ok ? `${json?.['@odata.count'] ?? '?'} service groups` : `HTTP ${res.status}` });
    } catch (e: any) { items.push({ capability: 'OData V4 service catalog', status: 'not available', detail: e?.message || String(e) }); }
    const apiResults = await Promise.all(STANDARD_APIS.map(async api => {
      try { const r = await get(`/sap/opu/odata/sap/${api}/$metadata`, 'application/xml'); await r.arrayBuffer(); return [api, r.ok] as const; } catch { return [api, false] as const; }
    }));
    const okApis = apiResults.filter(([, ok]) => ok).map(([a]) => a);
    items.push({ capability: 'Standard business APIs', status: okApis.length === STANDARD_APIS.length ? 'available' : okApis.length ? 'partial' : 'not available', detail: `${okApis.length}/${STANDARD_APIS.length} active${okApis.length < STANDARD_APIS.length ? `; not active: ${apiResults.filter(([, ok]) => !ok).map(([a]) => a).join(', ')} (activate in /IWFND/MAINT_SERVICE)` : ''}` });
    const { executeReadOnlySelect } = await import('../hanaDbIntelligenceService');
    const sql: any = await executeReadOnlySelect('SELECT COUNT( * ) AS N FROM T000', 1);
    items.push({ capability: 'Live SQL via ADT (HANA DB Intelligence)', status: 'error' in sql ? 'not available' : 'available', detail: 'error' in sql ? `${sql.error} — needs ADT (SICF /sap/bc/adt) and S_ADT_RES / S_DEVELOP display authorization; recommended for non-production systems only.` : 'Read-only Open SQL through ABAP Development Tools is reachable.' });
    if (!('error' in sql)) {
      const cds: any = await executeReadOnlySelect("SELECT COUNT( * ) AS N FROM ARS_W_API_STATE WHERE RELEASE_STATE = 'RELEASED'", 1);
      items.push({ capability: 'SAP-released CDS views', status: 'error' in cds ? 'not available' : 'available', detail: 'error' in cds ? cds.error : `${String(cds.rows?.[0]?.N || '').trim()} released API objects (CDS-first planning can use them).` });
    }
    lastDiscovery.set(system.id, { at: new Date().toISOString(), items });
    return items;
  });
}

function tcpReachable(host: string, port: number): Promise<{ ok: boolean; message: string }> {
  return new Promise(resolve => {
    const started = Date.now();
    const sock = net.connect({ host, port, timeout: 8000 }, () => { sock.destroy(); resolve({ ok: true, message: `${host}:${port} is reachable (${Date.now() - started} ms).` }); });
    sock.on('timeout', () => { sock.destroy(); resolve({ ok: false, message: `${host}:${port} did not answer within 8 s.` }); });
    sock.on('error', err => resolve({ ok: false, message: `${host}:${port}: ${err.message}` }));
  });
}

const editableSystem = (s: SapSystem, source: 'environment' | 'console') => ({
  id: s.id, type: s.type, description: s.description, url: s.url, client: s.client, connectivity: s.connectivity, auth: s.auth,
  user: s.user || '', destinationName: s.destinationName || '', webgui: s.webgui || '', fiori: s.fiori || '',
  oauthTokenUrl: s.oauth?.tokenUrl || '', oauthClientId: s.oauth?.clientId || '',
  hanaAccess: s.hanaAccess, cdsFirst: s.cdsFirst, hanaGuardrails: s.hanaGuardrails, writeEnabled: s.writeEnabled, language: s.language,
  passwordSet: !!s.password, apiKeySet: !!s.apiKey, source, isDefault: s.id === defaultSapSystemId(),
  lastDiscovery: lastDiscovery.get(s.id) || null
});

export function registerAdminRoutes(app: Express) {
  const json = express.json({ limit: '1mb' });

  app.get('/api/admin/session', (req, res) => {
    const session = readSession(req);
    res.json({ authenticated: !!session || inSetupMode(req), user: session?.user || (inSetupMode(req) ? 'setup' : null), setupMode: inSetupMode(req), adminPasswordConfigured: adminPasswordConfigured() });
  });

  app.post('/api/admin/login', json, async (req, res) => {
    const r = await login(String(req.body?.username || ''), String(req.body?.password || ''));
    if (!r.ok) return res.status(401).json({ error: r.message });
    issueSession(res, String(req.body.username), r.roles);
    res.json({ ok: true });
  });

  app.post('/api/admin/logout', (_req, res) => { clearSession(res); res.json({ ok: true }); });

  app.post('/api/admin/bootstrap', json, (req, res) => {
    if (!inSetupMode(req)) return res.status(403).json({ error: 'The admin password can only be set during first-run setup on this machine.' });
    try { setAdminPassword(String(req.body?.password || '')); } catch (e: any) { return res.status(400).json({ error: e.message }); }
    issueSession(res, 'admin', ['Administrator']);
    res.json({ ok: true });
  });

  app.get('/api/admin/settings', requireAdmin, (_req, res) => {
    const fileIds = new Set(readSystemsFile().systems.map(s => String(s.id).toUpperCase()));
    const s = getAppSettings();
    res.json({
      settings: s,
      secrets: {
        ldapBindPassword: hasSecret('ldap.bindPassword'), aiApiKey: hasSecret('ai.apiKey'), eccPassword: hasSecret('ecc.password') || !!process.env.SAP_ECC_PASSWORD,
        adminPassword: adminPasswordConfigured(),
        external: Object.fromEntries(Object.entries(EXTERNAL_SYSTEMS).map(([id, c]) => [id, hasSecret(`external.${id}.secret`) || !!(c.env.secret && process.env[c.env.secret])]))
      },
      externalCatalog: Object.fromEntries(Object.entries(EXTERNAL_SYSTEMS).map(([id, c]) => [id, { label: c.label, fields: Object.keys(c.env), configuredFromEnv: Object.values(c.env).some(k => k && process.env[k]) }])),
      systems: listSapSystems().map(sys => editableSystem(sys, fileIds.has(sys.id) ? 'console' : 'environment')),
      defaultSystem: defaultSapSystemId()
    });
  });

  app.put('/api/admin/settings', requireAdmin, json, (req, res) => {
    const body = req.body || {};
    const next = body.settings as Partial<AppSettings>;
    if (next?.roleAccess && !Array.isArray(next.roleAccess)) return res.status(400).json({ error: 'roleAccess must be a list.' });
    const sec = body.secrets || {};
    if (sec.ldapBindPassword) setSecret('ldap.bindPassword', String(sec.ldapBindPassword));
    if (sec.aiApiKey) setSecret('ai.apiKey', String(sec.aiApiKey));
    if (sec.eccPassword) setSecret('ecc.password', String(sec.eccPassword));
    if (sec.adminPassword) { try { setAdminPassword(String(sec.adminPassword)); } catch (e: any) { return res.status(400).json({ error: e.message }); } }
    for (const [id, v] of Object.entries(sec.external || {})) if (v && EXTERNAL_SYSTEMS[id]) setSecret(`external.${id}.secret`, String(v));
    if (sec.clearAiApiKey) deleteSecret('ai.apiKey');
    const saved = saveAppSettings(next || {});
    res.json({ ok: true, settings: saved, note: 'Saved. ECC and Local settings take full effect after the application restarts.' });
  });

  app.post('/api/admin/systems', requireAdmin, json, (req, res) => {
    const b = req.body || {};
    const id = String(b.id || '').toUpperCase();
    try {
      if (b.password) setSecret(`sap.${id}.password`, String(b.password));
      if (b.apiKey) setSecret(`sap.${id}.apiKey`, String(b.apiKey));
      if (b.oauthClientSecret) setSecret(`sap.${id}.oauthSecret`, String(b.oauthClientSecret));
      // Editing an environment-defined system keeps referencing its environment secret unless a new one is typed.
      const envPwd = [`SAP_${id}_PWD`, `SAP_${id}_PASSWORD`].find(k => process.env[k]);
      const envKey = process.env[`SAP_${id}_API_KEY`] ? `SAP_${id}_API_KEY` : undefined;
      saveSystemToFile({
        id, type: b.type, description: b.description, url: String(b.url || '').replace(/\/+$/, ''), client: b.client, connectivity: b.connectivity, auth: b.auth,
        user: b.user || undefined, destinationName: b.destinationName || undefined, webgui: b.webgui || undefined, fiori: b.fiori || undefined,
        password: getSecret(`sap.${id}.password`) ? `\${SECRET:sap.${id}.password}` : envPwd ? `\${${envPwd}}` : undefined,
        apiKey: getSecret(`sap.${id}.apiKey`) ? `\${SECRET:sap.${id}.apiKey}` : envKey ? `\${${envKey}}` : undefined,
        oauth: b.oauthClientId ? { tokenUrl: b.oauthTokenUrl, clientId: b.oauthClientId, clientSecret: `\${SECRET:sap.${id}.oauthSecret}` } : undefined,
        hanaAccess: b.hanaAccess, cdsFirst: !!b.cdsFirst, hanaGuardrails: !!b.hanaGuardrails, writeEnabled: !!b.writeEnabled, language: b.language || 'EN'
      });
      res.json({ ok: true, system: editableSystem(getSapSystem(id)!, 'console') });
    } catch (e: any) {
      res.status(400).json({ error: e.message });
    }
  });

  app.delete('/api/admin/systems/:id', requireAdmin, (req, res) => {
    const removed = removeSystemFromFile(req.params.id);
    if (!removed) return res.status(400).json({ error: 'Only systems added in this console can be removed here; environment-defined systems are removed from the deployment configuration.' });
    for (const k of ['password', 'apiKey', 'oauthSecret']) if (hasSecret(`sap.${req.params.id.toUpperCase()}.${k}`)) deleteSecret(`sap.${req.params.id.toUpperCase()}.${k}`);
    res.json({ ok: true });
  });

  app.post('/api/admin/systems/:id/default', requireAdmin, (req, res) => {
    if (!getSapSystem(req.params.id)) return res.status(404).json({ error: 'Unknown system.' });
    setDefaultSystemInFile(req.params.id);
    res.json({ ok: true, defaultSystem: defaultSapSystemId() });
  });

  app.post('/api/admin/systems/:id/test', requireAdmin, async (req, res) => {
    const s = getSapSystem(req.params.id);
    if (!s) return res.status(404).json({ error: 'Save the system first, then test it.' });
    res.json(await testSapConnection(s));
  });

  app.post('/api/admin/systems/:id/discover', requireAdmin, async (req, res) => {
    const s = getSapSystem(req.params.id);
    if (!s) return res.status(404).json({ error: 'Unknown system.' });
    if (s.type === 'ECC') return res.json({ items: [{ capability: 'Discovery', status: 'not available', detail: 'Capability discovery covers S/4HANA systems; use the ECC tab for ECC connectivity.' }] });
    res.json({ items: await discover(s) });
  });

  app.post('/api/admin/ldap/test', requireAdmin, json, async (req, res) => {
    const b = req.body || {};
    const r = await ldapAuthenticate(String(b.username || ''), b.password ? String(b.password) : undefined, {
      url: b.url, baseDn: b.baseDn, bindDn: b.bindDn, userFilter: b.userFilter,
      bindPassword: b.bindPassword || getSecret('ldap.bindPassword')
    });
    res.json(r);
  });

  app.post('/api/admin/ai/test', requireAdmin, async (_req, res) => {
    const { testConfiguredLlm } = await import('../geminiService');
    res.json(await testConfiguredLlm());
  });

  app.post('/api/admin/ecc/test', requireAdmin, json, async (req, res) => {
    const b = req.body || {};
    let host = String(b.host || ''), port = Number(b.port) || 0;
    if (b.url) { try { const u = new URL(b.url); host = u.hostname; port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80); } catch { /* fall back to host/port */ } }
    if (!host || !port) return res.json({ ok: false, message: 'Enter the ECC host and port (or URL) first.' });
    res.json(await tcpReachable(host, port));
  });

  app.post('/api/admin/ecc/logon-test', requireAdmin, async (_req, res) => {
    const { testEccLogon, eccLogonState } = await import('../eccLiveConnector');
    res.json({ ...testEccLogon(), state: eccLogonState() });
  });

  const mcpView = async (id: string) => {
    const s = getMcpServer(id)!;
    const { mcpHub } = await import('../mcpHubService');
    const builtinTools = s.builtin ? mcpHub.getRegistry().tools.filter(t => t.pluginName === id).map(t => ({ name: t.name, description: t.description, inputSchema: t.parameters })) : [];
    const status = getMcpStatus(id);
    return { ...s, secretSet: mcpSecretSet(id), status: s.builtin ? { state: s.enabled ? 'builtin' : 'disabled', message: 'Built-in connector — live status is shown per SAP system (SAP Connection / ECC tabs).', tools: builtinTools } : status };
  };

  app.get('/api/admin/mcp', requireAdmin, async (_req, res) => {
    res.json({ servers: await Promise.all(listMcpServers().map(s => mcpView(s.id))), stdioAllowed: stdioAllowed() });
  });

  app.post('/api/admin/mcp', requireAdmin, json, async (req, res) => {
    const b = req.body || {};
    if (b.transport === 'stdio' && !stdioAllowed()) return res.status(400).json({ error: 'Local (stdio) MCP servers are disabled in this deployment. Set MCP_ALLOW_STDIO=true to allow them.' });
    try {
      const saved = await saveMcpServer({ ...b, secret: b.secret ? String(b.secret) : undefined });
      if (saved.enabled && !saved.builtin) await checkMcpServer(saved.id);
      res.json({ ok: true, server: await mcpView(saved.id) });
    } catch (e: any) { res.status(400).json({ error: e.message }); }
  });

  app.delete('/api/admin/mcp/:id', requireAdmin, async (req, res) => {
    try { await deleteMcpServer(req.params.id); res.json({ ok: true }); } catch (e: any) { res.status(400).json({ error: e.message }); }
  });

  app.post('/api/admin/mcp/:id/test', requireAdmin, async (req, res) => {
    if (!getMcpServer(req.params.id)) return res.status(404).json({ error: 'Save the server first, then test it.' });
    await checkMcpServer(req.params.id);
    res.json({ server: await mcpView(req.params.id) });
  });

  app.post('/api/admin/mcp/:id/call', requireAdmin, json, async (req, res) => {
    const s = getMcpServer(req.params.id);
    if (!s) return res.status(404).json({ error: 'Unknown MCP server.' });
    const tool = String(req.body?.tool || '');
    const started = Date.now();
    try {
      if (s.builtin) {
        const { mcpHub } = await import('../mcpHubService');
        const result = await mcpHub.executeTool(tool, req.body?.args || {}, 'Administrator');
        return res.json({ ok: !result?.error, ms: Date.now() - started, result });
      }
      const result = await callMcpTool(s.id, tool, req.body?.args || {});
      res.json({ ok: true, ms: Date.now() - started, result });
    } catch (e: any) { res.json({ ok: false, ms: Date.now() - started, result: { error: e.message } }); }
  });

  app.get('/api/admin/plugins', requireAdmin, (_req, res) => {
    res.json({ plugins: listPluginDefs().map(pluginView) });
  });

  app.post('/api/admin/plugins/test-all', requireAdmin, async (_req, res) => {
    await testAllPlugins();
    res.json({ plugins: listPluginDefs().map(pluginView) });
  });

  app.post('/api/admin/plugins/:id', requireAdmin, json, async (req, res) => {
    const def = getPluginDef(req.params.id);
    if (!def) return res.status(404).json({ error: 'Unknown plugin.' });
    try {
      savePlugin(def.id, req.body || {});
      await testPlugin(def.id);
      res.json({ ok: true, plugin: pluginView(def) });
    } catch (e: any) { res.status(400).json({ error: e.message }); }
  });

  app.post('/api/admin/plugins/:id/test', requireAdmin, async (req, res) => {
    const def = getPluginDef(req.params.id);
    if (!def) return res.status(404).json({ error: 'Unknown plugin.' });
    await testPlugin(def.id);
    res.json({ plugin: pluginView(def) });
  });
}

export const isAdminRequest = (req: Request) => !!readSession(req) || inSetupMode(req);

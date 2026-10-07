// Server-only Plugin Hub: configuration + live connectivity tests for external data platforms.
// Every status comes from a real call to the platform; nothing is reported as connected without one.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { BlobServiceClient, StorageSharedKeyCredential } from '@azure/storage-blob';
import { getSecret, setSecret, hasSecret, deleteSecret } from './secretStore';
import { clientCredentialsToken } from './sapGateway';

export type FieldDef = { key: string; label: string; type: 'text' | 'secret' | 'select'; env?: string; placeholder?: string; options?: [string, string][]; required?: boolean; hint?: string };
export type PluginDef = { id: string; label: string; category: string; description: string; fields: FieldDef[]; test: (v: Record<string, string>) => Promise<TestOutcome> };
export type TestOutcome = { ok: boolean; message: string; details?: [string, string][] };
export type PluginStatus = { state: 'connected' | 'error' | 'not-configured' | 'disabled'; message: string; details: [string, string][]; latencyMs?: number; checkedAt?: string };

const TIMEOUT = 20_000;
const sig = () => AbortSignal.timeout(TIMEOUT);
const trimUrl = (u: string) => u.trim().replace(/\/+$/, '');
const httpError = async (res: Response, what: string) => {
  const body = await res.text().catch(() => '');
  let detail = body.slice(0, 300);
  if (/^\s*</.test(body)) detail = body.replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  else try { const j = JSON.parse(body); detail = j.error_description || j.message || j.error?.message || j.error || detail; } catch { /* plain text */ }
  return `${what} answered HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 300)}` : ''}`;
};

const PLUGINS: PluginDef[] = [
  {
    id: 'salesforce', label: 'Salesforce', category: 'CRM', description: 'OAuth 2.0 client-credentials flow against your Salesforce org (Connected App with "Enable Client Credentials Flow" and a run-as user).',
    fields: [
      { key: 'instanceUrl', label: 'My Domain URL', type: 'text', env: 'SALESFORCE_INSTANCE_URL', placeholder: 'https://yourcompany.my.salesforce.com', required: true },
      { key: 'clientId', label: 'Consumer key', type: 'text', env: 'SALESFORCE_CLIENT_ID', required: true },
      { key: 'clientSecret', label: 'Consumer secret', type: 'secret', env: 'SALESFORCE_CLIENT_SECRET', required: true }
    ],
    test: async v => {
      const base = trimUrl(v.instanceUrl).replace('.lightning.force.com', '.my.salesforce.com');
      const tokenRes = await fetch(`${base}/services/oauth2/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', client_id: v.clientId, client_secret: v.clientSecret }), signal: sig() });
      if (!tokenRes.ok) return { ok: false, message: await httpError(tokenRes, 'Salesforce OAuth') };
      const tok: any = await tokenRes.json();
      const inst = trimUrl(tok.instance_url || base);
      const auth = { Authorization: `Bearer ${tok.access_token}` };
      const versions: any[] = await (await fetch(`${inst}/services/data/`, { headers: auth, signal: sig() })).json();
      const latest = versions[versions.length - 1]?.version;
      const limitsRes = await fetch(`${inst}/services/data/v${latest}/limits`, { headers: auth, signal: sig() });
      if (!limitsRes.ok) return { ok: false, message: await httpError(limitsRes, 'Salesforce REST API') };
      const limits: any = await limitsRes.json();
      return { ok: true, message: 'OAuth token issued and REST API reachable.', details: [['Instance', inst], ['API version', `v${latest}`], ['Daily API requests left', `${limits.DailyApiRequests?.Remaining ?? '?'} of ${limits.DailyApiRequests?.Max ?? '?'}`]] };
    }
  },
  {
    id: 'databricks', label: 'Databricks', category: 'Data Lakehouse', description: 'Workspace REST API with a personal access token or service-principal token.',
    fields: [
      { key: 'workspaceUrl', label: 'Workspace URL', type: 'text', env: 'DATABRICKS_WORKSPACE_URL', placeholder: 'https://adb-1234567890.12.azuredatabricks.net', required: true },
      { key: 'token', label: 'Access token', type: 'secret', env: 'DATABRICKS_TOKEN', required: true },
      { key: 'warehouseId', label: 'SQL warehouse ID (optional)', type: 'text', env: 'DATABRICKS_WAREHOUSE_ID' }
    ],
    test: async v => {
      const base = trimUrl(v.workspaceUrl);
      const auth = { Authorization: `Bearer ${v.token}` };
      const me = await fetch(`${base}/api/2.0/preview/scim/v2/Me`, { headers: auth, signal: sig() });
      if (!me.ok) return { ok: false, message: await httpError(me, 'Databricks') };
      const user: any = await me.json();
      const details: [string, string][] = [['Workspace', base], ['Authenticated as', user.userName || user.displayName || '?']];
      if (v.warehouseId) {
        const wh = await fetch(`${base}/api/2.0/sql/warehouses/${encodeURIComponent(v.warehouseId)}`, { headers: auth, signal: sig() });
        if (!wh.ok) return { ok: false, message: await httpError(wh, 'Databricks SQL warehouse'), details };
        const w: any = await wh.json();
        details.push(['SQL warehouse', `${w.name} (${w.state})`]);
      }
      return { ok: true, message: 'Token accepted by the workspace.', details };
    }
  },
  {
    id: 'snowflake', label: 'Snowflake', category: 'Data Warehouse', description: 'Snowflake SQL API v2 with a programmatic access token or OAuth token; runs a read-only identity query.',
    fields: [
      { key: 'account', label: 'Account identifier', type: 'text', env: 'SNOWFLAKE_ACCOUNT', placeholder: 'myorg-myaccount', required: true },
      { key: 'warehouse', label: 'Warehouse', type: 'text', env: 'SNOWFLAKE_WAREHOUSE', placeholder: 'QUERY_WH' },
      { key: 'database', label: 'Database (optional)', type: 'text', env: 'SNOWFLAKE_DATABASE' },
      { key: 'role', label: 'Role (optional)', type: 'text', env: 'SNOWFLAKE_ROLE' },
      { key: 'tokenType', label: 'Token type', type: 'select', options: [['PROGRAMMATIC_ACCESS_TOKEN', 'Programmatic access token'], ['OAUTH', 'OAuth access token']] },
      { key: 'token', label: 'Token', type: 'secret', env: 'SNOWFLAKE_TOKEN', required: true }
    ],
    test: async v => {
      const host = v.account.includes('.snowflakecomputing.com') ? v.account.replace(/^https?:\/\//, '').replace(/\/.*$/, '') : `${v.account}.snowflakecomputing.com`;
      const res = await fetch(`https://${host}/api/v2/statements`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${v.token}`, 'X-Snowflake-Authorization-Token-Type': v.tokenType || 'PROGRAMMATIC_ACCESS_TOKEN', 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ statement: 'SELECT CURRENT_ACCOUNT(), CURRENT_REGION(), CURRENT_VERSION(), CURRENT_USER()', timeout: 30, ...(v.warehouse ? { warehouse: v.warehouse } : {}), ...(v.database ? { database: v.database } : {}), ...(v.role ? { role: v.role } : {}) }),
        signal: sig()
      });
      if (res.status === 202) return { ok: true, message: 'Authenticated; the test query was accepted and is still running.' };
      if (!res.ok) return { ok: false, message: await httpError(res, 'Snowflake SQL API') };
      const row: string[] = ((await res.json()) as any).data?.[0] || [];
      return { ok: true, message: 'Authenticated and ran a read-only query.', details: [['Account', row[0] || '?'], ['Region', row[1] || '?'], ['Version', row[2] || '?'], ['User', row[3] || '?']] };
    }
  },
  {
    id: 'aws_s3', label: 'Amazon S3', category: 'Object Storage', description: 'Lists one object in the bucket with an IAM access key (read access is enough).',
    fields: [
      { key: 'bucket', label: 'Bucket', type: 'text', env: 'AWS_S3_BUCKET', required: true },
      { key: 'region', label: 'Region', type: 'text', env: 'AWS_REGION', placeholder: 'us-east-1', required: true },
      { key: 'accessKeyId', label: 'Access key ID', type: 'text', env: 'AWS_ACCESS_KEY_ID', required: true },
      { key: 'secretAccessKey', label: 'Secret access key', type: 'secret', env: 'AWS_SECRET_ACCESS_KEY', required: true },
      { key: 'endpoint', label: 'Custom endpoint (S3-compatible, optional)', type: 'text', env: 'AWS_S3_ENDPOINT' }
    ],
    test: async v => {
      const client = new S3Client({ region: v.region, credentials: { accessKeyId: v.accessKeyId, secretAccessKey: v.secretAccessKey }, ...(v.endpoint ? { endpoint: v.endpoint, forcePathStyle: true } : {}) });
      try {
        const out = await client.send(new ListObjectsV2Command({ Bucket: v.bucket, MaxKeys: 1 }), { abortSignal: sig() as any });
        return { ok: true, message: 'Credentials accepted and bucket readable.', details: [['Bucket', v.bucket], ['Region', v.region], ['Sample', out.Contents?.[0]?.Key || '(bucket is empty)']] };
      } catch (e: any) {
        return { ok: false, message: `S3 refused the request: ${e?.name || ''} ${e?.message || e}`.trim() };
      } finally { client.destroy(); }
    }
  },
  {
    id: 'azure_blob', label: 'Azure Blob Storage', category: 'Object Storage', description: 'Reads container properties with a shared key, SAS token or connection string.',
    fields: [
      { key: 'account', label: 'Storage account', type: 'text', env: 'AZURE_STORAGE_ACCOUNT', required: true },
      { key: 'container', label: 'Container (optional)', type: 'text', env: 'AZURE_STORAGE_CONTAINER' },
      { key: 'authType', label: 'Authentication', type: 'select', options: [['shared-key', 'Account key'], ['sas', 'SAS token'], ['connection-string', 'Connection string']] },
      { key: 'secret', label: 'Key / SAS / connection string', type: 'secret', env: 'AZURE_STORAGE_KEY', required: true }
    ],
    test: async v => {
      const url = `https://${v.account}.blob.core.windows.net`;
      const svc = v.authType === 'connection-string' ? BlobServiceClient.fromConnectionString(v.secret)
        : v.authType === 'sas' ? new BlobServiceClient(`${url}?${v.secret.replace(/^\?/, '')}`)
        : new BlobServiceClient(url, new StorageSharedKeyCredential(v.account, v.secret));
      try {
        if (v.container) {
          const props = await svc.getContainerClient(v.container).getProperties({ abortSignal: sig() as any });
          return { ok: true, message: 'Container reachable.', details: [['Account', v.account], ['Container', v.container], ['Last modified', props.lastModified?.toISOString() || '?']] };
        }
        const page = await svc.listContainers().byPage({ maxPageSize: 5 }).next();
        const names = (page.value?.containerItems || []).map((c: any) => c.name);
        return { ok: true, message: 'Account reachable.', details: [['Account', v.account], ['Containers', names.join(', ') || '(none)']] };
      } catch (e: any) {
        return { ok: false, message: `Azure Storage refused the request: ${e?.statusCode ? `HTTP ${e.statusCode} ` : ''}${e?.code || e?.message || e}` };
      }
    }
  },
  {
    id: 'gcs', label: 'Google Cloud Storage', category: 'Object Storage', description: 'Service-account JSON key; exchanges a signed JWT for a read-only token and lists the bucket.',
    fields: [
      { key: 'projectId', label: 'Project ID', type: 'text', env: 'GCP_PROJECT_ID' },
      { key: 'bucket', label: 'Bucket', type: 'text', env: 'GCP_GCS_BUCKET', required: true },
      { key: 'serviceAccountJson', label: 'Service-account key (JSON)', type: 'secret', env: 'GCP_SERVICE_ACCOUNT_JSON', required: true }
    ],
    test: async v => {
      let key: any;
      try { key = JSON.parse(v.serviceAccountJson); } catch { return { ok: false, message: 'The service-account key is not valid JSON.' }; }
      const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const now = Math.floor(Date.now() / 1000);
      const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: key.client_email, scope: 'https://www.googleapis.com/auth/devstorage.read_only', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 600 })}`;
      const assertion = `${unsigned}.${crypto.createSign('RSA-SHA256').update(unsigned).sign(key.private_key).toString('base64url')}`;
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }), signal: sig() });
      if (!tokenRes.ok) return { ok: false, message: await httpError(tokenRes, 'Google OAuth') };
      const { access_token } = (await tokenRes.json()) as any;
      const res = await fetch(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(v.bucket)}/o?maxResults=1`, { headers: { Authorization: `Bearer ${access_token}` }, signal: sig() });
      if (!res.ok) return { ok: false, message: await httpError(res, 'Cloud Storage') };
      const out: any = await res.json();
      return { ok: true, message: 'Service account authenticated and bucket readable.', details: [['Service account', key.client_email], ['Bucket', v.bucket], ['Sample', out.items?.[0]?.name || '(bucket is empty)']] };
    }
  },
  {
    id: 'sap_datasphere', label: 'SAP Datasphere', category: 'SAP Analytics', description: 'OAuth client (technical user) against the Datasphere consumption catalog API.',
    fields: [
      { key: 'tenantUrl', label: 'Tenant URL', type: 'text', env: 'DATASPHERE_TENANT_URL', placeholder: 'https://<tenant>.<region>.hcs.cloud.sap', required: true },
      { key: 'tokenUrl', label: 'Token URL', type: 'text', env: 'DATASPHERE_TOKEN_URL', placeholder: 'https://<subdomain>.authentication.<region>.hana.ondemand.com/oauth/token', required: true },
      { key: 'clientId', label: 'OAuth client ID', type: 'text', env: 'DATASPHERE_CLIENT_ID', required: true },
      { key: 'clientSecret', label: 'OAuth client secret', type: 'secret', env: 'DATASPHERE_CLIENT_SECRET', required: true }
    ],
    test: async v => {
      let token: string;
      try { token = await clientCredentialsToken(`plugin:datasphere:${v.clientId}`, v.tokenUrl, v.clientId, v.clientSecret); }
      catch (e: any) { return { ok: false, message: `Datasphere OAuth failed: ${e?.message || e}` }; }
      const res = await fetch(`${trimUrl(v.tenantUrl)}/api/v1/datasphere/consumption/catalog/spaces?$top=10`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: sig() });
      if (!res.ok) return { ok: false, message: await httpError(res, 'Datasphere catalog') };
      const spaces = ((await res.json()) as any).value || [];
      return { ok: true, message: 'Authenticated against the consumption catalog.', details: [['Tenant', trimUrl(v.tenantUrl)], ['Spaces visible', spaces.map((s: any) => s.name).join(', ') || '(none)']] };
    }
  },
  {
    id: 'local_knowledge', label: 'Local knowledge folder', category: 'Knowledge', description: 'Folder of documents indexed for retrieval on this server.',
    fields: [{ key: 'path', label: 'Folder path', type: 'text', env: 'LOCAL_KNOWLEDGE_PATH', placeholder: 'C:/sap or /data/knowledge', required: true }],
    test: async v => {
      if (!fs.existsSync(v.path) || !fs.statSync(v.path).isDirectory()) return { ok: false, message: `Folder "${v.path}" does not exist on this server.` };
      let files = 0;
      const walk = (dir: string, depth: number) => {
        if (files >= 10_000 || depth > 8) return;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (e.isDirectory()) walk(path.join(dir, e.name), depth + 1); else files++;
        }
      };
      try { walk(v.path, 0); } catch (e: any) { return { ok: false, message: `Folder is not readable: ${e?.message || e}` }; }
      return { ok: true, message: 'Folder readable.', details: [['Path', v.path], ['Files', files >= 10_000 ? '10,000+' : String(files)]] };
    }
  }
];

type Saved = { enabled?: boolean; fields?: Record<string, string> };
const file = () => path.resolve(process.cwd(), process.env.APP_CONFIG_DIR || 'config', 'plugins.json');
let saved: Record<string, Saved> | null = null;
const statuses = new Map<string, PluginStatus>();
const load = () => saved ??= (fs.existsSync(file()) ? JSON.parse(fs.readFileSync(file(), 'utf-8')).plugins || {} : {});
const persist = () => { fs.mkdirSync(path.dirname(file()), { recursive: true }); fs.writeFileSync(file(), JSON.stringify({ plugins: load() }, null, 2), 'utf-8'); };
const secretName = (id: string, key: string) => `plugin.${id}.${key}`;

export const listPluginDefs = () => PLUGINS;
export const getPluginDef = (id: string) => PLUGINS.find(p => p.id === id);

// Deployment values as they were before console overrides were copied into process.env (captured on first use, after .env is loaded).
let deploymentSnapshot: Record<string, string | undefined> | null = null;
const deploymentEnv = () => deploymentSnapshot ??= Object.fromEntries(PLUGINS.flatMap(p => p.fields).filter(f => f.env).map(f => [f.env!, process.env[f.env!]]));

function resolve(def: PluginDef): { values: Record<string, string>; sources: Record<string, 'console' | 'environment' | ''> } {
  const s = load()[def.id]?.fields || {};
  const values: Record<string, string> = {}; const sources: Record<string, 'console' | 'environment' | ''> = {};
  for (const f of def.fields) {
    const consoleVal = f.type === 'secret' ? getSecret(secretName(def.id, f.key)) : s[f.key];
    const envVal = f.env ? deploymentEnv()[f.env] : undefined;
    values[f.key] = consoleVal || envVal || (f.type === 'select' ? f.options?.[0][0] || '' : '');
    sources[f.key] = consoleVal ? 'console' : envVal ? 'environment' : '';
  }
  return { values, sources };
}

const isConfigured = (def: PluginDef, values: Record<string, string>) => def.fields.every(f => !f.required || !!values[f.key]);
export const pluginEnabled = (def: PluginDef) => load()[def.id]?.enabled ?? true;

export function pluginView(def: PluginDef) {
  const { values, sources } = resolve(def);
  return {
    id: def.id, label: def.label, category: def.category, description: def.description, enabled: pluginEnabled(def), configured: isConfigured(def, values),
    fields: def.fields.map(f => ({ key: f.key, label: f.label, type: f.type, options: f.options, placeholder: f.placeholder, required: !!f.required, hint: f.hint, env: f.env, source: sources[f.key], value: f.type === 'secret' ? '' : values[f.key], secretSet: f.type === 'secret' ? !!values[f.key] : undefined })),
    status: statuses.get(def.id) || null
  };
}

/** Runs the live test for one plugin and caches the outcome. */
export async function testPlugin(id: string): Promise<PluginStatus> {
  const def = getPluginDef(id);
  if (!def) throw new Error('Unknown plugin.');
  const { values } = resolve(def);
  let st: PluginStatus;
  if (!pluginEnabled(def)) st = { state: 'disabled', message: 'Disabled by an administrator.', details: [] };
  else if (!isConfigured(def, values)) st = { state: 'not-configured', message: `Missing: ${def.fields.filter(f => f.required && !values[f.key]).map(f => f.label).join(', ')}.`, details: [] };
  else {
    const started = Date.now();
    try {
      const r = await def.test(values);
      st = { state: r.ok ? 'connected' : 'error', message: r.message, details: r.details || [], latencyMs: Date.now() - started };
    } catch (e: any) {
      st = { state: 'error', message: `${def.label} could not be reached: ${e?.name === 'TimeoutError' ? `timed out after ${TIMEOUT / 1000} s` : e?.cause?.code || e?.message || e}`, details: [], latencyMs: Date.now() - started };
    }
  }
  st.checkedAt = new Date().toISOString();
  statuses.set(id, st);
  return st;
}

export const testAllPlugins = () => Promise.all(PLUGINS.map(p => testPlugin(p.id)));

export function savePlugin(id: string, input: { enabled?: boolean; fields?: Record<string, string>; secrets?: Record<string, string>; clearSecrets?: string[] }) {
  const def = getPluginDef(id);
  if (!def) throw new Error('Unknown plugin.');
  const all = load();
  const cur = all[id] || {};
  const fields = { ...(cur.fields || {}) };
  for (const f of def.fields.filter(x => x.type !== 'secret')) if (input.fields && f.key in input.fields) fields[f.key] = String(input.fields[f.key] ?? '').trim();
  for (const f of def.fields.filter(x => x.type === 'secret')) {
    if (input.secrets?.[f.key]) setSecret(secretName(id, f.key), String(input.secrets[f.key]));
    if (input.clearSecrets?.includes(f.key) && hasSecret(secretName(id, f.key))) deleteSecret(secretName(id, f.key));
  }
  all[id] = { ...cur, fields, ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}) };
  persist();
  applyPluginToEnv(def);
  statuses.delete(id);
}

// Existing connectors read process.env; console-saved values override the deployment environment.
function applyPluginToEnv(def: PluginDef) {
  const s = load()[def.id]?.fields || {};
  for (const f of def.fields) {
    if (!f.env) continue;
    const v = f.type === 'secret' ? getSecret(secretName(def.id, f.key)) : s[f.key];
    if (v) process.env[f.env] = v;
    else if (deploymentEnv()[f.env] !== undefined) process.env[f.env] = deploymentEnv()[f.env];
    else delete process.env[f.env];
  }
}
export const applyPluginsToEnv = () => PLUGINS.forEach(applyPluginToEnv);

/** Rows for the chat "Plugin Connectivity Hub" card: plugins, SAP systems and MCP servers, all live-checked. */
export async function getConnectorHubStatuses(maxAgeMs = 60_000) {
  const fresh = (id: string) => { const s = statuses.get(id); return s?.checkedAt && Date.now() - Date.parse(s.checkedAt) < maxAgeMs ? s : null; };
  const pluginRows = await Promise.all(PLUGINS.map(async p => ({ p, st: fresh(p.id) || await testPlugin(p.id) })));
  const { listSapSystems } = await import('./sapSystems');
  const { testSapConnection } = await import('./systemsApi');
  const sapRows = await Promise.all(listSapSystems().map(async s => ({ s, r: await testSapConnection(s) })));
  const { listMcpServers, getMcpStatus } = await import('./mcpServers');
  const label = (st: PluginStatus['state']) => st === 'connected' ? 'Connected' : st === 'error' ? 'Error' : st === 'disabled' ? 'Disabled' : 'Not configured';
  return [
    ...sapRows.map(({ s, r }) => ({ id: s.id, target: 'sap', platform: `SAP ${s.id}`, category: s.type, enabled: true, status: r.success ? 'Connected' : 'Error', lastSync: new Date().toISOString(), message: r.message })),
    ...pluginRows.map(({ p, st }) => ({ id: p.id, target: 'plugins', platform: p.label, category: p.category, enabled: st.state !== 'disabled', status: label(st.state), lastSync: st.checkedAt, message: st.message })),
    ...listMcpServers().filter(m => !m.builtin).map(m => {
      const st = getMcpStatus(m.id);
      return { id: m.id, target: 'mcp', platform: `MCP: ${m.name}`, category: 'MCP server', enabled: m.enabled, status: !m.enabled ? 'Disabled' : st.state === 'connected' ? 'Connected' : st.state === 'error' ? 'Error' : 'Not checked', lastSync: st.checkedAt, message: st.message };
    })
  ];
}

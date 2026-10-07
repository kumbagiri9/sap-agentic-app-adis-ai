// Server-only registry and live client for MCP (Model Context Protocol) servers. Configuration is
// edited in the admin console (config/mcp-servers.json; secrets in the encrypted store). Remote servers
// are reached with the official MCP SDK over Streamable HTTP, SSE or stdio — tool lists and results
// come from the real server; nothing is simulated. Built-in servers expose this app's own live SAP tools.
import fs from 'fs';
import path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getSecret, setSecret, deleteSecret, hasSecret } from './secretStore';
import { clientCredentialsToken } from './sapGateway';

export type McpTransport = 'streamable-http' | 'sse' | 'stdio' | 'local';
export type McpAuth = 'none' | 'bearer' | 'api-key' | 'basic' | 'oauth2-client-credentials';

export interface McpServerConfig {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  builtin: boolean;
  transport: McpTransport;
  url: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  secretEnvName: string;
  auth: McpAuth;
  apiKeyHeader: string;
  username: string;
  tokenUrl: string;
  clientId: string;
  scope: string;
  timeoutMs: number;
  allowedTools: string[];
  allowedRoles: string[];
}

export interface McpRemoteTool { name: string; description: string; inputSchema: any }
export interface McpStatus { state: 'connected' | 'error' | 'disabled' | 'not-checked'; message: string; checkedAt?: string; serverInfo?: string; tools: McpRemoteTool[] }

const BUILTINS: McpServerConfig[] = [
  { id: 'sap_ecc_rfc_mcp', name: 'SAP ECC RFC', description: 'Built-in: live ECC table reads and RFC/BAPI calls through the native RFC bridge.', enabled: true, builtin: true, transport: 'local', url: 'native-rfc://sap-gui-automation', command: '', args: [], cwd: '', env: {}, secretEnvName: '', auth: 'none', apiKeyHeader: '', username: '', tokenUrl: '', clientId: '', scope: '', timeoutMs: 120_000, allowedTools: [], allowedRoles: [] },
  { id: 'sap_hana_btp_mcp', name: 'SAP HANA (live SQL)', description: 'Built-in: live read-only SQL and schema discovery on the selected S/4HANA system.', enabled: true, builtin: true, transport: 'local', url: 'native-hana://sap-btp-hana-connectivity', command: '', args: [], cwd: '', env: {}, secretEnvName: '', auth: 'none', apiKeyHeader: '', username: '', tokenUrl: '', clientId: '', scope: '', timeoutMs: 120_000, allowedTools: [], allowedRoles: [] }
];

const DEFAULTS: Omit<McpServerConfig, 'id' | 'name'> = {
  description: '', enabled: true, builtin: false, transport: 'streamable-http', url: '', command: '', args: [], cwd: '', env: {}, secretEnvName: '',
  auth: 'none', apiKeyHeader: 'X-API-Key', username: '', tokenUrl: '', clientId: '', scope: '', timeoutMs: 30_000, allowedTools: [], allowedRoles: []
};

const file = () => path.resolve(process.cwd(), process.env.APP_CONFIG_DIR || 'config', 'mcp-servers.json');
let configs: McpServerConfig[] | null = null;
const statuses = new Map<string, McpStatus>();
const clients = new Map<string, Client>();

export function listMcpServers(): McpServerConfig[] {
  if (configs) return configs;
  const saved: Partial<McpServerConfig>[] = fs.existsSync(file()) ? JSON.parse(fs.readFileSync(file(), 'utf-8')).servers || [] : [];
  const builtins = BUILTINS.map(b => ({ ...b, ...(saved.find(s => s.id === b.id) ? pickBuiltinOverrides(saved.find(s => s.id === b.id)!) : {}) }));
  const remote = saved.filter(s => !BUILTINS.some(b => b.id === s.id)).map(s => ({ ...DEFAULTS, ...s, builtin: false }) as McpServerConfig);
  return (configs = [...builtins, ...remote]);
}

// Built-in servers keep their wiring; only access controls are configurable.
const pickBuiltinOverrides = (s: Partial<McpServerConfig>) => ({ enabled: s.enabled ?? true, allowedTools: s.allowedTools || [], allowedRoles: s.allowedRoles || [], timeoutMs: s.timeoutMs || 120_000 });

function persist() {
  const servers = listMcpServers().map(s => s.builtin ? { id: s.id, ...pickBuiltinOverrides(s) } : s);
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify({ servers }, null, 2), 'utf-8');
}

export const getMcpServer = (id: string) => listMcpServers().find(s => s.id === id);
export const mcpSecretSet = (id: string) => hasSecret(`mcp.${id}.secret`);
export const getMcpStatus = (id: string): McpStatus => statuses.get(id) || { state: getMcpServer(id)?.enabled === false ? 'disabled' : 'not-checked', message: 'Not checked yet.', tools: [] };

export async function saveMcpServer(input: Partial<McpServerConfig> & { secret?: string }): Promise<McpServerConfig> {
  const id = String(input.id || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_]{1,31}$/.test(id)) throw new Error('Server id must start with a letter and use 2-32 lowercase letters, digits or underscores.');
  const all = listMcpServers();
  const existing = all.find(s => s.id === id);
  let next: McpServerConfig;
  if (existing?.builtin) {
    next = { ...existing, ...pickBuiltinOverrides(input) };
  } else {
    next = { ...DEFAULTS, ...existing, ...input, id, builtin: false } as McpServerConfig;
    if (!next.name) next.name = id;
    if (next.transport === 'local') throw new Error('Only built-in servers use the local transport.');
    if ((next.transport === 'streamable-http' || next.transport === 'sse') && !/^https?:\/\//i.test(next.url)) throw new Error('Enter the MCP server URL (http:// or https://).');
    if (next.transport === 'stdio' && !next.command) throw new Error('Enter the command that starts the MCP server (e.g. npx).');
    next.args = Array.isArray(next.args) ? next.args.map(String).filter(Boolean) : [];
    next.allowedTools = (next.allowedTools || []).map(String).filter(Boolean);
    next.allowedRoles = (next.allowedRoles || []).map(String).filter(Boolean);
    next.timeoutMs = Math.min(Math.max(Number(next.timeoutMs) || 30_000, 1_000), 600_000);
    delete (next as any).secret;
  }
  configs = existing ? all.map(s => s.id === id ? next : s) : [...all, next];
  if (input.secret) setSecret(`mcp.${id}.secret`, input.secret);
  persist();
  await disconnect(id);
  statuses.delete(id);
  return next;
}

export async function deleteMcpServer(id: string): Promise<void> {
  const s = getMcpServer(id);
  if (!s) throw new Error('Unknown MCP server.');
  if (s.builtin) throw new Error('Built-in servers cannot be removed; disable them instead.');
  configs = listMcpServers().filter(x => x.id !== id);
  if (hasSecret(`mcp.${id}.secret`)) deleteSecret(`mcp.${id}.secret`);
  persist();
  await disconnect(id);
  statuses.delete(id);
}

async function disconnect(id: string) {
  const c = clients.get(id);
  clients.delete(id);
  if (c) await c.close().catch(() => {});
}

async function authHeaders(s: McpServerConfig): Promise<Record<string, string>> {
  const secret = getSecret(`mcp.${s.id}.secret`) || '';
  switch (s.auth) {
    case 'bearer': return secret ? { Authorization: `Bearer ${secret}` } : {};
    case 'api-key': return secret ? { [s.apiKeyHeader || 'X-API-Key']: secret } : {};
    case 'basic': return { Authorization: `Basic ${Buffer.from(`${s.username}:${secret}`).toString('base64')}` };
    case 'oauth2-client-credentials': return { Authorization: `Bearer ${await clientCredentialsToken(`mcp:${s.id}`, s.tokenUrl, s.clientId, secret, s.scope || undefined)}` };
    default: return {};
  }
}

async function connect(s: McpServerConfig): Promise<Client> {
  const cached = clients.get(s.id);
  if (cached) return cached;
  const client = new Client({ name: 'sap-minds-ai', version: '1.0.0' });
  if (s.transport === 'stdio') {
    const env: Record<string, string> = { ...(Object.fromEntries(Object.entries(process.env).filter(([, v]) => typeof v === 'string')) as Record<string, string>), ...s.env };
    const secret = getSecret(`mcp.${s.id}.secret`);
    if (s.secretEnvName && secret) env[s.secretEnvName] = secret;
    await client.connect(new StdioClientTransport({ command: s.command, args: s.args, cwd: s.cwd || undefined, env, stderr: 'pipe' }));
  } else {
    const headers = await authHeaders(s);
    const url = new URL(s.url);
    if (s.transport === 'sse') await client.connect(new SSEClientTransport(url, { requestInit: { headers }, eventSourceInit: { fetch: (u: any, init: any) => fetch(u, { ...init, headers: { ...(init?.headers || {}), ...headers } }) } as any }));
    else await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  }
  clients.set(s.id, client);
  return client;
}

const withTimeout = <T>(p: Promise<T>, ms: number, what: string) => Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${Math.round(ms / 1000)} s.`)), ms))]);

/** Connects to a remote server and refreshes its live tool list. */
export async function checkMcpServer(id: string): Promise<McpStatus> {
  const s = getMcpServer(id);
  if (!s) throw new Error('Unknown MCP server.');
  if (s.builtin) return getMcpStatus(id);
  if (!s.enabled) { const st: McpStatus = { state: 'disabled', message: 'Disabled.', tools: [] }; statuses.set(id, st); return st; }
  const started = Date.now();
  try {
    const client = await withTimeout(connect(s), s.timeoutMs, 'Connecting');
    const listed = await withTimeout(client.listTools(), s.timeoutMs, 'Listing tools');
    const info = client.getServerVersion();
    const tools = (listed.tools || []).map(t => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema }));
    const st: McpStatus = { state: 'connected', message: `Connected in ${Date.now() - started} ms; ${tools.length} tool(s) offered.`, checkedAt: new Date().toISOString(), serverInfo: info ? `${info.name} ${info.version}` : undefined, tools };
    statuses.set(id, st);
    return st;
  } catch (err: any) {
    await disconnect(id);
    const st: McpStatus = { state: 'error', message: err?.message || String(err), checkedAt: new Date().toISOString(), tools: [] };
    statuses.set(id, st);
    return st;
  }
}

export async function refreshAllMcpServers(): Promise<void> {
  await Promise.all(listMcpServers().filter(s => !s.builtin && s.enabled).map(s => checkMcpServer(s.id)));
}

export async function callMcpTool(id: string, toolName: string, args: any): Promise<any> {
  const s = getMcpServer(id);
  if (!s || !s.enabled) throw new Error(`MCP server ${id} is disabled or not configured.`);
  const client = await withTimeout(connect(s), s.timeoutMs, 'Connecting');
  const result: any = await withTimeout(client.callTool({ name: toolName, arguments: args || {} }), s.timeoutMs, `Tool ${toolName}`);
  const text = (result.content || []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
  if (result.isError) throw new Error(text || `MCP tool ${toolName} reported an error.`);
  return { server: id, tool: toolName, text, structuredContent: result.structuredContent, content: result.content };
}

export const toolAllowed = (s: McpServerConfig, tool: string) => !s.allowedTools.length || s.allowedTools.includes(tool);
export const roleAllowed = (s: McpServerConfig, role: string) => !s.allowedRoles.length || s.allowedRoles.some(r => r.toLowerCase() === String(role || '').toLowerCase());

/** JSON Schema (MCP) -> Gemini function-declaration schema (upper-case types, unsupported keywords dropped). */
export function toGeminiSchema(schema: any): any {
  if (!schema || typeof schema !== 'object') return { type: 'OBJECT', properties: {} };
  const t = Array.isArray(schema.type) ? schema.type.find((x: string) => x !== 'null') : schema.type;
  const out: any = { type: String(t || (schema.properties ? 'object' : 'string')).toUpperCase() };
  if (schema.description) out.description = String(schema.description).slice(0, 1000);
  if (Array.isArray(schema.enum)) out.enum = schema.enum.map(String);
  if (out.type === 'OBJECT') {
    out.properties = Object.fromEntries(Object.entries(schema.properties || {}).map(([k, v]) => [k, toGeminiSchema(v)]));
    if (Array.isArray(schema.required) && schema.required.length) out.required = schema.required.filter((r: string) => r in out.properties);
  }
  if (out.type === 'ARRAY') out.items = toGeminiSchema(schema.items || { type: 'string' });
  return out;
}

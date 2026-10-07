// Server-only SAP gateway. Systems that are not plain direct Basic-auth (BTP Destination / Cloud
// Connector, OAuth2 client credentials, API key) are called through http://127.0.0.1:<port>/__sapgw/<id>/…
// This handler resolves the real target, injects connectivity + credentials and streams the reply back,
// so all existing service code works unchanged against any connected system. Loopback callers only.
import type { Request, Response } from 'express';
import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { getSapSystem, type SapSystem } from './sapSystems';

type Token = { value: string; expiresAt: number };
const tokenCache = new Map<string, Token>();

export async function clientCredentialsToken(cacheKey: string, tokenUrl: string, clientId: string, clientSecret: string, scope?: string): Promise<string> {
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 30_000) return cached.value;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId });
  if (scope) body.set('scope', scope);
  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(30_000)
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) throw new Error(`OAuth token request to ${new URL(tokenUrl).host} failed (HTTP ${res.status}${json.error_description ? `: ${json.error_description}` : ''}).`);
  tokenCache.set(cacheKey, { value: json.access_token, expiresAt: Date.now() + (Number(json.expires_in) || 600) * 1000 });
  return json.access_token;
}

// ---- BTP service bindings (VCAP_SERVICES on Cloud Foundry / Kyma service-binding env) ----
function vcapCredentials(label: string): any | undefined {
  try {
    const vcap = JSON.parse(process.env.VCAP_SERVICES || '{}');
    return (vcap[label] || [])[0]?.credentials;
  } catch { return undefined; }
}
const xsuaaTokenUrl = (c: any) => c.token_service_url ? `${String(c.token_service_url).replace(/\/+$/, '')}/oauth/token` : `${String(c.url).replace(/\/+$/, '')}/oauth/token`;

interface ResolvedDestination { url: string; headers: Record<string, string>; dispatcher?: Dispatcher; sapClient?: string }

async function resolveDestination(name: string): Promise<ResolvedDestination> {
  const destSvc = vcapCredentials('destination');
  if (destSvc) {
    const token = await clientCredentialsToken(`dest:${destSvc.clientid}`, xsuaaTokenUrl(destSvc), destSvc.clientid, destSvc.clientsecret);
    const res = await fetch(`${String(destSvc.uri).replace(/\/+$/, '')}/destination-configuration/v1/destinations/${encodeURIComponent(name)}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30_000)
    });
    if (!res.ok) throw new Error(`BTP Destination "${name}" could not be read (HTTP ${res.status}). Check the destination exists in the subaccount and the app is bound to the Destination service.`);
    const d: any = await res.json();
    const cfg = d.destinationConfiguration || {};
    const headers: Record<string, string> = {};
    const authToken = (d.authTokens || [])[0];
    if (authToken?.error) throw new Error(`BTP Destination "${name}" token error: ${authToken.error}`);
    if (authToken?.http_header?.key) headers[authToken.http_header.key] = authToken.http_header.value;
    else if (cfg.Authentication === 'BasicAuthentication') headers.Authorization = `Basic ${Buffer.from(`${cfg.User}:${cfg.Password}`).toString('base64')}`;
    else if (cfg.Authentication === 'PrincipalPropagation') throw new Error(`BTP Destination "${name}" uses Principal Propagation, which needs the signed-in user's token (enable SSO via XSUAA/approuter).`);
    let dispatcher: Dispatcher | undefined;
    if (cfg.ProxyType === 'OnPremise') {
      const conn = vcapCredentials('connectivity');
      if (!conn) throw new Error(`Destination "${name}" is On-Premise (Cloud Connector) but the app is not bound to the Connectivity service.`);
      const connToken = await clientCredentialsToken(`conn:${conn.clientid}`, xsuaaTokenUrl(conn), conn.clientid, conn.clientsecret);
      dispatcher = new ProxyAgent({ uri: `http://${conn.onpremise_proxy_host}:${conn.onpremise_proxy_http_port || conn.onpremise_proxy_port}`, token: `Bearer ${connToken}` });
      if (cfg.CloudConnectorLocationId) headers['SAP-Connectivity-SCC-Location_ID'] = cfg.CloudConnectorLocationId;
    }
    return { url: String(cfg.URL || '').replace(/\/+$/, ''), headers, dispatcher, sapClient: cfg['sap-client'] };
  }
  // Local/on-prem fallback: same JSON shape as the SAP Cloud SDK "destinations" environment variable.
  try {
    const list = JSON.parse(process.env.destinations || process.env.SAP_DESTINATIONS || '[]');
    const d = (Array.isArray(list) ? list : []).find((x: any) => x.name === name);
    if (d) {
      const headers: Record<string, string> = {};
      if (d.username) headers.Authorization = `Basic ${Buffer.from(`${d.username}:${d.password || ''}`).toString('base64')}`;
      return { url: String(d.url || '').replace(/\/+$/, ''), headers, sapClient: d['sap-client'] || d.sapClient };
    }
  } catch { /* invalid JSON handled below */ }
  throw new Error(`Destination "${name}" not found: bind the app to the BTP Destination service or define it in the "destinations" environment variable.`);
}

async function resolveTarget(system: SapSystem): Promise<ResolvedDestination> {
  if (system.connectivity === 'btp-destination') return resolveDestination(system.destinationName || system.id);
  const headers: Record<string, string> = {};
  if (system.auth === 'apikey') headers.APIKey = system.apiKey || '';
  else if (system.auth === 'oauth2_client_credentials' && system.oauth) headers.Authorization = `Bearer ${await clientCredentialsToken(`sys:${system.id}`, system.oauth.tokenUrl, system.oauth.clientId, system.oauth.clientSecret, system.oauth.scope)}`;
  else if (system.user) headers.Authorization = `Basic ${Buffer.from(`${system.user}:${system.password || ''}`).toString('base64')}`;
  return { url: system.url, headers };
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const DROP_REQ = new Set(['host', 'connection', 'authorization', 'apikey', 'content-length', 'transfer-encoding', 'x-sap-system', 'accept-encoding']);
const DROP_RES = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'set-cookie']);

/** Express handler mounted at /__sapgw (before body parsers). */
export async function sapGatewayHandler(req: Request, res: Response) {
  if (!LOOPBACK.has(String(req.socket.remoteAddress))) return res.status(403).json({ error: 'The SAP gateway only accepts calls from this server.' });
  const m = req.url.match(/^\/([A-Za-z0-9]+)(\/.*)?$/);
  const system = m ? getSapSystem(m[1]) : undefined;
  if (!system) return res.status(404).json({ error: `Unknown SAP system "${m?.[1] || ''}".` });
  try {
    const target = await resolveTarget(system);
    if (!target.url) throw new Error(`No target URL configured for SAP system ${system.id}.`);
    let url = `${target.url}${m![2] || '/'}`;
    if (target.sapClient && !/[?&]sap-client=/i.test(url)) url += `${url.includes('?') ? '&' : '?'}sap-client=${target.sapClient}`;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (!DROP_REQ.has(k) && typeof v === 'string') headers[k] = v;
    Object.assign(headers, target.headers);
    const hasBody = !['GET', 'HEAD'].includes(req.method) && Buffer.isBuffer(req.body) && req.body.length > 0;
    const upstream = await undiciFetch(url, {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(Number(process.env.SAP_GATEWAY_TIMEOUT_MS) || 120_000),
      ...(target.dispatcher ? { dispatcher: target.dispatcher } : {})
    } as any);
    res.status(upstream.status);
    upstream.headers.forEach((v, k) => { if (!DROP_RES.has(k)) res.setHeader(k, v); });
    const cookies = upstream.headers.getSetCookie?.() || [];
    if (cookies.length) res.setHeader('set-cookie', cookies);
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch (err: any) {
    res.status(502).json({ error: `SAP gateway could not reach ${system.id}: ${err?.message || String(err)}` });
  }
}

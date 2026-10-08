// Connected SAP system registry. Isomorphic: the server builds it from environment variables and
// config/systems.json (secrets only as ${ENV} references); the browser receives the public part
// (no credentials) from /api/systems. Every live SAP call resolves its target through here.

export type SapSystemType = 'S4HANA' | 'S4HANA_CLOUD' | 'ECC';
export type SapAuthMethod = 'basic' | 'oauth2_client_credentials' | 'apikey' | 'destination';
export type SapConnectivity = 'direct' | 'btp-destination';
export type HanaAccessMethod = 'adt-freestyle' | 'none';

export interface SapSystem {
  id: string;
  type: SapSystemType;
  description: string;
  /** Real backend origin (scheme://host:port) — never shown to the browser for gateway-routed systems. */
  url: string;
  client: string;
  connectivity: SapConnectivity;
  auth: SapAuthMethod;
  user?: string;
  password?: string;
  apiKey?: string;
  oauth?: { tokenUrl: string; clientId: string; clientSecret: string; scope?: string };
  destinationName?: string;
  webgui?: string;
  fiori?: string;
  hanaAccess: HanaAccessMethod;
  /** Plan live SQL against released CDS view entities before raw tables. */
  cdsFirst: boolean;
  /** Row cap, timeout, concurrency limit and mandatory filters on large tables for live SQL. */
  hanaGuardrails: boolean;
  writeEnabled: boolean;
  language: string;
  /** ECC: RFC application server (host or SAProuter string), SAP system id, instance number and RFC transport. */
  host?: string;
  sysId?: string;
  instanceNo?: string;
  connector?: 'soap' | 'rfc-sdk';
}

export interface PublicSapSystem {
  id: string;
  type: SapSystemType;
  description: string;
  hostLabel: string;
  client: string;
  connectivity: SapConnectivity;
  auth: SapAuthMethod;
  webgui?: string;
  fiori?: string;
  hanaAccess: HanaAccessMethod;
  cdsFirst: boolean;
  hanaGuardrails: boolean;
  writeEnabled: boolean;
  isDefault: boolean;
  credentialsConfigured: boolean;
}

interface Registry { systems: SapSystem[]; defaultId: string }

const G = globalThis as any;
const env = (k: string): string | undefined => {
  if (typeof process === 'undefined' || !process.env) return undefined;
  const v = process.env[k];
  return v === undefined || v === '' ? undefined : v;
};

const originOf = (raw?: string): string => {
  if (!raw) return '';
  try { const u = new URL(raw); return `${u.protocol}//${u.host}`; } catch { return (raw.match(/^(https?:\/\/[^\/?#]+)/i) || [])[1] || ''; }
};
const clientFromUrl = (raw?: string): string => (raw && (raw.match(/[?&]sap-client=(\d{3})/i) || [])[1]) || '';
const asBool = (v: string | undefined, dflt: boolean) => v === undefined ? dflt : /^(1|true|yes|on)$/i.test(v);
/** APP_PROFILE=production switches safe defaults on (CDS-first, guardrails, read-only). */
export const isProductionProfile = () => /^prod/i.test(env('APP_PROFILE') || '');

function systemFromEnv(id: string): SapSystem | null {
  const k = (s: string) => env(`SAP_${id}_${s}`);
  const type = (k('TYPE') as SapSystemType) || (id === 'ECC' ? 'ECC' : 'S4HANA');
  const hostPort = k('HOST') ? `${/^https?:\/\//i.test(k('HOST')!) ? '' : (type === 'ECC' ? 'http://' : 'https://')}${k('HOST')}${k('PORT') && !/:\d+$/.test(k('HOST')!) ? `:${k('PORT')}` : ''}` : undefined;
  const url = originOf(k('URL') || k('BASE_URL') || hostPort);
  const connectivity = (k('CONNECTIVITY') as SapConnectivity) || (k('DESTINATION') ? 'btp-destination' : 'direct');
  if (!url && connectivity !== 'btp-destination') return null;
  const auth = (k('AUTH') as SapAuthMethod) || (connectivity === 'btp-destination' ? 'destination' : k('API_KEY') ? 'apikey' : k('OAUTH_CLIENT_ID') ? 'oauth2_client_credentials' : 'basic');
  return {
    id,
    type,
    description: k('DESCRIPTION') || `${type === 'ECC' ? 'SAP ECC' : 'SAP S/4HANA'} ${id}`,
    url,
    client: k('CLIENT') || clientFromUrl(k('FIORI')) || clientFromUrl(k('WEBGUI')) || clientFromUrl(k('URL') || k('BASE_URL')),
    connectivity,
    auth,
    user: k('USER'),
    password: k('PWD') || k('PASSWORD'),
    apiKey: k('API_KEY'),
    oauth: k('OAUTH_CLIENT_ID') ? { tokenUrl: k('OAUTH_TOKEN_URL') || '', clientId: k('OAUTH_CLIENT_ID')!, clientSecret: k('OAUTH_CLIENT_SECRET') || '', scope: k('OAUTH_SCOPE') } : undefined,
    destinationName: k('DESTINATION'),
    webgui: k('WEBGUI'),
    fiori: k('FIORI'),
    hanaAccess: (k('HANA_ACCESS') as HanaAccessMethod) || (type === 'ECC' ? 'none' : 'adt-freestyle'),
    cdsFirst: asBool(k('HANA_CDS_FIRST'), isProductionProfile()),
    hanaGuardrails: asBool(k('HANA_GUARDRAILS'), isProductionProfile()),
    writeEnabled: asBool(k('WRITE_ENABLED'), !isProductionProfile()),
    language: k('LANGUAGE') || 'EN',
    host: k('HOST'),
    sysId: k('SYSID'),
    instanceNo: k('INSTANCE_NO'),
    connector: k('CONNECTOR') ? (k('CONNECTOR')!.toLowerCase() === 'soap' ? 'soap' : 'rfc-sdk') : undefined
  };
}

function buildRegistryFromEnv(): Registry {
  const explicit = env('SAP_SYSTEMS')?.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  const discovered = new Set<string>();
  if (typeof process !== 'undefined' && process.env) {
    for (const key of Object.keys(process.env)) {
      const m = key.match(/^SAP_([A-Z0-9]+)_(URL|BASE_URL|HOST|DESTINATION)$/);
      if (m) discovered.add(m[1]);
    }
  }
  const ids = explicit?.length ? explicit : [...discovered].sort();
  const systems = ids.map(systemFromEnv).filter((s): s is SapSystem => !!s);
  const s4 = systems.find(s => s.type !== 'ECC');
  const defaultId = (env('SAP_DEFAULT_SYSTEM') || '').toUpperCase() || s4?.id || systems[0]?.id || '';
  return { systems, defaultId };
}

function registry(): Registry {
  if (!G.__sapRegistry) G.__sapRegistry = buildRegistryFromEnv();
  return G.__sapRegistry;
}

/** Replaces the registry (server: env + config file; browser: public list from /api/systems). */
export function setSapRegistry(systems: SapSystem[], defaultId?: string): void {
  G.__sapRegistry = { systems, defaultId: (defaultId || systems.find(s => s.type !== 'ECC')?.id || systems[0]?.id || '').toUpperCase() };
}

export function listSapSystems(): SapSystem[] { return registry().systems; }
export function getSapSystem(id: string): SapSystem | undefined { return registry().systems.find(s => s.id === id.toUpperCase()); }
export function defaultSapSystemId(): string { return registry().defaultId; }

/** Id of the system for the current request (server: AsyncLocalStorage hook; otherwise the default). */
export function activeSapSystemId(): string {
  const fromContext = typeof G.__sapActiveSystemId === 'function' ? G.__sapActiveSystemId() : undefined;
  return (fromContext && getSapSystem(fromContext)) ? fromContext.toUpperCase() : defaultSapSystemId();
}

const EMPTY: SapSystem = { id: '', type: 'S4HANA', description: 'No SAP system configured', url: '', client: '', connectivity: 'direct', auth: 'basic', hanaAccess: 'none', cdsFirst: false, hanaGuardrails: true, writeEnabled: false, language: 'EN' };
export function activeSapSystem(): SapSystem { return getSapSystem(activeSapSystemId()) || EMPTY; }

/** ECC used for ECC calls: the request's system when it is an ECC, else SAP_DEFAULT_ECC_SYSTEM, else the first ECC. */
export function activeEccSystem(): SapSystem | undefined {
  const active = activeSapSystem();
  if (active.type === 'ECC') return active;
  const preferred = getSapSystem(env('SAP_DEFAULT_ECC_SYSTEM') || '');
  return preferred?.type === 'ECC' ? preferred : registry().systems.find(s => s.type === 'ECC');
}

const gatewayRouted = (s: SapSystem) => s.connectivity !== 'direct' || s.auth === 'apikey' || s.auth === 'oauth2_client_credentials';

/**
 * Origin every live call should use. Direct Basic-auth systems are called as-is; systems that need
 * BTP Destination/Cloud Connector routing, OAuth or API-key auth go through the local SAP gateway,
 * which injects the right connectivity and credentials.
 */
export function sapOrigin(system: SapSystem = activeSapSystem()): string {
  if (!gatewayRouted(system)) return system.url;
  const port = env('PORT') || '3000';
  return `http://127.0.0.1:${port}/__sapgw/${system.id}`;
}
export function sapNeedsGateway(system: SapSystem = activeSapSystem()): boolean { return gatewayRouted(system); }
export function sapClient(system: SapSystem = activeSapSystem()): string { return system.client; }
export function sapSystemLabel(system: SapSystem = activeSapSystem()): string { return system.id; }
export function sapHostLabel(system: SapSystem = activeSapSystem()): string {
  if (system.connectivity === 'btp-destination') return `BTP destination ${system.destinationName || system.id}`;
  return system.url.replace(/^https?:\/\//i, '');
}
/** Basic-auth user/password for direct systems; gateway-routed systems get credentials injected by the gateway. */
export function sapUser(system: SapSystem = activeSapSystem()): string | undefined { return gatewayRouted(system) ? 'gateway' : system.user; }
export function sapPassword(system: SapSystem = activeSapSystem()): string | undefined { return gatewayRouted(system) ? 'gateway' : system.password; }
export function sapBasicAuth(system: SapSystem = activeSapSystem()): string {
  const raw = `${sapUser(system) || ''}:${sapPassword(system) || ''}`;
  const b64 = typeof Buffer !== 'undefined' ? Buffer.from(raw).toString('base64') : btoa(raw);
  return `Basic ${b64}`;
}
export function sapFioriBase(system: SapSystem = activeSapSystem()): string {
  return system.fiori || (system.url ? `${system.url}/sap/bc/ui2/flp?sap-client=${system.client}&sap-language=${system.language}` : '');
}
export function sapWebguiBase(system: SapSystem = activeSapSystem()): string {
  return system.webgui || (system.url ? `${system.url}/sap/bc/gui/sap/its/webgui` : '');
}
/** Origin used for browser deep links (Fiori/WebGUI); empty for systems only reachable through BTP. */
export function sapLinkOrigin(system: SapSystem = activeSapSystem()): string {
  return originOf(system.fiori || system.webgui) || system.url;
}

export function toPublicSapSystem(s: SapSystem): PublicSapSystem {
  return {
    id: s.id,
    type: s.type,
    description: s.description,
    hostLabel: sapHostLabel(s),
    client: s.client,
    connectivity: s.connectivity,
    auth: s.auth,
    webgui: s.webgui || (s.connectivity === 'direct' ? sapWebguiBase(s) : undefined),
    fiori: s.fiori || (s.connectivity === 'direct' ? sapFioriBase(s) : undefined),
    hanaAccess: s.hanaAccess,
    cdsFirst: s.cdsFirst,
    hanaGuardrails: s.hanaGuardrails,
    writeEnabled: s.writeEnabled,
    isDefault: s.id === defaultSapSystemId(),
    credentialsConfigured: s.auth === 'destination' ? !!s.destinationName : s.auth === 'apikey' ? !!s.apiKey : s.auth === 'oauth2_client_credentials' ? !!(s.oauth?.clientId && s.oauth?.clientSecret) : !!(s.user && s.password)
  };
}

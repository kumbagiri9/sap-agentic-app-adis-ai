// Server-only: loads connected SAP systems from environment variables plus config/systems.json and
// persists systems added through the setup wizard. Secrets are never written to the JSON file — only
// ${ENV_VAR} references (the values live in the environment / secret store).
import fs from 'fs';
import path from 'path';
import { listSapSystems, setSapRegistry, defaultSapSystemId, type SapSystem } from './sapSystems';
import { getSecret } from './secretStore';

const CONFIG_PATH = () => path.resolve(process.cwd(), process.env.SAP_SYSTEMS_CONFIG || 'config/systems.json');

export interface SystemsFile { defaultSystem?: string; systems: Partial<SapSystem>[] }

const resolveRefs = (v: unknown): unknown => {
  if (typeof v === 'string') return v.replace(/\$\{SECRET:([A-Za-z0-9_.-]+)\}/g, (_, k) => getSecret(k) ?? '').replace(/\$\{([A-Z0-9_]+)\}/g, (_, k) => process.env[k] ?? '');
  if (Array.isArray(v)) return v.map(resolveRefs);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveRefs(x)]));
  return v;
};

export function readSystemsFile(): SystemsFile {
  const p = CONFIG_PATH();
  if (!fs.existsSync(p)) return { systems: [] };
  const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
  return { defaultSystem: parsed.defaultSystem, systems: Array.isArray(parsed.systems) ? parsed.systems : [] };
}

function normalize(raw: Partial<SapSystem>): SapSystem | null {
  const s = resolveRefs(raw) as Partial<SapSystem>;
  if (!s.id) return null;
  const connectivity = s.connectivity || 'direct';
  if (!s.url && connectivity === 'direct') return null;
  const type = s.type || 'S4HANA';
  return {
    id: s.id.toUpperCase(),
    type,
    description: s.description || s.id,
    url: (s.url || '').replace(/\/+$/, ''),
    client: s.client || '',
    connectivity,
    auth: s.auth || (connectivity === 'btp-destination' ? 'destination' : 'basic'),
    user: s.user || undefined,
    password: s.password || undefined,
    apiKey: s.apiKey || undefined,
    oauth: s.oauth?.clientId ? s.oauth : undefined,
    destinationName: s.destinationName || undefined,
    webgui: s.webgui || undefined,
    fiori: s.fiori || undefined,
    hanaAccess: s.hanaAccess || (type === 'ECC' ? 'none' : 'adt-freestyle'),
    cdsFirst: s.cdsFirst ?? true,
    hanaGuardrails: s.hanaGuardrails ?? true,
    writeEnabled: s.writeEnabled ?? false,
    language: s.language || 'EN',
    host: s.host || undefined,
    sysId: s.sysId || undefined,
    instanceNo: s.instanceNo || undefined,
    connector: s.connector === 'soap' || s.connector === 'rfc-sdk' ? s.connector : undefined
  };
}

/** Env-defined systems first, then config-file systems (a file entry with the same id overrides). */
export function loadSapSystems(): SapSystem[] {
  delete (globalThis as any).__sapRegistry;
  const fromEnv = listSapSystems();
  const file = readSystemsFile();
  const fromFile = file.systems.map(normalize).filter((s): s is SapSystem => !!s);
  const merged = new Map<string, SapSystem>();
  for (const s of fromEnv) merged.set(s.id, s);
  for (const s of fromFile) merged.set(s.id, s);
  const systems = [...merged.values()];
  const preferred = [file.defaultSystem, process.env.SAP_DEFAULT_SYSTEM].map(x => String(x || '').toUpperCase()).find(x => x && merged.has(x));
  setSapRegistry(systems, preferred || defaultSapSystemId());
  return systems;
}

const SECRET_FIELDS = ['password', 'apiKey'] as const;
const isRef = (v: string) => /^\$\{(SECRET:[A-Za-z0-9_.-]+|[A-Z0-9_]+)\}$/.test(v);

/** Adds or replaces a system in config/systems.json. Secret values must be ${ENV} or ${SECRET:name} references. */
export function saveSystemToFile(entry: Partial<SapSystem>): void {
  for (const f of SECRET_FIELDS) {
    const v = (entry as any)[f];
    if (v && !isRef(v)) throw new Error(`"${f}" must be a reference (\${ENV_VAR} or \${SECRET:name}) — secrets are not stored in the config file.`);
  }
  if (entry.oauth?.clientSecret && !isRef(entry.oauth.clientSecret)) throw new Error('oauth.clientSecret must be a reference.');
  const file = readSystemsFile();
  const id = String(entry.id || '').toUpperCase();
  if (!/^[A-Z0-9]{2,10}$/.test(id)) throw new Error('System id must be 2-10 letters/digits (e.g. S4P, ECCPRD).');
  const systems = file.systems.filter(s => String(s.id).toUpperCase() !== id);
  systems.push({ ...entry, id });
  const p = CONFIG_PATH();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ defaultSystem: file.defaultSystem, systems }, null, 2), 'utf-8');
  loadSapSystems();
}

export function setDefaultSystemInFile(id: string): void {
  const file = readSystemsFile();
  fs.mkdirSync(path.dirname(CONFIG_PATH()), { recursive: true });
  fs.writeFileSync(CONFIG_PATH(), JSON.stringify({ defaultSystem: id.toUpperCase(), systems: file.systems }, null, 2), 'utf-8');
  loadSapSystems();
}

export function removeSystemFromFile(id: string): boolean {
  const file = readSystemsFile();
  const systems = file.systems.filter(s => String(s.id).toUpperCase() !== id.toUpperCase());
  if (systems.length === file.systems.length) return false;
  fs.writeFileSync(CONFIG_PATH(), JSON.stringify({ defaultSystem: file.defaultSystem, systems }, null, 2), 'utf-8');
  loadSapSystems();
  return true;
}

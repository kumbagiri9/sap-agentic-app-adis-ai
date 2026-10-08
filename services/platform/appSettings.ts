// Server-only: non-secret application settings edited in the System Administration console
// (config/app-settings.json). Secrets are kept in secretStore.ts and referenced by name.
import fs from 'fs';
import path from 'path';
import { getSecret } from './secretStore';
import { loadSapSystems } from './sapSystemsConfig';

export type LlmProvider = 'gemini' | 'azure-openai' | 'openai-compatible';

export interface AppSettings {
  security: { bootstrapAdmin: boolean; ldapEnabled: boolean; requireMfa: boolean; rbac: boolean; auditLogging: boolean; maskSensitive: boolean };
  ldap: { url: string; baseDn: string; bindDn: string; userFilter: string; adminGroup: string };
  roleAccess: string[];
  ecc: { enabled: boolean; connector: 'gateway-odata' | 'rfc-sdk' | 'soap'; url: string; host: string; port: string; client: string; systemId: string; user: string; language: string };
  local: { knowledgePath: string; auditRetentionDays: number };
  external: Record<string, { enabled: boolean; url: string; account: string; clientId: string }>;
  ai: { provider: LlmProvider; model: string; endpoint: string; deployment: string; apiVersion: string };
}

export const DEFAULT_SETTINGS: AppSettings = {
  security: { bootstrapAdmin: true, ldapEnabled: false, requireMfa: false, rbac: true, auditLogging: true, maskSensitive: true },
  ldap: { url: '', baseDn: '', bindDn: '', userFilter: '(uid={username})', adminGroup: 'Administrator' },
  roleAccess: ['Administrator'],
  ecc: { enabled: false, connector: 'rfc-sdk', url: '', host: '', port: '', client: '', systemId: '', user: '', language: 'EN' },
  local: { knowledgePath: '', auditRetentionDays: 365 },
  external: {},
  ai: { provider: 'gemini', model: '', endpoint: '', deployment: '', apiVersion: '2024-10-21' }
};

/** Connectors shown on the External Systems tab, mapped to the environment variables the app already reads. */
export const EXTERNAL_SYSTEMS: Record<string, { label: string; env: { url?: string; account?: string; clientId?: string; secret?: string } }> = {
  SALESFORCE: { label: 'Salesforce', env: { url: 'SALESFORCE_INSTANCE_URL', clientId: 'SALESFORCE_CLIENT_ID', secret: 'SALESFORCE_CLIENT_SECRET' } },
  SNOWFLAKE: { label: 'Snowflake', env: { account: 'SNOWFLAKE_ACCOUNT', url: 'SNOWFLAKE_WAREHOUSE' } },
  DATABRICKS: { label: 'Databricks', env: { url: 'DATABRICKS_WORKSPACE_URL', secret: 'DATABRICKS_TOKEN' } },
  AWS_S3: { label: 'AWS S3', env: { url: 'AWS_S3_BUCKET', clientId: 'AWS_ACCESS_KEY_ID', secret: 'AWS_SECRET_ACCESS_KEY' } },
  AZURE_STORAGE: { label: 'Azure Storage', env: { account: 'AZURE_STORAGE_ACCOUNT', secret: 'AZURE_STORAGE_KEY' } },
  GCP_STORAGE: { label: 'Google Cloud Storage', env: { account: 'GCP_PROJECT_ID', url: 'GCP_GCS_BUCKET' } }
};

const file = () => path.resolve(process.cwd(), process.env.APP_CONFIG_DIR || 'config', 'app-settings.json');
let cache: AppSettings | null = null;

const merge = (base: any, over: any): any => {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over ?? base;
  const out: any = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v;
  return out;
};

export function getAppSettings(): AppSettings {
  if (cache) return cache;
  const raw = fs.existsSync(file()) ? JSON.parse(fs.readFileSync(file(), 'utf-8')) : {};
  return (cache = merge(DEFAULT_SETTINGS, raw));
}

export function saveAppSettings(next: Partial<AppSettings>): AppSettings {
  const merged = merge(getAppSettings(), next) as AppSettings;
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(merged, null, 2), 'utf-8');
  cache = merged;
  applySettingsToEnv();
  // ECC/S4 connections are read from the system registry, which is built from these environment values.
  loadSapSystems();
  return merged;
}

export const settingsFileExists = () => fs.existsSync(file());

/**
 * Overlays console-configured values onto the environment variables the existing services read,
 * so values saved in the console take effect without editing .env. Unset values leave .env untouched.
 */
export function applySettingsToEnv(): void {
  if (!settingsFileExists()) return;
  const s = getAppSettings();
  const set = (k: string, v?: string) => { if (v) process.env[k] = v; };
  if (s.ecc.enabled) {
    set('SAP_ECC_URL', s.ecc.url); set('SAP_ECC_HOST', s.ecc.host); set('SAP_ECC_PORT', s.ecc.port);
    set('SAP_ECC_CLIENT', s.ecc.client); set('SAP_ECC_SYSID', s.ecc.systemId); set('SAP_ECC_USER', s.ecc.user);
    set('SAP_ECC_PASSWORD', getSecret('ecc.password')); set('SAP_ECC_CONNECTOR', s.ecc.connector);
  }
  for (const [id, cfg] of Object.entries(EXTERNAL_SYSTEMS)) {
    const v = s.external[id];
    if (!v?.enabled) continue;
    if (cfg.env.url) set(cfg.env.url, v.url);
    if (cfg.env.account) set(cfg.env.account, v.account);
    if (cfg.env.clientId) set(cfg.env.clientId, v.clientId);
    if (cfg.env.secret) set(cfg.env.secret, getSecret(`external.${id}.secret`));
  }
  set('LOCAL_KNOWLEDGE_PATH', s.local.knowledgePath);
}

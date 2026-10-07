// Server-only encrypted secret store (AES-256-GCM). Values entered in the admin console (SAP and
// LDAP passwords, API keys) live here, never in plain config files and never sent back to the browser.
// Key: APP_SECRET_KEY (recommended in production) or a generated key file next to the store.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const dir = () => path.resolve(process.cwd(), process.env.APP_CONFIG_DIR || 'config');
const storePath = () => path.join(dir(), 'secrets.enc.json');
const keyPath = () => path.join(dir(), '.app-secret.key');

function key(): Buffer {
  if (process.env.APP_SECRET_KEY) return crypto.createHash('sha256').update(process.env.APP_SECRET_KEY).digest();
  fs.mkdirSync(dir(), { recursive: true });
  if (!fs.existsSync(keyPath())) fs.writeFileSync(keyPath(), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return Buffer.from(fs.readFileSync(keyPath(), 'utf-8').trim(), 'hex');
}

let cache: Record<string, string> | null = null;

function load(): Record<string, string> {
  if (cache) return cache;
  if (!fs.existsSync(storePath())) return (cache = {});
  const { iv, tag, data } = JSON.parse(fs.readFileSync(storePath(), 'utf-8'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  cache = JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf-8'));
  return cache!;
}

function persist(values: Record<string, string>) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(values), 'utf-8'), cipher.final()]);
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(storePath(), JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') }), { mode: 0o600 });
  cache = values;
}

export const getSecret = (name: string): string | undefined => load()[name];
export const hasSecret = (name: string): boolean => !!load()[name];
export function setSecret(name: string, value: string) { persist({ ...load(), [name]: value }); }
export function deleteSecret(name: string) { const v = { ...load() }; delete v[name]; persist(v); }

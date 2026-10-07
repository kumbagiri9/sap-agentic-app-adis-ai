// Server-only admin authentication for the System Administration console.
// Bootstrap admin (scrypt-hashed password in the secret store or ADMIN_PASSWORD) and/or LDAP bind;
// sessions are HMAC-signed httpOnly cookies. Until an admin password exists, the console is open
// only to requests from this machine (first-run setup mode).
import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import { Client } from 'ldapts';
import { getSecret, setSecret } from './secretStore';
import { getAppSettings } from './appSettings';

const COOKIE = 'sap_admin_session';
const SESSION_HOURS = 8;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

const signingKey = () => {
  let k = getSecret('admin.sessionKey');
  if (!k) { k = crypto.randomBytes(32).toString('hex'); setSecret('admin.sessionKey', k); }
  return k;
};

export const adminPasswordConfigured = () => !!(process.env.ADMIN_PASSWORD || getSecret('admin.passwordHash'));
export const isLoopback = (req: Request) => LOOPBACK.has(String(req.socket.remoteAddress));

export function setAdminPassword(password: string) {
  if (password.length < 12) throw new Error('The admin password must be at least 12 characters.');
  const salt = crypto.randomBytes(16);
  setSecret('admin.passwordHash', `${salt.toString('hex')}:${crypto.scryptSync(password, salt, 64).toString('hex')}`);
}

function checkBootstrapPassword(password: string): boolean {
  if (process.env.ADMIN_PASSWORD) {
    const a = Buffer.from(password), b = Buffer.from(process.env.ADMIN_PASSWORD);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const stored = getSecret('admin.passwordHash');
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(password, Buffer.from(salt, 'hex'), 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}

const escapeLdap = (v: string) => v.replace(/[\\*()\0]/g, c => `\\${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

/** Binds with the service account, finds the user, binds as the user and returns their group names. */
export async function ldapAuthenticate(username: string, password?: string, override?: { url: string; baseDn: string; bindDn: string; bindPassword?: string; userFilter: string }): Promise<{ ok: boolean; groups: string[]; message: string }> {
  const s = override || { ...getAppSettings().ldap, bindPassword: getSecret('ldap.bindPassword') };
  if (!s.url || !s.baseDn) return { ok: false, groups: [], message: 'LDAP server URL and Base DN are required.' };
  const client = new Client({ url: s.url, timeout: 10_000, connectTimeout: 10_000, tlsOptions: { rejectUnauthorized: !/^(1|true)$/i.test(process.env.LDAP_TLS_INSECURE || '') } });
  try {
    if (s.bindDn) await client.bind(s.bindDn, s.bindPassword || '');
    if (!username) {
      await client.search(s.baseDn, { scope: 'base', filter: '(objectClass=*)', attributes: ['dn'], sizeLimit: 1 });
      return { ok: true, groups: [], message: `Connected to ${s.url}${s.bindDn ? ` as ${s.bindDn}` : ' (anonymous)'} and read ${s.baseDn}.` };
    }
    const filter = (s.userFilter || '(uid={username})').replace(/\{username\}/g, escapeLdap(username));
    const { searchEntries } = await client.search(s.baseDn, { scope: 'sub', filter, attributes: ['dn', 'memberOf', 'cn'], sizeLimit: 2 });
    if (searchEntries.length !== 1) return { ok: false, groups: [], message: searchEntries.length ? 'More than one directory entry matches this user.' : 'User not found in the directory.' };
    const entry = searchEntries[0];
    if (password !== undefined) {
      const userClient = new Client({ url: s.url, timeout: 10_000, connectTimeout: 10_000 });
      try { await userClient.bind(entry.dn, password); } finally { await userClient.unbind().catch(() => {}); }
    }
    const memberOf = ([] as string[]).concat((entry.memberOf as any) || []);
    const groups = memberOf.map(dn => (String(dn).match(/^cn=([^,]+)/i) || [])[1] || String(dn));
    return { ok: true, groups, message: `Found ${entry.dn}${groups.length ? ` (groups: ${groups.join(', ')})` : ''}.` };
  } catch (err: any) {
    return { ok: false, groups: [], message: `LDAP: ${err?.message || String(err)}` };
  } finally {
    await client.unbind().catch(() => {});
  }
}

function sign(payload: string) { return crypto.createHmac('sha256', signingKey()).update(payload).digest('base64url'); }

export function issueSession(res: Response, user: string, roles: string[]) {
  const payload = Buffer.from(JSON.stringify({ u: user, r: roles, e: Date.now() + SESSION_HOURS * 3600_000 })).toString('base64url');
  res.cookie(COOKIE, `${payload}.${sign(payload)}`, { httpOnly: true, sameSite: 'strict', secure: /^prod/i.test(process.env.APP_PROFILE || ''), maxAge: SESSION_HOURS * 3600_000, path: '/' });
}

export function clearSession(res: Response) { res.clearCookie(COOKIE, { path: '/' }); }

export function readSession(req: Request): { user: string; roles: string[] } | null {
  const raw = String(req.headers.cookie || '').split(';').map(c => c.trim()).find(c => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!raw) return null;
  const [payload, sig] = decodeURIComponent(raw).split('.');
  if (!payload || !sig) return null;
  const expected = sign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'));
  return data.e > Date.now() ? { user: data.u, roles: data.r || [] } : null;
}

/** First-run setup mode: no admin password yet and the request comes from this machine. */
export const inSetupMode = (req: Request) => !adminPasswordConfigured() && isLoopback(req);

export async function login(username: string, password: string): Promise<{ ok: boolean; roles: string[]; message: string }> {
  const s = getAppSettings();
  const allowed = new Set(s.roleAccess.map(r => r.toLowerCase()));
  if (!username || !password) return { ok: false, roles: [], message: 'Invalid user or password.' };
  if (s.security.bootstrapAdmin && username === 'admin') {
    if (s.security.requireMfa) return { ok: false, roles: [], message: 'MFA is required: sign in with a directory (LDAP/SSO) account whose identity provider enforces MFA.' };
    return checkBootstrapPassword(password) ? { ok: true, roles: ['Administrator'], message: 'Signed in.' } : { ok: false, roles: [], message: 'Invalid user or password.' };
  }
  if (s.security.ldapEnabled) {
    const r = await ldapAuthenticate(username, password);
    if (!r.ok) return { ok: false, roles: [], message: 'Invalid user or password.' };
    const roles = r.groups.filter(g => allowed.has(g.toLowerCase()) || g.toLowerCase() === s.ldap.adminGroup.toLowerCase());
    return roles.length ? { ok: true, roles, message: 'Signed in.' } : { ok: false, roles: [], message: 'Your account is not in a group that may open the administration console.' };
  }
  return { ok: false, roles: [], message: 'Invalid user or password.' };
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (inSetupMode(req) || readSession(req)) return next();
  res.status(401).json({ error: 'Administrator sign-in required.' });
}

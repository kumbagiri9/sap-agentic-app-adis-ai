// Enterprise Planning & Intelligence core (server only): feature flag, governance policy and RBAC,
// persistence + audit trail, and the live query runner that records data lineage for every SAP read.
import fs from 'fs';
import path from 'path';
import { getSapSystem, type SapSystem } from '../platform/sapSystems';
import { runWithSapSystem } from '../platform/sapContext';
import { executeReadOnlySelect } from '../hanaDbIntelligenceService';
import type { LineageRef, PlanningPolicy, Snapshot, Scenario, ActionProposal } from './planningTypes';

export type Row = Record<string, string>;

/** Ops-controlled switch; the module is invisible and its routes answer 404 unless this is set. */
export const isPlanningEnabled = () => /^(1|true|yes|on)$/i.test(String(process.env.ENTERPRISE_PLANNING_ENABLED || '').trim());

const DIR = () => path.resolve(process.cwd(), 'logs', 'planning');
const POLICY_FILE = () => path.resolve(process.cwd(), process.env.APP_CONFIG_DIR || 'config', 'planning-policy.json');

// Governance parameters (not business data). Administrators change them in the Governance tab; every snapshot records the version used.
const DEFAULT_POLICY: PlanningPolicy = {
  version: '1',
  updatedAt: '',
  updatedBy: 'system default',
  permissions: {
    view: ['*'],
    model: ['*'],
    propose: ['Functional Consultant', 'Architect', 'Administrator'],
    approve: ['Architect', 'Administrator'],
    policy: ['Administrator']
  },
  requireSeparateApprover: true,
  allowProductionClientWrites: false,
  anomalyZ: 3.5,
  forecastIntervalLevel: 0.95,
  minHistoryPoints: 6,
  maxSafetyStockChangePct: 200,
  safetyStockMinDeltaPct: 10,
  overdueSupplierMinLines: 5,
  excessStockDays: 365
};

let policyCache: PlanningPolicy | null = null;
export function getPlanningPolicy(): PlanningPolicy {
  if (policyCache) return policyCache;
  const raw = fs.existsSync(POLICY_FILE()) ? JSON.parse(fs.readFileSync(POLICY_FILE(), 'utf-8')) : {};
  policyCache = { ...DEFAULT_POLICY, ...raw, permissions: { ...DEFAULT_POLICY.permissions, ...(raw.permissions || {}) } };
  return policyCache!;
}

export function savePlanningPolicy(next: Partial<PlanningPolicy>, role: string, user: string): PlanningPolicy {
  const cur = getPlanningPolicy();
  const num = (v: any, min: number, max: number, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : fallback);
  const roles = (v: any, fallback: string[]) => (Array.isArray(v) && v.every(x => typeof x === 'string') && v.length ? v.map(String) : fallback);
  const merged: PlanningPolicy = {
    ...cur,
    permissions: {
      view: roles(next.permissions?.view, cur.permissions.view),
      model: roles(next.permissions?.model, cur.permissions.model),
      propose: roles(next.permissions?.propose, cur.permissions.propose),
      approve: roles(next.permissions?.approve, cur.permissions.approve),
      policy: roles(next.permissions?.policy, cur.permissions.policy)
    },
    requireSeparateApprover: typeof next.requireSeparateApprover === 'boolean' ? next.requireSeparateApprover : cur.requireSeparateApprover,
    allowProductionClientWrites: typeof next.allowProductionClientWrites === 'boolean' ? next.allowProductionClientWrites : cur.allowProductionClientWrites,
    anomalyZ: num(next.anomalyZ, 1, 10, cur.anomalyZ),
    forecastIntervalLevel: num(next.forecastIntervalLevel, 0.5, 0.999, cur.forecastIntervalLevel),
    minHistoryPoints: num(next.minHistoryPoints, 4, 60, cur.minHistoryPoints),
    maxSafetyStockChangePct: num(next.maxSafetyStockChangePct, 1, 10000, cur.maxSafetyStockChangePct),
    safetyStockMinDeltaPct: num(next.safetyStockMinDeltaPct, 0, 1000, cur.safetyStockMinDeltaPct),
    overdueSupplierMinLines: num(next.overdueSupplierMinLines, 1, 100000, cur.overdueSupplierMinLines),
    excessStockDays: num(next.excessStockDays, 1, 10000, cur.excessStockDays),
    version: String(Number(cur.version || '1') + 1),
    updatedAt: new Date().toISOString(),
    updatedBy: `${user || 'unknown user'} (${role})`
  };
  fs.mkdirSync(path.dirname(POLICY_FILE()), { recursive: true });
  fs.writeFileSync(POLICY_FILE(), JSON.stringify(merged, null, 2), 'utf-8');
  policyCache = merged;
  planningAudit({ event: 'policy_updated', role, user, version: merged.version });
  return merged;
}

export type Permission = keyof PlanningPolicy['permissions'];
export function hasPermission(role: string, perm: Permission): boolean {
  const allowed = getPlanningPolicy().permissions[perm];
  return allowed.includes('*') || allowed.includes(role);
}

// ---------- persistence & audit ----------
type Kind = 'snapshots' | 'scenarios' | 'actions';
const safeId = (id: string) => /^[A-Z]{3,4}-[A-Z0-9-]{6,60}$/.test(id);
export function newId(prefix: 'SNP' | 'SCN' | 'ACT'): string {
  return `${prefix}-${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}
export function saveRecord(kind: Kind, rec: Snapshot | Scenario | ActionProposal) {
  const dir = path.join(DIR(), kind);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${rec.id}.json`), JSON.stringify(rec), 'utf-8');
}
export function loadRecord<T>(kind: Kind, id: string): T | null {
  if (!safeId(id)) return null;
  const f = path.join(DIR(), kind, `${id}.json`);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) as T : null;
}
export function listRecords<T>(kind: Kind, limit = 100): T[] {
  const dir = path.join(DIR(), kind);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort().reverse().slice(0, limit)
    .map(f => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8')) as T; } catch { return null; } })
    .filter((x): x is NonNullable<typeof x> => !!x) as T[];
}

let externalAudit: ((e: Record<string, unknown>) => void) | null = null;
export function setPlanningAuditSink(fn: (e: Record<string, unknown>) => void) { externalAudit = fn; }
export function planningAudit(entry: Record<string, unknown>) {
  const e = { timestamp: new Date().toISOString(), module: 'enterprise_planning', ...entry };
  fs.mkdirSync(DIR(), { recursive: true });
  fs.appendFileSync(path.join(DIR(), `audit-${e.timestamp.slice(0, 10)}.jsonl`), JSON.stringify(e) + '\n', 'utf-8');
  try { externalAudit?.(e); } catch { /* the planning audit file above is the system of record */ }
}
export function readPlanningAudit(limit: number): Record<string, unknown>[] {
  if (!fs.existsSync(DIR())) return [];
  const out: Record<string, unknown>[] = [];
  for (const f of fs.readdirSync(DIR()).filter(f => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().reverse()) {
    for (const line of fs.readFileSync(path.join(DIR(), f), 'utf-8').split('\n').filter(Boolean).reverse()) {
      try { out.push(JSON.parse(line)); } catch { /* skip malformed line */ }
      if (out.length >= limit) return out;
    }
  }
  return out;
}

// ---------- number helpers ----------
/** ADT SQL returns amounts as "1234.50 " or "1234.50-" (trailing sign). */
export function sapNum(v: unknown): number {
  const s = String(v ?? '').trim();
  if (!s) return 0;
  const neg = s.endsWith('-');
  const n = Number(s.replace(/-$/, '').replace(/,/g, ''));
  return Number.isFinite(n) ? (neg ? -n : n) : 0;
}
export const round2 = (n: number) => Math.round(n * 100) / 100;
export const ymd = (d: Date) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
export const lit = (v: string) => `'${String(v).replace(/'/g, "''")}'`;
export const monthKey = (yyyymmdd: string) => `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}`;
export function addMonths(period: string, n: number): string {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
/** Consecutive YYYY-MM periods from start to end inclusive. */
export function monthRange(start: string, end: string): string[] {
  const out: string[] = [];
  for (let p = start; p <= end && out.length < 600; p = addMonths(p, 1)) out.push(p);
  return out;
}

// ---------- live runner with lineage ----------
export class LiveRunner {
  readonly lineage: LineageRef[] = [];
  private seq = 0;
  constructor(readonly sys: SapSystem) {}

  private record(ref: Omit<LineageRef, 'id' | 'system' | 'systemType' | 'client'>): string {
    const id = `L${++this.seq}`;
    this.lineage.push({ id, system: this.sys.id, systemType: this.sys.type, client: this.sys.client, ...ref });
    return id;
  }

  /** One read-only Open SQL SELECT through ADT Data Preview on an S/4HANA system. */
  async sql(purpose: string, objects: string[], statement: string, maxRows = 5000): Promise<{ rows: Row[]; ref: string; truncated: boolean } | { error: string; ref: string }> {
    const started = Date.now();
    const r: any = await runWithSapSystem(this.sys.id, () => executeReadOnlySelect(statement, maxRows));
    if ('error' in r) {
      const ref = this.record({ channel: 'ADT Freestyle SQL (read-only)', objects, statement, rows: 0, truncated: false, ms: Date.now() - started, at: new Date().toISOString(), ok: false, error: String(r.error), purpose });
      return { error: String(r.error), ref };
    }
    const rows: Row[] = (r.rows || []).map((x: any) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, String(v ?? '').trim()])));
    const truncated = Number(r.totalRows || 0) > rows.length;
    const ref = this.record({ channel: 'ADT Freestyle SQL (read-only)', objects, statement: r.sql || statement, rows: rows.length, truncated, ms: Date.now() - started, at: new Date().toISOString(), ok: true, purpose });
    return { rows, ref, truncated };
  }

  /** RFC_READ_TABLE on an ECC system (read-only). */
  async ecc(purpose: string, table: string, fields: string[], where: string, cap = 100_000): Promise<{ rows: Row[]; ref: string; truncated: boolean } | { error: string; ref: string }> {
    const started = Date.now();
    const statement = `RFC_READ_TABLE ${table} FIELDS ${fields.join(', ')}${where ? ` WHERE ${where}` : ''} (cap ${cap})`;
    try {
      const { readAll } = await import('../eccBasisLiveService');
      const r = runWithSapSystem(this.sys.id, () => readAll(table, fields, where, cap));
      const ref = this.record({ channel: 'RFC_READ_TABLE (read-only)', objects: [table], statement, rows: r.rows.length, truncated: r.truncated, ms: Date.now() - started, at: new Date().toISOString(), ok: true, purpose });
      return { rows: r.rows, ref, truncated: r.truncated };
    } catch (e: any) {
      const error = String(e?.message || e).replace(/^\[LIVE SAP REQUIRED\]\s*/, '');
      const ref = this.record({ channel: 'RFC_READ_TABLE (read-only)', objects: [table], statement, rows: 0, truncated: false, ms: Date.now() - started, at: new Date().toISOString(), ok: false, error, purpose });
      return { error, ref };
    }
  }

  /** Records an OData read or write performed elsewhere so it appears in the lineage register. */
  note(purpose: string, channel: string, objects: string[], statement: string, rows: number, ok: boolean, ms: number, error?: string): string {
    return this.record({ channel, objects, statement, rows, truncated: false, ms, at: new Date().toISOString(), ok, error, purpose });
  }
}

export function requireSystem(id: string): SapSystem {
  const sys = getSapSystem(id);
  if (!sys) throw Object.assign(new Error(`SAP system "${id}" is not configured.`), { status: 400 });
  return sys;
}

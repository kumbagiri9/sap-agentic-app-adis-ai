// Enterprise Planning & Intelligence: types shared by the server engine and the browser workspace.
// Every number carries its nature so actuals (live SAP) are never confused with plan, forecast or simulation values.

export type DataNature = 'ACTUAL' | 'PLAN' | 'FORECAST' | 'SIMULATION';

export type DomainId = 'finance' | 'budget' | 'sales' | 'procurement' | 'inventory' | 'supply' | 'workforce' | 'consolidation';

export const DOMAIN_LABELS: Record<DomainId, string> = {
  finance: 'Financial Planning (P&L)',
  budget: 'Budget vs Actual',
  sales: 'Sales & Revenue',
  procurement: 'Procurement',
  inventory: 'Inventory',
  supply: 'Supply Chain & Production',
  workforce: 'Workforce',
  consolidation: 'Consolidation (Intercompany)'
};

export interface LineageRef {
  id: string;
  system: string;
  systemType: 'S4HANA' | 'S4HANA_CLOUD' | 'ECC';
  client: string;
  channel: string;
  objects: string[];
  statement: string;
  rows: number;
  truncated: boolean;
  ms: number;
  at: string;
  ok: boolean;
  error?: string;
  purpose: string;
}

export interface SeriesPoint { period: string; value: number; nature: DataNature; lower?: number; upper?: number; partial?: boolean }
export interface Series { id: string; label: string; unit: string; nature: DataNature; points: SeriesPoint[]; lineage: string[]; note?: string; measure?: 'flow' | 'stock' }
export interface Kpi { id: string; label: string; value: number | null; unit: string; nature: DataNature; formula: string; lineage: string[]; note?: string }
export interface TableColumn { key: string; label: string; numeric?: boolean }
export interface DataTable { id: string; title: string; nature: DataNature; columns: TableColumn[]; rows: Record<string, string | number>[]; lineage: string[]; note?: string; truncated?: boolean }

export interface DomainResult {
  domain: DomainId;
  title: string;
  agent: string;
  status: 'ok' | 'empty' | 'error' | 'unsupported';
  message?: string;
  kpis: Kpi[];
  series: Series[];
  tables: DataTable[];
  lineage: string[];
  notes: string[];
}

export interface PlanningContext {
  systemId: string;
  systemType: 'S4HANA' | 'S4HANA_CLOUD' | 'ECC';
  client: string;
  companyCode: string;
  companyName: string;
  currency: string;
  fiscalYearVariant: string;
  chartOfAccounts: string;
  fiscalYear: string;
  ledger: string;
  languageKey: string;
  asOf: string;
  historyMonths: number;
  horizonMonths: number;
  planCategory: string;
  serviceLevel: number;
  plant: string;
}

export interface ForecastMethodScore { method: string; smape: number | null; params: string }
export interface ForecastResult {
  seriesId: string;
  label: string;
  unit: string;
  status: 'ok' | 'insufficient_history';
  message?: string;
  method: string;
  params: string;
  scores: ForecastMethodScore[];
  intervalLevel: number;
  reliability: 'high' | 'medium' | 'low' | null;
  measure: 'flow' | 'stock';
  points: SeriesPoint[];
  horizonTotal: number | null;
  basis: string;
  lineage: string[];
}

export type FindingType = 'anomaly' | 'risk' | 'recommendation' | 'insight';
export type Severity = 'high' | 'medium' | 'low' | 'info';

export interface ActionDraft {
  targetId: string;
  service: string;
  entitySet: string;
  label: string;
  keys: Record<string, string>;
  changes: Record<string, string>;
  rationale: string;
}

export interface Evidence { label: string; value: string; nature: DataNature; lineage?: string[] }

export interface AgentFinding {
  id: string;
  agent: string;
  department: string;
  type: FindingType;
  severity: Severity;
  title: string;
  explanation: string;
  rule: string;
  evidence: Evidence[];
  collaborators: string[];
  action?: ActionDraft;
  validation?: { ok: boolean; checks: { rule: string; ok: boolean; detail: string }[] };
}

export interface Snapshot {
  id: string;
  createdAt: string;
  requestedBy: string;
  context: PlanningContext;
  domains: Partial<Record<DomainId, DomainResult>>;
  forecasts: ForecastResult[];
  findings: AgentFinding[];
  agentLog: { at: string; agent: string; message: string }[];
  lineage: LineageRef[];
  durationMs: number;
  policyVersion: string;
}

export interface ScenarioDrivers {
  demandChangePct: number | null;
  procurementElasticity: number | null;
  rawMaterialPriceChangePct: number | null;
  rawMaterialTypes: string[];
  supplierDelay: { suppliers: string[]; days: number } | null;
  hiringFreeze: { plannedHires: number; months: number } | null;
}

export interface ScenarioImpact {
  department: string;
  metric: string;
  baseline: number | null;
  scenario: number | null;
  delta: number | null;
  unit: string;
  nature: DataNature;
  formula: string;
  lineage: string[];
  note?: string;
}

export interface Scenario {
  id: string;
  name: string;
  createdAt: string;
  createdBy: string;
  snapshotId: string;
  context: PlanningContext;
  drivers: ScenarioDrivers;
  impacts: ScenarioImpact[];
  summary: { netIncomeImpact: number | null; revenueImpact: number | null; costImpact: number | null; currency: string };
  warnings: string[];
  lineage: LineageRef[];
  status: 'Draft' | 'Submitted' | 'Approved' | 'Rejected';
  decisions: { at: string; role: string; user: string; decision: string; comment: string }[];
}

export type ActionStatus = 'Pending approval' | 'Rejected' | 'Executing' | 'Executed and verified' | 'Executed, verification mismatch' | 'Failed' | 'Conflict';

export interface ActionProposal {
  id: string;
  createdAt: string;
  createdBy: { role: string; user: string };
  source: { snapshotId?: string; findingId?: string; scenarioId?: string };
  systemId: string;
  client: string;
  draft: ActionDraft;
  keyPredicate: string;
  current: Record<string, string>;
  proposed: Record<string, string>;
  checks: { rule: string; ok: boolean; detail: string }[];
  writeGate: { allowed: boolean; reason: string };
  status: ActionStatus;
  decision?: { at: string; role: string; user: string; decision: 'approve' | 'reject'; comment: string };
  execution?: { at: string; ok: boolean; message: string; sapStatus?: number };
  verification?: { at: string; ok: boolean; readBack: Record<string, string>; mismatches: string[] };
  history: { at: string; event: string; detail: string }[];
}

export interface PlanningPolicy {
  version: string;
  updatedAt: string;
  updatedBy: string;
  permissions: { view: string[]; model: string[]; propose: string[]; approve: string[]; policy: string[] };
  requireSeparateApprover: boolean;
  allowProductionClientWrites: boolean;
  anomalyZ: number;
  forecastIntervalLevel: number;
  minHistoryPoints: number;
  maxSafetyStockChangePct: number;
  safetyStockMinDeltaPct: number;
  overdueSupplierMinLines: number;
  excessStockDays: number;
}

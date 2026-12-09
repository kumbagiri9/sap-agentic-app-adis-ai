// SAP Configuration Intelligence & Execution (ACME): read-only discovery of ECC configuration, comparison with the connected
// S/4HANA target, a governed execution plan, approved execution through supported SAP interfaces only, and independent
// read-back verification. Supported write interface on this landscape: SAP's RFC-enabled WE20 function modules
// (EDI_AGREE_*) over /sap/bc/soap/rfc and the CTS API (CTS_API_*). Customizing objects without a supported remote write
// interface get exact manual instructions and are never reported as configured.
import fs from 'fs';
import path from 'path';
import { getSapSystem, listSapSystems, activeEccSystem, sapOrigin, sapBasicAuth, type SapSystem } from './platform/sapSystems';
import { runWithSapSystem } from './platform/sapContext';
import { executeReadOnlySelect } from './hanaDbIntelligenceService';
import { readAll, quote, errText, fmt, type Row, type Update } from './eccBasisLiveService';
import { eccLiveSystemInfo } from './eccLiveConnector';

export type CfgDeployment = 'On-Premise' | 'Private Cloud' | 'Public Cloud';
export const CFG_CATEGORIES = [
  'Directly compatible with S/4HANA', 'Requires configuration value transformation', 'Replaced by S/4HANA standard functionality',
  'Requires new S/4HANA-specific configuration', 'Requires approved extensibility or SAP BTP integration', 'Obsolete or no longer required',
  'Unsupported in the selected deployment model', 'Requires functional consultant or business validation'
] as const;
export type CfgCategory = typeof CFG_CATEGORIES[number];
export const CFG_STATUSES = [
  'Pending approval', 'Needs mapping', 'Approved', 'Rejected', 'Running', 'Dry run passed', 'Dry run failed',
  'Successfully configured and verified', 'Configured but functional validation pending', 'Already configured', 'Partially configured',
  'Failed', 'Skipped due to dependency', 'Manual configuration required', 'Not applicable in S/4HANA', 'Stopped'
] as const;
export type CfgStatus = typeof CFG_STATUSES[number];

export const CFG_AGENTS: Record<string, string> = {
  ORCH: 'Master Configuration Orchestration Agent', SD: 'SAP SD Configuration Agent', MM: 'SAP MM Configuration Agent', FI: 'SAP FI Configuration Agent',
  CO: 'SAP CO Configuration Agent', PP: 'SAP PP Configuration Agent', WM: 'SAP WM/EWM Configuration Agent', TM: 'SAP TM Configuration Agent',
  QM: 'SAP QM Configuration Agent', PM: 'SAP PM/EAM Configuration Agent', IDOC: 'SAP IDoc/ALE Configuration Agent', INT: 'SAP Integration Configuration Agent',
  SEC: 'SAP Security Configuration Agent', BASIS: 'SAP Basis Configuration Agent', MIG: 'SAP Migration Configuration Agent', VER: 'SAP Configuration Verification Agent'
};

// ---------- configuration object reference model (SAP table definitions, not customer data) ----------
type CfgObject = {
  id: string; agent: keyof typeof CFG_AGENTS; name: string; table: string; keys: string[]; fields: string[]; where?: string; groupBy?: string[];
  keywords: RegExp[]; tcode: string; spro: string; envSpecific?: boolean; s4Specific?: boolean; never?: string; replacedBy?: string; publicCloud?: string;
};
const OBJECTS: CfgObject[] = [
  { id: 'WE21', agent: 'IDOC', name: 'IDoc ports (WE21)', table: 'EDIPOA', keys: ['PORT'], fields: ['LOGDES', 'VERSIO'], keywords: [/\bwe21\b/, /idoc ports?/, /\bports?\b.*\bidoc/], tcode: 'WE21', spro: 'SAP NetWeaver > Application Server > IDoc Interface/ALE > Communication > Define Port', envSpecific: true, publicCloud: 'Public Cloud uses communication arrangements instead of WE21 ports.' },
  { id: 'BD54', agent: 'IDOC', name: 'Logical systems (BD54)', table: 'TBDLS', keys: ['LOGSYS'], fields: [], keywords: [/logical systems?/, /\bbd54\b/], tcode: 'BD54', spro: 'SAP NetWeaver > Application Server > IDoc Interface/ALE > Basic Settings > Logical Systems > Define Logical System', envSpecific: true, publicCloud: 'Public Cloud uses communication systems instead of logical systems.' },
  { id: 'BD64', agent: 'IDOC', name: 'ALE distribution model (BD64)', table: 'TBD05', keys: ['SNDSYSTEM', 'RCVSYSTEM', 'MESTYP'], fields: [], keywords: [/distribution model/, /\bbd64\b/, /\bale (model|configuration)/], tcode: 'BD64', spro: 'SAP NetWeaver > Application Server > IDoc Interface/ALE > Modelling and Implementing Business Processes > Maintain Distribution Model', envSpecific: true, publicCloud: 'Public Cloud uses communication scenarios instead of BD64.' },
  { id: 'SM59', agent: 'INT', name: 'RFC destinations (SM59)', table: 'RFCDES', keys: ['RFCDEST'], fields: ['RFCTYPE'], keywords: [/rfc destinations?/, /\bsm59\b/], tcode: 'SM59', spro: 'Transaction SM59 (Configuration of RFC Connections)', envSpecific: true, never: 'Hosts, users and credentials are environment-specific and are never copied from ECC.', publicCloud: 'Public Cloud uses communication arrangements; SM59 is not available.' },
  { id: 'TVAK', agent: 'SD', name: 'Sales document types (VOV8)', table: 'TVAK', keys: ['AUART'], fields: ['VBTYP', 'NUMKI', 'NUMKE', 'KALVG', 'FKARV', 'LFARV', 'TXTGR', 'PARGR'], keywords: [/sales document types?/, /\bvov8\b/, /order types? .*\bsd\b/], tcode: 'VOV8', spro: 'Sales and Distribution > Sales > Sales Documents > Sales Document Header > Define Sales Document Types' },
  { id: 'TVAP', agent: 'SD', name: 'Sales item categories (VOV7)', table: 'TVAP', keys: ['PSTYV'], fields: ['PRSFD', 'FKREL', 'LFREL', 'ETERL', 'SHKZG', 'PARGR', 'TXTGR'], keywords: [/item categor(y|ies)/, /\bvov7\b/], tcode: 'VOV7', spro: 'Sales and Distribution > Sales > Sales Documents > Sales Document Item > Define Item Categories' },
  { id: 'TVEP', agent: 'SD', name: 'Schedule line categories (VOV6)', table: 'TVEP', keys: ['ETTYP'], fields: ['BWART', 'BEDAR', 'ATPKZ', 'LIFSP', 'BSART', 'BSTYP'], keywords: [/schedule line categor(y|ies)/, /\bvov6\b/], tcode: 'VOV6', spro: 'Sales and Distribution > Sales > Sales Documents > Schedule Lines > Define Schedule Line Categories' },
  { id: 'T683', agent: 'SD', name: 'Pricing procedures (V/08)', table: 'T683', keys: ['KVEWE', 'KAPPL', 'KALSM'], fields: [], where: "KVEWE = 'A' AND KAPPL = 'V'", keywords: [/pricing procedures?/, /\bv\/08\b/, /\bpricing (configuration|setup|set up)/], tcode: 'V/08', spro: 'Sales and Distribution > Basic Functions > Pricing > Pricing Control > Define And Assign Pricing Procedures' },
  { id: 'T683S', agent: 'SD', name: 'Pricing procedure steps (V/08)', table: 'T683S', keys: ['KVEWE', 'KAPPL', 'KALSM', 'STUNR', 'ZAEHK'], groupBy: ['KVEWE', 'KAPPL', 'KALSM'], fields: ['KSCHL', 'KOFRM', 'KOBED', 'KSTAT', 'KZWIW', 'SUMME'], where: "KVEWE = 'A' AND KAPPL = 'V'", keywords: [/pricing procedures?/, /\bv\/08\b/, /\bpricing (configuration|setup|set up)/], tcode: 'V/08', spro: 'Sales and Distribution > Basic Functions > Pricing > Pricing Control > Define And Assign Pricing Procedures (Control data)' },
  { id: 'TVCPA', agent: 'SD', name: 'Copy control sales-to-sales, header level (VTAA)', table: 'TVCPA', keys: ['AUARN', 'AUARV', 'PSTYV'], groupBy: ['AUARN'], where: "PSTYV = ' '", fields: ['GRBED', 'DATVB', 'KNPRS'], keywords: [/copy controls?/, /\bvtaa\b/], tcode: 'VTAA', spro: 'Sales and Distribution > Sales > Maintain Copy Control for Sales Documents' },
  { id: 'T001', agent: 'FI', name: 'Company codes (OX02)', table: 'T001', keys: ['BUKRS'], fields: ['BUTXT', 'LAND1', 'WAERS', 'SPRAS', 'KTOPL', 'PERIV'], keywords: [/company codes?/, /\box02\b/], tcode: 'OX02', spro: 'Enterprise Structure > Definition > Financial Accounting > Edit, Copy, Delete, Check Company Code', s4Specific: true },
  { id: 'T009', agent: 'FI', name: 'Fiscal year variants (OB29)', table: 'T009', keys: ['PERIV'], fields: ['XKALE', 'ANZBP', 'ANZSP'], keywords: [/fiscal year variants?/, /\bob29\b/], tcode: 'OB29', spro: 'Financial Accounting > Financial Accounting Global Settings > Ledgers > Fiscal Year and Posting Periods > Maintain Fiscal Year Variant' },
  { id: 'T003', agent: 'FI', name: 'FI document types (OBA7)', table: 'T003', keys: ['BLART'], fields: ['NUMKR', 'KOARS'], keywords: [/\b(fi|accounting|journal entry|financial) document types?/, /\boba7\b/], tcode: 'OBA7', spro: 'Financial Accounting > Financial Accounting Global Settings > Document > Document Types > Define Document Types for Entry View' },
  { id: 'T052', agent: 'FI', name: 'Payment terms (OBB8)', table: 'T052', keys: ['ZTERM', 'ZTAGG'], fields: ['ZTAG1', 'ZPRZ1', 'ZTAG2', 'ZPRZ2', 'ZTAG3'], keywords: [/payment terms?/, /\bobb8\b/], tcode: 'OBB8', spro: 'Financial Accounting > Accounts Receivable and Accounts Payable > Business Transactions > Incoming Invoices/Credit Memos > Maintain Terms of Payment' },
  { id: 'T161', agent: 'MM', name: 'Purchasing document types', table: 'T161', keys: ['BSTYP', 'BSART'], fields: ['NUMKI', 'NUMKE', 'PARGR'], keywords: [/purchas(e|ing) (document|order) types?/, /purchasing configurations?/], tcode: 'SPRO', spro: 'Materials Management > Purchasing > Purchase Order > Define Document Types' },
  { id: 'T024E', agent: 'MM', name: 'Purchasing organizations (OX08)', table: 'T024E', keys: ['EKORG'], fields: ['EKOTX', 'BUKRS'], keywords: [/purchasing organi[sz]ations?/, /purchasing configurations?/, /\box08\b/], tcode: 'OX08', spro: 'Enterprise Structure > Definition > Materials Management > Maintain Purchasing Organization' },
  { id: 'T16FS', agent: 'MM', name: 'Purchasing release strategies', table: 'T16FS', keys: ['FRGGR', 'FRGSX'], fields: ['FRGC1', 'FRGC2', 'FRGC3'], keywords: [/release strateg(y|ies)/, /purchasing configurations?/], tcode: 'SPRO', spro: 'Materials Management > Purchasing > Purchase Order > Release Procedure for Purchase Orders > Define Release Procedure for Purchase Orders', replacedBy: 'S/4HANA also offers flexible workflow for purchasing documents; validate which approval model to adopt.' },
  { id: 'T030', agent: 'MM', name: 'Account determination (OBYC)', table: 'T030', keys: ['KTOPL', 'KTOSL', 'BWMOD', 'KOMOK', 'BKLAS'], groupBy: ['KTOPL', 'KTOSL'], fields: ['KONTS', 'KONTH'], keywords: [/account determination/, /\bobyc\b/, /purchasing configurations?/], tcode: 'OBYC', spro: 'Materials Management > Valuation and Account Assignment > Account Determination > Account Determination Without Wizard > Configure Automatic Postings' },
  { id: 'TKA01', agent: 'CO', name: 'Controlling areas (OKKP)', table: 'TKA01', keys: ['KOKRS'], fields: ['BEZEI', 'WAERS', 'KTOPL', 'LMONA'], keywords: [/controlling areas?/, /\bokkp\b/], tcode: 'OKKP', spro: 'Controlling > General Controlling > Organization > Maintain Controlling Area', s4Specific: true },
  { id: 'T003O_PP', agent: 'PP', name: 'Production order types (OPJH)', table: 'T003O', keys: ['AUART'], fields: ['AUTYP', 'NUMKR'], where: "AUTYP IN ( '10' , '40' )", keywords: [/production order types?/, /process order types?/, /\bopjh\b/], tcode: 'OPJH', spro: 'Production > Shop Floor Control > Master Data > Order > Define Order Types' },
  { id: 'T438A', agent: 'PP', name: 'MRP types (OMDQ)', table: 'T438A', keys: ['DISMM'], fields: ['DISVF'], keywords: [/mrp types?/, /mrp parameters?/, /\bomdq\b/], tcode: 'OMDQ', spro: 'Production > Material Requirements Planning > Master Data > Check MRP Types' },
  { id: 'T300', agent: 'WM', name: 'Warehouse numbers', table: 'T300', keys: ['LGNUM'], fields: [], keywords: [/warehouse (numbers?|structures?|processes|configurations?)/, /\bewm (configuration|setup)/], tcode: 'SPRO', spro: 'SCM Extended Warehouse Management > Master Data > Define Warehouse Numbers (EWM) and assign to the ERP warehouse', replacedBy: 'LE-WM warehouse numbers are transformed into EWM warehouse numbers (/SCWM/T300) with new EWM process configuration.' },
  { id: 'T301', agent: 'WM', name: 'Storage types', table: 'T301', keys: ['LGNUM', 'LGTYP'], fields: [], keywords: [/storage types?/, /warehouse (structures?|processes|configurations?)/], tcode: 'SPRO', spro: 'SCM Extended Warehouse Management > Master Data > Define Storage Type', replacedBy: 'LE-WM storage types are re-designed as EWM storage types with EWM putaway/removal strategies.' },
  { id: 'TVTK', agent: 'TM', name: 'Shipment types', table: 'TVTK', keys: ['SHTYP'], fields: [], keywords: [/shipment types?/, /freight order types?/, /transportation (configuration|planning setup)/], tcode: 'SPRO', spro: 'Transportation Management > Freight Order Management > Freight Order > Define Freight Order Types', replacedBy: 'LE-TRA shipment types are replaced by SAP TM freight order types.' },
  { id: 'TQ30', agent: 'QM', name: 'Inspection types', table: 'TQ30', keys: ['ART'], fields: [], keywords: [/inspection types?/, /quality (configuration|settings)/], tcode: 'SPRO', spro: 'Quality Management > Quality Inspection > Inspection Lot Creation > Maintain Inspection Types' },
  { id: 'TQ80', agent: 'QM', name: 'Notification types', table: 'TQ80', keys: ['QMART'], fields: ['QMTYP', 'NUMKR'], keywords: [/notification types?/, /quality notifications? (configuration|settings)/], tcode: 'SPRO', spro: 'Quality Management / Plant Maintenance > Notifications > Notification Creation > Notification Types > Define Notification Types' },
  { id: 'T003O_PM', agent: 'PM', name: 'Maintenance order types', table: 'T003O', keys: ['AUART'], fields: ['AUTYP', 'NUMKR'], where: "AUTYP = '30'", keywords: [/maintenance order types?/, /\bpm (configuration|settings)/], tcode: 'OIOA', spro: 'Plant Maintenance and Customer Service > Maintenance and Service Processing > Maintenance and Service Orders > Functions and Settings of Order Types > Configure Order Types' },
  { id: 'T399I', agent: 'PM', name: 'Maintenance planning plants', table: 'T399I', keys: ['IWERK'], fields: [], keywords: [/planning plants?/, /\bpm (configuration|settings)/], tcode: 'SPRO', spro: 'Enterprise Structure > Definition > Plant Maintenance > Maintain Maintenance Planning Plant' },
  { id: 'AGR', agent: 'SEC', name: 'Custom roles (PFCG)', table: 'AGR_DEFINE', keys: ['AGR_NAME'], fields: [], where: "( AGR_NAME LIKE 'Z%' OR AGR_NAME LIKE 'Y%' )", keywords: [/\broles?\b.*(authori[sz]ation|pfcg|security)|security configurations?|authori[sz]ation configurations?|\bpfcg\b/], tcode: 'PFCG', spro: 'Transaction PFCG (role maintenance) with transport of roles', never: 'Roles are re-designed for S/4HANA (Fiori catalogs/spaces); ECC authorizations are not copied.', publicCloud: 'Public Cloud uses business roles from business role templates.' }
];
const MODULE_WORDS: [RegExp, string[]][] = [
  [/\bsd\b|sales (and|&) distribution/, ['TVAK', 'TVAP', 'TVEP', 'T683', 'T683S', 'TVCPA']],
  [/\bmm\b|materials management|purchasing configurations?/, ['T161', 'T024E', 'T16FS', 'T030']],
  [/\bfi\b|financial accounting/, ['T001', 'T009', 'T003', 'T052']],
  [/\bco\b|controlling/, ['TKA01']],
  [/\bpp\b|production planning/, ['T003O_PP', 'T438A']],
  [/\bwm\b|\bewm\b|warehouse/, ['T300', 'T301']],
  [/\btm\b|transportation/, ['TVTK']],
  [/\bqm\b|quality management/, ['TQ30', 'TQ80']],
  [/\bpm\b|plant maintenance|\beam\b/, ['T003O_PM', 'T399I']],
  [/\bidoc\b|\bale\b|\bedi\b/, ['WE20', 'WE21', 'BD54', 'BD64']],
  [/integration/, ['SM59', 'BD54', 'WE21']],
  [/security|authori[sz]ation/, ['AGR']]
];
const WE20_WORDS = [/\bwe20\b/, /partner profiles?/];

// ---------- request classification ----------
export function isConfigMigrationRequest(query: string): boolean {
  const s = query.toLowerCase();
  if (/fit[\s-]*to[\s-]*standard|reverse[\s-]*engineer/.test(s)) return false;
  const verb = /\b(configure|configuring|migrate|migrating|set ?up|implement|compare|replicate|perform|transfer|create)\b/.test(s);
  if (!verb) return false;
  const configWord = /configur|customi[sz]ing|\bspro\b|as per ecc|from ecc|based on ecc|in ecc|ecc[\s-]*to[\s-]*s\/?4/.test(s)
    || WE20_WORDS.some(r => r.test(s)) || /\b(we21|bd54|bd64|sm59|vov[678]|v\/08|vtaa|ox02|ox08|ob29|oba7|obb8|obyc|okkp|opjh|omdq|oioa|pfcg)\b/.test(s);
  const objectHit = WE20_WORDS.some(r => r.test(s)) || OBJECTS.some(o => o.keywords.some(k => k.test(s)));
  return configWord && (objectHit || /\bconfigurations\b|\bsettings\b/.test(s));
}

type Scope = { objects: string[]; partner?: { parnum: string; partyp?: string }; key?: string; mode: 'compare' | 'missing' | 'configure' };
function parseScope(query: string): Scope {
  const s = query.toLowerCase();
  const mode: Scope['mode'] = /\bcompare\b|gap analysis|read[\s-]*only/.test(s) ? 'compare' : /only missing|missing (settings|configurations?)|incremental/.test(s) ? 'missing' : 'configure';
  const ids = new Set<string>();
  if (WE20_WORDS.some(r => r.test(s))) ids.add('WE20');
  for (const o of OBJECTS) if (o.keywords.some(k => k.test(s))) ids.add(o.id);
  if (!ids.size || /\ball (applicable|existing)?\s*(ecc[\s-]*to[\s-]*s\/?4hana )?configurations\b|\bcompare all\b/.test(s)) {
    let byModule = false;
    for (const [re, list] of MODULE_WORDS) if (re.test(s)) { list.forEach(i => ids.add(i)); byModule = true; }
    if (!byModule && (/\ball\b/.test(s) || !ids.size)) { ids.add('WE20'); OBJECTS.forEach(o => ids.add(o.id)); }
  }
  const partner = query.match(/\bpartner\s+(?!profiles?\b|types?\b|numbers?\b)([A-Za-z0-9_\-]{2,10})\b/i);
  const keyMatch = query.match(/company code\s+([A-Za-z0-9]{1,4})\b|sales document type\s+([A-Za-z0-9]{1,4})\b|purchasing organi[sz]ation\s+([A-Za-z0-9]{1,4})\b/i);
  return { objects: [...ids], partner: partner ? { parnum: partner[1].toUpperCase() } : undefined, key: keyMatch ? (keyMatch[1] || keyMatch[2] || keyMatch[3]).toUpperCase() : undefined, mode };
}

// ---------- plan model & persistence ----------
type CompareRow = { field: string; ecc: string; s4: string; proposed: string; action: string; mappable?: 'port' | 'logsys' | 'agent' };
type PlanItem = {
  id: string; objectId: string; objectName: string; agent: string; key: string; group: string; category: CfgCategory; status: CfgStatus;
  automatable: boolean; mechanism: string; dependsOn: string[]; rows: CompareRow[]; reason: string; manualSteps: string[];
  payload?: { fm: string; param: string; struct: Record<string, string>; readFm: string; readParam: string; readKey: Record<string, string>; deleteFm: string }[];
  snapshot?: string; log: { at: string; msg: string }[]; verification?: { channel: string; result: string; ok: boolean }[];
};
type Plan = {
  id: string; createdAt: string; request: string; mode: Scope['mode']; deployment: CfgDeployment; deploymentStated: boolean;
  ecc: { id: string; label: string }; s4: { id: string; label: string; client: string; clientCategory: string; writeEnabled: boolean; release: string };
  writeGate: { allowed: boolean; reason: string };
  mappings: { ports: Record<string, string>; logsys: Record<string, string>; agents: Record<string, string> };
  targetOptions: { ports: string[]; logsys: string[]; users: string[] };
  items: PlanItem[]; objects: { id: string; name: string; agent: string; eccCount: number | null; s4Count: number | null; note: string }[];
  status: 'Ready' | 'Running' | 'Completed' | 'Stopped'; approvals: { at: string; role: string; items: number; dryRun: boolean }[];
  transport?: { request: string; status: string; description: string; at: string } | null;
  errors: { step: string; error: string }[]; reads: { source: string; result: string; ms: number; ok: boolean }[]; durationSec: number;
};
const DIR = path.resolve(process.cwd(), 'logs', 'config-migration');
const plans = new Map<string, Plan>();
const cancel = new Set<string>();
function save(p: Plan) { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(path.join(DIR, `${p.id}.json`), JSON.stringify(p)); }
function audit(entry: Record<string, unknown>) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.appendFileSync(path.join(DIR, `audit-${new Date().toISOString().slice(0, 10)}.jsonl`), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
}
export function getConfigPlan(id: string): Plan | undefined {
  if (!/^CFG-[A-Z0-9-]+$/.test(id)) return undefined;
  if (plans.has(id)) return plans.get(id);
  const f = path.join(DIR, `${id}.json`);
  if (!fs.existsSync(f)) return undefined;
  const p: Plan = JSON.parse(fs.readFileSync(f, 'utf-8'));
  if (p.status === 'Running') p.status = 'Stopped';
  plans.set(id, p);
  return p;
}

// ---------- live access helpers ----------
type Ctx = { upd: Update; plan: Plan; s4sys: SapSystem | null };
const say = (c: Ctx, agent: string, m: string) => c.upd(CFG_AGENTS[agent] || agent, m);
const tick = () => new Promise<void>(r => setImmediate(r));
async function eccRead(c: Ctx, label: string, fn: () => Row[]): Promise<Row[] | undefined> {
  await tick();
  const t0 = Date.now();
  try { const r = fn(); c.plan.reads.push({ source: `ECC ${label}`, result: `${fmt(r.length)} rows`, ms: Date.now() - t0, ok: true }); return r; }
  catch (e) { c.plan.reads.push({ source: `ECC ${label}`, result: errText(e).slice(0, 200), ms: Date.now() - t0, ok: false }); c.plan.errors.push({ step: `ECC ${label}`, error: errText(e).slice(0, 300) }); return undefined; }
  finally { await tick(); }
}
async function s4Sql(c: Ctx, label: string, sql: string, max = 100000): Promise<Row[] | undefined> {
  if (!c.s4sys) return undefined;
  const t0 = Date.now();
  try {
    const r: any = await runWithSapSystem(c.s4sys.id, () => executeReadOnlySelect(sql, max));
    if ('error' in r) throw new Error(r.error);
    const rows: Row[] = (r.rows || []).map((x: any) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, String(v ?? '').trim()])));
    c.plan.reads.push({ source: `S/4HANA ${label}`, result: `${fmt(rows.length)} rows`, ms: Date.now() - t0, ok: true });
    return rows;
  } catch (e) { c.plan.reads.push({ source: `S/4HANA ${label}`, result: errText(e).slice(0, 200), ms: Date.now() - t0, ok: false }); c.plan.errors.push({ step: `S/4HANA ${label}`, error: errText(e).slice(0, 300) }); return undefined; }
}
const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const xmlDec = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
/** One RFC call on the S/4HANA target over /sap/bc/soap/rfc. Returns SAP's own exception name/text on failure. */
async function s4Rfc(sys: SapSystem, fm: string, params: Record<string, Record<string, string> | string>): Promise<{ ok: boolean; status: number; exception: string; text: string; xml: string }> {
  const body = Object.entries(params).map(([k, v]) => typeof v === 'string' ? `<${k}>${xmlEsc(v)}</${k}>` : `<${k}>${Object.entries(v).map(([f, x]) => `<${f}>${xmlEsc(x)}</${f}>`).join('')}</${k}>`).join('');
  const env = `<?xml version="1.0" encoding="utf-8"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body><rfc:${fm} xmlns:rfc="urn:sap-com:document:sap:rfc:functions">${body}</rfc:${fm}></SOAP-ENV:Body></SOAP-ENV:Envelope>`;
  const res = await fetch(`${sapOrigin(sys)}/sap/bc/soap/rfc?sap-client=${encodeURIComponent(sys.client)}&sap-language=${encodeURIComponent(sys.language || 'EN')}`, {
    method: 'POST', headers: { Authorization: sapBasicAuth(sys), 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `urn:sap-com:document:sap:rfc:functions:${fm}` }, body: env
  });
  const xml = await res.text();
  if (res.status === 200) return { ok: true, status: 200, exception: '', text: '', xml };
  const exception = xmlDec((xml.match(/<faultstring>([^<]*)/) || [])[1] || `HTTP ${res.status}`);
  const text = xmlDec((xml.match(/<Text>([^<]*)/) || [])[1] || '');
  return { ok: false, status: res.status, exception, text, xml };
}
const structOf = (xml: string, name: string): Record<string, string> => {
  const block = (xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)) || [])[1] || '';
  return Object.fromEntries([...block.matchAll(/<([A-Z0-9_]+)>([^<]*)<\/\1>|<([A-Z0-9_]+)\/>/g)].map(m => [m[1] || m[3], xmlDec(m[2] || '').trim()]));
};
async function eccFields(c: Ctx, table: string): Promise<Set<string>> {
  return new Set(((await eccRead(c, `Fields of ${table} (DD03L)`, () => readAll('DD03L', ['FIELDNAME'], `TABNAME = ${quote(table)} AND AS4LOCAL = 'A'`, 2000).rows)) || []).map(r => r.FIELDNAME).filter(f => /^[A-Z0-9_]+$/.test(f)));
}
async function s4Fields(c: Ctx, table: string): Promise<Set<string>> {
  return new Set(((await s4Sql(c, `Fields of ${table} (DD03L)`, `SELECT fieldname FROM dd03l WHERE as4local = 'A' AND tabname = '${table}'`, 2000)) || []).map(r => r.FIELDNAME).filter(f => /^[A-Z0-9_]+$/.test(f)));
}

// ---------- discovery & plan building ----------
export async function buildConfigMigrationPlan(query: string, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const s = query.toLowerCase();
  const scope = parseScope(query);
  const deployment: CfgDeployment | null = /public\s*cloud/.test(s) ? 'Public Cloud' : /private\s*cloud|\brise\b/.test(s) ? 'Private Cloud' : /on[\s-]*prem/.test(s) ? 'On-Premise' : null;
  const sysId = (re: RegExp) => (query.match(re)?.[1] || '').toUpperCase();
  const eccId = sysId(/ecc\s+source(?:\s+system)?\s*[:=]?\s*([A-Za-z0-9_]+)/i), s4Id = sysId(/s\/?4(?:\s*hana)?\s+target(?:\s+system)?\s*[:=]?\s*([A-Za-z0-9_]+)/i);
  const ecc = (eccId && getSapSystem(eccId)?.type === 'ECC' ? getSapSystem(eccId) : undefined) || activeEccSystem();
  const s4sys = (s4Id && getSapSystem(s4Id) && getSapSystem(s4Id)!.type !== 'ECC' ? getSapSystem(s4Id)! : undefined) || listSapSystems().find(x => x.type !== 'ECC' && !!x.url) || null;
  if (!ecc) throw new Error('No SAP ECC source system is connected.');
  const started = Date.now();
  const plan: Plan = {
    id: `CFG-${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
    createdAt: new Date().toISOString(), request: query, mode: scope.mode, deployment: deployment || 'Private Cloud', deploymentStated: !!deployment,
    ecc: { id: ecc.id, label: ecc.id }, s4: { id: s4sys?.id || '', label: s4sys ? `${s4sys.id} (client ${s4sys.client})` : 'none', client: s4sys?.client || '', clientCategory: '', writeEnabled: !!s4sys?.writeEnabled, release: '' },
    writeGate: { allowed: false, reason: '' }, mappings: { ports: {}, logsys: {}, agents: {} }, targetOptions: { ports: [], logsys: [], users: [] },
    items: [], objects: [], status: 'Ready', approvals: [], transport: null, errors: [], reads: [], durationSec: 0
  };
  const c: Ctx = { upd: (a, m) => onAgentUpdate?.(a, m), plan, s4sys };
  say(c, 'ORCH', `Scope: ${scope.objects.map(id => id === 'WE20' ? 'WE20 partner profiles' : OBJECTS.find(o => o.id === id)?.name).join(', ')}${scope.partner ? ` (partner ${scope.partner.parnum})` : ''}${scope.key ? ` (key ${scope.key})` : ''}; mode ${scope.mode === 'compare' ? 'read-only comparison' : scope.mode === 'missing' ? 'only missing settings' : 'configure'}; target ${plan.deployment}${deployment ? '' : ' (not specified)'}. Discovery is read-only in both systems.`);
  await runWithSapSystem(ecc.id, async () => {
    const info: any = (await eccLiveSystemInfo().catch(() => null)) || {};
    plan.ecc.label = `SAP ECC ${info.RFCSYSID || ecc.id}${ecc.client ? ` (client ${ecc.client})` : ''}`;
    // Target governance: client role and write enablement decide whether execution is allowed at all.
    if (s4sys) {
      say(c, 'BASIS', `Reading the S/4HANA target ${plan.s4.label}: release, client role (T000), ports, logical systems and users for target mappings...`);
      const rel = await s4Sql(c, 'Release (CVERS)', "SELECT component, release FROM cvers WHERE component IN ('S4CORE', 'SAP_BASIS')", 10);
      plan.s4.release = (rel || []).map(r => `${r.COMPONENT} ${r.RELEASE}`).join(', ');
      const t000 = await s4Sql(c, 'Client roles (T000)', 'SELECT mandt, cccategory, logsys FROM t000', 200) || [];
      const own = t000.find(r => r.MANDT === s4sys.client);
      plan.s4.clientCategory = own?.CCCATEGORY || '';
      const catText: Record<string, string> = { P: 'Production', T: 'Test', C: 'Customizing', D: 'Demonstration', E: 'Training/Education', S: 'SAP reference' };
      plan.writeGate = !s4sys.writeEnabled ? { allowed: false, reason: `Writes are disabled for ${s4sys.id} in the SAP system configuration.` }
        : !own ? { allowed: false, reason: `Client ${s4sys.client} could not be read from T000 in the target, so its role could not be confirmed.` }
        : own.CCCATEGORY === 'P' ? { allowed: false, reason: `Client ${s4sys.client} is a production client; configuration execution is restricted to development/sandbox clients.` }
        : plan.deployment === 'Public Cloud' ? { allowed: false, reason: 'Public Cloud: classic configuration interfaces are not supported; use SAP Central Business Configuration.' }
        : { allowed: true, reason: `Client ${s4sys.client} role: ${catText[own.CCCATEGORY] || own.CCCATEGORY || 'not set'}; writes enabled for ${s4sys.id}.` };
      plan.targetOptions.ports = ((await s4Sql(c, 'Ports (EDIPOA)', 'SELECT port, logdes FROM edipoa', 5000)) || []).map(r => r.PORT);
      plan.targetOptions.logsys = ((await s4Sql(c, 'Logical systems (TBDLS)', 'SELECT logsys FROM tbdls', 20000)) || []).map(r => r.LOGSYS);
    } else { plan.writeGate = { allowed: false, reason: 'No S/4HANA target system is connected.' }; plan.errors.push({ step: 'S/4HANA target', error: 'No S/4HANA target system is connected.' }); }

    if (scope.objects.includes('WE20')) await planWe20(c, scope);
    for (const id of scope.objects.filter(x => x !== 'WE20')) await planObject(c, OBJECTS.find(o => o.id === id)!, scope);
  });

  // Dependency order: logical systems/ports before partner profiles; organizational units before dependent objects.
  const rank: Record<string, number> = { BD54: 0, SM59: 0, WE21: 1, BD64: 2, WE20: 3, T001: 0, TKA01: 1, T009: 0, T024E: 1, T300: 0, T301: 1 };
  plan.items.sort((a, b) => (rank[a.objectId] ?? 2) - (rank[b.objectId] ?? 2));
  plan.items.forEach((it, i) => { it.id = `${plan.id}-${String(i + 1).padStart(4, '0')}`; });
  const byGroup = new Map<string, string[]>();
  for (const it of plan.items) byGroup.set(it.group, [...(byGroup.get(it.group) || []), it.id]);
  for (const it of plan.items) it.dependsOn = it.dependsOn.flatMap(g => byGroup.get(g) || []).filter(x => x !== it.id);
  applyMappings(plan);
  plan.durationSec = Math.round((Date.now() - started) / 1000);
  if (scope.mode === 'compare') for (const it of plan.items) if (it.status === 'Pending approval' || it.status === 'Needs mapping') it.status = it.automatable ? 'Pending approval' : 'Manual configuration required';
  plans.set(plan.id, plan); save(plan);
  audit({ event: 'plan_created', plan: plan.id, request: query.slice(0, 300), items: plan.items.length, ecc: plan.ecc.label, s4: plan.s4.label, writeGate: plan.writeGate });
  say(c, 'VER', `Plan ${plan.id}: ${plan.items.length} configuration item(s); ${plan.items.filter(i => i.automatable).length} executable through a supported SAP interface, ${plan.items.filter(i => !i.automatable && i.status === 'Manual configuration required').length} manual. Nothing has been written.`);
  const cnt = (st: string) => plan.items.filter(i => i.status === st).length;
  const text = [
    `**SAP Configuration Intelligence & Execution \u2014 plan ${plan.id}** (${plan.ecc.label} \u2192 S/4HANA ${plan.deployment}, target ${plan.s4.label}${plan.s4.release ? `, ${plan.s4.release}` : ''}). Read-only discovery completed; **nothing has been written**.`,
    `**Items:** ${plan.items.length} \u2022 already configured ${cnt('Already configured')} \u2022 executable after approval ${plan.items.filter(i => i.automatable && i.status === 'Pending approval').length} \u2022 needs target mapping ${cnt('Needs mapping')} \u2022 manual ${cnt('Manual configuration required')} \u2022 not applicable ${cnt('Not applicable in S/4HANA')} \u2022 dependency blocked ${cnt('Skipped due to dependency')}.`,
    `**Execution gate:** ${plan.writeGate.allowed ? 'open' : 'closed'} \u2014 ${plan.writeGate.reason}`,
    plan.mode === 'compare' ? '_Read-only comparison requested: execution controls are available on the card if you decide to proceed._' : '_Review the comparison, set target mappings, then Approve, Dry Run or Reject on the card._',
    plan.errors.length ? `_${plan.errors.length} read(s) could not be completed; affected items are marked accordingly._` : ''
  ].filter(Boolean).join('\n');
  return { text, toolResults: [{ type: 'config_migration_plan', toolName: 'configMigration', agentName: CFG_AGENTS.ORCH, data: { planId: plan.id, plan } }] };
}

const newItem = (o: { objectId: string; objectName: string; agent: string; key: string; group: string }): PlanItem => ({
  id: '', ...o, agent: CFG_AGENTS[o.agent] || o.agent, category: 'Requires functional consultant or business validation', status: 'Pending approval', automatable: false,
  mechanism: 'Manual', dependsOn: [], rows: [], reason: '', manualSteps: [], log: []
});

async function planWe20(c: Ctx, scope: Scope) {
  const p = c.plan;
  say(c, 'IDOC', `Reading WE20 partner profiles from ECC (EDPP1 header, EDP13 outbound, EDP21 inbound)${scope.partner ? ` for partner ${scope.partner.parnum}` : ''}...`);
  const tables = ['EDPP1', 'EDP13', 'EDP21'];
  const fields: Record<string, string[]> = {};
  for (const t of tables) {
    const [e, s4] = [await eccFields(c, t), await s4Fields(c, t)];
    fields[t] = [...e].filter(f => f !== 'MANDT' && (s4.size ? s4.has(f) : true));
  }
  const pf = (t: string, f: string) => (scope.partner ? `${f} = ${quote(scope.partner.parnum)}` : '');
  const headers = await eccRead(c, 'Partner profiles (EDPP1)', () => readAll('EDPP1', fields.EDPP1, pf('EDPP1', 'PARNUM'), 200000).rows) || [];
  if (scope.partner && !headers.length) {
    // Numeric partner numbers are stored with leading zeros.
    const padded = /^\d+$/.test(scope.partner.parnum) ? scope.partner.parnum.padStart(10, '0') : '';
    if (padded) { scope.partner.parnum = padded; headers.push(...(await eccRead(c, 'Partner profiles (EDPP1, padded number)', () => readAll('EDPP1', fields.EDPP1, `PARNUM = ${quote(padded)}`, 100).rows) || [])); }
  }
  if (scope.partner && !headers.length) { p.objects.push({ id: 'WE20', name: 'WE20 partner profiles', agent: CFG_AGENTS.IDOC, eccCount: 0, s4Count: null, note: `Partner ${scope.partner.parnum} does not exist in ECC EDPP1.` }); return; }
  const out = await eccRead(c, 'Outbound parameters (EDP13)', () => readAll('EDP13', fields.EDP13, pf('EDP13', 'RCVPRN') ? `RCVPRN = ${quote(scope.partner!.parnum)}` : '', 500000).rows) || [];
  const inn = await eccRead(c, 'Inbound parameters (EDP21)', () => readAll('EDP21', fields.EDP21, pf('EDP21', 'SNDPRN') ? `SNDPRN = ${quote(scope.partner!.parnum)}` : '', 500000).rows) || [];

  say(c, 'MIG', 'Reading the S/4HANA target partner profiles, message types, basic types, extensions, inbound process codes, users and business partners...');
  const s4Head = new Map(((await s4Sql(c, 'Partner profiles (EDPP1)', `SELECT ${fields.EDPP1.join(', ')} FROM edpp1`)) || []).map(r => [`${r.PARNUM}|${r.PARTYP}`, r]));
  const s4Out = new Map(((await s4Sql(c, 'Outbound parameters (EDP13)', `SELECT ${fields.EDP13.join(', ')} FROM edp13`)) || []).map(r => [`${r.RCVPRN}|${r.RCVPRT}|${r.RCVPFC}|${r.MESTYP}|${r.MESCOD}|${r.MESFCT}|${r.TEST}`, r]));
  const s4In = new Map(((await s4Sql(c, 'Inbound parameters (EDP21)', `SELECT ${fields.EDP21.join(', ')} FROM edp21`)) || []).map(r => [`${r.SNDPRN}|${r.SNDPRT}|${r.SNDPFC}|${r.MESTYP}|${r.MESCOD}|${r.MESFCT}|${r.TEST}`, r]));
  const set = async (label: string, sql: string, col: string) => {
    // ADT data preview raises an exception for empty results, so check the count first.
    const cnt = await s4Sql(c, `${label} count`, sql.replace(/^SELECT \S+ FROM/i, 'SELECT COUNT(*) AS n FROM'), 1);
    if (!cnt) return null;
    if (Number(cnt[0]?.N || 0) === 0) return new Set<string>();
    const r = await s4Sql(c, label, sql);
    return r ? new Set(r.map(x => x[col])) : null;
  };
  const inList = (v: string[]) => [...new Set(v.filter(Boolean))].map(x => `'${x.replace(/'/g, "''")}'`).join(', ') || "''";
  const msgTypes = await set('Message types (EDMSG)', `SELECT msgtyp FROM edmsg WHERE msgtyp IN ( ${inList([...out, ...inn].map(r => r.MESTYP))} )`, 'MSGTYP');
  const basTypes = await set('Basic types (EDBAS)', `SELECT idoctyp FROM edbas WHERE idoctyp IN ( ${inList(out.map(r => r.IDOCTYP))} )`, 'IDOCTYP');
  const extTypes = await set('Extensions (EDCIM)', `SELECT cimtyp FROM edcim WHERE cimtyp IN ( ${inList(out.map(r => r.CIMTYP))} )`, 'CIMTYP');
  const evCodes = await set('Inbound process codes (TEDE2)', `SELECT evcode FROM tede2 WHERE evcode IN ( ${inList(inn.map(r => r.EVCODE))} )`, 'EVCODE');
  const allAgents = [...headers, ...out, ...inn].filter(r => r.USRKEY);
  const users = await set('Users (USR02)', `SELECT bname FROM usr02 WHERE bname IN ( ${inList(allAgents.filter(h => h.USRTYP === 'US').map(h => h.USRKEY))} )`, 'BNAME');
  const orgObjs = await set('Organizational objects (HRP1000)', `SELECT objid FROM hrp1000 WHERE objid IN ( ${inList(allAgents.filter(h => h.USRTYP !== 'US' && /^\d{1,8}$/.test(h.USRKEY)).map(h => h.USRKEY.padStart(8, '0')))} )`, 'OBJID');
  const agentKnown = (r: Row) => !r.USRKEY || (r.USRTYP === 'US' ? !!users?.has(r.USRKEY) : !!orgObjs?.has(r.USRKEY.padStart(8, '0')));
  const kus = await set('Customers (KNA1)', `SELECT kunnr FROM kna1 WHERE kunnr IN ( ${inList(headers.filter(h => h.PARTYP === 'KU').map(h => h.PARNUM))} )`, 'KUNNR');
  const lis = await set('Suppliers (LFA1)', `SELECT lifnr FROM lfa1 WHERE lifnr IN ( ${inList(headers.filter(h => h.PARTYP === 'LI').map(h => h.PARNUM))} )`, 'LIFNR');
  if (users) c.plan.targetOptions.users = [...users];
  p.objects.push({ id: 'WE20', name: 'WE20 partner profiles', agent: CFG_AGENTS.IDOC, eccCount: headers.length, s4Count: s4Head.size, note: `${out.length} outbound and ${inn.length} inbound parameter rows in ECC.` });

  const pub = p.deployment === 'Public Cloud';
  const outBy = new Map<string, Row[]>(), inBy = new Map<string, Row[]>();
  for (const r of out) outBy.set(`${r.RCVPRN}|${r.RCVPRT}`, [...(outBy.get(`${r.RCVPRN}|${r.RCVPRT}`) || []), r]);
  for (const r of inn) inBy.set(`${r.SNDPRN}|${r.SNDPRT}`, [...(inBy.get(`${r.SNDPRN}|${r.SNDPRT}`) || []), r]);
  for (const h of headers) {
    if (scope.partner?.partyp && h.PARTYP !== scope.partner.partyp) continue;
    const key = `${h.PARNUM}|${h.PARTYP}`;
    const group = `WE20:${key}`;
    // Partner header
    const hi = newItem({ objectId: 'WE20', objectName: 'Partner profile header', agent: 'IDOC', key: `${h.PARNUM} / ${h.PARTYP}`, group });
    const exist = s4Head.get(key);
    const rows: CompareRow[] = fields.EDPP1.map(f => ({ field: f, ecc: h[f] || '', s4: exist ? exist[f] || '' : '', proposed: h[f] || '', action: exist ? ((exist[f] || '') === (h[f] || '') ? 'Already configured' : 'Conflict \u2014 not overwritten') : 'Create' }));
    const agentRow = rows.find(r => r.field === 'USRKEY');
    let blockers: string[] = [];
    if (h.PARTYP === 'LS') { const r = rows.find(x => x.field === 'PARNUM')!; r.mappable = 'logsys'; r.action = exist ? r.action : 'Map logical system to target'; }
    if (h.PARTYP === 'KU' && kus && !kus.has(h.PARNUM)) blockers.push(`Customer ${h.PARNUM} does not exist in the S/4HANA target (KNA1); migrate the business partner first.`);
    if (h.PARTYP === 'LI' && lis && !lis.has(h.PARNUM)) blockers.push(`Supplier ${h.PARNUM} does not exist in the S/4HANA target (LFA1); migrate the business partner first.`);
    if (agentRow && h.USRKEY) { agentRow.mappable = 'agent'; if (!agentKnown(h)) agentRow.action = exist ? agentRow.action : `Map agent (${h.USRTYP}) to target`; }
    hi.rows = rows;
    if (pub) { hi.category = 'Unsupported in the selected deployment model'; hi.status = 'Not applicable in S/4HANA'; hi.reason = 'Public Cloud does not offer WE20; IDoc partners are replaced by communication arrangements with released interfaces.'; p.items.push(hi); continue; }
    hi.mechanism = 'SOAP-RFC EDI_AGREE_PARTNER_INSERT (SAP WE20 function, RFC-enabled)';
    hi.automatable = true;
    hi.payload = [{ fm: 'EDI_AGREE_PARTNER_INSERT', param: 'REC_EDPP1', struct: Object.fromEntries(fields.EDPP1.map(f => [f, h[f] || ''])), readFm: 'EDI_AGREE_PARTNER_READ', readParam: 'REC_EDKP1', readKey: { PARNUM: h.PARNUM, PARTYP: h.PARTYP }, deleteFm: 'EDI_AGREE_PARTNER_DELETE' }];
    if (exist) {
      const diff = rows.filter(r => r.ecc !== r.s4 && !['USRKEY'].includes(r.field));
      hi.status = 'Already configured'; hi.category = diff.length ? 'Requires functional consultant or business validation' : 'Directly compatible with S/4HANA';
      hi.reason = diff.length ? `Exists in the target with different values (${diff.map(d => d.field).join(', ')}); existing target configuration is never overwritten.` : 'Partner profile header already exists in the target with the same values.';
    } else if (blockers.length) { hi.status = 'Skipped due to dependency'; hi.automatable = false; hi.category = 'Requires functional consultant or business validation'; hi.reason = blockers.join(' '); }
    else {
      const needs = rows.filter(r => r.mappable && r.action.startsWith('Map'));
      hi.category = needs.length || h.PARTYP === 'LS' ? 'Requires configuration value transformation' : 'Directly compatible with S/4HANA';
      hi.status = needs.length ? 'Needs mapping' : 'Pending approval';
      hi.reason = needs.length ? `Environment-specific values must be mapped to the target before execution: ${needs.map(n => n.field).join(', ')}.` : 'Partner does not exist in the target; it will be created with the ECC values after approval.';
      if (h.PARTYP === 'LS') { p.mappings.logsys[h.PARNUM] = p.mappings.logsys[h.PARNUM] ?? ''; hi.reason = `Logical-system partner: ECC name ${h.PARNUM} is environment-specific and must be mapped to the target logical system before execution.`; hi.status = 'Needs mapping'; }
      if (agentRow?.mappable && !agentKnown(h)) p.mappings.agents[h.USRKEY] = p.mappings.agents[h.USRKEY] ?? '';
    }
    p.items.push(hi);
    // Message type lines (outbound / inbound) depend on the header.
    const lines: [Row, 'out' | 'in'][] = [...(outBy.get(key) || []).map(r => [r, 'out'] as [Row, 'out']), ...(inBy.get(key) || []).map(r => [r, 'in'] as [Row, 'in'])];
    for (const [r, dir] of lines) {
      const f = dir === 'out' ? fields.EDP13 : fields.EDP21;
      const pre = dir === 'out' ? 'RCV' : 'SND';
      const lkey = `${r[`${pre}PRN`]}|${r[`${pre}PRT`]}|${r[`${pre}PFC`]}|${r.MESTYP}|${r.MESCOD}|${r.MESFCT}|${r.TEST}`;
      const ex = (dir === 'out' ? s4Out : s4In).get(lkey);
      const li = newItem({ objectId: 'WE20', objectName: dir === 'out' ? 'Outbound parameters' : 'Inbound parameters', agent: 'IDOC', key: `${h.PARNUM} / ${h.PARTYP}${r[`${pre}PFC`] ? ` / ${r[`${pre}PFC`]}` : ''} \u2022 ${r.MESTYP}${r.MESCOD ? `/${r.MESCOD}` : ''}${r.MESFCT ? `/${r.MESFCT}` : ''}${r.TEST ? ' (test)' : ''}`, group: `${group}:lines` });
      li.dependsOn = [group];
      li.rows = f.map(x => ({ field: x, ecc: r[x] || '', s4: ex ? ex[x] || '' : '', proposed: r[x] || '', action: ex ? ((ex[x] || '') === (r[x] || '') ? 'Already configured' : 'Conflict \u2014 not overwritten') : 'Create' }));
      const issues: string[] = [], ext: string[] = [];
      if (msgTypes && !msgTypes.has(r.MESTYP)) issues.push(`Message type ${r.MESTYP} does not exist in the S/4HANA target (EDMSG).`);
      if (dir === 'out' && r.IDOCTYP && basTypes && !basTypes.has(r.IDOCTYP)) issues.push(`Basic type ${r.IDOCTYP} does not exist in the target (EDBAS).`);
      if (dir === 'out' && r.CIMTYP && extTypes && !extTypes.has(r.CIMTYP)) ext.push(`IDoc extension ${r.CIMTYP} does not exist in the target (EDCIM); it must be re-created or redesigned (WE30/WE31/WE82) before this line.`);
      if (dir === 'in' && r.EVCODE && evCodes && !evCodes.has(r.EVCODE)) issues.push(`Inbound process code ${r.EVCODE} does not exist in the target (TEDE2).`);
      if (dir === 'out') { const pr = li.rows.find(x => x.field === 'RCVPOR'); if (pr) { pr.mappable = 'port'; pr.action = ex ? pr.action : 'Map port to target'; p.mappings.ports[r.RCVPOR] = p.mappings.ports[r.RCVPOR] ?? ''; } }
      const lineAgent = li.rows.find(x => x.field === 'USRKEY');
      const agentMissing = !!lineAgent && !!r.USRKEY && !agentKnown(r);
      if (lineAgent && r.USRKEY) { lineAgent.mappable = 'agent'; if (agentMissing && !ex) { lineAgent.action = `Map agent (${r.USRTYP}) to target`; p.mappings.agents[r.USRKEY] = p.mappings.agents[r.USRKEY] ?? ''; } }
      li.mechanism = `SOAP-RFC ${dir === 'out' ? 'EDI_AGREE_OUT_MESSTYPE_INSERT' : 'EDI_AGREE_IN_MESSTYPE_INSERT'} (SAP WE20 function, RFC-enabled)`;
      li.automatable = !pub;
      li.payload = [{ fm: dir === 'out' ? 'EDI_AGREE_OUT_MESSTYPE_INSERT' : 'EDI_AGREE_IN_MESSTYPE_INSERT', param: dir === 'out' ? 'REC_EDP13' : 'REC_EDP21', struct: Object.fromEntries(f.map(x => [x, r[x] || ''])), readFm: dir === 'out' ? 'EDI_AGREE_OUT_MESSTYPE_READ' : 'EDI_AGREE_IN_MESSTYPE_READ', readParam: dir === 'out' ? 'REC_EDK13' : 'REC_EDK21', readKey: { [`${pre}PRN`]: r[`${pre}PRN`], [`${pre}PRT`]: r[`${pre}PRT`], [`${pre}PFC`]: r[`${pre}PFC`] || '', MESTYP: r.MESTYP, MESCOD: r.MESCOD || '', MESFCT: r.MESFCT || '', TEST: r.TEST || '' }, deleteFm: dir === 'out' ? 'EDI_AGREE_OUT_MESSTYPE_DELETE' : 'EDI_AGREE_IN_MESSTYPE_DELETE' }];
      if (pub) { li.status = 'Not applicable in S/4HANA'; li.category = 'Unsupported in the selected deployment model'; li.reason = 'Public Cloud: use communication arrangements and released APIs.'; }
      else if (ex) { const diff = li.rows.filter(x => x.ecc !== x.s4 && x.field !== 'RCVPOR'); li.status = 'Already configured'; li.category = diff.length ? 'Requires functional consultant or business validation' : 'Directly compatible with S/4HANA'; li.reason = diff.length ? `Exists in the target with different values (${diff.map(d => d.field).join(', ')}); not overwritten.` : 'Already configured in the target.'; }
      else if (ext.length) { li.status = 'Skipped due to dependency'; li.category = 'Requires approved extensibility or SAP BTP integration'; li.reason = ext.join(' '); li.automatable = false; li.manualSteps = [`Create or redesign IDoc extension ${r.CIMTYP} in the target (WE31 segments, WE30 extension, WE82 assignment) or move the interface to a released API, then re-run this plan.`]; }
      else if (issues.length) { li.status = 'Skipped due to dependency'; li.category = 'Requires functional consultant or business validation'; li.reason = `${issues.join(' ')} Evaluate a supported IDoc or a released S/4HANA API.`; li.automatable = false; }
      else if (hi.status === 'Skipped due to dependency') { li.status = 'Skipped due to dependency'; li.automatable = false; li.category = hi.category; li.reason = `Partner header cannot be created: ${hi.reason}`; }
      else { const needMap = dir === 'out' || agentMissing; li.status = needMap ? 'Needs mapping' : 'Pending approval'; li.category = needMap ? 'Requires configuration value transformation' : 'Directly compatible with S/4HANA'; li.reason = [dir === 'out' ? `Receiver port ${r.RCVPOR} is environment-specific and must be mapped to a target port.` : '', agentMissing ? `Agent ${r.USRTYP} ${r.USRKEY} does not exist in the target and must be mapped.` : '', !needMap ? 'Inbound parameters do not exist in the target; they will be created after approval.' : ''].filter(Boolean).join(' '); }
      p.items.push(li);
    }
  }
}

async function planObject(c: Ctx, o: CfgObject, scope: Scope) {
  const p = c.plan;
  say(c, o.agent as string, `Reading ${o.name} from ECC (${o.table}) and comparing with the S/4HANA target...`);
  const [ef, sf] = [await eccFields(c, o.table), await s4Fields(c, o.table)];
  const eccExists = ef.size > 0, s4Exists = sf.size > 0;
  const cols = [...o.keys, ...o.fields].filter(f => ef.has(f) && (!s4Exists || sf.has(f)));
  const keyFilter = scope.key && o.keys.length === 1 ? `${o.keys[0]} = ${quote(scope.key)}` : '';
  const where = [o.where, keyFilter].filter(Boolean).join(' AND ');
  let truncated = false;
  const eccRows = eccExists ? (await eccRead(c, `${o.name} (${o.table})`, () => { const r = readAll(o.table, cols, where, 3_000_000); truncated = r.truncated; return r.rows; })) : undefined;
  if (!eccRows) { p.objects.push({ id: o.id, name: o.name, agent: CFG_AGENTS[o.agent], eccCount: null, s4Count: null, note: eccExists ? 'ECC read failed (see errors).' : `${o.table} does not exist in ECC.` }); return; }
  if (truncated) p.errors.push({ step: `ECC ${o.table}`, error: `More than 3,000,000 rows; comparison is incomplete for ${o.name}.` });
  // NUMC values come back with or without leading zeros depending on the channel.
  const nv = (v: string) => (v || '').trim().replace(/^0+(?=\d)/, '');
  const k = (r: Row) => o.keys.map(x => nv(r[x])).join(' / ');
  let s4Rows: Row[] | undefined;
  if (s4Exists) s4Rows = await s4Sql(c, `${o.name} (${o.table})`, `SELECT ${cols.join(', ')} FROM ${o.table.toLowerCase()}${o.where ? ` WHERE ${o.where.replace(/\bIN \( /g, 'IN (').replace(/ , /g, ', ').replace(/ \)/g, ')')}` : ''}`, 3_000_000);
  const s4Map = new Map((s4Rows || []).map(r => [k(r), r]));
  p.objects.push({ id: o.id, name: o.name, agent: CFG_AGENTS[o.agent], eccCount: eccRows.length, s4Count: s4Rows ? s4Rows.length : null, note: [truncated ? 'ECC read truncated.' : '', s4Exists ? (s4Rows ? '' : 'Target read failed.') : `${o.table} does not exist in the S/4HANA target.`].filter(Boolean).join(' ') });
  const pub = p.deployment === 'Public Cloud';
  if (o.groupBy) { planGrouped(c, o, cols, eccRows, s4Rows, s4Exists, scope, nv); return; }
  for (const r of eccRows) {
    const ex = s4Map.get(k(r));
    if (scope.mode === 'missing' && ex) continue;
    const it = newItem({ objectId: o.id, objectName: o.name, agent: o.agent, key: k(r), group: `${o.id}:${k(r)}` });
    it.rows = cols.map(f => ({ field: f, ecc: r[f] || '', s4: ex ? ex[f] || '' : '', proposed: o.envSpecific ? '' : r[f] || '', action: !ex ? (o.envSpecific ? 'Map to target environment' : 'Create') : nv(ex[f]) === nv(r[f]) ? 'Already configured' : 'Conflict \u2014 not overwritten' }));
    const diff = ex ? it.rows.filter(x => nv(x.ecc) !== nv(x.s4)) : [];
    const steps = [`Transaction ${o.tcode}${o.tcode === 'SPRO' ? '' : ' (or SPRO)'}: ${o.spro}.`, ...(o.never ? [o.never] : [])];
    if (!s4Exists) { it.status = 'Not applicable in S/4HANA'; it.category = o.replacedBy ? 'Replaced by S/4HANA standard functionality' : 'Obsolete or no longer required'; it.reason = `${o.table} does not exist in the S/4HANA target. ${o.replacedBy || ''}`.trim(); }
    else if (!s4Rows) { it.status = 'Manual configuration required'; it.category = 'Requires functional consultant or business validation'; it.reason = 'The target could not be read; comparison not verified.'; it.manualSteps = steps; }
    else if (ex && !diff.length) { it.status = 'Already configured'; it.category = 'Directly compatible with S/4HANA'; it.reason = 'Exists in the target with the same compared values.'; }
    else if (ex) { it.status = 'Manual configuration required'; it.category = 'Requires functional consultant or business validation'; it.reason = `Exists in the target with different values (${diff.map(d => d.field).join(', ')}); the existing target configuration is not overwritten \u2014 a consultant must decide.`; it.manualSteps = steps; }
    else if (pub) { it.status = 'Manual configuration required'; it.category = 'Unsupported in the selected deployment model'; it.reason = o.publicCloud || 'Public Cloud: configure through SAP Central Business Configuration; direct customizing is not supported.'; it.manualSteps = ['SAP Central Business Configuration: activate the matching scope item and configure the equivalent activity.']; }
    else {
      it.status = 'Manual configuration required';
      it.category = o.never ? 'Requires functional consultant or business validation' : o.envSpecific ? 'Requires configuration value transformation' : o.replacedBy ? 'Replaced by S/4HANA standard functionality' : o.s4Specific ? 'Requires new S/4HANA-specific configuration' : 'Directly compatible with S/4HANA';
      it.reason = `Missing in the target. No supported remote write interface exists for ${o.table} on this landscape, so it is configured manually (customizing transport) \u2014 never by direct table update.${o.replacedBy ? ` ${o.replacedBy}` : ''}${o.s4Specific ? ' S/4HANA-specific settings (Universal Journal ledgers, Business Partner/CVI, Material Ledger) must be configured as well.' : ''}`;
      it.manualSteps = [...steps, ...(o.envSpecific ? ['Use target-environment values (hosts, systems, ports) \u2014 do not reuse the ECC values.'] : [`Create entry ${k(r)} with: ${it.rows.filter(x => !o.keys.includes(x.field) && x.ecc).map(x => `${x.field} = ${x.ecc}`).join(', ') || 'key only'}.`]), 'Record the change in a customizing transport request (Create customizing transport on the card) and validate in the target.'];
    }
    p.items.push(it);
  }
}

/** One plan item per group (e.g. per pricing procedure) listing every missing or conflicting entry of that group. */
function planGrouped(c: Ctx, o: CfgObject, cols: string[], eccRows: Row[], s4Rows: Row[] | undefined, s4Exists: boolean, scope: Scope, nv: (v: string) => string) {
  const p = c.plan;
  const gk = (r: Row) => o.groupBy!.map(x => nv(r[x])).join(' / ');
  const sub = o.keys.filter(x => !o.groupBy!.includes(x));
  const ek = (r: Row) => sub.map(x => nv(r[x])).join(' / ');
  const vals = (r: Row | undefined) => (r ? o.fields.filter(f => cols.includes(f)).map(f => `${f}=${r[f] || ''}`).join(', ') : '');
  const s4By = new Map<string, Map<string, Row>>();
  for (const r of s4Rows || []) { const g = gk(r); if (!s4By.has(g)) s4By.set(g, new Map()); s4By.get(g)!.set(ek(r), r); }
  const eccBy = new Map<string, Row[]>();
  for (const r of eccRows) eccBy.set(gk(r), [...(eccBy.get(gk(r)) || []), r]);
  const pub = p.deployment === 'Public Cloud';
  for (const [g, rows] of eccBy) {
    const target = s4By.get(g);
    const missing = rows.filter(r => !target?.has(ek(r)));
    const conflicts = rows.filter(r => { const t = target?.get(ek(r)); return t && o.fields.filter(f => cols.includes(f)).some(f => nv(t[f]) !== nv(r[f])); });
    if (scope.mode === 'missing' && !missing.length) continue;
    const it = newItem({ objectId: o.id, objectName: o.name, agent: o.agent, key: g, group: `${o.id}:${g}` });
    it.rows = [...missing.map(r => ({ field: ek(r) || '(entry)', ecc: vals(r), s4: '', proposed: vals(r), action: 'Create' })),
      ...conflicts.map(r => ({ field: ek(r) || '(entry)', ecc: vals(r), s4: vals(target!.get(ek(r))), proposed: vals(r), action: 'Conflict \u2014 not overwritten' }))];
    const same = rows.length - missing.length - conflicts.length;
    const steps = [`Transaction ${o.tcode}: ${o.spro} \u2014 ${o.groupBy!.join('/')} ${g}.`];
    if (!s4Exists) { it.status = 'Not applicable in S/4HANA'; it.category = o.replacedBy ? 'Replaced by S/4HANA standard functionality' : 'Obsolete or no longer required'; it.reason = `${o.table} does not exist in the target.`; }
    else if (!s4Rows) { it.status = 'Manual configuration required'; it.category = 'Requires functional consultant or business validation'; it.reason = 'The target could not be read; comparison not verified.'; it.manualSteps = steps; }
    else if (!missing.length && !conflicts.length) { it.status = 'Already configured'; it.category = 'Directly compatible with S/4HANA'; it.reason = `All ${rows.length} entries exist in the target with the same compared values.`; }
    else if (pub) { it.status = 'Manual configuration required'; it.category = 'Unsupported in the selected deployment model'; it.reason = o.publicCloud || 'Public Cloud: configure through SAP Central Business Configuration.'; it.manualSteps = ['SAP Central Business Configuration: configure the equivalent activity.']; }
    else {
      it.status = 'Manual configuration required';
      it.category = conflicts.length ? 'Requires functional consultant or business validation' : o.replacedBy ? 'Replaced by S/4HANA standard functionality' : 'Directly compatible with S/4HANA';
      it.reason = `${missing.length} entr${missing.length === 1 ? 'y' : 'ies'} missing${conflicts.length ? `, ${conflicts.length} with different values (not overwritten)` : ''}, ${same} identical${target ? '' : ' (group does not exist in the target)'}. No supported remote write interface exists for ${o.table}; configure manually in a customizing transport.${o.replacedBy ? ` ${o.replacedBy}` : ''}`;
      it.manualSteps = [...steps, ...missing.map(r => `Create ${sub.map(x => `${x} ${r[x]}`).join(', ')}: ${vals(r)}`), ...(conflicts.length ? [`Decide on ${conflicts.length} conflicting entr${conflicts.length === 1 ? 'y' : 'ies'} with the process owner; the target values were left unchanged.`] : [])];
    }
    p.items.push(it);
  }
}

// ---------- approval & execution ----------
// Plan-time blockers are non-automatable, so a runtime "Skipped due to dependency" can be retried once its prerequisite is fixed.
const EXECUTABLE: CfgStatus[] = ['Pending approval', 'Needs mapping', 'Dry run passed', 'Dry run failed', 'Approved', 'Failed', 'Stopped', 'Partially configured', 'Skipped due to dependency'];
export async function updateConfigPlan(id: string, changes: { mappings?: Plan['mappings']; reject?: string[]; overrides?: Record<string, Record<string, string>> }, role: string) {
  const p = getConfigPlan(id);
  if (!p) throw new Error('Plan not found.');
  if (p.status === 'Running') throw new Error('The plan is running; stop it before changing it.');
  const agentVals = Object.values(changes.mappings?.agents || {}).map(v => String(v || '').trim().toUpperCase()).filter(Boolean);
  if (agentVals.length) {
    const run = async (table: string, col: string, vals: string[]) => {
      if (!vals.length) return [] as string[];
      const l = vals.map(v => `'${v.replace(/'/g, "''")}'`).join(', ');
      const n: any = await runWithSapSystem(p.s4.id, () => executeReadOnlySelect(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} IN ( ${l} )`, 1));
      if ('error' in n) throw new Error(`Agent validation failed: ${n.error}`);
      if (Number(n.rows?.[0]?.N || 0) === 0) return [] as string[];
      const r: any = await runWithSapSystem(p.s4.id, () => executeReadOnlySelect(`SELECT ${col} FROM ${table} WHERE ${col} IN ( ${l} )`, 500));
      if ('error' in r) throw new Error(`Agent validation failed: ${r.error}`);
      return (r.rows || []).map((x: any) => String(Object.values(x)[0]).trim());
    };
    const known = new Set([...await run('usr02', 'bname', agentVals), ...(await run('hrp1000', 'objid', agentVals.filter(v => /^\d{1,8}$/.test(v)).map(v => v.padStart(8, '0')))).map(v => v.replace(/^0+/, ''))]);
    const bad = agentVals.filter(v => !known.has(v) && !known.has(v.replace(/^0+/, '')));
    if (bad.length) throw new Error(`Agent(s) not found in the target (USR02/HRP1000): ${bad.join(', ')}.`);
    p.targetOptions.users = [...new Set([...p.targetOptions.users, ...agentVals])];
  }
  for (const t of ['ports', 'logsys', 'agents'] as const) for (const [k, v] of Object.entries(changes.mappings?.[t] || {})) {
    if (!(k in p.mappings[t])) continue;
    const val = String(v || '').trim().toUpperCase();
    if (val && t === 'ports' && !p.targetOptions.ports.includes(val)) throw new Error(`Port ${val} does not exist in the target.`);
    if (val && t === 'logsys' && !p.targetOptions.logsys.includes(val)) throw new Error(`Logical system ${val} does not exist in the target (TBDLS).`);
    p.mappings[t][k] = val;
  }
  for (const [itemId, ov] of Object.entries(changes.overrides || {})) {
    const it = p.items.find(i => i.id === itemId);
    if (!it?.payload) continue;
    for (const [f, v] of Object.entries(ov)) { const row = it.rows.find(r => r.field === f); if (row && !['PARNUM', 'PARTYP', 'RCVPRN', 'RCVPRT', 'SNDPRN', 'SNDPRT', 'MESTYP'].includes(f)) { row.proposed = String(v); row.action = 'Modified by user'; } }
  }
  for (const itemId of changes.reject || []) { const it = p.items.find(i => i.id === itemId); if (it && EXECUTABLE.includes(it.status)) { it.status = 'Rejected'; it.log.push({ at: new Date().toISOString(), msg: `Rejected by ${role}.` }); } }
  applyMappings(p);
  save(p);
  audit({ event: 'plan_updated', plan: id, role, mappings: changes.mappings, rejected: changes.reject?.length || 0, overrides: Object.keys(changes.overrides || {}).length });
  return p;
}
function applyMappings(p: Plan) {
  for (const it of p.items) {
    if (!it.payload || !['Needs mapping', 'Pending approval', 'Skipped due to dependency', 'Dry run failed'].includes(it.status) || !it.automatable) continue;
    let missing = 0;
    for (const r of it.rows) {
      if (r.mappable === 'port') { const m = p.mappings.ports[r.ecc]; r.proposed = m || ''; if (!m) missing++; else r.action = m === r.ecc ? 'Retain (approved mapping)' : 'Map to target'; }
      if (r.mappable === 'agent' && r.action.startsWith('Map')) {
        const m = p.mappings.agents[r.ecc]; r.proposed = m || ''; if (!m) missing++;
        const typ = it.rows.find(x => x.field === 'USRTYP');
        if (typ && m) { typ.proposed = /^\d+$/.test(m) ? typ.ecc : 'US'; typ.action = typ.proposed === typ.ecc ? typ.action : 'Derived from agent mapping'; }
      }      if (r.mappable === 'logsys' && r.action.startsWith('Map')) { const m = p.mappings.logsys[r.ecc]; r.proposed = m || ''; if (!m) missing++; }
    }
    it.status = missing ? 'Needs mapping' : 'Pending approval';
  }
  // Lines inherit the mapped logical-system partner number of their header.
  for (const it of p.items.filter(i => i.objectName !== 'Partner profile header' && i.payload)) {
    const pr = it.rows.find(r => r.field === 'RCVPRN' || r.field === 'SNDPRN');
    const pt = it.rows.find(r => r.field === 'RCVPRT' || r.field === 'SNDPRT');
    if (pr && pt?.ecc === 'LS') { pr.mappable = 'logsys'; const m = p.mappings.logsys[pr.ecc]; pr.proposed = m || ''; if (!m && it.status === 'Pending approval') it.status = 'Needs mapping'; }
  }
}

export async function executeConfigPlan(id: string, opts: { itemIds?: string[]; dryRun: boolean; role: string }): Promise<Plan> {
  const p = getConfigPlan(id);
  if (!p) throw new Error('Plan not found.');
  if (p.status === 'Running') throw new Error('The plan is already running.');
  if (!opts.role) throw new Error('An authenticated role is required to approve execution.');
  if (!opts.dryRun && !p.writeGate.allowed) throw new Error(`Execution is not permitted: ${p.writeGate.reason}`);
  const sys = getSapSystem(p.s4.id);
  if (!sys) throw new Error('The S/4HANA target system is not configured.');
  const selected = p.items.filter(i => i.automatable && EXECUTABLE.includes(i.status) && (!opts.itemIds?.length || opts.itemIds.includes(i.id)));
  if (!selected.length) throw new Error('No executable items in the selection (manual, already configured, rejected or blocked items are never executed).');
  p.status = 'Running';
  p.approvals.push({ at: new Date().toISOString(), role: opts.role, items: selected.length, dryRun: opts.dryRun });
  for (const it of selected) { it.status = 'Approved'; it.log.push({ at: new Date().toISOString(), msg: `${opts.dryRun ? 'Dry run' : 'Execution'} approved by ${opts.role}.` }); }
  save(p);
  audit({ event: opts.dryRun ? 'dry_run_started' : 'execution_approved', plan: id, role: opts.role, items: selected.map(i => i.id) });
  cancel.delete(id);
  void runPlan(p, sys, selected, opts.dryRun).catch(e => { p.errors.push({ step: 'Execution engine', error: errText(e) }); p.status = 'Stopped'; save(p); });
  return p;
}
export function stopConfigPlan(id: string, role: string) {
  const p = getConfigPlan(id);
  if (!p) throw new Error('Plan not found.');
  cancel.add(id);
  audit({ event: 'stop_requested', plan: id, role });
  return p;
}

async function runPlan(p: Plan, sys: SapSystem, selected: PlanItem[], dryRun: boolean) {
  const log = (it: PlanItem, msg: string) => it.log.push({ at: new Date().toISOString(), msg });
  const done = new Set<string>();
  const byId = new Map(p.items.map(i => [i.id, i]));
  const okStatuses: CfgStatus[] = ['Successfully configured and verified', 'Configured but functional validation pending', 'Already configured', 'Dry run passed'];
  // Partner groups run in parallel (independent); items inside a group run in dependency order.
  const groups = new Map<string, PlanItem[]>();
  for (const it of selected) { const g = it.group.replace(/:lines$/, ''); groups.set(g, [...(groups.get(g) || []), it]); }
  const queue = [...groups.values()];
  const worker = async () => {
    while (queue.length) {
      const items = queue.shift()!;
      for (const it of items) {
        if (cancel.has(p.id)) { it.status = 'Stopped'; log(it, 'Stopped before execution (cancellation at transaction boundary).'); continue; }
        const failedDep = it.dependsOn.map(d => byId.get(d)!).find(d => d && !okStatuses.includes(d.status) && !(d.status === 'Approved' || d.status === 'Running') && d.status !== 'Pending approval');
        const pendingDep = it.dependsOn.map(d => byId.get(d)!).find(d => d && ['Pending approval', 'Needs mapping', 'Rejected'].includes(d.status) && !(d.status === 'Pending approval' && dryRun));
        if (failedDep || pendingDep) { const d = failedDep || pendingDep!; it.status = 'Skipped due to dependency'; log(it, `Prerequisite ${d.key} is "${d.status}".`); continue; }
        it.status = 'Running'; save(p);
        try { await executeItem(p, sys, it, dryRun, log); }
        catch (e) { it.status = 'Failed'; log(it, `Engine error: ${errText(e)}`); }
        done.add(it.id); save(p);
        audit({ event: dryRun ? 'dry_run_item' : 'item_executed', plan: p.id, item: it.id, key: it.key, status: it.status });
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  p.status = cancel.has(p.id) ? 'Stopped' : 'Completed';
  cancel.delete(p.id);
  save(p);
  audit({ event: dryRun ? 'dry_run_finished' : 'execution_finished', plan: p.id, statuses: Object.fromEntries(CFG_STATUSES.map(s => [s, selected.filter(i => i.status === s).length]).filter(([, n]) => n)) });
}

async function executeItem(p: Plan, sys: SapSystem, it: PlanItem, dryRun: boolean, log: (it: PlanItem, m: string) => void) {
  const step = it.payload![0];
  const struct: Record<string, string> = { ...step.struct };
  const readKey: Record<string, string> = { ...step.readKey };
  for (const r of it.rows) {
    if (r.mappable && !r.proposed) { it.status = dryRun ? 'Dry run failed' : 'Skipped due to dependency'; log(it, `No approved target mapping for ${r.field} (ECC ${r.ecc}).`); return; }
    if (!(r.field in struct) || r.proposed === r.ecc) continue;
    struct[r.field] = r.proposed;
    if (r.field in readKey) readKey[r.field] = r.proposed;
  }
  // Snapshot of the target before any change (idempotency and conflict detection).
  const before = await s4Rfc(sys, step.readFm, { [step.readParam]: readKey });
  it.snapshot = before.ok ? 'Existed before execution' : before.exception === 'ENTRY_NOT_EXIST' ? 'Did not exist before execution' : `Read failed: ${before.exception} ${before.text}`;
  if (before.ok) { it.status = 'Already configured'; log(it, 'Target already contains this entry; nothing was written (no overwrite).'); return; }
  if (before.exception !== 'ENTRY_NOT_EXIST') { it.status = 'Failed'; log(it, `Pre-check read failed: ${before.exception} ${before.text}`); return; }
  if (dryRun) { it.status = 'Dry run passed'; log(it, `Dry run: target entry does not exist; ${step.fm} would be called with ${Object.entries(struct).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(', ')}. Nothing was written.`); return; }
  log(it, `Calling ${step.fm} on ${sys.id} client ${sys.client}...`);
  const w = await s4Rfc(sys, step.fm, { [step.param]: struct });
  if (!w.ok) { it.status = 'Failed'; log(it, `SAP rejected the configuration: ${w.exception}${w.text ? ` \u2014 ${w.text}` : ''}`); return; }
  log(it, `${step.fm} returned without exception.`);
  await verifyItem(p, sys, it, step, readKey, struct, log);
}

async function verifyItem(p: Plan, sys: SapSystem, it: PlanItem, step: NonNullable<PlanItem['payload']>[number], readKey: Record<string, string>, struct: Record<string, string>, log: (it: PlanItem, m: string) => void) {
  it.verification = [];
  // Channel 1: SAP's WE20 read function.
  const rb = await s4Rfc(sys, step.readFm, { [step.readParam]: readKey });
  it.verification.push({ channel: `RFC ${step.readFm}`, result: rb.ok ? 'Entry found' : `${rb.exception} ${rb.text}`, ok: rb.ok });
  // Channel 2: independent database read through ADT SQL.
  const table = step.param.replace('REC_', '').toLowerCase();
  const where = Object.entries(readKey).filter(([k]) => k !== 'TEST' || readKey.TEST).map(([k, v]) => `${k.toLowerCase()} = '${String(v).replace(/'/g, "''")}'`).join(' AND ');
  const fieldsToCheck = Object.keys(struct).filter(f => struct[f] !== undefined);
  const r: any = await runWithSapSystem(sys.id, () => executeReadOnlySelect(`SELECT ${fieldsToCheck.join(', ')} FROM ${table} WHERE ${where}`, 5));
  const row = 'error' in r ? null : (r.rows || [])[0];
  const mism = row ? fieldsToCheck.filter(f => String(row[f] ?? '').trim() !== String(struct[f] ?? '').trim() && !(f === 'PARNUM' && /^\d+$/.test(struct[f]))) : fieldsToCheck;
  it.verification.push({ channel: `ADT SQL ${table.toUpperCase()}`, result: !row ? ('error' in r ? r.error : 'Row not found') : mism.length ? `Value differences: ${mism.join(', ')}` : 'All values match the approved configuration', ok: !!row && !mism.length });
  // Functional check: SAP's runtime partner determination used by IDoc processing.
  let functional: boolean | null = null;
  if (step.fm === 'EDI_AGREE_OUT_MESSTYPE_INSERT' || step.fm === 'EDI_AGREE_IN_MESSTYPE_INSERT') {
    const out = step.fm === 'EDI_AGREE_OUT_MESSTYPE_INSERT';
    const k = out ? { RCVPRN: readKey.RCVPRN, RCVPRT: readKey.RCVPRT, RCVPFC: readKey.RCVPFC, MESTYP: readKey.MESTYP, MESCOD: readKey.MESCOD, MESFCT: readKey.MESFCT, TEST: readKey.TEST }
      : { SNDPRN: readKey.SNDPRN, SNDPRT: readKey.SNDPRT, SNDPFC: readKey.SNDPFC, MESTYP: readKey.MESTYP, MESCOD: readKey.MESCOD, MESFCT: readKey.MESFCT, TEST: readKey.TEST };
    const f = await s4Rfc(sys, out ? 'EDI_PARTNER_READ_OUTGOING' : 'EDI_PARTNER_READ_INCOMING', { [out ? 'REC_EDK12' : 'REC_EDK21']: k });
    functional = f.ok;
    it.verification.push({ channel: `Runtime partner determination ${out ? 'EDI_PARTNER_READ_OUTGOING' : 'EDI_PARTNER_READ_INCOMING'}`, result: f.ok ? 'IDoc processing resolves this partner/message' : `${f.exception} ${f.text}`, ok: f.ok });
  }
  const stored = it.verification.slice(0, 2).every(v => v.ok);
  it.status = !it.verification[0].ok && !row ? 'Failed' : !stored ? 'Partially configured' : functional === false ? 'Configured but functional validation pending' : 'Successfully configured and verified';
  log(it, `Verification: ${it.verification.map(v => `${v.channel}: ${v.result}`).join(' | ')}`);
  if (it.status === 'Failed') log(it, 'The write call returned without exception but the entry is not readable in the target; reported as failed.');
}

// Customizing transport for manual configuration work, created through SAP's RFC-enabled CTS API.
export async function createCustomizingTransport(id: string, role: string, description: string): Promise<Plan> {
  const p = getConfigPlan(id);
  if (!p) throw new Error('Plan not found.');
  if (!p.writeGate.allowed) throw new Error(`Not permitted: ${p.writeGate.reason}`);
  const sys = getSapSystem(p.s4.id)!;
  const desc = (description || `SAPMINDS ${p.id} config migration`).slice(0, 60);
  const r = await s4Rfc(sys, 'CTS_API_CREATE_CHANGE_REQUEST', { DESCRIPTION: desc, CATEGORY: 'W', CLIENT: sys.client, OWNER: (sys.user || '').toUpperCase().slice(0, 12) });
  if (!r.ok) throw new Error(`SAP rejected the transport request: ${r.exception} ${r.text}`);
  const request = (r.xml.match(/<REQUEST>([^<]*)<\/REQUEST>/) || [])[1] || '';
  const retcode = (r.xml.match(/<RETCODE>([^<]*)<\/RETCODE>/) || [])[1] || '';
  const message = xmlDec((r.xml.match(/<MESSAGE>([^<]*)<\/MESSAGE>/) || [])[1] || '');
  if (!request) throw new Error(`SAP did not create a transport request (return code ${retcode}): ${message}`);
  const rb = await s4Rfc(sys, 'CTS_API_READ_CHANGE_REQUEST', { REQUEST: request });
  const status = rb.ok ? ((rb.xml.match(/<STATUS>([^<]*)<\/STATUS>/) || [])[1] || '') : '';
  p.transport = { request, status: rb.ok ? `Read back (status ${status || 'modifiable'})` : `Created; read-back failed: ${rb.exception}`, description: desc, at: new Date().toISOString() };
  save(p);
  audit({ event: 'transport_created', plan: id, role, request, readBack: rb.ok });
  return p;
}

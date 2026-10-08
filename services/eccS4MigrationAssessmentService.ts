// Server-only SAP ECC -> S/4HANA migration assessment built from a read-only discovery of the connected ECC
// (RFC_READ_TABLE / EM_GET_NUMBER_OF_ENTRIES over SOAP-RFC, /sap/public/info). The target data model is checked against
// the connected S/4HANA system (DD02L, ARS_W_API_STATE, EDMSG, DD03L, CVERS via ADT read-only SQL). Nothing is written.
// Every statement in the deliverable is tagged Verified (read live), Inferred (rule/AI derived from verified facts) or
// Requires Validation (could not be verified from either system).
import { activeEccSystem, activeSapSystem, listSapSystems } from './platform/sapSystems';
import { runWithSapSystem } from './platform/sapContext';
import { eccLiveSystemInfo, eccReadOnlyMonitorCall } from './eccLiveConnector';
import { executeReadOnlySelect } from './hanaDbIntelligenceService';
import { readAll, readIn, rowCounts, spras, domainTexts, fieldValueTexts, eccNow, addDays, fd, n0, fmt, pct, quote, errText, countBy, type Row, type Update } from './eccBasisLiveService';

export type MigLlm = (systemInstruction: string, prompt: string, json?: boolean) => Promise<string>;
type Basis = 'Verified' | 'Inferred' | 'Requires Validation';
type Risk = 'Critical' | 'High' | 'Medium' | 'Low';
type Col = [string, string];
type Table = { title: string; columns: Col[]; rows: Record<string, string | number>[]; note: string };
type Finding = { id: string; area: string; finding: string; evidence: string; s4Impact: string; recommendation: string; action: string; owner: string; dependency: string; complexity: 'High' | 'Medium' | 'Low'; priority: 'P1' | 'P2' | 'P3'; risk: Risk; basis: Basis };

const AGENT = 'SAP ECC \u2192 S/4HANA Migration Assessment Agent';

/** The sidebar "S/4 Migration Suite" request and equivalent free-text asks for an ECC -> S/4HANA assessment. */
export function isEccS4MigrationAssessmentRequest(query: string): boolean {
  const s = query.toLowerCase();
  if (/\b[ZY][A-Z0-9_]{3,}\b/.test(query)) return false; // a named custom object -> specification/ABAP flows
  const ecc = /\becc\b|\berp\b/.test(s);
  const s4 = /s\/?4\s*hana|\bs\/?4\b/.test(s);
  const mig = /migrat|conversion|transition|transformation|move to|upgrade/.test(s);
  const assess = /analy[sz]e|assess|readiness|get ready|fit[- ]to[- ]standard|roadmap|evaluate|prepare/.test(s);
  return ecc && s4 && mig && assess;
}

// ---------- context ----------
type Ctx = {
  upd: Update; errors: { step: string; error: string }[]; today: string; sys: string; sid: string; client: string;
  s4: { id: string; label: string } | null; reads: number; started: number;
};
const say = (c: Ctx, m: string) => c.upd(AGENT, m);
const tick = () => new Promise<void>(r => setImmediate(r));
// Each read is synchronous (SOAP-RFC); yielding around it lets progress updates stream to the client.
async function step<T>(c: Ctx, label: string, fn: () => T): Promise<T | undefined> {
  await tick();
  const t0 = Date.now();
  try {
    const r = fn();
    console.log(`[MIGRATION ASSESSMENT] ${label}: ${Date.now() - t0} ms`);
    return r;
  } catch (e) {
    console.log(`[MIGRATION ASSESSMENT] ${label} failed after ${Date.now() - t0} ms: ${errText(e).slice(0, 200)}`);
    c.errors.push({ step: label, error: errText(e).slice(0, 300) });
    return undefined;
  } finally { await tick(); }
}
/** One index-range read per name prefix (OR-combined LIKEs make the database scan the whole table). */
/** Appends without spreading (spreading 100k+ rows overflows the call stack). */
const append = <T>(to: T[], from: T[] | undefined) => { if (from) for (const x of from) to.push(x); return to; };
function readPrefixes(table: string, fields: string[], field: string, prefixes: string[], extra = '', cap = 3_000_000): Row[] {
  const out: Row[] = [];
  for (const p of prefixes) append(out, readAll(table, fields, `${field} LIKE ${quote(`${p}%`)}${extra ? ` AND ${extra}` : ''}`, cap).rows);
  return out;
}
/** Reads consecutive key ranges [b0,b1), [b1,b2) ... (index seeks; the DB uses a binary collation, so 'Z_' sorts after 'ZZ' and '[' bounds 'Z'). */
function readRanges(table: string, fields: string[], field: string, bounds: string[], extra = ''): Row[] {
  const out: Row[] = [];
  for (let i = 0; i < bounds.length - 1; i++) append(out, readAll(table, fields, `${field} >= ${quote(bounds[i])} AND ${field} < ${quote(bounds[i + 1])}${extra ? ` AND ${extra}` : ''}`, 3_000_000).rows);
  return out;
}
async function stepA<T>(c: Ctx, label: string, fn: () => Promise<T>): Promise<T | undefined> {
  try { return await fn(); } catch (e) { c.errors.push({ step: label, error: errText(e).slice(0, 300) }); return undefined; }
}
const trimRow = (x: Record<string, unknown>): Row => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, String(v ?? '').trim()]));
const isCustom = (n: string) => /^(Z|Y|SAPMZ|SAPMY|SAPLZ|SAPLY)/.test(n);

function s4RefSystem() {
  const a = activeSapSystem();
  if (a.type !== 'ECC' && a.url) return a;
  return listSapSystems().find(s => s.type !== 'ECC' && !!s.url);
}
async function s4q(c: Ctx, sql: string, max = 5000): Promise<Row[]> {
  if (!c.s4) throw new Error('No S/4HANA system is connected to serve as the target reference.');
  const r: any = await runWithSapSystem(c.s4.id, () => executeReadOnlySelect(sql, max));
  if ('error' in r) throw new Error(r.error);
  return (r.rows || []).map(trimRow);
}
const sqlIn = (names: string[]) => names.map(n => `'${n.replace(/'/g, "''")}'`).join(', ');
async function s4Chunks(c: Ctx, names: string[], build: (list: string) => string, size = 150): Promise<Row[]> {
  const chunks: string[][] = [];
  for (let i = 0; i < names.length; i += size) chunks.push(names.slice(i, i + size));
  const out: Row[] = [];
  for (let i = 0; i < chunks.length; i += 3) {
    const res = await Promise.all(chunks.slice(i, i + 3).map(ch => s4q(c, build(sqlIn(ch)), 5000)));
    for (const r of res) append(out, r);
  }
  return out;
}
/** Row counts (EM_GET_NUMBER_OF_ENTRIES); -1 means the table does not exist in ECC. */
function counts(tables: string[]): Map<string, number> {
  const m = new Map<string, number>();
  const uniq = [...new Set(tables)];
  for (let i = 0; i < uniq.length; i += 20) for (const [k, v] of rowCounts(uniq.slice(i, i + 20))) m.set(k, v);
  return m;
}
const cnt = (m: Map<string, number>, t: string) => Math.max(0, m.get(t) ?? 0);

// ---------- reference definitions (business areas and the tables that evidence them) ----------
const MODULES: { id: string; name: string; key: string; tables: string[]; recent?: { table: string; field: string; key: string } }[] = [
  { id: 'FI', name: 'Financial Accounting (FI)', key: 'BKPF', tables: ['BKPF', 'BSIS', 'BSAS', 'BSID', 'BSAD', 'BSIK', 'BSAK', 'FAGLFLEXA', 'FAGLFLEXT', 'GLT0', 'SKA1', 'SKB1'] },
  { id: 'AA', name: 'Asset Accounting (FI-AA)', key: 'ANLA', tables: ['ANLA', 'ANLC'] },
  { id: 'CO', name: 'Controlling (CO)', key: 'COEP', tables: ['COEP', 'COSP', 'COSS', 'CSKS', 'CEPC'] },
  { id: 'SD', name: 'Sales & Distribution (SD)', key: 'VBAK', tables: ['VBAK', 'VBAP', 'VBRK', 'VBRP', 'VBUK', 'VBFA', 'KONV', 'KNA1', 'KNVV'], recent: { table: 'VBAK', field: 'ERDAT', key: 'VBELN' } },
  { id: 'LE', name: 'Logistics Execution / Shipping (LE)', key: 'LIKP', tables: ['LIKP', 'LIPS'], recent: { table: 'LIKP', field: 'ERDAT', key: 'VBELN' } },
  { id: 'MM', name: 'Procurement (MM-PUR)', key: 'EKKO', tables: ['EKKO', 'EKPO', 'EBAN', 'EKBE', 'EINA', 'LFA1', 'LFB1', 'LFM1'], recent: { table: 'EKKO', field: 'AEDAT', key: 'EBELN' } },
  { id: 'IM', name: 'Inventory Management (MM-IM)', key: 'MKPF', tables: ['MKPF', 'MSEG', 'MARD', 'MBEW', 'MARA', 'MARC'] },
  { id: 'PP', name: 'Production Planning (PP)', key: 'AFKO', tables: ['AUFK', 'AFKO', 'AFPO', 'RESB', 'STKO', 'STPO', 'MAST', 'PLKO', 'PLPO', 'CRHD', 'MDKP'], recent: { table: 'AUFK', field: 'ERDAT', key: 'AUFNR' } },
  { id: 'QM', name: 'Quality Management (QM)', key: 'QALS', tables: ['QALS', 'QMEL', 'QAVE'], recent: { table: 'QMEL', field: 'ERDAT', key: 'QMNUM' } },
  { id: 'PM', name: 'Plant Maintenance / EAM (PM)', key: 'EQUI', tables: ['EQUI', 'IFLOT', 'QMIH'] },
  { id: 'WM', name: 'Warehouse Management (LE-WM)', key: 'LTAK', tables: ['LTAK', 'LTAP', 'LQUA', 'LAGP', 'T300'] },
  { id: 'PS', name: 'Project System (PS)', key: 'PROJ', tables: ['PROJ', 'PRPS'] },
  { id: 'HCM', name: 'Human Capital Management (HCM)', key: 'PA0001', tables: ['PA0001', 'PA0002', 'PA0008'] },
  { id: 'WF', name: 'SAP Business Workflow', key: 'SWWWIHEAD', tables: ['SWWWIHEAD'] },
  { id: 'OUT', name: 'Output management (NAST)', key: 'NAST', tables: ['NAST'] }
];
const VOLUME_TABLES = ['KNA1', 'KNB1', 'KNVV', 'KNBK', 'KNVK', 'LFA1', 'LFB1', 'LFM1', 'LFBK', 'BUT000', 'MARA', 'MARC', 'MARD', 'MBEW', 'STKO', 'STPO', 'PLKO', 'PLPO', 'CRHD', 'SKA1', 'SKB1', 'ANLA', 'CSKS', 'CEPC', 'BSID', 'BSIK', 'BSAD', 'BSAK', 'BKPF', 'VBAK', 'EKKO', 'EBAN', 'AUFK', 'AFKO', 'MKPF', 'MSEG', 'QALS', 'EQUI', 'PROJ', 'EDIDC', 'EDIDS', 'TBTCO', 'TSP01', 'E070', 'CDHDR', 'BALHDR', 'SNAP', 'KNKK', 'UKMBP_CMS', 'T300', 'NAST', 'AGR_DEFINE', 'AGR_USERS', 'RFCDES', 'EDP13', 'EDP21', 'TBDLS', 'ADMI_RUN'];
// Business objects for data migration: table -> object, migration treatment rule.
const DATA_OBJECTS: { object: string; table: string; kind: 'master' | 'open' | 'history' }[] = [
  { object: 'Customers (to Business Partner)', table: 'KNA1', kind: 'master' }, { object: 'Vendors (to Business Partner)', table: 'LFA1', kind: 'master' },
  { object: 'Materials', table: 'MARA', kind: 'master' }, { object: 'Material plant data', table: 'MARC', kind: 'master' },
  { object: 'Bills of material', table: 'STKO', kind: 'master' }, { object: 'Routings / task lists', table: 'PLKO', kind: 'master' },
  { object: 'Work centers', table: 'CRHD', kind: 'master' }, { object: 'G/L accounts (company code)', table: 'SKB1', kind: 'master' },
  { object: 'Fixed assets', table: 'ANLA', kind: 'master' }, { object: 'Cost centers', table: 'CSKS', kind: 'master' }, { object: 'Profit centers', table: 'CEPC', kind: 'master' },
  { object: 'Open AR items', table: 'BSID', kind: 'open' }, { object: 'Open AP items', table: 'BSIK', kind: 'open' },
  { object: 'Inventory (storage location stock)', table: 'MARD', kind: 'open' }, { object: 'Sales orders', table: 'VBAK', kind: 'history' },
  { object: 'Purchase orders', table: 'EKKO', kind: 'history' }, { object: 'Purchase requisitions', table: 'EBAN', kind: 'history' },
  { object: 'Production / process orders', table: 'AFKO', kind: 'history' }, { object: 'Material documents', table: 'MKPF', kind: 'history' },
  { object: 'FI documents', table: 'BKPF', kind: 'history' }, { object: 'Cleared AR items', table: 'BSAD', kind: 'history' }, { object: 'Cleared AP items', table: 'BSAK', kind: 'history' }
];

// ---------- discovery ----------
async function discoverLandscape(c: Ctx, F: any) {
  say(c, 'Step 1 \u2014 Reading system identity, release, database, Unicode code page and installed software components...');
  const info = (await eccLiveSystemInfo()) || {};
  F.info = info;
  F.codepage = await step(c, 'Code page (TCP00)', () => info.RFCCHARTYP ? readAll('TCP00', ['CPCODEPAGE', 'CPCOMMENT'], `CPCODEPAGE = ${quote(info.RFCCHARTYP)}`).rows[0] : undefined);
  F.cvers = await step(c, 'Software components (CVERS)', () => readAll('CVERS', ['COMPONENT', 'RELEASE', 'EXTRELEASE', 'COMP_TYPE'], '').rows) || [];
  const cref = await step(c, 'Component descriptions (CVERS_REF)', () => readAll('CVERS_REF', ['COMPONENT', 'DESC_TEXT'], `LANGU = ${quote(spras())}`).rows) || [];
  const desc = new Map(cref.map(r => [r.COMPONENT, r.DESC_TEXT]));
  for (const r of F.cvers) r.DESC = desc.get(r.COMPONENT) || '';
  F.products = await step(c, 'Product versions (PRDVERS)', () => readAll('PRDVERS', ['NAME', 'VERSION', 'INSTSTATUS', 'DESCRIPT', 'VENDOR'], '').rows) || [];
  say(c, 'Reading clients, company codes, plants, sales/purchasing organizations, controlling areas and languages...');
  const cat = await step(c, 'Client roles', () => domainTexts('CCCATEGORY')) || new Map();
  F.clients = (await step(c, 'Clients (T000)', () => readAll('T000', ['MANDT', 'MTEXT', 'CCCATEGORY'], '').rows) || []).map(r => ({ ...r, ROLE: cat.get(r.CCCATEGORY) || r.CCCATEGORY }));
  F.companyCodes = await step(c, 'Company codes (T001)', () => readAll('T001', ['BUKRS', 'BUTXT', 'LAND1', 'WAERS', 'KTOPL', 'PERIV'], '').rows) || [];
  F.plants = await step(c, 'Plants (T001W)', () => readAll('T001W', ['WERKS', 'NAME1', 'BWKEY', 'LAND1'], '').rows) || [];
  F.salesOrgs = await step(c, 'Sales organizations (TVKO)', () => readAll('TVKO', ['VKORG'], '').rows) || [];
  F.purchOrgs = await step(c, 'Purchasing organizations (T024E)', () => readAll('T024E', ['EKORG'], '').rows) || [];
  F.coAreas = await step(c, 'Controlling areas (TKA01)', () => readAll('TKA01', ['KOKRS', 'BEZEI', 'WAERS', 'KTOPL'], '').rows) || [];
  const t002 = await step(c, 'Languages (T002)', () => readAll('T002', ['SPRAS', 'LAISO'], '').rows) || [];
  const iso = new Map(t002.map(r => [r.SPRAS, r.LAISO]));
  F.languages = (await step(c, 'Installed languages (T002C)', () => readAll('T002C', ['SPRAS'], "LAINST = 'X'").rows) || []).map(r => iso.get(r.SPRAS) || r.SPRAS);
  say(c, 'Reading active business functions (SFW5)...');
  const bfs = await step(c, 'Active business functions (SFW_ACTIVE_B2)', () => readAll('SFW_ACTIVE_B2', ['BFUNCTION'], "X_OFF = ' '").rows.map(r => r.BFUNCTION)) || [];
  const bft = new Map((await step(c, 'Business function texts (SFW_BFT)', () => readIn('SFW_BFT', ['BFUNCTION', 'NAME80'], 'BFUNCTION', bfs, `SPRAS = ${quote(spras())}`)) || []).map(r => [r.BFUNCTION, r.NAME80]));
  F.businessFunctions = bfs.map(b => ({ BFUNCTION: b, TEXT: bft.get(b) || '' }));
  if (/MSS/i.test(info.RFCDBSYS || '')) {
    say(c, 'Reading database size from the MSSQL statistics (MSSDBSTATT, as in DB02)...');
    const all = await step(c, 'Database size (MSSDBSTATT)', () => readAll('MSSDBSTATT', ['RESERVED'], '', 500_000).rows);
    if (all) F.dbReservedKb = all.reduce((a, r) => a + n0(r.RESERVED), 0);
    F.dbTopTables = await step(c, 'Largest tables (MSSDBSTATT)', () => readAll('MSSDBSTATT', ['TABLENAME', 'RESERVED', 'TOTALROWS', 'STATSDATE'], 'RESERVED > 1048576', 2000).rows.sort((a, b) => n0(b.RESERVED) - n0(a.RESERVED)).slice(0, 25)) || [];
  }
}

async function discoverUsage(c: Ctx, F: any) {
  say(c, 'Step 2 \u2014 Counting live records per business area (EM_GET_NUMBER_OF_ENTRIES)...');
  F.counts = await step(c, 'Row counts (EM_GET_NUMBER_OF_ENTRIES)', () => counts([...MODULES.flatMap(m => m.tables), ...VOLUME_TABLES])) || new Map();
  const from = addDays(c.today, -365);
  F.recent = {};
  for (const m of MODULES.filter(x => x.recent && cnt(F.counts, x.key) > 0)) {
    const r = m.recent!;
    say(c, `Counting ${r.table} documents created in the last 12 months (${r.field} \u2265 ${fd(from)})...`);
    const rows = await step(c, `Recent activity ${r.table}`, () => readAll(r.table, [r.key], `${r.field} >= ${quote(from)}`, 2_000_000).rows);
    if (rows) F.recent[m.id] = rows.length;
  }
  say(c, 'Reading archiving runs (ADMI_RUN) and scheduled jobs (TBTCS/TBTCP)...');
  const runs = await step(c, 'Archiving runs (ADMI_RUN)', () => readAll('ADMI_RUN', ['OBJECT', 'CREAT_DATE'], '', 100_000).rows) || [];
  const byObj = new Map<string, { runs: number; last: string }>();
  for (const r of runs) { const e = byObj.get(r.OBJECT) || { runs: 0, last: '' }; e.runs++; if (r.CREAT_DATE > e.last) e.last = r.CREAT_DATE; byObj.set(r.OBJECT, e); }
  F.archiving = [...byObj.entries()].map(([o, e]) => ({ OBJECT: o, RUNS: e.runs, LAST: fd(e.last) })).sort((a, b) => b.RUNS - a.RUNS);
  const sched = await step(c, 'Scheduled jobs (TBTCS)', () => readAll('TBTCS', ['JOBNAME', 'JOBCOUNT', 'PERIODIC', 'SDLSTRTDT'], '').rows) || [];
  F.scheduledJobs = sched;
  if (sched.length) {
    const where = sched.map(j => `( JOBNAME = ${quote(j.JOBNAME)} AND JOBCOUNT = ${quote(j.JOBCOUNT)} )`).join(' OR ');
    F.jobSteps = await step(c, 'Scheduled job steps (TBTCP)', () => readAll('TBTCP', ['JOBNAME', 'PROGNAME'], where).rows) || [];
  } else F.jobSteps = [];
  say(c, 'Checking whether usage statistics exist (ST03N workload collector, SCMON/SUSG usage tables)...');
  F.usageTables = await step(c, 'Usage monitoring tables (DD02L)', () => readAll('DD02L', ['TABNAME'], "TABNAME IN ( 'SCMON_DATA' , 'SCMON_PROG' , 'SUSG_PROG' , 'SUSG_DATA' ) AND AS4LOCAL = 'A'").rows.map(r => r.TABNAME)) || [];
  const month = `${c.today.slice(0, 4)}-${c.today.slice(4, 6)}-01`;
  const prev = addDays(`${c.today.slice(0, 6)}01`, -1);
  const prevMonth = `${prev.slice(0, 4)}-${prev.slice(4, 6)}-01`;
  F.workload = { month: prevMonth, available: false, message: '' };
  for (const m of [prevMonth, month]) {
    await tick();
    try {
      const x = eccReadOnlyMonitorCall('SWNC_COLLECTOR_GET_AGGREGATES', { COMPONENT: 'TOTAL', PERIODTYPE: 'M', PERIODSTRT: m }, ['TASKTYPE']);
      if ((x.tables.TASKTYPE || []).length) { F.workload = { month: m, available: true, message: `${x.tables.TASKTYPE.length} task-type rows` }; break; }
      F.workload.message = `no rows for ${m}`;
    } catch (e) { F.workload.message = errText(e).slice(0, 160); }
  }
}

async function discoverCvi(c: Ctx, F: any) {
  say(c, 'Step 3 \u2014 Reading all customers (KNA1) and vendors (LFA1) for Business Partner / CVI readiness...');
  F.kna1 = await step(c, 'Customers (KNA1)', () => readAll('KNA1', ['KUNNR', 'KTOKD', 'NAME1', 'ORT01', 'PSTLZ', 'LAND1', 'STCD1', 'STCEG', 'LIFNR', 'LOEVM', 'SPERR', 'ADRNR'], '', 2_000_000).rows) || [];
  F.lfa1 = await step(c, 'Vendors (LFA1)', () => readAll('LFA1', ['LIFNR', 'KTOKK', 'NAME1', 'ORT01', 'PSTLZ', 'LAND1', 'STCD1', 'STCEG', 'KUNNR', 'LOEVM', 'SPERR', 'ADRNR'], '', 2_000_000).rows) || [];
  say(c, 'Reading CVI links, account group \u2192 BP grouping mapping and number ranges...');
  F.custLinks = new Set((await step(c, 'CVI customer links (CVI_CUST_LINK)', () => readAll('CVI_CUST_LINK', ['CUSTOMER'], '', 2_000_000).rows) || []).map(r => r.CUSTOMER));
  F.vendLinks = new Set((await step(c, 'CVI vendor links (CVI_VEND_LINK)', () => readAll('CVI_VEND_LINK', ['VENDOR'], '', 2_000_000).rows) || []).map(r => r.VENDOR));
  F.tbd001 = await step(c, 'Customer account group -> BP grouping (TBD001)', () => readAll('TBD001', ['KTOKD', 'BU_GROUP', 'XSAMENUMBER'], '').rows) || [];
  F.tbc001 = await step(c, 'Vendor account group -> BP grouping (TBC001)', () => readAll('TBC001', ['KTOKK', 'BU_GROUP', 'XSAMENUMBER'], '').rows) || [];
  F.tb001 = await step(c, 'BP groupings (TB001)', () => readAll('TB001', ['BU_GROUP', 'NRRNG', 'XEXST'], '').rows) || [];
  F.t077d = await step(c, 'Customer account groups (T077D)', () => readAll('T077D', ['KTOKD', 'NUMKR'], '').rows) || [];
  F.t077k = await step(c, 'Vendor account groups (T077K)', () => readAll('T077K', ['KTOKK', 'NUMKR'], '').rows) || [];
}

async function discoverCustom(c: Ctx, F: any) {
  say(c, 'Step 5 \u2014 Reading the custom object inventory (TADIR Z*/Y*/SAPMZ*/SAPMY*)...');
  F.tadir = await step(c, 'Custom repository objects (TADIR)', () => readAll('TADIR', ['OBJECT', 'OBJ_NAME', 'DEVCLASS', 'CREATED_ON'], "PGMID = 'R3TR' AND OBJ_NAME LIKE 'Z%'", 2_000_000).rows) || [];
  for (const p of ['Y', 'SAPMZ', 'SAPMY']) append(F.tadir, await step(c, `Custom repository objects (TADIR ${p}*)`, () => readAll('TADIR', ['OBJECT', 'OBJ_NAME', 'DEVCLASS', 'CREATED_ON'], `PGMID = 'R3TR' AND OBJ_NAME LIKE ${quote(`${p}%`)}`, 2_000_000).rows));
  F.typeText = new Map<string, string>();
  say(c, 'Reading which database tables every custom program uses (D010TAB where-used index)...');
  F.d010 = [];
  F.d010Complete = true;
  const mid = ['C', 'F', 'I', 'M', 'P', 'S', 'U'];
  const slices: [string, string[]][] = [
    ['Z', ['Z', ...mid.map(x => `Z${x}`), '[']], ['Y', ['Y', 'YM', 'Z']],
    ['SAPLZ', ['SAPLZ', ...mid.map(x => `SAPLZ${x}`), 'SAPL[']], ['SAPLY', ['SAPLY', 'SAPLYM', 'SAPLZ']],
    ['SAPMZ', ['SAPMZ', 'SAPM[']], ['SAPMY', ['SAPMY', 'SAPMZ']]
  ];
  for (const [p, bounds] of slices) {
    say(c, `Reading table usage of custom programs ${p}* (D010TAB, ${bounds.length - 1} index ranges)...`);
    const r = await step(c, `Custom program table usage (D010TAB ${p}*)`, () => readRanges('D010TAB', ['MASTER', 'TABNAME'], 'MASTER', bounds, "TABNAME NOT LIKE 'Z%' AND TABNAME NOT LIKE 'Y%'"));
    if (r) append(F.d010, r); else F.d010Complete = false;
  }
  say(c, 'Reading custom transactions, RFC-enabled function modules, modifications, enhancements and append structures...');
  F.ztcodes = await step(c, 'Custom transactions (TSTC)', () => readPrefixes('TSTC', ['TCODE', 'PGMNA'], 'TCODE', ['Z', 'Y'])) || [];
  F.rfcFms = await step(c, 'Custom RFC function modules (TFDIR)', () => readPrefixes('TFDIR', ['FUNCNAME', 'PNAME'], 'FUNCNAME', ['Z', 'Y'], "FMODE = 'R'")) || [];
  F.smodilog = await step(c, 'Modification log (SMODILOG)', () => readAll('SMODILOG', ['OBJ_TYPE', 'OBJ_NAME', 'OPERATION', 'MOD_DATE', 'INT_TYPE'], '', 200_000).rows) || [];
  F.adiraccess = await step(c, 'Registered modifications (ADIRACCESS)', () => readAll('ADIRACCESS', ['OBJECT', 'OBJ_NAME'], '', 200_000).rows) || [];
  F.badiImpl = await step(c, 'Classic BAdI implementations (SXC_ATTR)', () => readPrefixes('SXC_ATTR', ['IMP_NAME', 'ACTIVE'], 'IMP_NAME', ['Z', 'Y'])) || [];
  F.badiExit = await step(c, 'BAdI definitions of implementations (SXC_EXIT)', () => readAll('SXC_EXIT', ['EXIT_NAME', 'IMP_NAME'], '', 200_000).rows.filter(r => isCustom(r.IMP_NAME))) || [];
  F.cmod = await step(c, 'Customer exit projects (MODATTR)', () => readPrefixes('MODATTR', ['NAME', 'STATUS'], 'NAME', ['Z', 'Y'])) || [];
  F.cmodMembers = await step(c, 'Customer exit enhancements (MODACT)', () => readPrefixes('MODACT', ['NAME', 'MEMBER'], 'NAME', ['Z', 'Y'])) || [];
  F.appends = await step(c, 'Append structures on tables (DD02L)', () => readPrefixes('DD02L', ['TABNAME', 'SQLTAB'], 'TABNAME', ['Z', 'Y'], "TABCLASS = 'APPEND' AND AS4LOCAL = 'A'")) || [];
  F.poolCluster = new Map((await step(c, 'Pool and cluster tables (DD02L)', () => readAll('DD02L', ['TABNAME', 'TABCLASS'], "TABCLASS IN ( 'CLUSTER' , 'POOL' ) AND AS4LOCAL = 'A'", 100_000).rows) || []).map(r => [r.TABNAME, r.TABCLASS]));
  F.outputForms = await step(c, 'Output types with custom forms/programs (TNAPR)', () => readAll('TNAPR', ['KAPPL', 'KSCHL', 'PGNAM', 'FONAM', 'SFORM'], '', 100_000).rows.filter(r => isCustom(r.PGNAM) || isCustom(r.FONAM) || isCustom(r.SFORM))) || [];
  F.matnrLenEcc = await step(c, 'Material number length (DD03L MARA-MATNR)', () => readAll('DD03L', ['LENG'], "TABNAME = 'MARA' AND FIELDNAME = 'MATNR' AND AS4LOCAL = 'A'").rows[0]?.LENG);
}

async function discoverIntegration(c: Ctx, F: any) {
  say(c, 'Step 11 \u2014 Reading RFC destinations, logical systems, partner profiles, ALE model and IDoc traffic...');
  const rt = await step(c, 'RFC connection types', () => fieldValueTexts('RFCDES', 'RFCTYPE')) || new Map();
  F.rfcdes = (await step(c, 'RFC destinations (RFCDES)', () => readAll('RFCDES', ['RFCDEST', 'RFCTYPE'], '', 100_000).rows) || []).map(r => ({ ...r, TYPE_TEXT: rt.get(r.RFCTYPE) || r.RFCTYPE }));
  F.logsys = await step(c, 'Logical systems (TBDLS)', () => readAll('TBDLS', ['LOGSYS'], '', 100_000).rows) || [];
  F.edp13 = await step(c, 'Outbound partner profiles (EDP13)', () => readAll('EDP13', ['RCVPRN', 'RCVPRT', 'MESTYP', 'IDOCTYP'], '', 100_000).rows) || [];
  F.edp21 = await step(c, 'Inbound partner profiles (EDP21)', () => readAll('EDP21', ['SNDPRN', 'SNDPRT', 'MESTYP'], '', 100_000).rows) || [];
  F.ale = await step(c, 'ALE distribution model (TBD05)', () => readAll('TBD05', ['SNDSYSTEM', 'RCVSYSTEM', 'MESTYP'], '', 100_000).rows) || [];
  const from = addDays(c.today, -730);
  F.idocFrom = from;
  F.edidc = await step(c, 'IDocs of the last 24 months (EDIDC)', () => readAll('EDIDC', ['MESTYP', 'DIRECT', 'STATUS'], `CREDAT >= ${quote(from)}`, 2_000_000).rows) || [];
  F.idocStatusText = new Map((await step(c, 'IDoc status texts (TEDS2)', () => readAll('TEDS2', ['STATUS', 'DESCRP'], `LANGUA = ${quote(spras())}`).rows) || []).map(r => [r.STATUS, r.DESCRP]));
  F.customMsgTypes = await step(c, 'Custom message types (EDMSG)', () => readPrefixes('EDMSG', ['MSGTYP'], 'MSGTYP', ['Z', 'Y']).map(r => r.MSGTYP)) || [];
}

async function discoverSecurity(c: Ctx, F: any) {
  say(c, 'Step 14 \u2014 Reading users, user types, SAP_ALL/SAP_NEW holders, roles and custom authorization objects...');
  const ut = await step(c, 'User type texts', () => fieldValueTexts('USR02', 'USTYP')) || new Map();
  F.users = (await step(c, 'Users (USR02)', () => readAll('USR02', ['BNAME', 'USTYP', 'UFLAG', 'GLTGB', 'TRDAT'], '', 500_000).rows) || []).map(u => ({ ...u, TYPE_TEXT: ut.get(u.USTYP) || u.USTYP }));
  F.sapAll = await step(c, 'SAP_ALL / SAP_NEW holders (UST04)', () => readAll('UST04', ['BNAME', 'PROFILE'], "PROFILE IN ( 'SAP_ALL' , 'SAP_NEW' )", 500_000).rows) || [];
  F.customRoles = await step(c, 'Custom roles (AGR_DEFINE)', () => readPrefixes('AGR_DEFINE', ['AGR_NAME'], 'AGR_NAME', ['Z', 'Y']).length);
  F.customAuthObjects = await step(c, 'Custom authorization objects (TOBJ)', () => readPrefixes('TOBJ', ['OBJCT', 'OCLSS'], 'OBJCT', ['Z', 'Y'])) || [];
}

async function discoverFinanceLogistics(c: Ctx, F: any) {
  say(c, 'Steps 9-10 \u2014 Reading New G/L, ledgers, Material Ledger activation, credit management and warehouse setup...');
  F.newGl = await step(c, 'New G/L activation (FAGL_ACTIVEC)', () => readAll('FAGL_ACTIVEC', ['ACTIVE', 'SPLITMETHD', 'SPLITDATE_ACTIVE'], '').rows[0]);
  F.ledgers = await step(c, 'Ledgers (T881)', () => readAll('T881', ['RLDNR', 'APPL', 'TAB', 'XLEADING'], '').rows) || [];
  F.valAreas = await step(c, 'Valuation areas (T001K)', () => readAll('T001K', ['BWKEY', 'BUKRS', 'MLBWA'], '').rows) || [];
  F.warehouses = await step(c, 'Warehouse numbers (T300)', () => readAll('T300', ['LGNUM'], '').rows.length);
}

async function discoverS4Reference(c: Ctx, F: any) {
  if (!c.s4) { c.errors.push({ step: 'S/4HANA target reference', error: 'No S/4HANA system is connected, so the target data model could not be checked.' }); return; }
  say(c, `Steps 4/6/12 \u2014 Checking the target data model in the connected S/4HANA system ${c.s4.label} (DD02L, ARS_W_API_STATE)...`);
  F.s4Release = await stepA(c, 'S/4HANA release (CVERS)', () => s4q(c, "SELECT component, release, extrelease FROM cvers WHERE component IN ('S4CORE', 'SAP_BASIS', 'S4FND')", 20));
  const custom = new Set<string>();
  const used = new Map<string, Set<string>>();
  for (const r of F.d010 as Row[]) {
    if (isCustom(r.TABNAME)) { custom.add(r.TABNAME); continue; }
    const s = used.get(r.TABNAME) || new Set<string>(); s.add(r.MASTER); used.set(r.TABNAME, s);
  }
  F.used = used;
  const appended = (F.appends as Row[]).map(r => r.SQLTAB).filter(t => t && !isCustom(t));
  const guardWords = /\b(MANDT|INSERT|UPDATE|DELETE|MODIFY|MERGE|UPSERT|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|CALL|EXEC|EXECUTE|COMMIT|ROLLBACK|UNION)\b/;
  const names = [...new Set([...used.keys(), ...appended])].filter(n => !guardWords.test(n)).sort();
  const dd = await stepA(c, 'S/4HANA dictionary check (DD02L)', () => s4Chunks(c, names, l => `SELECT tabname, tabclass, viewref FROM dd02l WHERE as4local = 'A' AND tabname IN ( ${l} )`));
  if (!dd) return;
  F.s4dd = new Map(dd.map(r => [r.TABNAME, r]));
  F.s4Checked = names.length;
  const ars: Row[] = [];
  for (const where of ["release_state = 'RELEASED'", "release_state <> 'RELEASED'"]) {
    const r = await stepA(c, 'S/4HANA API release states (ARS_W_API_STATE)', () => s4q(c, `SELECT object_id, release_state, successor_object_name FROM ars_w_api_state WHERE object_type = 'TABL' AND ${where}`, 8000));
    if (r) append(ars, r);
  }
  F.ars = new Map(ars.map(r => [r.OBJECT_ID, r]));
  F.s4Successors = await stepA(c, 'S/4HANA successor data model (DD02L)', () => s4q(c, "SELECT tabname, tabclass FROM dd02l WHERE as4local = 'A' AND tabname IN ('MATDOC', 'ACDOCA', 'PRCD_ELEMENTS', 'UKMBP_CMS_SGM', 'BUT000', 'CVI_CUST_LINK', 'CVI_VEND_LINK', 'FAAT_DOC_IT')", 20));
  F.matnrLenS4 = (await stepA(c, 'S/4HANA material number length (DD03L)', () => s4q(c, "SELECT leng FROM dd03l WHERE tabname = 'MARA' AND fieldname = 'MATNR' AND as4local = 'A'", 5)))?.[0]?.LENG;
  const mestyps = [...new Set([...(F.edp13 as Row[]).map(r => r.MESTYP), ...(F.edp21 as Row[]).map(r => r.MESTYP), ...(F.edidc as Row[]).map(r => r.MESTYP)].filter(Boolean))];
  const ed = await stepA(c, 'S/4HANA message types (EDMSG)', () => s4Chunks(c, mestyps, l => `SELECT msgtyp FROM edmsg WHERE msgtyp IN ( ${l} )`));
  if (ed) F.s4MsgTypes = new Set(ed.map(r => r.MSGTYP));
  F.mestyps = mestyps;
  // Tables missing in S/4 or turned into views: their ECC class tells whether they were database tables.
  const toClass = names.filter(n => !F.s4dd.has(n) || F.s4dd.get(n).TABCLASS === 'VIEW');
  F.eccClass = new Map((await step(c, 'ECC dictionary class of changed objects (DD02L)', () => readIn('DD02L', ['TABNAME', 'TABCLASS'], 'TABNAME', toClass, "AS4LOCAL = 'A'")) || []).map(r => [r.TABNAME, r.TABCLASS]));
  // Data check for the most used standard tables: populated in ECC but empty in the S/4 reference.
  const top = [...used.entries()].filter(([t]) => ['TRANSP', 'CLUSTER', 'POOL'].includes(F.s4dd.get(t)?.TABCLASS || '') && !F.s4dd.get(t)?.VIEWREF).sort((a, b) => b[1].size - a[1].size).slice(0, 40).map(([t]) => t);
  const eccN = counts(top);
  F.emptyInS4 = [];
  for (let i = 0; i < top.length; i += 3) {
    const res = await Promise.all(top.slice(i, i + 3).map(async t => ({ t, n: await stepA(c, `S/4HANA row count ${t}`, () => s4q(c, `SELECT COUNT(*) AS n FROM ${t}`, 1)) })));
    for (const { t, n } of res) if (n && n0(n[0]?.N) === 0 && cnt(eccN, t) > 0) F.emptyInS4.push({ table: t, ecc: cnt(eccN, t) });
  }
}

// ---------- analysis ----------
type Change = { table: string; kind: string; severity: Risk; detail: string; programs: number };
function analyzeCustomCode(F: any) {
  const changes: Change[] = [];
  if (!F.s4dd) return { changes, impacted: new Map<string, Risk>(), released: 0, dbTables: 0, successors: [] as any[] };
  F.eccClass = F.eccClass || new Map(); F.ars = F.ars || new Map(); F.poolCluster = F.poolCluster || new Map();
  const empty = new Set((F.emptyInS4 || []).map((x: any) => x.table));
  const rank: Record<Risk, number> = { Critical: 4, High: 3, Medium: 2, Low: 1 };
  const impacted = new Map<string, Risk>();
  let released = 0, dbTables = 0;
  const successors: { table: string; successor: string; state: string; programs: number }[] = [];
  for (const [t, progs] of F.used as Map<string, Set<string>>) {
    const s4 = F.s4dd.get(t);
    const ecc = F.eccClass.get(t) || F.poolCluster.get(t) || '';
    const dbObj = s4 ? ['TRANSP', 'CLUSTER', 'POOL', 'VIEW'].includes(s4.TABCLASS) : ['TRANSP', 'CLUSTER', 'POOL', 'VIEW'].includes(ecc);
    const a = F.ars.get(t);
    if (dbObj && s4) {
      dbTables++;
      if (a?.RELEASE_STATE === 'RELEASED') released++;
      else if (a?.SUCCESSOR_OBJECT_NAME) successors.push({ table: t, successor: a.SUCCESSOR_OBJECT_NAME, state: a.RELEASE_STATE || 'not released', programs: progs.size });
    }
    let ch: Omit<Change, 'programs' | 'table'> | null = null;
    if (!s4) {
      if (['TRANSP', 'CLUSTER', 'POOL'].includes(ecc)) ch = { kind: 'Database table not in S/4HANA', severity: 'High', detail: `ECC ${ecc} table does not exist in the S/4HANA system (removed, or belongs to an add-on/industry solution not installed there)` };
      else if (ecc === 'VIEW') ch = { kind: 'Dictionary view not in S/4HANA', severity: 'Medium', detail: 'ECC view does not exist in the S/4HANA system' };
      else if (ecc) ch = { kind: 'Dictionary type not in S/4HANA', severity: 'Low', detail: `ECC ${ecc} object does not exist in the S/4HANA system` };
    } else if (s4.TABCLASS === 'VIEW' && ['TRANSP', 'CLUSTER', 'POOL'].includes(ecc)) ch = { kind: 'Table replaced by a view', severity: 'High', detail: `ECC ${ecc} table is a view in S/4HANA \u2014 reads still work, any INSERT/UPDATE/MODIFY/DELETE fails` };
    else if (s4.VIEWREF) ch = { kind: 'Read redirected to compatibility view', severity: 'Medium', detail: `S/4HANA redirects reads to compatibility view ${s4.VIEWREF}; writes and performance must be reviewed` };
    else if (a?.RELEASE_STATE === 'DEPRECATED') ch = { kind: 'Deprecated in S/4HANA', severity: 'Medium', detail: `Deprecated${a.SUCCESSOR_OBJECT_NAME ? `; successor ${a.SUCCESSOR_OBJECT_NAME}` : ''}` };
    else if (empty.has(t)) ch = { kind: 'Empty in the S/4HANA system', severity: 'Medium', detail: `Populated in ECC but 0 rows in the S/4HANA system${a?.SUCCESSOR_OBJECT_NAME ? ` (S/4HANA successor ${a.SUCCESSOR_OBJECT_NAME})` : ''} \u2014 possibly replaced by a new data model` };
    else if (F.poolCluster.get(t) && s4.TABCLASS === 'TRANSP') ch = { kind: 'Pool/cluster table now transparent', severity: 'Low', detail: `ECC ${F.poolCluster.get(t)} table is transparent in S/4HANA; SELECTs without ORDER BY may return a different sequence` };
    if (!ch) continue;
    changes.push({ table: t, programs: progs.size, ...ch });
    for (const p of progs) if (!impacted.has(p) || rank[ch.severity] > rank[impacted.get(p)!]) impacted.set(p, ch.severity);
  }
  changes.sort((a, b) => rank[b.severity] - rank[a.severity] || b.programs - a.programs);
  successors.sort((a, b) => b.programs - a.programs);
  return { changes, impacted, released, dbTables, successors };
}
const objOfMaster = (m: string): { type: string; name: string } => {
  const f = m.match(/^SAPL([ZY].*)$/); if (f) return { type: 'FUGR', name: f[1] };
  const k = m.match(/^([ZY][^=]*?)=+C[PU]$/); if (k) return { type: 'CLAS', name: k[1] };
  return { type: 'PROG', name: m };
};

// ---------- deliverable helpers ----------
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const BASIS_COLOR: Record<Basis, string> = { Verified: '#15803d', Inferred: '#b45309', 'Requires Validation': '#6b7280' };
const RISK_COLOR: Record<Risk, string> = { Critical: '#991b1b', High: '#dc2626', Medium: '#d97706', Low: '#16a34a' };
const light = (score: number) => score >= 75 ? '#16a34a' : score >= 50 ? '#d97706' : '#dc2626';
const lightText = (score: number) => score >= 75 ? 'Green' : score >= 50 ? 'Amber' : 'Red';
const badge = (b: Basis) => `<span style="color:${BASIS_COLOR[b]};font-weight:bold">${esc(b)}</span>`;
const riskCell = (r: Risk) => `<span style="color:${RISK_COLOR[r]};font-weight:bold">&#9679; ${esc(r)}</span>`;
function htmlTable(cols: Col[], rows: Record<string, unknown>[], raw: string[] = []): string {
  if (!rows.length) return '<p><i>No rows.</i></p>';
  return `<table class="t"><tr>${cols.map(([, l]) => `<th>${esc(l)}</th>`).join('')}</tr>${rows.map(r => `<tr>${cols.map(([k]) => `<td>${raw.includes(k) ? String(r[k] ?? '') : esc(r[k])}</td>`).join('')}</tr>`).join('')}</table>`;
}
function bars(items: { label: string; value: number; color?: string; suffix?: string }[], max?: number): string {
  const m = max || Math.max(1, ...items.map(i => i.value));
  return `<table class="bars">${items.map(i => {
    const w = Math.max(1, Math.round(i.value / m * 100));
    return `<tr><td class="bl">${esc(i.label)}</td><td class="bb"><table width="100%" cellspacing="0" cellpadding="0"><tr><td width="${w}%" style="background:${i.color || '#2563eb'};height:12px">&nbsp;</td>${w < 100 ? `<td width="${100 - w}%">&nbsp;</td>` : ''}</tr></table></td><td class="bv">${esc(fmt(i.value))}${esc(i.suffix || '')}</td></tr>`;
  }).join('')}</table>`;
}
const tiles = (items: { label: string; value: string; color?: string }[]) => `<table class="tiles"><tr>${items.map(i => `<td><div class="tv" style="color:${i.color || '#0c2340'}">${esc(i.value)}</div><div class="tl">${esc(i.label)}</div></td>`).join('')}</tr></table>`;

// ---------- main ----------
export async function buildEccS4MigrationAssessment(query: string, llm: MigLlm, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const ref = s4RefSystem();
  const c: Ctx = { upd: (a, m) => onAgentUpdate?.(a, m), errors: [], today: '', sys: '', sid: '', client: '', s4: ref ? { id: ref.id, label: `${ref.id}${ref.client ? ` (client ${ref.client})` : ''}` } : null, reads: 0, started: Date.now() };
  say(c, 'Starting a read-only discovery of the connected SAP ECC system (no data is changed in any system)...');
  const now = eccNow();
  c.today = now.date;
  const F: any = {};
  await discoverLandscape(c, F);
  c.sid = F.info.RFCSYSID || '';
  c.client = activeEccSystem()?.client || '';
  c.sys = `SAP ECC ${c.sid}${c.client ? ` (client ${c.client})` : ''}`;
  await discoverUsage(c, F);
  await discoverCvi(c, F);
  await discoverCustom(c, F);
  await discoverIntegration(c, F);
  await discoverSecurity(c, F);
  await discoverFinanceLogistics(c, F);
  await discoverS4Reference(c, F);
  say(c, 'Steps 16-19 \u2014 Scoring readiness and migration approaches from the verified facts and building the risk register...');
  const A = analyze(c, F);
  say(c, 'Asking the AI advisor for the executive summary, fit-to-standard and Fiori mapping (grounded only in the verified facts)...');
  const ai = await aiNarrative(c, F, A, llm);
  say(c, 'Step 20 \u2014 Generating the Word deliverable...');
  const html = renderDocument(c, F, A, ai);
  const filename = `ECC_${c.sid || 'SYSTEM'}_to_S4HANA_Migration_Assessment_${c.today}.doc`;
  const text = summaryText(c, F, A, ai);
  const toolResults: any[] = [dashboard(c, F, A), { type: 'download_doc', toolName: 'eccS4MigrationAssessment', agentName: AGENT, data: { content: html, filename } }];
  for (const t of chatTables(c, F, A)) {
    toolResults.push({ type: 'mm_live_report', toolName: 'eccS4MigrationAssessment', agentName: AGENT, data: { reportTitle: t.title, summaryStats: [], columns: t.columns.map(([key, label]) => ({ key, label })), rows: t.rows, note: `${t.note} (${c.sys}, read ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`, pageSize: t.rows.length > 25 ? 25 : undefined, downloadable: true } });
  }
  return { text, toolResults };
}

function analyze(c: Ctx, F: any) {
  const counts: Map<string, number> = F.counts || new Map();
  const cc = analyzeCustomCode(F);
  const ccComplete = !!F.s4dd && F.d010Complete !== false;
  // ---- modules ----
  const progsByTable: Map<string, Set<string>> = F.used || new Map();
  const modules = MODULES.map(m => {
    const vol = cnt(counts, m.key);
    const progs = new Set<string>();
    for (const t of m.tables) for (const p of progsByTable.get(t) || []) progs.add(p);
    return { id: m.id, name: m.name, key: m.key, volume: vol, active: vol > 0, recent: F.recent?.[m.id], customPrograms: progs.size, tables: m.tables.filter(t => cnt(counts, t) > 0).map(t => `${t} ${fmt(cnt(counts, t))}`).join(', ') };
  });
  const comps: Row[] = F.cvers || [];
  const industry = comps.filter(r => /^(IS-|ECC-DIMP|INSURANCE|FI-CA|SEM-BW|EA-RETAIL|EA-PS|EA-DFPS|EA-FINSERV|IS_)/.test(r.COMPONENT));
  const vendorProducts = (F.products as Row[]).filter(p => p.INSTSTATUS === '+' && p.VENDOR && !/sap\.com/i.test(p.VENDOR));
  // ---- CVI ----
  const kna1: Row[] = F.kna1 || [], lfa1: Row[] = F.lfa1 || [];
  const custLinked = kna1.filter(k => F.custLinks?.has(k.KUNNR)).length;
  const vendLinked = lfa1.filter(l => F.vendLinks?.has(l.LIFNR)).length;
  const dupKey = (r: Row) => r.NAME1 ? `${r.NAME1.toUpperCase().replace(/[^A-Z0-9]/g, '')}|${r.PSTLZ.replace(/\s/g, '')}|${r.LAND1}` : '';
  const dups = (rows: Row[]) => { const g = countBy(rows.filter(r => dupKey(r)), dupKey); return [...g.values()].filter(n => n > 1).reduce((a, n) => a + n, 0); };
  const dq = (rows: Row[], id: string) => {
    const dupSet = new Set<string>(); const g = countBy(rows.filter(r => dupKey(r)), dupKey);
    for (const r of rows) if ((g.get(dupKey(r)) || 0) > 1) dupSet.add(r[id]);
    const issues = rows.filter(r => !r.NAME1 || !r.LAND1 || !r.PSTLZ || !r.ADRNR || dupSet.has(r[id]));
    return { total: rows.length, noName: rows.filter(r => !r.NAME1).length, noCountry: rows.filter(r => !r.LAND1).length, noPostal: rows.filter(r => !r.PSTLZ).length, noTax: rows.filter(r => !r.STCD1 && !r.STCEG).length, noAddress: rows.filter(r => !r.ADRNR).length, duplicates: dupSet.size, deletionFlag: rows.filter(r => r.LOEVM === 'X').length, blocked: rows.filter(r => r.SPERR === 'X').length, withIssue: issues.length };
  };
  const cq = dq(kna1, 'KUNNR'), vq = dq(lfa1, 'LIFNR');
  const custGroups = countBy(kna1, r => r.KTOKD || '(blank)');
  const vendGroups = countBy(lfa1, r => r.KTOKK || '(blank)');
  const tbd = new Map((F.tbd001 as Row[]).map(r => [r.KTOKD, r]));
  const tbc = new Map((F.tbc001 as Row[]).map(r => [r.KTOKK, r]));
  const tb001 = new Map((F.tb001 as Row[]).map(r => [r.BU_GROUP, r]));
  const groupMap = [
    ...[...custGroups.entries()].map(([g, n]) => { const m = tbd.get(g); return { SIDE: 'Customer', GROUP: g, RECORDS: n, BP_GROUPING: m?.BU_GROUP || '\u2014 not mapped', SAME_NUMBER: m?.XSAMENUMBER === 'X' ? 'Yes' : m ? 'No' : '', BP_RANGE_EXTERNAL: m ? (tb001.get(m.BU_GROUP)?.XEXST === 'X' ? 'Yes' : 'No') : '', STATUS: !m ? 'Gap: no BP grouping' : m.XSAMENUMBER === 'X' && tb001.get(m.BU_GROUP)?.XEXST !== 'X' ? 'Check: same number needs external BP range' : 'Mapped' }; }),
    ...[...vendGroups.entries()].map(([g, n]) => { const m = tbc.get(g); return { SIDE: 'Vendor', GROUP: g, RECORDS: n, BP_GROUPING: m?.BU_GROUP || '\u2014 not mapped', SAME_NUMBER: m?.XSAMENUMBER === 'X' ? 'Yes' : m ? 'No' : '', BP_RANGE_EXTERNAL: m ? (tb001.get(m.BU_GROUP)?.XEXST === 'X' ? 'Yes' : 'No') : '', STATUS: !m ? 'Gap: no BP grouping' : m.XSAMENUMBER === 'X' && tb001.get(m.BU_GROUP)?.XEXST !== 'X' ? 'Check: same number needs external BP range' : 'Mapped' }; })
  ].sort((a, b) => b.RECORDS - a.RECORDS);
  const unmappedRecords = groupMap.filter(g => g.STATUS.startsWith('Gap')).reduce((a, g) => a + g.RECORDS, 0);
  const custVendLinks = kna1.filter(k => k.LIFNR).length + lfa1.filter(l => l.KUNNR).length;
  // ---- custom code ----
  const tadir: Row[] = F.tadir || [];
  const byType = countBy(tadir, r => r.OBJECT);
  const local = tadir.filter(r => r.DEVCLASS.startsWith('$'));
  const masters = new Set((F.d010 as Row[] || []).map(r => r.MASTER));
  const inJobs = new Set((F.jobSteps as Row[] || []).map(r => r.PROGNAME).filter(isCustom));
  const localNames = new Set(local.map(r => `${r.OBJECT}|${r.OBJ_NAME}`));
  const classify = (m: string): { cls: string; basis: Basis; why: string } => {
    const o = objOfMaster(m);
    const sev = cc.impacted.get(m);
    if (localNames.has(`${o.type}|${o.name}`)) return { cls: 'Retire', basis: 'Inferred', why: 'Local object ($TMP package) \u2014 never transported, so not part of the productive solution' };
    if (sev === 'High') return { cls: 'Refactor / Rebuild', basis: 'Verified', why: 'Uses tables removed or replaced by views in S/4HANA' };
    if (sev === 'Medium') return { cls: 'Adapt', basis: 'Verified', why: 'Uses tables redirected/deprecated/empty in S/4HANA' };
    if (sev === 'Low') return { cls: 'Adapt (ATC)', basis: 'Verified', why: 'Uses former pool/cluster tables (check implicit sort order)' };
    if (!ccComplete) return { cls: 'Not assessed (Requires Validation)', basis: 'Requires Validation', why: 'Where-used index or S/4HANA dictionary check incomplete' };
    if (inJobs.has(m)) return { cls: 'Retain', basis: 'Verified', why: 'No S/4HANA data-model conflict found; scheduled in a background job' };
    return { cls: 'Retain (usage Requires Validation)', basis: 'Requires Validation', why: 'No S/4HANA data-model conflict found; program usage was not measured' };
  };
  const classified = [...masters].map(m => ({ m, ...objOfMaster(m), ...classify(m), sev: cc.impacted.get(m) || '' }));
  const clsCount = countBy(classified, x => x.cls);
  const programsByProg = new Map<string, Set<string>>();
  const changed = new Set(cc.changes.map(x => x.table));
  for (const r of (F.d010 as Row[] || [])) { if (!changed.has(r.TABNAME)) continue; const s = programsByProg.get(r.MASTER) || new Set(); s.add(r.TABNAME); programsByProg.set(r.MASTER, s); }
  const impactedList = classified.filter(x => x.sev).map(x => ({ OBJECT: `${x.type} ${x.name}`, CLASS: x.cls, SEVERITY: x.sev, TABLES: [...(programsByProg.get(x.m) || [])].slice(0, 8).join(', '), BASIS: x.basis })).sort((a, b) => ({ High: 3, Medium: 2, Low: 1 } as any)[b.SEVERITY] - ({ High: 3, Medium: 2, Low: 1 } as any)[a.SEVERITY]);
  const progNames = new Set(tadir.filter(r => r.OBJECT === 'PROG').map(r => r.OBJ_NAME));
  const fugr = new Set(tadir.filter(r => r.OBJECT === 'FUGR').map(r => `SAPL${r.OBJ_NAME}`));
  const orphanTcodes = (F.ztcodes as Row[] || []).filter(t => t.PGMNA && isCustom(t.PGMNA) && !progNames.has(t.PGMNA) && !fugr.has(t.PGMNA) && !masters.has(t.PGMNA));
  const appendRisk = (F.appends as Row[] || []).map(a => ({ APPEND: a.TABNAME, TABLE: a.SQLTAB, CHANGE: cc.changes.find(x => x.table === a.SQLTAB)?.kind || '' })).filter(a => a.TABLE);
  const appendsOnChanged = appendRisk.filter(a => a.CHANGE);
  const createdPerYear = [...countBy(tadir.filter(r => /^\d{8}$/.test(r.CREATED_ON) && r.CREATED_ON !== '00000000'), r => r.CREATED_ON.slice(0, 4)).entries()].sort();
  // ---- integration ----
  const rfcByType = countBy(F.rfcdes as Row[] || [], r => `${r.RFCTYPE} \u2014 ${r.TYPE_TEXT}`);
  const idocs: Row[] = F.edidc || [];
  const errStatus = (s: string) => ['02', '04', '05', '25', '26', '29', '51', '56', '60', '61', '63', '65', '66', '69'].includes(s);
  const idocByMsg = new Map<string, { MESTYP: string; DIRECTION: string; TOTAL: number; ERRORS: number; LAST_ERROR: string }>();
  for (const r of idocs) {
    const k = `${r.MESTYP}|${r.DIRECT}`;
    const e = idocByMsg.get(k) || { MESTYP: r.MESTYP, DIRECTION: r.DIRECT === '1' ? 'Outbound' : 'Inbound', TOTAL: 0, ERRORS: 0, LAST_ERROR: '' };
    e.TOTAL++; if (errStatus(r.STATUS)) { e.ERRORS++; e.LAST_ERROR = `${r.STATUS} ${F.idocStatusText?.get(r.STATUS) || ''}`.trim(); }
    idocByMsg.set(k, e);
  }
  const msgNotInS4 = F.s4MsgTypes ? (F.mestyps as string[]).filter(m => !F.s4MsgTypes.has(m)) : [];
  const partnerProfiles = [
    ...countBy(F.edp13 as Row[] || [], r => r.MESTYP).entries()].map(([m, n]) => ({ MESTYP: m, DIRECTION: 'Outbound', PROFILES: n }))
    .concat([...countBy(F.edp21 as Row[] || [], r => r.MESTYP).entries()].map(([m, n]) => ({ MESTYP: m, DIRECTION: 'Inbound', PROFILES: n })));
  const interfaces = partnerProfiles.map(p => {
    const traffic = idocByMsg.get(`${p.MESTYP}|${p.DIRECTION === 'Outbound' ? '1' : '2'}`);
    const inS4 = F.s4MsgTypes ? F.s4MsgTypes.has(p.MESTYP) : null;
    const custom = isCustom(p.MESTYP);
    const cls = inS4 === false ? (custom ? 'Modify (custom message type: re-create/transport, check segments)' : 'Replace (message type not in S/4HANA)') : !traffic ? 'Retire candidate (no IDoc traffic in 24 months) \u2014 Requires Validation' : traffic.ERRORS ? 'Retain + fix errors (or move to API/Integration Suite)' : 'Retain (supported in S/4HANA)';
    return { ...p, IDOCS_24M: traffic?.TOTAL || 0, ERRORS_24M: traffic?.ERRORS || 0, IN_S4: inS4 === null ? 'Requires Validation' : inS4 ? 'Yes' : 'No', CLASSIFICATION: cls };
  }).sort((a, b) => b.IDOCS_24M - a.IDOCS_24M || b.PROFILES - a.PROFILES);
  // ---- security ----
  const users: Row[] = F.users || [];
  const today = c.today;
  const isLocked = (u: Row) => n0(u.UFLAG) !== 0;
  const expired = (u: Row) => /^\d{8}$/.test(u.GLTGB) && u.GLTGB !== '00000000' && u.GLTGB < today;
  const activeUsers = users.filter(u => !isLocked(u) && !expired(u));
  const sapAllUsers = new Set((F.sapAll as Row[] || []).map(r => r.BNAME));
  const activeDialog = activeUsers.filter(u => u.USTYP === 'A');
  const dialogSapAll = activeDialog.filter(u => sapAllUsers.has(u.BNAME));
  const dormant = activeDialog.filter(u => !u.TRDAT || u.TRDAT === '00000000' || u.TRDAT < addDays(today, -180));
  const byUserType = countBy(users, u => `${u.USTYP} \u2014 ${u.TYPE_TEXT}`);
  // ---- finance / logistics ----
  const valAreas: Row[] = F.valAreas || [];
  const mlActive = valAreas.filter(v => v.MLBWA === 'X').length;
  const newGlActive = F.newGl?.ACTIVE === 'X';
  const s4Has = (t: string) => (F.s4Successors as Row[] | undefined)?.some(r => r.TABNAME === t);
  // ---- scores (verified ratios, equal weights) ----
  const dims: { area: string; score: number | null; formula: string; inputs: string }[] = [];
  const add = (area: string, num: number, den: number, formula: string, inputs: string) => dims.push({ area, score: den > 0 ? Math.round(num / den * 100) : null, formula, inputs });
  const ccComplete2 = ccComplete;
  if (ccComplete2) add('Custom code compatibility', masters.size - cc.impacted.size, masters.size, 'custom programs without S/4HANA data-model conflicts \u00f7 custom programs analysed', `${fmt(masters.size - cc.impacted.size)} of ${fmt(masters.size)}`);
  else dims.push({ area: 'Custom code compatibility', score: null, formula: 'not scored: the where-used index or the S/4HANA dictionary check could not be read completely (Requires Validation)', inputs: `${fmt(masters.size)} programs read` });
  add('Business Partner / CVI', custLinked + vendLinked, kna1.length + lfa1.length, 'customers + vendors already linked to a BP (CVI_CUST_LINK/CVI_VEND_LINK) \u00f7 all customers + vendors', `${fmt(custLinked + vendLinked)} of ${fmt(kna1.length + lfa1.length)}`);
  add('Master data quality', kna1.length + lfa1.length - cq.withIssue - vq.withIssue, kna1.length + lfa1.length, 'customers + vendors without a detected issue (duplicate, missing name/country/postal code/address) \u00f7 all', `${fmt(cq.withIssue + vq.withIssue)} records with issues`);
  dims.push({ area: 'Finance data model', score: valAreas.length ? Math.round((newGlActive ? 50 : 0) + 50 * mlActive / valAreas.length) : null, formula: '50 if New G/L is active + 50 \u00d7 valuation areas with Material Ledger active \u00f7 all valuation areas', inputs: `New G/L ${newGlActive ? 'active' : 'not active'}; ML active in ${mlActive} of ${valAreas.length} valuation areas` });
  if (F.s4MsgTypes) add('Interfaces (IDoc)', (F.mestyps as string[]).length - msgNotInS4.length, (F.mestyps as string[]).length, 'message types in use that exist in S/4HANA \u00f7 message types in use', `${msgNotInS4.length} of ${(F.mestyps as string[]).length} not in S/4HANA`);
  add('Security (least privilege)', activeDialog.length - dialogSapAll.length, activeDialog.length, 'active dialog users without SAP_ALL/SAP_NEW \u00f7 active dialog users', `${dialogSapAll.length} of ${activeDialog.length} hold SAP_ALL/SAP_NEW`);
  if (cc.dbTables && ccComplete) add('Clean core (released APIs)', cc.released, cc.dbTables, 'SAP tables/views read by custom code that are released (C1) in S/4HANA \u00f7 SAP tables/views read by custom code', `${fmt(cc.released)} of ${fmt(cc.dbTables)} released`);
  const scored = dims.filter(d => d.score !== null);
  const overall = scored.length ? Math.round(scored.reduce((a, d) => a + (d.score as number), 0) / scored.length) : null;
  // ---- approach scoring ----
  const impactShare = masters.size ? cc.impacted.size / masters.size : 0;
  const dqScore = dims.find(d => d.area === 'Master data quality')?.score ?? 50;
  const cleanCore = dims.find(d => d.area.startsWith('Clean core'))?.score ?? 0;
  const clamp = (n: number) => Math.max(1, Math.min(5, Math.round(n)));
  const bfCustom = clamp(5 - impactShare * 4);
  const heavy = masters.size > 5000 || (F.adiraccess || []).length > 200;
  const approaches = [
    { APPROACH: 'System Conversion (Brownfield)', COST: 4, COMPLEXITY: heavy ? 2 : 3, DURATION: 4, CUSTOM_CODE: bfCustom, DATA_QUALITY: dqScore >= 90 ? 4 : dqScore >= 75 ? 3 : 2, DISRUPTION: 4, CLEAN_CORE: cleanCore >= 50 ? 3 : 2 },
    { APPROACH: 'New Implementation (Greenfield)', COST: 2, COMPLEXITY: 3, DURATION: 2, CUSTOM_CODE: 5, DATA_QUALITY: 5, DISRUPTION: 2, CLEAN_CORE: 5 },
    { APPROACH: 'Selective Data Transition', COST: 3, COMPLEXITY: (F.companyCodes || []).length > 20 ? 2 : 3, DURATION: 3, CUSTOM_CODE: clamp(bfCustom + 1), DATA_QUALITY: 4, DISRUPTION: 3, CLEAN_CORE: 4 },
    { APPROACH: 'Phased (by company code / module)', COST: 3, COMPLEXITY: 2, DURATION: 2, CUSTOM_CODE: bfCustom, DATA_QUALITY: 3, DISRUPTION: 4, CLEAN_CORE: 3 }
  ].map(a => ({ ...a, TOTAL: a.COST + a.COMPLEXITY + a.DURATION + a.CUSTOM_CODE + a.DATA_QUALITY + a.DISRUPTION + a.CLEAN_CORE }));
  const best = [...approaches].sort((a, b) => b.TOTAL - a.TOTAL)[0];
  // ---- findings ----
  const findings: Finding[] = [];
  let n = 0;
  const f = (x: Omit<Finding, 'id'>) => findings.push({ id: `F${String(++n).padStart(2, '0')}`, ...x });
  const notLinked = kna1.length + lfa1.length - custLinked - vendLinked;
  if (kna1.length + lfa1.length) f({ area: 'Business Partner / CVI', finding: `${fmt(notLinked)} customers/vendors are not yet synchronized to a Business Partner`, evidence: `KNA1 ${fmt(kna1.length)} (linked ${fmt(custLinked)}), LFA1 ${fmt(lfa1.length)} (linked ${fmt(vendLinked)}) via CVI_CUST_LINK/CVI_VEND_LINK`, s4Impact: 'The Business Partner is the only master-data object for customers and vendors in S/4HANA; system conversion requires every customer and vendor to be synchronized first', recommendation: 'Run CVI synchronization (MDS_LOAD_COCKPIT) after cleansing and completing the mapping', action: 'Complete BP grouping/number-range mapping, cleanse, synchronize, reconcile', owner: 'Master Data / Finance & Logistics', dependency: 'Account-group mapping, data cleansing', complexity: notLinked > 5000 ? 'High' : notLinked > 500 ? 'Medium' : 'Low', priority: 'P1', risk: notLinked ? 'Critical' : 'Low', basis: 'Verified' });
  if (unmappedRecords) f({ area: 'Business Partner / CVI', finding: `${groupMap.filter(g => g.STATUS.startsWith('Gap')).length} account groups (${fmt(unmappedRecords)} records) have no BP grouping assignment`, evidence: 'KNA1-KTOKD / LFA1-KTOKK in use vs TBD001 / TBC001', s4Impact: 'CVI cannot create Business Partners for unmapped account groups', recommendation: 'Define BP groupings and number ranges and assign every account group in use', action: 'Maintain CVI customizing (account group \u2192 BP grouping)', owner: 'Master Data', dependency: 'Number-range concept', complexity: 'Medium', priority: 'P1', risk: 'High', basis: 'Verified' });
  if (cq.duplicates + vq.duplicates) f({ area: 'Master data quality', finding: `${fmt(cq.duplicates + vq.duplicates)} customer/vendor records are potential duplicates (same name, postal code and country)`, evidence: `Customers ${fmt(cq.duplicates)}, vendors ${fmt(vq.duplicates)} (KNA1/LFA1)`, s4Impact: 'Duplicates become duplicate Business Partners', recommendation: 'Review and merge or block duplicates before CVI synchronization', action: 'Duplicate clean-up', owner: 'Master Data', dependency: 'Business owner sign-off', complexity: 'Medium', priority: 'P2', risk: cq.duplicates + vq.duplicates > 500 ? 'High' : 'Medium', basis: 'Verified' });
  if (cq.noAddress + vq.noAddress + cq.noPostal + vq.noPostal) f({ area: 'Master data quality', finding: `${fmt(cq.noPostal + vq.noPostal)} records without postal code, ${fmt(cq.noAddress + vq.noAddress)} without central address, ${fmt(cq.noTax + vq.noTax)} without any tax number`, evidence: 'KNA1/LFA1 PSTLZ, ADRNR, STCD1, STCEG', s4Impact: 'BP address/tax validations can reject records during synchronization', recommendation: 'Cleanse addresses and tax data; check country-specific postal-code rules', action: 'Data cleansing', owner: 'Master Data', dependency: '', complexity: 'Medium', priority: 'P2', risk: 'Medium', basis: 'Verified' });
  if (custVendLinks) f({ area: 'Business Partner / CVI', finding: `${fmt(custVendLinks)} customer\u2194vendor cross-references exist`, evidence: 'KNA1-LIFNR / LFA1-KUNNR', s4Impact: 'Linked customer and vendor should become one Business Partner with both roles', recommendation: 'Decide the leading record and map both roles to one BP', action: 'Define CVI contact/relationship handling', owner: 'Master Data', dependency: '', complexity: 'Low', priority: 'P2', risk: 'Medium', basis: 'Verified' });
  if (valAreas.length && mlActive < valAreas.length) f({ area: 'Finance', finding: `Material Ledger is active in ${mlActive} of ${valAreas.length} valuation areas`, evidence: 'T001K-MLBWA', s4Impact: 'Material Ledger is mandatory for inventory valuation in S/4HANA; it is activated during conversion for all valuation areas', recommendation: 'Plan ML activation, migration of material prices and valuation reconciliation', action: 'ML migration design + reconciliation', owner: 'FI/CO', dependency: 'Period close before conversion', complexity: valAreas.length - mlActive > 50 ? 'High' : 'Medium', priority: 'P1', risk: 'High', basis: 'Verified' });
  if (!newGlActive) f({ area: 'Finance', finding: 'New General Ledger is not active', evidence: 'FAGL_ACTIVEC-ACTIVE', s4Impact: 'All postings move to the Universal Journal (ACDOCA); classic G/L requires a ledger migration', recommendation: 'Design ledger/currency setup for the Universal Journal before conversion', action: 'Ledger migration design', owner: 'FI/CO', dependency: '', complexity: 'High', priority: 'P1', risk: 'High', basis: 'Verified' });
  else f({ area: 'Finance', finding: `New G/L is active${F.newGl?.SPLITMETHD ? ` with document splitting method ${F.newGl.SPLITMETHD}` : ''}; ${(F.ledgers as Row[]).filter(l => l.TAB === 'FAGLFLEXT').length} ledgers post to FAGLFLEXT`, evidence: 'FAGL_ACTIVEC, T881', s4Impact: `Ledgers, totals tables (GLT0 ${fmt(cnt(counts, 'GLT0'))} rows, FAGLFLEXT ${fmt(cnt(counts, 'FAGLFLEXT'))} rows) and CO line items merge into ACDOCA${s4Has('ACDOCA') ? ' (ACDOCA verified in the S/4HANA system)' : ''}`, recommendation: 'Reconcile ledgers, open items and balances before and after the Universal Journal migration', action: 'Finance data migration + reconciliation', owner: 'FI/CO', dependency: 'Period close', complexity: 'High', priority: 'P1', risk: 'High', basis: 'Verified' });
  if (cnt(counts, 'KNKK')) f({ area: 'Finance', finding: `Classic credit management in use (${fmt(cnt(counts, 'KNKK'))} credit records)`, evidence: `KNKK ${fmt(cnt(counts, 'KNKK'))}, UKMBP_CMS ${fmt(cnt(counts, 'UKMBP_CMS'))}`, s4Impact: `FI-AR credit management is replaced by SAP Credit Management (FSCM)${s4Has('UKMBP_CMS_SGM') ? ' (UKMBP_CMS_SGM verified in S/4HANA)' : ''}`, recommendation: 'Migrate credit limits and credit control areas to SAP Credit Management', action: 'Credit management migration', owner: 'FI/SD', dependency: 'BP/CVI', complexity: 'Medium', priority: 'P2', risk: 'High', basis: 'Verified' });
  if (cnt(counts, 'LTAK')) f({ area: 'Logistics', finding: `LE-WM in use: ${F.warehouses ?? '?'} warehouse numbers, ${fmt(cnt(counts, 'LTAK'))} transfer orders`, evidence: 'T300, LTAK, LQUA', s4Impact: 'LE-WM is not the target warehouse solution in S/4HANA (compatibility scope); EWM is the strategic successor', recommendation: 'Decide between embedded/decentral EWM and interim compatibility use', action: 'Warehouse strategy decision', owner: 'Logistics', dependency: 'Licensing', complexity: 'High', priority: 'P1', risk: 'High', basis: 'Verified' });
  if (cnt(counts, 'MKPF')) f({ area: 'Logistics', finding: `${fmt(cnt(counts, 'MKPF'))} material document headers / ${fmt(cnt(counts, 'MSEG'))} items will move to MATDOC`, evidence: 'MKPF, MSEG', s4Impact: `Inventory data model changes to MATDOC${s4Has('MATDOC') ? ' (verified in S/4HANA)' : ''}; MSEG/MKPF reads are redirected to compatibility views`, recommendation: 'Archive old material documents to reduce conversion runtime; adapt custom code that writes to MSEG/MKPF', action: 'Archiving + custom-code adaptation', owner: 'MM / ABAP', dependency: '', complexity: 'Medium', priority: 'P2', risk: 'Medium', basis: 'Verified' });
  if (cnt(counts, 'NAST')) f({ area: 'Output management', finding: `${fmt(cnt(counts, 'NAST'))} NAST output records; ${(F.outputForms || []).length} output types use custom programs/forms`, evidence: 'NAST, TNAPR', s4Impact: 'S/4HANA output management (BRF+/Adobe Forms) is the target; NAST remains available for compatibility', recommendation: 'Decide per application which output framework to use; re-design custom forms in Adobe Forms where needed', action: 'Output management design', owner: 'SD/MM/FI', dependency: '', complexity: 'Medium', priority: 'P2', risk: 'Medium', basis: 'Verified' });
  if (F.matnrLenEcc && F.matnrLenS4 && n0(F.matnrLenEcc) !== n0(F.matnrLenS4)) f({ area: 'Logistics', finding: `Material number length changes from ${n0(F.matnrLenEcc)} (ECC) to ${n0(F.matnrLenS4)} (S/4HANA)`, evidence: 'DD03L MARA-MATNR in ECC and S/4HANA', s4Impact: 'Custom code, interfaces and forms that assume 18-character material numbers must be checked', recommendation: 'Run the ATC material-number checks and review interfaces', action: 'Custom code + interface review', owner: 'ABAP / Integration', dependency: '', complexity: 'Medium', priority: 'P2', risk: 'Medium', basis: 'Verified' });
  const hi = classified.filter(x => x.sev === 'High').length, me = classified.filter(x => x.sev === 'Medium').length, lo = classified.filter(x => x.sev === 'Low').length;
  if (!ccComplete) f({ area: 'Custom code', finding: 'The custom-code impact could not be determined completely', evidence: c.errors.filter(e => /D010TAB|S\/4HANA dictionary/.test(e.step)).map(e => `${e.step}: ${e.error}`).join('; ') || 'S/4HANA reference not available', s4Impact: 'Unknown share of custom code may fail after conversion', recommendation: 'Run ATC with the S/4HANA readiness check variant (or the SAP Readiness Check custom-code analysis)', action: 'Custom-code analysis via ATC', owner: 'ABAP / Development', dependency: '', complexity: 'Medium', priority: 'P1', risk: 'High', basis: 'Requires Validation' });
  if (cc.impacted.size) f({ area: 'Custom code', finding: `${fmt(cc.impacted.size)} of ${fmt(masters.size)} custom programs use tables that change in S/4HANA (${fmt(hi)} high, ${fmt(me)} medium, ${fmt(lo)} low)`, evidence: `D010TAB where-used of custom programs vs S/4HANA DD02L/ARS (${fmt(cc.changes.length)} affected tables)`, s4Impact: 'Programs fail or behave differently after conversion (removed tables, writes to views, redirected reads)', recommendation: 'Run ATC with the S/4HANA readiness check variant; fix high findings first; retire unused code', action: 'Custom-code remediation', owner: 'ABAP / Development', dependency: 'Usage analysis (SCMON/UPL)', complexity: hi > 500 ? 'High' : 'Medium', priority: 'P1', risk: hi ? 'Critical' : 'High', basis: 'Verified' });
  if (local.length) f({ area: 'Custom code', finding: `${fmt(local.length)} custom objects are local ($TMP) objects`, evidence: 'TADIR-DEVCLASS', s4Impact: 'Local objects are not transported and add noise to remediation', recommendation: 'Exclude/delete local objects before the custom-code analysis', action: 'Clean-up', owner: 'ABAP / Development', dependency: '', complexity: 'Low', priority: 'P3', risk: 'Low', basis: 'Verified' });
  const mods = (F.adiraccess || []).length;
  if (mods) f({ area: 'Modifications', finding: `${fmt(mods)} SAP objects are registered as modified (SSCR keys), ${fmt((F.smodilog || []).length)} modification-log entries`, evidence: 'ADIRACCESS, SMODILOG', s4Impact: 'Every modification must be re-checked in SPDD/SPAU during conversion and blocks a clean core', recommendation: 'Return to standard where possible; re-implement remaining needs with BAdIs/extensibility', action: 'Modification clean-up', owner: 'ABAP / Development', dependency: '', complexity: mods > 200 ? 'High' : 'Medium', priority: 'P1', risk: 'High', basis: 'Verified' });
  if (appendsOnChanged.length) f({ area: 'Custom code', finding: `${appendsOnChanged.length} append structures extend tables that change in S/4HANA`, evidence: appendsOnChanged.slice(0, 6).map(a => `${a.APPEND}\u2192${a.TABLE}`).join(', '), s4Impact: 'Custom fields on changed tables must be moved to the new data model (e.g. MATDOC/ACDOCA extensions)', recommendation: 'Re-create the fields with the S/4HANA extensibility for the new tables', action: 'DDIC adaptation', owner: 'ABAP / Development', dependency: '', complexity: 'Medium', priority: 'P1', risk: 'High', basis: 'Verified' });
  if (msgNotInS4.length) f({ area: 'Integration', finding: `${msgNotInS4.length} IDoc message types in use do not exist in the S/4HANA system`, evidence: msgNotInS4.slice(0, 10).join(', '), s4Impact: 'Interfaces using them stop working after conversion unless re-created or replaced', recommendation: 'Transport custom message types; replace obsolete ones with S/4HANA APIs', action: 'Interface remediation', owner: 'Integration', dependency: 'Partner systems', complexity: 'Medium', priority: 'P1', risk: 'High', basis: 'Verified' });
  const idocErrors = [...idocByMsg.values()].reduce((a, x) => a + x.ERRORS, 0);
  if (idocErrors) f({ area: 'Integration', finding: `${fmt(idocErrors)} IDocs in error status in the last 24 months`, evidence: 'EDIDC (CREDAT within 24 months), TEDS2', s4Impact: 'Open error IDocs must be reprocessed or closed before cutover', recommendation: 'Clean up error IDocs; define interface monitoring for S/4HANA', action: 'IDoc clean-up', owner: 'Integration', dependency: '', complexity: 'Low', priority: 'P2', risk: 'Medium', basis: 'Verified' });
  if (dialogSapAll.length) f({ area: 'Security', finding: `${dialogSapAll.length} of ${activeDialog.length} active dialog users hold SAP_ALL/SAP_NEW`, evidence: 'UST04, USR02', s4Impact: 'Excessive access is carried into S/4HANA and violates least privilege', recommendation: 'Redesign roles (PFCG + Fiori catalogs) and remove SAP_ALL from dialog users', action: 'Role redesign', owner: 'Security', dependency: 'Fiori role design', complexity: 'Medium', priority: 'P1', risk: dialogSapAll.length > 20 ? 'Critical' : 'High', basis: 'Verified' });
  if (dormant.length) f({ area: 'Security', finding: `${dormant.length} active dialog users have not logged on for 180 days or never`, evidence: 'USR02-TRDAT', s4Impact: 'Dormant accounts increase migration and licence scope', recommendation: 'Lock or delete dormant users before migration', action: 'User clean-up', owner: 'Security', dependency: '', complexity: 'Low', priority: 'P2', risk: 'Medium', basis: 'Verified' });
  if (/MSS|ORA|DB6|DB2|ADA|SYB/i.test(F.info?.RFCDBSYS || '')) f({ area: 'Basis / HANA', finding: `Database is ${F.info.RFCDBSYS} on ${F.info.RFCOPSYS || 'unknown OS'}${F.dbReservedKb ? `, about ${fmt(Math.round(F.dbReservedKb / 1048576))} GB reserved` : ''}`, evidence: `RFC_SYSTEM_INFO${F.dbReservedKb ? ', MSSDBSTATT' : ''}`, s4Impact: 'S/4HANA runs only on SAP HANA: a database migration (SUM with DMO) is required', recommendation: 'Size HANA (quick sizer / sizing report), archive before migration, plan SUM DMO', action: 'HANA sizing + DMO planning', owner: 'Basis', dependency: 'Archiving', complexity: 'High', priority: 'P1', risk: 'High', basis: 'Verified' });
  if (industry.length || vendorProducts.length) f({ area: 'Basis / HANA', finding: `${industry.length} industry components and ${vendorProducts.length} non-SAP add-on products are installed`, evidence: `CVERS (${industry.slice(0, 6).map(r => r.COMPONENT).join(', ')}${industry.length > 6 ? ', ...' : ''}), PRDVERS`, s4Impact: 'Each add-on/industry solution needs an S/4HANA-compatible version or uninstallation before conversion', recommendation: 'Check every add-on in the Maintenance Planner and with the vendor', action: 'Add-on compatibility check', owner: 'Basis', dependency: 'Vendor roadmaps', complexity: 'High', priority: 'P1', risk: 'High', basis: 'Requires Validation' });
  if ((F.businessFunctions || []).length) f({ area: 'Basis / HANA', finding: `${F.businessFunctions.length} business functions are active`, evidence: 'SFW_ACTIVE_B2', s4Impact: 'Business functions that are not compatible with the target release block the conversion', recommendation: 'Validate the list with the SAP Readiness Check / Maintenance Planner', action: 'Business function check', owner: 'Basis', dependency: '', complexity: 'Medium', priority: 'P2', risk: 'Medium', basis: 'Requires Validation' });
  const usageTables: string[] = F.usageTables || [];
  if (!usageTables.length || !F.workload?.available) f({ area: 'Usage data', finding: `Usage statistics are incomplete: ${usageTables.length ? `usage tables ${usageTables.join(', ')} exist` : 'no SCMON/SUSG usage tables exist'}; ST03N workload for ${F.workload?.month || 'last month'}: ${F.workload?.available ? 'available' : `not available (${F.workload?.message || 'no data'})`}`, evidence: 'DD02L (SCMON_DATA, SCMON_PROG, SUSG_PROG, SUSG_DATA), SWNC_COLLECTOR_GET_AGGREGATES', s4Impact: 'Unused code cannot be retired with evidence; Fiori and test scope cannot be ranked by usage', recommendation: 'Activate SCMON (or UPL) for at least one business cycle before remediation scoping', action: 'Activate usage monitoring', owner: 'Basis / ABAP', dependency: '', complexity: 'Low', priority: 'P1', risk: 'Medium', basis: 'Verified' });
  if (orphanTcodes.length) f({ area: 'Custom code', finding: `${orphanTcodes.length} custom transactions point to programs that do not exist`, evidence: 'TSTC vs TADIR/D010TAB', s4Impact: 'Dead transactions add noise to security and Fiori design', recommendation: 'Delete orphan transactions', action: 'Clean-up', owner: 'ABAP / Security', dependency: '', complexity: 'Low', priority: 'P3', risk: 'Low', basis: 'Verified' });
  if (F.info?.RFCCHARTYP) f({ area: 'Basis / HANA', finding: `System code page ${F.info.RFCCHARTYP}${F.codepage?.CPCOMMENT ? ` (${F.codepage.CPCOMMENT})` : ''}`, evidence: 'RFC_SYSTEM_INFO-RFCCHARTYP, TCP00', s4Impact: /unicode/i.test(F.codepage?.CPCOMMENT || '') ? 'Unicode prerequisite for S/4HANA is met' : 'S/4HANA requires a Unicode system; a Unicode conversion is needed first', recommendation: /unicode/i.test(F.codepage?.CPCOMMENT || '') ? 'No action' : 'Plan the Unicode conversion (can be combined with DMO)', action: '', owner: 'Basis', dependency: '', complexity: 'Low', priority: /unicode/i.test(F.codepage?.CPCOMMENT || '') ? 'P3' : 'P1', risk: /unicode/i.test(F.codepage?.CPCOMMENT || '') ? 'Low' : 'Critical', basis: 'Verified' });
  const rr: Record<Risk, number> = { Critical: 4, High: 3, Medium: 2, Low: 1 };
  findings.sort((a, b) => a.priority.localeCompare(b.priority) || rr[b.risk] - rr[a.risk]);
  return { modules, industry, vendorProducts, cq, vq, custLinked, vendLinked, groupMap, custVendLinks, cc, byType, local, masters, classified, clsCount, impactedList, orphanTcodes, appendRisk, appendsOnChanged, createdPerYear, rfcByType, idocByMsg, msgNotInS4, interfaces, users, activeUsers, activeDialog, dialogSapAll, dormant, byUserType, sapAllUsers, mlActive, valAreas, newGlActive, dims, overall, approaches, best, findings, inJobs, impactShare, s4Has };
}
type An = ReturnType<typeof analyze>;

// ---------- AI narrative (grounded in verified facts only) ----------
async function aiNarrative(c: Ctx, F: any, A: An, llm: MigLlm): Promise<any> {
  const digest = {
    system: { sid: c.sid, client: c.client, release: F.info?.RFCSAPRL, kernel: F.info?.RFCKERNRL, db: F.info?.RFCDBSYS, os: F.info?.RFCOPSYS, sap_appl: (F.cvers || []).find((r: Row) => r.COMPONENT === 'SAP_APPL')?.RELEASE, ehp: (F.products || []).filter((p: Row) => p.INSTSTATUS === '+' && /EHP/i.test(p.NAME)).map((p: Row) => p.NAME), db_size_gb: F.dbReservedKb ? Math.round(F.dbReservedKb / 1048576) : null },
    org: { clients: (F.clients || []).length, company_codes: (F.companyCodes || []).length, plants: (F.plants || []).length, sales_orgs: (F.salesOrgs || []).length, purchasing_orgs: (F.purchOrgs || []).length, controlling_areas: (F.coAreas || []).length, currencies: [...new Set((F.companyCodes || []).map((r: Row) => r.WAERS))].slice(0, 30) },
    active_modules: A.modules.filter(m => m.active).map(m => ({ module: m.name, volume_table: m.key, records: m.volume, last_12_months: m.recent ?? null, custom_programs_reading_module_tables: m.customPrograms, tables: m.tables })),
    industry_components: A.industry.map(r => r.COMPONENT), non_sap_products: A.vendorProducts.map(p => p.DESCRIPT),
    cvi: { customers: A.cq.total, vendors: A.vq.total, linked_customers: A.custLinked, linked_vendors: A.vendLinked, duplicates: A.cq.duplicates + A.vq.duplicates, unmapped_groups: A.groupMap.filter(g => g.STATUS.startsWith('Gap')).map(g => `${g.SIDE} ${g.GROUP}`) },
    finance: { new_gl_active: A.newGlActive, ml_active_valuation_areas: A.mlActive, valuation_areas: A.valAreas.length, classic_credit_records: cnt(F.counts, 'KNKK') },
    custom_code: { programs_analysed: A.masters.size, impacted: A.cc.impacted.size, by_class: Object.fromEntries(A.clsCount), top_changed_tables: A.cc.changes.slice(0, 15).map(x => `${x.table}: ${x.kind} (${x.programs} programs)`), objects_by_type: Object.fromEntries([...A.byType.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20)), modifications: (F.adiraccess || []).length, custom_tcodes: (F.ztcodes || []).length, custom_rfc_fms: (F.rfcFms || []).length },
    interfaces: { rfc_destinations: (F.rfcdes || []).length, partner_profiles_out: (F.edp13 || []).length, partner_profiles_in: (F.edp21 || []).length, message_types_not_in_s4: A.msgNotInS4 },
    scores: A.dims.map(d => ({ area: d.area, score: d.score })), overall: A.overall, recommended_approach: A.best.APPROACH,
    findings: A.findings.map(x => `${x.risk}: ${x.finding}`)
  };
  const sys = `You are a senior SAP ECC to S/4HANA migration architect (functional, technical, clean-core, data migration, security, integration, Basis). You write for an executive-quality assessment of ${c.sys}. Use ONLY the verified facts provided. Never invent objects, volumes, SAP note numbers, Fiori app IDs or customer-specific processes. When you are not certain a standard S/4HANA capability or app exists, write "Requires Validation". Return JSON only.`;
  const prompt = `Verified facts (read live, read-only):\n${JSON.stringify(digest).slice(0, 30000)}\n\nReturn JSON with keys:\n` +
    `executiveSummary: 3 short paragraphs (current landscape, readiness and key risks, recommended approach and next steps) quoting the exact numbers.\n` +
    `keyMessages: 5 one-sentence messages for executives.\n` +
    `fitToStandard: one row per ACTIVE module in the facts (only those), each {module, currentProcess (business process evidenced by the volume table), currentCustomization (quote custom_programs_reading_module_tables and any related facts), s4Standard (S/4HANA standard capability), fitGap (Fit | Partial Fit | Gap | Requires Validation), recommendedProcess, configuration, customization (prefer standard/Fiori/key-user extensibility before custom), migrationImpact, priority (High|Medium|Low)}.\n` +
    `fioriStrategy: up to 12 rows {area, eccTransactions (standard ECC transactions of that active area), fioriApproach (S/4HANA Fiori app name or "Requires Validation"), note}.\n` +
    `approachRationale: one paragraph explaining why ${A.best.APPROACH} scores highest given the facts, and when another approach would be preferable.`;
  try {
    const raw = await llm(sys, prompt, true);
    return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  } catch (e) {
    c.errors.push({ step: 'AI narrative', error: errText(e).slice(0, 200) });
    return null;
  }
}

// ---------- Word document ----------
function renderDocument(c: Ctx, F: any, A: An, ai: any): string {
  const counts: Map<string, number> = F.counts || new Map();
  const H: string[] = [];
  const h1 = (id: string, t: string) => H.push(`<h1 id="${id}">${esc(t)}</h1>`);
  const h2 = (t: string) => H.push(`<h2>${esc(t)}</h2>`);
  const p = (t: string) => H.push(`<p>${t}</p>`);
  const note = (t: string) => H.push(`<p class="n">${t}</p>`);
  const sections = ['Executive Summary', 'Current ECC Landscape', 'Migration Readiness Score', 'Fit-to-Standard Analysis', 'Business Partner / CVI Readiness', 'Simplification Assessment', 'Functional Module Findings', 'Custom Code Assessment', 'Clean Core Assessment', 'BTP Opportunities', 'Data Migration Strategy', 'Integration Assessment', 'Fiori Strategy', 'Security / GRC', 'Basis / HANA Readiness', 'Testing Strategy', 'Cutover Strategy', 'Risk Register', 'Recommended Migration Approach', 'Effort / Complexity Assessment', 'Prioritized Remediation Backlog', 'Migration Roadmap', 'Appendix \u2014 Evidence, Method and Limitations'];
  const sid = (i: number) => `s${i + 1}`;
  const crit = A.findings.filter(f => f.risk === 'Critical').length, high = A.findings.filter(f => f.risk === 'High').length;
  const sapAppl = (F.cvers || []).find((r: Row) => r.COMPONENT === 'SAP_APPL');
  const ehp = (F.products || []).filter((p: Row) => p.INSTSTATUS === '+' && /EHP\d/i.test(p.NAME)).map((p: Row) => p.NAME);
  const s4rel = (F.s4Release || []).map((r: Row) => `${r.COMPONENT} ${r.RELEASE}`).join(', ');

  H.push(`<div class="cover"><p class="ct">SAP ECC \u2192 SAP S/4HANA</p><p class="ct2">Fit-to-Standard &amp; Migration Assessment</p><p>System <b>${esc(c.sys)}</b> &middot; ECC date ${esc(fd(c.today))} &middot; generated ${esc(new Date().toISOString().slice(0, 16).replace('T', ' '))} UTC</p><p>Target data-model reference: <b>${esc(c.s4 ? `connected S/4HANA system ${c.s4.label}${s4rel ? ` (${s4rel})` : ''}` : 'not available')}</b></p><p class="n">All discovery was read-only. Legend: ${badge('Verified')} = read live from ECC or the connected S/4HANA system; ${badge('Inferred')} = rule-based or AI-derived from verified facts; ${badge('Requires Validation')} = could not be verified from either system.</p></div>`);
  H.push(`<h1>Contents</h1><ol>${sections.map((s, i) => `<li><a href="#${sid(i)}">${esc(s)}</a></li>`).join('')}</ol>`);

  // 1 Executive summary
  h1(sid(0), '1. Executive Summary');
  H.push(tiles([
    { label: 'Overall readiness (Inferred)', value: A.overall === null ? 'n/a' : `${A.overall}/100`, color: A.overall === null ? '#6b7280' : light(A.overall) },
    { label: 'Critical / High findings', value: `${crit} / ${high}`, color: '#dc2626' },
    { label: 'Custom programs impacted', value: `${fmt(A.cc.impacted.size)} / ${fmt(A.masters.size)}` },
    { label: 'Customers+vendors without BP', value: fmt(A.cq.total + A.vq.total - A.custLinked - A.vendLinked) },
    { label: 'Recommended approach (Inferred)', value: A.best.APPROACH.replace(/ \(.*\)/, '') }
  ]));
  if (ai?.executiveSummary) { p(esc(ai.executiveSummary).replace(/\n\n/g, '</p><p>')); note(`${badge('Inferred')} AI-written summary grounded in the verified facts of this document.`); }
  else p(`The connected ECC ${esc(c.sid)} runs SAP_APPL ${esc(sapAppl?.RELEASE || '?')} on ${esc(F.info?.RFCDBSYS || '?')}. ${A.findings.length} findings were raised (${crit} critical, ${high} high). The rule-based comparison recommends ${esc(A.best.APPROACH)}.`);
  if (ai?.keyMessages?.length) H.push(`<ul>${ai.keyMessages.map((m: string) => `<li>${esc(m)}</li>`).join('')}</ul>`);
  h2('Top risks');
  H.push(htmlTable([['RISK', 'Risk'], ['AREA', 'Area'], ['FINDING', 'Finding'], ['BASIS', 'Basis']], A.findings.filter(f => f.risk === 'Critical' || f.risk === 'High').slice(0, 10).map(f => ({ RISK: riskCell(f.risk), AREA: f.area, FINDING: f.finding, BASIS: badge(f.basis) })), ['RISK', 'BASIS']));

  // 2 Landscape
  h1(sid(1), '2. Current ECC Landscape');
  H.push(htmlTable([['ITEM', 'Item'], ['VALUE', 'Value'], ['SOURCE', 'Source'], ['BASIS', 'Basis']], [
    { ITEM: 'System ID / host', VALUE: `${F.info?.RFCSYSID || ''} / ${F.info?.RFCHOST || ''}`, SOURCE: '/sap/public/info (RFC_SYSTEM_INFO)', BASIS: badge('Verified') },
    { ITEM: 'Product version / EHP', VALUE: ehp.join(', ') || 'not found in PRDVERS', SOURCE: 'PRDVERS (installed)', BASIS: badge(ehp.length ? 'Verified' : 'Requires Validation') },
    { ITEM: 'SAP_APPL / SAP_BASIS', VALUE: `${sapAppl?.RELEASE || '?'} SP ${sapAppl?.EXTRELEASE || '?'} / ${(F.cvers || []).find((r: Row) => r.COMPONENT === 'SAP_BASIS')?.RELEASE || '?'}`, SOURCE: 'CVERS', BASIS: badge('Verified') },
    { ITEM: 'Kernel', VALUE: F.info?.RFCKERNRL || '', SOURCE: 'RFC_SYSTEM_INFO', BASIS: badge('Verified') },
    { ITEM: 'Database / OS', VALUE: `${F.info?.RFCDBSYS || ''} / ${F.info?.RFCOPSYS || ''}`, SOURCE: 'RFC_SYSTEM_INFO', BASIS: badge('Verified') },
    { ITEM: 'Unicode', VALUE: `${F.info?.RFCCHARTYP || '?'} ${F.codepage?.CPCOMMENT || ''}`, SOURCE: 'RFC_SYSTEM_INFO, TCP00', BASIS: badge(F.codepage ? 'Verified' : 'Requires Validation') },
    { ITEM: 'Database size (reserved)', VALUE: F.dbReservedKb ? `${fmt(Math.round(F.dbReservedKb / 1048576))} GB` : 'not available', SOURCE: 'MSSDBSTATT (DB02 statistics)', BASIS: badge(F.dbReservedKb ? 'Verified' : 'Requires Validation') },
    { ITEM: 'Clients', VALUE: (F.clients || []).map((r: Row) => `${r.MANDT} ${r.ROLE}`).join('; '), SOURCE: 'T000', BASIS: badge('Verified') },
    { ITEM: 'Company codes / plants', VALUE: `${(F.companyCodes || []).length} / ${(F.plants || []).length}`, SOURCE: 'T001, T001W', BASIS: badge('Verified') },
    { ITEM: 'Sales orgs / purchasing orgs / controlling areas', VALUE: `${(F.salesOrgs || []).length} / ${(F.purchOrgs || []).length} / ${(F.coAreas || []).length}`, SOURCE: 'TVKO, T024E, TKA01', BASIS: badge('Verified') },
    { ITEM: 'Company-code currencies', VALUE: [...countBy(F.companyCodes || [], (r: Row) => r.WAERS).entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} (${v})`).join(', '), SOURCE: 'T001-WAERS', BASIS: badge('Verified') },
    { ITEM: 'Installed languages', VALUE: (F.languages || []).join(', '), SOURCE: 'T002C', BASIS: badge('Verified') },
    { ITEM: 'Active business functions', VALUE: fmt((F.businessFunctions || []).length), SOURCE: 'SFW_ACTIVE_B2', BASIS: badge('Verified') },
    { ITEM: 'Software components', VALUE: `${(F.cvers || []).length} (${A.industry.length} industry)`, SOURCE: 'CVERS', BASIS: badge('Verified') },
    { ITEM: 'Custom repository objects', VALUE: fmt((F.tadir || []).length), SOURCE: 'TADIR (Z*, Y*, SAPMZ*, SAPMY*)', BASIS: badge('Verified') },
    { ITEM: 'RFC destinations / logical systems', VALUE: `${(F.rfcdes || []).length} / ${(F.logsys || []).length}`, SOURCE: 'RFCDES, TBDLS', BASIS: badge('Verified') },
    { ITEM: 'Partner profiles (out / in)', VALUE: `${(F.edp13 || []).length} / ${(F.edp21 || []).length}`, SOURCE: 'EDP13, EDP21', BASIS: badge('Verified') },
    { ITEM: 'Background jobs (all) / scheduled now', VALUE: `${fmt(cnt(counts, 'TBTCO'))} / ${(F.scheduledJobs || []).length}`, SOURCE: 'TBTCO, TBTCS', BASIS: badge('Verified') },
    { ITEM: 'Workflow items', VALUE: fmt(cnt(counts, 'SWWWIHEAD')), SOURCE: 'SWWWIHEAD', BASIS: badge('Verified') },
    { ITEM: 'Users / custom roles', VALUE: `${fmt(A.users.length)} / ${fmt(F.customRoles ?? 0)}`, SOURCE: 'USR02, AGR_DEFINE', BASIS: badge('Verified') }
  ], ['BASIS']));
  h2('Industry solutions and add-ons');
  H.push(htmlTable([['COMPONENT', 'Component'], ['RELEASE', 'Release'], ['EXTRELEASE', 'SP'], ['DESC', 'Description']], A.industry));
  if (A.vendorProducts.length) H.push(htmlTable([['NAME', 'Product'], ['VERSION', 'Version'], ['VENDOR', 'Vendor'], ['DESCRIPT', 'Description']], A.vendorProducts));
  h2('Business areas in use (live record counts)');
  H.push(bars(A.modules.filter(m => m.active).map(m => ({ label: `${m.name} (${m.key})`, value: m.volume, color: '#0c2340' }))));
  h2('Organizational units');
  H.push(htmlTable([['BUKRS', 'Company code'], ['BUTXT', 'Name'], ['LAND1', 'Country'], ['WAERS', 'Currency'], ['KTOPL', 'Chart of accounts'], ['PERIV', 'Fiscal year variant']], (F.companyCodes || []).slice(0, 60)));
  if ((F.companyCodes || []).length > 60) note(`First 60 of ${(F.companyCodes || []).length} company codes shown.`);

  // 3 Readiness
  h1(sid(2), '3. Migration Readiness Score');
  p(`Overall readiness: <b style="color:${A.overall === null ? '#6b7280' : light(A.overall)}">${A.overall ?? 'n/a'}/100 (${A.overall === null ? 'n/a' : lightText(A.overall)})</b> \u2014 the unweighted average of the dimension scores below. Every score is a ratio of live counts; the formula and inputs are shown. ${badge('Inferred')} score, ${badge('Verified')} inputs.`);
  H.push(htmlTable([['LIGHT', 'Status'], ['AREA', 'Dimension'], ['SCORE', 'Score'], ['FORMULA', 'Formula'], ['INPUTS', 'Verified inputs']], A.dims.map(d => ({ LIGHT: d.score === null ? '\u2014' : `<span style="color:${light(d.score)};font-size:14pt">&#9679;</span> ${lightText(d.score)}`, AREA: d.area, SCORE: d.score === null ? 'n/a' : `${d.score}`, FORMULA: d.formula, INPUTS: d.inputs })), ['LIGHT']));
  H.push(bars(A.dims.filter(d => d.score !== null).map(d => ({ label: d.area, value: d.score as number, color: light(d.score as number), suffix: '/100' })), 100));

  // 4 Fit-to-standard
  h1(sid(3), '4. Fit-to-Standard Analysis');
  p(`Business areas evidenced by live data and the custom programs that read their tables. The process-level fit/gap is an ${badge('Inferred')} AI assessment and must be confirmed in fit-to-standard workshops.`);
  H.push(htmlTable([['name', 'Business area'], ['volume', 'Records'], ['recent', 'Last 12 months'], ['customPrograms', 'Custom programs reading its tables'], ['tables', 'Evidence (table rows)']], A.modules.filter(m => m.active).map(m => ({ ...m, volume: fmt(m.volume), recent: m.recent === undefined ? 'n/a' : fmt(m.recent), customPrograms: fmt(m.customPrograms) }))));
  if (ai?.fitToStandard?.length) {
    H.push(htmlTable([['module', 'Area'], ['currentProcess', 'Current ECC process'], ['currentCustomization', 'Current customization'], ['s4Standard', 'S/4HANA standard capability'], ['fitGap', 'Fit/Gap'], ['recommendedProcess', 'Recommended S/4 process'], ['configuration', 'Configuration required'], ['customization', 'Customization required'], ['migrationImpact', 'Migration impact'], ['priority', 'Priority']], ai.fitToStandard));
    note(`${badge('Inferred')} AI recommendation based on the verified volumes and custom-code facts above; standard S/4HANA capabilities marked "Requires Validation" must be confirmed in the SAP Best Practices / Simplification Item Catalog.`);
  } else note(`${badge('Requires Validation')} The AI fit-to-standard narrative was not available; use the verified table above as the workshop baseline.`);

  // 5 CVI
  h1(sid(4), '5. Business Partner / CVI Readiness');
  H.push(tiles([
    { label: 'Customers (KNA1)', value: fmt(A.cq.total) }, { label: 'linked to BP', value: `${fmt(A.custLinked)} (${pct(A.custLinked, A.cq.total)})` },
    { label: 'Vendors (LFA1)', value: fmt(A.vq.total) }, { label: 'linked to BP', value: `${fmt(A.vendLinked)} (${pct(A.vendLinked, A.vq.total)})` },
    { label: 'Existing BPs (BUT000)', value: fmt(cnt(counts, 'BUT000')) }
  ]));
  h2('Data quality');
  H.push(htmlTable([['CHECK', 'Check'], ['CUST', 'Customers'], ['VEND', 'Vendors'], ['BASIS', 'Basis']], [
    ['Potential duplicates (name + postal code + country)', 'duplicates'], ['Missing name', 'noName'], ['Missing country', 'noCountry'], ['Missing postal code', 'noPostal'], ['No tax number (STCD1/STCEG)', 'noTax'], ['No central address (ADRNR)', 'noAddress'], ['Deletion flag (archive/exclude candidates)', 'deletionFlag'], ['Posting block', 'blocked']
  ].map(([l, k]) => ({ CHECK: l, CUST: fmt((A.cq as any)[k]), VEND: fmt((A.vq as any)[k]), BASIS: badge('Verified') })), ['BASIS']));
  h2('Account group \u2192 BP grouping mapping and number ranges');
  H.push(htmlTable([['SIDE', 'Side'], ['GROUP', 'Account group'], ['RECORDS', 'Records'], ['BP_GROUPING', 'BP grouping'], ['SAME_NUMBER', 'Same number'], ['BP_RANGE_EXTERNAL', 'BP range external'], ['STATUS', 'Status']], A.groupMap));
  note(`${badge('Verified')} KNA1/LFA1, TBD001/TBC001, TB001, CVI_CUST_LINK/CVI_VEND_LINK. Customer\u2194vendor cross-references: ${fmt(A.custVendLinks)}.`);
  h2('Customer/Vendor \u2192 BP/CVI migration plan');
  H.push(`<ol><li><b>Prerequisites:</b> activate the CVI/BP integration switches, define BP roles (FLCU00/FLCU01/FLVN00/FLVN01), BP groupings and number ranges for every account group above (${A.groupMap.filter(g => g.STATUS.startsWith('Gap')).length} gaps found).</li><li><b>Mapping:</b> account group \u2192 grouping, same-number or new-number strategy (external BP ranges when same number is used), industries, tax categories, bank data (${fmt(cnt(counts, 'KNBK'))} customer / ${fmt(cnt(counts, 'LFBK'))} vendor bank records), contact persons (${fmt(cnt(counts, 'KNVK'))}).</li><li><b>Cleansing:</b> resolve ${fmt(A.cq.duplicates + A.vq.duplicates)} potential duplicates, complete postal codes and addresses, decide on ${fmt(A.cq.deletionFlag + A.vq.deletionFlag)} records flagged for deletion (archive instead of convert).</li><li><b>Synchronization:</b> MDS_LOAD_COCKPIT in waves (customers, vendors, linked customer/vendor pairs as one BP), monitor MDS_PPO2 errors.</li><li><b>Testing:</b> compare record counts and key fields KNA1/LFA1 vs BUT000/BUT100/BUT0BK; test order-to-cash and procure-to-pay with converted BPs.</li><li><b>Remediation:</b> custom code reading KNA1/LFA1 continues to work (tables stay) but creation must use BP APIs; adapt interfaces (DEBMAS/CREMAS \u2192 BP replication).</li></ol>`);
  note(`${badge('Inferred')} plan based on the verified counts; transaction and role names follow standard SAP CVI tooling.`);

  // 6 Simplification
  h1(sid(5), '6. Simplification Assessment');
  p(`Every table used by custom code (${fmt(F.s4Checked || 0)} dictionary objects) was looked up in the connected S/4HANA system. The changes below are ${badge('Verified')} from S/4HANA DD02L/ARS_W_API_STATE and row counts; completeness against SAP's Simplification Item Catalog ${badge('Requires Validation')} with the SAP Readiness Check.`);
  const kinds = countBy(A.cc.changes, x => x.kind);
  H.push(bars([...kinds.entries()].map(([k, v]) => ({ label: k, value: v, color: '#7c3aed' }))));
  H.push(htmlTable([['table', 'ECC table'], ['kind', 'S/4HANA change'], ['severity', 'Severity'], ['programs', 'Custom programs'], ['detail', 'Detail']], A.cc.changes.slice(0, 80).map(x => ({ ...x, severity: riskCell(x.severity) })), ['severity']));
  if (A.cc.changes.length > 80) note(`Top 80 of ${A.cc.changes.length} changed objects shown (all are in the chat table "Custom code impact by S/4HANA data-model change").`);
  h2('Business-process simplifications evidenced in this system');
  H.push(htmlTable([['AREA', 'Area'], ['EVIDENCE', 'ECC evidence (Verified)'], ['S4', 'S/4HANA change'], ['BASIS', 'Basis']], [
    { AREA: 'Business Partner', EVIDENCE: `${fmt(A.cq.total)} customers, ${fmt(A.vq.total)} vendors`, S4: `Customer/vendor maintenance via Business Partner${A.s4Has('BUT000') ? ' (BUT000 present in S/4HANA)' : ''}`, BASIS: badge('Verified') },
    { AREA: 'Finance', EVIDENCE: `GLT0 ${fmt(cnt(counts, 'GLT0'))}, FAGLFLEXT ${fmt(cnt(counts, 'FAGLFLEXT'))}, COEP ${fmt(cnt(counts, 'COEP'))}`, S4: `Universal Journal ACDOCA${A.s4Has('ACDOCA') ? ' (verified)' : ''}; totals tables become views`, BASIS: badge('Verified') },
    { AREA: 'Asset Accounting', EVIDENCE: `ANLA ${fmt(cnt(counts, 'ANLA'))}, ANLC ${fmt(cnt(counts, 'ANLC'))}`, S4: 'New Asset Accounting; ANLC read via compatibility view (see table list)', BASIS: badge('Verified') },
    { AREA: 'Inventory', EVIDENCE: `MKPF ${fmt(cnt(counts, 'MKPF'))}, MSEG ${fmt(cnt(counts, 'MSEG'))}`, S4: `MATDOC${A.s4Has('MATDOC') ? ' (verified)' : ''}`, BASIS: badge('Verified') },
    { AREA: 'SD pricing / status', EVIDENCE: `KONV ${fmt(cnt(counts, 'KONV'))}, VBUK ${fmt(cnt(counts, 'VBUK'))}`, S4: `PRCD_ELEMENTS${A.s4Has('PRCD_ELEMENTS') ? ' (verified)' : ''}; document status moved to header/item tables`, BASIS: badge('Verified') },
    { AREA: 'Credit management', EVIDENCE: `KNKK ${fmt(cnt(counts, 'KNKK'))}`, S4: `SAP Credit Management${A.s4Has('UKMBP_CMS_SGM') ? ' (UKMBP_CMS_SGM verified)' : ''}`, BASIS: badge('Verified') },
    { AREA: 'Warehouse', EVIDENCE: `T300 ${F.warehouses ?? 0}, LTAK ${fmt(cnt(counts, 'LTAK'))}`, S4: 'LE-WM compatibility scope; EWM strategic', BASIS: badge('Inferred') },
    { AREA: 'Material number', EVIDENCE: `MARA-MATNR length ${F.matnrLenEcc ?? '?'}`, S4: `length ${F.matnrLenS4 ?? '?'} in S/4HANA`, BASIS: badge(F.matnrLenS4 ? 'Verified' : 'Requires Validation') },
    { AREA: 'Output', EVIDENCE: `NAST ${fmt(cnt(counts, 'NAST'))}`, S4: 'S/4HANA output management (BRF+); NAST kept for compatibility', BASIS: badge('Inferred') }
  ], ['BASIS']));

  // 7 Functional findings
  h1(sid(6), '7. Functional Module Findings');
  h2('7.1 Finance data-model readiness (Universal Journal, New Asset Accounting, Material Ledger, Credit Management)');
  H.push(htmlTable([['ITEM', 'Item'], ['VALUE', 'Value'], ['BASIS', 'Basis']], [
    { ITEM: 'New G/L active / document splitting', VALUE: `${A.newGlActive ? 'Yes' : 'No'} / ${F.newGl?.SPLITMETHD || 'none'}`, BASIS: badge(F.newGl ? 'Verified' : 'Requires Validation') },
    { ITEM: 'Ledgers (T881)', VALUE: (F.ledgers || []).filter((l: Row) => l.TAB === 'FAGLFLEXT').map((l: Row) => `${l.RLDNR}${l.XLEADING === 'X' ? ' (leading)' : ''}`).join(', ') || 'none on FAGLFLEXT', BASIS: badge('Verified') },
    { ITEM: 'Valuation areas with Material Ledger', VALUE: `${A.mlActive} of ${A.valAreas.length}`, BASIS: badge('Verified') },
    { ITEM: 'Classic credit records (KNKK) / FSCM (UKMBP_CMS)', VALUE: `${fmt(cnt(counts, 'KNKK'))} / ${fmt(cnt(counts, 'UKMBP_CMS'))}`, BASIS: badge('Verified') },
    { ITEM: 'Fixed assets (ANLA)', VALUE: fmt(cnt(counts, 'ANLA')), BASIS: badge('Verified') },
    { ITEM: 'Open AR / AP items (BSID / BSIK)', VALUE: `${fmt(cnt(counts, 'BSID'))} / ${fmt(cnt(counts, 'BSIK'))}`, BASIS: badge('Verified') },
    { ITEM: 'Fiscal year variants in use', VALUE: [...new Set((F.companyCodes || []).map((r: Row) => r.PERIV))].join(', '), BASIS: badge('Verified') }
  ], ['BASIS']));
  p('Prerequisites (SAP standard conversion steps): period close and reconciliation before conversion; asset accounting and ML customizing migration; reconciliation of ledgers, open items and balances before/after ACDOCA migration; credit management migration after BP synchronization. ' + badge('Inferred'));
  h2('7.2 Logistics data-model readiness (MATDOC, material master, MRP, output, ATP, WM/EWM)');
  H.push(htmlTable([['ITEM', 'Item'], ['VALUE', 'Value'], ['BASIS', 'Basis']], [
    { ITEM: 'Material documents (MKPF/MSEG)', VALUE: `${fmt(cnt(counts, 'MKPF'))} / ${fmt(cnt(counts, 'MSEG'))}`, BASIS: badge('Verified') },
    { ITEM: 'Materials / plant data / stock records', VALUE: `${fmt(cnt(counts, 'MARA'))} / ${fmt(cnt(counts, 'MARC'))} / ${fmt(cnt(counts, 'MARD'))}`, BASIS: badge('Verified') },
    { ITEM: 'Material number length ECC \u2192 S/4HANA', VALUE: `${F.matnrLenEcc ?? '?'} \u2192 ${F.matnrLenS4 ?? '?'}`, BASIS: badge(F.matnrLenS4 ? 'Verified' : 'Requires Validation') },
    { ITEM: 'MRP lists (MDKP)', VALUE: fmt(cnt(counts, 'MDKP')), BASIS: badge('Verified') },
    { ITEM: 'Warehouses (T300) / transfer orders (LTAK)', VALUE: `${F.warehouses ?? 0} / ${fmt(cnt(counts, 'LTAK'))}`, BASIS: badge('Verified') },
    { ITEM: 'Output records (NAST) / custom output types', VALUE: `${fmt(cnt(counts, 'NAST'))} / ${(F.outputForms || []).length}`, BASIS: badge('Verified') },
    { ITEM: 'ATP / aATP usage', VALUE: 'ATP check configuration was not analysed', BASIS: badge('Requires Validation') }
  ], ['BASIS']));
  h2('7.3 Findings by area');
  H.push(htmlTable([['RISK', 'Risk'], ['AREA', 'Area'], ['FINDING', 'Finding'], ['EVIDENCE', 'Evidence'], ['IMPACT', 'S/4HANA impact']], A.findings.filter(f => ['Finance', 'Logistics', 'Output management', 'Business Partner / CVI', 'Master data quality'].includes(f.area)).map(f => ({ RISK: riskCell(f.risk), AREA: f.area, FINDING: f.finding, EVIDENCE: f.evidence, IMPACT: f.s4Impact })), ['RISK']));

  // 8 Custom code
  h1(sid(7), '8. Custom Code Assessment');
  H.push(tiles([
    { label: 'Custom repository objects', value: fmt((F.tadir || []).length) }, { label: 'Programs analysed (D010TAB)', value: fmt(A.masters.size) },
    { label: 'Impacted by S/4HANA changes', value: fmt(A.cc.impacted.size), color: '#dc2626' }, { label: 'Local ($TMP) objects', value: fmt(A.local.length) },
    { label: 'Modified SAP objects', value: fmt((F.adiraccess || []).length) }
  ]));
  h2('Classification of custom programs');
  H.push(bars([...A.clsCount.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ label: k, value: v, color: /Refactor/.test(k) ? '#dc2626' : /Adapt/.test(k) ? '#d97706' : /Retire/.test(k) ? '#6b7280' : '#16a34a' }))));
  note(`Rules: Retire = local $TMP object (${badge('Inferred')}); Refactor/Rebuild = uses tables removed or replaced by views in S/4HANA; Adapt = uses redirected/deprecated/empty tables; Adapt (ATC) = former pool/cluster tables; Retain = no data-model conflict (${badge('Verified')}). "Replace with S/4 standard" and "Move to BTP" need business usage evidence (${badge('Requires Validation')}); candidates are listed in sections 9-10.`);
  h2('Custom objects by type');
  H.push(htmlTable([['TYPE', 'Object type'], ['COUNT', 'Objects']], [...A.byType.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([t, n]) => ({ TYPE: t, COUNT: fmt(n) }))));
  if (A.createdPerYear.length) { h2('Custom objects created per year'); H.push(bars(A.createdPerYear.map(([y, n]) => ({ label: y, value: n, color: '#0891b2' })))); }
  h2('Most affected custom programs (top 150)');
  H.push(htmlTable([['OBJECT', 'Object'], ['CLASS', 'Classification'], ['SEVERITY', 'Severity'], ['TABLES', 'Changed tables used'], ['BASIS', 'Basis']], A.impactedList.slice(0, 150).map(r => ({ ...r, BASIS: badge(r.BASIS as Basis) })), ['BASIS']));
  h2('Enhancements, modifications and DDIC extensions');
  H.push(htmlTable([['ITEM', 'Item'], ['VALUE', 'Count'], ['IMPACT', 'S/4HANA treatment']], [
    { ITEM: 'Registered modifications of SAP objects (ADIRACCESS)', VALUE: fmt((F.adiraccess || []).length), IMPACT: 'SPDD/SPAU adjustment; return to standard where possible' },
    { ITEM: 'Modification log entries (SMODILOG)', VALUE: fmt((F.smodilog || []).length), IMPACT: 'Review in SPAU' },
    { ITEM: 'Classic BAdI implementations (SXC_ATTR)', VALUE: `${fmt((F.badiImpl || []).length)} (${fmt((F.badiImpl || []).filter((b: Row) => b.ACTIVE === 'X').length)} active)`, IMPACT: 'Check BAdI still exists/is released in S/4HANA' },
    { ITEM: 'Enhancement implementations (ENHO)', VALUE: fmt(A.byType.get('ENHO') || 0), IMPACT: 'SPAU_ENH after conversion' },
    { ITEM: 'Customer-exit projects (CMOD) / exits', VALUE: `${fmt((F.cmod || []).length)} / ${fmt((F.cmodMembers || []).length)}`, IMPACT: 'Validate exits are still called in S/4HANA' },
    { ITEM: 'Append structures on tables', VALUE: `${fmt(A.appendRisk.length)} (${A.appendsOnChanged.length} on changed tables)`, IMPACT: 'Move fields to new data model where the base table changes' },
    { ITEM: 'Custom transactions / orphan transactions', VALUE: `${fmt((F.ztcodes || []).length)} / ${A.orphanTcodes.length}`, IMPACT: 'Map to Fiori or retire' },
    { ITEM: 'Smart Forms / Adobe forms / SAPscript', VALUE: `${A.byType.get('SSFO') || 0} / ${A.byType.get('SFPF') || 0} / ${A.byType.get('FORM') || 0}`, IMPACT: 'Output management redesign' }
  ]));
  if (A.appendsOnChanged.length) H.push(htmlTable([['APPEND', 'Append'], ['TABLE', 'Extends'], ['CHANGE', 'S/4HANA change of base table']], A.appendsOnChanged.slice(0, 60)));

  // 9 Clean core
  h1(sid(8), '9. Clean Core Assessment');
  const ccDim = A.dims.find(d => d.area.startsWith('Clean core'));
  p(`Clean core score: <b>${ccDim?.score ?? 'n/a'}/100</b> \u2014 ${esc(ccDim?.formula || 'S/4HANA API release states not available')} (${esc(ccDim?.inputs || '')}). ${badge('Verified')} from ARS_W_API_STATE in the connected S/4HANA system.`);
  p('Evaluation order for every custom requirement (SAP clean-core guidance): S/4HANA standard \u2192 configuration \u2192 Fiori standard app \u2192 key-user/in-app extensibility \u2192 released BAdI/CDS/RAP/API \u2192 developer extensibility (ABAP Cloud) \u2192 SAP BTP side-by-side \u2192 classic custom ABAP only when justified. ' + badge('Inferred'));
  h2('Direct table access with a released S/4HANA successor (replace with the successor CDS view)');
  H.push(htmlTable([['table', 'ECC table read by custom code'], ['successor', 'S/4HANA successor (ARS)'], ['state', 'Release state of the table'], ['programs', 'Custom programs']], A.cc.successors.slice(0, 60)));
  h2('Clean-core remediation roadmap');
  H.push(`<ol><li>Retire local and unused objects (${fmt(A.local.length)} local objects; usage evidence via SCMON/UPL).</li><li>Return ${fmt((F.adiraccess || []).length)} modified SAP objects to standard or move logic to BAdIs.</li><li>Fix ${fmt(A.cc.impacted.size)} programs with S/4HANA data-model conflicts (high first).</li><li>Replace direct reads of ${fmt(A.cc.successors.length)} tables with their released CDS successors.</li><li>New developments only with key-user extensibility, RAP/ABAP Cloud or BTP.</li></ol>`);

  // 10 BTP
  h1(sid(9), '10. BTP Opportunities');
  const btp = [
    { CANDIDATE: 'Gateway services (IWSV/IWPR)', COUNT: (A.byType.get('IWSV') || 0) + (A.byType.get('IWPR') || 0), TARGET: 'RAP services (ABAP Cloud) or CAP on BTP', WHY: 'OData services built with SEGW are not clean-core; RAP/CAP provide upgrade-stable APIs' },
    { CANDIDATE: 'Web Dynpro applications (WDYN)', COUNT: A.byType.get('WDYN') || 0, TARGET: 'SAP Fiori elements / SAPUI5 on BTP', WHY: 'Web Dynpro UIs are replaced by Fiori in the S/4HANA UX strategy' },
    { CANDIDATE: 'BSP applications (WAPA)', COUNT: A.byType.get('WAPA') || 0, TARGET: 'SAPUI5 / Build Apps on BTP', WHY: 'Side-by-side UI decouples custom UI from the core' },
    { CANDIDATE: 'Custom RFC-enabled function modules', COUNT: (F.rfcFms || []).length, TARGET: 'Released APIs + SAP Integration Suite / API Management', WHY: 'Point-to-point RFCs become governed, monitored APIs' },
    { CANDIDATE: 'HTTP / external RFC destinations', COUNT: (F.rfcdes || []).filter((r: Row) => ['G', 'H'].includes(r.RFCTYPE)).length, TARGET: 'SAP Integration Suite (Cloud Integration), Event Mesh for events', WHY: 'Central integration layer instead of direct connections' },
    { CANDIDATE: 'Custom IDoc types / message types', COUNT: (A.byType.get('IDOC') || 0) + (F.customMsgTypes || []).length, TARGET: 'Integration Suite mappings / event-driven integration', WHY: 'Moves mapping and routing logic out of the core' },
    { CANDIDATE: 'Workflow items (SAP Business Workflow)', COUNT: cnt(counts, 'SWWWIHEAD'), TARGET: 'S/4HANA flexible workflow or SAP Build Process Automation', WHY: 'Approval flows with low ABAP dependency fit side-by-side automation' },
    { CANDIDATE: 'Custom tables (TABL)', COUNT: A.byType.get('TABL') || 0, TARGET: 'Keep in core via custom business objects, or CAP persistence on BTP when only used by side-by-side apps', WHY: 'Data that serves extensions belongs with the extension' }
  ].filter(x => x.COUNT > 0);
  H.push(htmlTable([['CANDIDATE', 'Candidate (Verified count)'], ['COUNT', 'Count'], ['TARGET', 'Recommended target'], ['WHY', 'Why BTP / outside the core']], btp.map(b => ({ ...b, COUNT: fmt(b.COUNT) }))));
  note(`${badge('Verified')} counts; ${badge('Inferred')} target recommendations. Individual candidates require business usage validation.`);

  // 11 Data migration
  h1(sid(10), '11. Data Migration Strategy');
  const dm = DATA_OBJECTS.map(o => {
    const n = cnt(counts, o.table);
    const flagged = o.table === 'KNA1' ? A.cq.deletionFlag : o.table === 'LFA1' ? A.vq.deletionFlag : 0;
    const rec = o.kind === 'master' ? (flagged ? `Cleanse + migrate (archive ${fmt(flagged)} flagged for deletion)` : 'Cleanse + migrate') : o.kind === 'open' ? 'Migrate open items; reconcile' : 'System conversion: carried over (archive before conversion to reduce runtime); new implementation: retain historically / exclude';
    return { OBJECT: o.object, TABLE: o.table, RECORDS: n ? fmt(n) : '0 / not used', RECOMMENDATION: n ? rec : 'Exclude (no data)', RECONCILIATION: o.kind === 'open' ? 'Count + amount per company code' : o.kind === 'master' ? 'Count + key fields' : 'Counts per period', BASIS: badge('Verified') };
  });
  H.push(htmlTable([['OBJECT', 'Object'], ['TABLE', 'Table'], ['RECORDS', 'Records (Verified)'], ['RECOMMENDATION', 'Recommendation (Inferred)'], ['RECONCILIATION', 'Reconciliation'], ['BASIS', 'Count basis']], dm, ['BASIS']));
  h2('Largest database tables and archiving');
  if ((F.dbTopTables || []).length) {
    H.push(htmlTable([['TABLENAME', 'Table'], ['GB', 'Reserved (GB)'], ['TOTALROWS', 'Rows'], ['STATSDATE', 'Statistics date'], ['ARCH', 'Archiving runs for the area']], (F.dbTopTables as Row[]).map(t => ({ TABLENAME: t.TABLENAME, GB: (n0(t.RESERVED) / 1048576).toFixed(1), TOTALROWS: fmt(n0(t.TOTALROWS)), STATSDATE: t.STATSDATE ? `${t.STATSDATE.slice(0, 4)}-${t.STATSDATE.slice(4, 6)}-${t.STATSDATE.slice(6, 8)}` : '', ARCH: '' }))));
    note(`${badge('Verified')} MSSDBSTATT; statistics dates show how current the DB02 statistics are \u2014 old dates ${badge('Requires Validation')} with a fresh DB02 run.`);
  } else note(`${badge('Requires Validation')} database table sizes were not available.`);
  H.push(htmlTable([['OBJECT', 'Archiving object'], ['RUNS', 'Runs'], ['LAST', 'Last run']], (F.archiving || []).slice(0, 40)));

  // 12 Integration
  h1(sid(11), '12. Integration Assessment');
  H.push(tiles([{ label: 'RFC destinations', value: fmt((F.rfcdes || []).length) }, { label: 'Logical systems', value: fmt((F.logsys || []).length) }, { label: 'Message types in use', value: fmt((F.mestyps || []).length) }, { label: 'Not in S/4HANA', value: fmt(A.msgNotInS4.length), color: '#dc2626' }, { label: `IDocs since ${fd(F.idocFrom || '')}`, value: fmt((F.edidc || []).length) }]));
  h2('RFC destinations by connection type');
  H.push(bars([...A.rfcByType.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ label: k, value: v, color: '#0d9488' }))));
  h2('IDoc / ALE interfaces');
  H.push(htmlTable([['MESTYP', 'Message type'], ['DIRECTION', 'Direction'], ['PROFILES', 'Partner profiles'], ['IDOCS_24M', 'IDocs (24 months)'], ['ERRORS_24M', 'In error'], ['IN_S4', 'Exists in S/4HANA'], ['CLASSIFICATION', 'Classification']], A.interfaces.slice(0, 120)));
  note(`${badge('Verified')} EDP13/EDP21/EDIDC/TEDS2 and S/4HANA EDMSG; classification ${badge('Inferred')}. SOAP/REST/OData/file/EDI-converter/PI-PO interfaces outside ECC customizing ${badge('Requires Validation')} (custom ICF services: ${fmt(A.byType.get('SICF') || 0)}, Gateway services: ${fmt(A.byType.get('IWSV') || 0)}, proxies: ${fmt(A.byType.get('SPRX') || 0)}).`);

  // 13 Fiori
  h1(sid(12), '13. Fiori Strategy');
  p(`${F.workload?.available ? `ST03N workload data exists for ${esc(F.workload.month)}; a transaction-level ranking can be taken from ST03N ${badge('Requires Validation')}.` : `Transaction usage statistics are not available in this ECC (ST03N workload for ${esc(F.workload?.month || 'last month')}: ${esc(F.workload?.message || 'no data')}), so "heavily used" cannot be ranked by usage ${badge('Requires Validation')}.`} Business areas are ranked by live document volumes (section 2). Custom transactions: ${fmt((F.ztcodes || []).length)}; orphan custom transactions (target program missing): ${A.orphanTcodes.length} (retire).`);
  if (ai?.fioriStrategy?.length) { H.push(htmlTable([['area', 'Area'], ['eccTransactions', 'ECC transactions'], ['fioriApproach', 'S/4HANA Fiori approach'], ['note', 'Note']], ai.fioriStrategy)); note(`${badge('Inferred')} AI mapping; validate app names in the SAP Fiori Apps Reference Library for the target release.`); }
  p('Launchpad design: role-based spaces/pages per business role, derived from the redesigned PFCG roles (section 14); retire custom UI transactions that are covered by standard apps. ' + badge('Inferred'));
  if (A.orphanTcodes.length) H.push(htmlTable([['TCODE', 'Orphan transaction'], ['PGMNA', 'Missing program']], A.orphanTcodes.slice(0, 50)));

  // 14 Security
  h1(sid(13), '14. Security / GRC');
  H.push(tiles([{ label: 'Users', value: fmt(A.users.length) }, { label: 'Active dialog users', value: fmt(A.activeDialog.length) }, { label: 'Dialog users with SAP_ALL/NEW', value: fmt(A.dialogSapAll.length), color: '#dc2626' }, { label: 'Dormant dialog users (180 d)', value: fmt(A.dormant.length) }, { label: 'Custom roles', value: fmt(F.customRoles ?? 0) }]));
  H.push(htmlTable([['TYPE', 'User type'], ['COUNT', 'Users']], [...A.byUserType.entries()].map(([k, v]) => ({ TYPE: k, COUNT: v }))));
  H.push(htmlTable([['ITEM', 'Item'], ['VALUE', 'Value'], ['BASIS', 'Basis']], [
    { ITEM: 'Users holding SAP_ALL / SAP_NEW (all types)', VALUE: fmt(A.sapAllUsers.size), BASIS: badge('Verified') },
    { ITEM: 'Technical users (system / communication)', VALUE: fmt(A.users.filter(u => u.USTYP === 'B' || u.USTYP === 'C').length), BASIS: badge('Verified') },
    { ITEM: 'Custom authorization objects', VALUE: fmt((F.customAuthObjects || []).length), BASIS: badge('Verified') },
    { ITEM: 'GRC components installed', VALUE: (F.cvers || []).filter((r: Row) => /GRC/.test(r.COMPONENT)).map((r: Row) => r.COMPONENT).join(', ') || 'none', BASIS: badge('Verified') },
    { ITEM: 'Segregation-of-duties analysis', VALUE: 'Needs the GRC Access Risk Analysis rule set (not read)', BASIS: badge('Requires Validation') }
  ], ['BASIS']));
  p('Changes for S/4HANA: Fiori catalogs/spaces in roles, Gateway (OData) service authorizations (S_SERVICE), HANA database users for technical access only, BTP role collections for side-by-side apps; redesign least-privilege roles instead of copying SAP_ALL-style access. ' + badge('Inferred'));

  // 15 Basis
  h1(sid(14), '15. Basis / HANA Readiness');
  H.push(htmlTable([['ITEM', 'Item'], ['VALUE', 'Value'], ['BASIS', 'Basis']], [
    { ITEM: 'Database / size', VALUE: `${F.info?.RFCDBSYS || '?'} / ${F.dbReservedKb ? `${fmt(Math.round(F.dbReservedKb / 1048576))} GB reserved` : 'n/a'}`, BASIS: badge(F.dbReservedKb ? 'Verified' : 'Requires Validation') },
    { ITEM: 'Unicode', VALUE: F.codepage?.CPCOMMENT || F.info?.RFCCHARTYP || '?', BASIS: badge(F.codepage ? 'Verified' : 'Requires Validation') },
    { ITEM: 'Background jobs (TBTCO) / spool requests (TSP01)', VALUE: `${fmt(cnt(counts, 'TBTCO'))} / ${fmt(cnt(counts, 'TSP01'))}`, BASIS: badge('Verified') },
    { ITEM: 'Transport requests (E070)', VALUE: fmt(cnt(counts, 'E070')), BASIS: badge('Verified') },
    { ITEM: 'Application log / change documents (BALHDR / CDHDR)', VALUE: `${fmt(cnt(counts, 'BALHDR'))} / ${fmt(cnt(counts, 'CDHDR'))}`, BASIS: badge('Verified') },
    { ITEM: 'IDocs (EDIDC) / status records (EDIDS)', VALUE: `${fmt(cnt(counts, 'EDIDC'))} / ${fmt(cnt(counts, 'EDIDS'))}`, BASIS: badge('Verified') },
    { ITEM: 'Add-ons / industry compatibility', VALUE: `${A.industry.length} industry components, ${A.vendorProducts.length} non-SAP products`, BASIS: badge('Requires Validation') },
    { ITEM: 'HANA sizing, HA/DR design, performance baseline', VALUE: 'Not derivable from ECC tables', BASIS: badge('Requires Validation') }
  ], ['BASIS']));
  p(`Recommended technical path: SUM with Database Migration Option (DMO) from ${esc(F.info?.RFCDBSYS || 'the source DB')} to SAP HANA combined with the S/4HANA conversion; archive large application tables first (section 11); clean up IDocs, application logs, change documents and spool before the conversion. ${badge('Inferred')}`);

  // 16 Testing
  h1(sid(15), '16. Testing Strategy');
  const active = A.modules.filter(m => m.active);
  H.push(htmlTable([['TYPE', 'Test type'], ['SCOPE', 'Scope derived from this system']], [
    { TYPE: 'Unit (ABAP Unit / ATC)', SCOPE: `${fmt(A.cc.impacted.size)} remediated programs; ATC S/4HANA readiness variant on all ${fmt(A.masters.size)} analysed programs` },
    { TYPE: 'Functional', SCOPE: active.map(m => m.name).join('; ') },
    { TYPE: 'Integration (end-to-end)', SCOPE: [A.modules.find(m => m.id === 'SD')?.active && 'Order-to-cash (VBAK\u2192LIKP\u2192VBRK\u2192FI)', A.modules.find(m => m.id === 'MM')?.active && 'Procure-to-pay (EBAN\u2192EKKO\u2192MKPF\u2192invoice\u2192payment)', A.modules.find(m => m.id === 'PP')?.active && 'Plan-to-produce (MRP\u2192production order\u2192confirmation\u2192goods movement)', A.modules.find(m => m.id === 'FI')?.active && 'Record-to-report (period close, ACDOCA reconciliation)', A.modules.find(m => m.id === 'PM')?.active && 'Maintenance (notification\u2192order)'].filter(Boolean).join('; ') },
    { TYPE: 'Regression', SCOPE: `Custom transactions (${fmt((F.ztcodes || []).length)}) and scheduled jobs (${(F.scheduledJobs || []).length}) with custom programs (${fmt(A.inJobs.size)})` },
    { TYPE: 'Interface', SCOPE: `${A.interfaces.filter(i => i.IDOCS_24M > 0).length} IDoc message types with traffic; ${fmt((F.rfcdes || []).length)} RFC destinations` },
    { TYPE: 'Authorization', SCOPE: `${fmt(F.customRoles ?? 0)} custom roles; ${fmt(A.activeDialog.length)} active dialog users; SAP_ALL removal` },
    { TYPE: 'Fiori', SCOPE: 'Launchpad spaces/pages per business role; app-level authorization' },
    { TYPE: 'Performance', SCOPE: `Top-volume transactions/jobs on HANA (largest tables in section 11)` },
    { TYPE: 'Data reconciliation', SCOPE: `${(F.companyCodes || []).length} company codes (balances, open items BSID ${fmt(cnt(counts, 'BSID'))}/BSIK ${fmt(cnt(counts, 'BSIK'))}), inventory MARD ${fmt(cnt(counts, 'MARD'))}, BP counts` },
    { TYPE: 'UAT', SCOPE: 'Business sign-off per active area above' },
    { TYPE: 'Cutover / mock conversion', SCOPE: 'At least two mock conversions with timing and reconciliation' }
  ]));
  note(`${badge('Inferred')} scope derived from ${badge('Verified')} counts.`);

  // 17 Cutover
  h1(sid(16), '17. Cutover Strategy');
  H.push(`<ol>${[
    'Mock conversions (\u22652) on a copy of production; measure SUM/DMO downtime and reconciliation effort.',
    'Business freeze: master data and configuration freeze; posting freeze for the downtime window.',
    `Pre-conversion: period close, CVI synchronization (${fmt(A.cq.total + A.vq.total)} customers/vendors), ML/asset readiness, archive large tables, clear error IDocs, close open update records.`,
    `Financial reconciliation per company code (${(F.companyCodes || []).length}): trial balance, open AR/AP (${fmt(cnt(counts, 'BSID'))}/${fmt(cnt(counts, 'BSIK'))}), assets (${fmt(cnt(counts, 'ANLA'))}), before and after ACDOCA migration.`,
    `Inventory reconciliation: stock quantities and values (MARD ${fmt(cnt(counts, 'MARD'))}, MBEW ${fmt(cnt(counts, 'MBEW'))}) before/after MATDOC/ML migration.`,
    `Interface activation: ${fmt((F.rfcdes || []).length)} RFC destinations, ${fmt((F.edp13 || []).length + (F.edp21 || []).length)} partner profiles, logical system names.`,
    `Job scheduling: re-release ${(F.scheduledJobs || []).length} scheduled jobs after validation.`,
    'Security activation: new roles, Fiori catalogs, removal of SAP_ALL from dialog users.',
    'Business validation and go/no-go: reconciliation signed off, critical processes tested, interfaces green, rollback window still open.',
    'Rollback/contingency: restore point before conversion, documented fallback decision time, communication plan.'
  ].map(x => `<li>${esc(x)}</li>`).join('')}</ol>`);
  note(`${badge('Inferred')} plan; volumes ${badge('Verified')}.`);

  // 18 Risk register
  h1(sid(17), '18. Risk Register');
  H.push(htmlTable([['id', 'ID'], ['RISK', 'Risk'], ['area', 'Area'], ['finding', 'Finding'], ['evidence', 'ECC evidence'], ['s4Impact', 'S/4HANA impact'], ['recommendation', 'Recommendation (AI/rule)'], ['action', 'Required action'], ['owner', 'Owner / team'], ['dependency', 'Dependency'], ['complexity', 'Complexity'], ['priority', 'Priority'], ['BASIS', 'Basis']], A.findings.map(f => ({ ...f, RISK: riskCell(f.risk), BASIS: badge(f.basis) })), ['RISK', 'BASIS']));
  note('Finding and evidence columns are facts read live; impact/recommendation columns are SAP-standard guidance (Inferred) unless verified in the S/4HANA system as stated.');

  // 19 Approach
  h1(sid(18), '19. Recommended Migration Approach');
  H.push(htmlTable([['APPROACH', 'Approach'], ['COST', 'Cost'], ['COMPLEXITY', 'Complexity'], ['DURATION', 'Duration'], ['CUSTOM_CODE', 'Custom-code burden'], ['DATA_QUALITY', 'Data quality'], ['DISRUPTION', 'Business disruption'], ['CLEAN_CORE', 'Clean-core opportunity'], ['TOTAL', 'Total']], A.approaches));
  p(`Recommendation: <b>${esc(A.best.APPROACH)}</b> (highest total). Scores 1-5 (5 = most favourable): cost, duration and disruption use generic SAP methodology characteristics; custom-code burden uses the verified share of impacted programs (${(A.impactShare * 100).toFixed(1)}%); data quality uses the verified master-data score; clean-core opportunity uses the verified released-API share. ${badge('Inferred')}`);
  if (ai?.approachRationale) p(esc(ai.approachRationale));

  // 20 Effort
  h1(sid(19), '20. Effort / Complexity Assessment');
  const size = (n: number, s: number, m: number, l: number) => n > l ? 'XL' : n > m ? 'L' : n > s ? 'M' : 'S';
  H.push(htmlTable([['STREAM', 'Workstream'], ['DRIVER', 'Verified driver'], ['SIZE', 'T-shirt size'], ['RULE', 'Rule']], [
    { STREAM: 'Custom-code remediation', DRIVER: `${fmt(A.cc.impacted.size)} impacted programs`, SIZE: size(A.cc.impacted.size, 50, 300, 1000), RULE: 'S \u226450, M \u2264300, L \u22641000, XL >1000' },
    { STREAM: 'Business Partner / CVI', DRIVER: `${fmt(A.cq.total + A.vq.total - A.custLinked - A.vendLinked)} records to synchronize`, SIZE: size(A.cq.total + A.vq.total - A.custLinked - A.vendLinked, 200, 2000, 10000), RULE: 'S \u2264200, M \u22642000, L \u226410000, XL >10000' },
    { STREAM: 'Data migration / archiving', DRIVER: `${F.dbReservedKb ? fmt(Math.round(F.dbReservedKb / 1048576)) : '?'} GB database`, SIZE: F.dbReservedKb ? size(F.dbReservedKb / 1048576, 50, 300, 1000) : 'n/a', RULE: 'S \u226450 GB, M \u2264300, L \u22641000, XL >1000' },
    { STREAM: 'Interfaces', DRIVER: `${fmt((F.mestyps || []).length)} message types, ${fmt((F.rfcdes || []).length)} RFC destinations`, SIZE: size((F.mestyps || []).length + (F.rfcdes || []).length, 50, 200, 600), RULE: 'S \u226450, M \u2264200, L \u2264600, XL >600' },
    { STREAM: 'Modifications / enhancements', DRIVER: `${fmt((F.adiraccess || []).length)} modified SAP objects, ${fmt((F.badiImpl || []).length + (A.byType.get('ENHO') || 0))} enhancements`, SIZE: size((F.adiraccess || []).length + (F.badiImpl || []).length + (A.byType.get('ENHO') || 0), 50, 300, 1000), RULE: 'S \u226450, M \u2264300, L \u22641000, XL >1000' },
    { STREAM: 'Finance (ML, ACDOCA, credit)', DRIVER: `${A.valAreas.length - A.mlActive} valuation areas without ML, ${(F.companyCodes || []).length} company codes`, SIZE: size(A.valAreas.length - A.mlActive + (F.companyCodes || []).length, 20, 100, 300), RULE: 'S \u226420, M \u2264100, L \u2264300, XL >300' },
    { STREAM: 'Security / roles', DRIVER: `${fmt(F.customRoles ?? 0)} custom roles, ${fmt(A.activeDialog.length)} active dialog users`, SIZE: size((F.customRoles ?? 0) + A.activeDialog.length, 100, 1000, 5000), RULE: 'S \u2264100, M \u22641000, L \u22645000, XL >5000' },
    { STREAM: 'Testing', DRIVER: `${active.length} active business areas`, SIZE: size(active.length, 3, 7, 11), RULE: 'S \u22643, M \u22647, L \u226411, XL >11' }
  ]));
  note(`${badge('Inferred')} sizes from ${badge('Verified')} drivers; no person-days are estimated because team productivity and scope decisions are not in the system.`);

  // 21 Backlog
  h1(sid(20), '21. Prioritized Remediation Backlog');
  H.push(htmlTable([['priority', 'Priority'], ['RISK', 'Risk'], ['action', 'Action'], ['area', 'Area'], ['owner', 'Owner'], ['dependency', 'Dependency'], ['complexity', 'Complexity'], ['id', 'Finding']], A.findings.filter(f => f.action).map(f => ({ ...f, RISK: riskCell(f.risk) })), ['RISK']));

  // 22 Roadmap
  h1(sid(21), '22. Migration Roadmap');
  const byP = (p: string) => A.findings.filter(f => f.priority === p && f.action).map(f => f.action);
  H.push(htmlTable([['PHASE', 'Phase'], ['CONTENT', 'Content (from this assessment)']], [
    { PHASE: '0 \u2014 Prepare (now)', CONTENT: ['Activate SCMON/UPL usage monitoring', 'Run SAP Readiness Check and Maintenance Planner', ...new Set(byP('P1'))].join('; ') },
    { PHASE: '1 \u2014 Explore', CONTENT: `Fit-to-standard workshops for ${active.map(m => m.id).join(', ')}; clean-core decisions; BTP target architecture; Fiori role design` },
    { PHASE: '2 \u2014 Realize', CONTENT: [...new Set(byP('P2'))].join('; ') || 'Remediation of P2 findings' },
    { PHASE: '3 \u2014 Test', CONTENT: 'Mock conversions, reconciliation, integration/regression/UAT (section 16)' },
    { PHASE: '4 \u2014 Deploy', CONTENT: 'Cutover per section 17, go/no-go' },
    { PHASE: '5 \u2014 Run', CONTENT: ['Hypercare', ...new Set(byP('P3')), 'Continuous clean-core governance (ATC in CI, released APIs only)'].join('; ') }
  ]));
  note(`${badge('Inferred')} sequencing; no calendar dates are given because timelines depend on decisions not stored in the system.`);

  // Appendix
  h1(sid(22), '23. Appendix \u2014 Evidence, Method and Limitations');
  p(`Discovery ran read-only against ${esc(c.sys)} (RFC_READ_TABLE, EM_GET_NUMBER_OF_ENTRIES, /sap/public/info) and ${esc(c.s4 ? `S/4HANA ${c.s4.label}` : 'no S/4HANA system')} (ADT read-only SQL: DD02L, DD03L, ARS_W_API_STATE, EDMSG, CVERS). Runtime ${Math.round((Date.now() - c.started) / 1000)} s.`);
  if (c.errors.length) { h2('Reads that failed (treated as Requires Validation)'); H.push(htmlTable([['step', 'Step'], ['error', 'SAP / system message']], c.errors)); }
  h2('Not verifiable from the connected systems');
  H.push(`<ul><li>Transaction and custom-code usage (usage tables found: ${esc((F.usageTables || []).join(', ') || 'none')}; ST03N ${esc(F.workload?.available ? `data for ${F.workload.month}` : `not available — ${F.workload?.message || 'no data'}`)})</li><li>SoD risks (GRC rule set)</li><li>HANA sizing, HA/DR and performance baselines</li><li>Non-SAP middleware, file and EDI-converter interfaces</li><li>Completeness against SAP's Simplification Item Catalog for the chosen target release (SAP Readiness Check)</li></ul>`);
  h2('Active business functions');
  H.push(htmlTable([['BFUNCTION', 'Business function'], ['TEXT', 'Description']], (F.businessFunctions || []).slice(0, 400)));

  const css = `body{font-family:Calibri,Arial,sans-serif;font-size:10pt;color:#1f2937}h1{font-size:16pt;color:#0c2340;border-bottom:2px solid #0c2340;margin-top:18pt;page-break-before:always}h2{font-size:12pt;color:#1e3a8a;margin-top:12pt}p.n{font-size:8.5pt;color:#4b5563}table.t{border-collapse:collapse;width:100%;margin:6pt 0}table.t th{background:#0c2340;color:#fff;font-size:8.5pt;padding:3pt;border:1px solid #94a3b8;text-align:left}table.t td{font-size:8.5pt;padding:3pt;border:1px solid #cbd5e1;vertical-align:top}table.bars{width:100%;border-collapse:collapse;margin:6pt 0}table.bars td{font-size:8.5pt;padding:1pt 3pt}td.bl{width:32%}td.bb{width:55%}td.bv{width:13%;text-align:right}table.tiles{width:100%;border-collapse:separate;border-spacing:4pt}table.tiles td{border:1px solid #cbd5e1;background:#f1f5f9;padding:6pt;text-align:center;vertical-align:top}.tv{font-size:16pt;font-weight:bold}.tl{font-size:8pt;color:#475569}.cover{padding:40pt 10pt}.ct{font-size:26pt;font-weight:bold;color:#0c2340;margin:0}.ct2{font-size:18pt;color:#1e3a8a;margin:0 0 20pt 0}`;
  return `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"><head><meta charset="utf-8"><title>ECC to S/4HANA Migration Assessment ${esc(c.sid)}</title><!--[if gte mso 9]><xml><w:WordDocument><w:View>Print</w:View><w:Zoom>100</w:Zoom></w:WordDocument></xml><![endif]--><style>@page Section1{size:29.7cm 21.0cm;mso-page-orientation:landscape;margin:1.5cm}div.Section1{page:Section1}${css}</style></head><body><div class="Section1">${H.join('\n')}</div></body></html>`;
}

// ---------- chat output ----------
function dashboard(c: Ctx, F: any, A: An) {
  const tilesData = [
    { label: 'Overall readiness (Inferred)', value: A.overall === null ? 'n/a' : `${A.overall}/100` },
    ...A.dims.filter(d => d.score !== null).map(d => ({ label: d.area, value: `${d.score}/100` })),
    { label: 'Recommended approach', value: A.best.APPROACH }
  ].slice(0, 8);
  return {
    type: 'live_kpi_dashboard', toolName: 'eccS4MigrationAssessment', agentName: AGENT,
    data: {
      title: `ECC \u2192 S/4HANA Migration Assessment \u2014 ${c.sys}`,
      subtitle: `Read-only live discovery; target data model checked in ${c.s4 ? `S/4HANA ${c.s4.label}` : 'no S/4HANA system'}`,
      tiles: tilesData,
      trend: A.createdPerYear.length ? { title: 'Custom objects created per year (TADIR)', amountLabel: 'Objects', points: A.createdPerYear.map(([y, n]) => ({ period: y, amount: n, count: n })) } : undefined,
      top: { title: 'Custom-code impact by S/4HANA-changed table (programs)', valueLabel: 'Programs', items: A.cc.changes.slice(0, 10).map(x => ({ name: `${x.table} \u2014 ${x.kind}`, value: x.programs })) },
      share: { title: 'Custom programs by classification', valueLabel: 'Programs', slices: [...A.clsCount.entries()].map(([name, value]) => ({ name, value })) },
      insights: A.findings.slice(0, 6).map(f => `${f.risk}: ${f.finding}`),
      note: 'Scores are ratios of live counts (formulas in the Word document). Recommendations are labelled Inferred.',
      meta: { scope: 'SAP ECC \u2192 S/4HANA assessment', totalRecords: (F.tadir || []).length, recordLabel: 'custom repository objects', filters: ['Read-only discovery'], dateRange: fd(c.today), sourceSystem: c.sys, dataTimestamp: new Date().toISOString(), detailShown: A.findings.length },
      exportTable: { columns: [{ key: 'id', label: 'ID' }, { key: 'risk', label: 'Risk' }, { key: 'area', label: 'Area' }, { key: 'finding', label: 'Finding' }, { key: 'evidence', label: 'Evidence' }, { key: 'recommendation', label: 'Recommendation' }, { key: 'priority', label: 'Priority' }, { key: 'basis', label: 'Basis' }], rows: A.findings, caption: 'Risk register' }
    }
  };
}

function chatTables(c: Ctx, F: any, A: An): Table[] {
  const t: Table[] = [];
  t.push({ title: 'Migration readiness score (ratios of live counts)', columns: [['AREA', 'Dimension'], ['SCORE', 'Score /100'], ['INPUTS', 'Verified inputs'], ['FORMULA', 'Formula']], rows: A.dims.map(d => ({ AREA: d.area, SCORE: d.score === null ? 'n/a' : d.score, INPUTS: d.inputs, FORMULA: d.formula })), note: `Overall ${A.overall ?? 'n/a'}/100 (unweighted average). Inferred score from verified inputs.` });
  t.push({ title: 'Risk register', columns: [['id', 'ID'], ['risk', 'Risk'], ['priority', 'Priority'], ['area', 'Area'], ['finding', 'Finding'], ['evidence', 'ECC evidence'], ['s4Impact', 'S/4HANA impact'], ['action', 'Required action'], ['owner', 'Owner'], ['basis', 'Basis']], rows: A.findings, note: 'Finding/evidence read live; impact and actions are SAP-standard guidance (Inferred) unless stated as verified.' });
  t.push({ title: 'Custom code impact by S/4HANA data-model change', columns: [['table', 'ECC table'], ['kind', 'S/4HANA change'], ['severity', 'Severity'], ['programs', 'Custom programs'], ['detail', 'Detail']], rows: A.cc.changes, note: `D010TAB where-used of ${fmt(A.masters.size)} custom programs checked against S/4HANA DD02L/ARS_W_API_STATE and row counts.` });
  t.push({ title: 'Custom programs to remediate', columns: [['OBJECT', 'Object'], ['CLASS', 'Classification'], ['SEVERITY', 'Severity'], ['TABLES', 'Changed tables used'], ['BASIS', 'Basis']], rows: A.impactedList, note: 'Classification rules are listed in the Word document (section 8).' });
  t.push({ title: 'Business Partner / CVI: account groups and BP grouping mapping', columns: [['SIDE', 'Side'], ['GROUP', 'Account group'], ['RECORDS', 'Records'], ['BP_GROUPING', 'BP grouping'], ['SAME_NUMBER', 'Same number'], ['BP_RANGE_EXTERNAL', 'BP range external'], ['STATUS', 'Status']], rows: A.groupMap, note: `Customers ${fmt(A.cq.total)} (linked ${fmt(A.custLinked)}), vendors ${fmt(A.vq.total)} (linked ${fmt(A.vendLinked)}); potential duplicates ${fmt(A.cq.duplicates + A.vq.duplicates)}.` });
  t.push({ title: 'IDoc interfaces and S/4HANA availability', columns: [['MESTYP', 'Message type'], ['DIRECTION', 'Direction'], ['PROFILES', 'Partner profiles'], ['IDOCS_24M', 'IDocs (24 months)'], ['ERRORS_24M', 'In error'], ['IN_S4', 'In S/4HANA'], ['CLASSIFICATION', 'Classification']], rows: A.interfaces, note: 'EDP13/EDP21/EDIDC (ECC) and EDMSG (S/4HANA).' });
  t.push({ title: 'Migration approach comparison (1-5, higher is better)', columns: [['APPROACH', 'Approach'], ['COST', 'Cost'], ['COMPLEXITY', 'Complexity'], ['DURATION', 'Duration'], ['CUSTOM_CODE', 'Custom-code burden'], ['DATA_QUALITY', 'Data quality'], ['DISRUPTION', 'Disruption'], ['CLEAN_CORE', 'Clean core'], ['TOTAL', 'Total']], rows: A.approaches, note: `Recommended: ${A.best.APPROACH} (Inferred; method in section 19 of the document).` });
  if (c.errors.length) t.push({ title: 'Reads that could not be completed (Requires Validation)', columns: [['step', 'Step'], ['error', 'SAP / system message']], rows: c.errors, note: 'These items are marked Requires Validation in the document.' });
  return t;
}

function summaryText(c: Ctx, F: any, A: An, ai: any): string {
  const crit = A.findings.filter(f => f.risk === 'Critical'), high = A.findings.filter(f => f.risk === 'High');
  const lines = [
    `**ECC \u2192 S/4HANA Fit-to-Standard & Migration Assessment for ${c.sys}** \u2014 read-only live discovery${c.s4 ? `, target data model checked in the connected S/4HANA system ${c.s4.label}` : ''}. Download the Word document below (23 sections, ${A.findings.length} findings).`,
    '',
    ai?.executiveSummary ? String(ai.executiveSummary).trim() : '',
    '',
    `**Readiness:** ${A.overall ?? 'n/a'}/100 (Inferred from verified ratios) \u2014 ${A.dims.filter(d => d.score !== null).map(d => `${d.area} ${d.score}`).join(', ')}.`,
    `**Critical findings:** ${crit.map(f => f.finding).join('; ') || 'none'}.`,
    `**High findings:** ${high.slice(0, 6).map(f => f.finding).join('; ') || 'none'}.`,
    `**Recommended approach (Inferred):** ${A.best.APPROACH}.`,
    c.errors.length ? `**Requires Validation:** ${c.errors.length} reads could not be completed (listed in the document appendix).` : ''
  ];
  return lines.filter((l, i) => l || (i > 0 && lines[i - 1])).join('\n');
}

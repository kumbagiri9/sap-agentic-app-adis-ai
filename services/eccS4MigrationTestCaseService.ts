// Server-only ECC -> S/4HANA migration TEST CASE agent. Builds Pre- and Post-Migration test cases from a read-only discovery
// of the connected ECC (RFC_READ_TABLE / EM_GET_NUMBER_OF_ENTRIES / RFC_SYSTEM_INFO). S/4HANA target objects, message types
// and business roles named in the cases are checked in the connected S/4HANA system (ADT read-only SQL) when one is available.
// A test case is only generated when its evidence was read live; every case quotes that evidence. Nothing is written.
import { activeEccSystem, activeSapSystem, listSapSystems } from './platform/sapSystems';
import { runWithSapSystem } from './platform/sapContext';
import { eccLiveSystemInfo } from './eccLiveConnector';
import { executeReadOnlySelect } from './hanaDbIntelligenceService';
import { readAll, rowCounts, spras, eccNow, addDays, fd, n0, fmt, quote, errText, countBy, fieldValueTexts, type Row, type Update } from './eccBasisLiveService';

export type TcLlm = (systemInstruction: string, prompt: string, json?: boolean) => Promise<string>;
type Phase = 'Pre-Migration' | 'Post-Migration';
type Level = 'High' | 'Medium' | 'Low';
type TC = {
  id: string; module: string; process: string; phase: Phase; category: string; scenario: string; preconditions: string;
  steps: string[]; expected: string; evidence: string; s4: string; priority: 'P1' | 'P2' | 'P3'; risk: Level; passFail: string; industry?: string;
};
type Def = Omit<TC, 'id' | 'phase'>;

const AGENT = 'SAP ECC \u2192 S/4HANA Migration Test Case Agent';

/** Requests for migration test cases / test suites (checked before the assessment request). */
export function isEccS4MigrationTestCaseRequest(query: string): boolean {
  const s = query.toLowerCase();
  if (/\b[ZY][A-Z0-9_]{3,}\b/.test(query)) return false;
  const tests = /\btest[- ]?(cases?|suites?|scripts?|scenarios?|plans?|catalog(ue)?)\b/.test(s);
  const s4 = /s\/?4\s*hana|\bs\/?4\b/.test(s);
  const mig = /migrat|conversion|transition|pre[- ]?migration|post[- ]?migration|cutover/.test(s);
  return tests && s4 && (mig || /\becc\b/.test(s));
}

// ---------- context ----------
type Ctx = { upd: Update; today: string; sys: string; sid: string; client: string; s4: { id: string; label: string } | null; log: { SOURCE: string; RESULT: string; MS: number }[]; started: number };
const say = (c: Ctx, m: string) => c.upd(AGENT, m);
const tick = () => new Promise<void>(r => setImmediate(r));
async function rd(c: Ctx, label: string, fn: () => Row[]): Promise<Row[] | undefined> {
  await tick();
  const t0 = Date.now();
  try {
    const r = fn();
    c.log.push({ SOURCE: label, RESULT: `OK \u2014 ${fmt(r.length)} rows`, MS: Date.now() - t0 });
    return r;
  } catch (e) {
    c.log.push({ SOURCE: label, RESULT: `ERROR \u2014 ${errText(e).slice(0, 220)}`, MS: Date.now() - t0 });
    return undefined;
  } finally { await tick(); }
}
const all = (table: string, fields: string[], where = '', cap = 3_000_000) => () => readAll(table, fields, where, cap).rows;
const prefixed = (table: string, fields: string[], field: string, prefixes: string[], extra = '') => () => {
  const out: Row[] = [];
  for (const p of prefixes) for (const r of readAll(table, fields, `${field} LIKE ${quote(`${p}%`)}${extra ? ` AND ${extra}` : ''}`, 3_000_000).rows) out.push(r);
  return out;
};
async function counts(c: Ctx, tables: string[]): Promise<Map<string, number>> {
  const m = new Map<string, number>();
  const uniq = [...new Set(tables)];
  for (let i = 0; i < uniq.length; i += 20) {
    await tick();
    try { for (const [k, v] of rowCounts(uniq.slice(i, i + 20))) m.set(k, v); }
    catch (e) { c.log.push({ SOURCE: `Row counts (${uniq.slice(i, i + 20).join(', ')})`, RESULT: `ERROR \u2014 ${errText(e).slice(0, 200)}`, MS: 0 }); }
  }
  // a chunk containing a table that does not exist can come back without counts for the other tables; ask singly
  for (const t of uniq.filter(x => (m.get(x) ?? -1) < 0)) {
    await tick();
    try { const v = rowCounts([t]).get(t); if (v !== undefined) m.set(t, v); } catch { m.set(t, -1); }
  }
  c.log.push({ SOURCE: `Row counts EM_GET_NUMBER_OF_ENTRIES (${uniq.length} tables)`, RESULT: `OK \u2014 ${m.size} tables`, MS: 0 });
  return m;
}
const cnt = (m: Map<string, number>, t: string) => Math.max(0, m.get(t) ?? 0);
const exists = (m: Map<string, number>, t: string) => (m.get(t) ?? -1) >= 0;
const isCustom = (n: string) => /^(Z|Y|SAPMZ|SAPMY|SAPLZ|SAPLY)/.test(n || '');
const top = <T>(m: Map<string, T[]>, n: number) => [...m.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, n);
const group = <T>(rows: T[], key: (r: T) => string) => { const m = new Map<string, T[]>(); for (const r of rows) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k)!.push(r); } return m; };
const latest = (rows: Row[], f: string) => rows.reduce((m, r) => (r[f] && r[f] !== '00000000' && r[f] > m ? r[f] : m), '');
const unpad = (s: string) => String(s || '').replace(/^0+(?=\d)/, '');
const list = (xs: string[], n = 8) => xs.length > n ? `${xs.slice(0, n).join(', ')} \u2026 (+${xs.length - n})` : xs.join(', ');

// ---------- S/4HANA reference (read-only ADT SQL) ----------
function s4RefSystem() {
  const a = activeSapSystem();
  if (a.type !== 'ECC' && a.url) return a;
  return listSapSystems().find(s => s.type !== 'ECC' && !!s.url);
}
async function s4q(c: Ctx, label: string, sql: string, max = 5000): Promise<Row[] | undefined> {
  if (!c.s4) return undefined;
  const t0 = Date.now();
  try {
    const r: any = await runWithSapSystem(c.s4.id, () => executeReadOnlySelect(sql, max));
    if ('error' in r) throw new Error(r.error);
    const rows = (r.rows || []).map((x: Record<string, unknown>) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k.toUpperCase(), String(v ?? '').trim()])));
    c.log.push({ SOURCE: `S/4HANA ${c.s4.label}: ${label}`, RESULT: `OK \u2014 ${fmt(rows.length)} rows`, MS: Date.now() - t0 });
    return rows;
  } catch (e) {
    c.log.push({ SOURCE: `S/4HANA ${c.s4.label}: ${label}`, RESULT: `ERROR \u2014 ${errText(e).slice(0, 200)}`, MS: Date.now() - t0 });
    return undefined;
  }
}
const sqlIn = (names: string[]) => names.map(n => `'${n.replace(/'/g, "''")}'`).join(', ');

// ---------- discovery ----------
const COUNT_TABLES = ['KNA1', 'LFA1', 'KNVK', 'CVI_CUST_LINK', 'CVI_VEND_LINK', 'BUT000', 'MARA', 'MARC', 'MBEW', 'MCH1', 'STKO', 'PLKO', 'CRHD', 'MDKP', 'VBAK', 'VBRK', 'LIKP', 'EKKO', 'EBAN', 'MKPF', 'MSEG',
  'BKPF', 'BSEG', 'BSID', 'BSIK', 'ANLA', 'CSKS', 'CEPC', 'KNKK', 'AUFK', 'AFKO', 'QALS', 'QMEL', 'EQUI', 'IFLOT', 'MPLA', 'LTAK', 'LQUA', 'T300', 'PROJ', 'PRPS', 'PA0001', 'NAST', 'SWWWIHEAD', 'VEKP',
  'EDIDC', 'TBTCO', 'FAGLFLEXA', 'COEP', 'KONV', 'VBUK', 'VBFA', 'SER01',
  // industry evidence
  'WRS1', 'WLK1', 'NPAT', 'EVER', 'DFKKOP', 'VLCVEHICLE', 'JITHD', 'FMIFIIT', 'OIGSV', 'TCLA'];

async function discover(c: Ctx) {
  const F: any = {};
  say(c, 'Reading system identity, release, software components, clients and organizational structure (read-only)...');
  F.info = (await eccLiveSystemInfo()) || {};
  c.log.push({ SOURCE: 'RFC_SYSTEM_INFO (/sap/public/info)', RESULT: F.info.RFCSYSID ? `OK \u2014 ${F.info.RFCSYSID}` : 'ERROR \u2014 not available', MS: 0 });
  F.cvers = await rd(c, 'Software components (CVERS)', all('CVERS', ['COMPONENT', 'RELEASE', 'EXTRELEASE', 'COMP_TYPE'])) || [];
  F.clients = await rd(c, 'Clients (T000)', all('T000', ['MANDT', 'MTEXT', 'CCCATEGORY'])) || [];
  F.t001 = await rd(c, 'Company codes (T001)', all('T001', ['BUKRS', 'BUTXT', 'LAND1', 'WAERS', 'KTOPL'])) || [];
  F.t001w = await rd(c, 'Plants / sites (T001W)', all('T001W', ['WERKS', 'NAME1', 'BWKEY', 'VLFKZ'])) || [];
  F.tvko = await rd(c, 'Sales organizations (TVKO)', all('TVKO', ['VKORG', 'BUKRS'])) || [];
  F.t024e = await rd(c, 'Purchasing organizations (T024E)', all('T024E', ['EKORG', 'BUKRS'])) || [];
  F.tka01 = await rd(c, 'Controlling areas (TKA01)', all('TKA01', ['KOKRS', 'BEZEI', 'WAERS'])) || [];
  F.t001k = await rd(c, 'Valuation areas (T001K)', all('T001K', ['BWKEY', 'BUKRS', 'MLBWA'])) || [];
  F.langs = await rd(c, 'Installed languages (T002C)', all('T002C', ['SPRAS'], "LAINST = 'X'")) || [];
  F.bfs = await rd(c, 'Active business functions (SFW_ACTIVE_B2)', all('SFW_ACTIVE_B2', ['BFUNCTION'], "X_OFF = ' '")) || [];
  F.newGl = (await rd(c, 'New G/L activation (FAGL_ACTIVEC)', all('FAGL_ACTIVEC', ['ACTIVE', 'SPLITMETHD'])))?.[0];
  F.ledgers = await rd(c, 'Ledgers (T881)', all('T881', ['RLDNR', 'APPL', 'XLEADING'])) || [];

  say(c, 'Counting live records per business area and industry solution (EM_GET_NUMBER_OF_ENTRIES)...');
  F.counts = await counts(c, COUNT_TABLES);

  say(c, 'Reading business-process usage: sales, billing and delivery document types...');
  F.vbak = await rd(c, 'Sales documents (VBAK)', all('VBAK', ['VBELN', 'AUART', 'VKORG', 'VTWEG', 'SPART', 'ERDAT'])) || [];
  F.vbrk = await rd(c, 'Billing documents (VBRK)', all('VBRK', ['VBELN', 'FKART', 'VKORG', 'BUKRS', 'FKDAT', 'RFBSK'])) || [];
  try { F.rfbskT = fieldValueTexts('VBRK', 'RFBSK'); } catch { F.rfbskT = new Map(); }
  F.likp = await rd(c, 'Deliveries (LIKP)', all('LIKP', ['VBELN', 'LFART', 'VSTEL', 'ERDAT'])) || [];
  F.tvakt = new Map((await rd(c, 'Sales document type texts (TVAKT)', all('TVAKT', ['AUART', 'BEZEI'], `SPRAS = ${quote(spras())}`)) || []).map(r => [r.AUART, r.BEZEI]));
  F.tvfkt = new Map((await rd(c, 'Billing type texts (TVFKT)', all('TVFKT', ['FKART', 'VTEXT'], `SPRAS = ${quote(spras())}`)) || []).map(r => [r.FKART, r.VTEXT]));
  F.tvlkt = new Map((await rd(c, 'Delivery type texts (TVLKT)', all('TVLKT', ['LFART', 'VTEXT'], `SPRAS = ${quote(spras())}`)) || []).map(r => [r.LFART, r.VTEXT]));
  say(c, 'Reading procurement and inventory usage: purchasing document types and goods-movement types...');
  F.ekko = await rd(c, 'Purchasing documents (EKKO)', all('EKKO', ['EBELN', 'BSART', 'BSTYP', 'EKORG', 'BUKRS', 'AEDAT'])) || [];
  F.t161t = new Map((await rd(c, 'Purchasing document type texts (T161T)', all('T161T', ['BSART', 'BSTYP', 'BATXT'], `SPRAS = ${quote(spras())}`)) || []).map(r => [`${r.BSTYP}|${r.BSART}`, r.BATXT]));
  F.mseg = await rd(c, 'Goods movements (MSEG movement type, plant)', all('MSEG', ['BWART', 'WERKS'])) || [];
  F.t156t = new Map((await rd(c, 'Movement type texts (T156HT)', all('T156HT', ['BWART', 'BTEXT'], `SPRAS = ${quote(spras())}`)) || []).map(r => [r.BWART, r.BTEXT]));
  F.mara = await rd(c, 'Materials (MARA type, deletion flag)', all('MARA', ['MTART', 'LVORM'])) || [];
  say(c, 'Reading finance usage: accounting document types per company code, open items, assets, cost centers...');
  F.bkpf = await rd(c, 'Accounting documents (BKPF company code, type, posting date)', all('BKPF', ['BUKRS', 'BLART', 'BUDAT'])) || [];
  F.t003t = new Map((await rd(c, 'Document type texts (T003T)', all('T003T', ['BLART', 'LTEXT'], `SPRAS = ${quote(spras())}`)) || []).map(r => [r.BLART, r.LTEXT]));
  F.bsid = await rd(c, 'Open customer items (BSID company code)', all('BSID', ['BUKRS'])) || [];
  F.bsik = await rd(c, 'Open vendor items (BSIK company code)', all('BSIK', ['BUKRS'])) || [];
  F.anla = await rd(c, 'Fixed assets (ANLA company code)', all('ANLA', ['BUKRS'])) || [];
  F.csks = await rd(c, 'Cost centers (CSKS controlling area)', all('CSKS', ['KOKRS'])) || [];
  say(c, 'Reading manufacturing, quality, maintenance and warehouse usage...');
  F.aufk = await rd(c, 'Orders (AUFK category, type, plant)', all('AUFK', ['AUFNR', 'AUTYP', 'AUART', 'WERKS', 'ERDAT'], "AUTYP IN ( '10' , '30' , '40' )")) || [];
  F.t003p = new Map((await rd(c, 'Order type texts (T003P)', all('T003P', ['AUART', 'TXT'], `SPRAS = ${quote(spras())}`)) || []).map(r => [r.AUART, r.TXT]));
  F.qals = await rd(c, 'Inspection lots (QALS type, plant)', all('QALS', ['ART', 'WERK'])) || [];
  F.tq30t = new Map((await rd(c, 'Inspection type texts (TQ30T)', all('TQ30T', ['ART', 'KURZTEXT'], `SPRACHE = ${quote(spras())}`)) || []).map(r => [r.ART, r.KURZTEXT]));
  F.qmel = await rd(c, 'Notifications (QMEL type)', all('QMEL', ['QMART'])) || [];
  F.tq80 = new Map(((await rd(c, 'Notification type categories (TQ80)', all('TQ80', ['QMART', 'QMTYP']))) || []).map(r => [r.QMART, r.QMTYP]));
  F.tq80t = new Map((await rd(c, 'Notification type texts (TQ80_T)', all('TQ80_T', ['QMART', 'QMARTX'], `SPRAS = ${quote(spras())}`)) || []).map(r => [r.QMART, r.QMARTX]));
  F.t300 = await rd(c, 'Warehouse numbers (T300)', all('T300', ['LGNUM'])) || [];
  F.lqua = await rd(c, 'Warehouse quants (LQUA warehouse)', all('LQUA', ['LGNUM'])) || [];
  F.nast = await rd(c, 'Output records (NAST application, output type)', all('NAST', ['KAPPL', 'KSCHL'])) || [];

  say(c, 'Reading customers and vendors for Business Partner / CVI test cases...');
  F.kna1 = await rd(c, 'Customers (KNA1)', all('KNA1', ['KUNNR', 'KTOKD', 'LIFNR', 'STCEG', 'PSTLZ', 'LAND1', 'LOEVM'])) || [];
  F.lfa1 = await rd(c, 'Vendors (LFA1)', all('LFA1', ['LIFNR', 'KTOKK', 'KUNNR', 'STCEG', 'PSTLZ', 'LAND1', 'LOEVM'])) || [];
  F.custLinks = await rd(c, 'CVI customer links (CVI_CUST_LINK)', all('CVI_CUST_LINK', ['CUSTOMER'])) || [];
  F.vendLinks = await rd(c, 'CVI vendor links (CVI_VEND_LINK)', all('CVI_VEND_LINK', ['VENDOR'])) || [];
  F.tbd001 = await rd(c, 'Customer account group \u2192 BP grouping (TBD001)', all('TBD001', ['KTOKD', 'BU_GROUP'])) || [];
  F.tbc001 = await rd(c, 'Vendor account group \u2192 BP grouping (TBC001)', all('TBC001', ['KTOKK', 'BU_GROUP'])) || [];

  say(c, 'Reading custom objects: transactions, packages, RFC modules, BAdIs, user exits, appends, forms, modifications...');
  F.tadir = await rd(c, 'Custom repository objects (TADIR Z*/Y*)', prefixed('TADIR', ['OBJECT', 'OBJ_NAME', 'DEVCLASS'], 'OBJ_NAME', ['Z', 'Y'], "PGMID = 'R3TR'")) || [];
  F.ztc = await rd(c, 'Custom transactions (TSTC Z*/Y*)', prefixed('TSTC', ['TCODE', 'PGMNA'], 'TCODE', ['Z', 'Y'])) || [];
  F.ztct = new Map((await rd(c, 'Custom transaction texts (TSTCT)', prefixed('TSTCT', ['TCODE', 'TTEXT'], 'TCODE', ['Z', 'Y'], `SPRSL = ${quote(spras())}`)) || []).map(r => [r.TCODE, r.TTEXT]));
  F.rfcFm = await rd(c, 'Custom RFC-enabled function modules (TFDIR)', prefixed('TFDIR', ['FUNCNAME', 'PNAME'], 'FUNCNAME', ['Z', 'Y'], "FMODE = 'R'")) || [];
  F.badi = await rd(c, 'Custom BAdI implementations (SXC_ATTR)', prefixed('SXC_ATTR', ['IMP_NAME', 'ACTIVE'], 'IMP_NAME', ['Z', 'Y'])) || [];
  F.badiExit = await rd(c, 'BAdI definition per implementation (SXC_EXIT)', prefixed('SXC_EXIT', ['EXIT_NAME', 'IMP_NAME'], 'IMP_NAME', ['Z', 'Y'])) || [];
  F.cmod = await rd(c, 'Customer-exit projects (MODATTR)', prefixed('MODATTR', ['NAME', 'STATUS'], 'NAME', ['Z', 'Y'])) || [];
  F.cmodAct = await rd(c, 'Customer-exit enhancements (MODACT)', prefixed('MODACT', ['NAME', 'MEMBER'], 'NAME', ['Z', 'Y'])) || [];
  F.appends = await rd(c, 'Append structures on standard tables (DD02L)', prefixed('DD02L', ['TABNAME', 'SQLTAB'], 'TABNAME', ['Z', 'Y'], "TABCLASS = 'APPEND' AND AS4LOCAL = 'A'")) || [];
  const bases = [...new Set((F.appends as Row[]).map(r => r.SQLTAB).filter(t => t && !isCustom(t)))];
  F.appendBaseClass = new Map((await rd(c, 'Dictionary class of appended tables (DD02L)', () => { const out: Row[] = []; for (let i = 0; i < bases.length; i += 100) out.push(...readAll('DD02L', ['TABNAME', 'TABCLASS'], `AS4LOCAL = 'A' AND TABNAME IN ( ${bases.slice(i, i + 100).map(quote).join(' , ')} )`).rows); return out; }) || []).map(r => [r.TABNAME, r.TABCLASS]));
  F.ztabs = await rd(c, 'Custom application tables (DD02L)', prefixed('DD02L', ['TABNAME', 'CONTFLAG'], 'TABNAME', ['Z', 'Y'], "TABCLASS = 'TRANSP' AND AS4LOCAL = 'A' AND CONTFLAG = 'A'")) || [];
  F.tnapr = (await rd(c, 'Output types with forms/programs (TNAPR)', all('TNAPR', ['KAPPL', 'KSCHL', 'NACHA', 'PGNAM', 'FONAM', 'SFORM']))) || [];
  F.mods = await rd(c, 'Modifications of SAP objects (SMODILOG)', all('SMODILOG', ['OBJ_TYPE', 'OBJ_NAME'], '', 200_000)) || [];
  say(c, 'Counting records in custom application tables...');
  const zt = (F.ztabs as Row[]).map(r => r.TABNAME).sort().slice(0, 400);
  F.ztabCounts = await counts(c, zt);
  F.ztabScope = { total: F.ztabs.length, counted: zt.length };

  say(c, 'Reading interfaces: RFC destinations, logical systems, partner profiles, ALE model and IDoc traffic (24 months)...');
  F.rfcdes = await rd(c, 'RFC destinations (RFCDES)', all('RFCDES', ['RFCDEST', 'RFCTYPE'])) || [];
  F.tbdls = await rd(c, 'Logical systems (TBDLS)', all('TBDLS', ['LOGSYS'])) || [];
  F.edp13 = await rd(c, 'Outbound partner profiles (EDP13)', all('EDP13', ['RCVPRN', 'RCVPRT', 'MESTYP', 'IDOCTYP'])) || [];
  F.edp21 = await rd(c, 'Inbound partner profiles (EDP21)', all('EDP21', ['SNDPRN', 'SNDPRT', 'MESTYP'])) || [];
  F.idocFrom = addDays(c.today, -730);
  F.edidc = await rd(c, 'IDocs of the last 24 months (EDIDC)', all('EDIDC', ['MESTYP', 'DIRECT', 'STATUS', 'CREDAT'], `CREDAT >= ${quote(F.idocFrom)}`)) || [];
  if (!F.edidc.length && cnt(F.counts, 'EDIDC') > 0) {
    F.idocLatestWindow = true;
    F.edidc = await rd(c, 'IDocs, latest 50,000 (EDIDC; none in the last 24 months)', () => readAll('EDIDC', ['MESTYP', 'DIRECT', 'STATUS', 'CREDAT'], '', 50_000).rows) || [];
  }
  F.teds2 = new Map((await rd(c, 'IDoc status texts (TEDS2)', all('TEDS2', ['STATUS', 'DESCRP'], `LANGUA = ${quote(spras())}`)) || []).map(r => [r.STATUS, r.DESCRP]));

  say(c, 'Reading scheduled background jobs, security set-up and database statistics...');
  F.tbtcs = await rd(c, 'Scheduled jobs (TBTCS)', all('TBTCS', ['JOBNAME', 'JOBCOUNT', 'PERIODIC', 'SDLSTRTDT', 'SDLSTRTTM'])) || [];
  if (F.tbtcs.length) F.tbtcp = await rd(c, 'Scheduled job steps (TBTCP)', all('TBTCP', ['JOBNAME', 'JOBCOUNT', 'STEPCOUNT', 'PROGNAME', 'VARIANT', 'AUTHCKNAM'], (F.tbtcs as Row[]).slice(0, 200).map(j => `( JOBNAME = ${quote(j.JOBNAME)} AND JOBCOUNT = ${quote(j.JOBCOUNT)} )`).join(' OR '))) || [];
  F.usr02 = await rd(c, 'Users (USR02 type, lock)', all('USR02', ['BNAME', 'USTYP', 'UFLAG'])) || [];
  F.sapAll = await rd(c, 'SAP_ALL / SAP_NEW holders (UST04)', all('UST04', ['BNAME', 'PROFILE'], "PROFILE IN ( 'SAP_ALL' , 'SAP_NEW' )")) || [];
  F.zroles = await rd(c, 'Custom roles (AGR_DEFINE)', prefixed('AGR_DEFINE', ['AGR_NAME'], 'AGR_NAME', ['Z', 'Y'])) || [];
  F.zauth = await rd(c, 'Custom authorization objects (TOBJ)', prefixed('TOBJ', ['OBJCT', 'OCLSS'], 'OBJCT', ['Z', 'Y'])) || [];
  if (/MSS/i.test(F.info.RFCDBSYS || '')) F.dbTop = (await rd(c, 'Largest tables (MSSDBSTATT)', all('MSSDBSTATT', ['TABLENAME', 'RESERVED', 'TOTALROWS'], 'RESERVED > 1048576', 5000)) || []).sort((a, b) => n0(b.RESERVED) - n0(a.RESERVED)).slice(0, 12);
  // full reads are authoritative where the count call returned nothing for a table
  const read: [string, Row[]][] = [['VBAK', F.vbak], ['VBRK', F.vbrk], ['LIKP', F.likp], ['EKKO', F.ekko], ['MSEG', F.mseg], ['MARA', F.mara], ['BKPF', F.bkpf], ['BSID', F.bsid], ['BSIK', F.bsik], ['ANLA', F.anla], ['CSKS', F.csks], ['QALS', F.qals], ['QMEL', F.qmel], ['NAST', F.nast], ['KNA1', F.kna1], ['LFA1', F.lfa1], ['LQUA', F.lqua]];
  for (const [t, rows] of read) if (rows?.length && cnt(F.counts, t) < rows.length) F.counts.set(t, rows.length);
  return F;
}

// Target objects named in post-migration S/4 validation; checked in the connected S/4HANA dictionary.
const S4_TARGETS = ['MATDOC', 'ACDOCA', 'BUT000', 'BUT100', 'CVI_CUST_LINK', 'CVI_VEND_LINK', 'UKMBP_CMS_SGM', 'PRCD_ELEMENTS', 'FAAT_DOC_IT', 'VBAK', 'VBAP', 'VBUK', 'VBUP', 'KONV', 'MKPF', 'MSEG', 'BSEG', 'FAGLFLEXA', 'COEP', 'ANEP', 'KNKK', 'KNA1', 'LFA1', 'MARA', 'LQUA', 'MLDOC', 'QALS', 'AUFK', 'EQUI', 'NAST', 'PA0001'];
async function discoverS4(c: Ctx, F: any) {
  if (!c.s4) { c.log.push({ SOURCE: 'S/4HANA target reference', RESULT: 'ERROR \u2014 no S/4HANA system is connected; S/4 validation steps stay "to validate in the target"', MS: 0 }); return; }
  say(c, `Checking target objects, message types and business roles in the connected S/4HANA system ${c.s4.label} (read-only)...`);
  F.s4Rel = await s4q(c, 'Release (CVERS)', "SELECT component, release, extrelease FROM cvers WHERE component IN ('S4CORE', 'SAP_BASIS', 'SAP_UI')", 20);
  const appendBases = [...new Set((F.appends as Row[]).map(r => r.SQLTAB).filter(t => t && !isCustom(t)))].slice(0, 300);
  const names = [...new Set([...S4_TARGETS, ...appendBases])];
  const dd: Row[] = [];
  for (let i = 0; i < names.length; i += 150) { const r = await s4q(c, 'Dictionary objects (DD02L)', `SELECT tabname, tabclass, viewref FROM dd02l WHERE as4local = 'A' AND tabname IN ( ${sqlIn(names.slice(i, i + 150))} )`); if (r) dd.push(...r); }
  F.s4dd = new Map(dd.map(r => [r.TABNAME, r]));
  const msg = [...new Set([...(F.edp13 as Row[]).map(r => r.MESTYP), ...(F.edp21 as Row[]).map(r => r.MESTYP), ...(F.edidc as Row[]).map(r => r.MESTYP)].filter(Boolean))];
  const ed: Row[] = [];
  for (let i = 0; i < msg.length; i += 150) { const r = await s4q(c, 'Message types (EDMSG)', `SELECT msgtyp FROM edmsg WHERE msgtyp IN ( ${sqlIn(msg.slice(i, i + 150))} )`); if (r) ed.push(...r); }
  F.s4msg = msg.length ? new Set(ed.map(r => r.MSGTYP)) : undefined;
  F.s4roles = await s4q(c, 'SAP business roles (AGR_TEXTS SAP_BR_*)', "SELECT agr_name, text FROM agr_texts WHERE agr_name LIKE 'SAP_BR_%' AND spras = 'E' AND line = '00000'", 3000);
}

// ---------- industry context (only from evidence read live) ----------
type Industry = { INDUSTRY: string; STATUS: 'In use (data verified)' | 'Minimal data only' | 'Installed / activated, no data' | 'Not evidenced'; EVIDENCE: string };
function industries(F: any): Industry[] {
  const c = F.counts as Map<string, number>;
  const bfs: string[] = (F.bfs as Row[]).map(r => r.BFUNCTION);
  const comps = new Set((F.cvers as Row[]).map(r => r.COMPONENT));
  const bf = (re: RegExp) => bfs.filter(b => re.test(b));
  const mt = countBy(F.mara as Row[], r => r.MTART);
  const sites = (F.t001w as Row[]).filter(r => r.VLFKZ === 'A').length, dcs = (F.t001w as Row[]).filter(r => r.VLFKZ === 'B').length;
  const prodOrders = (F.aufk as Row[]).filter(r => r.AUTYP === '10').length, procOrders = (F.aufk as Row[]).filter(r => r.AUTYP === '40').length;
  const out: Industry[] = [];
  // vol = business records proving use; fewer than 100 is reported as minimal data and gets no industry test cases
  const add = (name: string, vol: number, installed: boolean, ev: string[]) => out.push({ INDUSTRY: name, STATUS: vol >= 100 ? 'In use (data verified)' : vol > 0 ? 'Minimal data only' : installed ? 'Installed / activated, no data' : 'Not evidenced', EVIDENCE: ev.filter(Boolean).join('; ') || 'no evidence found' });
  add('Manufacturing (discrete / process)', cnt(c, 'STKO') > 0 ? prodOrders + procOrders : 0, false, [prodOrders ? `${fmt(prodOrders)} production orders (AUFK category 10)` : '', procOrders ? `${fmt(procOrders)} process orders (AUFK category 40)` : '', cnt(c, 'STKO') ? `${fmt(cnt(c, 'STKO'))} BOM headers (STKO)` : '', mt.get('FERT') ? `${fmt(mt.get('FERT')!)} finished goods (MARA FERT)` : '', mt.get('HALB') ? `${fmt(mt.get('HALB')!)} semi-finished (HALB)` : '']);
  const retailBf = bf(/^ISR_|RETAIL|^\/DSD\//);
  add('Retail / wholesale distribution', sites + dcs > 0 ? cnt(c, 'WRS1') + cnt(c, 'WLK1') + (mt.get('HAWA') || 0) : 0, retailBf.length > 0 || comps.has('EA-RETAIL'),
    [sites ? `${sites} stores (T001W VLFKZ A)` : '', dcs ? `${dcs} distribution centers (VLFKZ B)` : '', mt.get('HAWA') ? `${fmt(mt.get('HAWA')!)} trading goods (MARA HAWA)` : '', cnt(c, 'WRS1') ? `${fmt(cnt(c, 'WRS1'))} assortments (WRS1)` : '', cnt(c, 'WLK1') ? `${fmt(cnt(c, 'WLK1'))} listing conditions (WLK1)` : '', retailBf.length ? `business functions ${list(retailBf, 4)}` : '', comps.has('EA-RETAIL') ? 'component EA-RETAIL' : '']);
  const dimp = bf(/DIMP|^AUTO|VMS/);
  add('Automotive / discrete industries (DIMP)', cnt(c, 'VLCVEHICLE') + cnt(c, 'JITHD'), dimp.length > 0 || comps.has('ECC-DIMP'), [cnt(c, 'VLCVEHICLE') ? `${fmt(cnt(c, 'VLCVEHICLE'))} vehicles (VLCVEHICLE)` : '', cnt(c, 'JITHD') ? `${fmt(cnt(c, 'JITHD'))} JIT calls (JITHD)` : '', dimp.length ? `business functions ${list(dimp, 4)}` : '', comps.has('ECC-DIMP') ? 'component ECC-DIMP' : '']);
  add('Healthcare (IS-H)', cnt(c, 'NPAT'), comps.has('IS-H') || bf(/^ISH/).length > 0, [cnt(c, 'NPAT') ? `${fmt(cnt(c, 'NPAT'))} patients (NPAT)` : '', comps.has('IS-H') ? 'component IS-H' : '']);
  add('Utilities (IS-U)', cnt(c, 'EVER'), comps.has('IS-UT') || bf(/^ISU/).length > 0, [cnt(c, 'EVER') ? `${fmt(cnt(c, 'EVER'))} utility contracts (EVER)` : '', comps.has('IS-UT') ? 'component IS-UT' : '']);
  const ins = bf(/INSUR|FSCD|FS_CD|^FS-|^EA-FS$/);
  add('Contract accounting FI-CA (insurance FS-CD, utilities, telco)', cnt(c, 'DFKKOP'), comps.has('FI-CA') || ins.length > 0, [cnt(c, 'DFKKOP') ? `${fmt(cnt(c, 'DFKKOP'))} contract-accounting items (DFKKOP)` : '', comps.has('FI-CA') ? 'component FI-CA installed' : '', ins.length ? `business functions ${list(ins, 4)}` : '']);
  add('Oil & gas (IS-OIL)', cnt(c, 'OIGSV'), comps.has('IS-OIL'), [cnt(c, 'OIGSV') ? `${fmt(cnt(c, 'OIGSV'))} shipments (OIGSV)` : '', comps.has('IS-OIL') ? 'component IS-OIL' : '']);
  add('Public sector (Funds Management)', cnt(c, 'FMIFIIT'), comps.has('EA-PS'), [cnt(c, 'FMIFIIT') ? `${fmt(cnt(c, 'FMIFIIT'))} FM actual line items (FMIFIIT)` : '', comps.has('EA-PS') ? 'component EA-PS' : '']);
  const ccPosted = new Set((F.bkpf as Row[]).map(r => r.BUKRS)).size;
  add('Finance-centric operations (shared services, treasury, multi-company)', ccPosted > 1 ? cnt(c, 'BKPF') : 0, false, [`${(F.t001 as Row[]).length} company codes (T001), ${ccPosted} with postings`, `${fmt(cnt(c, 'BKPF'))} accounting documents (BKPF)`, `${[...new Set((F.t001 as Row[]).map(r => r.WAERS))].length} company-code currencies`]);
  return out;
}

// ---------- test case generation ----------
function generate(c: Ctx, F: any) {
  const C = F.counts as Map<string, number>;
  const tcs: TC[] = [];
  const seq = new Map<string, number>();
  const s4Name = c.s4 ? `S/4HANA ${c.s4.label}` : 'the target S/4HANA system';
  const tab = (t: string) => { const r: Row | undefined = F.s4dd?.get(t); return r ? `${t} exists in ${s4Name} as ${r.TABCLASS}${r.VIEWREF ? ` (reads redirected to ${r.VIEWREF})` : ''}` : F.s4dd ? `${t} not found in ${s4Name}` : `${t}: to validate in the target`; };
  const roles = (re: RegExp) => {
    const hit = ((F.s4roles || []) as Row[]).filter(x => re.test(x.TEXT));
    const generic = hit.filter(x => !/_[A-Z]{2}$/.test(x.AGR_NAME) && !/\bfor [A-Z]/.test(x.TEXT));
    const r = (generic.length ? generic : hit).sort((a, b) => String(a.TEXT).length - String(b.TEXT).length).slice(0, 3).map(x => `${x.AGR_NAME} (${x.TEXT})`); return r.length ? r.join(', ') : F.s4roles ? 'no matching SAP_BR_* role found in the connected S/4HANA \u2014 design a custom business role' : 'business role to be assigned in the target'; };
  const push = (phase: Phase, d: Def) => { const k = `${phase === 'Pre-Migration' ? 'PRE' : 'POST'}-${d.module}`; const n = (seq.get(k) || 0) + 1; seq.set(k, n); tcs.push({ ...d, phase, id: `${k}-${String(n).padStart(3, '0')}` }); };
  const pair = (pre: Def, post: Def) => { push('Pre-Migration', pre); push('Post-Migration', post); };
  const ecc = c.sys;

  // ---- Technical / Basis ----
  const sapAppl = (F.cvers as Row[]).find(r => r.COMPONENT === 'SAP_APPL'), sapBasis = (F.cvers as Row[]).find(r => r.COMPONENT === 'SAP_BASIS');
  const s4core = ((F.s4Rel || []) as Row[]).find(r => r.COMPONENT === 'S4CORE');
  pair(
    { module: 'BASIS', process: 'System conversion readiness', category: 'Technical', scenario: 'Capture the source release, Unicode status and database as the conversion baseline', preconditions: 'Read access to the source system (SM51 / System > Status).', steps: ['Open System > Status and SM51 release information.', `Confirm SAP_APPL ${sapAppl?.RELEASE || '?'} SP ${sapAppl?.EXTRELEASE || '?'} and SAP_BASIS ${sapBasis?.RELEASE || '?'}.`, `Confirm Unicode code page ${F.info.RFCCHARTYP || '?'} and database ${F.info.RFCDBSYS || '?'}.`, 'Record the values in the conversion runbook and Maintenance Planner input.'], expected: 'Release, SP, Unicode and DB values match the evidence and are documented as the conversion start point.', evidence: `RFC_SYSTEM_INFO: ${F.info.RFCSYSID || ''} release ${F.info.RFCSAPRL || ''}, kernel ${F.info.RFCKERNRL || ''}, DB ${F.info.RFCDBSYS || ''}, OS ${F.info.RFCOPSYS || ''}, code page ${F.info.RFCCHARTYP || ''}; CVERS SAP_APPL ${sapAppl?.RELEASE || ''}/${sapAppl?.EXTRELEASE || ''}`, s4: s4core ? `Target reference ${s4Name} runs S4CORE ${s4core.RELEASE} SP ${s4core.EXTRELEASE}` : 'Target release from the Maintenance Planner stack', priority: 'P1', risk: 'High', passFail: 'Pass: every value captured and the Unicode code page is a Unicode code page (4102/4103). Fail: non-Unicode or values not confirmed.' },
    { module: 'BASIS', process: 'System conversion verification', category: 'Technical', scenario: 'Verify the converted system release, HANA database and component stack', preconditions: 'SUM conversion (incl. DMO if the source DB is not HANA) completed.', steps: ['Open System > Status / SM51 in the converted system.', 'Check S4CORE release and SP against the Maintenance Planner stack.', 'Check the database is SAP HANA and the kernel is the planned release.', 'Run SICK and check SM21 / ST22 for errors of the first 24 hours.'], expected: 'S4CORE at the planned release, database SAP HANA, no installation check errors.', evidence: `Source DB ${F.info.RFCDBSYS || '?'} (${/HDB|HANA/i.test(F.info.RFCDBSYS || '') ? 'already HANA' : 'database migration to HANA required'}); SAP_APPL ${sapAppl?.RELEASE || '?'}`, s4: s4core ? `Reference ${s4Name}: S4CORE ${s4core.RELEASE} SP ${s4core.EXTRELEASE}` : 'S4CORE release to validate in the target', priority: 'P1', risk: 'High', passFail: 'Pass: S4CORE/HANA as planned and SICK clean. Fail: any installation check error or wrong stack.' });
  const addons = (F.cvers as Row[]).filter(r => !/^(SAP_|EA-|HR-|IS-|ECC-|FI-|PI_BASIS|ST-|SAP_UI|BBPCRM|WEBCUIF|GBX|ELM|FINBASIS|SEM-BW|LSOFE|MDG|INSURANCE|ERECRUIT|FSCM|BI_CONT|DMIS|UIX|IW_|GW_|SRA|UI)/.test(r.COMPONENT));
  if (addons.length) pair(
    { module: 'BASIS', process: 'Add-on compatibility', category: 'Technical', scenario: `Confirm an S/4HANA-compatible version or uninstall path for each of the ${addons.length} non-core add-ons`, preconditions: 'Add-on vendor contacts available.', steps: ['List the add-ons from SAINT / CVERS.', 'For each add-on obtain the vendor statement for the target S/4HANA release.', 'Decide keep / upgrade / uninstall and record it in the Maintenance Planner.'], expected: 'Every add-on has a documented decision; none blocks the Maintenance Planner calculation.', evidence: `CVERS add-ons: ${list(addons.map(r => `${r.COMPONENT} ${r.RELEASE}`), 15)}`, s4: 'Maintenance Planner must accept the add-on stack for the target release', priority: 'P1', risk: 'High', passFail: 'Pass: all add-ons decided and Maintenance Planner stack calculated. Fail: any add-on without a compatible path.' },
    { module: 'BASIS', process: 'Add-on verification', category: 'Technical', scenario: 'Verify the kept add-ons are installed at compatible versions and their transactions work', preconditions: 'Conversion completed.', steps: ['Check CVERS in the converted system for each kept add-on.', 'Execute one key transaction of each kept add-on.', 'Confirm uninstalled add-ons left no orphaned objects (SAINT log).'], expected: 'Kept add-ons at target versions and functional; uninstalled ones removed cleanly.', evidence: `${addons.length} add-ons in ECC CVERS`, s4: 'CVERS of the converted system', priority: 'P2', risk: 'Medium', passFail: 'Pass: every kept add-on transaction runs. Fail: dump or missing component.' });
  const bfn = (F.bfs as Row[]).length;
  if (bfn) pair(
    { module: 'BASIS', process: 'Business function compatibility', category: 'Technical', scenario: `Check the ${bfn} active business functions against the S/4HANA "always-on / always-off / compatible" list`, preconditions: 'SAP Readiness Check / Maintenance Planner access.', steps: ['Export active business functions (SFW5).', 'Run the business-function check in Maintenance Planner for the target release.', 'Document always-off functions that block the conversion.'], expected: 'No active business function is "always off" for the target release, or a resolution is documented.', evidence: `SFW_ACTIVE_B2: ${bfn} active business functions (e.g. ${list((F.bfs as Row[]).map(r => r.BFUNCTION), 6)})`, s4: 'Business functions active after conversion (SFW5) per the target release', priority: 'P1', risk: 'High', passFail: 'Pass: no blocking business function. Fail: Maintenance Planner reports an incompatible active business function.' },
    { module: 'BASIS', process: 'Business function verification', category: 'Technical', scenario: 'Verify the expected business functions are active after conversion', preconditions: 'Conversion completed.', steps: ['Open SFW5 in the converted system.', 'Compare with the pre-migration export.', 'Investigate any function switched off by the conversion.'], expected: 'Business functions match the conversion design.', evidence: `${bfn} active business functions in ECC`, s4: 'SFW5 in the converted system', priority: 'P3', risk: 'Low', passFail: 'Pass: list reconciles with the design. Fail: unexplained differences.' });
  const langs = (F.langs as Row[]).map(r => r.SPRAS);
  if (langs.length > 1) push('Post-Migration', { module: 'BASIS', process: 'Languages', category: 'Technical', scenario: `Verify all ${langs.length} installed languages are available after conversion`, preconditions: 'Language import (SMLT) completed.', steps: ['Log on in each installed language.', 'Open a standard and a custom transaction and check texts.', 'Run SMLT check for incomplete imports.'], expected: 'Every language from ECC is installed with complete texts.', evidence: `T002C installed languages: ${langs.join(', ')}`, s4: 'SMLT / T002C in the converted system', priority: 'P2', risk: 'Medium', passFail: 'Pass: logon and texts in every language. Fail: language missing or untranslated SAP texts.' });
  if ((F.tbdls as Row[]).length) push('Post-Migration', { module: 'BASIS', process: 'Logical system conversion (BDLS)', category: 'Technical', scenario: `Verify logical system names after system copy / conversion for ${(F.tbdls as Row[]).length} logical systems`, preconditions: 'BDLS executed where the target system has a new logical system name.', steps: ['Check SCC4 client logical system.', 'Check TBDLS, partner profiles (WE20) and ALE model (BD64) reference the new names.', 'Send one test IDoc per active partner.'], expected: 'No reference to the source logical system remains unless intended.', evidence: `TBDLS: ${list((F.tbdls as Row[]).map(r => r.LOGSYS), 10)}`, s4: 'TBDLS / SCC4 of the converted system', priority: 'P1', risk: 'High', passFail: 'Pass: IDoc test per partner succeeds with the new logical system. Fail: IDocs routed to the source logical system.' });

  // ---- Business Partner / CVI ----
  const custLinked = new Set((F.custLinks as Row[]).map(r => r.CUSTOMER)), vendLinked = new Set((F.vendLinks as Row[]).map(r => r.VENDOR));
  const kna1 = F.kna1 as Row[], lfa1 = F.lfa1 as Row[];
  if (kna1.length || lfa1.length) {
    const tbd = new Map((F.tbd001 as Row[]).map(r => [r.KTOKD, r.BU_GROUP])), tbc = new Map((F.tbc001 as Row[]).map(r => [r.KTOKK, r.BU_GROUP]));
    const cg = top(group(kna1, r => r.KTOKD), 12), vg = top(group(lfa1, r => r.KTOKK), 12);
    const unmappedC = cg.filter(([g]) => !tbd.has(g)), unmappedV = vg.filter(([g]) => !tbc.has(g));
    pair(
      { module: 'BP', process: 'Customer/vendor integration (CVI) configuration', category: 'Business Partner / CVI', scenario: 'Verify every customer and vendor account group with data is mapped to a BP grouping', preconditions: 'CVI customizing transported (MDS_LOAD_COCKPIT / SPRO Master Data Synchronization).', steps: ['Open the account-group-to-BP-grouping mapping (TBD001 customers, TBC001 vendors).', 'Compare with the account groups in use listed in the evidence.', 'Check number-range consistency (same numbers or internal).'], expected: 'Every account group in use has a BP grouping with a consistent number range.', evidence: `Customer groups in use (KNA1): ${cg.map(([g, r]) => `${g} ${fmt(r.length)}`).join(', ')}; unmapped: ${unmappedC.map(([g]) => g).join(', ') || 'none'}. Vendor groups (LFA1): ${vg.map(([g, r]) => `${g} ${fmt(r.length)}`).join(', ')}; unmapped: ${unmappedV.map(([g]) => g).join(', ') || 'none'}`, s4: tab('BUT000'), priority: 'P1', risk: unmappedC.length + unmappedV.length ? 'High' : 'Medium', passFail: 'Pass: zero unmapped account groups with data. Fail: any account group in use without BP grouping.' },
      { module: 'BP', process: 'Business partner conversion result', category: 'Business Partner / CVI', scenario: 'Reconcile converted business partners with ECC customers and vendors', preconditions: 'CVI synchronization run completed (MDS_LOAD_COCKPIT).', steps: ['Count CVI_CUST_LINK and CVI_VEND_LINK entries in the converted system.', 'Compare with the ECC customer and vendor counts in the evidence.', 'Open 5 converted BPs per account group in BP and check roles, addresses, bank and tax data.'], expected: `Every customer (${fmt(kna1.length)}) and vendor (${fmt(lfa1.length)}) has exactly one linked business partner with correct roles.`, evidence: `KNA1 ${fmt(kna1.length)} (linked before conversion ${fmt(custLinked.size)}); LFA1 ${fmt(lfa1.length)} (linked ${fmt(vendLinked.size)})`, s4: `${tab('CVI_CUST_LINK')}; ${tab('CVI_VEND_LINK')}; ${tab('BUT000')}`, priority: 'P1', risk: 'High', passFail: 'Pass: link counts equal ECC counts and sampled BPs complete. Fail: any customer/vendor without BP.' });
    const dual = kna1.filter(r => r.LIFNR).length;
    if (dual) push('Post-Migration', { module: 'BP', process: 'Customer-vendor as one business partner', category: 'Business Partner / CVI', scenario: `Verify the ${fmt(dual)} customers that are also vendors converted into one BP with both roles`, preconditions: 'CVI conversion completed.', steps: ['Pick 5 customers with a vendor reference (KNA1-LIFNR).', 'Open the BP and check roles FLCU00/FLCU01 and FLVN00/FLVN01 on the same BP.', 'Post a test clearing between the customer and vendor account.'], expected: 'One BP holds both roles; clearing between the accounts works.', evidence: `KNA1-LIFNR filled for ${fmt(dual)} customers`, s4: tab('BUT100'), priority: 'P2', risk: 'Medium', passFail: 'Pass: single BP with both roles. Fail: two separate BPs created.' });
    const dupTax = [...group([...kna1, ...lfa1].filter(r => r.STCEG), r => r.STCEG).values()].filter(x => x.length > 1).length;
    const noPost = [...kna1, ...lfa1].filter(r => !r.PSTLZ && !r.LOEVM).length;
    const del = [...kna1, ...lfa1].filter(r => r.LOEVM).length;
    push('Pre-Migration', { module: 'BP', process: 'Master-data quality for BP conversion', category: 'Data Reconciliation', scenario: 'Cleanse customer/vendor data that blocks or degrades BP conversion', preconditions: 'Data owners nominated.', steps: ['Run the CVI pre-check (CVI_PRECHECK / MDS_PPO) for customers and vendors.', `Resolve the ${fmt(dupTax)} VAT registration numbers used more than once.`, `Complete postal codes for the ${fmt(noPost)} active records without one.`, `Decide archive vs convert for the ${fmt(del)} records flagged for deletion.`], expected: 'CVI pre-check without errors; duplicates and gaps resolved or accepted.', evidence: `KNA1/LFA1: ${fmt(dupTax)} duplicate VAT numbers (STCEG), ${fmt(noPost)} active without postal code, ${fmt(del)} flagged for deletion (LOEVM)`, s4: 'Postal-code and tax checks run during BP creation in the target', priority: 'P1', risk: dupTax + noPost > 0 ? 'High' : 'Low', passFail: 'Pass: pre-check error count 0. Fail: open errors at conversion freeze.' });
    if (cnt(C, 'KNVK')) push('Post-Migration', { module: 'BP', process: 'Contact persons', category: 'Business Partner / CVI', scenario: `Verify the ${fmt(cnt(C, 'KNVK'))} contact persons converted to BP relationships`, preconditions: 'CVI conversion completed.', steps: ['Count BP relationships of type contact person.', 'Open 5 customers and check contact persons and their functions.'], expected: 'Contact persons exist as BPs with relationship to the organization BP.', evidence: `KNVK ${fmt(cnt(C, 'KNVK'))} contact persons`, s4: tab('BUT000'), priority: 'P2', risk: 'Medium', passFail: 'Pass: counts reconcile. Fail: missing contact persons.' });
  }

  // ---- Data reconciliation ----
  const recon: [string, string, string, string, string][] = [
    ['MM', 'Material master', 'MARA', 'MARA', 'Material count, material types and plant views (MARC) reconcile'],
    ['MM', 'Material valuation', 'MBEW', 'MBEW', 'Valuated stock value per valuation area reconciles (MB5L / material ledger)'],
    ['IM', 'Material documents', 'MKPF', 'MATDOC', 'Material document count and stock per plant reconcile after migration to MATDOC'],
    ['FI', 'Accounting documents', 'BKPF', 'ACDOCA', 'Document count and balances per company code / period reconcile in the Universal Journal'],
    ['FI', 'Open receivables', 'BSID', 'ACDOCA', 'Open AR items per company code reconcile (FBL5N totals)'],
    ['FI', 'Open payables', 'BSIK', 'ACDOCA', 'Open AP items per company code reconcile (FBL1N totals)'],
    ['AA', 'Fixed assets', 'ANLA', 'FAAT_DOC_IT', 'Asset count and NBV per company code reconcile (AR01 / asset history sheet)'],
    ['CO', 'Cost centers', 'CSKS', 'CSKS', 'Cost center master and plan/actual per period reconcile'],
    ['SD', 'Sales documents', 'VBAK', 'VBAK', 'Open and completed sales documents reconcile; status now in VBAK/VBAP (VBUK/VBUP removed)'],
    ['MM', 'Purchasing documents', 'EKKO', 'EKKO', 'Open purchase orders and quantities still to be delivered/invoiced reconcile'],
    ['PP', 'Production / process orders', 'AFKO', 'AFKO', 'Open orders with status and WIP reconcile'],
    ['QM', 'Inspection lots', 'QALS', 'QALS', 'Open inspection lots and stock in quality inspection reconcile'],
    ['PM', 'Equipment', 'EQUI', 'EQUI', 'Equipment and functional locations reconcile'],
    ['WM', 'Warehouse quants', 'LQUA', 'LQUA', 'Bin stock per warehouse reconciles with IM stock'],
    ['SD', 'Credit management', 'KNKK', 'UKMBP_CMS_SGM', 'Credit limits and exposure migrated to SAP Credit Management (FSCM)'],
    ['HCM', 'HR master data', 'PA0001', 'PA0001', 'Personnel assignments reconcile (HCM compatibility pack / H4S4)']
  ];
  for (const [mod, obj, t, target, check] of recon) {
    const n = cnt(C, t); if (!n) continue;
    const breakdown = t === 'BKPF' ? top(group(F.bkpf as Row[], r => r.BUKRS), 6).map(([k, r]) => `${k}: ${fmt(r.length)}`).join(', ') : t === 'BSID' ? top(group(F.bsid as Row[], r => r.BUKRS), 6).map(([k, r]) => `${k}: ${fmt(r.length)}`).join(', ') : t === 'BSIK' ? top(group(F.bsik as Row[], r => r.BUKRS), 6).map(([k, r]) => `${k}: ${fmt(r.length)}`).join(', ') : t === 'ANLA' ? top(group(F.anla as Row[], r => r.BUKRS), 6).map(([k, r]) => `${k}: ${fmt(r.length)}`).join(', ') : t === 'LQUA' ? top(group(F.lqua as Row[], r => r.LGNUM), 6).map(([k, r]) => `${k}: ${fmt(r.length)}`).join(', ') : '';
    pair(
      { module: mod, process: obj, category: 'Data Reconciliation', scenario: `Baseline ${obj.toLowerCase()} before conversion`, preconditions: 'Posting freeze for the period / cut-off defined.', steps: [`Record the ${t} record count and key totals at cut-off.`, breakdown ? `Record the breakdown per organizational unit (${breakdown}).` : 'Record the breakdown per organizational unit.', 'Store the baseline report with timestamp and user in the test evidence.'], expected: 'Signed-off baseline of counts and totals.', evidence: `${t}: ${fmt(n)} records${breakdown ? ` (${breakdown})` : ''}`, s4: tab(target), priority: ['BKPF', 'BSID', 'BSIK', 'MBEW', 'MKPF'].includes(t) ? 'P1' : 'P2', risk: ['BKPF', 'BSID', 'BSIK', 'MBEW', 'MKPF', 'KNKK'].includes(t) ? 'High' : 'Medium', passFail: 'Pass: baseline captured and signed off. Fail: no baseline or posting during freeze.' },
      { module: mod, process: obj, category: 'Data Reconciliation', scenario: `Reconcile ${obj.toLowerCase()} after conversion`, preconditions: 'Conversion and data-migration postprocessing completed.', steps: [`Run the same report in the converted system.`, `Compare with the pre-migration baseline (${fmt(n)} ${t} records).`, 'Explain every difference (archived, intentionally not migrated, error).'], expected: check, evidence: `${t}: ${fmt(n)} records in ${ecc}`, s4: tab(target), priority: ['BKPF', 'BSID', 'BSIK', 'MBEW', 'MKPF'].includes(t) ? 'P1' : 'P2', risk: ['BKPF', 'BSID', 'BSIK', 'MBEW', 'MKPF', 'KNKK'].includes(t) ? 'High' : 'Medium', passFail: 'Pass: zero unexplained differences in counts and amounts. Fail: any unexplained difference.' });
  }
  const zc = [...(F.ztabCounts as Map<string, number>).entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  if (zc.length) pair(
    { module: 'CUST', process: 'Custom table data', category: 'Data Reconciliation', scenario: `Baseline record counts of the ${zc.length} populated custom application tables`, preconditions: 'Custom tables classified as convert / archive / drop.', steps: ['Record row counts of each populated custom table.', 'Classify each table (keep with conversion, reload, obsolete).', 'Check custom tables that store MATNR/amounts for field-length extension (40-character material).'], expected: 'Every populated custom table has a decision and baseline count.', evidence: `${zc.length} of ${F.ztabScope.counted} counted custom application tables hold data (of ${fmt(F.ztabScope.total)} in DD02L): ${list(zc.slice(0, 12).map(([t, v]) => `${t} ${fmt(v)}`), 12)}`, s4: 'Custom tables are converted with SUM; contents must be identical', priority: 'P2', risk: 'Medium', passFail: 'Pass: decision and count per table. Fail: populated custom table without decision.' },
    { module: 'CUST', process: 'Custom table data', category: 'Data Reconciliation', scenario: 'Reconcile custom table contents after conversion', preconditions: 'Conversion completed.', steps: ['Count rows of each kept custom table.', 'Compare with the baseline.', 'Spot-check 10 records per table for truncated/converted fields.'], expected: 'Row counts identical; no truncated values.', evidence: `Top populated custom tables: ${list(zc.slice(0, 12).map(([t, v]) => `${t} ${fmt(v)}`), 12)}`, s4: 'SE16N in the converted system', priority: 'P2', risk: 'Medium', passFail: 'Pass: counts identical. Fail: any difference.' });

  // ---- Functional: SD ----
  const vbak = F.vbak as Row[];
  for (const [auart, rows] of top(group(vbak, r => r.AUART), 8)) {
    const area = top(group(rows, r => `${r.VKORG}/${r.VTWEG}/${r.SPART}`), 1)[0]?.[0] || '';
    const last = rows.reduce((m, r) => (r.ERDAT > m.ERDAT ? r : m), rows[0]);
    const txt = F.tvakt.get(auart) || '';
    pair(
      { module: 'SD', process: `Sales order ${auart} ${txt}`.trim(), category: 'Functional', scenario: `Capture reference sales documents of type ${auart} for regression`, preconditions: `Sales area ${area} and test customer available.`, steps: [`Display reference document ${unpad(last.VBELN)} (VA03) and save pricing, schedule lines, output and document flow.`, `Create a new ${auart} document in sales area ${area} with the same customer/material.`, 'Record price, ATP result, credit status and follow-on documents as baseline.'], expected: 'Baseline screenshots/values for pricing, availability, credit and output are stored.', evidence: `VBAK: ${fmt(rows.length)} documents of type ${auart}${txt ? ` (${txt})` : ''}, latest ${fd(last.ERDAT)} (${unpad(last.VBELN)}), main sales area ${area}`, s4: `${tab('PRCD_ELEMENTS')}; ${tab('VBUK')}`, priority: rows.length > 100 ? 'P1' : 'P2', risk: rows.length > 100 ? 'High' : 'Medium', passFail: 'Pass: baseline complete. Fail: reference document cannot be reproduced in ECC.' },
      { module: 'SD', process: `Sales order ${auart} ${txt}`.trim(), category: 'Functional', scenario: `Create and process a ${auart} sales document in S/4HANA and compare with the ECC baseline`, preconditions: 'BP converted; pricing, ATP and output configuration migrated.', steps: [`Create a ${auart} document in sales area ${area} (VA01 or Manage Sales Orders app).`, 'Compare pricing (now PRCD_ELEMENTS), availability and credit check with the baseline.', `Display migrated document ${unpad(last.VBELN)} and check status fields (now in VBAK/VBAP).`, 'Create delivery and billing follow-on documents.'], expected: 'Same price, availability and credit result as the baseline; migrated document readable with complete status.', evidence: `${fmt(rows.length)} ${auart} documents in ${ecc}; reference ${unpad(last.VBELN)}`, s4: `${tab('PRCD_ELEMENTS')}; ${tab('VBAK')}; business roles: ${roles(/sales/i)}`, priority: rows.length > 100 ? 'P1' : 'P2', risk: rows.length > 100 ? 'High' : 'Medium', passFail: 'Pass: values equal the baseline (or difference explained by S/4 simplification). Fail: unexplained price/ATP/credit difference or dump.' });
  }
  for (const [fkart, rows] of top(group(F.vbrk as Row[], r => r.FKART), 5)) {
    // RFBSK A = blocked for accounting, B = accounting document not created (SAP domain values; texts read live)
    const stuck = rows.filter(r => r.RFBSK === 'A' || r.RFBSK === 'B');
    const notPosted = stuck.length;
    const stuckTxt = [...countBy(stuck, r => r.RFBSK).entries()].map(([k, v]) => `${k} ${F.rfbskT.get(k) || ''} ${fmt(v)}`.replace(/\s+/g, ' ')).join('; ');
    push('Post-Migration', { module: 'SD', process: `Billing ${fkart} ${F.tvfkt.get(fkart) || ''}`.trim(), category: 'Functional', scenario: `Create billing type ${fkart} and verify the accounting document in the Universal Journal`, preconditions: 'Delivery or order ready for billing.', steps: [`Create billing type ${fkart} (VF01 / Create Billing Documents app).`, 'Release to accounting and display the journal entry.', 'Check revenue account, profitability segment and tax.'], expected: 'Billing document posted; journal entry in ACDOCA with correct account assignment.', evidence: `VBRK: ${fmt(rows.length)} billing documents of type ${fkart}, latest ${fd(latest(rows, 'FKDAT'))}; not transferred to accounting: ${stuckTxt || 'none'}`, s4: `${tab('ACDOCA')}; business roles: ${roles(/billing/i)}`, priority: rows.length > 100 ? 'P1' : 'P2', risk: notPosted ? 'High' : 'Medium', passFail: 'Pass: posted with correct accounts. Fail: posting error or missing CO-PA.' });
    if (notPosted) push('Pre-Migration', { module: 'SD', process: `Billing ${fkart}`, category: 'Data Reconciliation', scenario: `Clear billing documents of type ${fkart} not transferred to accounting before cut-off`, preconditions: 'Billing due list access.', steps: ['List billing documents blocked for or failed in accounting transfer (VFX3).', 'Release, correct account determination or cancel each document.', 'Document remaining exceptions.'], expected: 'No billing documents blocked for accounting at cut-off.', evidence: `VBRK ${fkart}: ${stuckTxt}`, s4: 'Open billing documents must be posted before conversion', priority: 'P1', risk: 'High', passFail: 'Pass: 0 open. Fail: blocked documents at cut-off.' });
  }
  for (const [lfart, rows] of top(group(F.likp as Row[], r => r.LFART), 4)) push('Post-Migration', { module: 'LE', process: `Delivery ${lfart} ${F.tvlkt.get(lfart) || ''}`.trim(), category: 'Functional', scenario: `Create, pick and post goods issue for delivery type ${lfart}`, preconditions: 'Sales order and stock available.', steps: [`Create delivery type ${lfart} at shipping point ${top(group(rows, r => r.VSTEL), 1)[0]?.[0] || ''}.`, 'Pick (and transfer order if WM-managed) and post goods issue.', 'Check the material document in MATDOC and the journal entry.'], expected: 'Goods issue posted; material document and FI document created.', evidence: `LIKP: ${fmt(rows.length)} deliveries of type ${lfart}, latest ${fd(latest(rows, 'ERDAT'))}`, s4: `${tab('MATDOC')}; ${tab('ACDOCA')}`, priority: 'P1', risk: 'High', passFail: 'Pass: GI posted with MATDOC and ACDOCA entries. Fail: posting error.' });

  // ---- Functional: MM ----
  for (const [key, rows] of top(group(F.ekko as Row[], r => `${r.BSTYP}|${r.BSART}`), 6)) {
    const [bstyp, bsart] = key.split('|'); const txt = F.t161t.get(key) || '';
    const org = top(group(rows, r => r.EKORG), 1)[0]?.[0] || '';
    pair(
      { module: 'MM', process: `Purchasing ${bsart} ${txt}`.trim(), category: 'Functional', scenario: `Baseline purchasing document type ${bsart} (category ${bstyp})`, preconditions: `Purchasing organization ${org} and test vendor available.`, steps: [`Display a recent ${bsart} document and record pricing, release strategy, output and account assignment.`, 'Record open quantities to be delivered and invoiced.', 'Store as regression baseline.'], expected: 'Baseline captured.', evidence: `EKKO: ${fmt(rows.length)} documents of type ${bsart}${txt ? ` (${txt})` : ''}, latest change ${fd(latest(rows, 'AEDAT'))}, main purchasing org ${org}`, s4: tab('EKKO'), priority: rows.length > 100 ? 'P1' : 'P2', risk: 'Medium', passFail: 'Pass: baseline captured. Fail: none.' },
      { module: 'MM', process: `Purchasing ${bsart} ${txt}`.trim(), category: 'Functional', scenario: `Create ${bsart} in S/4HANA, release, receive goods and post the invoice`, preconditions: 'Vendor converted to BP; purchasing configuration migrated.', steps: [`Create ${bsart} in purchasing org ${org} (ME21N / Manage Purchase Orders app).`, 'Release if a release strategy applies.', 'Post goods receipt (MIGO) and check MATDOC.', 'Post invoice (MIRO) and check the journal entry and GR/IR clearing.'], expected: 'Procure-to-pay chain completes; MATDOC and ACDOCA entries created.', evidence: `${fmt(rows.length)} ${bsart} documents in ${ecc}`, s4: `${tab('MATDOC')}; ${tab('ACDOCA')}; business roles: ${roles(/purchas|buyer|procure/i)}`, priority: rows.length > 100 ? 'P1' : 'P2', risk: rows.length > 100 ? 'High' : 'Medium', passFail: 'Pass: GR and IR posted correctly. Fail: posting error or missing release.' });
  }
  for (const [bwart, rows] of top(group(F.mseg as Row[], r => r.BWART), 10)) push('Post-Migration', { module: 'IM', process: `Goods movement ${bwart} ${F.t156t.get(bwart) || ''}`.trim(), category: 'Functional', scenario: `Post movement type ${bwart} and verify the material document in MATDOC`, preconditions: 'Stock and master data available in the plant.', steps: [`Post movement type ${bwart} in plant ${top(group(rows, r => r.WERKS), 1)[0]?.[0] || ''} (MIGO).`, 'Display the material document and stock overview (MMBE).', 'Check the accounting document if valuated.'], expected: 'Material document in MATDOC; stock and value updated correctly.', evidence: `MSEG: ${fmt(rows.length)} items with movement type ${bwart}, main plant ${top(group(rows, r => r.WERKS), 1)[0]?.[0] || ''}`, s4: `${tab('MATDOC')}; ${tab('MSEG')}`, priority: rows.length > 1000 ? 'P1' : 'P2', risk: rows.length > 1000 ? 'High' : 'Medium', passFail: 'Pass: MATDOC entry and stock correct. Fail: posting error or stock difference.' });
  const mlActive = (F.t001k as Row[]).filter(r => r.MLBWA === 'X');
  if (cnt(C, 'MBEW')) push('Post-Migration', { module: 'MM', process: 'Material Ledger (mandatory in S/4HANA)', category: 'Functional', scenario: 'Verify material ledger activation, migration and period-end closing', preconditions: 'Material ledger migration steps completed.', steps: ['Check material ledger is active for all valuation areas.', 'Run the actual-costing / period close (CKMLCP) for one plant if actual costing is used.', 'Compare inventory value with the pre-migration MBEW baseline.'], expected: 'Material ledger active everywhere; inventory value reconciles.', evidence: `T001K: ${(F.t001k as Row[]).length} valuation areas, material ledger active in ${mlActive.length} (${list(mlActive.map(r => r.BWKEY), 8) || 'none'}); MBEW ${fmt(cnt(C, 'MBEW'))}`, s4: tab('MLDOC'), priority: 'P1', risk: mlActive.length < (F.t001k as Row[]).length ? 'High' : 'Medium', passFail: 'Pass: values reconcile. Fail: differences or ML not active.' });
  if (cnt(C, 'MDKP')) push('Post-Migration', { module: 'PP', process: 'MRP (MRP Live)', category: 'Functional', scenario: 'Run MRP Live and compare planning results with the ECC baseline', preconditions: 'Planning file and master data converted.', steps: ['Run MRP Live (MD01N) for one plant.', 'Compare planned orders and purchase requisitions with the last classic MRP run.', 'Check exception messages.'], expected: 'Comparable planning result; differences explained.', evidence: `MDKP: ${fmt(cnt(C, 'MDKP'))} MRP list headers in ${ecc}`, s4: 'MRP Live (MD01N) in the target', priority: 'P1', risk: 'High', passFail: 'Pass: results reconcile. Fail: missing requirements or planned orders.' });

  // ---- Functional: FI / CO ----
  const bkpf = F.bkpf as Row[];
  const ccWithDocs = top(group(bkpf, r => r.BUKRS), 8);
  for (const [bukrs, rows] of ccWithDocs) {
    const t001 = (F.t001 as Row[]).find(r => r.BUKRS === bukrs);
    pair(
      { module: 'FI', process: `Period-end balances company code ${bukrs}`, category: 'Data Reconciliation', scenario: `Baseline trial balance of company code ${bukrs} at cut-off`, preconditions: 'Period closed; all postings completed.', steps: [`Run the balance sheet / trial balance (S_ALR_87012277 or FAGLB03) for ${bukrs}.`, 'Run the reconciliation FI/CO and GL/subledger reports.', 'Export the totals per account and per ledger.'], expected: 'Signed-off trial balance per ledger.', evidence: `BKPF: ${fmt(rows.length)} documents in ${bukrs}${t001 ? ` (${t001.BUTXT}, ${t001.WAERS})` : ''}, latest posting ${fd(latest(rows, 'BUDAT'))}`, s4: tab('ACDOCA'), priority: 'P1', risk: 'High', passFail: 'Pass: baseline signed off. Fail: unreconciled subledgers before conversion.' },
      { module: 'FI', process: `Period-end balances company code ${bukrs}`, category: 'Data Reconciliation', scenario: `Reconcile company code ${bukrs} balances in the Universal Journal`, preconditions: 'Finance data migration (FINS_MIG) completed with status green.', steps: ['Run the finance migration reconciliation reports.', `Run the trial balance for ${bukrs} (Display G/L Account Balances app or FAGLB03).`, 'Compare per account and ledger with the baseline.'], expected: 'Balances identical per account, ledger and period.', evidence: `${fmt(rows.length)} accounting documents in ${bukrs}`, s4: `${tab('ACDOCA')}; business roles: ${roles(/general ledger/i)}`, priority: 'P1', risk: 'High', passFail: 'Pass: zero differences. Fail: any balance difference.' });
  }
  const recent = addDays(c.today, -730);
  for (const [blart, rows] of top(group(bkpf.filter(r => r.BUDAT >= recent).length ? bkpf.filter(r => r.BUDAT >= recent) : bkpf, r => r.BLART), 8)) push('Post-Migration', { module: 'FI', process: `Posting with document type ${blart} ${F.t003t.get(blart) || ''}`.trim(), category: 'Functional', scenario: `Post a document of type ${blart} and verify the journal entry`, preconditions: 'Posting period open.', steps: [`Post a document with type ${blart} in company code ${top(group(rows, r => r.BUKRS), 1)[0]?.[0] || ''}.`, 'Display the journal entry and check ledgers, profit center and segment.', 'Reverse it and check the reversal.'], expected: 'Single journal entry in ACDOCA for all ledgers; reversal works.', evidence: `BKPF: ${fmt(rows.length)} documents of type ${blart}${bkpf.some(r => r.BUDAT >= recent) ? ' in the last 24 months' : ''}, latest ${fd(latest(rows, 'BUDAT'))}`, s4: tab('ACDOCA'), priority: rows.length > 1000 ? 'P1' : 'P2', risk: 'Medium', passFail: 'Pass: posted and reversed correctly. Fail: posting error or missing ledger.' });
  if (F.newGl || (F.ledgers as Row[]).length) push('Pre-Migration', { module: 'FI', process: 'General ledger set-up', category: 'Technical', scenario: 'Confirm ledger, document splitting and currency set-up feeding the Universal Journal migration', preconditions: 'Finance customizing access.', steps: ['Check New G/L activation and document splitting.', 'List ledgers and leading ledger.', 'Check currency types per company code for consistency (FINS_MIG precheck).'], expected: 'Ledger and currency set-up documented and consistent.', evidence: `FAGL_ACTIVEC active=${F.newGl?.ACTIVE || 'no'} split method ${F.newGl?.SPLITMETHD || '-'}; T881 ledgers ${list((F.ledgers as Row[]).map(r => `${r.RLDNR}${r.XLEADING ? ' (leading)' : ''}`), 8)}`, s4: tab('ACDOCA'), priority: 'P1', risk: 'High', passFail: 'Pass: precheck without errors. Fail: inconsistent currency/ledger set-up.' });
  if (cnt(C, 'ANLA')) pair(
    { module: 'AA', process: 'Asset accounting', category: 'Functional', scenario: 'Close asset accounting and run consistency checks before conversion', preconditions: 'Depreciation run completed for the last period.', steps: ['Run depreciation and close the fiscal year if due.', 'Run asset consistency reports and resolve errors.', 'Record NBV per company code.'], expected: 'No open depreciation; consistent asset data.', evidence: `ANLA: ${fmt(cnt(C, 'ANLA'))} assets (${top(group(F.anla as Row[], r => r.BUKRS), 6).map(([k, r]) => `${k}: ${fmt(r.length)}`).join(', ')})`, s4: tab('FAAT_DOC_IT'), priority: 'P1', risk: 'High', passFail: 'Pass: checks clean. Fail: open depreciation or inconsistencies.' },
    { module: 'AA', process: 'New Asset Accounting', category: 'Functional', scenario: 'Post acquisition, depreciation and retirement in New Asset Accounting', preconditions: 'New Asset Accounting migration completed.', steps: ['Post an asset acquisition (Post Acquisition app / ABZON).', 'Run depreciation (AFAB) for one period.', 'Post a retirement and check the journal entries per depreciation area/ledger.'], expected: 'Postings correct in all ledgers; NBV equals the baseline before test postings.', evidence: `${fmt(cnt(C, 'ANLA'))} assets in ${ecc}`, s4: `${tab('FAAT_DOC_IT')}; ${tab('ACDOCA')}; business roles: ${roles(/asset/i)}`, priority: 'P1', risk: 'High', passFail: 'Pass: correct postings. Fail: posting error or NBV difference.' });
  if (cnt(C, 'CSKS')) push('Post-Migration', { module: 'CO', process: 'Cost center accounting', category: 'Functional', scenario: 'Verify cost center actuals and an allocation cycle', preconditions: 'Cost centers and allocation cycles migrated.', steps: ['Run the cost center actual/plan report for one period.', 'Execute one assessment/distribution cycle in test mode.', 'Compare with the ECC baseline.'], expected: 'Actuals equal baseline; allocation runs.', evidence: `CSKS: ${fmt(cnt(C, 'CSKS'))} cost centers in controlling areas ${list(top(group(F.csks as Row[], r => r.KOKRS), 6).map(([k, r]) => `${k} (${fmt(r.length)})`), 6)}`, s4: tab('ACDOCA'), priority: 'P2', risk: 'Medium', passFail: 'Pass: reconciles. Fail: differences.' });
  if (cnt(C, 'KNKK')) pair(
    { module: 'SD', process: 'Credit management', category: 'Data Reconciliation', scenario: 'Baseline classic credit limits and exposure', preconditions: 'Credit control areas known.', steps: ['Export credit limits and exposure per customer (F.31 / FD33).', 'Record blocked sales documents for credit.'], expected: 'Baseline captured.', evidence: `KNKK: ${fmt(cnt(C, 'KNKK'))} credit master records`, s4: tab('UKMBP_CMS_SGM'), priority: 'P1', risk: 'High', passFail: 'Pass: baseline captured. Fail: none.' },
    { module: 'SD', process: 'SAP Credit Management (FSCM)', category: 'Functional', scenario: 'Verify migrated credit limits and a credit block in SAP Credit Management', preconditions: 'Credit management migration (UKM_MIGRATION) completed.', steps: ['Compare credit limits in UKM_BP with the baseline.', 'Create a sales order exceeding the limit and check the block.', 'Release it via the credit management process.'], expected: 'Limits equal; block and release work.', evidence: `${fmt(cnt(C, 'KNKK'))} KNKK records`, s4: tab('UKMBP_CMS_SGM'), priority: 'P1', risk: 'High', passFail: 'Pass: identical limits and correct block. Fail: missing or different limits.' });

  // ---- Functional: PP / QM / PM / WM / HCM / PS ----
  const aufk = F.aufk as Row[];
  for (const [auart, rows] of top(group(aufk.filter(r => r.AUTYP === '10' || r.AUTYP === '40'), r => r.AUART), 5)) {
    const proc = rows[0].AUTYP === '40';
    push('Post-Migration', { module: 'PP', process: `${proc ? 'Process' : 'Production'} order ${auart} ${F.t003p.get(auart) || ''}`.trim(), category: 'Functional', scenario: `Create, release, confirm and settle order type ${auart}`, preconditions: 'BOM, routing/recipe and work centers converted.', steps: [`Create order type ${auart} in plant ${top(group(rows, r => r.WERKS), 1)[0]?.[0] || ''} (${proc ? 'COR1' : 'CO01'}).`, 'Release, check component availability and print.', `Confirm operations (${proc ? 'COR6N' : 'CO11N'}) and post goods receipt.`, 'Run WIP/variance calculation and settlement.'], expected: 'Order lifecycle completes; postings in MATDOC and ACDOCA.', evidence: `AUFK: ${fmt(rows.length)} orders of type ${auart} (category ${rows[0].AUTYP}), latest ${fd(latest(rows, 'ERDAT'))}`, s4: `${tab('MATDOC')}; ${tab('ACDOCA')}; business roles: ${roles(/production/i)}`, priority: rows.length > 50 ? 'P1' : 'P2', risk: 'High', passFail: 'Pass: confirmations, GR and settlement correct. Fail: any step fails.' });
  }
  if (cnt(C, 'STKO') || cnt(C, 'PLKO')) push('Pre-Migration', { module: 'PP', process: 'BOM / routing master data', category: 'Data Reconciliation', scenario: 'Baseline BOMs, routings and work centers', preconditions: 'Engineering freeze defined.', steps: ['Record counts of BOMs, task lists and work centers.', 'Explode 5 multi-level BOMs (CS12) and save the result.'], expected: 'Baseline captured for post-migration comparison.', evidence: `STKO ${fmt(cnt(C, 'STKO'))}, PLKO ${fmt(cnt(C, 'PLKO'))}, CRHD ${fmt(cnt(C, 'CRHD'))}`, s4: 'Same objects in the target (CS12, CA03)', priority: 'P2', risk: 'Medium', passFail: 'Pass: baseline captured. Fail: none.' });
  for (const [art, rows] of top(group(F.qals as Row[], r => r.ART), 4)) push('Post-Migration', { module: 'QM', process: `Inspection type ${art} ${F.tq30t.get(art) || ''}`.trim(), category: 'Functional', scenario: `Trigger an inspection lot of type ${art}, record results and make the usage decision`, preconditions: 'Inspection plans and QM views converted.', steps: [`Trigger inspection type ${art} in plant ${top(group(rows, r => r.WERK), 1)[0]?.[0] || ''}.`, 'Record results (QE51N).', 'Make the usage decision and post stock (QA11).'], expected: 'Lot created, results recorded, stock posted from quality inspection.', evidence: `QALS: ${fmt(rows.length)} lots of type ${art}`, s4: `${tab('QALS')}; business roles: ${roles(/quality/i)}`, priority: 'P2', risk: 'Medium', passFail: 'Pass: lot completes with stock posting. Fail: any error.' });
  const pmOrders = aufk.filter(r => r.AUTYP === '30');
  for (const [auart, rows] of top(group(pmOrders, r => r.AUART), 4)) push('Post-Migration', { module: 'PM', process: `Maintenance order ${auart} ${F.t003p.get(auart) || ''}`.trim(), category: 'Functional', scenario: `Create notification and maintenance order type ${auart}, confirm and settle`, preconditions: 'Equipment and functional locations converted.', steps: ['Create a maintenance notification for converted equipment.', `Create order type ${auart} (IW31), release and withdraw components.`, 'Confirm (IW41), technically complete and settle.'], expected: 'Order lifecycle completes; costs settled.', evidence: `AUFK: ${fmt(rows.length)} maintenance orders of type ${auart}, latest ${fd(latest(rows, 'ERDAT'))}; EQUI ${fmt(cnt(C, 'EQUI'))}, IFLOT ${fmt(cnt(C, 'IFLOT'))}, MPLA ${fmt(cnt(C, 'MPLA'))}`, s4: `${tab('AUFK')}; business roles: ${roles(/maintenance/i)}`, priority: 'P2', risk: 'Medium', passFail: 'Pass: lifecycle completes. Fail: any error.' });
  if (cnt(C, 'MPLA')) push('Post-Migration', { module: 'PM', process: 'Maintenance plan scheduling', category: 'Jobs', scenario: `Run deadline monitoring for the ${fmt(cnt(C, 'MPLA'))} maintenance plans`, preconditions: 'Plans converted; IP30H/IP30 job scheduled.', steps: ['Run IP30 in test mode for one plant.', 'Compare calls with the ECC scheduling overview (IP24).'], expected: 'Calls generated as in ECC.', evidence: `MPLA ${fmt(cnt(C, 'MPLA'))} maintenance plans`, s4: 'IP30H/IP30 in the target', priority: 'P2', risk: 'Medium', passFail: 'Pass: identical calls. Fail: missing calls.' });
  const lquaBy = group(F.lqua as Row[], r => r.LGNUM);
  if ((F.t300 as Row[]).length) pair(
    { module: 'WM', process: 'Warehouse Management decision', category: 'Technical', scenario: `Decide Stock Room Management vs. embedded/decentral EWM for ${(F.t300 as Row[]).length} warehouses`, preconditions: 'Warehouse process inventory.', steps: ['List warehouses with quants and transfer orders.', 'Map each warehouse to Stock Room Management or EWM.', 'Plan the data migration of bins and quants.'], expected: 'Documented target for every warehouse.', evidence: `T300 ${(F.t300 as Row[]).length} warehouses; quants per warehouse: ${top(lquaBy, 8).map(([k, r]) => `${k} ${fmt(r.length)}`).join(', ') || 'none'}; LTAK ${fmt(cnt(C, 'LTAK'))}`, s4: tab('LQUA'), priority: 'P1', risk: 'High', passFail: 'Pass: decision per warehouse. Fail: warehouse without target.' },
    { module: 'WM', process: 'Warehouse processes', category: 'Functional', scenario: 'Execute putaway and picking in the chosen warehouse solution', preconditions: 'Warehouse migrated.', steps: ['Post goods receipt and create the putaway task/TO.', 'Pick for a delivery and confirm.', 'Compare bin stock with IM stock.'], expected: 'Bin stock and IM stock reconcile.', evidence: `${fmt(cnt(C, 'LQUA'))} quants in ${ecc}`, s4: tab('LQUA'), priority: 'P1', risk: 'High', passFail: 'Pass: reconciled. Fail: differences.' });
  if (cnt(C, 'PA0001')) push('Post-Migration', { module: 'HCM', process: 'HR / payroll', category: 'Functional', scenario: 'Verify HR master data and payroll in the compatibility scope', preconditions: 'HCM approach decided (compatibility pack or H4S4).', steps: ['Display 10 employees (PA20) across personnel areas.', 'Run a payroll simulation for one payroll area.', 'Compare with the ECC result.'], expected: 'Identical master data and payroll result.', evidence: `PA0001: ${fmt(cnt(C, 'PA0001'))} records`, s4: tab('PA0001'), priority: 'P1', risk: 'High', passFail: 'Pass: equal results. Fail: differences.' });
  if (cnt(C, 'PROJ')) push('Post-Migration', { module: 'PS', process: 'Project System', category: 'Functional', scenario: 'Verify projects/WBS, cost postings and settlement', preconditions: 'Projects converted.', steps: ['Display 5 projects (CJ20N).', 'Post a cost to a WBS element and run settlement.'], expected: 'Costs and settlement correct.', evidence: `PROJ ${fmt(cnt(C, 'PROJ'))}, PRPS ${fmt(cnt(C, 'PRPS'))}`, s4: tab('ACDOCA'), priority: 'P2', risk: 'Medium', passFail: 'Pass: correct. Fail: errors.' });
  if (cnt(C, 'MCH1')) push('Post-Migration', { module: 'MM', process: 'Batch management', category: 'Functional', scenario: 'Verify batch master, classification and batch determination', preconditions: 'Batches converted.', steps: ['Display 5 batches with classification.', 'Run batch determination in a delivery.'], expected: 'Batches and characteristics complete; determination works.', evidence: `MCH1 ${fmt(cnt(C, 'MCH1'))} batches`, s4: 'MSC3N / batch determination in the target', priority: 'P2', risk: 'Medium', passFail: 'Pass: correct. Fail: missing characteristics.' });
  if (cnt(C, 'SWWWIHEAD')) push('Pre-Migration', { module: 'BASIS', process: 'Workflow', category: 'Technical', scenario: 'Complete or document in-flight workflows before cut-over', preconditions: 'Workflow owners informed.', steps: ['List open work items (SWI1).', 'Complete or cancel them, or document restart.'], expected: 'No unplanned in-flight workflow at cut-over.', evidence: `SWWWIHEAD ${fmt(cnt(C, 'SWWWIHEAD'))} work items`, s4: 'Workflow restart in the target (SWPR)', priority: 'P2', risk: 'Medium', passFail: 'Pass: list cleared or documented. Fail: open items lost.' });

  // ---- Output / reports ----
  for (const [kappl, rows] of top(group(F.nast as Row[], r => r.KAPPL), 6)) {
    const types = top(group(rows, r => r.KSCHL), 5);
    const forms = (F.tnapr as Row[]).filter(r => r.KAPPL === kappl && types.some(([k]) => k === r.KSCHL) && (isCustom(r.PGNAM) || isCustom(r.FONAM) || isCustom(r.SFORM)));
    push('Post-Migration', { module: kappl === 'V1' ? 'SD' : kappl === 'EF' ? 'MM' : kappl === 'V2' ? 'LE' : kappl === 'V3' ? 'SD' : 'OUT', process: `Output application ${kappl}`, category: 'Reports & Output', scenario: `Issue the most used output types of application ${kappl} and compare layout and content`, preconditions: 'Output conditions and forms migrated (or BRF+ output management configured).', steps: [`Trigger output types ${types.map(([k]) => k).join(', ')}.`, 'Print/preview and compare with an ECC sample.', 'Check e-mail/EDI dispatch where configured.'], expected: 'Same output content and channel as in ECC.', evidence: `NAST ${kappl}: ${types.map(([k, r]) => `${k} ${fmt(r.length)}`).join(', ')}${forms.length ? `; custom forms/programs ${list(forms.map(f => f.SFORM || f.FONAM || f.PGNAM), 5)}` : ''}`, s4: tab('NAST'), priority: 'P2', risk: forms.length ? 'High' : 'Medium', passFail: 'Pass: identical output. Fail: missing output or layout error.' });
  }

  // ---- Custom code ----
  const tadir = F.tadir as Row[];
  const byType = countBy(tadir, r => r.OBJECT);
  pair(
    { module: 'CUST', process: 'Custom code analysis', category: 'Custom Code', scenario: 'Run the S/4HANA custom-code checks on all custom objects', preconditions: 'ATC with S/4HANA readiness check variant (remote ATC) set up.', steps: ['Run ATC check variant S4HANA_READINESS for all Z*/Y* packages.', 'Classify findings (mandatory / optional) and assign owners.', 'Retire unused objects identified by usage analysis.'], expected: 'All mandatory findings have an owner and remediation plan.', evidence: `TADIR: ${fmt(tadir.length)} custom objects \u2014 ${[...byType.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} ${fmt(v)}`).join(', ')}`, s4: `ATC against ${s4core ? `S4CORE ${s4core.RELEASE}` : 'the target release'}`, priority: 'P1', risk: 'High', passFail: 'Pass: 0 mandatory findings without plan. Fail: unplanned mandatory findings.' },
    { module: 'CUST', process: 'Custom code adaptation', category: 'Custom Code', scenario: 'Verify adapted custom code after conversion', preconditions: 'SPDD/SPAU and code remediation completed.', steps: ['Re-run ATC in the converted system: 0 mandatory findings.', 'Run SAMT/SCI syntax check for all custom packages.', 'Execute the custom transaction regression set (test cases CUST-* below).'], expected: 'No syntax errors and no mandatory ATC findings.', evidence: `${fmt(tadir.length)} custom objects in ${ecc}`, s4: 'ATC in the converted system', priority: 'P1', risk: 'High', passFail: 'Pass: zero errors. Fail: any syntax error or mandatory finding.' });
  if ((F.mods as Row[]).length) push('Post-Migration', { module: 'CUST', process: 'Modifications (SPDD/SPAU)', category: 'Custom Code', scenario: `Adjust the ${fmt((F.mods as Row[]).length)} modified SAP objects`, preconditions: 'SUM in SPDD/SPAU phase.', steps: ['Process SPDD (dictionary) during SUM.', 'Process SPAU after conversion: reset to standard where possible.', 'Test each retained modification.'], expected: 'All modifications adjusted; maximum reset to standard.', evidence: `SMODILOG: ${fmt((F.mods as Row[]).length)} modification log entries (${[...countBy(F.mods as Row[], r => r.OBJ_TYPE).entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k} ${v}`).join(', ')})`, s4: 'SPAU list empty in the converted system', priority: 'P1', risk: 'High', passFail: 'Pass: SPAU fully processed. Fail: open entries.' });
  const ztc = F.ztc as Row[];
  const jobProgs = new Set(((F.tbtcp || []) as Row[]).map(r => r.PROGNAME));
  const tranPkg = new Map(tadir.filter(r => r.OBJECT === 'TRAN').map(r => [r.OBJ_NAME, r.DEVCLASS]));
  for (const t of ztc.filter(t => jobProgs.has(t.PGMNA)).slice(0, 15)) push('Post-Migration', { module: 'CUST', process: `Custom transaction ${t.TCODE}`, category: 'Custom Code', scenario: `Execute ${t.TCODE} (${F.ztct.get(t.TCODE) || t.PGMNA}) and compare with the ECC output`, preconditions: 'Same test data and variant as the ECC baseline.', steps: [`Run ${t.TCODE} in ECC with the job variant and save the output.`, `Run ${t.TCODE} in S/4HANA with the same variant.`, 'Compare output and runtime.'], expected: 'Identical output; runtime not degraded.', evidence: `TSTC ${t.TCODE} \u2192 program ${t.PGMNA}, also scheduled as a background job step (TBTCP)`, s4: 'Custom transaction in the converted system', priority: 'P1', risk: 'High', passFail: 'Pass: identical output. Fail: dump, difference or >50% slower.' });
  for (const [pkg, rows] of top(group(ztc, r => tranPkg.get(r.TCODE) || '(no package)'), 25)) push('Post-Migration', { module: 'CUST', process: `Custom package ${pkg}`, category: 'Custom Code', scenario: `Regression test of the ${rows.length} custom transactions of package ${pkg}`, preconditions: 'Test data per transaction prepared; ECC baseline outputs saved.', steps: [`Execute each transaction: ${list(rows.map(r => r.TCODE), 12)}.`, 'Compare with the ECC baseline output.', 'Log dumps (ST22) and authorization failures (SU53).'], expected: 'Every transaction runs with output equal to ECC.', evidence: `TSTC/TADIR package ${pkg}: ${list(rows.map(r => `${r.TCODE} ${F.ztct.get(r.TCODE) || ''}`.trim()), 6)}`, s4: 'Transactions in the converted system', priority: rows.length >= 10 ? 'P1' : 'P2', risk: rows.length >= 10 ? 'High' : 'Medium', passFail: 'Pass: all transactions pass. Fail: any dump or difference.' });
  for (const [grp, rows] of top(group(F.rfcFm as Row[], r => r.PNAME.replace(/^SAPL/, '')), 15)) push('Post-Migration', { module: 'INT', process: `Custom RFC function group ${grp}`, category: 'Integration', scenario: `Call the remote-enabled custom function modules of ${grp} from their consumers`, preconditions: 'Consumer system connected to the converted system.', steps: [`Execute ${list(rows.map(r => r.FUNCNAME), 8)} via SE37 test and from the calling system.`, 'Compare returned data with the ECC response.'], expected: 'Same response structure and data.', evidence: `TFDIR: ${rows.length} RFC-enabled modules in ${grp}`, s4: 'Function modules after conversion; check S/4 data-model changes in their selects', priority: 'P1', risk: 'High', passFail: 'Pass: identical responses. Fail: error or different data.' });
  const exitOf = new Map((F.badiExit as Row[]).map(r => [r.IMP_NAME, r.EXIT_NAME]));
  for (const [def, rows] of top(group((F.badi as Row[]).filter(r => r.ACTIVE === 'X'), r => exitOf.get(r.IMP_NAME) || '(definition not found)'), 25)) push('Post-Migration', { module: 'CUST', process: `BAdI ${def}`, category: 'Custom Code', scenario: `Trigger the business process that calls BAdI ${def} and verify the custom logic`, preconditions: 'Implementation adapted and active.', steps: [`Execute the transaction that calls ${def}.`, `Verify the behaviour of ${list(rows.map(r => r.IMP_NAME), 5)}.`, 'Check whether the BAdI still exists or has a successor in S/4HANA.'], expected: 'Custom behaviour unchanged.', evidence: `SXC_ATTR/SXC_EXIT: ${rows.length} active implementation(s) of ${def}`, s4: 'BAdI definition in the target (SE18)', priority: 'P2', risk: 'Medium', passFail: 'Pass: same behaviour. Fail: logic not executed or dump.' });
  const cmodMem = group(F.cmodAct as Row[], r => r.NAME);
  for (const p of (F.cmod as Row[]).filter(r => r.STATUS === 'A').slice(0, 25)) push('Post-Migration', { module: 'CUST', process: `User exit project ${p.NAME}`, category: 'Custom Code', scenario: `Verify customer exits of project ${p.NAME}`, preconditions: 'Project active after conversion (CMOD).', steps: [`Check project ${p.NAME} is active.`, `Run the processes of enhancements ${list((cmodMem.get(p.NAME) || []).map(r => r.MEMBER), 6)}.`, 'Compare with ECC behaviour.'], expected: 'Exit logic executes as in ECC.', evidence: `MODATTR ${p.NAME} active; MODACT ${(cmodMem.get(p.NAME) || []).length} enhancement(s)`, s4: 'CMOD project in the target', priority: 'P2', risk: 'Medium', passFail: 'Pass: same behaviour. Fail: exit not called.' });
  const appendBy = group((F.appends as Row[]).filter(r => r.SQLTAB && !isCustom(r.SQLTAB) && ['TRANSP', 'CLUSTER', 'POOL'].includes(F.appendBaseClass?.get(r.SQLTAB) || '')), r => r.SQLTAB);
  for (const [base, rows] of [...appendBy.entries()].sort((a, b) => { const sa = F.s4dd?.get(a[0]), sb = F.s4dd?.get(b[0]); const w = (x: any) => !x ? 1 : x.TABCLASS === 'VIEW' || x.VIEWREF ? 2 : 0; return w(sb) - w(sa) || b[1].length - a[1].length; }).slice(0, 30)) {
    const s4r = F.s4dd?.get(base); const changed = s4r && (s4r.TABCLASS === 'VIEW' || s4r.VIEWREF);
    push('Post-Migration', { module: 'CUST', process: `Append on ${base}`, category: 'Custom Code', scenario: `Verify custom fields appended to ${base} are migrated and still filled`, preconditions: 'Conversion completed.', steps: [`Check appends ${list(rows.map(r => r.TABNAME), 5)} exist in the target.`, `Display records with filled custom fields and compare with ECC.`, changed ? `Because ${base} is ${s4r.TABCLASS === 'VIEW' ? 'a view' : `redirected to ${s4r.VIEWREF}`} in S/4HANA, verify the fields were moved to the successor table (e.g. MATDOC/ACDOCA extension).` : 'Check programs writing the fields still update them.'], expected: 'Custom fields preserved and updated.', evidence: `DD02L: ${rows.length} append(s) on ${F.appendBaseClass.get(base)} table ${base}`, s4: tab(base), priority: changed ? 'P1' : 'P2', risk: changed ? 'High' : 'Medium', passFail: 'Pass: values identical and updated. Fail: values lost or not updated.' });
  }
  for (const f of (F.tnapr as Row[]).filter(r => isCustom(r.SFORM) || isCustom(r.FONAM) || isCustom(r.PGNAM)).slice(0, 25)) { const form = f.SFORM || f.FONAM || f.PGNAM; push('Post-Migration', { module: 'OUT', process: `Custom output ${form}`, category: 'Reports & Output', scenario: `Print output type ${f.KSCHL} (${f.KAPPL}) with custom ${f.SFORM ? 'Smart Form' : f.FONAM ? 'form' : 'print program'} ${form}`, preconditions: 'Form and print program adapted.', steps: [`Trigger output ${f.KSCHL} in application ${f.KAPPL}.`, 'Preview and compare with the ECC print.', 'Check data fields read from changed tables (e.g. pricing, status).'], expected: 'Identical layout and data.', evidence: `TNAPR ${f.KAPPL}/${f.KSCHL}: program ${f.PGNAM}${f.SFORM ? `, Smart Form ${f.SFORM}` : ''}${f.FONAM ? `, form ${f.FONAM}` : ''}`, s4: 'Form in the target', priority: 'P2', risk: 'Medium', passFail: 'Pass: identical. Fail: missing data or layout error.' }); }

  // ---- Interfaces / IDocs ----
  const edidc = F.edidc as Row[];
  const prof = new Map<string, string[]>();
  for (const r of F.edp13 as Row[]) prof.set(`${r.MESTYP}|2`, [...(prof.get(`${r.MESTYP}|2`) || []), `${r.RCVPRT}/${r.RCVPRN}`]);
  for (const r of F.edp21 as Row[]) prof.set(`${r.MESTYP}|1`, [...(prof.get(`${r.MESTYP}|1`) || []), `${r.SNDPRT}/${r.SNDPRN}`]);
  const traffic = group(edidc, r => `${r.MESTYP}|${r.DIRECT}`);
  const keys = [...new Set([...traffic.keys(), ...prof.keys()])].sort((a, b) => (traffic.get(b)?.length || 0) - (traffic.get(a)?.length || 0)).slice(0, 40);
  for (const k of keys) {
    const [mes, dir] = k.split('|'); const rows = traffic.get(k) || []; const partners = [...new Set(prof.get(k) || [])];
    const err = rows.filter(r => /^(02|04|05|26|29|51|56|60|61|63|65|66)$/.test(r.STATUS));
    const inS4 = F.s4msg ? F.s4msg.has(mes) : undefined;
    if (!rows.length) {
      push('Pre-Migration', { module: 'INT', process: `IDoc ${mes} ${dir === '1' ? 'outbound' : 'inbound'}`, category: 'Interfaces / IDocs', scenario: `Confirm whether the configured ${mes} interface is still used (no IDocs in the evidence window)`, preconditions: 'Interface owners identified.', steps: [`Ask the owners of partners ${list(partners, 5)} whether ${mes} is still required.`, 'If obsolete, exclude it from the conversion scope and delete the partner profile after go-live.', 'If required, add a send/receive post-migration test with a business trigger.'], expected: 'Documented keep/retire decision.', evidence: `Partner profiles ${dir === '1' ? 'EDP13' : 'EDP21'}: ${list(partners, 6)}; EDIDC ${F.idocLatestWindow ? '(latest 50,000)' : '(24 months)'}: 0 IDocs`, s4: inS4 === undefined ? 'Message type to validate in the target' : inS4 ? `Message type ${mes} exists in ${s4Name} (EDMSG)` : `Message type ${mes} NOT found in ${s4Name} (EDMSG)`, priority: 'P3', risk: 'Low', passFail: 'Pass: decision documented. Fail: no owner decision.' });
      continue;
    }
    pair(
      { module: 'INT', process: `IDoc ${mes} ${dir === '1' ? 'outbound' : 'inbound'}`, category: 'Interfaces / IDocs', scenario: `Baseline ${mes} ${dir === '1' ? 'outbound' : 'inbound'} traffic and clear IDoc errors before cut-over`, preconditions: 'Interface owners identified.', steps: ['Record volumes and status distribution (WE05/BD87).', `Reprocess or close the ${fmt(err.length)} IDocs in error status.`, 'Stop/queue the interface at cut-over.'], expected: 'No IDoc in error status at cut-over; volumes documented.', evidence: `EDIDC ${F.idocLatestWindow ? '(latest 50,000)' : '(24 months)'}: ${fmt(rows.length)} IDocs, ${fmt(err.length)} in error (${[...countBy(err, r => r.STATUS).entries()].slice(0, 4).map(([s, n]) => `${s} ${F.teds2.get(s) || ''} ${n}`.trim()).join('; ') || 'none'}); partners ${list(partners, 5) || 'none in partner profiles'}`, s4: inS4 === undefined ? 'Message type to validate in the target' : inS4 ? `Message type ${mes} exists in ${s4Name} (EDMSG)` : `Message type ${mes} NOT found in ${s4Name} (EDMSG) \u2014 replacement required`, priority: err.length || rows.length > 1000 ? 'P1' : 'P2', risk: inS4 === false || err.length ? 'High' : 'Medium', passFail: 'Pass: 0 IDocs in error at cut-over. Fail: unprocessed errors.' },
      { module: 'INT', process: `IDoc ${mes} ${dir === '1' ? 'outbound' : 'inbound'}`, category: 'Interfaces / IDocs', scenario: `Send/receive ${mes} with each partner after conversion`, preconditions: 'Partner profiles, ports and RFC destinations adjusted to the target.', steps: [`Trigger ${mes} ${dir === '1' ? 'from the business transaction' : 'from the sending partner'} for ${list(partners, 3) || 'the partner'}.`, 'Check status 03/53 and the posted application document.', 'Compare segment content with an ECC IDoc of the same business case.'], expected: `${mes} processed with status ${dir === '1' ? '03 (sent)' : '53 (posted)'} and identical content.`, evidence: `${fmt(rows.length)} ${mes} IDocs in ${ecc}`, s4: inS4 === undefined ? 'Message type to validate in the target' : inS4 ? `Message type ${mes} exists in ${s4Name}` : `Message type ${mes} NOT found in ${s4Name}`, priority: rows.length > 1000 ? 'P1' : 'P2', risk: inS4 === false ? 'High' : 'Medium', passFail: 'Pass: status 03/53 with correct content. Fail: error status or content difference.' });
  }
  const rfcBy = group(F.rfcdes as Row[], r => r.RFCTYPE);
  if ((F.rfcdes as Row[]).length) push('Post-Migration', { module: 'INT', process: 'RFC / HTTP destinations', category: 'Integration', scenario: `Connection test of all ${(F.rfcdes as Row[]).length} RFC destinations used by interfaces`, preconditions: 'Destinations adjusted to target hosts/credentials.', steps: ['Run SM59 connection and authorization test for each destination.', 'Re-establish trusted relationships and SNC where used.', 'Execute one business call per destination.'], expected: 'All required destinations connect and authorize.', evidence: `RFCDES by type: ${[...rfcBy.entries()].sort((a, b) => b[1].length - a[1].length).map(([t, r]) => `${t} ${r.length}`).join(', ')}; e.g. ${list((F.rfcdes as Row[]).filter(r => isCustom(r.RFCDEST) || /^[A-Z0-9]{3}CLNT\d{3}$/.test(r.RFCDEST)).map(r => r.RFCDEST), 8)}`, s4: 'SM59 in the converted system', priority: 'P1', risk: 'High', passFail: 'Pass: every required destination OK. Fail: connection or logon error.' });

  // ---- Jobs ----
  const steps = group((F.tbtcp || []) as Row[], r => `${r.JOBNAME}|${r.JOBCOUNT}`);
  for (const j of (F.tbtcs as Row[]).slice(0, 40)) {
    const st = steps.get(`${j.JOBNAME}|${j.JOBCOUNT}`) || [];
    const custom = st.filter(s => isCustom(s.PROGNAME));
    push('Post-Migration', { module: 'JOB', process: `Background job ${j.JOBNAME}`, category: 'Jobs', scenario: `Re-schedule and run job ${j.JOBNAME} in S/4HANA`, preconditions: 'Job definitions transferred; variants adjusted.', steps: [`Verify steps ${list(st.map(s => `${s.PROGNAME}${s.VARIANT ? `/${s.VARIANT}` : ''}`), 6) || '(none read)'} exist.`, 'Check whether the program is obsolete in S/4HANA (simplification list) and replace it if needed.', 'Run once and compare spool/log with ECC.'], expected: 'Job finishes with the same result; obsolete programs replaced.', evidence: `TBTCS: scheduled ${j.PERIODIC ? 'periodic ' : ''}job ${j.JOBNAME}, next start ${fd(j.SDLSTRTDT)}; ${st.length} step(s)${custom.length ? `, ${custom.length} custom` : ''}${st[0]?.AUTHCKNAM ? `, step user ${st[0].AUTHCKNAM}` : ''}`, s4: 'SM37 in the converted system', priority: custom.length ? 'P1' : 'P2', risk: custom.length ? 'High' : 'Medium', passFail: 'Pass: finished with equal result. Fail: cancelled or obsolete program.' });
  }

  // ---- Security ----
  const usr = F.usr02 as Row[];
  const sapAll = [...new Set((F.sapAll as Row[]).map(r => r.BNAME))];
  pair(
    { module: 'SEC', process: 'Critical authorizations', category: 'Security', scenario: 'Review SAP_ALL / SAP_NEW holders and lock unneeded users before conversion', preconditions: 'Security owner nominated.', steps: ['List users with SAP_ALL / SAP_NEW (SUIM).', 'Remove or justify each assignment.', 'Lock dialog users not needed during the conversion window.'], expected: 'Only approved emergency users hold SAP_ALL.', evidence: `UST04: ${sapAll.length} users with SAP_ALL/SAP_NEW (${list(sapAll, 8)}); USR02 ${fmt(usr.length)} users (${[...countBy(usr, r => r.USTYP).entries()].map(([k, v]) => `type ${k}: ${v}`).join(', ')})`, s4: 'SUIM in the converted system', priority: 'P1', risk: sapAll.length > 5 ? 'High' : 'Medium', passFail: 'Pass: every holder approved. Fail: unapproved SAP_ALL.' },
    { module: 'SEC', process: 'Role adaptation', category: 'Security', scenario: `Adapt and test the ${fmt((F.zroles as Row[]).length)} custom roles for S/4HANA`, preconditions: 'SU25 steps executed; Fiori catalogs assigned.', steps: ['Run SU25 steps 2a-2d and adjust roles for changed/obsolete transactions.', 'Add Fiori catalogs/groups or spaces to business roles.', 'Execute each module test case with the end-user role, not an admin user; check SU53.'], expected: 'Users can run their processes without additional authorizations; no SU53 failures.', evidence: `AGR_DEFINE: ${fmt((F.zroles as Row[]).length)} custom roles; TOBJ: ${fmt((F.zauth as Row[]).length)} custom authorization objects`, s4: `SAP business roles available: ${F.s4roles ? fmt((F.s4roles as Row[]).length) : 'to validate'}`, priority: 'P1', risk: 'High', passFail: 'Pass: no authorization failures in role-based tests. Fail: SU53 errors.' });
  if ((F.zauth as Row[]).length) push('Post-Migration', { module: 'SEC', process: 'Custom authorization objects', category: 'Security', scenario: 'Verify custom authorization checks still protect the custom transactions', preconditions: 'Roles adapted.', steps: [`Test with a user lacking ${list((F.zauth as Row[]).map(r => r.OBJCT), 6)}.`, 'Confirm access is denied; grant and confirm access works.'], expected: 'Checks enforced as in ECC.', evidence: `TOBJ: ${(F.zauth as Row[]).length} custom authorization objects`, s4: 'SU21 in the target', priority: 'P2', risk: 'Medium', passFail: 'Pass: denied without, allowed with. Fail: access without authorization.' });

  // ---- Fiori ----
  const fioriAreas: [string, string, RegExp, boolean][] = [
    ['SD', 'Sales', /sales|billing/i, vbak.length > 0], ['MM', 'Procurement', /purchas|buyer|procure/i, (F.ekko as Row[]).length > 0], ['IM', 'Inventory', /inventory|warehouse clerk|stock/i, (F.mseg as Row[]).length > 0],
    ['FI', 'Finance', /general ledger|receivable|payable/i, bkpf.length > 0], ['PP', 'Production', /production/i, aufk.some(r => r.AUTYP === '10' || r.AUTYP === '40')], ['QM', 'Quality', /quality/i, (F.qals as Row[]).length > 0], ['PM', 'Maintenance', /maintenance/i, pmOrders.length > 0]];
  for (const [mod, area, re, used] of fioriAreas.filter(x => x[3])) push('Post-Migration', { module: mod, process: `${area} user experience (Fiori)`, category: 'Fiori', scenario: `Run the ${area.toLowerCase()} test cases from the Fiori launchpad with the business role`, preconditions: 'Launchpad, catalogs/spaces and OData services activated.', steps: [`Assign ${roles(re)} to a test user.`, 'Open the launchpad and the apps of the role.', `Execute the ${mod} functional test cases in the apps; check OData errors (/IWFND/ERROR_LOG).`], expected: 'All tiles load and the processes complete in Fiori.', evidence: `${area} data in use in ${ecc} (see ${mod} test cases)`, s4: F.s4roles ? `Roles verified in ${s4Name}: ${roles(re)}` : 'Business roles to validate in the target', priority: 'P2', risk: 'Medium', passFail: 'Pass: no tile or OData error. Fail: tile missing or app error.' });

  // ---- Performance ----
  for (const t of ((F.dbTop || []) as Row[]).slice(0, 10)) push('Post-Migration', { module: 'PERF', process: `Large table ${t.TABLENAME}`, category: 'Performance', scenario: `Compare runtime of the main reports/transactions reading ${t.TABLENAME}`, preconditions: 'Production-like data volume in the test system.', steps: [`Identify the top programs reading ${t.TABLENAME} (ST03N/SQL monitor).`, 'Measure runtime in ECC and S/4HANA with the same selection.', 'Analyse statements slower than baseline (ST05/SQLM).'], expected: 'Runtime equal or better than ECC.', evidence: `MSSDBSTATT: ${t.TABLENAME} ${fmt(Math.round(n0(t.RESERVED) / 1024))} MB, ${fmt(n0(t.TOTALROWS))} rows`, s4: tab(t.TABLENAME), priority: 'P2', risk: 'Medium', passFail: 'Pass: not slower than baseline +20%. Fail: slower.' });
  if (!(F.dbTop || []).length && cnt(C, 'BSEG')) push('Post-Migration', { module: 'PERF', process: 'High-volume processing', category: 'Performance', scenario: 'Compare runtime of period-end and mass processing', preconditions: 'Production-like volumes.', steps: ['Measure runtime of period-end close jobs and mass billing in ECC.', 'Repeat in S/4HANA.'], expected: 'Equal or better runtime.', evidence: `BSEG ${fmt(cnt(C, 'BSEG'))}, MSEG ${fmt(cnt(C, 'MSEG'))}, VBRK ${fmt(cnt(C, 'VBRK'))}`, s4: tab('ACDOCA'), priority: 'P2', risk: 'Medium', passFail: 'Pass: not slower than +20%. Fail: slower.' });

  // ---- End-to-end ----
  const ind = industries(F);
  const e2e = (name: string, mods: string, ok: boolean, ev: string, steps: string[], s4: string) => { if (!ok) return; pair(
    { module: 'E2E', process: name, category: 'End-to-End', scenario: `Record the ${name} reference run in ECC`, preconditions: 'Representative master data selected from the evidence.', steps: [...steps.map(s => `ECC: ${s}`), 'Save document numbers, values and timings as the baseline.'], expected: 'Complete reference chain documented.', evidence: ev, s4, priority: 'P1', risk: 'High', passFail: 'Pass: chain completed and documented. Fail: chain cannot be completed in ECC.' },
    { module: 'E2E', process: name, category: 'End-to-End', scenario: `Execute ${name} end to end in S/4HANA (${mods})`, preconditions: 'All module test cases of the chain passed.', steps: [...steps, 'Compare each document and value with the ECC reference run.'], expected: 'Same business outcome with S/4HANA documents (MATDOC, ACDOCA, BP).', evidence: ev, s4, priority: 'P1', risk: 'High', passFail: 'Pass: every step completes with equal values. Fail: any break in the chain.' }); };
  const topAuart = top(group(vbak, r => r.AUART), 1)[0]?.[0], topBsart = top(group(F.ekko as Row[], r => r.BSART), 1)[0]?.[0], topProd = top(group(aufk.filter(r => r.AUTYP === '10' || r.AUTYP === '40'), r => r.AUART), 1)[0]?.[0];
  e2e('Order-to-Cash', 'SD, LE, FI, CO', vbak.length > 0 && (F.likp as Row[]).length > 0 && (F.vbrk as Row[]).length > 0, `VBAK ${fmt(vbak.length)} (top type ${topAuart}), LIKP ${fmt((F.likp as Row[]).length)}, VBRK ${fmt((F.vbrk as Row[]).length)}, BSID ${fmt(cnt(C, 'BSID'))}`, [`Create sales order type ${topAuart} for a converted customer BP.`, 'Create delivery, pick and post goods issue.', 'Create billing and release to accounting.', 'Post incoming payment and clear the customer item.'], `${tab('MATDOC')}; ${tab('ACDOCA')}; ${tab('BUT000')}`);
  e2e('Procure-to-Pay', 'MM, IM, FI', (F.ekko as Row[]).length > 0 && (F.mseg as Row[]).length > 0 && cnt(C, 'BSIK') > 0, `EKKO ${fmt((F.ekko as Row[]).length)} (top type ${topBsart}), EBAN ${fmt(cnt(C, 'EBAN'))}, MSEG ${fmt(cnt(C, 'MSEG'))}, BSIK ${fmt(cnt(C, 'BSIK'))}`, ['Create a purchase requisition and convert it to a purchase order ' + (topBsart || '') + '.', 'Post goods receipt (with quality inspection if active).', 'Post the vendor invoice and run the payment program.'], `${tab('MATDOC')}; ${tab('ACDOCA')}`);
  e2e('Plan-to-Produce', 'PP, MM, IM, CO', !!topProd && cnt(C, 'STKO') > 0, `AUFK production/process orders (top type ${topProd}), STKO ${fmt(cnt(C, 'STKO'))}, MDKP ${fmt(cnt(C, 'MDKP'))}`, ['Run MRP for a finished material.', `Convert the planned order to order type ${topProd}, release and stage components.`, 'Confirm, post goods receipt, run variance and settlement.'], `${tab('MATDOC')}; ${tab('ACDOCA')}`);
  e2e('Record-to-Report', 'FI, CO, AA', bkpf.length > 0, `BKPF ${fmt(cnt(C, 'BKPF'))}, company codes with postings ${ccWithDocs.length}, ANLA ${fmt(cnt(C, 'ANLA'))}, CSKS ${fmt(cnt(C, 'CSKS'))}`, ['Post accruals and recurring entries.', 'Run depreciation, allocations and foreign-currency valuation.', 'Close the period and produce balance sheet and P&L.'], tab('ACDOCA'));
  e2e('Maintain-to-Settle', 'PM, MM, CO', pmOrders.length > 0, `AUFK maintenance orders ${fmt(pmOrders.length)}, EQUI ${fmt(cnt(C, 'EQUI'))}`, ['Create a malfunction notification for converted equipment.', 'Create and release the maintenance order, issue spare parts.', 'Confirm, technically complete and settle costs.'], tab('ACDOCA'));
  e2e('Inspect-to-Release', 'QM, MM', (F.qals as Row[]).length > 0, `QALS ${fmt((F.qals as Row[]).length)}, inspection types ${list(top(group(F.qals as Row[], r => r.ART), 5).map(([k]) => k), 5)}`, ['Post goods receipt into quality inspection.', 'Record results and usage decision.', 'Post stock to unrestricted or return to vendor.'], tab('QALS'));

  // ---- Industry-specific (only for industries verified in use) ----
  for (const i of ind.filter(x => x.STATUS === 'In use (data verified)')) {
    if (/Retail/.test(i.INDUSTRY)) pair(
      { module: 'IND', process: 'Retail sites and assortments', category: 'Industry', scenario: 'Baseline store/DC master data, assortments and listings', preconditions: 'Retail master data owners nominated.', steps: ['Record sites per type (store/DC) and their assignments.', 'Record assortment and listing counts.', 'Save article master samples per merchandise category.'], expected: 'Retail baseline captured.', evidence: i.EVIDENCE, s4: 'Retail functions in S/4HANA (Retail for merchandise management) to be validated against the target scope', priority: 'P1', risk: 'High', passFail: 'Pass: baseline captured. Fail: none.', industry: i.INDUSTRY },
      { module: 'IND', process: 'Retail store replenishment', category: 'Industry', scenario: 'Run store replenishment from DC to store and verify listings', preconditions: 'Sites, articles, listings converted.', steps: ['Run replenishment for one store.', 'Create the stock transport order and delivery from the DC.', 'Post goods receipt at the store and check listings.'], expected: 'Replenishment and listings work as in ECC.', evidence: i.EVIDENCE, s4: `${tab('MATDOC')}`, priority: 'P1', risk: 'High', passFail: 'Pass: chain completes. Fail: listing or replenishment error.', industry: i.INDUSTRY });
    else if (/Manufacturing/.test(i.INDUSTRY)) push('Post-Migration', { module: 'IND', process: 'Manufacturing costing', category: 'Industry', scenario: 'Run standard cost estimate and compare with ECC', preconditions: 'Costing variants and master data converted.', steps: ['Run a cost estimate for 5 finished goods (CK11N).', 'Compare cost components with ECC.', 'Mark and release in a test period.'], expected: 'Identical standard costs.', evidence: i.EVIDENCE, s4: tab('ACDOCA'), priority: 'P1', risk: 'High', passFail: 'Pass: identical costs. Fail: differences.', industry: i.INDUSTRY });
    else if (/Automotive/.test(i.INDUSTRY)) push('Post-Migration', { module: 'IND', process: 'Automotive DIMP processes', category: 'Industry', scenario: 'Verify vehicle management / JIT processes after conversion', preconditions: 'DIMP scope confirmed for the target release.', steps: ['Display converted vehicles / JIT calls.', 'Execute one vehicle or JIT process step.'], expected: 'Processes available as in ECC or replacement documented.', evidence: i.EVIDENCE, s4: 'Industry scope to validate in the target', priority: 'P1', risk: 'High', passFail: 'Pass: process runs. Fail: not supported.', industry: i.INDUSTRY });
    else if (/Insurance|Utilities|Healthcare|Oil|Public/.test(i.INDUSTRY)) push('Post-Migration', { module: 'IND', process: i.INDUSTRY, category: 'Industry', scenario: `Verify the ${i.INDUSTRY} processes and data after conversion`, preconditions: 'Industry solution compatibility confirmed for the target release.', steps: ['Reconcile the industry master/transaction data counts from the evidence.', 'Execute the main industry business process.'], expected: 'Industry process works; data reconciles.', evidence: i.EVIDENCE, s4: 'Industry solution to validate in the target', priority: 'P1', risk: 'High', passFail: 'Pass: reconciled and process runs. Fail: difference or unsupported.', industry: i.INDUSTRY });
    else if (/Finance-centric/.test(i.INDUSTRY)) push('Post-Migration', { module: 'IND', process: 'Multi-company finance close', category: 'Industry', scenario: 'Run intercompany postings and consolidation-relevant close across company codes', preconditions: 'All company codes converted.', steps: ['Post an intercompany transaction between two company codes.', 'Run intercompany reconciliation.', 'Close the period for all company codes.'], expected: 'Intercompany balances reconcile.', evidence: i.EVIDENCE, s4: tab('ACDOCA'), priority: 'P1', risk: 'High', passFail: 'Pass: reconciled. Fail: differences.', industry: i.INDUSTRY });
  }
  return { tcs, ind };
}

// ---------- Word document ----------
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const RISK_COLOR: Record<Level, string> = { High: '#dc2626', Medium: '#d97706', Low: '#16a34a' };
function htmlTable(cols: [string, string][], rows: Record<string, unknown>[], raw: string[] = [], cls = 't'): string {
  if (!rows.length) return '<p><i>No rows.</i></p>';
  return `<table class="${cls}"><tr>${cols.map(([, l]) => `<th>${esc(l)}</th>`).join('')}</tr>${rows.map(r => `<tr>${cols.map(([k]) => `<td>${raw.includes(k) ? String(r[k] ?? '') : esc(r[k])}</td>`).join('')}</tr>`).join('')}</table>`;
}
const CATEGORY_ORDER = ['Technical', 'Data Reconciliation', 'Business Partner / CVI', 'Functional', 'Custom Code', 'Integration', 'Interfaces / IDocs', 'Jobs', 'Reports & Output', 'Security', 'Fiori', 'Performance', 'Industry', 'End-to-End'];
function renderDocument(c: Ctx, F: any, tcs: TC[], ind: Industry[], summary: string): string {
  const H: string[] = [];
  const sec = ['Executive Summary', 'Customer Landscape (live evidence)', 'Industry Context', 'Test Approach', 'Test Case Summary', 'Pre-Migration Test Cases', 'Post-Migration Test Cases', 'Appendix A \u2014 Custom Transaction Inventory', 'Appendix B \u2014 Interface Inventory', 'Appendix C \u2014 Sources Read and Limitations'];
  const pre = tcs.filter(t => t.phase === 'Pre-Migration'), post = tcs.filter(t => t.phase === 'Post-Migration');
  const s4core = ((F.s4Rel || []) as Row[]).find(r => r.COMPONENT === 'S4CORE');
  H.push(`<div class="cover"><p class="ct">SAP ECC \u2192 SAP S/4HANA</p><p class="ct2">Pre- &amp; Post-Migration Test Suite</p><p>Source system <b>${esc(c.sys)}</b> &middot; ECC date ${esc(fd(c.today))} &middot; generated ${esc(new Date().toISOString().slice(0, 16).replace('T', ' '))} UTC</p><p>Target reference: <b>${esc(c.s4 ? `connected S/4HANA ${c.s4.label}${s4core ? ` (S4CORE ${s4core.RELEASE} SP ${s4core.EXTRELEASE})` : ''}` : 'no S/4HANA system connected')}</b></p><p><b>${fmt(tcs.length)}</b> test cases (${fmt(pre.length)} pre-migration, ${fmt(post.length)} post-migration). Every test case quotes the live ECC evidence it was generated from; no test case is generated without such evidence.</p></div>`);
  H.push(`<h1>Contents</h1><ol>${sec.map((s, i) => `<li><a href="#s${i + 1}">${esc(s)}</a></li>`).join('')}</ol>`);
  H.push(`<h1 id="s1">1. Executive Summary</h1>`);
  const prio = countBy(tcs, t => t.priority), risk = countBy(tcs, t => t.risk);
  H.push(`<table class="tiles"><tr>${[['Test cases', fmt(tcs.length)], ['Pre-migration', fmt(pre.length)], ['Post-migration', fmt(post.length)], ['P1', fmt(prio.get('P1') || 0)], ['High risk', fmt(risk.get('High') || 0)], ['Modules', fmt(new Set(tcs.map(t => t.module)).size)]].map(([l, v]) => `<td><div class="tv">${esc(v)}</div><div class="tl">${esc(l)}</div></td>`).join('')}</tr></table>`);
  H.push(`<p>${esc(summary).replace(/\n+/g, '</p><p>')}</p>`);
  H.push(`<h1 id="s2">2. Customer Landscape (live evidence)</h1>`);
  const C = F.counts as Map<string, number>;
  H.push(htmlTable([['ITEM', 'Item'], ['VALUE', 'Value'], ['SOURCE', 'Source']], [
    { ITEM: 'System / release', VALUE: `${F.info.RFCSYSID || ''} \u2014 SAP ${F.info.RFCSAPRL || ''}, kernel ${F.info.RFCKERNRL || ''}`, SOURCE: 'RFC_SYSTEM_INFO' },
    { ITEM: 'Database / OS / code page', VALUE: `${F.info.RFCDBSYS || ''} / ${F.info.RFCOPSYS || ''} / ${F.info.RFCCHARTYP || ''}`, SOURCE: 'RFC_SYSTEM_INFO' },
    { ITEM: 'Clients', VALUE: (F.clients as Row[]).map(r => `${r.MANDT} ${r.MTEXT}`).join('; '), SOURCE: 'T000' },
    { ITEM: 'Company codes', VALUE: `${(F.t001 as Row[]).length} (currencies ${[...new Set((F.t001 as Row[]).map(r => r.WAERS))].join(', ')})`, SOURCE: 'T001' },
    { ITEM: 'Plants / stores / DCs', VALUE: `${(F.t001w as Row[]).length} / ${(F.t001w as Row[]).filter(r => r.VLFKZ === 'A').length} / ${(F.t001w as Row[]).filter(r => r.VLFKZ === 'B').length}`, SOURCE: 'T001W' },
    { ITEM: 'Sales orgs / purchasing orgs / controlling areas', VALUE: `${(F.tvko as Row[]).length} / ${(F.t024e as Row[]).length} / ${(F.tka01 as Row[]).length}`, SOURCE: 'TVKO, T024E, TKA01' },
    { ITEM: 'Customers / vendors / linked BPs', VALUE: `${fmt((F.kna1 as Row[]).length)} / ${fmt((F.lfa1 as Row[]).length)} / ${fmt((F.custLinks as Row[]).length + (F.vendLinks as Row[]).length)}`, SOURCE: 'KNA1, LFA1, CVI_*_LINK' },
    { ITEM: 'Materials', VALUE: `${fmt(cnt(C, 'MARA'))} (${[...countBy(F.mara as Row[], r => r.MTART).entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} ${fmt(v)}`).join(', ')})`, SOURCE: 'MARA' },
    { ITEM: 'Custom objects / custom transactions', VALUE: `${fmt((F.tadir as Row[]).length)} / ${fmt((F.ztc as Row[]).length)}`, SOURCE: 'TADIR, TSTC' },
    { ITEM: 'RFC destinations / partner profiles out/in', VALUE: `${(F.rfcdes as Row[]).length} / ${(F.edp13 as Row[]).length} / ${(F.edp21 as Row[]).length}`, SOURCE: 'RFCDES, EDP13, EDP21' },
    { ITEM: 'Scheduled background jobs', VALUE: `${(F.tbtcs as Row[]).length}`, SOURCE: 'TBTCS' },
    { ITEM: 'Users / custom roles', VALUE: `${fmt((F.usr02 as Row[]).length)} / ${fmt((F.zroles as Row[]).length)}`, SOURCE: 'USR02, AGR_DEFINE' }
  ]));
  H.push(`<h2>Business areas in scope (record counts)</h2>`);
  const areas: [string, string[], string[]][] = [['SD / LE', ['VBAK', 'LIKP', 'VBRK'], ['SD', 'LE']], ['MM / IM', ['EKKO', 'EBAN', 'MKPF', 'MSEG'], ['MM', 'IM']], ['FI', ['BKPF', 'BSID', 'BSIK'], ['FI']], ['AA / CO', ['ANLA', 'CSKS', 'CEPC'], ['AA', 'CO']], ['PP', ['AUFK', 'STKO', 'PLKO', 'MDKP'], ['PP']], ['QM', ['QALS', 'QMEL'], ['QM']], ['PM', ['EQUI', 'IFLOT', 'MPLA'], ['PM']], ['WM', ['T300', 'LTAK', 'LQUA'], ['WM']], ['HCM / PS', ['PA0001', 'PROJ', 'PRPS'], ['HCM', 'PS']], ['Output / workflow', ['NAST', 'SWWWIHEAD'], ['OUT']]];
  H.push(htmlTable([['AREA', 'Area'], ['TABLES', 'Records'], ['CASES', 'Test cases']], areas.map(([a, ts, ms]) => ({ AREA: a, TABLES: ts.map(t => `${t} ${fmt(cnt(C, t))}`).join(', '), CASES: tcs.filter(t => ms.includes(t.module)).length }))));
  H.push(`<h1 id="s3">3. Industry Context</h1><p>Industry relevance is derived only from live evidence: industry business functions (SFW_ACTIVE_B2), software components (CVERS) and data in industry tables. Industry-specific test cases are generated only for industries whose data is in use.</p>`);
  H.push(htmlTable([['INDUSTRY', 'Industry'], ['STATUS', 'Status'], ['EVIDENCE', 'Live evidence']], ind));
  H.push(`<h1 id="s4">4. Test Approach</h1>`);
  H.push(htmlTable([['ITEM', 'Item'], ['DEFINITION', 'Definition used in this suite']], [
    { ITEM: 'Pre-Migration', DEFINITION: 'Executed in ECC before the conversion: baselines (counts, balances, reference documents), data cleansing and readiness checks that must pass before the technical conversion starts.' },
    { ITEM: 'Post-Migration', DEFINITION: 'Executed in the converted S/4HANA system: reconciliation against the baselines, functional regression, custom code, interfaces, jobs, security, Fiori, performance and end-to-end processes.' },
    { ITEM: 'ECC Source Evidence', DEFINITION: 'The live ECC record counts, document types, objects or configuration that caused the test case to be generated (read-only, at generation time).' },
    { ITEM: 'S/4 Validation', DEFINITION: c.s4 ? `What to verify in S/4HANA. Target objects, message types and business roles were checked in the connected S/4HANA ${c.s4.label}; "not found" means they do not exist there.` : 'What to verify in S/4HANA (no S/4HANA system was connected, so target objects are to be validated).' },
    { ITEM: 'Priority', DEFINITION: 'P1 = must pass for go-live; P2 = must pass or have an approved workaround; P3 = can be closed after go-live. Assigned by rule from volumes and impact.' },
    { ITEM: 'Risk', DEFINITION: 'High = financial/legal impact or known S/4HANA data-model change; Medium = functional impact with workaround; Low = cosmetic/administrative.' },
    { ITEM: 'Entry criteria (post)', DEFINITION: 'Conversion completed, finance migration green, CVI completed, transports of adapted custom code imported.' },
    { ITEM: 'Exit criteria', DEFINITION: '100% of P1 passed, no open High-risk defect, all reconciliation test cases with zero unexplained difference.' }
  ]));
  H.push(`<h1 id="s5">5. Test Case Summary</h1>`);
  const cats = CATEGORY_ORDER.filter(k => tcs.some(t => t.category === k));
  H.push(htmlTable([['CAT', 'Category'], ['PRE', 'Pre-Migration'], ['POST', 'Post-Migration'], ['P1', 'P1'], ['HIGH', 'High risk']], cats.map(k => ({ CAT: k, PRE: pre.filter(t => t.category === k).length, POST: post.filter(t => t.category === k).length, P1: tcs.filter(t => t.category === k && t.priority === 'P1').length, HIGH: tcs.filter(t => t.category === k && t.risk === 'High').length }))));
  const mods = [...new Set(tcs.map(t => t.module))].sort();
  H.push(`<h2>Traceability: module \u00d7 category</h2>`);
  H.push(htmlTable([['MOD', 'Module'], ...cats.map(k => [k, k] as [string, string])], mods.map(m => ({ MOD: m, ...Object.fromEntries(cats.map(k => [k, tcs.filter(t => t.module === m && t.category === k).length || ''])) }))));
  const COLS: [string, string][] = [['id', 'Test ID'], ['module', 'Module'], ['process', 'Business Process'], ['phase', 'Pre/Post'], ['scenario', 'Scenario'], ['preconditions', 'Preconditions'], ['stepsHtml', 'Test Steps'], ['expected', 'Expected Result'], ['evidence', 'ECC Source Evidence'], ['s4', 'S/4 Validation'], ['priority', 'Priority'], ['riskHtml', 'Risk'], ['passFail', 'Pass/Fail Criteria']];
  const rowsOf = (xs: TC[]) => xs.map(t => ({ ...t, stepsHtml: t.steps.map((s, i) => `${i + 1}. ${esc(s)}`).join('<br/>'), riskHtml: `<span style="color:${RISK_COLOR[t.risk]};font-weight:bold">${esc(t.risk)}</span>` }));
  for (const [n, phase, xs] of [[6, 'Pre-Migration', pre], [7, 'Post-Migration', post]] as [number, Phase, TC[]][]) {
    H.push(`<h1 id="s${n}">${n}. ${phase} Test Cases (${fmt(xs.length)})</h1>`);
    for (const k of cats) { const g = xs.filter(t => t.category === k); if (!g.length) continue; H.push(`<h2>${esc(k)} (${g.length})</h2>`); H.push(htmlTable(COLS, rowsOf(g), ['stepsHtml', 'riskHtml'], 'tc')); }
  }
  H.push(`<h1 id="s8">8. Appendix A \u2014 Custom Transaction Inventory</h1><p>All custom transactions read from TSTC/TSTCT (test evidence for the CUST test cases).</p>`);
  const tranPkg = new Map((F.tadir as Row[]).filter(r => r.OBJECT === 'TRAN').map(r => [r.OBJ_NAME, r.DEVCLASS]));
  H.push(htmlTable([['TCODE', 'Transaction'], ['TEXT', 'Text'], ['PGMNA', 'Program'], ['PKG', 'Package']], (F.ztc as Row[]).slice(0, 3000).map(r => ({ TCODE: r.TCODE, TEXT: F.ztct.get(r.TCODE) || '', PGMNA: r.PGMNA, PKG: tranPkg.get(r.TCODE) || '' }))));
  H.push(`<h1 id="s9">9. Appendix B \u2014 Interface Inventory</h1>`);
  const traffic = group(F.edidc as Row[], r => `${r.MESTYP}|${r.DIRECT}`);
  H.push(htmlTable([['MES', 'Message type'], ['DIR', 'Direction'], ['N', 'IDocs'], ['ERR', 'In error'], ['S4', 'In S/4HANA']], [...traffic.entries()].sort((a, b) => b[1].length - a[1].length).map(([k, r]) => { const [m, d] = k.split('|'); return { MES: m, DIR: d === '1' ? 'outbound' : 'inbound', N: fmt(r.length), ERR: fmt(r.filter(x => /^(02|04|05|26|29|51|56|60|61|63|65|66)$/.test(x.STATUS)).length), S4: F.s4msg ? (F.s4msg.has(m) ? 'yes' : 'not found') : 'not checked' }; })));
  H.push(htmlTable([['RFCDEST', 'RFC destination'], ['RFCTYPE', 'Type']], (F.rfcdes as Row[]).slice(0, 1500)));
  H.push(`<h1 id="s10">10. Appendix C \u2014 Sources Read and Limitations</h1><p>All reads were read-only (RFC_READ_TABLE, EM_GET_NUMBER_OF_ENTRIES, RFC_SYSTEM_INFO; S/4HANA via ADT read-only SQL). Runtime ${Math.round((Date.now() - c.started) / 1000)} s.</p>`);
  H.push(htmlTable([['SOURCE', 'Source'], ['RESULT', 'Result']], c.log));
  H.push(`<ul><li>Transaction usage statistics were not used; custom transactions are grouped by package and prioritised by job usage.</li><li>Custom application tables: row counts were read for ${fmt(F.ztabScope?.counted || 0)} of ${fmt(F.ztabScope?.total || 0)} tables (alphabetical).</li><li>Non-SAP middleware and file interfaces are not visible in ECC tables and must be added by the interface owners.</li></ul>`);
  const css = `body{font-family:Calibri,Arial,sans-serif;font-size:10pt;color:#1f2937}h1{font-size:16pt;color:#0c2340;border-bottom:2px solid #0c2340;margin-top:18pt;page-break-before:always}h2{font-size:12pt;color:#1e3a8a;margin-top:12pt}table.t{border-collapse:collapse;width:100%;margin:6pt 0}table.t th{background:#0c2340;color:#fff;font-size:8.5pt;padding:3pt;border:1px solid #94a3b8;text-align:left}table.t td{font-size:8.5pt;padding:3pt;border:1px solid #cbd5e1;vertical-align:top}table.tc{border-collapse:collapse;width:100%;margin:6pt 0}table.tc th{background:#1e3a8a;color:#fff;font-size:7pt;padding:2pt;border:1px solid #94a3b8;text-align:left}table.tc td{font-size:7pt;padding:2pt;border:1px solid #cbd5e1;vertical-align:top}table.tiles{width:100%;border-collapse:separate;border-spacing:4pt}table.tiles td{border:1px solid #cbd5e1;background:#f1f5f9;padding:6pt;text-align:center}.tv{font-size:16pt;font-weight:bold;color:#0c2340}.tl{font-size:8pt;color:#475569}.cover{padding:40pt 10pt}.ct{font-size:26pt;font-weight:bold;color:#0c2340;margin:0}.ct2{font-size:18pt;color:#1e3a8a;margin:0 0 20pt 0}`;
  return `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"><head><meta charset="utf-8"><title>ECC to S/4HANA Migration Test Suite ${esc(c.sid)}</title><!--[if gte mso 9]><xml><w:WordDocument><w:View>Print</w:View><w:Zoom>100</w:Zoom></w:WordDocument></xml><![endif]--><style>@page Section1{size:29.7cm 21.0cm;mso-page-orientation:landscape;margin:1.2cm}div.Section1{page:Section1}${css}</style></head><body><div class="Section1">${H.join('\n')}</div></body></html>`;
}

// ---------- main ----------
export async function buildEccS4MigrationTestCases(query: string, llm: TcLlm, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const ref = s4RefSystem();
  const c: Ctx = { upd: (a, m) => onAgentUpdate?.(a, m), today: '', sys: '', sid: '', client: '', s4: ref ? { id: ref.id, label: `${ref.id}${ref.client ? ` (client ${ref.client})` : ''}` } : null, log: [], started: Date.now() };
  say(c, 'Starting a read-only discovery of the connected SAP ECC system for test-case generation (no data is changed)...');
  c.today = eccNow().date;
  const F = await discover(c);
  c.sid = F.info.RFCSYSID || '';
  c.client = activeEccSystem()?.client || '';
  c.sys = `SAP ECC ${c.sid}${c.client ? ` (client ${c.client})` : ''}`;
  if (!(F.t001 as Row[]).length && !(F.cvers as Row[]).length) throw new Error(`No ECC data could be read: ${c.log.filter(l => l.RESULT.startsWith('ERROR')).slice(0, 3).map(l => `${l.SOURCE}: ${l.RESULT}`).join('; ')}`);
  await discoverS4(c, F);
  say(c, 'Generating Pre- and Post-Migration test cases from the verified evidence...');
  const { tcs, ind } = generate(c, F);
  const pre = tcs.filter(t => t.phase === 'Pre-Migration').length, post = tcs.length - pre;
  const used = ind.filter(i => i.STATUS === 'In use (data verified)').map(i => i.INDUSTRY);
  let summary = `${fmt(tcs.length)} test cases were generated for ${c.sys} (${fmt(pre)} pre-migration, ${fmt(post)} post-migration) across ${new Set(tcs.map(t => t.module)).size} modules. Industry context from live evidence: ${used.join(', ') || 'no industry solution data in use'}.`;
  say(c, 'Writing the executive summary (grounded only in the verified counts)...');
  try {
    const digest = { system: c.sys, release: F.info.RFCSAPRL, db: F.info.RFCDBSYS, target: c.s4?.label || null, test_cases: tcs.length, pre, post, by_category: Object.fromEntries(countBy(tcs, t => t.category)), by_module: Object.fromEntries(countBy(tcs, t => t.module)), p1: tcs.filter(t => t.priority === 'P1').length, high_risk: tcs.filter(t => t.risk === 'High').length, industries: ind, high_risk_examples: tcs.filter(t => t.risk === 'High').slice(0, 12).map(t => `${t.id} ${t.scenario} [${t.evidence.slice(0, 140)}]`) };
    const t = (await llm('You are an SAP S/4HANA test manager. Write a concise executive summary (2 short paragraphs, plain text, no markdown) of a migration test suite using ONLY the facts given. Quote the exact numbers. Do not invent objects, modules or industries.', JSON.stringify(digest).slice(0, 20000))).trim();
    if (t) summary = t;
  } catch (e) { c.log.push({ SOURCE: 'AI executive summary', RESULT: `ERROR \u2014 ${errText(e).slice(0, 150)}`, MS: 0 }); }
  say(c, 'Building the Word document...');
  const html = renderDocument(c, F, tcs, ind, summary);
  const filename = `ECC_${c.sid || 'SYSTEM'}_to_S4HANA_Migration_Test_Cases_${c.today}.doc`;
  const prio = countBy(tcs, t => t.priority), risk = countBy(tcs, t => t.risk), cats = countBy(tcs, t => t.category);
  const toolName = 'eccS4MigrationTestCases';
  const rowsOut = tcs.map(t => ({ ID: t.id, MODULE: t.module, PROCESS: t.process, PHASE: t.phase, CATEGORY: t.category, SCENARIO: t.scenario, PRECONDITIONS: t.preconditions, STEPS: t.steps.map((s, i) => `${i + 1}. ${s}`).join(' '), EXPECTED: t.expected, EVIDENCE: t.evidence, S4: t.s4, PRIORITY: t.priority, RISK: t.risk, PASS_FAIL: t.passFail }));
  const stamp = `${c.sys}, read ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const toolResults: any[] = [
    { type: 'live_kpi_dashboard', toolName, agentName: AGENT, data: { title: `ECC \u2192 S/4HANA Migration Test Suite \u2014 ${c.sys}`, subtitle: `Generated from read-only live evidence${c.s4 ? `; target objects checked in S/4HANA ${c.s4.label}` : ''}`, tiles: [{ label: 'Test cases', value: fmt(tcs.length) }, { label: 'Pre-migration', value: fmt(pre) }, { label: 'Post-migration', value: fmt(post) }, { label: 'P1', value: fmt(prio.get('P1') || 0) }, { label: 'High risk', value: fmt(risk.get('High') || 0) }, { label: 'Modules', value: fmt(new Set(tcs.map(t => t.module)).size) }, { label: 'Industries in use', value: used.length ? used.map(u => u.split(' (')[0]).join(', ') : 'none evidenced' }], top: { title: 'Test cases by category', valueLabel: 'Test cases', items: [...cats.entries()].sort((a, b) => b[1] - a[1]).map(([name, value]) => ({ name, value })) }, insights: [`${fmt(pre)} pre-migration and ${fmt(post)} post-migration test cases`, ...ind.filter(i => i.STATUS !== 'Not evidenced').map(i => `${i.INDUSTRY}: ${i.STATUS}`)].slice(0, 6), note: 'Every test case quotes its live ECC evidence; S/4 validation uses the connected S/4HANA where available.', meta: { scope: 'ECC \u2192 S/4HANA migration testing', totalRecords: tcs.length, recordLabel: 'test cases', filters: ['Read-only discovery'], dateRange: fd(c.today), sourceSystem: c.sys, dataTimestamp: new Date().toISOString(), detailShown: tcs.length }, exportTable: { columns: Object.keys(rowsOut[0] || {}).map(k => ({ key: k, label: k })), rows: rowsOut, caption: 'Migration test cases' } } },
    { type: 'download_doc', toolName, agentName: AGENT, data: { content: html, filename } },
    { type: 'mm_live_report', toolName, agentName: AGENT, data: { reportTitle: 'Migration test cases (Pre- and Post-Migration)', summaryStats: [{ label: 'Test cases', value: fmt(tcs.length) }, { label: 'Pre / Post', value: `${fmt(pre)} / ${fmt(post)}` }, { label: 'P1 / High risk', value: `${fmt(prio.get('P1') || 0)} / ${fmt(risk.get('High') || 0)}` }], columns: [['ID', 'Test ID'], ['MODULE', 'Module'], ['PROCESS', 'Business Process'], ['PHASE', 'Pre/Post'], ['CATEGORY', 'Category'], ['SCENARIO', 'Scenario'], ['PRECONDITIONS', 'Preconditions'], ['STEPS', 'Test Steps'], ['EXPECTED', 'Expected Result'], ['EVIDENCE', 'ECC Source Evidence'], ['S4', 'S/4 Validation'], ['PRIORITY', 'Priority'], ['RISK', 'Risk'], ['PASS_FAIL', 'Pass/Fail Criteria']].map(([key, label]) => ({ key, label })), rows: rowsOut, note: `Generated only from live evidence (${stamp}).`, pageSize: 25, downloadable: true } },
    { type: 'mm_live_report', toolName, agentName: AGENT, data: { reportTitle: 'Industry context (live evidence)', summaryStats: [], columns: [{ key: 'INDUSTRY', label: 'Industry' }, { key: 'STATUS', label: 'Status' }, { key: 'EVIDENCE', label: 'Live evidence' }], rows: ind, note: `SFW_ACTIVE_B2, CVERS and industry table counts (${stamp}).` } },
    { type: 'mm_live_report', toolName, agentName: AGENT, data: { reportTitle: 'Sources read (read-only)', summaryStats: [], columns: [{ key: 'SOURCE', label: 'Source' }, { key: 'RESULT', label: 'Result' }], rows: c.log.map(l => ({ SOURCE: l.SOURCE, RESULT: l.RESULT })), note: 'A failed read only removes the test cases that depend on it; nothing is filled in.', pageSize: 25 } }
  ];
  const failed = c.log.filter(l => l.RESULT.startsWith('ERROR')).length;
  const text = [`**ECC \u2192 S/4HANA Pre- & Post-Migration Test Suite for ${c.sys}** \u2014 ${fmt(tcs.length)} test cases (${fmt(pre)} pre, ${fmt(post)} post) generated from read-only live evidence${c.s4 ? `; target objects, message types and business roles checked in S/4HANA ${c.s4.label}` : ''}. Download the Word document below.`, '', summary, '', `**By category:** ${[...cats.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ')}.`, `**Industry context:** ${ind.filter(i => i.STATUS !== 'Not evidenced').map(i => `${i.INDUSTRY} \u2014 ${i.STATUS}`).join('; ') || 'no industry solution evidenced'}.`, failed ? `**Reads not completed:** ${failed} (listed in the document appendix; the dependent test cases were not generated).` : ''].filter((l, i, a) => l || (i > 0 && a[i - 1])).join('\n');
  return { text, toolResults };
}

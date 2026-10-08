// Server-only ECC Live Data Agent: answers questions for every ECC functional module by reading live ECC
// tables through RFC_READ_TABLE (via the existing safety gateway). ECC 6.0 on NW 7.40 has no ADT SQL, so
// joins and aggregations are done here from single-table reads. Table and field names are validated against
// the live data dictionary (DD03L) before any read; every value shown comes from the ECC system.
import { sapEccTableGateway } from './eccTableGateway';
import { activeEccSystem } from './platform/sapSystems';

// Dictionary caches are per connected ECC system.
const sysKey = () => activeEccSystem()?.id || '';

type Llm = (systemInstruction: string, prompt: string) => Promise<string>;
type Row = Record<string, string>;
type FieldInfo = { name: string; key: boolean; type: string; length: number; decimals: number; text: string; domain?: string; checkTable?: string };
type Condition = { field: string; op: string; value?: string; values?: string[]; low?: string; high?: string };
type Step = { id: string; table: string; fields: string[]; where?: Condition[]; maxRows?: number; linkFrom?: { step: string; field: string; toField: string } };
type Plan = { steps: Step[]; present?: { step: string; groupBy?: string[]; sum?: string[]; count?: boolean; sortBy?: string; descending?: boolean; top?: number; labels?: { field: string; step: string; key: string; text: string }[]; join?: { step: string; key: string; toKey: string; fields: string[] }[] } ; title?: string };

// SAP standard ECC tables per module (dictionary knowledge only; their existence and fields are checked live).
const ECC_TABLE_CATALOG: Record<string, string> = {
  VBAK: 'SD sales document header (order, quotation, return: VBELN, AUART type, ERDAT created, KUNNR sold-to, NETWR value, WAERK, VKORG, LIFSK delivery block, FAKSK billing block)',
  VBAP: 'SD sales document item (VBELN, POSNR, MATNR, KWMENG qty, NETWR, WERKS plant, ABGRU rejection reason)',
  VBEP: 'SD schedule line (VBELN, POSNR, EDATU delivery date, WMENG/BMENG ordered/confirmed qty)',
  VBUK: 'SD document header status (VBELN, GBSTK overall, LFSTK delivery, FKSTK billing, CMGST credit status)',
  VBUP: 'SD document item status (VBELN, POSNR, LFSTA delivery, FKSTA billing, GBSTA overall)',
  VBFA: 'SD document flow (VBELV preceding doc, VBELN subsequent doc, VBTYP_N category)',
  LIKP: 'Delivery header (VBELN, LFDAT delivery date, WADAT_IST actual goods issue, KUNNR ship-to, VSTEL)',
  LIPS: 'Delivery item (VBELN, POSNR, MATNR, LFIMG qty, VGBEL reference order)',
  VBRK: 'Billing document header (VBELN, FKART type, FKDAT date, KUNAG payer, NETWR, WAERK, RFBSK posting status, FKSTO = X cancelled, SFAKN cancelled-by)',
  VBRP: 'Billing document item (VBELN, POSNR, MATNR, FKIMG qty, NETWR, AUBEL sales order)',
  KNA1: 'Customer master general (KUNNR, NAME1, ORT01 city, LAND1 country, SPERR posting block)',
  KNVV: 'Customer sales area data (KUNNR, VKORG, VTWEG, SPART, KDGRP)',
  KNB1: 'Customer company code data (KUNNR, BUKRS, AKONT recon account, ZTERM payment terms)',
  MARA: 'Material master general (MATNR, MTART type, MATKL group, MEINS unit, ERSDA created, LVORM deletion flag)',
  MAKT: 'Material description (MATNR, SPRAS language, MAKTX text)',
  MARC: 'Material plant data (MATNR, WERKS, DISMM MRP type, EISBE safety stock, BESKZ procurement type, MINBE reorder point)',
  MARD: 'Material storage location stock (MATNR, WERKS, LGORT, LABST unrestricted, INSME quality, SPEME blocked)',
  MBEW: 'Material valuation (MATNR, BWKEY, VPRSV price control, STPRS standard price, VERPR moving price, LBKUM total stock, SALK3 stock value)',
  EKKO: 'Purchasing document header (EBELN, BSART type, LIFNR vendor, BEDAT doc date, EKORG, BUKRS, FRGKE release status)',
  EKPO: 'Purchasing document item (EBELN, EBELP, MATNR, MENGE qty, NETPR price, NETWR, WERKS, ELIKZ delivery completed, LOEKZ deleted)',
  EKET: 'PO schedule line (EBELN, EBELP, EINDT delivery date, MENGE, WEMNG received qty)',
  EKBE: 'PO history (EBELN, EBELP, VGABE event 1=GR 2=invoice, BUDAT, MENGE, DMBTR)',
  EBAN: 'Purchase requisition (BANFN, BNFPO, MATNR, MENGE, BADAT, EBELN assigned PO, FRGKZ release)',
  EINA: 'Purchasing info record general (INFNR, MATNR, LIFNR)',
  EINE: 'Purchasing info record org data (INFNR, EKORG, WERKS, NETPR, APLFZ planned delivery days)',
  EORD: 'Source list (MATNR, WERKS, LIFNR, VDATU/BDATU validity)',
  LFA1: 'Vendor master general (LIFNR, NAME1, ORT01, LAND1, SPERR posting block, SPERM purchasing block)',
  LFB1: 'Vendor company code data (LIFNR, BUKRS, AKONT, ZTERM)',
  MKPF: 'Material document header (MBLNR, MJAHR, BUDAT posting date, USNAM)',
  MSEG: 'Material document item (MBLNR, MJAHR, ZEILE, BWART movement type, MATNR, WERKS, LGORT, MENGE, DMBTR, KUNNR, LIFNR, EBELN)',
  T001: 'Company codes (BUKRS, BUTXT name, WAERS currency, LAND1)',
  T001W: 'Plants (WERKS, NAME1, BWKEY)',
  BKPF: 'Accounting document header (BUKRS, BELNR, GJAHR, BLART type, BUDAT posting date, BLDAT, USNAM, WAERS, XBLNR reference)',
  BSEG: 'Accounting document line item (BUKRS, BELNR, GJAHR, BUZEI, KOART account type, HKONT G/L, KUNNR, LIFNR, DMBTR amount, SHKZG debit/credit, KOSTL cost center)',
  BSID: 'Customer open items (BUKRS, KUNNR, BELNR, GJAHR, BUDAT, ZFBDT baseline date, ZBD1T days, DMBTR, SHKZG, VBELN = billing document, not the sales order)',
  BSAD: 'Customer cleared items (BUKRS, KUNNR, BELNR, AUGDT clearing date, DMBTR, VBELN = billing document, not the sales order)',
  BSIK: 'Vendor open items (BUKRS, LIFNR, BELNR, GJAHR, BUDAT, ZFBDT, ZBD1T, DMBTR, SHKZG, ZLSPR payment block)',
  BSAK: 'Vendor cleared items (BUKRS, LIFNR, BELNR, AUGDT clearing date, AUGBL clearing doc, DMBTR)',
  BSIS: 'G/L open items (BUKRS, HKONT, BELNR, BUDAT, DMBTR, SHKZG)',
  SKA1: 'G/L account chart of accounts (KTOPL, SAKNR, XBILK balance sheet flag, GVTYP P&L type)',
  SKAT: 'G/L account text (SPRAS, KTOPL, SAKNR, TXT50)',
  SKB1: 'G/L account company code (BUKRS, SAKNR, WAERS, XOPVW open item managed)',
  GLT0: 'G/L account totals classic (RLDNR, BUKRS, RYEAR, RACCT, DRCRK, HSLVT carry-forward, HSL01..HSL16 period amounts)',
  FAGLFLEXT: 'New G/L totals (RLDNR, RBUKRS, RYEAR, RACCT, RCNTR cost center, PRCTR, HSLVT, HSL01..HSL16)',
  ANLA: 'Asset master (BUKRS, ANLN1, ANLKL asset class, AKTIV capitalized on, TXT50)',
  ANLC: 'Asset values per year (BUKRS, ANLN1, GJAHR, AFABE area, KANSW acquisition value, KNAFA accumulated depreciation)',
  CSKS: 'Cost center master (KOKRS, KOSTL, DATBI valid to, KOSAR category, VERAK responsible, PRCTR)',
  CSKT: 'Cost center text (SPRAS, KOKRS, KOSTL, KTEXT)',
  CEPC: 'Profit center master (PRCTR, KOKRS, DATBI, VERAK)',
  COSP: 'CO totals external postings (OBJNR, GJAHR, WRTTP value type 04=actual 01=plan, KSTAR cost element, WKG001..WKG016 period amounts)',
  COSS: 'CO totals internal postings (OBJNR, GJAHR, WRTTP, KSTAR, WKG001..WKG016)',
  AUFK: 'Order master all order types (AUFNR, AUART type, AUTYP category 10=PP 30=PM, ERDAT, KTEXT, WERKS, OBJNR)',
  JEST: 'Object status of orders/notifications/equipment (OBJNR, STAT system status code, INACT = X inactive; link AUFK/QMEL/EQUI.OBJNR); use for order status overviews',
  TJ02T: 'System status texts (ISTAT status code, SPRAS language, TXT04 short text, TXT30 description)',
  AFKO: 'Production order header (AUFNR, GSTRP planned start, GLTRP planned finish, GAMNG target qty, PLNBEZ material, GMEIN unit)',
  AFPO: 'Production order item (AUFNR, MATNR, PSMNG qty, WEMNG delivered qty, DWERK plant)',
  AFVC: 'Order operations (AUFPL, APLZL, VORNR, ARBID work center id, LTXA1 text)',
  RESB: 'Reservations / dependent requirements (RSNUM, RSPOS, MATNR, WERKS, BDMNG required, ENMNG withdrawn, BDTER requirement date, AUFNR)',
  PLAF: 'Planned orders (PLNUM, MATNR, PLWRK plant, GSMNG qty, PSTTR start, PEDTR finish)',
  MAST: 'Material to BOM link (MATNR, WERKS, STLAN usage, STLNR)',
  STKO: 'BOM header (STLTY, STLNR, STLAL, BMENG base qty)',
  STPO: 'BOM item (STLTY, STLNR, STLKN, IDNRK component, MENGE, MEINS)',
  CRHD: 'Work center header (OBJID, ARBPL work center, WERKS, VERWE category)',
  QALS: 'Inspection lot (PRUEFLOS, MATNR, WERK, ART inspection type, HERKUNFT origin, ENSTEHDAT created, LOSMENGE lot qty)',
  QAVE: 'Usage decision (PRUEFLOS, VCODE decision code, VDATUM decision date, VAEDATUM)',
  QMEL: 'Quality/maintenance notification (QMNUM, QMART type, QMTXT text, ERDAT, MATNR, LIFNUM vendor, KUNUM customer, EQUNR equipment, PRIOK priority)',
  QMFE: 'Notification defect items (QMNUM, FENUM, FECOD defect code, FEGRP code group)',
  EQUI: 'Equipment master (EQUNR, EQTYP, EQART object type, ERDAT, MATNR, SERGE serial number, HERST manufacturer)',
  EQKT: 'Equipment text (EQUNR, SPRAS, EQKTX)',
  IFLOT: 'Functional location (TPLNR, FLTYP, ERDAT)',
  AFIH: 'Maintenance order header (AUFNR, EQUNR, TPLNR, ILART activity type, PRIOK priority, QMNUM notification)',
  MPOS: 'Maintenance item (WAPOS, WARPL plan, EQUNR, TPLNR)',
  MPLA: 'Maintenance plan (WARPL, WPTXT text, MPTYP)',
  PA0000: 'HR actions (PERNR, BEGDA, ENDDA, MASSN action, STAT2 employment status)',
  PA0001: 'HR organizational assignment (PERNR, BEGDA, ENDDA, BUKRS, WERKS personnel area, PERSG group, PERSK subgroup, ORGEH org unit, PLANS position, KOSTL, ENAME name)',
  HRP1000: 'HR org objects (PLVAR, OTYPE O/S/C, OBJID, BEGDA, ENDDA, STEXT name)',
  LAGP: 'WM storage bins (LGNUM, LGTYP, LGPLA, KZLER empty flag, SKZUA blocked for removal, SKZUE blocked for putaway)',
  LQUA: 'WM quants (LGNUM, LQNUM, MATNR, WERKS, LGTYP, LGPLA, GESME total qty, VERME available qty)',
  LTAK: 'WM transfer order header (LGNUM, TANUM, BWLVS movement type, BDATU created, KQUIT confirmed flag)',
  LTAP: 'WM transfer order item (LGNUM, TANUM, TAPOS, MATNR, VSOLM qty, PQUIT confirmed)',
  TBTCO: 'Background jobs (JOBNAME, JOBCOUNT, STATUS A=aborted F=finished R=running S=released P=scheduled, SDLSTRTDT start date, SDLUNAME user)',
  TBTCP: 'Background job steps (JOBNAME, JOBCOUNT, STEPCOUNT, PROGNAME, AUTHCKNAM)',
  E070: 'Transport requests (TRKORR, TRFUNCTION, TRSTATUS, AS4USER owner, AS4DATE)',
  E07T: 'Transport request texts (TRKORR, LANGU, AS4TEXT)',
  TSTC: 'Transaction codes (TCODE, PGMNA program)',
  TSTCT: 'Transaction code texts (SPRSL, TCODE, TTEXT)',
  AGR_DEFINE: 'Role definitions (AGR_NAME, PARENT_AGR, CREATE_USR, CREATE_DAT, CHANGE_DAT)',
  USR02: 'User logon data (BNAME user, USTYP A=dialog B=system C=communication S=service L=reference, UFLAG lock state 0=unlocked / non-zero=locked, GLTGV valid from, GLTGB valid to 00000000=unlimited, TRDAT last logon date, LTIME last logon time, ERDAT created on, CLASS user group). Active users: UFLAG EQ 0 AND GLTGV LE today AND GLTGB NOT BETWEEN 00000001 AND yesterday',
  USR21: 'User to person (BNAME user, PERSNUMBER, ADDRNUMBER)',
  ADRP: 'Person names (PERSNUMBER, NAME_FIRST, NAME_LAST, NAME_TEXT full name)',
  AGR_USERS: 'Role assignments to users (AGR_NAME role, UNAME user, FROM_DAT, TO_DAT)',
  UST04: 'Profile assignments to users (BNAME user, PROFILE)',
  AGR_TEXTS: 'Role texts (AGR_NAME, SPRAS, TEXT)',
  RFCDES: 'RFC destinations (RFCDEST, RFCTYPE)',
  EDIDC: 'IDoc control records (DOCNUM, STATUS, DIRECT, MESTYP, CREDAT, SNDPRN, RCVPRN)',
  EDIDS: 'IDoc status records (DOCNUM, STATUS, LOGDAT, STATXT)',
  T000: 'Clients (MANDT, MTEXT)'
};

const today = () => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; };
const yesterday = () => { const d = new Date(Date.now() - 86_400_000); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; };
const read = (table: string, fields: string[], whereLines: string[], rowCount: number, rowSkip = 0, pageCap = 1000) =>
  sapEccTableGateway.readTable({ table, fields, filters: whereLines, rowCount, rowSkip, pageCap }) as any;

const quote = (v: string) => `'${String(v).replace(/'/g, "''")}'`;
const NAME = /^[A-Z0-9_/]{1,30}$/;

// RFC_READ_TABLE OPTIONS lines are limited to 72 characters; split on spaces outside literals.
export function toOptionLines(where: string): string[] {
  const lines: string[] = [];
  let cur = '';
  for (const tok of where.match(/'(?:[^']|'')*'|\S+/g) || []) {
    if (tok.length > 72) throw new Error('A filter value is too long for RFC_READ_TABLE.');
    if ((cur ? cur.length + 1 : 0) + tok.length > 72) { lines.push(cur); cur = tok; } else cur = cur ? `${cur} ${tok}` : tok;
  }
  if (cur) lines.push(cur);
  return lines;
}

function buildWhere(conds: Condition[], fields: Map<string, FieldInfo>): string {
  return conds.map(c => {
    const f = String(c.field || '').toUpperCase();
    if (!fields.has(f)) throw new Error(`Field ${f} does not exist in this table.`);
    const op = String(c.op || 'EQ').toUpperCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    const list = () => { const vs = (c.values || (c.value != null ? [c.value] : [])).slice(0, 400); if (!vs.length) throw new Error(`Empty IN list for ${f}.`); return `( ${vs.map(quote).join(' , ')} )`; };
    if (op === 'IN') return `${f} IN ${list()}`;
    if (op === 'NOT IN' || op === 'NIN') return `${f} NOT IN ${list()}`;
    if (op === 'BETWEEN') return `${f} BETWEEN ${quote(c.low || '')} AND ${quote(c.high || '')}`;
    if (op === 'NOT BETWEEN') return `${f} NOT BETWEEN ${quote(c.low || '')} AND ${quote(c.high || '')}`;
    if (op === 'NOT LIKE') return `${f} NOT LIKE ${quote(c.value ?? '')}`;
    const sym: Record<string, string> = { EQ: '=', '=': '=', NE: '<>', '<>': '<>', '!=': '<>', GT: '>', '>': '>', GE: '>=', '>=': '>=', LT: '<', '<': '<', LE: '<=', '<=': '<=', LIKE: 'LIKE' };
    if (!sym[op]) throw new Error(`Operator ${op} is not allowed.`);
    return `${f} ${sym[op]} ${quote(c.value ?? '')}`;
  }).join(' AND ');
}

const schemaCache = new Map<string, { at: number; fields: Map<string, FieldInfo> }>();

/** Live field list of an ECC table from DD03L (+ short texts from DD04T). */
export function eccTableSchema(table: string): Map<string, FieldInfo> {
  const t = table.toUpperCase();
  const cached = schemaCache.get(`${sysKey()}|${t}`);
  if (cached && Date.now() - cached.at < 3_600_000) return cached.fields;
  const dd = read('DD03L', ['FIELDNAME', 'KEYFLAG', 'ROLLNAME', 'DOMNAME', 'CHECKTABLE', 'DATATYPE', 'LENG', 'DECIMALS', 'POSITION'], toOptionLines(`TABNAME = ${quote(t)} AND AS4LOCAL = 'A'`), 500);
  const rows: Row[] = (dd.rows || []).filter((r: Row) => r.FIELDNAME && !r.FIELDNAME.startsWith('.'));
  if (!rows.length) throw new Error(`Table ${t} does not exist in this ECC system (no active DD03L entries).`);
  rows.sort((a, b) => Number(a.POSITION) - Number(b.POSITION));
  const texts = new Map<string, string>();
  const rolls = [...new Set(rows.map(r => r.ROLLNAME).filter(Boolean))];
  for (let i = 0; i < rolls.length; i += 40) {
    try {
      const tx = read('DD04T', ['ROLLNAME', 'SCRTEXT_M'], toOptionLines(`DDLANGUAGE = 'E' AND AS4LOCAL = 'A' AND ROLLNAME IN (${rolls.slice(i, i + 40).map(quote).join(',')})`), 1000);
      (tx.rows || []).forEach((r: Row) => texts.set(r.ROLLNAME, r.SCRTEXT_M));
    } catch { /* texts are optional */ }
  }
  const fields = new Map<string, FieldInfo>(rows.map(r => [r.FIELDNAME, { name: r.FIELDNAME, key: r.KEYFLAG === 'X', type: r.DATATYPE, length: Number(r.LENG) || 0, decimals: Number(r.DECIMALS) || 0, text: texts.get(r.ROLLNAME) || '', domain: (r.DOMNAME || '').trim(), checkTable: (r.CHECKTABLE || '').trim().replace(/^\*$/, '') }]));
  schemaCache.set(`${sysKey()}|${t}`, { at: Date.now(), fields });
  return fields;
}

const codeTextCache = new Map<string, Map<string, string>>();
/** SAP's own texts for code values: domain fixed values (DD07T) or the check table's text table (DD08L FRKART TEXT). */
export function eccCodeTexts(info: FieldInfo, values: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const vals = [...new Set(values.map(v => String(v || '').trim()).filter(Boolean))].slice(0, 300);
  if (!vals.length || NUMERIC.has(info.type) || ['DATS', 'TIMS', 'CUKY', 'UNIT', 'LANG'].includes(info.type)) return out;
  const cacheKey = `${sysKey()}|${info.domain}|${info.checkTable}`;
  const cached = codeTextCache.get(cacheKey) || new Map<string, string>();
  const missing = vals.filter(v => !cached.has(v));
  try {
    if (missing.length && info.domain) {
      const tx = read('DD07T', ['DOMVALUE_L', 'DDTEXT'], toOptionLines(`DOMNAME = ${quote(info.domain)} AND DDLANGUAGE = 'E' AND AS4LOCAL = 'A'`), 1000);
      for (const r of tx.rows || []) cached.set(String(r.DOMVALUE_L).trim(), String(r.DDTEXT || '').trim());
    }
    const stillMissing = vals.filter(v => !cached.has(v));
    // Object status codes (JEST/JCDS STAT, domain J_STATUS) have no check table; SAP keeps their texts in TJ02T.
    if (stillMissing.length && info.domain === 'J_STATUS') {
      for (let i = 0; i < stillMissing.length; i += 60) {
        const tx = read('TJ02T', ['ISTAT', 'TXT04', 'TXT30'], toOptionLines(`SPRAS = 'E' AND ISTAT IN ( ${stillMissing.slice(i, i + 60).map(quote).join(' , ')} )`), 1000);
        for (const r of tx.rows || []) cached.set(String(r.ISTAT).trim(), [r.TXT04, r.TXT30].map(x => String(x || '').trim()).filter(Boolean).join(' \u2013 '));
      }
    }
    let checkTable = info.checkTable || '';
    if (stillMissing.length && !checkTable && info.domain) {
      const dom = read('DD01L', ['ENTITYTAB'], toOptionLines(`DOMNAME = ${quote(info.domain)} AND AS4LOCAL = 'A'`), 1);
      checkTable = String((dom.rows || [])[0]?.ENTITYTAB || '').trim();
    }
    if (stillMissing.length && checkTable && NAME.test(checkTable)) {
      const link = read('DD08L', ['TABNAME'], toOptionLines(`CHECKTABLE = ${quote(checkTable)} AND FRKART = 'TEXT' AND AS4LOCAL = 'A'`), 5);
      const textTable = String((link.rows || [])[0]?.TABNAME || '').trim() || checkTable;
      const tSchema = eccTableSchema(textTable);
      const lang = [...tSchema.values()].find(f => f.type === 'LANG');
      const tKeys = [...tSchema.values()].filter(f => f.key && f.name !== 'MANDT' && f.type !== 'LANG');
      const keyField = tKeys.find(f => f.name === info.name || (info.domain && f.domain === info.domain)) || (tKeys.length === 1 ? tKeys[0] : undefined);
      const textField = [...tSchema.values()].filter(f => !f.key && f.type === 'CHAR').sort((a, b) => Number(/TEXT|TXT|BEZ|NAME|DESC/.test(b.name)) - Number(/TEXT|TXT|BEZ|NAME|DESC/.test(a.name)))[0];
      if (keyField && textField) {
        for (let i = 0; i < stillMissing.length; i += 60) {
          const cond = `${keyField.name} IN ( ${stillMissing.slice(i, i + 60).map(quote).join(' , ')} )${lang ? ` AND ${lang.name} = 'E'` : ''}`;
          const tx = read(textTable, [keyField.name, textField.name], toOptionLines(cond), 1000);
          for (const r of tx.rows || []) if (!cached.has(String(r[keyField.name]).trim())) cached.set(String(r[keyField.name]).trim(), String(r[textField.name] || '').trim());
        }
      }
    }
  } catch { /* texts are optional */ }
  codeTextCache.set(cacheKey, cached);
  for (const v of vals) if (cached.get(v)) out.set(v, cached.get(v)!);
  return out;
}

const NUMERIC = new Set(['CURR', 'QUAN', 'DEC', 'INT1', 'INT2', 'INT4', 'FLTP', 'PREC']);
// RFC_READ_TABLE rows are limited to 512 characters; keep requested fields within that width.
function fitRowBuffer(fields: string[], schema: Map<string, FieldInfo>): string[] {
  let width = 0;
  const out: string[] = [];
  for (const f of fields) {
    const info = schema.get(f);
    if (!info) continue;
    const w = info.length + 1 + (NUMERIC.has(info.type) ? 4 : 0);
    if (width + w > 500) continue;
    width += w; out.push(f);
  }
  return out;
}

// First balanced JSON object in the model reply (it may add text after the JSON).
const parseJson = (text: string) => {
  const start = text.indexOf('{');
  if (start < 0) throw new Error('The planner returned no JSON.');
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true; else if (ch === '{') depth++; else if (ch === '}' && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error('The planner returned incomplete JSON.');
};
const num = (v: string) => { const s = String(v || '').trim(); const neg = s.endsWith('-'); const n = Number(s.replace(/-$/, '').replace(/,/g, '')); return Number.isFinite(n) ? (neg ? -n : n) : NaN; };

export type EccLiveReport = { text: string; toolResults: any[] };

export async function buildEccLiveDataReport(question: string, llm: Llm, onAgentUpdate?: (agent: string, action: string) => void): Promise<EccLiveReport> {
  const agent = 'SAP ECC Live Data Agent';
  const fail = (message: string): EccLiveReport => ({ text: message, toolResults: [{ type: 'error', toolName: 'eccLiveData', agentName: agent, data: { error: message } }] });

  // 1. Pick candidate tables from the ECC dictionary catalogue.
  onAgentUpdate?.(agent, 'Selecting the ECC tables that hold this information...');
  const catalog = Object.entries(ECC_TABLE_CATALOG).map(([t, d]) => `${t}: ${d}`).join('\n');
  let tables: string[];
  try {
    const pick = parseJson(await llm(
      'You map a business question about an SAP ECC 6.0 system to the standard ECC database tables that hold the answer. Reply with JSON only: {"tables":["TAB1","TAB2"]} using at most 4 table names from the catalogue, most important first. If none fits, reply {"tables":[]}.',
      `Question: ${question}\n\nECC table catalogue:\n${catalog}`));
    tables = (pick.tables || []).map((t: string) => String(t).toUpperCase()).filter((t: string) => ECC_TABLE_CATALOG[t]).slice(0, 4);
  } catch (e: any) { return fail(`The ECC Live Data Agent could not plan this question: ${e?.message || e}`); }
  if (!tables.length) return fail('This question does not map to an ECC table that this agent can read (no matching ECC module table).');

  // 2. Live schema for the chosen tables.
  onAgentUpdate?.(agent, `Reading the live data dictionary (DD03L) for ${tables.join(', ')}...`);
  const schemas = new Map<string, Map<string, FieldInfo>>();
  for (const t of tables) {
    try { schemas.set(t, eccTableSchema(t)); }
    catch (e: any) { if (/LIVE SAP REQUIRED|logon|authority|SAFETY|DENY/i.test(String(e?.message))) return fail(String(e?.message || e)); }
  }
  if (!schemas.size) return fail(`None of the tables ${tables.join(', ')} exist in this ECC system.`);
  const schemaText = [...schemas].map(([t, f]) => `${t} (${ECC_TABLE_CATALOG[t]}):\n` + [...f.values()].slice(0, 120).map(x => `  ${x.name}${x.key ? ' [key]' : ''} ${x.type}(${x.length}${x.decimals ? `,${x.decimals}` : ''}) ${x.text}`).join('\n')).join('\n\n');

  // 3. Plan the reads.
  onAgentUpdate?.(agent, 'Planning the live RFC_READ_TABLE reads...');
  let plan: Plan;
  try {
    plan = parseJson(await llm(
      `You plan read-only data access to SAP ECC with RFC_READ_TABLE, which reads ONE table per step (no joins, no SQL functions, no aggregates). Today is ${today()} (dates are YYYYMMDD strings). Use only the tables and fields listed. Reply with JSON only:
{"title":"short report title","steps":[{"id":"s1","table":"TAB","fields":["F1","F2"],"where":[{"field":"F","op":"EQ|NE|GT|GE|LT|LE|LIKE|IN|BETWEEN","value":"x","values":["a"],"low":"a","high":"b"}],"maxRows":500,"linkFrom":{"step":"s0","field":"FIELD_IN_EARLIER_STEP","toField":"FIELD_IN_THIS_TABLE"}}],"present":{"step":"s1","groupBy":["F"],"sum":["AMOUNTFIELD"],"count":true,"sortBy":"F","descending":true,"top":20,"labels":[{"field":"F","step":"s2","key":"KEYFIELD_IN_S2","text":"TEXTFIELD_IN_S2"}],"join":[{"step":"s2","key":"FIELD_IN_PRESENTED_STEP","toKey":"FIELD_IN_S2","fields":["FIELD_FROM_S2"]}]}}
Rules: at most 4 steps; linkFrom restricts a later step to the values found in an earlier step (use it instead of joins); select only the fields needed (max 12 per step) and always include key fields needed for linking; never filter MANDT; LIKE uses % wildcards; maxRows between 1 and 5000; "present" says which step's rows to show and optional client-side grouping/summing/counting. When summing amounts (CURR fields) always add the currency field (WAERK/WAERS) to groupBy so currencies are never mixed. For revenue from VBRK exclude cancelled documents (FKSTO NE 'X') and cancellation documents (FKART NE 'S1' AND FKART NE 'S2'). When "present" groups/sums/counts, the agent reads ALL matching rows of that step (maxRows is ignored there), so keep that step's fields minimal. "present.step" must be the step whose rows are counted/summed (e.g. for an order status overview: AUFK orders -> JEST statuses linked by OBJNR with INACT NE 'X', present on the JEST step grouped by STAT with count). To show names/texts for a grouped code, read the text or master table in another step (e.g. TJ02T with SPRAS = 'E', KNA1 for customer names) and reference it in present.labels. When the amount is in an item table but the grouping field is in the header (e.g. EKPO NETWR by vendor EKKO LIFNR, VBRP NETWR by VBRK KUNAG), read both tables (header without linkFrom) and use present.join to copy the header field onto the item rows, then groupBy it (join the header currency WAERS/WAERK too and group by it). For paid/cleared invoices (BSAD customers, BSAK vendors) filter the invoice side only (customers SHKZG = 'S', vendors SHKZG = 'H') so payments do not cancel the invoices. BSID/BSAD VBELN is the BILLING document number, never a sales order number: for unpaid (or paid) SALES ORDERS read BSID (or BSAD) with SHKZG = 'S' and VBELN NE '' (fields VBELN, KUNNR, DMBTR, WAERS), then VBRP with linkFrom VBELN -> VBELN (fields VBELN, AUBEL), present the BSID step with present.join from the VBRP step (key VBELN, toKey VBELN, fields [AUBEL]) grouped by AUBEL and WAERS (plus KUNNR) summing DMBTR; AUBEL is the sales order. A "valid to" date of 00000000 means unlimited validity: a still-valid condition on such a field must be exactly {"field":"GLTGB","op":"NOT BETWEEN","low":"00000001","high":"${yesterday()}"} (op NOT BETWEEN, never BETWEEN/GT/GE). Active users: USR02 with UFLAG EQ '0', {"field":"GLTGV","op":"LE","value":"${today()}"} and that GLTGB condition. For LISTS of background jobs, IDocs or logs (not overviews, counts or breakdowns) where the question names no period, restrict to the last 30 days with a date filter (e.g. TBTCO SDLSTRTDT, EDIDC CREDAT) and mention that window in the title. Overviews, counts and breakdowns cover all data unless the question names a period.`,
      `Question: ${question}\n\nLive ECC tables and fields:\n${schemaText}`));
  } catch (e: any) { return fail(`The ECC Live Data Agent could not plan the reads: ${e?.message || e}`); }

  // 4. Validate and execute.
  const results = new Map<string, Row[]>();
  const truncated: string[] = [];
  const executed: string[] = [];
  const presented: Partial<NonNullable<Plan['present']>> = plan.present || {};
  try {
    for (const s of (plan.steps || []).slice(0, 4)) {
      const table = String(s.table || '').toUpperCase();
      const schema = schemas.get(table);
      if (!schema || !NAME.test(table)) throw new Error(`The plan used table ${table}, which was not validated against the live dictionary.`);
      const fields = fitRowBuffer([...new Set((s.fields || []).map(f => String(f).toUpperCase()).filter(f => schema.has(f) && f !== 'MANDT'))].slice(0, 12), schema);
      if (!fields.length) throw new Error(`No valid fields were selected for ${table}.`);
      // Debit/credit indicator is needed to total FI amounts correctly.
      if (presented.step === s.id && presented.sum?.length && schema.has('SHKZG') && !fields.includes('SHKZG')) fields.push('SHKZG');
      const baseConds: Condition[] = [...(s.where || [])].filter(c => String(c.field || '').toUpperCase() !== 'MANDT');
      // Totals/counts/rankings must cover every matching row, not a first page.
      const aggregated = presented.step === s.id && Boolean(presented.groupBy?.length || presented.sum?.length || presented.count);
      const sortedList = presented.step === s.id && !aggregated && Boolean(presented.sortBy);
      // Linked steps are bounded by their value lists, so they are read completely as well; so are label (text) steps.
      const complete = aggregated || Boolean(s.linkFrom) || Boolean(presented.labels?.some(l => l.step === s.id)) || Boolean(presented.join?.some(j => j.step === s.id))
        || (Boolean(presented.groupBy?.length || presented.sum?.length || presented.count) && (plan.steps || []).some(o => o.linkFrom?.step === s.id));
      const width = fields.reduce((a, f) => a + (schema.get(f)?.length || 0) + 1, 0);
      const pageSize = complete || sortedList ? (width <= 120 ? 20000 : width <= 250 ? 8000 : 2000) : 1000;
      const max = complete ? 200000 : sortedList ? 20000 : Math.min(Math.max(Number(s.maxRows) || 500, 1), 5000);
      let chunks: Condition[][] = [baseConds];
      if (s.linkFrom) {
        const src = results.get(s.linkFrom.step) || [];
        const vals = [...new Set(src.map(r => r[String(s.linkFrom!.field).toUpperCase()]).filter(Boolean))];
        if (!vals.length) { results.set(s.id, []); executed.push(`${table}: skipped (no linked values from ${s.linkFrom.step})`); continue; }
        if (vals.length > 20000) truncated.push(`${table} was read for the first 20000 of ${vals.length} linked values`);
        chunks = [];
        // 400 values per IN list keeps the database statement well below SQL parameter limits.
        for (let i = 0; i < Math.min(vals.length, 20000); i += 400) chunks.push([...baseConds, { field: s.linkFrom.toField, op: 'IN', values: vals.slice(i, i + 400) }]);
      }
      const rows: Row[] = [];
      let whereShown = '';
      for (const conds of chunks) {
        const where = buildWhere(conds, schema);
        whereShown ||= where;
        const lines = where ? toOptionLines(where) : [];
        if (chunks.length === 1 || rows.length === 0) onAgentUpdate?.(agent, `RFC_READ_TABLE ${table} [${fields.join(', ')}]${where ? ` WHERE ${where.slice(0, 160)}` : ''}${chunks.length > 1 ? ` (+${chunks.length - 1} more value batch(es))` : ''}`);
        for (let skip = 0; rows.length < max; skip += pageSize) {
          const want = Math.min(pageSize, max - rows.length);
          const page = read(table, fields, lines, want, skip, pageSize);
          rows.push(...(page.rows || []));
          if ((page.rows || []).length < want) break;
        }
        if (rows.length >= max) break;
      }
      if (rows.length >= max) truncated.push(`${table} stopped at ${max} rows`);
      results.set(s.id, rows);
      executed.push(`${table}: ${rows.length} row(s)${whereShown ? ` where ${whereShown.slice(0, 200)}${chunks.length > 1 ? ` (${chunks.length} value batches)` : ''}` : ''}`);
    }
  } catch (e: any) {
    return fail(String(e?.message || e).startsWith('[') ? String(e.message) : `ECC live read failed: ${e?.message || e}`);
  }

  // 5. Present (client-side grouping/aggregation over the live rows).
  const pres = plan.present || { step: plan.steps?.[plan.steps.length - 1]?.id || 's1' };
  let rows = results.get(pres.step) || [...results.values()].pop() || [];
  // Key join (RFC_READ_TABLE has no joins): copy fields from another step's rows onto the presented rows.
  for (const j of (pres.join || []).slice(0, 3)) {
    const K = String(j.key || '').toUpperCase(), TK = String(j.toKey || j.key || '').toUpperCase();
    const src = new Map((results.get(j.step) || []).map(r => [String(r[TK] || '').trim(), r]));
    const fs = (j.fields || []).map(f => String(f).toUpperCase());
    if (src.size && fs.length) rows = rows.map(r => { const m = src.get(String(r[K] || '').trim()); return m ? { ...r, ...Object.fromEntries(fs.filter(f => !(f in r)).map(f => [f, m[f] ?? ''])) } : r; });
  }
  let columns = rows.length ? Object.keys(rows[0]) : [];
  const presSchema = schemas.get(String(plan.steps?.find(s => s.id === pres.step)?.table || '').toUpperCase());
  const signed = (r: Row, f: string, n: number) => (presSchema?.get(f)?.type === 'CURR' && r.SHKZG === 'H' ? -n : n);
  if (pres.groupBy?.length && rows.length) {
    const groups = new Map<string, Record<string, any>>();
    for (const r of rows) {
      const k = pres.groupBy.map(g => r[g.toUpperCase()] ?? '').join('|');
      const g = groups.get(k) || Object.fromEntries([...pres.groupBy.map(f => [f.toUpperCase(), r[f.toUpperCase()] ?? '']), ...(pres.count ? [['COUNT', 0]] : []), ...(pres.sum || []).map(f => [f.toUpperCase(), 0])]);
      if (pres.count) g.COUNT++;
      for (const f of pres.sum || []) { const F = f.toUpperCase(); const n = num(r[F]); if (!isNaN(n)) g[F] += signed(r, F, n); }
      groups.set(k, g);
    }
    rows = [...groups.values()].map(g => Object.fromEntries(Object.entries(g).map(([k, v]) => [k, typeof v === 'number' ? String(+v.toFixed(2)) : v]))) as Row[];
    columns = Object.keys(rows[0] || {});
  }
  if (pres.sortBy) {
    const key = pres.sortBy.toUpperCase();
    rows = [...rows].sort((a, b) => { const x = num(a[key]), y = num(b[key]); const c = !isNaN(x) && !isNaN(y) ? x - y : String(a[key] || '').localeCompare(String(b[key] || '')); return pres.descending ? -c : c; });
  }
  const topN = Math.min(Math.max(Number(pres.top) || 200, 1), 500);
  const curKey = ['WAERK', 'WAERS', 'RWCUR', 'HWAER'].find(c => columns.includes(c));
  let shown = rows.slice(0, topN);
  if (curKey && pres.groupBy?.length && pres.sortBy) {
    // Amounts in different currencies are not comparable: top N per currency, most frequent currency first.
    const byCur = new Map<string, Row[]>();
    for (const r of rows) { const k = r[curKey] || ''; if (!byCur.has(k)) byCur.set(k, []); byCur.get(k)!.push(r); }
    shown = [...byCur.values()].sort((a, b) => b.length - a.length).flatMap(g => g.slice(0, topN)).slice(0, 500);
  }
  // Texts for the code values actually shown: explicit label steps from the plan, else SAP's own domain/check-table texts.
  const labelFields = new Set<string>();
  for (const l of (pres.labels || []).slice(0, 4)) {
    const F = String(l.field || '').toUpperCase(), K = String(l.key || '').toUpperCase(), T = String(l.text || '').toUpperCase();
    const map = new Map((results.get(l.step) || []).map(r => [String(r[K] || '').trim(), String(r[T] || '').trim()]));
    if (!map.size || !columns.includes(F)) continue;
    shown = shown.map(r => ({ ...r, [`${F}_TEXT`]: map.get(String(r[F] || '').trim()) || '' }));
    labelFields.add(F);
  }
  for (const f of (pres.groupBy || []).map(x => x.toUpperCase()).filter(f => !labelFields.has(f))) {
    const info = presSchema?.get(f) || [...schemas.values()].map(s => s.get(f)).find(Boolean);
    if (!info) continue;
    const texts = eccCodeTexts(info, shown.map(r => r[f]));
    if (texts.size) shown = shown.map(r => ({ ...r, [`${f}_TEXT`]: texts.get(String(r[f] || '').trim()) || '' }));
  }
  if (shown.length) columns = [...new Set([...columns, ...Object.keys(shown[0])])];
  const fieldText = (f: string) => { for (const s of schemas.values()) { const i = s.get(f); if (i?.text) return `${i.text} (${f})`; } return f; };
  const sumOf = (rs: Row[], f: string) => String(+rs.reduce((a, r) => a + (isNaN(num(r[f])) ? 0 : signed(r, f, num(r[f]))), 0).toFixed(2));
  const sumFields = (pres.sum || []).map(f => f.toUpperCase()).filter(f => columns.includes(f));
  const currencies = curKey ? [...new Set(rows.map(r => r[curKey] || ''))] : [];
  const totals = currencies.length > 1
    ? sumFields.flatMap(f => currencies
        .map(c => ({ c, rs: rows.filter(r => (r[curKey!] || '') === c) }))
        .sort((a, b) => b.rs.length - a.rs.length).slice(0, 3)
        .map(({ c, rs }) => ({ label: `Total ${fieldText(f)} (${c || 'no currency'})`, value: sumOf(rs, f) })))
    : sumFields.map(f => ({ label: `Total ${fieldText(f)}${currencies[0] ? ` (${currencies[0]})` : ''}`, value: sumOf(rows, f) }));

  // 6. Grounded answer.
  onAgentUpdate?.(agent, 'Composing the answer from the live ECC rows...');
  const rowsRead = (results.get(pres.step) || []).length;
  // Nothing in the asked period: tell which years DO have data (live, same table and other filters).
  let dataPeriods = '';
  const presStep = plan.steps?.find(s => s.id === pres.step);
  const dateCond = presStep && !presStep.linkFrom && rowsRead === 0
    ? (presStep.where || []).find(c => presSchema?.get(String(c.field || '').toUpperCase())?.type === 'DATS' && /BETWEEN|GE|GT|LE|LT|>|<|EQ|=/.test(String(c.op || '').toUpperCase()))
    : undefined;
  if (dateCond && presSchema) {
    try {
      const df = String(dateCond.field).toUpperCase();
      const others = (presStep!.where || []).filter(c => c !== dateCond && String(c.field || '').toUpperCase() !== 'MANDT');
      const where = buildWhere(others, presSchema);
      const years = new Map<string, number>();
      for (let skip = 0; skip < 400000; skip += 20000) {
        const page = (read(presStep!.table.toUpperCase(), [df], where ? toOptionLines(where) : [], 20000, skip, 20000).rows || []) as Row[];
        for (const r of page) { const y = String(r[df] || '').slice(0, 4); if (/^(19|20)\d\d$/.test(y)) years.set(y, (years.get(y) || 0) + 1); }
        if (page.length < 20000) break;
      }
      const ys = [...years.keys()].sort();
      if (ys.length) dataPeriods = `${presStep!.table.toUpperCase()} has data for ${ys[0]}\u2013${ys[ys.length - 1]} (most rows: ${[...years.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([y, n]) => `${y}: ${n}`).join(', ')}).`;
    } catch { /* hint is optional */ }
  }
  const evidence = JSON.stringify({
    reads: executed, truncated, dataPeriods: dataPeriods || undefined,
    aggregation: pres.groupBy?.length ? `Grouped/summed in the app over ALL ${rowsRead} rows read (complete unless listed under truncated); ${rows.length} groups, the first ${Math.min(shown.length, 80)} are shown here.` : undefined,
    rowCount: rows.length, rows: shown.slice(0, 80)
  }).slice(0, 30_000);
  let answer = '';
  try {
    answer = (await llm(
      'You are a senior SAP ECC consultant. Answer the question ONLY from the live ECC rows provided (read with RFC_READ_TABLE just now). Quote document numbers, amounts and dates exactly. Mention if results were truncated. Amounts in different currencies are NOT comparable: never rank or add them across currencies; when several currencies appear, rank within each currency (start with the currency that has the most rows) and say that no currency conversion was applied. Quantity totals over different materials can mix units of measure; say so when the rows carry no unit field. Code meanings: use ONLY the *_TEXT columns (the texts maintained in SAP); if a code has no text, show the code alone and never add a meaning for it. Amounts summed from tables with a debit/credit indicator (SHKZG) are signed: debit (S) positive, credit (H) negative; on vendor accounts a negative balance is an amount owed to the vendor. Only call results truncated when the "truncated" list is not empty. If the rows do not answer the question, say so and say which data is missing; when "dataPeriods" is given, say which periods do have data and suggest asking for one of them. Never invent values. Use short headings and bullet points; do not mention JSON.',
      `Question: ${question}\n\nLive ECC data:\n${evidence}`)).trim();
  } catch { /* the table below is still shown */ }
  const note = `Live SAP ECC data read just now with RFC_READ_TABLE (client ${activeEccSystem()?.client || ''}). Reads: ${executed.join('; ')}.${truncated.length ? ` Limits: ${truncated.join('; ')}.` : ''}${dataPeriods ? ` ${dataPeriods}` : ''} Grouping and totals are calculated from these rows.`;
  return {
    text: answer || `Live ECC read returned ${rows.length} row(s).`,
    toolResults: [{
      type: 'mm_live_report', toolName: 'eccLiveData', agentName: agent,
      data: {
        reportTitle: plan.title || 'SAP ECC Live Data',
        summaryStats: [{ label: 'Rows', value: String(rows.length) }, { label: 'Tables read', value: [...new Set(executed.map(e => e.split(':')[0]))].join(', ') }, ...totals],
        columns: columns.map(c => ({ key: c, label: c === 'COUNT' ? 'Count' : c.endsWith('_TEXT') ? `${fieldText(c.slice(0, -5)).replace(/ \(.*\)$/, '')} text` : fieldText(c) })),
        rows: shown,
        note
      }
    }]
  };
}

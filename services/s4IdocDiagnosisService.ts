// Server-only S/4HANA IDoc diagnosis from live tables (read-only ADT SQL): control record EDIDC, status records EDIDS
// (+ TEDS2 status texts), message texts T100 with the real parameters, SAP message long text DOKTL (diagnosis/procedure),
// segment structure EDID4, partner profile EDP21/EDP13, logical systems TBDLS/TBDLST/T000 and the business object the
// error message refers to. Nothing is assumed or filled in; a failed read is reported with SAP's own error text.
import { executeReadOnlySelect } from './hanaDbIntelligenceService';
import { activeSapSystem } from './platform/sapSystems';

type Row = Record<string, string>;
type Llm = (systemInstruction: string, prompt: string) => Promise<string>;
type Update = (agent: string, action: string) => void;
type Read = { SOURCE: string; RESULT: string };

const AGENT = 'SAP S/4HANA IDoc Diagnosis Agent';
const WRITE_INTENT = /\b(reprocess|re-process|repost|re-post|update|change|set (the )?status|edit|modify|correct the data|bd87|we19|delete|move to|transition)\b/i;
const ASK = /\b(details?|error|errors|fix|resolve|solution|why|fail(ed|ure|ing)?|status|explain|analy[sz]e|analysis|root[- ]cause|diagnos\w*|what happened|issue|problem|wrong|tell me)\b/i;

/** Single-IDoc diagnosis questions ("details of IDoc 21004, what is the error, how to fix it"); write requests are left to the existing flows. */
export function s4IdocNumberFromQuery(query: string): string | null {
  if (!/\bidocs?\b/i.test(query) || !ASK.test(query) || WRITE_INTENT.test(query)) return null;
  const nums = [...new Set((query.match(/\b\d{4,16}\b/g) || []).filter(n => !/^(19|20)\d{2}$/.test(n)))];
  return nums.length === 1 ? nums[0].padStart(16, '0') : null;
}

const q = (v: string) => `'${String(v).replace(/'/g, "''")}'`;
const fd = (d: string) => /^\d{8}$/.test(d || '') && d !== '00000000' ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : '';
const ft = (t: string) => /^\d{6}$/.test(t || '') ? `${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}` : '';
const unpad = (s: string) => String(s || '').replace(/^0+(?=\d)/, '');

async function sel(reads: Read[], source: string, sql: string, max = 500): Promise<Row[] | null> {
  const r: any = await executeReadOnlySelect(sql, max);
  if ('error' in r) { reads.push({ SOURCE: source, RESULT: `ERROR \u2014 ${String(r.error).slice(0, 240)}` }); return null; }
  reads.push({ SOURCE: source, RESULT: `OK \u2014 ${r.totalRows} row(s)` });
  return (r.rows as any[]).map(x => Object.fromEntries(Object.entries(x).map(([k, v]) => [k.toUpperCase(), String(v ?? '').trim()])));
}

/** T100 text with the status record's own parameters (&1..&4 positional, plain & sequential). */
function fillMessage(text: string, p: string[]): string {
  let i = 0;
  return text.replace(/&(\d)|&/g, (_m, n) => (n ? p[Number(n) - 1] : p[i++]) ?? '').replace(/\s+/g, ' ').trim();
}

/** DOKTL long text lines -> sections (Diagnosis / System response / Procedure ...) with &V1&..&V4& filled in. */
function longText(lines: Row[], p: string[]): { SECTION: string; TEXT: string }[] {
  const heads: Record<string, string> = { CAUSE: 'Diagnosis', SYSTEM_RESPONSE: 'System response', WHAT_TO_DO: 'Procedure', SYS_ADMIN: 'Procedure for system administrator', DEFINITION: 'Definition', EXAMPLE: 'Example' };
  const out: { SECTION: string; TEXT: string }[] = [];
  let cur = { SECTION: 'Text', TEXT: '' };
  const latest = lines.reduce((m, l) => (l.DOKVERSION > m ? l.DOKVERSION : m), '');
  for (const l of lines.filter(x => x.DOKVERSION === latest).sort((a, b) => a.LINE.localeCompare(b.LINE))) {
    const t = l.DOKTEXT.replace(/&V(\d)&/gi, (_m, n) => p[Number(n) - 1] ?? '').replace(/<[^>]+>/g, '');
    const h = t.match(/^&([A-Z_]+)&$/);
    if (l.DOKFORMAT === 'U1' && h) { if (cur.TEXT) out.push(cur); cur = { SECTION: heads[h[1]] || h[1], TEXT: '' }; continue; }
    if (l.DOKFORMAT === 'U1') { if (cur.TEXT) out.push(cur); cur = { SECTION: t.trim(), TEXT: '' }; continue; }
    cur.TEXT = `${cur.TEXT}${cur.TEXT && /^(AS|B1|N1|\*)$/.test(l.DOKFORMAT) ? '\n' : ' '}${t.trim()}`.trim();
  }
  if (cur.TEXT) out.push(cur);
  return out;
}

// Business object a message type posts (table, key field, key length) - used only to look the referenced number up live.
const OBJECT_OF: Record<string, { table: string; key: string; len: number; fields: string; label: string }> = {
  INTERNAL_ORDER: { table: 'AUFK', key: 'AUFNR', len: 12, fields: 'AUFNR, AUART, AUTYP, BUKRS, KOKRS, ERDAT, ERNAM, LOGSYSTEM', label: 'Internal order' },
  MATMAS: { table: 'MARA', key: 'MATNR', len: 18, fields: 'MATNR, MTART, ERSDA, ERNAM, LVORM', label: 'Material' },
  DEBMAS: { table: 'KNA1', key: 'KUNNR', len: 10, fields: 'KUNNR, NAME1, LAND1, ERDAT, ERNAM, LOEVM', label: 'Customer' },
  CREMAS: { table: 'LFA1', key: 'LIFNR', len: 10, fields: 'LIFNR, NAME1, LAND1, ERDAT, ERNAM, LOEVM', label: 'Supplier' },
  ORDERS: { table: 'VBAK', key: 'VBELN', len: 10, fields: 'VBELN, AUART, ERDAT, ERNAM, KUNNR, VKORG', label: 'Sales document' }
};

export async function buildS4IdocDiagnosis(docnum: string, query: string, llm: Llm, onAgentUpdate?: Update, notFoundIsNull = false): Promise<{ text: string; toolResults: any[] } | null> {
  const upd: Update = (a, m) => onAgentUpdate?.(a, m);
  const sys = activeSapSystem();
  const sysLabel = `SAP S/4HANA ${sys.id || ''}${sys.client ? ` (client ${sys.client})` : ''}`.replace(/\s+/g, ' ').trim();
  const reads: Read[] = [];
  upd(AGENT, `Reading IDoc ${docnum} control record (EDIDC)...`);
  const ctl = await sel(reads, 'EDIDC (control record)', `SELECT DOCNUM, STATUS, DIRECT, IDOCTP, CIMTYP, MESTYP, MESCOD, MESFCT, SNDPOR, SNDPRT, SNDPRN, RCVPOR, RCVPRT, RCVPRN, CREDAT, CRETIM, UPDDAT, UPDTIM, SERIAL FROM EDIDC WHERE DOCNUM = ${q(docnum)}`, 5);
  if (!ctl) throw new Error(`[LIVE SAP REQUIRED] ${reads[0].RESULT.replace(/^ERROR \u2014 /, '')}`);
  if (!ctl.length) {
    if (notFoundIsNull) return null;
    const msg = `IDoc ${docnum} does not exist in ${sysLabel}: the live control record table EDIDC has no entry with this number.`;
    return { text: msg, toolResults: [{ type: 'mm_live_report', toolName: 's4IdocDiagnosis', agentName: AGENT, data: { reportTitle: `IDoc ${docnum} \u2014 not found`, summaryStats: [], columns: [{ key: 'SOURCE', label: 'Source' }, { key: 'RESULT', label: 'Result' }], rows: reads, note: `Live ${sysLabel}, read-only.`, answer: msg } }] };
  }
  const c = ctl[0];
  upd(AGENT, 'Reading status records (EDIDS), status texts (TEDS2), message texts (T100) and SAP long texts (DOKTL)...');
  const st = (await sel(reads, 'EDIDS (status records)', `SELECT COUNTR, CREDAT, CRETIM, STATUS, UNAME, REPID, ROUTID, STATYP, STAMID, STAMNO, STAPA1, STAPA2, STAPA3, STAPA4, STATXT, SEGNUM, SEGFLD FROM EDIDS WHERE DOCNUM = ${q(docnum)}`)) || [];
  st.sort((a, b) => a.COUNTR.localeCompare(b.COUNTR));
  const codes = [...new Set([c.STATUS, ...st.map(s => s.STATUS)].filter(Boolean))];
  const teds = new Map(((await sel(reads, 'TEDS2 (status texts)', `SELECT STATUS, DESCRP FROM TEDS2 WHERE LANGUA = 'E' AND STATUS IN (${codes.map(q).join(', ')})`)) || []).map(r => [r.STATUS, r.DESCRP]));
  const msgKeys = [...new Set(st.filter(s => s.STAMID).map(s => `${s.STAMID}|${s.STAMNO}`))];
  const t100 = new Map<string, string>(); const docs = new Map<string, Row[]>();
  for (const k of msgKeys) {
    const [id, no] = k.split('|');
    const t = await sel(reads, `T100 (message ${id} ${no})`, `SELECT TEXT FROM T100 WHERE SPRSL = 'E' AND ARBGB = ${q(id)} AND MSGNR = ${q(no)}`, 5);
    if (t?.[0]) t100.set(k, t[0].TEXT);
    const d = await sel(reads, `DOKTL (long text of message ${id} ${no})`, `SELECT OBJECT, DOKVERSION, LINE, DOKFORMAT, DOKTEXT FROM DOKTL WHERE ID = 'NA' AND LANGU = 'E' AND OBJECT LIKE ${q(`${id}%${no}`)}`, 400);
    if (d) docs.set(k, d.filter(x => x.OBJECT.replace(/\s+/g, '') === `${id}${no}`));
  }
  const params = (s: Row) => [s.STAPA1, s.STAPA2, s.STAPA3, s.STAPA4];
  const statusRows = st.map(s => ({
    SEQ: unpad(s.COUNTR), STATUS: `${s.STATUS} \u2014 ${teds.get(s.STATUS) || ''}`.replace(/ \u2014 $/, ''), DATE: `${fd(s.CREDAT)} ${ft(s.CRETIM)}`.trim(), USER: s.UNAME,
    TYPE: s.STATYP === 'E' ? 'Error' : s.STATYP === 'W' ? 'Warning' : s.STATYP === 'S' ? 'Success' : s.STATYP === 'I' ? 'Information' : s.STATYP === 'A' ? 'Abort' : s.STATYP,
    MESSAGE: s.STAMID ? fillMessage(t100.get(`${s.STAMID}|${s.STAMNO}`) || s.STATXT, params(s)) : fillMessage(s.STATXT, params(s)),
    MESSAGE_ID: s.STAMID ? `${s.STAMID} ${s.STAMNO}` : '', PROGRAM: s.REPID, SEGMENT: s.SEGNUM !== '000000' ? `${unpad(s.SEGNUM)}${s.SEGFLD ? ` / ${s.SEGFLD}` : ''}` : ''
  }));
  const errors = st.filter(s => s.STATYP === 'E' || s.STATYP === 'A' || ['51', '56', '60', '61', '63', '65', '02', '04', '05', '20', '26', '29'].includes(s.STATUS));
  const latestErr = errors[errors.length - 1];
  const errKey = latestErr?.STAMID ? `${latestErr.STAMID}|${latestErr.STAMNO}` : '';
  const lt = errKey ? longText(docs.get(errKey) || [], params(latestErr)) : [];

  upd(AGENT, 'Reading segments (EDID4), partner profile (EDP21/EDP13) and logical systems (TBDLS/TBDLST/T000)...');
  const segs = (await sel(reads, 'EDID4 (data record segments)', `SELECT SEGNUM, SEGNAM, PSGNUM, HLEVEL FROM EDID4 WHERE DOCNUM = ${q(docnum)}`)) || [];
  segs.sort((a, b) => a.SEGNUM.localeCompare(b.SEGNUM));
  reads.push({ SOURCE: 'EDID4-SDATA (segment field values)', RESULT: 'Not readable through ADT SQL (SAP: "Only the prefixed length field can be used to read from the LRAW field or LCHR field SDATA") \u2014 view the values in WE02/WE19' });
  const inbound = c.DIRECT === '2';
  const pp = inbound
    ? await sel(reads, 'EDP21 (inbound partner profile)', `SELECT SNDPRN, SNDPRT, SNDPFC, MESTYP, MESCOD, MESFCT, EVCODE, INMOD, USRKEY FROM EDP21 WHERE SNDPRN = ${q(c.SNDPRN)} AND SNDPRT = ${q(c.SNDPRT)} AND MESTYP = ${q(c.MESTYP)}`)
    : await sel(reads, 'EDP13 (outbound partner profile)', `SELECT RCVPRN, RCVPRT, RCVPFC, MESTYP, MESCOD, MESFCT, RCVPOR, IDOCTYP, OUTMOD, PCKSIZ FROM EDP13 WHERE RCVPRN = ${q(c.RCVPRN)} AND RCVPRT = ${q(c.RCVPRT)} AND MESTYP = ${q(c.MESTYP)}`);
  const lsNames = [...new Set([c.SNDPRN, c.RCVPRN].filter(Boolean))];
  const lsDef = new Set(((await sel(reads, 'TBDLS (logical systems)', `SELECT LOGSYS FROM TBDLS WHERE LOGSYS IN (${lsNames.map(q).join(', ')})`)) || []).map(r => r.LOGSYS));
  const lsTxt = new Map(((await sel(reads, 'TBDLST (logical system texts)', `SELECT LOGSYS, STEXT FROM TBDLST WHERE LANGU = 'E' AND LOGSYS IN (${lsNames.map(q).join(', ')})`)) || []).map(r => [r.LOGSYS, r.STEXT]));
  const clients = (await sel(reads, 'T000 (client \u2192 logical system)', `SELECT MANDT, LOGSYS FROM T000 WHERE LOGSYS IN (${lsNames.map(q).join(', ')})`)) || [];
  // ADT SQL does not allow a MANDT condition, so the client list is read and filtered here.
  const ownLs = ((await sel(reads, 'T000 (clients and their logical systems)', 'SELECT MANDT, LOGSYS FROM T000', 1000)) || []).find(r => r.MANDT === sys.client)?.LOGSYS || '';
  const lsRows = lsNames.map(ls => ({ ROLE: [ls === c.SNDPRN ? 'Sender' : '', ls === c.RCVPRN ? 'Receiver' : ''].filter(Boolean).join(' / '), LOGICAL_SYSTEM: ls, DESCRIPTION: lsTxt.get(ls) || '', DEFINED_IN_TBDLS: lsDef.has(ls) ? 'Yes' : 'No', ASSIGNED_TO_CLIENT: clients.filter(x => x.LOGSYS === ls).map(x => x.MANDT).join(', ') || 'none' }));

  const obj = OBJECT_OF[c.MESTYP];
  const objNums = obj && latestErr ? [...new Set(params(latestErr).filter(v => /^\d{1,18}$/.test(v)))] : [];
  let objRows: Row[] = [];
  if (obj && objNums.length) {
    upd(AGENT, `Looking up the ${obj.label.toLowerCase()} named in the error message (${obj.table})...`);
    objRows = (await sel(reads, `${obj.table} (${obj.label.toLowerCase()} named in the error)`, `SELECT ${obj.fields} FROM ${obj.table} WHERE ${obj.key} IN (${objNums.map(n => q(n.padStart(obj.len, '0'))).join(', ')})`, 20)) || [];
  }

  const header = [
    ['IDoc number', c.DOCNUM], ['Current status', `${c.STATUS} \u2014 ${teds.get(c.STATUS) || ''}`], ['Direction', inbound ? 'Inbound (2)' : c.DIRECT === '1' ? 'Outbound (1)' : c.DIRECT],
    ['Message type', c.MESTYP], ['Basic type / extension', `${c.IDOCTP}${c.CIMTYP ? ` / ${c.CIMTYP}` : ''}`], ['Sender', `${c.SNDPRT} ${c.SNDPRN} (port ${c.SNDPOR})`], ['Receiver', `${c.RCVPRT} ${c.RCVPRN} (port ${c.RCVPOR})`],
    ['Created', `${fd(c.CREDAT)} ${ft(c.CRETIM)}`], ['Last changed', `${fd(c.UPDDAT)} ${ft(c.UPDTIM)}`], ['Data records', String(segs.length)], ['Logical system of this client', ownLs || '(none assigned in T000)']
  ].map(([FIELD, VALUE]) => ({ FIELD, VALUE }));
  const ppRows = (pp || []).map(r => Object.fromEntries(Object.entries(r)));
  const errorMsg = latestErr ? statusRows.find(s => s.SEQ === unpad(latestErr.COUNTR))?.MESSAGE || '' : '';

  const facts = {
    system: sysLabel, idoc: Object.fromEntries(header.map(h => [h.FIELD, h.VALUE])), status_history: statusRows,
    error: latestErr ? { status: latestErr.STATUS, message_id: `${latestErr.STAMID} ${latestErr.STAMNO}`, message: errorMsg, parameters: params(latestErr).filter(Boolean), program: latestErr.REPID } : null,
    sap_long_text: lt, segments: segs.map(s => `${unpad(s.SEGNUM)} ${s.SEGNAM} (level ${unpad(s.HLEVEL)})`),
    partner_profile: ppRows, logical_systems: lsRows, client_logical_system: ownLs, referenced_object: obj ? { type: obj.label, table: obj.table, records: objRows } : null,
    not_readable: 'Segment field values (EDID4-SDATA) cannot be read through ADT SQL; the exact value of a field (e.g. LOGSYSTEM in the master data segment) must be checked in WE02/WE19.'
  };
  upd(AGENT, 'Writing the diagnosis from the live evidence...');
  let text = '';
  try {
    text = (await llm(
      `You are a senior SAP S/4HANA integration (ALE/IDoc) consultant answering for ${sysLabel}. Use ONLY the live facts provided (read just now, read-only). Never invent IDoc numbers, statuses, messages, field values, partners or causes. Quote the error message and message ID exactly. Structure: "### IDoc ${unpad(docnum)} at a glance" (status, direction, message type, partners, dates), "### Status history" (short list), "### Error" (exact message, message ID, what SAP's long text says: Diagnosis / System response / Procedure, quoted from sap_long_text), "### Live evidence" (partner profile, logical systems, referenced object - point out any mismatch or missing entry you can see in the facts), "### How to fix (recommended steps)" - numbered, concrete, grounded in the evidence and SAP's procedure, with transactions (WE02/WE19/BD87/WE20/BD54/SCC4/SALE/BD64/KO03 as relevant); label this section as recommendations. Mention that segment field values cannot be read here and must be checked in WE02/WE19. Do not mention JSON.`,
      `Question: ${query}\n\nLive facts:\n${JSON.stringify(facts).slice(0, 24000)}`)).trim();
  } catch { /* the tables still carry the live data */ }
  if (!text) text = `IDoc ${c.DOCNUM}: status ${c.STATUS} (${teds.get(c.STATUS) || ''}), ${c.MESTYP} ${inbound ? 'inbound' : 'outbound'}.${errorMsg ? ` Error: ${errorMsg} (${latestErr.STAMID} ${latestErr.STAMNO}).` : ''}${lt.length ? ' ' + lt.map(s => `${s.SECTION}: ${s.TEXT}`).join(' ') : ''}`;

  const stamp = `${sysLabel}, read ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const section = (reportTitle: string, columns: [string, string][], rows: any[], note: string, summaryStats: { label: string; value: string }[] = []) =>
    ({ type: 'mm_live_report', toolName: 's4IdocDiagnosis', agentName: AGENT, data: { reportTitle, summaryStats, columns: columns.map(([key, label]) => ({ key, label })), rows, note: `${note} (${stamp})`, downloadable: true } });
  const toolResults: any[] = [
    section(`IDoc ${c.DOCNUM} \u2014 control record`, [['FIELD', 'Field'], ['VALUE', 'Value']], header, 'Live EDIDC with TEDS2 status text.', [{ label: 'Status', value: `${c.STATUS} ${teds.get(c.STATUS) || ''}`.trim() }, { label: 'Message type', value: c.MESTYP }, { label: 'Errors', value: String(errors.length) }]),
    section('Status records (oldest first)', [['SEQ', '#'], ['STATUS', 'Status'], ['DATE', 'Date/time'], ['TYPE', 'Type'], ['MESSAGE', 'Message'], ['MESSAGE_ID', 'Message ID'], ['PROGRAM', 'Program'], ['USER', 'User'], ['SEGMENT', 'Segment / field']], statusRows, 'Live EDIDS; message texts from T100 with the status record parameters.')
  ];
  if (lt.length) toolResults.push(section(`SAP long text of message ${latestErr.STAMID} ${latestErr.STAMNO}`, [['SECTION', 'Section'], ['TEXT', 'Text']], lt, 'Live DOKTL (message documentation, same text as the Performance Assistant in SAP GUI).'));
  toolResults.push(section('Partner profile and logical systems', [['ROLE', 'Role'], ['LOGICAL_SYSTEM', 'Logical system'], ['DESCRIPTION', 'Description'], ['DEFINED_IN_TBDLS', 'Defined (BD54)'], ['ASSIGNED_TO_CLIENT', 'Assigned to client (SCC4)']], lsRows, `Live TBDLS/TBDLST/T000. ${pp ? `${inbound ? 'Inbound' : 'Outbound'} partner profile (${inbound ? 'EDP21' : 'EDP13'}): ${ppRows.length ? ppRows.map(r => Object.entries(r).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(', ')).join(' | ') : 'no entry for this partner and message type'}` : ''}`));
  if (obj && objNums.length) toolResults.push(section(`${obj.label} named in the error message`, Object.keys(objRows[0] || { [obj.key]: '' }).map(k => [k, k] as [string, string]), objRows.length ? objRows : [{ [obj.key]: `${objNums.join(', ')} \u2014 not found in ${obj.table}` }], `Live ${obj.table}.`));
  toolResults.push(section('Data record segments', [['SEGNUM', 'Segment #'], ['SEGNAM', 'Segment'], ['HLEVEL', 'Level'], ['PSGNUM', 'Parent']], segs.map(s => ({ ...s, SEGNUM: unpad(s.SEGNUM), HLEVEL: unpad(s.HLEVEL), PSGNUM: unpad(s.PSGNUM) })), 'Live EDID4 (segment names; field values are only visible in WE02/WE19).'));
  toolResults.push(section('S/4HANA sources read (read-only)', [['SOURCE', 'Source'], ['RESULT', 'Result']], reads, 'Each read executed just now; an ERROR row quotes SAP\u2019s own error text.'));
  toolResults[0].data.answer = text;
  return { text, toolResults };
}

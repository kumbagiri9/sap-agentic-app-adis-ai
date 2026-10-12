// Server-only ECC connector layer for RFC_READ_TABLE. Chooses the transport (SAP GUI RFC on Windows,
// or the HTTP SOAP-RFC endpoint /sap/bc/soap/rfc that works on any OS) and guards against repeated
// failed logons, which SAP counts towards locking the technical user.
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import type { LiveSapTableRead, LiveSapTableReader, TableColumnMetadata } from './eccTableGateway';
import { nativeEccRfcTableReader } from './eccNativeRfcReader';
import { activeEccSystem, type SapSystem } from './platform/sapSystems';

type ReadRequest = Parameters<LiveSapTableReader>[0];

/** ECC system of the current request (connected-systems registry); throws when none is configured. */
export function eccSystem(): SapSystem {
  const s = activeEccSystem();
  if (!s?.url) throw new Error('[LIVE SAP REQUIRED] No SAP ECC system is configured. Add one in the SAP systems settings (or SAP_ECC_URL, SAP_ECC_CLIENT, SAP_ECC_USER, SAP_ECC_PASSWORD).');
  return s;
}
export const eccHostName = (s: SapSystem | undefined = activeEccSystem()) => s?.url ? s.url.replace(/^https?:\/\//i, '').replace(/:\d+$/, '') : '';

export const eccConnector = (): 'soap' | 'rfc-sdk' => (activeEccSystem()?.connector || (process.env.SAP_ECC_CONNECTOR || '').toLowerCase()) === 'soap' ? 'soap' : 'rfc-sdk';

const BLOCK_MS = Number(process.env.SAP_ECC_LOGON_BLOCK_MINUTES || 10) * 60_000;
const LOGON_FAILURE = /logon failed|connection status 8|too many failed|name or password|not in validity|logon error|user is locked|password logon no longer possible|RFC_LOGON_FAILURE|HTTP 401/i;
const breaker = new Map<string, { until: number; reason: string }>();

const credentialKey = () => {
  const s = activeEccSystem();
  const pwd = crypto.createHash('sha256').update(s?.password || '').digest('hex').slice(0, 12);
  return `${eccConnector()}|${s?.id || ''}|${s?.url || ''}|${s?.user || ''}|${s?.client || ''}|${pwd}`;
};

/** Current logon-protection state for the configured ECC credentials. */
export function eccLogonState(): { blocked: boolean; reason?: string; until?: string } {
  const b = breaker.get(credentialKey());
  if (!b || Date.now() > b.until) return { blocked: false };
  return { blocked: true, reason: b.reason, until: new Date(b.until).toISOString() };
}

const explain = (message: string) => /connection status 8/i.test(message)
  ? `${message} (SAP refused the RFC logon: wrong or initial password, locked user, expired validity, or missing S_RFC authorization; the SOAP connector reports SAP's exact reason)`
  : message;

// ---------- SOAP-RFC transport (HTTP, any OS) ----------
// Synchronous like the native reader (the gateway API is synchronous); the HTTP call runs in a short-lived child process.
const SOAP_CHILD = `
let input = ''; process.stdin.on('data', d => input += d); process.stdin.on('end', async () => {
  const req = JSON.parse(input);
  try {
    const r = await fetch(req.url, { method: 'POST', headers: req.headers, body: req.body, signal: AbortSignal.timeout(req.timeoutMs) });
    process.stdout.write(JSON.stringify({ status: r.status, body: await r.text() }));
  } catch (e) { process.stdout.write(JSON.stringify({ error: (e && e.cause && e.cause.code) || (e && e.message) || String(e) })); }
});`;

const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const xmlDecode = (s: string) => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const items = (xml: string, table: string) => (xml.match(new RegExp(`<${table}>([\\s\\S]*?)</${table}>`)) || [, ''])[1].match(/<item>[\s\S]*?<\/item>/g) || [];
const tag = (item: string, name: string) => { const m = item.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>|<${name}/>`)); return m ? xmlDecode(m[1] || '') : ''; };

function soapCall(functionName: string, bodyXml: string, timeoutMs = 60_000): string {
  const sys = eccSystem();
  const base = sys.url.replace(/\/+$/, '');
  const client = sys.client || '';
  const envelope = `<?xml version="1.0" encoding="utf-8"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body><rfc:${functionName} xmlns:rfc="urn:sap-com:document:sap:rfc:functions">${bodyXml}</rfc:${functionName}></SOAP-ENV:Body></SOAP-ENV:Envelope>`;
  const payload = {
    url: `${base}/sap/bc/soap/rfc?sap-client=${encodeURIComponent(client)}&sap-language=${encodeURIComponent(sys.language || 'EN')}`,
    headers: { Authorization: 'Basic ' + Buffer.from(`${sys.user || ''}:${sys.password || ''}`).toString('base64'), 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `urn:sap-com:document:sap:rfc:functions:${functionName}` },
    body: envelope,
    timeoutMs
  };
  const run = spawnSync(process.execPath, ['-e', SOAP_CHILD], { input: JSON.stringify(payload), encoding: 'utf8', timeout: timeoutMs + 10_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (run.error) throw new Error(`[LIVE SAP REQUIRED] SOAP-RFC call could not start: ${run.error.message}`);
  let res: { status?: number; body?: string; error?: string };
  try { res = JSON.parse(run.stdout); } catch { throw new Error(`[LIVE SAP REQUIRED] SOAP-RFC call failed: ${(run.stderr || '').slice(-300)}`); }
  if (res.error) throw new Error(`[LIVE SAP REQUIRED] ECC SOAP-RFC endpoint not reachable: ${res.error}`);
  const body = res.body || '';
  if (res.status === 401) throw new Error('[LIVE SAP REQUIRED] ECC logon failed (HTTP 401): SAP rejected the user/password for this client.');
  if (res.status !== 200) {
    const decoded = xmlDecode(xmlDecode(body));
    const fault = (decoded.match(/<faultstring>([^<]*)/) || [])[1];
    const detail = (decoded.match(/<detail>([\s\S]*?)<\/detail>/) || [])[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    throw new Error(`[LIVE SAP REQUIRED] ECC ${functionName} failed (HTTP ${res.status})${fault ? `: ${fault}` : ''}${detail ? ` - ${detail}` : ''}`);
  }
  // Some ECC releases return the whole envelope entity-encoded (&lt;SOAP-ENV:...); decode that outer layer once.
  return /^\s*&lt;/.test(body) ? xmlDecode(body) : body;
}

export const soapEccRfcTableReader: LiveSapTableReader = request => {
  const startedAt = Date.now();
  const fields = request.fields.map(f => `<item><FIELDNAME>${xmlEscape(f)}</FIELDNAME></item>`).join('');
  const options = request.options.map(o => `<item><TEXT>${xmlEscape(o)}</TEXT></item>`).join('');
  // No delimiter: rows come back fixed-width and are cut by the OFFSET/LENGTH that SAP returns.
  const xml = soapCall('RFC_READ_TABLE', `<QUERY_TABLE>${xmlEscape(request.table)}</QUERY_TABLE><ROWCOUNT>${request.rowCount}</ROWCOUNT><ROWSKIPS>${request.rowSkip}</ROWSKIPS><FIELDS>${fields}</FIELDS><OPTIONS>${options}</OPTIONS><DATA></DATA>`);
  const meta: TableColumnMetadata[] = items(xml, 'FIELDS').map(it => ({
    fieldName: tag(it, 'FIELDNAME').trim(), offset: Number(tag(it, 'OFFSET')) || 0, length: Number(tag(it, 'LENGTH')) || 0,
    type: tag(it, 'TYPE').trim(), dataType: tag(it, 'TYPE').trim(), fieldText: tag(it, 'FIELDTEXT').trim() || tag(it, 'FIELDNAME').trim()
  }));
  const rows = items(xml, 'DATA').map(it => {
    const wa = tag(it, 'WA');
    return Object.fromEntries(meta.map(f => [f.fieldName, wa.substr(f.offset, f.length).trim()]));
  });
  return { rows, fields: meta, executionLatencyMs: Date.now() - startedAt, eccHost: eccHostName() } satisfies LiveSapTableRead;
};

/** Large read-only RFC_READ_TABLE reads in one call; unindexed selections (e.g. TBTCO by planned date) can need well over 60 s on a cold DB cache. */
export function eccReadTableBulk(table: string, fields: string[], options: string[], rowCount: number, timeoutMs = 240_000): Record<string, string>[] {
  if (eccConnector() !== 'soap') return eccLiveTableReader({ table, fields, options, rowCount, rowSkip: 0, client: activeEccSystem()?.client || '' } as ReadRequest).rows as Record<string, string>[];
  const state = eccLogonState();
  if (state.blocked) throw new Error(`[LIVE SAP REQUIRED] ECC logon is paused after a failed logon (${state.reason}).`);
  const xml = soapCall('RFC_READ_TABLE', `<QUERY_TABLE>${xmlEscape(table)}</QUERY_TABLE><DELIMITER>|</DELIMITER><ROWCOUNT>${rowCount}</ROWCOUNT><ROWSKIPS>0</ROWSKIPS><FIELDS>${fields.map(f => `<item><FIELDNAME>${xmlEscape(f)}</FIELDNAME></item>`).join('')}</FIELDS><OPTIONS>${options.map(o => `<item><TEXT>${xmlEscape(o)}</TEXT></item>`).join('')}</OPTIONS><DATA></DATA>`, timeoutMs);
  const meta = items(xml, 'FIELDS').map(it => ({ name: tag(it, 'FIELDNAME').trim(), offset: Number(tag(it, 'OFFSET')) || 0, length: Number(tag(it, 'LENGTH')) || 0 }));
  return items(xml, 'DATA').map(it => { const wa = tag(it, 'WA'); return Object.fromEntries(meta.map(f => [f.name, wa.substr(f.offset, f.length).trim()])); });
}

/** Live ABAP source of a program/include via RPY_PROGRAM_READ (ECC has no ADT); null when the object has no source. */
export function eccReadAbapSource(program: string): { source: string; info: Record<string, string> } | null {
  if (eccConnector() !== 'soap') throw new Error('[LIVE SAP REQUIRED] Reading ABAP source from ECC requires SAP_ECC_CONNECTOR=soap (RPY_PROGRAM_READ over /sap/bc/soap/rfc).');
  const state = eccLogonState();
  if (state.blocked) throw new Error(`[LIVE SAP REQUIRED] ECC logon is paused after a failed logon (${state.reason}).`);
  let xml: string;
  try {
    xml = soapCall('RPY_PROGRAM_READ', `<PROGRAM_NAME>${xmlEscape(program.toUpperCase())}</PROGRAM_NAME><WITH_LOWERCASE>X</WITH_LOWERCASE><ONLY_SOURCE>X</ONLY_SOURCE><INCLUDE_TAB></INCLUDE_TAB><SOURCE></SOURCE><SOURCE_EXTENDED></SOURCE_EXTENDED><TEXTELEMENTS></TEXTELEMENTS>`);
  } catch (e: any) {
    if (/NOT_FOUND|CANCELLED/i.test(String(e?.message))) return null;
    throw e;
  }
  const lines = items(xml, 'SOURCE_EXTENDED').map(it => tag(it, 'LINE'));
  if (!lines.length) return null;
  const infoXml = (xml.match(/<PROG_INF>([\s\S]*?)<\/PROG_INF>/) || [, ''])[1];
  const info = Object.fromEntries([...infoXml.matchAll(/<([A-Z_]+)>([^<]*)<\/\1>/g)].map(m => [m[1], xmlDecode(m[2]).trim()]));
  return { source: lines.join('\n'), info };
}

function soapReadOnlyCall(what: string, functionName: string, bodyXml: string): string {
  if (eccConnector() !== 'soap') throw new Error(`[LIVE SAP REQUIRED] Reading ${what} from ECC requires SAP_ECC_CONNECTOR=soap (${functionName} over /sap/bc/soap/rfc).`);
  const state = eccLogonState();
  if (state.blocked) throw new Error(`[LIVE SAP REQUIRED] ECC logon is paused after a failed logon (${state.reason}).`);
  return soapCall(functionName, bodyXml);
}

/** Application server instances of the ECC system (TH_SERVER_LIST, as in SM51). */
export function eccServerInstances(): string[] {
  const xml = soapReadOnlyCall('the application server list', 'TH_SERVER_LIST', '<LIST></LIST>');
  return items(xml, 'LIST').map(it => tag(it, 'NAME').trim()).filter(Boolean);
}

const SYSLOG_FIELDS = ['SLGTYPE', 'SLGDATTIM', 'SLGPROC', 'SLGLTRM', 'SLGUSER', 'SLGTC', 'SLGREPNA', 'SLGMAND', 'SLGMODE', 'SLGDATA', 'SLGTERMIDNEW'];
/** Raw SM21 system log entries of one instance between two RSLGTIME stamps (YYYYMMDDHHMMSS + 2 digits), via RSLG_READ_SLG. */
export function eccReadSystemLog(instance: string, from: string, to: string): Record<string, string>[] {
  const xml = soapReadOnlyCall('the system log (SM21)', 'RSLG_READ_SLG',
    `<IM_INSTANCENAME>${xmlEscape(instance)}</IM_INSTANCENAME><IM_FILTER_DATETIME_FROM>${xmlEscape(from)}</IM_FILTER_DATETIME_FROM><IM_FILTER_DATETIME_TO>${xmlEscape(to)}</IM_FILTER_DATETIME_TO><T_SYSLOG_ENTRIES></T_SYSLOG_ENTRIES>`);
  return items(xml, 'T_SYSLOG_ENTRIES').map(it => Object.fromEntries(SYSLOG_FIELDS.map(f => [f, tag(it, f)])));
}

// Monitoring functions that only read (SM50, SM12, ST03N, row counts, system date/time, kernel release); nothing else may be called.
const READ_ONLY_MONITOR_FUNCTIONS = new Set(['TH_WPINFO', 'ENQUEUE_READ', 'SWNC_COLLECTOR_GET_AGGREGATES', 'EM_GET_NUMBER_OF_ENTRIES', 'MSS_GET_SY_DATE_TIME', 'TH_SAPREL3']);
/** Read-only monitoring RFC over SOAP: scalar exports plus the rows of the named tables. */
export function eccReadOnlyMonitorCall(functionName: string, params: Record<string, string>, tables: string[] = [], tableInputs: Record<string, Record<string, string>[]> = {}): { scalars: Record<string, string>; tables: Record<string, Record<string, string>[]> } {
  if (!READ_ONLY_MONITOR_FUNCTIONS.has(functionName)) throw new Error(`[LIVE SAP REQUIRED] ${functionName} is not an allowed read-only monitoring function.`);
  const inputs = Object.entries(tableInputs).map(([t, rows]) => `<${t}>${rows.map(r => `<item>${Object.entries(r).map(([k, v]) => `<${k}>${xmlEscape(v)}</${k}>`).join('')}</item>`).join('')}</${t}>`).join('');
  const body = Object.entries(params).map(([k, v]) => `<${k}>${xmlEscape(v)}</${k}>`).join('') + inputs + tables.filter(t => !(t in params) && !(t in tableInputs)).map(t => `<${t}></${t}>`).join('');
  const xml = soapReadOnlyCall(functionName, functionName, body);
  const out: Record<string, Record<string, string>[]> = {};
  let rest = xml;
  for (const t of tables) {
    out[t] = items(xml, t).map(it => Object.fromEntries([...it.matchAll(/<([A-Z0-9_]+)>([^<]*)<\/\1>|<([A-Z0-9_]+)\/>/g)].map(m => [m[1] || m[3], xmlDecode(m[2] || '')])));
    rest = rest.replace(new RegExp(`<${t}>[\\s\\S]*?</${t}>`), '');
  }
  const resp = (rest.match(/\.Response[^>]*>([\s\S]*?)<\/rfc:/) || [, ''])[1];
  const scalars = Object.fromEntries([...resp.matchAll(/<([A-Z0-9_]+)>([^<]*)<\/\1>/g)].map(m => [m[1], xmlDecode(m[2])]));
  return { scalars, tables: out };
}

const fittingFieldsCache = new Map<string, string[]>();
// RFC_READ_TABLE rows are limited to 512 characters: the table's own DD03L fields, in table order, up to that width.
function fieldsFittingRowBuffer(table: string, client: string, transport: LiveSapTableReader): string[] {
  const t = table.toUpperCase();
  const cacheKey = `${activeEccSystem()?.id || ''}|${t}`;
  const cached = fittingFieldsCache.get(cacheKey);
  if (cached) return cached;
  const dd = transport({ table: 'DD03L', fields: ['FIELDNAME', 'DATATYPE', 'LENG', 'POSITION'], options: [`TABNAME = '${t.replace(/'/g, "''")}' AND AS4LOCAL = 'A'`], rowCount: 999, rowSkip: 0, client } as ReadRequest);
  const extra: Record<string, number> = { CURR: 4, QUAN: 4, DEC: 4, INT1: 3, INT2: 3, INT4: 3, FLTP: 10, PREC: 4 };
  const out: string[] = [];
  let width = 0;
  for (const r of [...dd.rows].sort((a: any, b: any) => Number(a.POSITION) - Number(b.POSITION)) as any[]) {
    const name = String(r.FIELDNAME || '').trim();
    if (!name || name.startsWith('.') || out.includes(name)) continue;
    // +1: RFC_READ_TABLE places one separator position after every field.
    const w = (Number(r.LENG) || 0) + 1 + (extra[String(r.DATATYPE).trim()] || 0);
    if (width + w > 500) break;
    width += w; out.push(name);
  }
  if (out.length) fittingFieldsCache.set(cacheKey, out);
  return out;
}

const verifiedCredentials = new Set<string>();
const CREDENTIAL_REASON = /name or password|too many failed|locked|validity|password logon no longer possible|initial password|password (has )?expired|RFC_NO_AUTHORITY|no rfc authori/i;

// The SAP GUI bridge reports every refused logon as a bare "status 8"; re-run once with an RFC trace to read SAP's reason.
function tracedRetry(request: ReadRequest, transport: LiveSapTableReader): { read?: LiveSapTableRead; reason: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc_rfc_trace_'));
  const saved = { RFC_TRACE: process.env.RFC_TRACE, RFC_TRACE_DIR: process.env.RFC_TRACE_DIR };
  process.env.RFC_TRACE = '1'; process.env.RFC_TRACE_DIR = dir;
  try {
    return { read: transport(request), reason: '' };
  } catch {
    let reason = '';
    for (const f of fs.readdirSync(dir)) {
      const m = fs.readFileSync(path.join(dir, f), 'latin1').match(/RfcABAPMessageException:.*?Message: ([^\r\n]+)/);
      if (m) { reason = m[1].trim(); break; }
    }
    return { reason };
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Reader installed into the table gateway: selected transport + logon protection. */
export const eccLiveTableReader: LiveSapTableReader = request => {
  const state = eccLogonState();
  if (state.blocked) {
    throw new Error(`[LIVE SAP REQUIRED] ECC logon is currently failing (${state.reason}). To avoid locking SAP user ${activeEccSystem()?.user || ''}, no new logon is attempted until ${state.until} or until the ECC credentials change.`);
  }
  eccSystem();
  const transport = eccConnector() === 'soap' ? soapEccRfcTableReader : nativeEccRfcTableReader;
  const key = credentialKey();
  const read = (req: ReadRequest) => {
    try {
      return transport(req);
    } catch (e: any) {
      const message = String(e?.message || e);
      // Credentials that already logged on in this process: a bare status 8 may be transient, so check SAP's reason once.
      if (!/connection status 8/i.test(message) || !verifiedCredentials.has(key)) throw e;
      const retry = tracedRetry(req, transport);
      if (retry.read) return retry.read;
      if (retry.reason && !CREDENTIAL_REASON.test(retry.reason)) throw new Error(`[LIVE SAP REQUIRED] ECC RFC logon was refused: ${retry.reason}`);
      throw new Error(retry.reason ? `${message}: ${retry.reason}` : message);
    }
  };
  try {
    let result: LiveSapTableRead;
    try {
      result = read(request as ReadRequest);
    } catch (e: any) {
      // "All fields" on a wide table: re-read the leading fields that fit the RFC_READ_TABLE row.
      if (request.fields.length || !/DATA_BUFFER_EXCEEDED|DATA_OFFSET_TOO_LARGE/.test(String(e?.message || e))) throw e;
      const fields = fieldsFittingRowBuffer(request.table, request.client, transport);
      if (!fields.length) throw e;
      result = read({ ...(request as ReadRequest), fields });
    }
    verifiedCredentials.add(key);
    return result;
  } catch (e: any) {
    const message = String(e?.message || e);
    if (LOGON_FAILURE.test(message)) {
      breaker.set(credentialKey(), { until: Date.now() + BLOCK_MS, reason: message.replace(/^\[LIVE SAP REQUIRED\]\s*/, '').slice(0, 300) });
    }
    throw new Error(explain(message));
  }
};

const systemInfoCache = new Map<string, { at: number; info: Record<string, string> }>();
/** Live ECC identity from the public RFC_SYSTEM_INFO endpoint (/sap/public/info); needs no logon. */
export async function eccLiveSystemInfo(): Promise<Record<string, string> | null> {
  const sys = activeEccSystem();
  if (!sys?.url) return null;
  const hit = systemInfoCache.get(sys.id);
  if (hit && Date.now() - hit.at < 600_000) return hit.info;
  const base = sys.url.replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/sap/public/info`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const xml = await res.text();
    const info: Record<string, string> = {};
    for (const m of xml.matchAll(/<(RFC[A-Z0-9_]+)>([^<]*)<\/\1>/g)) info[m[1]] = m[2].trim();
    if (!info.RFCSYSID) return null;
    systemInfoCache.set(sys.id, { at: Date.now(), info });
    return info;
  } catch {
    return null;
  }
}

let lastAdminTest = 0;
/** One controlled logon + T000 read for administrators; rate-limited so it cannot lock the user. */
export function testEccLogon(): { ok: boolean; message: string; connector: string; rows?: Record<string, unknown>[] } {
  const connector = eccConnector();
  if (Date.now() - lastAdminTest < 60_000) return { ok: false, connector, message: 'An ECC logon test ran less than a minute ago; wait before testing again (each failed logon counts towards locking the SAP user).' };
  lastAdminTest = Date.now();
  breaker.delete(credentialKey());
  try {
    const sys = eccSystem();
    const r = eccLiveTableReader({ table: 'T000', fields: ['MANDT', 'MTEXT'], options: [], rowCount: 10, rowSkip: 0, client: sys.client || '' });
    return { ok: true, connector, message: `Logged on to ECC ${sys.id} as ${sys.user} (client ${sys.client}) via ${connector === 'soap' ? 'SOAP-RFC' : 'SAP GUI RFC'} and read table T000 (${r.rows.length} clients) in ${r.executionLatencyMs} ms.`, rows: r.rows };
  } catch (e: any) {
    return { ok: false, connector, message: String(e?.message || e).replace(/^\[LIVE SAP REQUIRED\]\s*/, '') };
  }
}

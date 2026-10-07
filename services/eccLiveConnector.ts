// Server-only ECC connector layer for RFC_READ_TABLE. Chooses the transport (SAP GUI RFC on Windows,
// or the HTTP SOAP-RFC endpoint /sap/bc/soap/rfc that works on any OS) and guards against repeated
// failed logons, which SAP counts towards locking the technical user.
import crypto from 'crypto';
import { spawnSync } from 'child_process';
import type { LiveSapTableRead, LiveSapTableReader, TableColumnMetadata } from './eccTableGateway';
import { nativeEccRfcTableReader } from './eccNativeRfcReader';

type ReadRequest = Parameters<LiveSapTableReader>[0];

export const eccConnector = (): 'soap' | 'rfc-sdk' => (process.env.SAP_ECC_CONNECTOR || '').toLowerCase() === 'soap' ? 'soap' : 'rfc-sdk';

const BLOCK_MS = Number(process.env.SAP_ECC_LOGON_BLOCK_MINUTES || 10) * 60_000;
const LOGON_FAILURE = /logon failed|connection status 8|too many failed|name or password|not in validity|logon error|user is locked|password logon no longer possible|RFC_LOGON_FAILURE|HTTP 401/i;
const breaker = new Map<string, { until: number; reason: string }>();

const credentialKey = () => {
  const pwd = crypto.createHash('sha256').update(process.env.SAP_ECC_PASSWORD || '').digest('hex').slice(0, 12);
  return `${eccConnector()}|${process.env.SAP_ECC_USER || ''}|${process.env.SAP_ECC_CLIENT || ''}|${pwd}`;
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

function soapCall(functionName: string, bodyXml: string): string {
  const base = (process.env.SAP_ECC_URL || '').replace(/\/+$/, '');
  if (!base) throw new Error('[LIVE SAP REQUIRED] SAP_ECC_URL is not configured for the SOAP-RFC connector.');
  const client = process.env.SAP_ECC_CLIENT || '';
  const envelope = `<?xml version="1.0" encoding="utf-8"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body><rfc:${functionName} xmlns:rfc="urn:sap-com:document:sap:rfc:functions">${bodyXml}</rfc:${functionName}></SOAP-ENV:Body></SOAP-ENV:Envelope>`;
  const payload = {
    url: `${base}/sap/bc/soap/rfc?sap-client=${encodeURIComponent(client)}&sap-language=${encodeURIComponent(process.env.SAP_ECC_LANGUAGE || 'EN')}`,
    headers: { Authorization: 'Basic ' + Buffer.from(`${process.env.SAP_ECC_USER || ''}:${process.env.SAP_ECC_PASSWORD || ''}`).toString('base64'), 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `urn:sap-com:document:sap:rfc:functions:${functionName}` },
    body: envelope,
    timeoutMs: 60_000
  };
  const run = spawnSync(process.execPath, ['-e', SOAP_CHILD], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 70_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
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
  return body;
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
  return { rows, fields: meta, executionLatencyMs: Date.now() - startedAt, eccHost: process.env.SAP_ECC_HOST || '' } satisfies LiveSapTableRead;
};

/** Reader installed into the table gateway: selected transport + logon protection. */
export const eccLiveTableReader: LiveSapTableReader = request => {
  const state = eccLogonState();
  if (state.blocked) {
    throw new Error(`[LIVE SAP REQUIRED] ECC logon is currently failing (${state.reason}). To avoid locking SAP user ${process.env.SAP_ECC_USER || ''}, no new logon is attempted until ${state.until} or until the ECC credentials change.`);
  }
  try {
    return (eccConnector() === 'soap' ? soapEccRfcTableReader : nativeEccRfcTableReader)(request as ReadRequest);
  } catch (e: any) {
    const message = String(e?.message || e);
    if (LOGON_FAILURE.test(message)) {
      breaker.set(credentialKey(), { until: Date.now() + BLOCK_MS, reason: message.replace(/^\[LIVE SAP REQUIRED\]\s*/, '').slice(0, 300) });
    }
    throw new Error(explain(message));
  }
};

let lastAdminTest = 0;
/** One controlled logon + T000 read for administrators; rate-limited so it cannot lock the user. */
export function testEccLogon(): { ok: boolean; message: string; connector: string; rows?: Record<string, unknown>[] } {
  const connector = eccConnector();
  if (Date.now() - lastAdminTest < 60_000) return { ok: false, connector, message: 'An ECC logon test ran less than a minute ago; wait before testing again (each failed logon counts towards locking the SAP user).' };
  lastAdminTest = Date.now();
  breaker.delete(credentialKey());
  try {
    const r = eccLiveTableReader({ table: 'T000', fields: ['MANDT', 'MTEXT'], options: [], rowCount: 10, rowSkip: 0, client: process.env.SAP_ECC_CLIENT || '' });
    return { ok: true, connector, message: `Logged on to ECC as ${process.env.SAP_ECC_USER} (client ${process.env.SAP_ECC_CLIENT}) via ${connector === 'soap' ? 'SOAP-RFC' : 'SAP GUI RFC'} and read table T000 (${r.rows.length} clients) in ${r.executionLatencyMs} ms.`, rows: r.rows };
  } catch (e: any) {
    return { ok: false, connector, message: String(e?.message || e).replace(/^\[LIVE SAP REQUIRED\]\s*/, '') };
  }
}

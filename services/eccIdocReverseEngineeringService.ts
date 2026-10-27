// Server-only SAP ECC IDoc REVERSE ENGINEERING agent for S/4HANA migration.
// Discovers the IDoc landscape of the connected ECC read-only (RFC_READ_TABLE / RPY_PROGRAM_READ): message types, basic types,
// extensions, segments, fields, partner profiles, ports, process codes, inbound/outbound function modules, ALE model,
// change pointers, customer exits, BAdI implementations, custom code that uses the segments (where-used index) and live
// IDoc traffic. Every ECC field is then checked against the connected S/4HANA repository (ADT read-only SQL: EDIMSG,
// EDBAS, IDOCSYN, EDISEGMENT, EDSAPPL, TFDIR, TBD52, TEDE1, ARS_W_API_STATE, TADIR, DDLDEPENDENCY, DD03L).
// Only what was read live is reported. Anything that could not be verified is marked "Requires Validation". Nothing is written.
import { activeEccSystem, activeSapSystem, listSapSystems } from './platform/sapSystems';
import { runWithSapSystem } from './platform/sapContext';
import { eccLiveSystemInfo, eccReadAbapSource } from './eccLiveConnector';
import { executeReadOnlySelect } from './hanaDbIntelligenceService';
import { readAll, spras, eccNow, addDays, fd, fmt, inList, errText, countBy, fieldValueTexts, type Row, type Update } from './eccBasisLiveService';
import { buildDocx, type DocBlock, type DocCell } from './docxWriter';

export type ReLlm = (systemInstruction: string, prompt: string, json?: boolean) => Promise<string>;
const AGENT = 'SAP ECC IDoc Reverse Engineering Agent';
const REPORT_TITLE = 'IDoc Reverse Engineering & S/4HANA Migration Assessment Report';

/** IDoc reverse-engineering / field-level IDoc migration requests (checked before the generic migration agents). */
export function isEccIdocReverseEngineeringRequest(query: string): boolean {
  const s = query.toLowerCase();
  if (!/\bidocs?\b|\bale\b|\bedi\b|message types?|basic types?/.test(s)) return false;
  return /reverse[- ]?engineer|field[- ]level|fit[- ]to[- ]standard|idoc\s+(inventory|landscape|blueprint|mapping|migration assessment)|segment\s+(and|&)\s+field/.test(s);
}

// ---------- context & read helpers ----------
type Log = { SOURCE: string; RESULT: string; MS: number };
type Ctx = { upd: Update; today: string; from: string; months: number; sys: string; sid: string; client: string; lang: string; s4: { id: string; label: string } | null; log: Log[]; started: number };
const say = (c: Ctx, m: string) => c.upd(AGENT, m);
const tick = () => new Promise<void>(r => setImmediate(r));
const isZ = (n: string) => /^(\/[ZY]|[ZY])/.test(n || '');
const isCustomInclude = (n: string) => /^(Z|Y|LZ|LY|SAPLZ|SAPLY|SAPMZ|SAPMY|MZ|MY)/.test(n || '');
const transient = (e: unknown) => /not reachable|timed? ?out|ECONNRESET|socket hang up|UND_ERR/i.test(errText(e));
const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))];
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const unpad = (s: string) => String(s || '').replace(/^0+(?=\d)/, '');
const list = (xs: string[], n = 8) => xs.length > n ? `${xs.slice(0, n).join(', ')} \u2026 (+${xs.length - n})` : xs.join(', ');
const group = <T>(rows: T[], key: (r: T) => string) => { const m = new Map<string, T[]>(); for (const r of rows) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k)!.push(r); } return m; };

function retrySync<T>(fn: () => T): T {
  for (let i = 1; ; i++) {
    try { return fn(); } catch (e) { if (i >= 3 || !transient(e)) throw e; }
  }
}
async function rd(c: Ctx, label: string, fn: () => Row[] | Promise<Row[]>): Promise<Row[] | undefined> {
  await tick();
  const t0 = Date.now();
  try {
    const r = await fn();
    c.log.push({ SOURCE: label, RESULT: `OK \u2014 ${fmt(r.length)} rows`, MS: Date.now() - t0 });
    return r;
  } catch (e) {
    c.log.push({ SOURCE: label, RESULT: `ERROR \u2014 ${errText(e).slice(0, 220)}`, MS: Date.now() - t0 });
    return undefined;
  } finally { await tick(); }
}
const all = (table: string, fields: string[], where = '', cap = 1_000_000) => () => retrySync(() => readAll(table, fields, where, cap).rows);
const zy = (table: string, fields: string[], field: string, extra = '') => () => {
  const out: Row[] = [];
  for (const p of ['Z', 'Y']) out.push(...retrySync(() => readAll(table, fields, `${field} LIKE '${p}%'${extra ? ` AND ${extra}` : ''}`, 1_000_000).rows));
  return out;
};
const big = (table: string, fields: string[], field: string, values: string[], extra = '', chunk = 400) => async () => {
  const out: Row[] = [];
  const u = uniq(values);
  for (let i = 0; i < u.length; i += chunk) {
    const part = u.slice(i, i + chunk);
    out.push(...retrySync(() => readAll(table, fields, `${field} IN ${inList(part)}${extra ? ` AND ${extra}` : ''}`, 1_000_000).rows));
    await tick();
  }
  return out;
};

// ---------- S/4HANA reference (read-only ADT SQL) ----------
function s4RefSystem() {
  const a = activeSapSystem();
  if (a.type !== 'ECC' && a.url) return a;
  return listSapSystems().find(s => s.type !== 'ECC' && !!s.url);
}
async function s4Raw(c: Ctx, sql: string, max: number): Promise<Row[]> {
  const r: any = await runWithSapSystem(c.s4!.id, () => executeReadOnlySelect(sql, max));
  if ('error' in r) throw new Error(r.error);
  return (r.rows || []).map((x: Record<string, unknown>) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k.toUpperCase(), String(v ?? '').trim()])));
}
const sqlList = (vals: string[]) => vals.map(v => `'${v.replace(/'/g, "''")}'`).join(', ');
/** Chunked "field IN (...)" query against S/4HANA; logs once. undefined = not available / failed. */
async function s4In(c: Ctx, label: string, select: string, field: string, values: string[], suffix = '', chunk = 150, max = 60000): Promise<Row[] | undefined> {
  if (!c.s4) return undefined;
  const u = uniq(values);
  const t0 = Date.now();
  const out: Row[] = [];
  try {
    for (let i = 0; i < u.length; i += chunk) {
      out.push(...await s4Raw(c, `${select} WHERE ${field} IN ( ${sqlList(u.slice(i, i + chunk))} )${suffix ? ` AND ${suffix}` : ''}`, max));
    }
    c.log.push({ SOURCE: `S/4HANA ${c.s4.label}: ${label}`, RESULT: `OK \u2014 ${fmt(out.length)} rows (${fmt(u.length)} keys)`, MS: Date.now() - t0 });
    return out;
  } catch (e) {
    c.log.push({ SOURCE: `S/4HANA ${c.s4.label}: ${label}`, RESULT: `ERROR \u2014 ${errText(e).slice(0, 200)}`, MS: Date.now() - t0 });
    return undefined;
  }
}
async function s4q(c: Ctx, label: string, sql: string, max = 60000): Promise<Row[] | undefined> {
  if (!c.s4) return undefined;
  const t0 = Date.now();
  try {
    const rows = await s4Raw(c, sql, max);
    c.log.push({ SOURCE: `S/4HANA ${c.s4.label}: ${label}`, RESULT: `OK \u2014 ${fmt(rows.length)} rows`, MS: Date.now() - t0 });
    return rows;
  } catch (e) {
    c.log.push({ SOURCE: `S/4HANA ${c.s4.label}: ${label}`, RESULT: `ERROR \u2014 ${errText(e).slice(0, 200)}`, MS: Date.now() - t0 });
    return undefined;
  }
}

// ---------- model ----------
const REC = { RETAIN: 'Retain Standard', REPLACE: 'Replace Custom with Standard', ADAPT: 'Adapt', EXTEND: 'Extend', BTP: 'Move to BTP', RETIRE: 'Retire', RV: 'Requires Validation' } as const;
type Fld = {
  seg: string; field: string; pos: number; roll: string; extLen: number; dom: string; dtype: string; len: string; dec: string; text: string;
  custom: boolean; code: string[]; s4Status: string; s4Detail: string; candidate: string; api: string; rec: string;
};
type Seg = { seg: string; text: string; custom: boolean; presp: string; credate: string; def: string; released: string; fields: Fld[]; inS4: boolean | null; code: Set<string>; usedBy: Set<string>; s4New: { field: string; roll: string; len: number; text: string }[] };
type Iface = {
  key: string; mestyp: string; idoctyp: string; cimtyp: string; msgText: string; basText: string; cimText: string;
  customMsg: boolean; customBas: boolean; customExt: boolean; out: Row[]; inb: Row[]; ctl: Row[]; docs: Row[];
  inFms: string[]; outFms: string[]; procIn: string[]; procOut: string[]; applObj: string[]; triggers: string[]; bapi: string[];
  segs: string[]; s4: { msg: boolean | null; pair: boolean | null; newest: string; segMissing: string[]; fldChanged: number; fldMissing: number; fldNew: number; fmMissing: string[]; cim: boolean | null };
  api: { kind: string; name: string; state: string }[]; purpose: string; rec: string; why: string; risk: 'High' | 'Medium' | 'Low'; external: boolean; note: string;
};
const STOP = new Set(['IDOC', 'IDOCS', 'HANA', 'S4HANA', 'BAPI', 'BAPIS', 'BADI', 'BADIS', 'WORD', 'DOCX', 'ODATA', 'DDIC', 'ECC6', 'NOTE', 'JSON', 'HTTP', 'TRFC', 'QRFC', 'EDIFACT', 'ANSI', 'X12', 'ONLY', 'LIVE', 'MOCK', 'NEVER', 'ALWAYS', 'FULL', 'EXIT', 'EXITS', 'PROD', 'MIGRATION', 'REPORT']);
function namedTokens(q: string): string[] {
  return uniq((q.match(/\b[A-Z][A-Z0-9_/]{3,29}\b/g) || []).filter(t => !STOP.has(t) && !/^S\/?4/.test(t)));
}
function windowMonths(q: string): number {
  const m = q.toLowerCase().match(/(?:last|past|previous)\s+(\d{1,3})\s+(months?|years?)/);
  if (!m) return 36;
  const n = Math.max(1, Math.min(240, Number(m[1]) * (m[2].startsWith('year') ? 12 : 1)));
  return n;
}
const relKey = (r: string) => (r || '').padStart(4, '0');

// ---------- discovery (ECC, read-only) ----------
async function discover(c: Ctx, query: string) {
  const F: any = {};
  say(c, 'Reading system identity and the IDoc usage window from the connected ECC (read-only)...');
  F.info = (await eccLiveSystemInfo().catch(() => null)) || {};
  c.log.push({ SOURCE: 'RFC_SYSTEM_INFO (/sap/public/info)', RESULT: F.info.RFCSYSID ? `OK \u2014 ${F.info.RFCSYSID} ${F.info.RFCSAPRL || ''}` : 'ERROR \u2014 not available', MS: 0 });
  F.t000 = await rd(c, 'Client and own logical system (T000)', all('T000', ['MANDT', 'MTEXT', 'LOGSYS'], c.client ? `MANDT = '${c.client}'` : '')) || [];

  say(c, 'Discovering custom (Z*/Y*) message types, basic types, extensions and segments dynamically...');
  F.zMsg = await rd(c, 'Custom message types (EDMSG Z*/Y*)', zy('EDMSG', ['MSGTYP'], 'MSGTYP')) || [];
  F.zBas = await rd(c, 'Custom basic types (EDBAS Z*/Y*)', zy('EDBAS', ['IDOCTYP'], 'IDOCTYP')) || [];
  F.edcimAll = await rd(c, 'IDoc extensions (EDCIM)', all('EDCIM', ['CIMTYP', 'IDOCTYP', 'CLOSED', 'PRESP', 'CREDATE'])) || [];
  F.zSeg = await rd(c, 'Custom segments (EDISEGMENT Z*/Y*)', zy('EDISEGMENT', ['SEGTYP'], 'SEGTYP')) || [];

  say(c, 'Reading partner profiles (outbound EDP13, inbound EDP21, message control EDP12)...');
  F.p13 = await rd(c, 'Outbound partner profiles (EDP13)', all('EDP13', ['RCVPRN', 'RCVPRT', 'RCVPFC', 'MESTYP', 'MESCOD', 'MESFCT', 'TEST', 'RCVPOR', 'OUTMOD', 'IDOCTYP', 'CIMTYP'])) || [];
  F.p21 = await rd(c, 'Inbound partner profiles (EDP21)', all('EDP21', ['SNDPRN', 'SNDPRT', 'SNDPFC', 'MESTYP', 'MESCOD', 'MESFCT', 'TEST', 'EVCODE', 'INMOD'])) || [];
  F.p12 = await rd(c, 'Message control partner profiles (EDP12)', all('EDP12', ['RCVPRN', 'RCVPRT', 'RCVPFC', 'KAPPL', 'KSCHL', 'MESTYP', 'MESCOD', 'MESFCT', 'EVCODA'])) || [];

  say(c, `Reading live IDoc traffic since ${fd(c.from)} (EDIDC control records, last ${c.months} months)...`);
  F.edidc = await rd(c, `IDoc control records since ${fd(c.from)} (EDIDC)`, all('EDIDC', ['DOCNUM', 'MESTYP', 'IDOCTP', 'CIMTYP', 'DIRECT', 'STATUS', 'SNDPRN', 'SNDPRT', 'RCVPRN', 'RCVPRT', 'SNDPOR', 'RCVPOR', 'CREDAT'], `CREDAT >= '${c.from}'`)) || [];

  // objects named in the request (message type / basic type / extension), verified live
  const tokens = namedTokens(query);
  F.tokens = tokens;
  if (tokens.length) {
    say(c, `Checking the IDoc objects named in the request (${list(tokens, 6)}) in the live ECC repository...`);
    F.namedMsg = (await rd(c, 'Named message types (EDMSG)', big('EDMSG', ['MSGTYP'], 'MSGTYP', tokens)) || []).map(r => r.MSGTYP);
    F.namedBas = (await rd(c, 'Named basic types (EDBAS)', big('EDBAS', ['IDOCTYP'], 'IDOCTYP', tokens)) || []).map(r => r.IDOCTYP);
    F.namedCim = (F.edcimAll as Row[]).filter(r => tokens.includes(r.CIMTYP)).map(r => r.CIMTYP);
  } else { F.namedMsg = []; F.namedBas = []; F.namedCim = []; }
  const found = new Set<string>([...F.namedMsg, ...F.namedBas, ...F.namedCim]);
  F.notFound = tokens.filter(t => !found.has(t) && /^[ZY]|\d|_/.test(t));
  F.named = found.size > 0;

  // scope of message types
  let msgScope: Set<string>;
  if (F.named) {
    msgScope = new Set<string>(F.namedMsg);
    const viaBas = F.namedBas.length ? await rd(c, 'Message types of the named basic types (EDIMSG)', big('EDIMSG', ['MESTYP', 'IDOCTYP', 'CIMTYP', 'RELEASED'], 'IDOCTYP', F.namedBas)) || [] : [];
    const viaCim = F.namedCim.length ? await rd(c, 'Message types of the named extensions (EDIMSG)', big('EDIMSG', ['MESTYP', 'IDOCTYP', 'CIMTYP', 'RELEASED'], 'CIMTYP', F.namedCim)) || [] : [];
    for (const r of [...viaBas, ...viaCim]) msgScope.add(r.MESTYP);
    F.edimsgNamed = [...viaBas, ...viaCim];
  } else {
    msgScope = new Set<string>(uniq([...F.p13.map((r: Row) => r.MESTYP), ...F.p21.map((r: Row) => r.MESTYP), ...F.p12.map((r: Row) => r.MESTYP), ...F.edidc.map((r: Row) => r.MESTYP), ...F.zMsg.map((r: Row) => r.MSGTYP)]));
    F.edimsgNamed = [];
  }
  F.msgScope = msgScope;
  const inScope = (m: string) => msgScope.has(m);
  F.p13 = F.p13.filter((r: Row) => inScope(r.MESTYP)); F.p21 = F.p21.filter((r: Row) => inScope(r.MESTYP)); F.p12 = F.p12.filter((r: Row) => inScope(r.MESTYP));
  F.edidc = F.edidc.filter((r: Row) => inScope(r.MESTYP) || (F.named && (F.namedBas.includes(r.IDOCTP) || F.namedCim.includes(r.CIMTYP))));

  say(c, `Resolving ${fmt(msgScope.size)} message types to basic types, extensions, process codes and function modules...`);
  const msgs = [...msgScope];
  F.edimsg = [...(await rd(c, 'Message type \u2194 basic type \u2194 extension (EDIMSG)', big('EDIMSG', ['MESTYP', 'IDOCTYP', 'CIMTYP', 'RELEASED'], 'MESTYP', msgs)) || []), ...F.edimsgNamed];
  if (!F.named) {
    const zBasNames = F.zBas.map((r: Row) => r.IDOCTYP);
    const zCim = (F.edcimAll as Row[]).filter(r => isZ(r.CIMTYP)).map(r => r.CIMTYP);
    F.edimsg.push(...(await rd(c, 'Message types of custom basic types (EDIMSG)', big('EDIMSG', ['MESTYP', 'IDOCTYP', 'CIMTYP', 'RELEASED'], 'IDOCTYP', zBasNames)) || []));
    F.edimsg.push(...(await rd(c, 'Message types of custom extensions (EDIMSG)', big('EDIMSG', ['MESTYP', 'IDOCTYP', 'CIMTYP', 'RELEASED'], 'CIMTYP', zCim)) || []));
  }
  F.edimsg = [...new Map((F.edimsg as Row[]).map(r => [`${r.MESTYP}|${r.IDOCTYP}|${r.CIMTYP}`, r])).values()];
  for (const r of F.edimsg as Row[]) msgScope.add(r.MESTYP);
  F.edifct = await rd(c, 'Function module assignment (EDIFCT)', big('EDIFCT', ['FCTNAM', 'IDOCTYP', 'MESTYP', 'MESCOD', 'MESFCT', 'CIMTYP', 'DIRECT', 'OBJNAM'], 'MESTYP', [...msgScope])) || [];
  F.tbd52 = await rd(c, 'Inbound process codes \u2192 function modules (TBD52)', big('TBD52', ['EVCODE', 'FUNCNAME', 'IDOCOBJTYP', 'APPLOBJTYP'], 'EVCODE', F.p21.map((r: Row) => r.EVCODE))) || [];
  F.tede1 = await rd(c, 'Outbound process codes (TEDE1)', big('TEDE1', ['EVCODE', 'ROUTID', 'MESTYP'], 'MESTYP', [...msgScope])) || [];
  F.tbdbe = await rd(c, 'BAPI-ALE interfaces (TBDBE)', big('TBDBE', ['OBJECTTYPE', 'METHOD', 'MESTYPE', 'IDOCTYPE', 'FNAME_INB'], 'MESTYPE', [...msgScope])) || [];
  return F;
}

// ---------- interface model ----------
function buildInterfaces(c: Ctx, F: any): Map<string, Iface> {
  const ifs = new Map<string, Iface>();
  const edimsgBy = group(F.edimsg as Row[], r => r.MESTYP);
  const newestFor = (mestyp: string, among?: string[]) => {
    const rows = (edimsgBy.get(mestyp) || []).filter(r => !r.CIMTYP && (!among || among.includes(r.IDOCTYP)));
    return rows.sort((a, b) => relKey(b.RELEASED).localeCompare(relKey(a.RELEASED)))[0]?.IDOCTYP || '';
  };
  const get = (m: string, i: string, x: string): Iface => {
    const key = `${m}|${i}|${x}`;
    let f = ifs.get(key);
    if (!f) {
      f = { key, mestyp: m, idoctyp: i, cimtyp: x, msgText: '', basText: '', cimText: '', customMsg: isZ(m), customBas: isZ(i), customExt: !!x && isZ(x), out: [], inb: [], ctl: [], docs: [], inFms: [], outFms: [], procIn: [], procOut: [], applObj: [], triggers: [], bapi: [], segs: [], s4: { msg: null, pair: null, newest: '', segMissing: [], fldChanged: 0, fldMissing: 0, fldNew: 0, fmMissing: [], cim: null }, api: [], purpose: '', rec: '', why: '', risk: 'Low', external: false, note: '' };
      ifs.set(key, f);
    }
    return f;
  };
  for (const r of F.p13 as Row[]) get(r.MESTYP, r.IDOCTYP, r.CIMTYP).out.push(r);
  for (const r of F.edidc as Row[]) get(r.MESTYP, r.IDOCTP, r.CIMTYP).docs.push(r);
  const tbd52 = new Map((F.tbd52 as Row[]).map(r => [r.EVCODE, r]));
  for (const r of F.p21 as Row[]) {
    const traffic = uniq((F.edidc as Row[]).filter(d => d.DIRECT === '2' && d.MESTYP === r.MESTYP).map(d => `${d.IDOCTP}|${d.CIMTYP}`));
    if (traffic.length) { for (const t of traffic) { const [i, x] = t.split('|'); get(r.MESTYP, i, x).inb.push(r); } continue; }
    const fm = tbd52.get(r.EVCODE)?.FUNCNAME || '';
    const cands = uniq((F.edifct as Row[]).filter(e => e.MESTYP === r.MESTYP && (!fm || e.FCTNAM === fm) && e.DIRECT !== '1').map(e => e.IDOCTYP));
    const chosen = newestFor(r.MESTYP, cands.length ? cands : undefined) || cands[0] || '';
    get(r.MESTYP, chosen, '').inb.push(r);
  }
  // custom message types / basic types / extensions without configuration or traffic are still inventoried
  for (const r of F.edimsg as Row[]) {
    const custom = isZ(r.MESTYP) || isZ(r.IDOCTYP) || isZ(r.CIMTYP);
    const has = [...ifs.values()].some(f => f.mestyp === r.MESTYP);
    if (custom && ![...ifs.values()].some(f => f.mestyp === r.MESTYP && f.idoctyp === r.IDOCTYP && f.cimtyp === r.CIMTYP)) get(r.MESTYP, r.IDOCTYP, r.CIMTYP);
    else if (!has && F.named && (F.namedMsg.includes(r.MESTYP))) { const n = newestFor(r.MESTYP); if (n) get(r.MESTYP, n, ''); }
  }
  if (F.named) {
    for (const b of F.namedBas as string[]) {
      const rows = (F.edimsg as Row[]).filter(r => r.IDOCTYP === b && !r.CIMTYP);
      if (!rows.length) get('', b, '');
      for (const r of rows) get(r.MESTYP, b, '');
    }
    for (const x of F.namedCim as string[]) {
      const rows = (F.edimsg as Row[]).filter(r => r.CIMTYP === x);
      if (!rows.length) get('', (F.edcimAll as Row[]).find(e => e.CIMTYP === x)?.IDOCTYP || '', x);
      for (const r of rows) get(r.MESTYP, r.IDOCTYP, x);
    }
  } else {
    const linked = new Set((F.edimsg as Row[]).map(r => r.IDOCTYP));
    for (const r of F.zBas as Row[]) if (!linked.has(r.IDOCTYP) && ![...ifs.values()].some(f => f.idoctyp === r.IDOCTYP)) get('', r.IDOCTYP, '');
    const linkedCim = new Set((F.edimsg as Row[]).map(r => r.CIMTYP));
    for (const r of F.edcimAll as Row[]) if (isZ(r.CIMTYP) && !linkedCim.has(r.CIMTYP) && ![...ifs.values()].some(f => f.cimtyp === r.CIMTYP)) get('', r.IDOCTYP, r.CIMTYP);
  }
  // message control, process codes, function modules
  const p12By = group(F.p12 as Row[], r => r.MESTYP);
  const tede1By = group(F.tede1 as Row[], r => r.MESTYP);
  for (const f of ifs.values()) {
    f.ctl = p12By.get(f.mestyp) || [];
    f.procIn = uniq(f.inb.map(r => r.EVCODE));
    f.inFms = uniq(f.procIn.map(e => tbd52.get(e)?.FUNCNAME || ''));
    f.applObj = uniq(f.procIn.map(e => tbd52.get(e)?.APPLOBJTYP || ''));
    const fct = (F.edifct as Row[]).filter(e => e.MESTYP === f.mestyp && e.IDOCTYP === f.idoctyp && (e.CIMTYP === f.cimtyp || !e.CIMTYP));
    if (!f.inFms.length && (f.inb.length || f.docs.some(d => d.DIRECT === '2'))) f.inFms = uniq(fct.filter(e => e.DIRECT !== '1').map(e => e.FCTNAM));
    const ctlCodes = new Set(f.ctl.map(r => r.EVCODA));
    const t1 = (tede1By.get(f.mestyp) || []).filter(r => !ctlCodes.size || ctlCodes.has(r.EVCODE));
    if (f.out.length || f.docs.some(d => d.DIRECT === '1')) { f.procOut = uniq([...f.ctl.map(r => r.EVCODA), ...t1.map(r => r.EVCODE)]); f.outFms = uniq(t1.map(r => r.ROUTID)); }
    f.bapi = uniq((F.tbdbe as Row[]).filter(b => b.MESTYPE === f.mestyp).map(b => `${b.OBJECTTYPE}.${b.METHOD}`));
  }
  return ifs;
}

async function discoverStructures(c: Ctx, F: any, ifs: Map<string, Iface>) {
  const basSet = uniq([...ifs.values()].map(f => f.idoctyp));
  const cimSet = uniq([...ifs.values()].map(f => f.cimtyp));
  say(c, `Reading the segment hierarchy of ${fmt(basSet.length)} basic types and ${fmt(cimSet.length)} extensions (IDOCSYN, CIMSYN)...`);
  F.idocsyn = await rd(c, 'Basic type syntax / segment hierarchy (IDOCSYN)', big('IDOCSYN', ['IDOCTYP', 'NR', 'SEGTYP', 'PARSEG', 'PARPNO', 'MUSTFL', 'OCCMIN', 'OCCMAX', 'HLEVEL'], 'IDOCTYP', basSet, '', 150)) || [];
  F.cimsyn = cimSet.length ? await rd(c, 'Extension syntax (CIMSYN)', big('CIMSYN', ['CIMTYP', 'NR', 'SEGTYP', 'PARSEG', 'PARPNO', 'MUSTFL', 'OCCMIN', 'OCCMAX', 'HLEVEL'], 'CIMTYP', cimSet)) || [] : [];
  F.edbas = await rd(c, 'Basic type attributes (EDBAS)', big('EDBAS', ['IDOCTYP', 'CLOSED', 'PRESP', 'CREDATE', 'RELEASED'], 'IDOCTYP', basSet)) || [];
  const segSet = uniq([...F.idocsyn.map((r: Row) => r.SEGTYP), ...F.cimsyn.map((r: Row) => r.SEGTYP)]);
  F.segSet = segSet;
  say(c, `Reading ${fmt(segSet.length)} segment definitions and their field catalogs (EDISEGMENT, EDSVRS, EDSAPPL)...`);
  F.edisegment = await rd(c, 'Segment attributes (EDISEGMENT)', big('EDISEGMENT', ['SEGTYP', 'PRESP', 'CREDATE', 'QUALIFIER'], 'SEGTYP', segSet)) || [];
  F.edsvrs = await rd(c, 'Segment definitions / versions (EDSVRS)', big('EDSVRS', ['SEGTYP', 'SEGVRS', 'SEGNAM', 'RELEASED'], 'SEGTYP', segSet)) || [];
  F.edsappl = await rd(c, 'Segment field catalog (EDSAPPL)', big('EDSAPPL', ['SEGTYP', 'FIELDNAME', 'POS', 'ROLLNAME', 'EXPLENG'], 'SEGTYP', segSet, '', 300));
  if (!F.edsappl) throw new Error('The segment field catalog (EDSAPPL) could not be read from ECC; field-level reverse engineering is not possible without it.');
  const rolls = uniq(F.edsappl.map((r: Row) => r.ROLLNAME));
  say(c, `Reading data dictionary references for ${fmt(rolls.length)} data elements (DD04L, DD04T)...`);
  F.dd04l = await rd(c, 'Data element types (DD04L)', big('DD04L', ['ROLLNAME', 'DOMNAME', 'DATATYPE', 'LENG', 'DECIMALS'], 'ROLLNAME', rolls, "AS4LOCAL = 'A'", 500)) || [];
  F.dd04t = await rd(c, `Data element descriptions (DD04T, language ${c.lang})`, big('DD04T', ['ROLLNAME', 'DDTEXT'], 'ROLLNAME', rolls, `DDLANGUAGE = '${c.lang}' AND AS4LOCAL = 'A'`, 500)) || [];
  const msgs = uniq([...ifs.values()].map(f => f.mestyp));
  F.msgT = await rd(c, 'Message type descriptions (EDIMSGT)', big('EDIMSGT', ['MESTYP', 'DESCRP'], 'MESTYP', msgs, `LANGUA = '${c.lang}'`)) || [];
  F.basT = await rd(c, 'Basic type descriptions (EDBAST)', big('EDBAST', ['IDOCTYP', 'DESCRP'], 'IDOCTYP', basSet, `LANGUA = '${c.lang}'`)) || [];
  F.cimT = cimSet.length ? await rd(c, 'Extension descriptions (EDCIMT)', big('EDCIMT', ['CIMTYP', 'DESCRP'], 'CIMTYP', cimSet, `LANGUA = '${c.lang}'`)) || [] : [];
  F.segT = await rd(c, 'Segment descriptions (EDISEGT)', big('EDISEGT', ['SEGTYP', 'DESCRP'], 'SEGTYP', segSet, `LANGUA = '${c.lang}'`)) || [];
  F.teds2 = await rd(c, 'IDoc status texts (TEDS2)', all('TEDS2', ['STATUS', 'DESCRP'], `LANGUA = '${c.lang}'`)) || [];
}

async function discoverIntegration(c: Ctx, F: any, ifs: Map<string, Iface>) {
  const I = [...ifs.values()];
  say(c, 'Reading ports, RFC destinations, logical systems, distribution model and change pointers...');
  const ports = uniq([...I.flatMap(f => f.out.map(r => r.RCVPOR)), ...(F.edidc as Row[]).flatMap(r => [r.SNDPOR, r.RCVPOR])]);
  F.ediport = await rd(c, 'Ports (EDIPORT)', big('EDIPORT', ['PORT', 'PORTTYP'], 'PORT', ports)) || [];
  F.edipoa = await rd(c, 'tRFC ports \u2192 RFC destinations (EDIPOA)', big('EDIPOA', ['PORT', 'LOGDES'], 'PORT', ports)) || [];
  F.rfcdes = await rd(c, 'RFC destinations (RFCDES)', big('RFCDES', ['RFCDEST', 'RFCTYPE'], 'RFCDEST', F.edipoa.map((r: Row) => r.LOGDES))) || [];
  try { F.portTypeT = fieldValueTexts('EDIPORT', 'PORTTYP'); } catch { F.portTypeT = new Map(); }
  try { F.rfcTypeT = fieldValueTexts('RFCDES', 'RFCTYPE'); } catch { F.rfcTypeT = new Map(); }
  F.tbdls = await rd(c, 'Logical systems (TBDLS)', all('TBDLS', ['LOGSYS'])) || [];
  F.tbdlst = await rd(c, 'Logical system texts (TBDLST)', all('TBDLST', ['LOGSYS', 'STEXT'], `LANGU = '${c.lang}'`)) || [];
  const partners = (t: string) => uniq([...I.flatMap(f => [...f.out.filter(r => r.RCVPRT === t).map(r => r.RCVPRN), ...f.inb.filter(r => r.SNDPRT === t).map(r => r.SNDPRN)])]);
  const ku = partners('KU'), li = partners('LI');
  F.kna1 = ku.length ? await rd(c, 'Customer partners (KNA1)', big('KNA1', ['KUNNR', 'NAME1'], 'KUNNR', ku)) || [] : [];
  F.lfa1 = li.length ? await rd(c, 'Vendor partners (LFA1)', big('LFA1', ['LIFNR', 'NAME1'], 'LIFNR', li)) || [] : [];
  const msgs = uniq(I.map(f => f.mestyp));
  F.tbd05 = await rd(c, 'ALE distribution model (TBD05)', big('TBD05', ['SNDSYSTEM', 'RCVSYSTEM', 'MESTYP'], 'MESTYP', msgs)) || [];
  F.tbda2 = await rd(c, 'Change pointer activation per message type (TBDA2)', big('TBDA2', ['MESTYP', 'ACTIVE'], 'MESTYP', msgs)) || [];

  const fms = uniq(I.flatMap(f => [...f.inFms, ...f.outFms]).concat((F.tbdbe as Row[]).map(r => r.FNAME_INB)));
  F.fms = fms;
  say(c, `Reading ${fmt(fms.length)} inbound/outbound function modules, customer exits and BAdI implementations...`);
  F.tfdir = await rd(c, 'Function modules \u2192 function groups (TFDIR)', big('TFDIR', ['FUNCNAME', 'PNAME', 'INCLUDE', 'FMODE'], 'FUNCNAME', fms)) || [];
  F.modattr = await rd(c, 'Active enhancement projects (MODATTR)', all('MODATTR', ['NAME', 'STATUS'], "STATUS = 'A'")) || [];
  F.modact = F.modattr.length ? await rd(c, 'Enhancements in active projects (MODACT)', big('MODACT', ['NAME', 'MEMBER'], 'NAME', F.modattr.map((r: Row) => r.NAME))) || [] : [];
  const enh = uniq(F.modact.map((r: Row) => r.MEMBER));
  F.modsap = enh.length ? await rd(c, 'Customer exit function modules (MODSAP)', big('MODSAP', ['NAME', 'TYP', 'MEMBER'], 'NAME', enh, "TYP = 'E'")) || [] : [];
  const pnames = uniq(F.tfdir.map((r: Row) => r.PNAME));
  F.exits = (F.modsap as Row[]).filter(r => pnames.some(p => r.MEMBER.startsWith(`EXIT_${p}_`))).map(r => ({ ...r, PROJECT: uniq((F.modact as Row[]).filter(a => a.MEMBER === r.NAME).map(a => a.NAME)).join(', '), PNAME: pnames.find(p => r.MEMBER.startsWith(`EXIT_${p}_`)) || '' }));
  const sxc = await rd(c, 'Customer BAdI implementations (SXC_EXIT Z*/Y*)', zy('SXC_EXIT', ['IMP_NAME', 'EXIT_NAME'], 'IMP_NAME')) || [];
  const msgRe = msgs.length ? new RegExp(`(${msgs.filter(m => m.length >= 5).map(escRe).join('|')})`) : null;
  F.badis = sxc.filter(r => /IDOC|EDI|ALE|BDCP|CHANGE_POINTER|DISTRIBUT/.test(r.EXIT_NAME) || (msgRe && msgRe.test(r.EXIT_NAME)));
  F.sxcAttr = F.badis.length ? await rd(c, 'BAdI implementation status (SXC_ATTR)', big('SXC_ATTR', ['IMP_NAME', 'ACTIVE'], 'IMP_NAME', F.badis.map((r: Row) => r.IMP_NAME))) || [] : [];

  say(c, 'Tracing where the segments are used in custom code (where-used index WBCROSSGT) and which custom programs create or post IDocs (CROSS)...');
  const wbc = await rd(c, 'Segment where-used in code (WBCROSSGT)', big('WBCROSSGT', ['NAME', 'INCLUDE'], 'NAME', F.segSet, "OTYPE = 'TY'", 300)) || [];
  F.segCode = group(wbc.filter(r => isCustomInclude(r.INCLUDE)), r => r.NAME);
  const usedSegs = [...(F.segCode as Map<string, Row[]>).keys()].sort((a, b) => Number(isZ(b)) - Number(isZ(a)));
  F.fieldCode = new Map<string, Set<string>>();
  F.fieldCodeLimited = usedSegs.length > 80;
  const fieldRows = await rd(c, `Field-level where-used of ${fmt(Math.min(80, usedSegs.length))} segments used by custom code (WBCROSSGT)`, async () => {
    const out: Row[] = [];
    for (const s of usedSegs.slice(0, 80)) {
      out.push(...retrySync(() => readAll('WBCROSSGT', ['NAME', 'INCLUDE'], `OTYPE = 'TY' AND NAME LIKE '${s.replace(/'/g, "''")}%' AND ( INCLUDE LIKE 'Z%' OR INCLUDE LIKE 'Y%' OR INCLUDE LIKE 'LZ%' OR INCLUDE LIKE 'LY%' OR INCLUDE LIKE 'SAPLZ%' OR INCLUDE LIKE 'SAPLY%' )`, 20000).rows).filter(r => r.NAME.startsWith(`${s}\\TY:`)));
      await tick();
    }
    return out;
  }) || [];
  for (const r of fieldRows) {
    const k = r.NAME.replace('\\TY:', '-');
    if (!F.fieldCode.has(k)) F.fieldCode.set(k, new Set());
    F.fieldCode.get(k).add(r.INCLUDE);
  }
  const IDOC_APIS = ['MASTER_IDOC_DISTRIBUTE', 'IDOC_INBOUND_SINGLE', 'IDOC_INBOUND_WRITE_TO_DB', 'IDOC_INBOUND_ASYNCHRONOUS', 'IDOC_WRITE_AND_START_INBOUND', 'EDI_DOCUMENT_OPEN_FOR_CREATE', 'ALE_IDOCS_CREATE', 'IDOC_CREATE_ON_DATABASE'];
  F.cross = ((await rd(c, 'Custom programs calling IDoc APIs (CROSS)', all('CROSS', ['TYPE', 'NAME', 'INCLUDE'], `TYPE = 'F' AND NAME IN ${inList(IDOC_APIS)}`)) || []) as Row[]).filter(r => isCustomInclude(r.INCLUDE));

  // custom processing code: custom inbound/outbound function modules + custom programs calling IDoc APIs
  const tf = new Map((F.tfdir as Row[]).map(r => [r.FUNCNAME, r]));
  const units: { name: string; include: string; kind: string }[] = [];
  for (const fm of fms.filter(isZ)) { const t = tf.get(fm); if (t && /^SAPL/.test(t.PNAME)) units.push({ name: fm, include: `L${t.PNAME.slice(4)}U${t.INCLUDE}`, kind: 'IDoc processing function module' }); }
  for (const inc of uniq((F.cross as Row[]).map(r => r.INCLUDE))) units.push({ name: inc, include: inc, kind: `Program calling ${uniq((F.cross as Row[]).filter(r => r.INCLUDE === inc).map(r => r.NAME)).join(', ')}` });
  F.sources = [];
  F.sourcesLimited = units.length > 40;
  if (units.length) say(c, `Reading the ABAP source of ${fmt(Math.min(40, units.length))} custom IDoc processing units (RPY_PROGRAM_READ)...`);
  for (const u of units.slice(0, 40)) {
    await tick();
    const t0 = Date.now();
    try {
      const s = retrySync(() => eccReadAbapSource(u.include));
      c.log.push({ SOURCE: `ABAP source ${u.include} (${u.name})`, RESULT: s ? `OK \u2014 ${fmt(s.source.split('\n').length)} lines` : 'ERROR \u2014 source not found', MS: Date.now() - t0 });
      if (s) F.sources.push({ ...u, source: s.source });
    } catch (e) { c.log.push({ SOURCE: `ABAP source ${u.include} (${u.name})`, RESULT: `ERROR \u2014 ${errText(e).slice(0, 180)}`, MS: Date.now() - t0 }); }
  }
  const tabCands = new Set<string>();
  for (const s of F.sources) { s.facts = analyzeSource(s.source, F.msgScope, new Set(F.segSet)); for (const t of [...s.facts.reads, ...s.facts.writes]) tabCands.add(t); }
  F.dd02l = tabCands.size ? await rd(c, 'Tables referenced by custom IDoc code (DD02L)', big('DD02L', ['TABNAME', 'TABCLASS'], 'TABNAME', [...tabCands], "AS4LOCAL = 'A'")) || [] : [];
  const dbTabs = new Set((F.dd02l as Row[]).filter(r => /TRANSP|CLUSTER|POOL|VIEW/.test(r.TABCLASS)).map(r => r.TABNAME));
  for (const s of F.sources) { s.facts.reads = s.facts.reads.filter((t: string) => dbTabs.has(t)); s.facts.writes = s.facts.writes.filter((t: string) => dbTabs.has(t)); }

  // which segments were actually populated in live IDocs (EDID4 segment names of a recent sample)
  const docs = (F.edidc as Row[]).slice().sort((a, b) => b.DOCNUM.localeCompare(a.DOCNUM)).slice(0, 1500).map(r => r.DOCNUM);
  F.edid4Sample = docs.length;
  F.edid4 = docs.length ? await rd(c, `Segments in ${fmt(docs.length)} recent live IDocs (EDID4 segment names)`, big('EDID4', ['DOCNUM', 'SEGNAM'], 'DOCNUM', docs, '', 300)) || [] : [];
}

function analyzeSource(src: string, msgs: Set<string>, segs: Set<string>) {
  const code = src.split('\n').filter(l => !/^\*/.test(l)).map(l => l.replace(/".*$/, '')).join('\n').toUpperCase();
  const words = new Set(code.match(/[A-Z0-9_/]+/g) || []);
  return {
    msgs: [...msgs].filter(m => m && code.includes(`'${m}'`)),
    segs: [...segs].filter(s => words.has(s)),
    calls: uniq([...code.matchAll(/CALL\s+FUNCTION\s+'([A-Z0-9_/]+)'/g)].map(m => m[1])),
    reads: uniq([...code.matchAll(/\bFROM\s+([A-Z][A-Z0-9_/]{2,29})\b/g)].map(m => m[1])),
    writes: uniq([...code.matchAll(/\b(?:UPDATE|INSERT\s+INTO|MODIFY|INSERT)\s+([A-Z][A-Z0-9_/]{2,29})\b/g)].map(m => m[1])),
    lines: src.split('\n').length,
  };
}

// ---------- S/4HANA verification ----------
async function verifyS4(c: Ctx, F: any, ifs: Map<string, Iface>, segs: Map<string, Seg>, llm: ReLlm) {
  const S: any = { ok: !!c.s4 };
  if (!c.s4) return S;
  const I = [...ifs.values()];
  const msgs = uniq(I.map(f => f.mestyp)), bas = uniq(I.map(f => f.idoctyp)), cims = uniq(I.map(f => f.cimtyp));
  say(c, `Verifying message types, basic types and extensions in S/4HANA ${c.s4.label} (EDIMSG, EDBAS, EDCIM)...`);
  S.msg = await s4In(c, 'Message types (EDIMSG)', 'SELECT MESTYP, IDOCTYP, CIMTYP, RELEASED FROM EDIMSG', 'MESTYP', msgs);
  S.bas = await s4In(c, 'Basic types (EDBAS)', 'SELECT IDOCTYP, RELEASED FROM EDBAS', 'IDOCTYP', bas);
  S.cim = cims.length ? await s4In(c, 'Extensions (EDCIM)', 'SELECT CIMTYP, IDOCTYP FROM EDCIM', 'CIMTYP', cims) : [];
  S.syn = await s4In(c, 'Basic type syntax (IDOCSYN)', 'SELECT IDOCTYP, SEGTYP, MUSTFL FROM IDOCSYN', 'IDOCTYP', bas, '', 40);
  say(c, `Verifying ${fmt(segs.size)} segments and every field in S/4HANA (EDISEGMENT, EDSAPPL)...`);
  S.seg = await s4In(c, 'Segments (EDISEGMENT)', 'SELECT SEGTYP FROM EDISEGMENT', 'SEGTYP', [...segs.keys()]);
  S.fld = await s4In(c, 'Segment fields (EDSAPPL)', 'SELECT SEGTYP, FIELDNAME, ROLLNAME, EXPLENG FROM EDSAPPL', 'SEGTYP', [...segs.keys()], '', 120);
  const eccKeys = new Set([...segs.values()].flatMap(s => s.fields.map(f => `${s.seg}|${f.field}`)));
  const newRolls = uniq(((S.fld || []) as Row[]).filter(r => !isZ(r.SEGTYP) && !eccKeys.has(`${r.SEGTYP}|${r.FIELDNAME}`)).map(r => r.ROLLNAME));
  S.newT = new Map(((newRolls.length ? await s4In(c, 'Descriptions of fields that exist only in S/4HANA (DD04T)', 'SELECT ROLLNAME, DDTEXT FROM DD04T', 'ROLLNAME', newRolls, `DDLANGUAGE = '${c.lang}' AND AS4LOCAL = 'A'`) : []) || []).map(r => [r.ROLLNAME, r.DDTEXT]));
  say(c, 'Verifying inbound/outbound function modules and process codes in S/4HANA (TFDIR, TBD52, TEDE1)...');
  S.fm = await s4In(c, 'Function modules (TFDIR)', 'SELECT FUNCNAME FROM TFDIR', 'FUNCNAME', F.fms || []);
  // standard fields with the same data element as custom fields (candidate replacements only)
  const customRolls = uniq([...segs.values()].filter(s => s.custom).flatMap(s => s.fields.map(f => f.roll)).filter(r => r && !isZ(r)));
  S.cand = customRolls.length ? await s4In(c, 'Standard segment fields with the same data element as custom fields (EDSAPPL)', 'SELECT SEGTYP, FIELDNAME, ROLLNAME FROM EDSAPPL', 'ROLLNAME', customRolls, "SEGTYP NOT LIKE 'Z%' AND SEGTYP NOT LIKE 'Y%'", 100, 200000) : [];

  // released API / CDS / RAP candidates: proposed by AI, kept only when they exist in the connected S/4HANA
  const candIfs = I.filter(f => f.mestyp && (f.docs.length || f.out.length || f.inb.length || f.customMsg || f.customBas));
  const proposals = new Map<string, { odata: string[]; cds: string[]; bo: string[] }>();
  const sysI = 'You are an SAP S/4HANA integration architect. For each SAP IDoc message type, name SAP-delivered S/4HANA objects that cover the same business object: up to 2 OData API service technical names (e.g. API_..._SRV or OData V4 service binding names), up to 2 CDS view names (I_...), and up to 1 RAP business object behaviour definition name. Use exact technical names only. If you are not certain, return empty arrays. Return JSON only: {"<MESTYP>": {"odata": [], "cds": [], "bo": []}}.';
  for (let i = 0; i < candIfs.length; i += 60) {
    const batch = uniq(candIfs.slice(i, i + 60).map(f => f.mestyp)).map(m => { const f = candIfs.find(x => x.mestyp === m)!; return { MESTYP: m, description: f.msgText, basic_type: f.idoctyp, segments: f.segs.slice(0, 12).map(s => `${s} ${segs.get(s)?.text || ''}`.trim()) }; });
    try {
      const raw = await llm(sysI, JSON.stringify(batch), true);
      const j = JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim());
      const arr = (v: unknown, n: number) => (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []).map(x => String(x).toUpperCase().trim()).filter(Boolean).slice(0, n);
      const entries: [string, any][] = Array.isArray(j) ? j.map((x: any) => [String(x?.MESTYP || x?.mestyp || x?.message_type || ''), x]) : Object.entries<any>(j || {});
      for (const [k, v] of entries) if (k) proposals.set(k.toUpperCase(), { odata: arr(v?.odata, 2), cds: arr(v?.cds, 2), bo: arr(v?.bo, 1) });
      c.log.push({ SOURCE: `AI candidate S/4HANA APIs (batch ${i / 60 + 1})`, RESULT: `OK \u2014 ${fmt(entries.length)} message types (verified live below)`, MS: 0 });
    } catch (e) { c.log.push({ SOURCE: `AI candidate S/4HANA APIs (batch ${i / 60 + 1})`, RESULT: `ERROR \u2014 ${errText(e).slice(0, 150)}`, MS: 0 }); }
  }
  const odata = uniq([...proposals.values()].flatMap(p => p.odata)).filter(n => /^[A-Z0-9_/]{3,40}$/.test(n));
  const cds = uniq([...proposals.values()].flatMap(p => p.cds)).filter(n => /^[A-Z0-9_/]{3,40}$/.test(n));
  const bo = uniq([...proposals.values()].flatMap(p => p.bo)).filter(n => /^[A-Z0-9_/]{3,40}$/.test(n));
  S.proposed = odata.length + cds.length + bo.length;
  const ars = cds.length + bo.length ? await s4In(c, 'API release states of CDS views / RAP BOs (ARS_W_API_STATE)', 'SELECT OBJECT_TYPE, OBJECT_ID, RELEASE_STATE, COMPATIBILITY_CONTRACT FROM ARS_W_API_STATE', 'OBJECT_ID', [...cds, ...bo]) || [] : [];
  const tadir = cds.length + bo.length + odata.length ? await s4In(c, 'Repository objects (TADIR DDLS/BDEF/SRVB)', "SELECT OBJECT, OBJ_NAME FROM TADIR", 'OBJ_NAME', [...cds, ...bo, ...odata], "PGMID = 'R3TR' AND OBJECT IN ('DDLS', 'BDEF', 'SRVB', 'SRVD')") || [] : [];
  let iwsv: Row[] = [];
  if (odata.length) {
    const t0 = Date.now();
    try {
      for (let i = 0; i < odata.length; i += 30) iwsv.push(...await s4Raw(c, `SELECT OBJ_NAME FROM TADIR WHERE PGMID = 'R3TR' AND OBJECT = 'IWSV' AND ( ${odata.slice(i, i + 30).map(n => `OBJ_NAME LIKE '${n.replace(/'/g, "''")} %'`).join(' OR ')} )`, 5000));
      c.log.push({ SOURCE: `S/4HANA ${c.s4.label}: OData services (TADIR IWSV)`, RESULT: `OK \u2014 ${fmt(iwsv.length)} rows`, MS: Date.now() - t0 });
    } catch (e) { iwsv = []; c.log.push({ SOURCE: `S/4HANA ${c.s4.label}: OData services (TADIR IWSV)`, RESULT: `ERROR \u2014 ${errText(e).slice(0, 180)}`, MS: Date.now() - t0 }); }
  }
  const gw = odata.length ? await s4In(c, 'Gateway service registry (/IWFND/I_MED_SRH)', 'SELECT SERVICE_NAME, IS_ACTIVE FROM /IWFND/I_MED_SRH', 'SERVICE_NAME', odata) || [] : [];
  const arsBy = new Map(ars.map(r => [`${r.OBJECT_TYPE}|${r.OBJECT_ID}`, r]));
  const tadirSet = new Set(tadir.map(r => `${r.OBJECT}|${r.OBJ_NAME}`));
  const iwsvSet = new Set(iwsv.map(r => r.OBJ_NAME.split(/\s+/)[0]));
  const gwBy = new Map(gw.map(r => [r.SERVICE_NAME, r]));
  const state = (type: string, name: string) => { const a = arsBy.get(`${type}|${name}`); return a ? `${a.RELEASE_STATE}${a.COMPATIBILITY_CONTRACT ? ` (${a.COMPATIBILITY_CONTRACT})` : ''}` : 'no release state recorded'; };
  const verifiedCds = new Set<string>();
  S.verified = 0;
  for (const f of I) {
    const p = proposals.get(f.mestyp);
    if (!p) continue;
    for (const n of p.odata) {
      if (iwsvSet.has(n)) f.api.push({ kind: 'OData service', name: n, state: gwBy.get(n) ? `registered in Gateway${gwBy.get(n)!.IS_ACTIVE === 'A' ? ' (active)' : ''}` : 'exists (TADIR IWSV), not registered in Gateway' });
      else if (tadirSet.has(`SRVB|${n}`)) f.api.push({ kind: 'OData service binding', name: n, state: 'exists (TADIR SRVB)' });
    }
    for (const n of p.cds) if (tadirSet.has(`DDLS|${n}`) || arsBy.has(`DDLS|${n}`)) { f.api.push({ kind: 'CDS view', name: n, state: state('DDLS', n) }); verifiedCds.add(n); }
    for (const n of p.bo) if (tadirSet.has(`BDEF|${n}`) || arsBy.has(`BDEF|${n}`)) f.api.push({ kind: 'RAP business object', name: n, state: state('BDEF', n) });
    S.verified += f.api.length;
  }
  // CDS fields with the same data element as the IDoc field (candidate only)
  S.cdsFieldsByRoll = new Map<string, string[]>();
  S.cdsOfMsg = new Map<string, string[]>(I.map(f => [f.mestyp, f.api.filter(a => a.kind === 'CDS view').map(a => a.name)]));
  if (verifiedCds.size) {
    const dep = await s4In(c, 'CDS SQL views (DDLDEPENDENCY)', 'SELECT DDLNAME, OBJECTNAME FROM DDLDEPENDENCY', 'DDLNAME', [...verifiedCds], "STATE = 'A'") || [];
    const views = uniq([...dep.map(r => r.OBJECTNAME), ...verifiedCds]);
    const dd03 = await s4In(c, 'CDS view fields (DD03L)', 'SELECT TABNAME, FIELDNAME, ROLLNAME FROM DD03L', 'TABNAME', views, "AS4LOCAL = 'A'", 100) || [];
    const ddlOf = new Map(dep.map(r => [r.OBJECTNAME, r.DDLNAME]));
    S.cdsFields = dd03.filter(r => r.ROLLNAME && !r.FIELDNAME.startsWith('.')).map(r => ({ cds: ddlOf.get(r.TABNAME) || r.TABNAME, field: r.FIELDNAME, roll: r.ROLLNAME }));
  } else S.cdsFields = [];
  return S;
}

// ---------- analysis ----------
function buildSegments(c: Ctx, F: any): Map<string, Seg> {
  const segT = new Map((F.segT as Row[]).map(r => [r.SEGTYP, r.DESCRP]));
  const segA = new Map((F.edisegment as Row[]).map(r => [r.SEGTYP, r]));
  const vrs = group(F.edsvrs as Row[], r => r.SEGTYP);
  const d4l = new Map((F.dd04l as Row[]).map(r => [r.ROLLNAME, r]));
  const d4t = new Map((F.dd04t as Row[]).map(r => [r.ROLLNAME, r.DDTEXT]));
  const segs = new Map<string, Seg>();
  for (const s of F.segSet as string[]) {
    const v = (vrs.get(s) || []).sort((a, b) => b.SEGVRS.localeCompare(a.SEGVRS))[0];
    const a = segA.get(s);
    segs.set(s, { seg: s, text: segT.get(s) || '', custom: isZ(s), presp: a?.PRESP || '', credate: a?.CREDATE || '', def: v?.SEGNAM || '', released: v?.RELEASED || '', fields: [], inS4: null, code: new Set(((F.segCode as Map<string, Row[]>).get(s) || []).map(r => r.INCLUDE)), usedBy: new Set(), s4New: [] });
  }
  for (const r of F.edsappl as Row[]) {
    const s = segs.get(r.SEGTYP);
    if (!s) continue;
    const l = d4l.get(r.ROLLNAME);
    const code = (F.fieldCode as Map<string, Set<string>>).get(`${r.SEGTYP}-${r.FIELDNAME}`);
    s.fields.push({ seg: r.SEGTYP, field: r.FIELDNAME, pos: Number(r.POS) || 0, roll: r.ROLLNAME, extLen: Number(r.EXPLENG) || 0, dom: l?.DOMNAME || '', dtype: l?.DATATYPE || '', len: l ? String(Number(l.LENG) || 0) : '', dec: l ? String(Number(l.DECIMALS) || 0) : '', text: d4t.get(r.ROLLNAME) || '', custom: s.custom || isZ(r.ROLLNAME), code: code ? [...code] : [], s4Status: '', s4Detail: '', candidate: '', api: '', rec: '' });
  }
  for (const s of segs.values()) s.fields.sort((a, b) => a.pos - b.pos);
  return segs;
}

function analyze(c: Ctx, F: any, ifs: Map<string, Iface>, segs: Map<string, Seg>, S: any) {
  const msgT = new Map((F.msgT as Row[]).map(r => [r.MESTYP, r.DESCRP]));
  const basT = new Map((F.basT as Row[]).map(r => [r.IDOCTYP, r.DESCRP]));
  const cimT = new Map((F.cimT as Row[]).map(r => [r.CIMTYP, r.DESCRP]));
  const synBy = group(F.idocsyn as Row[], r => r.IDOCTYP);
  const cimBy = group(F.cimsyn as Row[], r => r.CIMTYP);
  const portT = new Map((F.ediport as Row[]).map(r => [r.PORT, r.PORTTYP]));
  const portText = (p: string) => (F.portTypeT as Map<string, string>).get(portT.get(p) || '') || portT.get(p) || '';
  for (const f of ifs.values()) {
    f.msgText = msgT.get(f.mestyp) || ''; f.basText = basT.get(f.idoctyp) || ''; f.cimText = cimT.get(f.cimtyp) || '';
    f.segs = uniq([...(synBy.get(f.idoctyp) || []).map(r => r.SEGTYP), ...(cimBy.get(f.cimtyp) || []).map(r => r.SEGTYP)]);
    for (const s of f.segs) segs.get(s)?.usedBy.add(f.mestyp || f.idoctyp);
    const partnerTypes = uniq([...f.out.map(r => r.RCVPRT), ...f.inb.map(r => r.SNDPRT), ...f.docs.map(d => d.DIRECT === '1' ? d.RCVPRT : d.SNDPRT)]);
    const portTexts = uniq(f.out.map(r => portText(r.RCVPOR)));
    f.external = partnerTypes.some(t => t && t !== 'LS') || portTexts.some(t => /file|xml|http/i.test(t));
  }
  // custom programs creating IDocs for a message type (literal in the source) = outbound trigger evidence
  for (const s of F.sources as any[]) for (const m of s.facts.msgs) for (const f of ifs.values()) if (f.mestyp === m && s.kind.startsWith('Program')) f.triggers.push(`Custom program ${s.name} (${s.kind.replace('Program calling ', 'calls ')})`);

  // field-level S/4 verification
  const s4Seg = S.seg ? new Set((S.seg as Row[]).map(r => r.SEGTYP)) : null;
  const s4Fld = S.fld ? group(S.fld as Row[], r => r.SEGTYP) : null;
  const candBy = group((S.cand || []) as Row[], r => r.ROLLNAME);
  const s4SynBy = S.syn ? group(S.syn as Row[], r => r.IDOCTYP) : null;
  const cdsByRoll = group((S.cdsFields || []) as { cds: string; field: string; roll: string }[], r => r.roll);
  const segIfs = new Map<string, Iface[]>();
  for (const f of ifs.values()) for (const s of f.segs) { if (!segIfs.has(s)) segIfs.set(s, []); segIfs.get(s)!.push(f); }
  for (const s of segs.values()) {
    const users = segIfs.get(s.seg) || [];
    const used = users.some(f => f.docs.length > 0) || s.code.size > 0;
    if (s4Seg) s.inS4 = s4Seg.has(s.seg);
    const s4f = new Map(((s4Fld?.get(s.seg)) || []).map(r => [r.FIELDNAME, r]));
    const cdsNames = new Set(users.flatMap(f => (S.cdsOfMsg?.get(f.mestyp) || []) as string[]));
    for (const fl of s.fields) {
      // API/CDS candidate: same data element in a verified CDS view of the same business object (never assumed equal)
      const api = (cdsByRoll.get(fl.roll) || []).filter(x => cdsNames.has(x.cds)).slice(0, 2).map(x => `${x.cds}.${x.field}`);
      fl.api = api.length ? `${api.join(', ')} (same data element ${fl.roll}) \u2014 Requires Validation` : '';
      if (!s4Seg || !s4Fld) { fl.s4Status = 'Requires Validation'; fl.s4Detail = 'S/4HANA repository not available for verification'; fl.rec = REC.RV; continue; }
      const t = s4f.get(fl.field);
      if (t) {
        const same = t.ROLLNAME === fl.roll && Number(t.EXPLENG) === fl.extLen;
        fl.s4Status = s.custom ? 'Verified \u2014 exists in S/4HANA (customer object)' : same ? 'Verified \u2014 identical' : 'Verified \u2014 changed';
        fl.s4Detail = same ? `${s.seg}-${fl.field} (${t.ROLLNAME}, length ${Number(t.EXPLENG)})` : `S/4HANA ${s.seg}-${fl.field}: data element ${t.ROLLNAME || '\u2014'}, length ${Number(t.EXPLENG)} (ECC ${fl.roll || '\u2014'}, ${fl.extLen})`;
        fl.rec = s.custom ? REC.EXTEND : same ? REC.RETAIN : REC.ADAPT;
        continue;
      }
      if (!s.custom) {
        fl.s4Status = s.inS4 ? 'Verified \u2014 field not in S/4HANA segment' : 'Verified \u2014 segment not in S/4HANA';
        fl.s4Detail = s.inS4 ? `Segment ${s.seg} exists in S/4HANA without field ${fl.field}` : `Segment ${s.seg} is not defined in S/4HANA`;
        fl.rec = REC.ADAPT;
        continue;
      }
      fl.s4Status = 'Verified \u2014 not in S/4HANA';
      fl.s4Detail = `Custom segment ${s.seg} is not defined in S/4HANA`;
      // candidate standard field with the same data element, preferring segments of the same basic type in S/4HANA
      const baseSegs = new Set(users.flatMap(f => ((s4SynBy?.get(f.idoctyp)) || []).map(r => r.SEGTYP)));
      const cands = (fl.roll && !isZ(fl.roll) ? candBy.get(fl.roll) || [] : []).slice().sort((a, b) => Number(baseSegs.has(b.SEGTYP)) - Number(baseSegs.has(a.SEGTYP)) || a.SEGTYP.localeCompare(b.SEGTYP));
      if (cands.length) {
        fl.candidate = `${cands.slice(0, 3).map(x => `${x.SEGTYP}-${x.FIELDNAME}`).join(', ')}${cands.length > 3 ? ` (+${cands.length - 3})` : ''} \u2014 same data element ${fl.roll}${baseSegs.has(cands[0].SEGTYP) ? ', same basic type' : ''}; Requires Validation`;
        fl.rec = REC.REPLACE;
      } else fl.rec = used ? REC.EXTEND : REC.RETIRE;
    }
    if (s.inS4 && !s.custom) {
      const ecc = new Set(s.fields.map(x => x.field));
      s.s4New = [...s4f.values()].filter(r => !ecc.has(r.FIELDNAME)).map(r => ({ field: r.FIELDNAME, roll: r.ROLLNAME, len: Number(r.EXPLENG) || 0, text: (S.newT as Map<string, string> | undefined)?.get(r.ROLLNAME) || '' }));
    }
  }

  // interface-level S/4 verification and recommendation
  const s4MsgBy = S.msg ? group(S.msg as Row[], r => r.MESTYP) : null;
  const s4Bas = S.bas ? new Set((S.bas as Row[]).map(r => r.IDOCTYP)) : null;
  const s4Cim = S.cim ? new Set((S.cim as Row[]).map(r => r.CIMTYP)) : null;
  const s4Fm = S.fm ? new Set((S.fm as Row[]).map(r => r.FUNCNAME)) : null;
  for (const f of ifs.values()) {
    const fields = f.segs.flatMap(s => segs.get(s)?.fields || []);
    if (s4MsgBy) {
      const rows = s4MsgBy.get(f.mestyp) || [];
      f.s4.msg = !f.mestyp ? null : rows.length > 0;
      f.s4.pair = !f.idoctyp ? null : (s4Bas?.has(f.idoctyp) ?? false) && (!f.mestyp || rows.some(r => r.IDOCTYP === f.idoctyp));
      const stem = f.idoctyp.replace(/\d+$/, ''), num = (t: string) => Number((t.match(/(\d+)$/) || [])[1] || 0);
      const newest = rows.filter(r => !r.CIMTYP && !isZ(r.IDOCTYP) && r.IDOCTYP.replace(/\d+$/, '') === stem).sort((a, b) => num(b.IDOCTYP) - num(a.IDOCTYP))[0];
      f.s4.newest = newest && num(newest.IDOCTYP) > num(f.idoctyp) ? `${newest.IDOCTYP} (release ${newest.RELEASED})` : '';
      f.s4.cim = f.cimtyp ? (s4Cim?.has(f.cimtyp) ?? null) : null;
      const s4Segs = new Set(((s4SynBy?.get(f.idoctyp)) || []).map(r => r.SEGTYP));
      f.s4.segMissing = f.s4.pair ? (synBy.get(f.idoctyp) || []).map(r => r.SEGTYP).filter(s => !s4Segs.has(s)) : [];
      f.s4.fldChanged = fields.filter(x => x.s4Status === 'Verified \u2014 changed').length;
      f.s4.fldMissing = fields.filter(x => /not in S\/4HANA/.test(x.s4Status) && !x.custom).length;
      f.s4.fldNew = f.segs.reduce((n, s) => n + (segs.get(s)?.s4New.length || 0), 0);
      f.s4.fmMissing = s4Fm ? [...f.inFms, ...f.outFms].filter(fm => !s4Fm.has(fm)) : [];
    }
    const traffic = f.docs.length, profiles = f.out.length + f.inb.length;
    const custom = f.customMsg || f.customBas;
    const customFields = fields.filter(x => x.custom);
    const errors = f.docs.filter(d => isErrorStatus(d.STATUS)).length;
    const verifiedApi = f.api.filter(a => /RELEASED|registered|exists/.test(a.state));
    if (!traffic && !profiles) { f.rec = REC.RETIRE; f.why = `No partner profile for this message type / basic type and no IDoc in the last ${c.months} months (EDP13/EDP21/EDIDC).`; }
    else if (custom) {
      if (!traffic) { f.rec = REC.RETIRE; f.why = `Custom IDoc with ${profiles} partner profile(s) but no IDoc in the last ${c.months} months \u2014 confirm with the business before retiring (Requires Validation).`; }
      else if (verifiedApi.length) { f.rec = REC.REPLACE; f.why = `${fmt(traffic)} IDocs in the window; S/4HANA object(s) verified live: ${verifiedApi.map(a => `${a.kind} ${a.name}`).join(', ')}. Field mapping to the API Requires Validation.`; }
      else if (f.external) { f.rec = REC.BTP; f.why = `${fmt(traffic)} IDocs in the window with external partners/ports; no released S/4HANA API verified \u2014 re-platform the mapping on SAP Integration Suite.`; }
      else { f.rec = REC.EXTEND; f.why = `${fmt(traffic)} IDocs in the window; no standard S/4HANA equivalent verified \u2014 re-create the custom IDoc in S/4HANA.`; }
    } else if (!c.s4 || f.s4.msg === null && f.s4.pair === null) { f.rec = REC.RV; f.why = 'S/4HANA repository not available for verification.'; }
    else if (f.s4.msg === false || f.s4.pair === false) { f.rec = REC.ADAPT; f.why = f.s4.msg === false ? `Message type ${f.mestyp} is not defined in S/4HANA ${c.s4.label}.` : `Basic type ${f.idoctyp} is not assigned to ${f.mestyp} in S/4HANA ${c.s4.label}.`; }
    else if (f.customExt) {
      const repl = customFields.filter(x => x.rec === REC.REPLACE).length;
      f.rec = repl && repl === customFields.length ? REC.REPLACE : REC.EXTEND;
      f.why = `Custom extension ${f.cimtyp} (${customFields.length} custom fields; ${repl} with a standard S/4HANA field candidate). Extension ${f.s4.cim ? 'exists' : 'does not exist'} in S/4HANA.`;
    } else if (f.s4.segMissing.length || f.s4.fldChanged || f.s4.fldMissing || f.s4.fmMissing.length) {
      f.rec = REC.ADAPT;
      f.why = [f.s4.segMissing.length ? `${f.s4.segMissing.length} segment(s) not in S/4HANA basic type` : '', f.s4.fldChanged ? `${f.s4.fldChanged} field(s) changed` : '', f.s4.fldMissing ? `${f.s4.fldMissing} field(s) missing` : '', f.s4.fmMissing.length ? `function module(s) not in S/4HANA: ${f.s4.fmMissing.join(', ')}` : ''].filter(Boolean).join('; ') + '.';
    } else { f.rec = REC.RETAIN; f.why = `Message type, basic type, ${fmt(f.segs.length)} segments and ${fmt(fields.length)} fields verified identical in S/4HANA${f.s4.newest ? `; newer basic type available: ${f.s4.newest}` : ''}.`; }
    f.risk = (custom && traffic) || f.s4.fmMissing.length || f.s4.msg === false || (errors && traffic && errors / traffic > 0.2) ? 'High' : (f.rec === REC.ADAPT || f.rec === REC.EXTEND || f.customExt || f.rec === REC.BTP) ? 'Medium' : 'Low';
  }
}

const ERROR_STATUSES = new Set(['02', '04', '05', '20', '22', '25', '26', '27', '29', '51', '52', '56', '60', '61', '63', '65', '66', '69']);
const isErrorStatus = (s: string) => ERROR_STATUSES.has(s);

// ---------- test cases ----------
type TC = { ID: string; INTERFACE: string; PHASE: string; CATEGORY: string; SCENARIO: string; STEPS: string; EXPECTED: string; EVIDENCE: string; PRIORITY: string };
function testCases(c: Ctx, F: any, ifs: Map<string, Iface>, segs: Map<string, Seg>): TC[] {
  const out: TC[] = [];
  const stT = new Map((F.teds2 as Row[]).map(r => [r.STATUS, r.DESCRP]));
  const tbda2 = new Map((F.tbda2 as Row[]).map(r => [r.MESTYP, r.ACTIVE]));
  const tbd05 = group(F.tbd05 as Row[], r => r.MESTYP);
  let n = 0;
  const active = [...ifs.values()].filter(f => f.docs.length || ((f.customMsg || f.customBas) && (f.out.length || f.inb.length)));
  for (const f of active.sort((a, b) => b.docs.length - a.docs.length)) {
    n++;
    const id = `IDOC-${String(n).padStart(3, '0')}`;
    const name = `${f.mestyp || '\u2014'} / ${f.idoctyp}${f.cimtyp ? ` + ${f.cimtyp}` : ''}`;
    const fields = f.segs.flatMap(s => segs.get(s)?.fields || []);
    const must = (F.idocsyn as Row[]).filter(r => r.IDOCTYP === f.idoctyp && r.MUSTFL === 'X').map(r => r.SEGTYP);
    const st = countBy(f.docs, d => d.STATUS);
    const stTxt = [...st.entries()].sort((a, b) => b[1] - a[1]).map(([s, k]) => `${s} ${stT.get(s) || ''} (${k})`.replace(/\s+/g, ' ')).join('; ');
    const errs = f.docs.filter(d => isErrorStatus(d.STATUS));
    const dirs = uniq(f.docs.map(d => d.DIRECT === '1' ? 'Outbound' : 'Inbound').concat(f.out.length ? ['Outbound'] : [], f.inb.length ? ['Inbound'] : []));
    const prio = f.customMsg || f.customBas || errs.length ? 'P1' : 'P2';
    const last = f.docs.slice().sort((a, b) => b.DOCNUM.localeCompare(a.DOCNUM))[0];
    const partners = uniq([...f.out.map(r => `${r.RCVPRT} ${r.RCVPRN}`), ...f.inb.map(r => `${r.SNDPRT} ${r.SNDPRN}`)]);
    const t = (k: string, phase: string, cat: string, scen: string, steps: string[], exp: string, ev: string, p = prio) => out.push({ ID: `${id}-${k}`, INTERFACE: name, PHASE: phase, CATEGORY: cat, SCENARIO: scen, STEPS: steps.map((s, i) => `${i + 1}. ${s}`).join(' '), EXPECTED: exp, EVIDENCE: ev, PRIORITY: p });
    t('PRE-01', 'Pre-Migration', 'Field reconciliation', `Baseline the ${name} structure`, ['Export the basic type / extension documentation (WE60) from ECC.', 'Compare segment and field lists with this report.'], `${fmt(f.segs.length)} segments and ${fmt(fields.length)} fields match the baseline.`, `IDOCSYN/CIMSYN ${fmt(f.segs.length)} segments; EDSAPPL ${fmt(fields.length)} fields.`);
    t('PRE-02', 'Pre-Migration', 'Partner profile validation', `Baseline partner profiles and ports for ${f.mestyp || f.idoctyp}`, ['Export partner profiles (WE20) and ports (WE21).', 'Record logical system / partner names that must be renamed for S/4HANA.'], `All ${fmt(partners.length)} partner(s) documented with port and process code.`, partners.length ? `EDP13/EDP21: ${list(partners, 6)}` : 'No partner profile in ECC.');
    if (errs.length) t('PRE-03', 'Pre-Migration', 'Error handling', `Clear the IDoc error backlog for ${f.mestyp}`, ['List error IDocs in BD87/WE02.', 'Reprocess or close each IDoc before cutover.'], 'No IDoc in error status remains open at cutover.', `${fmt(errs.length)} of ${fmt(f.docs.length)} IDocs in error status in the window (${uniq(errs.map(e => e.STATUS)).join(', ')}).`, 'P1');
    if (last) t('PRE-04', 'Pre-Migration', 'Regression baseline', `Capture a reference IDoc for ${f.mestyp}`, [`Save IDoc ${unpad(last.DOCNUM)} (WE02) as a test reference.`, 'Keep the data for the post-migration comparison (WE19).'], 'Reference IDoc available for replay in S/4HANA.', `Latest IDoc ${unpad(last.DOCNUM)} on ${fd(last.CREDAT)}, status ${last.STATUS}.`, 'P3');
    const chg = fields.filter(x => /changed|not in S\/4HANA|Requires/.test(x.s4Status)).length;
    t('POST-01', 'Post-Migration', 'Field reconciliation', `Reconcile ${name} fields in S/4HANA`, ['Replay the reference IDoc in S/4HANA (WE19).', 'Compare each field value with ECC.', 'Check fields flagged changed / not in S/4HANA in this report.'], 'All mapped fields carry identical values; changed fields follow the S/4HANA definition.', `${fmt(fields.length)} fields; ${fmt(chg)} flagged changed / not in S/4HANA / to validate; ${fmt(f.s4.fldNew)} new S/4HANA fields.`);
    t('POST-02', 'Post-Migration', 'Segment validation', `Validate mandatory and custom segments of ${name}`, ['Post a test IDoc without each mandatory segment (expect syntax error).', 'Post a complete IDoc (expect success).'], 'Mandatory segments enforced; custom segments accepted.', `Mandatory segments: ${list(must, 6) || 'none'}${f.s4.segMissing.length ? `; not in S/4HANA basic type: ${list(f.s4.segMissing, 5)}` : ''}.`);
    for (const d of dirs) {
      if (d === 'Inbound') t('POST-03I', 'Post-Migration', 'Inbound processing', `Inbound processing of ${f.mestyp}`, ['Send a test IDoc from the partner system.', `Check process code ${list(f.procIn, 3) || '(from partner profile)'} and function module ${list(f.inFms, 3) || '(not resolved)'}.`], 'IDoc reaches status 53 and the application document is created.', `EDP21/TBD52: ${list(f.procIn, 3) || '\u2014'} \u2192 ${list(f.inFms, 3) || '\u2014'}${f.s4.fmMissing.length ? `; not in S/4HANA: ${f.s4.fmMissing.join(', ')}` : ''}.`);
      else t('POST-03O', 'Post-Migration', 'Outbound processing', `Outbound processing of ${f.mestyp}`, ['Trigger the outbound IDoc (output type / change pointer / program).', `Check port ${list(uniq(f.out.map(r => r.RCVPOR)), 3) || '(n/a)'} and output mode.`], 'IDoc reaches status 03 (passed to port) / 12 and arrives at the receiver.', `EDP13 ports ${list(uniq(f.out.map(r => r.RCVPOR)), 3) || '\u2014'}; process codes ${list(f.procOut, 3) || '\u2014'}.`);
    }
    t('POST-04', 'Post-Migration', 'Status monitoring', `Monitor ${f.mestyp} status flow`, ['Monitor IDocs in WE02/BD87 for the first business days.', 'Compare the status distribution with ECC.'], 'Status distribution matches ECC with no unexpected errors.', stTxt ? `ECC statuses in the window: ${stTxt}.` : 'No ECC IDoc in the window.', 'P2');
    if (errs.length) { const e = errs[0]; t('POST-05', 'Post-Migration', 'Error handling', `Error handling for ${f.mestyp}`, ['Post an IDoc with the data error observed in ECC.', 'Check status, message and reprocessing (BD87).'], 'Error status and message are raised and the IDoc can be reprocessed.', `ECC error example: IDoc ${unpad(e.DOCNUM)} status ${e.STATUS} ${stT.get(e.STATUS) || ''}.`); }
    const trig = uniq([...f.ctl.map(r => `output type ${r.KAPPL}/${r.KSCHL}`), tbda2.get(f.mestyp) === 'X' ? 'change pointers active (TBDA2)' : '', (tbd05.get(f.mestyp) || []).length ? `ALE model ${list(uniq((tbd05.get(f.mestyp) || []).map(r => `${r.SNDSYSTEM}\u2192${r.RCVSYSTEM}`)), 3)}` : '', ...f.triggers]);
    t('POST-06', 'Post-Migration', 'End-to-end', `End-to-end business flow for ${f.mestyp}`, ['Create the business transaction that triggers the interface.', 'Follow the IDoc to the partner and back (if any).', `Verify the application object ${list(f.applObj, 3) || ''}.`.trim()], 'Business document flows end to end with the same result as ECC.', `Triggers: ${trig.join('; ') || 'not determinable from configuration'}.`);
  }
  // configured interfaces without live traffic: one regression check each
  for (const f of [...ifs.values()].filter(x => !active.includes(x) && (x.out.length || x.inb.length))) {
    n++;
    out.push({ ID: `IDOC-${String(n).padStart(3, '0')}-REG`, INTERFACE: `${f.mestyp} / ${f.idoctyp || '\u2014'}`, PHASE: 'Post-Migration', CATEGORY: 'Configuration regression', SCENARIO: `Partner profile of ${f.mestyp} migrated and usable`, STEPS: '1. Check partner profile and port in S/4HANA (WE20/WE21). 2. Send one test IDoc (WE19).', EXPECTED: 'Configuration complete; test IDoc processed or the interface is formally retired.', EVIDENCE: `${f.out.length} outbound / ${f.inb.length} inbound profile(s); no IDoc in the last ${c.months} months.`, PRIORITY: 'P3' });
  }
  return out;
}

// ---------- document ----------
const FILL: Record<string, string> = { [REC.RETAIN]: 'E2EFDA', [REC.REPLACE]: 'DDEBF7', [REC.ADAPT]: 'FFF2CC', [REC.EXTEND]: 'FCE4D6', [REC.BTP]: 'E4DFEC', [REC.RETIRE]: 'EDEDED', [REC.RV]: 'F8CBAD' };
const recCell = (r: string): DocCell => ({ text: r, fill: FILL[r], bold: true });
const statusCell = (s: string): DocCell => ({ text: s, fill: /identical|exists in S\/4HANA/.test(s) ? 'E2EFDA' : /changed|new/.test(s) ? 'FFF2CC' : /not in S\/4HANA/.test(s) ? 'FCE4D6' : /Requires/.test(s) ? 'F8CBAD' : undefined });
const riskCell = (r: string): DocCell => ({ text: r, fill: r === 'High' ? 'F8CBAD' : r === 'Medium' ? 'FFF2CC' : 'E2EFDA', bold: true });
const prioCell = (p: string): DocCell => ({ text: p, fill: p === 'P1' ? 'F8CBAD' : p === 'P2' ? 'FFF2CC' : 'E2EFDA', bold: true });

function renderDoc(c: Ctx, F: any, ifs: Map<string, Iface>, segs: Map<string, Seg>, S: any, tcs: TC[], risks: any[], roadmap: any[]): DocBlock[] {
  const B: DocBlock[] = [];
  const I = [...ifs.values()].sort((a, b) => b.docs.length - a.docs.length || a.mestyp.localeCompare(b.mestyp));
  const allFields = [...segs.values()].flatMap(s => s.fields);
  const recs = countBy(I, f => f.rec);
  const st = countBy(allFields, f => f.s4Status);
  const customIfs = I.filter(f => f.customMsg || f.customBas || f.customExt);
  const stamp = `${c.sys}, read ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const s4l = c.s4 ? `S/4HANA ${c.s4.label}` : 'no S/4HANA system';
  const portT = new Map((F.ediport as Row[]).map(r => [r.PORT, r.PORTTYP]));
  const portText = (p: string) => { const t = portT.get(p); return t ? `${(F.portTypeT as Map<string, string>).get(t) || t}` : ''; };
  const lsT = new Map((F.tbdlst as Row[]).map(r => [r.LOGSYS, r.STEXT]));
  const kuT = new Map((F.kna1 as Row[]).map(r => [r.KUNNR, r.NAME1]));
  const liT = new Map((F.lfa1 as Row[]).map(r => [r.LIFNR, r.NAME1]));
  const pName = (t: string, n: string) => (t === 'LS' ? lsT.get(n) : t === 'KU' ? kuT.get(n) : t === 'LI' ? liT.get(n) : '') || '';
  const stT = new Map((F.teds2 as Row[]).map(r => [r.STATUS, r.DESCRP]));

  B.push({ kind: 'title', text: REPORT_TITLE });
  B.push({ kind: 'subtitle', text: `Source: ${c.sys}${F.info.RFCSAPRL ? ` (SAP_BASIS ${F.info.RFCSAPRL}, ${F.info.RFCDBSYS || ''})` : ''} \u2014 Target verification: ${s4l}` });
  B.push({ kind: 'p', runs: [{ text: 'Scope: ', bold: true }, F.named ? `IDoc objects named in the request (${[...F.namedMsg, ...F.namedBas, ...F.namedCim].join(', ')}).` : `All message types with partner profiles, live IDoc traffic in the last ${c.months} months (since ${fd(c.from)}) or custom (Z*/Y*) definitions.`] });
  B.push({ kind: 'p', runs: [{ text: 'Evidence: ', bold: true }, `read-only live discovery (${stamp}). Every object, segment and field in this report was read from the live ECC repository; every S/4HANA statement was verified in ${s4l}. Anything that could not be verified is marked Requires Validation. No data was changed.`] });
  if (F.notFound.length) B.push({ kind: 'p', runs: [{ text: 'Requested objects not found in the live ECC: ', bold: true, color: 'C00000' }, `${F.notFound.join(', ')} (checked in EDMSG, EDBAS and EDCIM). They are not part of this report.`] });
  B.push({ kind: 'h2', text: 'Contents' });
  B.push({ kind: 'bullets', items: ['1. Executive Summary and IDoc Inventory', '2. Standard vs Custom IDoc Analysis', '3. Complete Segment and Field-Level Mapping Tables', '4. ECC Field \u2192 S/4HANA Standard Field Mapping', '5. Custom Fields and Fit-to-Standard Recommendations', '6. Custom Message Types and Processing Logic', '7. Sender/Receiver and Partner Profile Analysis', '8. Integration Dependencies and Architecture', '9. S/4HANA Compatibility and Migration Risks', '10. BTP/Integration Suite Modernization Opportunities', '11. Pre/Post Migration Test Cases', '12. Prioritized Remediation Roadmap', 'Appendix A. Recommendation rules', 'Appendix B. Sources read'] });

  // 1
  B.push({ kind: 'h1', text: '1. Executive Summary and IDoc Inventory' });
  const traffic = I.reduce((s, f) => s + f.docs.length, 0);
  B.push({ kind: 'bullets', items: [
    `${fmt(uniq(I.map(f => f.mestyp)).length)} message types, ${fmt(uniq(I.map(f => f.idoctyp)).length)} basic types and ${fmt(uniq(I.map(f => f.cimtyp)).length)} extensions in scope (${fmt(I.length)} message type / basic type / extension combinations).`,
    `${fmt(segs.size)} segments (${fmt([...segs.values()].filter(s => s.custom).length)} custom) with ${fmt(allFields.length)} fields (${fmt(allFields.filter(f => f.custom).length)} custom) reverse-engineered from EDSAPPL and the data dictionary.`,
    `${fmt(I.reduce((s, f) => s + f.out.length, 0))} outbound and ${fmt(I.reduce((s, f) => s + f.inb.length, 0))} inbound partner profile entries; ${fmt(traffic)} IDocs in the last ${c.months} months (${fmt(I.filter(f => f.docs.length).length)} interfaces with traffic).`,
    `S/4HANA field verification (${s4l}): ${[...st.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${fmt(v)}`).join('; ')}.`,
    `Interface recommendations: ${[...recs.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${fmt(v)}`).join(', ')}.`,
    `Custom processing: ${fmt(F.fms.filter(isZ).length)} custom IDoc function modules, ${fmt(uniq((F.cross as Row[]).map(r => r.INCLUDE)).length)} custom programs calling IDoc APIs, ${fmt(F.exits.length)} customer exits in active projects, ${fmt(F.badis.length)} customer BAdI implementations related to IDoc/ALE, ${fmt([...(F.segCode as Map<string, Row[]>).keys()].length)} segments used in custom code.`,
    `Risks: ${fmt(risks.filter(r => r.SEVERITY === 'High').length)} high, ${fmt(risks.filter(r => r.SEVERITY === 'Medium').length)} medium, ${fmt(risks.filter(r => r.SEVERITY === 'Low').length)} low. Test cases: ${fmt(tcs.length)}.`,
  ] });
  B.push({ kind: 'h2', text: 'IDoc inventory' });
  B.push({ kind: 'table', small: true, columns: [{ label: 'Message type', width: 9 }, { label: 'Description', width: 13 }, { label: 'Basic type', width: 9 }, { label: 'Extension', width: 8 }, { label: 'Type', width: 6 }, { label: 'Dir.', width: 6 }, { label: 'Partners', width: 5 }, { label: `IDocs (${c.months} m)`, width: 5 }, { label: 'Errors', width: 4 }, { label: 'Last IDoc', width: 6 }, { label: 'Segments / fields', width: 6 }, { label: 'S/4HANA', width: 10 }, { label: 'Recommendation', width: 8 }, { label: 'Risk', width: 4 }], rows: I.map(f => {
    const errs = f.docs.filter(d => isErrorStatus(d.STATUS)).length;
    const last = f.docs.reduce((m, d) => d.CREDAT > m ? d.CREDAT : m, '');
    const dirs = uniq([...(f.out.length || f.docs.some(d => d.DIRECT === '1') ? ['Out'] : []), ...(f.inb.length || f.docs.some(d => d.DIRECT === '2') ? ['In'] : [])]).join('/');
    const nf = f.segs.reduce((n, s) => n + (segs.get(s)?.fields.length || 0), 0);
    return [f.mestyp || '\u2014', f.msgText || f.basText, f.idoctyp || '\u2014', f.cimtyp, f.customMsg || f.customBas ? 'Custom' : f.customExt ? 'Std + custom ext.' : 'Standard', dirs || '\u2014', String(uniq([...f.out.map(r => r.RCVPRN), ...f.inb.map(r => r.SNDPRN)]).length), fmt(f.docs.length), errs ? fmt(errs) : '', fd(last), `${f.segs.length} / ${nf}`, s4Short(c, f), recCell(f.rec), riskCell(f.risk)];
  }) });

  // 2
  B.push({ kind: 'h1', text: '2. Standard vs Custom IDoc Analysis' });
  const std = I.filter(f => !f.customMsg && !f.customBas && !f.customExt), ext = I.filter(f => !f.customMsg && !f.customBas && f.customExt), cus = I.filter(f => f.customMsg || f.customBas);
  B.push({ kind: 'table', columns: [{ label: 'Category', width: 14 }, { label: 'Interfaces', width: 6 }, { label: 'With traffic', width: 6 }, { label: 'IDocs', width: 6 }, { label: 'Recommendations', width: 30 }], rows: [['Standard message & basic type', std], ['Standard with custom extension', ext], ['Custom message or basic type', cus]].map(([l, xs]: any) => [l, fmt(xs.length), fmt(xs.filter((f: Iface) => f.docs.length).length), fmt(xs.reduce((s: number, f: Iface) => s + f.docs.length, 0)), [...countBy(xs as Iface[], f => f.rec).entries()].map(([k, v]) => `${k} ${v}`).join(', ')]) });
  B.push({ kind: 'h2', text: 'Custom IDoc repository objects (Z*/Y*)' });
  const cRows: DocCell[][] = [];
  for (const r of F.zMsg as Row[]) { const f = I.filter(x => x.mestyp === r.MSGTYP); cRows.push(['Message type', r.MSGTYP, f[0]?.msgText || '', uniq(f.map(x => x.idoctyp)).join(', '), f.length ? fmt(f.reduce((s, x) => s + x.docs.length, 0)) : 'not in scope', f.length ? (f.some(x => x.s4.msg) ? 'exists in S/4HANA' : c.s4 ? 'not in S/4HANA' : 'Requires Validation') : '']); }
  for (const r of (F.edbas as Row[]).filter(x => isZ(x.IDOCTYP))) { const f = I.filter(x => x.idoctyp === r.IDOCTYP); cRows.push(['Basic type', r.IDOCTYP, f[0]?.basText || '', `created ${fd(r.CREDATE)} by ${r.PRESP}${r.CLOSED === 'X' ? ', released' : ', not released'}`, fmt(f.reduce((s, x) => s + x.docs.length, 0)), f.some(x => x.s4.pair) ? 'exists in S/4HANA' : c.s4 ? 'not in S/4HANA' : 'Requires Validation']); }
  for (const r of (F.edcimAll as Row[]).filter(x => isZ(x.CIMTYP))) { const f = I.filter(x => x.cimtyp === r.CIMTYP); cRows.push(['Extension', r.CIMTYP, f[0]?.cimText || '', `of ${r.IDOCTYP}; created ${fd(r.CREDATE)} by ${r.PRESP}`, fmt(f.reduce((s, x) => s + x.docs.length, 0)), f.some(x => x.s4.cim) ? 'exists in S/4HANA' : c.s4 ? 'not in S/4HANA' : 'Requires Validation']); }
  for (const s of [...segs.values()].filter(x => x.custom)) cRows.push(['Segment', s.seg, s.text, `${s.fields.length} fields; ${s.def}; used by ${list([...s.usedBy], 4)}`, s.code.size ? `code: ${list([...s.code], 3)}` : '', s.inS4 === null ? 'Requires Validation' : s.inS4 ? 'exists in S/4HANA' : 'not in S/4HANA']);
  B.push({ kind: 'table', small: true, columns: [{ label: 'Object type', width: 7 }, { label: 'Name', width: 12 }, { label: 'Description', width: 16 }, { label: 'Details', width: 26 }, { label: 'IDocs / usage', width: 10 }, { label: 'S/4HANA', width: 10 }], rows: cRows });

  // 3
  B.push({ kind: 'h1', text: '3. Complete Segment and Field-Level Mapping Tables' });
  B.push({ kind: 'note', runs: 'Segment hierarchy from IDOCSYN/CIMSYN (level, parent, mandatory flag, min/max occurrence). IDoc syntax defines mandatory status per segment; fields inside a segment have no separate mandatory flag. Field description = data element description (DD04T); DDIC type/length = DD04L; IDoc length = EDSAPPL external length. Code usage = custom includes found in the where-used index (WBCROSSGT).' });
  B.push({ kind: 'h2', text: '3.1 Segment hierarchy per basic type / extension' });
  const hier: DocCell[][] = [];
  const synGroups: [string, Row[], boolean][] = [
    ...[...group(F.idocsyn as Row[], r => r.IDOCTYP).entries()].map(([k, v]): [string, Row[], boolean] => [k, v, false]),
    ...[...group(F.cimsyn as Row[], r => r.CIMTYP).entries()].map(([k, v]): [string, Row[], boolean] => [k, v, true]),
  ];
  for (const [typ, rows, isCim] of synGroups) {
    for (const r of rows.sort((a, b) => a.NR.localeCompare(b.NR))) {
      const s = segs.get(r.SEGTYP);
      hier.push([`${typ}${isCim ? ' (ext.)' : ''}`, unpad(r.NR), `${'\u00B7 '.repeat(Math.max(0, Number(r.HLEVEL) - 1))}${r.SEGTYP}`, r.PARSEG, String(Number(r.HLEVEL) || ''), r.MUSTFL === 'X' ? 'Mandatory' : 'Optional', `${Number(r.OCCMIN)}..${Number(r.OCCMAX)}`, s?.text || '', String(s?.fields.length || 0), s?.custom ? 'Custom' : 'Standard', s?.inS4 === null || s?.inS4 === undefined ? 'Requires Validation' : s.inS4 ? 'Yes' : 'No']);
    }
  }
  B.push({ kind: 'table', small: true, columns: [{ label: 'Basic type / ext.', width: 9 }, { label: 'Nr', width: 3 }, { label: 'Segment', width: 11 }, { label: 'Parent', width: 8 }, { label: 'Lvl', width: 3 }, { label: 'Status', width: 6 }, { label: 'Occurs', width: 6 }, { label: 'Description', width: 20 }, { label: 'Fields', width: 4 }, { label: 'Origin', width: 5 }, { label: 'In S/4HANA', width: 6 }], rows: hier });
  B.push({ kind: 'h2', text: '3.2 Field catalog (all segments)' });
  const fr: DocCell[][] = [];
  for (const s of [...segs.values()].sort((a, b) => Number(b.custom) - Number(a.custom) || a.seg.localeCompare(b.seg))) for (const f of s.fields) fr.push([s.seg, String(f.pos), f.field, f.text, f.roll, f.dtype ? `${f.dtype} ${f.len}${Number(f.dec) ? `,${f.dec}` : ''}` : '', String(f.extLen), f.dom, f.custom ? 'Custom' : 'Std', f.code.length ? list(f.code, 2) : s.code.size ? `segment: ${list([...s.code], 2)}` : '', statusCell(f.s4Status), recCell(f.rec)]);
  B.push({ kind: 'table', small: true, columns: [{ label: 'Segment', width: 8 }, { label: 'Pos', width: 3 }, { label: 'Field', width: 8 }, { label: 'Description (business meaning)', width: 15 }, { label: 'Data element', width: 8 }, { label: 'DDIC type', width: 5 }, { label: 'IDoc len', width: 3 }, { label: 'Domain', width: 7 }, { label: 'Origin', width: 4 }, { label: 'Used in custom code', width: 9 }, { label: 'S/4HANA verification', width: 10 }, { label: 'Recommendation', width: 7 }], rows: fr });

  // 4
  B.push({ kind: 'h1', text: '4. ECC Field \u2192 S/4HANA Standard Field Mapping' });
  B.push({ kind: 'note', runs: `Each ECC field was compared with the same segment and field in ${s4l} (EDSAPPL: data element and IDoc length). "Identical" = same segment, field, data element and length. API/CDS columns show only objects that exist in S/4HANA and a field with the same data element; an API field is never assumed to be interchangeable with an IDoc field, so these entries always Require Validation.` });
  B.push({ kind: 'h2', text: '4.1 Summary per segment' });
  B.push({ kind: 'table', small: true, columns: [{ label: 'Segment', width: 9 }, { label: 'Description', width: 16 }, { label: 'Fields', width: 4 }, { label: 'Identical', width: 5 }, { label: 'Changed', width: 5 }, { label: 'Not in S/4HANA', width: 5 }, { label: 'Custom', width: 5 }, { label: 'New in S/4HANA', width: 5 }, { label: 'Segment in S/4HANA', width: 7 }, { label: 'Used by', width: 16 }], rows: [...segs.values()].sort((a, b) => a.seg.localeCompare(b.seg)).map(s => [s.seg, s.text, String(s.fields.length), String(s.fields.filter(f => f.s4Status === 'Verified \u2014 identical').length), String(s.fields.filter(f => f.s4Status === 'Verified \u2014 changed').length), String(s.fields.filter(f => /not in S\/4HANA/.test(f.s4Status)).length), String(s.fields.filter(f => f.custom).length), String(s.s4New.length), s.inS4 === null ? 'Requires Validation' : s.inS4 ? 'Yes' : 'No', list([...s.usedBy], 4)]) });
  B.push({ kind: 'h2', text: '4.2 Field mapping (every field)' });
  const mr: DocCell[][] = [];
  for (const s of [...segs.values()].sort((a, b) => a.seg.localeCompare(b.seg))) {
    for (const f of s.fields) mr.push([`${s.seg}-${f.field}`, `${f.roll || '\u2014'} / ${f.extLen}`, f.candidate || f.s4Detail, statusCell(f.s4Status), f.api || '', recCell(f.rec)]);
    for (const n of s.s4New) mr.push([`${s.seg}-${n.field}`, '\u2014 (not in ECC)', `S/4HANA ${s.seg}-${n.field} (${n.roll}${n.text ? ` \u2014 ${n.text}` : ''}, length ${n.len})`, statusCell('Verified \u2014 new in S/4HANA'), '', recCell(REC.ADAPT)]);
  }
  B.push({ kind: 'table', small: true, columns: [{ label: 'ECC segment-field', width: 12 }, { label: 'ECC data element / len', width: 9 }, { label: 'S/4HANA standard field (verified) / candidate', width: 24 }, { label: 'Verification', width: 10 }, { label: 'Released API / CDS field candidate', width: 16 }, { label: 'Recommendation', width: 8 }], rows: mr });

  // 5
  B.push({ kind: 'h1', text: '5. Custom Fields and Fit-to-Standard Recommendations' });
  const cf = allFields.filter(f => f.custom);
  B.push({ kind: 'p', runs: `${fmt(cf.length)} custom fields in ${fmt([...segs.values()].filter(s => s.custom).length)} custom segments: ${[...countBy(cf, f => f.rec).entries()].map(([k, v]) => `${k} ${fmt(v)}`).join(', ') || 'none'}. Standard candidates are S/4HANA standard segment fields with the same data element (preferring the same basic type); they are candidates only and Require Validation of semantics and processing.` });
  B.push({ kind: 'table', small: true, columns: [{ label: 'Custom segment-field', width: 12 }, { label: 'Description', width: 14 }, { label: 'Data element / type', width: 10 }, { label: 'Used by', width: 10 }, { label: 'Used in custom code', width: 10 }, { label: 'Standard S/4HANA candidate', width: 20 }, { label: 'Recommendation', width: 8 }], rows: cf.map(f => { const s = segs.get(f.seg)!; return [`${f.seg}-${f.field}`, f.text, `${f.roll || '\u2014'} ${f.dtype} ${f.len}`, list([...s.usedBy], 3), f.code.length ? list(f.code, 2) : s.code.size ? `segment: ${list([...s.code], 2)}` : 'none found', f.candidate || (c.s4 ? 'none verified' : 'Requires Validation'), recCell(f.rec)]; }) });

  // 6
  B.push({ kind: 'h1', text: '6. Custom Message Types and Processing Logic' });
  if (!customIfs.length) B.push({ kind: 'p', runs: 'No custom message type, basic type or extension is in scope.' });
  for (const f of customIfs) {
    B.push({ kind: 'h2', text: `${f.mestyp || '(no message type)'} / ${f.idoctyp}${f.cimtyp ? ` + ${f.cimtyp}` : ''}` });
    const srcs = (F.sources as any[]).filter(s => f.inFms.includes(s.name) || f.outFms.includes(s.name) || s.facts.msgs.includes(f.mestyp));
    const errs = f.docs.filter(d => isErrorStatus(d.STATUS));
    B.push({ kind: 'table', columns: [{ label: 'Aspect', width: 8 }, { label: 'Live evidence', width: 40 }], rows: [
      ['Description', [f.msgText, f.basText, f.cimText].filter(Boolean).join(' / ') || 'no description maintained'],
      ['Purpose (AI-derived)', f.purpose ? `${f.purpose} (AI summary of the live metadata below \u2014 Requires Validation)` : 'not derived'],
      ['Structure', `${f.segs.length} segments, ${f.segs.reduce((n, s) => n + (segs.get(s)?.fields.length || 0), 0)} fields: ${list(f.segs.map(s => `${s}${segs.get(s)?.text ? ` (${segs.get(s)!.text})` : ''}`), 8)}`],
      ['Senders', uniq([...f.inb.map(r => `${r.SNDPRT} ${r.SNDPRN}${pName(r.SNDPRT, r.SNDPRN) ? ` ${pName(r.SNDPRT, r.SNDPRN)}` : ''}`), ...f.docs.filter(d => d.DIRECT === '2').map(d => `${d.SNDPRT} ${d.SNDPRN}`)]).join(', ') || '\u2014'],
      ['Receivers', uniq([...f.out.map(r => `${r.RCVPRT} ${r.RCVPRN}${pName(r.RCVPRT, r.RCVPRN) ? ` ${pName(r.RCVPRT, r.RCVPRN)}` : ''} via ${r.RCVPOR}`), ...f.docs.filter(d => d.DIRECT === '1').map(d => `${d.RCVPRT} ${d.RCVPRN}`)]).join(', ') || '\u2014'],
      ['Triggers', uniq([...f.ctl.map(r => `Output type ${r.KAPPL}/${r.KSCHL} (process code ${r.EVCODA})`), ...f.triggers, f.procIn.length ? `Inbound process code ${f.procIn.join(', ')}` : '']).join('; ') || 'not determinable from configuration'],
      ['Processing', [f.inFms.length ? `Inbound FM ${f.inFms.join(', ')}` : '', f.outFms.length ? `Outbound FM ${f.outFms.join(', ')}` : ''].filter(Boolean).join('; ') || 'no function module assigned'],
      ['Code evidence', srcs.map(s => `${s.name} (${s.lines} lines): segments ${list(s.facts.segs, 5) || '\u2014'}; calls ${list(s.facts.calls, 5) || '\u2014'}; reads ${list(s.facts.reads, 5) || '\u2014'}; writes ${list(s.facts.writes, 5) || '\u2014'}`).join('\n') || 'no custom source read'],
      ['Usage', `${fmt(f.docs.length)} IDocs in the last ${c.months} months (${fmt(errs.length)} in error); last ${fd(f.docs.reduce((m, d) => d.CREDAT > m ? d.CREDAT : m, '')) || '\u2014'}`],
      ['Dependencies', uniq([...srcs.flatMap(s => s.facts.calls.filter((x: string) => /BAPI|IDOC|ALE|EDI/.test(x))), ...srcs.flatMap(s => s.facts.writes)]).join(', ') || '\u2014'],
      ['S/4HANA', s4Short(c, f) + (f.api.length ? `; verified S/4HANA objects: ${f.api.map(a => `${a.kind} ${a.name} [${a.state}]`).join(', ')}` : '')],
      ['Migration impact', f.why],
      ['Recommendation', f.rec],
    ] });
  }

  // 7
  B.push({ kind: 'h1', text: '7. Sender/Receiver and Partner Profile Analysis' });
  const pr: DocCell[][] = [];
  for (const f of I) {
    for (const r of f.out) pr.push(['Outbound', `${r.RCVPRT} ${r.RCVPRN}`, pName(r.RCVPRT, r.RCVPRN), r.RCVPFC, f.mestyp, `${f.idoctyp}${f.cimtyp ? ` + ${f.cimtyp}` : ''}`, `${r.RCVPOR} ${portText(r.RCVPOR)}`.trim(), r.OUTMOD === '2' ? 'Immediately' : r.OUTMOD === '4' ? 'Collect' : r.OUTMOD, list(uniq(f.ctl.filter(x => x.RCVPRN === r.RCVPRN).map(x => `${x.KAPPL}/${x.KSCHL}`)), 3), r.TEST === 'X' ? 'Test' : '', fmt(f.docs.filter(d => d.DIRECT === '1' && d.RCVPRN === r.RCVPRN).length)]);
    for (const r of f.inb) pr.push(['Inbound', `${r.SNDPRT} ${r.SNDPRN}`, pName(r.SNDPRT, r.SNDPRN), r.SNDPFC, f.mestyp, f.idoctyp, '', r.INMOD === '1' ? 'Immediately' : r.INMOD === '2' ? 'Background' : r.INMOD, r.EVCODE, r.TEST === 'X' ? 'Test' : '', fmt(f.docs.filter(d => d.DIRECT === '2' && d.SNDPRN === r.SNDPRN).length)]);
  }
  B.push({ kind: 'table', small: true, columns: [{ label: 'Direction', width: 5 }, { label: 'Partner', width: 9 }, { label: 'Partner name', width: 10 }, { label: 'Role', width: 3 }, { label: 'Message type', width: 8 }, { label: 'Basic type / ext.', width: 10 }, { label: 'Port', width: 10 }, { label: 'Mode', width: 6 }, { label: 'Process code / output', width: 8 }, { label: 'Test', width: 3 }, { label: 'IDocs', width: 4 }], rows: pr });

  // 8
  B.push({ kind: 'h1', text: '8. Integration Dependencies and Architecture' });
  const own = (F.t000 as Row[])[0]?.LOGSYS || '';
  B.push({ kind: 'p', runs: `Own logical system: ${own || 'not maintained'} (T000, client ${c.client || '\u2014'}). ${fmt(F.tbdls.length)} logical systems defined (TBDLS).` });
  B.push({ kind: 'h2', text: 'Ports and RFC destinations' });
  const poa = new Map((F.edipoa as Row[]).map(r => [r.PORT, r.LOGDES]));
  const rfc = new Map((F.rfcdes as Row[]).map(r => [r.RFCDEST, r.RFCTYPE]));
  B.push({ kind: 'table', small: true, columns: [{ label: 'Port', width: 8 }, { label: 'Port type', width: 10 }, { label: 'RFC destination', width: 10 }, { label: 'RFC type', width: 8 }, { label: 'Partners', width: 16 }, { label: 'Message types', width: 18 }], rows: uniq(I.flatMap(f => f.out.map(r => r.RCVPOR))).map(p => { const d = poa.get(p) || ''; const t = rfc.get(d) || ''; return [p, portText(p), d, t ? `${t} ${(F.rfcTypeT as Map<string, string>).get(t) || ''}`.trim() : '', list(uniq(I.flatMap(f => f.out.filter(r => r.RCVPOR === p).map(r => r.RCVPRN))), 5), list(uniq(I.filter(f => f.out.some(r => r.RCVPOR === p)).map(f => f.mestyp)), 6)]; }) });
  B.push({ kind: 'h2', text: 'ALE distribution model, change pointers and BAPI-ALE interfaces' });
  const tbda2 = new Map((F.tbda2 as Row[]).map(r => [r.MESTYP, r.ACTIVE]));
  const alRows: DocCell[][] = uniq(I.map(f => f.mestyp)).filter(m => (F.tbd05 as Row[]).some(r => r.MESTYP === m) || tbda2.has(m) || (F.tbdbe as Row[]).some(r => r.MESTYPE === m)).map(m => [m, list(uniq((F.tbd05 as Row[]).filter(r => r.MESTYP === m).map(r => `${r.SNDSYSTEM}\u2192${r.RCVSYSTEM}`)), 5), tbda2.get(m) === 'X' ? 'Active' : tbda2.has(m) ? 'Inactive' : '\u2014', list(uniq((F.tbdbe as Row[]).filter(r => r.MESTYPE === m).map(r => `${r.OBJECTTYPE}.${r.METHOD}`)), 3)]);
  B.push({ kind: 'table', small: true, columns: [{ label: 'Message type', width: 8 }, { label: 'Distribution model (TBD05)', width: 24 }, { label: 'Change pointers (TBDA2)', width: 8 }, { label: 'BAPI-ALE (TBDBE)', width: 14 }], rows: alRows });
  B.push({ kind: 'h2', text: 'Customer exits, BAdIs and custom programs in the IDoc flow' });
  const actT = new Map((F.sxcAttr as Row[]).map(r => [r.IMP_NAME, r.ACTIVE]));
  const exRows: DocCell[][] = [
    ...(F.exits as any[]).map(e => ['Customer exit', e.MEMBER, `Enhancement ${e.NAME} in active project ${e.PROJECT}`, `Function group ${e.PNAME.replace(/^SAPL/, '')}: ${list(F.tfdir.filter((t: Row) => t.PNAME === e.PNAME).map((t: Row) => t.FUNCNAME), 3)}`]),
    ...(F.badis as Row[]).map(b => ['BAdI implementation', b.IMP_NAME, `BAdI ${b.EXIT_NAME}`, actT.get(b.IMP_NAME) === 'X' ? 'Active' : 'Inactive']),
    ...uniq((F.cross as Row[]).map(r => r.INCLUDE)).map(inc => ['Custom program', inc, `Calls ${uniq((F.cross as Row[]).filter(r => r.INCLUDE === inc).map(r => r.NAME)).join(', ')}`, ((F.sources as any[]).find(s => s.include === inc)?.facts.msgs || []).join(', ') || 'message type not a literal in source']),
    ...[...new Set([...(F.segCode as Map<string, Row[]>).values()].flat().map(r => r.INCLUDE).filter(i => /^ZX|^YX/.test(i)))].map(inc => ['Customer exit include', inc, `Uses segments ${list([...(F.segCode as Map<string, Row[]>).entries()].filter(([, rs]) => rs.some(r => r.INCLUDE === inc)).map(([k]) => k), 5)}`, 'WBCROSSGT']),
  ];
  B.push({ kind: 'table', small: true, columns: [{ label: 'Type', width: 8 }, { label: 'Object', width: 14 }, { label: 'Detail', width: 22 }, { label: 'Context / status', width: 18 }], rows: exRows });

  // 9
  B.push({ kind: 'h1', text: '9. S/4HANA Compatibility and Migration Risks' });
  B.push({ kind: 'table', small: true, columns: [{ label: 'ID', width: 4 }, { label: 'Risk', width: 16 }, { label: 'Object', width: 12 }, { label: 'Live evidence', width: 24 }, { label: 'Severity', width: 5 }, { label: 'Mitigation', width: 18 }], rows: risks.map(r => [r.ID, r.RISK, r.OBJECT, r.EVIDENCE, riskCell(r.SEVERITY), r.MITIGATION]) });

  // 10
  B.push({ kind: 'h1', text: '10. BTP/Integration Suite Modernization Opportunities' });
  B.push({ kind: 'note', runs: 'Derived from the live evidence (partner types, port types, custom logic, verified S/4HANA objects). Target services are options to evaluate and Require Validation.' });
  const mod: DocCell[][] = I.filter(f => f.docs.length || f.out.length || f.inb.length).filter(f => f.external || f.api.length || f.customMsg || f.customBas || f.customExt).map(f => [f.mestyp, `${f.idoctyp}${f.cimtyp ? ` + ${f.cimtyp}` : ''}`, [f.external ? 'external partner / file-XML port' : '', f.customMsg || f.customBas ? 'custom IDoc' : '', f.customExt ? 'custom extension' : '', `${fmt(f.docs.length)} IDocs`].filter(Boolean).join('; '), f.api.length ? f.api.map(a => `${a.kind} ${a.name} [${a.state}]`).join(', ') : 'none verified', f.external ? 'Run the mapping on SAP Integration Suite (Cloud Integration) and connect S/4HANA via IDoc or a verified API' : f.api.length ? 'Evaluate the verified S/4HANA API (event or OData) instead of the IDoc' : 'Keep IDoc; move custom mapping logic out of ABAP where possible', recCell(f.rec)]);
  B.push({ kind: 'table', small: true, columns: [{ label: 'Message type', width: 8 }, { label: 'Basic type / ext.', width: 10 }, { label: 'Evidence', width: 14 }, { label: 'Verified S/4HANA objects', width: 18 }, { label: 'Opportunity (Requires Validation)', width: 20 }, { label: 'Recommendation', width: 8 }], rows: mod });

  // 11
  B.push({ kind: 'h1', text: '11. Pre/Post Migration Test Cases' });
  B.push({ kind: 'p', runs: `${fmt(tcs.length)} test cases (${fmt(tcs.filter(t => t.PHASE === 'Pre-Migration').length)} pre-migration, ${fmt(tcs.filter(t => t.PHASE === 'Post-Migration').length)} post-migration). Each case quotes the live ECC evidence it is based on.` });
  B.push({ kind: 'table', small: true, columns: [{ label: 'ID', width: 7 }, { label: 'Interface', width: 9 }, { label: 'Phase', width: 5 }, { label: 'Category', width: 7 }, { label: 'Scenario', width: 10 }, { label: 'Steps', width: 16 }, { label: 'Expected result', width: 11 }, { label: 'ECC evidence', width: 13 }, { label: 'Prio', width: 3 }], rows: tcs.map(t => [t.ID, t.INTERFACE, t.PHASE, t.CATEGORY, t.SCENARIO, t.STEPS, t.EXPECTED, t.EVIDENCE, t.PRIORITY]) });

  // 12
  B.push({ kind: 'h1', text: '12. Prioritized Remediation Roadmap' });
  B.push({ kind: 'table', small: true, columns: [{ label: 'Priority', width: 4 }, { label: 'Phase', width: 7 }, { label: 'Action', width: 22 }, { label: 'Objects', width: 18 }, { label: 'Basis (live evidence)', width: 18 }, { label: 'Owner', width: 7 }], rows: roadmap.map(r => [prioCell(r.PRIORITY), r.PHASE, r.ACTION, r.OBJECTS, r.BASIS, r.OWNER]) });

  // appendix
  B.push({ kind: 'h1', text: 'Appendix A. Recommendation rules' });
  B.push({ kind: 'bullets', items: [
    `${REC.RETAIN}: standard message type, basic type, segments and fields exist unchanged in ${s4l}.`,
    `${REC.ADAPT}: standard object exists but a segment/field is missing or changed (data element or length), a function module is missing, or the message type / basic type is not defined in S/4HANA.`,
    `${REC.EXTEND}: custom IDoc/extension/segment that is in use and has no verified standard equivalent \u2014 re-create in S/4HANA.`,
    `${REC.REPLACE}: a standard S/4HANA field with the same data element (custom fields) or a released S/4HANA API/CDS/RAP object verified live (custom interfaces) can take over \u2014 semantics Require Validation.`,
    `${REC.BTP}: custom interface in use with external partners or file/XML ports and no verified standard API \u2014 move mapping/routing to SAP Integration Suite.`,
    `${REC.RETIRE}: no partner profile and no IDoc in the last ${c.months} months, or a custom IDoc configured but unused (confirm with the business).`,
    `${REC.RV}: the S/4HANA repository could not be read for this object.`,
  ] });
  if (F.fieldCodeLimited) B.push({ kind: 'note', runs: 'Field-level code usage was traced for the first 80 segments used by custom code (custom segments first); other segments show segment-level usage.' });
  if (F.sourcesLimited) B.push({ kind: 'note', runs: 'ABAP source was read for the first 40 custom processing units.' });
  B.push({ kind: 'note', runs: `EDID4 segment population was checked on the ${fmt(F.edid4Sample || 0)} most recent IDocs of the window; IDoc field values (EDID4-SDATA) cannot be read through RFC_READ_TABLE, therefore field population is not reported.` });
  B.push({ kind: 'h1', text: 'Appendix B. Sources read' });
  B.push({ kind: 'table', small: true, columns: [{ label: 'Source', width: 30 }, { label: 'Result', width: 22 }, { label: 'ms', width: 4 }], rows: c.log.map(l => [l.SOURCE, l.RESULT, String(l.MS)]) });
  return B;
}

function s4Short(c: Ctx, f: Iface): string {
  if (!c.s4) return 'Requires Validation';
  const parts: string[] = [];
  if (f.mestyp) parts.push(f.s4.msg ? 'msg type \u2713' : 'msg type \u2717');
  if (f.idoctyp) parts.push(f.s4.pair ? 'basic type \u2713' : 'basic type \u2717');
  if (f.cimtyp) parts.push(f.s4.cim ? 'ext. \u2713' : 'ext. \u2717');
  if (f.s4.segMissing.length) parts.push(`${f.s4.segMissing.length} seg. missing`);
  if (f.s4.fldChanged) parts.push(`${f.s4.fldChanged} fld changed`);
  if (f.s4.fldMissing) parts.push(`${f.s4.fldMissing} fld missing`);
  if (f.s4.fmMissing.length) parts.push(`FM missing`);
  if (f.s4.newest) parts.push(`newer: ${f.s4.newest}`);
  return parts.join('; ');
}

function risksAndRoadmap(c: Ctx, F: any, ifs: Map<string, Iface>, segs: Map<string, Seg>) {
  const I = [...ifs.values()];
  const risks: any[] = [];
  const add = (RISK: string, OBJECT: string, EVIDENCE: string, SEVERITY: 'High' | 'Medium' | 'Low', MITIGATION: string) => risks.push({ ID: `R${String(risks.length + 1).padStart(2, '0')}`, RISK, OBJECT, EVIDENCE, SEVERITY, MITIGATION });
  for (const f of I.filter(x => (x.customMsg || x.customBas) && x.docs.length)) add('Custom IDoc in productive use', `${f.mestyp} / ${f.idoctyp}`, `${fmt(f.docs.length)} IDocs in the last ${c.months} months; ${f.s4.pair ? 'exists' : 'not defined'} in S/4HANA.`, 'High', `${f.rec}: ${f.why}`);
  for (const f of I.filter(x => x.s4.msg === false && (x.docs.length || x.out.length || x.inb.length) && !x.customMsg)) add('Standard message type not in S/4HANA', f.mestyp, `Not found in S/4HANA EDIMSG; ${fmt(f.docs.length)} IDocs, ${f.out.length + f.inb.length} profiles in ECC.`, 'High', 'Identify the S/4HANA successor (simplification list) and re-map partners.');
  for (const f of I.filter(x => x.s4.fmMissing.length)) add('Processing function module not in S/4HANA', f.s4.fmMissing.join(', '), `${f.mestyp}: assigned in ECC (TBD52/TEDE1/EDIFCT) but not in S/4HANA TFDIR.`, isZ(f.s4.fmMissing[0]) ? 'High' : 'Medium', 'Transport/re-implement the custom function module or use the S/4HANA standard process code.');
  const changed = I.filter(x => x.s4.fldChanged && (x.docs.length || x.out.length || x.inb.length));
  const distinct = (xs: Iface[], pred: (f: Fld) => boolean) => uniq(xs.flatMap(f => f.segs)).reduce((n, s) => n + (segs.get(s)?.fields.filter(pred).length || 0), 0);
  if (changed.length) add('Field definition changed in S/4HANA', list(uniq(changed.map(f => f.mestyp)), 6), `${fmt(distinct(changed, f => f.s4Status === 'Verified \u2014 changed'))} distinct segment field(s) with a different data element or length (EDSAPPL ECC vs S/4HANA).`, 'Medium', 'Adapt mappings, partner formats and custom code to the S/4HANA field definition (e.g. extended field lengths and their new long fields).');
  const newF = I.filter(x => x.s4.fldNew && (x.docs.length || x.out.length || x.inb.length));
  if (newF.length) add('New fields in S/4HANA segments', list(uniq(newF.map(f => f.mestyp)), 6), `${fmt(uniq(newF.flatMap(f => f.segs)).reduce((n, s) => n + (segs.get(s)?.s4New.length || 0), 0))} distinct field(s) exist only in the S/4HANA version of segments used by configured interfaces.`, 'Medium', 'Decide per field whether partners must send/receive it (e.g. long material number fields).');
  const custSegNot = [...segs.values()].filter(s => s.custom && s.inS4 === false);
  if (custSegNot.length) add('Custom segments not in S/4HANA', list(custSegNot.map(s => s.seg), 8), `${custSegNot.length} custom segment(s) with ${fmt(custSegNot.reduce((n, s) => n + s.fields.length, 0))} fields missing in S/4HANA EDISEGMENT.`, 'Medium', 'Transport the needed segments/extensions or replace custom fields by the standard candidates in section 5.');
  if (F.exits.length) add('Customer exits in IDoc function groups', list(F.exits.map((e: any) => e.MEMBER), 6), `${F.exits.length} exit function module(s) in active projects (MODATTR/MODACT/MODSAP).`, 'Medium', 'Re-test the exits in S/4HANA; move logic to BAdIs/released extension points where possible.');
  if (F.badis.length) add('Customer BAdI implementations for IDoc/ALE', list(F.badis.map((b: Row) => b.IMP_NAME), 6), `${F.badis.length} implementation(s) (SXC_EXIT).`, 'Medium', 'Check BAdI interfaces in S/4HANA and re-test.');
  const codeSegs = [...segs.values()].filter(s => s.code.size);
  if (codeSegs.length) add('Custom code uses IDoc segments', list(codeSegs.map(s => s.seg), 8), `${codeSegs.length} segment(s) referenced by ${uniq(codeSegs.flatMap(s => [...s.code])).length} custom include(s) (WBCROSSGT).`, 'Medium', 'Include these includes in the custom-code migration (ATC) and field-length remediation.');
  const errIfs = I.filter(f => f.docs.some(d => isErrorStatus(d.STATUS)));
  if (errIfs.length) add('Open IDoc errors', list(errIfs.map(f => f.mestyp), 6), `${fmt(errIfs.reduce((s, f) => s + f.docs.filter(d => isErrorStatus(d.STATUS)).length, 0))} IDoc(s) in error status in the window.`, 'Medium', 'Clear or archive the backlog before cutover (BD87).');
  const ext = I.filter(f => f.external && f.docs.length);
  if (ext.length) add('External partners / file-XML ports', list(ext.map(f => f.mestyp), 6), `${ext.length} interface(s) with non-LS partners or file/XML ports.`, 'Low', 'Plan partner communication, port re-pointing and Integration Suite routing.');
  const ls = uniq(I.flatMap(f => [...f.out.filter(r => r.RCVPRT === 'LS').map(r => r.RCVPRN), ...f.inb.filter(r => r.SNDPRT === 'LS').map(r => r.SNDPRN)]));
  if (ls.length) add('Logical system names in partner profiles', list(ls, 8), `${ls.length} logical system partner(s) in EDP13/EDP21.`, 'Low', 'Convert logical system names for the S/4HANA client (BDLS) and re-create partner profiles.');

  const roadmap: any[] = [];
  const r = (PRIORITY: string, PHASE: string, ACTION: string, OBJECTS: string, BASIS: string, OWNER: string) => roadmap.push({ PRIORITY, PHASE, ACTION, OBJECTS, BASIS, OWNER });
  const byRec = (rec: string) => I.filter(f => f.rec === rec && (f.docs.length || f.out.length || f.inb.length || f.customMsg || f.customBas));
  const hi = I.filter(f => f.risk === 'High');
  if (hi.length) r('P1', 'Pre-Migration', 'Resolve high-risk interfaces (custom IDocs in use, missing message types / function modules)', list(hi.map(f => f.mestyp || f.idoctyp), 10), `${hi.length} high-risk interface(s) in section 9`, 'Integration lead + ABAP');
  if (errIfs.length) r('P1', 'Pre-Migration', 'Clear the IDoc error backlog', list(errIfs.map(f => f.mestyp), 10), 'EDIDC error statuses in the window', 'Application support');
  for (const [rec, pr, ph, own] of [[REC.REPLACE, 'P1', 'Design', 'Integration architect'], [REC.BTP, 'P2', 'Design', 'Integration architect'], [REC.EXTEND, 'P2', 'Build', 'ABAP / Integration'], [REC.ADAPT, 'P2', 'Build', 'Integration / Functional'], [REC.RV, 'P2', 'Pre-Migration', 'Integration lead'], [REC.RETAIN, 'P3', 'Test', 'Functional'], [REC.RETIRE, 'P3', 'Pre-Migration', 'Business owner']] as const) {
    const xs = byRec(rec);
    if (xs.length) r(pr, ph, `${rec}: ${rec === REC.RETAIN ? 'migrate configuration (partner profiles, ports) and regression-test' : rec === REC.RETIRE ? 'confirm and decommission unused interfaces' : rec === REC.ADAPT ? 'adapt mappings/partner formats to the S/4HANA definition' : rec === REC.EXTEND ? 're-create custom IDoc objects and logic in S/4HANA' : rec === REC.BTP ? 'move mapping/routing to SAP Integration Suite' : rec === REC.REPLACE ? 'replace custom objects with the verified standard (validate semantics)' : 'obtain S/4HANA repository access and verify'}`, list(xs.map(f => f.mestyp || f.idoctyp), 10), `${xs.length} interface(s)`, own);
  }
  if (F.exits.length || F.badis.length) r('P2', 'Build', 'Re-test customer exits and BAdI implementations in the IDoc flow', list([...F.exits.map((e: any) => e.MEMBER), ...F.badis.map((b: Row) => b.IMP_NAME)], 8), 'MODSAP/MODACT, SXC_EXIT', 'ABAP');
  if (codeSegs.length) r('P2', 'Build', 'Remediate custom code using IDoc segments (field lengths, removed fields)', list(uniq(codeSegs.flatMap(s => [...s.code])), 8), 'WBCROSSGT', 'ABAP');
  r('P2', 'Test', 'Execute the pre/post migration test cases in section 11', `${I.filter(f => f.docs.length).length} interfaces with traffic`, 'Section 11', 'Test manager');
  if (ls.length) r('P3', 'Cutover', 'Convert logical systems and re-create partner profiles/ports in S/4HANA', list(ls, 8), 'EDP13/EDP21, TBDLS', 'Basis');
  return { risks, roadmap };
}

// ---------- main ----------
export async function buildEccIdocReverseEngineering(query: string, llm: ReLlm, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const ref = s4RefSystem();
  const ecc = activeEccSystem();
  const c: Ctx = { upd: (a, m) => onAgentUpdate?.(a, m), today: '', from: '', months: windowMonths(query), sys: '', sid: '', client: ecc?.client || '', lang: 'E', s4: ref ? { id: ref.id, label: `${ref.id}${ref.client ? ` (client ${ref.client})` : ''}` } : null, log: [], started: Date.now() };
  say(c, 'Starting a read-only IDoc reverse-engineering discovery of the connected SAP ECC system (no data is changed)...');
  c.today = eccNow().date;
  c.from = addDays(c.today, -Math.round(c.months * 30.44));
  try { c.lang = spras() || 'E'; } catch { c.lang = 'E'; }
  const F = await discover(c, query);
  c.sid = F.info.RFCSYSID || ecc?.id || '';
  c.sys = `SAP ECC ${c.sid}${c.client ? ` (client ${c.client})` : ''}`;
  if (!F.p13.length && !F.p21.length && !F.edidc.length && !F.zMsg.length && !F.named) {
    const errs = c.log.filter(l => l.RESULT.startsWith('ERROR')).slice(0, 4).map(l => `${l.SOURCE}: ${l.RESULT}`).join('; ');
    throw new Error(errs ? `No IDoc configuration could be read from ECC: ${errs}` : 'The connected ECC has no partner profiles, no IDoc traffic in the window and no custom IDoc definitions.');
  }
  const ifs = buildInterfaces(c, F);
  // a named request covers exactly the named message types / basic types / extensions
  if (F.named) for (const [k, f] of [...ifs]) if (!(F.namedMsg.includes(f.mestyp) || F.namedBas.includes(f.idoctyp) || F.namedCim.includes(f.cimtyp))) ifs.delete(k);
  if (!ifs.size) throw new Error(`None of the requested IDoc objects could be resolved in the live ECC${F.notFound.length ? ` (not found: ${F.notFound.join(', ')})` : ''}.`);
  await discoverStructures(c, F, ifs);
  await discoverIntegration(c, F, ifs);
  const segs = buildSegments(c, F);
  for (const f of ifs.values()) f.segs = uniq([...(F.idocsyn as Row[]).filter(r => r.IDOCTYP === f.idoctyp).map(r => r.SEGTYP), ...(F.cimsyn as Row[]).filter(r => r.CIMTYP === f.cimtyp).map(r => r.SEGTYP)]);
  const S = await verifyS4(c, F, ifs, segs, llm);
  say(c, 'Mapping every field to S/4HANA and applying the fit-to-standard rules...');
  analyze(c, F, ifs, segs, S);

  // purpose of custom IDocs: AI summary of the live metadata only (labelled as such in the report)
  const customIfs = [...ifs.values()].filter(f => f.customMsg || f.customBas || f.customExt);
  if (customIfs.length) {
    say(c, `Summarizing the purpose of ${fmt(customIfs.length)} custom IDocs from their live metadata...`);
    try {
      const facts = customIfs.slice(0, 80).map(f => ({ key: f.key, message_type: f.mestyp, description: [f.msgText, f.basText, f.cimText].filter(Boolean).join(' / '), segments: f.segs.slice(0, 10).map(s => `${s}: ${segs.get(s)?.text || ''} [${(segs.get(s)?.fields || []).slice(0, 8).map(x => x.text || x.field).join(', ')}]`), function_modules: [...f.inFms, ...f.outFms], tables_written: uniq((F.sources as any[]).filter(s => f.inFms.includes(s.name) || s.facts.msgs.includes(f.mestyp)).flatMap(s => s.facts.writes)), bapis_called: uniq((F.sources as any[]).filter(s => f.inFms.includes(s.name) || s.facts.msgs.includes(f.mestyp)).flatMap(s => s.facts.calls.filter((x: string) => /BAPI/.test(x)))) }));
      const raw = await llm('You are an SAP integration analyst. For each custom IDoc, state its business purpose in one sentence using ONLY the given metadata (descriptions, segment/field texts, function modules, tables, BAPIs). Do not invent systems, partners or volumes. Return JSON {"<key>": "<sentence>"}.', JSON.stringify(facts), true);
      const j = JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim());
      for (const f of customIfs) if (typeof j?.[f.key] === 'string') f.purpose = j[f.key].trim();
      c.log.push({ SOURCE: 'AI purpose summary of custom IDocs', RESULT: `OK \u2014 ${fmt(customIfs.filter(f => f.purpose).length)} summaries (labelled AI-derived)`, MS: 0 });
    } catch (e) { c.log.push({ SOURCE: 'AI purpose summary of custom IDocs', RESULT: `ERROR \u2014 ${errText(e).slice(0, 150)}`, MS: 0 }); }
  }

  say(c, 'Generating risks, remediation roadmap and pre/post migration test cases from the verified evidence...');
  const tcs = testCases(c, F, ifs, segs);
  const { risks, roadmap } = risksAndRoadmap(c, F, ifs, segs);
  say(c, 'Building the Word (.docx) report...');
  const blocks = renderDoc(c, F, ifs, segs, S, tcs, risks, roadmap);
  const docx = buildDocx(blocks, { title: `${REPORT_TITLE} \u2014 ${c.sys}`, creator: AGENT, footer: `${REPORT_TITLE} \u2014 ${c.sys}` });
  const filename = `IDoc_Reverse_Engineering_S4HANA_Assessment_${c.sid || 'ECC'}_${c.today}.docx`;

  // chat output
  const I = [...ifs.values()].sort((a, b) => b.docs.length - a.docs.length || a.mestyp.localeCompare(b.mestyp));
  const allFields = [...segs.values()].flatMap(s => s.fields);
  const toolName = 'eccIdocReverseEngineering';
  const stamp = `${c.sys}, read ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const recs = countBy(I, f => f.rec);
  const fst = countBy(allFields, f => f.s4Status);
  const invRows = I.map(f => ({ MESTYP: f.mestyp || '\u2014', DESCR: f.msgText || f.basText, IDOCTYP: f.idoctyp || '\u2014', CIMTYP: f.cimtyp, TYPE: f.customMsg || f.customBas ? 'Custom' : f.customExt ? 'Std + custom ext.' : 'Standard', PARTNERS: uniq([...f.out.map(r => r.RCVPRN), ...f.inb.map(r => r.SNDPRN)]).length, IDOCS: f.docs.length, ERRORS: f.docs.filter(d => isErrorStatus(d.STATUS)).length, SEGFLD: `${f.segs.length} / ${f.segs.reduce((n, s) => n + (segs.get(s)?.fields.length || 0), 0)}`, S4: s4Short(c, f), REC: f.rec, RISK: f.risk, WHY: f.why }));
  const exc = [...segs.values()].flatMap(s => [...s.fields.filter(f => f.custom || !/identical/.test(f.s4Status)).map(f => ({ FIELD: `${s.seg}-${f.field}`, DESCR: f.text, ECC: `${f.roll || '\u2014'} / ${f.extLen}`, STATUS: f.s4Status, S4: f.candidate || f.s4Detail, API: f.api, CODE: f.code.join(', '), REC: f.rec })), ...s.s4New.map(n => ({ FIELD: `${s.seg}-${n.field}`, DESCR: n.text, ECC: '\u2014 (not in ECC)', STATUS: 'Verified \u2014 new in S/4HANA', S4: `${n.roll}, length ${n.len}`, API: '', CODE: '', REC: REC.ADAPT }))]);
  const toolResults: any[] = [
    { type: 'download_doc', toolName, agentName: AGENT, data: { content: '', filename, base64: docx.toString('base64'), mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' } },
    { type: 'mm_live_report', toolName, agentName: AGENT, data: { reportTitle: `IDoc inventory & S/4HANA fit-to-standard \u2014 ${c.sys}`, summaryStats: [{ label: 'Interfaces', value: fmt(I.length) }, { label: 'Segments / fields', value: `${fmt(segs.size)} / ${fmt(allFields.length)}` }, { label: `IDocs (${c.months} months)`, value: fmt(I.reduce((s, f) => s + f.docs.length, 0)) }, ...[...recs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => ({ label: k, value: fmt(v) }))], columns: [['MESTYP', 'Message type'], ['DESCR', 'Description'], ['IDOCTYP', 'Basic type'], ['CIMTYP', 'Extension'], ['TYPE', 'Type'], ['PARTNERS', 'Partners'], ['IDOCS', 'IDocs'], ['ERRORS', 'Errors'], ['SEGFLD', 'Segments / fields'], ['S4', 'S/4HANA verification'], ['REC', 'Recommendation'], ['RISK', 'Risk'], ['WHY', 'Rationale (live evidence)']].map(([key, label]) => ({ key, label })), rows: invRows, note: `Live ECC discovery and S/4HANA verification (${stamp}${c.s4 ? `; target ${c.s4.label}` : '; no S/4HANA system connected'}).`, pageSize: 25, downloadable: true } },
    { type: 'mm_live_report', toolName, agentName: AGENT, data: { reportTitle: 'Field-level mapping \u2014 custom, changed and new fields (all fields in the Word report)', summaryStats: [...fst.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => ({ label: k.replace('Verified \u2014 ', ''), value: fmt(v) })), columns: [['FIELD', 'Segment-field'], ['DESCR', 'Description'], ['ECC', 'ECC data element / length'], ['STATUS', 'S/4HANA verification'], ['S4', 'S/4HANA field / candidate'], ['API', 'API / CDS candidate'], ['CODE', 'Used in custom code'], ['REC', 'Recommendation']].map(([key, label]) => ({ key, label })), rows: exc, note: 'Identical standard fields are listed in the Word report (section 3/4). Candidates Require Validation.', pageSize: 25, downloadable: true } },
    { type: 'mm_live_report', toolName, agentName: AGENT, data: { reportTitle: 'S/4HANA compatibility and migration risks', summaryStats: [{ label: 'High', value: fmt(risks.filter(r => r.SEVERITY === 'High').length) }, { label: 'Medium', value: fmt(risks.filter(r => r.SEVERITY === 'Medium').length) }, { label: 'Low', value: fmt(risks.filter(r => r.SEVERITY === 'Low').length) }], columns: [['ID', 'ID'], ['RISK', 'Risk'], ['OBJECT', 'Object'], ['EVIDENCE', 'Live evidence'], ['SEVERITY', 'Severity'], ['MITIGATION', 'Mitigation']].map(([key, label]) => ({ key, label })), rows: risks, note: 'Every risk is derived from a live read listed under Sources read.' } },
    { type: 'mm_live_report', toolName, agentName: AGENT, data: { reportTitle: 'Prioritized remediation roadmap', summaryStats: [], columns: [['PRIORITY', 'Priority'], ['PHASE', 'Phase'], ['ACTION', 'Action'], ['OBJECTS', 'Objects'], ['BASIS', 'Basis'], ['OWNER', 'Owner']].map(([key, label]) => ({ key, label })), rows: roadmap } },
    { type: 'mm_live_report', toolName, agentName: AGENT, data: { reportTitle: 'Pre/Post migration test cases', summaryStats: [{ label: 'Test cases', value: fmt(tcs.length) }, { label: 'Pre / Post', value: `${fmt(tcs.filter(t => t.PHASE === 'Pre-Migration').length)} / ${fmt(tcs.filter(t => t.PHASE === 'Post-Migration').length)}` }, { label: 'P1', value: fmt(tcs.filter(t => t.PRIORITY === 'P1').length) }], columns: [['ID', 'ID'], ['INTERFACE', 'Interface'], ['PHASE', 'Phase'], ['CATEGORY', 'Category'], ['SCENARIO', 'Scenario'], ['STEPS', 'Steps'], ['EXPECTED', 'Expected result'], ['EVIDENCE', 'ECC evidence'], ['PRIORITY', 'Priority']].map(([key, label]) => ({ key, label })), rows: tcs, pageSize: 25, downloadable: true } },
    { type: 'mm_live_report', toolName, agentName: AGENT, data: { reportTitle: 'Sources read (read-only)', summaryStats: [], columns: [{ key: 'SOURCE', label: 'Source' }, { key: 'RESULT', label: 'Result' }, { key: 'MS', label: 'ms' }], rows: c.log, note: 'A failed read is reported here and its dependent findings are omitted; nothing is filled in.', pageSize: 25 } },
  ];
  const failed = c.log.filter(l => l.RESULT.startsWith('ERROR')).length;
  const secs = Math.round((Date.now() - c.started) / 1000);
  const text = [
    `**${REPORT_TITLE} \u2014 ${c.sys}**`,
    '',
    `${F.named ? `Scope: ${[...F.namedMsg, ...F.namedBas, ...F.namedCim].join(', ')}.` : `Scope: all IDoc interfaces with partner profiles, traffic in the last ${c.months} months or custom definitions.`} ${fmt(I.length)} interfaces, ${fmt(segs.size)} segments and ${fmt(allFields.length)} fields were reverse-engineered from live ECC metadata${c.s4 ? ` and verified field by field in S/4HANA ${c.s4.label}` : ' (no S/4HANA system connected \u2014 S/4HANA mapping Requires Validation)'}.`,
    F.notFound.length ? `**Not found in the live ECC:** ${F.notFound.join(', ')} (checked EDMSG, EDBAS, EDCIM).` : '',
    `**Field verification:** ${[...fst.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k.replace('Verified \u2014 ', '')} ${fmt(v)}`).join(', ')}.`,
    `**Recommendations:** ${[...recs.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${fmt(v)}`).join(', ')}.`,
    `**Risks:** ${fmt(risks.filter(r => r.SEVERITY === 'High').length)} high, ${fmt(risks.filter(r => r.SEVERITY === 'Medium').length)} medium. **Test cases:** ${fmt(tcs.length)}.`,
    `Download the Word report (${filename}) below. ${failed ? `${failed} read(s) could not be completed \u2014 see Sources read.` : ''} Completed in ${secs}s.`,
  ].filter((l, i, a) => l || (i > 0 && a[i - 1])).join('\n');
  return { text, toolResults };
}

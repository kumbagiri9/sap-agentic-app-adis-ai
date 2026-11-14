// Analyze & Fix: specialized SAP S/4HANA error-resolution agents. Each agent reads live data, states the exact error,
// checks cross-module dependencies, derives the root cause from live evidence and proposes fixes. Executable fixes run
// only after explicit human approval through released OData interfaces, are verified by a live re-read, audited, and can
// be retried or rolled back where SAP allows it. Nothing is simulated: an empty or failed read is reported as such.
import { sapApi } from './sapService';
import { executeReadOnlySelect } from './hanaDbIntelligenceService';
import { activeSapSystem } from './platform/sapSystems';
import { runWithSapSystem } from './platform/sapContext';
import { parseFlist } from './abapLiveDataService';
import { fetchEntityMeta, UPDATE_TARGETS } from './liveUpdateService';
import { proposeSensitiveFicoAction, decideFicoActionProposal } from './ficoAutonomousActionsService';
import { proposeSensitiveQmAction, decideQmActionProposal } from './qmAutonomousActionsService';

type Row = Record<string, string>;
type Update = (agent: string, action: string) => void;
type WriteResult = { success: boolean; error?: string; data?: any };
type Verification = { ok: boolean; observed: string };

export type FixMode = 'EXECUTABLE' | 'MANUAL';
export interface ResolutionFix {
  fixId: string;
  title: string;
  mode: FixMode;
  risk: 'Low' | 'Medium' | 'High';
  recommended: boolean;
  interfaceUsed?: string;
  current?: Record<string, string>;
  proposed?: Record<string, string>;
  steps: string[];
  rollback?: string;
  whyManual?: string;
}
export interface ResolutionCase {
  caseId: string;
  agent: string;
  module: string;
  objectType: string;
  objectId: string;
  system: string;
  createdAt: string;
  status: 'ERROR_FOUND' | 'NO_ERROR' | 'NOT_FOUND';
  error: { headline: string; details: string[] };
  rootCause: { headline: string; evidence: string[] };
  dependencies: string[];
  businessImpact: string[];
  fixes: ResolutionFix[];
  sources: string[];
}
interface Executor {
  precheck: () => Promise<string | null>;
  execute: () => Promise<WriteResult>;
  verify: () => Promise<Verification>;
  rollback?: { describe: string; execute: () => Promise<WriteResult>; verify: () => Promise<Verification> };
}
type FixState = 'pending' | 'running' | 'executed' | 'failed' | 'rejected' | 'unverified' | 'rolled_back';
interface StoredCase { rc: ResolutionCase; systemId: string; expiresAt: number; executors: Map<string, Executor>; state: Map<string, FixState>; attempts: Map<string, number> }

const CASE_TTL_MS = 30 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const cases = new Map<string, StoredCase>();
let auditSink: ((entry: Record<string, unknown>) => void) | null = null;
export function setErrorResolutionAuditSink(sink: (entry: Record<string, unknown>) => void) { auditSink = sink; }
const audit = (event: string, data: Record<string, unknown>) => auditSink?.({ timestamp: new Date().toISOString(), event: `error_resolution_${event}`, ...data });

const ANALYZE_FIX = /\b(analy[sz]e|diagnose|investigate|troubleshoot|check|review)\b[^.?!]{0,80}?\b(and|&|\+|then)\s+(fix|resolve|repair|correct|solve)\b/i;
const FIX_ERROR = /^\s*(please\s+)?(fix|resolve|repair|solve)\s+(the\s+|this\s+|my\s+)?(errors?|issues?|problems?|failures?)\b/i;
export function isAnalyzeAndFixRequest(query: string): boolean {
  return ANALYZE_FIX.test(query) || FIX_ERROR.test(query);
}

// "Why didn't sales order X complete / how to fix it" gets the same live SD order analysis as Analyze & Fix.
export function isSalesOrderCompletionQuestion(query: string): boolean {
  return /\bsales\s*orders?\b/i.test(query)
    && /\b(complet\w*|finish\w*|clos\w*|stuck|pending|still\s+open|not\s+(processed|delivered|invoiced|billed))\b/i.test(query)
    && /\b(why|reason|root\s*cause|how\s+to\s+fix|fix|resolve)\b/i.test(query)
    && !/\b(remove|release|create|change|cancel|reject|delete|ship(ped|ping)?)\b/i.test(query)
    && detectErrorTarget(query)?.kind === 'SALES_ORDER';
}

const q = (v: string) => `'${String(v).replace(/'/g, "''")}'`;
const inList = (vals: string[]) => vals.map(q).join(', ');
const unpad = (s: string) => String(s || '').replace(/^0+(?=\d)/, '');
const fd = (d: string) => /^\d{8}$/.test(d || '') && d !== '00000000' ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : '';
const ft = (t: string) => /^\d{6}$/.test(t || '') ? `${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}` : '';
const num = (v: string) => { const s = String(v ?? '').trim(); const n = Number(s.endsWith('-') ? `-${s.slice(0, -1)}` : s); return Number.isFinite(n) ? n : 0; };
const money = (v: number, cur: string) => `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur}`.trim();
const qty = (v: number, unit: string) => `${v.toLocaleString('en-US', { maximumFractionDigits: 3 })} ${unit}`.trim();
const daysBetween = (from: string, to: string) => Math.round((Date.parse(fd(to)) - Date.parse(fd(from))) / 86400000);

class Ctx {
  sources: string[] = [];
  today = '';
  constructor(public upd: Update) {}
  async sel(source: string, sql: string, max = 500): Promise<Row[] | null> {
    const r: any = await executeReadOnlySelect(sql, max);
    if (!r || 'error' in r) { this.sources.push(`${source}: read failed \u2014 ${String(r?.error || 'no response').slice(0, 200)}`); return null; }
    this.sources.push(`${source}: ${r.totalRows} row(s)`);
    return (r.rows as any[]).map(x => Object.fromEntries(Object.entries(x).map(([k, v]) => [k.toUpperCase(), String(v ?? '').trim()])));
  }
  async loadToday() {
    const r = await this.sel('System date (SY-DATUM)', 'SELECT DISTINCT @sy-datum AS D FROM T000', 1);
    this.today = r?.[0]?.D || '';
  }
  async domainTexts(table: string, field: string): Promise<Map<string, string>> {
    const dom = (await this.sel(`DD03L (${table}-${field} domain)`, `SELECT DOMNAME FROM DD03L WHERE TABNAME = ${q(table)} AND FIELDNAME = ${q(field)} AND AS4LOCAL = 'A'`, 1))?.[0]?.DOMNAME;
    if (!dom) return new Map();
    return new Map(((await this.sel(`DD07T (${dom} texts)`, `SELECT DOMVALUE_L, DDTEXT FROM DD07T WHERE DOMNAME = ${q(dom)} AND DDLANGUAGE = @sy-langu AND AS4LOCAL = 'A'`)) || []).map(r => [r.DOMVALUE_L, r.DDTEXT]));
  }
  async fieldLabels(pairs: { table: string; field: string }[]): Promise<Map<string, string>> {
    if (!pairs.length) return new Map();
    const rows = await this.sel('DD03L/DD04T (field labels)', `SELECT L~TABNAME, L~FIELDNAME, T~SCRTEXT_L, T~DDTEXT FROM DD03L AS L INNER JOIN DD04T AS T ON T~ROLLNAME = L~ROLLNAME WHERE L~TABNAME IN ( ${inList([...new Set(pairs.map(p => p.table))])} ) AND L~FIELDNAME IN ( ${inList([...new Set(pairs.map(p => p.field))])} ) AND L~AS4LOCAL = 'A' AND T~AS4LOCAL = 'A' AND T~DDLANGUAGE = @sy-langu`, 500);
    return new Map((rows || []).map(r => [`${r.TABNAME}-${r.FIELDNAME}`, r.SCRTEXT_L || r.DDTEXT]));
  }
}

const inSystem = <T>(systemId: string, fn: () => Promise<T>) => (systemId ? runWithSapSystem(systemId, fn) : fn());
const genId = (prefix: string) => `${prefix}-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const target = (service: string, entitySet: string) => UPDATE_TARGETS.find(t => t.service === service && t.entitySet === entitySet) || { id: entitySet, module: '', label: entitySet, service, entitySet, synonyms: '' };

// One field of an OData entity changed from its live value to a new value; executable only if live $metadata marks it updatable.
async function fieldChangeFix(o: {
  fixId: string; title: string; risk: ResolutionFix['risk']; recommended: boolean; service: string; entitySet: string;
  keyPredicate: string; filter: string; field: string; from: string; to: string; fromLabel: string; toLabel: string; steps: string[]; manualSteps: string[];
}): Promise<{ fix: ResolutionFix; exec?: Executor }> {
  const base = { fixId: o.fixId, title: o.title, risk: o.risk, recommended: o.recommended };
  const manual = (why: string) => ({ fix: { ...base, mode: 'MANUAL' as FixMode, steps: o.manualSteps, whyManual: why } });
  const meta = await fetchEntityMeta(target(o.service, o.entitySet));
  if ('error' in meta) return manual(`The released interface ${o.service}/${o.entitySet} cannot be used here: ${meta.error}.`);
  const prop = meta.props.find(p => p.name === o.field);
  if (!meta.updatable || !prop?.updatable) return manual(`The live $metadata of ${o.service}/${o.entitySet} does not allow changing ${o.field}.`);
  const read = async (): Promise<string | null> => {
    const r = await sapApi.queryS8HOData(o.service, o.entitySet, `$filter=${o.filter}&$select=${o.field}&$top=1`);
    return Array.isArray(r) && r[0] ? String(r[0][o.field] ?? '') : null;
  };
  const current = await read();
  if (current === null) return manual(`The record could not be read through ${o.service}/${o.entitySet}, so a change through that interface cannot be verified.`);
  if (current !== o.from) return manual(`${o.service} reports ${o.field} = "${current}", not "${o.from}" as read from the database; re-run the analysis.`);
  const write = (value: string) => sapApi.writeS8HOData(o.service, o.entitySet, 'PATCH', o.keyPredicate, { [o.field]: value }) as Promise<WriteResult>;
  const check = (expected: string) => async (): Promise<Verification> => { const v = await read(); return { ok: v === expected, observed: `${o.field} = "${v ?? '(could not be read)'}"` }; };
  return {
    fix: {
      ...base, mode: 'EXECUTABLE', interfaceUsed: `OData ${o.service}/${o.entitySet} (PATCH ${o.field}, ETag-checked)`,
      current: { [o.field]: o.fromLabel }, proposed: { [o.field]: o.toLabel }, steps: o.steps,
      rollback: `Restore ${o.field} to "${o.from}" through the same interface (needs a separate approval).`
    },
    exec: {
      precheck: async () => { const v = await read(); return v === o.from ? null : `the live value of ${o.field} is now "${v ?? '(unreadable)'}", not "${o.from}" as shown when the fix was proposed`; },
      execute: () => write(o.to),
      verify: check(o.to),
      rollback: { describe: `Restore ${o.field} to "${o.from}"`, execute: () => write(o.from), verify: check(o.from) }
    }
  };
}

type AgentResult = { rc: Omit<ResolutionCase, 'caseId' | 'system' | 'createdAt' | 'sources'>; executors: Map<string, Executor> };
const notFound = (agent: string, module: string, objectType: string, objectId: string, where: string): AgentResult => ({
  rc: { agent, module, objectType, objectId, status: 'NOT_FOUND', error: { headline: `${objectType} ${objectId} does not exist in this system (no entry in ${where}).`, details: [] }, rootCause: { headline: 'Nothing to analyze.', evidence: [] }, dependencies: [], businessImpact: [], fixes: [] },
  executors: new Map()
});

// ---------------- SD: sales order ----------------
async function salesOrderAgent(ctx: Ctx, orderNo: string): Promise<AgentResult> {
  const AGENT = 'SD Order Resolution Agent';
  const v = /^\d+$/.test(orderNo) ? orderNo.padStart(10, '0') : orderNo.toUpperCase();
  const doc = unpad(v);
  ctx.upd(AGENT, `Reading sales order ${doc} (VBAK/VBAP/VBEP), incompletion log (VBUV) and change log...`);
  const h = (await ctx.sel('VBAK (sales order header)', `SELECT VBELN, AUART, ERDAT, ERNAM, KUNNR, VKORG, VTWEG, SPART, LIFSK, FAKSK, CMGST, GBSTK, LFSTK, FKSAK, UVALL, NETWR, WAERK, VDATU FROM VBAK WHERE VBELN = ${q(v)}`, 1))?.[0];
  if (!h) return notFound(AGENT, 'SD', 'Sales order', doc, 'VBAK');
  const sched = (await ctx.sel('VBEP (schedule-line delivery blocks)', `SELECT POSNR, ETENR, LIFSP FROM VBEP WHERE VBELN = ${q(v)} AND LIFSP <> ''`)) || [];
  const items = (await ctx.sel('VBAP (items)', `SELECT POSNR, MATNR, FAKSP, ABGRU FROM VBAP WHERE VBELN = ${q(v)}`)) || [];
  const incompl = (await ctx.sel('VBUV (incompletion log)', `SELECT POSNR, ETENR, PARVW, TBNAM, FDNAM FROM VBUV WHERE VBELN = ${q(v)}`)) || [];
  const changes = (await ctx.sel('CDHDR/CDPOS (block changes)', `SELECT H~USERNAME, H~UDATE, H~UTIME, H~TCODE, P~FNAME, P~TABKEY, P~VALUE_OLD, P~VALUE_NEW FROM CDHDR AS H INNER JOIN CDPOS AS P ON P~OBJECTCLAS = H~OBJECTCLAS AND P~OBJECTID = H~OBJECTID AND P~CHANGENR = H~CHANGENR WHERE H~OBJECTCLAS = 'VERKBELEG' AND H~OBJECTID = ${q(v)} AND P~FNAME IN ( 'LIFSK', 'FAKSK', 'LIFSP', 'FAKSP' ) ORDER BY H~UDATE, H~UTIME`)) || [];
  const delCodes = [...new Set([h.LIFSK, ...sched.map(s => s.LIFSP)].filter(Boolean))];
  const bilCodes = [...new Set([h.FAKSK, ...items.map(i => i.FAKSP)].filter(Boolean))];
  const delText = new Map(((delCodes.length ? await ctx.sel('TVLST (delivery block texts)', `SELECT LIFSP, VTEXT FROM TVLST WHERE SPRAS = @sy-langu AND LIFSP IN ( ${inList(delCodes)} )`) : []) || []).map(r => [r.LIFSP, r.VTEXT]));
  const bilText = new Map(((bilCodes.length ? await ctx.sel('TVFST (billing block texts)', `SELECT FAKSP, VTEXT FROM TVFST WHERE SPRAS = @sy-langu AND FAKSP IN ( ${inList(bilCodes)} )`) : []) || []).map(r => [r.FAKSP, r.VTEXT]));
  const cust = (await ctx.sel('KNA1 (customer)', `SELECT KUNNR, NAME1, AUFSD, LIFSD, FAKSD FROM KNA1 WHERE KUNNR = ${q(h.KUNNR)}`, 1))?.[0];
  const area = (await ctx.sel('KNVV (customer sales area)', `SELECT AUFSD, LIFSD, FAKSD FROM KNVV WHERE KUNNR = ${q(h.KUNNR)} AND VKORG = ${q(h.VKORG)} AND VTWEG = ${q(h.VTWEG)} AND SPART = ${q(h.SPART)}`, 1))?.[0];
  const tvak = (await ctx.sel('TVAK (order type defaults)', `SELECT LIFSK, FAKSK FROM TVAK WHERE AUART = ${q(h.AUART)}`, 1))?.[0] || {};
  const dels = (await ctx.sel('LIPS/LIKP (deliveries for the order)', `SELECT DISTINCT K~VBELN, K~WBSTK, K~KOSTK, K~FKSTK FROM LIPS AS P INNER JOIN LIKP AS K ON K~VBELN = P~VBELN WHERE P~VGBEL = ${q(v)}`)) || [];
  const lines = (await ctx.sel('VBEP (schedule lines: ordered vs confirmed)', `SELECT POSNR, ETENR, WMENG, BMENG, EDATU FROM VBEP WHERE VBELN = ${q(v)}`)) || [];
  const itemQty = (await ctx.sel('VBAP (item quantities)', `SELECT POSNR, MATNR, WERKS, KWMENG, VRKME, ABGRU FROM VBAP WHERE VBELN = ${q(v)}`)) || [];
  const bills = (await ctx.sel('VBRP (billing documents for the order)', `SELECT DISTINCT VBELN FROM VBRP WHERE AUBEL = ${q(v)}`)) || [];
  const unconf = itemQty.filter(i => !i.ABGRU).map(i => {
    const ls = lines.filter(l => l.POSNR === i.POSNR);
    return { i, ordered: ls.reduce((a, l) => a + num(l.WMENG), 0), confirmed: ls.reduce((a, l) => a + num(l.BMENG), 0) };
  }).filter(x => x.ordered > 0 && x.confirmed < x.ordered);
  const umats = [...new Set(unconf.map(x => x.i.MATNR).filter(Boolean))];
  const ustock = umats.length ? (await ctx.sel('MARD (stock of unconfirmed items)', `SELECT MATNR, WERKS, LABST FROM MARD WHERE MATNR IN ( ${inList(umats)} )`)) || [] : [];
  const gb = await ctx.domainTexts('VBAK', 'GBSTK');
  const stTxt = (c: string) => c ? `${c} ${gb.get(c) || ''}`.trim() : 'not relevant';
  const cm = await ctx.domainTexts('VBAK', 'CMGST');
  const labels = await ctx.fieldLabels(incompl.map(r => ({ table: r.TBNAM, field: r.FDNAM })));
  const custName = `${h.KUNNR}${cust?.NAME1 ? ` (${cust.NAME1})` : ''}`;
  const lastSet = (field: string, code: string) => changes.filter(c => c.FNAME === field && c.VALUE_NEW === code).pop();
  const origin = (field: 'LIFSK' | 'FAKSK', code: string, custField: 'LIFSD' | 'FAKSD') => {
    const set = lastSet(field, code);
    if (set) return `set by user ${set.USERNAME} on ${fd(set.UDATE)} ${ft(set.UTIME)}${set.TCODE ? ` in ${set.TCODE}` : ''} (changed from "${set.VALUE_OLD || 'blank'}"), per the order change log`;
    if ((tvak as Row)[field] === code) return `proposed automatically by order type ${h.AUART} (TVAK default ${code})`;
    if (area?.[custField] === code || cust?.[custField] === code) return `copied from the customer master of ${h.KUNNR} (${area?.[custField] === code ? 'sales area' : 'central'} block ${code})`;
    return `present since the order was created by ${h.ERNAM} on ${fd(h.ERDAT)}; no change-log entry, no order-type default and no customer-master block carries this code, so it was entered at creation`;
  };
  const errors: string[] = [], causes: string[] = [];
  if (h.LIFSK) { errors.push(`Header delivery block ${h.LIFSK} \u2014 ${delText.get(h.LIFSK) || 'no text'}: no delivery can be created.`); causes.push(`Delivery block ${h.LIFSK}: ${origin('LIFSK', h.LIFSK, 'LIFSD')}.`); }
  for (const s of sched) { errors.push(`Item ${unpad(s.POSNR)} schedule line ${unpad(s.ETENR)} delivery block ${s.LIFSP} \u2014 ${delText.get(s.LIFSP) || 'no text'}.`); }
  if (h.FAKSK) { errors.push(`Header billing block ${h.FAKSK} \u2014 ${bilText.get(h.FAKSK) || 'no text'}: no invoice can be created.`); causes.push(`Billing block ${h.FAKSK}: ${origin('FAKSK', h.FAKSK, 'FAKSD')}.`); }
  for (const i of items.filter(x => x.FAKSP)) errors.push(`Item ${unpad(i.POSNR)} billing block ${i.FAKSP} \u2014 ${bilText.get(i.FAKSP) || 'no text'}.`);
  if (['B', 'C'].includes(h.CMGST)) { errors.push(`Credit status ${h.CMGST} \u2014 ${cm.get(h.CMGST) || ''}: the credit check failed.`.replace(' \u2014 :', ':')); causes.push(`Credit check: status ${h.CMGST} (${cm.get(h.CMGST) || 'no text'}) \u2014 the customer's credit exposure exceeded the limit when the order was checked.`); }
  if (incompl.length) {
    const fields = [...new Set(incompl.map(r => `${labels.get(`${r.TBNAM}-${r.FDNAM}`) || r.FDNAM} (${r.TBNAM}-${r.FDNAM}${r.POSNR !== '000000' ? `, item ${unpad(r.POSNR)}` : ''}${r.PARVW ? `, partner ${r.PARVW}` : ''})`))];
    errors.push(`Incomplete: ${incompl.length} required field(s) missing.`);
    causes.push(`Incompletion log: missing ${fields.slice(0, 8).join('; ')}${fields.length > 8 ? ` and ${fields.length - 8} more` : ''}.`);
  }
  const custBlocks = [cust?.AUFSD && `central order block ${cust.AUFSD}`, area?.AUFSD && `sales-area order block ${area.AUFSD}`].filter(Boolean) as string[];
  if (custBlocks.length) errors.push(`Customer ${custName} has ${custBlocks.join(' and ')}.`);
  const openDel = dels.filter(d => d.WBSTK !== 'C');
  const unbilled = dels.filter(d => d.WBSTK === 'C' && d.FKSTK && d.FKSTK !== 'C');
  const stockOf = (m: string, w: string) => ustock.filter(s => s.MATNR === m && s.WERKS === w).reduce((a, s) => a + num(s.LABST), 0);
  const overdue = !!ctx.today && /^\d{8}$/.test(h.VDATU) && h.VDATU !== '00000000' && h.VDATU < ctx.today;
  let stage = h.GBSTK === 'C' ? 'Completely processed.' : '';
  if (h.GBSTK !== 'C') {
    if (!dels.length) {
      stage = `Not delivered: no outbound delivery exists (overall status ${stTxt(h.GBSTK)}, delivery status ${stTxt(h.LFSTK)}).`;
      for (const u of unconf) {
        const have = stockOf(u.i.MATNR, u.i.WERKS);
        errors.push(`Item ${unpad(u.i.POSNR)} (${u.i.MATNR}): ${qty(u.ordered, u.i.VRKME)} ordered but only ${qty(u.confirmed, u.i.VRKME)} confirmed by the availability check.`);
        causes.push(`Item ${unpad(u.i.POSNR)} (${u.i.MATNR}, plant ${u.i.WERKS}): ${qty(u.ordered - u.confirmed, u.i.VRKME)} not confirmed \u2014 ${have > 0 ? `${qty(have, u.i.VRKME)} unrestricted stock exists in plant ${u.i.WERKS} now, so a new availability check can confirm it` : `there is no unrestricted stock in plant ${u.i.WERKS}`}; an unconfirmed quantity cannot be delivered.`);
      }
      if (!errors.length && overdue) {
        errors.push(`Order is due (requested delivery ${fd(h.VDATU)}) but no delivery has been created.`);
        causes.push('Nothing blocks the order and the quantity is confirmed; the outbound delivery was simply not created (not picked up by the delivery due list VL10A or not created manually).');
      }
    } else if (openDel.length) {
      stage = `Delivered but not shipped: goods issue is not posted for delivery ${openDel.map(d => unpad(d.VBELN)).join(', ')}.`;
      errors.push(`Goods issue not posted for delivery ${openDel.map(d => unpad(d.VBELN)).join(', ')}.`);
      for (const d of openDel) causes.push(`Delivery ${unpad(d.VBELN)}: picking status ${stTxt(d.KOSTK)}, goods movement status ${stTxt(d.WBSTK)} \u2014 shipping is not finished.`);
    } else if (unbilled.length || (h.FKSAK && h.FKSAK !== 'C')) {
      stage = `Shipped but not invoiced: ${bills.length ? `billing document(s) ${bills.map(b => unpad(b.VBELN)).join(', ')} exist but billing is not complete` : 'no billing document exists'}.`;
      errors.push(`Not invoiced: ${unbilled.length ? `delivery ${unbilled.map(d => unpad(d.VBELN)).join(', ')} has billing status ${stTxt(unbilled[0].FKSTK)}` : `order-related billing status ${stTxt(h.FKSAK)}`}.`);
      causes.push(h.FAKSK ? `Billing block ${h.FAKSK} prevents the invoice.` : 'Nothing blocks billing; the billing run (VF04) has not processed this document yet.');
    } else {
      stage = `Overall status ${stTxt(h.GBSTK)}, delivery status ${stTxt(h.LFSTK)}.`;
    }
  }
  const deps = [
    `Processing stage: ${stage || `overall status ${stTxt(h.GBSTK)}`}`,
    `Customer master ${custName}: ${[cust?.LIFSD && `delivery block ${cust.LIFSD}`, cust?.FAKSD && `billing block ${cust.FAKSD}`, ...custBlocks].filter(Boolean).join(', ') || 'no blocks'}.`,
    `Credit management: status ${h.CMGST ? `${h.CMGST} ${cm.get(h.CMGST) || ''}`.trim() : 'not checked'}.`,
    `Logistics: ${dels.length ? `${dels.length} delivery document(s): ${dels.map(d => `${unpad(d.VBELN)} (goods issue ${d.WBSTK || '-'})`).join(', ')}` : 'no delivery created yet'}.`,
    `Billing: ${bills.length ? `billing document(s) ${bills.map(b => unpad(b.VBELN)).join(', ')}` : 'no billing document yet'}.`,
    `Order type ${h.AUART} default blocks: delivery ${(tvak as Row).LIFSK || 'none'}, billing ${(tvak as Row).FAKSK || 'none'}.`
  ];
  const impact = [`Net value ${money(num(h.NETWR), h.WAERK)} for customer ${custName}.`];
  if (ctx.today && /^\d{8}$/.test(h.VDATU) && h.VDATU !== '00000000') {
    const late = daysBetween(h.VDATU, ctx.today);
    impact.push(h.LFSTK === 'C' ? `Requested delivery date ${fd(h.VDATU)}; the order is fully delivered.` : late > 0 ? `Requested delivery date ${fd(h.VDATU)} is ${late} day(s) in the past \u2014 the customer is already waiting.` : `Requested delivery date ${fd(h.VDATU)} (in ${-late} day(s)).`);
  }
  if (h.LIFSK || sched.length) impact.push('Shipping, picking and goods issue are stopped until the delivery block is removed.');
  if (h.FAKSK) impact.push('Revenue cannot be invoiced until the billing block is removed.');

  const fixes: ResolutionFix[] = []; const executors = new Map<string, Executor>();
  const add = (r: { fix: ResolutionFix; exec?: Executor }) => { fixes.push(r.fix); if (r.exec) executors.set(r.fix.fixId, r.exec); };
  if (h.LIFSK) add(await fieldChangeFix({
    fixId: 'SD-DLB', title: `Remove header delivery block ${h.LIFSK} (${delText.get(h.LIFSK) || ''}) from order ${doc}`.replace(' ()', ''), risk: 'Medium', recommended: true,
    service: 'API_SALES_ORDER_SRV', entitySet: 'A_SalesOrder', keyPredicate: `SalesOrder='${doc}'`, filter: `SalesOrder eq '${doc}'`, field: 'DeliveryBlockReason',
    from: h.LIFSK, to: '', fromLabel: `${h.LIFSK} ${delText.get(h.LIFSK) || ''}`.trim(), toLabel: '(no block)',
    steps: [`Confirm the reason "${delText.get(h.LIFSK) || h.LIFSK}" no longer applies.`, 'Approve: the block is cleared through the released Sales Order API and re-read to confirm.', 'Then create the delivery (VL01N or delivery due list VL10A).'],
    manualSteps: [`VA02 \u2192 order ${doc} \u2192 Sales tab \u2192 clear Delivery Block \u2192 Save.`, 'Then create the delivery (VL01N / VL10A).']
  }));
  if (h.FAKSK) add(await fieldChangeFix({
    fixId: 'SD-BLB', title: `Remove header billing block ${h.FAKSK} (${bilText.get(h.FAKSK) || ''}) from order ${doc}`.replace(' ()', ''), risk: 'Medium', recommended: !h.LIFSK,
    service: 'API_SALES_ORDER_SRV', entitySet: 'A_SalesOrder', keyPredicate: `SalesOrder='${doc}'`, filter: `SalesOrder eq '${doc}'`, field: 'HeaderBillingBlockReason',
    from: h.FAKSK, to: '', fromLabel: `${h.FAKSK} ${bilText.get(h.FAKSK) || ''}`.trim(), toLabel: '(no block)',
    steps: [`Confirm the reason "${bilText.get(h.FAKSK) || h.FAKSK}" has been resolved.`, 'Approve: the block is cleared through the released Sales Order API and re-read to confirm.', 'Then bill the order (VF01 / billing due list VF04).'],
    manualSteps: [`VA02 \u2192 order ${doc} \u2192 Billing tab \u2192 clear Billing Block \u2192 Save (or V.23).`]
  }));
  for (const s of sched) fixes.push({ fixId: `SD-SLB-${unpad(s.POSNR)}-${unpad(s.ETENR)}`, title: `Remove schedule-line delivery block ${s.LIFSP} (item ${unpad(s.POSNR)})`, mode: 'MANUAL', risk: 'Medium', recommended: !h.LIFSK, steps: [`VA02 \u2192 order ${doc} \u2192 item ${unpad(s.POSNR)} \u2192 Schedule lines \u2192 clear Delivery Block \u2192 Save.`], whyManual: 'No schedule-line block change is exposed by the released Sales Order API used here.' });
  for (const i of items.filter(x => x.FAKSP)) fixes.push({ fixId: `SD-IBB-${unpad(i.POSNR)}`, title: `Remove item billing block ${i.FAKSP} (item ${unpad(i.POSNR)})`, mode: 'MANUAL', risk: 'Medium', recommended: false, steps: [`VA02 \u2192 order ${doc} \u2192 item ${unpad(i.POSNR)} \u2192 Billing tab \u2192 clear Billing Block \u2192 Save.`], whyManual: 'Item billing blocks are maintained in the order item; not changed automatically here.' });
  if (['B', 'C'].includes(h.CMGST)) fixes.push({ fixId: 'SD-CRD', title: 'Release the credit block after a credit decision', mode: 'MANUAL', risk: 'High', recommended: !h.LIFSK && !h.FAKSK, steps: [`Review the customer's exposure (UKM_BP / credit segment).`, `Release order ${doc} in VKM1 (or the credit case in UKM_CASE) once approved by credit management.`], whyManual: 'Credit release is a credit-management decision; no released API for it is available here.' });
  if (incompl.length) fixes.push({ fixId: 'SD-INC', title: 'Complete the missing order data', mode: 'MANUAL', risk: 'Low', recommended: !fixes.some(f => f.recommended), steps: [`VA02 \u2192 order ${doc} \u2192 Edit \u2192 Incompletion log \u2192 maintain each missing field listed above \u2192 Save.`], whyManual: 'The correct values are business data that a person has to supply.' });
  if (custBlocks.length) fixes.push({ fixId: 'SD-CUS', title: `Review the order block on customer ${h.KUNNR}`, mode: 'MANUAL', risk: 'High', recommended: false, steps: [`BP \u2192 customer ${h.KUNNR} \u2192 Sales and Distribution / Status \u2192 remove the order block if no longer valid.`], whyManual: 'Changing customer master blocks affects every order of this customer and needs a business decision.' });
  const noRec = () => !fixes.some(f => f.recommended);
  if (h.GBSTK !== 'C' && !dels.length && unconf.length) fixes.push({ fixId: 'SD-ATP', title: 'Make the quantity available and re-confirm the order items', mode: 'MANUAL', risk: 'Medium', recommended: noRec(), steps: unconf.map(u => stockOf(u.i.MATNR, u.i.WERKS) > 0 ? `${u.i.MATNR}: stock exists in plant ${u.i.WERKS}; VA02 \u2192 order ${doc} \u2192 item ${unpad(u.i.POSNR)} \u2192 availability check to confirm ${qty(u.ordered - u.confirmed, u.i.VRKME)}.` : `${u.i.MATNR}: procure or produce ${qty(u.ordered - u.confirmed, u.i.VRKME)} for plant ${u.i.WERKS} (MD04 shows the supply situation), then re-run the availability check in VA02 or rescheduling V_V2.`), whyManual: 'Availability confirmation and stock supply are planning decisions; no released API re-runs the availability check here.' });
  if (h.GBSTK !== 'C' && !dels.length && !unconf.length && !h.LIFSK && !sched.length && !['B', 'C'].includes(h.CMGST) && !incompl.length) fixes.push({ fixId: 'SD-DLV', title: `Create the outbound delivery for order ${doc}`, mode: 'MANUAL', risk: 'Low', recommended: noRec(), steps: [`VL01N with order ${doc} (or the delivery due list VL10A).`], whyManual: 'Delivery creation is not exposed as an approved action for this app.' });
  if (h.GBSTK !== 'C' && openDel.length) fixes.push({ fixId: 'SD-PGI', title: `Complete picking and post goods issue for delivery ${openDel.map(d => unpad(d.VBELN)).join(', ')}`, mode: 'MANUAL', risk: 'Medium', recommended: noRec(), steps: openDel.map(d => `VL02N \u2192 delivery ${unpad(d.VBELN)} \u2192 confirm picking \u2192 Post Goods Issue (or ask "Analyze and fix delivery ${unpad(d.VBELN)}").`), whyManual: 'Goods issue is not exposed as an approved action for this app.' });
  if (h.GBSTK !== 'C' && !openDel.length && (unbilled.length || (h.FKSAK && h.FKSAK !== 'C')) && !h.FAKSK) fixes.push({ fixId: 'SD-BIL', title: `Create the invoice for order ${doc}`, mode: 'MANUAL', risk: 'Low', recommended: noRec(), steps: [`VF01 for ${unbilled.length ? `delivery ${unbilled.map(d => unpad(d.VBELN)).join(', ')}` : `order ${doc}`} (or the billing due list VF04).`], whyManual: 'Billing is not exposed as an approved action for this app.' });
  const status = errors.length ? 'ERROR_FOUND' : 'NO_ERROR';
  return {
    rc: {
      agent: AGENT, module: 'SD', objectType: 'Sales order', objectId: doc, status,
      error: status === 'NO_ERROR' ? { headline: `Sales order ${doc} has no block, credit hold or incompletion.`, details: [stage || `Overall status ${h.GBSTK || '-'}, delivery status ${h.LFSTK || '-'}.`] } : { headline: errors[0], details: errors.slice(1) },
      rootCause: { headline: causes[0] || (status === 'NO_ERROR' ? 'No error to explain.' : errors[0]), evidence: causes.slice(1) },
      dependencies: deps, businessImpact: impact, fixes
    },
    executors
  };
}

// ---------------- LE: outbound delivery ----------------
async function deliveryAgent(ctx: Ctx, deliveryNo: string): Promise<AgentResult> {
  const AGENT = 'Logistics Delivery Resolution Agent';
  const v = deliveryNo.padStart(10, '0'); const doc = unpad(v);
  ctx.upd(AGENT, `Reading delivery ${doc} (LIKP/LIPS), stock (MARD) and the source orders...`);
  const h = (await ctx.sel('LIKP (delivery header)', `SELECT VBELN, LIFSK, WBSTK, KOSTK, GBSTK, UVALL, WADAT, WADAT_IST, VSTEL, KUNNR, ERDAT, ERNAM FROM LIKP WHERE VBELN = ${q(v)}`, 1))?.[0];
  if (!h) return notFound(AGENT, 'LE', 'Outbound delivery', doc, 'LIKP');
  const items = (await ctx.sel('LIPS (delivery items)', `SELECT POSNR, MATNR, LFIMG, VRKME, WERKS, LGORT, VGBEL, KOSTA, WBSTA FROM LIPS WHERE VBELN = ${q(v)}`)) || [];
  const incompl = (await ctx.sel('VBUV (incompletion log)', `SELECT POSNR, TBNAM, FDNAM FROM VBUV WHERE VBELN = ${q(v)}`)) || [];
  const open = items.filter(i => i.WBSTA !== 'C');
  const mats = [...new Set(open.map(i => i.MATNR).filter(Boolean))];
  const stock = mats.length ? (await ctx.sel('MARD (unrestricted stock)', `SELECT MATNR, WERKS, LGORT, LABST FROM MARD WHERE MATNR IN ( ${inList(mats)} )`)) || [] : [];
  const orders = [...new Set(items.map(i => i.VGBEL).filter(Boolean))];
  const srcBlocks = orders.length ? (await ctx.sel('VBAK (source order blocks)', `SELECT VBELN, LIFSK, CMGST FROM VBAK WHERE VBELN IN ( ${inList(orders)} )`)) || [] : [];
  const blockText = h.LIFSK ? (await ctx.sel('TVLST (block text)', `SELECT VTEXT FROM TVLST WHERE SPRAS = @sy-langu AND LIFSP = ${q(h.LIFSK)}`, 1))?.[0]?.VTEXT || '' : '';
  const st = await ctx.domainTexts('LIKP', 'WBSTK');
  const labels = await ctx.fieldLabels(incompl.map(r => ({ table: r.TBNAM, field: r.FDNAM })));
  const shortages = open.map(i => {
    const have = stock.filter(s => s.MATNR === i.MATNR && s.WERKS === i.WERKS && (!i.LGORT || s.LGORT === i.LGORT)).reduce((a, s) => a + num(s.LABST), 0);
    return { i, have, need: num(i.LFIMG) };
  }).filter(x => x.have < x.need);
  const errors: string[] = [], causes: string[] = [];
  if (h.LIFSK) { errors.push(`Delivery block ${h.LIFSK} \u2014 ${blockText || 'no text'} on delivery ${doc}.`); causes.push(`Delivery block ${h.LIFSK} (${blockText || 'no text'}) is set on the delivery header.`); }
  if (h.WBSTK !== 'C' && ctx.today && /^\d{8}$/.test(h.WADAT) && h.WADAT !== '00000000' && h.WADAT < ctx.today) errors.push(`Goods issue not posted: planned goods issue date ${fd(h.WADAT)} has passed (goods movement status ${h.WBSTK} ${st.get(h.WBSTK) || ''}).`.trim());
  if (h.KOSTK && h.KOSTK !== 'C' && h.WBSTK !== 'C') causes.push(`Picking is not complete (picking status ${h.KOSTK}); goods issue is only possible after picking.`);
  for (const s of shortages) { errors.push(`Item ${unpad(s.i.POSNR)}: ${qty(s.need, s.i.VRKME)} of ${s.i.MATNR} needed but only ${qty(s.have, s.i.VRKME)} unrestricted in plant ${s.i.WERKS}${s.i.LGORT ? ` / ${s.i.LGORT}` : ''}.`); causes.push(`Stock shortage for ${s.i.MATNR} (${qty(s.need - s.have, s.i.VRKME)} missing) \u2014 goods issue would fail with a deficit of stock.`); }
  if (incompl.length) { errors.push(`Delivery is incomplete (${incompl.length} field(s)).`); causes.push(`Missing: ${[...new Set(incompl.map(r => labels.get(`${r.TBNAM}-${r.FDNAM}`) || r.FDNAM))].join(', ')}.`); }
  const deps = [
    `Source sales order(s): ${srcBlocks.length ? srcBlocks.map(o => `${unpad(o.VBELN)}${o.LIFSK ? ` (delivery block ${o.LIFSK})` : ''}${['B', 'C'].includes(o.CMGST) ? ` (credit status ${o.CMGST})` : ''}`).join(', ') : 'none referenced'}.`,
    `Inventory: ${open.length ? `${open.length - shortages.length} of ${open.length} open item(s) have enough unrestricted stock` : 'all items already goods-issued'}.`,
    `Warehouse: picking status ${h.KOSTK || 'not relevant'}, goods movement status ${h.WBSTK || '-'} ${st.get(h.WBSTK) || ''}.`.trim()
  ];
  const impact = [`Customer ${h.KUNNR || '-'}; ${items.length} item(s) from shipping point ${h.VSTEL}.`];
  if (ctx.today && /^\d{8}$/.test(h.WADAT) && h.WADAT !== '00000000' && h.WBSTK !== 'C') { const late = daysBetween(h.WADAT, ctx.today); if (late > 0) impact.push(`Shipment is ${late} day(s) late against the planned goods issue date ${fd(h.WADAT)}.`); }
  if (h.WBSTK !== 'C') impact.push('Billing cannot start until goods issue is posted.');
  const fixes: ResolutionFix[] = []; const executors = new Map<string, Executor>();
  if (h.LIFSK) { const r = await fieldChangeFix({
    fixId: 'LE-DLB', title: `Remove delivery block ${h.LIFSK} from delivery ${doc}`, risk: 'Medium', recommended: true,
    service: 'API_OUTBOUND_DELIVERY_SRV', entitySet: 'A_OutbDeliveryHeader', keyPredicate: `DeliveryDocument='${doc}'`, filter: `DeliveryDocument eq '${doc}'`, field: 'DeliveryBlockReason',
    from: h.LIFSK, to: '', fromLabel: `${h.LIFSK} ${blockText}`.trim(), toLabel: '(no block)',
    steps: ['Confirm the block reason no longer applies.', 'Approve: the block is cleared through the released Outbound Delivery API and re-read to confirm.'],
    manualSteps: [`VL02N \u2192 delivery ${doc} \u2192 header \u2192 clear Delivery Block \u2192 Save.`]
  }); fixes.push(r.fix); if (r.exec) executors.set(r.fix.fixId, r.exec); }
  if (shortages.length) fixes.push({ fixId: 'LE-STK', title: 'Make the missing stock available', mode: 'MANUAL', risk: 'Medium', recommended: !h.LIFSK, steps: shortages.map(s => `${s.i.MATNR}: receive or transfer ${qty(s.need - s.have, s.i.VRKME)} into plant ${s.i.WERKS}${s.i.LGORT ? ` / ${s.i.LGORT}` : ''} (MIGO), or reduce the delivery quantity.`), whyManual: 'Stock postings need physical goods; no automatic posting is done.' });
  if (incompl.length) fixes.push({ fixId: 'LE-INC', title: 'Complete the delivery data', mode: 'MANUAL', risk: 'Low', recommended: false, steps: [`VL02N \u2192 delivery ${doc} \u2192 Extras \u2192 Incompletion log \u2192 maintain the missing fields.`], whyManual: 'The missing values must be supplied by a person.' });
  if (h.WBSTK !== 'C' && !h.LIFSK && !shortages.length) fixes.push({ fixId: 'LE-PGI', title: `Complete picking and post goods issue for delivery ${doc}`, mode: 'MANUAL', risk: 'Medium', recommended: true, steps: ['Confirm picking (VL02N / warehouse tasks).', `Post goods issue in VL02N or VL06G for delivery ${doc}.`], whyManual: 'Goods issue for this delivery is not exposed as an approved action in this landscape.' });
  const status = errors.length ? 'ERROR_FOUND' : 'NO_ERROR';
  return { rc: { agent: AGENT, module: 'LE', objectType: 'Outbound delivery', objectId: doc, status, error: status === 'NO_ERROR' ? { headline: `Delivery ${doc} shows no block, shortage or overdue goods issue.`, details: [`Goods movement status ${h.WBSTK || '-'}.`] } : { headline: errors[0], details: errors.slice(1) }, rootCause: { headline: causes[0] || (status === 'NO_ERROR' ? 'No error to explain.' : errors[0]), evidence: causes.slice(1) }, dependencies: deps, businessImpact: impact, fixes }, executors };
}

// ---------------- FI: supplier invoice ----------------
async function supplierInvoiceAgent(ctx: Ctx, invoiceNo: string, year: string): Promise<AgentResult> {
  const AGENT = 'FI Invoice Resolution Agent';
  ctx.upd(AGENT, `Reading supplier invoice ${invoiceNo} (RBKP/RSEG), purchase order history (EKBE/EKPO) and supplier (LFA1)...`);
  const hs = (await ctx.sel('RBKP (invoice header)', `SELECT BELNR, GJAHR, BUKRS, LIFNR, ZLSPR, RBSTAT, RMWWR, WAERS, BLDAT, BUDAT, ZFBDT, ZBD1T, USNAM FROM RBKP WHERE BELNR = ${q(invoiceNo)}${year ? ` AND GJAHR = ${q(year)}` : ''}`, 5)) || [];
  if (!hs.length) return notFound(AGENT, 'FI', 'Supplier invoice', invoiceNo, 'RBKP');
  const h = hs.sort((a, b) => b.GJAHR.localeCompare(a.GJAHR))[0];
  const items = (await ctx.sel('RSEG (invoice items)', `SELECT BUZEI, EBELN, EBELP, MENGE, BSTME, WRBTR, SPGRP, SPGRM, SPGRT, SPGRG, SPGRV, SPGRQ, SPGRS, SPGRC FROM RSEG WHERE BELNR = ${q(h.BELNR)} AND GJAHR = ${q(h.GJAHR)}`)) || [];
  const pos = [...new Set(items.map(i => i.EBELN).filter(Boolean))];
  const hist = pos.length ? (await ctx.sel('EKBE (PO history)', `SELECT EBELN, EBELP, VGABE, MENGE, SHKZG FROM EKBE WHERE EBELN IN ( ${inList(pos)} ) AND VGABE IN ( '1', '2' )`, 5000)) || [] : [];
  const poItems = pos.length ? (await ctx.sel('EKPO (PO items)', `SELECT EBELN, EBELP, NETPR, PEINH, MENGE, MEINS FROM EKPO WHERE EBELN IN ( ${inList(pos)} )`, 2000)) || [] : [];
  const sup = (await ctx.sel('LFA1 (supplier)', `SELECT LIFNR, NAME1, SPERR, SPERM FROM LFA1 WHERE LIFNR = ${q(h.LIFNR)}`, 1))?.[0];
  const blockText = h.ZLSPR ? (await ctx.sel('T008T (payment block text)', `SELECT TEXTL FROM T008T WHERE SPRAS = @sy-langu AND ZAHLS = ${q(h.ZLSPR)}`, 1))?.[0]?.TEXTL || '' : '';
  const rbstat = await ctx.domainTexts('RBKP', 'RBSTAT');
  const sumBy = (vgabe: string, ebeln: string, ebelp: string) => hist.filter(x => x.VGABE === vgabe && x.EBELN === ebeln && x.EBELP === ebelp).reduce((a, x) => a + (x.SHKZG === 'H' ? -num(x.MENGE) : num(x.MENGE)), 0);
  const indicators: Record<string, string> = { SPGRP: 'price variance', SPGRM: 'quantity variance', SPGRT: 'date variance', SPGRG: 'order price quantity', SPGRV: 'project budget', SPGRQ: 'manual block', SPGRS: 'amount (stochastic) block', SPGRC: 'quality inspection' };
  const blocked = items.map(i => ({ i, why: Object.entries(indicators).filter(([k]) => i[k] === 'X').map(([, t]) => t) })).filter(x => x.why.length);
  const errors: string[] = [], causes: string[] = [];
  const isBlocked = !!h.ZLSPR;
  if (isBlocked) errors.push(`Payment block ${h.ZLSPR} \u2014 ${blockText || 'no text'}: the invoice will not be paid by the payment run.`);
  if (h.RBSTAT && h.RBSTAT !== '5') errors.push(`Invoice status ${h.RBSTAT} \u2014 ${rbstat.get(h.RBSTAT) || ''} (not posted).`.replace(' \u2014  ', ' '));
  if (sup?.SPERR) errors.push(`Supplier ${h.LIFNR} is blocked for posting.`);
  if (h.ZLSPR === 'R' || (isBlocked && blocked.length)) for (const b of blocked) {
    const po = poItems.find(p => p.EBELN === b.i.EBELN && p.EBELP === b.i.EBELP);
    const gr = sumBy('1', b.i.EBELN, b.i.EBELP), ir = sumBy('2', b.i.EBELN, b.i.EBELP);
    const unit = num(b.i.MENGE) ? num(b.i.WRBTR) / num(b.i.MENGE) : 0;
    const poUnit = po ? num(po.NETPR) / (num(po.PEINH) || 1) : 0;
    causes.push(`Item ${unpad(b.i.BUZEI)} (PO ${b.i.EBELN}/${unpad(b.i.EBELP)}): ${b.why.join(', ')} \u2014 goods received ${qty(gr, b.i.BSTME)}, invoiced ${qty(ir, b.i.BSTME)}${po ? `, invoice price ${unit.toFixed(2)} vs PO price ${poUnit.toFixed(2)} ${h.WAERS}` : ''}.`);
  }
  if (h.ZLSPR === 'A') causes.unshift(`Payment block A (${blockText || 'blocked for payment'}) is a manual block set on the invoice${h.USNAM ? ` (invoice entered by ${h.USNAM})` : ''}; it is not caused by a price or quantity variance${blocked.length ? ', although variance indicators also exist on some items' : ''}.`);
  if (h.ZLSPR === 'R') causes.unshift('Payment block R (invoice verification): the invoice exceeded the tolerances during entry and was blocked automatically until the variances are released.');
  const due = /^\d{8}$/.test(h.ZFBDT) && h.ZFBDT !== '00000000' ? new Date(Date.parse(fd(h.ZFBDT)) + num(h.ZBD1T) * 86400000).toISOString().slice(0, 10).replace(/-/g, '') : '';
  const impact = [`Invoice amount ${money(num(h.RMWWR), h.WAERS)} for supplier ${h.LIFNR}${sup?.NAME1 ? ` (${sup.NAME1})` : ''}, company code ${h.BUKRS}.`];
  if (due && ctx.today) { const late = daysBetween(due, ctx.today); impact.push(late > 0 ? `Due date ${fd(due)} passed ${late} day(s) ago \u2014 late-payment and supplier-relationship risk.` : `Due date ${fd(due)} (in ${-late} day(s)).`); }
  const deps = [
    `Supplier ${h.LIFNR}: posting block ${sup?.SPERR || 'none'}, purchasing block ${sup?.SPERM || 'none'}.`,
    `Purchase orders: ${pos.length ? pos.join(', ') : 'none (invoice without PO reference)'}.`,
    `Goods receipts vs invoice: ${blocked.length ? `${blocked.length} item(s) carry variance indicators` : 'no variance indicators on the items'}.`
  ];
  const fixes: ResolutionFix[] = []; const executors = new Map<string, Executor>();
  const readBlock = async () => (await ctx.sel('RBKP (re-read payment block)', `SELECT ZLSPR FROM RBKP WHERE BELNR = ${q(h.BELNR)} AND GJAHR = ${q(h.GJAHR)}`, 1))?.[0]?.ZLSPR ?? null;
  if (h.ZLSPR === 'R') {
    fixes.push({ fixId: 'FI-REL', title: `Release invoice ${h.BELNR}/${h.GJAHR} from the invoice-verification block`, mode: 'EXECUTABLE', risk: 'Medium', recommended: true, interfaceUsed: 'OData API_SUPPLIERINVOICE_PROCESS_SRV function import Release', current: { PaymentBlock: `R ${blockText}`.trim() }, proposed: { PaymentBlock: '(released)' }, steps: ['Confirm the variances listed above are acceptable (or have been corrected by a goods receipt / PO price change).', 'Approve: SAP releases the invoice (same logic as MRBR); the block is re-read to confirm.'], rollback: 'SAP offers no API to re-block a released invoice; set a payment block manually in MIR4/FB02 if needed.' });
    executors.set('FI-REL', {
      precheck: async () => { const z = await readBlock(); return z === 'R' ? null : `the invoice payment block is now "${z ?? '(unreadable)'}", not "R"`; },
      execute: async () => { const p = await proposeSensitiveFicoAction('RELEASE_BLOCKED_VENDOR_INVOICE', { invoiceId: h.BELNR, fiscalYear: h.GJAHR }); const d = await decideFicoActionProposal(p.proposalId, 'approve'); return d.success ? { success: true, data: d.data } : { success: false, error: d.message }; },
      verify: async () => { const z = await readBlock(); return { ok: z === '', observed: `RBKP payment block = "${z ?? '(could not be read)'}"` }; }
    });
  } else if (h.ZLSPR) {
    fixes.push({ fixId: 'FI-MAN', title: `Remove manual payment block ${h.ZLSPR} after approval of the invoice`, mode: 'MANUAL', risk: 'Medium', recommended: true, steps: ['Confirm with accounts payable why the invoice was blocked (dispute, missing approval, duplicate check).', `Remove the payment block in FB02 (vendor line item of document ${h.BELNR}/${h.GJAHR}) or MIR4, then let the payment run (F110) pick it up.`], whyManual: `SAP's Release function only lifts invoice-verification blocks (R); block ${h.ZLSPR} is a manual block and the released invoice API does not allow changing it.` });
  }
  if (blocked.some(b => b.why.includes('quantity variance'))) fixes.push({ fixId: 'FI-GR', title: 'Post the missing goods receipt for the quantity variance', mode: 'MANUAL', risk: 'Low', recommended: h.ZLSPR !== 'A' && h.ZLSPR !== 'R', steps: ['MIGO \u2192 goods receipt for the purchase order item(s) listed above, for the quantity actually delivered.', 'Then release the invoice in MRBR (automatic release clears blocks whose cause no longer exists).'], whyManual: 'A goods receipt records a physical delivery and must be posted by the receiving person.' });
  if (sup?.SPERR) fixes.push({ fixId: 'FI-SUP', title: `Review the posting block on supplier ${h.LIFNR}`, mode: 'MANUAL', risk: 'High', recommended: false, steps: [`BP \u2192 supplier ${h.LIFNR} \u2192 Status \u2192 remove the posting block if no longer valid.`], whyManual: 'Supplier master blocks are a compliance decision.' });
  const status = errors.length ? 'ERROR_FOUND' : 'NO_ERROR';
  return { rc: { agent: AGENT, module: 'FI', objectType: 'Supplier invoice', objectId: `${h.BELNR}/${h.GJAHR}`, status, error: status === 'NO_ERROR' ? { headline: `Supplier invoice ${h.BELNR}/${h.GJAHR} is posted and not blocked for payment.`, details: [] } : { headline: errors[0], details: errors.slice(1) }, rootCause: { headline: causes[0] || (status === 'NO_ERROR' ? 'No error to explain.' : errors[0]), evidence: causes.slice(1) }, dependencies: deps, businessImpact: impact, fixes }, executors };
}

// ---------------- MM: purchase order ----------------
async function purchaseOrderAgent(ctx: Ctx, poNo: string): Promise<AgentResult> {
  const AGENT = 'MM Procurement Resolution Agent';
  ctx.upd(AGENT, `Reading purchase order ${poNo} (EKKO/EKPO/EKBE) and supplier (LFA1)...`);
  const h = (await ctx.sel('EKKO (PO header)', `SELECT EBELN, BSART, LIFNR, FRGKE, FRGZU, FRGRL, FRGGR, FRGSX, PROCSTAT, AEDAT, ERNAM, BUKRS, EKORG, WAERS FROM EKKO WHERE EBELN = ${q(poNo)}`, 1))?.[0];
  if (!h) return notFound(AGENT, 'MM', 'Purchase order', poNo, 'EKKO');
  const items = (await ctx.sel('EKPO (PO items)', `SELECT EBELP, MATNR, MENGE, MEINS, NETPR, PEINH, WEPOS, ELIKZ, LOEKZ, WERKS FROM EKPO WHERE EBELN = ${q(poNo)}`)) || [];
  const hist = (await ctx.sel('EKBE (PO history)', `SELECT EBELP, VGABE, MENGE, SHKZG FROM EKBE WHERE EBELN = ${q(poNo)} AND VGABE IN ( '1', '2' )`, 5000)) || [];
  const sup = (await ctx.sel('LFA1 (supplier)', `SELECT LIFNR, NAME1, SPERR, SPERM FROM LFA1 WHERE LIFNR = ${q(h.LIFNR)}`, 1))?.[0];
  const procstat = await ctx.domainTexts('EKKO', 'PROCSTAT');
  const sum = (ebelp: string, vgabe: string) => hist.filter(x => x.EBELP === ebelp && x.VGABE === vgabe).reduce((a, x) => a + (x.SHKZG === 'H' ? -num(x.MENGE) : num(x.MENGE)), 0);
  const active = items.filter(i => !i.LOEKZ);
  const noGr = active.filter(i => i.WEPOS === 'X' && !i.ELIKZ && sum(i.EBELP, '1') < num(i.MENGE));
  const overInv = active.filter(i => i.WEPOS === 'X' && sum(i.EBELP, '2') > sum(i.EBELP, '1'));
  const value = active.reduce((a, i) => a + num(i.MENGE) * num(i.NETPR) / (num(i.PEINH) || 1), 0);
  const errors: string[] = [], causes: string[] = [];
  if (h.FRGRL === 'X') { errors.push(`Purchase order ${poNo} is not released (release strategy ${h.FRGSX || '-'} in group ${h.FRGGR || '-'}, status ${h.PROCSTAT} ${procstat.get(h.PROCSTAT) || ''}).`.trim()); causes.push(`Release not completed: release codes done so far "${h.FRGZU || 'none'}"; an unreleased PO cannot be output to the supplier or receive goods.`); }
  if (sup?.SPERM) { errors.push(`Supplier ${h.LIFNR} is blocked for purchasing.`); causes.push(`Supplier ${h.LIFNR} purchasing block ${sup.SPERM}.`); }
  for (const i of overInv) { errors.push(`Item ${unpad(i.EBELP)}: invoiced ${qty(sum(i.EBELP, '2'), i.MEINS)} exceeds goods received ${qty(sum(i.EBELP, '1'), i.MEINS)}.`); causes.push(`Item ${unpad(i.EBELP)}: invoice receipt ahead of goods receipt \u2014 the invoice will be blocked for quantity variance.`); }
  if (noGr.length) causes.push(`${noGr.length} item(s) still await goods receipt (${noGr.map(i => `${unpad(i.EBELP)}: ${qty(num(i.MENGE) - sum(i.EBELP, '1'), i.MEINS)} open`).join('; ')}).`);
  const deps = [`Supplier ${h.LIFNR}${sup?.NAME1 ? ` (${sup.NAME1})` : ''}: posting block ${sup?.SPERR || 'none'}, purchasing block ${sup?.SPERM || 'none'}.`, `Inventory: ${noGr.length} of ${active.length} item(s) awaiting goods receipt.`, `Accounts payable: ${overInv.length} item(s) invoiced beyond goods receipt.`];
  const impact = [`PO value ${money(value, h.WAERS)} (${active.length} item(s)), purchasing org ${h.EKORG}, company code ${h.BUKRS}.`];
  if (h.FRGRL === 'X') impact.push('The supplier has not received the order, so material supply is delayed.');
  const fixes: ResolutionFix[] = [];
  if (h.FRGRL === 'X') fixes.push({ fixId: 'MM-REL', title: `Release purchase order ${poNo}`, mode: 'MANUAL', risk: 'Medium', recommended: true, steps: [`The approver with the next release code of strategy ${h.FRGSX || '-'} releases the PO in ME29N (or ME28 / Fiori "My Inbox").`], whyManual: 'Releasing a PO is an approval by the authorized release-code holder; no release API is exposed in this landscape.' });
  if (sup?.SPERM) fixes.push({ fixId: 'MM-SUP', title: `Review the purchasing block on supplier ${h.LIFNR}`, mode: 'MANUAL', risk: 'High', recommended: false, steps: [`BP \u2192 supplier ${h.LIFNR} \u2192 Purchasing \u2192 remove the purchasing block if valid.`], whyManual: 'Supplier blocks are a procurement-compliance decision.' });
  if (overInv.length) fixes.push({ fixId: 'MM-GR', title: 'Post the outstanding goods receipts', mode: 'MANUAL', risk: 'Low', recommended: h.FRGRL !== 'X', steps: overInv.map(i => `MIGO \u2192 goods receipt for item ${unpad(i.EBELP)} (${qty(sum(i.EBELP, '2') - sum(i.EBELP, '1'), i.MEINS)} invoiced but not received).`), whyManual: 'A goods receipt records a physical delivery.' });
  const status = errors.length ? 'ERROR_FOUND' : 'NO_ERROR';
  return { rc: { agent: AGENT, module: 'MM', objectType: 'Purchase order', objectId: poNo, status, error: status === 'NO_ERROR' ? { headline: `Purchase order ${poNo} is released and has no supplier block or invoice/receipt mismatch.`, details: noGr.length ? [`${noGr.length} item(s) are still open for goods receipt.`] : [] } : { headline: errors[0], details: errors.slice(1) }, rootCause: { headline: causes[0] || (status === 'NO_ERROR' ? 'No error to explain.' : errors[0]), evidence: causes.slice(1) }, dependencies: deps, businessImpact: impact, fixes }, executors: new Map() };
}

// ---------------- PP: production order ----------------
async function productionOrderAgent(ctx: Ctx, orderNo: string): Promise<AgentResult> {
  const AGENT = 'PP Production Resolution Agent';
  const v = orderNo.padStart(12, '0'); const doc = unpad(v);
  ctx.upd(AGENT, `Reading production order ${doc} (AUFK/AFKO/AFPO), statuses (JEST) and components (RESB/MARD)...`);
  const h = (await ctx.sel('AUFK (order master)', `SELECT AUFNR, AUART, AUTYP, OBJNR, WERKS, ERDAT, ERNAM FROM AUFK WHERE AUFNR = ${q(v)}`, 1))?.[0];
  if (!h || !['10', '40'].includes(h.AUTYP)) return notFound(AGENT, 'PP', 'Production order', doc, 'AUFK (order categories 10/40)');
  const k = (await ctx.sel('AFKO (order header)', `SELECT GSTRP, GLTRP, GAMNG, GMEIN, PLNBEZ FROM AFKO WHERE AUFNR = ${q(v)}`, 1))?.[0] || {} as Row;
  const p = (await ctx.sel('AFPO (order item)', `SELECT MATNR, PSMNG, WEMNG, KDAUF, KDPOS FROM AFPO WHERE AUFNR = ${q(v)}`, 1))?.[0];
  const stats = (await ctx.sel('JEST/TJ02T (active statuses)', `SELECT J~STAT, T~TXT04, T~TXT30 FROM JEST AS J INNER JOIN TJ02T AS T ON T~ISTAT = J~STAT WHERE J~OBJNR = ${q(h.OBJNR)} AND J~INACT = '' AND T~SPRAS = @sy-langu`)) || [];
  const comps = (await ctx.sel('RESB (components)', `SELECT RSPOS, MATNR, WERKS, LGORT, BDMNG, ENMNG, MEINS, XLOEK, KZEAR FROM RESB WHERE AUFNR = ${q(v)}`)) || [];
  const openComps = comps.filter(c => !c.XLOEK && !c.KZEAR && num(c.BDMNG) > num(c.ENMNG));
  const mats = [...new Set(openComps.map(c => c.MATNR))];
  const stock = mats.length ? (await ctx.sel('MARD (component stock)', `SELECT MATNR, WERKS, LGORT, LABST FROM MARD WHERE MATNR IN ( ${inList(mats)} )`)) || [] : [];
  const short = openComps.map(c => ({ c, have: stock.filter(s => s.MATNR === c.MATNR && s.WERKS === c.WERKS).reduce((a, s) => a + num(s.LABST), 0), need: num(c.BDMNG) - num(c.ENMNG) })).filter(x => x.have < x.need);
  const has = (t: string) => stats.some(s => s.TXT04 === t);
  const statusList = stats.map(s => s.TXT04).join(' ');
  const errors: string[] = [], causes: string[] = [];
  if (has('MSPT')) errors.push(`Status MSPT (Material Shortage) on production order ${doc}.`);
  for (const s of short) causes.push(`Component ${s.c.MATNR}: ${qty(s.need, s.c.MEINS)} still required, only ${qty(s.have, s.c.MEINS)} unrestricted in plant ${s.c.WERKS}.`);
  if (has('MSPT') && !short.length) causes.push('The availability check found a shortage when it ran; current unrestricted stock now covers all open components, so a new availability check should clear MSPT.');
  if (has('CRTD') && !has('REL') && ctx.today && /^\d{8}$/.test(k.GSTRP || '') && k.GSTRP < ctx.today) { errors.push(`Order is still Created (CRTD), not released, although the basic start date ${fd(k.GSTRP)} has passed.`); causes.push('The order was never released (CO02 / mass release CO05N), so it cannot be confirmed or receive goods.'); }
  if (ctx.today && /^\d{8}$/.test(k.GLTRP || '') && k.GLTRP < ctx.today && p && num(p.WEMNG) < num(p.PSMNG) && !has('TECO') && !has('DLV')) errors.push(`Order is late: basic finish date ${fd(k.GLTRP)} has passed with ${qty(num(p.WEMNG), k.GMEIN)} of ${qty(num(p.PSMNG), k.GMEIN)} delivered.`);
  const deps = [`Statuses: ${statusList || 'none'}.`, `Components: ${openComps.length} open, ${short.length} short of stock.`, `Sales order link: ${p?.KDAUF ? `${unpad(p.KDAUF)}/${unpad(p.KDPOS)}` : 'none (make-to-stock)'}.`];
  const impact = [`Material ${p?.MATNR || k.PLNBEZ || '-'}: ${qty(num(k.GAMNG), k.GMEIN)} planned in plant ${h.WERKS}, finish date ${fd(k.GLTRP) || '-'}.`];
  if (p?.KDAUF) impact.push(`Customer order ${unpad(p.KDAUF)} depends on this production order.`);
  const fixes: ResolutionFix[] = [];
  if (short.length) fixes.push({ fixId: 'PP-MAT', title: 'Provide the missing components', mode: 'MANUAL', risk: 'Medium', recommended: true, steps: [...short.map(s => `${s.c.MATNR}: procure or transfer ${qty(s.need - s.have, s.c.MEINS)} to plant ${s.c.WERKS} (MD04 to check supply, ME21N/MIGO).`), `Re-run the availability check in CO02 (or COMAC) for order ${doc}.`], whyManual: 'Material supply needs purchasing or stock movements.' });
  if (has('MSPT') && !short.length) fixes.push({ fixId: 'PP-ATP', title: `Re-run the material availability check for order ${doc}`, mode: 'MANUAL', risk: 'Low', recommended: true, steps: [`CO02 \u2192 order ${doc} \u2192 Functions \u2192 Check material availability \u2192 Save (or mass check COMAC).`], whyManual: 'No released API triggers the availability check of a production order in this landscape.' });
  if (has('CRTD') && !has('REL')) fixes.push({ fixId: 'PP-REL', title: `Release production order ${doc}`, mode: 'MANUAL', risk: 'Medium', recommended: !short.length && !has('MSPT'), steps: [`CO02 \u2192 order ${doc} \u2192 Release (or CO05N mass release).`], whyManual: 'The production order API is not published in this landscape.' });
  const status = errors.length ? 'ERROR_FOUND' : 'NO_ERROR';
  return { rc: { agent: AGENT, module: 'PP', objectType: 'Production order', objectId: doc, status, error: status === 'NO_ERROR' ? { headline: `Production order ${doc} has no shortage, release or schedule problem.`, details: [`Statuses: ${statusList || 'none'}.`] } : { headline: errors[0], details: errors.slice(1) }, rootCause: { headline: causes[0] || (status === 'NO_ERROR' ? 'No error to explain.' : errors[0]), evidence: causes.slice(1) }, dependencies: deps, businessImpact: impact, fixes }, executors: new Map() };
}

// ---------------- QM: inspection lot ----------------
async function inspectionLotAgent(ctx: Ctx, lotNo: string): Promise<AgentResult> {
  const AGENT = 'QM Quality Resolution Agent';
  const v = lotNo.padStart(12, '0'); const doc = unpad(v);
  ctx.upd(AGENT, `Reading inspection lot ${doc} (QALS), usage decision (QAVE) and stock in quality inspection (MARD)...`);
  const h = (await ctx.sel('QALS (inspection lot)', `SELECT PRUEFLOS, MATNR, WERK, ART, ENSTEHDAT, LOSMENGE, MENGENEINH, EBELN, AUFNR, CHARG FROM QALS WHERE PRUEFLOS = ${q(v)}`, 1))?.[0];
  if (!h) return notFound(AGENT, 'QM', 'Inspection lot', doc, 'QALS');
  const ud = (await ctx.sel('QAVE (usage decision)', `SELECT VCODE, VDATUM, VNAME FROM QAVE WHERE PRUEFLOS = ${q(v)}`, 5)) || [];
  const qi = (await ctx.sel('MARD (stock in quality inspection)', `SELECT LGORT, INSME, LABST FROM MARD WHERE MATNR = ${q(h.MATNR)} AND WERKS = ${q(h.WERK)}`)) || [];
  const inQi = qi.reduce((a, r) => a + num(r.INSME), 0);
  const age = ctx.today && /^\d{8}$/.test(h.ENSTEHDAT) ? daysBetween(h.ENSTEHDAT, ctx.today) : null;
  const deps = [`Inventory: ${qty(inQi, h.MENGENEINH)} of ${h.MATNR} in quality-inspection stock in plant ${h.WERK}.`, `Origin: ${h.EBELN ? `purchase order ${h.EBELN}` : h.AUFNR ? `production order ${unpad(h.AUFNR)}` : `inspection type ${h.ART}`}${h.CHARG ? `, batch ${h.CHARG}` : ''}.`];
  if (ud.length) return { rc: { agent: AGENT, module: 'QM', objectType: 'Inspection lot', objectId: doc, status: 'NO_ERROR', error: { headline: `Inspection lot ${doc} already has usage decision ${ud[0].VCODE} (${fd(ud[0].VDATUM)} by ${ud[0].VNAME}).`, details: [] }, rootCause: { headline: 'No error to explain.', evidence: [] }, dependencies: deps, businessImpact: [], fixes: [] }, executors: new Map() };
  const impact = [`Lot quantity ${qty(num(h.LOSMENGE), h.MENGENEINH)} of ${h.MATNR} cannot be used (sold, issued to production) while it stays in quality-inspection stock.`];
  if (age !== null) impact.push(`The lot was created ${age} day(s) ago (${fd(h.ENSTEHDAT)}).`);
  const fixes: ResolutionFix[] = [{ fixId: 'QM-UD', title: `Post the plant's default usage decision for lot ${doc}`, mode: 'EXECUTABLE', risk: 'Medium', recommended: true, interfaceUsed: 'OData QM_INSPUSGDSC_MANAGE_SRV action Make_ud_with_default_code', current: { UsageDecision: '(none)' }, proposed: { UsageDecision: "plant's configured default code" }, steps: ['Confirm the inspection results are recorded and acceptable.', "Approve: SAP posts the plant's default usage decision; QAVE is re-read to confirm.", 'If the lot must be rejected or a specific code is needed, use QA11 instead (manual).'], rollback: 'SAP offers no API to reverse a usage decision; a change requires QA12 by a quality planner.' },
    { fixId: 'QM-QA11', title: 'Record results and make the usage decision manually', mode: 'MANUAL', risk: 'Low', recommended: false, steps: [`QE51N \u2192 record results for lot ${doc}.`, `QA11 \u2192 lot ${doc} \u2192 choose the usage decision code and stock posting \u2192 Save.`], whyManual: 'Choosing a non-default code and stock posting is a quality decision.' }];
  const readUd = async () => (await ctx.sel('QAVE (re-read usage decision)', `SELECT VCODE FROM QAVE WHERE PRUEFLOS = ${q(v)}`, 1))?.[0]?.VCODE || '';
  const executors = new Map<string, Executor>([['QM-UD', {
    precheck: async () => (await readUd()) ? 'a usage decision has been posted in the meantime' : null,
    execute: async () => { const p = await proposeSensitiveQmAction('MAKE_USAGE_DECISION', { inspectionLot: v }); const d = await decideQmActionProposal(p.proposalId, 'approve'); return d.success ? { success: true, data: d.data } : { success: false, error: d.message }; },
    verify: async () => { const c = await readUd(); return { ok: !!c, observed: c ? `QAVE usage decision code ${c}` : 'no usage decision found in QAVE' }; }
  }]]);
  return { rc: { agent: AGENT, module: 'QM', objectType: 'Inspection lot', objectId: doc, status: 'ERROR_FOUND', error: { headline: `Inspection lot ${doc} has no usage decision.`, details: [`Material ${h.MATNR}, plant ${h.WERK}, created ${fd(h.ENSTEHDAT)}.`] }, rootCause: { headline: 'The inspection was not completed with a usage decision, so the stock stays blocked in quality inspection.', evidence: [] }, dependencies: deps, businessImpact: impact, fixes }, executors };
}

// ---------------- Basis: background job ----------------
async function jobAgent(ctx: Ctx, jobName: string): Promise<AgentResult> {
  const AGENT = 'Basis Job Resolution Agent';
  ctx.upd(AGENT, `Reading background job ${jobName || '(latest cancelled)'} (TBTCO/TBTCP) and short dumps (SNAP)...`);
  const runs = (await ctx.sel('TBTCO (job runs)', jobName
    ? `SELECT JOBNAME, JOBCOUNT, STATUS, SDLUNAME, STRTDATE, STRTTIME, ENDDATE, ENDTIME FROM TBTCO WHERE JOBNAME = ${q(jobName)} ORDER BY STRTDATE DESCENDING, STRTTIME DESCENDING`
    : `SELECT JOBNAME, JOBCOUNT, STATUS, SDLUNAME, STRTDATE, STRTTIME, ENDDATE, ENDTIME FROM TBTCO WHERE STATUS = 'A' ORDER BY ENDDATE DESCENDING, ENDTIME DESCENDING`, 50)) || [];
  if (!runs.length) return notFound(AGENT, 'Basis', 'Background job', jobName || '(cancelled)', 'TBTCO');
  const name = runs[0].JOBNAME;
  const all = jobName ? runs : ((await ctx.sel('TBTCO (job history)', `SELECT JOBNAME, JOBCOUNT, STATUS, STRTDATE, STRTTIME, ENDDATE, ENDTIME FROM TBTCO WHERE JOBNAME = ${q(name)} ORDER BY STRTDATE DESCENDING, STRTTIME DESCENDING`, 50)) || runs);
  const last = all.find(r => r.STATUS === 'A') || all[0];
  const stText = await ctx.domainTexts('TBTCO', 'STATUS');
  const steps = (await ctx.sel('TBTCP (job steps)', `SELECT STEPCOUNT, PROGNAME, VARIANT, AUTHCKNAM FROM TBTCP WHERE JOBNAME = ${q(name)} AND JOBCOUNT = ${q(last.JOBCOUNT)}`)) || [];
  const users = [...new Set(steps.map(s => s.AUTHCKNAM).filter(Boolean))];
  const dumps = last.STATUS === 'A' && /^\d{8}$/.test(last.STRTDATE) ? ((await ctx.sel('SNAP_BEG (dumps during the run)', `SELECT DATUM, UZEIT, UNAME, FLIST FROM SNAP_BEG WHERE SEQNO = '000' AND DATUM >= ${q(last.STRTDATE)} AND DATUM <= ${q(last.ENDDATE || last.STRTDATE)}${users.length ? ` AND UNAME IN ( ${inList(users)} )` : ''}`, 200)) || [])
    .filter(d => `${d.DATUM}${d.UZEIT}` >= `${last.STRTDATE}${last.STRTTIME}` && `${d.DATUM}${d.UZEIT}` <= `${last.ENDDATE || last.STRTDATE}${last.ENDTIME || '235959'}`)
    .map(d => ({ d, f: parseFlist(d.FLIST || '') })) : [];
  const cancelled = all.filter(r => r.STATUS === 'A').length;
  const finished = all.filter(r => r.STATUS === 'F').length;
  const st = (s: string) => `${s} ${stText.get(s) || ''}`.trim();
  const errors: string[] = [], causes: string[] = [];
  if (last.STATUS === 'A') errors.push(`Job ${name} (count ${last.JOBCOUNT}) was cancelled: started ${fd(last.STRTDATE)} ${ft(last.STRTTIME)}, ended ${fd(last.ENDDATE)} ${ft(last.ENDTIME)}.`);
  for (const x of dumps.slice(0, 3)) causes.push(`Runtime error ${x.f.FC || '(unknown)'}${x.f.XC ? ` (${x.f.XC})` : ''} in program ${x.f.AP || '-'}${x.f.AI ? `, include ${x.f.AI}` : ''}${x.f.AL ? ` line ${Number(x.f.AL)}` : ''} at ${fd(x.d.DATUM)} ${ft(x.d.UZEIT)} (user ${x.d.UNAME}).`);
  if (last.STATUS === 'A' && !dumps.length) causes.push('No short dump was written by the job user during the run, so the job was cancelled by an error message of the program or by an administrator; the job log (SM37) holds the exact message \u2014 it is stored in TemSe and cannot be read through database SQL.');
  const deps = [`Steps: ${steps.map(s => `${s.PROGNAME}${s.VARIANT ? ` / variant ${s.VARIANT}` : ''} (user ${s.AUTHCKNAM})`).join('; ') || 'none read'}.`, `Recent runs: ${all.length} read \u2014 ${cancelled} cancelled, ${finished} finished.`];
  const impact = [cancelled > 1 ? `Recurring failure: ${cancelled} of the last ${all.length} runs were cancelled.` : 'Single failed run in the recent history.', `Scheduled by ${runs[0].SDLUNAME || '-'}; whatever the program updates (${steps.map(s => s.PROGNAME).join(', ') || '-'}) was not processed for that run.`];
  const fixes: ResolutionFix[] = [{ fixId: 'BC-JOB', title: dumps.length ? `Fix the cause of ${dumps[0].f.FC || 'the runtime error'} and repeat the job` : 'Check the job log and repeat the job', mode: 'MANUAL', risk: 'Low', recommended: true, steps: [`SM37 \u2192 job ${name} \u2192 Job log: read the error message.`, ...(dumps.length ? [`ST22 \u2192 runtime error ${dumps[0].f.FC} at ${fd(dumps[0].d.DATUM)} ${ft(dumps[0].d.UZEIT)}: fix the cause (data, authorization of ${users.join(', ') || 'the step user'}, or program ${dumps[0].f.AP}).`] : []), `SM37 \u2192 Repeat scheduling once the cause is fixed.`], whyManual: 'Job scheduling is not exposed through a released API in this landscape.' }];
  return { rc: { agent: AGENT, module: 'Basis', objectType: 'Background job', objectId: name, status: last.STATUS === 'A' ? 'ERROR_FOUND' : 'NO_ERROR', error: last.STATUS === 'A' ? { headline: errors[0], details: [] } : { headline: `The latest run of job ${name} has status ${st(last.STATUS)}.`, details: [] }, rootCause: { headline: causes[0] || 'No error to explain.', evidence: causes.slice(1) }, dependencies: deps, businessImpact: last.STATUS === 'A' ? impact : [], fixes: last.STATUS === 'A' ? fixes : [] }, executors: new Map() };
}

// ---------------- Security: locked / invalid user ----------------
async function userAgent(ctx: Ctx, user: string): Promise<AgentResult> {
  const AGENT = 'Security Access Resolution Agent';
  ctx.upd(AGENT, `Reading user ${user} (USR02), roles (AGR_USERS) and RFC destinations using it (RFCDES)...`);
  const u = (await ctx.sel('USR02 (logon data)', `SELECT BNAME, UFLAG, LOCNT, TRDAT, LTIME, GLTGV, GLTGB, USTYP, PWDSTATE FROM USR02 WHERE BNAME = ${q(user)}`, 1))?.[0];
  if (!u) return notFound(AGENT, 'Security', 'User', user, 'USR02');
  const roles = (await ctx.sel('AGR_USERS (roles)', `SELECT AGR_NAME, TO_DAT FROM AGR_USERS WHERE UNAME = ${q(user)}`, 500)) || [];
  const rfc = (await ctx.sel('RFCDES (destinations logging on as this user)', `SELECT RFCDEST, RFCTYPE FROM RFCDES WHERE RFCOPTIONS LIKE ${q(`%U=${user},%`)}`, 100)) || [];
  const types = await ctx.domainTexts('USR02', 'USTYP');
  const flag = num(u.UFLAG);
  const errors: string[] = [], causes: string[] = [];
  if (flag & 128) { errors.push(`User ${user} is locked after too many failed logon attempts.`); causes.push(`Lock flag 128: the system locked the user after too many failed password logons (failed-logon counter now ${num(u.LOCNT)}); last successful logon ${fd(u.TRDAT) || 'never'} ${ft(u.LTIME)}.`); }
  if (flag & 64) { errors.push(`User ${user} is locked by an administrator (local lock).`); causes.push('Lock flag 64: an administrator locked the user in SU01/SU10 in this client.'); }
  if (flag & 32) { errors.push(`User ${user} is locked by a central administrator (CUA).`); causes.push('Lock flag 32: global lock set from Central User Administration.'); }
  if (ctx.today && /^\d{8}$/.test(u.GLTGB) && u.GLTGB !== '00000000' && u.GLTGB < ctx.today) { errors.push(`User ${user} validity ended on ${fd(u.GLTGB)}.`); causes.push(`Valid-to date ${fd(u.GLTGB)} is in the past, so logon is refused regardless of the password.`); }
  const activeRoles = roles.filter(r => !ctx.today || !r.TO_DAT || r.TO_DAT >= ctx.today);
  const deps = [`User type ${u.USTYP} ${types.get(u.USTYP) || ''}.`.trim(), `Roles: ${activeRoles.length} valid assignment(s).`, `RFC destinations logging on as ${user}: ${rfc.length ? rfc.map(r => r.RFCDEST).join(', ') : 'none'}.`];
  const impact = [rfc.length ? `Interfaces using RFC destination(s) ${rfc.map(r => r.RFCDEST).join(', ')} fail while the user is locked.` : `The person or process using ${user} cannot log on.`];
  const fixes: ResolutionFix[] = [];
  if (flag & 128) fixes.push({ fixId: 'SEC-UNL', title: `Unlock ${user} and reset the password after verifying the requester`, mode: 'MANUAL', risk: 'Medium', recommended: true, steps: [`Verify the identity of the person requesting the unlock.`, `SU01 \u2192 ${user} \u2192 Unlock; set an initial password if the password is forgotten.`, ...(rfc.length ? [`Check that the RFC destinations ${rfc.map(r => r.RFCDEST).join(', ')} hold the current password (SM59).`] : [])], whyManual: 'The business user API is not published in this landscape and unlocking requires an identity check.' });
  if (flag & 96) fixes.push({ fixId: 'SEC-ADM', title: `Confirm why ${user} was locked by an administrator before unlocking`, mode: 'MANUAL', risk: 'High', recommended: !(flag & 128), steps: ['Check the change documents of the user (SUIM \u2192 Change documents for users) for who locked it and why.', `If approved, SU01 \u2192 ${user} \u2192 Unlock${flag & 32 ? ' (in the CUA central system)' : ''}.`], whyManual: 'An administrator lock is intentional; lifting it needs the security owner\u2019s approval.' });
  if (/^\d{8}$/.test(u.GLTGB) && u.GLTGB !== '00000000' && ctx.today && u.GLTGB < ctx.today) fixes.push({ fixId: 'SEC-VAL', title: `Extend the validity of ${user}`, mode: 'MANUAL', risk: 'Medium', recommended: !(flag & 224), steps: [`SU01 \u2192 ${user} \u2192 Logon data \u2192 Valid through \u2192 new date approved by the user owner.`], whyManual: 'Validity is an access-governance decision.' });
  const status = errors.length ? 'ERROR_FOUND' : 'NO_ERROR';
  return { rc: { agent: AGENT, module: 'Security', objectType: 'User', objectId: user, status, error: status === 'NO_ERROR' ? { headline: `User ${user} is not locked and is valid.`, details: [`Last logon ${fd(u.TRDAT) || 'never'}.`] } : { headline: errors[0], details: errors.slice(1) }, rootCause: { headline: causes[0] || 'No error to explain.', evidence: causes.slice(1) }, dependencies: deps, businessImpact: status === 'NO_ERROR' ? [] : impact, fixes }, executors: new Map() };
}

// ---------------- ABAP: short dump ----------------
async function dumpAgent(ctx: Ctx, program: string): Promise<AgentResult> {
  const AGENT = 'ABAP Runtime Resolution Agent';
  ctx.upd(AGENT, `Reading recent short dumps (SNAP_BEG)${program ? ` for program ${program}` : ''}...`);
  const from = ctx.today ? new Date(Date.parse(fd(ctx.today)) - 14 * 86400000).toISOString().slice(0, 10).replace(/-/g, '') : '';
  const rows = (await ctx.sel('SNAP_BEG (short dumps, last 14 days)', `SELECT DATUM, UZEIT, UNAME, AHOST, FLIST FROM SNAP_BEG WHERE SEQNO = '000'${from ? ` AND DATUM >= ${q(from)}` : ''} ORDER BY DATUM DESCENDING, UZEIT DESCENDING`, 2000)) || [];
  const list = rows.map(d => ({ d, f: parseFlist(d.FLIST || '') })).filter(x => !program || x.f.AP === program || x.f.AI === program);
  if (!list.length) return notFound(AGENT, 'ABAP', 'Short dump', program || '(last 14 days)', 'SNAP_BEG');
  const top = list[0];
  const same = list.filter(x => x.f.FC === top.f.FC && x.f.AP === top.f.AP);
  const users = [...new Set(same.map(x => x.d.UNAME))];
  const custom = /^([ZY]|\/|SAPL[ZY]|L[ZY])/.test(top.f.AP || '');
  const fixes: ResolutionFix[] = [{ fixId: 'ABAP-FIX', title: custom ? `Correct custom program ${top.f.AP}` : `Check data/authorization for standard program ${top.f.AP}`, mode: 'MANUAL', risk: 'Medium', recommended: true, steps: [`ST22 \u2192 dump of ${fd(top.d.DATUM)} ${ft(top.d.UZEIT)}: read "What happened" and "Error analysis".`, `Open ${top.f.AI || top.f.AP}${top.f.AL ? ` line ${Number(top.f.AL)}` : ''} in ADT/SE38 and ${custom ? 'correct the code (e.g. handle the exception, check the data before the statement), then transport the fix' : 'check the input data or search SAP Notes for the runtime error and program'}.`], whyManual: 'Code corrections must go through development and transport; no code is changed automatically.' }];
  return { rc: { agent: AGENT, module: 'ABAP', objectType: 'Short dump', objectId: `${top.f.FC || 'runtime error'} in ${top.f.AP || '-'}`, status: 'ERROR_FOUND', error: { headline: `Runtime error ${top.f.FC || '(unknown)'}${top.f.XC ? ` (${top.f.XC})` : ''} in program ${top.f.AP || '-'} at ${fd(top.d.DATUM)} ${ft(top.d.UZEIT)}, user ${top.d.UNAME}.`, details: [] }, rootCause: { headline: `Raised in ${top.f.AI || top.f.AP || '-'}${top.f.AL ? ` line ${Number(top.f.AL)}` : ''}${top.f.XC ? ` by unhandled exception ${top.f.XC}` : ''}.`, evidence: [] }, dependencies: [`${custom ? 'Custom' : 'Standard'} program; application server ${top.d.AHOST}.`], businessImpact: [`${same.length} occurrence(s) of this error in the last 14 days, affecting ${users.length} user(s): ${users.slice(0, 8).join(', ')}.`], fixes }, executors: new Map() };
}

// ---------------- Integration: IDoc ----------------
async function idocAgent(ctx: Ctx, docnum: string): Promise<AgentResult> {
  const AGENT = 'IDoc/EDI Resolution Agent';
  const v = docnum.padStart(16, '0'); const doc = unpad(v);
  ctx.upd(AGENT, `Reading IDoc ${doc} (EDIDC/EDIDS), message texts (T100/DOKTL) and partner profiles...`);
  const c = (await ctx.sel('EDIDC (control record)', `SELECT DOCNUM, STATUS, DIRECT, MESTYP, IDOCTP, SNDPRT, SNDPRN, RCVPRT, RCVPRN, CREDAT, CRETIM FROM EDIDC WHERE DOCNUM = ${q(v)}`, 1))?.[0];
  if (!c) return notFound(AGENT, 'IDoc/ALE', 'IDoc', doc, 'EDIDC');
  const st = ((await ctx.sel('EDIDS (status records)', `SELECT COUNTR, STATUS, STATYP, STAMID, STAMNO, STAPA1, STAPA2, STAPA3, STAPA4, STATXT, CREDAT, CRETIM FROM EDIDS WHERE DOCNUM = ${q(v)}`)) || []).sort((a, b) => a.COUNTR.localeCompare(b.COUNTR));
  const teds = new Map(((await ctx.sel('TEDS2 (status texts)', `SELECT STATUS, DESCRP FROM TEDS2 WHERE LANGUA = 'E' AND STATUS = ${q(c.STATUS)}`, 1)) || []).map(r => [r.STATUS, r.DESCRP]));
  const err = [...st].reverse().find(s => s.STATYP === 'E' || s.STATYP === 'A');
  const okStatuses = ['03', '12', '16', '18', '41', '53'];
  if (!err || okStatuses.includes(c.STATUS)) return { rc: { agent: AGENT, module: 'IDoc/ALE', objectType: 'IDoc', objectId: doc, status: 'NO_ERROR', error: { headline: `IDoc ${doc} is in status ${c.STATUS} ${teds.get(c.STATUS) || ''}; no error status is recorded.`.trim(), details: [] }, rootCause: { headline: 'No error to explain.', evidence: [] }, dependencies: [], businessImpact: [], fixes: [] }, executors: new Map() };
  const p = [err.STAPA1, err.STAPA2, err.STAPA3, err.STAPA4];
  const fill = (t: string) => { let i = 0; return t.replace(/&(\d)|&/g, (_m, n) => (n ? p[Number(n) - 1] : p[i++]) ?? '').replace(/\s+/g, ' ').trim(); };
  const msg = err.STAMID ? (await ctx.sel(`T100 (message ${err.STAMID} ${err.STAMNO})`, `SELECT TEXT FROM T100 WHERE SPRSL = 'E' AND ARBGB = ${q(err.STAMID)} AND MSGNR = ${q(err.STAMNO)}`, 1))?.[0]?.TEXT || err.STATXT : err.STATXT;
  const lt = err.STAMID ? ((await ctx.sel('DOKTL (message long text)', `SELECT DOKVERSION, LINE, DOKFORMAT, DOKTEXT, OBJECT FROM DOKTL WHERE ID = 'NA' AND LANGU = 'E' AND OBJECT LIKE ${q(`${err.STAMID}%${err.STAMNO}`)}`, 400)) || []).filter(x => x.OBJECT.replace(/\s+/g, '') === `${err.STAMID}${err.STAMNO}`) : [];
  const latest = lt.reduce((m, l) => (l.DOKVERSION > m ? l.DOKVERSION : m), '');
  const sections: Record<string, string> = {}; let cur = 'Text';
  for (const l of lt.filter(x => x.DOKVERSION === latest).sort((a, b) => a.LINE.localeCompare(b.LINE))) {
    const t = l.DOKTEXT.replace(/&V(\d)&/gi, (_m, n) => p[Number(n) - 1] ?? '').replace(/<[^>]+>/g, '').trim();
    const h = t.match(/^&([A-Z_]+)&$/);
    if (l.DOKFORMAT === 'U1') { cur = h ? ({ CAUSE: 'Diagnosis', WHAT_TO_DO: 'Procedure', SYS_ADMIN: 'Procedure for system administrator', SYSTEM_RESPONSE: 'System response' } as Record<string, string>)[h[1]] || h[1] : t; continue; }
    if (t) sections[cur] = `${sections[cur] ? `${sections[cur]} ` : ''}${t}`;
  }
  const inbound = c.DIRECT === '2';
  const pp = inbound
    ? await ctx.sel('EDP21 (inbound partner profile)', `SELECT MESTYP FROM EDP21 WHERE SNDPRN = ${q(c.SNDPRN)} AND SNDPRT = ${q(c.SNDPRT)} AND MESTYP = ${q(c.MESTYP)}`, 5)
    : await ctx.sel('EDP13 (outbound partner profile)', `SELECT MESTYP FROM EDP13 WHERE RCVPRN = ${q(c.RCVPRN)} AND RCVPRT = ${q(c.RCVPRT)} AND MESTYP = ${q(c.MESTYP)}`, 5);
  const sameErr = err.STAMID ? (await ctx.sel('EDIDS (other IDocs with the same error)', `SELECT COUNT( DISTINCT DOCNUM ) AS N FROM EDIDS WHERE STAMID = ${q(err.STAMID)} AND STAMNO = ${q(err.STAMNO)} AND STATUS = ${q(err.STATUS)}`, 1))?.[0]?.N : '';
  const others = num(sameErr || '0');
  const deps = [`Partner profile ${inbound ? `EDP21 for sender ${c.SNDPRT} ${c.SNDPRN}` : `EDP13 for receiver ${c.RCVPRT} ${c.RCVPRN}`} / ${c.MESTYP}: ${pp?.length ? 'maintained' : 'NOT maintained'}.`, `Message ${err.STAMID} ${err.STAMNO}${p.filter(Boolean).length ? ` with values ${p.filter(Boolean).join(', ')}` : ''}.`];
  const impact = [`${inbound ? 'Inbound' : 'Outbound'} ${c.MESTYP} (${c.IDOCTP}) from ${fd(c.CREDAT)} ${ft(c.CRETIM)} is not ${inbound ? 'posted in SAP' : 'sent to the partner'}.`, others > 1 ? `Systemic: ${others} IDoc(s) failed with the same message ${err.STAMID} ${err.STAMNO}; fixing the cause and reprocessing them together is advised.` : 'Only this IDoc failed with this message.'];
  const fixes: ResolutionFix[] = [{ fixId: 'IDOC-FIX', title: `Correct the cause and reprocess IDoc ${doc}`, mode: 'MANUAL', risk: 'Medium', recommended: true, steps: [...(sections['Procedure'] ? [`SAP procedure for message ${err.STAMID} ${err.STAMNO}: ${sections['Procedure']}`] : []), ...(sections['Procedure for system administrator'] ? [`For the administrator: ${sections['Procedure for system administrator']}`] : []), ...(!pp?.length ? [`Maintain the partner profile in WE20 (${inbound ? `sender ${c.SNDPRT} ${c.SNDPRN}` : `receiver ${c.RCVPRT} ${c.RCVPRN}`}, message type ${c.MESTYP}).`] : []), `Reprocess in BD87 (status ${c.STATUS}) once the cause is fixed${others > 1 ? ` \u2014 select all ${others} IDocs with message ${err.STAMID} ${err.STAMNO}` : ''}.`], whyManual: 'IDoc reprocessing runs through RFC/BD87, which is not an authorized write interface for this app; the cause also usually needs master data or configuration changes.' }];
  return { rc: { agent: AGENT, module: 'IDoc/ALE', objectType: 'IDoc', objectId: doc, status: 'ERROR_FOUND', error: { headline: `IDoc ${doc} is in status ${c.STATUS} ${teds.get(c.STATUS) || ''}: ${fill(msg)}`.replace(/\s+/g, ' '), details: [`Error recorded ${fd(err.CREDAT)} ${ft(err.CRETIM)} (message ${err.STAMID} ${err.STAMNO}).`] }, rootCause: { headline: sections['Diagnosis'] || fill(msg), evidence: sections['System response'] ? [sections['System response']] : [] }, dependencies: deps, businessImpact: impact, fixes }, executors: new Map() };
}

// ---------------- Routing ----------------
type Target = { kind: 'SALES_ORDER' | 'DELIVERY' | 'SUPPLIER_INVOICE' | 'PURCHASE_ORDER' | 'PRODUCTION_ORDER' | 'INSPECTION_LOT' | 'JOB' | 'USER' | 'DUMP' | 'IDOC'; id: string; year?: string };
export function detectErrorTarget(query: string): Target | null {
  const m = (re: RegExp) => query.match(re)?.[1];
  let id: string | undefined;
  if ((id = m(/\bidocs?\s*(?:number|no\.?|#)?\s*[:#]?\s*(\d{1,16})\b/i))) return { kind: 'IDOC', id };
  if ((id = m(/\b(?:supplier|vendor|incoming|ap)\s+invoices?\s*(?:number|no\.?|#)?\s*[:#]?\s*(\d{1,10})\b/i))) return { kind: 'SUPPLIER_INVOICE', id: id.padStart(10, '0'), year: m(/\b(?:fiscal\s+year|year|fy)\s*[:#]?\s*((?:19|20)\d{2})\b/i) || m(/\b\d{10}\s*\/\s*((?:19|20)\d{2})\b/) };
  if ((id = m(/\binspection\s*lot\s*(?:number|no\.?|#)?\s*[:#]?\s*(\d{1,12})\b/i))) return { kind: 'INSPECTION_LOT', id };
  if ((id = m(/\b(?:production|manufacturing|process)\s*order\s*(?:number|no\.?|#)?\s*[:#]?\s*(\d{1,12})\b/i))) return { kind: 'PRODUCTION_ORDER', id };
  if ((id = m(/\b(?:purchase\s*order|PO)\s*(?:number|no\.?|#)?\s*[:#]?\s*(\d{10})\b/i))) return { kind: 'PURCHASE_ORDER', id };
  if ((id = m(/\b(?:outbound\s+)?deliver(?:y|ies)\s*(?:document\s*)?(?:number|no\.?|#)?\s*[:#]?\s*(\d{6,10})\b/i))) return { kind: 'DELIVERY', id };
  if ((id = m(/\b(?:sales\s*orders?|orders?|SO)\s*(?:number|no\.?|#)?\s*[:#]?\s*(\d{1,10})\b/i))) return { kind: 'SALES_ORDER', id };
  const job = query.match(/\bjob\s+(?:named\s+|name\s+)?["']?([A-Za-z0-9_\/\-.]*[_\/0-9][A-Za-z0-9_\/\-.]*)["']?/i)?.[1];
  if (job) return { kind: 'JOB', id: job.toUpperCase() };
  if (/\b(background\s+)?jobs?\b/i.test(query) && /\b(fail|cancel|abort)/i.test(query)) return { kind: 'JOB', id: '' };
  const user = query.match(/\buser\s+(?:id\s+)?["']?([A-Za-z0-9_.@-]{3,12})["']?/i)?.[1];
  if (user && /\b(lock|locked|logon|log on|login|log in|password|access)\b/i.test(query)) return { kind: 'USER', id: user.toUpperCase() };
  if (/\b(short\s*dumps?|dumps?|st22|runtime\s+errors?)\b/i.test(query)) return { kind: 'DUMP', id: (m(/\bprogram\s+([A-Za-z0-9_\/]{3,40})\b/i) || '').toUpperCase() };
  return null;
}

const SUPPORTED = 'IDoc <number>, sales order <number>, outbound delivery <number>, supplier invoice <number> [year], purchase order <number>, production order <number>, inspection lot <number>, background job <name> (or "failed jobs"), user <id> (locked / cannot log on), short dump [program <name>]';

function caseText(rc: ResolutionCase): string {
  if (rc.status === 'NOT_FOUND') return rc.error.headline;
  const head = `**Analyze & Fix \u2014 ${rc.agent}** \u00b7 ${rc.objectType} ${rc.objectId} (${rc.system})`;
  if (rc.status === 'NO_ERROR') return `${head}\n\n**No error found:** ${rc.error.headline}${rc.error.details.length ? `\n- ${rc.error.details.join('\n- ')}` : ''}${rc.dependencies.length ? `\n\n**Cross-module checks:**\n- ${rc.dependencies.join('\n- ')}` : ''}`;
  const rec = rc.fixes.find(f => f.recommended) || rc.fixes[0];
  return [
    head,
    `**Error:** ${rc.error.headline}${rc.error.details.length ? `\n- ${rc.error.details.join('\n- ')}` : ''}`,
    `**Root cause:** ${rc.rootCause.headline}${rc.rootCause.evidence.length ? `\n- ${rc.rootCause.evidence.join('\n- ')}` : ''}`,
    rc.dependencies.length ? `**Cross-module checks:**\n- ${rc.dependencies.join('\n- ')}` : '',
    rc.businessImpact.length ? `**Business impact:**\n- ${rc.businessImpact.join('\n- ')}` : '',
    rec ? `**Proposed fix:** ${rec.title} (risk ${rec.risk}; ${rec.mode === 'EXECUTABLE' ? 'can be executed after your approval in the card below' : 'manual \u2014 steps in the card below'}).` : '**Proposed fix:** none available from the live data.',
    'Nothing has been changed in SAP. Each executable fix runs only after you approve it, and the result is verified against the live system.'
  ].filter(Boolean).join('\n\n');
}

export async function runAnalyzeAndFix(query: string, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const upd: Update = (a, m) => onAgentUpdate?.(a, m);
  const t = detectErrorTarget(query);
  const sys = activeSapSystem();
  const sysLabel = `S/4HANA ${sys.id || ''}${sys.client ? ` client ${sys.client}` : ''}`.replace(/\s+/g, ' ').trim();
  if (!t) {
    const text = `Tell me which object to analyze and fix, for example: ${SUPPORTED}.`;
    return { text, toolResults: [] };
  }
  upd('Error Resolution Orchestrator', `Routing to the specialized agent for ${t.kind.replace(/_/g, ' ').toLowerCase()} ${t.id || ''}...`.replace(/\s+\.\.\.$/, '...'));
  const ctx = new Ctx(upd);
  await ctx.loadToday();
  let r: AgentResult;
  try {
    switch (t.kind) {
      case 'SALES_ORDER': r = await salesOrderAgent(ctx, t.id); break;
      case 'DELIVERY': r = await deliveryAgent(ctx, t.id); break;
      case 'SUPPLIER_INVOICE': r = await supplierInvoiceAgent(ctx, t.id, t.year || ''); break;
      case 'PURCHASE_ORDER': r = await purchaseOrderAgent(ctx, t.id); break;
      case 'PRODUCTION_ORDER': r = await productionOrderAgent(ctx, t.id); break;
      case 'INSPECTION_LOT': r = await inspectionLotAgent(ctx, t.id); break;
      case 'JOB': r = await jobAgent(ctx, t.id); break;
      case 'USER': r = await userAgent(ctx, t.id); break;
      case 'DUMP': r = await dumpAgent(ctx, t.id); break;
      case 'IDOC': r = await idocAgent(ctx, t.id); break;
    }
  } catch (e: any) {
    const message = `The analysis could not be completed from live SAP data: ${String(e?.message || e)}. Nothing was changed and nothing was made up.`;
    return { text: message, toolResults: [{ type: 'error', toolName: 'errorResolution', agentName: 'Error Resolution Orchestrator', data: { error: message } }] };
  }
  const rc: ResolutionCase = { ...r.rc, caseId: genId('FIX'), system: sysLabel, createdAt: new Date().toISOString(), sources: ctx.sources };
  if (rc.status !== 'NOT_FOUND') {
    cases.set(rc.caseId, { rc, systemId: String(sys.id || ''), expiresAt: Date.now() + CASE_TTL_MS, executors: r.executors, state: new Map(rc.fixes.map(f => [f.fixId, 'pending' as FixState])), attempts: new Map() });
    for (const [id, c] of cases) if (c.expiresAt < Date.now()) cases.delete(id);
    audit('case_created', { caseId: rc.caseId, agent: rc.agent, objectType: rc.objectType, objectId: rc.objectId, status: rc.status, error: rc.error.headline.slice(0, 300), executableFixes: rc.fixes.filter(f => f.mode === 'EXECUTABLE').map(f => f.fixId) });
  }
  return { text: caseText(rc), toolResults: [{ type: 'error_resolution_case', toolName: 'errorResolution', agentName: rc.agent, data: rc }] };
}

export type DecisionKind = 'approve' | 'reject' | 'retry' | 'rollback';
export interface DecisionResult { success: boolean; message: string; state: FixState | 'unknown'; verification?: Verification; canRetry: boolean; canRollback: boolean; log: string[] }

export async function decideErrorResolution(caseId: string, fixId: string, decision: DecisionKind, actor: string): Promise<DecisionResult> {
  const c = cases.get(caseId);
  const fail = (message: string, state: FixState | 'unknown' = 'unknown'): DecisionResult => ({ success: false, message, state, canRetry: false, canRollback: false, log: [] });
  if (!c || c.expiresAt < Date.now()) return fail(`Case ${caseId} is unknown or expired (cases are kept for 30 minutes). Run Analyze & Fix again to get a fresh analysis.`);
  const fix = c.rc.fixes.find(f => f.fixId === fixId);
  if (!fix) return fail(`Fix ${fixId} is not part of case ${caseId}.`);
  const state = c.state.get(fixId) || 'pending';
  const exec = c.executors.get(fixId);
  const base = { caseId, fixId, objectType: c.rc.objectType, objectId: c.rc.objectId, actor: actor || 'unknown' };
  if (fix.mode !== 'EXECUTABLE' || !exec) return fail(`"${fix.title}" is a manual fix; follow the steps shown. Nothing was executed.`, state);
  if (state === 'running') return fail('This fix is already being executed.', state);
  const result = (ok: boolean, message: string, st: FixState, log: string[], verification?: Verification): DecisionResult => {
    c.state.set(fixId, st);
    const attempts = c.attempts.get(fixId) || 0;
    return { success: ok, message, state: st, verification, canRetry: st === 'failed' && attempts < MAX_ATTEMPTS, canRollback: st === 'executed' && !!exec.rollback, log };
  };
  if (decision === 'reject') {
    if (state !== 'pending') return fail(`The fix is already ${state}.`, state);
    audit('fix_rejected', base);
    return result(true, `Rejected "${fix.title}". No change was made in SAP.`, 'rejected', ['Rejected by the approver.']);
  }
  if (decision === 'rollback') {
    if (state !== 'executed' || !exec.rollback) return fail(state === 'executed' ? 'SAP offers no rollback for this fix.' : `Rollback is only possible after a verified execution (current state: ${state}).`, state);
    c.state.set(fixId, 'running');
    const log = [`Rollback approved by ${actor || 'approver'}: ${exec.rollback.describe}.`];
    const run = await inSystem(c.systemId, async () => {
      const w = await exec.rollback!.execute();
      if (!w.success) return { w, v: undefined as Verification | undefined };
      return { w, v: await exec.rollback!.verify() };
    });
    if (!run.w.success) { log.push(`SAP rejected the rollback: ${run.w.error}`); audit('rollback_failed', { ...base, error: String(run.w.error).slice(0, 300) }); c.state.set(fixId, 'executed'); return { success: false, message: `SAP rejected the rollback: ${run.w.error}`, state: 'executed', canRetry: false, canRollback: true, log }; }
    log.push(`Live re-read: ${run.v!.observed}.`);
    audit('rolled_back', { ...base, verified: run.v!.ok, observed: run.v!.observed });
    return run.v!.ok ? result(true, `Rolled back: ${exec.rollback.describe}. Verified live (${run.v!.observed}).`, 'rolled_back', log, run.v) : result(false, `SAP accepted the rollback but the live re-read shows ${run.v!.observed}.`, 'unverified', log, run.v);
  }
  if (decision === 'approve' && state !== 'pending') return fail(`The fix is already ${state}.`, state);
  if (decision === 'retry' && (state !== 'failed' || (c.attempts.get(fixId) || 0) >= MAX_ATTEMPTS)) return fail(state === 'failed' ? `Retry limit (${MAX_ATTEMPTS}) reached.` : `Retry is only possible after a failed execution (current state: ${state}).`, state);
  c.state.set(fixId, 'running');
  c.attempts.set(fixId, (c.attempts.get(fixId) || 0) + 1);
  const log = [`${decision === 'retry' ? 'Retry' : 'Approval'} by ${actor || 'approver'} (attempt ${c.attempts.get(fixId)}).`];
  audit(decision === 'retry' ? 'fix_retry' : 'fix_approved', { ...base, attempt: c.attempts.get(fixId) });
  const run = await inSystem(c.systemId, async () => {
    const stale = await exec.precheck();
    if (stale) return { stale };
    const w = await exec.execute();
    if (!w.success) return { w };
    return { w, v: await exec.verify() };
  });
  if ('stale' in run && run.stale) {
    log.push(`Pre-check: ${run.stale}.`);
    audit('fix_aborted_stale', { ...base, reason: run.stale });
    c.state.set(fixId, 'failed'); c.attempts.set(fixId, MAX_ATTEMPTS);
    return { success: false, message: `Not executed: ${run.stale}. Run Analyze & Fix again for a fresh analysis.`, state: 'failed', canRetry: false, canRollback: false, log };
  }
  const w = (run as any).w as WriteResult, v = (run as any).v as Verification | undefined;
  if (!w.success) {
    log.push(`SAP response: ${w.error}`);
    audit('fix_failed', { ...base, error: String(w.error).slice(0, 300) });
    return result(false, `SAP rejected "${fix.title}": ${w.error}`, 'failed', log);
  }
  log.push(`SAP accepted the change through ${fix.interfaceUsed}.`, `Live re-read: ${v!.observed}.`);
  audit('fix_executed', { ...base, verified: v!.ok, observed: v!.observed });
  return v!.ok
    ? result(true, `Executed and verified: ${fix.title}. Live re-read shows ${v!.observed}.`, 'executed', log, v)
    : result(false, `SAP accepted the call, but the live re-read shows ${v!.observed}, so the fix is not confirmed.`, 'unverified', log, v);
}

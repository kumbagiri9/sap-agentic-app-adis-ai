// Process Intelligence & Fit-to-Standard: reverse-engineers one end-to-end business process from the connected SAP ECC
// (read-only RFC_READ_TABLE / EM_GET_NUMBER_OF_ENTRIES) and evaluates every step and every discovered customization
// against the connected S/4HANA target (read-only ADT SQL). Nothing is written to either system. Every unit carries its
// evidence source and a basis (Verified / Inferred / Requires Validation); unknown coverage is reported, never assumed.
import { getSapSystem, listSapSystems, activeEccSystem, type SapSystem } from './platform/sapSystems';
import { runWithSapSystem } from './platform/sapContext';
import { eccLiveSystemInfo } from './eccLiveConnector';
import { executeReadOnlySelect } from './hanaDbIntelligenceService';
import { readAll, readIn, rowCounts, spras, eccNow, addDays, fd, n0, fmt, quote, errText, type Row, type Update } from './eccBasisLiveService';
import { PFS_AGENTS, PFS_CATEGORIES, findPfsProcess, type PfsProcess, type PfsStep, type PfsDeployment, type PfsAgentId } from './processFitToStandardCatalog';

export type PfsLlm = (systemInstruction: string, prompt: string, json?: boolean) => Promise<string>;
type Basis = 'Verified' | 'Inferred' | 'Requires Validation';
type Cat = 1 | 2 | 3 | 4 | 5 | 6 | 7;
type UnitKind = 'Standard process' | 'Standard message type' | 'Customer exit (CMOD)' | 'Classic BAdI implementation' | 'Custom VOFM routine' | 'Custom output form/program' | 'Custom program' | 'Modification of SAP object';
type Unit = {
  id: string; stepId: string; kind: UnitKind; custom: boolean; object: string; sapObject: string; text: string;
  active: string; usage: string; lastChanged: string; source: string; s4Check: string;
  category: Cat; basis: Basis; rationale: string; verification: string; steps: string[];
};
type StepOut = {
  id: string; name: string; agent: PfsAgentId; agentName: string; eccStandard: string; s4Alternative: string; compat: boolean;
  volumes: { label: string; count: number | null; recent12m: number | null; truncated: boolean }[];
  used: boolean | null; weight: number; standardVerified: boolean | null; s4Evidence: string;
  coverage: number | null; partialPct: number | null; gapPct: number | null; unverifiedUnits: number;
  counts: Record<string, number>; customUnits: number; inProcessUnits: number; programUnits: number; category: Cat; risk: 'High' | 'Medium' | 'Low';
  eccImplementation: string; recommendation: string; aiPurpose: string; aiRecommendation: string;
};

const AGENT = PFS_AGENTS.ORCH;
const CUSTOM_MASTER = ['Z', 'Y', 'SAPLZ', 'SAPLY', 'SAPMZ', 'SAPMY'];
const isCustom = (n: string) => /^(Z|Y|SAPLZ|SAPLY|SAPMZ|SAPMY|\/[^/]+\/)/.test(n) && !/^\/(SAPAPO|SCWM|SCMTMS|SAPSLL|BEV|IWBEP|IWFND|UI2|BOBF|PLMB|SAPPCE|SAPCND)\//.test(n);
const tick = () => new Promise<void>(r => setImmediate(r));
const pctOf = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);

export function isProcessFitToStandardRequest(query: string): boolean {
  const s = query.toLowerCase();
  if (!findPfsProcess(s)) return false;
  if (/reverse[\s-]*engineer|fit[\s-]*to[\s-]*standard|process intelligence|clean[\s-]*core|standard coverage|as[\s-]*is process|to[\s-]*be process/.test(s)) return true;
  // "Delivery end-to-end process" style asks; a document number means a document-flow question instead.
  return /end[\s-]*to[\s-]*end\s+process/.test(s) && /\b(ecc|our|analy[sz]e|evaluate|assess|review|discover|map)\b/.test(s) && !/\b\d{5,}\b/.test(s);
}

// ---------- request parameters ----------
function parseRequest(query: string) {
  const s = query.toLowerCase();
  const deployment: PfsDeployment | null = /public\s*cloud/.test(s) ? 'Public Cloud' : /private\s*cloud|\brise\b/.test(s) ? 'Private Cloud' : /on[\s-]*prem/.test(s) ? 'On-Premise' : null;
  const sys = (re: RegExp) => (query.match(re)?.[1] || '').toUpperCase();
  const eccId = sys(/ecc\s+source(?:\s+system)?\s*[:=]?\s*([A-Za-z0-9_]+)/i);
  const s4Id = sys(/s\/?4(?:\s*hana)?\s+target(?:\s+system)?\s*[:=]?\s*([A-Za-z0-9_]+)/i);
  const num = (re: RegExp) => { const m = query.match(re); return m ? Number(m[1]) : null; };
  const rates = {
    redevelopHours: num(/redevelop\w*\s*[:=]?\s*(\d+(?:\.\d+)?)\s*h/i),
    extensionHours: num(/extension\s*[:=]?\s*(\d+(?:\.\d+)?)\s*h/i),
    configurationHours: num(/configuration\s*[:=]?\s*(\d+(?:\.\d+)?)\s*h/i),
    hourlyRate: num(/(?:hourly\s+)?rate\s*[:=]?\s*(\d+(?:\.\d+)?)/i),
    currency: (query.match(/rate\s*[:=]?\s*\d+(?:\.\d+)?\s*([A-Z]{3})\b/)?.[1]) || ''
  };
  return { deployment, eccId, s4Id, rates };
}

// ---------- context ----------
type Log = { agent: string; source: string; result: string; ms: number; ok: boolean };
type Ctx = {
  upd: Update; log: Log[]; errors: { agent: string; step: string; error: string }[];
  ecc: SapSystem; s4: SapSystem | null; deployment: PfsDeployment; deploymentStated: boolean;
  today: string; from12: string; sid: string; sysLabel: string; s4Label: string; started: number;
};
const say = (c: Ctx, agent: string, m: string) => c.upd(agent, m);

/** One synchronous ECC read with progress yield, timing and error capture (failures become Requires Validation). */
async function rd<T>(c: Ctx, agent: string, label: string, fn: () => T): Promise<T | undefined> {
  await tick();
  const t0 = Date.now();
  try {
    const r = fn();
    c.log.push({ agent, source: `ECC ${label}`, result: Array.isArray(r) ? `${fmt(r.length)} rows` : r instanceof Map ? `${fmt(r.size)} entries` : 'ok', ms: Date.now() - t0, ok: true });
    return r;
  } catch (e) {
    c.log.push({ agent, source: `ECC ${label}`, result: errText(e).slice(0, 200), ms: Date.now() - t0, ok: false });
    c.errors.push({ agent, step: `ECC ${label}`, error: errText(e).slice(0, 300) });
    return undefined;
  } finally { await tick(); }
}
async function s4q(c: Ctx, agent: string, label: string, sql: string, max = 5000): Promise<Row[] | undefined> {
  if (!c.s4) return undefined;
  const t0 = Date.now();
  try {
    const r: any = await runWithSapSystem(c.s4.id, () => executeReadOnlySelect(sql, max));
    if ('error' in r) throw new Error(r.error);
    const rows: Row[] = (r.rows || []).map((x: any) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, String(v ?? '').trim()])));
    c.log.push({ agent, source: `S/4HANA ${label}`, result: `${fmt(rows.length)} rows`, ms: Date.now() - t0, ok: true });
    return rows;
  } catch (e) {
    c.log.push({ agent, source: `S/4HANA ${label}`, result: errText(e).slice(0, 200), ms: Date.now() - t0, ok: false });
    c.errors.push({ agent, step: `S/4HANA ${label}`, error: errText(e).slice(0, 300) });
    return undefined;
  }
}
const sqlIn = (names: string[]) => names.map(n => `'${n.replace(/'/g, "''")}'`).join(', ');
async function s4In(c: Ctx, agent: string, label: string, names: string[], build: (list: string) => string): Promise<Row[] | undefined> {
  const out: Row[] = [];
  for (let i = 0; i < names.length; i += 150) {
    const r = await s4q(c, agent, label, build(sqlIn(names.slice(i, i + 150))));
    if (!r) return undefined;
    for (const x of r) out.push(x);
  }
  return out;
}
const likeAny = (field: string, prefixes: string[]) => `( ${prefixes.map(p => `${field} LIKE ${quote(`${p}%`)}`).join(' OR ')} )`;

// ---------- main ----------
export async function buildProcessFitToStandard(query: string, llm: PfsLlm, onAgentUpdate?: Update): Promise<{ text: string; toolResults: any[] }> {
  const proc = findPfsProcess(query) as PfsProcess;
  const req = parseRequest(query);
  const ecc = (req.eccId && getSapSystem(req.eccId)?.type === 'ECC' ? getSapSystem(req.eccId) : undefined) || activeEccSystem();
  if (!ecc) throw new Error('No SAP ECC system is connected, so the process cannot be reverse-engineered from live data.');
  const s4 = (req.s4Id && getSapSystem(req.s4Id) && getSapSystem(req.s4Id)!.type !== 'ECC' ? getSapSystem(req.s4Id) : undefined) || listSapSystems().find(s => s.type !== 'ECC' && !!s.url) || null;
  const now = await runWithSapSystem(ecc.id, () => eccNow());
  const c: Ctx = {
    upd: (a, m) => onAgentUpdate?.(a, m), log: [], errors: [], ecc, s4, deployment: req.deployment || 'Private Cloud', deploymentStated: !!req.deployment,
    today: now.date, from12: addDays(now.date, -365), sid: '', sysLabel: '', s4Label: s4 ? `${s4.id}${s4.client ? ` (client ${s4.client})` : ''}` : 'none', started: Date.now()
  };
  say(c, 'Intent Analysis', `${proc.kind === 'Sub-process' ? `Sub-process "${proc.name}" (${proc.module}${proc.parents?.length ? `; part of ${proc.parents.join(' / ')}` : ''})` : `Process "${proc.name}" (${proc.module})`}: ${proc.steps.map(s => s.name).join(' \u2192 ')}; target S/4HANA ${c.deployment}${c.deploymentStated ? '' : ' (not specified \u2014 On-Premise/Private Cloud rules applied)'}; ECC source ${ecc.id}; S/4HANA target ${c.s4Label}.`);
  const agents = [...new Set<PfsAgentId>([...proc.agents, ...proc.steps.map(s => s.agent)])];
  say(c, AGENT, `Activating ${agents.map(a => PFS_AGENTS[a]).join(', ')}, ${PFS_AGENTS.ABAP}, ${PFS_AGENTS.MIG}, ${PFS_AGENTS.FTS} and ${PFS_AGENTS.VER}. Read-only discovery \u2014 nothing is changed in any system.`);
  return runWithSapSystem(ecc.id, () => run(c, proc, agents, req.rates, llm));
}

async function run(c: Ctx, proc: PfsProcess, agents: PfsAgentId[], rates: ReturnType<typeof parseRequest>['rates'], llm: PfsLlm) {
  const info: any = (await eccLiveSystemInfo().catch(() => null)) || {};
  c.sid = info.RFCSYSID || c.ecc.id;
  c.sysLabel = `SAP ECC ${c.sid}${c.ecc.client ? ` (client ${c.ecc.client})` : ''}`;
  const lang = await rd(c, AGENT, 'Logon language (T002)', () => spras()) || '';

  // ---- functional agents: live usage of every step ----
  const volumes = new Map<string, StepOut['volumes']>();
  const plainTables = [...new Set(proc.steps.flatMap(s => s.volume.filter(v => !v.where).map(v => v.table)))];
  const counts = plainTables.length ? await rd(c, AGENT, `Row counts (EM_GET_NUMBER_OF_ENTRIES: ${plainTables.join(', ')})`, () => rowCounts(plainTables)) : new Map<string, number>();
  for (const st of proc.steps) {
    const ag = PFS_AGENTS[st.agent];
    const vs: StepOut['volumes'] = [];
    for (const v of st.volume) {
      say(c, ag, `${st.name}: reading live usage \u2014 ${v.label}...`);
      let count: number | null = null; let truncated = false;
      if (v.where) {
        const r = await rd(c, ag, `${v.label}`, () => readAll(v.table, [v.key || 'MANDT'], v.where!, 3_000_000));
        if (r) { count = r.rows.length; truncated = r.truncated; }
      } else if (counts && counts.has(v.table)) count = Math.max(0, counts.get(v.table)!);
      let recent: number | null = null;
      if (v.dateField && v.key && count !== null && count > 0) {
        const where = `${v.where ? `${v.where} AND ` : ''}${v.dateField} >= ${quote(c.from12)}`;
        const r = await rd(c, ag, `${v.label} created since ${fd(c.from12)}`, () => readAll(v.table, [v.key!], where, 3_000_000));
        if (r) recent = r.rows.length;
      }
      vs.push({ label: v.label, count, recent12m: recent, truncated });
    }
    volumes.set(st.id, vs);
  }

  // ---- ABAP agent: extensions, modifications, routines, forms and custom programs ----
  const ABAP = PFS_AGENTS.ABAP;
  const units: Unit[] = [];
  say(c, ABAP, 'Reading customer-exit projects (MODATTR/MODACT), SAP enhancement components (MODSAP), classic BAdI implementations (SXC_EXIT/SXC_ATTR) and the modification log (SMODILOG)...');
  const cmodProjects = await rd(c, ABAP, 'Customer exit projects (MODATTR)', () => readAll('MODATTR', ['NAME', 'STATUS'], likeAny('NAME', ['Z', 'Y']), 200_000).rows) || [];
  const cmodMembers = (await rd(c, ABAP, 'Customer exit project members (MODACT)', () => readAll('MODACT', ['NAME', 'MEMBER'], `${likeAny('NAME', ['Z', 'Y'])} AND MEMBER <> ' '`, 200_000).rows) || []);
  const cmodText = new Map((await rd(c, ABAP, 'Customer exit project texts (MODTEXT)', () => readIn('MODTEXT', ['NAME', 'MODTEXT'], 'NAME', cmodProjects.map(p => p.NAME), `SPRSL = ${quote(lang)}`)) || []).map(r => [r.NAME, r.MODTEXT]));
  const badiExit = (await rd(c, ABAP, 'Classic BAdI implementations (SXC_EXIT)', () => readAll('SXC_EXIT', ['EXIT_NAME', 'IMP_NAME'], likeAny('IMP_NAME', ['Z', 'Y']), 200_000).rows) || []);
  const badiAttr = new Map((await rd(c, ABAP, 'BAdI implementation status (SXC_ATTR)', () => readIn('SXC_ATTR', ['IMP_NAME', 'ACTIVE'], 'IMP_NAME', badiExit.map(b => b.IMP_NAME))) || []).map(r => [r.IMP_NAME, r.ACTIVE]));
  const badiText = new Map((await rd(c, ABAP, 'BAdI implementation texts (SXC_ATTRT)', () => readIn('SXC_ATTRT', ['IMP_NAME', 'TEXT'], 'IMP_NAME', badiExit.map(b => b.IMP_NAME), `SPRSL = ${quote(lang)}`)) || []).map(r => [r.IMP_NAME, r.TEXT]));
  const smodilog = (await rd(c, ABAP, 'Modification log (SMODILOG)', () => readAll('SMODILOG', ['OBJ_TYPE', 'OBJ_NAME', 'OPERATION', 'MOD_DATE'], '', 200_000).rows) || []).filter(r => r.OBJ_NAME && !isCustom(r.OBJ_NAME));
  const modObjects = [...new Set(smodilog.map(r => r.OBJ_NAME))];

  // Attribution: SAP enhancement / BAdI definition / modified object -> package -> application component -> process step.
  say(c, ABAP, 'Resolving the SAP package and application component of every enhancement, BAdI definition and modified object (TADIR \u2192 TDEVC \u2192 DF14L)...');
  const smods = [...new Set(cmodMembers.map(m => m.MEMBER))];
  const badiDefs = [...new Set(badiExit.map(b => b.EXIT_NAME))];
  const tadir = [
    ...(await rd(c, ABAP, 'Packages of SAP enhancements (TADIR SMOD)', () => readIn('TADIR', ['OBJECT', 'OBJ_NAME', 'DEVCLASS'], 'OBJ_NAME', smods, "PGMID = 'R3TR' AND OBJECT = 'SMOD'")) || []),
    ...(await rd(c, ABAP, 'Packages of BAdI definitions (TADIR SXSD)', () => readIn('TADIR', ['OBJECT', 'OBJ_NAME', 'DEVCLASS'], 'OBJ_NAME', badiDefs, "PGMID = 'R3TR' AND OBJECT = 'SXSD'")) || []),
    ...(await rd(c, ABAP, 'Packages of modified SAP objects (TADIR)', () => readIn('TADIR', ['OBJECT', 'OBJ_NAME', 'DEVCLASS'], 'OBJ_NAME', modObjects, "PGMID = 'R3TR'")) || [])
  ];
  const pkgOf = new Map(tadir.map(t => [`${t.OBJECT}|${t.OBJ_NAME}`, t.DEVCLASS]));
  const pkgAny = new Map(tadir.map(t => [t.OBJ_NAME, t.DEVCLASS]));
  const compOfPkg = new Map<string, string>();
  let pending = [...new Set(tadir.map(t => t.DEVCLASS).filter(Boolean))];
  const parentOf = new Map<string, string>();
  for (let level = 0; level < 4 && pending.length; level++) {
    const rows = await rd(c, ABAP, `Package hierarchy level ${level + 1} (TDEVC)`, () => readIn('TDEVC', ['DEVCLASS', 'COMPONENT', 'PARENTCL'], 'DEVCLASS', pending)) || [];
    const next: string[] = [];
    for (const r of rows) {
      if (r.COMPONENT) compOfPkg.set(r.DEVCLASS, r.COMPONENT);
      else if (r.PARENTCL) { parentOf.set(r.DEVCLASS, r.PARENTCL); next.push(r.PARENTCL); }
    }
    pending = [...new Set(next.filter(p => !compOfPkg.has(p)))];
  }
  const fctrOf = (pkg: string): string => { let p = pkg; for (let i = 0; i < 5 && p; i++) { if (compOfPkg.has(p)) return compOfPkg.get(p)!; p = parentOf.get(p) || ''; } return ''; };
  const fctrIds = [...new Set([...compOfPkg.values()])];
  const posid = new Map((await rd(c, ABAP, 'Application components (DF14L)', () => readIn('DF14L', ['FCTR_ID', 'PS_POSID'], 'FCTR_ID', fctrIds)) || []).map(r => [r.FCTR_ID, r.PS_POSID]));
  const compOf = (pkg: string) => posid.get(fctrOf(pkg)) || '';
  const stepOfComp = (comp: string): PfsStep | undefined => {
    let best: PfsStep | undefined; let len = -1;
    for (const st of proc.steps) for (const p of st.components) if ((comp === p || comp.startsWith(`${p}-`)) && p.length > len) { best = st; len = p.length; }
    return best;
  };
  let unattributed = 0;

  // Customer exits (one unit per project and step).
  const membersByProject = new Map<string, string[]>();
  for (const m of cmodMembers) membersByProject.set(m.NAME, [...(membersByProject.get(m.NAME) || []), m.MEMBER]);
  const statusOf = new Map(cmodProjects.map(p => [p.NAME, p.STATUS]));
  for (const [project, members] of membersByProject) {
    const byStep = new Map<string, string[]>();
    for (const m of members) {
      const comp = compOf(pkgOf.get(`SMOD|${m}`) || '');
      const st = stepOfComp(comp);
      if (!st) { unattributed++; continue; }
      byStep.set(st.id, [...(byStep.get(st.id) || []), `${m} (${comp})`]);
    }
    for (const [stepId, sap] of byStep) units.push({ id: '', stepId, kind: 'Customer exit (CMOD)', custom: true, object: project, sapObject: sap.join(', '), text: cmodText.get(project) || '', active: statusOf.get(project) === 'A' ? 'Active' : 'Inactive', usage: '', lastChanged: '', source: 'MODATTR / MODACT / TADIR / TDEVC / DF14L', s4Check: '', category: 7, basis: 'Requires Validation', rationale: '', verification: '', steps: [stepId] });
  }
  // Classic BAdI implementations.
  for (const b of badiExit) {
    const comp = compOf(pkgOf.get(`SXSD|${b.EXIT_NAME}`) || '');
    const st = stepOfComp(comp);
    if (!st) { unattributed++; continue; }
    units.push({ id: '', stepId: st.id, kind: 'Classic BAdI implementation', custom: true, object: b.IMP_NAME, sapObject: `${b.EXIT_NAME} (${comp})`, text: badiText.get(b.IMP_NAME) || '', active: badiAttr.get(b.IMP_NAME) === 'X' ? 'Active' : 'Inactive', usage: '', lastChanged: '', source: 'SXC_EXIT / SXC_ATTR / TADIR / TDEVC / DF14L', s4Check: '', category: 7, basis: 'Requires Validation', rationale: '', verification: '', steps: [st.id] });
  }
  // Modifications of SAP objects.
  const lastMod = new Map<string, string>();
  for (const r of smodilog) if ((r.MOD_DATE || '') > (lastMod.get(r.OBJ_NAME) || '')) lastMod.set(r.OBJ_NAME, r.MOD_DATE);
  for (const o of modObjects) {
    const comp = compOf(pkgAny.get(o) || '');
    const st = stepOfComp(comp);
    if (!st) { unattributed++; continue; }
    units.push({ id: '', stepId: st.id, kind: 'Modification of SAP object', custom: true, object: o, sapObject: `${o} (${comp})`, text: '', active: 'Active', usage: '', lastChanged: fd(lastMod.get(o) || ''), source: 'SMODILOG / TADIR / TDEVC / DF14L', s4Check: '', category: 5, basis: 'Verified', rationale: '', verification: '', steps: [st.id] });
  }
  // Customer VOFM routines (includes not delivered by SAP).
  for (const st of proc.steps.filter(s => s.vofm?.length)) {
    const rows = await rd(c, ABAP, `${st.name}: customer VOFM routines (TADIR ${st.vofm!.join('*, ')}*)`, () => readAll('TADIR', ['OBJ_NAME', 'SRCSYSTEM', 'CREATED_ON'], `PGMID = 'R3TR' AND OBJECT = 'PROG' AND ${likeAny('OBJ_NAME', st.vofm!)} AND SRCSYSTEM <> 'SAP'`, 100_000).rows) || [];
    for (const r of rows) units.push({ id: '', stepId: st.id, kind: 'Custom VOFM routine', custom: true, object: r.OBJ_NAME, sapObject: `VOFM routine created in ${r.SRCSYSTEM}`, text: '', active: 'Not verifiable (activation in VOFM)', usage: '', lastChanged: fd(r.CREATED_ON || ''), source: 'TADIR (SRCSYSTEM <> SAP)', s4Check: '', category: 7, basis: 'Requires Validation', rationale: '', verification: '', steps: [st.id] });
  }
  // Output types with custom print programs / forms.
  const kappls = [...new Set(proc.steps.flatMap(s => s.outputKappl || []))];
  if (kappls.length) {
    const tnapr = await rd(c, ABAP, `Output types (TNAPR ${kappls.join(', ')})`, () => readAll('TNAPR', ['KAPPL', 'KSCHL', 'PGNAM', 'FONAM', 'SFORM'], `KAPPL IN ( ${kappls.map(quote).join(' , ')} )`, 100_000).rows) || [];
    const seen = new Set<string>();
    for (const r of tnapr) {
      const objs = [r.PGNAM, r.FONAM, r.SFORM].filter(x => x && isCustom(x));
      if (!objs.length) continue;
      const st = proc.steps.find(s => s.outputKappl?.includes(r.KAPPL))!;
      const key = `${st.id}|${r.KSCHL}|${objs.join('/')}`;
      if (seen.has(key)) continue; seen.add(key);
      units.push({ id: '', stepId: st.id, kind: 'Custom output form/program', custom: true, object: objs.join(' / '), sapObject: `Output type ${r.KAPPL}/${r.KSCHL}`, text: '', active: 'Configured (TNAPR)', usage: '', lastChanged: '', source: 'TNAPR', s4Check: '', category: 7, basis: 'Requires Validation', rationale: '', verification: '', steps: [st.id] });
    }
  }
  // Custom programs that use the step's tables (D010TAB where-used index), with usage evidence.
  const progSteps = new Map<string, Set<string>>();
  const progTables = new Map<string, Set<string>>();
  for (const st of proc.steps) for (const t of st.tables) {
    say(c, ABAP, `${st.name}: reading custom programs that use ${t} (D010TAB where-used)...`);
    const rows = await rd(c, ABAP, `Custom programs using ${t} (D010TAB)`, () => readAll('D010TAB', ['MASTER'], `TABNAME = ${quote(t)} AND ${likeAny('MASTER', CUSTOM_MASTER)}`, 500_000).rows) || [];
    for (const r of rows) {
      progSteps.set(r.MASTER, (progSteps.get(r.MASTER) || new Set()).add(st.id));
      progTables.set(r.MASTER, (progTables.get(r.MASTER) || new Set()).add(t));
    }
  }
  const progs = [...progSteps.keys()];
  if (progs.length) say(c, ABAP, `Reading change dates, descriptions, transaction codes and scheduled background jobs of ${fmt(progs.length)} custom programs...`);
  const trdir = new Map((await rd(c, ABAP, 'Program attributes (TRDIR)', () => readIn('TRDIR', ['NAME', 'UDAT', 'SUBC'], 'NAME', progs)) || []).map(r => [r.NAME, r]));
  const trdirt = new Map((await rd(c, ABAP, 'Program titles (TRDIRT)', () => readIn('TRDIRT', ['NAME', 'TEXT'], 'NAME', progs, `SPRSL = ${quote(lang)}`)) || []).map(r => [r.NAME, r.TEXT]));
  const tcodes = new Map<string, string[]>();
  for (const r of (await rd(c, ABAP, 'Transaction codes of custom programs (TSTC)', () => readIn('TSTC', ['TCODE', 'PGMNA'], 'PGMNA', progs)) || [])) tcodes.set(r.PGMNA, [...(tcodes.get(r.PGMNA) || []), r.TCODE]);
  const sched = await rd(c, ABAP, 'Released/scheduled background jobs (TBTCS)', () => readAll('TBTCS', ['JOBNAME', 'JOBCOUNT'], '', 200_000).rows) || [];
  const jobProgs = new Set<string>();
  for (let i = 0; i < sched.length; i += 50) {
    const where = sched.slice(i, i + 50).map(j => `( JOBNAME = ${quote(j.JOBNAME)} AND JOBCOUNT = ${quote(j.JOBCOUNT)} )`).join(' OR ');
    for (const r of (await rd(c, ABAP, 'Scheduled job steps (TBTCP)', () => readAll('TBTCP', ['PROGNAME'], where).rows) || [])) jobProgs.add(r.PROGNAME);
  }
  for (const p of progs) {
    const stepsOfP = [...progSteps.get(p)!];
    const tc = tcodes.get(p) || [];
    const usage = [tc.length ? `Transaction ${tc.slice(0, 5).join(', ')}${tc.length > 5 ? ` +${tc.length - 5}` : ''}` : '', jobProgs.has(p) ? 'Scheduled background job' : ''].filter(Boolean).join('; ') || 'No transaction code or scheduled job found';
    const t = trdir.get(p);
    for (const sid of stepsOfP) units.push({ id: '', stepId: sid, kind: 'Custom program', custom: true, object: p, sapObject: `Uses ${[...progTables.get(p)!].join(', ')}`, text: trdirt.get(p) || '', active: t ? 'Exists' : 'Not found in TRDIR', usage, lastChanged: fd(t?.UDAT || ''), source: 'D010TAB / TRDIR / TRDIRT / TSTC / TBTCS / TBTCP', s4Check: '', category: 7, basis: 'Requires Validation', rationale: '', verification: '', steps: stepsOfP });
  }

  // ---- Integration agent: message types used by the process ----
  const INT = PFS_AGENTS.INT;
  const mts = [...new Set(proc.steps.flatMap(s => s.messageTypes || []))];
  const mtUse = new Map<string, { out: number; in: number; idocs: number }>();
  let mtRead = !mts.length;
  if (mts.length) {
    say(c, INT, `Reading partner profiles (EDP13/EDP21) and IDocs of the last 12 months (EDIDC) for ${mts.join(', ')}...`);
    const out = await rd(c, INT, 'Outbound partner profiles (EDP13)', () => readAll('EDP13', ['MESTYP', 'RCVPRN'], `MESTYP IN ( ${mts.map(quote).join(' , ')} )`, 100_000).rows) || [];
    const inn = await rd(c, INT, 'Inbound partner profiles (EDP21)', () => readAll('EDP21', ['MESTYP', 'SNDPRN'], `MESTYP IN ( ${mts.map(quote).join(' , ')} )`, 100_000).rows) || [];
    const idocsRead = await rd(c, INT, `IDocs since ${fd(c.from12)} (EDIDC)`, () => readAll('EDIDC', ['MESTYP'], `MESTYP IN ( ${mts.map(quote).join(' , ')} ) AND CREDAT >= ${quote(c.from12)}`, 3_000_000).rows);
    mtRead = !!idocsRead;
    const idocs = idocsRead || [];
    for (const m of mts) mtUse.set(m, { out: out.filter(r => r.MESTYP === m).length, in: inn.filter(r => r.MESTYP === m).length, idocs: idocs.filter(r => r.MESTYP === m).length });
    for (const [m, u] of mtUse) {
      if (!u.out && !u.in && !u.idocs) continue;
      const st = proc.steps.find(s => s.id !== 'INT' && s.messageTypes?.includes(m)) || proc.steps.find(s => s.id === 'INT')!;
      const intStep = proc.steps.find(s => s.id === 'INT');
      units.push({ id: '', stepId: (intStep || st).id, kind: 'Standard message type', custom: false, object: m, sapObject: `Partner profiles: ${u.out} outbound / ${u.in} inbound`, text: '', active: u.idocs ? 'Used' : 'Profile only', usage: `${fmt(u.idocs)} IDocs in 12 months`, lastChanged: '', source: 'EDP13 / EDP21 / EDIDC', s4Check: '', category: 7, basis: 'Requires Validation', rationale: '', verification: '', steps: [(intStep || st).id] });
    }
  }
  units.forEach((u, i) => { u.id = `U${String(i + 1).padStart(4, '0')}`; });

  // ---- Migration agent: S/4HANA target checks ----
  const MIG = PFS_AGENTS.MIG;
  const s4 = { reachable: false, release: '', tcodes: new Set<string>(), tables: new Map<string, string>(), smod: new Set<string>(), sxsd: new Set<string>(), ars: new Map<string, string>(), mestyp: new Set<string>(), checked: { tcodes: false, tables: false, ext: false, ars: false, mestyp: false } };
  if (c.s4) {
    say(c, MIG, `Checking the standard alternatives, extension points and message types in the connected S/4HANA target ${c.s4Label} (TSTC, DD02L, TADIR, ARS_W_API_STATE, EDMSG)...`);
    const rel = await s4q(c, MIG, 'Release (CVERS)', "SELECT component, release FROM cvers WHERE component IN ('S4CORE', 'SAP_BASIS')", 10);
    if (rel) { s4.reachable = true; s4.release = rel.map(r => `${r.COMPONENT} ${r.RELEASE}`).join(', '); }
    const tc = [...new Set(proc.steps.flatMap(s => s.s4.tcodes))];
    const tcRows = await s4In(c, MIG, 'Standard transactions (TSTC)', tc, l => `SELECT tcode FROM tstc WHERE tcode IN ( ${l} )`);
    if (tcRows) { s4.checked.tcodes = true; tcRows.forEach(r => s4.tcodes.add(r.TCODE)); }
    const tb = [...new Set([...proc.steps.flatMap(s => [...s.s4.tables, ...s.tables])])];
    const tbRows = await s4In(c, MIG, 'Data model (DD02L)', tb, l => `SELECT tabname, tabclass FROM dd02l WHERE as4local = 'A' AND tabname IN ( ${l} )`);
    if (tbRows) { s4.checked.tables = true; tbRows.forEach(r => s4.tables.set(r.TABNAME, r.TABCLASS)); }
    const smodNames = [...new Set(units.filter(u => u.kind === 'Customer exit (CMOD)').flatMap(u => u.sapObject.split(', ').map(x => x.split(' ')[0])))];
    const sxsdNames = [...new Set(units.filter(u => u.kind === 'Classic BAdI implementation').map(u => u.sapObject.split(' ')[0]))];
    const extNames = [...smodNames, ...sxsdNames];
    if (extNames.length) {
      const ext = await s4In(c, MIG, 'Extension points (TADIR SMOD/SXSD)', extNames, l => `SELECT object, obj_name FROM tadir WHERE pgmid = 'R3TR' AND object IN ('SMOD', 'SXSD') AND obj_name IN ( ${l} )`);
      if (ext) { s4.checked.ext = true; ext.forEach(r => (r.OBJECT === 'SMOD' ? s4.smod : s4.sxsd).add(r.OBJ_NAME)); }
      const ars = await s4In(c, MIG, 'Cloud release state (ARS_W_API_STATE)', extNames, l => `SELECT object_id, release_state FROM ars_w_api_state WHERE object_id IN ( ${l} )`);
      if (ars) { s4.checked.ars = true; ars.forEach(r => s4.ars.set(r.OBJECT_ID, r.RELEASE_STATE)); }
    } else { s4.checked.ext = true; s4.checked.ars = true; }
    const mtNames = units.filter(u => u.kind === 'Standard message type').map(u => u.object);
    if (mtNames.length) {
      const ed = await s4In(c, MIG, 'Message types (EDMSG)', mtNames, l => `SELECT msgtyp FROM edmsg WHERE msgtyp IN ( ${l} )`);
      if (ed) { s4.checked.mestyp = true; ed.forEach(r => s4.mestyp.add(r.MSGTYP)); }
    } else s4.checked.mestyp = true;
  } else c.errors.push({ agent: MIG, step: 'S/4HANA target', error: 'No S/4HANA system is connected, so no standard alternative could be verified in a target system.' });

  // ---- Fit-to-Standard agent: classification ----
  const FTS = PFS_AGENTS.FTS;
  say(c, FTS, `Classifying ${fmt(units.length)} discovered implementation units for S/4HANA ${c.deployment}...`);
  const pub = c.deployment === 'Public Cloud';
  const set = (u: Unit, cat: Cat, basis: Basis, s4Check: string, why: string) => { u.category = cat; u.basis = basis; u.s4Check = s4Check; u.rationale = why; };
  for (const u of units) {
    if (u.kind === 'Customer exit (CMOD)') {
      const names = u.sapObject.split(', ').map(x => x.split(' ')[0]);
      if (u.active === 'Inactive') { set(u, 6, 'Verified', 'n/a', 'Project is not active in ECC (MODATTR status); the logic is not executed and need not be migrated.'); continue; }
      if (pub) { set(u, 4, 'Inferred', 'Classic customer exits are not part of the ABAP Cloud model', 'Public Cloud allows only released extension points; re-implement the requirement with a released BAdI, key-user extensibility or a side-by-side BTP extension after validating the business rule.'); continue; }
      if (!s4.checked.ext) { set(u, 7, 'Requires Validation', 'Not checked (S/4HANA unavailable)', 'The extension point could not be checked in the S/4HANA target.'); continue; }
      const missing = names.filter(n => !s4.smod.has(n));
      if (missing.length) set(u, 5, 'Verified', `Missing in S/4HANA: ${missing.join(', ')}`, 'The SAP enhancement used by this project does not exist in the target; the logic must be redesigned on another extension point.');
      else set(u, 4, 'Verified', `Exists in S/4HANA: ${names.join(', ')}`, 'The enhancement still exists in the target; the project can be carried over as classic extensibility, then retested. Validate whether the business rule is now covered by standard.');
    } else if (u.kind === 'Classic BAdI implementation') {
      const def = u.sapObject.split(' ')[0];
      if (u.active === 'Inactive') { set(u, 6, 'Verified', 'n/a', 'Implementation is inactive in ECC (SXC_ATTR); it is not executed and need not be migrated.'); continue; }
      if (pub) {
        const state = s4.ars.get(def);
        if (!s4.checked.ars) set(u, 7, 'Requires Validation', 'Release state not checked', 'The cloud release state of the BAdI could not be checked.');
        else if (state === 'RELEASED') set(u, 4, 'Verified', 'BAdI released (ARS_W_API_STATE)', 'The BAdI is released for cloud development; re-implement it in ABAP Cloud.');
        else set(u, 4, 'Verified', 'No cloud release record (ARS_W_API_STATE)', 'The classic BAdI is not released for Public Cloud; move the logic to a released extension point or a BTP extension.');
        continue;
      }
      if (!s4.checked.ext) { set(u, 7, 'Requires Validation', 'Not checked (S/4HANA unavailable)', 'The BAdI definition could not be checked in the S/4HANA target.'); continue; }
      if (s4.sxsd.has(def)) set(u, 4, 'Verified', `BAdI ${def} exists in S/4HANA`, 'The BAdI definition exists in the target; carry over and retest, after validating whether standard now covers the requirement.');
      else set(u, 5, 'Verified', `BAdI ${def} missing in S/4HANA`, 'The BAdI definition does not exist in the target; the logic must be redesigned.');
    } else if (u.kind === 'Modification of SAP object') {
      set(u, 5, 'Verified', 'Modification of SAP code', 'Modifications are not clean core: they must be re-applied after conversion (SPAU) or replaced by an extension point or standard function.');
    } else if (u.kind === 'Custom VOFM routine') {
      if (pub) set(u, 4, 'Inferred', 'Customer VOFM routines are not available in Public Cloud', 'Rebuild the rule with released pricing/copy-control extensibility or standard condition technique after validating the requirement.');
      else set(u, 2, 'Inferred', 'Condition technique and VOFM exist in S/4HANA', 'Configuration-level routine: carried over with the condition-technique/copy-control configuration; re-validate the routine code against the S/4HANA data model.');
    } else if (u.kind === 'Custom output form/program') {
      if (pub) set(u, 4, 'Inferred', 'Output management with Adobe forms in Public Cloud', 'Re-create the form with S/4HANA output management (key-user form templates); NAST print programs are not available.');
      else set(u, 3, 'Inferred', 'NAST output is supported; S/4HANA output management is the strategic option', 'Partially covered: the output can keep running on NAST, but forms and print program logic must be validated or moved to S/4HANA output management.');
    } else if (u.kind === 'Custom program') {
      const tabs = u.sapObject.replace(/^Uses /, '').split(', ');
      if (pub) { set(u, 5, 'Inferred', 'Classic custom ABAP on SAP tables is not permitted in Public Cloud', 'Rebuild with released APIs/CDS views (ABAP Cloud) or a BTP side-by-side extension, or retire if a standard app covers it.'); continue; }
      if (!s4.checked.tables) { set(u, 7, 'Requires Validation', 'Data model not checked', 'The tables used by this program could not be checked in the S/4HANA target.'); continue; }
      const missing = tabs.filter(t => !s4.tables.has(t));
      const views = tabs.filter(t => s4.tables.get(t) === 'VIEW');
      if (missing.length) { set(u, 5, 'Verified', `Tables missing in S/4HANA: ${missing.join(', ')}`, 'The program reads tables that do not exist in the target data model and must be redeveloped.'); continue; }
      const unused = u.usage.startsWith('No transaction') && !!u.lastChanged && u.lastChanged < fd(addDays(c.today, -3 * 365));
      if (unused) { set(u, 6, 'Inferred', views.length ? `Compatibility views: ${views.join(', ')}` : 'All used tables exist', `No transaction code or scheduled job and unchanged since ${u.lastChanged}: retirement candidate \u2014 confirm with usage statistics (SCMON/ST03N) before retiring.`); continue; }
      set(u, 7, 'Verified', views.length ? `Compatibility views in S/4HANA: ${views.join(', ')}` : 'All used tables exist in S/4HANA', `Technically compatible${views.length ? ' for reads (writes to compatibility views must be redesigned)' : ''}. Business validation required: check whether a standard S/4HANA app or report now covers this program.`);
    } else if (u.kind === 'Standard message type') {
      if (!s4.checked.mestyp) set(u, 7, 'Requires Validation', 'Not checked', 'The message type could not be checked in the S/4HANA target.');
      else if (s4.mestyp.has(u.object)) set(u, pub ? 3 : 1, 'Verified', 'Message type exists in S/4HANA (EDMSG)', pub ? 'Public Cloud prefers released APIs/communication scenarios; the IDoc is supported only where a communication scenario exists \u2014 validate.' : 'Standard message type is available in the target.');
      else set(u, 5, 'Verified', 'Message type missing in S/4HANA (EDMSG)', 'The interface must be moved to a released API or a supported message type.');
    }
  }

  // ---- step-level standard verification, scoring ----
  const value: Record<number, number> = { 1: 1, 2: 1, 3: 0.5, 4: 0, 5: 0 };
  const steps: StepOut[] = proc.steps.map(st => {
    const vs = volumes.get(st.id) || [];
    const known = vs.filter(v => v.count !== null);
    const idocTotal = (st.messageTypes || []).reduce((a, m) => a + (mtUse.get(m)?.idocs || 0), 0);
    const total = st.volume.length ? known.reduce((a, v) => a + (v.count || 0), 0) : idocTotal;
    const used: boolean | null = !st.volume.length ? (mtRead ? units.some(u => u.stepId === st.id) : null) : known.length ? total > 0 : null;
    const tcOk = st.s4.tcodes.filter(t => s4.tcodes.has(t));
    const tbOk = st.s4.tables.filter(t => s4.tables.has(t));
    const standardVerified: boolean | null = !s4.checked.tcodes || !s4.checked.tables ? null : tcOk.length > 0 && tbOk.length === st.s4.tables.length;
    const s4Evidence = standardVerified === null ? 'Not checked (S/4HANA target not reachable)' : `Transactions found: ${tcOk.join(', ') || 'none'} of ${st.s4.tcodes.join(', ')}; tables found: ${tbOk.join(', ') || 'none'} of ${st.s4.tables.join(', ')}`;
    const compat = !!st.s4.compat;
    const core: Cat = standardVerified === null ? 7 : !standardVerified ? 7 : compat ? (pub ? 7 : 3) : 1;
    const su = units.filter(u => u.stepId === st.id);
    const scored = [{ category: core }, ...su.filter(u => u.kind !== 'Custom program')].filter(u => u.category <= 5);
    const den = scored.length;
    const cov = standardVerified === null || used === null ? null : den ? scored.reduce((a, u) => a + value[u.category], 0) / den : null;
    const cnt: Record<string, number> = {};
    for (const u of su) cnt[u.category] = (cnt[u.category] || 0) + 1;
    const custom = su.filter(u => u.custom).length;
    const redev = (cnt[5] || 0), ext = (cnt[4] || 0), mods = su.filter(u => u.kind === 'Modification of SAP object').length;
    const risk: StepOut['risk'] = mods > 0 || redev >= 5 ? 'High' : redev + ext > 0 ? 'Medium' : 'Low';
    const worst = ([5, 4, 3, 7, 2, 1] as Cat[]).find(k => k === core || cnt[k]) || core;
    const eccImplementation = custom ? `${st.eccStandard} + ${custom} customization unit(s): ${Object.entries(su.filter(u => u.custom).reduce((m, u) => ({ ...m, [u.kind]: ((m as any)[u.kind] || 0) + 1 }), {} as Record<string, number>)).map(([k, v]) => `${v} ${k}`).join(', ')}` : st.eccStandard;
    const recommendation = used === false ? 'Not used in ECC \u2014 confirm scope before implementing in S/4HANA' :
      standardVerified === false ? 'Standard alternative not found in the target \u2014 validate activated scope and licensing' :
      redev ? `Redesign ${redev} unit(s) on released extension points or standard; ${mods ? `remove ${mods} modification(s); ` : ''}validate business rules` :
      ext ? `Adopt standard; carry over ${ext} extension(s) only where the business rule is not covered by standard` :
      (cnt[3] || 0) ? 'Adopt standard; validate partially covered items' :
      (cnt[7] || 0) ? `Adopt standard; business validation of ${cnt[7]} custom object(s) required` :
      (cnt[6] || 0) ? `Adopt standard; retire ${cnt[6]} inactive/obsolete object(s)` : 'Adopt standard';
    return {
      id: st.id, name: st.name, agent: st.agent, agentName: PFS_AGENTS[st.agent], eccStandard: st.eccStandard, s4Alternative: st.s4.alternative, compat,
      volumes: vs, used, weight: used === false ? 0 : Math.log10(1 + total), standardVerified, s4Evidence,
      coverage: cov === null ? null : Math.round(cov * 1000) / 10, partialPct: den ? pctOf(scored.filter(u => u.category === 3).length, den) : null,
      gapPct: den ? pctOf(scored.filter(u => u.category === 4 || u.category === 5).length, den) : null, unverifiedUnits: (cnt[7] || 0) + (core === 7 ? 1 : 0),
      counts: cnt, customUnits: custom, inProcessUnits: su.filter(u => u.custom && u.kind !== 'Custom program' && u.category !== 6).length, programUnits: su.filter(u => u.kind === 'Custom program').length,
      category: worst, risk, eccImplementation, recommendation, aiPurpose: '', aiRecommendation: ''
    };
  });

  // ---- independent verification agent ----
  const VER = PFS_AGENTS.VER;
  say(c, VER, 'Re-reading every discovered custom object in ECC, re-checking every S/4HANA reference and recomputing every coverage figure before publishing...');
  const verification: { check: string; result: string; status: 'Passed' | 'Failed' | 'Warning' }[] = [];
  const recheck = async (kind: UnitKind, label: string, table: string, field: string, extraWhere = '') => {
    const list = units.filter(u => u.kind === kind);
    if (!list.length) return;
    const names = [...new Set(list.map(u => u.object))];
    const found = new Set((await rd(c, VER, `Re-read ${label} (${table})`, () => readIn(table, [field], field, names, extraWhere)) || []).map(r => r[field]));
    for (const u of list) {
      if (found.has(u.object)) u.verification = `Re-read in ${table}`;
      else { u.verification = `Not found on re-read in ${table}`; u.category = 7; u.basis = 'Requires Validation'; u.rationale = `Verification failed: ${u.rationale}`; }
    }
    const confirmed = names.filter(n => found.has(n)).length;
    verification.push({ check: `${label}: existence re-read in ECC ${table}`, result: `${fmt(confirmed)}/${fmt(names.length)} confirmed`, status: confirmed === names.length ? 'Passed' : 'Failed' });
  };
  await recheck('Customer exit (CMOD)', 'Customer exit projects', 'MODATTR', 'NAME');
  await recheck('Classic BAdI implementation', 'BAdI implementations', 'SXC_ATTR', 'IMP_NAME');
  await recheck('Custom program', 'Custom programs', 'TRDIR', 'NAME');
  await recheck('Custom VOFM routine', 'VOFM routines', 'TRDIR', 'NAME');
  for (const u of units.filter(x => !x.verification)) u.verification = `Evidence read from ${u.source}`;
  const s4Claims = units.filter(u => u.basis === 'Verified' && /S\/4HANA|EDMSG|ARS/.test(u.s4Check));
  verification.push({ check: 'S/4HANA references backed by a successful target query', result: c.s4 && s4.reachable ? `${fmt(s4Claims.length)} unit references and ${steps.filter(s => s.standardVerified !== null).length} step alternatives checked in ${c.s4Label} (${s4.release})` : 'S/4HANA target not reachable \u2014 all target statements marked Requires Validation', status: c.s4 && s4.reachable ? 'Passed' : 'Warning' });
  // Coverage recomputed after any verification downgrade.
  for (const st of steps) {
    const su = units.filter(u => u.stepId === st.id);
    const coreCat = coreCategory(st, pub);
    const scored = [{ category: coreCat }, ...su.filter(u => u.kind !== 'Custom program')].filter(u => u.category <= 5);
    const cov = st.standardVerified === null || st.used === null ? null : scored.length ? Math.round(scored.reduce((a, u) => a + value[u.category], 0) / scored.length * 1000) / 10 : null;
    if (cov !== st.coverage) { verification.push({ check: `Coverage of "${st.name}"`, result: `Recomputed ${st.coverage ?? 'n/a'}% \u2192 ${cov ?? 'n/a'}% after verification downgrades`, status: 'Warning' }); st.coverage = cov; }
    st.unverifiedUnits = su.filter(u => u.category === 7).length + (coreCat === 7 ? 1 : 0);
  }
  verification.push({ check: 'Coverage formula recomputed for every step', result: `${steps.length} steps recomputed from unit categories`, status: 'Passed' });
  const deps = [...progSteps.entries()].filter(([, s]) => s.size > 1).map(([p, s]) => ({ object: p, steps: [...s].map(id => proc.steps.find(x => x.id === id)!.name).join(' \u2192 '), agents: [...new Set([...s].map(id => PFS_AGENTS[proc.steps.find(x => x.id === id)!.agent]))].join(', '), tables: [...progTables.get(p)!].join(', ') }));
  verification.push({ check: 'Cross-functional dependencies (custom programs spanning several steps)', result: `${fmt(deps.length)} dependencies confirmed from the same D010TAB evidence`, status: 'Passed' });
  if (unattributed) verification.push({ check: 'Extensions outside this process', result: `${fmt(unattributed)} exit/BAdI/modification assignments belong to application components of other processes and were excluded`, status: 'Passed' });
  const readsOk = c.log.filter(l => l.ok).length;
  verification.push({ check: 'Live reads completed', result: `${readsOk}/${c.log.length} reads succeeded`, status: readsOk === c.log.length ? 'Passed' : 'Warning' });

  // ---- scores ----
  const usedSteps = steps.filter(s => s.used !== false);
  const usedIds = new Set(usedSteps.map(s => s.id));
  const pu = units.filter(u => usedIds.has(u.stepId));
  const customU = pu.filter(u => u.custom);
  const stdUnits = usedSteps.length + pu.filter(u => !u.custom).length;
  const IN_PROCESS: UnitKind[] = ['Customer exit (CMOD)', 'Classic BAdI implementation', 'Modification of SAP object', 'Custom VOFM routine', 'Custom output form/program'];
  const isCustomStep = (s: StepOut) => units.some(u => u.stepId === s.id && IN_PROCESS.includes(u.kind) && u.category !== 6);
  const wUsed = usedSteps.filter(s => s.weight > 0);
  const wAll = wUsed.reduce((a, s) => a + s.weight, 0);
  const wCustom = wUsed.filter(isCustomStep).reduce((a, s) => a + s.weight, 0);
  const byCat = (k: number) => pu.filter(u => u.category === k).length + usedSteps.filter(s => coreCategory(s, pub) === k).length;
  const byCatProc = (k: number) => pu.filter(u => u.category === k && u.kind !== 'Custom program').length + usedSteps.filter(s => coreCategory(s, pub) === k).length;
  const scoredProc = [1, 2, 3, 4, 5].reduce((a, k) => a + byCatProc(k), 0);
  const scoredTotal = [1, 2, 3, 4, 5].reduce((a, k) => a + byCat(k), 0);
  const weighted = usedSteps.filter(s => s.coverage !== null && s.weight > 0);
  const wSum = weighted.reduce((a, s) => a + s.weight, 0);
  const overall = wSum ? Math.round(weighted.reduce((a, s) => a + s.weight * (s.coverage as number), 0) / wSum * 10) / 10 : null;
  const elim = customU.filter(u => [1, 2, 6].includes(u.category)).length;
  const clean = scoredTotal + byCat(6) ? Math.round(((byCat(1) + byCat(2) + byCat(4) + byCat(6) + byCat(3) * 0.5) / (scoredTotal + byCat(6))) * 1000) / 10 : null;
  const complexity = customU.length ? Math.round(customU.reduce((a, u) => a + (u.category === 5 ? 1 : u.category === 4 || u.category === 7 ? 0.5 : 0), 0) / customU.length * 1000) / 10 : 0;
  const verifiedUnits = pu.filter(u => u.basis === 'Verified').length;
  let effort: any = null;
  if (rates.redevelopHours && rates.extensionHours !== null && rates.configurationHours !== null) {
    const active = customU.filter(u => !(u.category === 6 && u.basis === 'Verified'));
    const baseline = active.length * rates.redevelopHours;
    const target = customU.reduce((a, u) => a + (u.category === 5 ? rates.redevelopHours! : u.category === 4 || u.category === 3 ? rates.extensionHours! : u.category === 2 ? rates.configurationHours! : u.category === 7 ? rates.redevelopHours! : 0), 0);
    effort = { baselineHours: baseline, targetHours: target, savedHours: baseline - target, savedPct: pctOf(baseline - target, baseline), rate: rates.hourlyRate, currency: rates.currency, savedCost: rates.hourlyRate ? Math.round((baseline - target) * rates.hourlyRate) : null, inputs: rates };
  }
  const scores = {
    overallCoverage: overall,
    eccStandardPct: wAll ? Math.round((wAll - wCustom) / wAll * 1000) / 10 : null, eccCustomPct: wAll ? Math.round(wCustom / wAll * 1000) / 10 : null,
    customSteps: wUsed.filter(isCustomStep).map(s => s.name), surroundingPrograms: new Set(pu.filter(u => u.kind === 'Custom program').map(u => u.object)).size,
    partialPct: pctOf(byCatProc(3), scoredProc), gapPct: pctOf(byCatProc(4) + byCatProc(5), scoredProc),
    eliminationPct: pctOf(elim, customU.length), cleanCore: clean, complexity, risk: complexity >= 60 ? 'High' : complexity >= 30 ? 'Medium' : 'Low',
    confidence: pctOf(readsOk, c.log.length), evidenceCompleteness: pctOf(verifiedUnits, pu.length),
    unverifiedSteps: usedSteps.filter(s => s.coverage === null).map(s => s.name), unverifiedUnits: pu.filter(u => u.category === 7).length,
    customUnits: customU.length, standardUnits: stdUnits, notUsedSteps: steps.filter(s => s.used === false).map(s => s.name)
  };
  const formulas = [
    ['Step coverage', 'Sum of unit values / number of scored units; units = the standard step + every in-process implementation unit (customer exits, BAdI implementations, modifications, customer VOFM routines, custom output forms, interfaces). Values: Standard 1, Configuration 1, Partial 0.5, Extension 0, Redevelop 0. Obsolete units are excluded (no remaining requirement); units needing validation are reported separately and excluded. Custom programs around the process (reports/tools reading its tables) are classified and counted in Clean Core, complexity, elimination and effort, but not in step coverage.'],
    ['Requirement weight', 'log10(1 + live document volume of the step) \u2014 business criticality from ECC usage. Steps without usage are excluded.'],
    ['Overall coverage', 'Sum(weight \u00d7 step coverage) / Sum(weight) over steps whose coverage could be verified.'],
    ['ECC standard / custom process %', 'Requirement-weighted share of used steps that run without / with an active in-process customization (customer exit, BAdI implementation, modification, customer VOFM routine, custom output form). Custom programs around the process are reported separately.'],
    ['Partial / gap %', 'Share of scored in-process units in Partial / in Extension + Redevelop (same unit set as step coverage).'],
    ['Customization elimination potential', 'Custom units classified Standard, Configuration or Obsolete / all custom units.'],
    ['Clean Core readiness', '(Standard + Configuration + Extension + Obsolete + 0.5 \u00d7 Partial) / (scored + obsolete units).'],
    ['Migration complexity', 'Mean over custom units of Redevelop 1, Extension 0.5, Validate 0.5, others 0 (\u00d7100). High \u2265 60, Medium \u2265 30.'],
    ['Analysis confidence', 'Successful live reads / all live reads.'],
    ['Evidence completeness', 'Units with basis Verified / all units.'],
    ['Effort & savings', effort ? 'Baseline = active custom units \u00d7 redevelopment hours; target = per-category hours; savings = baseline \u2212 target.' : 'Not calculated: no effort rates were supplied (redevelopment/extension/configuration hours per object, hourly rate).']
  ];

  // ---- AI narrative (grounded, labelled Inferred) ----
  say(c, FTS, 'Asking the AI advisor for business purpose and recommendations per step (grounded only in the discovered evidence)...');
  const known = new Set(units.map(u => u.object.toUpperCase()));
  const facts = {
    categoryLegend: Object.fromEntries(PFS_CATEGORIES.map(k => [k.id, k.label])),
    process: proc.name, deployment: c.deployment, ecc: c.sysLabel, s4: c.s4Label, s4Release: s4.release,
    steps: steps.map(s => ({ id: s.id, name: s.name, used: s.used, volumes: s.volumes, coverage: s.coverage, counts: s.counts, s4Alternative: s.s4Alternative, standardVerified: s.standardVerified,
      units: units.filter(u => u.stepId === s.id && u.custom).slice(0, 40).map(u => ({ object: u.object, kind: u.kind, text: u.text, sapObject: u.sapObject, category: u.category, usage: u.usage })) })),
    scores
  };
  let ai: any = null;
  try {
    const raw = await llm('You are a senior SAP S/4HANA fit-to-standard architect. Use ONLY the JSON facts given. Never invent objects, numbers, percentages or SAP notes. Unit category numbers mean exactly what categoryLegend says; only category 6 means obsolete/inactive — never call other units unused. Custom programs are reports/tools around the process and are not counted in step coverage. For each step explain the probable business purpose of its customizations from their names/texts (say "purpose not documented" when there is no text) and give a concrete recommendation. Return JSON: {"executiveSummary": string (max 120 words), "steps": [{"id": string, "businessPurpose": string, "recommendation": string}]}.', JSON.stringify(facts), true);
    ai = JSON.parse(raw.replace(/^```json\s*|```$/g, ''));
  } catch (e) { c.errors.push({ agent: FTS, step: 'AI narrative', error: errText(e).slice(0, 200) }); }
  // Verification of the narrative: any Z/Y object it names must exist in the evidence.
  const scrub = (t: string) => String(t || '').replace(/\b[ZY][A-Z0-9_]{2,39}\b/g, m => (known.has(m.toUpperCase()) ? m : '[unverified object removed]'));
  let scrubbed = 0;
  for (const s of ai?.steps || []) {
    const st = steps.find(x => x.id === s.id);
    if (!st) continue;
    const a = scrub(s.businessPurpose), b = scrub(s.recommendation);
    if (a !== String(s.businessPurpose || '') || b !== String(s.recommendation || '')) scrubbed++;
    st.aiPurpose = a; st.aiRecommendation = b;
  }
  const summaryAi = scrub(ai?.executiveSummary || '');
  verification.push({ check: 'AI narrative grounded in evidence', result: ai ? `${scrubbed ? `${scrubbed} step texts named objects not in the evidence (removed)` : 'All named objects exist in the evidence'}` : 'AI narrative unavailable \u2014 report uses rule-based recommendations only', status: ai ? (scrubbed ? 'Warning' : 'Passed') : 'Warning' });

  // ---- report ----
  say(c, AGENT, 'Building the Process Intelligence & Fit-to-Standard dashboard and Word report...');
  const generatedAt = new Date().toISOString();
  const agentLog = [...agents.map(a => PFS_AGENTS[a]), PFS_AGENTS.ABAP, PFS_AGENTS.MIG, PFS_AGENTS.FTS, PFS_AGENTS.VER].map(name => ({ agent: name, steps: steps.filter(s => s.agentName === name).length, reads: c.log.filter(l => l.agent === name).length, failed: c.log.filter(l => l.agent === name && !l.ok).length }));
  const data = {
    process: { id: proc.id, name: proc.name, module: proc.module, kind: proc.kind || 'End-to-end', parents: proc.parents || [] }, deployment: c.deployment, deploymentStated: c.deploymentStated,
    ecc: { id: c.ecc.id, label: c.sysLabel, release: [info.RFCSAPRL, info.RFCDBSYS].filter(Boolean).join(' / ') }, s4: { id: c.s4?.id || '', label: c.s4Label, release: s4.release, reachable: s4.reachable },
    generatedAt, durationSec: Math.round((Date.now() - c.started) / 1000), scores, formulas, effort, steps, units, dependencies: deps, verification, agents: agentLog,
    errors: c.errors, reads: c.log, categories: PFS_CATEGORIES, executiveSummary: summaryAi
  };
  const html = renderDoc(data);
  const filename = `Process_Fit_to_Standard_${proc.id}_${c.sid}_${c.today}.doc`;
  const text = [
    `**Process Intelligence & Fit-to-Standard \u2014 ${proc.name}**${proc.kind === 'Sub-process' ? ` (${proc.module} sub-process${proc.parents?.length ? ` of ${proc.parents.join(' / ')}` : ''})` : ''} (${c.sysLabel} \u2192 S/4HANA ${c.deployment}${c.s4 ? `, target ${c.s4Label}${s4.release ? `, ${s4.release}` : ''}` : ''}). Read-only live discovery; ${fmt(units.length)} implementation units across ${steps.length} steps, independently verified.`,
    summaryAi ? `\n${summaryAi}\n` : '',
    `**Overall S/4HANA standard coverage (weighted):** ${overall === null ? 'not verifiable' : `${overall}%`}${scores.unverifiedSteps.length ? ` \u2014 unverified steps reported separately: ${scores.unverifiedSteps.join(', ')}` : ''}.`,
    `**ECC standard vs custom:** ${scores.eccStandardPct ?? 'n/a'}% / ${scores.eccCustomPct ?? 'n/a'}% \u2022 **Clean Core readiness:** ${clean ?? 'n/a'}% \u2022 **Customization elimination potential:** ${scores.eliminationPct ?? 'n/a'}% \u2022 **Complexity:** ${complexity} (${scores.risk}).`,
    `**Units needing business validation:** ${fmt(scores.unverifiedUnits)} \u2022 **Analysis confidence:** ${scores.confidence ?? 'n/a'}% of live reads succeeded.`,
    effort ? `**Effort:** ${fmt(effort.savedHours)} h saved (${effort.savedPct ?? 'n/a'}%)${effort.savedCost !== null ? ` \u2248 ${fmt(effort.savedCost)} ${effort.currency}` : ''} versus 1:1 redevelopment.` : '_Effort and cost savings are not calculated because no effort rates were supplied._',
    c.errors.length ? `_${c.errors.length} read(s) could not be completed; affected items are marked Requires Validation._` : ''
  ].filter(Boolean).join('\n');
  return {
    text,
    toolResults: [
      { type: 'process_fit_to_standard', toolName: 'processFitToStandard', agentName: AGENT, data },
      { type: 'download_doc', toolName: 'processFitToStandard', agentName: AGENT, data: { content: html, filename } }
    ]
  };
}

function coreCategory(s: StepOut, pub: boolean): Cat {
  return s.standardVerified === null || !s.standardVerified ? 7 : s.compat ? (pub ? 7 : 3) : 1;
}

// ---------- Word document ----------
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const catLabel = (k: number) => PFS_CATEGORIES.find(x => x.id === k)?.label || '';
const catColor = (k: number) => PFS_CATEGORIES.find(x => x.id === k)?.color || '#334155';
function table(cols: [string, string][], rows: Record<string, unknown>[], raw: string[] = []): string {
  return `<table class="t"><tr>${cols.map(([, l]) => `<th>${esc(l)}</th>`).join('')}</tr>${rows.map(r => `<tr>${cols.map(([k]) => `<td>${raw.includes(k) ? r[k] ?? '' : esc(r[k])}</td>`).join('')}</tr>`).join('')}</table>`;
}
function renderDoc(d: any): string {
  const H: string[] = [];
  const pct = (v: number | null) => (v === null || v === undefined ? 'n/a' : `${v}%`);
  H.push(`<div class="cover"><p class="ct">Process Intelligence &amp; Fit-to-Standard</p><p class="ct2">${esc(d.process.name)} \u2014 ${esc(d.ecc.label)} \u2192 S/4HANA ${esc(d.deployment)}</p><p>Target system: ${esc(d.s4.label)} ${esc(d.s4.release)}<br/>Generated ${esc(d.generatedAt.slice(0, 16).replace('T', ' '))} UTC in ${d.durationSec} s from read-only live discovery. Every statement is labelled Verified (read live), Inferred (rule/AI derived from verified facts) or Requires Validation.</p></div>`);
  H.push('<h1>1. Executive summary</h1>');
  if (d.executiveSummary) H.push(`<p>${esc(d.executiveSummary)} <i>(AI summary, Inferred)</i></p>`);
  H.push(table([['k', 'Score'], ['v', 'Value']], [
    { k: 'Overall S/4HANA standard coverage (weighted)', v: pct(d.scores.overallCoverage) }, { k: 'ECC standard process share', v: pct(d.scores.eccStandardPct) }, { k: 'ECC custom process share', v: pct(d.scores.eccCustomPct) },
    { k: 'Partial fit', v: pct(d.scores.partialPct) }, { k: 'Functional gap (extension + redevelopment)', v: pct(d.scores.gapPct) }, { k: 'Customization elimination potential', v: pct(d.scores.eliminationPct) },
    { k: 'Clean Core readiness', v: pct(d.scores.cleanCore) }, { k: 'Migration complexity', v: `${d.scores.complexity} (${d.scores.risk})` }, { k: 'Analysis confidence (reads)', v: pct(d.scores.confidence) },
    { k: 'Evidence completeness', v: pct(d.scores.evidenceCompleteness) }, { k: 'Units requiring validation', v: d.scores.unverifiedUnits }, { k: 'Unverified steps', v: d.scores.unverifiedSteps.join(', ') || 'none' }
  ]));
  H.push('<h1>2. Fit-to-standard comparison</h1>');
  H.push(table([['name', 'Process step'], ['agent', 'Agent'], ['ecc', 'ECC implementation'], ['s4', 'S/4HANA alternative'], ['cov', 'Fit coverage'], ['cat', 'Classification'], ['rec', 'Recommendation']],
    d.steps.map((s: any) => ({ name: s.name, agent: s.agentName, ecc: s.eccImplementation, s4: `${s.s4Alternative} \u2014 ${s.s4Evidence}`, cov: s.used === false ? 'Not used' : pct(s.coverage), cat: `<span style="color:${catColor(s.category)};font-weight:bold">${esc(catLabel(s.category))}</span>`, rec: `${esc(s.recommendation)}${s.aiRecommendation ? `<br/><i>AI: ${esc(s.aiRecommendation)}</i>` : ''}` })), ['cat', 'rec']));
  H.push('<h1>3. AS-IS process (ECC, live usage)</h1>');
  H.push(table([['name', 'Step'], ['agent', 'Agent'], ['vol', 'Live volume'], ['recent', 'Last 12 months'], ['custom', 'Custom units'], ['purpose', 'Business purpose of customizations (AI, Inferred)']],
    d.steps.map((s: any) => ({ name: s.name, agent: s.agentName, vol: s.volumes.map((v: any) => `${v.label}: ${v.count === null ? 'not readable' : v.count.toLocaleString('en-US')}${v.truncated ? '+' : ''}`).join('; ') || 'n/a', recent: s.volumes.map((v: any) => v.recent12m === null ? '' : v.recent12m.toLocaleString('en-US')).filter(Boolean).join('; '), custom: s.customUnits, purpose: s.aiPurpose }))));
  H.push('<h1>4. TO-BE process (S/4HANA)</h1>');
  H.push(table([['name', 'Step'], ['s4', 'S/4HANA standard alternative'], ['ev', 'Target evidence'], ['risk', 'Risk']], d.steps.map((s: any) => ({ name: s.name, s4: s.s4Alternative, ev: s.s4Evidence, risk: s.risk }))));
  H.push('<h1>5. Customization inventory</h1>');
  H.push(table([['id', 'ID'], ['step', 'Step'], ['kind', 'Type'], ['object', 'Object'], ['text', 'Description'], ['sapObject', 'SAP object / scope'], ['active', 'Status'], ['usage', 'Usage evidence'], ['s4Check', 'S/4HANA check'], ['cat', 'Classification'], ['basis', 'Basis'], ['rationale', 'Rationale'], ['verification', 'Verification']],
    d.units.map((u: any) => ({ ...u, step: d.steps.find((s: any) => s.id === u.stepId)?.name, cat: `<span style="color:${catColor(u.category)};font-weight:bold">${esc(catLabel(u.category))}</span>` })), ['cat']));
  H.push('<h1>6. Business impact and migration risk</h1>');
  H.push(table([['name', 'Step'], ['weight', 'Criticality weight'], ['custom', 'Custom units'], ['redev', 'Redevelop'], ['ext', 'Extension'], ['val', 'Validate'], ['risk', 'Risk']], d.steps.map((s: any) => ({ name: s.name, weight: s.weight.toFixed(2), custom: s.customUnits, redev: s.counts[5] || 0, ext: s.counts[4] || 0, val: s.counts[7] || 0, risk: s.risk }))));
  H.push('<h1>7. Cross-functional dependencies</h1>');
  H.push(d.dependencies.length ? table([['object', 'Custom program'], ['steps', 'Process steps'], ['agents', 'Agents'], ['tables', 'Tables']], d.dependencies) : '<p>No custom program spans more than one step.</p>');
  if (d.effort) { H.push('<h1>8. Effort and savings</h1>'); H.push(table([['k', 'Item'], ['v', 'Value']], [{ k: 'Baseline (1:1 redevelopment)', v: `${d.effort.baselineHours} h` }, { k: 'Fit-to-standard target', v: `${d.effort.targetHours} h` }, { k: 'Saved', v: `${d.effort.savedHours} h (${pct(d.effort.savedPct)})` }, { k: 'Saved cost', v: d.effort.savedCost === null ? 'n/a (no rate)' : `${d.effort.savedCost} ${d.effort.currency}` }])); }
  H.push('<h1>9. Independent verification</h1>');
  H.push(table([['check', 'Check'], ['result', 'Result'], ['status', 'Status']], d.verification));
  H.push('<h1>10. Methodology and formulas</h1>');
  H.push(table([['0', 'Measure'], ['1', 'Formula']], d.formulas.map((f: string[]) => ({ 0: f[0], 1: f[1] }))));
  H.push(table([['id', '#'], ['label', 'Category']], d.categories));
  H.push('<h1>11. Agent execution log</h1>');
  H.push(table([['agent', 'Agent'], ['source', 'Source'], ['result', 'Result'], ['ms', 'ms']], d.reads));
  if (d.errors.length) { H.push('<h2>Reads that could not be completed (Requires Validation)</h2>'); H.push(table([['agent', 'Agent'], ['step', 'Read'], ['error', 'System message']], d.errors)); }
  const css = 'body{font-family:Calibri,Arial,sans-serif;font-size:10pt;color:#1f2937}h1{font-size:15pt;color:#0c2340;border-bottom:2px solid #0c2340;margin-top:18pt}h2{font-size:12pt;color:#1e3a8a}table.t{border-collapse:collapse;width:100%;margin:6pt 0}table.t th{background:#0c2340;color:#fff;font-size:8.5pt;padding:3pt;border:1px solid #94a3b8;text-align:left}table.t td{font-size:8.5pt;padding:3pt;border:1px solid #cbd5e1;vertical-align:top}.cover{padding:30pt 10pt}.ct{font-size:24pt;font-weight:bold;color:#0c2340;margin:0}.ct2{font-size:15pt;color:#1e3a8a;margin:0 0 14pt 0}';
  return `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"><head><meta charset="utf-8"><title>Process Fit-to-Standard ${esc(d.process.name)}</title><style>@page Section1{size:29.7cm 21.0cm;mso-page-orientation:landscape;margin:1.5cm}div.Section1{page:Section1}${css}</style></head><body><div class="Section1">${H.join('\n')}</div></body></html>`;
}

// Technical/functional specification facts for an ECC ABAP object, read live over RFC: source via
// RPY_PROGRAM_READ, repository data via RFC_READ_TABLE. ECC 6.0 has no ADT or SQL endpoint.
import { sapEccTableGateway } from './eccTableGateway';
import { eccReadAbapSource } from './eccLiveConnector';
import { toOptionLines } from './eccLiveDataService';
import { activeEccSystem } from './platform/sapSystems';
import {
  analyzeSpecSource, groupDumps, parseFlist, SIMPLIFICATION, SUBC_TEXT,
  type AbapSpecFacts, type AbapStandardCandidate, type ApiReleaseInfo, type Dump, type ModernizationLookups, type Unit
} from './abapLiveDataService';

type Row = Record<string, string>;
const quote = (v: string) => `'${String(v).replace(/'/g, "''")}'`;
const read = (table: string, fields: string[], where: string, rowCount = 1000): Row[] => {
  const r: any = sapEccTableGateway.readTable({ table, fields, filters: where ? toOptionLines(where) : [], rowCount, pageCap: Math.max(1000, rowCount) } as any);
  return ((r.dataRows || r.rows || []) as any[]).map(x => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, String(v ?? '').trim()])));
};
const readIn = (table: string, fields: string[], field: string, values: string[], extra = '', rowCount = 1000): Row[] => {
  const out: Row[] = [];
  const vals = [...new Set(values.filter(Boolean))];
  for (let i = 0; i < vals.length; i += 100) out.push(...read(table, fields, `${extra ? `${extra} AND ` : ''}${field} IN ( ${vals.slice(i, i + 100).map(quote).join(' , ')} )`, rowCount));
  return out;
};
const tryRead = <T,>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };
const fmtD = (d: string) => /^\d{8}$/.test(d) && d !== '00000000' ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : d;
const ymd = (d: Date) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
const SYSTEM = () => { const s = activeEccSystem(); return `SAP ECC system (${s?.sysId || s?.id || ''}, client ${s?.client || ''})`; };

// Main source plus custom includes (INCLUDE statements), read live one by one.
function readUnits(master: string): Unit[] {
  const main = eccReadAbapSource(master);
  if (!main) return [];
  const units: Unit[] = [{ name: master, master, source: main.source }];
  const queue = [main.source];
  const seen = new Set([master]);
  while (queue.length && units.length < 10) {
    const src = queue.shift()!;
    for (const m of src.matchAll(/^\s*INCLUDE\s+([ZYL][A-Z0-9_\/=]+)\s*\./gim)) {
      const inc = m[1].toUpperCase();
      if (seen.has(inc) || units.length >= 10) continue;
      seen.add(inc);
      const r = tryRead(() => eccReadAbapSource(inc), null);
      if (r) { units.push({ name: inc, master, source: r.source }); queue.push(r.source); }
    }
  }
  return units;
}

// Custom classes the program uses: public section and method implementations (CM### includes are not INCLUDE-listed).
function readCustomClassUnits(units: Unit[]): { units: Unit[]; masters: string[] } {
  const src = units.map(u => u.source).join('\n').toUpperCase();
  const classes = [...new Set([...src.matchAll(/\b(?:TYPE\s+REF\s+TO|NEW|CREATE\s+OBJECT\s+\S+\s+TYPE)\s+([ZY][A-Z0-9_]{1,29})\b|\b([ZY][A-Z0-9_]{1,29})=>/g)].map(m => m[1] || m[2]))].slice(0, 4);
  const out: Unit[] = []; const masters: string[] = [];
  for (const cls of classes) {
    const prefix = cls.padEnd(30, '=');
    const incs = tryRead(() => read('TRDIR', ['NAME'], `NAME LIKE ${quote(`${prefix}%`)}`, 200), []).map(r => r.NAME)
      .filter(n => /(CU|CCIMP|CM[0-9A-Z]{3})$/.test(n)).sort();
    if (!incs.length) continue;
    masters.push(`${prefix}CP`);
    for (const inc of incs.slice(0, 12)) {
      const r = tryRead(() => eccReadAbapSource(inc), null);
      if (r && r.source.trim()) out.push({ name: inc.endsWith('CU') ? `${cls} (public section)` : /CM[0-9A-Z]{3}$/.test(inc) ? `${cls} method include ${inc.slice(30)}` : `${cls} (local implementations)`, master: `${prefix}CP`, source: r.source });
    }
  }
  return { units: out, masters };
}

export function collectEccAbapSpecFacts(name: string): AbapSpecFacts | null {
  const clsMaster = `${name.padEnd(30, '=')}CP`;
  const dir = readIn('TRDIR', ['NAME', 'SUBC', 'CNAM', 'CDAT', 'UNAM', 'UDAT'], 'NAME', [name, clsMaster, `SAPL${name}`], '', 3);
  const p = dir.find(x => x.NAME === name) || dir[0];
  if (!p) return null;
  const master = p.NAME;
  const units = readUnits(master);
  if (!units.length) return null;
  const cls = readCustomClassUnits(units);
  units.push(...cls.units);
  const objType = master === clsMaster ? 'CLAS' : master !== name ? 'FUGR' : 'PROG';

  const title = tryRead(() => read('TRDIRT', ['SPRSL', 'TEXT'], `NAME = ${quote(master)}`, 20), []);
  const pkg = tryRead(() => read('TADIR', ['DEVCLASS'], `PGMID = 'R3TR' AND OBJECT = ${quote(objType)} AND OBJ_NAME = ${quote(name)}`, 1), [])[0]?.DEVCLASS || '';
  const pkgText = pkg ? tryRead(() => read('TDEVCT', ['CTEXT'], `DEVCLASS = ${quote(pkg)} AND SPRAS = 'E'`, 1), [])[0]?.CTEXT || '' : '';

  // Where-used index (tables, structures) with live DDIC class and texts.
  const usedNames = [...new Set([master, ...cls.masters].flatMap(m => tryRead(() => read('D010TAB', ['TABNAME'], `MASTER = ${quote(m)}`, 2000), [])).map(r => r.TABNAME))];
  const ddl = tryRead(() => readIn('DD02L', ['TABNAME', 'TABCLASS'], 'TABNAME', usedNames, "AS4LOCAL = 'A'"), []);
  const ddt = tryRead(() => readIn('DD02T', ['TABNAME', 'DDTEXT'], 'TABNAME', usedNames, "DDLANGUAGE = 'E' AND AS4LOCAL = 'A'"), []);
  const d010 = usedNames.map(t => ({ TABNAME: t, TABCLASS: ddl.find(x => x.TABNAME === t)?.TABCLASS || '', DDTEXT: ddt.find(x => x.TABNAME === t)?.DDTEXT || '' }));

  const trObjs = tryRead(() => read('E071', ['TRKORR'], `OBJ_NAME = ${quote(name)}`, 200), []);
  const trKeys = [...new Set(trObjs.map(x => x.TRKORR))];
  const trHead = tryRead(() => readIn('E070', ['TRKORR', 'AS4USER', 'AS4DATE', 'TRSTATUS'], 'TRKORR', trKeys), []);
  const trText = tryRead(() => readIn('E07T', ['TRKORR', 'AS4TEXT'], 'TRKORR', trKeys, "LANGU = 'E'"), []);
  const transports = trHead.sort((a, b) => b.AS4DATE.localeCompare(a.AS4DATE)).slice(0, 50).map(x => ({
    trkorr: x.TRKORR, text: trText.find(t => t.TRKORR === x.TRKORR)?.AS4TEXT || '', user: x.AS4USER, date: fmtD(x.AS4DATE),
    status: x.TRSTATUS === 'R' ? 'Released' : x.TRSTATUS === 'D' ? 'Modifiable' : x.TRSTATUS
  }));

  const tcodes = tryRead(() => read('TSTC', ['TCODE'], `PGMNA = ${quote(name)}`, 20), []).map(x => x.TCODE);
  const variants = tryRead(() => read('VARID', ['VARIANT'], `REPORT = ${quote(name)}`, 5000), []).length;
  const jobSteps = tryRead(() => read('TBTCP', ['JOBNAME'], `PROGNAME = ${quote(name)}`, 5000), []).length;

  const from = new Date(); from.setDate(from.getDate() - 30);
  const dumpRows = tryRead(() => read('SNAP_BEG', ['DATUM', 'UZEIT', 'UNAME', 'AHOST', 'FLIST'], `SEQNO = '000' AND DATUM >= ${quote(ymd(from))}`, 5000), []);
  const dumps: Dump[] = dumpRows.map(x => { const f = parseFlist(x.FLIST || ''); return { date: x.DATUM, time: x.UZEIT, user: x.UNAME, host: x.AHOST, error: f.FC || '(unknown)', exception: f.XC || '', program: f.AP || '', include: f.AI || '', line: Number(f.AL) || 0 }; });

  const a = analyzeSpecSource(units, d010);
  const fmT = a.fmNames.length ? tryRead(() => readIn('TFDIR', ['FUNCNAME'], 'FUNCNAME', a.fmNames), []) : [];
  const fmTx = a.fmNames.length ? tryRead(() => readIn('TFTIT', ['FUNCNAME', 'STEXT'], 'FUNCNAME', a.fmNames, "SPRAS = 'E'"), []) : [];

  return {
    name, master, kind: SUBC_TEXT[p.SUBC] || p.SUBC, title: (title.find(x => x.SPRSL === 'E') || title[0])?.TEXT || '',
    pkg, pkgText, created: `${fmtD(p.CDAT)} by ${p.CNAM}`, changed: `${fmtD(p.UDAT)} by ${p.UNAM}`, sysDate: fmtD(ymd(new Date())),
    transports, tcodes, variants, jobSteps,
    dumps: groupDumps(dumps.filter(d => d.program === master || d.include.startsWith(name))),
    ...a.facts,
    functions: a.fmNames.map(f => ({ name: f, description: fmTx.find(x => x.FUNCNAME === f)?.STEXT || '', exists: fmT.some(x => x.FUNCNAME === f) ? 'Yes' : 'No' })),
    // The program runs on ECC: these are the S/4HANA simplification items it will hit on conversion.
    simplification: a.simplUsed.map(t => ({ table: t, item: SIMPLIFICATION[t].item, replacement: SIMPLIFICATION[t].replacement, rows: '', redirect: '', impact: `Must be adapted for S/4HANA: use ${SIMPLIFICATION[t].replacement}${SIMPLIFICATION[t].cds ? ` / CDS ${SIMPLIFICATION[t].cds}` : ''}` })),
    origin: {
      system: SYSTEM(), sourceVia: 'RFC (RPY_PROGRAM_READ)',
      repository: `Read live from ECC over RFC: TRDIR, TRDIRT, TADIR, TSTC, VARID, TBTCP, D010TAB, DD02L/DD02T, E070/E071/E07T, SNAP_BEG, TFDIR/TFTIT; source via RPY_PROGRAM_READ${cls.masters.length ? ` (including custom classes ${cls.masters.map(m => m.replace(/=+CP$/, '')).join(', ')})` : ''}.`
    }
  };
}

// AI-proposed standard objects checked against the live ECC repository (CDS/Fiori do not exist in ECC).
export function verifyEccStandardCandidates(cands: AbapStandardCandidate[]): Record<string, string>[] {
  const by = (t: string) => [...new Set(cands.filter(c => c.type === t).map(c => c.name.toUpperCase().replace(/'/g, '')))];
  const tc = by('TCODE'), fm = [...by('BAPI'), ...by('FM')], cl = by('CLASS'), tb = by('TABLE');
  const tcR = tc.length ? tryRead(() => readIn('TSTCT', ['TCODE', 'TTEXT'], 'TCODE', tc, "SPRSL = 'E'"), null) : [];
  const tcE = tc.length ? tryRead(() => readIn('TSTC', ['TCODE'], 'TCODE', tc), null) : [];
  const fmR = fm.length ? tryRead(() => readIn('TFDIR', ['FUNCNAME'], 'FUNCNAME', fm), null) : [];
  const fmX = fm.length ? tryRead(() => readIn('TFTIT', ['FUNCNAME', 'STEXT'], 'FUNCNAME', fm, "SPRAS = 'E'"), []) : [];
  const clR = cl.length ? tryRead(() => readIn('SEOCLASS', ['CLSNAME'], 'CLSNAME', cl), null) : [];
  const tbR = tb.length ? tryRead(() => readIn('DD02L', ['TABNAME'], 'TABNAME', tb, "AS4LOCAL = 'A'"), null) : [];
  return cands.map(c => {
    const n = c.name.toUpperCase().replace(/'/g, '');
    const has = (rows: Row[] | null, key: string) => rows === null ? 'To Be Validated (lookup failed)' : rows.some(x => x[key] === n) ? 'Yes' : 'No';
    let exists = 'Not checkable in ECC'; let systemText = '';
    if (c.type === 'TCODE') { exists = has(tcE, 'TCODE'); systemText = tcR?.find(x => x.TCODE === n)?.TTEXT || ''; }
    else if (c.type === 'BAPI' || c.type === 'FM') { exists = has(fmR, 'FUNCNAME'); systemText = fmX.find(x => x.FUNCNAME === n)?.STEXT || ''; }
    else if (c.type === 'CLASS') exists = has(clR, 'CLSNAME');
    else if (c.type === 'TABLE') exists = has(tbR, 'TABNAME');
    else if (c.type === 'CDS') exists = 'Not in ECC (S/4HANA object - To Be Validated)';
    return { type: c.type, name: n, exists, systemText, description: c.description || '', fit: c.fit || '' };
  });
}

export const eccModernizationLookups: ModernizationLookups = {
  // ECC 6.0 keeps no ABAP Cloud release contracts; state that instead of guessing.
  releaseStates: async objs => {
    const out = new Map<string, ApiReleaseInfo>();
    const names = [...new Set(objs.map(o => o.name.toUpperCase()))];
    const rows = tryRead(() => readIn('ARS_W_API_STATE', ['OBJECT_ID', 'RELEASE_STATE', 'COMPATIBILITY_CONTRACT'], 'OBJECT_ID', names), null);
    for (const n of names) {
      const r = rows?.find(x => x.OBJECT_ID === n);
      out.set(n, {
        name: n, type: objs.find(o => o.name.toUpperCase() === n)?.type || '',
        releaseState: rows === null ? 'To Be Validated (no API release-state repository in this ECC system)' : r ? `${r.RELEASE_STATE}${r.COMPATIBILITY_CONTRACT ? ` (${r.COMPATIBILITY_CONTRACT})` : ''}` : 'Not released (no release-state record)',
        successor: ''
      });
    }
    return out;
  },
  duplicates: async t => tryRead(() => read('TRDIRT', ['NAME', 'TEXT'], `SPRSL = 'E' AND TEXT = ${quote(t)}`, 200), []).filter(x => /^[ZY]/.test(x.NAME)) as { NAME: string; TEXT: string }[],
  usageMonitoring: 'Execution frequency (SCMON/UPL) is not read from ECC by this app \u2014 To Be Validated.'
};

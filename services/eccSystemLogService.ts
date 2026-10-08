// Server-only SM21 system log answers for SAP ECC: entries are read live with RSLG_READ_SLG per application server
// instance (TH_SERVER_LIST); message texts, problem classes and ratings come from the live TSL1D/TSL1T/TSL2T/TSL7T.
import { eccLiveSystemInfo, eccReadSystemLog, eccServerInstances } from './eccLiveConnector';
import { sapEccTableGateway } from './eccTableGateway';
import { toOptionLines } from './eccLiveDataService';
import { activeEccSystem } from './platform/sapSystems';

type Llm = (systemInstruction: string, prompt: string) => Promise<string>;
type Row = Record<string, string>;

export function isEccSystemLogQuestion(query: string): boolean {
  const q = query.toLowerCase();
  if (/\b(security audit log|sm19|sm20|rsau|application log|slg1|job ?log)\b/.test(q)) return false;
  return /\bsm21\b|\bsystem\s+log\b|\bsys\s?log\b/.test(q);
}

const ymd = (d: Date) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
const fmtDate = (s: string) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
const fmtStamp = (s: string) => `${fmtDate(s)} ${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`;

/** Requested period as ECC log time stamps (system log times are the application server's local time). */
function periodOf(query: string): { from: string; to: string; label: string } {
  const q = query.toLowerCase();
  const now = new Date();
  const day = (offset: number) => ymd(new Date(now.getTime() + offset * 86_400_000));
  const iso = q.match(/\b(20\d\d)-(\d\d)-(\d\d)\b/) || q.match(/\b(\d\d)\.(\d\d)\.(20\d\d)\b/);
  if (iso) {
    const d = iso[1].length === 4 ? `${iso[1]}${iso[2]}${iso[3]}` : `${iso[3]}${iso[2]}${iso[1]}`;
    return { from: d, to: d, label: fmtDate(d) };
  }
  if (/\btoday\b/.test(q)) return { from: day(0), to: day(0), label: 'today' };
  if (/\byesterday\b/.test(q)) return { from: day(-1), to: day(-1), label: 'yesterday' };
  const lastDays = q.match(/\b(?:last|past)\s+(\d{1,2})\s+days?\b/);
  if (lastDays) return { from: day(-Number(lastDays[1])), to: day(0), label: `the last ${lastDays[1]} days` };
  if (/\b(this|current|last|past)\s+week\b/.test(q)) return { from: day(-7), to: day(0), label: 'the last 7 days' };
  return { from: day(-1), to: day(0), label: 'yesterday and today' };
}

const readTable = (table: string, fields: string[], where: string, rowCount = 5000): Row[] =>
  ((sapEccTableGateway.readTable({ table, fields, filters: where ? toOptionLines(where) : [], rowCount, rowSkip: 0, pageCap: rowCount } as any) as any).rows || []) as Row[];

/** SM21 message text: &1-&9, &>X1-&>X9 and a run of N '$' take that many characters of the entry data,
 *  &A.. are '&'-separated words, and &a-&i come from the preceding parameter record (type p). */
function formatMessage(template: string, rawData: string, params: string[] | undefined): string {
  // Kernel entries can carry binary bytes in the data area; they are not text.
  const data = rawData.replace(/[^\x20-\x7E\u00A0-\u024F]/g, ' ');
  if (!template) return data.replace(/\s+/g, ' ').trim();
  const words = data.split('&').map(w => w.trim());
  let pos = 0;
  let restUsed = false;
  const take = (n: number) => { const v = data.substr(pos, n); pos += n; return v; };
  const out = template.replace(/&>[A-Za-z]?([1-9])|&([1-9A-Za-z])|(\$+)/g, (_m: string, width: string, c: string, dollars: string) => {
    if (width) return take(Number(width));
    if (dollars) return take(dollars.length);
    if (/[1-9]/.test(c)) return take(Number(c));
    if (/[A-Z]/.test(c)) return words[c.charCodeAt(0) - 65] ?? '';
    const i = c.charCodeAt(0) - 97;
    if (i > 8) return '';
    if (params) return params[i] ?? '';
    // No parameter record: the variable part of the data is the value.
    if (restUsed) return '';
    restUsed = true;
    return data.slice(pos).trim();
  });
  return out.replace(/\s+/g, ' ').replace(/\(\s*\)/g, '').replace(/\s+([,.)])/g, '$1').trim();
}

// Data layouts per entry type (TSL3D): text part, then function/module/source line where the type has them.
function splitData(type: string, raw: string): { text: string; location: string } {
  const d = raw.padEnd(64, ' ');
  if (type === 'm') return { text: d.slice(0, 38), location: `${d.slice(52, 60).trim()} line ${d.slice(60, 64).trim()}${d.slice(38, 52).trim() ? ` (${d.slice(38, 52).trim()})` : ''}` };
  if (type === 'l' || type === 'g' || type === 'h') return { text: d.slice(0, 52), location: d.slice(52, 60).trim() ? `${d.slice(52, 60).trim()} line ${d.slice(60, 64).trim()}` : '' };
  return { text: raw, location: '' };
}

export type SysLogRow = { TIME: string; INSTANCE: string; CLIENT: string; USER: string; TCODE: string; PROGRAM: string; MSGID: string; CLASS: string; RATING: string; MESSAGE: string; LOCATION: string; LEVEL: 'error' | 'warning' | 'other' };
export type SysLogData = { sysLabel: string; period: { from: string; to: string; label: string }; instances: string[]; recordsRead: number; covered: string; entries: SysLogRow[] };

/** All SM21 entries of the requested period (live RSLG_READ_SLG), formatted like SM21 and classified error/warning/other. */
export async function collectEccSystemLog(query: string, onAgentUpdate?: (agent: string, action: string) => void, agent = 'SAP ECC Basis System Admin AI Agent'): Promise<SysLogData> {
  const sys = activeEccSystem();
  const sid = (await eccLiveSystemInfo())?.RFCSYSID || sys?.sysId || '';
  const sysLabel = `SAP ECC ${sid}${sys?.client ? ` (client ${sys.client})` : ''}`.replace(/\s+/g, ' ').trim();
  const period = periodOf(query);

  onAgentUpdate?.(agent, 'Reading the application server list (SM51, TH_SERVER_LIST)...');
  const instances = eccServerInstances();
  if (!instances.length) throw new Error('[LIVE SAP REQUIRED] ECC returned no application server instances (TH_SERVER_LIST).');

  const raw: (Row & { INSTANCE: string })[] = [];
  for (const inst of instances) {
    onAgentUpdate?.(agent, `Reading the SM21 system log of ${inst} for ${period.label} (RSLG_READ_SLG)...`);
    for (const r of eccReadSystemLog(inst, `${period.from}00000000`, `${period.to}23595999`)) raw.push({ ...r, INSTANCE: inst });
  }

  // Parameter records (type p, message E0A) carry &a-&i for the next entry of the same work process.
  const pending = new Map<string, string[]>();
  const entries: { r: Row & { INSTANCE: string }; type: string; id: string; params?: string[] }[] = [];
  for (const r of raw) {
    const type = (r.SLGTYPE || ' ').charAt(0);
    const id = (r.SLGTYPE || '').slice(1, 4);
    const proc = `${r.INSTANCE}|${(r.SLGPROC || '').trim()}`;
    if (type === 'p' && id === 'E0A') {
      const params = pending.get(proc) || [];
      for (const m of (r.SLGDATA || '').matchAll(/&([a-i])([^&]*)/g)) params[m[1].charCodeAt(0) - 97] = m[2].trim();
      pending.set(proc, params);
      continue;
    }
    entries.push({ r, type, id, params: pending.get(proc) });
    pending.delete(proc);
  }

  // Live message definitions, texts, problem classes and ratings (logon language via T002).
  const areas = [...new Set(entries.map(e => e.id.slice(0, 2)).filter(a => /^[A-Za-z0-9]{2}$/.test(a)))];
  const langIso = (sys?.language || 'EN').toUpperCase();
  const spras = langIso.length === 1 ? langIso : (readTable('T002', ['SPRAS', 'LAISO'], `LAISO = '${langIso.replace(/'/g, '')}'`, 5)[0]?.SPRAS || '').trim();
  const defs = new Map<string, Row>();
  const texts = new Map<string, string>();
  for (let i = 0; i < areas.length; i += 40) {
    const inList = areas.slice(i, i + 40).map(a => `'${a}'`).join(' , ');
    for (const d of readTable('TSL1D', ['AREA', 'SUBID', 'CLASID', 'MONBEW'], `AREA IN ( ${inList} )`)) defs.set(`${d.AREA}${d.SUBID}`, d);
    if (spras) for (const t of readTable('TSL1T', ['AREA', 'SUBID', 'TXT'], `SPRAS = '${spras}' AND AREA IN ( ${inList} )`)) texts.set(`${t.AREA}${t.SUBID}`, t.TXT || '');
  }
  const classText = new Map(spras ? readTable('TSL2T', ['CLASID', 'CLASSNAME'], `SPRAS = '${spras}'`, 50).map(t => [t.CLASID, t.CLASSNAME]) : []);
  const ratingText = new Map(spras ? readTable('TSL7T', ['RSLGNBKY', 'RSLGNBVA'], `RSLGSPRS = '${spras}'`, 50).map(t => [t.RSLGNBKY, t.RSLGNBVA]) : []);

  const isError = (d?: Row) => !!d && (d.CLASID === 'K' || d.CLASID === 'T' || /^R/.test(d.MONBEW || ''));
  const isWarning = (d?: Row) => !!d && (d.CLASID === 'W' || /^Y/.test(d.MONBEW || ''));

  // Messages whose text is only '$' are continuation lines (SM21 shows them under the entry before them).
  const merged: (typeof entries[number] & { extra: string[] })[] = [];
  const lastOfProc = new Map<string, typeof merged[number]>();
  for (const e of entries) {
    const proc = `${e.r.INSTANCE}|${(e.r.SLGPROC || '').trim()}`;
    const prev = lastOfProc.get(proc);
    if (e.type === ' ' && /^\$+$/.test((texts.get(e.id) || '').trim()) && prev) {
      if ((e.r.SLGDATA || '').trim()) prev.extra.push(formatMessage('', e.r.SLGDATA || '', undefined));
      continue;
    }
    const m = { ...e, extra: [] as string[] };
    merged.push(m);
    lastOfProc.set(proc, m);
  }

  const stamps = raw.map(r => (r.SLGDATTIM || '').trim()).filter(Boolean).sort();
  const entriesOut: SysLogRow[] = merged.map(e => {
    const d = defs.get(e.id);
    const { text, location } = splitData(e.type, e.r.SLGDATA || '');
    return {
      LEVEL: isError(d) ? 'error' as const : isWarning(d) ? 'warning' as const : 'other' as const,
      TIME: fmtStamp((e.r.SLGDATTIM || '').trim()),
      INSTANCE: e.r.INSTANCE,
      CLIENT: (e.r.SLGMAND || '').trim(),
      USER: (e.r.SLGUSER || '').trim(),
      TCODE: (e.r.SLGTC || '').trim(),
      PROGRAM: (e.r.SLGREPNA || '').trim(),
      MSGID: e.id,
      CLASS: d ? `${classText.get(d.CLASID) || ''}${d.CLASID ? ` (${d.CLASID})` : ''}`.trim() : '',
      RATING: d?.MONBEW ? ratingText.get(d.MONBEW) || d.MONBEW : '',
      MESSAGE: `${formatMessage(texts.get(e.id) || '', text, e.params)}${e.extra.length ? ` \u2014 ${e.extra.join('; ')}` : ''}`,
      LOCATION: location
    };
  }).sort((a, b) => b.TIME.localeCompare(a.TIME));
  const covered = stamps.length ? `${fmtStamp(stamps[0])} to ${fmtStamp(stamps[stamps.length - 1])}` : 'no entries';
  return { sysLabel, period, instances, recordsRead: raw.length, covered, entries: entriesOut };
}

/** One line per message ID: how often, when first/last, which users and the latest text. */
export function groupSysLog(rows: SysLogRow[]) {
  const groups = new Map<string, { MSGID: string; CLASS: string; RATING: string; MESSAGE: string; COUNT: number; FIRST: string; LAST: string; users: Map<string, number>; clients: Set<string> }>();
  for (const r of rows) {
    const g = groups.get(r.MSGID) || { MSGID: r.MSGID, CLASS: r.CLASS, RATING: r.RATING, MESSAGE: r.MESSAGE, COUNT: 0, FIRST: r.TIME, LAST: r.TIME, users: new Map(), clients: new Set() };
    g.COUNT++;
    if (r.TIME < g.FIRST) g.FIRST = r.TIME;
    if (r.TIME > g.LAST) { g.LAST = r.TIME; g.MESSAGE = r.MESSAGE; }
    if (r.USER) g.users.set(r.USER, (g.users.get(r.USER) || 0) + 1);
    if (r.CLIENT) g.clients.add(r.CLIENT);
    groups.set(r.MSGID, g);
  }
  return [...groups.values()].sort((a, b) => b.COUNT - a.COUNT).map(g => ({
    MSGID: g.MSGID, CLASS: g.CLASS, RATING: g.RATING, COUNT: g.COUNT, FIRST: g.FIRST, LAST: g.LAST,
    USERS: [...g.users.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([u, n]) => `${u} (${n})`).join(', '),
    CLIENTS: [...g.clients].join(', '), MESSAGE: g.MESSAGE
  }));
}

export async function buildEccSystemLogReport(query: string, llm: Llm, onAgentUpdate?: (agent: string, action: string) => void, agent = 'SAP ECC Basis System Admin AI Agent'): Promise<{ text: string; toolResults: any[] }> {
  const q = query.toLowerCase();
  const wantsErrors = /\b(errors?|problems?|fail(ed|ures?)?|critical|issues?|dumps?|abort(ed)?|cancel(l?ed)?|terminat\w*|red)\b/.test(q);
  const wantsWarnings = /\bwarnings?\b/.test(q);
  const severity = wantsErrors && wantsWarnings ? 'errors and warnings' : wantsErrors ? 'errors' : wantsWarnings ? 'warnings' : 'all entries';
  const { sysLabel, period, instances, recordsRead, covered, entries } = await collectEccSystemLog(query, onAgentUpdate, agent);
  const raw = { length: recordsRead };
  const rows = entries.filter(e => severity === 'all entries' ? true
    : severity === 'errors' ? e.LEVEL === 'error' : severity === 'warnings' ? e.LEVEL === 'warning' : e.LEVEL !== 'other');
  const grouped = groupSysLog(rows);

  const note = `Live ${sysLabel} system log (SM21) read just now with RSLG_READ_SLG on ${instances.join(', ')} for ${period.label}; the log returned ${raw.length.toLocaleString('en-US')} records covering ${covered} (server time). Message texts, problem classes (TSL2T) and ratings (TSL7T) are the definitions maintained in TSL1D/TSL1T. ${severity === 'errors' ? 'Errors = problem class K (SAP Web AS problem) or T (transaction problem), or rated red.' : severity === 'warnings' ? 'Warnings = problem class W or rated yellow.' : ''}`.trim();
  const sameIds = new Set(rows.map(r => r.MSGID)).size;

  onAgentUpdate?.(agent, `Found ${rows.length} ${severity} in ${raw.length} system log records; summarising...`);
  let answer = '';
  if (rows.length) {
    try {
      answer = (await llm(
        'You are a senior SAP Basis administrator. Summarise the live SM21 system log entries provided (read from SAP ECC just now). Start with one sentence giving the number of entries, the period covered and the most frequent messages. Then, for the most important messages, give: what happened (quote the message text, count, users, first/last time exactly), what it usually means in SAP Basis terms, and the next check or fix (T-codes such as SM37, ST22, SM59, SU01, SM12, ST11). Mark the meaning and next steps as standard SAP guidance; never invent counts, users, times or causes that are not in the data. Use short headings and bullet points; do not mention JSON.',
        `Question: ${query}\n\nPeriod covered: ${covered}\nEntries matching (${severity}): ${rows.length} of ${raw.length} records\n\nMessages (one line per message ID, most frequent first):\n${JSON.stringify(grouped.slice(0, 30))}\n\nLatest entries:\n${JSON.stringify(rows.slice(0, 15))}`
      )).trim();
    } catch { /* the tables below still show the live entries */ }
  }
  const text = rows.length
    ? answer || `The ${sysLabel} system log has ${rows.length} ${severity} for ${period.label} (${sameIds} different messages; records cover ${covered}).`
    : `The ${sysLabel} system log (SM21) has no ${severity} for ${period.label}. ${raw.length ? `It returned ${raw.length.toLocaleString('en-US')} records covering ${covered}, none of them ${severity === 'all entries' ? 'readable' : `classified as ${severity}`}.` : 'The log returned no records for this period (older entries may have been overwritten; the SM21 log file is circular).'}`;

  const columns = (keys: [string, string][]) => keys.map(([key, label]) => ({ key, label }));
  return {
    text,
    toolResults: [
      {
        type: 'mm_live_report', toolName: 'eccSystemLog', agentName: agent,
        data: {
          reportTitle: `SM21 System Log \u2014 ${severity} by message (${sysLabel}, ${period.label})`,
          summaryStats: [
            { label: severity === 'all entries' ? 'Entries' : `${severity[0].toUpperCase()}${severity.slice(1)}`, value: rows.length.toLocaleString('en-US') },
            { label: 'Different messages', value: String(sameIds) },
            { label: 'Log records read', value: raw.length.toLocaleString('en-US') },
            { label: 'Period covered', value: covered }
          ],
          columns: columns([['MSGID', 'Message ID'], ['COUNT', 'Count'], ['MESSAGE', 'Message text (latest)'], ['CLASS', 'Problem class'], ['RATING', 'Rating'], ['USERS', 'Users'], ['CLIENTS', 'Clients'], ['FIRST', 'First'], ['LAST', 'Last']]),
          rows: grouped,
          note,
          answer: text
        }
      },
      ...(rows.length ? [{
        type: 'mm_live_report', toolName: 'eccSystemLog', agentName: agent,
        data: {
          reportTitle: `SM21 System Log \u2014 ${severity}, latest first`,
          summaryStats: [],
          columns: columns([['TIME', 'Date / time'], ['INSTANCE', 'Instance'], ['CLIENT', 'Client'], ['USER', 'User'], ['TCODE', 'T-code'], ['PROGRAM', 'Program'], ['MSGID', 'Message ID'], ['MESSAGE', 'Message text'], ['CLASS', 'Problem class'], ['LOCATION', 'Kernel module / line']]),
          rows: rows.slice(0, 2000),
          pageSize: 25,
          downloadable: true,
          note: rows.length > 2000 ? `${note} The newest 2,000 of ${rows.length} entries are listed.` : note
        }
      }] : [])
    ]
  };
}

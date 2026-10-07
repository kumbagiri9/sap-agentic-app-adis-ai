// Server-only Local AI Agent: indexes local or network (UNC / mounted) archive folders and retrieves
// passages for question answering. Supports PDF, Word, Excel, CSV, JSON, XML, text, SAP IDoc (flat and XML),
// ANSI X12 and UN/EDIFACT. Everything returned comes from the files themselves.
import fs from 'fs';
import path from 'path';

export type LaFolder = { id: string; path: string; label: string; enabled: boolean; recursive: boolean; extensions: string[]; maxFileSizeMB: number; allowedRoles: string[] };
export type LaConfig = { folders: LaFolder[]; autoReindexMinutes: number };
type IdocMeta = { docnum: string; mestyp: string; idoctyp: string; status: string; direction: string; sender: string; receiver: string; created: string };
type X12Meta = { set: string; name: string; control: string; sender: string; receiver: string; date: string; reference: string };
type EdifactMeta = { type: string; name: string; reference: string; sender: string; receiver: string; date: string; documentNumber: string };
export type LaDoc = {
  id: string; folderId: string; file: string; relPath: string; ext: string; kind: string; size: number; mtimeMs: number; indexedAt: string; chunks: number; error?: string;
  meta?: { idocs?: IdocMeta[]; x12?: X12Meta[]; edifact?: EdifactMeta[]; sheets?: { name: string; rows: number; columns: string[] }[]; pages?: number };
};
type Chunk = { d: string; l: string; t: string };

export const SUPPORTED_EXTENSIONS = ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.xlsm', '.csv', '.tsv', '.json', '.xml', '.txt', '.log', '.md', '.idoc', '.edi', '.x12', '.edifact', '.edf', '.dat'];
const CHUNK_CHARS = 1500;
const MAX_FILES = 20_000;
const X12_SETS: Record<string, string> = { '810': 'Invoice', '812': 'Credit/Debit Adjustment', '820': 'Payment Order / Remittance Advice', '830': 'Planning Schedule', '832': 'Price/Sales Catalog', '846': 'Inventory Inquiry/Advice', '850': 'Purchase Order', '852': 'Product Activity Data', '855': 'Purchase Order Acknowledgment', '856': 'Advance Ship Notice', '860': 'Purchase Order Change', '862': 'Shipping Schedule', '865': 'PO Change Acknowledgment', '940': 'Warehouse Shipping Order', '943': 'Warehouse Stock Transfer Shipment Advice', '944': 'Warehouse Stock Transfer Receipt Advice', '945': 'Warehouse Shipping Advice', '997': 'Functional Acknowledgment', '999': 'Implementation Acknowledgment', '204': 'Motor Carrier Load Tender', '210': 'Motor Carrier Freight Invoice', '214': 'Shipment Status Message', '990': 'Response to a Load Tender' };
const EDIFACT_TYPES: Record<string, string> = { ORDERS: 'Purchase order', ORDRSP: 'Purchase order response', ORDCHG: 'Purchase order change', INVOIC: 'Invoice', DESADV: 'Despatch advice', RECADV: 'Receiving advice', REMADV: 'Remittance advice', PAYMUL: 'Multiple payment order', PRICAT: 'Price/sales catalogue', DELFOR: 'Delivery schedule', DELJIT: 'Delivery just in time', INVRPT: 'Inventory report', SLSRPT: 'Sales data report', IFTMIN: 'Instruction message (transport)', IFTSTA: 'Transport status', CONTRL: 'Syntax and service report', APERAK: 'Application error and acknowledgement' };

const cfgFile = () => path.resolve(process.cwd(), process.env.APP_CONFIG_DIR || 'config', 'local-agent.json');
const idxFile = () => path.resolve(process.cwd(), process.env.APP_DATA_DIR || process.env.APP_CONFIG_DIR || 'config', 'local-agent-index.json');

let config: LaConfig | null = null;
let docs = new Map<string, LaDoc>();
let chunks: Chunk[] = [];
let loaded = false;

export function getLocalAgentConfig(): LaConfig {
  if (config) return config;
  config = fs.existsSync(cfgFile()) ? JSON.parse(fs.readFileSync(cfgFile(), 'utf-8')) : { folders: [], autoReindexMinutes: 60 };
  return config!;
}

export function saveLocalAgentConfig(next: LaConfig) {
  const folders = (next.folders || []).map((f, i) => {
    const p = String(f.path || '').trim();
    if (!p) throw new Error(`Folder ${i + 1}: enter a path.`);
    if (!path.isAbsolute(p) && !p.startsWith('\\\\')) throw new Error(`Folder "${p}": use an absolute path (e.g. D:\\archive or \\\\fileserver\\edi\\archive).`);
    return {
      id: String(f.id || `f${Date.now().toString(36)}${i}`).replace(/[^a-zA-Z0-9_-]/g, ''),
      path: p, label: String(f.label || path.basename(p) || p).trim(), enabled: f.enabled !== false, recursive: f.recursive !== false,
      extensions: (f.extensions || []).map(e => e.toLowerCase()).filter(e => SUPPORTED_EXTENSIONS.includes(e)),
      maxFileSizeMB: Math.min(Math.max(Number(f.maxFileSizeMB) || 25, 1), 500),
      allowedRoles: (f.allowedRoles || []).map(String).filter(Boolean)
    };
  });
  config = { folders, autoReindexMinutes: Math.min(Math.max(Number(next.autoReindexMinutes) || 0, 0), 1440) };
  fs.mkdirSync(path.dirname(cfgFile()), { recursive: true });
  fs.writeFileSync(cfgFile(), JSON.stringify(config, null, 2), 'utf-8');
  const ids = new Set(folders.map(f => f.id));
  for (const [id, d] of docs) if (!ids.has(d.folderId)) docs.delete(id);
  chunks = chunks.filter(c => docs.has(c.d));
  rebuildSearch();
  persistIndex();
  scheduleAutoReindex();
  return config;
}

// ---------- folder access ----------
export async function testFolderAccess(folderPath: string, recursive = true) {
  const started = Date.now();
  try {
    const st = await fs.promises.stat(folderPath);
    if (!st.isDirectory()) return { ok: false, message: `"${folderPath}" is not a folder.` };
    const byExt: Record<string, number> = {};
    let total = 0, supported = 0;
    for await (const file of walk(folderPath, recursive, 5000)) {
      total++;
      const ext = path.extname(file).toLowerCase();
      if (SUPPORTED_EXTENSIONS.includes(ext)) { supported++; byExt[ext] = (byExt[ext] || 0) + 1; }
    }
    return { ok: true, message: `Readable in ${Date.now() - started} ms: ${total}${total >= 5000 ? '+' : ''} file(s), ${supported} in supported formats.`, byExt };
  } catch (e: any) {
    const hint = e?.code === 'ENOENT' ? 'The folder does not exist or the network share is not reachable from this server.' : e?.code === 'EACCES' || e?.code === 'EPERM' ? 'The account running this server has no read permission on it.' : '';
    return { ok: false, message: `Cannot read "${folderPath}": ${e?.code || e?.message || e}. ${hint}`.trim() };
  }
}

async function* walk(dir: string, recursive: boolean, limit: number): AsyncGenerator<string> {
  let count = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) { if (recursive && !e.name.startsWith('.')) stack.push(full); }
      else if (e.isFile()) { yield full; if (++count >= limit) return; }
    }
  }
}

// ---------- parsing ----------
type Parsed = { kind: string; sections: { locator: string; text: string }[]; meta?: LaDoc['meta'] };

const collapse = (s: string) => s.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
const stripHtml = (s: string) => collapse(s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|h\d|li|tr)>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'"));

function detectText(text: string): 'idoc-flat' | 'x12' | 'edifact' | 'idoc-xml' | 'xml' | 'html' | 'json' | 'text' {
  const head = text.replace(/^\uFEFF/, '').trimStart().slice(0, 600);
  if (head.startsWith('EDI_DC40')) return 'idoc-flat';
  if (/^ISA.{100,}/s.test(head)) return 'x12';
  if (/^UN[AB]/.test(head)) return 'edifact';
  if (head.startsWith('<')) return /<html|<!doctype html/i.test(head) ? 'html' : /EDI_DC40/.test(text.slice(0, 5000)) ? 'idoc-xml' : 'xml';
  if (head.startsWith('{') || head.startsWith('[')) return 'json';
  return 'text';
}

function parseIdocFlat(text: string): Parsed {
  const sections: Parsed['sections'] = [];
  const idocs: IdocMeta[] = [];
  let lines: string[] = [];
  let header = '';
  const flush = () => { if (header || lines.length) sections.push(...chunkLines(lines, header)); lines = []; };
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    if (raw.startsWith('EDI_DC40')) {
      flush();
      const f = (a: number, b: number) => raw.slice(a, b).trim();
      // Standard EDI_DC40 layout; fields are only reported when the layout checks out (numeric DOCNUM/date).
      const m: IdocMeta = { docnum: f(13, 29), status: f(33, 35), direction: f(35, 36), idoctyp: f(39, 69), mestyp: f(99, 129), sender: `${f(158, 160)}/${f(162, 172)}`, receiver: `${f(273, 275)}/${f(277, 287)}`, created: `${f(378, 386)} ${f(386, 392)}`.trim() };
      if (/^\d{1,16}$/.test(m.docnum) && (!m.created || /^\d{8}/.test(m.created))) {
        idocs.push(m);
        header = `IDoc ${m.docnum} | message type ${m.mestyp} | basic type ${m.idoctyp} | direction ${m.direction === '1' ? 'outbound' : m.direction === '2' ? 'inbound' : m.direction} | status ${m.status || '-'} | sender ${m.sender} | receiver ${m.receiver} | created ${m.created}`;
      } else header = `IDoc control record: ${collapse(raw).slice(0, 400)}`;
      lines.push(header);
    } else {
      const seg = raw.slice(0, 30).trim();
      const data = raw.length > 63 ? raw.slice(63) : raw.slice(30);
      lines.push(`${seg}: ${collapse(data)}`);
    }
  }
  flush();
  return { kind: 'IDoc', sections, meta: { idocs } };
}

async function parseXml(text: string, idoc: boolean): Promise<Parsed> {
  const { XMLParser } = await import('fast-xml-parser');
  const obj = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', parseTagValue: false, trimValues: true }).parse(text);
  if (idoc) {
    const idocs: IdocMeta[] = [];
    const sections: Parsed['sections'] = [];
    const found: any[] = [];
    const find = (o: any) => { if (!o || typeof o !== 'object') return; for (const [k, v] of Object.entries(o)) { if (k === 'IDOC') (Array.isArray(v) ? v : [v]).forEach(x => found.push(x)); else find(v); } };
    find(obj);
    for (const node of found) {
      const dc = node.EDI_DC40 || {};
      const m: IdocMeta = { docnum: String(dc.DOCNUM || ''), mestyp: String(dc.MESTYP || ''), idoctyp: String(dc.IDOCTYP || ''), status: String(dc.STATUS || ''), direction: String(dc.DIRECT || ''), sender: `${dc.SNDPRT || ''}/${dc.SNDPRN || ''}`, receiver: `${dc.RCVPRT || ''}/${dc.RCVPRN || ''}`, created: `${dc.CREDAT || ''} ${dc.CRETIM || ''}`.trim() };
      idocs.push(m);
      const header = `IDoc ${m.docnum} | message type ${m.mestyp} | basic type ${m.idoctyp} | direction ${m.direction === '1' ? 'outbound' : m.direction === '2' ? 'inbound' : m.direction} | status ${m.status || '-'} | sender ${m.sender} | receiver ${m.receiver} | created ${m.created}`;
      const lines = [header];
      const segs = (o: any, name: string) => {
        if (o === null || typeof o !== 'object') return;
        const scalars = Object.entries(o).filter(([k, v]) => typeof v !== 'object' && !k.startsWith('@')).map(([k, v]) => `${k}=${v}`);
        if (name !== 'EDI_DC40' && scalars.length) lines.push(`${name}: ${scalars.join(', ')}`);
        for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object' && !k.startsWith('@')) (Array.isArray(v) ? v : [v]).forEach(x => segs(x, k));
      };
      for (const [k, v] of Object.entries(node)) if (k !== 'EDI_DC40' && !k.startsWith('@')) (Array.isArray(v) ? v : [v]).forEach(x => segs(x, k));
      sections.push(...chunkLines(lines, header));
    }
    return { kind: 'IDoc (XML)', sections, meta: { idocs } };
  }
  return { kind: 'XML', sections: chunkLines(flatten(obj)) };
}

function flatten(obj: any, prefix = '', out: string[] = [], limit = 50_000): string[] {
  if (out.length >= limit) return out;
  if (obj === null || typeof obj !== 'object') { out.push(`${prefix} = ${obj}`); return out; }
  if (Array.isArray(obj)) obj.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out, limit));
  else for (const [k, v] of Object.entries(obj)) flatten(v, prefix ? `${prefix}.${k}` : k, out, limit);
  return out;
}

function parseX12(text: string): Parsed {
  const t = text.replace(/^\uFEFF/, '').trimStart();
  const el = t[3];
  const segTerm = t[105];
  const segs = t.split(segTerm).map(s => s.replace(/[\r\n]/g, '').trim()).filter(Boolean);
  const sets: X12Meta[] = [];
  const sections: Parsed['sections'] = [];
  let isa: string[] = [], gs: string[] = [], lines: string[] = [], cur: X12Meta | null = null;
  for (const seg of segs) {
    const e = seg.split(el);
    const id = e[0];
    if (id === 'ISA') isa = e;
    else if (id === 'GS') gs = e;
    else if (id === 'ST') {
      cur = { set: e[1], name: X12_SETS[e[1]] || 'Transaction set', control: e[2], sender: (isa[6] || gs[2] || '').trim(), receiver: (isa[8] || gs[3] || '').trim(), date: gs[4] || isa[9] || '', reference: '' };
      lines = [];
    }
    if (cur) {
      if (id === 'BEG') cur.reference = `PO ${e[3]}`;
      if (id === 'BIG') cur.reference = `Invoice ${e[2]}${e[4] ? ` for PO ${e[4]}` : ''}`;
      if (id === 'BSN') cur.reference = `Shipment ${e[2]}`;
      if (id === 'BAK') cur.reference = `PO ${e[3]}`;
      lines.push(`${id}: ${e.slice(1).join(' | ')}`);
      if (id === 'SE') {
        sets.push(cur);
        const header = `X12 ${cur.set} (${cur.name}) control ${cur.control} | sender ${cur.sender} | receiver ${cur.receiver} | date ${cur.date}${cur.reference ? ` | ${cur.reference}` : ''}`;
        sections.push(...chunkLines(lines, header));
        cur = null;
      }
    }
  }
  if (!sets.length) sections.push(...chunkLines(segs.map(s => s.split(el).join(' | '))));
  return { kind: 'EDI X12', sections, meta: { x12: sets } };
}

function parseEdifact(text: string): Parsed {
  let t = text.replace(/^\uFEFF/, '').trimStart();
  let comp = ':', el = '+', rel = '?', term = "'";
  if (t.startsWith('UNA')) { comp = t[3]; el = t[4]; rel = t[6]; term = t[8]; t = t.slice(9); }
  const split = (s: string, ch: string) => { const out: string[] = []; let cur = ''; for (let i = 0; i < s.length; i++) { if (s[i] === rel && i + 1 < s.length) { cur += s[++i]; continue; } if (s[i] === ch) { out.push(cur); cur = ''; } else cur += s[i]; } out.push(cur); return out; };
  const segs = split(t, term).map(s => s.replace(/[\r\n]/g, '').trim()).filter(Boolean);
  const msgs: EdifactMeta[] = [];
  const sections: Parsed['sections'] = [];
  let unb: string[] = [], cur: EdifactMeta | null = null, lines: string[] = [];
  for (const seg of segs) {
    const e = split(seg, el);
    const id = e[0];
    if (id === 'UNB') unb = e;
    if (id === 'UNH') {
      const type = split(e[2] || '', comp)[0];
      cur = { type, name: EDIFACT_TYPES[type] || 'Message', reference: e[1], sender: split(unb[2] || '', comp)[0], receiver: split(unb[3] || '', comp)[0], date: split(unb[4] || '', comp).join(' '), documentNumber: '' };
      lines = [];
    }
    if (cur) {
      if (id === 'BGM') cur.documentNumber = split(e[2] || '', comp)[0];
      lines.push(`${id}: ${e.slice(1).map(x => split(x, comp).join(':')).join(' | ')}`);
      if (id === 'UNT') {
        msgs.push(cur);
        sections.push(...chunkLines(lines, `EDIFACT ${cur.type} (${cur.name}) ref ${cur.reference} | sender ${cur.sender} | receiver ${cur.receiver} | date ${cur.date}${cur.documentNumber ? ` | document ${cur.documentNumber}` : ''}`));
        cur = null;
      }
    }
  }
  if (!msgs.length) sections.push(...chunkLines(segs));
  return { kind: 'EDIFACT', sections, meta: { edifact: msgs } };
}

async function parseWorkbook(buf: Buffer, csv: boolean): Promise<Parsed> {
  const XLSX: any = await import('xlsx');
  const wb = (XLSX.read || XLSX.default?.read)(buf, { type: 'buffer', cellDates: true, ...(csv ? { raw: false } : {}) });
  const utils = XLSX.utils || XLSX.default?.utils;
  const sections: Parsed['sections'] = [];
  const sheets: { name: string; rows: number; columns: string[] }[] = [];
  for (const name of wb.SheetNames) {
    const rows: any[][] = utils.sheet_to_json(wb.Sheets[name], { header: 1, blankrows: false, defval: '' });
    if (!rows.length) continue;
    const cols = rows[0].map((c: any, i: number) => String(c ?? '').trim() || `Column${i + 1}`);
    const data = rows.slice(1);
    sheets.push({ name, rows: data.length, columns: cols });
    const fmt = (v: any) => v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
    // Column statistics let totals/averages be answered from the whole sheet, not only retrieved rows.
    const stats = cols.map((c: string, i: number) => {
      const vals = data.map(r => r[i]).filter(v => v !== '' && v !== null && v !== undefined);
      const nums = vals.map(v => typeof v === 'number' ? v : Number(String(v).replace(/,/g, ''))).filter(n => Number.isFinite(n));
      if (vals.length && nums.length / vals.length >= 0.8) {
        const sum = nums.reduce((a, b) => a + b, 0);
        return `${c}: numeric, ${nums.length} values, sum ${+sum.toFixed(4)}, min ${Math.min(...nums)}, max ${Math.max(...nums)}, average ${+(sum / nums.length).toFixed(4)}`;
      }
      const freq = new Map<string, number>(); vals.forEach(v => freq.set(fmt(v), (freq.get(fmt(v)) || 0) + 1));
      const top = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([v, n]) => `${v} (${n})`).join(', ');
      return `${c}: ${vals.length} values, ${freq.size} distinct; most frequent: ${top}`;
    });
    sections.push({ locator: `sheet "${name}" summary`, text: `Sheet "${name}": ${data.length} data rows, columns: ${cols.join(', ')}.\nColumn statistics:\n${stats.join('\n')}` });
    const lines = data.map((r, n) => `Row ${n + 2}: ${cols.map((c: string, i: number) => r[i] !== '' && r[i] !== undefined ? `${c}=${fmt(r[i])}` : '').filter(Boolean).join('; ')}`);
    sections.push(...chunkLines(lines, `Sheet "${name}" (columns: ${cols.join(', ')})`).map(s => ({ ...s, locator: `sheet "${name}" ${s.locator}` })));
  }
  return { kind: csv ? 'CSV' : 'Excel', sections, meta: { sheets } };
}

function chunkLines(lines: string[], header = ''): { locator: string; text: string }[] {
  const out: { locator: string; text: string }[] = [];
  let buf: string[] = [], len = 0, start = 0;
  const flush = (end: number) => { if (buf.length) out.push({ locator: `lines ${start + 1}-${end}`, text: (header && buf[0] !== header ? `${header}\n` : '') + buf.join('\n') }); buf = []; len = 0; };
  lines.forEach((l, i) => {
    if (len + l.length > CHUNK_CHARS && buf.length) { flush(i); start = i; }
    buf.push(l.length > CHUNK_CHARS * 2 ? l.slice(0, CHUNK_CHARS * 2) : l); len += l.length + 1;
  });
  flush(lines.length);
  return out;
}

const chunkText = (text: string, locator = '') => chunkLines(collapse(text).split('\n')).map(c => ({ ...c, locator: locator ? `${locator}, ${c.locator}` : c.locator }));

async function parseFile(file: string, ext: string): Promise<Parsed> {
  const buf = await fs.promises.readFile(file);
  if (ext === '.pdf') {
    const { extractText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    const pages = (text as string[]).flatMap((t, i) => chunkText(t, `page ${i + 1}`));
    if (!pages.some(p => p.text.trim())) throw new Error('PDF has no extractable text (scanned image without OCR).');
    return { kind: 'PDF', sections: pages, meta: { pages: totalPages } };
  }
  if (ext === '.docx') {
    const mammoth: any = await import('mammoth');
    const r = await (mammoth.extractRawText || mammoth.default.extractRawText)({ buffer: buf });
    return { kind: 'Word', sections: chunkText(r.value) };
  }
  if (ext === '.doc' && buf.subarray(0, 4).toString('hex') === 'd0cf11e0') {
    const mod: any = await import('word-extractor');
    const Extractor = mod.default || mod;
    const d = await new Extractor().extract(buf);
    return { kind: 'Word', sections: chunkText(d.getBody()) };
  }
  if (['.xlsx', '.xls', '.xlsm'].includes(ext)) return parseWorkbook(buf, false);
  if (ext === '.csv' || ext === '.tsv') return parseWorkbook(buf, true);
  const text = buf.toString('utf-8');
  switch (detectText(text)) {
    case 'idoc-flat': return parseIdocFlat(text);
    case 'x12': return parseX12(text);
    case 'edifact': return parseEdifact(text);
    case 'idoc-xml': return parseXml(text, true);
    case 'xml': return parseXml(text, false);
    case 'html': return { kind: ext === '.doc' ? 'Word (HTML)' : 'HTML', sections: chunkText(stripHtml(text)) };
    case 'json': {
      try { return { kind: 'JSON', sections: chunkLines(flatten(JSON.parse(text.replace(/^\uFEFF/, '')))) }; }
      catch { return { kind: 'JSON (invalid)', sections: chunkText(text) }; }
    }
    default: return { kind: 'Text', sections: chunkText(text) };
  }
}

// ---------- index ----------
export type IndexStatus = { running: boolean; startedAt?: string; finishedAt?: string; scanned: number; parsed: number; unchanged: number; skipped: number; failed: number; removed: number; current?: string; message?: string };
let status: IndexStatus = { running: false, scanned: 0, parsed: 0, unchanged: 0, skipped: 0, failed: 0, removed: 0 };
export const getIndexStatus = () => status;

function loadIndex() {
  if (loaded) return;
  loaded = true;
  try {
    if (fs.existsSync(idxFile())) {
      const raw = JSON.parse(fs.readFileSync(idxFile(), 'utf-8'));
      docs = new Map((raw.docs || []).map((d: LaDoc) => [d.id, d]));
      chunks = raw.chunks || [];
    }
  } catch (e: any) { console.warn(`[LOCAL AGENT] index could not be read, starting empty: ${e?.message || e}`); }
  rebuildSearch();
}

function persistIndex() {
  fs.mkdirSync(path.dirname(idxFile()), { recursive: true });
  fs.writeFileSync(idxFile(), JSON.stringify({ version: 1, savedAt: new Date().toISOString(), docs: [...docs.values()], chunks }), 'utf-8');
}

export async function reindex(full = false): Promise<IndexStatus> {
  loadIndex();
  if (status.running) return status;
  status = { running: true, startedAt: new Date().toISOString(), scanned: 0, parsed: 0, unchanged: 0, skipped: 0, failed: 0, removed: 0 };
  try {
    const cfg = getLocalAgentConfig();
    const seen = new Set<string>();
    const newChunks = new Map<string, Chunk[]>();
    for (const folder of cfg.folders.filter(f => f.enabled)) {
      const access = await testFolderAccess(folder.path, false);
      if (!access.ok) {
        status.message = access.message;
        // Keep what was indexed earlier while the share is temporarily unreachable.
        for (const d of docs.values()) if (d.folderId === folder.id) seen.add(d.id);
        continue;
      }
      const exts = folder.extensions.length ? folder.extensions : SUPPORTED_EXTENSIONS;
      for await (const file of walk(folder.path, folder.recursive, MAX_FILES)) {
        const ext = path.extname(file).toLowerCase();
        if (!exts.includes(ext)) continue;
        status.scanned++;
        const id = `${folder.id}:${path.relative(folder.path, file)}`;
        seen.add(id);
        let st: fs.Stats;
        try { st = await fs.promises.stat(file); } catch { continue; }
        const prev = docs.get(id);
        if (!full && prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) { status.unchanged++; continue; }
        const base: LaDoc = { id, folderId: folder.id, file: path.basename(file), relPath: path.relative(folder.path, file), ext, kind: '', size: st.size, mtimeMs: st.mtimeMs, indexedAt: new Date().toISOString(), chunks: 0 };
        if (st.size > folder.maxFileSizeMB * 1024 * 1024) { docs.set(id, { ...base, kind: 'Skipped', error: `Larger than ${folder.maxFileSizeMB} MB.` }); newChunks.set(id, []); status.skipped++; continue; }
        status.current = file;
        try {
          const parsed = await parseFile(file, ext);
          const cs = parsed.sections.filter(s => s.text.trim()).map(s => ({ d: id, l: s.locator, t: s.text }));
          docs.set(id, { ...base, kind: parsed.kind, chunks: cs.length, meta: parsed.meta });
          newChunks.set(id, cs);
          status.parsed++;
        } catch (e: any) {
          docs.set(id, { ...base, kind: 'Failed', error: String(e?.message || e).slice(0, 300) });
          newChunks.set(id, []);
          status.failed++;
        }
        await new Promise(r => setImmediate(r));
      }
    }
    for (const id of [...docs.keys()]) if (!seen.has(id)) { docs.delete(id); status.removed++; }
    chunks = [...chunks.filter(c => docs.has(c.d) && !newChunks.has(c.d)), ...[...newChunks.values()].flat()];
    rebuildSearch();
    persistIndex();
    status.message = status.message || `Indexed ${docs.size} document(s), ${chunks.length} passage(s).`;
  } catch (e: any) {
    status.message = `Indexing stopped: ${e?.message || e}`;
  } finally {
    status.running = false;
    status.current = undefined;
    status.finishedAt = new Date().toISOString();
  }
  return status;
}

let timer: NodeJS.Timeout | null = null;
export function scheduleAutoReindex() {
  if (timer) clearInterval(timer);
  const mins = getLocalAgentConfig().autoReindexMinutes;
  if (mins > 0) timer = setInterval(() => { reindex(false).catch(() => {}); }, mins * 60_000);
}

export function startLocalAgent() {
  loadIndex();
  scheduleAutoReindex();
  if (getLocalAgentConfig().folders.some(f => f.enabled)) reindex(false).catch(() => {});
}

// ---------- search (BM25) ----------
const STOP = new Set('a an and are as at be by for from has have how i in is it its me my of on or our show tell that the this to was were what when where which who why will with you your please give list find all any about into do does did can could would should there their them these those than then also local agent files file folder folders archive document documents'.split(' '));
const tokenize = (s: string): string[] => (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [] as string[]).filter((t: string) => t.length > 1 && !STOP.has(t));
let tf: Map<string, number>[] = [];
let lens: number[] = [];
let df = new Map<string, number>();
let avgLen = 1;

function rebuildSearch() {
  tf = []; lens = []; df = new Map();
  for (const c of chunks) {
    const d = docs.get(c.d);
    const toks = tokenize(`${d?.file || ''} ${c.t}`);
    const m = new Map<string, number>();
    toks.forEach(t => m.set(t, (m.get(t) || 0) + 1));
    tf.push(m); lens.push(toks.length);
    for (const t of m.keys()) df.set(t, (df.get(t) || 0) + 1);
  }
  avgLen = lens.reduce((a, b) => a + b, 0) / Math.max(lens.length, 1) || 1;
}

const folderVisible = (folderId: string, role?: string) => {
  const f = getLocalAgentConfig().folders.find(x => x.id === folderId);
  return !!f && f.enabled && (!role || !f.allowedRoles.length || f.allowedRoles.some(r => r.toLowerCase() === role.toLowerCase()));
};

export type SearchHit = { n: number; file: string; relPath: string; folder: string; kind: string; locator: string; text: string; score: number };

export function search(query: string, role?: string, limit = 10): SearchHit[] {
  loadIndex();
  const q = [...new Set(tokenize(query))];
  if (!q.length || !chunks.length) return [];
  const N = chunks.length;
  const ql = query.toLowerCase();
  const scored: { i: number; s: number }[] = [];
  chunks.forEach((c, i) => {
    const d = docs.get(c.d);
    if (!d || !folderVisible(d.folderId, role)) return;
    let s = 0;
    for (const t of q) {
      const f = tf[i].get(t);
      if (!f) continue;
      const idf = Math.log(1 + (N - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5));
      s += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * lens[i] / avgLen));
      if (/\d/.test(t) && t.length >= 4) s += 2;
    }
    if (s > 0 && ql.includes(d.file.toLowerCase())) s += 5;
    if (s > 0) scored.push({ i, s });
  });
  const folders = getLocalAgentConfig().folders;
  return scored.sort((a, b) => b.s - a.s).slice(0, limit).map((h, n) => {
    const c = chunks[h.i]; const d = docs.get(c.d)!;
    return { n: n + 1, file: d.file, relPath: d.relPath, folder: folders.find(f => f.id === d.folderId)?.label || d.folderId, kind: d.kind, locator: c.l, text: c.t, score: +h.s.toFixed(2) };
  });
}

/** Compact structured catalogue of EDI/IDoc documents so counting questions use every file, not only retrieved passages. */
export function documentCatalog(role?: string, kinds: ('idoc' | 'x12' | 'edifact')[] = ['idoc', 'x12', 'edifact'], max = 400): string {
  loadIndex();
  const rows: string[] = [];
  for (const d of docs.values()) {
    if (!folderVisible(d.folderId, role) || !d.meta) continue;
    if (kinds.includes('idoc')) d.meta.idocs?.forEach(m => rows.push(`IDoc ${m.docnum} | ${m.mestyp} | ${m.idoctyp} | status ${m.status || '-'} | dir ${m.direction} | from ${m.sender} to ${m.receiver} | ${m.created} | file ${d.file}`));
    if (kinds.includes('x12')) d.meta.x12?.forEach(m => rows.push(`X12 ${m.set} ${m.name} | control ${m.control} | from ${m.sender} to ${m.receiver} | ${m.date} | ${m.reference} | file ${d.file}`));
    if (kinds.includes('edifact')) d.meta.edifact?.forEach(m => rows.push(`EDIFACT ${m.type} ${m.name} | ref ${m.reference} | doc ${m.documentNumber} | from ${m.sender} to ${m.receiver} | ${m.date} | file ${d.file}`));
    if (rows.length >= max) break;
  }
  return rows.slice(0, max).join('\n');
}

export function inventory(role?: string) {
  loadIndex();
  const visible = [...docs.values()].filter(d => folderVisible(d.folderId, role));
  const byKind: Record<string, number> = {};
  visible.forEach(d => { byKind[d.kind] = (byKind[d.kind] || 0) + 1; });
  return { documents: visible.length, passages: chunks.filter(c => visible.some(d => d.id === c.d)).length, byKind, files: visible.map(d => d.file) };
}

export function listDocuments(filter: { folderId?: string; q?: string } = {}, limit = 300) {
  loadIndex();
  const q = (filter.q || '').toLowerCase();
  return [...docs.values()].filter(d => (!filter.folderId || d.folderId === filter.folderId) && (!q || d.relPath.toLowerCase().includes(q) || d.kind.toLowerCase().includes(q)))
    .sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit)
    .map(d => ({ id: d.id, folderId: d.folderId, file: d.file, relPath: d.relPath, kind: d.kind, size: d.size, modified: new Date(d.mtimeMs).toISOString(), chunks: d.chunks, error: d.error, summary: d.meta?.idocs?.length ? `${d.meta.idocs.length} IDoc(s)` : d.meta?.x12?.length ? `${d.meta.x12.length} X12 set(s)` : d.meta?.edifact?.length ? `${d.meta.edifact.length} EDIFACT message(s)` : d.meta?.sheets?.length ? d.meta.sheets.map(s => `${s.name}: ${s.rows} rows`).join(', ') : d.meta?.pages ? `${d.meta.pages} page(s)` : '' }));
}

export function folderStats() {
  loadIndex();
  return getLocalAgentConfig().folders.map(f => {
    const ds = [...docs.values()].filter(d => d.folderId === f.id);
    return { id: f.id, documents: ds.length, failed: ds.filter(d => d.kind === 'Failed').length, skipped: ds.filter(d => d.kind === 'Skipped').length, passages: ds.reduce((a, d) => a + d.chunks, 0) };
  });
}

/** True when the question names an indexed file. */
export function mentionsIndexedFile(query: string): boolean {
  loadIndex();
  const q = query.toLowerCase();
  for (const d of docs.values()) if (d.file.length > 4 && q.includes(d.file.toLowerCase())) return true;
  return false;
}

export const hasIndexedDocuments = () => { loadIndex(); return docs.size > 0; };

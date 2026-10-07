// Sends the same live questions to the v6.0 app (3000), the new app (3001, default system) and the new
// app routed through the destination gateway (x-sap-system: S8HGW), and compares the answers.
const questions = process.argv.slice(2).length ? process.argv.slice(2) : [
  'Show me open sales orders',
  'HANA DB Intelligence: pull Idocs which are in 51 status',
  'Show inspection lots for plant 1010'
];
async function ask(port, q, system) {
  const res = await fetch(`http://localhost:${port}/api/gemini/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(system ? { 'x-sap-system': system } : {}) },
    body: JSON.stringify({ query: q, userRole: 'Business User', history: [], backendTarget: 'BOTH' })
  });
  const raw = await res.text();
  const lines = raw.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const final = lines.reverse().find(l => l.type === 'final' || l.text || l.toolResults) || {};
  const data = final.data || final;
  const tr = data.toolResults || [];
  return { status: res.status, types: tr.map(t => t.type).join(','), rows: tr.map(t => (t.data?.rows || t.data?.records || t.data || []).length ?? '').join(','), text: String(data.text || '').slice(0, 140).replace(/\s+/g, ' ') };
}
for (const q of questions) {
  console.log(`\nQ: ${q}`);
  for (const [label, port, sys] of [['3000 v6.0', 3000], ['3001 S8H', 3001], ['3001 S8HGW', 3001, 'S8HGW']]) {
    const r = await ask(port, q, sys);
    console.log(`  ${label.padEnd(11)} HTTP ${r.status} types=[${r.types}] rows=[${r.rows}] ${r.text}`);
  }
}

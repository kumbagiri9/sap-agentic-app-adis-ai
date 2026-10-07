// Asks HANA DB Intelligence questions on two systems and prints the executed SQL, so CDS-first and
// guardrail behaviour can be compared with the default (raw-table) behaviour.
const [systemA, systemB, ...qs] = process.argv.slice(2);
async function ask(system, q) {
  const res = await fetch(`http://localhost:${process.env.APP_PORT || 3001}/api/gemini/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-sap-system': system },
    body: JSON.stringify({ query: q, userRole: 'Business User', history: [], backendTarget: 'BOTH' })
  });
  const lines = (await res.text()).split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const final = lines.reverse().find(l => l.type === 'final' || l.text || l.toolResults) || {};
  const data = final.data || final;
  const tr = (data.toolResults || [])[0] || {};
  return { type: tr.type, sql: tr.data?.sql || tr.data?.plannedSql || '', rows: tr.data?.rows?.length ?? '', text: String(data.text || '').replace(/\s+/g, ' ').slice(0, 220) };
}
for (const q of qs) {
  console.log(`\nQ: ${q}`);
  for (const s of [systemA, systemB]) {
    const r = await ask(s, q);
    console.log(`  [${s}] ${r.type} rows=${r.rows}\n    SQL: ${String(r.sql).replace(/\s+/g, ' ').slice(0, 260)}\n    ${r.text}`);
  }
}

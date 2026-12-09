// Live API check: posts a process fit-to-standard request to the running server and summarizes the streamed result.
const q = process.argv[2] || 'Reverse-engineer our ECC Procure-to-Pay process and evaluate its fit-to-standard coverage in S/4HANA Public Cloud. ECC source: ECC. S/4 target: S8H. Effort rates: redevelopment 40h, extension 16h, configuration 4h, rate 100 USD.';
const t0 = Date.now();
const res = await fetch('http://localhost:3001/api/gemini/query', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: q, userRole: 'Functional Consultant', history: [], backendTarget: 'BOTH' }) });
const lines = (await res.text()).split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const agents = [...new Set(lines.filter(l => l.type === 'agent_update').map(l => l.name))];
const result = lines.find(l => l.type === 'result');
console.log(`HTTP ${res.status} in ${Math.round((Date.now() - t0) / 1000)} s; agents: ${agents.join(' | ')}`);
console.log(result?.text);
const d = result?.toolResults?.find((t: any) => t.type === 'process_fit_to_standard')?.data;
if (!d) { console.log('types:', result?.toolResults?.map((t: any) => t.type)); process.exit(1); }
for (const s of d.steps) console.log(`${s.name.padEnd(38)} used=${s.used} cov=${s.coverage} cat=${s.category} custom=${s.customUnits} | ${s.recommendation}${s.aiRecommendation ? ` | AI: ${s.aiRecommendation.slice(0, 90)}` : ''}`);
console.log('effort', d.effort);
console.log('verification', d.verification.map((v: any) => `${v.status}: ${v.check} -> ${v.result}`));
console.log('doc:', result.toolResults.find((t: any) => t.type === 'download_doc')?.data?.filename, 'payload KB', Math.round(JSON.stringify(result).length / 1024));

import fs from 'fs';
for (const line of fs.readFileSync('.env', 'utf-8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const { executeReadOnlySelect } = await import('../services/hanaDbIntelligenceService.ts');
const show = async (label: string, sql: string, n = 5) => {
  const r: any = await executeReadOnlySelect(sql, n);
  console.log(`\n== ${label}\n${sql}`);
  if ('error' in r) console.log('ERROR:', r.error);
  else { console.log(`rows=${r.rowCount} total=${r.totalRows} cols=${Object.keys(r.rows[0] || {}).length}`); console.log(JSON.stringify(r.rows.slice(0, n)).slice(0, 600)); }
};
await show('Release state ARS_W_API_STATE', "SELECT * FROM ARS_W_API_STATE WHERE OBJECT_ID = 'I_SALESDOCUMENT'", 5);
await show('Field metadata DD03ND', "SELECT STRUCOBJN, FIELDNAME, ROLLNAME FROM DD03ND WHERE STRUCOBJN = 'I_SALESDOCUMENT' AND AS4LOCAL = 'A'", 5);
await show('Column list via 1-row SELECT *', 'SELECT * FROM I_SALESDOCUMENT', 1);

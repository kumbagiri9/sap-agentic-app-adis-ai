// Live probe: can CDS view entities be discovered and queried through the ADT SQL path?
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
  else { console.log(`rows=${r.rowCount} total=${r.totalRows}`); console.log(JSON.stringify(r.rows.slice(0, n)).slice(0, 700)); }
};
await show('DDLDEPENDENCY entity lookup', "SELECT DDLNAME, OBJECTNAME, OBJECTTYPE FROM DDLDEPENDENCY WHERE STATE = 'A' AND OBJECTNAME IN ( 'I_SALESDOCUMENT', 'I_BILLINGDOCUMENT', 'I_JOURNALENTRYITEM', 'I_PRODUCT', 'I_CUSTOMER' )", 20);
await show('DDL source texts', "SELECT DDLNAME, DDTEXT FROM DDDDLSRCT WHERE DDLANGUAGE = 'E' AND DDLNAME IN ( 'I_SALESDOCUMENT', 'I_BILLINGDOCUMENT', 'I_JOURNALENTRYITEM' )", 10);
await show('Query CDS entity I_SALESDOCUMENT', 'SELECT SALESDOCUMENT, SALESDOCUMENTTYPE, SOLDTOPARTY, TOTALNETAMOUNT, TRANSACTIONCURRENCY FROM I_SALESDOCUMENT', 3);
await show('Aggregate on CDS entity', 'SELECT SALESDOCUMENTTYPE, COUNT( * ) AS CNT FROM I_SALESDOCUMENT GROUP BY SALESDOCUMENTTYPE', 5);
await show('Released-API state (ARS_APIS_RELEASED)', "SELECT * FROM ARS_APIS_RELEASED WHERE OBJECT_NAME = 'I_SALESDOCUMENT'", 5);

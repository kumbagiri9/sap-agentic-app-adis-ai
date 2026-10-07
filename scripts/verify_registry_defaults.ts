// Verifies the registry resolves the default system to exactly the values that were hardcoded before.
import fs from 'fs';
for (const line of fs.readFileSync('.env', 'utf-8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const s = await import('../services/platform/sapSystems.ts');
const expect = (name: string, got: unknown, want: unknown) => console.log(`${got === want ? 'OK  ' : 'FAIL'} ${name}: ${String(got)}${got === want ? '' : `  (expected ${String(want)})`}`);
console.log('systems:', s.listSapSystems().map(x => `${x.id}/${x.type}/${x.connectivity}`).join(', '), 'default:', s.defaultSapSystemId());
expect('origin', s.sapOrigin(), 'https://mmc-s4sap11.mmc.1stbasis.com:44300');
expect('hostLabel', s.sapHostLabel(), 'mmc-s4sap11.mmc.1stbasis.com:44300');
expect('client', s.sapClient(), '100');
expect('user', s.sapUser(), process.env.SAP_S8H_USER);
expect('password', s.sapPassword() === process.env.SAP_S8H_PWD, true);
expect('fiori', s.activeSapSystem().fiori, process.env.SAP_S8H_FIORI);
expect('webgui', s.activeSapSystem().webgui, process.env.SAP_S8H_WEBGUI);
expect('linkOrigin', s.sapLinkOrigin(), 'https://mmc-s4sap11.mmc.1stbasis.com:44300');

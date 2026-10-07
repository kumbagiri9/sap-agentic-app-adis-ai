// Server-only REST endpoints for connected SAP systems (list, connection test).
import type { Express } from 'express';
import { listSapSystems, getSapSystem, defaultSapSystemId, toPublicSapSystem, sapOrigin, sapBasicAuth, type SapSystem } from './sapSystems';

export async function testSapConnection(system: SapSystem): Promise<{ success: boolean; status: number; latencyMs: number; message: string }> {
  const start = Date.now();
  const probe = system.type === 'ECC'
    ? `${sapOrigin(system)}/sap/public/ping${system.client ? `?sap-client=${system.client}` : ''}`
    : `${sapOrigin(system)}/sap/opu/odata/IWFND/CATALOGSERVICE;v=2/ServiceCollection?$top=1&$format=json${system.client ? `&sap-client=${system.client}` : ''}`;
  try {
    const res = await fetch(probe, { headers: { Authorization: sapBasicAuth(system), Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
    const latencyMs = Date.now() - start;
    const reason = res.status === 401 ? 'credentials rejected (HTTP 401)' : res.status === 403 ? 'user not authorized for the Gateway catalog (HTTP 403)' : `HTTP ${res.status}`;
    return { success: res.ok, status: res.status, latencyMs, message: res.ok ? `Connected to ${system.id} in ${latencyMs} ms.` : `${system.id} answered but the connection is not usable: ${reason}.` };
  } catch (err: any) {
    return { success: false, status: 0, latencyMs: Date.now() - start, message: `${system.id} could not be reached: ${err?.cause?.code || err?.message || String(err)}.` };
  }
}

export function registerSystemRoutes(app: Express) {
  app.get('/api/systems', (_req, res) => {
    res.json({ defaultSystem: defaultSapSystemId(), systems: listSapSystems().map(toPublicSapSystem) });
  });

  app.get('/api/systems/:id/test', async (req, res) => {
    const system = getSapSystem(req.params.id);
    if (!system) return res.status(404).json({ success: false, message: `Unknown SAP system "${req.params.id}".` });
    res.json({ systemId: system.id, ...(await testSapConnection(system)) });
  });
}

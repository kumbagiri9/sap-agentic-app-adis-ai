// Server-only: binds each HTTP request to one connected SAP system (header "x-sap-system" or
// ?sapSystem=) using AsyncLocalStorage, so every live call made while serving it targets that system.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request, Response, NextFunction } from 'express';
import { getSapSystem } from './sapSystems';

const als = new AsyncLocalStorage<{ systemId: string }>();
(globalThis as any).__sapActiveSystemId = () => als.getStore()?.systemId;

export function runWithSapSystem<T>(systemId: string, fn: () => T): T {
  return als.run({ systemId: systemId.toUpperCase() }, fn);
}

export function sapSystemMiddleware(req: Request, res: Response, next: NextFunction) {
  const raw = String(req.headers['x-sap-system'] || (req.query as any)?.sapSystem || '').trim();
  if (!raw) return next();
  if (!getSapSystem(raw)) return res.status(400).json({ error: `Unknown SAP system "${raw}". Configure it first (GET /api/systems lists the connected systems).` });
  als.run({ systemId: raw.toUpperCase() }, () => next());
}

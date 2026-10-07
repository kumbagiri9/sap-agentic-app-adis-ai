// Browser-side: remembers which connected SAP system the user works with, tags every same-origin
// /api/ request with "x-sap-system", and loads the public system list (no credentials) from the server.
import { setSapRegistry, type PublicSapSystem, type SapSystem } from './sapSystems';

const KEY = 'sap_selected_system';
let systems: PublicSapSystem[] = [];
let defaultId = '';

export function getSelectedSapSystemId(): string {
  try { return localStorage.getItem(KEY) || defaultId; } catch { return defaultId; }
}

export function setSelectedSapSystemId(id: string): void {
  try { localStorage.setItem(KEY, id); } catch { /* storage unavailable */ }
  window.dispatchEvent(new CustomEvent('sap-system-changed', { detail: id }));
}

export function getKnownSapSystems(): PublicSapSystem[] { return systems; }

export function installSapSystemFetch(): void {
  const w = window as any;
  if (w.__sapFetchInstalled) return;
  w.__sapFetchInstalled = true;
  const original = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const sameOriginApi = url.startsWith('/api/') || url.startsWith(`${window.location.origin}/api/`);
    const id = getSelectedSapSystemId();
    if (!sameOriginApi || !id) return original(input, init);
    const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
    if (!headers.has('x-sap-system')) headers.set('x-sap-system', id);
    return original(input, { ...init, headers });
  };
}

export async function loadSapSystems(): Promise<PublicSapSystem[]> {
  const res = await fetch('/api/systems', { headers: { 'x-sap-system': '' } });
  const data = await res.json();
  systems = data.systems || [];
  defaultId = data.defaultSystem || '';
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && !systems.some(s => s.id === saved)) localStorage.removeItem(KEY);
  } catch { /* storage unavailable */ }
  // Link builders in shared code read the registry; the browser only gets link origins, never credentials.
  setSapRegistry(systems.map(s => ({
    id: s.id, type: s.type, description: s.description, client: s.client, connectivity: s.connectivity, auth: s.auth,
    url: s.fiori ? new URL(s.fiori).origin : s.webgui ? new URL(s.webgui).origin : '',
    fiori: s.fiori, webgui: s.webgui, hanaAccess: s.hanaAccess, cdsFirst: s.cdsFirst, hanaGuardrails: s.hanaGuardrails, writeEnabled: s.writeEnabled, language: 'EN'
  } as SapSystem)), defaultId);
  (globalThis as any).__sapActiveSystemId = () => getSelectedSapSystemId();
  return systems;
}

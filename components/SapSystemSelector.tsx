import React, { useEffect, useState } from 'react';
import type { PublicSapSystem } from '../services/platform/sapSystems';
import { getKnownSapSystems, getSelectedSapSystemId, setSelectedSapSystemId } from '../services/platform/sapSystemClient';

// Shown only when more than one S/4HANA system is connected, so single-system installs look unchanged.
export const SapSystemSelector: React.FC = () => {
  const [systems, setSystems] = useState<PublicSapSystem[]>(() => getKnownSapSystems().filter(s => s.type !== 'ECC'));
  const [selected, setSelected] = useState<string>(() => getSelectedSapSystemId());

  useEffect(() => {
    const refresh = () => { setSystems(getKnownSapSystems().filter(s => s.type !== 'ECC')); setSelected(getSelectedSapSystemId()); };
    window.addEventListener('sap-systems-loaded', refresh);
    window.addEventListener('sap-system-changed', refresh);
    return () => { window.removeEventListener('sap-systems-loaded', refresh); window.removeEventListener('sap-system-changed', refresh); };
  }, []);

  if (systems.length < 2) return null;
  return (
    <label className="bg-slate-100 p-0.5 md:p-1 rounded-xl flex items-center border border-slate-200 shadow-inner" id="sap-system-selector" title="Connected S/4HANA system used for live answers">
      <span className="text-[8px] md:text-[9px] font-black text-slate-400 uppercase tracking-widest px-2 hidden sm:inline-block">System:</span>
      <select
        value={selected}
        onChange={e => setSelectedSapSystemId(e.target.value)}
        className="bg-white rounded-lg text-[9px] md:text-[10px] font-black uppercase tracking-tight text-slate-700 px-2 py-1 border border-slate-200 cursor-pointer"
      >
        {systems.map(s => (
          <option key={s.id} value={s.id}>{s.id}{s.client ? ` · ${s.client}` : ''}{s.connectivity === 'btp-destination' ? ' · BTP' : ''}</option>
        ))}
      </select>
    </label>
  );
};

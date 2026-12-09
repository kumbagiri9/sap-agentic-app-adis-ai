import React, { useState } from 'react';
import { getKnownSapSystems } from '../services/platform/sapSystemClient';

// Each choice expands to the configuration-object phrases the Master Configuration Orchestration Agent understands.
const MODULES: { id: string; label: string; phrase: string }[] = [
  { id: 'IDOC', label: 'IDoc/ALE (WE20, WE21, BD54, BD64)', phrase: 'WE20 partner profiles, WE21 idoc ports, logical systems, distribution model' },
  { id: 'INT', label: 'Integration (SM59 RFC destinations)', phrase: 'RFC destinations' },
  { id: 'SD', label: 'SD (document types, item/schedule line categories, pricing, copy control)', phrase: 'sales document types, item categories, schedule line categories, pricing procedures, copy controls' },
  { id: 'MM', label: 'MM (purchasing doc types, purchasing orgs, release strategies, account determination)', phrase: 'purchasing document types, purchasing organizations, release strategies, account determination' },
  { id: 'FI', label: 'FI (company codes, fiscal year variants, document types, payment terms)', phrase: 'company codes, fiscal year variants, FI document types, payment terms' },
  { id: 'CO', label: 'CO (controlling areas)', phrase: 'controlling areas' },
  { id: 'PP', label: 'PP (production order types, MRP types)', phrase: 'production order types, MRP types' },
  { id: 'WM', label: 'WM/EWM (warehouse numbers, storage types)', phrase: 'warehouse numbers, storage types' },
  { id: 'TM', label: 'TM (shipment / freight order types)', phrase: 'shipment types' },
  { id: 'QM', label: 'QM (inspection & notification types)', phrase: 'inspection types, notification types' },
  { id: 'PM', label: 'PM/EAM (maintenance order types, planning plants)', phrase: 'maintenance order types, planning plants' },
  { id: 'SEC', label: 'Security (custom roles)', phrase: 'security configurations' }
];

export const ConfigMigrationLauncher: React.FC<{ onClose: () => void; onRun: (query: string) => void }> = ({ onClose, onRun }) => {
  const systems = getKnownSapSystems();
  const eccs = systems.filter(s => s.type === 'ECC');
  const s4s = systems.filter(s => s.type !== 'ECC');
  const [ecc, setEcc] = useState(eccs[0]?.id || '');
  const [s4, setS4] = useState(s4s[0]?.id || '');
  const [dep, setDep] = useState('Private Cloud');
  const [mode, setMode] = useState<'compare' | 'missing' | 'configure'>('compare');
  const [mods, setMods] = useState<Set<string>>(new Set(['IDOC']));
  const [partner, setPartner] = useState('');
  const [bukrs, setBukrs] = useState('');
  const [free, setFree] = useState('');
  const field = 'w-full border border-slate-200 rounded-lg px-2 py-1.5 text-sm';
  const label = 'text-[10px] font-black uppercase tracking-widest text-slate-500';

  const run = () => {
    if (free.trim()) { onRun(`${free.trim()}${ecc ? ` ECC source: ${ecc}.` : ''}${s4 ? ` S/4 target: ${s4}.` : ''}`); return; }
    const picked = MODULES.filter(m => mods.has(m.id));
    const phrase = picked.map(m => m.phrase).join(', ') + (partner && mods.has('IDOC') ? ` for partner ${partner.toUpperCase()}` : '') + (bukrs && mods.has('FI') ? ` (company code ${bukrs.toUpperCase()})` : '');
    const lead = mode === 'compare' ? `Compare ECC and S/4HANA configuration of ${phrase}` : mode === 'missing' ? `Configure only missing settings for ${phrase} from ECC` : `Configure ${phrase} as per ECC`;
    onRun(`${lead} in S/4HANA ${dep}. ECC source: ${ecc}. S/4 target: ${s4}.`);
  };

  return (
    <div className="fixed inset-0 z-[200] bg-slate-900/50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl overflow-hidden" onClick={e => e.stopPropagation()}>
        <div className="bg-gradient-to-r from-[#0c2340] to-emerald-900 text-white p-4 flex justify-between items-start">
          <div>
            <div className="text-[10px] font-black uppercase tracking-widest text-emerald-300">SAP Configuration Intelligence &amp; Execution</div>
            <div className="text-base font-black">ECC → S/4HANA configuration migration</div>
            <div className="text-[11px] text-emerald-100">Builds a plan from live discovery. Nothing is written until you approve items on the plan.</div>
          </div>
          <button onClick={onClose} className="text-emerald-200 hover:text-white"><i className="fas fa-xmark"></i></button>
        </div>
        <div className="p-4 space-y-3 max-h-[70vh] overflow-y-auto">
          <div className="grid grid-cols-2 gap-3">
            <div><div className={label}>ECC source (read-only)</div><select className={field} value={ecc} onChange={e => setEcc(e.target.value)}>{eccs.length ? eccs.map(s => <option key={s.id} value={s.id}>{s.id}{s.client ? ` (client ${s.client})` : ''}</option>) : <option value="">No ECC system connected</option>}</select></div>
            <div><div className={label}>S/4HANA target</div><select className={field} value={s4} onChange={e => setS4(e.target.value)}>{s4s.length ? s4s.map(s => <option key={s.id} value={s.id}>{s.id}{s.client ? ` (client ${s.client})` : ''}</option>) : <option value="">No S/4HANA system connected</option>}</select></div>
          </div>
          <div>
            <div className={label}>Deployment model</div>
            <div className="flex gap-2 mt-1">{['On-Premise', 'Private Cloud', 'Public Cloud'].map(d => <button key={d} onClick={() => setDep(d)} className={`flex-1 px-2 py-1.5 rounded-lg text-[11px] font-bold border ${dep === d ? 'bg-[#0c2340] text-white border-[#0c2340]' : 'border-slate-200 text-slate-600'}`}>{d}</button>)}</div>
          </div>
          <div>
            <div className={label}>Request type</div>
            <div className="flex gap-2 mt-1">{([['compare', 'Compare only (read-only gap analysis)'], ['missing', 'Configure only missing settings'], ['configure', 'Configure as per ECC']] as const).map(([k, l]) => <button key={k} onClick={() => setMode(k)} className={`flex-1 px-2 py-1.5 rounded-lg text-[11px] font-bold border ${mode === k ? 'bg-emerald-700 text-white border-emerald-700' : 'border-slate-200 text-slate-600'}`}>{l}</button>)}</div>
          </div>
          <div>
            <div className={label}>Functional modules / configuration categories</div>
            <div className="grid grid-cols-2 gap-1 mt-1">
              {MODULES.map(m => (
                <label key={m.id} className="flex items-start gap-2 text-[11px] text-slate-700">
                  <input type="checkbox" checked={mods.has(m.id)} onChange={e => setMods(s => { const n = new Set(s); e.target.checked ? n.add(m.id) : n.delete(m.id); return n; })} />{m.label}
                </label>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div><div className={label}>Single WE20 partner (optional)</div><input className={field} value={partner} onChange={e => setPartner(e.target.value)} placeholder="e.g. partner number" /></div>
            <div><div className={label}>Single company code (optional)</div><input className={field} value={bukrs} onChange={e => setBukrs(e.target.value.slice(0, 4))} placeholder="e.g. 1000" /></div>
          </div>
          <div>
            <div className={label}>Or describe the request in natural language</div>
            <textarea className={field} rows={2} value={free} onChange={e => setFree(e.target.value)} placeholder="e.g. Configure partner XYZ from ECC WE20 in S/4HANA." />
          </div>
        </div>
        <div className="p-4 border-t border-slate-100 flex justify-end gap-2">
          <button onClick={onClose} className="px-4 py-2 rounded-lg text-sm font-bold text-slate-600 hover:bg-slate-100">Cancel</button>
          <button onClick={run} disabled={!ecc || !s4 || (!free.trim() && !mods.size)} className="px-4 py-2 rounded-lg text-sm font-bold bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-50"><i className="fas fa-gears mr-2"></i>Build configuration plan</button>
        </div>
      </div>
    </div>
  );
};

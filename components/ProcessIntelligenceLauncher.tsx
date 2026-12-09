import React, { useState } from 'react';
import { getKnownSapSystems } from '../services/platform/sapSystemClient';
import { PFS_PROCESSES, PFS_DEPLOYMENTS } from '../services/processFitToStandardCatalog';

export const ProcessIntelligenceLauncher: React.FC<{ onClose: () => void; onRun: (query: string) => void }> = ({ onClose, onRun }) => {
  const systems = getKnownSapSystems();
  const eccs = systems.filter(s => s.type === 'ECC');
  const s4s = systems.filter(s => s.type !== 'ECC');
  const [proc, setProc] = useState(PFS_PROCESSES[0].id);
  const [ecc, setEcc] = useState(eccs[0]?.id || '');
  const [s4, setS4] = useState(s4s[0]?.id || '');
  const [dep, setDep] = useState<string>('Private Cloud');
  const [rates, setRates] = useState({ redevelop: '', extension: '', configuration: '', rate: '', currency: '' });
  const [notes, setNotes] = useState('');
  const p = PFS_PROCESSES.find(x => x.id === proc)!;
  const ratesComplete = rates.redevelop && rates.extension && rates.configuration;

  const run = () => {
    const parts = [
      `Reverse-engineer our ECC ${p.name}${p.kind === 'Sub-process' ? ' sub-process' : ' process'} and evaluate its fit-to-standard coverage in S/4HANA ${dep}.`,
      ecc ? `ECC source: ${ecc}.` : '',
      s4 ? `S/4 target: ${s4}.` : '',
      ratesComplete ? `Effort rates: redevelopment ${rates.redevelop}h, extension ${rates.extension}h, configuration ${rates.configuration}h${rates.rate ? `, rate ${rates.rate}${rates.currency ? ` ${rates.currency.toUpperCase()}` : ''}` : ''}.` : '',
      notes.trim()
    ];
    onRun(parts.filter(Boolean).join(' '));
  };
  const field = 'w-full border border-slate-200 rounded-lg px-2 py-1.5 text-sm';
  const label = 'text-[10px] font-black uppercase tracking-widest text-slate-500';

  return (
    <div className="fixed inset-0 z-[200] bg-slate-900/50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-xl overflow-hidden" onClick={e => e.stopPropagation()}>
        <div className="bg-gradient-to-r from-[#0c2340] to-indigo-900 text-white p-4 flex justify-between items-start">
          <div>
            <div className="text-[10px] font-black uppercase tracking-widest text-indigo-300">Process Intelligence &amp; Fit-to-Standard</div>
            <div className="text-base font-black">Reverse-engineer an ECC process</div>
            <div className="text-[11px] text-indigo-200">Read-only live discovery of the ECC source, verified against the S/4HANA target.</div>
          </div>
          <button onClick={onClose} className="text-indigo-200 hover:text-white"><i className="fas fa-xmark"></i></button>
        </div>
        <div className="p-4 space-y-3">
          <div>
            <div className={label}>Business process</div>
            <select className={field} value={proc} onChange={e => setProc(e.target.value)}>
              {[...new Set(PFS_PROCESSES.map(x => x.module))].map(m => (
                <optgroup key={m} label={`${m} module`}>
                  {PFS_PROCESSES.filter(x => x.module === m).map(x => <option key={x.id} value={x.id}>{x.kind === 'Sub-process' ? `\u2003${x.name} (sub-process)` : `${x.name} (end-to-end)`}</option>)}
                </optgroup>
              ))}
            </select>
            <div className="text-[10px] text-slate-500 mt-1">Steps: {p.steps.map(s => s.name).join(' \u2192 ')}</div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <div className={label}>ECC source system</div>
              <select className={field} value={ecc} onChange={e => setEcc(e.target.value)}>
                {eccs.length ? eccs.map(s => <option key={s.id} value={s.id}>{s.id}{s.client ? ` (client ${s.client})` : ''}</option>) : <option value="">No ECC system connected</option>}
              </select>
            </div>
            <div>
              <div className={label}>S/4HANA target system</div>
              <select className={field} value={s4} onChange={e => setS4(e.target.value)}>
                {s4s.length ? s4s.map(s => <option key={s.id} value={s.id}>{s.id}{s.client ? ` (client ${s.client})` : ''}</option>) : <option value="">No S/4HANA system connected</option>}
              </select>
            </div>
          </div>
          <div>
            <div className={label}>Target deployment model</div>
            <div className="flex gap-2 mt-1">
              {PFS_DEPLOYMENTS.map(d => <button key={d} onClick={() => setDep(d)} className={`flex-1 px-2 py-1.5 rounded-lg text-[11px] font-bold border ${dep === d ? 'bg-[#0c2340] text-white border-[#0c2340]' : 'border-slate-200 text-slate-600'}`}>{d}</button>)}
            </div>
          </div>
          <div>
            <div className={label}>Effort rates (optional, needed for effort &amp; savings)</div>
            <div className="grid grid-cols-5 gap-2 mt-1">
              {([['redevelop', 'Redevelop h'], ['extension', 'Extension h'], ['configuration', 'Config h'], ['rate', 'Hourly rate'], ['currency', 'Currency']] as const).map(([k, l]) => (
                <input key={k} className={field} placeholder={l} value={rates[k]} onChange={e => setRates(r => ({ ...r, [k]: k === 'currency' ? e.target.value.slice(0, 3) : e.target.value.replace(/[^0-9.]/g, '') }))} />
              ))}
            </div>
            <div className="text-[10px] text-slate-500 mt-1">Hours per object. Without rates, effort and savings are not calculated.</div>
          </div>
          <div>
            <div className={label}>Additional instructions (optional)</div>
            <textarea className={field} rows={2} value={notes} onChange={e => setNotes(e.target.value)} placeholder="e.g. focus on pricing and billing customizations" />
          </div>
        </div>
        <div className="p-4 border-t border-slate-100 flex justify-end gap-2">
          <button onClick={onClose} className="px-4 py-2 rounded-lg text-sm font-bold text-slate-600 hover:bg-slate-100">Cancel</button>
          <button onClick={run} disabled={!ecc} className="px-4 py-2 rounded-lg text-sm font-bold bg-[#0c2340] text-white hover:bg-indigo-900 disabled:opacity-50"><i className="fas fa-diagram-project mr-2"></i>Analyze process</button>
        </div>
      </div>
    </div>
  );
};

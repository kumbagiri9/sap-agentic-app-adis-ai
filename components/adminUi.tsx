import React from 'react';

export type Result = { ok: boolean; message: string } | null;

export const api = async (url: string, init?: RequestInit) => {
  const res = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', 'x-sap-system': '', ...(init?.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
};

export const Card: React.FC<{ title: string; children: React.ReactNode; className?: string }> = ({ title, children, className }) => (
  <div className={`bg-slate-50 border border-slate-200 rounded-2xl p-4 ${className || ''}`}>
    <div className="text-[10px] font-black uppercase tracking-[0.18em] text-slate-700 mb-3">{title}</div>
    <div className="space-y-2">{children}</div>
  </div>
);
export const Check: React.FC<{ label: string; checked: boolean; onChange: (v: boolean) => void; hint?: string }> = ({ label, checked, onChange, hint }) => (
  <label className="flex items-center justify-between bg-white border border-slate-200 rounded-xl px-3 py-2.5 text-sm text-slate-700 cursor-pointer" title={hint}>
    <span>{label}</span><input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} className="w-4 h-4 accent-[#002f5a]" />
  </label>
);
export const Input: React.FC<{ value: string; onChange: (v: string) => void; placeholder: string; type?: string; disabled?: boolean }> = ({ value, onChange, placeholder, type, disabled }) => (
  <input type={type || 'text'} value={value} disabled={disabled} onChange={e => onChange(e.target.value)} placeholder={placeholder} autoComplete={type === 'password' ? 'new-password' : 'off'}
    className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2.5 text-sm text-slate-700 placeholder:text-slate-400 disabled:bg-slate-100" />
);
export const Select: React.FC<{ value: string; onChange: (v: string) => void; options: [string, string][]; disabled?: boolean }> = ({ value, onChange, options, disabled }) => (
  <select value={value} disabled={disabled} onChange={e => onChange(e.target.value)} className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2.5 text-sm text-slate-700 disabled:bg-slate-100">
    {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
  </select>
);
export const Btn: React.FC<{ onClick: () => void; children: React.ReactNode; primary?: boolean; disabled?: boolean }> = ({ onClick, children, primary, disabled }) => (
  <button type="button" onClick={onClick} disabled={disabled}
    className={`px-4 py-2 rounded-xl text-[11px] font-black uppercase tracking-wider border transition disabled:opacity-50 ${primary ? 'bg-[#002f5a] text-white border-[#002f5a] hover:bg-[#003d75]' : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'}`}>{children}</button>
);
export const ResultLine: React.FC<{ r: Result }> = ({ r }) => r ? <div className={`text-xs rounded-lg px-3 py-2 ${r.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>{r.message}</div> : null;
export const secretPlaceholder = (set: boolean, label: string) => set ? `${label} (saved — leave blank to keep)` : label;
export const FieldLabel: React.FC<{ label: string; hint?: string; children: React.ReactNode }> = ({ label, hint, children }) => (
  <label className="block space-y-1">
    <span className="text-[10px] font-black uppercase tracking-wider text-slate-500">{label}</span>
    {children}
    {hint && <span className="block text-[10px] text-slate-400">{hint}</span>}
  </label>
);

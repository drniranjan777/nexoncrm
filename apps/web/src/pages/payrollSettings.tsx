import { useEffect, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useAction } from '@/lib/hooks';
import { Button, Card, CardHeader, EmptyState, ErrorState, Field, Input, LoadingBlock, PageHeader, Select, Switch, Table, TBody, TD, TH, THead } from '@/components/ui';
import { ImageCard } from './financeSettings';
import { monthName } from './payroll';

interface PtSlab { upTo: number | null; amount: number; february?: number | null }
interface TaxSlab { upTo: number | null; pct: number }
interface Rules {
  split: { basicPct: number; daPct: number; hraPct: number; conveyance: number };
  dayBasis: 'CALENDAR' | '30' | '26';
  minWagePct: number;
  pf: { enabled: boolean; employeePct: number; employerPct: number; pensionPct: number; ceiling: number; restrictToCeiling: boolean; edliPct: number; adminPct: number };
  esi: { enabled: boolean; employeePct: number; employerPct: number; ceiling: number; exemptDailyWage: number };
  pt: { enabled: boolean; states: Record<string, { male: PtSlab[]; female: PtSlab[] }> };
  tds: { enabled: boolean; standardDeduction: number; rebateLimit: number; cessPct: number; slabs: TaxSlab[]; old: { standardDeduction: number; rebateLimit: number; slabs: TaxSlab[]; exempt60: number; exempt80: number; max80C: number; max80D: number; maxNps: number; maxHomeLoan: number } };
}
interface RulesData { month: string; current: Rules; saved: { effectiveFrom: string; rules: Rules }[]; builtIn: { effectiveFrom: string; rules: Rules }[]; states: Record<string, string>; earliestChange: string }

export function PayrollSettingsPage() {
  const { can } = useAuth();
  if (!can('payroll.approve')) return <Card><EmptyState title="You cannot change payroll settings" /></Card>;
  return (
    <div className="max-w-5xl space-y-6">
      <PageHeader title="Payroll settings" description="How salaries are divided and deducted, and who signs the salary slips." />
      <HrSignature />
      <RulesForm />
    </div>
  );
}

interface HrAuth { companyName: string; companySeal: boolean; hrSealFileId: string | null; hrSignatureFileId: string | null; hrSignatoryName: string | null; hrSignatoryDesignation: string | null }

function HrSignature() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['hr-authorization'], queryFn: () => api.get<HrAuth>('/payroll/authorization') });
  const [f, setF] = useState({ hrSignatoryName: '', hrSignatoryDesignation: '' });
  useEffect(() => { if (q.data) setF({ hrSignatoryName: q.data.hrSignatoryName ?? '', hrSignatoryDesignation: q.data.hrSignatoryDesignation ?? '' }); }, [q.data]);
  const refresh = () => qc.invalidateQueries({ queryKey: ['hr-authorization'] });
  const save = useAction(() => api.patch('/payroll/authorization', f), { success: 'HR details saved', invalidate: [['hr-authorization']] });
  if (q.isLoading) return <Card><LoadingBlock rows={4} /></Card>;
  if (q.error || !q.data) return <Card><ErrorState error={q.error} onRetry={q.refetch} /></Card>;
  const d = q.data;
  const dirty = f.hrSignatoryName !== (d.hrSignatoryName ?? '') || f.hrSignatoryDesignation !== (d.hrSignatoryDesignation ?? '');
  return (
    <Card>
      <CardHeader title="HR seal and signature" description="Printed on salary slips, separate from the signature on invoices. Approved months keep the ones they were approved with." />
      <div className="space-y-5 p-5">
        <div className="grid gap-4 md:grid-cols-2">
          <div><ImageCard kind="seal" label="HR seal" base="/payroll/authorization" fileId={d.hrSealFileId} onChanged={refresh} />
            {!d.hrSealFileId && <p className="mt-2 text-xs text-muted">{d.companySeal ? 'The company seal from Company Profile is used until you upload one.' : 'No seal is printed until you upload one here or in Company Profile.'}</p>}</div>
          <ImageCard kind="signature" label="HR signature" base="/payroll/authorization" fileId={d.hrSignatureFileId} onChanged={refresh} />
        </div>
        <div className="grid items-end gap-4 sm:grid-cols-[1fr_1fr_auto]">
          <Field label="HR name" htmlFor="hrName"><Input id="hrName" value={f.hrSignatoryName} onChange={(e) => setF({ ...f, hrSignatoryName: e.target.value })} maxLength={120} /></Field>
          <Field label="Designation" htmlFor="hrTitle"><Input id="hrTitle" value={f.hrSignatoryDesignation} onChange={(e) => setF({ ...f, hrSignatoryDesignation: e.target.value })} maxLength={120} placeholder="e.g. HR Manager" /></Field>
          <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!dirty}>Save</Button>
        </div>
      </div>
    </Card>
  );
}

function RulesForm() {
  const q = useQuery({ queryKey: ['payroll-rules'], queryFn: () => api.get<RulesData>('/payroll/rules') });
  const [r, setR] = useState<Rules | null>(null);
  const [from, setFrom] = useState('');
  const [state, setState] = useState('');
  useEffect(() => {
    if (!q.data) return;
    // A change already saved for a later month is the starting point for the next edit.
    const pending = q.data.saved[0];
    setR(structuredClone(pending && pending.effectiveFrom > q.data.month ? pending.rules : q.data.current));
    // Past months are allowed until they are approved, but the current month is the usual choice.
    const usual = q.data.earliestChange > q.data.month ? q.data.earliestChange : q.data.month;
    setFrom(pending && pending.effectiveFrom > usual ? pending.effectiveFrom : usual);
  }, [q.data]);
  const save = useAction(() => api.put('/payroll/rules', { effectiveFrom: from, rules: r }), { success: 'Settings saved. Recalculate any draft month to use them.', invalidate: [['payroll-rules'], ['salary-preview']] });
  if (q.isLoading || (q.data && !r)) return <Card><LoadingBlock rows={8} /></Card>;
  if (q.error || !q.data || !r) return <Card><ErrorState error={q.error} onRetry={q.refetch} /></Card>;
  const d = q.data;
  const later = d.saved.map((s) => s.effectiveFrom).filter((m) => m > from).sort()[0];
  const change = d.builtIn.find((b) => from && b.effectiveFrom > from && b.rules.pf.ceiling === r?.pf.ceiling);
  const oldCeiling = change && d.builtIn.filter((b) => b.effectiveFrom <= from).at(-1)?.rules.pf.ceiling;

  type Group = 'split' | 'pf' | 'esi' | 'tds';
  const put = <G extends Group>(g: G, patch: Partial<Rules[G]>) => setR({ ...r, [g]: { ...r[g], ...patch } });
  const number = (g: Group, k: string, label: string, hint?: string) => (
    <Field label={label} hint={hint} htmlFor={`${g}-${k}`}><Input id={`${g}-${k}`} type="number" min={0} step="any" value={String((r[g] as Record<string, unknown>)[k])} onChange={(e) => put(g, { [k]: Number(e.target.value) })} /></Field>
  );
  const section = (title: string, description: string, on: boolean | null, toggle: ((v: boolean) => void) | null, children: ReactNode) => (
    <Card><CardHeader title={title} description={description} actions={toggle && <label className="flex items-center gap-2 text-sm">{on ? 'On' : 'Off'}<Switch checked={!!on} onCheckedChange={toggle} /></label>} />{(on === null || on) && <div className="p-5">{children}</div>}</Card>
  );
  const old = (k: Exclude<keyof Rules['tds']['old'], 'slabs'>, label: string, hint?: string) => (
    <Field label={label} hint={hint} htmlFor={`old-${k}`}><Input id={`old-${k}`} type="number" min={0} value={r.tds.old[k]} onChange={(e) => put('tds', { old: { ...r.tds.old, [k]: Number(e.target.value) } })} /></Field>
  );
  const taxSlabs = (slabs: TaxSlab[], change: (s: TaxSlab[]) => void, name: string) => (
    <Table><THead><tr><TH>Taxable income up to</TH><TH>Rate (%)</TH></tr></THead><TBody>
      {slabs.map((s, i) => { const edit = (p: Partial<TaxSlab>) => change(slabs.map((x, j) => (j === i ? { ...x, ...p } : x))); return (
        <tr key={i}><TD>{s.upTo === null ? <span className="text-muted">No limit</span> : <Input type="number" aria-label={`${name}: up to`} className="max-w-44" value={s.upTo} onChange={(e) => edit({ upTo: Number(e.target.value) })} />}</TD><TD><Input type="number" aria-label={`${name}: rate`} className="max-w-28" value={s.pct} onChange={(e) => edit({ pct: Number(e.target.value) })} /></TD></tr>); })}
    </TBody></Table>
  );
  const setPt = (states: Rules['pt']['states']) => setR({ ...r, pt: { ...r.pt, states } });
  const ptTable = (code: string, who: 'male' | 'female') => {
    const list = r.pt.states[code][who];
    const change = (next: PtSlab[]) => setPt({ ...r.pt.states, [code]: { ...r.pt.states[code], [who]: next } });
    const edit = (i: number, patch: Partial<PtSlab>) => change(list.map((s, j) => (j === i ? { ...s, ...patch } : s)));
    return (
      <div className="min-w-0 rounded-lg border border-line">
        <p className="px-4 pt-3 text-sm font-medium">{who === 'male' ? 'Men and others' : 'Women'}</p>
        <Table><THead><tr><TH>Monthly earnings up to</TH><TH>Tax (₹)</TH><TH>February (₹)</TH><TH /></tr></THead><TBody>
          {list.map((s, i) => (
            <tr key={i}>
              <TD>{s.upTo === null ? <span className="text-muted">No limit</span> : <Input type="number" aria-label="Up to" className="min-w-24" value={s.upTo} onChange={(e) => edit(i, { upTo: Number(e.target.value) })} />}</TD>
              <TD><Input type="number" aria-label="Tax" className="min-w-20" value={s.amount} onChange={(e) => edit(i, { amount: Number(e.target.value) })} /></TD>
              <TD><Input type="number" aria-label="February tax" className="min-w-20" value={s.february ?? ''} placeholder="Same" onChange={(e) => edit(i, { february: e.target.value === '' ? null : Number(e.target.value) })} /></TD>
              <TD>{s.upTo !== null && <Button size="icon" variant="ghost" aria-label="Remove slab" onClick={() => change(list.filter((_, j) => j !== i))}><Trash2 /></Button>}</TD>
            </tr>
          ))}
        </TBody></Table>
        <div className="p-3"><Button size="sm" variant="ghost" onClick={() => change([...list.slice(0, -1), { upTo: (list.at(-2)?.upTo ?? 0) + 5000, amount: 0 }, list.at(-1)!])}><Plus /> Add slab</Button></div>
      </div>
    );
  };

  return (
    <>
      {section('Salary split', 'Special allowance takes whatever is left, so the parts always add up to the gross.', null, null, (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {number('split', 'basicPct', 'Basic (% of gross)')}{number('split', 'daPct', 'DA (% of gross)')}{number('split', 'hraPct', 'HRA (% of Basic)')}{number('split', 'conveyance', 'Conveyance (₹)')}
          <Field label="Unpaid day is worth" htmlFor="basis" className="sm:col-span-2"><Select id="basis" value={r.dayBasis} onChange={(e) => setR({ ...r, dayBasis: e.target.value as Rules['dayBasis'] })}><option value="CALENDAR">Salary ÷ days in the month</option><option value="30">Salary ÷ 30</option><option value="26">Salary ÷ 26</option></Select></Field>
          <Field label="Smallest share counted as PF/ESI wages (%)" hint="Allowances above half of gross count as wages" htmlFor="minwage" className="sm:col-span-2"><Input id="minwage" type="number" value={r.minWagePct} onChange={(e) => setR({ ...r, minWagePct: Number(e.target.value) })} /></Field>
        </div>
      ))}
      {section('Provident fund (PF)', 'Turn off if the company is not registered for PF.', r.pf.enabled, (v) => put('pf', { enabled: v }), (
        <div className="space-y-4"><div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {number('pf', 'employeePct', 'Employee (%)')}{number('pf', 'employerPct', 'Company (%)')}{number('pf', 'pensionPct', 'Pension part (%)', 'Out of the company share')}{number('pf', 'ceiling', 'Wage ceiling (₹)', '₹25,000 since 17 Sep 2026')}{number('pf', 'edliPct', 'EDLI (%)')}{number('pf', 'adminPct', 'Admin charge (%)')}
        </div><label className="flex items-center gap-2 text-sm"><Switch checked={r.pf.restrictToCeiling} onCheckedChange={(v) => put('pf', { restrictToCeiling: v })} /> Deduct PF only up to the wage ceiling</label></div>
      ))}
      {section('ESI', 'Turn off if the company is not registered for ESI.', r.esi.enabled, (v) => put('esi', { enabled: v }), (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">{number('esi', 'employeePct', 'Employee (%)')}{number('esi', 'employerPct', 'Company (%)')}{number('esi', 'ceiling', 'Wage limit (₹)', 'Coverage is fixed for April to September and October to March')}{number('esi', 'exemptDailyWage', 'Employee pays nothing up to (₹ a day)')}</div>
      ))}
      {section('Professional tax', "Taken from the employee's work state, or the company's state if none is set.", r.pt.enabled, (v) => setR({ ...r, pt: { ...r.pt, enabled: v } }), (
        <div className="space-y-6">
          {Object.keys(r.pt.states).map((code) => (
            <div key={code}><div className="mb-2 flex items-center justify-between"><p className="font-medium">{d.states[code]}</p><Button size="sm" variant="ghost" onClick={() => setPt(Object.fromEntries(Object.entries(r.pt.states).filter(([c]) => c !== code)))}><Trash2 /> Remove state</Button></div>
              <div className="grid gap-4 xl:grid-cols-2">{ptTable(code, 'male')}{ptTable(code, 'female')}</div></div>
          ))}
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Add another state" htmlFor="ptstate"><Select id="ptstate" className="w-64" value={state} onChange={(e) => setState(e.target.value)}><option value="">Select state</option>{Object.entries(d.states).filter(([c]) => !r.pt.states[c] && c !== '96' && c !== '97').sort((a, b) => a[1].localeCompare(b[1])).map(([c, n]) => <option key={c} value={c}>{n}</option>)}</Select></Field>
            <Button variant="secondary" disabled={!state} onClick={() => { setPt({ ...r.pt.states, [state]: { male: [{ upTo: null, amount: 0 }], female: [{ upTo: null, amount: 0 }] } }); setState(''); }}><Plus /> Add</Button>
          </div>
        </div>
      ))}
      {section('Income tax (TDS)', 'Spread over the months left in the tax year. The new regime applies unless HR accepts an old-regime declaration from the employee.', r.tds.enabled, (v) => put('tds', { enabled: v }), (
        <div className="space-y-4">
          <p className="font-medium">New regime</p>
          <div className="grid gap-4 sm:grid-cols-3">{number('tds', 'standardDeduction', 'Standard deduction (₹)')}{number('tds', 'rebateLimit', 'No tax up to taxable income of (₹)')}{number('tds', 'cessPct', 'Cess (%)')}</div>
          {taxSlabs(r.tds.slabs, (slabs) => put('tds', { slabs }), 'New regime')}
          <p className="pt-2 font-medium">Old regime</p>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {old('standardDeduction', 'Standard deduction (₹)')}{old('rebateLimit', 'No tax up to taxable income of (₹)')}{old('max80C', '80C limit (₹)', 'With the employee\'s own PF')}{old('max80D', '80D limit (₹)')}{old('maxNps', 'NPS limit (₹)')}{old('maxHomeLoan', 'Home loan interest limit (₹)')}{old('exempt60', 'Tax-free income from age 60 (₹)')}{old('exempt80', 'Tax-free income from age 80 (₹)')}
          </div>
          {taxSlabs(r.tds.old.slabs, (slabs) => put('tds', { old: { ...r.tds.old, slabs } }), 'Old regime')}
        </div>
      ))}
      <Card className="flex flex-wrap items-end justify-between gap-4 p-5">
        <Field label="Use these settings from" htmlFor="rfrom" hint={later ? `Until ${monthName(later)}, which has its own saved settings` : 'Earlier months keep their old rates'}><Input id="rfrom" type="month" className="w-48" min={d.earliestChange} value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <p className="max-w-md flex-1 text-xs text-muted">{d.saved.length ? `Changes saved so far: from ${d.saved.map((s) => monthName(s.effectiveFrom)).join(', ')}.` : 'Built-in rates are in use, checked on 23 December 2026.'} Have your accountant confirm the rates.{change && oldCeiling && oldCeiling !== r.pf.ceiling && ` Months before ${monthName(change.effectiveFrom)} keep the PF wage ceiling of their time, ₹${oldCeiling.toLocaleString('en-IN')}.`}</p>
        <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!from}>Save settings</Button>
      </Card>
    </>
  );
}

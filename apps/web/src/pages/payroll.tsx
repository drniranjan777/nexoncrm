import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, ArrowDown, ArrowUp, Banknote, CheckCircle2, Download, FileArchive, FileSpreadsheet, FileText, Lock, Mail, Plus, RefreshCw, Trash2, Unlock } from 'lucide-react';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useAction } from '@/lib/hooks';
import { cn, fmtDate, inr, toDateInput } from '@/lib/utils';
import {
  Badge, Button, Card, CardHeader, ConfirmDialog, Dialog, EmptyState, ErrorState, Field, Input, LoadingBlock, PageHeader, SearchInput, Stat, Table, TBody, TD, TH, THead, Textarea, Toolbar, TR,
} from '@/components/ui';
import { EmailNote, type EmailState } from './employeeExit';

export interface PayslipCalc {
  monthDays: number; paidDays: number; lopDays: number; monthlyGross: number;
  earnings: { basic: number; da: number; hra: number; conveyance: number; special: number; gross: number; overtime: number; bonus: number; total: number };
  wages: number;
  deductions: { pf: number; esi: number; pt: number; tds: number; advance: number; other: number; total: number };
  employer: { pf: number; pension: number; provident: number; esi: number; edli: number; admin: number; total: number };
  net: number; cost: number; warnings: string[];
  tax?: { regime: 'NEW' | 'OLD'; income: number; deductions: number; taxable: number; yearTax: number };
}
type Status = 'DRAFT' | 'LOCKED' | 'PAID';
interface RunSummary { id: string; month: string; status: Status; employees: number; earnings: number; deductions: number; net: number; cost: number; paidAt: string | null }
interface Slip {
  id: string; employeeId: string; employee: { code: string; name: string; position: string; department: string };
  lopDays: string; leaveDays: string; overtime: string; bonus: string; advance: string; otherDeduction: string; otherDeductionLabel: string | null; tdsOverride: string | null;
  netPay: string; calc: PayslipCalc; previousNet: number | null; email: EmailState | null;
}
interface Run { id: string; month: string; label: string; days: number; status: Status; approvedAt: string | null; paidAt: string | null; paymentReference: string | null; reopenReason: string | null; payslips: Slip[]; missing: { id: string; code: string; name: string }[] }

export const currentMonth = () => toDateInput(new Date()).slice(0, 7);
export const monthName = (m: string) => new Date(`${m}-01T00:00:00`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
const LABEL: Record<Status, [string, 'gray' | 'blue' | 'green']> = { DRAFT: ['Draft', 'gray'], LOCKED: ['Approved', 'blue'], PAID: ['Paid', 'green'] };
const RunStatus = ({ status }: { status: Status }) => <Badge tone={LABEL[status][1]}>{LABEL[status][0]}</Badge>;

/** Earnings, deductions and company cost of one month, as calculated by the server. */
export function SalaryBreakdown({ c }: { c: PayslipCalc }) {
  const row = (label: string, v: number, strong = false) => <div key={label} className={cn('flex justify-between gap-4 py-1.5 text-sm', strong && 'mt-1 border-t border-line pt-2.5 font-semibold')}><span className={strong ? '' : 'text-slate-600'}>{label}</span><span className="tabular-nums">{inr(v)}</span></div>;
  const some = (rows: [string, number][]) => rows.filter(([, v]) => v !== 0).map(([l, v]) => row(l, v));
  return (
    <div>
      <div className="grid gap-x-8 gap-y-5 p-5 md:grid-cols-3">
        <div><p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">Earnings</p>{row('Basic', c.earnings.basic)}{some([['DA', c.earnings.da], ['HRA', c.earnings.hra], ['Conveyance', c.earnings.conveyance], ['Special allowance', c.earnings.special], ['Overtime', c.earnings.overtime], ['Bonus', c.earnings.bonus]])}{row('Total earnings', c.earnings.total, true)}</div>
        <div><p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">Deductions</p>{some([['PF', c.deductions.pf], ['ESI', c.deductions.esi], ['Professional tax', c.deductions.pt], ['TDS', c.deductions.tds], ['Advance', c.deductions.advance], ['Other', c.deductions.other]])}{row('Total deductions', c.deductions.total, true)}{row('Net salary', c.net, true)}</div>
        <div><p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">Paid by company</p>{some([['PF', c.employer.pf], ['ESI', c.employer.esi], ['EDLI', c.employer.edli], ['PF admin', c.employer.admin]])}{c.employer.total === 0 && <p className="py-1.5 text-sm text-muted">Nothing</p>}{row('Total company cost', c.cost, true)}</div>
      </div>
      <Warnings list={c.warnings} className="mx-5 mb-5" />
    </div>
  );
}
function Warnings({ list, className }: { list: string[]; className?: string }) {
  if (!list.length) return null;
  return <ul className={cn('space-y-1 rounded-lg bg-amber-50 p-3 text-sm text-amber-700', className)}>{list.map((w) => <li key={w} className="flex gap-2"><AlertTriangle className="mt-0.5 size-4 shrink-0" />{w}</li>)}</ul>;
}

/** "PF 1,800  ESI 113", leaving out what was not deducted. */
const parts = (c: PayslipCalc) => ([['PF', c.deductions.pf], ['ESI', c.deductions.esi], ['PT', c.deductions.pt], ['TDS', c.deductions.tds], ['Advance', c.deductions.advance], ['Other', c.deductions.other]] as const)
  .filter(([, v]) => v !== 0).map(([l, v]) => <span key={l} className="ml-2 inline-block whitespace-nowrap">{l} {v.toLocaleString('en-IN')}</span>);

// ───────────────────────── Months ─────────────────────────

export function PayrollPage() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const q = useQuery({ queryKey: ['payroll-runs'], queryFn: () => api.get<{ runs: RunSummary[]; firstMonth: string; thisMonth: string }>('/payroll/runs') });
  const [month, setMonth] = useState<string | null>(params.get('due'));
  const create = useAction(() => api.post<{ id: string }>('/payroll/runs', { month }), { invalidate: [['payroll-runs']], onSuccess: (r) => navigate(`/payroll/${r.id}`) });
  if (q.isLoading) return <Card><LoadingBlock /></Card>;
  if (q.error || !q.data) return <Card><ErrorState error={q.error} onRetry={q.refetch} /></Card>;
  const { runs, thisMonth, firstMonth } = q.data;
  const start = () => setMonth(runs.some((r) => r.month === thisMonth) ? '' : thisMonth);
  const existing = runs.find((r) => r.month === month);
  const newButton = can('payroll.manage') && <Button onClick={start}><Plus /> Prepare a month</Button>;
  return (
    <div>
      <PageHeader title="Payroll" description="Prepare each month's salaries, approve them, then download the slips." actions={newButton} />
      <Card>
        {!runs.length ? <EmptyState icon={<Banknote />} title="No payroll yet" description="Add employees and their salary, then prepare the first month." action={newButton} /> : (
          <Table><THead><tr><TH>Month</TH><TH>Status</TH><TH className="text-right">Employees</TH><TH className="text-right">Earnings</TH><TH className="text-right">Deductions</TH><TH className="text-right">Net salaries</TH><TH className="text-right">Company cost</TH></tr></THead><TBody>
            {runs.map((r) => (
              <TR key={r.id} onClick={can('payroll.read') ? () => navigate(`/payroll/${r.id}`) : undefined}>
                <TD className="font-medium">{can('payroll.read') ? <Link to={`/payroll/${r.id}`} className="hover:underline">{monthName(r.month)}</Link> : monthName(r.month)}</TD>
                <TD><RunStatus status={r.status} />{r.paidAt && <p className="mt-0.5 text-xs text-muted">{fmtDate(r.paidAt)}</p>}</TD>
                <TD className="text-right tabular-nums">{r.employees}</TD><TD className="text-right tabular-nums">{inr(r.earnings)}</TD><TD className="text-right tabular-nums">{inr(r.deductions)}</TD><TD className="text-right font-medium tabular-nums">{inr(r.net)}</TD><TD className="text-right tabular-nums">{inr(r.cost)}</TD>
              </TR>
            ))}
          </TBody></Table>
        )}
      </Card>
      <Dialog open={month !== null && can('payroll.manage')} onOpenChange={(v) => !v && setMonth(null)} title="Prepare a month" size="sm"
        description="Everyone employed that month with a salary is added. You can change days and extras before approval."
        footer={<><Button variant="secondary" onClick={() => setMonth(null)}>Cancel</Button>{existing ? <Button onClick={() => navigate(`/payroll/${existing.id}`)}>Open {monthName(existing.month)}</Button> : <Button onClick={() => create.mutate()} loading={create.isPending} disabled={!month}>Prepare</Button>}</>}>
        <Field label="Month" required htmlFor="month" hint={existing ? 'This month already exists.' : undefined}><Input id="month" type="month" min={firstMonth} max={thisMonth} value={month ?? ''} onChange={(e) => setMonth(e.target.value)} /></Field>
      </Dialog>
    </div>
  );
}

// ───────────────────────── One month ─────────────────────────

export function PayrollRunPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const key = ['payroll-run', id];
  const q = useQuery({ queryKey: key, queryFn: () => api.get<Run>(`/payroll/runs/${id}`) });
  const [find, setFind] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'approve' | 'reopen' | 'paid' | 'delete' | 'email' | null>(null);
  const [reason, setReason] = useState('');
  const [paid, setPaid] = useState({ paidAt: toDateInput(new Date()), reference: '' });
  const [zipping, setZipping] = useState(false);
  const opts = { invalidate: [key, ['payroll-runs'], ['employee-salary']], onSuccess: () => setDialog(null) };
  const recalc = useAction(() => api.post<{ changed: string[] }>(`/payroll/runs/${id}/recalculate`), { ...opts, success: (r) => (r.changed.length ? `Updated: ${r.changed.join(', ')}` : 'Everything is already up to date') });
  const approve = useAction(() => api.post(`/payroll/runs/${id}/approve`), { ...opts, success: 'Payroll approved. Salary slips are ready.' });
  const reopen = useAction(() => api.post(`/payroll/runs/${id}/reopen`, { reason }), { ...opts, success: 'Payroll reopened' });
  const markPaid = useAction(() => api.post(`/payroll/runs/${id}/paid`, paid), { ...opts, success: 'Marked as paid' });
  const emailAll = useAction(() => api.post<{ sent: number; already: number; noAddress: string[] }>(`/payroll/runs/${id}/email`), { ...opts, onSuccess: (r) => {
    setDialog(null);
    toast.success([r.sent ? `Sending ${r.sent} slip${r.sent === 1 ? '' : 's'}` : 'No new slips to send', r.already > 0 && `${r.already} already sent`].filter(Boolean).join(', '));
    if (r.noAddress.length) toast.error(`No email address: ${r.noAddress.join(', ')}`, { duration: 15_000 });
  } });
  const remove = useAction(() => api.delete(`/payroll/runs/${id}`), { invalidate: [['payroll-runs']], success: 'Draft deleted', onSuccess: () => navigate('/payroll') });
  if (q.isLoading) return <Card><LoadingBlock rows={8} /></Card>;
  if (q.error || !q.data) return <Card><ErrorState error={q.error} onRetry={q.refetch} /></Card>;
  const run = q.data;
  const draft = run.status === 'DRAFT';
  const manage = can('payroll.manage');
  const sum = (f: (c: PayslipCalc) => number) => run.payslips.reduce((s, p) => s + f(p.calc), 0);
  const shown = run.payslips.filter((p) => `${p.employee.name} ${p.employee.code} ${p.employee.position}`.toLowerCase().includes(find.trim().toLowerCase()));
  const slip = run.payslips.find((p) => p.id === editing);
  const warned = run.payslips.filter((p) => p.calc.warnings.length).length;
  const zip = async () => { setZipping(true); try { await api.download(`/payroll/runs/${id}/payslips.zip`, `Salary-Slips-${run.month}.zip`); } catch (e) { toast.error(errorMessage(e)); } finally { setZipping(false); } };
  // A refused approval has saved updated figures, so the page is refreshed for review.
  const doApprove = () => approve.mutate(undefined, { onError: () => { setDialog(null); void q.refetch(); } });

  return (
    <div>
      <PageHeader breadcrumb={<Link to="/payroll" className="hover:underline">Payroll</Link>} title={<span className="flex items-center gap-3">{run.label} <RunStatus status={run.status} /></span>}
        description={run.status === 'PAID' ? `Paid on ${fmtDate(run.paidAt)}${run.paymentReference ? `, reference ${run.paymentReference}` : ''}` : run.status === 'LOCKED' ? `Approved on ${fmtDate(run.approvedAt)}. Slips can no longer change.` : 'Check the figures, enter unpaid leave and extras, then approve.'}
        actions={<>
          {draft && manage && <Button variant="secondary" onClick={() => setDialog('delete')}><Trash2 /> Delete draft</Button>}
          {!draft && can('payroll.approve') && <Button variant="secondary" onClick={() => { setReason(''); setDialog('reopen'); }}><Unlock /> Reopen</Button>}
          {!draft && <Button variant="secondary" onClick={() => navigate(`/payroll-reports?month=${run.month}`)}><FileSpreadsheet /> Reports and bank sheet</Button>}
          <Button variant="secondary" onClick={() => api.download(`/payroll/runs/${id}/register`, `payroll-${run.month}.csv`).catch((e) => toast.error(errorMessage(e)))}><Download /> CSV</Button>
          {draft && manage && <Button variant="secondary" loading={recalc.isPending} onClick={() => recalc.mutate()}><RefreshCw /> Recalculate</Button>}
          {!draft && manage && <Button variant="secondary" onClick={() => setDialog('email')}><Mail /> Email slips</Button>}
          {!draft && <Button variant={run.status === 'PAID' ? 'primary' : 'secondary'} loading={zipping} onClick={zip}><FileArchive /> All slips (ZIP)</Button>}
          {draft && can('payroll.approve') && <Button disabled={!run.payslips.length} onClick={() => setDialog('approve')}><Lock /> Approve</Button>}
          {run.status === 'LOCKED' && manage && <Button onClick={() => setDialog('paid')}><CheckCircle2 /> Mark as paid</Button>}
        </>} />
      {draft && run.reopenReason && <p className="mb-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-700">Reopened: {run.reopenReason}</p>}
      {run.missing.length > 0 && (
        <div className="mb-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-700">
          Not in this payroll: {run.missing.map((m, i) => <span key={m.id}>{i > 0 && ', '}<Link to={`/employees/${m.id}`} className="font-medium underline">{m.name}</Link></span>)}. Set a salary for this month, then recalculate.
        </div>
      )}
      <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Employees" value={run.payslips.length} hint={warned ? `${warned} with a warning` : undefined} />
        <Stat label="Total earnings" value={inr(sum((c) => c.earnings.total))} />
        <Stat label="Net salaries" value={inr(sum((c) => c.net))} hint={`Deductions ${inr(sum((c) => c.deductions.total))}`} />
        <Stat label="Company cost" value={inr(sum((c) => c.cost))} hint="With company PF and ESI" />
      </div>
      <Card>
        <Toolbar><SearchInput value={find} onChange={setFind} placeholder="Search employees" className="w-full sm:w-72" /></Toolbar>
        {!shown.length ? <EmptyState title="No employees found" /> : (
          <Table><THead><tr><TH>Employee</TH><TH className="text-right">Paid days</TH><TH className="text-right">Earnings</TH><TH className="text-right">Deductions</TH><TH className="text-right">Net salary</TH><TH /></tr></THead><TBody>
            {shown.map((p) => {
              const c = p.calc; const diff = p.previousNet === null ? 0 : c.net - p.previousNet;
              return (
                <TR key={p.id} onClick={() => setEditing(p.id)}>
                  <TD><span className="flex items-center gap-1.5"><button type="button" className="text-left font-medium hover:underline" onClick={() => setEditing(p.id)}>{p.employee.name}</button>{c.warnings.length > 0 && <AlertTriangle className="size-4 shrink-0 text-amber-600" aria-label="Needs a check" />}</span><p className="text-xs text-muted">{p.employee.code} · {p.employee.position}</p>{!draft && <EmailNote email={p.email} />}</TD>
                  <TD className="text-right tabular-nums">{c.paidDays}/{c.monthDays}</TD><TD className="text-right tabular-nums">{inr(c.earnings.total)}</TD>
                  <TD className="text-right tabular-nums">{inr(c.deductions.total)}<p className="text-xs text-muted">{parts(c)}</p></TD>
                  <TD className={cn('text-right font-semibold tabular-nums', c.net < 0 && 'text-red-600')}>{inr(c.net)}{diff !== 0 && <p className="flex items-center justify-end gap-0.5 text-xs font-normal text-muted">{diff > 0 ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />}{inr(Math.abs(diff))} vs last month</p>}</TD>
                  <TD className="whitespace-nowrap text-right" onClick={(e) => e.stopPropagation()}>
                    <Button size="icon" variant="ghost" aria-label={`Salary slip for ${p.employee.name}`} title={draft ? 'Preview slip' : 'Open slip'} onClick={() => api.download(`/payroll/payslips/${p.id}/pdf`, '', undefined, true)}><FileText /></Button>
                  </TD>
                </TR>
              );
            })}
          </TBody></Table>
        )}
      </Card>

      {slip && <SlipDialog key={slip.id} slip={slip} run={run} editable={draft && manage} onClose={() => setEditing(null)} invalidate={[key, ['payroll-runs']]} />}
      <ConfirmDialog open={dialog === 'approve'} onOpenChange={(v) => !v && setDialog(null)} title={`Approve ${run.label}?`} confirmLabel="Approve and lock" loading={approve.isPending} onConfirm={doApprove}>
        <p className="text-sm text-slate-600">{run.payslips.length} salary slip{run.payslips.length === 1 ? '' : 's'}, {inr(sum((c) => c.net))} in total. The month is locked, and the slips get the current HR signature and seal.</p>
        {(warned > 0 || run.missing.length > 0) && <p className="mt-3 text-sm text-amber-700">{[warned > 0 && `${warned} slip${warned === 1 ? ' has' : 's have'} a warning`, run.missing.length > 0 && `${run.missing.length} employee${run.missing.length === 1 ? ' is' : 's are'} left out for lack of a salary`].filter(Boolean).join(', and ')}.</p>}
      </ConfirmDialog>
      <ConfirmDialog open={dialog === 'email'} onOpenChange={(v) => !v && setDialog(null)} title={`Email the ${run.label} slips?`} confirmLabel="Send" loading={emailAll.isPending} onConfirm={() => emailAll.mutate()} description="Each employee gets only their own slip, at the address on their record. Slips already emailed since approval are skipped." />
      <ConfirmDialog open={dialog === 'delete'} onOpenChange={(v) => !v && setDialog(null)} title="Delete this draft?" danger confirmLabel="Delete draft" loading={remove.isPending} onConfirm={() => remove.mutate()} description="Unpaid leave and extras entered for this month are lost. Employees and salaries are not affected." />
      <Dialog open={dialog === 'reopen'} onOpenChange={(v) => !v && setDialog(null)} title={`Reopen ${run.label}?`} description="The slips become drafts again. If employees already have them, send the corrected ones." size="sm"
        footer={<><Button variant="secondary" onClick={() => setDialog(null)}>Cancel</Button><Button onClick={() => reopen.mutate()} loading={reopen.isPending} disabled={reason.trim().length < 3}>Reopen</Button></>}>
        <Field label="Reason" required htmlFor="reason"><Textarea id="reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} /></Field>
      </Dialog>
      <Dialog open={dialog === 'paid'} onOpenChange={(v) => !v && setDialog(null)} title="Mark as paid" description="Records the payment only. Transfer the salaries from your bank." size="sm"
        footer={<><Button variant="secondary" onClick={() => setDialog(null)}>Cancel</Button><Button onClick={() => markPaid.mutate()} loading={markPaid.isPending} disabled={!paid.paidAt}>Mark as paid</Button></>}>
        <div className="space-y-4"><Field label="Payment date" required htmlFor="paidAt"><Input id="paidAt" type="date" value={paid.paidAt} onChange={(e) => setPaid({ ...paid, paidAt: e.target.value })} /></Field><Field label="Bank reference" htmlFor="ref"><Input id="ref" value={paid.reference} onChange={(e) => setPaid({ ...paid, reference: e.target.value })} maxLength={120} /></Field></div>
      </Dialog>
    </div>
  );
}

function SlipDialog({ slip, run, editable, onClose, invalidate }: { slip: Slip; run: Run; editable: boolean; onClose: () => void; invalidate: unknown[][] }) {
  const n = (v: string) => (Number(v) ? String(Number(v)) : '');
  const [f, setF] = useState({ lopDays: n(slip.lopDays), overtime: n(slip.overtime), bonus: n(slip.bonus), advance: n(slip.advance), otherDeduction: n(slip.otherDeduction), otherDeductionLabel: slip.otherDeductionLabel ?? '', tdsOverride: slip.tdsOverride === null ? '' : String(Number(slip.tdsOverride)) });
  const [dirty, setDirty] = useState(false);
  const save = useAction(() => api.patch(`/payroll/payslips/${slip.id}`, { ...Object.fromEntries((['lopDays', 'overtime', 'bonus', 'advance', 'otherDeduction'] as const).map((k) => [k, Number(f[k]) || 0])), otherDeductionLabel: f.otherDeductionLabel, tdsOverride: f.tdsOverride }), { success: 'Salary updated', invalidate, onSuccess: () => setDirty(false) });
  const input = (k: keyof typeof f, label: string, hint?: string, extra: object = { type: 'number', min: 0 }) => <Field label={label} hint={hint} htmlFor={k}><Input id={k} value={f[k]} onChange={(e) => { setF({ ...f, [k]: e.target.value }); setDirty(true); }} {...extra} /></Field>;
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={slip.employee.name} description={`${slip.employee.code} · ${slip.employee.position} · ${run.label}`} size="xl"
      footer={<><Button variant="secondary" onClick={onClose}>Close</Button>{editable && <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!dirty}>Save and recalculate</Button>}</>}>
      {editable && (
        <form className="mb-5 grid gap-4 sm:grid-cols-3" onSubmit={(e) => { e.preventDefault(); if (dirty) save.mutate(); }}>
          {input('lopDays', Number(slip.leaveDays) ? 'Other unpaid days' : 'Unpaid leave (days)', Number(slip.leaveDays) ? `${Number(slip.leaveDays)} from approved leave ${Number(slip.leaveDays) === 1 ? 'is' : 'are'} already counted` : undefined, { type: 'number', min: 0, max: run.days, step: 0.5 })}
          {input('overtime', 'Overtime (₹)')}{input('bonus', 'Bonus (₹)')}{input('advance', 'Advance recovered (₹)')}
          {input('otherDeduction', 'Other deduction (₹)')}{input('otherDeductionLabel', 'Other deduction for', undefined, { maxLength: 60, placeholder: 'e.g. Laptop' })}
          {input('tdsOverride', 'TDS (₹)', 'Empty: calculated automatically')}
          <button type="submit" className="hidden" />
        </form>
      )}
      <Card className={cn(dirty && 'opacity-60')}>
        <CardHeader title={`Net salary ${inr(slip.calc.net)}`} description={`${slip.calc.paidDays} of ${slip.calc.monthDays} days paid, monthly gross ${inr(slip.calc.monthlyGross)}`} />
        <SalaryBreakdown c={slip.calc} />
        {slip.calc.tax && slip.calc.deductions.tds > 0 && <p className="border-t border-line px-5 py-3 text-xs text-muted">TDS: {slip.calc.tax.regime === 'OLD' ? 'old' : 'new'} tax regime, taxable income {inr(slip.calc.tax.taxable)} and tax {inr(slip.calc.tax.yearTax)} for the year.</p>}
      </Card>
    </Dialog>
  );
}

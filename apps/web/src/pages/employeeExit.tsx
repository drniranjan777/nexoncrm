import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, CheckCircle2, FileText, Lock, Mail, Pencil, Plus, Trash2, Undo2, Unlock, X } from 'lucide-react';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useAction } from '@/lib/hooks';
import { cn, fmtDate, inr, toDateInput } from '@/lib/utils';
import {
  Badge, Button, Card, CardHeader, Checkbox, ConfirmDialog, DescList, Dialog, EmptyState, ErrorState, Field, Input, LoadingBlock, Select, Switch, Table, TBody, TD, TH, THead, Textarea, TR,
} from '@/components/ui';
import type { Employee } from './employees';

const TYPES: Record<string, string> = { RESIGNATION: 'Resignation', TERMINATION: 'Termination', CONTRACT_END: 'Contract ended', RETIREMENT: 'Retirement', OTHER: 'Other' };
const LETTERS: Record<string, string> = { COMBINED: 'Relieving Letter cum Experience Certificate', RELIEVING: 'Relieving Letter only', EXPERIENCE: 'Experience Certificate only' };

// ───────────────────────── Emailing ─────────────────────────

export interface EmailState { status: string; to: string; at: string }
const MAIL: Record<string, string> = { QUEUED: 'Sending to', SENT: 'Emailed to', DELIVERED: 'Emailed to', BOUNCED: 'Email bounced from', FAILED: 'Email failed to', NOT_CONFIGURED: 'Email not sent to' };

export function EmailNote({ email, className }: { email: EmailState | null; className?: string }) {
  if (!email) return null;
  const bad = ['BOUNCED', 'FAILED', 'NOT_CONFIGURED'].includes(email.status);
  return <p className={cn('text-xs', bad ? 'text-red-600' : 'text-muted', className)}>{MAIL[email.status] ?? 'Email to'} {email.to}, {fmtDate(email.at)}{email.status === 'NOT_CONFIGURED' && '. Outgoing email is not set up.'}</p>;
}

/** Asks first, showing the address on the employee's record, which is the only one it can go to. */
export function EmailButton({ path, what, to, name, invalidate, icon }: { path: string; what: string; to: string | null; name: string; invalidate: unknown[][]; icon?: boolean }) {
  const [open, setOpen] = useState(false);
  const send = useAction(() => api.post<{ to: string; smtpConfigured: boolean }>(path), {
    invalidate, onSuccess: (r) => { setOpen(false); if (r.smtpConfigured) toast.success(`Sending to ${r.to}`); else toast.error('Outgoing email is not set up, so nothing was sent. Add your mail server in Settings.'); },
  });
  return (
    <>
      {icon ? <Button size="icon" variant="ghost" aria-label={`Email ${what} to ${name}`} title="Email to employee" onClick={() => setOpen(true)}><Mail /></Button> : <Button size="sm" variant="secondary" onClick={() => setOpen(true)}><Mail /> Email</Button>}
      {to
        ? <ConfirmDialog open={open} onOpenChange={setOpen} title={`Email ${what}?`} confirmLabel="Send" loading={send.isPending} onConfirm={() => send.mutate()} description={`It goes to ${name} at ${to}, the address on the employee record.`} />
        : <Dialog open={open} onOpenChange={setOpen} title="No email address" size="sm" description={`Add an email address to ${name}'s record first.`} footer={<Button onClick={() => setOpen(false)}>Close</Button>}><span /></Dialog>}
    </>
  );
}

// ───────────────────────── People leaving ─────────────────────────

interface ExitRow { id: string; status: string; pending: boolean; lastWorkingDay: string; dueDate: string; paidAt: string | null; employee: { id: string; code: string; name: string; position: string }; tasks: number; tasksDone: number; letters: string[] }

/** On the employee list: everyone whose exit still needs something. Hidden when there is no one. */
export function LeavingCard() {
  const q = useQuery({ queryKey: ['exits'], queryFn: () => api.get<ExitRow[]>('/hr/exits') });
  const rows = q.data?.filter((x) => x.pending) ?? [];
  if (!rows.length) return null;
  const today = toDateInput(new Date());
  return (
    <Card className="mb-6"><CardHeader title="Leaving" />
      <Table><THead><tr><TH>Employee</TH><TH>Last working day</TH><TH>Checklist</TH><TH>Pay by</TH><TH>Next step</TH></tr></THead><TBody>
        {rows.map((x) => {
          const late = !x.paidAt && x.dueDate.slice(0, 10) < today;
          const next = x.status === 'OPEN' ? (x.lastWorkingDay.slice(0, 10) > today ? 'On notice' : 'Approve settlement') : !x.paidAt && !x.letters.length ? 'Pay and issue letter' : !x.paidAt ? 'Pay settlement' : 'Issue letter';
          return (
            <TR key={x.id}><TD><Link to={`/employees/${x.employee.id}?tab=exit`} className="font-medium hover:underline">{x.employee.name}</Link><p className="text-xs text-muted">{x.employee.code} · {x.employee.position}</p></TD>
              <TD className="whitespace-nowrap">{fmtDate(x.lastWorkingDay)}</TD><TD className="tabular-nums">{x.tasksDone}/{x.tasks}</TD>
              <TD className={cn('whitespace-nowrap', late && 'font-medium text-red-600')}>{x.paidAt ? 'Paid' : fmtDate(x.dueDate)}{late && ' (late)'}</TD><TD>{next}</TD></TR>
          );
        })}
      </TBody></Table>
    </Card>
  );
}

// ───────────────────────── Exit tab ─────────────────────────

interface Calc { dayRate: number; earnings: [string, number][]; deductions: [string, number][]; totalEarnings: number; totalDeductions: number; net: number; salary: { paidDays: number; monthDays: number } | null }
interface Letter { id: string; number: string; kind: string; title: string; issueDate: string; cancelledAt: string | null; cancelReason: string | null; email: EmailState | null }
interface Inputs { includeSalary: boolean; lopDays: string; overtime: string; bonus: string; tdsOverride: string | null; leaveDays: string; noticeDays: string; dayRate: string | null; gratuity: string; otherEarning: string; otherEarningLabel: string | null; advance: string; otherDeduction: string; otherDeductionLabel: string | null }
interface Exit {
  id: string; status: 'OPEN' | 'APPROVED'; type: string; noticeDate: string | null; lastWorkingDay: string; reason: string | null; dueDate: string; today: string;
  approvedAt: string | null; overrideReason: string | null; reopenReason: string | null; paidAt: string | null; paymentReference: string | null; service: { years: number; months: number };
  employee: { id: string; name: string; personalEmail: string | null; officeEmail: string | null };
  tasks: { id: string; label: string; doneAt: string | null; doneBy: string | null }[]; letters: Letter[]; settlementEmail: EmailState | null;
  settlement: { inputs: Inputs; leaveDays: number; calc: Calc; warnings: string[]; salarySource: 'SETTLEMENT' | 'PAID' | 'PAYROLL' | 'NONE' | null } | null;
}

export function ExitTab({ e }: { e: Employee }) {
  const [starting, setStarting] = useState(false);
  if (e.exit) return <ExitView key={e.exit.id} id={e.exit.id} employeeId={e.id} />;
  return (
    <Card>
      <EmptyState icon={<FileText />} title={e.status === 'RELIEVED' ? 'No exit record' : `${e.name} is not leaving`}
        description={e.status === 'RELIEVED' ? 'Add one to work out a settlement or issue a letter.' : 'Record a resignation to start the checklist, final settlement and letter.'}
        action={<Button onClick={() => setStarting(true)}><Plus /> Record exit</Button>} />
      {starting && <DetailsDialog employeeId={e.id} lastDay={e.lastWorkingDay} onClose={() => setStarting(false)} />}
    </Card>
  );
}

const keysOf = (employeeId: string) => [['employee', employeeId], ['exits'], ['exit'], ['/employees'], ['payroll-run'], ['payroll-runs']];
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

function ExitView({ id, employeeId }: { id: string; employeeId: string }) {
  const { can } = useAuth();
  const q = useQuery({ queryKey: ['exit', id], queryFn: () => api.get<Exit>(`/hr/exits/${id}`) });
  const [dialog, setDialog] = useState<'edit' | 'withdraw' | 'approve' | 'reopen' | 'paid' | 'letter' | null>(null);
  const [task, setTask] = useState('');
  const [reason, setReason] = useState('');
  const [paid, setPaid] = useState({ paidAt: toDateInput(new Date()), reference: '' });
  const [cancelling, setCancelling] = useState<Letter | null>(null);
  const close = () => setDialog(null);
  const show = (d: NonNullable<typeof dialog>) => { setReason(''); setDialog(d); };
  const opts = { invalidate: keysOf(employeeId), onSuccess: close };
  const add = useAction(() => api.post(`/hr/exits/${id}/tasks`, { label: task }), { invalidate: keysOf(employeeId), onSuccess: () => setTask('') });
  const tick = useAction((t: { id: string; done: boolean }) => api.patch(`/hr/exits/${id}/tasks/${t.id}`, { done: t.done }), { invalidate: keysOf(employeeId) });
  const drop = useAction((t: string) => api.delete(`/hr/exits/${id}/tasks/${t}`), { invalidate: keysOf(employeeId) });
  const withdraw = useAction(() => api.post(`/hr/exits/${id}/withdraw`), { ...opts, success: 'Exit withdrawn' });
  const approve = useAction(() => api.post(`/hr/exits/${id}/approve`, { net: q.data?.settlement?.calc.net, reason: reason || undefined }), { ...opts, success: 'Approved. The status is now Relieved.' });
  const reopen = useAction(() => api.post(`/hr/exits/${id}/reopen`, { reason }), { ...opts, success: 'Exit reopened' });
  const markPaid = useAction(() => api.post(`/hr/exits/${id}/paid`, paid), { ...opts, success: 'Marked as paid' });
  const cancel = useAction(() => api.post(`/hr/letters/${cancelling?.id}/cancel`, { reason }), { invalidate: keysOf(employeeId), success: 'Letter cancelled', onSuccess: () => setCancelling(null) });
  if (q.isLoading) return <Card><LoadingBlock rows={6} /></Card>;
  if (q.error || !q.data) return <Card><ErrorState error={q.error} onRetry={q.refetch} /></Card>;
  const x = q.data; const s = x.settlement;
  const open = x.status === 'OPEN';
  const left = x.tasks.filter((t) => !t.doneAt).length;
  const early = x.lastWorkingDay > x.today;
  const late = !x.paidAt && x.dueDate < x.today && s?.calc.net !== 0;
  const live = x.letters.filter((l) => !l.cancelledAt);
  const email = x.employee.personalEmail ?? x.employee.officeEmail;
  const mailProps = { to: email, name: x.employee.name, invalidate: [['exit', id]] };
  const reasonDialog = (title: string, description: string, label: string, run: () => void, loading: boolean, onClose: () => void) => (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={title} description={description} size="sm" footer={<><Button variant="secondary" onClick={onClose}>Close</Button><Button onClick={run} loading={loading} disabled={reason.trim().length < 3}>{label}</Button></>}>
      <Field label="Reason" required htmlFor="exit-reason"><Textarea id="exit-reason" value={reason} onChange={(ev) => setReason(ev.target.value)} maxLength={500} /></Field>
    </Dialog>
  );

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title={<span className="flex items-center gap-2">{TYPES[x.type]} <Badge tone={open ? 'amber' : 'green'}>{open ? 'In progress' : 'Approved'}</Badge></span>}
          actions={<>
            {open && <Button size="sm" variant="secondary" onClick={() => show('withdraw')}><Undo2 /> Withdraw</Button>}
            {open && <Button size="sm" variant="secondary" onClick={() => show('edit')}><Pencil /> Edit</Button>}
            {!open && can('payroll.approve') && <Button size="sm" variant="secondary" onClick={() => show('reopen')} disabled={live.length > 0} title={live.length ? 'Cancel the issued letters first' : undefined}><Unlock /> Reopen</Button>}
          </>} />
        <DescList className="p-5" items={[
          [x.type === 'RESIGNATION' ? 'Resignation date' : 'Notice date', x.noticeDate ? fmtDate(x.noticeDate) : null], ['Last working day', fmtDate(x.lastWorkingDay)],
          ['Length of service', [x.service.years && plural(x.service.years, 'year'), plural(x.service.months, 'month')].filter(Boolean).join(' ')],
          ['Pay settlement by', <span key="due" className={cn(late && 'font-medium text-red-600')}>{fmtDate(x.dueDate)}{x.paidAt ? '' : late ? ' (late)' : ''}<span className="block text-xs font-normal text-muted">2 working days after the last one, Sundays skipped</span></span>],
          ['Reason', x.reason], ...(x.overrideReason ? [['Approved without full checklist', x.overrideReason] as [string, string]] : []), ...(open && x.reopenReason ? [['Reopened', x.reopenReason] as [string, string]] : []),
        ]} />
      </Card>

      <Card>
        <CardHeader title="Checklist" description={left ? `${x.tasks.length - left} of ${x.tasks.length} done` : 'Everything is done'} />
        <ul className="divide-y divide-line">
          {x.tasks.map((t) => (
            <li key={t.id} className="flex items-center gap-3 px-5 py-2.5 text-sm">
              {open ? <Checkbox id={t.id} checked={!!t.doneAt} onCheckedChange={(done) => tick.mutate({ id: t.id, done })} /> : t.doneAt ? <CheckCircle2 className="size-4 text-green-600" /> : <X className="size-4 text-red-600" />}
              <label htmlFor={open ? t.id : undefined} className="min-w-0 flex-1">{t.label}{!open && !t.doneAt && ' (not done)'}{t.doneAt && <span className="block text-xs text-muted">{[t.doneBy, fmtDate(t.doneAt)].filter(Boolean).join(', ')}</span>}</label>
              {open && <Button size="icon" variant="ghost" aria-label={`Remove ${t.label}`} onClick={() => drop.mutate(t.id)}><Trash2 /></Button>}
            </li>
          ))}
        </ul>
        {open && <form className="flex gap-2 border-t border-line p-4" onSubmit={(ev) => { ev.preventDefault(); if (task.trim().length > 1) add.mutate(); }}><Input value={task} onChange={(ev) => setTask(ev.target.value)} placeholder="Add an item" aria-label="New checklist item" maxLength={120} /><Button type="submit" variant="secondary" loading={add.isPending} disabled={task.trim().length < 2}><Plus /> Add</Button></form>}
      </Card>

      {!s ? <Card className="p-5 text-sm text-muted">Settlement amounts are visible only to people who may see salaries.</Card> : (
        <Card>
          <CardHeader title={s.calc.net < 0 ? `Employee owes ${inr(-s.calc.net)}` : `Final settlement ${inr(s.calc.net)}`}
            description={x.paidAt ? `${s.calc.net < 0 ? 'Received' : 'Paid'} on ${fmtDate(x.paidAt)}${x.paymentReference ? `, reference ${x.paymentReference}` : ''}` : open ? 'Check the figures, then approve.' : `Approved on ${fmtDate(x.approvedAt)}`}
            actions={<>
              <Button size="sm" variant="secondary" onClick={() => api.download(`/hr/exits/${id}/settlement/pdf`, '', undefined, true)}><FileText /> {open ? 'Draft PDF' : 'PDF'}</Button>
              {!open && can('payroll.manage') && <EmailButton {...mailProps} path={`/hr/exits/${id}/settlement/email`} what="the final settlement" />}
              {!open && !x.paidAt && s.calc.net !== 0 && can('payroll.manage') && <Button size="sm" onClick={() => show('paid')}><CheckCircle2 /> {s.calc.net < 0 ? 'Mark as received' : 'Mark as paid'}</Button>}
              {open && can('payroll.approve') && <Button size="sm" disabled={early} title={early ? 'After the last working day' : undefined} onClick={() => show('approve')}><Lock /> Approve</Button>}
            </>} />
          {!open && <EmailNote email={x.settlementEmail} className="px-5 pt-3" />}
          {open && can('payroll.manage') && <SettlementForm key={JSON.stringify(s.inputs)} id={id} s={s} />}
          <Figures s={s} month={x.lastWorkingDay} />
          {open && early && <p className="px-5 pb-5 text-sm text-muted">It can be approved from {fmtDate(x.lastWorkingDay)}.</p>}
          {open && !can('payroll.approve') && !early && <p className="px-5 pb-5 text-sm text-muted">An owner or admin approves it.</p>}
        </Card>
      )}

      <Card>
        <CardHeader title="Letters" description={open ? 'Available once the exit is approved.' : undefined} actions={!open && <Button size="sm" onClick={() => show('letter')}><Plus /> Issue letter</Button>} />
        {x.letters.length > 0 && (
          <ul className="divide-y divide-line">{x.letters.map((l) => (
            <li key={l.id} className="flex flex-wrap items-center gap-3 px-5 py-3 text-sm"><div className="min-w-60 flex-1"><span className={cn('font-medium', l.cancelledAt && 'line-through')}>{l.number}</span><p className="text-xs text-muted">{l.title}, {fmtDate(l.issueDate)}</p>{l.cancelledAt ? <p className="text-xs text-red-600">Cancelled: {l.cancelReason}</p> : <EmailNote email={l.email} />}</div>
              <span className="flex flex-wrap gap-2"><Button size="sm" variant="secondary" onClick={() => api.download(`/hr/letters/${l.id}/pdf`, '', undefined, true)}><FileText /> PDF</Button>
                {!l.cancelledAt && <><EmailButton {...mailProps} path={`/hr/letters/${l.id}/email`} what={l.number} /><Button size="sm" variant="ghost" onClick={() => { setReason(''); setCancelling(l); }}>Cancel letter</Button></>}</span></li>
          ))}</ul>
        )}
        {!open && !x.letters.length && <EmptyState title="No letter issued yet" />}
      </Card>

      {dialog === 'edit' && <DetailsDialog employeeId={employeeId} exit={x} onClose={close} />}
      {dialog === 'letter' && <LetterDialog id={id} employeeId={employeeId} issued={live.map((l) => l.kind)} onClose={close} />}
      {dialog === 'reopen' && reasonDialog('Reopen this exit?', 'The settlement can be changed again and needs a new approval. A recorded payment is cleared.', 'Reopen', () => reopen.mutate(), reopen.isPending, close)}
      {cancelling && reasonDialog(`Cancel ${cancelling.number}?`, 'Its PDF is marked Cancelled and stays on record. A new letter gets a new number.', 'Cancel letter', () => cancel.mutate(), cancel.isPending, () => setCancelling(null))}
      <ConfirmDialog open={dialog === 'withdraw'} onOpenChange={(v) => !v && close()} title="Withdraw this exit?" confirmLabel="Withdraw" loading={withdraw.isPending} onConfirm={() => withdraw.mutate()} description="The employee returns to the earlier status and last working day. The checklist and settlement entries are dropped." />
      <Dialog open={dialog === 'approve'} onOpenChange={(v) => !v && close()} title={`Approve ${inr(s?.calc.net ?? 0)}?`} size="sm" description="The figures are locked, the status becomes Relieved, and letters can be issued."
        footer={<><Button variant="secondary" onClick={close}>Cancel</Button><Button onClick={() => approve.mutate(undefined, { onError: () => void q.refetch() })} loading={approve.isPending} disabled={left > 0 && reason.trim().length < 3}>Approve</Button></>}>
        {left > 0 ? <Field label={`${plural(left, 'checklist item')} not done. Why continue?`} required htmlFor="override"><Textarea id="override" value={reason} onChange={(ev) => setReason(ev.target.value)} maxLength={500} /></Field> : <p className="text-sm text-slate-600">The checklist is complete.</p>}
        {!!s?.warnings.length && <p className="mt-3 text-sm text-amber-700">{plural(s.warnings.length, 'warning')} on the settlement. Check {s.warnings.length === 1 ? 'it' : 'them'} first.</p>}
      </Dialog>
      <Dialog open={dialog === 'paid'} onOpenChange={(v) => !v && close()} title={(s?.calc.net ?? 0) < 0 ? 'Mark as received' : 'Mark as paid'} description="Records the payment only. The money moves through your bank." size="sm"
        footer={<><Button variant="secondary" onClick={close}>Cancel</Button><Button onClick={() => markPaid.mutate()} loading={markPaid.isPending} disabled={!paid.paidAt}>Save</Button></>}>
        <div className="space-y-4"><Field label="Payment date" required htmlFor="exitPaid"><Input id="exitPaid" type="date" value={paid.paidAt} onChange={(ev) => setPaid({ ...paid, paidAt: ev.target.value })} /></Field><Field label="Bank reference" htmlFor="exitRef"><Input id="exitRef" value={paid.reference} onChange={(ev) => setPaid({ ...paid, reference: ev.target.value })} maxLength={120} /></Field></div>
      </Dialog>
    </div>
  );
}

function Figures({ s, month }: { s: NonNullable<Exit['settlement']>; month: string }) {
  const c = s.calc;
  const label = new Date(month).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const list = (title: string, rows: [string, number][], total: number) => (
    <div><p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">{title}</p>
      {rows.map(([l, v]) => <div key={l} className="flex justify-between gap-4 py-1.5 text-sm"><span className="text-slate-600">{l}</span><span className="tabular-nums">{inr(v)}</span></div>)}
      <div className="mt-1 flex justify-between gap-4 border-t border-line pt-2.5 text-sm font-semibold"><span>Total</span><span className="tabular-nums">{inr(total)}</span></div></div>
  );
  const note = c.salary ? `Includes ${label} salary for ${c.salary.paidDays} of ${c.salary.monthDays} days.` : s.salarySource === 'PAID' ? `The ${label} salary is already in an approved payroll, so it is not added again.` : s.salarySource === 'PAYROLL' ? `The ${label} salary is paid through the monthly payroll.` : 'No salary is included.';
  return (
    <div className="space-y-4 p-5">
      <div className="grid gap-x-8 gap-y-5 md:grid-cols-2">{list('Payable to employee', c.earnings, c.totalEarnings)}{list('Deductions', c.deductions, c.totalDeductions)}</div>
      <p className="text-sm text-muted">{note}</p>
      {s.warnings.length > 0 && <ul className="space-y-1 rounded-lg bg-amber-50 p-3 text-sm text-amber-700">{s.warnings.map((w) => <li key={w} className="flex gap-2"><AlertTriangle className="mt-0.5 size-4 shrink-0" />{w}</li>)}</ul>}
    </div>
  );
}

function SettlementForm({ id, s }: { id: string; s: NonNullable<Exit['settlement']> }) {
  const n = (v: string | null) => (Number(v) ? String(Number(v)) : '');
  const i = s.inputs;
  const [f, setF] = useState({
    leaveDays: n(i.leaveDays), noticeDays: n(i.noticeDays), dayRate: n(i.dayRate), gratuity: n(i.gratuity), advance: n(i.advance), otherEarning: n(i.otherEarning), otherEarningLabel: i.otherEarningLabel ?? '',
    otherDeduction: n(i.otherDeduction), otherDeductionLabel: i.otherDeductionLabel ?? '', lopDays: n(i.lopDays), overtime: n(i.overtime), bonus: n(i.bonus), tdsOverride: i.tdsOverride === null ? '' : String(Number(i.tdsOverride)),
  });
  const [withSalary, setWithSalary] = useState(i.includeSalary);
  const [dirty, setDirty] = useState(false);
  const save = useAction(() => {
    const { dayRate, tdsOverride, otherEarningLabel, otherDeductionLabel, ...amounts } = f;
    return api.patch(`/hr/exits/${id}/settlement`, { ...Object.fromEntries(Object.entries(amounts).map(([k, v]) => [k, Number(v) || 0])), dayRate, tdsOverride, otherEarningLabel, otherDeductionLabel, includeSalary: withSalary });
  }, { success: 'Settlement updated', invalidate: [['exit', id]], onSuccess: () => setDirty(false) });
  const input = (k: keyof typeof f, label: string, hint?: string, extra: object = { type: 'number', min: 0 }) => <Field label={label} hint={hint} htmlFor={`s-${k}`}><Input id={`s-${k}`} value={f[k]} onChange={(ev) => { setF({ ...f, [k]: ev.target.value }); setDirty(true); }} {...extra} /></Field>;
  const day = { type: 'number', min: 0, max: 365, step: 0.5 };
  return (
    <form className="space-y-4 border-b border-line p-5" onSubmit={(ev) => { ev.preventDefault(); save.mutate(); }}>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {input('leaveDays', 'Unused leave to pay (days)', undefined, day)}{input('noticeDays', 'Notice not served (days)', 'Deducted', day)}{input('dayRate', 'Amount for one day (₹)', f.dayRate ? undefined : `Empty: ${inr(s.calc.dayRate)} from gross`, { type: 'number', min: 0, step: 0.01 })}
        {input('advance', 'Advance to recover (₹)')}{input('gratuity', 'Gratuity (₹)', 'As advised by your accountant')}<div className="hidden lg:block" />
        {input('otherEarning', 'Other payment (₹)')}{input('otherEarningLabel', 'Other payment for', undefined, { maxLength: 60, placeholder: 'e.g. Travel claim' })}<div className="hidden lg:block" />
        {input('otherDeduction', 'Other deduction (₹)')}{input('otherDeductionLabel', 'Other deduction for', undefined, { maxLength: 60, placeholder: 'e.g. Laptop damage' })}
      </div>
      {s.salarySource !== 'PAID' && <label className="flex items-center gap-2 text-sm"><Switch checked={withSalary} onCheckedChange={(v) => { setWithSalary(v); setDirty(true); }} /> Pay the last month's salary in this settlement</label>}
      {s.salarySource !== 'PAID' && withSalary && <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">{input('lopDays', s.leaveDays ? 'Other unpaid days' : 'Unpaid leave (days)', s.leaveDays ? `${s.leaveDays} from approved leave is already counted` : undefined, { ...day, max: 31 })}{input('overtime', 'Overtime (₹)')}{input('bonus', 'Bonus (₹)')}{input('tdsOverride', 'TDS (₹)', 'Empty: calculated')}</div>}
      <Button type="submit" size="sm" loading={save.isPending} disabled={!dirty}>Save and recalculate</Button>
    </form>
  );
}

function DetailsDialog({ employeeId, exit, lastDay, onClose }: { employeeId: string; exit?: Exit; lastDay?: string | null; onClose: () => void }) {
  const d = (v?: string | null) => v?.slice(0, 10) ?? '';
  const [f, setF] = useState({ type: exit?.type ?? 'RESIGNATION', noticeDate: exit ? d(exit.noticeDate) : lastDay ? '' : toDateInput(new Date()), lastWorkingDay: d(exit?.lastWorkingDay ?? lastDay), reason: exit?.reason ?? '' });
  const save = useAction(() => (exit ? api.patch(`/hr/exits/${exit.id}`, f) : api.post(`/employees/${employeeId}/exit`, f)), { success: exit ? 'Saved' : 'Exit recorded', invalidate: keysOf(employeeId), onSuccess: onClose });
  const set = (k: keyof typeof f) => (ev: { target: { value: string } }) => setF({ ...f, [k]: ev.target.value });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={exit ? 'Edit exit' : 'Record exit'} description={exit ? undefined : 'The status becomes Notice period.'} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => save.mutate()} loading={save.isPending} disabled={!f.lastWorkingDay}>Save</Button></>}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Type" htmlFor="x-type" className="sm:col-span-2"><Select id="x-type" value={f.type} onChange={set('type')}>{Object.entries(TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
        <Field label={f.type === 'RESIGNATION' ? 'Resignation date' : 'Notice date'} htmlFor="x-notice"><Input id="x-notice" type="date" value={f.noticeDate} onChange={set('noticeDate')} /></Field>
        <Field label="Last working day" required htmlFor="x-last"><Input id="x-last" type="date" value={f.lastWorkingDay} onChange={set('lastWorkingDay')} /></Field>
        <Field label="Reason" hint="For your records. It is not printed on the letter." htmlFor="x-reason" className="sm:col-span-2"><Textarea id="x-reason" value={f.reason} onChange={set('reason')} maxLength={1000} /></Field>
      </div>
    </Dialog>
  );
}

function LetterDialog({ id, employeeId, issued, onClose }: { id: string; employeeId: string; issued: string[]; onClose: () => void }) {
  const [kind, setKind] = useState(Object.keys(LETTERS).find((k) => !issued.includes(k)) ?? 'COMBINED');
  const [work, setWork] = useState('');
  const [usedWork, setUsedWork] = useState('');
  const [edited, setEdited] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const draft = useQuery({ queryKey: ['letter-draft', id, kind, usedWork], queryFn: () => api.post<{ body: string }>(`/hr/exits/${id}/letter-draft`, { kind, work: usedWork }) });
  const body = edited ?? draft.data?.body ?? '';
  const issue = useAction(() => api.post<{ number: string }>(`/hr/exits/${id}/letters`, { kind, body }), { success: (r) => `${r.number} issued`, invalidate: keysOf(employeeId), onSuccess: onClose });
  const preview = async () => {
    setOpening(true);
    try { const url = await api.postObjectUrl(`/hr/exits/${id}/letters/preview`, { kind, body }); window.open(url, '_blank', 'noopener'); setTimeout(() => URL.revokeObjectURL(url), 60_000); } catch (e) { toast.error(errorMessage(e)); } finally { setOpening(false); }
  };
  const taken = issued.includes(kind);
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Issue letter" size="lg" description="It gets its own number and today's date. It cannot be changed afterwards."
      footer={<><Button variant="secondary" onClick={onClose}>Close</Button><Button variant="secondary" onClick={preview} loading={opening} disabled={body.trim().length < 20}><FileText /> Preview</Button><Button onClick={() => issue.mutate()} loading={issue.isPending} disabled={taken || body.trim().length < 20}>Issue letter</Button></>}>
      <div className="space-y-4">
        <Field label="Letter" htmlFor="l-kind" error={taken ? 'Already issued. Cancel that letter to issue a corrected one.' : undefined}><Select id="l-kind" value={kind} onChange={(e) => { setKind(e.target.value); setEdited(null); }}>{Object.entries(LETTERS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
        {kind !== 'RELIEVING' && <Field label="Nature of work" hint={'Completes "worked on ..."'} htmlFor="l-work"><Input id="l-work" value={work} onChange={(e) => setWork(e.target.value)} onBlur={() => setUsedWork(work.trim())} placeholder="e.g. client websites and internal tools" maxLength={500} disabled={edited !== null} /></Field>}
        <Field label="Wording" htmlFor="l-body" hint="Leave an empty line between paragraphs."><Textarea id="l-body" rows={14} value={body} onChange={(e) => setEdited(e.target.value)} maxLength={6000} /></Field>
        {draft.error && <p className="text-sm text-red-600">{errorMessage(draft.error)}</p>}
        {edited !== null && <Button size="sm" variant="ghost" onClick={() => setEdited(null)}><Undo2 /> Back to suggested wording</Button>}
      </div>
    </Dialog>
  );
}

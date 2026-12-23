import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { CalendarDays, Download, FileText, Plus } from 'lucide-react';
import { api } from '@/lib/api';
import { useAction } from '@/lib/hooks';
import { cn, fmtDate, inr, titleCase } from '@/lib/utils';
import { Badge, Button, Card, CardHeader, ConfirmDialog, DescList, Dialog, EmptyState, ErrorState, LoadingBlock, PageHeader, StatusBadge } from '@/components/ui';
import { BalanceTable, daysText, LeaveForm, leaveReady, LeaveRequests, leaveSpan, NEW_LEAVE, type Balance, type LeaveInput, type LeaveRow } from './leave';
import { monthName, type PayslipCalc } from './payroll';
import { DeclarationForm, DeclarationView, EMPTY, yearLabel, type Declaration, type TaxData } from './taxDeclaration';

// My HR: a person's own record. The server finds it from the signed-in account.

interface Profile {
  code: string; name: string; status: string; position: string; department: string; manager: string | null; joiningDate: string; lastWorkingDay: string | null; workLocation: string | null;
  mobile: string; personalEmail: string | null; officeEmail: string | null; address: string | null; emergencyName: string | null; emergencyPhone: string | null;
  bankName: string | null; bankAccount: string | null; bankIfsc: string | null; pan: string | null; uan: string | null; esiNumber: string | null;
  holidays: { date: string; name: string }[]; balances: Balance[];
}
const pdf = (path: string) => void api.download(path, '', undefined, true);

export function MyHrHome() {
  const q = useQuery({ queryKey: ['my-hr'], queryFn: () => api.get<Profile>('/my-hr') });
  if (q.isLoading) return <Card><LoadingBlock rows={8} /></Card>;
  if (q.error || !q.data) return <Card><EmptyState title="No employee record here" description={q.error instanceof Error && !/not found/i.test(q.error.message) ? q.error.message : 'Ask HR to give your employee record a login.'} /></Card>;
  const e = q.data;
  return (
    <div className="max-w-5xl space-y-6">
      <PageHeader title={<span className="flex items-center gap-3">{e.name}{e.status !== 'ACTIVE' && <StatusBadge status={e.status} />}</span>} description={`${e.code} · ${e.position}, ${e.department}`}
        actions={<><Button variant="secondary" asChild><Link to="/my-hr/payslips">Salary slips</Link></Button>{e.status !== 'RELIEVED' && <Button asChild><Link to="/my-hr/leave">Request leave</Link></Button>}</>} />
      {e.status !== 'RELIEVED' && <Card><CardHeader title={`Leave in ${new Date().getFullYear()}`} /><BalanceTable list={e.balances} /></Card>}
      {e.holidays.length > 0 && <Card><CardHeader title="Next holidays" /><ul className="divide-y divide-line">{e.holidays.map((h) => <li key={h.date} className="flex gap-4 px-5 py-2.5 text-sm"><span className="w-28 tabular-nums">{fmtDate(h.date)}</span>{h.name}</li>)}</ul></Card>}
      <Card><CardHeader title="Your details" description="Ask HR to correct anything that is wrong." />
        <DescList className="p-5" items={[['Joining date', fmtDate(e.joiningDate)], ['Reports to', e.manager], ...(e.lastWorkingDay ? [['Last working day', fmtDate(e.lastWorkingDay)] as [string, string]] : []), ['Work location', e.workLocation], ['Mobile', e.mobile], ['Personal email', e.personalEmail], ['Office email', e.officeEmail], ['Address', e.address], ['Emergency contact', [e.emergencyName, e.emergencyPhone].filter(Boolean).join(', ') || null], ['Bank', [e.bankName, e.bankAccount].filter(Boolean).join(', ') || null], ['IFSC', e.bankIfsc], ['PAN', e.pan], ['UAN', e.uan], ['ESI number', e.esiNumber]]} /></Card>
    </div>
  );
}

// ── Salary slips ──

interface MySlip { id: string; month: string; status: string; paidAt: string | null; calc: Omit<PayslipCalc, 'cost' | 'employer' | 'warnings'> }

export function MySlips() {
  const q = useQuery({ queryKey: ['my-payslips'], queryFn: () => api.get<MySlip[]>('/my-hr/payslips') });
  const [open, setOpen] = useState<MySlip | null>(null);
  const row = (label: string, v: number, strong = false) => <div key={label} className={cn('flex justify-between gap-4 py-1.5 text-sm', strong && 'mt-1 border-t border-line pt-2.5 font-semibold')}><span className={strong ? '' : 'text-slate-600'}>{label}</span><span className="tabular-nums">{inr(v)}</span></div>;
  const some = (rows: [string, number][]) => rows.filter(([, v]) => v).map(([l, v]) => row(l, v));
  const c = open?.calc;
  return (
    <div className="max-w-3xl">
      <PageHeader title="Salary slips" description="Each month appears here once your company approves it." />
      <Card>{q.isLoading ? <LoadingBlock /> : q.error || !q.data ? <ErrorState error={q.error} onRetry={q.refetch} /> : !q.data.length ? <EmptyState icon={<FileText />} title="No salary slips yet" /> : (
        <ul className="divide-y divide-line">{q.data.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
            <div className="min-w-36 flex-1"><button type="button" className="font-medium hover:underline" onClick={() => setOpen(s)}>{monthName(s.month)}</button><p className="text-xs text-muted">{s.status === 'PAID' ? `Paid on ${fmtDate(s.paidAt)}` : 'Approved, payment not recorded yet'}</p></div>
            <span className="font-semibold tabular-nums">{inr(s.calc.net)}</span>
            <Button size="sm" variant="secondary" onClick={() => pdf(`/my-hr/payslips/${s.id}/pdf`)}><Download /> Slip</Button>
          </li>))}</ul>
      )}</Card>
      <Dialog open={!!open} onOpenChange={(v) => !v && setOpen(null)} title={open ? monthName(open.month) : ''} description={c ? `${c.paidDays} of ${c.monthDays} days paid` : undefined} size="lg" footer={<><Button variant="secondary" onClick={() => setOpen(null)}>Close</Button><Button onClick={() => open && pdf(`/my-hr/payslips/${open.id}/pdf`)}><Download /> Open slip</Button></>}>
        {c && <><div className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
          <div>{row('Basic', c.earnings.basic)}{some([['DA', c.earnings.da], ['HRA', c.earnings.hra], ['Conveyance', c.earnings.conveyance], ['Special allowance', c.earnings.special], ['Overtime', c.earnings.overtime], ['Bonus', c.earnings.bonus]])}{row('Total earnings', c.earnings.total, true)}</div>
          <div>{some([['PF', c.deductions.pf], ['ESI', c.deductions.esi], ['Professional tax', c.deductions.pt], ['TDS', c.deductions.tds], ['Advance', c.deductions.advance], ['Other', c.deductions.other]])}{row('Total deductions', c.deductions.total, true)}{row('Net salary', c.net, true)}</div>
        </div>{c.tax && c.deductions.tds > 0 && <p className="mt-4 text-xs text-muted">Income tax for the year is worked out as {inr(c.tax.yearTax)} in the {c.tax.regime === 'OLD' ? 'old' : 'new'} regime, spread over the months.</p>}</>}
      </Dialog>
    </div>
  );
}

// ── Leave ──

interface MyLeaveData { year: number; today: string; canApply: boolean; balances: Balance[]; types: { id: string; name: string; paid: boolean }[]; requests: LeaveRow[]; holidays: { date: string; name: string }[] }

export function MyLeave() {
  const q = useQuery({ queryKey: ['my-leave'], queryFn: () => api.get<MyLeaveData>('/my-hr/leave') });
  const invalidate = [['my-leave'], ['my-hr']];
  const [form, setForm] = useState<LeaveInput | null>(null);
  const [cancel, setCancel] = useState<LeaveRow | null>(null);
  const send = useAction(() => api.post('/my-hr/leave', { ...form, to: form!.halfDay ? form!.from : form!.to }), { success: 'Request sent', invalidate, onSuccess: () => setForm(null) });
  const drop = useAction((id: string) => api.post(`/my-hr/leave/${id}/cancel`), { success: 'Leave cancelled', invalidate, onSuccess: () => setCancel(null) });
  if (q.isLoading) return <Card><LoadingBlock rows={6} /></Card>;
  if (q.error || !q.data) return <Card><ErrorState error={q.error} onRetry={q.refetch} /></Card>;
  const d = q.data;
  return (
    <div className="max-w-4xl space-y-6">
      <PageHeader title="My leave" description="Your manager or HR approves each request." actions={d.canApply && <Button onClick={() => setForm(NEW_LEAVE)}><Plus /> Request leave</Button>} />
      <Card><CardHeader title={`Balance for ${d.year}`} /><BalanceTable list={d.balances} /></Card>
      <Card><CardHeader title="Requests" />{!d.requests.length ? <EmptyState icon={<CalendarDays />} title="No leave requested yet" /> : (
        <ul className="divide-y divide-line">{d.requests.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
            <div className="min-w-48 flex-1"><p className="font-medium">{leaveSpan(r)}{r.halfDay && ', half day'}</p><p className="text-sm text-slate-600">{r.type}, {daysText(r.days)}</p>{r.decisionNote && <p className="text-sm text-muted">{r.decidedBy}: {r.decisionNote}</p>}</div>
            <StatusBadge status={r.status} />
            {(r.status === 'PENDING' || (r.status === 'APPROVED' && r.from > d.today)) && <Button size="sm" variant="ghost" onClick={() => setCancel(r)}>Cancel leave</Button>}
          </li>))}</ul>
      )}</Card>
      {d.holidays.length > 0 && <Card><CardHeader title={`Holidays in ${d.year}`} /><ul className="grid gap-x-8 p-5 text-sm sm:grid-cols-2">{d.holidays.map((h) => <li key={h.date} className="flex gap-4 py-1.5"><span className="w-28 tabular-nums text-muted">{fmtDate(h.date)}</span>{h.name}</li>)}</ul></Card>}
      <Dialog open={!!form} onOpenChange={(v) => !v && setForm(null)} title="Request leave" description="Weekly offs and holidays are left out where your company does not count them." footer={<><Button variant="secondary" onClick={() => setForm(null)}>Cancel</Button><Button loading={send.isPending} disabled={!form || !leaveReady(form)} onClick={() => send.mutate()}>Send request</Button></>}>
        {form && <LeaveForm types={d.types} value={form} onChange={setForm} />}
      </Dialog>
      <ConfirmDialog open={!!cancel} onOpenChange={(v) => !v && setCancel(null)} title="Cancel this leave?" confirmLabel="Cancel leave" danger loading={drop.isPending} onConfirm={() => cancel && drop.mutate(cancel.id)} description={cancel ? `${cancel.type}, ${leaveSpan(cancel)}` : ''} />
    </div>
  );
}

export function MyTeam() {
  const q = useQuery({ queryKey: ['my-team'], queryFn: () => api.get<LeaveRow[]>('/my-hr/team') });
  return (
    <div className="max-w-4xl"><PageHeader title="Team leave" description="Requests from the people who report to you." />
      <Card>{q.isLoading ? <LoadingBlock /> : q.error || !q.data ? <ErrorState error={q.error} onRetry={q.refetch} /> : !q.data.length ? <EmptyState icon={<CalendarDays />} title="No requests yet" /> : <LeaveRequests rows={[...q.data].sort((a, b) => Number(b.status === 'PENDING') - Number(a.status === 'PENDING'))} path="/my-hr/team" invalidate={[['my-team']]} />}</Card></div>
  );
}

// ── Letters and settlement ──

export function MyDocuments() {
  const q = useQuery({ queryKey: ['my-documents'], queryFn: () => api.get<{ letters: { id: string; number: string; title: string; issueDate: string }[]; settlement: { lastWorkingDay: string; approvedAt: string; paidAt: string | null } | null }>('/my-hr/documents') });
  const row = (key: string, title: string, note: string, path: string) => <li key={key} className="flex flex-wrap items-center gap-3 px-5 py-3.5"><div className="min-w-48 flex-1"><p className="font-medium">{title}</p><p className="text-sm text-muted">{note}</p></div><Button size="sm" variant="secondary" onClick={() => pdf(path)}><Download /> Open</Button></li>;
  return (
    <div className="max-w-3xl"><PageHeader title="My documents" description="Letters and the final settlement your company issued to you." />
      <Card>{q.isLoading ? <LoadingBlock /> : q.error || !q.data ? <ErrorState error={q.error} onRetry={q.refetch} /> : !q.data.letters.length && !q.data.settlement ? <EmptyState icon={<FileText />} title="Nothing issued yet" description="Salary slips have their own page." /> : (
        <ul className="divide-y divide-line">{q.data.letters.map((l) => row(l.id, titleCase(l.title), `${l.number}, issued on ${fmtDate(l.issueDate)}`, `/my-hr/letters/${l.id}/pdf`))}
          {q.data.settlement && row('settlement', 'Final settlement', q.data.settlement.paidAt ? `Paid on ${fmtDate(q.data.settlement.paidAt)}` : `Approved on ${fmtDate(q.data.settlement.approvedAt)}`, '/my-hr/settlement/pdf')}</ul>
      )}</Card></div>
  );
}

// ── Tax ──

export function MyTax() {
  const q = useQuery({ queryKey: ['my-tax'], queryFn: () => api.get<TaxData & { canEdit: boolean; estimate: ({ month: string } & Partial<NonNullable<PayslipCalc['tax']>>) | null }>('/my-hr/tax') });
  const [f, setF] = useState<Declaration>(EMPTY);
  useEffect(() => { if (q.data) setF(q.data.submitted ?? q.data.accepted ?? EMPTY); }, [q.data]);
  const send = useAction(() => api.put('/my-hr/tax', { ...f, year: q.data!.year }), { success: 'Declaration sent to HR', invalidate: [['my-tax']] });
  if (q.isLoading) return <Card><LoadingBlock rows={6} /></Card>;
  if (q.error || !q.data) return <Card><ErrorState error={q.error} onRetry={q.refetch} /></Card>;
  const d = q.data;
  return (
    <div className="max-w-4xl space-y-6">
      <PageHeader title="Tax declaration" description={yearLabel(d.year)} />
      {d.note && <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-700">HR: {d.note}</p>}
      <Card><CardHeader title="Used for your TDS now" actions={d.submittedAt && <Badge tone="amber">New declaration waiting for HR</Badge>} />
        <div className="space-y-3 p-5">{d.accepted ? <DeclarationView d={d.accepted} /> : <p className="text-sm">New regime, because no declaration has been accepted.</p>}
          {d.estimate?.yearTax !== undefined && <p className="text-sm text-muted">In {monthName(d.estimate.month)}, the tax for the whole year was estimated at {inr(d.estimate.yearTax)}.</p>}</div></Card>
      {d.canEdit && <Card><CardHeader title="Change your declaration" description="HR checks your proofs first. The TDS changes from the next payroll after that." />
        <form className="space-y-5 p-5" onSubmit={(e) => { e.preventDefault(); send.mutate(); }}><DeclarationForm value={f} onChange={setF} /><p className="text-xs text-muted">Which regime costs you less depends on your deductions. Ask a tax adviser if you are not sure.</p><Button type="submit" loading={send.isPending}>Send to HR</Button></form></Card>}
    </div>
  );
}

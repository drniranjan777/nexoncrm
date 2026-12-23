import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CalendarDays, Plus, Trash2 } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useAction } from '@/lib/hooks';
import { cn, fmtDate, toDateInput } from '@/lib/utils';
import {
  Badge, Button, Card, CardHeader, ConfirmDialog, Dialog, EmptyState, ErrorState, Field, Input, LoadingBlock, PageHeader, Select, StatusBadge, Switch, Table, Tabs, TabsContent, TabsList, TabsTrigger, TBody, TD, TH, THead, Textarea, Toolbar,
} from '@/components/ui';

export interface LeaveRow { id: string; employee: { id: string; code: string; name: string }; type: string; paid: boolean; from: string; to: string; halfDay: boolean; days: number; reason: string | null; status: string; decidedBy: string | null; decisionNote: string | null }
export interface Balance { typeId: string; name: string; paid: boolean; allowance: number | null; adjustment: number; used: number; pending: number; left: number | null }

export const daysText = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
export const leaveSpan = (r: { from: string; to: string }) => (r.from === r.to ? fmtDate(r.from) : `${fmtDate(r.from)} to ${fmtDate(r.to)}`);

/** Requests with approve and reject, used by HR and by reporting managers. */
export function LeaveRequests({ rows, path, invalidate, onCancel }: { rows: LeaveRow[]; path: string; invalidate: unknown[][]; onCancel?: (r: LeaveRow) => void }) {
  const [reject, setReject] = useState<LeaveRow | null>(null);
  const [note, setNote] = useState('');
  const decide = useAction((v: { id: string; approve: boolean; note?: string }) => api.post(`${path}/${v.id}/decide`, { approve: v.approve, note: v.note }), { success: 'Saved. The employee is notified.', invalidate, onSuccess: () => setReject(null) });
  return (
    <>
      <ul className="divide-y divide-line">
        {rows.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center gap-x-6 gap-y-3 px-5 py-4">
            <div className="min-w-48 flex-1"><p className="font-medium">{r.employee.name} <span className="text-xs font-normal text-muted">{r.employee.code}</span></p>
              <p className="text-sm text-slate-600">{r.type}, {leaveSpan(r)}{r.halfDay && ', half day'}</p>{r.reason && <p className="mt-0.5 text-sm text-muted">{r.reason}</p>}</div>
            <div className="text-sm"><p className="tabular-nums">{daysText(r.days)}{!r.paid && <Badge tone="amber" className="ml-2">Unpaid</Badge>}</p></div>
            <div className="flex items-center gap-2">
              {r.status === 'PENDING' ? <><Button size="sm" variant="secondary" onClick={() => { setNote(''); setReject(r); }}>Reject</Button><Button size="sm" loading={decide.isPending && decide.variables?.id === r.id} onClick={() => decide.mutate({ id: r.id, approve: true })}>Approve</Button></>
                : <div className="text-right"><StatusBadge status={r.status} />{r.decidedBy && r.status !== 'CANCELLED' && <p className="mt-0.5 text-xs text-muted">by {r.decidedBy}</p>}</div>}
              {onCancel && r.status === 'APPROVED' && <Button size="sm" variant="ghost" onClick={() => onCancel(r)}>Cancel leave</Button>}
            </div>
          </li>
        ))}
      </ul>
      <Dialog open={!!reject} onOpenChange={(v) => !v && setReject(null)} title={`Reject the leave of ${reject?.employee.name ?? ''}?`} size="sm" footer={<><Button variant="secondary" onClick={() => setReject(null)}>Cancel</Button><Button loading={decide.isPending} disabled={note.trim().length < 2} onClick={() => reject && decide.mutate({ id: reject.id, approve: false, note })}>Reject</Button></>}>
        <Field label="Reason for the employee" required htmlFor="lnote"><Textarea id="lnote" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>
      </Dialog>
    </>
  );
}

/** Fields of a leave request. */
export function LeaveForm({ types, value, onChange }: { types: { id: string; name: string; paid: boolean }[]; value: LeaveInput; onChange: (v: LeaveInput) => void }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Leave type" required htmlFor="l-type" className="sm:col-span-2" hint={types.find((t) => t.id === value.typeId)?.paid === false ? 'These days are taken off the salary' : undefined}><Select id="l-type" value={value.typeId} onChange={(e) => onChange({ ...value, typeId: e.target.value })}><option value="">Select type</option>{types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</Select></Field>
      <Field label="First day" required htmlFor="l-from"><Input id="l-from" type="date" value={value.from} onChange={(e) => onChange({ ...value, from: e.target.value, to: !value.to || value.to < e.target.value || value.halfDay ? e.target.value : value.to })} /></Field>
      <Field label="Last day" required htmlFor="l-to"><Input id="l-to" type="date" min={value.from} value={value.halfDay ? value.from : value.to} disabled={value.halfDay} onChange={(e) => onChange({ ...value, to: e.target.value })} /></Field>
      <label className="flex items-center gap-2 text-sm sm:col-span-2"><Switch checked={value.halfDay} onCheckedChange={(halfDay) => onChange({ ...value, halfDay, to: halfDay ? value.from : value.to })} /> Half day</label>
      <Field label="Reason" htmlFor="l-reason" className="sm:col-span-2"><Textarea id="l-reason" value={value.reason} maxLength={500} onChange={(e) => onChange({ ...value, reason: e.target.value })} /></Field>
    </div>
  );
}
export interface LeaveInput { typeId: string; from: string; to: string; halfDay: boolean; reason: string }
export const NEW_LEAVE: LeaveInput = { typeId: '', from: '', to: '', halfDay: false, reason: '' };
export const leaveReady = (v: LeaveInput) => !!v.typeId && !!v.from && (v.halfDay || !!v.to);

interface LeaveType { id: string; name: string; paid: boolean; daysPerYear: number | null; countOffDays: boolean; isActive: boolean; used: boolean }
interface Settings { types: LeaveType[]; holidays: { id: string; date: string; name: string }[]; weeklyOff: number[] }
const useSettings = () => useQuery({ queryKey: ['leave-settings'], queryFn: () => api.get<Settings>('/hr/leave/settings') });

export function LeavePage() {
  const { can } = useAuth();
  if (!can('employees.manage')) return <Card><EmptyState title="Only HR can open this page" /></Card>;
  return (
    <div className="max-w-5xl">
      <PageHeader title="Leave" description="Approved unpaid leave is taken off that month's salary automatically." />
      <Tabs defaultValue="requests"><TabsList><TabsTrigger value="requests">Requests</TabsTrigger><TabsTrigger value="balances">Balances</TabsTrigger><TabsTrigger value="setup">Leave types and holidays</TabsTrigger></TabsList>
        <TabsContent value="requests"><Requests /></TabsContent><TabsContent value="balances"><Balances /></TabsContent><TabsContent value="setup"><Setup /></TabsContent></Tabs>
    </div>
  );
}

const useEmployees = () => useQuery({ queryKey: ['employees-options'], queryFn: () => api.get<{ id: string; code: string; name: string }[]>('/employees/options') });
const keys = [['leave-requests'], ['leave-balances']];

function Requests() {
  const [status, setStatus] = useState('PENDING');
  const q = useQuery({ queryKey: ['leave-requests', status], queryFn: () => api.get<LeaveRow[]>('/hr/leave/requests', { status }) });
  const settings = useSettings();
  const people = useEmployees();
  const [add, setAdd] = useState<(LeaveInput & { employeeId: string }) | null>(null);
  const [cancel, setCancel] = useState<LeaveRow | null>(null);
  const save = useAction(() => api.post('/hr/leave/requests', { ...add, to: add!.halfDay ? add!.from : add!.to }), { success: 'Leave added', invalidate: keys, onSuccess: () => setAdd(null) });
  const drop = useAction((id: string) => api.post(`/hr/leave/requests/${id}/cancel`), { success: 'Leave cancelled', invalidate: keys, onSuccess: () => setCancel(null) });
  return (
    <Card>
      <Toolbar><Select aria-label="Status" className="w-44" value={status} onChange={(e) => setStatus(e.target.value)}><option value="PENDING">Waiting</option><option value="APPROVED">Approved</option><option value="REJECTED">Rejected</option><option value="CANCELLED">Cancelled</option><option value="">All</option></Select>
        <Button className="ml-auto" onClick={() => setAdd({ ...NEW_LEAVE, employeeId: '' })}><Plus /> Add leave</Button></Toolbar>
      {q.isLoading ? <LoadingBlock /> : q.error || !q.data ? <ErrorState error={q.error} onRetry={q.refetch} /> : !q.data.length ? <EmptyState icon={<CalendarDays />} title={status === 'PENDING' ? 'No requests are waiting' : 'Nothing here'} description={status === 'PENDING' ? 'Employees with a login send requests here. You can also add leave for them.' : undefined} />
        : <LeaveRequests rows={q.data} path="/hr/leave/requests" invalidate={keys} onCancel={setCancel} />}
      <Dialog open={!!add} onOpenChange={(v) => !v && setAdd(null)} title="Add leave" description="It is approved straight away." footer={<><Button variant="secondary" onClick={() => setAdd(null)}>Cancel</Button><Button loading={save.isPending} disabled={!add?.employeeId || !leaveReady(add)} onClick={() => save.mutate()}>Add leave</Button></>}>
        {add && <div className="space-y-4"><Field label="Employee" required htmlFor="l-emp"><Select id="l-emp" value={add.employeeId} onChange={(e) => setAdd({ ...add, employeeId: e.target.value })}><option value="">Select employee</option>{people.data?.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.code})</option>)}</Select></Field>
          <LeaveForm types={settings.data?.types.filter((t) => t.isActive) ?? []} value={add} onChange={(v) => setAdd({ ...add, ...v })} /></div>}
      </Dialog>
      <ConfirmDialog open={!!cancel} onOpenChange={(v) => !v && setCancel(null)} title="Cancel this leave?" danger confirmLabel="Cancel leave" loading={drop.isPending} onConfirm={() => cancel && drop.mutate(cancel.id)} description={cancel ? `${cancel.employee.name}, ${cancel.type}, ${leaveSpan(cancel)}. The days go back to their balance.` : ''} />
    </Card>
  );
}

function Balances() {
  const people = useEmployees();
  const [id, setId] = useState('');
  const [year, setYear] = useState(new Date().getFullYear());
  const [adjust, setAdjust] = useState<{ b: Balance; days: string; note: string } | null>(null);
  const q = useQuery({ queryKey: ['leave-balances', id, year], enabled: !!id, queryFn: () => api.get<{ balances: Balance[] }>(`/hr/leave/balances/${id}`, { year }) });
  const save = useAction(() => api.put(`/hr/leave/balances/${id}`, { typeId: adjust!.b.typeId, year, days: Number(adjust!.days) || 0, note: adjust!.note }), { success: 'Balance updated', invalidate: [['leave-balances']], onSuccess: () => setAdjust(null) });
  return (
    <Card>
      <Toolbar><Select aria-label="Employee" className="w-full sm:w-72" value={id} onChange={(e) => setId(e.target.value)}><option value="">Select employee</option>{people.data?.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.code})</option>)}</Select>
        <Select aria-label="Year" className="w-28" value={year} onChange={(e) => setYear(Number(e.target.value))}>{[-1, 0, 1].map((d) => new Date().getFullYear() + d).map((y) => <option key={y}>{y}</option>)}</Select></Toolbar>
      {!id ? <EmptyState title="Choose an employee" /> : q.isLoading ? <LoadingBlock /> : q.error || !q.data ? <ErrorState error={q.error} onRetry={q.refetch} /> : <BalanceTable list={q.data.balances} action={(b) => b.allowance !== null && <Button size="sm" variant="ghost" onClick={() => setAdjust({ b, days: b.adjustment ? String(b.adjustment) : '', note: '' })}>Adjust</Button>} />}
      <Dialog open={!!adjust} onOpenChange={(v) => !v && setAdjust(null)} title={`Adjust ${adjust?.b.name ?? ''} for ${year}`} size="sm" footer={<><Button variant="secondary" onClick={() => setAdjust(null)}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Save</Button></>}>
        {adjust && <div className="space-y-4"><Field label="Extra days" htmlFor="a-days" hint="On top of the yearly allowance, e.g. carried forward. Use a minus to take days off."><Input id="a-days" type="number" step={0.5} value={adjust.days} onChange={(e) => setAdjust({ ...adjust, days: e.target.value })} /></Field><Field label="Note" htmlFor="a-note"><Input id="a-note" value={adjust.note} maxLength={200} onChange={(e) => setAdjust({ ...adjust, note: e.target.value })} /></Field></div>}
      </Dialog>
    </Card>
  );
}

export function BalanceTable({ list, action }: { list: Balance[]; action?: (b: Balance) => React.ReactNode }) {
  const v = (n: number | null) => (n === null ? '—' : n);
  return (
    <Table><THead><tr><TH>Leave type</TH><TH className="text-right">Left</TH><TH className="text-right">Allowance</TH><TH className="text-right">Taken</TH><TH className="text-right">Waiting</TH>{action && <TH />}</tr></THead><TBody>
      {list.map((b) => <tr key={b.typeId}><TD className="font-medium">{b.name}{!b.paid && <Badge tone="amber" className="ml-2">Unpaid</Badge>}</TD><TD className={cn('text-right font-semibold tabular-nums', b.left !== null && b.left < 0 && 'text-red-600')}>{v(b.left)}</TD><TD className="text-right tabular-nums">{b.allowance === null ? 'No limit' : b.allowance + b.adjustment}</TD><TD className="text-right tabular-nums">{b.used}</TD><TD className="text-right tabular-nums">{b.pending}</TD>{action && <TD className="text-right">{action(b)}</TD>}</tr>)}
    </TBody></Table>
  );
}

const WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function Setup() {
  const q = useSettings();
  const invalidate = [['leave-settings'], ['leave-balances']];
  const [type, setType] = useState<(Omit<LeaveType, 'id' | 'daysPerYear' | 'used'> & { id?: string; daysPerYear: string; used: boolean }) | null>(null);
  const [holiday, setHoliday] = useState({ date: '', name: '' });
  const saveType = useAction(() => { const { id, daysPerYear, used: _u, ...t } = type!; const body = { ...t, daysPerYear: t.paid && daysPerYear !== '' ? Number(daysPerYear) : null }; return id ? api.patch(`/hr/leave/types/${id}`, body) : api.post('/hr/leave/types', body); }, { success: 'Leave type saved', invalidate, onSuccess: () => setType(null) });
  const removeType = useAction((id: string) => api.delete(`/hr/leave/types/${id}`), { success: 'Leave type removed', invalidate, onSuccess: () => setType(null) });
  const week = useAction((days: number[]) => api.put('/hr/leave/weekly-off', { days }), { success: 'Weekly offs saved', invalidate });
  const addHoliday = useAction(() => api.post('/hr/leave/holidays', holiday), { success: 'Holiday added', invalidate, onSuccess: () => setHoliday({ date: '', name: '' }) });
  const removeHoliday = useAction((id: string) => api.delete(`/hr/leave/holidays/${id}`), { success: 'Holiday removed', invalidate });
  if (q.isLoading) return <Card><LoadingBlock /></Card>;
  if (q.error || !q.data) return <Card><ErrorState error={q.error} onRetry={q.refetch} /></Card>;
  const { types, holidays, weeklyOff } = q.data;
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title="Leave types" description="Add the paid leave your company gives, e.g. casual or sick leave." actions={<Button size="sm" onClick={() => setType({ name: '', paid: true, daysPerYear: '', countOffDays: false, isActive: true, used: false })}><Plus /> Add type</Button>} />
        <Table><THead><tr><TH>Name</TH><TH>Salary</TH><TH className="text-right">Days a year</TH><TH /></tr></THead><TBody>
          {types.map((t) => <tr key={t.id}><TD className="font-medium">{t.name}{!t.isActive && <Badge className="ml-2">Off</Badge>}{t.countOffDays && <p className="text-xs font-normal text-muted">Counts weekly offs and holidays</p>}</TD><TD>{t.paid ? 'Paid' : 'Unpaid'}</TD><TD className="text-right tabular-nums">{t.daysPerYear ?? 'No limit'}</TD><TD className="text-right"><Button size="sm" variant="ghost" onClick={() => setType({ ...t, daysPerYear: t.daysPerYear === null ? '' : String(t.daysPerYear) })}>Edit</Button></TD></tr>)}
        </TBody></Table>
      </Card>
      <Card><CardHeader title="Weekly offs" description="Not counted as leave, unless a leave type says so." />
        <div className="flex flex-wrap gap-2 p-5">{WEEK.map((d, i) => { const on = weeklyOff.includes(i); return <Button key={d} size="sm" variant={on ? 'primary' : 'secondary'} aria-pressed={on} disabled={week.isPending} onClick={() => week.mutate(on ? weeklyOff.filter((x) => x !== i) : [...weeklyOff, i])}>{d}</Button>; })}</div></Card>
      <Card><CardHeader title="Holidays" description="Changes apply to new requests. Leave already requested keeps its days." />
        <form className="flex flex-wrap items-end gap-3 border-b border-line p-5" onSubmit={(e) => { e.preventDefault(); addHoliday.mutate(); }}>
          <Field label="Date" htmlFor="h-date"><Input id="h-date" type="date" value={holiday.date} onChange={(e) => setHoliday({ ...holiday, date: e.target.value })} /></Field><Field label="Name" htmlFor="h-name" className="min-w-48 flex-1"><Input id="h-name" value={holiday.name} maxLength={80} placeholder="e.g. Republic Day" onChange={(e) => setHoliday({ ...holiday, name: e.target.value })} /></Field>
          <Button type="submit" variant="secondary" loading={addHoliday.isPending} disabled={!holiday.date || holiday.name.trim().length < 2}><Plus /> Add</Button></form>
        {!holidays.length ? <EmptyState title="No holidays added" /> : <ul className="divide-y divide-line">{holidays.map((h) => <li key={h.id} className={cn('flex items-center gap-4 px-5 py-2.5 text-sm', h.date.slice(0, 10) < toDateInput(new Date()) && 'text-muted')}><span className="w-28 tabular-nums">{fmtDate(h.date)}</span><span className="flex-1">{h.name}</span><Button size="icon" variant="ghost" aria-label={`Remove ${h.name}`} onClick={() => removeHoliday.mutate(h.id)}><Trash2 /></Button></li>)}</ul>}
      </Card>
      <Dialog open={!!type} onOpenChange={(v) => !v && setType(null)} title={type?.id ? 'Edit leave type' : 'Add leave type'} footer={<>{type?.id && !type.used && <Button variant="ghost" className="mr-auto text-red-600" loading={removeType.isPending} onClick={() => removeType.mutate(type.id!)}>Remove</Button>}<Button variant="secondary" onClick={() => setType(null)}>Cancel</Button><Button loading={saveType.isPending} disabled={(type?.name.trim().length ?? 0) < 2} onClick={() => saveType.mutate()}>Save</Button></>}>
        {type && <div className="space-y-4">
          <Field label="Name" required htmlFor="ty-name"><Input id="ty-name" value={type.name} maxLength={60} placeholder="e.g. Casual leave" onChange={(e) => setType({ ...type, name: e.target.value })} /></Field>
          <label className="flex items-center gap-2 text-sm"><Switch checked={type.paid} disabled={type.used} onCheckedChange={(paid) => setType({ ...type, paid })} /> Paid leave</label>
          {type.paid && <Field label="Days a year" htmlFor="ty-days" hint="January to December. New joiners get their share. Empty: no limit."><Input id="ty-days" type="number" min={0} step={0.5} value={type.daysPerYear} onChange={(e) => setType({ ...type, daysPerYear: e.target.value })} /></Field>}
          <label className="flex items-start gap-2 text-sm"><Switch checked={type.countOffDays} onCheckedChange={(countOffDays) => setType({ ...type, countOffDays })} /> <span>Count weekly offs and holidays inside the leave<span className="block text-xs text-muted">For unpaid leave, turn this on so that a whole month away is fully unpaid.</span></span></label>
          {type.id && <label className="flex items-center gap-2 text-sm"><Switch checked={type.isActive} onCheckedChange={(isActive) => setType({ ...type, isActive })} /> Can be requested</label>}
        </div>}
      </Dialog>
    </div>
  );
}

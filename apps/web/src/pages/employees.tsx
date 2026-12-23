import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Camera, Download, Eye, IdCard, Pencil, Plus, Settings2, Trash2, Upload } from 'lucide-react';
import { api, ApiError, errorMessage } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useAction, useList } from '@/lib/hooks';
import { cn, fmtDate, inr, titleCase, toDateInput } from '@/lib/utils';
import {
  Avatar, Badge, Button, Card, CardHeader, ConfirmDialog, DescList, Dialog, EmptyState, ErrorState, Field, Input, LoadingBlock, PageHeader, Pagination,
  SearchInput, Select, StatusBadge, Switch, Table, Tabs, TabsContent, TabsList, TabsTrigger, TBody, TD, TH, THead, Textarea, Toolbar, TR,
} from '@/components/ui';
import { CsvImportDialog, ExportButton, FileManager } from '@/components/shared';
import { currentMonth, monthName, SalaryBreakdown, type PayslipCalc } from './payroll';
import { TaxTab } from './taxDeclaration';
import { EmailButton, EmailNote, ExitTab, LeavingCard, type EmailState } from './employeeExit';

export interface Employee {
  id: string; code: string; name: string; guardianName: string | null; guardianRelation: string | null; dateOfBirth: string | null; gender: string | null; photoFileId: string | null;
  mobile: string; personalEmail: string | null; officeEmail: string | null; emergencyName: string | null; emergencyPhone: string | null;
  addressLine: string | null; city: string | null; state: string | null; postalCode: string | null;
  permanentAddress: string | null; permanentCity: string | null; permanentState: string | null; permanentPostal: string | null;
  joiningDate: string; lastWorkingDay: string | null; status: string; positionId: string; position: string; department: string; managerId: string | null; manager: { id: string; name: string; code: string } | null;
  employmentType: string; workLocation: string | null; workStateCode: string | null;
  bankAccount: string | null; bankIfsc: string | null; bankName: string | null; pan: string | null; uan: string | null; pfNumber: string | null; esiNumber: string | null;
  pfApplies: boolean; esiApplies: boolean; ptApplies: boolean; tdsApplies: boolean; epsApplies: boolean; notes: string | null;
  positionHistory?: { id: string; title: string; department: string; effectiveFrom: string }[];
  exit?: { id: string; status: string } | null;
}
interface PositionRow { id: string; title: string; isActive: boolean; departmentId: string; department: string; employees: number }
const usePositions = () => useQuery({ queryKey: ['hr-positions'], queryFn: () => api.get<{ departments: { id: string; name: string }[]; positions: PositionRow[] }>('/hr/positions'), staleTime: 60_000 });

const EMPLOYMENT: Record<string, string> = { FULL_TIME: 'Full time', PART_TIME: 'Part time', CONTRACT: 'Contract', INTERN: 'Intern' };
const RELATIONS: Record<string, string> = { FATHER: 'Father', MOTHER: 'Mother', SPOUSE: 'Spouse' };
const STATES: [string, string][] = [
  ['35', 'Andaman & Nicobar Islands'], ['37', 'Andhra Pradesh'], ['12', 'Arunachal Pradesh'], ['18', 'Assam'], ['10', 'Bihar'], ['04', 'Chandigarh'], ['22', 'Chhattisgarh'], ['26', 'Dadra & Nagar Haveli and Daman & Diu'],
  ['07', 'Delhi'], ['30', 'Goa'], ['24', 'Gujarat'], ['06', 'Haryana'], ['02', 'Himachal Pradesh'], ['01', 'Jammu & Kashmir'], ['20', 'Jharkhand'], ['29', 'Karnataka'], ['32', 'Kerala'], ['38', 'Ladakh'], ['31', 'Lakshadweep'],
  ['23', 'Madhya Pradesh'], ['27', 'Maharashtra'], ['14', 'Manipur'], ['17', 'Meghalaya'], ['15', 'Mizoram'], ['13', 'Nagaland'], ['21', 'Odisha'], ['34', 'Puducherry'], ['03', 'Punjab'], ['08', 'Rajasthan'],
  ['11', 'Sikkim'], ['33', 'Tamil Nadu'], ['36', 'Telangana'], ['16', 'Tripura'], ['09', 'Uttar Pradesh'], ['05', 'Uttarakhand'], ['19', 'West Bengal'],
];

/** Employee photo, or initials. The image is private, so it is fetched with the session. */
function Photo({ e, className }: { e: Pick<Employee, 'id' | 'name' | 'photoFileId'>; className?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!e.photoFileId) { setUrl(null); return; }
    let done = false; let mine: string | null = null;
    api.objectUrl(`/employees/${e.id}/photo`).then((u) => { if (done) URL.revokeObjectURL(u); else { mine = u; setUrl(u); } }).catch(() => setUrl(null));
    return () => { done = true; if (mine) URL.revokeObjectURL(mine); };
  }, [e.id, e.photoFileId]);
  return url ? <img src={url} alt="" className={cn('shrink-0 rounded-full object-cover', className)} /> : <Avatar name={e.name} className={className} />;
}

// ───────────────────────── List ─────────────────────────

export function EmployeesPage() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const list = useList<Employee>('/employees', { status: 'current', departmentId: '' }, { sort: 'code', dir: 'asc', storageKey: 'employees' });
  const positions = usePositions();
  const [importing, setImporting] = useState(false);
  const [managing, setManaging] = useState(false);
  const manage = can('employees.manage');
  const header = ['Employee Number', 'Name', 'Mobile', 'Designation', 'Department', 'Joining Date', 'Gender', 'Father Name', 'Date of Birth', 'Personal Email', 'Address', 'City', 'State', 'Pincode', 'PAN', 'UAN', 'Bank Name', 'Bank Account Number', 'IFSC Code', ...(can('payroll.manage') ? ['Gross Salary'] : [])];
  return (
    <div>
      <PageHeader title="Employees" description="Employee records used for salary slips."
        actions={<>
          <ExportButton path="/employees" filename="employees.csv" params={list.params} />
          {manage && <Button variant="secondary" onClick={() => setManaging(true)}><Settings2 /> Positions</Button>}
          {manage && <Button variant="secondary" onClick={() => setImporting(true)}><Upload /> Import</Button>}
          {manage && <Button onClick={() => navigate('/employees/new')}><Plus /> Add employee</Button>}
        </>} />
      {manage && <LeavingCard />}
      <Card>
        <Toolbar>
          <SearchInput value={list.q} onChange={list.setQ} placeholder="Search name, number, position" className="w-full sm:w-72" />
          <Select className="w-44" value={list.filters.status} onChange={(e) => list.setFilter('status', e.target.value)} aria-label="Status">
            <option value="current">Current</option><option value="ACTIVE">Active</option><option value="NOTICE">Notice period</option><option value="RELIEVED">Relieved</option><option value="">All</option>
          </Select>
          <Select className="w-48" value={list.filters.departmentId} onChange={(e) => list.setFilter('departmentId', e.target.value)} aria-label="Department">
            <option value="">All departments</option>{positions.data?.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </Select>
        </Toolbar>
        {list.isLoading ? <LoadingBlock /> : list.error ? <ErrorState error={list.error} onRetry={list.refetch} /> : !list.data?.items.length ? (
          <EmptyState icon={<IdCard />} title="No employees found" description={list.q || list.filters.departmentId ? 'Change the search or filters.' : 'Add your first employee, or import them from a CSV file.'}
            action={manage && !list.q && <Button onClick={() => navigate('/employees/new')}><Plus /> Add employee</Button>} />
        ) : (
          <>
            <Table>
              <THead><tr><TH>Employee</TH><TH>Position</TH><TH>Mobile</TH><TH>Joined</TH><TH>Status</TH></tr></THead>
              <TBody>
                {list.data.items.map((e) => (
                  <TR key={e.id} onClick={() => navigate(`/employees/${e.id}`)}>
                    <TD><div className="flex items-center gap-3"><Photo e={e} className="size-8" /><div className="min-w-0"><Link to={`/employees/${e.id}`} onClick={(ev) => ev.stopPropagation()} className="font-medium text-ink hover:underline">{e.name}</Link><p className="text-xs text-muted">{e.code}</p></div></div></TD>
                    <TD>{e.position}<p className="text-xs text-muted">{e.department}</p></TD>
                    <TD className="whitespace-nowrap">{e.mobile}</TD>
                    <TD className="whitespace-nowrap">{fmtDate(e.joiningDate)}</TD>
                    <TD><StatusBadge status={e.status} /></TD>
                  </TR>
                ))}
              </TBody>
            </Table>
            <Pagination page={list.page} pages={list.data.pages} total={list.data.total} onPage={list.setPage} pageSize={list.pageSize} onPageSize={list.setPageSize} />
          </>
        )}
      </Card>
      <PositionsDialog open={managing} onOpenChange={setManaging} />
      <CsvImportDialog open={importing} onOpenChange={setImporting} title="Import employees from CSV" endpoint="/employees/import" noun="employee" invalidate={[['/employees'], ['hr-positions']]}
        help={<><p>Name, Mobile, Designation and Joining Date are required. Dates may be 31/01/2025 or 2025-01-31.</p><p>Leave Employee Number empty to have it numbered automatically. New designations are added to your positions list.</p></>}
        template={{ filename: 'employees-template.csv', rows: [header, ['', 'Asha Rao', '9876543210', 'Web Developer', 'Development', '10/06/2025', 'Female', 'Suresh Rao', '', '', '', 'Pune', 'Maharashtra', '411045', '', '', '', '', '', ...(can('payroll.manage') ? ['30000'] : [])]] }} />
    </div>
  );
}

function PositionsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const q = usePositions();
  const blank = { id: '', title: '', department: '' };
  const [f, setF] = useState(blank);
  const invalidate = [['hr-positions'], ['/employees']];
  const save = useAction(() => { const body = { title: f.title, department: f.department }; return f.id ? api.patch(`/hr/positions/${f.id}`, body) : api.post('/hr/positions', body); }, { success: 'Position saved', invalidate, onSuccess: () => setF(blank) });
  const toggle = useAction((p: PositionRow) => api.patch(`/hr/positions/${p.id}`, { isActive: !p.isActive }), { invalidate });
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Positions" description="The list shown when adding an employee. Positions switched off stay on existing employees." size="lg">
      <form className="mb-4 flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <Field label="Position" className="min-w-40 flex-1"><Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} maxLength={80} /></Field>
        <Field label="Department" className="min-w-40 flex-1"><Input list="departments" value={f.department} onChange={(e) => setF({ ...f, department: e.target.value })} maxLength={80} placeholder="Choose or type a new one" /></Field>
        <datalist id="departments">{q.data?.departments.map((d) => <option key={d.id} value={d.name} />)}</datalist>
        <Button type="submit" loading={save.isPending} disabled={f.title.trim().length < 2 || f.department.trim().length < 2}>{f.id ? 'Save' : 'Add'}</Button>
        {f.id && <Button variant="ghost" onClick={() => setF(blank)}>Cancel</Button>}
      </form>
      {q.isLoading ? <LoadingBlock /> : q.error ? <ErrorState error={q.error} /> : (
        <Table><THead><tr><TH>Position</TH><TH>Department</TH><TH className="text-right">Employees</TH><TH>Active</TH><TH /></tr></THead><TBody>
          {q.data?.positions.map((p) => (
            <tr key={p.id}><TD>{p.title}</TD><TD className="text-slate-600">{p.department}</TD><TD className="text-right tabular-nums">{p.employees}</TD><TD><Switch checked={p.isActive} onCheckedChange={() => toggle.mutate(p)} /></TD>
              <TD className="text-right"><Button size="icon" variant="ghost" aria-label={`Edit ${p.title}`} onClick={() => setF({ id: p.id, title: p.title, department: p.department })}><Pencil /></Button></TD></tr>
          ))}
        </TBody></Table>
      )}
    </Dialog>
  );
}

// ───────────────────────── Add / edit ─────────────────────────

type Form = Record<string, string | boolean>;
const TEXT_FIELDS = ['code', 'name', 'guardianName', 'guardianRelation', 'gender', 'mobile', 'personalEmail', 'officeEmail', 'emergencyName', 'emergencyPhone', 'addressLine', 'city', 'state', 'postalCode',
  'permanentAddress', 'permanentCity', 'permanentState', 'permanentPostal', 'positionId', 'managerId', 'employmentType', 'workLocation', 'workStateCode', 'bankIfsc', 'bankName', 'status', 'notes'] as const;
const DATE_FIELDS = ['dateOfBirth', 'joiningDate', 'lastWorkingDay'] as const;
/** Masked in normal reads: sent only when typed again. */
const PRIVATE_FIELDS = ['bankAccount', 'pan', 'uan', 'pfNumber', 'esiNumber'] as const;
const SWITCHES = ['pfApplies', 'esiApplies', 'ptApplies', 'tdsApplies', 'epsApplies'] as const;

export function EmployeeFormPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const positions = usePositions();
  const existing = useQuery({ queryKey: ['employee', id], enabled: !!id, queryFn: () => api.get<Employee>(`/employees/${id}`) });
  const next = useQuery({ queryKey: ['employee-next'], enabled: !id, queryFn: () => api.get<{ number: string }>('/employees/next-number'), staleTime: 0 });
  const managers = useQuery({ queryKey: ['employees-options'], queryFn: () => api.get<{ id: string; code: string; name: string }[]>('/employees/options') });
  const [f, setF] = useState<Form>({ employmentType: 'FULL_TIME', status: 'ACTIVE', pfApplies: true, esiApplies: true, ptApplies: true, tdsApplies: true, epsApplies: true, joiningDate: toDateInput(new Date()) });
  const [changing, setChanging] = useState<Record<string, boolean>>({});
  const [samePermanent, setSame] = useState(false);
  const [positionFrom, setPositionFrom] = useState(toDateInput(new Date()));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [gross, setGross] = useState('');
  const e = existing.data;
  useEffect(() => {
    if (!e) return;
    setF({
      ...Object.fromEntries(TEXT_FIELDS.map((k) => [k, (e[k] as string | null) ?? ''])),
      ...Object.fromEntries(DATE_FIELDS.map((k) => [k, e[k]?.slice(0, 10) ?? ''])),
      ...Object.fromEntries(SWITCHES.map((k) => [k, e[k]])),
    });
    setSame(!!e.permanentAddress && e.permanentAddress === e.addressLine && e.permanentCity === e.city && e.permanentPostal === e.postalCode);
  }, [e]);

  const save = useAction(async () => {
    const body: Record<string, unknown> = { ...f };
    if (samePermanent) Object.assign(body, { permanentAddress: f.addressLine, permanentCity: f.city, permanentState: f.state, permanentPostal: f.postalCode });
    if (id && f.positionId !== e?.positionId) body.positionFrom = positionFrom;
    const saved = id ? await api.patch<Employee>(`/employees/${id}`, body) : await api.post<Employee>('/employees', body);
    if (!id && Number(gross) > 0) {
      // The employee exists now, so a salary problem must not make the form submit it twice.
      try { await api.post(`/employees/${saved.id}/salary`, { effectiveFrom: String(f.joiningDate).slice(0, 7), gross }); } catch (err) { toast.error(`Employee saved, but not the salary: ${errorMessage(err)}`); }
    }
    return saved;
  }, { invalidate: [['/employees'], ['employee'], ['employee-salary'], ['employees-options'], ['hr-positions']], onSuccess: (r) => { toast.success(`${r.name} (${r.code}) saved`); navigate(`/employees/${r.id}`); window.scrollTo(0, 0); } });

  if (!can('employees.manage')) return <Card><EmptyState title="You cannot edit employees" /></Card>;
  if (id && existing.isLoading) return <Card><LoadingBlock rows={8} /></Card>;
  if (existing.error) return <Card><ErrorState error={existing.error} /></Card>;

  const set = (k: string) => (ev: { target: { value: string } }) => { setF((x) => ({ ...x, [k]: ev.target.value })); setErrors((x) => ({ ...x, [k]: '' })); };
  const field = (k: string, label: ReactNode, props: { type?: string; required?: boolean; hint?: string; placeholder?: string; className?: string; maxLength?: number; inputMode?: 'numeric' } = {}) => {
    const { required, hint, className, ...input } = props;
    return <Field label={label} required={required} hint={hint} error={errors[k]} htmlFor={k} className={className}><Input id={k} value={String(f[k] ?? '')} onChange={set(k)} aria-invalid={!!errors[k]} {...input} /></Field>;
  };
  const select = (k: string, label: string, options: ReactNode, required = false, hint?: string) => (
    <Field label={label} required={required} error={errors[k]} hint={hint} htmlFor={k}><Select id={k} value={String(f[k] ?? '')} onChange={set(k)} aria-invalid={!!errors[k]}>{options}</Select></Field>
  );
  const secret = (k: (typeof PRIVATE_FIELDS)[number], label: string, hint?: string) => (e?.[k] && !changing[k]
    ? <Field label={label} hint={hint}><div className="flex gap-2"><Input value={e[k] ?? ''} disabled /><Button variant="secondary" onClick={() => { setChanging({ ...changing, [k]: true }); setF({ ...f, [k]: '' }); }}>Change</Button></div></Field>
    : field(k, label, { hint: changing[k] ? 'Leave empty to remove it' : hint }));
  const submit = (ev: React.FormEvent) => {
    ev.preventDefault();
    const missing: Record<string, string> = {};
    if (String(f.name ?? '').trim().length < 2) missing.name = 'Enter the name';
    if (!String(f.mobile ?? '').trim()) missing.mobile = 'Enter a mobile number';
    if (!f.joiningDate) missing.joiningDate = 'Enter the joining date';
    if (!f.positionId) missing.positionId = 'Choose a position';
    setErrors(missing);
    if (Object.keys(missing).length) { toast.error('Fill in the required fields'); document.getElementById(Object.keys(missing)[0])?.focus(); return; }
    save.mutate(undefined, {
      onError: (err) => {
        const fe = err instanceof ApiError ? err.details?.fieldErrors ?? {} : {};
        setErrors(Object.fromEntries(Object.entries(fe).map(([k, v]) => [k, v[0]])));
        setTimeout(() => document.getElementById(Object.keys(fe)[0] ?? '')?.focus());
      },
    });
  };
  const stateOptions = <><option value="">Select state</option>{STATES.map(([, n]) => <option key={n}>{n}</option>)}</>;
  const known = positions.data?.positions.filter((p) => p.isActive || p.id === f.positionId) ?? [];

  return (
    <form onSubmit={submit} noValidate className="max-w-5xl space-y-6">
      <PageHeader breadcrumb={<Link to="/employees" className="hover:underline">Employees</Link>} title={id ? `Edit ${e?.name ?? ''}` : 'Add employee'}
        actions={<><Button variant="secondary" onClick={() => navigate(-1)}>Cancel</Button><Button type="submit" loading={save.isPending}>Save</Button></>} />
      <Card>
        <CardHeader title="Job" />
        <div className="grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-3">
          {field('code', 'Employee number', { placeholder: next.data?.number, hint: id ? undefined : 'Leave empty to number automatically', maxLength: 30 })}
          {field('joiningDate', 'Joining date', { type: 'date', required: true })}
          {select('positionId', 'Position', <><option value="">Select position</option>{positions.data?.departments.map((d) => { const list = known.filter((p) => p.departmentId === d.id); return list.length > 0 && <optgroup key={d.id} label={d.name}>{list.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}</optgroup>; })}</>, true, 'Add positions from the Employees page')}
          {id && e && f.positionId !== e.positionId && <Field label="New position from"><Input type="date" value={positionFrom} onChange={(ev) => setPositionFrom(ev.target.value)} /></Field>}
          {select('employmentType', 'Employment type', Object.entries(EMPLOYMENT).map(([k, v]) => <option key={k} value={k}>{v}</option>))}
          {select('managerId', 'Reports to', <><option value="">No one</option>{managers.data?.filter((m) => m.id !== id).map((m) => <option key={m.id} value={m.id}>{m.name} ({m.code})</option>)}</>)}
          {field('workLocation', 'Work location', { placeholder: 'e.g. Pune office' })}
          {select('workStateCode', 'Work state', <><option value="">Same as company</option>{STATES.map(([c, n]) => <option key={c} value={c}>{n}</option>)}</>, false, 'Decides professional tax')}
          {id && !e?.exit && select('status', 'Status', <><option value="ACTIVE">Active</option><option value="NOTICE">Notice period</option><option value="RELIEVED">Relieved</option></>, false, 'If someone is leaving, use the Exit tab')}
          {id && !e?.exit && field('lastWorkingDay', 'Last working day', { type: 'date', hint: 'Salary is calculated up to this day', required: f.status === 'RELIEVED' })}
          {!id && can('payroll.manage') && <Field label="Monthly gross salary (₹)" hint="From the joining month. You can also set it later."><Input type="number" min={1} value={gross} onChange={(ev) => setGross(ev.target.value)} /></Field>}
        </div>
      </Card>
      <Card>
        <CardHeader title="Personal" />
        <div className="grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-3">
          {field('name', 'Full name', { required: true, maxLength: 120 })}
          {field('mobile', 'Mobile', { type: 'tel', required: true })}
          {select('gender', 'Gender', <><option value="">Not set</option><option value="MALE">Male</option><option value="FEMALE">Female</option><option value="OTHER">Other</option></>, false, 'Used for professional tax slabs')}
          {field('guardianName', "Father's / mother's / spouse name")}
          {select('guardianRelation', 'Relation', <><option value="">Not set</option>{Object.entries(RELATIONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</>)}
          {field('dateOfBirth', 'Date of birth', { type: 'date', hint: 'Decides pension from 58 and old-regime tax from 60' })}
          {field('personalEmail', 'Personal email', { type: 'email' })}
          {field('officeEmail', 'Office email', { type: 'email' })}
          <div className="hidden lg:block" />
          {field('emergencyName', 'Emergency contact name')}
          {field('emergencyPhone', 'Emergency contact number', { type: 'tel' })}
        </div>
      </Card>
      <Card>
        <CardHeader title="Address" />
        <div className="space-y-5 p-5">
          <div className="grid gap-4 sm:grid-cols-3">{field('addressLine', 'Current address', { className: 'sm:col-span-3' })}{field('city', 'City')}{select('state', 'State', stateOptions)}{field('postalCode', 'PIN code', { inputMode: 'numeric' })}</div>
          <label className="flex items-center gap-2 text-sm"><Switch checked={samePermanent} onCheckedChange={setSame} /> Permanent address is the same</label>
          {!samePermanent && <div className="grid gap-4 sm:grid-cols-3">{field('permanentAddress', 'Permanent address', { className: 'sm:col-span-3' })}{field('permanentCity', 'City')}{select('permanentState', 'State', stateOptions)}{field('permanentPostal', 'PIN code', { inputMode: 'numeric' })}</div>}
        </div>
      </Card>
      <Card>
        <CardHeader title="Bank and government numbers" description="Shown masked after saving." />
        <div className="grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-3">
          {field('bankName', 'Bank name')}{secret('bankAccount', 'Account number')}{field('bankIfsc', 'IFSC')}
          {secret('pan', 'PAN')}{secret('uan', 'UAN', '12 digits')}{secret('pfNumber', 'PF number')}{secret('esiNumber', 'ESI number')}
        </div>
      </Card>
      <Card>
        <CardHeader title="Deductions" description="Turn off what does not apply to this employee. Rates are in Payroll Settings." />
        <div className="grid gap-3 p-5 sm:grid-cols-2 lg:grid-cols-4">
          {([['pfApplies', 'PF'], ['esiApplies', 'ESI'], ['ptApplies', 'Professional tax'], ['tdsApplies', 'TDS'], ...(f.pfApplies ? [['epsApplies', 'Pension scheme (EPS)'] as const] : [])] as const).map(([k, l]) => (
            <label key={k} className="flex items-center justify-between gap-3 rounded-lg border border-line px-3 py-2.5 text-sm"><span>{l}</span><Switch checked={!!f[k]} onCheckedChange={(v) => setF({ ...f, [k]: v })} /></label>
          ))}
        </div>
      </Card>
      <Card className="p-5"><Field label="Notes" htmlFor="notes" error={errors.notes}><Textarea id="notes" value={String(f.notes ?? '')} onChange={set('notes')} maxLength={2000} /></Field></Card>
      <div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => navigate(-1)}>Cancel</Button><Button type="submit" loading={save.isPending}>Save</Button></div>
    </form>
  );
}

// ───────────────────────── Detail ─────────────────────────

const address = (...parts: (string | null)[]) => parts.filter(Boolean).join(', ') || null;

export function EmployeeDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const [params] = useSearchParams();
  const q = useQuery({ queryKey: ['employee', id], queryFn: () => api.get<Employee>(`/employees/${id}`) });
  const [removing, setRemoving] = useState(false);
  const [shown, setShown] = useState<Record<string, string | null> | null>(null);
  const photo = useRef<HTMLInputElement>(null);
  const remove = useAction(() => api.delete(`/employees/${id}`), { success: 'Employee deleted', invalidate: [['/employees']], onSuccess: () => navigate('/employees') });
  const reveal = useAction(() => api.get<Record<string, string | null>>(`/employees/${id}/private`), { onSuccess: setShown });
  const upload = useAction((file: File) => { const fd = new FormData(); fd.append('file', file); return api.post(`/employees/${id}/photo`, fd); }, { success: 'Photo updated', invalidate: [['employee', id], ['/employees']] });
  if (q.isLoading) return <Card><LoadingBlock rows={8} /></Card>;
  if (q.error || !q.data) return <Card><ErrorState error={q.error} onRetry={q.refetch} /></Card>;
  const e = q.data;
  const manage = can('employees.manage');
  const priv = (k: (typeof PRIVATE_FIELDS)[number]) => (shown ? shown[k] : e[k]);
  const off = [!e.pfApplies && 'PF', !e.esiApplies && 'ESI', !e.ptApplies && 'professional tax', !e.tdsApplies && 'TDS', e.pfApplies && !e.epsApplies && 'pension scheme'].filter(Boolean).join(', ');
  return (
    <div className="max-w-5xl">
      <PageHeader breadcrumb={<Link to="/employees" className="hover:underline">Employees</Link>}
        title={<span className="flex items-center gap-3">
          <span className="relative"><Photo e={e} className="size-12 text-base" />
            {manage && <button type="button" aria-label="Change photo" onClick={() => photo.current?.click()} className="absolute -bottom-1 -right-1 rounded-full border border-line bg-surface p-1 text-slate-600 hover:text-ink"><Camera className="size-3" /></button>}</span>
          <input ref={photo} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(ev) => { const x = ev.target.files?.[0]; ev.target.value = ''; if (x) upload.mutate(x); }} />
          {e.name} <StatusBadge status={e.status} /></span>}
        description={`${e.code} · ${e.position}, ${e.department}`}
        actions={manage && <><Button variant="secondary" onClick={() => setRemoving(true)}><Trash2 /> Delete</Button><Button onClick={() => navigate(`/employees/${e.id}/edit`)}><Pencil /> Edit</Button></>} />
      <Tabs defaultValue={params.get('tab') === 'exit' && manage ? 'exit' : params.get('tab') === 'tax' && can('payroll.read') ? 'tax' : can('payroll.read') ? 'salary' : 'details'}>
        <TabsList>{can('payroll.read') && <TabsTrigger value="salary">Salary</TabsTrigger>}{can('payroll.read') && <TabsTrigger value="tax">Tax</TabsTrigger>}<TabsTrigger value="details">Details</TabsTrigger>{manage && can('files.read') && <TabsTrigger value="documents">Documents</TabsTrigger>}{manage && <TabsTrigger value="exit">Exit</TabsTrigger>}</TabsList>
        {can('payroll.read') && <TabsContent value="salary"><SalaryTab e={e} /></TabsContent>}
        {can('payroll.read') && <TabsContent value="tax"><TaxTab employeeId={e.id} name={e.name} /></TabsContent>}
        <TabsContent value="details" className="space-y-6">
          {manage && <LoginCard e={e} />}
          <Card><CardHeader title="Job" /><DescList className="p-5" items={[['Joining date', fmtDate(e.joiningDate)], ['Last working day', e.lastWorkingDay ? fmtDate(e.lastWorkingDay) : null], ['Employment type', EMPLOYMENT[e.employmentType]], ['Reports to', e.manager ? <Link className="text-brand-700 hover:underline" to={`/employees/${e.manager.id}`}>{e.manager.name}</Link> : null], ['Work location', e.workLocation], ['Work state', STATES.find(([c]) => c === e.workStateCode)?.[1] ?? 'Same as company'], ['Deductions turned off', off || 'None']]} /></Card>
          <Card><CardHeader title="Position history" /><Table><TBody>{e.positionHistory?.map((p) => <tr key={p.id}><TD className="font-medium">{p.title}</TD><TD className="text-slate-600">{p.department}</TD><TD className="text-right">from {fmtDate(p.effectiveFrom)}</TD></tr>)}</TBody></Table></Card>
          <Card><CardHeader title="Personal" /><DescList className="p-5" items={[['Mobile', e.mobile], ['Personal email', e.personalEmail], ['Office email', e.officeEmail], [e.guardianRelation ? `${RELATIONS[e.guardianRelation]}'s name` : "Father's / mother's / spouse name", e.guardianName], ['Date of birth', e.dateOfBirth ? fmtDate(e.dateOfBirth) : null], ['Gender', e.gender ? titleCase(e.gender) : null], ['Emergency contact', address(e.emergencyName, e.emergencyPhone)], ['Current address', address(e.addressLine, e.city, e.state, e.postalCode)], ['Permanent address', address(e.permanentAddress, e.permanentCity, e.permanentState, e.permanentPostal)], ['Notes', e.notes]]} /></Card>
          <Card><CardHeader title="Bank and government numbers" actions={manage && !shown && <Button size="sm" variant="secondary" loading={reveal.isPending} onClick={() => reveal.mutate()}><Eye /> Show</Button>} />
            <DescList className="p-5" items={[['Bank', e.bankName], ['Account number', priv('bankAccount')], ['IFSC', e.bankIfsc], ['PAN', priv('pan')], ['UAN', priv('uan')], ['PF number', priv('pfNumber')], ['ESI number', priv('esiNumber')]]} /></Card>
        </TabsContent>
        {manage && <TabsContent value="documents"><Card><CardHeader title="Documents" description="PAN, Aadhaar, offer letter and certificates. Only people who can edit employees see them." /><div className="p-5"><FileManager entityType="employee" entityId={e.id} /></div></Card></TabsContent>}
        {manage && <TabsContent value="exit"><ExitTab e={e} /></TabsContent>}
      </Tabs>
      <ConfirmDialog open={removing} onOpenChange={setRemoving} title={`Delete ${e.name}?`} danger confirmLabel="Delete" loading={remove.isPending} onConfirm={() => remove.mutate()} description="Use this only for a record added by mistake. An employee with salary slips or an approved exit cannot be deleted." />
    </div>
  );
}

interface LoginState { status: 'NONE' | 'INVITED' | 'ACTIVE' | 'DISABLED'; email: string | null; role: string | null; lastLoginAt: string | null; expiresAt: string | null }

/** The employee's own login: invite, invite again, or take it away. */
function LoginCard({ e }: { e: Employee }) {
  const { can } = useAuth();
  const key = ['employee-login', e.id];
  const q = useQuery({ queryKey: key, queryFn: () => api.get<LoginState>(`/employees/${e.id}/login`) });
  const [dialog, setDialog] = useState<'invite' | 'remove' | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const invite = useAction(() => api.post<{ email: string; inviteLink?: string }>(`/employees/${e.id}/login`), { invalidate: [key], onSuccess: (r) => { setDialog(null); if (r.inviteLink) setLink(r.inviteLink); else toast.success(`Invitation sent to ${r.email}`); } });
  const remove = useAction(() => api.delete(`/employees/${e.id}/login`), { success: 'Login removed', invalidate: [key], onSuccess: () => setDialog(null) });
  if (!q.data) return null;
  const s = q.data;
  const text = {
    NONE: 'No login yet. With one, they see their own salary slips and letters, and request leave.',
    INVITED: `Invited at ${s.email}. The link works until ${fmtDate(s.expiresAt)}.`,
    ACTIVE: `${s.email}${s.role ? `, also ${s.role} in this workspace` : ''}. ${s.lastLoginAt ? `Last signed in ${fmtDate(s.lastLoginAt)}.` : 'Not signed in yet.'}`,
    DISABLED: `${s.email} is disabled in Users & Roles.`,
  }[s.status];
  return (
    <Card>
      <CardHeader title="Employee login" description={text} actions={<>
        {s.status !== 'NONE' && <Button size="sm" variant="secondary" onClick={() => setDialog('remove')}>{s.status === 'INVITED' ? 'Cancel invitation' : 'Remove login'}</Button>}
        {s.status !== 'ACTIVE' && can('payroll.read') && <Button size="sm" disabled={!e.personalEmail && !e.officeEmail} onClick={() => setDialog('invite')}>{s.status === 'NONE' ? 'Give login' : 'Invite again'}</Button>}
      </>} />
      {!e.personalEmail && !e.officeEmail && s.status === 'NONE' && <p className="px-5 py-3 text-sm text-amber-700">Add an email address to this employee first.</p>}
      <ConfirmDialog open={dialog === 'invite'} onOpenChange={(v) => !v && setDialog(null)} title={`Invite ${e.name}?`} confirmLabel="Send invitation" loading={invite.isPending} onConfirm={() => invite.mutate()} description={`The link goes to ${e.personalEmail ?? e.officeEmail}. Whoever opens it can see this employee's salary, so check the address.`} />
      <ConfirmDialog open={dialog === 'remove'} onOpenChange={(v) => !v && setDialog(null)} title={s.status === 'INVITED' ? 'Cancel this invitation?' : `Remove the login of ${e.name}?`} danger confirmLabel={s.status === 'INVITED' ? 'Cancel invitation' : 'Remove login'} loading={remove.isPending} onConfirm={() => remove.mutate()} description={s.role ? 'They keep their staff access but no longer see My HR.' : 'They can no longer see their slips, letters or leave here. The employee record stays.'} />
      <Dialog open={!!link} onOpenChange={(v) => !v && setLink(null)} title="Share this link" description="Email is not set up, so give this one-time link to the employee yourself. It works for 14 days." footer={<Button onClick={() => setLink(null)}>Done</Button>}>
        <div className="flex gap-2"><Input readOnly aria-label="Invitation link" value={link ?? ''} onFocus={(ev) => ev.target.select()} /><Button variant="secondary" onClick={() => { void navigator.clipboard.writeText(link ?? ''); toast.success('Copied'); }}>Copy</Button></div>
      </Dialog>
    </Card>
  );
}

interface Salary { id: string; effectiveFrom: string; gross: string; basicPct: string | null; hraPct: string | null; conveyance: string | null; note: string | null }
interface SlipRow { id: string; month: string; status: string; totalEarnings: string; totalDeductions: string; netPay: string; email: EmailState | null }

function SalaryTab({ e }: { e: Employee }) {
  const { can } = useAuth();
  const q = useQuery({ queryKey: ['employee-salary', e.id], queryFn: () => api.get<{ salaries: Salary[]; payslips: SlipRow[] }>(`/employees/${e.id}/salary`) });
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState<Salary | null>(null);
  const invalidate = [['employee-salary', e.id]];
  const remove = useAction((s: Salary) => api.delete(`/employees/${e.id}/salary/${s.id}`), { success: 'Salary removed', invalidate, onSuccess: () => setRemoving(null) });
  const now = q.data?.salaries.find((s) => s.effectiveFrom <= currentMonth()) ?? q.data?.salaries.at(-1);
  const preview = useQuery({ queryKey: ['salary-preview', now?.id, now?.gross, e], enabled: !!now, queryFn: () => api.post<PayslipCalc>('/payroll/preview', { gross: now!.gross, basicPct: now!.basicPct, hraPct: now!.hraPct, conveyance: now!.conveyance, employeeId: e.id }) });
  if (q.isLoading) return <Card><LoadingBlock /></Card>;
  if (q.error || !q.data) return <Card><ErrorState error={q.error} onRetry={q.refetch} /></Card>;
  const manage = can('payroll.manage');
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title={now ? `${inr(now.gross)} gross a month` : 'No salary set'} description={now ? `From ${monthName(now.effectiveFrom)}. A full month at today's rates:` : 'Enter the monthly gross and the rest is worked out.'}
          actions={manage && <Button size="sm" onClick={() => setEditing(true)}>{now ? 'Change salary' : 'Set salary'}</Button>} />
        {now && (preview.data ? <SalaryBreakdown c={preview.data} /> : preview.error ? <ErrorState error={preview.error} /> : <LoadingBlock rows={4} />)}
      </Card>
      {q.data.salaries.length > 1 && (
        <Card><CardHeader title="Salary history" /><Table><THead><tr><TH>From</TH><TH className="text-right">Gross</TH><TH>Note</TH><TH /></tr></THead><TBody>
          {q.data.salaries.map((s) => <tr key={s.id}><TD>{monthName(s.effectiveFrom)}</TD><TD className="text-right tabular-nums">{inr(s.gross)}</TD><TD className="text-slate-600">{s.note ?? ''}</TD><TD className="text-right">{manage && <Button size="icon" variant="ghost" aria-label={`Remove the salary from ${monthName(s.effectiveFrom)}`} onClick={() => setRemoving(s)}><Trash2 /></Button>}</TD></tr>)}
        </TBody></Table></Card>
      )}
      <Card><CardHeader title="Salary slips" />
        {!q.data.payslips.length ? <EmptyState title="No salary slips yet" description="They appear here once a month's payroll is approved." /> : (
          <Table><THead><tr><TH>Month</TH><TH className="text-right">Earnings</TH><TH className="text-right">Deductions</TH><TH className="text-right">Net</TH><TH>Status</TH><TH /></tr></THead><TBody>
            {q.data.payslips.map((s) => <tr key={s.id}><TD>{monthName(s.month)}</TD><TD className="text-right tabular-nums">{inr(s.totalEarnings)}</TD><TD className="text-right tabular-nums">{inr(s.totalDeductions)}</TD><TD className="text-right font-medium tabular-nums">{inr(s.netPay)}</TD><TD><Badge tone={s.status === 'PAID' ? 'green' : 'blue'}>{s.status === 'PAID' ? 'Paid' : 'Approved'}</Badge><EmailNote email={s.email} className="mt-0.5" /></TD>
              <TD className="whitespace-nowrap text-right"><Button size="sm" variant="ghost" onClick={() => api.download(`/payroll/payslips/${s.id}/pdf`, '', undefined, true)}><Download /> Slip</Button>{manage && <EmailButton icon path={`/payroll/payslips/${s.id}/email`} what={`the ${monthName(s.month)} salary slip`} to={e.personalEmail ?? e.officeEmail} name={e.name} invalidate={invalidate} />}</TD></tr>)}
          </TBody></Table>
        )}
      </Card>
      {editing && <SalaryDialog e={e} current={now} onClose={() => setEditing(false)} />}
      <ConfirmDialog open={!!removing} onOpenChange={(v) => !v && setRemoving(null)} title="Remove this salary?" danger confirmLabel="Remove" loading={remove.isPending} onConfirm={() => removing && remove.mutate(removing)} description={removing ? `${inr(removing.gross)} from ${monthName(removing.effectiveFrom)}. The salary before it applies again.` : ''} />
    </div>
  );
}

function SalaryDialog({ e, current, onClose }: { e: Employee; current?: Salary; onClose: () => void }) {
  const joined = e.joiningDate.slice(0, 7);
  const [f, setF] = useState({ gross: current ? String(Number(current.gross)) : '', effectiveFrom: current ? currentMonth() : joined, basicPct: current?.basicPct ? String(Number(current.basicPct)) : '', hraPct: current?.hraPct ? String(Number(current.hraPct)) : '', conveyance: current?.conveyance ? String(Number(current.conveyance)) : '', note: '' });
  const [custom, setCustom] = useState(!!(current?.basicPct || current?.hraPct || current?.conveyance));
  const split = custom ? { basicPct: f.basicPct || null, hraPct: f.hraPct || null, conveyance: f.conveyance || null } : { basicPct: null, hraPct: null, conveyance: null };
  const gross = Number(f.gross);
  const ok = gross >= 1 && !!f.effectiveFrom;
  const preview = useQuery({ queryKey: ['salary-preview', e.id, f, custom], enabled: ok, placeholderData: (p) => p, queryFn: () => api.post<PayslipCalc>('/payroll/preview', { gross, ...split, employeeId: e.id }) });
  const save = useAction(() => api.post(`/employees/${e.id}/salary`, { gross, effectiveFrom: f.effectiveFrom, note: f.note, ...split }), { success: 'Salary saved', invalidate: [['employee-salary', e.id]], onSuccess: onClose });
  const set = (k: keyof typeof f) => (ev: { target: { value: string } }) => setF({ ...f, [k]: ev.target.value });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={`Salary for ${e.name}`} size="lg" footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => save.mutate()} loading={save.isPending} disabled={!ok}>Save salary</Button></>}>
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Monthly gross (₹)" required htmlFor="gross"><Input id="gross" type="number" min={1} autoFocus value={f.gross} onChange={set('gross')} /></Field>
          <Field label="From month" required htmlFor="from" hint="Months already approved keep the old salary"><Input id="from" type="month" min={joined} value={f.effectiveFrom} onChange={set('effectiveFrom')} /></Field>
        </div>
        <label className="flex items-center gap-2 text-sm"><Switch checked={custom} onCheckedChange={setCustom} /> Use a different split for this employee</label>
        {custom && <div className="grid gap-4 sm:grid-cols-3"><Field label="Basic (% of gross)" hint="Empty: company setting"><Input type="number" value={f.basicPct} onChange={set('basicPct')} /></Field><Field label="HRA (% of Basic)"><Input type="number" value={f.hraPct} onChange={set('hraPct')} /></Field><Field label="Conveyance (₹)"><Input type="number" value={f.conveyance} onChange={set('conveyance')} /></Field></div>}
        <Field label="Note"><Input value={f.note} onChange={set('note')} placeholder="e.g. Yearly increment" maxLength={300} /></Field>
        {ok && preview.data && <div className="rounded-lg border border-line"><SalaryBreakdown c={preview.data} /></div>}
        {ok && preview.error && <p className="text-sm text-red-600">{errorMessage(preview.error)}</p>}
      </div>
    </Dialog>
  );
}

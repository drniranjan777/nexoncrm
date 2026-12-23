import { useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, Download } from 'lucide-react';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { fmtDate, inr } from '@/lib/utils';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Field, Input, LoadingBlock, PageHeader, Stat, Table, Tabs, TabsContent, TabsList, TabsTrigger, TBody, TD, TH, THead } from '@/components/ui';
import { currentMonth, monthName } from './payroll';

interface Person { employeeId: string; code: string; name: string }
interface Report {
  month: string; label: string; runId: string | null; status: string | null; dueDate: string;
  totals: null | {
    employees: number; settlements: number; earnings: number; deductions: number; net: number; advances: number; others: number;
    pf: { members: number; wages: number; employee: number; pension: number; provident: number; edli: number; admin: number; total: number };
    esi: { members: number; wages: number; employee: number; employer: number; total: number };
    pt: { members: number; total: number; slabs: { state: string; amount: number; count: number; total: number }[] };
    tds: { members: number; total: number };
  };
  rows: null | {
    pf: (Person & { uan: string | null; pfWages: number; employee: number; pension: number; provident: number; edli: number; admin: number; unpaidDays: number })[];
    esi: (Person & { esiNumber: string | null; days: number; wages: number; employee: number; employer: number })[];
    pt: (Person & { state: string; earnings: number; tax: number })[];
    tds: (Person & { pan: string | null; earnings: number; regime: string; tds: number })[];
  };
  bank: null | (Person & { bankName: string | null; account: string | null; ifsc: string | null; amount: number; changed: boolean })[];
}
type Col<T> = [string, (r: T) => ReactNode, 'right'?];

function List<T extends Person>({ rows, cols, empty }: { rows: T[]; cols: Col<T>[]; empty: string }) {
  if (!rows.length) return <EmptyState title={empty} />;
  return (
    <Table><THead><tr><TH>Employee</TH>{cols.map(([h, , right]) => <TH key={h} className={right && 'text-right'}>{h}</TH>)}</tr></THead><TBody>
      {rows.map((r) => <tr key={r.employeeId}><TD><p className="font-medium">{r.name}</p><p className="text-xs text-muted">{r.code}</p></TD>{cols.map(([h, f, right]) => <TD key={h} className={right && 'text-right tabular-nums'}>{f(r)}</TD>)}</tr>)}
    </TBody></Table>
  );
}
const Missing = ({ children }: { children: ReactNode }) => <Badge tone="amber">{children}</Badge>;
const Note = ({ children }: { children: ReactNode }) => <p className="flex gap-2 border-t border-line px-5 py-3 text-sm text-amber-700"><AlertTriangle className="mt-0.5 size-4 shrink-0" />{children}</p>;
/** Amounts of one tax as label and value pairs, for people who see totals only. */
const Totals = ({ items }: { items: [string, number | string][] }) => <dl className="grid gap-x-8 gap-y-3 p-5 text-sm sm:grid-cols-3">{items.map(([k, v]) => <div key={k}><dt className="text-xs font-medium text-muted">{k}</dt><dd className="mt-0.5 font-medium tabular-nums">{typeof v === 'number' ? inr(v) : v}</dd></div>)}</dl>;

const people = (n: number) => `${n} employee${n === 1 ? '' : 's'}`;

export function PayrollReportsPage() {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const runs = useQuery({ queryKey: ['payroll-runs'], queryFn: () => api.get<{ runs: { month: string; status: string }[]; firstMonth: string; thisMonth: string }>('/payroll/runs') });
  const month = params.get('month') ?? runs.data?.runs.find((r) => r.status !== 'DRAFT')?.month ?? (runs.data ? currentMonth() : '');
  const q = useQuery({ queryKey: ['payroll-report', month], enabled: !!month, queryFn: () => api.get<Report>(`/payroll/reports/${month}`) });
  const [busy, setBusy] = useState('');
  const get = async (kind: string, name: string) => { setBusy(kind); try { await api.download(`/payroll/reports/${month}/${kind}`, name); } catch (e) { toast.error(errorMessage(e)); } finally { setBusy(''); } };
  const button = (kind: string, name: string, label = 'Excel') => can('payroll.read') && <Button size="sm" variant="secondary" loading={busy === kind} onClick={() => get(kind, name)}><Download /> {label}</Button>;
  const r = q.data;
  const t = r?.totals;
  const noUan = r?.rows?.pf.filter((x) => !x.uan) ?? [];
  const incomplete = r?.bank?.filter((b) => !b.account || !b.ifsc) ?? [];
  const sum = (list: { amount: number }[]) => list.reduce((n, b) => n + b.amount, 0);
  return (
    <div>
      <PageHeader title="PF, ESI and tax reports" description="From approved salaries. File and pay on the government portals and at your bank."
        actions={<Field label="Month" htmlFor="rmonth"><Input id="rmonth" type="month" className="w-44" min={runs.data?.firstMonth} max={runs.data?.thisMonth} value={month} onChange={(e) => e.target.value && setParams({ month: e.target.value }, { replace: true })} /></Field>} />
      {q.isLoading || !month ? <Card><LoadingBlock rows={6} /></Card> : q.error || !r ? <Card><ErrorState error={q.error} onRetry={q.refetch} /></Card> : !t ? (
        <Card><EmptyState title={r.status === 'DRAFT' ? `${r.label} is not approved yet` : `No payroll for ${r.label}`} description="Reports are ready once the month's payroll is approved, so the figures cannot change after filing." action={r.runId && can('payroll.read') ? <Button asChild><Link to={`/payroll/${r.runId}`}>Open {monthName(r.month)}</Link></Button> : undefined} /></Card>
      ) : <>
        <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <Stat label="PF to pay" value={inr(t.pf.total)} hint={`${people(t.pf.members)}, due ${fmtDate(r.dueDate)}`} />
          <Stat label="ESI to pay" value={inr(t.esi.total)} hint={`${people(t.esi.members)}, due ${fmtDate(r.dueDate)}`} />
          <Stat label="Professional tax" value={inr(t.pt.total)} hint={people(t.pt.members)} />
          <Stat label="TDS on salary" value={inr(t.tds.total)} hint={people(t.tds.members)} />
        </div>
        <Tabs defaultValue="pf">
          <TabsList><TabsTrigger value="pf">PF</TabsTrigger><TabsTrigger value="esi">ESI</TabsTrigger><TabsTrigger value="pt">Professional tax</TabsTrigger><TabsTrigger value="tds">TDS</TabsTrigger>{r.bank && <TabsTrigger value="bank">Bank sheet</TabsTrigger>}<TabsTrigger value="check">Match with payroll</TabsTrigger></TabsList>
          <TabsContent value="pf"><Card>
            <CardHeader title={`PF for ${r.label}`} actions={<>{button('pf', `PF-${month}.xlsx`)}{t.pf.members > 0 && button('pf-ecr', `ECR-${month}.txt`, 'ECR file')}</>} />
            <Totals items={[['Employee share', t.pf.employee], ['Company share to pension', t.pf.pension], ['Company share to PF', t.pf.provident], ['EDLI', t.pf.edli], ['Admin charge', t.pf.admin], ['PF wages', t.pf.wages]]} />
            {r.rows && <List rows={r.rows.pf} empty="Nobody has PF this month" cols={[['UAN', (x) => x.uan ?? <Missing>Missing</Missing>], ['PF wages', (x) => inr(x.pfWages), 'right'], ['Employee', (x) => inr(x.employee), 'right'], ['Pension', (x) => inr(x.pension), 'right'], ['Company PF', (x) => inr(x.provident), 'right'], ['Unpaid days', (x) => x.unpaidDays, 'right']]} />}
            {t.pf.members > 0 && t.pf.admin < 500 && <p className="border-t border-line px-5 py-3 text-sm text-muted">EPFO has a minimum admin charge of ₹500 a month, so the challan can be higher than this report.</p>}
            {noUan.length > 0 && <Note>The ECR file needs a UAN for {noUan.map((x) => x.name).join(', ')}. Add it to the employee, then reopen and approve the month again.</Note>}
          </Card></TabsContent>
          <TabsContent value="esi"><Card>
            <CardHeader title={`ESI for ${r.label}`} description="The Excel columns follow the order of the ESIC template. Copy the first six into the template from the portal, and add a reason code where the days are 0." actions={button('esi', `ESI-${month}.xlsx`)} />
            <Totals items={[['Employee share', t.esi.employee], ['Company share', t.esi.employer], ['ESI wages', t.esi.wages]]} />
            {r.rows && <List rows={r.rows.esi} empty="Nobody has ESI this month" cols={[['ESI number', (x) => x.esiNumber ?? <Missing>Missing</Missing>], ['Days', (x) => x.days, 'right'], ['Wages', (x) => inr(x.wages), 'right'], ['Employee', (x) => inr(x.employee), 'right'], ['Company', (x) => inr(x.employer), 'right']]} />}
          </Card></TabsContent>
          <TabsContent value="pt"><Card>
            <CardHeader title={`Professional tax for ${r.label}`} description="The due date differs by state." actions={button('pt', `Professional-Tax-${month}.xlsx`)} />
            {!t.pt.slabs.length ? <EmptyState title="No professional tax this month" /> : <Table><THead><tr><TH>State</TH><TH className="text-right">Tax per person</TH><TH className="text-right">Employees</TH><TH className="text-right">Total</TH></tr></THead><TBody>{t.pt.slabs.map((s) => <tr key={`${s.state}${s.amount}`}><TD>{s.state}</TD><TD className="text-right tabular-nums">{inr(s.amount)}</TD><TD className="text-right tabular-nums">{s.count}</TD><TD className="text-right font-medium tabular-nums">{inr(s.total)}</TD></tr>)}</TBody></Table>}
          </Card></TabsContent>
          <TabsContent value="tds"><Card>
            <CardHeader title={`TDS for ${r.label}`} actions={button('tds', `TDS-${month}.xlsx`)} />
            {r.rows ? <List rows={r.rows.tds} empty="No TDS this month" cols={[['PAN', (x) => x.pan ?? <Missing>Missing</Missing>], ['Regime', (x) => x.regime], ['Earnings', (x) => inr(x.earnings), 'right'], ['TDS', (x) => inr(x.tds), 'right']]} /> : <Totals items={[['TDS', t.tds.total], ['Employees', String(t.tds.members)]]} />}
          </Card></TabsContent>
          {r.bank && <TabsContent value="bank"><Card>
            <CardHeader title={`Bank transfer for ${r.label}`} description="The file has full account numbers. Your bank may want its own column order." actions={<Button size="sm" loading={busy === 'bank-sheet'} disabled={incomplete.length === r.bank.length} onClick={() => get('bank-sheet', `Bank-Transfer-${month}.xlsx`)}><Download /> Bank sheet</Button>} />
            <Totals items={[['In the sheet', sum(r.bank) - sum(incomplete)], ['Not in the sheet', sum(incomplete)], ['Net salaries of the payroll', sum(r.bank)]]} />
            <List rows={r.bank} empty="No salaries to transfer" cols={[['Bank', (b) => b.bankName ?? '—'], ['Account', (b) => <>{b.account ?? <Missing>Missing</Missing>}{b.changed && <p className="text-xs text-amber-700">Changed after approval</p>}</>], ['IFSC', (b) => b.ifsc ?? <Missing>Missing</Missing>], ['Amount', (b) => inr(b.amount), 'right']]} />
            {incomplete.length > 0 && <Note>{incomplete.map((b) => b.name).join(', ')} {incomplete.length === 1 ? 'is' : 'are'} left out of the sheet. Add the account number and IFSC, or pay another way.</Note>}
            {t.settlements > 0 && <p className="border-t border-line px-5 py-3 text-sm text-muted">{t.settlements} final settlement{t.settlements === 1 ? ' is' : 's are'} paid separately and not listed here.</p>}
          </Card></TabsContent>}
          <TabsContent value="check"><Card>
            <CardHeader title="Match with payroll" description={`${t.employees} salaries${t.settlements ? `, of which ${t.settlements} paid with a final settlement` : ''}`} />
            <Table><TBody>
              {([['Employee PF', t.pf.employee], ['Employee ESI', t.esi.employee], ['Professional tax', t.pt.total], ['TDS', t.tds.total], ['Advances recovered', t.advances], ['Other deductions', t.others]] as const).map(([k, v]) => <tr key={k}><TD>{k}</TD><TD className="text-right tabular-nums">{inr(v)}</TD></tr>)}
              <tr className="font-semibold"><TD>Total of these reports</TD><TD className="text-right tabular-nums">{inr(t.pf.employee + t.esi.employee + t.pt.total + t.tds.total + t.advances + t.others)}</TD></tr>
              <tr className="font-semibold"><TD>Deductions in the approved salaries</TD><TD className="text-right tabular-nums">{inr(t.deductions)}</TD></tr>
            </TBody></Table>
          </Card></TabsContent>
        </Tabs>
      </>}
    </div>
  );
}

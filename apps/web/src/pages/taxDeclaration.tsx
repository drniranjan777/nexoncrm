import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useAction } from '@/lib/hooks';
import { fmtDate, inr } from '@/lib/utils';
import { Badge, Button, Card, CardHeader, DescList, Dialog, ErrorState, Field, Input, LoadingBlock, Select, Switch, Textarea } from '@/components/ui';

export interface Declaration { regime: 'NEW' | 'OLD'; rent: number; metro: boolean; section80C: number; section80D: number; nps: number; homeLoanInterest: number; other: number }
export interface TaxData { year: string; submitted: Declaration | null; submittedAt: string | null; accepted: Declaration | null; acceptedAt: string | null; note: string | null; hasBirthDate: boolean }

const AMOUNTS: [keyof Declaration, string, string?][] = [
  ['rent', 'House rent paid'], ['section80C', '80C savings', 'PPF, ELSS, insurance, tuition fees. Your PF is added automatically'], ['section80D', '80D health insurance'],
  ['nps', 'NPS, extra 80CCD(1B)'], ['homeLoanInterest', 'Home loan interest'], ['other', 'Other deductions'],
];
export const EMPTY: Declaration = { regime: 'NEW', rent: 0, metro: false, section80C: 0, section80D: 0, nps: 0, homeLoanInterest: 0, other: 0 };
export const yearLabel = (y: string) => `April ${y.slice(0, 4)} to March ${Number(y.slice(0, 4)) + 1}`;

export function DeclarationForm({ value, onChange, readOnly }: { value: Declaration; onChange: (d: Declaration) => void; readOnly?: boolean }) {
  return (
    <fieldset disabled={readOnly} className="space-y-4">
      <Field label="Tax regime" htmlFor="regime" className="sm:max-w-sm"><Select id="regime" value={value.regime} onChange={(e) => onChange({ ...value, regime: e.target.value as Declaration['regime'] })}><option value="NEW">New regime (no deductions to declare)</option><option value="OLD">Old regime</option></Select></Field>
      {value.regime === 'OLD' && <>
        <p className="text-sm text-muted">Amounts for the whole tax year, in rupees.</p>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {AMOUNTS.map(([k, label, hint]) => <Field key={k} label={label} hint={hint} htmlFor={`d-${k}`}><Input id={`d-${k}`} type="number" min={0} value={value[k] ? String(value[k]) : ''} placeholder="0" onChange={(e) => onChange({ ...value, [k]: Math.max(0, Number(e.target.value) || 0) })} /></Field>)}
        </div>
        <label className="flex items-start gap-2 text-sm"><Switch checked={value.metro} disabled={readOnly} onCheckedChange={(metro) => onChange({ ...value, metro })} /> <span>The rented home is in Mumbai, Delhi, Kolkata, Chennai, Bengaluru, Hyderabad, Pune or Ahmedabad</span></label>
      </>}
    </fieldset>
  );
}

export const DeclarationView = ({ d }: { d: Declaration }) => (d.regime === 'NEW' ? <p className="text-sm">New regime</p> : (
  <DescList items={[['Regime', 'Old'], ...AMOUNTS.filter(([k]) => d[k]).map(([k, l]): [string, string] => [l, inr(d[k])]), ...(d.rent ? [['Rented in a listed city', d.metro ? 'Yes' : 'No'] as [string, string]] : [])]} />
));

/** HR's side: what the employee sent, and what the TDS uses. */
export function TaxTab({ employeeId, name }: { employeeId: string; name: string }) {
  const { can } = useAuth();
  const key = ['employee-tax', employeeId];
  const q = useQuery({ queryKey: key, queryFn: () => api.get<TaxData>(`/employees/${employeeId}/tax`) });
  const [edit, setEdit] = useState<Declaration | null>(null);
  const [back, setBack] = useState(false);
  const [note, setNote] = useState('');
  useEffect(() => { setNote(''); }, [edit === null, back]);
  const done = { invalidate: [key], onSuccess: () => { setEdit(null); setBack(false); } };
  const accept = useAction(() => api.put(`/employees/${employeeId}/tax`, { year: q.data!.year, accept: true, declaration: edit, note }), { ...done, success: 'Saved. Recalculate a draft payroll to use it.' });
  const sendBack = useAction(() => api.put(`/employees/${employeeId}/tax`, { year: q.data!.year, accept: false, note }), { ...done, success: 'Sent back to the employee' });
  if (q.isLoading) return <Card><LoadingBlock /></Card>;
  if (q.error || !q.data) return <Card><ErrorState error={q.error} onRetry={q.refetch} /></Card>;
  const d = q.data;
  const manage = can('payroll.manage');
  return (
    <div className="space-y-6">
      {d.submittedAt && d.submitted && (
        <Card><CardHeader title={<span className="flex items-center gap-2">Waiting for you <Badge tone="amber">Not used yet</Badge></span>} description={`${name} sent this on ${fmtDate(d.submittedAt)}. Check the proofs before accepting.`}
          actions={manage && <><Button size="sm" variant="secondary" onClick={() => setBack(true)}>Send back</Button><Button size="sm" onClick={() => setEdit(d.submitted)}>Review and accept</Button></>} />
          <div className="p-5"><DeclarationView d={d.submitted} /></div></Card>
      )}
      <Card><CardHeader title="Used for TDS" description={`${yearLabel(d.year)}${d.acceptedAt ? `, accepted on ${fmtDate(d.acceptedAt)}` : ''}`} actions={manage && <Button size="sm" variant="secondary" onClick={() => setEdit(d.accepted ?? EMPTY)}>Change</Button>} />
        <div className="space-y-3 p-5">{d.accepted ? <DeclarationView d={d.accepted} /> : <p className="text-sm">New regime, because nothing has been accepted.</p>}
          {d.accepted?.regime === 'OLD' && !d.hasBirthDate && <p className="text-sm text-amber-700">The date of birth is missing, so the higher limits from age 60 are not checked.</p>}</div></Card>
      <Dialog open={!!edit} onOpenChange={(v) => !v && setEdit(null)} title={`Tax declaration of ${name}`} description={yearLabel(d.year)} size="lg" footer={<><Button variant="secondary" onClick={() => setEdit(null)}>Cancel</Button><Button loading={accept.isPending} onClick={() => accept.mutate()}>Accept</Button></>}>
        {edit && <div className="space-y-4"><DeclarationForm value={edit} onChange={setEdit} /><Field label="Note to the employee" htmlFor="t-note"><Input id="t-note" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Rent receipts for two months were missing" /></Field></div>}
      </Dialog>
      <Dialog open={back} onOpenChange={setBack} title="Send back" size="sm" footer={<><Button variant="secondary" onClick={() => setBack(false)}>Cancel</Button><Button loading={sendBack.isPending} disabled={note.trim().length < 3} onClick={() => sendBack.mutate()}>Send back</Button></>}>
        <Field label="What has to change" required htmlFor="t-back"><Textarea id="t-back" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>
      </Dialog>
    </div>
  );
}

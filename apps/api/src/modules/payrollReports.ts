import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/db.js';
import { audit } from '../lib/audit.js';
import { conflict, notFound } from '../lib/errors.js';
import { INDIAN_STATES } from '../lib/gst.js';
import { addMonths, MONTH_RE, monthLabel, rulesFor, type PayslipCalc } from '../lib/payroll.js';
import type { PayslipEmployee } from '../lib/payslipPdf.js';
import type { SettlementCalc } from '../lib/settlement.js';
import { ecrFile, esiRows, pfRows, ptRows, statutoryTotals, tdsRows, type PaidSalary } from '../lib/statutory.js';
import { xlsx, XLSX_TYPE, type Cell } from '../lib/xlsx.js';
import { can, requirePerm, tid } from '../middleware/tenant.js';
import { parse } from '../middleware/validate.js';
import { mask } from './employees.js';
import { savedRules } from './payroll.js';

// Monthly PF, ESI, professional tax and TDS reports and the bank transfer sheet. The system only prepares them: filing
// and payment happen on the government portals and at the bank.
export const payrollReportsRouter = Router();

async function loadMonth(req: Request) {
  const month = parse(z.string().regex(MONTH_RE, 'Use a month'), req.params.month);
  const [run, exits, saved, tenant] = await Promise.all([
    prisma.payrollRun.findUnique({ where: { tenantId_month: { tenantId: tid(req), month } }, include: { payslips: { include: { employee: true } } } }),
    // Salaries of the month paid with a final settlement instead of the payroll.
    prisma.employeeExit.findMany({ where: { tenantId: tid(req), status: 'APPROVED', salaryMonth: month }, include: { employee: true } }),
    savedRules(tid(req)),
    prisma.tenant.findUniqueOrThrow({ where: { id: tid(req) }, select: { stateCode: true } }),
  ]);
  const locked = !!run && run.status !== 'DRAFT';
  const list: PaidSalary[] = [
    ...(locked ? run.payslips : []).map((s) => ({ employeeId: s.employeeId, employee: s.employeeSnapshot as unknown as PayslipEmployee, calc: s.calc as unknown as PayslipCalc, source: 'PAYROLL' as const, lastWorkingDay: s.employee.lastWorkingDay, pfApplies: s.employee.pfApplies, esiApplies: s.employee.esiApplies })),
    ...exits.flatMap((x) => {
      const calc = (x.settlement as unknown as SettlementCalc | null)?.salary;
      return calc ? [{ employeeId: x.employeeId, employee: x.employeeSnapshot as unknown as PayslipEmployee, calc, source: 'SETTLEMENT' as const, lastWorkingDay: x.lastWorkingDay, pfApplies: x.employee.pfApplies, esiApplies: x.employee.esiApplies }] : [];
    }),
  ].sort((a, b) => a.employee.code.localeCompare(b.employee.code, 'en', { numeric: true }));
  return { month, run, locked, list, rules: rulesFor(month, saved), state: tenant.stateCode };
}
type Month = Awaited<ReturnType<typeof loadMonth>>;

/** Bank details are read from the employee record, so a corrected account is used; a change since approval is pointed out. */
const bankRows = (m: Month) => (m.locked && m.run ? m.run.payslips : []).filter((s) => Number(s.netPay) > 0).map((s) => {
  const e = s.employeeSnapshot as unknown as PayslipEmployee;
  return { employeeId: s.employeeId, code: e.code, name: e.name, bankName: s.employee.bankName, account: s.employee.bankAccount, ifsc: s.employee.bankIfsc, amount: Number(s.netPay), changed: !!e.bankAccount && e.bankAccount !== s.employee.bankAccount };
}).sort((a, b) => a.code.localeCompare(b.code, 'en', { numeric: true }));

payrollReportsRouter.get('/payroll/reports/:month', requirePerm('payroll.summary', 'payroll.read'), async (req, res) => {
  const m = await loadMonth(req);
  const base = { month: m.month, label: monthLabel(m.month), runId: m.run?.id ?? null, status: m.run?.status ?? null, dueDate: `${addMonths(m.month, 1)}-15` };
  if (!m.locked) return res.json({ ...base, totals: null, rows: null, bank: null });
  const totals = statutoryTotals(m.list, m.month, m.rules, INDIAN_STATES, m.state);
  if (!can(req, 'payroll.read')) return res.json({ ...base, totals, rows: null, bank: null });
  await audit(req, { action: 'payroll.view_reports', entityType: 'payroll_run', entityId: m.run!.id, meta: { month: m.month } });
  res.json({
    ...base, totals,
    rows: { pf: pfRows(m.list, m.month, m.rules), esi: esiRows(m.list, m.rules), pt: ptRows(m.list, INDIAN_STATES, m.state), tds: tdsRows(m.list) },
    bank: can(req, 'payroll.manage') ? bankRows(m).map((r) => ({ ...r, account: mask(r.account) })) : null,
  });
});

function send(res: Response, name: string, type: string, data: Buffer | string) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.type(type).attachment(name).send(data);
}
const lockedMonth = async (req: Request) => {
  const m = await loadMonth(req);
  if (!m.locked) throw conflict(`Approve the payroll for ${monthLabel(m.month)} first`);
  return m;
};

payrollReportsRouter.get('/payroll/reports/:month/bank-sheet', requirePerm('payroll.manage'), async (req, res) => {
  const m = await lockedMonth(req);
  const rows = bankRows(m).filter((r) => r.account && r.ifsc);
  if (!rows.length) throw conflict('No employee with a salary this month has an account number and IFSC');
  await audit(req, { action: 'payroll.bank_sheet', entityType: 'payroll_run', entityId: m.run!.id, meta: { month: m.month, count: rows.length } });
  send(res, `Bank-Transfer-${m.month}.xlsx`, XLSX_TYPE, xlsx('Bank transfer', ['Employee number', 'Name', 'Bank', 'Account number', 'IFSC', 'Amount', 'Remark'],
    [...rows.map((r): Cell[] => [r.code, r.name, r.bankName, r.account, r.ifsc, r.amount, `Salary ${monthLabel(m.month)}`]), ['Total', null, null, null, null, rows.reduce((n, r) => n + r.amount, 0), null]]));
});

payrollReportsRouter.get('/payroll/reports/:month/:kind', requirePerm('payroll.read'), async (req, res) => {
  const m = await lockedMonth(req);
  const kind = String(req.params.kind);
  const done = () => audit(req, { action: 'payroll.report_download', entityType: 'payroll_run', entityId: m.run!.id, meta: { month: m.month, report: kind } });
  const table = async <T>(title: string, rows: T[], cols: [string, (r: T) => Cell, 'sum'?][]) => {
    const total = cols.map(([, f, s], i): Cell => (s ? rows.reduce((n, r) => n + Number(f(r) ?? 0), 0) : i === 0 ? 'Total' : null));
    await done();
    send(res, `${title.replace(/ /g, '-')}-${m.month}.xlsx`, XLSX_TYPE, xlsx(title, cols.map(([h]) => h), [...rows.map((r) => cols.map(([, f]) => f(r))), total]));
  };
  if (kind === 'pf') {
    return table('PF', pfRows(m.list, m.month, m.rules), [
      ['Employee number', (r) => r.code], ['Name', (r) => r.name], ['UAN', (r) => r.uan], ['Gross wages', (r) => r.gross, 'sum'], ['PF wages', (r) => r.pfWages, 'sum'], ['Pension wages', (r) => r.pensionWages, 'sum'], ['EDLI wages', (r) => r.edliWages, 'sum'],
      ['Employee PF', (r) => r.employee, 'sum'], ['Company pension', (r) => r.pension, 'sum'], ['Company PF', (r) => r.provident, 'sum'], ['EDLI', (r) => r.edli, 'sum'], ['Admin charge', (r) => r.admin, 'sum'], ['Unpaid days', (r) => r.unpaidDays],
    ]);
  }
  if (kind === 'pf-ecr') {
    const rows = pfRows(m.list, m.month, m.rules);
    if (!rows.length) throw conflict('Nobody has PF this month');
    const missing = rows.filter((r) => !/^\d{12}$/.test(r.uan ?? ''));
    if (missing.length) throw conflict(`The UAN was missing when this month was approved for ${missing.map((r) => r.name).join(', ')}. Add it to the employee, then reopen and approve the month again.`);
    await done();
    return send(res, `ECR-${m.month}.txt`, 'text/plain', ecrFile(rows));
  }
  if (kind === 'esi') {
    // Column order of the ESIC monthly contribution template.
    const rows = esiRows(m.list, m.rules);
    await done();
    return send(res, `ESI-${m.month}.xlsx`, XLSX_TYPE, xlsx('ESI', ['IP Number', 'IP Name', 'No of Days for which wages paid/payable during the month', 'Total Monthly Wages', 'Reason Code for Zero workings days', 'Last Working Day', 'Employee ESI', 'Company ESI'],
      rows.map((r) => [r.esiNumber, r.name, r.days, r.wages, null, r.lastWorkingDay, r.employee, r.employer])));
  }
  if (kind === 'pt') return table('Professional Tax', ptRows(m.list, INDIAN_STATES, m.state), [['Employee number', (r) => r.code], ['Name', (r) => r.name], ['State', (r) => r.state], ['Earnings', (r) => r.earnings, 'sum'], ['Professional tax', (r) => r.tax, 'sum']]);
  if (kind === 'tds') return table('TDS', tdsRows(m.list), [['Employee number', (r) => r.code], ['Name', (r) => r.name], ['PAN', (r) => r.pan], ['Earnings', (r) => r.earnings, 'sum'], ['Tax regime', (r) => r.regime], ['TDS', (r) => r.tds, 'sum']]);
  throw notFound('Report');
});

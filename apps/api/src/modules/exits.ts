import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { EmployeeExit, EmployeeLetter, Prisma } from '@prisma/client';
import { prisma, type Tx } from '../lib/db.js';
import { audit } from '../lib/audit.js';
import { loadAuthorizationBlock } from '../lib/authorization.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { renderLetterPdf, renderSettlementPdf } from '../lib/exitPdf.js';
import { emailState, sendToEmployee } from '../lib/hrMail.js';
import { nextNumber } from '../lib/numbering.js';
import { addMonths, daysInMonth, FIRST_MONTH, monthLabel, monthOf, rulesFor, taxYearStart, type PayslipCalc } from '../lib/payroll.js';
import { unpaidLeave } from '../lib/leave.js';
import type { PayslipCompany, PayslipEmployee } from '../lib/payslipPdf.js';
import { calculateSettlement, letterDraft, LETTER_TITLES, serviceLength, settlementDue, type SettlementCalc } from '../lib/settlement.js';
import { can, requirePerm, tid } from '../middleware/tenant.js';
import { parse } from '../middleware/validate.js';
import { companySnapshot, computeSlip, employeeInclude, employeeSnapshot, hrSnapshot, readFile, rupees, salaryIn, savedRules } from './payroll.js';

// Employees leaving: resignation → checklist → final settlement → approval (status Relieved) → letters.
// The last month's salary is paid either by the settlement or by the monthly payroll, never both: an approved
// settlement records its `salaryMonth`, and payroll.ts leaves the employee out of that month.
// Approved settlements and issued letters are printed only from what was stored.
export const exitsRouter = Router();

const num = (v: unknown) => Number(v ?? 0);
const TX = { timeout: 30_000 };
const DEFAULT_TASKS = ['Work handed over', 'Laptop and other equipment returned', 'ID and access cards returned', 'Email and other accounts closed', 'Company files and passwords handed over'];

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date').transform((s, ctx) => {
  const d = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) { ctx.addIssue({ code: 'custom', message: 'Invalid date' }); return z.NEVER; }
  return d;
});
const empty = <T extends z.ZodTypeAny>(s: T) => z.preprocess((v) => (typeof v === 'string' && !v.trim() ? null : v), s.nullable());
const today = () => new Date(`${new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10)}T00:00:00.000Z`); // India

const detailsSchema = z.object({
  type: z.enum(['RESIGNATION', 'TERMINATION', 'CONTRACT_END', 'RETIREMENT', 'OTHER']),
  noticeDate: empty(day),
  lastWorkingDay: day,
  reason: empty(z.string().trim().max(1000)),
});
const halfDays = (max: number) => z.coerce.number().min(0).max(max).multipleOf(0.5, 'Use whole or half days');
const label = empty(z.string().trim().max(60));
const settlementSchema = z.object({
  includeSalary: z.boolean(), lopDays: halfDays(31), overtime: rupees, bonus: rupees, tdsOverride: empty(rupees),
  leaveDays: halfDays(365), noticeDays: halfDays(365), dayRate: empty(z.coerce.number().positive().max(10_000_000).transform((v) => Math.round(v * 100) / 100)), gratuity: rupees,
  otherEarning: rupees, otherEarningLabel: label, advance: rupees, otherDeduction: rupees, otherDeductionLabel: label,
}).partial();

function assertDates(b: { noticeDate?: Date | null; lastWorkingDay: Date }, joiningDate: Date) {
  const fail = (field: string, message: string) => { throw badRequest(message, { fieldErrors: { [field]: [message] } }); };
  if (b.lastWorkingDay < joiningDate) fail('lastWorkingDay', 'The last working day cannot be before the joining date');
  if (b.noticeDate && b.noticeDate > b.lastWorkingDay) fail('noticeDate', 'This date cannot be after the last working day');
  if (b.noticeDate && b.noticeDate < joiningDate) fail('noticeDate', 'This date cannot be before the joining date');
}

/** Locks the exit for this transaction, so it cannot be approved while something in it changes. */
async function lockExit(tx: Tx, req: Request, id = String(req.params.id)): Promise<EmployeeExit> {
  await tx.$queryRaw`SELECT "id" FROM "EmployeeExit" WHERE "id" = ${id} AND "tenantId" = ${tid(req)} FOR UPDATE`;
  const x = await tx.employeeExit.findFirst({ where: { id, tenantId: tid(req) } });
  if (!x) throw notFound('Exit');
  return x;
}
function assertOpen(x: EmployeeExit) {
  if (x.status === 'APPROVED') throw conflict('This exit is approved. Reopen it to make changes.');
  if (x.status === 'WITHDRAWN') throw conflict('This exit was withdrawn');
}

/** The settlement as it would be approved now, and what the approver should know. */
async function computeSettlement(tx: Tx, x: EmployeeExit) {
  const month = monthOf(x.lastWorkingDay);
  const [e, tenant, saved, slips] = await Promise.all([
    tx.employee.findUniqueOrThrow({ where: { id: x.employeeId }, include: employeeInclude }),
    tx.tenant.findUniqueOrThrow({ where: { id: x.tenantId } }),
    savedRules(x.tenantId, tx),
    tx.payslip.findMany({ where: { employeeId: x.employeeId, tenantId: x.tenantId }, select: { totalEarnings: true, tds: true, calc: true, run: { select: { month: true, status: true } } } }),
  ]);
  const rules = rulesFor(month, saved);
  const locked = slips.filter((s) => s.run.status !== 'DRAFT');
  const lastSlip = locked.find((s) => s.run.month === month);
  const covered = month >= FIRST_MONTH;
  const salaryDue = x.includeSalary && covered && !lastSlip;
  const leaving = { ...e, lastWorkingDay: x.lastWorkingDay };
  const paid = locked.filter((s) => s.run.month >= taxYearStart(month) && s.run.month < month).map((s) => ({ month: s.run.month, earnings: num(s.totalEarnings), tds: num(s.tds), calc: s.calc as unknown as PayslipCalc }));
  const leaveDays = (await unpaidLeave(tx, x.tenantId, month, x.employeeId, x.lastWorkingDay)).get(x.employeeId) ?? 0;
  const inputs = { lopDays: num(x.lopDays), overtime: num(x.overtime), bonus: num(x.bonus), advance: 0, otherDeduction: 0, otherDeductionLabel: null, tdsOverride: x.tdsOverride === null ? null : num(x.tdsOverride) };
  const slip = salaryDue ? computeSlip(leaving, month, inputs, rules, tenant.stateCode, paid, leaveDays) : null;
  const gross = num((salaryIn(e, month) ?? e.salaries[0])?.gross);
  const calc = calculateSettlement({
    salary: slip?.calc ?? null, monthlyGross: gross, basisDays: rules.dayBasis === 'CALENDAR' ? daysInMonth(month) : Number(rules.dayBasis),
    dayRate: x.dayRate === null ? null : num(x.dayRate), leaveDays: num(x.leaveDays), noticeDays: num(x.noticeDays), gratuity: num(x.gratuity),
    otherEarning: num(x.otherEarning), otherEarningLabel: x.otherEarningLabel, advance: num(x.advance), otherDeduction: num(x.otherDeduction), otherDeductionLabel: x.otherDeductionLabel,
  });

  const warnings = [...(slip?.calc.warnings ?? [])];
  if (salaryDue && !slip) warnings.push(`No salary is set for ${monthLabel(month)}, so no salary is included.`);
  if (!gross && !x.dayRate && (calc.leaveDays || calc.noticeDays)) warnings.push('No salary is set. Enter the amount for one day of leave or notice.');
  if (lastSlip) {
    // A slip locked before the last working day was known may have paid the whole month.
    const c = lastSlip.calc as unknown as { paidDays: number; lopDays: number };
    const due = computeSlip(leaving, month, { ...inputs, lopDays: c.lopDays }, rules, tenant.stateCode, paid);
    if (due && c.paidDays > due.calc.paidDays) warnings.push(`The approved ${monthLabel(month)} slip paid ${c.paidDays} days, but only ${due.calc.paidDays} are due. Reopen that payroll or recover the difference here.`);
  }
  const before = addMonths(month, -1);
  if (covered && before >= FIRST_MONTH && before >= monthOf(e.joiningDate) && !locked.some((s) => s.run.month === before)) warnings.push(`There is no approved salary slip for ${monthLabel(before)}. That salary is not part of this settlement.`);
  const service = serviceLength(e.joiningDate, x.lastWorkingDay);
  if (!num(x.gratuity) && (service.years >= 5 || (service.years >= 1 && e.employmentType === 'CONTRACT'))) warnings.push('Gratuity may be due for this length of service. Check with your accountant and enter the amount.');
  if (calc.totalEarnings > 0 && calc.totalDeductions * 2 > calc.totalEarnings) warnings.push('Deductions are more than 50% of the amount payable.');
  if (calc.net < 0) warnings.push('The employee owes the company money.');
  return {
    calc, leaveDays: slip ? leaveDays : 0, warnings: [...new Set(warnings)], service, employee: e, tenant,
    salaryMonth: slip ? month : null,
    salarySource: slip ? 'SETTLEMENT' as const : lastSlip ? 'PAID' as const : x.includeSalary ? 'NONE' as const : 'PAYROLL' as const,
    snapshot: slip ? slip.data.employeeSnapshot as unknown as PayslipEmployee : employeeSnapshot(leaving, month, null),
  };
}

// ───────────────────────── Exits ─────────────────────────

exitsRouter.get('/hr/exits', requirePerm('employees.manage'), async (req, res) => {
  const rows = await prisma.employeeExit.findMany({
    where: { tenantId: tid(req) }, orderBy: { lastWorkingDay: 'desc' }, take: 500,
    select: {
      id: true, status: true, type: true, lastWorkingDay: true, paidAt: true, settlement: true,
      employee: { select: { id: true, code: true, name: true, position: { select: { title: true } } } },
      tasks: { select: { doneAt: true } }, letters: { where: { cancelledAt: null }, select: { number: true } },
    },
  });
  res.json(rows.map(({ tasks, letters, settlement, employee: { position, ...employee }, ...x }) => ({
    ...x,
    // Still something to do: not approved, not paid, or no letter yet.
    pending: x.status === 'OPEN' || (x.status === 'APPROVED' && (!letters.length || (!x.paidAt && (settlement as unknown as SettlementCalc | null)?.net !== 0))),
    employee: { ...employee, position: position.title }, dueDate: settlementDue(x.lastWorkingDay), tasks: tasks.length, tasksDone: tasks.filter((t) => t.doneAt).length, letters: letters.map((l) => l.number),
  })));
});

exitsRouter.post('/employees/:id/exit', requirePerm('employees.manage'), async (req, res) => {
  const body = parse(detailsSchema.partial({ noticeDate: true, reason: true }), req.body);
  const e = await prisma.employee.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) } });
  if (!e) throw notFound('Employee');
  assertDates(body, e.joiningDate);
  const x = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Employee" WHERE "id" = ${e.id} FOR UPDATE`;
    if (await tx.employeeExit.findUnique({ where: { activeKey: e.id } })) throw conflict(`${e.name} already has an exit in progress`);
    const created = await tx.employeeExit.create({
      data: {
        ...body, tenantId: tid(req), employeeId: e.id, activeKey: e.id, previousStatus: e.status, previousLastDay: e.lastWorkingDay, createdById: req.user!.id,
        tasks: { create: DEFAULT_TASKS.map((l, sort) => ({ label: l, sort })) },
      },
    });
    // Someone already marked Relieved (an old record) stays so.
    await tx.employee.update({ where: { id: e.id }, data: { lastWorkingDay: body.lastWorkingDay, ...(e.status === 'RELIEVED' ? {} : { status: 'NOTICE' }) } });
    return created;
  });
  await audit(req, { action: 'exits.create', entityType: 'employee_exit', entityId: x.id, meta: { employee: e.code, lastWorkingDay: body.lastWorkingDay.toISOString().slice(0, 10) } });
  res.status(201).json({ id: x.id });
});

const lettersOf = async (x: { id: string }, tenantId: string) => {
  const letters = await prisma.employeeLetter.findMany({ where: { exitId: x.id }, orderBy: { createdAt: 'desc' }, select: { id: true, number: true, kind: true, issueDate: true, cancelledAt: true, cancelReason: true } });
  const mail = await emailState(tenantId, 'employee_letter', letters.map((l) => l.id));
  return letters.map((l) => ({ ...l, title: LETTER_TITLES[l.kind as keyof typeof LETTER_TITLES], email: mail.get(l.id) ?? null }));
};

exitsRouter.get('/hr/exits/:id', requirePerm('employees.manage'), async (req, res) => {
  const x = await prisma.employeeExit.findFirst({
    where: { id: String(req.params.id), tenantId: tid(req) },
    include: { tasks: { orderBy: [{ sort: 'asc' }, { id: 'asc' }] }, employee: { select: { id: true, code: true, name: true, status: true, joiningDate: true, personalEmail: true, officeEmail: true, position: { select: { title: true, department: { select: { name: true } } } } } } },
  });
  if (!x) throw notFound('Exit');
  const { settlement, company: _c, authorization: _a, employeeSnapshot: _s, employee: { position, ...employee }, includeSalary, lopDays, overtime, bonus, tdsOverride, leaveDays, noticeDays, dayRate, gratuity, otherEarning, otherEarningLabel, advance, otherDeduction, otherDeductionLabel, tasks, ...rest } = x;
  const [letters, mail] = await Promise.all([lettersOf(x, tid(req)), emailState(tid(req), 'settlement', [x.id])]);
  const people = await prisma.user.findMany({ where: { id: { in: tasks.map((t) => t.doneById).filter((v): v is string => !!v) } }, select: { id: true, name: true } });
  const base = {
    ...rest, today: today(), dueDate: settlementDue(x.lastWorkingDay), service: serviceLength(employee.joiningDate, x.lastWorkingDay),
    employee: { ...employee, position: position.title, department: position.department.name },
    tasks: tasks.map((t) => ({ id: t.id, label: t.label, doneAt: t.doneAt, doneBy: people.find((p) => p.id === t.doneById)?.name ?? null })), letters, settlementEmail: mail.get(x.id) ?? null,
  };
  // Amounts only for people who may see salaries.
  if (!can(req, 'payroll.read') || x.status === 'WITHDRAWN') return res.json({ ...base, settlement: null });
  await audit(req, { action: 'exits.view_settlement', entityType: 'employee_exit', entityId: x.id, meta: { employee: employee.code } });
  const live = x.status === 'OPEN' ? await computeSettlement(prisma, x) : null;
  res.json({
    ...base,
    settlement: {
      inputs: { includeSalary, lopDays, overtime, bonus, tdsOverride, leaveDays, noticeDays, dayRate, gratuity, otherEarning, otherEarningLabel, advance, otherDeduction, otherDeductionLabel },
      leaveDays: live?.leaveDays ?? 0, calc: live?.calc ?? settlement, warnings: live?.warnings ?? [], salarySource: live?.salarySource ?? (x.salaryMonth ? 'SETTLEMENT' : null),
    },
  });
});

exitsRouter.patch('/hr/exits/:id', requirePerm('employees.manage'), async (req, res) => {
  const body = parse(detailsSchema.partial(), req.body);
  const x = await prisma.$transaction(async (tx) => {
    const cur = await lockExit(tx, req);
    assertOpen(cur);
    const e = await tx.employee.findUniqueOrThrow({ where: { id: cur.employeeId } });
    assertDates({ noticeDate: body.noticeDate === undefined ? cur.noticeDate : body.noticeDate, lastWorkingDay: body.lastWorkingDay ?? cur.lastWorkingDay }, e.joiningDate);
    if (body.lastWorkingDay) await tx.employee.update({ where: { id: e.id }, data: { lastWorkingDay: body.lastWorkingDay } });
    return tx.employeeExit.update({ where: { id: cur.id }, data: body });
  });
  await audit(req, { action: 'exits.update', entityType: 'employee_exit', entityId: x.id, meta: { fields: Object.keys(body) } });
  res.json({ ok: true });
});

exitsRouter.post('/hr/exits/:id/withdraw', requirePerm('employees.manage'), async (req, res) => {
  const x = await prisma.$transaction(async (tx) => {
    const cur = await lockExit(tx, req);
    assertOpen(cur);
    // A payroll locked after a settlement had taken over that month would now be missing this salary.
    const month = monthOf(cur.lastWorkingDay);
    const run = await tx.payrollRun.findFirst({ where: { tenantId: cur.tenantId, month, status: { not: 'DRAFT' } }, include: { payslips: { where: { employeeId: cur.employeeId }, select: { id: true } } } });
    if (run && !run.payslips.length && cur.reopenReason) throw conflict(`Payroll for ${monthLabel(month)} was approved without this employee. Reopen it first, then withdraw the exit.`);
    await tx.employee.update({ where: { id: cur.employeeId }, data: { status: cur.previousStatus, lastWorkingDay: cur.previousLastDay } });
    return tx.employeeExit.update({ where: { id: cur.id }, data: { status: 'WITHDRAWN', activeKey: null } });
  });
  await audit(req, { action: 'exits.withdraw', entityType: 'employee_exit', entityId: x.id });
  res.json({ ok: true });
});

// ── Checklist ──

exitsRouter.post('/hr/exits/:id/tasks', requirePerm('employees.manage'), async (req, res) => {
  const body = parse(z.object({ label: z.string().trim().min(2).max(120) }), req.body);
  const task = await prisma.$transaction(async (tx) => {
    const x = await lockExit(tx, req);
    assertOpen(x);
    const tasks = await tx.exitTask.findMany({ where: { exitId: x.id }, select: { sort: true } });
    if (tasks.length >= 40) throw badRequest('The checklist can have at most 40 items');
    return tx.exitTask.create({ data: { exitId: x.id, label: body.label, sort: Math.max(-1, ...tasks.map((t) => t.sort)) + 1 } });
  });
  await audit(req, { action: 'exits.task_add', entityType: 'employee_exit', entityId: task.exitId, meta: body });
  res.status(201).json(task);
});
exitsRouter.patch('/hr/exits/:id/tasks/:taskId', requirePerm('employees.manage'), async (req, res) => {
  const { done } = parse(z.object({ done: z.boolean() }), req.body);
  const t = await prisma.$transaction(async (tx) => {
    const x = await lockExit(tx, req);
    assertOpen(x);
    const task = await tx.exitTask.findFirst({ where: { id: String(req.params.taskId), exitId: x.id } });
    if (!task) throw notFound('Checklist item');
    return tx.exitTask.update({ where: { id: task.id }, data: done ? { doneAt: new Date(), doneById: req.user!.id } : { doneAt: null, doneById: null } });
  });
  await audit(req, { action: 'exits.task', entityType: 'employee_exit', entityId: t.exitId, meta: { label: t.label, done } });
  res.json({ ok: true });
});
exitsRouter.delete('/hr/exits/:id/tasks/:taskId', requirePerm('employees.manage'), async (req, res) => {
  const t = await prisma.$transaction(async (tx) => {
    const x = await lockExit(tx, req);
    assertOpen(x);
    const task = await tx.exitTask.findFirst({ where: { id: String(req.params.taskId), exitId: x.id } });
    if (!task) throw notFound('Checklist item');
    return tx.exitTask.delete({ where: { id: task.id } });
  });
  await audit(req, { action: 'exits.task_remove', entityType: 'employee_exit', entityId: t.exitId, meta: { label: t.label } });
  res.json({ ok: true });
});

// ── Settlement ──

exitsRouter.patch('/hr/exits/:id/settlement', requirePerm('payroll.manage'), async (req, res) => {
  const body = parse(settlementSchema, req.body);
  const x = await prisma.$transaction(async (tx) => {
    const cur = await lockExit(tx, req);
    assertOpen(cur);
    return tx.employeeExit.update({ where: { id: cur.id }, data: body });
  });
  await audit(req, { action: 'exits.settlement_update', entityType: 'employee_exit', entityId: x.id, meta: { fields: Object.keys(body) } });
  res.json({ ok: true });
});

exitsRouter.post('/hr/exits/:id/approve', requirePerm('payroll.approve'), async (req, res) => {
  const body = parse(z.object({ net: z.number(), reason: z.string().trim().max(500).optional() }), req.body);
  const x = await prisma.$transaction(async (tx) => {
    const cur = await lockExit(tx, req);
    assertOpen(cur);
    if (cur.lastWorkingDay > today()) throw conflict('Approve on or after the last working day');
    const open = await tx.exitTask.count({ where: { exitId: cur.id, doneAt: null } });
    if (open && (body.reason ?? '').length < 3) throw badRequest(`${open} checklist item${open === 1 ? ' is' : 's are'} not done. Write a reason to continue.`);
    const month = monthOf(cur.lastWorkingDay);
    // Holding the month's payroll row stops it from being approved with this employee at the same moment.
    await tx.$queryRaw`SELECT "id" FROM "PayrollRun" WHERE "tenantId" = ${cur.tenantId} AND "month" = ${month} FOR UPDATE`;
    const earlier = await tx.payslip.findFirst({ where: { employeeId: cur.employeeId, run: { status: 'DRAFT', month: { lt: month } } }, select: { run: { select: { month: true } } } });
    if (earlier) throw conflict(`Approve the payroll for ${monthLabel(earlier.run.month)} first. It includes this employee, and the final TDS depends on it.`);
    const s = await computeSettlement(tx, cur);
    if (s.calc.net !== body.net) throw conflict('The settlement changed since you opened this page. Check the new figures and approve again.');
    if (s.salaryMonth) await tx.payslip.deleteMany({ where: { employeeId: cur.employeeId, run: { month, status: 'DRAFT' } } });
    await tx.employee.update({ where: { id: cur.employeeId }, data: { status: 'RELIEVED', lastWorkingDay: cur.lastWorkingDay } });
    return tx.employeeExit.update({
      where: { id: cur.id },
      data: {
        status: 'APPROVED', approvedAt: new Date(), approvedById: req.user!.id, overrideReason: open ? body.reason : null, salaryMonth: s.salaryMonth,
        settlement: s.calc as unknown as Prisma.InputJsonObject, company: companySnapshot(s.tenant) as unknown as Prisma.InputJsonObject,
        authorization: hrSnapshot(s.tenant), employeeSnapshot: s.snapshot as unknown as Prisma.InputJsonObject,
      },
    });
  }, TX);
  await audit(req, { action: 'exits.approve', entityType: 'employee_exit', entityId: x.id, meta: { salaryMonth: x.salaryMonth, checklistReason: x.overrideReason } });
  res.json({ ok: true });
});

exitsRouter.post('/hr/exits/:id/reopen', requirePerm('payroll.approve'), async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().min(3, 'Write the reason').max(500) }), req.body);
  const x = await prisma.$transaction(async (tx) => {
    const cur = await lockExit(tx, req);
    if (cur.status !== 'APPROVED') throw conflict('This exit is not approved');
    if (await tx.employeeLetter.findFirst({ where: { exitId: cur.id, cancelledAt: null } })) throw conflict('Cancel the issued letters first');
    await tx.employee.update({ where: { id: cur.employeeId }, data: { status: 'NOTICE' } });
    return tx.employeeExit.update({
      where: { id: cur.id },
      data: { status: 'OPEN', reopenReason: reason, approvedAt: null, approvedById: null, overrideReason: null, paidAt: null, paymentReference: null, salaryMonth: null },
    });
  });
  await audit(req, { action: 'exits.reopen', entityType: 'employee_exit', entityId: x.id, meta: { reason } });
  res.json({ ok: true });
});

exitsRouter.post('/hr/exits/:id/paid', requirePerm('payroll.manage'), async (req, res) => {
  const body = parse(z.object({ paidAt: day, reference: empty(z.string().trim().max(120)).optional() }), req.body);
  const x = await prisma.$transaction(async (tx) => {
    const cur = await lockExit(tx, req);
    if (cur.status !== 'APPROVED') throw conflict('Approve the settlement before marking it paid');
    if (cur.paidAt) throw conflict('This settlement is already marked paid');
    if (body.paidAt < cur.lastWorkingDay && body.paidAt < (cur.noticeDate ?? cur.lastWorkingDay)) throw badRequest('The payment date is before the exit');
    return tx.employeeExit.update({ where: { id: cur.id }, data: { paidAt: body.paidAt, paymentReference: body.reference ?? null } });
  });
  await audit(req, { action: 'exits.paid', entityType: 'employee_exit', entityId: x.id, meta: { paidAt: body.paidAt.toISOString().slice(0, 10) } });
  res.json({ ok: true });
});

export const fileName = (name: string, code: string) => `${name}-${code.replace(/[^\w-]/g, '-')}.pdf`;
export function sendPdf(res: Response, pdf: Buffer, name: string) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Disposition', `inline; filename="${name}"`);
  res.send(pdf);
}

export async function settlementPdf(tenantId: string, id: string) {
  const x = await prisma.employeeExit.findFirst({ where: { id, tenantId } });
  if (!x || x.status === 'WITHDRAWN') throw notFound('Settlement');
  const live = x.status === 'OPEN' ? await computeSettlement(prisma, x) : null;
  const company = live ? companySnapshot(live.tenant) : x.company as unknown as PayslipCompany;
  const employee = live ? live.snapshot : x.employeeSnapshot as unknown as PayslipEmployee;
  const month = live ? live.salaryMonth : x.salaryMonth;
  const [logo, authorization] = await Promise.all([readFile(x.tenantId, company.logoFileId), loadAuthorizationBlock(x.tenantId, 'invoice', live ? hrSnapshot(live.tenant) : x.authorization)]);
  const data = await renderSettlementPdf({
    draft: !!live, issuedAt: x.approvedAt ?? new Date(), lastWorkingDay: x.lastWorkingDay, paidAt: x.paidAt, employee, company, logo, authorization,
    calc: live?.calc ?? x.settlement as unknown as SettlementCalc, month: month && monthLabel(month),
  });
  return { x, data, name: fileName('Final-Settlement', employee.code) };
}
exitsRouter.get('/hr/exits/:id/settlement/pdf', requirePerm('payroll.read'), async (req, res) => {
  const { x, data, name } = await settlementPdf(tid(req), String(req.params.id));
  await audit(req, { action: 'exits.settlement_download', entityType: 'employee_exit', entityId: x.id });
  sendPdf(res, data, name);
});
exitsRouter.post('/hr/exits/:id/settlement/email', requirePerm('payroll.manage'), async (req, res) => {
  const { x, data, name } = await settlementPdf(tid(req), String(req.params.id));
  if (x.status !== 'APPROVED') throw conflict('Approve the settlement before emailing it');
  res.json(await sendToEmployee(req, x.employeeId, { entityType: 'settlement', entityId: x.id, subject: 'Your final settlement', line: 'Your final settlement statement is attached.', file: { name, data } }));
});

// ───────────────────────── Letters ─────────────────────────

const kind = z.enum(['COMBINED', 'RELIEVING', 'EXPERIENCE']);
async function approvedExit(req: Request) {
  const x = await prisma.employeeExit.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) }, include: { employee: { include: { positions: { orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }] } } } } });
  if (!x) throw notFound('Exit');
  if (x.status !== 'APPROVED') throw conflict('Letters can be issued after the exit is approved');
  return x;
}

exitsRouter.post('/hr/exits/:id/letter-draft', requirePerm('employees.manage'), async (req, res) => {
  const body = parse(z.object({ kind, work: empty(z.string().trim().max(500)).optional() }), req.body);
  const x = await approvedExit(req);
  const e = x.employee;
  res.json({
    body: letterDraft({
      kind: body.kind, type: x.type, company: (x.company as unknown as PayslipCompany).name, name: e.name, code: e.code, joiningDate: e.joiningDate, lastWorkingDay: x.lastWorkingDay, noticeDate: x.noticeDate,
      positions: e.positions.filter((p) => p.effectiveFrom <= x.lastWorkingDay).map((p) => ({ title: p.title, department: p.department, from: p.effectiveFrom })), work: body.work ?? null,
    }),
  });
});

type Printable = Pick<EmployeeLetter, 'tenantId' | 'kind' | 'issueDate' | 'body' | 'company' | 'authorization' | 'cancelledAt'> & { number: string | null };
export async function letterPdf(l: Printable, employee: { name: string; code: string }) {
  const company = l.company as unknown as PayslipCompany;
  const [logo, authorization] = await Promise.all([readFile(l.tenantId, company.logoFileId), loadAuthorizationBlock(l.tenantId, 'invoice', l.authorization)]);
  return renderLetterPdf({ kind: l.kind as z.infer<typeof kind>, number: l.number, issueDate: l.issueDate, recipient: employee, body: l.body, company, logo, authorization, mark: l.cancelledAt ? 'CANCELLED' : l.number ? null : 'DRAFT' });
}

const letterSchema = z.object({ kind, body: z.string().trim().min(20, 'Write the letter').max(6000) });

exitsRouter.post('/hr/exits/:id/letters/preview', requirePerm('employees.manage'), async (req, res) => {
  const body = parse(letterSchema, req.body);
  const x = await approvedExit(req);
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: x.tenantId } });
  sendPdf(res, await letterPdf({ ...body, tenantId: x.tenantId, number: null, issueDate: today(), cancelledAt: null, company: companySnapshot(tenant) as unknown as Prisma.JsonObject, authorization: hrSnapshot(tenant) }, x.employee), 'Letter-preview.pdf');
});

exitsRouter.post('/hr/exits/:id/letters', requirePerm('employees.manage'), async (req, res) => {
  const body = parse(letterSchema, req.body);
  await approvedExit(req);
  const letter = await prisma.$transaction(async (tx) => {
    const x = await lockExit(tx, req);
    if (x.status !== 'APPROVED') throw conflict('Letters can be issued after the exit is approved');
    const same = await tx.employeeLetter.findFirst({ where: { exitId: x.id, kind: body.kind, cancelledAt: null } });
    if (same) throw conflict(`${same.number} is already issued. Cancel it to issue a corrected one.`);
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: x.tenantId } });
    return tx.employeeLetter.create({
      data: {
        ...body, tenantId: x.tenantId, employeeId: x.employeeId, exitId: x.id, number: await nextNumber(tx, x.tenantId, 'LETTER'), issueDate: today(), issuedById: req.user!.id,
        company: companySnapshot(tenant) as unknown as Prisma.InputJsonObject, authorization: hrSnapshot(tenant),
      },
    });
  });
  await audit(req, { action: 'letters.issue', entityType: 'employee_letter', entityId: letter.id, meta: { number: letter.number, kind: letter.kind } });
  res.status(201).json({ id: letter.id, number: letter.number });
});

async function letterOf(req: Request) {
  const l = await prisma.employeeLetter.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) }, include: { employee: { select: { name: true, code: true } }, exit: { select: { employeeSnapshot: true } } } });
  if (!l) throw notFound('Letter');
  // Name and number as they were on approval, so a later edit of the record does not alter the letter.
  const s = l.exit.employeeSnapshot as unknown as PayslipEmployee | null;
  return { l, employee: s ? { name: s.name, code: s.code } : l.employee };
}
exitsRouter.get('/hr/letters/:id/pdf', requirePerm('employees.manage'), async (req, res) => {
  const { l, employee } = await letterOf(req);
  await audit(req, { action: 'letters.download', entityType: 'employee_letter', entityId: l.id, meta: { number: l.number } });
  sendPdf(res, await letterPdf(l, employee), fileName(LETTER_TITLES[l.kind as z.infer<typeof kind>].replace(/ /g, '-'), l.number));
});
exitsRouter.post('/hr/letters/:id/email', requirePerm('employees.manage'), async (req, res) => {
  const { l, employee } = await letterOf(req);
  if (l.cancelledAt) throw conflict('This letter is cancelled');
  const title = LETTER_TITLES[l.kind as z.infer<typeof kind>];
  res.json(await sendToEmployee(req, l.employeeId, { entityType: 'employee_letter', entityId: l.id, subject: `Your ${title.toLowerCase()}`, line: `Your ${title.toLowerCase()} (${l.number}) is attached.`, file: { name: fileName(title.replace(/ /g, '-'), l.number), data: await letterPdf(l, employee) } }));
});
exitsRouter.post('/hr/letters/:id/cancel', requirePerm('employees.manage'), async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().min(3, 'Write the reason').max(500) }), req.body);
  const { l } = await letterOf(req);
  const done = await prisma.employeeLetter.updateMany({ where: { id: l.id, cancelledAt: null }, data: { cancelledAt: new Date(), cancelReason: reason } });
  if (!done.count) throw conflict('This letter is already cancelled');
  await audit(req, { action: 'letters.cancel', entityType: 'employee_letter', entityId: l.id, meta: { number: l.number, reason } });
  res.json({ ok: true });
});

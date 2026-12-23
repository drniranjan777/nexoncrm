import { Router, type Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/db.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { balances } from '../lib/leave.js';
import { notify, usersWithPermission } from '../lib/notify.js';
import { ageOn, FIRST_MONTH, monthEnd, addMonths, taxYearStart, type Declaration, type PayslipCalc } from '../lib/payroll.js';
import { renderPayslipPdf, type PayslipEmployee } from '../lib/payslipPdf.js';
import { LETTER_TITLES } from '../lib/settlement.js';
import { requirePerm, tid } from '../middleware/tenant.js';
import { parse } from '../middleware/validate.js';
import { mask } from './employees.js';
import { fileName, letterPdf, sendPdf, settlementPdf } from './exits.js';
import { cancelLeave, createLeave, decideLeave, leaveInput, presentRequests, requestInclude, today, yearOf } from './leave.js';
import { rupees, slipContext, slipName, thisMonth } from './payroll.js';

// My HR: what a person sees of their own employee record. The record is always the one linked to the signed-in account
// in this workspace; no request can name another employee.
export const selfServiceRouter = Router();

async function self(req: Request) {
  const e = await prisma.employee.findUnique({
    where: { tenantId_userId: { tenantId: tid(req), userId: req.user!.id } },
    include: { position: { include: { department: true } }, manager: { select: { name: true } }, _count: { select: { reports: { where: { status: { not: 'RELIEVED' } } } } } },
  });
  if (!e) throw notFound('Your employee record');
  return e;
}

selfServiceRouter.get('/my-hr', async (req, res) => {
  const e = await self(req);
  const holidays = await prisma.holiday.findMany({ where: { tenantId: tid(req), date: { gte: today() } }, orderBy: { date: 'asc' }, take: 5, select: { date: true, name: true } });
  res.json({
    code: e.code, name: e.name, status: e.status, position: e.position.title, department: e.position.department.name, manager: e.manager?.name ?? null, managesTeam: e.status !== 'RELIEVED' && e._count.reports > 0,
    joiningDate: e.joiningDate, lastWorkingDay: e.lastWorkingDay, employmentType: e.employmentType, workLocation: e.workLocation,
    mobile: e.mobile, personalEmail: e.personalEmail, officeEmail: e.officeEmail, address: [e.addressLine, e.city, e.state, e.postalCode].filter(Boolean).join(', ') || null,
    emergencyName: e.emergencyName, emergencyPhone: e.emergencyPhone,
    bankName: e.bankName, bankAccount: mask(e.bankAccount), bankIfsc: e.bankIfsc, pan: mask(e.pan), uan: mask(e.uan), esiNumber: mask(e.esiNumber),
    holidays, balances: await balances(prisma, e, today().getUTCFullYear()),
  });
});

// ── Salary slips: approved months only ──

const approved = { status: { not: 'DRAFT' } } satisfies Prisma.PayrollRunWhereInput;

selfServiceRouter.get('/my-hr/payslips', async (req, res) => {
  const e = await self(req);
  const slips = await prisma.payslip.findMany({ where: { tenantId: tid(req), employeeId: e.id, run: approved }, orderBy: { run: { month: 'desc' } }, take: 120, select: { id: true, calc: true, run: { select: { month: true, status: true, paidAt: true } } } });
  await audit(req, { action: 'self.view_salary', entityType: 'employee', entityId: e.id, meta: { code: e.code } });
  res.json(slips.map(({ run, calc, ...s }) => { const { warnings: _w, employer: _e, cost: _c, ...c } = calc as unknown as PayslipCalc; return { ...s, ...run, calc: c }; }));
});

selfServiceRouter.get('/my-hr/payslips/:id/pdf', async (req, res) => {
  const e = await self(req);
  const slip = await prisma.payslip.findFirst({ where: { id: String(req.params.id), tenantId: tid(req), employeeId: e.id, run: approved }, include: { run: true } });
  if (!slip) throw notFound('Salary slip');
  const pdf = await renderPayslipPdf({ ...(await slipContext(slip.run)), employee: slip.employeeSnapshot as unknown as PayslipEmployee, calc: slip.calc as unknown as PayslipCalc });
  await audit(req, { action: 'self.payslip_download', entityType: 'payslip', entityId: slip.id, meta: { month: slip.run.month, employee: e.code } });
  sendPdf(res, pdf, slipName((slip.employeeSnapshot as unknown as PayslipEmployee).code, slip.run.month));
});

// ── Letters and final settlement ──

selfServiceRouter.get('/my-hr/documents', async (req, res) => {
  const e = await self(req);
  const [letters, exit] = await Promise.all([
    prisma.employeeLetter.findMany({ where: { tenantId: tid(req), employeeId: e.id, cancelledAt: null }, orderBy: { createdAt: 'desc' }, select: { id: true, number: true, kind: true, issueDate: true } }),
    prisma.employeeExit.findFirst({ where: { tenantId: tid(req), employeeId: e.id, status: 'APPROVED' }, select: { id: true, lastWorkingDay: true, approvedAt: true, paidAt: true } }),
  ]);
  res.json({ letters: letters.map((l) => ({ ...l, title: LETTER_TITLES[l.kind as keyof typeof LETTER_TITLES] })), settlement: exit });
});
selfServiceRouter.get('/my-hr/letters/:id/pdf', async (req, res) => {
  const e = await self(req);
  const l = await prisma.employeeLetter.findFirst({ where: { id: String(req.params.id), tenantId: tid(req), employeeId: e.id, cancelledAt: null }, include: { exit: { select: { employeeSnapshot: true } } } });
  if (!l) throw notFound('Letter');
  const s = (l.exit.employeeSnapshot as unknown as PayslipEmployee | null) ?? e;
  await audit(req, { action: 'self.letter_download', entityType: 'employee_letter', entityId: l.id, meta: { number: l.number } });
  sendPdf(res, await letterPdf(l, { name: s.name, code: s.code }), fileName(LETTER_TITLES[l.kind as keyof typeof LETTER_TITLES].replace(/ /g, '-'), l.number));
});
selfServiceRouter.get('/my-hr/settlement/pdf', async (req, res) => {
  const e = await self(req);
  const x = await prisma.employeeExit.findFirst({ where: { tenantId: tid(req), employeeId: e.id, status: 'APPROVED' }, select: { id: true } });
  if (!x) throw notFound('Settlement');
  const { data, name } = await settlementPdf(tid(req), x.id);
  await audit(req, { action: 'self.settlement_download', entityType: 'employee_exit', entityId: x.id });
  sendPdf(res, data, name);
});

// ── Leave ──

selfServiceRouter.get('/my-hr/leave', async (req, res) => {
  const e = await self(req);
  const year = yearOf(req.query.year);
  const [requests, holidays, t, b, types] = await Promise.all([
    prisma.leaveRequest.findMany({ where: { tenantId: tid(req), employeeId: e.id }, include: requestInclude, orderBy: [{ from: 'desc' }, { createdAt: 'desc' }], take: 200 }),
    prisma.holiday.findMany({ where: { tenantId: tid(req), date: { gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) } }, orderBy: { date: 'asc' }, select: { date: true, name: true } }),
    prisma.tenant.findUniqueOrThrow({ where: { id: tid(req) }, select: { weeklyOff: true } }),
    balances(prisma, e, year),
    prisma.leaveType.findMany({ where: { tenantId: tid(req), isActive: true }, orderBy: [{ paid: 'desc' }, { name: 'asc' }], select: { id: true, name: true, paid: true } }),
  ]);
  res.json({ year, today: today(), canApply: e.status !== 'RELIEVED', balances: b, types, requests: await presentRequests(requests), holidays, weeklyOff: t.weeklyOff });
});
selfServiceRouter.post('/my-hr/leave', async (req, res) => {
  const e = await self(req);
  if (e.status === 'RELIEVED') throw forbidden('You can no longer request leave');
  const body = parse(leaveInput, req.body);
  const DAY = 86_400_000;
  if (body.from.getTime() < today().getTime() - 60 * DAY) throw badRequest('This is more than 60 days ago. Ask HR to add it.');
  if (body.to.getTime() > today().getTime() + 366 * DAY) throw badRequest('Leave can be requested up to a year ahead');
  res.status(201).json({ id: await createLeave(req, { ...body, employeeId: e.id }, false) });
});
selfServiceRouter.post('/my-hr/leave/:id/cancel', async (req, res) => {
  await cancelLeave(req, (await self(req)).id);
  res.json({ ok: true });
});

// ── Requests of the people who report to me ──

async function team(req: Request): Promise<Prisma.LeaveRequestWhereInput> {
  const e = await self(req);
  if (e.status === 'RELIEVED') throw forbidden('You no longer manage a team');
  return { employee: { managerId: e.id } };
}
selfServiceRouter.get('/my-hr/team', async (req, res) => {
  const rows = await prisma.leaveRequest.findMany({ where: { AND: [{ tenantId: tid(req) }, await team(req)] }, include: requestInclude, orderBy: [{ from: 'desc' }, { createdAt: 'desc' }], take: 200 });
  res.json(await presentRequests(rows));
});
selfServiceRouter.post('/my-hr/team/:id/decide', async (req, res) => {
  await decideLeave(req, await team(req));
  res.json({ ok: true });
});

// ───────────────────────── Tax regime and declaration ─────────────────────────

const money = rupees.default(0);
const declarationSchema = z.object({ regime: z.enum(['NEW', 'OLD']), rent: money, metro: z.boolean().default(false), section80C: money, section80D: money, nps: money, homeLoanInterest: money, other: money });
const present = (d: { submitted: unknown; submittedAt: Date | null; accepted: unknown; acceptedAt: Date | null; note: string | null } | null) => ({
  submitted: (d?.submitted as Declaration | null) ?? null, submittedAt: d?.submittedAt ?? null, accepted: (d?.accepted as Declaration | null) ?? null, acceptedAt: d?.acceptedAt ?? null, note: d?.note ?? null,
});
const taxYear = (v: unknown) => {
  const y = String(v ?? '');
  const now = taxYearStart(thisMonth());
  return /^\d{4}-04$/.test(y) && y >= FIRST_MONTH && y <= addMonths(now, 12) ? y : now;
};
const find = (employeeId: string, year: string) => prisma.taxDeclaration.findUnique({ where: { employeeId_taxYear: { employeeId, taxYear: year } } });

selfServiceRouter.get('/my-hr/tax', async (req, res) => {
  const e = await self(req);
  const year = taxYear(req.query.year);
  const last = await prisma.payslip.findFirst({ where: { employeeId: e.id, tenantId: tid(req), run: { ...approved, month: { gte: year, lte: addMonths(year, 11) } } }, orderBy: { run: { month: 'desc' } }, select: { calc: true, run: { select: { month: true } } } });
  res.json({ year, ...present(await find(e.id, year)), hasBirthDate: !!e.dateOfBirth, canEdit: e.status !== 'RELIEVED', estimate: last ? { month: last.run.month, ...(last.calc as unknown as PayslipCalc).tax } : null });
});
selfServiceRouter.put('/my-hr/tax', async (req, res) => {
  const e = await self(req);
  if (e.status === 'RELIEVED') throw conflict('The declaration can no longer be changed');
  const body = parse(declarationSchema.extend({ year: z.string().optional() }), req.body);
  const { year: y, ...declaration } = body;
  const year = taxYear(y);
  const data = { submitted: declaration, submittedAt: new Date(), note: null };
  await prisma.taxDeclaration.upsert({ where: { employeeId_taxYear: { employeeId: e.id, taxYear: year } }, create: { tenantId: tid(req), employeeId: e.id, taxYear: year, ...data }, update: data });
  await audit(req, { action: 'self.tax_declaration', entityType: 'employee', entityId: e.id, meta: { code: e.code, year, regime: declaration.regime } });
  await notify(tid(req), (await usersWithPermission(tid(req), 'payroll.manage')).filter((u) => u !== req.user!.id), { title: `${e.name} sent a tax declaration`, body: 'Check the proofs and accept it. The TDS changes only after that.', link: `/employees/${e.id}?tab=tax` });
  res.json({ ok: true });
});

async function employeeOf(req: Request) {
  const e = await prisma.employee.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) } });
  if (!e) throw notFound('Employee');
  return e;
}
selfServiceRouter.get('/employees/:id/tax', requirePerm('payroll.read'), async (req, res) => {
  const e = await employeeOf(req);
  const year = taxYear(req.query.year);
  await audit(req, { action: 'payroll.view_tax', entityType: 'employee', entityId: e.id, meta: { code: e.code, year } });
  res.json({ year, ...present(await find(e.id, year)), hasBirthDate: !!e.dateOfBirth, age: e.dateOfBirth ? ageOn(e.dateOfBirth, monthEnd(addMonths(year, 11))) : null });
});
/** HR accepts a declaration, with corrected amounts if the proofs differ, or sends it back with a note. */
selfServiceRouter.put('/employees/:id/tax', requirePerm('payroll.manage'), async (req, res) => {
  const e = await employeeOf(req);
  const body = parse(z.object({ year: z.string().optional(), accept: z.boolean(), declaration: declarationSchema.optional(), note: z.string().trim().max(500).nullable().optional() }), req.body);
  const year = taxYear(body.year);
  const key = { employeeId_taxYear: { employeeId: e.id, taxYear: year } };
  if (body.accept) {
    if (!body.declaration) throw badRequest('Enter the declaration');
    const data = { accepted: body.declaration, acceptedAt: new Date(), acceptedById: req.user!.id, note: body.note || null };
    await prisma.taxDeclaration.upsert({ where: key, create: { tenantId: tid(req), employeeId: e.id, taxYear: year, ...data }, update: { ...data, submittedAt: null } });
  } else {
    if (!body.note) throw badRequest('Write what the employee has to change');
    const d = await find(e.id, year);
    if (!d?.submittedAt) throw conflict('There is no declaration waiting');
    await prisma.taxDeclaration.update({ where: key, data: { submittedAt: null, note: body.note } });
  }
  await audit(req, { action: body.accept ? 'payroll.tax_accept' : 'payroll.tax_return', entityType: 'employee', entityId: e.id, meta: { code: e.code, year } });
  if (e.userId !== req.user!.id) await notify(tid(req), [e.userId], { title: body.accept ? 'Your tax declaration was accepted' : 'Your tax declaration needs a change', body: body.note || undefined, link: '/my-hr/tax' });
  res.json({ ok: true });
});

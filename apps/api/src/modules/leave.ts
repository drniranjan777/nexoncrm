import { Router, type Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma, type Tx } from '../lib/db.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { assertSalaryMonthsOpen, balances, leaveDays, planLeave, type NewLeave } from '../lib/leave.js';
import { notify, usersWithPermission } from '../lib/notify.js';
import { can, requirePerm, tid } from '../middleware/tenant.js';
import { parse } from '../middleware/validate.js';

// Leave: types, holidays and balances kept by HR, and requests. What an employee or a reporting manager does from
// their own login is in selfService.ts and uses the functions exported here.
export const leaveRouter = Router();
leaveRouter.use('/hr/leave', requirePerm('employees.manage'));

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date').transform((s, ctx) => {
  const d = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) { ctx.addIssue({ code: 'custom', message: 'Invalid date' }); return z.NEVER; }
  return d;
});
/** Today in India, as a calendar date. */
export const today = () => new Date(new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10));
const label = (r: { from: Date; to: Date }) => {
  const d = (v: Date) => v.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  return r.from.getTime() === r.to.getTime() ? d(r.from) : `${d(r.from)} to ${d(r.to)}`;
};

export const leaveInput = z.object({ typeId: z.string().min(1, 'Choose a leave type'), from: day, to: day, halfDay: z.boolean().default(false), reason: z.string().trim().max(500).nullable().optional().transform((v) => v || null) });
export const decisionInput = z.object({ approve: z.boolean(), note: z.string().trim().max(500).nullable().optional().transform((v) => v || null) });

export const requestInclude = { type: { select: { name: true, paid: true } }, employee: { select: { id: true, code: true, name: true } } } satisfies Prisma.LeaveRequestInclude;
export async function presentRequests(rows: Prisma.LeaveRequestGetPayload<{ include: typeof requestInclude }>[]) {
  const people = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.decidedById).filter((v): v is string => !!v) } }, select: { id: true, name: true } });
  return rows.map(({ dates, type, decidedById, createdById: _c, tenantId: _t, ...r }) => ({ ...r, days: leaveDays({ dates, halfDay: r.halfDay }), type: type.name, paid: type.paid, decidedBy: people.find((p) => p.id === decidedById)?.name ?? null }));
}

/** Records a request; HR's own entries are approved straight away. */
export async function createLeave(req: Request, b: NewLeave, approved: boolean) {
  const r = await prisma.$transaction(async (tx) => {
    const { employee, type, dates } = await planLeave(tx, tid(req), b);
    if (approved && !type.paid) await assertSalaryMonthsOpen(tx, { tenantId: tid(req), employeeId: employee.id, dates });
    return tx.leaveRequest.create({
      data: { ...b, tenantId: tid(req), dates, createdById: req.user!.id, ...(approved ? { status: 'APPROVED', decidedAt: new Date(), decidedById: req.user!.id } : {}) },
      include: { type: true, employee: { include: { manager: { select: { userId: true } } } } },
    });
  });
  await audit(req, { action: approved ? 'leave.record' : 'leave.request', entityType: 'leave_request', entityId: r.id, meta: { employee: r.employee.code, days: leaveDays(r) } });
  const days = leaveDays(r);
  const text = `${r.type.name}, ${label(r)} (${days} day${days === 1 ? '' : 's'})`;
  if (approved) await notify(tid(req), [r.employee.userId === req.user!.id ? null : r.employee.userId], { title: 'HR added a leave for you', body: text, link: '/my-hr/leave' });
  else {
    const manager = r.employee.manager?.userId;
    const hr = (await usersWithPermission(tid(req), 'employees.manage')).filter((u) => u !== req.user!.id && u !== manager);
    await notify(tid(req), hr, { title: `${r.employee.name} asked for leave`, body: text, link: '/leave' });
    if (manager && manager !== req.user!.id) await notify(tid(req), [manager], { title: `${r.employee.name} asked for leave`, body: text, link: '/my-hr/team' });
  }
  return r.id;
}

async function lockRequest(tx: Tx, req: Request, where: Prisma.LeaveRequestWhereInput) {
  const id = String(req.params.id);
  await tx.$queryRaw`SELECT "id" FROM "LeaveRequest" WHERE "id" = ${id} AND "tenantId" = ${tid(req)} FOR UPDATE`;
  const r = await tx.leaveRequest.findFirst({ where: { AND: [{ id, tenantId: tid(req) }, where] }, include: { type: true, employee: { select: { code: true, userId: true } } } });
  if (!r) throw notFound('Leave request');
  return r;
}

/** `scope` limits which requests the caller may decide (a manager's own team, or everyone for HR). */
export async function decideLeave(req: Request, scope: Prisma.LeaveRequestWhereInput = {}) {
  const body = parse(decisionInput, req.body);
  if (!body.approve && !body.note) throw badRequest('Write the reason, so the employee knows why');
  const r = await prisma.$transaction(async (tx) => {
    const cur = await lockRequest(tx, req, scope);
    if (cur.status !== 'PENDING') throw conflict('This request is already decided or cancelled');
    if (cur.employee.userId === req.user!.id && !can(req, 'payroll.approve')) throw forbidden('Someone else has to decide your own leave');
    if (body.approve && !cur.type.paid) await assertSalaryMonthsOpen(tx, cur);
    await tx.leaveRequest.update({ where: { id: cur.id }, data: { status: body.approve ? 'APPROVED' : 'REJECTED', decidedAt: new Date(), decidedById: req.user!.id, decisionNote: body.note } });
    return cur;
  });
  await audit(req, { action: body.approve ? 'leave.approve' : 'leave.reject', entityType: 'leave_request', entityId: r.id, meta: { employee: r.employee.code } });
  if (r.employee.userId !== req.user!.id) await notify(tid(req), [r.employee.userId], { title: `Your leave was ${body.approve ? 'approved' : 'not approved'}`, body: `${r.type.name}, ${label(r)}${body.note ? `. ${body.note}` : ''}`, link: '/my-hr/leave' });
}

export async function cancelLeave(req: Request, own?: string) {
  const r = await prisma.$transaction(async (tx) => {
    const cur = await lockRequest(tx, req, own ? { employeeId: own } : {});
    if (cur.status !== 'PENDING' && cur.status !== 'APPROVED') throw conflict('This request is already closed');
    if (cur.status === 'APPROVED') {
      if (own && cur.from <= today()) throw conflict('This leave has started. Ask HR to change it.');
      if (!cur.type.paid) await assertSalaryMonthsOpen(tx, cur);
    }
    await tx.leaveRequest.update({ where: { id: cur.id }, data: { status: 'CANCELLED' } });
    return cur;
  });
  await audit(req, { action: 'leave.cancel', entityType: 'leave_request', entityId: r.id, meta: { employee: r.employee.code } });
  if (!own) await notify(tid(req), [r.employee.userId], { title: 'HR cancelled your leave', body: `${r.type.name}, ${label(r)}`, link: '/my-hr/leave' });
}

export const yearOf = (v: unknown) => {
  const y = Number(v);
  return Number.isInteger(y) && y >= 2020 && y <= 2100 ? y : today().getUTCFullYear();
};

// ───────────────────────── HR: requests and balances ─────────────────────────

leaveRouter.get('/hr/leave/requests', async (req, res) => {
  const status = String(req.query.status ?? '');
  const rows = await prisma.leaveRequest.findMany({
    where: { tenantId: tid(req), ...(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'].includes(status) ? { status: status as 'PENDING' } : {}), ...(typeof req.query.employeeId === 'string' ? { employeeId: req.query.employeeId } : {}) },
    include: requestInclude, orderBy: [{ from: 'desc' }, { createdAt: 'desc' }], take: 300,
  });
  res.json(await presentRequests(rows));
});
leaveRouter.post('/hr/leave/requests', async (req, res) => {
  const body = parse(leaveInput.extend({ employeeId: z.string().min(1, 'Choose an employee') }), req.body);
  res.status(201).json({ id: await createLeave(req, body, true) });
});
leaveRouter.post('/hr/leave/requests/:id/decide', async (req, res) => { await decideLeave(req); res.json({ ok: true }); });
leaveRouter.post('/hr/leave/requests/:id/cancel', async (req, res) => { await cancelLeave(req); res.json({ ok: true }); });

leaveRouter.get('/hr/leave/balances/:employeeId', async (req, res) => {
  const e = await prisma.employee.findFirst({ where: { id: String(req.params.employeeId), tenantId: tid(req) } });
  if (!e) throw notFound('Employee');
  const year = yearOf(req.query.year);
  res.json({ year, balances: await balances(prisma, e, year) });
});
leaveRouter.put('/hr/leave/balances/:employeeId', async (req, res) => {
  const body = parse(z.object({ typeId: z.string(), year: z.number().int().min(2020).max(2100), days: z.number().min(-366).max(366).multipleOf(0.5, 'Use whole or half days'), note: z.string().trim().max(200).nullable().optional() }), req.body);
  const [e, type] = await Promise.all([
    prisma.employee.findFirst({ where: { id: String(req.params.employeeId), tenantId: tid(req) } }),
    prisma.leaveType.findFirst({ where: { id: body.typeId, tenantId: tid(req) } }),
  ]);
  if (!e) throw notFound('Employee');
  if (!type || type.daysPerYear === null) throw badRequest('Choose a leave type with a yearly allowance');
  const key = { employeeId: e.id, typeId: type.id, year: body.year };
  const data = { days: body.days, note: body.note || null, updatedById: req.user!.id };
  await prisma.leaveAdjustment.upsert({ where: { employeeId_typeId_year: key }, create: { ...key, ...data }, update: data });
  await audit(req, { action: 'leave.adjust', entityType: 'employee', entityId: e.id, meta: { employee: e.code, type: type.name, year: body.year, days: body.days } });
  res.json({ ok: true });
});

// ───────────────────────── HR: types, weekly offs and holidays ─────────────────────────

const typeSchema = z.object({
  name: z.string().trim().min(2).max(60), paid: z.boolean(), daysPerYear: z.number().min(0).max(366).multipleOf(0.5, 'Use whole or half days').nullable(), countOffDays: z.boolean(), isActive: z.boolean(),
});
const uniqueName = (tenantId: string, name: string, id?: string) => prisma.leaveType.findFirst({ where: { tenantId, name: { equals: name, mode: 'insensitive' }, ...(id ? { id: { not: id } } : {}) } }).then((t) => { if (t) throw conflict(`${t.name} already exists`); });

leaveRouter.get('/hr/leave/settings', async (req, res) => {
  const [types, holidays, t] = await Promise.all([
    prisma.leaveType.findMany({ where: { tenantId: tid(req) }, orderBy: [{ isActive: 'desc' }, { paid: 'desc' }, { name: 'asc' }], include: { _count: { select: { requests: true } } } }),
    prisma.holiday.findMany({ where: { tenantId: tid(req) }, orderBy: { date: 'asc' } }),
    prisma.tenant.findUniqueOrThrow({ where: { id: tid(req) }, select: { weeklyOff: true } }),
  ]);
  res.json({ types: types.map(({ _count, tenantId: _t, ...x }) => ({ ...x, daysPerYear: x.daysPerYear === null ? null : Number(x.daysPerYear), used: _count.requests > 0 })), holidays: holidays.map((h) => ({ id: h.id, date: h.date, name: h.name })), weeklyOff: t.weeklyOff });
});
leaveRouter.post('/hr/leave/types', async (req, res) => {
  const body = parse(typeSchema.partial({ countOffDays: true, isActive: true }), req.body);
  await uniqueName(tid(req), body.name);
  const t = await prisma.leaveType.create({ data: { ...body, tenantId: tid(req) } });
  await audit(req, { action: 'leave.type_create', entityType: 'leave_type', entityId: t.id, meta: body });
  res.status(201).json({ id: t.id });
});
leaveRouter.patch('/hr/leave/types/:id', async (req, res) => {
  const body = parse(typeSchema.partial(), req.body);
  const t = await prisma.leaveType.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) }, include: { _count: { select: { requests: true } } } });
  if (!t) throw notFound('Leave type');
  if (body.name) await uniqueName(tid(req), body.name, t.id);
  if (body.paid !== undefined && body.paid !== t.paid && t._count.requests) throw conflict('This type has requests, so it cannot switch between paid and unpaid. Add a new type instead.');
  await prisma.leaveType.update({ where: { id: t.id }, data: body });
  await audit(req, { action: 'leave.type_update', entityType: 'leave_type', entityId: t.id, meta: body });
  res.json({ ok: true });
});
leaveRouter.delete('/hr/leave/types/:id', async (req, res) => {
  const t = await prisma.leaveType.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) }, include: { _count: { select: { requests: true } } } });
  if (!t) throw notFound('Leave type');
  if (t._count.requests) throw conflict('This type has requests. Turn it off instead.');
  await prisma.leaveType.delete({ where: { id: t.id } });
  await audit(req, { action: 'leave.type_delete', entityType: 'leave_type', entityId: t.id, meta: { name: t.name } });
  res.json({ ok: true });
});
leaveRouter.put('/hr/leave/weekly-off', async (req, res) => {
  const { days } = parse(z.object({ days: z.array(z.number().int().min(0).max(6)).max(6, 'At least one day must be a working day') }), req.body);
  const weeklyOff = [...new Set(days)].sort();
  await prisma.tenant.update({ where: { id: tid(req) }, data: { weeklyOff } });
  await audit(req, { action: 'leave.weekly_off', meta: { weeklyOff } });
  res.json({ ok: true });
});
leaveRouter.post('/hr/leave/holidays', async (req, res) => {
  const body = parse(z.object({ date: day, name: z.string().trim().min(2).max(80) }), req.body);
  const key = { tenantId: tid(req), date: body.date };
  if (await prisma.holiday.findUnique({ where: { tenantId_date: key } })) throw conflict('There is already a holiday on this date');
  const h = await prisma.holiday.create({ data: { ...key, name: body.name } });
  await audit(req, { action: 'leave.holiday_add', entityType: 'holiday', entityId: h.id, meta: { name: h.name, date: body.date.toISOString().slice(0, 10) } });
  res.status(201).json({ id: h.id });
});
leaveRouter.delete('/hr/leave/holidays/:id', async (req, res) => {
  const h = await prisma.holiday.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) } });
  if (!h) throw notFound('Holiday');
  await prisma.holiday.delete({ where: { id: h.id } });
  await audit(req, { action: 'leave.holiday_remove', entityType: 'holiday', entityId: h.id, meta: { name: h.name } });
  res.json({ ok: true });
});

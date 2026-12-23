import { Router, type Request } from 'express';
import type { Prisma } from '@prisma/client';
import { audit } from '../lib/audit.js';
import { config } from '../lib/config.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { prisma, type Tx } from '../lib/db.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { employeeEmail } from '../lib/hrMail.js';
import { mailConfigured } from '../lib/mail.js';
import { enqueueEmail } from '../lib/queue.js';
import { can, requirePerm, tid } from '../middleware/tenant.js';

// An employee's own login. The invitation goes only to the address on their record, and accepting it links the account
// to that record. Someone who already works in this workspace keeps their role and gets My HR on top of it.
export const employeeLoginRouter = Router();

async function employeeOf(req: Request) {
  const e = await prisma.employee.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) } });
  if (!e) throw notFound('Employee');
  return e;
}
const open = (employeeId: string) => ({ employeeId, acceptedAt: null }) satisfies Prisma.InvitationWhereInput;

employeeLoginRouter.get('/employees/:id/login', requirePerm('employees.manage'), async (req, res) => {
  const e = await employeeOf(req);
  const [member, invite] = await Promise.all([
    e.userId ? prisma.membership.findUnique({ where: { tenantId_userId: { tenantId: e.tenantId, userId: e.userId } }, select: { status: true, role: { select: { key: true, name: true } }, user: { select: { email: true, lastLoginAt: true } } } }) : null,
    prisma.invitation.findFirst({ where: { ...open(e.id), expiresAt: { gt: new Date() } }, select: { email: true, expiresAt: true } }),
  ]);
  res.json({
    status: member ? (member.status === 'ACTIVE' ? 'ACTIVE' : 'DISABLED') : invite ? 'INVITED' : 'NONE',
    email: member?.user.email ?? invite?.email ?? employeeEmail(e), role: member && member.role.key !== 'employee' ? member.role.name : null, lastLoginAt: member?.user.lastLoginAt ?? null, expiresAt: invite?.expiresAt ?? null,
  });
});

employeeLoginRouter.post('/employees/:id/login', requirePerm('employees.manage'), async (req, res) => {
  // The login opens this person's salary slips, so whoever decides where the invitation goes must be allowed to see them.
  if (!can(req, 'payroll.read')) throw forbidden('Only people who may see salaries can give an employee a login');
  const e = await employeeOf(req);
  if (e.userId && await prisma.membership.findFirst({ where: { tenantId: e.tenantId, userId: e.userId, status: 'ACTIVE' } })) throw conflict(`${e.name} already has a login`);
  const email = employeeEmail(e)?.toLowerCase();
  if (!email) throw badRequest(`Add an email address to ${e.name}'s record first`);
  const [other, member, role] = await Promise.all([
    prisma.employee.findFirst({ where: { tenantId: e.tenantId, id: { not: e.id }, user: { email } }, select: { name: true } }),
    prisma.membership.findFirst({ where: { tenantId: e.tenantId, user: { email } }, include: { role: { select: { key: true } } } }),
    prisma.role.findUniqueOrThrow({ where: { tenantId_key: { tenantId: e.tenantId, key: 'employee' } } }),
  ]);
  if (other) throw conflict(`${email} is already the login of ${other.name}. Use a different address.`);
  if (member?.role.key === 'customer') throw conflict(`${email} is used for the customer portal. Use a different address for this employee.`);
  const token = randomToken();
  await prisma.$transaction([
    prisma.invitation.deleteMany({ where: { tenantId: e.tenantId, acceptedAt: null, OR: [{ employeeId: e.id }, { email, employeeId: { not: null } }] } }),
    prisma.invitation.create({ data: { tenantId: e.tenantId, email, roleId: role.id, employeeId: e.id, tokenHash: sha256(token), expiresAt: new Date(Date.now() + 14 * 86_400_000), invitedById: req.user!.id } }),
  ]);
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: e.tenantId }, select: { name: true, legalName: true } });
  const company = tenant.legalName ?? tenant.name;
  const link = `${config.appUrl}/accept-invite?token=${token}`;
  await enqueueEmail({
    tenantId: e.tenantId, to: email, fromName: company, subject: `Your employee login at ${company}`,
    text: `Dear ${e.name},\n\n${company} has given you an employee login, where you can see your salary slips and letters and request leave.\n\nSet it up here (link valid for 14 days):\n${link}\n\nDo not share this link.`,
  });
  await audit(req, { action: 'employees.login_invite', entityType: 'employee', entityId: e.id, meta: { code: e.code, email } });
  res.status(201).json({ email, inviteLink: (await mailConfigured(e.tenantId)) ? undefined : link });
});

employeeLoginRouter.delete('/employees/:id/login', requirePerm('employees.manage'), async (req, res) => {
  const e = await employeeOf(req);
  await prisma.$transaction((tx) => removeLogin(tx, e));
  await audit(req, { action: 'employees.login_remove', entityType: 'employee', entityId: e.id, meta: { code: e.code } });
  res.json({ ok: true });
});

/** Unlinks the account and cancels invitations. An account that had no other role loses access to the workspace. */
export async function removeLogin(tx: Tx, e: { id: string; tenantId: string; userId: string | null }) {
  await tx.invitation.deleteMany({ where: open(e.id) });
  if (!e.userId) return;
  await tx.employee.update({ where: { id: e.id }, data: { userId: null } });
  await tx.membership.updateMany({ where: { tenantId: e.tenantId, userId: e.userId, role: { key: 'employee' } }, data: { status: 'DISABLED' } });
}

/** Called when an employee invitation is accepted. */
export async function linkEmployee(tx: Tx, inv: { tenantId: string; employeeId: string; roleId: string }, userId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Employee" WHERE "id" = ${inv.employeeId} FOR UPDATE`;
  const taken = await tx.employee.findFirst({ where: { tenantId: inv.tenantId, userId, id: { not: inv.employeeId } }, select: { id: true } });
  if (taken) throw conflict('This account is already linked to another employee. Ask HR for help.');
  const member = await tx.membership.findUnique({ where: { tenantId_userId: { tenantId: inv.tenantId, userId } } });
  // An active member keeps their role; a disabled one comes back as an employee only, never with old powers.
  if (!member) await tx.membership.create({ data: { tenantId: inv.tenantId, userId, roleId: inv.roleId } });
  else if (member.status !== 'ACTIVE') await tx.membership.update({ where: { id: member.id }, data: { status: 'ACTIVE', roleId: inv.roleId, customerId: null } });
  await tx.employee.update({ where: { id: inv.employeeId }, data: { userId } });
}

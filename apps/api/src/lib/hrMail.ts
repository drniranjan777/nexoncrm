import type { Request } from 'express';
import { audit } from './audit.js';
import { prisma } from './db.js';
import { badRequest } from './errors.js';
import { mailConfigured } from './mail.js';
import { enqueueEmail } from './queue.js';

// Salary slips and letters go only to the address stored on the employee's own record; there is no field to type another
// one. The personal address comes first, because the office mailbox is closed when someone leaves.

export interface HrDocument { entityType: 'payslip' | 'settlement' | 'employee_letter'; entityId: string; subject: string; line: string; file: { name: string; data: Buffer } }

export const employeeEmail = (e: { personalEmail: string | null; officeEmail: string | null }) => e.personalEmail ?? e.officeEmail;

export async function sendToEmployee(req: Request, employeeId: string, doc: HrDocument) {
  const tenantId = req.ctx!.tenantId;
  const [e, t] = await Promise.all([
    prisma.employee.findFirstOrThrow({ where: { id: employeeId, tenantId } }),
    prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, legalName: true, hrSignatoryName: true } }),
  ]);
  const to = employeeEmail(e);
  if (!to) throw badRequest(`Add an email address to ${e.name}'s record first`);
  const company = t.legalName ?? t.name;
  const subject = `${doc.subject} - ${company}`;
  const log = await prisma.emailLog.create({ data: { tenantId, entityType: doc.entityType, entityId: doc.entityId, to: [to], subject, attachments: [doc.file.name], sentById: req.user!.id } });
  await enqueueEmail({
    tenantId, logId: log.id, to, subject, fromName: company,
    text: `Dear ${e.name},\n\n${doc.line}\n\nRegards,\n${[t.hrSignatoryName, company].filter(Boolean).join('\n')}`,
    attachments: [{ filename: doc.file.name, contentBase64: doc.file.data.toString('base64'), contentType: 'application/pdf' }],
  });
  await audit(req, { action: `${doc.entityType}.emailed`, entityType: doc.entityType, entityId: doc.entityId, meta: { to, emailLogId: log.id } });
  return { to, smtpConfigured: await mailConfigured(tenantId) };
}

export interface EmailState { status: string; to: string; at: Date }

/** Latest email of each document. */
export async function emailState(tenantId: string, entityType: HrDocument['entityType'], ids: string[]) {
  const logs = ids.length ? await prisma.emailLog.findMany({ where: { tenantId, entityType, entityId: { in: ids } }, orderBy: { createdAt: 'asc' }, select: { entityId: true, status: true, to: true, createdAt: true } }) : [];
  return new Map<string, EmailState>(logs.map((l) => [l.entityId, { status: l.status, to: l.to[0], at: l.createdAt }]));
}

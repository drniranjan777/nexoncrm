import { Router, type Request } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma, type Tx } from '../lib/db.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { INDIAN_STATES } from '../lib/gst.js';
import { listParams, orderBy, paged, parseAmount, parseCsv, qstr, toCsv } from '../lib/list.js';
import { nextNumber } from '../lib/numbering.js';
import { monthOf } from '../lib/payroll.js';
import { getObjectStream } from '../lib/storage.js';
import { storeUploads } from '../lib/uploads.js';
import { can, requirePerm, tid } from '../middleware/tenant.js';
import { parse } from '../middleware/validate.js';
import { removeLogin } from './employeeLogin.js';

// Employee records, departments and positions. Salaries live in payroll.ts behind their own permissions; nothing here
// returns a salary. Bank account, PAN and other government numbers are masked except in GET /employees/:id/private.
export const employeesRouter = Router();

const DEFAULT_POSITIONS: Record<string, string[]> = {
  Development: ['Web Developer', 'WordPress Developer', 'Shopify Developer', 'Mobile App Developer', 'Team Lead'],
  Design: ['UI/UX Designer', 'Graphic Designer'],
  'Digital Marketing': ['SEO Executive', 'Google Ads Executive', 'Social Media Executive', 'Content Writer'],
  'Sales & Support': ['Business Development Executive', 'Support Executive', 'Project Manager'],
  Office: ['HR Executive', 'Accountant', 'Admin Executive', 'Intern'],
};

/** Gives a workspace the starter departments and positions the first time HR is used. */
async function ensurePositions(tenantId: string) {
  if (await prisma.department.findFirst({ where: { tenantId }, select: { id: true } })) return;
  await prisma.department.createMany({ data: Object.keys(DEFAULT_POSITIONS).map((name) => ({ tenantId, name })), skipDuplicates: true });
  const departments = await prisma.department.findMany({ where: { tenantId } });
  await prisma.position.createMany({
    data: departments.flatMap((d) => (DEFAULT_POSITIONS[d.name] ?? []).map((title) => ({ tenantId, departmentId: d.id, title }))),
    skipDuplicates: true,
  });
}

// ───────────────────────── Departments and positions ─────────────────────────

employeesRouter.get('/hr/positions', requirePerm('employees.read'), async (req, res) => {
  await ensurePositions(tid(req));
  const [departments, positions] = await Promise.all([
    prisma.department.findMany({ where: { tenantId: tid(req) }, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
    prisma.position.findMany({ where: { tenantId: tid(req) }, orderBy: { title: 'asc' }, select: { id: true, title: true, isActive: true, departmentId: true, department: { select: { name: true } }, _count: { select: { employees: true } } } }),
  ]);
  res.json({ departments, positions: positions.map(({ department, _count, ...p }) => ({ ...p, department: department.name, employees: _count.employees })) });
});

const positionSchema = z.object({ title: z.string().trim().min(2).max(80), department: z.string().trim().min(2).max(80) });

async function departmentId(tenantId: string, name: string, tx: Tx = prisma) {
  const existing = await tx.department.findFirst({ where: { tenantId, name: { equals: name, mode: 'insensitive' } } });
  return (existing ?? (await tx.department.create({ data: { tenantId, name } }))).id;
}

employeesRouter.post('/hr/positions', requirePerm('employees.manage'), async (req, res) => {
  const body = parse(positionSchema, req.body);
  await ensurePositions(tid(req));
  if (await prisma.position.findFirst({ where: { tenantId: tid(req), title: { equals: body.title, mode: 'insensitive' } } })) throw conflict(`The position "${body.title}" already exists`);
  const position = await prisma.position.create({ data: { tenantId: tid(req), title: body.title, departmentId: await departmentId(tid(req), body.department) } });
  await audit(req, { action: 'positions.create', entityType: 'position', entityId: position.id, meta: body });
  res.status(201).json(position);
});

employeesRouter.patch('/hr/positions/:id', requirePerm('employees.manage'), async (req, res) => {
  const body = parse(positionSchema.partial().extend({ isActive: z.boolean().optional() }), req.body);
  const id = String(req.params.id);
  if (!(await prisma.position.findFirst({ where: { id, tenantId: tid(req) } }))) throw notFound('Position');
  if (body.title && (await prisma.position.findFirst({ where: { tenantId: tid(req), id: { not: id }, title: { equals: body.title, mode: 'insensitive' } } }))) throw conflict(`The position "${body.title}" already exists`);
  const position = await prisma.position.update({
    where: { id },
    data: { title: body.title, isActive: body.isActive, ...(body.department ? { departmentId: await departmentId(tid(req), body.department) } : {}) },
  });
  await audit(req, { action: 'positions.update', entityType: 'position', entityId: id, meta: body });
  res.json(position);
});

// ───────────────────────── Employees ─────────────────────────

const blank = <T extends z.ZodTypeAny>(s: T) => z.preprocess((v) => (typeof v === 'string' && !v.trim() ? null : v), s.nullable().optional());
const text = (max: number) => blank(z.string().trim().max(max));
/** Calendar date without a time, stored as UTC midnight. */
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date').transform((s, ctx) => {
  const d = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) { ctx.addIssue({ code: 'custom', message: 'Invalid date' }); return z.NEVER; }
  return d;
});
const compact = (s: string) => s.replace(/\s/g, '').toUpperCase();

const employeeSchema = z.object({
  code: blank(z.string().trim().max(30).regex(/^[A-Za-z0-9/_-]+$/, 'Use letters, numbers, - / _')),
  name: z.string().trim().min(2).max(120),
  guardianName: text(120),
  guardianRelation: blank(z.enum(['FATHER', 'MOTHER', 'SPOUSE'])),
  dateOfBirth: blank(day),
  gender: blank(z.enum(['MALE', 'FEMALE', 'OTHER'])),
  mobile: z.string().trim().min(7, 'Enter a mobile number').max(20).regex(/^[+\d][\d\s-]+$/, 'Enter a valid mobile number'),
  personalEmail: blank(z.string().trim().toLowerCase().email()),
  officeEmail: blank(z.string().trim().toLowerCase().email()),
  emergencyName: text(120), emergencyPhone: text(20),
  addressLine: text(300), city: text(80), state: text(80), postalCode: text(12),
  permanentAddress: text(300), permanentCity: text(80), permanentState: text(80), permanentPostal: text(12),
  joiningDate: day,
  lastWorkingDay: blank(day),
  status: z.enum(['ACTIVE', 'NOTICE', 'RELIEVED']).optional(),
  positionId: z.string().min(1, 'Choose a position'),
  managerId: blank(z.string()),
  employmentType: z.enum(['FULL_TIME', 'PART_TIME', 'CONTRACT', 'INTERN']).optional(),
  workLocation: text(120),
  workStateCode: blank(z.string().refine((c) => c in INDIAN_STATES && c !== '96' && c !== '97', 'Choose a state')),
  bankAccount: blank(z.string().transform(compact).pipe(z.string().regex(/^\d{6,20}$/, 'Enter the account number (digits only)'))),
  bankIfsc: blank(z.string().transform(compact).pipe(z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'Enter a valid IFSC, e.g. HDFC0001234'))),
  bankName: text(120),
  pan: blank(z.string().transform(compact).pipe(z.string().regex(/^[A-Z]{5}\d{4}[A-Z]$/, 'Enter a valid PAN, e.g. ABCDE1234F'))),
  uan: blank(z.string().transform(compact).pipe(z.string().regex(/^\d{12}$/, 'UAN has 12 digits'))),
  pfNumber: text(40),
  esiNumber: blank(z.string().transform(compact).pipe(z.string().regex(/^\d{10,17}$/, 'Enter a valid ESI number'))),
  pfApplies: z.boolean().optional(), esiApplies: z.boolean().optional(), ptApplies: z.boolean().optional(), tdsApplies: z.boolean().optional(), epsApplies: z.boolean().optional(),
  notes: text(2000),
});
type EmployeeInput = Partial<z.infer<typeof employeeSchema>>;

const PRIVATE = ['bankAccount', 'pan', 'uan', 'pfNumber', 'esiNumber'] as const;
export const mask = (v: string | null) => (v ? `${'•'.repeat(Math.max(2, Math.min(8, v.length - 4)))}${v.slice(-4)}` : null);

const include = {
  position: { select: { id: true, title: true, department: { select: { name: true } } } },
  manager: { select: { id: true, name: true, code: true } },
} satisfies Prisma.EmployeeInclude;

function present({ position, ...e }: Prisma.EmployeeGetPayload<{ include: typeof include }>) {
  return { ...e, ...Object.fromEntries(PRIVATE.map((k) => [k, mask(e[k])])), position: position.title, department: position.department.name };
}

async function getEmployee(req: Request, id: string) {
  const e = await prisma.employee.findFirst({ where: { id, tenantId: tid(req) }, include });
  if (!e) throw notFound('Employee');
  return e;
}

/** Checks that need more than one field, against the saved values when a field is not being changed. */
function assertConsistent(b: EmployeeInput, current?: { joiningDate: Date; lastWorkingDay: Date | null; status: string; dateOfBirth: Date | null }) {
  const joining = b.joiningDate ?? current?.joiningDate;
  const last = b.lastWorkingDay !== undefined ? b.lastWorkingDay : current?.lastWorkingDay;
  const born = b.dateOfBirth !== undefined ? b.dateOfBirth : current?.dateOfBirth;
  const status = b.status ?? current?.status ?? 'ACTIVE';
  const fail = (field: string, message: string) => { throw badRequest(message, { fieldErrors: { [field]: [message] } }); };
  if (joining && last && last < joining) fail('lastWorkingDay', 'The last working day cannot be before the joining date');
  if (joining && born && born >= joining) fail('dateOfBirth', 'The date of birth must be before the joining date');
  if (status === 'RELIEVED' && !last) fail('lastWorkingDay', 'Enter the last working day');
}

async function assertRefs(req: Request, b: EmployeeInput, selfId?: string) {
  if (b.positionId) {
    const p = await prisma.position.findFirst({ where: { id: b.positionId, tenantId: tid(req) } });
    if (!p) throw badRequest('Invalid position reference');
  }
  if (b.managerId) {
    if (b.managerId === selfId) throw badRequest('An employee cannot be their own manager');
    if (!(await prisma.employee.findFirst({ where: { id: b.managerId, tenantId: tid(req) }, select: { id: true } }))) throw badRequest('Invalid manager reference');
  }
}

/** The number HR typed, or the next free one in the EMP series. */
async function employeeCode(tx: Tx, tenantId: string, typed?: string | null) {
  const taken = (code: string) => tx.employee.findFirst({ where: { tenantId, code: { equals: code, mode: 'insensitive' } }, select: { id: true } });
  if (typed) {
    if (await taken(typed)) throw conflict(`Employee number ${typed} is already in use`);
    return typed;
  }
  for (;;) {
    const code = await nextNumber(tx, tenantId, 'EMPLOYEE');
    if (!(await taken(code))) return code; // numbers typed by hand are skipped
  }
}

async function createEmployee(tx: Tx, req: Request, b: z.infer<typeof employeeSchema>) {
  const position = await tx.position.findUniqueOrThrow({ where: { id: b.positionId }, include: { department: true } });
  const { code, ...rest } = b;
  return tx.employee.create({
    data: {
      ...rest, tenantId: tid(req), code: await employeeCode(tx, tid(req), code), createdById: req.user!.id,
      positions: { create: { positionId: position.id, title: position.title, department: position.department.name, effectiveFrom: b.joiningDate } },
    },
    include,
  });
}

const employeeWhere = (req: Request): Prisma.EmployeeWhereInput => {
  const q = qstr(req.query.q)?.trim();
  const status = qstr(req.query.status);
  const contains = { contains: q ?? '', mode: 'insensitive' as const };
  return {
    tenantId: tid(req),
    ...(q ? { OR: [{ name: contains }, { code: contains }, { mobile: contains }, { officeEmail: contains }, { position: { title: contains } }] } : {}),
    ...(status && ['ACTIVE', 'NOTICE', 'RELIEVED'].includes(status) ? { status: status as 'ACTIVE' } : status === 'current' ? { status: { not: 'RELIEVED' } } : {}),
    ...(qstr(req.query.departmentId) ? { position: { departmentId: String(req.query.departmentId) } } : {}),
  };
};

employeesRouter.get('/employees', requirePerm('employees.read'), async (req, res) => {
  const p = listParams(req, ['createdAt', 'code', 'name', 'joiningDate']);
  const where = employeeWhere(req);
  if (req.query.format === 'csv') {
    const rows = await prisma.employee.findMany({ where, include, orderBy: { code: 'asc' } });
    await audit(req, { action: 'employees.export', meta: { count: rows.length } });
    res.type('text/csv').attachment('employees.csv');
    const d = (v: Date | null) => v?.toISOString().slice(0, 10) ?? '';
    return res.send(toCsv(rows.map((e) => ({ ...present(e), joiningDate: d(e.joiningDate), lastWorkingDay: d(e.lastWorkingDay) })), ['code', 'name', 'position', 'department', 'employmentType', 'status', 'joiningDate', 'lastWorkingDay', 'mobile', 'personalEmail', 'officeEmail', 'addressLine', 'city', 'state', 'postalCode']));
  }
  const [items, total] = await Promise.all([
    prisma.employee.findMany({ where, include, orderBy: orderBy(p), skip: p.skip, take: p.pageSize }),
    prisma.employee.count({ where }),
  ]);
  res.json(paged(items.map(present), total, p));
});

employeesRouter.get('/employees/options', requirePerm('employees.read'), async (req, res) => {
  res.json(await prisma.employee.findMany({ where: { tenantId: tid(req), status: { not: 'RELIEVED' } }, orderBy: { name: 'asc' }, select: { id: true, code: true, name: true } }));
});

employeesRouter.get('/employees/next-number', requirePerm('employees.manage'), async (req, res) => {
  const seq = await prisma.documentSequence.findUnique({ where: { tenantId_type: { tenantId: tid(req), type: 'EMPLOYEE' } } });
  res.json({ number: `${seq?.prefix ?? 'EMP-'}${String(seq?.next ?? 1).padStart(seq?.padding ?? 4, '0')}` });
});

employeesRouter.post('/employees', requirePerm('employees.manage'), async (req, res) => {
  const body = parse(employeeSchema, req.body);
  assertConsistent(body);
  await assertRefs(req, body);
  const e = await prisma.$transaction((tx) => createEmployee(tx, req, body));
  await audit(req, { action: 'employees.create', entityType: 'employee', entityId: e.id, meta: { code: e.code } });
  res.status(201).json(present(e));
});

employeesRouter.get('/employees/:id', requirePerm('employees.read'), async (req, res) => {
  const e = await getEmployee(req, String(req.params.id));
  const positions = await prisma.employeePosition.findMany({ where: { employeeId: e.id }, orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }], select: { id: true, title: true, department: true, effectiveFrom: true } });
  const exit = await prisma.employeeExit.findUnique({ where: { activeKey: e.id }, select: { id: true, status: true } });
  res.json({ ...present(e), positionHistory: positions, exit });
});

/** Unmasked bank and government numbers, for the people who maintain them. Every view is recorded. */
employeesRouter.get('/employees/:id/private', requirePerm('employees.manage'), async (req, res) => {
  const e = await getEmployee(req, String(req.params.id));
  await audit(req, { action: 'employees.view_private', entityType: 'employee', entityId: e.id, meta: { code: e.code } });
  res.json(Object.fromEntries(PRIVATE.map((k) => [k, e[k]])));
});

employeesRouter.patch('/employees/:id', requirePerm('employees.manage'), async (req, res) => {
  const { positionFrom, ...body } = parse(employeeSchema.partial().extend({ positionFrom: blank(day) }), req.body);
  const e = await getEmployee(req, String(req.params.id));
  // While someone is leaving, the exit decides these two.
  if (await prisma.employeeExit.findUnique({ where: { activeKey: e.id }, select: { id: true } })) {
    const day = (d: Date | null | undefined) => d?.toISOString().slice(0, 10) ?? null;
    if ((body.status && body.status !== e.status) || (body.lastWorkingDay !== undefined && day(body.lastWorkingDay) !== day(e.lastWorkingDay))) throw conflict('Change the status and last working day from the exit of this employee');
  }
  assertConsistent(body, e);
  await assertRefs(req, body, e.id);
  const updated = await prisma.$transaction(async (tx) => {
    const { code, ...rest } = body;
    if (code && code !== e.code) {
      const clash = await tx.employee.findFirst({ where: { tenantId: tid(req), id: { not: e.id }, code: { equals: code, mode: 'insensitive' } } });
      if (clash) throw conflict(`Employee number ${code} is already in use`);
    }
    if (body.positionId && body.positionId !== e.positionId) {
      const p = await tx.position.findUniqueOrThrow({ where: { id: body.positionId }, include: { department: true } });
      const from = positionFrom ?? new Date(new Date().toISOString().slice(0, 10));
      if (from < (body.joiningDate ?? e.joiningDate)) throw badRequest('The new position cannot start before the joining date');
      await tx.employeePosition.create({ data: { employeeId: e.id, positionId: p.id, title: p.title, department: p.department.name, effectiveFrom: from } });
    } else if (body.joiningDate && body.joiningDate.getTime() !== e.joiningDate.getTime()) {
      // The first position starts on the joining date.
      const first = await tx.employeePosition.findFirst({ where: { employeeId: e.id }, orderBy: { createdAt: 'asc' } });
      if (first) await tx.employeePosition.update({ where: { id: first.id }, data: { effectiveFrom: body.joiningDate } });
    }
    return tx.employee.update({ where: { id: e.id }, data: { ...rest, ...(code ? { code } : {}) }, include });
  });
  await audit(req, { action: 'employees.update', entityType: 'employee', entityId: e.id, meta: { code: updated.code, fields: Object.keys(body) } });
  res.json(present(updated));
});

employeesRouter.delete('/employees/:id', requirePerm('employees.manage'), async (req, res) => {
  const e = await getEmployee(req, String(req.params.id));
  if (await prisma.payslip.findFirst({ where: { employeeId: e.id }, select: { id: true } })) {
    throw conflict('This employee has salary slips, so the record is kept. Set the status to Relieved instead.');
  }
  if (await prisma.employeeExit.findFirst({ where: { employeeId: e.id, OR: [{ status: 'APPROVED' }, { letters: { some: {} } }] }, select: { id: true } })) {
    throw conflict('This employee has an approved exit or an issued letter, so the record is kept.');
  }
  await prisma.$transaction(async (tx) => {
    await removeLogin(tx, e);
    await tx.employee.delete({ where: { id: e.id } });
  });
  await audit(req, { action: 'employees.delete', entityType: 'employee', entityId: e.id, meta: { code: e.code, name: e.name } });
  res.json({ ok: true });
});

// ── Photo ──

const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

employeesRouter.post('/employees/:id/photo', requirePerm('employees.manage'), photoUpload.single('file'), async (req, res) => {
  const e = await getEmployee(req, String(req.params.id));
  if (!req.file) throw badRequest('Choose a photo');
  let jpg: Buffer;
  try {
    jpg = await sharp(req.file.buffer, { failOn: 'error', limitInputPixels: 40_000_000 }).rotate().resize(400, 400, { fit: 'cover' }).flatten({ background: '#ffffff' }).jpeg({ quality: 85 }).toBuffer();
  } catch {
    throw badRequest('The image could not be read. Upload a PNG, JPG or WebP file.');
  }
  const [stored] = await storeUploads(tid(req), [{ ...req.file, buffer: jpg, size: jpg.length, mimetype: 'image/jpeg', originalname: 'photo.jpg' }], { entityType: 'employee_photo', entityId: e.id, uploadedById: req.user!.id });
  await prisma.employee.update({ where: { id: e.id }, data: { photoFileId: stored.id } });
  await audit(req, { action: 'employees.photo', entityType: 'employee', entityId: e.id });
  res.status(201).json({ photoFileId: stored.id });
});

employeesRouter.get('/employees/:id/photo', requirePerm('employees.read'), async (req, res) => {
  const e = await getEmployee(req, String(req.params.id));
  const file = e.photoFileId ? await prisma.fileObject.findFirst({ where: { id: e.photoFileId, tenantId: tid(req), entityType: 'employee_photo' } }) : null;
  if (!file) throw notFound('Photo');
  res.setHeader('Content-Type', file.mimeType);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  (await getObjectStream(file.storageKey)).on('error', () => res.destroy()).pipe(res);
});

// ── CSV import ──

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** "2024-01-31", "31/01/2024", "31-01-2024" (day first, as in India) and "31 Jan 2024" to YYYY-MM-DD. */
export function readDate(v?: string) {
  const s = v?.trim();
  if (!s) return undefined;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s);
  const named = /^(\d{1,2})[\s-]([A-Za-z]{3})[a-z]*[\s,-]+(\d{4})$/.exec(s);
  const parts = iso ? [iso[1], iso[2], iso[3]] : dmy ? [dmy[3], dmy[2], dmy[1]] : named ? [named[3], String(MONTHS.indexOf(named[2].toLowerCase()) + 1), named[1]] : null;
  return parts ? `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}` : s; // left as is so validation reports it
}

employeesRouter.post('/employees/import', requirePerm('employees.manage'), async (req, res) => {
  const { csv } = parse(z.object({ csv: z.string().min(1).max(2_000_000) }), req.body);
  const rows = parseCsv(csv);
  if (!rows.length) throw badRequest('The CSV file has no data rows');
  if (rows.length > 1000) throw badRequest('Import at most 1000 rows at a time');
  const norm = (k: string) => k.toLowerCase().replace(/[^a-z]/g, '');
  const pick = (r: Record<string, string>, ...keys: string[]) => {
    for (const k of keys) { const hit = Object.keys(r).find((c) => norm(c) === k); if (hit && r[hit]?.trim()) return r[hit].trim(); }
    return undefined;
  };
  const hasSalary = rows.some((r) => pick(r, 'gross', 'grosssalary', 'monthlygross', 'salary'));
  if (hasSalary && !can(req, 'payroll.manage')) throw forbidden('Remove the salary column: you do not have permission to set salaries');
  await ensurePositions(tid(req));
  const stateCode = (name?: string) => (name ? Object.entries(INDIAN_STATES).find(([c, n]) => c === name.padStart(2, '0') || norm(n) === norm(name.replace(/&/g, 'and')))?.[0] ?? name : undefined);

  let created = 0;
  const skipped: { row: number; reason: string }[] = [];
  for (const [i, r] of rows.entries()) {
    const row = i + 2; // header is row 1
    const title = pick(r, 'position', 'designation', 'jobtitle', 'role');
    const state = pick(r, 'state', 'currentstate');
    const joining = readDate(pick(r, 'joiningdate', 'dateofjoining', 'doj', 'joindate'));
    const last = readDate(pick(r, 'lastworkingday', 'relievingdate', 'dateofleaving'));
    const grossRaw = pick(r, 'gross', 'grosssalary', 'monthlygross', 'salary');
    const gross = parseAmount(grossRaw);
    if (gross !== null && (!Number.isFinite(gross) || gross <= 0)) { skipped.push({ row, reason: `Salary "${grossRaw}" is not an amount` }); continue; }
    if (!title) { skipped.push({ row, reason: 'Position is missing' }); continue; }
    const parsed = employeeSchema.omit({ positionId: true }).safeParse({
      code: pick(r, 'employeenumber', 'employeeno', 'employeeid', 'empno', 'empid', 'code', 'number'),
      name: pick(r, 'name', 'fullname', 'employeename'),
      guardianName: pick(r, 'fathername', 'fathersname', 'guardianname'),
      guardianRelation: pick(r, 'fathername', 'fathersname') ? 'FATHER' : undefined,
      dateOfBirth: readDate(pick(r, 'dateofbirth', 'dob', 'birthdate')),
      gender: ({ m: 'MALE', male: 'MALE', f: 'FEMALE', female: 'FEMALE', other: 'OTHER' } as Record<string, string>)[norm(pick(r, 'gender', 'sex') ?? '')],
      mobile: pick(r, 'mobile', 'mobilenumber', 'phone', 'phonenumber', 'contact') ?? '',
      personalEmail: pick(r, 'personalemail', 'email', 'emailaddress'),
      officeEmail: pick(r, 'officeemail', 'workemail', 'companyemail'),
      addressLine: pick(r, 'address', 'currentaddress', 'addressline'), city: pick(r, 'city'), state, postalCode: pick(r, 'postalcode', 'pincode', 'pin'),
      joiningDate: joining ?? '', lastWorkingDay: last, status: last && last < new Date().toISOString().slice(0, 10) ? 'RELIEVED' : undefined,
      workStateCode: stateCode(pick(r, 'workstate', 'worklocationstate') ?? undefined),
      bankAccount: pick(r, 'bankaccount', 'accountnumber', 'bankaccountnumber', 'accountno'), bankIfsc: pick(r, 'ifsc', 'ifsccode', 'bankifsc'), bankName: pick(r, 'bankname', 'bank'),
      pan: pick(r, 'pan', 'pannumber', 'panno'), uan: pick(r, 'uan', 'uannumber'), pfNumber: pick(r, 'pfnumber', 'pfno'), esiNumber: pick(r, 'esinumber', 'esino', 'esicnumber'),
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      skipped.push({ row, reason: `${issue.path.join('.') || 'Row'}: ${issue.message}` });
      continue;
    }
    try {
      assertConsistent(parsed.data);
      const e = await prisma.$transaction(async (tx) => {
        const known = await tx.position.findFirst({ where: { tenantId: tid(req), title: { equals: title, mode: 'insensitive' } } });
        const position = known ?? (await tx.position.create({ data: { tenantId: tid(req), title: title.slice(0, 80), departmentId: await departmentId(tid(req), (pick(r, 'department', 'team') ?? 'Office').slice(0, 80), tx) } }));
        const emp = await createEmployee(tx, req, { ...parsed.data, positionId: position.id });
        if (gross) await tx.salaryStructure.create({ data: { employeeId: emp.id, effectiveFrom: monthOf(emp.joiningDate), gross: Math.round(gross), createdById: req.user!.id } });
        return emp;
      });
      await audit(req, { action: 'employees.create', entityType: 'employee', entityId: e.id, meta: { code: e.code, import: true } });
      created++;
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (!status || status >= 500) throw err;
      skipped.push({ row, reason: (err as Error).message });
    }
  }
  await audit(req, { action: 'employees.import', meta: { created, skipped: skipped.length } });
  res.json({ created, skipped });
});

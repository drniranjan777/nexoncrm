import { Router, type Request } from 'express';
import { z } from 'zod';
import type { PayrollRun, Prisma } from '@prisma/client';
import { prisma, type Tx } from '../lib/db.js';
import { audit } from '../lib/audit.js';
import { loadAuthorizationBlock, type AuthorizationSnapshot } from '../lib/authorization.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { INDIAN_STATES } from '../lib/gst.js';
import { toCsv } from '../lib/list.js';
import { emailState, employeeEmail, sendToEmployee } from '../lib/hrMail.js';
import { unpaidLeave } from '../lib/leave.js';
import { notify, usersWithPermission } from '../lib/notify.js';
import {
  addMonths, ageOn, BUILT_IN_RULES, calculatePayslip, daysInMonth, DEFAULT_RULES, esiPeriodStart, FIRST_MONTH, MONTH_RE, monthEnd, monthLabel, monthOf, monthStart, rulesFor, taxYearStart,
  type Declaration, type Gender, type PayrollRules, type PayslipCalc, type TaxYear, type YearParts,
} from '../lib/payroll.js';
import { renderPayslipPdf, type PayslipCompany, type PayslipDoc, type PayslipEmployee } from '../lib/payslipPdf.js';
import { mailConfigured } from '../lib/mail.js';
import { getObjectStream } from '../lib/storage.js';
import { zipFiles } from '../lib/zip.js';
import { requirePerm, tid } from '../middleware/tenant.js';
import { parse } from '../middleware/validate.js';
import { removeAuthorizationImage, sendAuthorizationImage, storeAuthorizationImage, uploadAuthorizationImage } from './companyFinance.js';

// Salaries, the monthly payroll and salary slips. A month is prepared as a draft, approved (locked) by someone with
// payroll.approve, then marked paid. Locked slips are printed only from what was stored, so later changes to an
// employee, a salary, the rates or the HR signature never alter them.
// Audit entries deliberately carry no amounts: the audit log is readable by roles that may not see salaries.
export const payrollRouter = Router();

export const rupees = z.coerce.number().finite().min(0).max(100_000_000).transform((v) => Math.round(v));
const monthField = z.string().regex(MONTH_RE, 'Use a month');
const num = (v: unknown) => Number(v ?? 0);

// ───────────────────────── Rates and switches ─────────────────────────

const percent = z.coerce.number().min(0).max(100);
const amount = z.coerce.number().min(0).max(1_000_000_000);
/** Ascending limits with an open-ended last slab, so every amount falls in exactly one slab. */
const slabs = <T extends z.ZodRawShape>(shape: T) => z.array(z.object({ upTo: amount.nullable(), ...shape })).min(1).max(20).superRefine((list, ctx) => {
  const limits = (list as { upTo: number | null }[]).map((s) => s.upTo);
  const ok = limits.at(-1) === null && limits.slice(0, -1).every((v, i) => v !== null && (i === 0 || v > (limits[i - 1] ?? Infinity)));
  if (!ok) ctx.addIssue({ code: 'custom', message: 'Slab limits must increase, and the last slab must have no limit' });
});
const ptSlabs = slabs({ amount, february: amount.nullable().optional() });
const rulesSchema: z.ZodType<PayrollRules, z.ZodTypeDef, unknown> = z.object({
  split: z.object({ basicPct: percent.min(1), daPct: percent, hraPct: percent, conveyance: amount }),
  dayBasis: z.enum(['CALENDAR', '30', '26']),
  minWagePct: percent,
  pf: z.object({ enabled: z.boolean(), employeePct: percent, employerPct: percent, pensionPct: percent, ceiling: amount, restrictToCeiling: z.boolean(), edliPct: percent, adminPct: percent }),
  esi: z.object({ enabled: z.boolean(), employeePct: percent, employerPct: percent, ceiling: amount, exemptDailyWage: amount }),
  pt: z.object({ enabled: z.boolean(), states: z.record(z.string().refine((c) => c in INDIAN_STATES, 'Unknown state'), z.object({ male: ptSlabs, female: ptSlabs })) }),
  tds: z.object({
    enabled: z.boolean(), standardDeduction: amount, rebateLimit: amount, cessPct: percent, slabs: slabs({ pct: percent }),
    old: z.object({ standardDeduction: amount, rebateLimit: amount, slabs: slabs({ pct: percent }), exempt60: amount, exempt80: amount, max80C: amount, max80D: amount, maxNps: amount, maxHomeLoan: amount }).default(DEFAULT_RULES.tds.old),
  }),
}).superRefine((r, ctx) => {
  if (r.split.basicPct + r.split.daPct > 100) ctx.addIssue({ code: 'custom', path: ['split'], message: 'Basic and DA together cannot be more than 100% of gross' });
});

export async function savedRules(tenantId: string, tx: Tx = prisma) {
  const rows = await tx.payrollRuleSet.findMany({ where: { tenantId }, orderBy: { effectiveFrom: 'desc' } });
  return rows.map((r) => {
    const rules = r.rules as unknown as PayrollRules;
    // Sets saved before the old regime was added get its built-in rates.
    return { effectiveFrom: r.effectiveFrom, rules: { ...rules, tds: { ...rules.tds, old: rules.tds.old ?? DEFAULT_RULES.tds.old } }, updatedAt: r.updatedAt };
  });
}
const lastLocked = (tenantId: string, tx: Tx = prisma) => tx.payrollRun.findFirst({ where: { tenantId, status: { not: 'DRAFT' } }, orderBy: { month: 'desc' }, select: { month: true } });
export const thisMonth = () => monthOf(new Date(Date.now() + 5.5 * 3_600_000)); // India time

payrollRouter.get('/payroll/rules', requirePerm('payroll.read', 'payroll.approve'), async (req, res) => {
  const [saved, locked] = await Promise.all([savedRules(tid(req)), lastLocked(tid(req))]);
  const month = thisMonth();
  // Changes may start in any month after the last locked one, past months included.
  const next = locked ? addMonths(locked.month, 1) : FIRST_MONTH;
  res.json({ month, current: rulesFor(month, saved), saved, builtIn: BUILT_IN_RULES, states: INDIAN_STATES, earliestChange: next });
});

payrollRouter.put('/payroll/rules', requirePerm('payroll.approve'), async (req, res) => {
  const body = parse(z.object({ effectiveFrom: monthField, rules: rulesSchema }), req.body);
  if (body.effectiveFrom < FIRST_MONTH) throw badRequest(`Payroll starts from ${monthLabel(FIRST_MONTH)}`);
  const locked = await lastLocked(tid(req));
  if (locked && body.effectiveFrom <= locked.month) throw conflict(`Payroll for ${monthLabel(locked.month)} is locked. Start the change from ${monthLabel(addMonths(locked.month, 1))} or later.`);
  const put = (effectiveFrom: string, set: typeof body.rules) => {
    const rules = set as unknown as Prisma.InputJsonObject;
    return prisma.payrollRuleSet.upsert({
      where: { tenantId_effectiveFrom: { tenantId: tid(req), effectiveFrom } },
      create: { tenantId: tid(req), effectiveFrom, rules, createdById: req.user!.id }, update: { rules },
    });
  };
  // The form shows today's PF ceiling. For a start before the legal ceiling changed, the earlier months keep the
  // ceiling of their time and the entered rates continue from the change. A ceiling typed by HR is left alone.
  const change = BUILT_IN_RULES.find((b) => b.effectiveFrom > body.effectiveFrom && b.rules.pf.ceiling === body.rules.pf.ceiling);
  const legal = rulesFor(body.effectiveFrom, []).pf.ceiling;
  if (change && legal !== body.rules.pf.ceiling) {
    const later = await prisma.payrollRuleSet.findFirst({ where: { tenantId: tid(req), effectiveFrom: { gt: body.effectiveFrom, lte: change.effectiveFrom } }, select: { id: true } });
    await prisma.$transaction([put(body.effectiveFrom, { ...body.rules, pf: { ...body.rules.pf, ceiling: legal } }), ...(later ? [] : [put(change.effectiveFrom, body.rules)])]);
  } else await put(body.effectiveFrom, body.rules);
  await audit(req, { action: 'payroll.rules', meta: { effectiveFrom: body.effectiveFrom } });
  res.json({ ok: true });
});

// ───────────────────────── HR seal and signature ─────────────────────────

const HR_FIELDS = { seal: 'hrSealFileId', signature: 'hrSignatureFileId' } as const;
const hrKind = (v: unknown) => {
  if (v !== 'seal' && v !== 'signature') throw notFound('Image');
  return v;
};
const hrSelect = { name: true, legalName: true, hrSealFileId: true, hrSignatureFileId: true, hrSignatoryName: true, hrSignatoryDesignation: true, sealFileId: true } as const;

payrollRouter.get('/payroll/authorization', requirePerm('payroll.approve'), async (req, res) => {
  const { sealFileId, ...t } = await prisma.tenant.findUniqueOrThrow({ where: { id: tid(req) }, select: hrSelect });
  res.json({ ...t, companyName: t.legalName ?? t.name, companySeal: !!sealFileId });
});

payrollRouter.patch('/payroll/authorization', requirePerm('payroll.approve'), async (req, res) => {
  const name = z.string().trim().max(120).nullable().optional().transform((v) => (v === undefined ? undefined : v || null));
  const body = parse(z.object({ hrSignatoryName: name, hrSignatoryDesignation: name }), req.body);
  await prisma.tenant.update({ where: { id: tid(req) }, data: body });
  await audit(req, { action: 'payroll.authorization', meta: { fields: Object.keys(body) } });
  res.json({ ok: true });
});

payrollRouter.post('/payroll/authorization/:kind', requirePerm('payroll.approve'), uploadAuthorizationImage, async (req, res) => {
  const kind = hrKind(req.params.kind);
  res.status(201).json(await storeAuthorizationImage(req, HR_FIELDS[kind], `hr-${kind}`, `payroll.${kind}_upload`));
});
payrollRouter.delete('/payroll/authorization/:kind', requirePerm('payroll.approve'), async (req, res) => {
  const kind = hrKind(req.params.kind);
  res.json(await removeAuthorizationImage(req, HR_FIELDS[kind], `payroll.${kind}_remove`));
});
payrollRouter.get('/payroll/authorization/:kind/image', requirePerm('payroll.approve'), async (req, res) => {
  await sendAuthorizationImage(req, res, HR_FIELDS[hrKind(req.params.kind)]);
});

type TenantRow = Prisma.TenantGetPayload<object>;
export const hrSnapshot = (t: TenantRow): AuthorizationSnapshot => ({
  company: t.legalName ?? t.name,
  signatoryName: t.hrSignatoryName, designation: t.hrSignatoryDesignation,
  sealFileId: t.hrSealFileId ?? t.sealFileId, signatureFileId: t.hrSignatureFileId,
  capturedAt: new Date().toISOString(),
});
export const companySnapshot = (t: TenantRow): PayslipCompany => ({
  name: t.legalName ?? t.name,
  address: [t.addressLine1, t.addressLine2, t.city, t.state, t.postalCode].filter(Boolean).join(', '),
  email: t.email, phone: t.phone, brandColor: t.brandColor, logoFileId: t.logoFileId,
});

// ───────────────────────── Employee salaries ─────────────────────────

async function employeeOf(req: Request) {
  const e = await prisma.employee.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) }, include: { salaries: { orderBy: { effectiveFrom: 'desc' } } } });
  if (!e) throw notFound('Employee');
  return e;
}

payrollRouter.get('/employees/:id/salary', requirePerm('payroll.read'), async (req, res) => {
  const e = await employeeOf(req);
  await audit(req, { action: 'payroll.view_salary', entityType: 'employee', entityId: e.id, meta: { code: e.code } });
  const slips = await prisma.payslip.findMany({
    where: { employeeId: e.id, tenantId: tid(req), run: { status: { not: 'DRAFT' } } }, orderBy: { run: { month: 'desc' } }, take: 60,
    select: { id: true, totalEarnings: true, totalDeductions: true, netPay: true, run: { select: { month: true, status: true } } },
  });
  const mail = await emailState(tid(req), 'payslip', slips.map((s) => s.id));
  res.json({ salaries: e.salaries, payslips: slips.map(({ run, ...s }) => ({ ...s, ...run, email: mail.get(s.id) ?? null })) });
});

/** A salary cannot change for months whose slips are already locked. */
async function assertSalaryOpen(employeeId: string, from: string) {
  const locked = await prisma.payslip.findFirst({ where: { employeeId, run: { status: { not: 'DRAFT' }, month: { gte: from } } }, orderBy: { run: { month: 'desc' } }, select: { run: { select: { month: true } } } });
  if (locked) throw conflict(`The salary slip for ${monthLabel(locked.run.month)} is locked. Start the change from ${monthLabel(addMonths(locked.run.month, 1))} or later.`);
}

payrollRouter.post('/employees/:id/salary', requirePerm('payroll.manage'), async (req, res) => {
  const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess((v) => (v === '' ? null : v), s.nullable().optional());
  const body = parse(z.object({ effectiveFrom: monthField, gross: rupees.refine((v) => v > 0, 'Enter the monthly gross salary'), basicPct: opt(percent.min(1)), hraPct: opt(percent), conveyance: opt(rupees), note: opt(z.string().trim().max(300)) }), req.body);
  const e = await employeeOf(req);
  if (body.effectiveFrom < monthOf(e.joiningDate)) throw badRequest('The salary cannot start before the joining month');
  await assertSalaryOpen(e.id, body.effectiveFrom);
  const data = { gross: body.gross, basicPct: body.basicPct ?? null, hraPct: body.hraPct ?? null, conveyance: body.conveyance ?? null, note: body.note ?? null, createdById: req.user!.id };
  const s = await prisma.salaryStructure.upsert({
    where: { employeeId_effectiveFrom: { employeeId: e.id, effectiveFrom: body.effectiveFrom } },
    create: { ...data, employeeId: e.id, effectiveFrom: body.effectiveFrom }, update: data,
  });
  await audit(req, { action: 'payroll.salary_set', entityType: 'employee', entityId: e.id, meta: { code: e.code, effectiveFrom: body.effectiveFrom } });
  res.status(201).json(s);
});

payrollRouter.delete('/employees/:id/salary/:salaryId', requirePerm('payroll.manage'), async (req, res) => {
  const e = await employeeOf(req);
  const s = e.salaries.find((x) => x.id === String(req.params.salaryId));
  if (!s) throw notFound('Salary');
  await assertSalaryOpen(e.id, s.effectiveFrom);
  await prisma.salaryStructure.delete({ where: { id: s.id } });
  await audit(req, { action: 'payroll.salary_delete', entityType: 'employee', entityId: e.id, meta: { code: e.code, effectiveFrom: s.effectiveFrom } });
  res.json({ ok: true });
});

/** Breakdown of a gross amount for a full month at today's rates, before anything is saved. */
payrollRouter.post('/payroll/preview', requirePerm('payroll.read'), async (req, res) => {
  const body = parse(z.object({
    gross: rupees, month: monthField.optional(), basicPct: percent.min(1).nullable().optional(), hraPct: percent.nullable().optional(), conveyance: rupees.nullable().optional(),
    employeeId: z.string().optional(),
  }), req.body);
  const [saved, tenant, e] = await Promise.all([
    savedRules(tid(req)),
    prisma.tenant.findUniqueOrThrow({ where: { id: tid(req) }, select: { stateCode: true } }),
    body.employeeId ? prisma.employee.findFirst({ where: { id: body.employeeId, tenantId: tid(req) } }) : null,
  ]);
  const month = body.month ?? thisMonth();
  res.json(calculatePayslip({
    month, gross: body.gross, rules: rulesFor(month, saved), split: { basicPct: body.basicPct ?? undefined, hraPct: body.hraPct ?? undefined, conveyance: body.conveyance ?? undefined },
    pf: e?.pfApplies ?? true, esi: e?.esiApplies ?? true, pt: e?.ptApplies ?? true, tds: e?.tdsApplies ?? true,
    gender: (e?.gender as Gender | null) ?? null, stateCode: e?.workStateCode ?? tenant.stateCode, hasPan: e ? !!e.pan : undefined,
  }));
});

// ───────────────────────── Monthly payroll ─────────────────────────

export const employeeInclude = {
  salaries: { orderBy: { effectiveFrom: 'asc' } },
  positions: { orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }] },
  position: { include: { department: true } },
  taxDeclarations: { select: { taxYear: true, accepted: true } },
} satisfies Prisma.EmployeeInclude;
type FullEmployee = Prisma.EmployeeGetPayload<{ include: typeof employeeInclude }>;

const inputsSchema = z.object({
  lopDays: z.coerce.number().min(0).max(31).multipleOf(0.5, 'Use whole or half days'),
  overtime: rupees, bonus: rupees, advance: rupees, otherDeduction: rupees,
  otherDeductionLabel: z.string().trim().max(60).nullable().transform((v) => v || null),
  tdsOverride: z.preprocess((v) => (v === '' ? null : v), rupees.nullable()),
});
type Inputs = z.infer<typeof inputsSchema>;
const NO_INPUTS: Inputs = { lopDays: 0, overtime: 0, bonus: 0, advance: 0, otherDeduction: 0, otherDeductionLabel: null, tdsOverride: null };

/** Locks the run row for this transaction, so a month cannot be approved while a slip in it is being changed. */
async function lockRun(tx: Tx, req: Request, id: string): Promise<PayrollRun> {
  await tx.$queryRaw`SELECT "id" FROM "PayrollRun" WHERE "id" = ${id} AND "tenantId" = ${tid(req)} FOR UPDATE`;
  const run = await tx.payrollRun.findFirst({ where: { id, tenantId: tid(req) } });
  if (!run) throw notFound('Payroll');
  return run;
}
const assertDraft = (run: PayrollRun) => {
  if (run.status !== 'DRAFT') throw conflict(`Payroll for ${monthLabel(run.month)} is locked. Reopen it to make changes.`);
};

export const salaryIn = (e: FullEmployee, month: string) => e.salaries.filter((s) => s.effectiveFrom <= month).at(-1);

export interface PaidMonth { month: string; earnings: number; tds: number; calc: PayslipCalc }
const yearParts = (c: PayslipCalc): YearParts => ({ basicDa: c.earnings.basic + c.earnings.da, hra: c.earnings.hra, pf: c.deductions.pf, pt: c.deductions.pt });
/** Accepted tax declaration of an employee for the tax year a month falls in. */
const declarationFor = (e: FullEmployee, month: string) => (e.taxDeclarations.find((d) => d.taxYear === taxYearStart(month))?.accepted as unknown as Declaration | null) ?? null;

/** Tax-year position of an employee for a month: locked slips here, plus estimates for months this system did not pay. */
function taxYearOf(e: FullEmployee, month: string, paid: PaidMonth[], partsOf: ((month: string, gross: number) => YearParts) | null): TaxYear {
  const start = taxYearStart(month);
  const first = monthOf(e.joiningDate) > start ? monthOf(e.joiningDate) : start;
  const yearEnd = addMonths(start, 11);
  const last = e.lastWorkingDay && monthOf(e.lastWorkingDay) < yearEnd ? monthOf(e.lastWorkingDay) : yearEnd;
  const y: TaxYear = { paidEarnings: 0, paidTds: 0, trackedMonths: 0, untrackedMonths: 0, untrackedEarnings: 0, futureMonths: 0, futureEarnings: 0 };
  const parts: YearParts = { basicDa: 0, hra: 0, pf: 0, pt: 0 };
  const add = (p: YearParts) => { parts.basicDa += p.basicDa; parts.hra += p.hra; parts.pf += p.pf; parts.pt += p.pt; };
  const estimate = (m: string) => { if (partsOf) add(partsOf(m, grossIn(m))); };
  const grossIn = (m: string) => num((salaryIn(e, m) ?? e.salaries[0])?.gross);
  for (let m = first; m < month; m = addMonths(m, 1)) {
    const p = paid.find((x) => x.month === m);
    if (p) { y.trackedMonths++; y.paidEarnings += p.earnings; y.paidTds += p.tds; add(yearParts(p.calc)); } else { y.untrackedMonths++; y.untrackedEarnings += grossIn(m); estimate(m); }
  }
  for (let m = addMonths(month, 1); m <= last; m = addMonths(m, 1)) { y.futureMonths++; y.futureEarnings += grossIn(m); estimate(m); }
  return partsOf ? { ...y, parts } : y;
}

interface Computed { data: Omit<Prisma.PayslipUncheckedCreateInput, 'runId' | 'employeeId' | 'tenantId'>; calc: PayslipCalc }

/** Details printed on slips, as they were at the end of the month. */
export function employeeSnapshot(e: FullEmployee, month: string, otherDeductionLabel: string | null, companyState: string | null = null): PayslipEmployee {
  const position = e.positions.filter((p) => p.effectiveFrom <= monthEnd(month)).at(-1);
  return {
    code: e.code, name: e.name, guardianName: e.guardianName, guardianRelation: e.guardianRelation,
    position: position?.title ?? e.position.title, department: position?.department ?? e.position.department.name,
    joiningDate: e.joiningDate.toISOString().slice(0, 10), pan: e.pan, uan: e.uan, pfNumber: e.pfNumber, esiNumber: e.esiNumber,
    bankName: e.bankName, bankAccount: e.bankAccount, otherDeductionLabel, stateCode: e.workStateCode ?? companyState,
  };
}

/** `leaveDays` are unpaid days from approved leave, added to the unpaid days HR entered. */
export function computeSlip(e: FullEmployee, month: string, inputs: Inputs, rules: PayrollRules, companyState: string | null, paid: PaidMonth[], leaveDays = 0): Computed | null {
  const salary = salaryIn(e, month);
  if (!salary) return null;
  const from = monthStart(month), to = monthEnd(month);
  const DAY = 86_400_000;
  const before = e.joiningDate > from ? (e.joiningDate.getTime() - from.getTime()) / DAY : 0;
  const after = e.lastWorkingDay && e.lastWorkingDay < to ? (to.getTime() - e.lastWorkingDay.getTime()) / DAY : 0;
  // ESI coverage is decided by the salary at the start of the contribution period, or at joining if later.
  const period = esiPeriodStart(month);
  const esiSalary = salaryIn(e, period > monthOf(e.joiningDate) ? period : monthOf(e.joiningDate)) ?? salary;
  const splitOf = (s: typeof salary) => ({ basicPct: s.basicPct ? num(s.basicPct) : undefined, hraPct: s.hraPct !== null ? num(s.hraPct) : undefined, conveyance: s.conveyance !== null ? num(s.conveyance) : undefined });
  const fixed = { rules, pf: e.pfApplies, esi: e.esiApplies, pt: e.ptApplies, gender: e.gender as Gender | null, stateCode: e.workStateCode ?? companyState };
  const declaration = declarationFor(e, month);
  // The old regime needs the house rent allowance, PF and professional tax of the whole year.
  const partsOf = declaration?.regime === 'OLD' ? (m: string, gross: number) => yearParts(calculatePayslip({ ...fixed, month: m, gross, split: splitOf(salaryIn(e, m) ?? salary), tds: false })) : null;
  const calc = calculatePayslip({
    ...fixed, month, gross: num(salary.gross), split: splitOf(salary),
    daysNotEmployed: before + after, ...inputs, lopDays: inputs.lopDays + leaveDays,
    tds: e.tdsApplies, esiPeriodGross: num(esiSalary.gross), hasPan: !!e.pan,
    noPension: !e.epsApplies || (!!e.dateOfBirth && ageOn(e.dateOfBirth, from) >= 58),
    taxYear: taxYearOf(e, month, paid, partsOf), declaration, age: e.dateOfBirth ? ageOn(e.dateOfBirth, monthEnd(addMonths(taxYearStart(month), 11))) : null,
  });
  const snapshot = employeeSnapshot(e, month, inputs.otherDeductionLabel, companyState);
  return {
    calc,
    data: {
      ...inputs, leaveDays, totalEarnings: calc.earnings.total, totalDeductions: calc.deductions.total, tds: calc.deductions.tds, netPay: calc.net, employerCost: calc.cost,
      calc: calc as unknown as Prisma.InputJsonObject, employeeSnapshot: snapshot as unknown as Prisma.InputJsonObject,
    },
  };
}

/** Everyone employed at any point in the month, except those whose final settlement already paid it. */
const employedIn = (tenantId: string, month: string): Prisma.EmployeeWhereInput => ({
  tenantId, joiningDate: { lte: monthEnd(month) }, OR: [{ lastWorkingDay: null }, { lastWorkingDay: { gte: monthStart(month) } }],
  exits: { none: { status: 'APPROVED', salaryMonth: month } },
});

/**
 * Brings a draft in line with the current employees, salaries and rates, keeping what HR entered. Returns the slips
 * whose amounts changed and the employees left out because they have no salary.
 */
async function syncRun(tx: Tx, run: PayrollRun, only?: { employeeId: string; inputs: Partial<Inputs> }) {
  const { tenantId, month } = run;
  const where = { ...employedIn(tenantId, month), ...(only ? { id: only.employeeId } : {}) };
  const [tenant, employees, saved, slips, paidSlips, leave] = await Promise.all([
    tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { stateCode: true } }),
    tx.employee.findMany({ where, include: employeeInclude, orderBy: { code: 'asc' } }),
    savedRules(tenantId, tx),
    tx.payslip.findMany({ where: { runId: run.id, ...(only ? { employeeId: only.employeeId } : {}) } }),
    tx.payslip.findMany({
      where: { tenantId, run: { status: { not: 'DRAFT' }, month: { gte: taxYearStart(month), lt: month } }, ...(only ? { employeeId: only.employeeId } : {}) },
      select: { employeeId: true, totalEarnings: true, tds: true, calc: true, run: { select: { month: true } } },
    }),
    unpaidLeave(tx, tenantId, month, only?.employeeId),
  ]);
  const rules = rulesFor(month, saved);
  const changed: string[] = [];
  const missing: { id: string; code: string; name: string }[] = [];
  const keep = new Set<string>();
  for (const e of employees) {
    const slip = slips.find((s) => s.employeeId === e.id);
    const current: Inputs = slip
      ? { lopDays: num(slip.lopDays), overtime: num(slip.overtime), bonus: num(slip.bonus), advance: num(slip.advance), otherDeduction: num(slip.otherDeduction), otherDeductionLabel: slip.otherDeductionLabel, tdsOverride: slip.tdsOverride === null ? null : num(slip.tdsOverride) }
      : NO_INPUTS;
    const paid = paidSlips.filter((p) => p.employeeId === e.id).map((p) => ({ month: p.run.month, earnings: num(p.totalEarnings), tds: num(p.tds), calc: p.calc as unknown as PayslipCalc }));
    const c = computeSlip(e, month, { ...current, ...(only?.inputs ?? {}) }, rules, tenant.stateCode, paid, leave.get(e.id) ?? 0);
    if (!c) { missing.push({ id: e.id, code: e.code, name: e.name }); continue; }
    keep.add(e.id);
    if (!slip) { await tx.payslip.create({ data: { ...c.data, tenantId, runId: run.id, employeeId: e.id } }); changed.push(e.name); continue; }
    if (num(slip.netPay) !== c.calc.net || num(slip.totalEarnings) !== c.calc.earnings.total || num(slip.employerCost) !== c.calc.cost) changed.push(e.name);
    await tx.payslip.update({ where: { id: slip.id }, data: c.data });
  }
  const gone = slips.filter((s) => !keep.has(s.employeeId));
  if (gone.length && !only) {
    await tx.payslip.deleteMany({ where: { id: { in: gone.map((s) => s.id) } } });
    changed.push(...gone.map((s) => (s.employeeSnapshot as unknown as PayslipEmployee).name));
  }
  await tx.payrollRun.update({ where: { id: run.id }, data: { updatedAt: new Date() } });
  return { changed, missing };
}

const TX = { timeout: 60_000 };

payrollRouter.get('/payroll/runs', requirePerm('payroll.summary', 'payroll.read'), async (req, res) => {
  const runs = await prisma.payrollRun.findMany({ where: { tenantId: tid(req) }, orderBy: { month: 'desc' }, omit: { company: true, authorization: true } });
  const sums = await prisma.payslip.groupBy({ by: ['runId'], where: { tenantId: tid(req) }, _count: true, _sum: { totalEarnings: true, totalDeductions: true, netPay: true, employerCost: true } });
  res.json({
    firstMonth: FIRST_MONTH, thisMonth: thisMonth(),
    runs: runs.map((r) => { const s = sums.find((x) => x.runId === r.id); return { ...r, employees: s?._count ?? 0, earnings: num(s?._sum.totalEarnings), deductions: num(s?._sum.totalDeductions), net: num(s?._sum.netPay), cost: num(s?._sum.employerCost) }; }),
  });
});

payrollRouter.post('/payroll/runs', requirePerm('payroll.manage'), async (req, res) => {
  const { month } = parse(z.object({ month: monthField }), req.body);
  if (month < FIRST_MONTH) throw badRequest(`Payroll can be prepared from ${monthLabel(FIRST_MONTH)}`);
  if (month > thisMonth()) throw badRequest('This month has not started yet');
  if (await prisma.payrollRun.findUnique({ where: { tenantId_month: { tenantId: tid(req), month } } })) throw conflict(`Payroll for ${monthLabel(month)} already exists`);
  if (!(await prisma.employee.findFirst({ where: { ...employedIn(tid(req), month), salaries: { some: { effectiveFrom: { lte: month } } } }, select: { id: true } }))) {
    throw badRequest(`No employee has a salary for ${monthLabel(month)}. Add employees and their salary first.`);
  }
  const run = await prisma.$transaction(async (tx) => {
    const r = await tx.payrollRun.create({ data: { tenantId: tid(req), month, createdById: req.user!.id } });
    await syncRun(tx, r);
    return r;
  }, TX);
  await audit(req, { action: 'payroll.create', entityType: 'payroll_run', entityId: run.id, meta: { month } });
  res.status(201).json({ id: run.id });
});

payrollRouter.get('/payroll/runs/:id', requirePerm('payroll.read'), async (req, res) => {
  const run = await prisma.payrollRun.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) }, omit: { company: true, authorization: true } });
  if (!run) throw notFound('Payroll');
  const [slips, previous, employed] = await Promise.all([
    prisma.payslip.findMany({ where: { runId: run.id } }),
    prisma.payslip.findMany({ where: { tenantId: tid(req), run: { month: addMonths(run.month, -1) } }, select: { employeeId: true, netPay: true } }),
    run.status === 'DRAFT' ? prisma.employee.findMany({ where: employedIn(tid(req), run.month), select: { id: true, code: true, name: true } }) : [],
  ]);
  const mail = await emailState(tid(req), 'payslip', slips.map((s) => s.id));
  await audit(req, { action: 'payroll.view', entityType: 'payroll_run', entityId: run.id, meta: { month: run.month } });
  const payslips = slips.map(({ employeeSnapshot, ...s }) => {
    const e = employeeSnapshot as unknown as PayslipEmployee;
    const p = previous.find((x) => x.employeeId === s.employeeId);
    return { ...s, employee: { code: e.code, name: e.name, position: e.position, department: e.department }, previousNet: p ? num(p.netPay) : null, email: mail.get(s.id) ?? null };
  }).sort((a, b) => a.employee.code.localeCompare(b.employee.code, 'en', { numeric: true }));
  res.json({ ...run, label: monthLabel(run.month), days: daysInMonth(run.month), payslips, missing: employed.filter((e) => !slips.some((s) => s.employeeId === e.id)) });
});

payrollRouter.post('/payroll/runs/:id/recalculate', requirePerm('payroll.manage'), async (req, res) => {
  const { run, result } = await prisma.$transaction(async (tx) => {
    const r = await lockRun(tx, req, String(req.params.id));
    assertDraft(r);
    return { run: r, result: await syncRun(tx, r) };
  }, TX);
  await audit(req, { action: 'payroll.recalculate', entityType: 'payroll_run', entityId: run.id, meta: { month: run.month, changed: result.changed.length } });
  res.json(result);
});

payrollRouter.patch('/payroll/payslips/:id', requirePerm('payroll.manage'), async (req, res) => {
  const inputs = parse(inputsSchema.partial(), req.body);
  const slip = await prisma.payslip.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) } });
  if (!slip) throw notFound('Salary slip');
  const run = await prisma.$transaction(async (tx) => {
    const r = await lockRun(tx, req, slip.runId);
    assertDraft(r);
    if (inputs.lopDays && inputs.lopDays > daysInMonth(r.month)) throw badRequest(`${monthLabel(r.month)} has only ${daysInMonth(r.month)} days`);
    const { missing } = await syncRun(tx, r, { employeeId: slip.employeeId, inputs });
    if (missing.length) throw conflict('This employee no longer has a salary for this month. Recalculate the payroll.');
    return r;
  }, TX);
  await audit(req, { action: 'payroll.payslip_update', entityType: 'payslip', entityId: slip.id, meta: { month: run.month, employee: (slip.employeeSnapshot as unknown as PayslipEmployee).code, fields: Object.keys(inputs) } });
  res.json(await prisma.payslip.findUnique({ where: { id: slip.id }, omit: { employeeSnapshot: true } }));
});

payrollRouter.post('/payroll/runs/:id/approve', requirePerm('payroll.approve'), async (req, res) => {
  const outcome = await prisma.$transaction(async (tx) => {
    const run = await lockRun(tx, req, String(req.params.id));
    if (run.status !== 'DRAFT') throw conflict('This payroll is already approved');
    const earlier = await tx.payrollRun.findFirst({ where: { tenantId: run.tenantId, status: 'DRAFT', month: { lt: run.month } }, orderBy: { month: 'asc' } });
    if (earlier) throw conflict(`Approve or delete the draft for ${monthLabel(earlier.month)} first, because this month's TDS depends on it.`);
    // Approve only what was on screen: if a salary, rate or employee changed since, save the new figures for review.
    const { changed } = await syncRun(tx, run);
    if (changed.length) return { run, changed };
    const slips = await tx.payslip.findMany({ where: { runId: run.id }, select: { netPay: true, employeeSnapshot: true } });
    if (!slips.length) throw badRequest('There are no salary slips to approve');
    const negative = slips.filter((s) => num(s.netPay) < 0).map((s) => (s.employeeSnapshot as unknown as PayslipEmployee).name);
    if (negative.length) throw badRequest(`Deductions are more than the earnings for ${negative.join(', ')}`);
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: run.tenantId } });
    await tx.payrollRun.update({
      where: { id: run.id },
      data: { status: 'LOCKED', approvedAt: new Date(), approvedById: req.user!.id, company: companySnapshot(tenant) as unknown as Prisma.InputJsonObject, authorization: hrSnapshot(tenant) },
    });
    return { run, changed: [] };
  }, TX);
  if (outcome.changed.length) {
    throw conflict(`Some figures changed since this draft was calculated (${outcome.changed.slice(0, 5).join(', ')}${outcome.changed.length > 5 ? ` and ${outcome.changed.length - 5} more` : ''}). They have been updated: check them and approve again.`);
  }
  await audit(req, { action: 'payroll.approve', entityType: 'payroll_run', entityId: outcome.run.id, meta: { month: outcome.run.month } });
  res.json({ ok: true });
});

payrollRouter.post('/payroll/runs/:id/reopen', requirePerm('payroll.approve'), async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().min(3, 'Write the reason').max(500) }), req.body);
  const run = await prisma.$transaction(async (tx) => {
    const r = await lockRun(tx, req, String(req.params.id));
    if (r.status === 'DRAFT') throw conflict('This payroll is not locked');
    const later = await tx.payrollRun.findFirst({ where: { tenantId: r.tenantId, status: { not: 'DRAFT' }, month: { gt: r.month } }, orderBy: { month: 'desc' } });
    if (later) throw conflict(`${monthLabel(later.month)} is already locked. Correct the difference in the next month instead.`);
    return tx.payrollRun.update({ where: { id: r.id }, data: { status: 'DRAFT', reopenReason: reason, approvedAt: null, approvedById: null, paidAt: null, paymentReference: null } });
  }, TX);
  await audit(req, { action: 'payroll.reopen', entityType: 'payroll_run', entityId: run.id, meta: { month: run.month, reason } });
  res.json({ ok: true });
});

payrollRouter.post('/payroll/runs/:id/paid', requirePerm('payroll.manage'), async (req, res) => {
  const body = parse(z.object({ paidAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date'), reference: z.string().trim().max(120).nullable().optional() }), req.body);
  const paidAt = new Date(`${body.paidAt}T00:00:00.000Z`);
  if (Number.isNaN(paidAt.getTime())) throw badRequest('Invalid date');
  const run = await prisma.$transaction(async (tx) => {
    const r = await lockRun(tx, req, String(req.params.id));
    if (r.status !== 'LOCKED') throw conflict(r.status === 'PAID' ? 'This payroll is already marked paid' : 'Approve the payroll before marking it paid');
    if (paidAt < monthStart(r.month)) throw badRequest('The payment date is before the payroll month');
    return tx.payrollRun.update({ where: { id: r.id }, data: { status: 'PAID', paidAt, paymentReference: body.reference || null } });
  }, TX);
  await audit(req, { action: 'payroll.paid', entityType: 'payroll_run', entityId: run.id, meta: { month: run.month, paidAt: body.paidAt } });
  res.json({ ok: true });
});

payrollRouter.delete('/payroll/runs/:id', requirePerm('payroll.manage'), async (req, res) => {
  const run = await prisma.$transaction(async (tx) => {
    const r = await lockRun(tx, req, String(req.params.id));
    assertDraft(r);
    return tx.payrollRun.delete({ where: { id: r.id } });
  }, TX);
  await audit(req, { action: 'payroll.delete_draft', entityType: 'payroll_run', entityId: run.id, meta: { month: run.month } });
  res.json({ ok: true });
});

// ───────────────────────── Salary slips ─────────────────────────

export async function readFile(tenantId: string, id: string | null | undefined): Promise<Buffer | null> {
  const file = id ? await prisma.fileObject.findFirst({ where: { id, tenantId } }) : null;
  if (!file || !['image/png', 'image/jpeg'].includes(file.mimeType)) return null; // what PDFs can show
  try {
    const chunks: Buffer[] = [];
    for await (const c of await getObjectStream(file.storageKey)) chunks.push(Buffer.from(c));
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

/** Everything a slip shares with the others of its month. Drafts preview the current company details and signature. */
export async function slipContext(run: PayrollRun): Promise<Omit<PayslipDoc, 'employee' | 'calc'>> {
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: run.tenantId } });
  const company = (run.status === 'DRAFT' ? null : (run.company as unknown as PayslipCompany | null)) ?? companySnapshot(tenant);
  const snapshot = (run.status === 'DRAFT' ? null : run.authorization) ?? hrSnapshot(tenant);
  const [logo, authorization] = await Promise.all([readFile(run.tenantId, company.logoFileId), loadAuthorizationBlock(run.tenantId, 'invoice', snapshot)]);
  return { month: run.month, issuedAt: run.approvedAt ?? new Date(), draft: run.status === 'DRAFT', paidAt: run.paidAt, company, logo, authorization };
}
export const slipName = (code: string, month: string) => `Salary-Slip-${code.replace(/[^\w-]/g, '-')}-${month}.pdf`;

payrollRouter.get('/payroll/payslips/:id/pdf', requirePerm('payroll.read'), async (req, res) => {
  const slip = await prisma.payslip.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) }, include: { run: true } });
  if (!slip) throw notFound('Salary slip');
  const employee = slip.employeeSnapshot as unknown as PayslipEmployee;
  const pdf = await renderPayslipPdf({ ...(await slipContext(slip.run)), employee, calc: slip.calc as unknown as PayslipCalc });
  await audit(req, { action: 'payroll.payslip_download', entityType: 'payslip', entityId: slip.id, meta: { month: slip.run.month, employee: employee.code } });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Disposition', `inline; filename="${slipName(employee.code, slip.run.month)}"`);
  res.send(pdf);
});

payrollRouter.post('/payroll/payslips/:id/email', requirePerm('payroll.manage'), async (req, res) => {
  const slip = await prisma.payslip.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) }, include: { run: true } });
  if (!slip) throw notFound('Salary slip');
  if (slip.run.status === 'DRAFT') throw conflict('Approve the payroll before emailing salary slips');
  res.json(await emailSlip(req, slip, slip.run, await slipContext(slip.run)));
});

type SlipRow = Prisma.PayslipGetPayload<object>;
async function emailSlip(req: Request, slip: SlipRow, run: PayrollRun, context: Awaited<ReturnType<typeof slipContext>>) {
  const employee = slip.employeeSnapshot as unknown as PayslipEmployee;
  const data = await renderPayslipPdf({ ...context, employee, calc: slip.calc as unknown as PayslipCalc });
  const label = monthLabel(run.month);
  return sendToEmployee(req, slip.employeeId, { entityType: 'payslip', entityId: slip.id, subject: `Salary slip for ${label}`, line: `Your salary slip for ${label} is attached.`, file: { name: slipName(employee.code, run.month), data } });
}

/** Emails every slip of the month that has not been sent since the last approval. */
payrollRouter.post('/payroll/runs/:id/email', requirePerm('payroll.manage'), async (req, res) => {
  const run = await prisma.payrollRun.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) }, include: { payslips: { include: { employee: { select: { name: true, personalEmail: true, officeEmail: true } } } } } });
  if (!run) throw notFound('Payroll');
  if (run.status === 'DRAFT') throw conflict('Approve the payroll before emailing salary slips');
  if (!(await mailConfigured(tid(req)))) throw conflict('Outgoing email is not set up. Add your mail server in Settings, Email.');
  const { payslips, ...rest } = run;
  const [context, mail] = await Promise.all([slipContext(rest), emailState(tid(req), 'payslip', payslips.map((s) => s.id))]);
  const noAddress: string[] = [];
  let sent = 0, already = 0;
  for (const { employee, ...s } of payslips) {
    const last = mail.get(s.id);
    if (last && ['QUEUED', 'SENT', 'DELIVERED'].includes(last.status) && last.at >= (run.approvedAt ?? run.createdAt)) { already++; continue; }
    if (!employeeEmail(employee)) { noAddress.push(employee.name); continue; }
    await emailSlip(req, s, rest, context);
    sent++;
  }
  res.json({ sent, already, noAddress });
});

payrollRouter.get('/payroll/runs/:id/payslips.zip', requirePerm('payroll.read'), async (req, res) => {
  const run = await prisma.payrollRun.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) }, include: { payslips: true } });
  if (!run) throw notFound('Payroll');
  if (run.status === 'DRAFT') throw conflict('Approve the payroll before downloading all salary slips');
  const { payslips, ...rest } = run;
  const context = await slipContext(rest);
  const files: { name: string; data: Buffer }[] = [];
  for (const s of payslips) {
    const employee = s.employeeSnapshot as unknown as PayslipEmployee;
    files.push({ name: slipName(employee.code, run.month), data: await renderPayslipPdf({ ...context, employee, calc: s.calc as unknown as PayslipCalc }) });
  }
  await audit(req, { action: 'payroll.payslips_zip', entityType: 'payroll_run', entityId: run.id, meta: { month: run.month, count: files.length } });
  res.setHeader('Cache-Control', 'private, no-store');
  res.type('application/zip').attachment(`Salary-Slips-${run.month}.zip`).send(zipFiles(files));
});

payrollRouter.get('/payroll/runs/:id/register', requirePerm('payroll.read'), async (req, res) => {
  const run = await prisma.payrollRun.findFirst({ where: { id: String(req.params.id), tenantId: tid(req) }, include: { payslips: true } });
  if (!run) throw notFound('Payroll');
  const rows = run.payslips.map((s) => {
    const e = s.employeeSnapshot as unknown as PayslipEmployee;
    const c = s.calc as unknown as PayslipCalc;
    return {
      employeeNumber: e.code, name: e.name, position: e.position, department: e.department, paidDays: c.paidDays, unpaidDays: c.lopDays,
      basic: c.earnings.basic, da: c.earnings.da, hra: c.earnings.hra, conveyance: c.earnings.conveyance, specialAllowance: c.earnings.special, overtime: c.earnings.overtime, bonus: c.earnings.bonus, grossEarnings: c.earnings.total,
      pf: c.deductions.pf, esi: c.deductions.esi, professionalTax: c.deductions.pt, tds: c.deductions.tds, advance: c.deductions.advance, otherDeduction: c.deductions.other, totalDeductions: c.deductions.total, netSalary: c.net,
      companyPf: c.employer.pf, companyEsi: c.employer.esi, edli: c.employer.edli, pfAdmin: c.employer.admin, companyCost: c.cost,
    };
  }).sort((a, b) => a.employeeNumber.localeCompare(b.employeeNumber, 'en', { numeric: true }));
  await audit(req, { action: 'payroll.export', entityType: 'payroll_run', entityId: run.id, meta: { month: run.month } });
  res.type('text/csv').attachment(`payroll-${run.month}.csv`).send(toCsv(rows, rows[0] ? Object.keys(rows[0]) : ['employeeNumber']));
});

// ───────────────────────── Reminder ─────────────────────────

/** Salaries are due before the 7th: from the 1st to the 6th, reminds HR once if last month is not marked paid. */
export async function remindUnpaidPayroll(now = new Date()) {
  const india = new Date(now.getTime() + 5.5 * 3_600_000);
  if (india.getUTCDate() > 6) return 0;
  const month = addMonths(monthOf(india), -1);
  if (month < FIRST_MONTH) return 0;
  const tenants = await prisma.tenant.findMany({
    where: { status: { in: ['TRIAL', 'ACTIVE', 'PAST_DUE'] }, employees: { some: { joiningDate: { lte: monthEnd(month) }, status: { not: 'RELIEVED' }, salaries: { some: { effectiveFrom: { lte: month } } } } }, payrollRuns: { none: { month, status: 'PAID' } } },
    select: { id: true },
  });
  let sent = 0;
  for (const t of tenants) {
    const link = `/payroll?due=${month}`;
    if (await prisma.notification.findFirst({ where: { tenantId: t.id, link }, select: { id: true } })) continue;
    const users = await usersWithPermission(t.id, 'payroll.manage');
    await notify(t.id, users, { title: `${monthLabel(month)} salaries are due before the 7th`, body: 'The payroll for last month is not marked paid yet.', link });
    sent += users.length;
  }
  return sent;
}

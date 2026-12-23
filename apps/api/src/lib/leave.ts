import type { Tx } from './db.js';
import { badRequest, conflict } from './errors.js';
import { monthEnd, monthLabel, monthOf, monthStart } from './payroll.js';

// Leave: which dates count, how much of the yearly allowance is left, and the unpaid days a month's salary loses.

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const num = (v: unknown) => Number(v ?? 0);
export const half = (v: number) => Math.round(v * 2) / 2;

/** Dates from a range that use up leave: weekly offs and holidays are free unless the leave type counts them. */
export function leaveDates(from: Date, to: Date, off: { weeklyOff: number[]; holidays: Date[]; countOffDays: boolean }) {
  const holidays = new Set(off.holidays.map(iso));
  const dates: Date[] = [];
  for (let t = from.getTime(); t <= to.getTime(); t += DAY) {
    const d = new Date(t);
    if (off.countOffDays || (!off.weeklyOff.includes(d.getUTCDay()) && !holidays.has(iso(d)))) dates.push(d);
  }
  return dates;
}
export const leaveDays = (r: { dates: Date[]; halfDay: boolean }) => (r.halfDay ? r.dates.length * 0.5 : r.dates.length);

/** Yearly allowance, in proportion for the year someone joins, to the nearest half day. */
export function yearAllowance(daysPerYear: number, year: number, joining: Date) {
  if (joining.getUTCFullYear() > year) return 0;
  if (joining.getUTCFullYear() < year) return daysPerYear;
  return half((daysPerYear * (12 - joining.getUTCMonth())) / 12);
}

export interface Balance { typeId: string; name: string; paid: boolean; isActive: boolean; allowance: number | null; adjustment: number; used: number; pending: number; left: number | null }

/** Balances of one employee for a calendar year. */
export async function balances(tx: Tx, e: { id: string; tenantId: string; joiningDate: Date }, year: number): Promise<Balance[]> {
  const [types, adjustments, requests] = await Promise.all([
    tx.leaveType.findMany({ where: { tenantId: e.tenantId }, orderBy: [{ paid: 'desc' }, { name: 'asc' }] }),
    tx.leaveAdjustment.findMany({ where: { employeeId: e.id, year } }),
    tx.leaveRequest.findMany({ where: { employeeId: e.id, status: { in: ['PENDING', 'APPROVED'] }, from: { lt: new Date(Date.UTC(year + 1, 0, 1)) }, to: { gte: new Date(Date.UTC(year, 0, 1)) } } }),
  ]);
  return types.map((t) => {
    const days = (status: string) => requests.filter((r) => r.typeId === t.id && r.status === status).reduce((n, r) => n + leaveDays({ ...r, dates: r.dates.filter((d) => d.getUTCFullYear() === year) }), 0);
    const allowance = t.daysPerYear === null ? null : yearAllowance(num(t.daysPerYear), year, e.joiningDate);
    const adjustment = num(adjustments.find((a) => a.typeId === t.id)?.days);
    const used = days('APPROVED'), pending = days('PENDING');
    return { typeId: t.id, name: t.name, paid: t.paid, isActive: t.isActive, allowance, adjustment, used, pending, left: allowance === null ? null : allowance + adjustment - used - pending };
  }).filter((b) => b.isActive || b.used || b.pending);
}

/** Approved unpaid leave days by employee for a month, for its salary. */
export async function unpaidLeave(tx: Tx, tenantId: string, month: string, employeeId?: string, lastDay?: Date) {
  const rows = await tx.leaveRequest.findMany({
    where: { tenantId, status: 'APPROVED', type: { paid: false }, from: { lte: monthEnd(month) }, to: { gte: monthStart(month) }, ...(employeeId ? { employeeId } : {}) },
    select: { employeeId: true, dates: true, halfDay: true, employee: { select: { lastWorkingDay: true } } },
  });
  const days = new Map<string, number>();
  for (const r of rows) {
    // Days after someone left are not paid anyway.
    const last = lastDay ?? r.employee.lastWorkingDay;
    const dates = r.dates.filter((d) => monthOf(d) === month && (!last || d <= last));
    days.set(r.employeeId, (days.get(r.employeeId) ?? 0) + leaveDays({ dates, halfDay: r.halfDay }));
  }
  return days;
}

/**
 * Unpaid leave cannot start or stop counting in a month whose salary is already approved. The payroll and exit rows are
 * locked, so neither can be approved with the old figures at the same moment.
 */
export async function assertSalaryMonthsOpen(tx: Tx, r: { tenantId: string; employeeId: string; dates: Date[] }) {
  const months = [...new Set(r.dates.map(monthOf))].sort();
  await tx.$queryRaw`SELECT "id" FROM "EmployeeExit" WHERE "employeeId" = ${r.employeeId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "PayrollRun" WHERE "tenantId" = ${r.tenantId} AND "month" = ANY(${months}) ORDER BY "id" FOR UPDATE`;
  const slip = await tx.payslip.findFirst({ where: { employeeId: r.employeeId, run: { month: { in: months }, status: { not: 'DRAFT' } } }, orderBy: { run: { month: 'asc' } }, select: { run: { select: { month: true } } } });
  const exit = await tx.employeeExit.findFirst({ where: { employeeId: r.employeeId, status: 'APPROVED', salaryMonth: { in: months } }, select: { salaryMonth: true } });
  const month = slip?.run.month ?? exit?.salaryMonth;
  if (month) throw conflict(`The salary for ${monthLabel(month)} is already approved, so its unpaid leave cannot change. Reopen it first, or correct the days in the next month.`);
}

export interface NewLeave { employeeId: string; typeId: string; from: Date; to: Date; halfDay: boolean; reason: string | null }

/** Checks a request and works out its dates. Holds the employee row, so two requests cannot use the same balance. */
export async function planLeave(tx: Tx, tenantId: string, b: NewLeave) {
  await tx.$queryRaw`SELECT "id" FROM "Employee" WHERE "id" = ${b.employeeId} FOR UPDATE`;
  const [e, type, tenant, holidays] = await Promise.all([
    tx.employee.findFirst({ where: { id: b.employeeId, tenantId } }),
    tx.leaveType.findFirst({ where: { id: b.typeId, tenantId, isActive: true } }),
    tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { weeklyOff: true } }),
    tx.holiday.findMany({ where: { tenantId, date: { gte: b.from, lte: b.to } } }),
  ]);
  if (!e) throw badRequest('Invalid employee reference');
  if (!type) throw badRequest('Choose a leave type');
  if (b.to < b.from) throw badRequest('The last day is before the first day');
  if (b.to.getTime() - b.from.getTime() > 366 * DAY) throw badRequest('One request can cover at most a year');
  if (b.halfDay && iso(b.from) !== iso(b.to)) throw badRequest('A half day is for a single date');
  if (b.from < e.joiningDate) throw badRequest('Leave cannot start before the joining date');
  if (e.lastWorkingDay && b.to > e.lastWorkingDay) throw badRequest('Leave cannot go past the last working day');
  const dates = leaveDates(b.from, b.to, { weeklyOff: tenant.weeklyOff, holidays: holidays.map((h) => h.date), countOffDays: type.countOffDays });
  if (!dates.length) throw badRequest('These dates are already weekly offs or holidays');
  const clash = await tx.leaveRequest.findFirst({ where: { employeeId: e.id, status: { in: ['PENDING', 'APPROVED'] }, from: { lte: b.to }, to: { gte: b.from } } });
  if (clash) throw conflict('There is already a leave request for some of these dates');
  if (type.daysPerYear !== null) {
    for (const year of [...new Set(dates.map((d) => d.getUTCFullYear()))]) {
      const left = (await balances(tx, e, year)).find((x) => x.typeId === type.id)?.left ?? 0;
      const need = leaveDays({ dates: dates.filter((d) => d.getUTCFullYear() === year), halfDay: b.halfDay });
      if (need > left) throw badRequest(`${type.name} has ${Math.max(0, left)} day${left === 1 ? '' : 's'} left in ${year}, and this needs ${need}. Request the rest as another leave type.`);
    }
  }
  return { employee: e, type, dates };
}

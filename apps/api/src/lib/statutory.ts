import { daysInMonth, type PayrollRules, type PayslipCalc } from './payroll.js';
import type { PayslipEmployee } from './payslipPdf.js';

// Monthly PF, ESI, professional tax and TDS figures, taken from approved salaries. Nothing is recalculated here, so the
// reports always add up to the approved payroll.

export interface PaidSalary {
  employeeId: string;
  employee: PayslipEmployee;
  calc: PayslipCalc;
  source: 'PAYROLL' | 'SETTLEMENT';
  lastWorkingDay: Date | null;
  /** Current switches of the employee; only used to list members with no wages this month. */
  pfApplies: boolean; esiApplies: boolean;
}

/** Wages PF was charged on. Slips calculated before these were stored are worked out from the rates of their month. */
export function pfWagesOf(c: PayslipCalc, rules: PayrollRules) {
  if (c.pfWages) return c.pfWages;
  if (!c.deductions.pf && !c.employer.pf) return { pf: 0, pension: 0, edli: 0 };
  const capped = Math.min(c.wages, rules.pf.ceiling);
  return { pf: rules.pf.restrictToCeiling ? capped : c.wages, pension: c.employer.pension ? capped : 0, edli: capped };
}

export function pfRows(list: PaidSalary[], month: string, rules: PayrollRules) {
  return list.filter((s) => s.calc.deductions.pf || s.calc.employer.pf || (rules.pf.enabled && s.pfApplies && s.calc.wages === 0)).map((s) => {
    const w = pfWagesOf(s.calc, rules);
    return {
      employeeId: s.employeeId, code: s.employee.code, name: s.employee.name, uan: s.employee.uan, gross: s.calc.earnings.total, pfWages: w.pf, pensionWages: w.pension, edliWages: w.edli,
      employee: s.calc.deductions.pf, pension: s.calc.employer.pension, provident: s.calc.employer.provident, edli: s.calc.employer.edli, admin: s.calc.employer.admin,
      // The return takes whole days; a month without wages is reported as fully unpaid.
      unpaidDays: s.calc.wages === 0 ? daysInMonth(month) : Math.floor(s.calc.lopDays),
    };
  });
}

/** Return file for the EPFO portal: one line per member, 11 fields separated by #~#. */
export const ecrFile = (rows: ReturnType<typeof pfRows>) =>
  rows.map((r) => [r.uan, r.name.toUpperCase().replace(/[^A-Z .']/g, ' ').replace(/\s+/g, ' ').trim(), r.gross, r.pfWages, r.pensionWages, r.edliWages, r.employee, r.pension, r.provident, r.unpaidDays, 0].join('#~#')).join('\r\n');

export function esiRows(list: PaidSalary[], rules: PayrollRules) {
  return list.filter((s) => s.calc.deductions.esi || s.calc.employer.esi || (rules.esi.enabled && s.esiApplies && s.employee.esiNumber && s.calc.wages === 0)).map((s) => ({
    employeeId: s.employeeId, code: s.employee.code, name: s.employee.name, esiNumber: s.employee.esiNumber,
    days: Math.ceil(s.calc.paidDays), wages: s.calc.wages, employee: s.calc.deductions.esi, employer: s.calc.employer.esi,
    lastWorkingDay: s.calc.wages === 0 && s.lastWorkingDay ? s.lastWorkingDay.toISOString().slice(0, 10).split('-').reverse().join('/') : null,
  }));
}

export const ptRows = (list: PaidSalary[], states: Record<string, string>, companyState: string | null) => list.filter((s) => s.calc.deductions.pt).map((s) => {
  const code = s.employee.stateCode ?? companyState;
  return { employeeId: s.employeeId, code: s.employee.code, name: s.employee.name, state: (code && states[code]) || 'Not known', earnings: s.calc.earnings.total, tax: s.calc.deductions.pt };
});

export const tdsRows = (list: PaidSalary[]) => list.filter((s) => s.calc.deductions.tds).map((s) => ({
  employeeId: s.employeeId, code: s.employee.code, name: s.employee.name, pan: s.employee.pan, earnings: s.calc.earnings.total, regime: s.calc.tax ? (s.calc.tax.regime === 'OLD' ? 'Old' : 'New') : 'Entered by HR', tds: s.calc.deductions.tds,
}));

const sum = <T>(rows: T[], f: (r: T) => number) => rows.reduce((n, r) => n + f(r), 0);

export function statutoryTotals(list: PaidSalary[], month: string, rules: PayrollRules, states: Record<string, string>, companyState: string | null) {
  const pf = pfRows(list, month, rules), esi = esiRows(list, rules), pt = ptRows(list, states, companyState), tds = tdsRows(list);
  const slabs = [...new Set(pt.map((r) => `${r.state}|${r.tax}`))].sort().map((k) => {
    const [state, amount] = k.split('|');
    const count = pt.filter((r) => r.state === state && r.tax === Number(amount)).length;
    return { state, amount: Number(amount), count, total: count * Number(amount) };
  });
  return {
    employees: list.length, settlements: list.filter((s) => s.source === 'SETTLEMENT').length,
    earnings: sum(list, (s) => s.calc.earnings.total), deductions: sum(list, (s) => s.calc.deductions.total), net: sum(list, (s) => s.calc.net),
    advances: sum(list, (s) => s.calc.deductions.advance), others: sum(list, (s) => s.calc.deductions.other),
    pf: { members: pf.length, wages: sum(pf, (r) => r.pfWages), employee: sum(pf, (r) => r.employee), pension: sum(pf, (r) => r.pension), provident: sum(pf, (r) => r.provident), edli: sum(pf, (r) => r.edli), admin: sum(pf, (r) => r.admin), total: sum(pf, (r) => r.employee + r.pension + r.provident + r.edli + r.admin) },
    esi: { members: esi.length, wages: sum(esi, (r) => r.wages), employee: sum(esi, (r) => r.employee), employer: sum(esi, (r) => r.employer), total: sum(esi, (r) => r.employee + r.employer) },
    pt: { members: pt.length, total: sum(pt, (r) => r.tax), slabs },
    tds: { members: tds.length, total: sum(tds, (r) => r.tds) },
  };
}

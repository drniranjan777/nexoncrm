import { describe, expect, it } from 'vitest';
import { leaveDates, leaveDays, yearAllowance } from '../src/lib/leave.js';
import { annualTaxOld, calculatePayslip, DEFAULT_RULES, type Declaration, type PayslipInput } from '../src/lib/payroll.js';
import { ecrFile, esiRows, pfRows, pfWagesOf, statutoryTotals, type PaidSalary } from '../src/lib/statutory.js';
import { xlsx } from '../src/lib/xlsx.js';

const slip = (gross: number, extra: Partial<PayslipInput> = {}) =>
  calculatePayslip({ month: '2026-11', gross, rules: DEFAULT_RULES, pf: true, esi: true, pt: true, tds: true, gender: 'MALE', stateCode: '27', ...extra });
const NONE: Declaration = { regime: 'OLD', rent: 0, metro: false, section80C: 0, section80D: 0, nps: 0, homeLoanInterest: 0, other: 0 };
const year = { basicDa: 600_000, hra: 240_000, pf: 36_000, pt: 2_500 };
const old = (income: number, d: Partial<Declaration> = {}, y = year, age: number | null = null) => annualTaxOld(income, y, { ...NONE, ...d }, DEFAULT_RULES.tds, age);

describe('old tax regime', () => {
  it('takes off rent, 80C with PF, 80D, professional tax and the standard deduction', () => {
    const r = old(1_200_000, { rent: 240_000, metro: true, section80C: 100_000, section80D: 25_000 });
    expect(r.deductions).toMatchObject({ standard: 50_000, professionalTax: 2_500, hra: 180_000, section80C: 136_000, section80D: 25_000 });
    expect(r.taxable).toBe(806_500);
    expect(r.tax).toBeCloseTo((12_500 + 61_300) * 1.04, 4);
  });
  it('limits every deduction and never lets low rent make the house rent exemption negative', () => {
    const d = old(3_000_000, { rent: 50_000, section80C: 500_000, section80D: 500_000, nps: 500_000, homeLoanInterest: 900_000 }).deductions;
    expect(d).toMatchObject({ hra: 0, section80C: 150_000, section80D: 100_000, nps: 50_000, homeLoanInterest: 200_000 });
    expect(old(1_200_000, { rent: 900_000, metro: false }).deductions.hra).toBe(240_000);
  });
  it('has no tax up to 5 lakh, and full tax just above it', () => {
    const none = { basicDa: 0, hra: 0, pf: 0, pt: 0 };
    expect(old(550_000, {}, none).tax).toBe(0);
    expect(old(550_010, {}, none).tax).toBeCloseTo((12_500 + 2) * 1.04, 4);
  });
  it('raises the tax-free part at 60 and 80', () => {
    const none = { basicDa: 0, hra: 0, pf: 0, pt: 0 };
    expect(old(1_050_000, {}, none, 59).tax).toBeCloseTo(112_500 * 1.04, 4);
    expect(old(1_050_000, {}, none, 60).tax).toBeCloseTo(110_000 * 1.04, 4);
    expect(old(1_050_000, {}, none, 80).tax).toBeCloseTo(100_000 * 1.04, 4);
  });
  it('changes the slip only when the declaration says old regime', () => {
    const taxYear = { paidEarnings: 0, paidTds: 0, trackedMonths: 0, untrackedMonths: 0, untrackedEarnings: 0, futureMonths: 11, futureEarnings: 1_100_000, parts: { basicDa: 550_000, hra: 220_000, pf: 33_000, pt: 2_300 } };
    const declaration = { ...NONE, rent: 240_000, metro: true, section80C: 100_000, section80D: 25_000 };
    const o = slip(100_000, { taxYear, declaration });
    expect(o.tax).toMatchObject({ regime: 'OLD', income: 1_200_000, taxable: 806_500, yearTax: 76_752 });
    expect(o.deductions.tds).toBe(6_396);
    expect(slip(100_000, { taxYear, declaration: { ...declaration, regime: 'NEW' } }).deductions.tds).toBe(slip(100_000, { taxYear }).deductions.tds);
  });
});

describe('PF wages', () => {
  it('stores what PF was charged on, and works it out for older slips', () => {
    for (const gross of [18_000, 40_000, 90_000]) {
      const s = slip(gross);
      expect(pfWagesOf({ ...s, pfWages: undefined }, DEFAULT_RULES)).toEqual(s.pfWages);
    }
  });
  it('puts the whole company share in PF for someone outside the pension scheme', () => {
    const s = slip(40_000, { noPension: true });
    expect([s.employer.pension, s.employer.provident, s.pfWages!.pension]).toEqual([0, s.employer.pf, 0]);
    expect(s.cost).toBe(slip(40_000).cost);
  });
});

const paid = (name: string, calc = slip(30_000), extra: object = {}): PaidSalary => ({
  employeeId: name, calc, source: 'PAYROLL', lastWorkingDay: null, pfApplies: true, esiApplies: true,
  employee: { code: 'E-1', name, guardianName: null, guardianRelation: null, position: '', department: '', joiningDate: '2026-04-01', pan: null, uan: '100200300400', pfNumber: null, esiNumber: '3100000001', bankName: null, bankAccount: null, otherDeductionLabel: null, stateCode: '27', ...extra },
});

describe('statutory reports', () => {
  it('writes the PF return as 11 whole-number fields per member', () => {
    const rows = pfRows([paid('Asha D’Souza-Rao', slip(30_000, { lopDays: 1.5 }))], '2026-11', DEFAULT_RULES);
    const f = ecrFile(rows).split('#~#');
    expect(f).toHaveLength(11);
    expect(f.slice(0, 2)).toEqual(['100200300400', 'ASHA D SOUZA RAO']);
    expect(f.slice(2).every((v) => /^\d+$/.test(v))).toBe(true);
    expect(f[9]).toBe('1');
    expect(Number(f[6])).toBe(Number(f[7]) + Number(f[8]));
  });
  it('reports a member without wages as unpaid for the whole month', () => {
    const none = slip(30_000, { lopDays: 30 });
    expect(none.wages).toBe(0);
    expect(pfRows([paid('A', none)], '2026-11', DEFAULT_RULES)[0]).toMatchObject({ unpaidDays: 30, pfWages: 0, employee: 0 });
    expect(esiRows([paid('A', none)], DEFAULT_RULES)[0]).toMatchObject({ days: 0, wages: 0 });
  });
  it('rounds part days up for ESI, and adds up to the salaries', () => {
    const list = [paid('A', slip(30_000, { lopDays: 0.5 })), paid('B', slip(120_000)), paid('C', slip(18_000))];
    expect(esiRows(list, DEFAULT_RULES)[0].days).toBe(30);
    const t = statutoryTotals(list, '2026-11', DEFAULT_RULES, { '27': 'Maharashtra' }, null);
    expect(t.pf.employee + t.esi.employee + t.pt.total + t.tds.total).toBe(t.deductions);
    expect(t.pt.slabs).toEqual([{ state: 'Maharashtra', amount: 200, count: 3, total: 600 }]);
  });
});

describe('leave days', () => {
  const d = (s: string) => new Date(`${s}T00:00:00Z`);
  const off = { weeklyOff: [0], holidays: [d('2026-12-25')], countOffDays: false };
  it('skips weekly offs and holidays unless the type counts them', () => {
    expect(leaveDates(d('2026-12-24'), d('2026-12-28'), off)).toEqual([d('2026-12-24'), d('2026-12-26'), d('2026-12-28')]);
    expect(leaveDates(d('2026-12-24'), d('2026-12-28'), { ...off, countOffDays: true })).toHaveLength(5);
    expect(leaveDays({ dates: [d('2026-12-24')], halfDay: true })).toBe(0.5);
  });
  it('gives a new joiner the part of the year that is left', () => {
    expect([yearAllowance(12, 2026, d('2025-03-01')), yearAllowance(12, 2026, d('2026-07-15')), yearAllowance(7, 2026, d('2026-11-01')), yearAllowance(12, 2026, d('2027-01-01'))]).toEqual([12, 6, 1, 0]);
  });
});

it('keeps text as text in Excel files', () => {
  const s = xlsx('A&B', ['Account', 'Amount'], [['00123456789012345678', 5], ['<x>', null]]).toString('utf8');
  expect(s).toContain('00123456789012345678</t>');
  expect(s).toContain('&lt;x&gt;');
  expect(s).toContain('<v>5</v>');
});

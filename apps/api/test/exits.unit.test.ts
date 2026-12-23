import { describe, expect, it } from 'vitest';
import { calculatePayslip, DEFAULT_RULES } from '../src/lib/payroll.js';
import { calculateSettlement, letterDraft, serviceLength, settlementDue, type LetterFacts } from '../src/lib/settlement.js';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const base = { salary: null, monthlyGross: 30_000, basisDays: 30, dayRate: null, leaveDays: 0, noticeDays: 0, gratuity: 0, otherEarning: 0, otherEarningLabel: null, advance: 0, otherDeduction: 0, otherDeductionLabel: null };

describe('final settlement', () => {
  it('adds leave pay to the last salary and takes off notice and advance', () => {
    const salary = calculatePayslip({ month: '2026-11', gross: 30_000, rules: DEFAULT_RULES, daysNotEmployed: 10, pf: true, esi: true, pt: true, tds: true, gender: 'MALE', stateCode: '27' });
    expect(salary.earnings.gross).toBe(20_000);
    expect(salary.net).toBe(18_525);
    const c = calculateSettlement({ ...base, salary, leaveDays: 4.5, noticeDays: 2, advance: 1_500 });
    expect(c.dayRate).toBe(1_000);
    expect(c.net).toBe(18_525 + 4_500 - 2_000 - 1_500);
    expect(c.totalEarnings - c.totalDeductions).toBe(c.net);
    expect(c.earnings.at(-1)).toEqual(['Leave encashment (4.5 days)', 4_500]);
    expect(c.deductions.map(([l]) => l)).toEqual(['Provident Fund (PF)', 'ESI', 'Professional Tax', 'Notice not served (2 days)', 'Salary Advance']);
  });

  it('uses a typed day rate, rounds once, and can be negative', () => {
    expect(calculateSettlement({ ...base, monthlyGross: 10_000, basisDays: 31, leaveDays: 3 }).net).toBe(968); // 10,000 × 3 ÷ 31
    expect(calculateSettlement({ ...base, dayRate: 500, leaveDays: 1 })).toMatchObject({ net: 500, earnings: [['Leave encashment (1 day)', 500]] });
    expect(calculateSettlement({ ...base, otherDeduction: 700, otherDeductionLabel: 'Laptop' })).toMatchObject({ net: -700, deductions: [['Laptop', 700]] });
  });

  it('is due on the second working day, skipping Sunday', () => {
    const due = (s: string) => settlementDue(d(s)).toISOString().slice(0, 10);
    expect(due('2026-12-23')).toBe('2026-12-25'); // Wednesday → Friday
    expect(due('2026-12-25')).toBe('2026-12-28'); // Friday → Saturday, Monday
    expect(due('2026-12-26')).toBe('2026-12-29');
  });

  it('counts service including the last day', () => {
    expect(serviceLength(d('2021-04-01'), d('2026-03-31'))).toEqual({ years: 5, months: 0 });
    expect(serviceLength(d('2021-04-01'), d('2026-03-30'))).toEqual({ years: 4, months: 11 });
    expect(serviceLength(d('2025-06-10'), d('2026-11-20'))).toEqual({ years: 1, months: 5 });
  });
});

describe('letter wording', () => {
  const facts: LetterFacts = {
    kind: 'COMBINED', type: 'RESIGNATION', company: 'Acme Pvt Ltd', name: 'Asha Rao', code: 'EMP-0001', joiningDate: d('2025-06-10'), lastWorkingDay: d('2026-11-20'), noticeDate: d('2026-10-20'),
    positions: [{ title: 'Web Developer', department: 'Development', from: d('2025-06-10') }, { title: 'Team Lead', department: 'Development', from: d('2026-04-01') }], work: 'client websites.',
  };
  it('fills dates, last position and history', () => {
    const t = letterDraft(facts);
    expect(t).toContain('from 10 June 2025 to 20 November 2026');
    expect(t).toContain('held the position of Team Lead in the Development department');
    expect(t).toContain('Web Developer (10 June 2025 to 31 March 2026); Team Lead (1 April 2026 to 20 November 2026)');
    expect(t).toContain('resignation dated 20 October 2026 has been accepted');
    expect(t).toContain('worked on client websites. We wish');
  });
  it('separates the two letters and does not call a termination a resignation', () => {
    expect(letterDraft({ ...facts, kind: 'EXPERIENCE' })).not.toMatch(/relieved|resignation/);
    expect(letterDraft({ ...facts, kind: 'RELIEVING' })).not.toMatch(/client websites|Positions held/);
    expect(letterDraft({ ...facts, type: 'TERMINATION' })).not.toMatch(/resignation|terminat/i);
  });
});

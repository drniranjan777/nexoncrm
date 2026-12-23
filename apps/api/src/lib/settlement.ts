import type { PayslipCalc } from './payroll.js';

// Final settlement of an employee who leaves. Pure functions in whole rupees, like lib/payroll.ts.
// The last month's salary comes from calculatePayslip. Leave encashment, gratuity and other amounts are added after it:
// no PF, ESI, professional tax or TDS is taken from them here.

export interface SettlementInput {
  /** Salary for the last month, or null when the monthly payroll pays it. */
  salary: PayslipCalc | null;
  monthlyGross: number;
  /** Days a month's salary is divided by. */
  basisDays: number;
  /** Entered by HR instead of gross ÷ days. */
  dayRate: number | null;
  leaveDays: number;
  noticeDays: number;
  gratuity: number;
  otherEarning: number;
  otherEarningLabel: string | null;
  advance: number;
  otherDeduction: number;
  otherDeductionLabel: string | null;
}

export interface SettlementCalc {
  salary: PayslipCalc | null;
  dayRate: number;
  leaveDays: number;
  noticeDays: number;
  earnings: [label: string, amount: number][];
  deductions: [label: string, amount: number][];
  totalEarnings: number;
  totalDeductions: number;
  /** Negative when the employee owes the company. */
  net: number;
}

const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

export function calculateSettlement(i: SettlementInput): SettlementCalc {
  const exact = i.dayRate ?? (i.basisDays > 0 ? i.monthlyGross / i.basisDays : 0);
  const amount = (n: number) => Math.round(exact * n + 1e-7);
  const s = i.salary;
  const rows = (list: [string, number][]) => list.filter(([, v]) => v !== 0);
  const earnings = rows([
    ...(s ? [
      ['Basic', s.earnings.basic], ['Dearness Allowance (DA)', s.earnings.da], ['House Rent Allowance (HRA)', s.earnings.hra], ['Conveyance Allowance', s.earnings.conveyance],
      ['Special Allowance', s.earnings.special], ['Overtime', s.earnings.overtime], ['Bonus', s.earnings.bonus],
    ] as [string, number][] : []),
    [`Leave encashment (${days(i.leaveDays)})`, amount(i.leaveDays)],
    ['Gratuity', i.gratuity],
    [i.otherEarningLabel || 'Other payment', i.otherEarning],
  ]);
  const deductions = rows([
    ...(s ? [['Provident Fund (PF)', s.deductions.pf], ['ESI', s.deductions.esi], ['Professional Tax', s.deductions.pt], ['Income Tax (TDS)', s.deductions.tds]] as [string, number][] : []),
    [`Notice not served (${days(i.noticeDays)})`, amount(i.noticeDays)],
    ['Salary Advance', i.advance],
    [i.otherDeductionLabel || 'Other deduction', i.otherDeduction],
  ]);
  const sum = (list: [string, number][]) => list.reduce((t, [, v]) => t + v, 0);
  const totalEarnings = sum(earnings), totalDeductions = sum(deductions);
  return {
    salary: s, dayRate: Math.round(exact * 100) / 100, leaveDays: i.leaveDays, noticeDays: i.noticeDays,
    earnings, deductions, totalEarnings, totalDeductions, net: totalEarnings - totalDeductions,
  };
}

/**
 * Last date for paying the final wages: the second working day after the last one. Only Sundays are skipped, so with
 * a five-day week or a holiday in between the real limit may be later, never earlier.
 */
export function settlementDue(lastDay: Date): Date {
  const d = new Date(lastDay);
  for (let left = 2; left > 0;) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() !== 0) left--;
  }
  return d;
}

/** Whole years between two dates, plus the days left over. */
export function serviceLength(from: Date, to: Date) {
  const end = new Date(to);
  end.setUTCDate(end.getUTCDate() + 1); // the last day counts
  let months = (end.getUTCFullYear() - from.getUTCFullYear()) * 12 + end.getUTCMonth() - from.getUTCMonth();
  if (end.getUTCDate() < from.getUTCDate()) months--;
  return { years: Math.floor(months / 12), months: ((months % 12) + 12) % 12 };
}

// ── Letters ──

export type LetterKind = 'COMBINED' | 'RELIEVING' | 'EXPERIENCE';
export const LETTER_TITLES: Record<LetterKind, string> = {
  COMBINED: 'Relieving Letter cum Experience Certificate', RELIEVING: 'Relieving Letter', EXPERIENCE: 'Experience Certificate',
};

export interface LetterFacts {
  kind: LetterKind;
  type: string;
  company: string;
  name: string;
  code: string;
  joiningDate: Date;
  lastWorkingDay: Date;
  noticeDate: Date | null;
  /** Oldest first. */
  positions: { title: string; department: string; from: Date }[];
  work: string | null;
}

export const letterDate = (d: Date) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Suggested wording, which HR can edit before issuing. The name is repeated so no gender is assumed. Never mentions salary. */
export function letterDraft(f: LetterFacts): string {
  const last = letterDate(f.lastWorkingDay);
  const now = f.positions.at(-1)!;
  const paragraphs = [
    `This is to certify that ${f.name} (Employee No. ${f.code}) was employed with ${f.company} from ${letterDate(f.joiningDate)} to ${last}. At the time of leaving, ${f.name} held the position of ${now.title} in the ${now.department} department.`,
  ];
  if (f.kind !== 'RELIEVING' && f.positions.length > 1) {
    const held = f.positions.map((p, i) => `${p.title} (${letterDate(p.from)} to ${i + 1 < f.positions.length ? letterDate(new Date(f.positions[i + 1].from.getTime() - 86_400_000)) : last})`);
    paragraphs.push(`Positions held: ${held.join('; ')}.`);
  }
  if (f.kind !== 'EXPERIENCE') {
    paragraphs.push(f.type === 'RESIGNATION'
      ? `The resignation${f.noticeDate ? ` dated ${letterDate(f.noticeDate)}` : ''} has been accepted, and ${f.name} is relieved from all duties with effect from the close of business on ${last}.`
      : `${f.name} is relieved from all duties with effect from the close of business on ${last}.`);
  }
  paragraphs.push(`${f.work && f.kind !== 'RELIEVING' ? `During this period, ${f.name} worked on ${f.work.replace(/[.\s]+$/, '')}. ` : ''}We wish ${f.name} success in future endeavours.`);
  return paragraphs.join('\n\n');
}

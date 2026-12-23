// Salary calculation for India. Pure functions in whole rupees: no database access, so the rules are easy to test.
// Every rate lives in PayrollRules, which tenants can change from a given month; the constants below are only defaults.

export type Gender = 'MALE' | 'FEMALE' | 'OTHER';

export interface PtSlab {
  /** Applies to monthly earnings up to this amount; null = no upper limit. */
  upTo: number | null;
  amount: number;
  /** Amount in February, when it differs (Maharashtra). */
  february?: number | null;
}
export interface PtState { male: PtSlab[]; female: PtSlab[] }

export interface PayrollRules {
  split: { basicPct: number; daPct: number; hraPct: number; conveyance: number };
  /** Days a month's salary is divided by when days are unpaid. */
  dayBasis: 'CALENDAR' | '30' | '26';
  /** PF and ESI wages are never below this share of gross (labour codes: allowances above half count as wages). */
  minWagePct: number;
  pf: { enabled: boolean; employeePct: number; employerPct: number; pensionPct: number; ceiling: number; restrictToCeiling: boolean; edliPct: number; adminPct: number };
  esi: { enabled: boolean; employeePct: number; employerPct: number; ceiling: number; exemptDailyWage: number };
  pt: { enabled: boolean; states: Record<string, PtState> };
  /** New tax regime, and the old one for employees who chose it. The rebate makes tax nil up to `rebateLimit` of taxable income. */
  tds: { enabled: boolean; standardDeduction: number; rebateLimit: number; cessPct: number; slabs: TaxSlab[]; old: OldRegime };
}
export interface TaxSlab { upTo: number | null; pct: number }
export interface OldRegime {
  standardDeduction: number; rebateLimit: number; slabs: TaxSlab[];
  /** Income without tax from the ages of 60 and 80. */
  exempt60: number; exempt80: number;
  /** Yearly limits: 80C (with the employee's own PF), 80D, NPS 80CCD(1B), home loan interest. */
  max80C: number; max80D: number; maxNps: number; maxHomeLoan: number;
}

export const DEFAULT_RULES: PayrollRules = {
  split: { basicPct: 50, daPct: 0, hraPct: 40, conveyance: 1600 },
  dayBasis: 'CALENDAR',
  minWagePct: 50,
  pf: { enabled: true, employeePct: 12, employerPct: 12, pensionPct: 8.33, ceiling: 25_000, restrictToCeiling: true, edliPct: 0.5, adminPct: 0.5 },
  esi: { enabled: true, employeePct: 0.75, employerPct: 3.25, ceiling: 21_000, exemptDailyWage: 176 },
  pt: {
    enabled: true,
    states: {
      // Maharashtra
      '27': {
        male: [{ upTo: 7_500, amount: 0 }, { upTo: 10_000, amount: 175 }, { upTo: null, amount: 200, february: 300 }],
        female: [{ upTo: 25_000, amount: 0 }, { upTo: null, amount: 200, february: 300 }],
      },
    },
  },
  tds: {
    enabled: true, standardDeduction: 75_000, rebateLimit: 1_200_000, cessPct: 4,
    slabs: [
      { upTo: 400_000, pct: 0 }, { upTo: 800_000, pct: 5 }, { upTo: 1_200_000, pct: 10 }, { upTo: 1_600_000, pct: 15 },
      { upTo: 2_000_000, pct: 20 }, { upTo: 2_400_000, pct: 25 }, { upTo: null, pct: 30 },
    ],
    old: {
      standardDeduction: 50_000, rebateLimit: 500_000, exempt60: 300_000, exempt80: 500_000,
      slabs: [{ upTo: 250_000, pct: 0 }, { upTo: 500_000, pct: 5 }, { upTo: 1_000_000, pct: 20 }, { upTo: null, pct: 30 }],
      max80C: 150_000, max80D: 100_000, maxNps: 50_000, maxHomeLoan: 200_000,
    },
  },
};

/** Built-in rules by the month they start. The PF wage ceiling went from 15,000 to 25,000 on 17 September 2026. */
export const BUILT_IN_RULES: { effectiveFrom: string; rules: PayrollRules }[] = [
  { effectiveFrom: '2026-04', rules: { ...DEFAULT_RULES, pf: { ...DEFAULT_RULES.pf, ceiling: 15_000 } } },
  { effectiveFrom: '2026-10', rules: DEFAULT_RULES },
];
/** Oldest month payroll can be run for: the start of the tax year the built-in rates cover. */
export const FIRST_MONTH = BUILT_IN_RULES[0].effectiveFrom;

/** The rule set in force for a month: the latest one starting on or before it. */
export function rulesFor(month: string, saved: { effectiveFrom: string; rules: PayrollRules }[]): PayrollRules {
  // A saved set replaces the built-in one from its month on, so built-in sets that start later do not override it.
  const pick = (list: { effectiveFrom: string; rules: PayrollRules }[]) =>
    list.filter((r) => r.effectiveFrom <= month).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0]?.rules;
  return pick(saved) ?? pick(BUILT_IN_RULES) ?? BUILT_IN_RULES[0].rules;
}

// ── Months ("YYYY-MM") ──

export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const daysInMonth = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
export const addMonths = (month: string, n: number) => {
  const [y, m] = month.split('-').map(Number);
  const i = y * 12 + (m - 1) + n;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
};
export const monthOf = (d: Date) => d.toISOString().slice(0, 7);
export const monthStart = (month: string) => new Date(`${month}-01T00:00:00.000Z`);
export const monthEnd = (month: string) => new Date(`${month}-${String(daysInMonth(month)).padStart(2, '0')}T00:00:00.000Z`);
export const monthLabel = (month: string) => monthStart(month).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
/** April of the tax year a month falls in. */
export const taxYearStart = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return `${m >= 4 ? y : y - 1}-04`;
};
/** First month of the ESI contribution period (April–September or October–March). */
export const esiPeriodStart = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return m >= 4 && m <= 9 ? `${y}-04` : `${m >= 10 ? y : y - 1}-10`;
};

// ── Arithmetic ──

/** Nearest rupee; the epsilon keeps values such as 1.005 × 100 from rounding down. */
const rupee = (v: number) => Math.round(v + 1e-7);
const pct = (v: number, p: number) => rupee((v * p) / 100);
/** ESI shares are rounded up to the next rupee. */
const pctUp = (v: number, p: number) => Math.ceil(Number(((v * p) / 100).toFixed(4)));

export interface Split { basic: number; da: number; hra: number; conveyance: number; special: number }

/** Divides a gross amount into components. Special allowance takes the remainder, so the parts always add up. */
export function splitGross(gross: number, s: PayrollRules['split']): Split {
  const basic = Math.min(gross, pct(gross, s.basicPct));
  let left = gross - basic;
  const take = (v: number) => { const x = Math.max(0, Math.min(left, v)); left -= x; return x; };
  const da = take(pct(gross, s.daPct));
  const hra = take(pct(basic, s.hraPct));
  const conveyance = take(rupee(s.conveyance));
  return { basic, da, hra, conveyance, special: left };
}

/** Wages on which PF and ESI are charged. */
export const statutoryWages = (gross: number, s: Split, minWagePct: number) => Math.max(s.basic + s.da, pct(gross, minWagePct));

const slabTax = (taxable: number, slabs: TaxSlab[], exempt = 0) => {
  let tax = 0;
  let from = 0;
  for (const s of slabs) {
    const to = s.upTo ?? Infinity;
    const start = Math.max(from, exempt);
    if (taxable > start && to > start) tax += ((Math.min(taxable, to) - start) * s.pct) / 100;
    from = to;
  }
  return tax;
};

/** Yearly income tax on salary under the new regime, before surcharge. */
export function annualTax(income: number, r: PayrollRules['tds']) {
  const taxable = Math.max(0, income - r.standardDeduction);
  let tax = slabTax(taxable, r.slabs);
  if (taxable <= r.rebateLimit) tax = 0;
  else tax = Math.min(tax, taxable - r.rebateLimit); // marginal relief
  return { taxable, tax: tax * (1 + r.cessPct / 100) };
}

/** What an employee declares for the old regime, in rupees for the whole tax year. */
export interface Declaration {
  regime: 'NEW' | 'OLD';
  rent: number;
  /** Rented home in a city with the 50% house rent limit; 40% elsewhere. */
  metro: boolean;
  section80C: number; section80D: number; nps: number; homeLoanInterest: number; other: number;
}
/** Parts of the year's salary the old regime needs. */
export interface YearParts { basicDa: number; hra: number; pf: number; pt: number }

/** Yearly income tax on salary under the old regime, before surcharge. `age` is at the end of the tax year. */
export function annualTaxOld(income: number, y: YearParts, d: Declaration, r: PayrollRules['tds'], age: number | null) {
  const o = r.old;
  const hra = Math.max(0, Math.min(y.hra, d.rent - y.basicDa * 0.1, y.basicDa * (d.metro ? 0.5 : 0.4)));
  const deductions = {
    standard: o.standardDeduction, professionalTax: y.pt, hra: rupee(hra),
    section80C: Math.min(o.max80C, d.section80C + y.pf), section80D: Math.min(o.max80D, d.section80D), nps: Math.min(o.maxNps, d.nps),
    homeLoanInterest: Math.min(o.maxHomeLoan, d.homeLoanInterest), other: d.other,
  };
  const taxable = Math.max(0, income - Object.values(deductions).reduce((a, b) => a + b, 0));
  const exempt = age !== null && age >= 80 ? o.exempt80 : age !== null && age >= 60 ? o.exempt60 : 0;
  const tax = taxable <= o.rebateLimit ? 0 : slabTax(taxable, o.slabs, exempt); // no marginal relief in the old regime
  return { taxable, tax: tax * (1 + r.cessPct / 100), deductions };
}

export const ageOn = (born: Date, on: Date) => on.getUTCFullYear() - born.getUTCFullYear() - (on.toISOString().slice(5, 10) < born.toISOString().slice(5, 10) ? 1 : 0);

export function professionalTax(earnings: number, month: string, state: PtState | undefined, gender: Gender | null) {
  if (!state) return 0;
  const slab = (gender === 'FEMALE' ? state.female : state.male).find((s) => s.upTo === null || earnings <= s.upTo);
  if (!slab) return 0;
  return rupee(month.endsWith('-02') && slab.february != null ? slab.february : slab.amount);
}

/** Tax-year position used to spread TDS over the months left. */
export interface TaxYear {
  /** Salary paid in earlier months whose payroll is locked here, and the TDS taken from it. */
  paidEarnings: number;
  paidTds: number;
  /** Months already worked this tax year without a locked payroll here, and their estimated salary. */
  untrackedMonths: number;
  untrackedEarnings: number;
  /** Months after this one until March (or the last working month), and their expected salary. */
  futureMonths: number;
  futureEarnings: number;
  trackedMonths: number;
  /** Old regime only: salary parts of all the other months of the tax year. */
  parts?: YearParts;
}

export interface PayslipInput {
  month: string;
  gross: number;
  rules: PayrollRules;
  split?: Partial<PayrollRules['split']>;
  /** Days of the month outside employment (before joining or after the last working day). */
  daysNotEmployed?: number;
  lopDays?: number;
  overtime?: number;
  bonus?: number;
  advance?: number;
  otherDeduction?: number;
  /** Entered by HR instead of the calculated amount. */
  tdsOverride?: number | null;
  pf: boolean;
  esi: boolean;
  pt: boolean;
  tds: boolean;
  /** Full-month gross at the start of the ESI contribution period, which fixes coverage for the whole period. */
  esiPeriodGross?: number;
  gender: Gender | null;
  stateCode: string | null;
  hasPan?: boolean;
  /** Not in the pension scheme (EPS), or 58 and over: the company share all goes to PF. */
  noPension?: boolean;
  taxYear?: TaxYear;
  /** Accepted declaration; none means the new regime. */
  declaration?: Declaration | null;
  /** Age at the end of the tax year. */
  age?: number | null;
}

export interface PayslipCalc {
  monthDays: number;
  paidDays: number;
  lopDays: number;
  monthlyGross: number;
  earnings: Split & { gross: number; overtime: number; bonus: number; total: number };
  wages: number;
  /** Wages PF, pension and EDLI were charged on; missing on slips calculated before these were kept. */
  pfWages?: { pf: number; pension: number; edli: number };
  deductions: { pf: number; esi: number; pt: number; tds: number; advance: number; other: number; total: number };
  employer: { pf: number; pension: number; provident: number; esi: number; edli: number; admin: number; total: number };
  net: number;
  /** Gross earnings plus everything the company pays on top. */
  cost: number;
  /** The year's tax the TDS came from; absent when the TDS was typed or is off. */
  tax?: { regime: 'NEW' | 'OLD'; income: number; deductions: number; taxable: number; yearTax: number };
  warnings: string[];
}

export function calculatePayslip(i: PayslipInput): PayslipCalc {
  const { rules } = i;
  const split = { ...rules.split, ...Object.fromEntries(Object.entries(i.split ?? {}).filter(([, v]) => v !== null && v !== undefined)) } as PayrollRules['split'];
  const warnings: string[] = [];

  // Days
  const calendar = daysInMonth(i.month);
  const basis = rules.dayBasis === 'CALENDAR' ? calendar : Number(rules.dayBasis);
  const outside = ((i.daysNotEmployed ?? 0) * basis) / calendar;
  const paidDays = Math.round(Math.max(0, Math.min(basis, basis - outside - (i.lopDays ?? 0))) * 100) / 100;

  // Earnings: the paid part of the gross is divided, then variable pay is added
  const gross = rupee((i.gross * paidDays) / basis);
  const parts = splitGross(gross, split);
  const overtime = rupee(i.overtime ?? 0);
  const bonus = rupee(i.bonus ?? 0);
  const total = gross + overtime + bonus;
  const wages = statutoryWages(gross, parts, rules.minWagePct);

  // PF
  let pf = 0, pfEmployer = 0, pension = 0, edli = 0, admin = 0;
  const pfWages = { pf: 0, pension: 0, edli: 0 };
  if (rules.pf.enabled && i.pf) {
    const capped = Math.min(wages, rules.pf.ceiling);
    const base = rules.pf.restrictToCeiling ? capped : wages;
    pf = pct(base, rules.pf.employeePct);
    pfEmployer = pct(base, rules.pf.employerPct);
    pension = i.noPension ? 0 : Math.min(pfEmployer, pct(capped, rules.pf.pensionPct));
    edli = pct(capped, rules.pf.edliPct);
    admin = pct(base, rules.pf.adminPct);
    Object.assign(pfWages, { pf: base, pension: i.noPension ? 0 : capped, edli: capped });
  }

  // ESI
  let esi = 0, esiEmployer = 0;
  if (rules.esi.enabled && i.esi) {
    const periodGross = i.esiPeriodGross ?? i.gross;
    const covered = statutoryWages(periodGross, splitGross(periodGross, split), rules.minWagePct) <= rules.esi.ceiling;
    if (covered && wages > 0) {
      esi = paidDays > 0 && wages / paidDays <= rules.esi.exemptDailyWage ? 0 : pctUp(wages, rules.esi.employeePct);
      esiEmployer = pctUp(wages, rules.esi.employerPct);
    }
  }

  // Professional tax
  let pt = 0;
  if (rules.pt.enabled && i.pt && total > 0) {
    const state = i.stateCode ? rules.pt.states[i.stateCode] : undefined;
    if (!i.stateCode) warnings.push('Work state is not set, so professional tax was not calculated.');
    else if (!state) warnings.push('No professional tax slabs are set for the work state. Add them in Payroll settings, or turn professional tax off for this employee.');
    else {
      if (!i.gender) warnings.push('Gender is not set. Professional tax used the higher (male) slab.');
      pt = professionalTax(total, i.month, state, i.gender);
    }
  }

  // TDS: tax on the year's expected salary, less what was already taken, spread over the months left
  let tds = 0;
  let taxInfo: PayslipCalc['tax'];
  if (i.tdsOverride !== null && i.tdsOverride !== undefined) tds = rupee(i.tdsOverride);
  else if (rules.tds.enabled && i.tds) {
    const y = i.taxYear ?? { paidEarnings: 0, paidTds: 0, trackedMonths: 0, untrackedMonths: 0, untrackedEarnings: 0, futureMonths: 11, futureEarnings: i.gross * 11 };
    const income = y.paidEarnings + y.untrackedEarnings + total + y.futureEarnings;
    const old = i.declaration?.regime === 'OLD' ? i.declaration : null;
    const rest = y.parts ?? { basicDa: 0, hra: 0, pf: 0, pt: 0 };
    const { taxable, tax } = old
      ? annualTaxOld(income, { basicDa: rest.basicDa + parts.basic + parts.da, hra: rest.hra + parts.hra, pf: rest.pf + pf, pt: rest.pt + pt }, old, rules.tds, i.age ?? null)
      : annualTax(income, rules.tds);
    taxInfo = { regime: old ? 'OLD' : 'NEW', income, deductions: Math.min(income, income - taxable), taxable, yearTax: rupee(tax) };
    const months = y.trackedMonths + y.untrackedMonths + 1 + y.futureMonths;
    // Months paid outside this system are taken to have had their even share deducted.
    const already = y.paidTds + (tax * y.untrackedMonths) / months;
    tds = Math.max(0, rupee((tax - already) / (1 + y.futureMonths)));
    if (tds > 0 && y.untrackedMonths > 0) warnings.push(`TDS assumes ${y.untrackedMonths} earlier month${y.untrackedMonths === 1 ? '' : 's'} of this tax year had the same salary and an even share of tax. Enter the TDS by hand if that is wrong.`);
    if (taxable > 5_000_000) warnings.push('Taxable income is above ₹50 lakh. Surcharge is not included; enter the TDS by hand.');
    if (tds > 0 && i.hasPan === false) warnings.push('PAN is missing. A higher TDS rate may apply.');
  }

  const advance = rupee(i.advance ?? 0);
  const other = rupee(i.otherDeduction ?? 0);
  const deducted = pf + esi + pt + tds + advance + other;
  const net = total - deducted;
  if (deducted * 2 > total && total > 0) warnings.push('Deductions are more than 50% of this month\'s earnings.');
  if (net < 0) warnings.push('Deductions are more than the earnings.');
  if (i.month === '2026-09' && pf > 0 && wages > 15_000) warnings.push('The PF ceiling changed on 17 September 2026. Check this month\'s PF with your accountant.');

  const employerTotal = pfEmployer + esiEmployer + edli + admin;
  return {
    monthDays: basis, paidDays, lopDays: i.lopDays ?? 0, monthlyGross: i.gross,
    earnings: { ...parts, gross, overtime, bonus, total },
    wages, pfWages,
    deductions: { pf, esi, pt, tds, advance, other, total: deducted },
    employer: { pf: pfEmployer, pension, provident: pfEmployer - pension, esi: esiEmployer, edli, admin, total: employerTotal },
    net,
    cost: total + employerTotal,
    ...(taxInfo ? { tax: taxInfo } : {}),
    warnings,
  };
}

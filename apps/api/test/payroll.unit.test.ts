import { describe, expect, it } from 'vitest';
import { addMonths, annualTax, calculatePayslip, DEFAULT_RULES, daysInMonth, esiPeriodStart, rulesFor, splitGross, taxYearStart, type PayslipInput } from '../src/lib/payroll.js';
import { zipFiles } from '../src/lib/zip.js';

const slip = (gross: number, extra: Partial<PayslipInput> = {}) =>
  calculatePayslip({ month: '2026-11', gross, rules: DEFAULT_RULES, pf: true, esi: true, pt: true, tds: true, gender: 'MALE', stateCode: '27', ...extra });

describe('salary formula', () => {
  // The worked table in the payroll requirement document (Maharashtra, male, full month, not February).
  it.each([
    [20_000, [10_000, 4_000, 1_600, 4_400], [1_200, 75, 200, 0], 18_525],
    [30_000, [15_000, 6_000, 1_600, 7_400], [1_800, 113, 200, 0], 27_887],
    [50_000, [25_000, 10_000, 1_600, 13_400], [3_000, 0, 200, 0], 46_800],
    [120_000, [60_000, 24_000, 1_600, 34_400], [3_000, 0, 200, 7_345], 109_455],
  ])('gross %i matches the requirement document', (gross, parts, cuts, net) => {
    const s = slip(gross);
    expect([s.earnings.basic, s.earnings.hra, s.earnings.conveyance, s.earnings.special]).toEqual(parts);
    expect([s.deductions.pf, s.deductions.esi, s.deductions.pt, s.deductions.tds]).toEqual(cuts);
    expect(s.net).toBe(net);
  });

  it('works out the company cost', () => {
    const s = slip(30_000);
    expect(s.employer).toMatchObject({ pf: 1_800, pension: 1_250, provident: 550, esi: 488, edli: 75, admin: 75 });
    expect(s.cost).toBe(32_438);
  });

  it('cuts unpaid days before dividing the gross', () => {
    const s = slip(30_000, { lopDays: 2 });
    expect(s.paidDays).toBe(28);
    expect(s.earnings.gross).toBe(28_000);
    expect(s.net).toBe(26_015);
  });

  it('pays only the days employed for joiners and leavers', () => {
    expect(slip(30_000, { daysNotEmployed: 15 }).earnings.gross).toBe(15_000);
    const thirty = slip(31_000, { month: '2026-12', rules: { ...DEFAULT_RULES, dayBasis: '30' }, lopDays: 3 });
    expect(thirty.earnings.gross).toBe(27_900);
  });

  it('always divides the gross exactly, for any amount and split', () => {
    for (let g = 1; g < 60_000; g += 137) {
      for (const s of [DEFAULT_RULES.split, { basicPct: 50, daPct: 10, hraPct: 50, conveyance: 1_600 }, { basicPct: 100, daPct: 20, hraPct: 50, conveyance: 5_000 }]) {
        const p = splitGross(g, s);
        expect(p.basic + p.da + p.hra + p.conveyance + p.special).toBe(g);
        expect(Math.min(p.basic, p.da, p.hra, p.conveyance, p.special)).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('counts allowances above half of gross as PF wages', () => {
    const s = slip(40_000, { split: { basicPct: 30 } });
    expect(s.earnings.basic).toBe(12_000);
    expect(s.wages).toBe(20_000);
    expect(s.deductions.pf).toBe(2_400);
  });

  it('applies the February amount and the women\'s exemption for professional tax', () => {
    expect(slip(30_000, { month: '2027-02' }).deductions.pt).toBe(300);
    expect(slip(25_000, { gender: 'FEMALE' }).deductions.pt).toBe(0);
    expect(slip(25_001, { gender: 'FEMALE' }).deductions.pt).toBe(200);
    expect(slip(7_500).deductions.pt).toBe(0);
    expect(slip(10_000).deductions.pt).toBe(175);
    const other = slip(30_000, { stateCode: '29' });
    expect(other.deductions.pt).toBe(0);
    expect(other.warnings.join()).toMatch(/professional tax slabs/);
  });

  it('keeps ESI coverage fixed for the contribution period', () => {
    // Raise from 40,000 to 50,000 mid-period: still covered until the period ends, and the reverse.
    expect(slip(50_000, { esiPeriodGross: 40_000 }).deductions.esi).toBe(188);
    expect(slip(40_000, { esiPeriodGross: 50_000 }).deductions.esi).toBe(0);
    expect([esiPeriodStart('2026-04'), esiPeriodStart('2026-09'), esiPeriodStart('2026-10'), esiPeriodStart('2027-03')]).toEqual(['2026-04', '2026-04', '2026-10', '2026-10']);
  });

  it('honours the switches', () => {
    const s = slip(30_000, { pf: false, esi: false, pt: false });
    expect(s.deductions.total).toBe(0);
    expect(s.cost).toBe(30_000);
    expect(slip(120_000, { tdsOverride: 0 }).deductions.tds).toBe(0);
    expect(slip(120_000, { rules: { ...DEFAULT_RULES, pf: { ...DEFAULT_RULES.pf, restrictToCeiling: false } } }).deductions.pf).toBe(7_200);
  });

  it('warns when deductions pass half of the earnings', () => {
    const s = slip(30_000, { advance: 20_000 });
    expect(s.warnings.join()).toMatch(/more than 50%/);
  });
});

describe('income tax', () => {
  it('is nil up to ₹12 lakh taxable, with marginal relief just above', () => {
    const r = DEFAULT_RULES.tds;
    expect(annualTax(1_275_000, r).tax).toBe(0);
    expect(annualTax(1_285_000, r).tax).toBeCloseTo(10_400); // 10,000 over the limit + 4% cess, not the 61,500 slab tax
    expect(annualTax(1_500_000, r).tax).toBeCloseTo(97_500);
  });

  it('recovers the year\'s tax exactly when the salary changes mid-year', () => {
    // Nine months at 1,00,000 (nil tax), then 2,00,000 for three months.
    let paidEarnings = 0, paidTds = 0;
    for (let m = 0; m < 12; m++) {
      const gross = m < 9 ? 100_000 : 200_000;
      const s = slip(gross, { month: addMonths('2026-04', m), taxYear: { paidEarnings, paidTds, trackedMonths: m, untrackedMonths: 0, untrackedEarnings: 0, futureMonths: 11 - m, futureEarnings: gross * (11 - m) } });
      paidEarnings += s.earnings.total; paidTds += s.deductions.tds;
    }
    expect(Math.abs(paidTds - annualTax(1_500_000, DEFAULT_RULES.tds).tax)).toBeLessThan(2);
  });
});

describe('rules and months', () => {
  it('picks the rule set in force for the month', () => {
    expect(rulesFor('2026-08', []).pf.ceiling).toBe(15_000);
    expect(rulesFor('2026-12', []).pf.ceiling).toBe(25_000);
    const mine = { ...DEFAULT_RULES, pf: { ...DEFAULT_RULES.pf, enabled: false } };
    expect(rulesFor('2026-12', [{ effectiveFrom: '2027-01', rules: mine }]).pf.enabled).toBe(true);
    expect(rulesFor('2027-01', [{ effectiveFrom: '2027-01', rules: mine }]).pf.enabled).toBe(false);
  });
  it('handles year ends and leap years', () => {
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2027-01', -1)).toBe('2026-12');
    expect(daysInMonth('2028-02')).toBe(29);
    expect([taxYearStart('2027-03'), taxYearStart('2027-04')]).toEqual(['2026-04', '2027-04']);
  });
});

describe('zip', () => {
  it('writes a readable archive', () => {
    const z = zipFiles([{ name: 'a.txt', data: Buffer.from('hello') }, { name: 'b.txt', data: Buffer.from('world') }]);
    expect(z.readUInt32LE(0)).toBe(0x04034b50);
    expect(z.readUInt32LE(z.length - 22)).toBe(0x06054b50);
    expect(z.readUInt16LE(z.length - 12)).toBe(2);
  });
});

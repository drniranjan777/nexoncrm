import type { AuthorizationBlock } from './authorization.js';
import { monthLabel, type PayslipCalc } from './payroll.js';
import { amountInWords, authHeight, drawAuthorization, F, formatAmount, newPdf } from './pdf.js';

export interface PayslipCompany { name: string; address: string; email: string | null; phone: string | null; brandColor: string; logoFileId: string | null }

/** Employee details as printed, copied onto the slip when it is calculated. */
export interface PayslipEmployee {
  code: string; name: string; guardianName: string | null; guardianRelation: string | null; position: string; department: string; joiningDate: string;
  pan: string | null; uan: string | null; pfNumber: string | null; esiNumber: string | null; bankName: string | null; bankAccount: string | null; otherDeductionLabel: string | null;
  /** State whose professional tax applied; missing on older slips. */
  stateCode?: string | null;
}

export interface PayslipDoc {
  month: string;
  issuedAt: Date;
  draft: boolean;
  paidAt: Date | null;
  company: PayslipCompany;
  logo: Buffer | null;
  employee: PayslipEmployee;
  calc: PayslipCalc;
  authorization: AuthorizationBlock | null;
}

const RELATION: Record<string, string> = { FATHER: "Father's Name", MOTHER: "Mother's Name", SPOUSE: 'Spouse Name' };
const date = (d: Date) => d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
const INK = '#0f172a', QUIET = '#475569', LINE = '#cbd5e1';

/** Company on the left, title and reference lines on the right. Returns where the content starts. */
export function drawLetterhead(pdf: PDFKit.PDFDocument, company: PayslipCompany, logo: Buffer | null, side: { title?: string; strong?: string; small: string[] }) {
  const left = 40, right = 555;
  const brand = company.brandColor || '#1e3a8a';
  pdf.rect(0, 0, 595, 6).fill(brand);
  let y = 26;
  if (logo) {
    try { pdf.image(logo, left, y, { fit: [150, 44] }); y += 50; } catch { /* unsupported image: text only */ }
  }
  pdf.font(F.bold).fontSize(13).fillColor(INK).text(company.name, left, y, { width: 300 });
  pdf.font(F.regular).fontSize(8.5).fillColor(QUIET).text([company.address, [company.phone, company.email].filter(Boolean).join('  |  ')].filter(Boolean).join('\n'), left, pdf.y + 2, { width: 300 });
  const companyBottom = pdf.y;
  const at = { width: right - 350, align: 'right' } as const;
  pdf.y = 26;
  if (side.title) pdf.font(F.bold).fontSize(18).fillColor(brand).text(side.title, 350, pdf.y + 2, at);
  if (side.strong) pdf.font(F.bold).fontSize(11).fillColor(INK).text(side.strong, 350, pdf.y + 2, at);
  for (const line of side.small) pdf.font(F.regular).fontSize(8.5).fillColor(QUIET).text(line, 350, pdf.y + 2, at);
  return Math.max(companyBottom, pdf.y) + 14;
}

/** One-page A4 salary slip with the fields of the central wage slip (Form V, Code on Wages rules 2026). */
export function renderPayslipPdf(doc: PayslipDoc): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = newPdf();
    const chunks: Buffer[] = [];
    pdf.on('data', (c: Buffer) => chunks.push(c));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);

    const { company, employee: e, calc: c } = doc;
    const left = 40, right = 555, width = right - left;
    const brand = company.brandColor || '#1e3a8a';
    const money = (v: number) => formatAmount(v);

    if (doc.draft) {
      pdf.save().rotate(-30, { origin: [300, 420] }).font(F.bold).fontSize(90).fillColor('#eef1f5').text('DRAFT', 60, 380, { width: 480, align: 'center' }).restore();
    }

    let y = drawLetterhead(pdf, company, doc.logo, { title: 'SALARY SLIP', strong: monthLabel(doc.month), small: [`Date of issue: ${date(doc.issuedAt)}`] });

    // Employee details in two label/value columns; empty optional numbers are left out
    const account = [e.bankName, e.bankAccount].filter(Boolean).join(' - ');
    const details = ([
      ['Employee No.', e.code], ['Employee Name', e.name],
      [RELATION[e.guardianRelation ?? ''] ?? "Father's / Mother's / Spouse Name", e.guardianName ?? '-'],
      ['Designation', e.position], ['Department', e.department], ['Date of Joining', date(new Date(`${e.joiningDate}T00:00:00Z`))],
      ['Bank Account', account || '-'], ['UAN', e.uan ?? '-'],
      ['PAN', e.pan], ['PF No.', e.pfNumber], ['ESI No.', e.esiNumber],
      ['Days in Month', String(c.monthDays)], ['Paid Days', String(c.paidDays)], ['Unpaid Leave (Days)', String(c.lopDays)],
    ] as [string, string | null][]).filter((r): r is [string, string] => r[1] !== null);
    const half = Math.ceil(details.length / 2);
    const colW = width / 2;
    const top = y;
    let bottom = y;
    [details.slice(0, half), details.slice(half)].forEach((rows, col) => {
      let ry = top + 9;
      const x = left + col * colW + 10;
      for (const [k, v] of rows) {
        pdf.font(F.regular).fontSize(8.5).fillColor(QUIET).text(k, x, ry, { width: 92 });
        const labelBottom = pdf.y;
        pdf.font(F.bold).fillColor(INK).text(v, x + 98, ry, { width: colW - 118 });
        ry = Math.max(labelBottom, pdf.y) + 4;
      }
      bottom = Math.max(bottom, ry);
    });
    pdf.roundedRect(left, top, width, bottom - top + 4, 4).strokeColor(LINE).lineWidth(0.8).stroke();
    y = bottom + 18;

    // Earnings and deductions side by side
    const optional = (rows: [string, number, boolean?][]) => rows.filter(([, v, always]) => always || v !== 0).map(([k, v]) => [k, v] as [string, number]);
    const earnings = optional([
      ['Basic', c.earnings.basic, true], ['Dearness Allowance (DA)', c.earnings.da], ['House Rent Allowance (HRA)', c.earnings.hra], ['Conveyance Allowance', c.earnings.conveyance],
      ['Special Allowance', c.earnings.special], ['Overtime', c.earnings.overtime], ['Bonus', c.earnings.bonus],
    ]);
    const deductions = optional([
      ['Provident Fund (PF)', c.deductions.pf, true], ['ESI', c.deductions.esi, true], ['Professional Tax', c.deductions.pt], ['Income Tax (TDS)', c.deductions.tds],
      ['Salary Advance', c.deductions.advance], [e.otherDeductionLabel || 'Other Deductions', c.deductions.other],
    ]);
    const rowH = 18;
    const lines = Math.max(earnings.length, deductions.length);
    const table = (x: number, title: string, rows: [string, number][], totalLabel: string, total: number) => {
      pdf.rect(x, y, colW, 20).fill('#e8f0fa');
      pdf.font(F.bold).fontSize(9).fillColor(INK).text(title, x + 10, y + 5, { width: 130 }).text('Amount (₹)', x + colW - 110, y + 5, { width: 100, align: 'right' });
      rows.forEach(([k, v], i) => {
        const ry = y + 20 + i * rowH + 5;
        pdf.font(F.regular).fontSize(9).fillColor(INK).text(k, x + 10, ry, { width: colW - 100, lineBreak: false, ellipsis: true, height: rowH });
        pdf.text(money(v), x + colW - 90, ry, { width: 80, align: 'right' });
      });
      const ty = y + 24 + lines * rowH;
      pdf.moveTo(x, ty).lineTo(x + colW, ty).strokeColor(LINE).lineWidth(0.8).stroke();
      pdf.font(F.bold).fontSize(9).fillColor(INK).text(totalLabel, x + 10, ty + 5, { width: 130 }).text(money(total), x + colW - 90, ty + 5, { width: 80, align: 'right' });
    };
    table(left, 'Earnings', earnings, 'Gross Earnings', c.earnings.total);
    table(left + colW, 'Deductions', deductions, 'Total Deductions', c.deductions.total);
    const tableH = 24 + lines * rowH + 22;
    pdf.rect(left, y, width, tableH).strokeColor(LINE).lineWidth(0.8).stroke();
    pdf.moveTo(left + colW, y).lineTo(left + colW, y + tableH).stroke();
    y += tableH + 14;

    // Net salary
    pdf.roundedRect(left, y, width, 46, 4).fill('#f1f5f9');
    pdf.font(F.bold).fontSize(11).fillColor(INK).text('Net Salary', left + 12, y + 8, { width: 200 });
    pdf.fontSize(14).fillColor(brand).text(`₹${money(c.net)}`, right - 212, y + 6, { width: 200, align: 'right' });
    pdf.font(F.regular).fontSize(8.5).fillColor(QUIET).text(amountInWords(c.net), left + 12, y + 28, { width: width - 24 });
    y += 60;

    pdf.font(F.regular).fontSize(8).fillColor(QUIET).text(
      `Monthly gross salary ₹${money(c.monthlyGross)}. Company contribution this month: PF ₹${money(c.employer.pf)}, ESI ₹${money(c.employer.esi)} (not deducted from salary).${doc.paidAt ? ` Paid on ${date(doc.paidAt)}.` : ''}`,
      left, y, { width },
    );
    y = pdf.y + 18;

    // HR signature and seal, bottom right
    if (doc.authorization) drawAuthorization(pdf, doc.authorization, Math.min(Math.max(y, 520), 770 - authHeight(doc.authorization)), right);

    pdf.font(F.regular).fontSize(7.5).fillColor('#64748b').text(doc.draft ? 'Draft for checking. Not a salary slip until the payroll is approved.' : 'This is a computer-generated salary slip.', left, 790, { width, align: 'center', lineBreak: false });
    pdf.end();
  });
}

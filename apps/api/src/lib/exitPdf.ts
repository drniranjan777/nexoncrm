import type { AuthorizationBlock } from './authorization.js';
import { drawLetterhead, type PayslipCompany, type PayslipEmployee } from './payslipPdf.js';
import { amountInWords, authHeight, drawAuthorization, F, formatAmount, newPdf } from './pdf.js';
import { LETTER_TITLES, letterDate, type LetterKind, type SettlementCalc } from './settlement.js';

const INK = '#0f172a', QUIET = '#475569', LINE = '#cbd5e1';
const LEFT = 40, RIGHT = 555, WIDTH = RIGHT - LEFT;

function build(draw: (pdf: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = newPdf();
    const chunks: Buffer[] = [];
    pdf.on('data', (c: Buffer) => chunks.push(c));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
    draw(pdf);
    pdf.end();
  });
}
function watermark(pdf: PDFKit.PDFDocument, text: string) {
  pdf.save().rotate(-30, { origin: [300, 420] }).font(F.bold).fontSize(text.length > 6 ? 70 : 90).fillColor('#eef1f5').text(text, 30, 380, { width: 540, align: 'center', lineBreak: false }).restore();
}

export interface LetterDoc {
  kind: LetterKind;
  number: string | null;
  issueDate: Date;
  recipient: { name: string; code: string };
  body: string;
  company: PayslipCompany;
  logo: Buffer | null;
  authorization: AuthorizationBlock | null;
  mark: 'DRAFT' | 'CANCELLED' | null;
}

/** Relieving letter, experience certificate, or both in one, on the company's letterhead. */
export const renderLetterPdf = (doc: LetterDoc) => build((pdf) => {
  if (doc.mark) watermark(pdf, doc.mark);
  let y = drawLetterhead(pdf, doc.company, doc.logo, { small: [`Ref: ${doc.number ?? '(given when issued)'}`, `Date: ${letterDate(doc.issueDate)}`] });
  pdf.moveTo(LEFT, y).lineTo(RIGHT, y).strokeColor(LINE).lineWidth(0.8).stroke();
  y += 28;
  pdf.font(F.bold).fontSize(14).fillColor(INK).text(LETTER_TITLES[doc.kind], LEFT, y, { width: WIDTH, align: 'center' });
  y = pdf.y + 22;
  if (doc.kind === 'RELIEVING') pdf.font(F.regular).fontSize(10.5).fillColor(INK).text(`To,\n${doc.recipient.name}\nEmployee No. ${doc.recipient.code}`, LEFT, y, { width: WIDTH, lineGap: 3 });
  else pdf.font(F.bold).fontSize(10.5).fillColor(INK).text('TO WHOMSOEVER IT MAY CONCERN', LEFT, y, { width: WIDTH, align: 'center' });
  pdf.y += 18;
  for (const p of doc.body.split(/\r?\n\s*\r?\n/).map((x) => x.trim()).filter(Boolean)) {
    pdf.font(F.regular).fontSize(10.5).fillColor(INK).text(p, LEFT, pdf.y, { width: WIDTH, lineGap: 4.5 });
    pdf.y += 11;
  }
  const auth = doc.authorization ?? { company: doc.company.name, signatoryName: null, designation: null, seal: null, signature: null };
  drawAuthorization(pdf, auth, pdf.y + 26, RIGHT);
});

export interface SettlementDoc {
  draft: boolean;
  issuedAt: Date;
  lastWorkingDay: Date;
  paidAt: Date | null;
  employee: PayslipEmployee;
  calc: SettlementCalc;
  /** Label of the month whose salary is included. */
  month: string | null;
  company: PayslipCompany;
  logo: Buffer | null;
  authorization: AuthorizationBlock | null;
}

/** One-page statement of the final settlement. */
export const renderSettlementPdf = (doc: SettlementDoc) => build((pdf) => {
  const { employee: e, calc: c } = doc;
  const brand = doc.company.brandColor || '#1e3a8a';
  if (doc.draft) watermark(pdf, 'DRAFT');
  let y = drawLetterhead(pdf, doc.company, doc.logo, { title: 'FINAL SETTLEMENT', small: [`Date: ${letterDate(doc.issuedAt)}`] });

  const details: [string, string][] = [
    ['Employee No.', e.code], ['Employee Name', e.name], ['Designation', e.position], ['Department', e.department],
    ['Date of Joining', letterDate(new Date(`${e.joiningDate}T00:00:00Z`))], ['Last Working Day', letterDate(doc.lastWorkingDay)],
    ['Bank Account', [e.bankName, e.bankAccount].filter(Boolean).join(' - ') || '-'], ['PAN', e.pan ?? '-'],
  ];
  if (c.salary) details.push(['Paid Days', `${c.salary.paidDays} of ${c.salary.monthDays} (${doc.month})`], ['UAN', e.uan ?? '-']);
  const colW = WIDTH / 2, half = Math.ceil(details.length / 2), top = y;
  let bottom = y;
  [details.slice(0, half), details.slice(half)].forEach((rows, col) => {
    let ry = top + 9;
    const x = LEFT + col * colW + 10;
    for (const [k, v] of rows) {
      pdf.font(F.regular).fontSize(8.5).fillColor(QUIET).text(k, x, ry, { width: 92 });
      const labelBottom = pdf.y;
      pdf.font(F.bold).fillColor(INK).text(v, x + 98, ry, { width: colW - 118 });
      ry = Math.max(labelBottom, pdf.y) + 4;
    }
    bottom = Math.max(bottom, ry);
  });
  pdf.roundedRect(LEFT, top, WIDTH, bottom - top + 4, 4).strokeColor(LINE).lineWidth(0.8).stroke();
  y = bottom + 18;

  const rowH = 18, lines = Math.max(c.earnings.length, c.deductions.length, 1);
  const table = (x: number, title: string, rows: [string, number][], totalLabel: string, total: number) => {
    pdf.rect(x, y, colW, 20).fill('#e8f0fa');
    pdf.font(F.bold).fontSize(9).fillColor(INK).text(title, x + 10, y + 5, { width: 130 }).text('Amount (₹)', x + colW - 110, y + 5, { width: 100, align: 'right' });
    rows.forEach(([k, v], i) => {
      const ry = y + 25 + i * rowH;
      pdf.font(F.regular).fontSize(9).fillColor(INK).text(k, x + 10, ry, { width: colW - 100, lineBreak: false, ellipsis: true, height: rowH });
      pdf.text(formatAmount(v), x + colW - 90, ry, { width: 80, align: 'right' });
    });
    const ty = y + 24 + lines * rowH;
    pdf.moveTo(x, ty).lineTo(x + colW, ty).strokeColor(LINE).lineWidth(0.8).stroke();
    pdf.font(F.bold).fontSize(9).fillColor(INK).text(totalLabel, x + 10, ty + 5, { width: 130 }).text(formatAmount(total), x + colW - 90, ty + 5, { width: 80, align: 'right' });
  };
  table(LEFT, 'Payable to employee', c.earnings, 'Total', c.totalEarnings);
  table(LEFT + colW, 'Deductions', c.deductions, 'Total', c.totalDeductions);
  const tableH = 46 + lines * rowH;
  pdf.rect(LEFT, y, WIDTH, tableH).strokeColor(LINE).lineWidth(0.8).stroke();
  pdf.moveTo(LEFT + colW, y).lineTo(LEFT + colW, y + tableH).stroke();
  y += tableH + 14;

  pdf.roundedRect(LEFT, y, WIDTH, 46, 4).fill('#f1f5f9');
  pdf.font(F.bold).fontSize(11).fillColor(INK).text(c.net < 0 ? 'Payable by employee' : 'Net amount payable', LEFT + 12, y + 8, { width: 240 });
  pdf.fontSize(14).fillColor(brand).text(`₹${formatAmount(Math.abs(c.net))}`, RIGHT - 212, y + 6, { width: 200, align: 'right' });
  pdf.font(F.regular).fontSize(8.5).fillColor(QUIET).text(amountInWords(Math.abs(c.net)), LEFT + 12, y + 28, { width: WIDTH - 24 });
  y += 60;
  const notes = [
    c.salary ? null : 'Salary for the last month is paid through the monthly payroll and is not part of this statement.',
    doc.paidAt ? `${c.net < 0 ? 'Received' : 'Paid'} on ${letterDate(doc.paidAt)}.` : null,
  ].filter(Boolean).join(' ');
  if (notes) { pdf.font(F.regular).fontSize(8).fillColor(QUIET).text(notes, LEFT, y, { width: WIDTH }); y = pdf.y; }

  if (doc.authorization) drawAuthorization(pdf, doc.authorization, Math.min(Math.max(y + 18, 520), 770 - authHeight(doc.authorization)), RIGHT);
  pdf.font(F.regular).fontSize(7.5).fillColor('#64748b').text(doc.draft ? 'Draft for checking. Not final until it is approved.' : 'This is a computer-generated statement.', LEFT, 790, { width: WIDTH, align: 'center', lineBreak: false });
});

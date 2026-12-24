import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import PDFDocument from 'pdfkit';
import { Order } from 'src/schema/order_Management/order.schema';
import { EmailService } from 'src/common/services/email.service';
import { UPSKILLAB_WORDMARK_PNG, UPSKILLAB_WORDMARK_SIZE } from 'src/common/assets/upskillab-wordmark';

const BRAND = '#f97316';
const INK = '#0f172a';
const MUTED = '#64748b';
const LINE = '#e2e8f0';
const SOFT = '#f8fafc';

const money = (n: any) => {
  const v = Number(n) || 0;
  // Standard PDF fonts have no ₹ glyph, so use "Rs."
  return `Rs. ${v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const date = (d: any) => {
  if (!d) return '-';
  const dt = new Date(d);
  return Number.isNaN(dt.getTime()) ? '-' : dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
};
const esc = (v: any) => String(v ?? '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!);

export function invoiceNumberFor(order: any): string {
  const d = new Date(order.approvedAt || order.orderDate || order.createdAt || Date.now());
  const ym = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;
  return `UPS-${ym}-${String(order._id).slice(-6).toUpperCase()}`;
}

/* ------------------------------------------------------------------ */
/* Fee receipt / tax invoice (MOM 2026-12-19 format)                    */
/* ------------------------------------------------------------------ */

/** Company block printed on every receipt (env overrides for later changes). */
export const RECEIPT_COMPANY = {
  legalName: process.env.RECEIPT_COMPANY_NAME || 'Trivision Partners Private Limited',
  address: process.env.RECEIPT_COMPANY_ADDRESS || 'H - 141, Sector 63, Noida, Gautam Budh Nagar, Uttar Pradesh - 201301',
  phone: process.env.RECEIPT_COMPANY_PHONE || '9319427070',
  email: process.env.RECEIPT_COMPANY_EMAIL || 'info@upskillab.com',
  website: process.env.RECEIPT_COMPANY_WEBSITE || 'upskillab.com',
  gstin: process.env.RECEIPT_COMPANY_GSTIN || '09AALCT2603A1ZP',
};

const plain = (n: any) => {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return v.toLocaleString('en-IN', { maximumFractionDigits: 2 });
};

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const twoDigits = (n: number) => (n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`);
const threeDigits = (n: number) => {
  const h = Math.floor(n / 100);
  const r = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', r ? twoDigits(r) : ''].filter(Boolean).join(' ');
};

/** Indian system words: 38000 -> "Thirty Eight Thousand Rupees". */
export function amountInWords(value: any): string {
  const total = Math.round((Number(value) || 0) * 100) / 100;
  let n = Math.floor(total);
  const paise = Math.round((total - n) * 100);
  if (n === 0 && paise === 0) return 'Zero Rupees';
  const parts: string[] = [];
  const crore = Math.floor(n / 10000000);
  n %= 10000000;
  const lakh = Math.floor(n / 100000);
  n %= 100000;
  const thousand = Math.floor(n / 1000);
  n %= 1000;
  if (crore) parts.push(`${crore > 99 ? amountInWords(crore).replace(/ Rupees$/, '') : twoDigits(crore)} Crore`);
  if (lakh) parts.push(`${twoDigits(lakh)} Lakh`);
  if (thousand) parts.push(`${twoDigits(thousand)} Thousand`);
  if (n) parts.push(threeDigits(n));
  let words = parts.join(' ').trim();
  words = words ? `${words} Rupees` : '';
  if (paise) words = `${words}${words ? ' and ' : ''}${twoDigits(paise)} Paise`;
  return words;
}

export type ReceiptPayment = { date: any; reference: string; mode: string; amount: number };

/** Every payment received on the order (loans with the loan amount, as on the order). */
export function receiptPayments(order: any): ReceiptPayment[] {
  const rows: ReceiptPayment[] = [];
  // Every row gets its own payment date (never "-"): the payment's date, else the
  // entry's, else the order date.
  const fallback = order.orderDate || order.createdAt;
  for (const l of (order.lumpsumPayments || []) as any[]) {
    if (l?.status === 'Failed' || l?.status === 'Refunded') continue;
    const receipts = Array.isArray(l.receipts) ? l.receipts.filter((r: any) => Number(r?.amount) > 0) : [];
    // The registration (first money on the registration entry) keeps its own
    // date / mode / reference; paymentDate / paymentMode hold the latest payment.
    const isReg = Number(l.registrationAmount) > 0 && !!(l.registrationPaymentDate || l.registrationPaymentMode);
    let counted = 0;
    receipts.forEach((r: any, i: number) => {
      counted += Number(r.amount) || 0;
      const first = i === 0 && isReg;
      rows.push({
        date: r.receivedAt || (first ? l.registrationPaymentDate : null) || l.paymentDate || l.createdAt || fallback,
        reference: r.referenceId || (first ? l.registrationTransactionId : '') || l.transactionId || '',
        mode: (first ? l.registrationPaymentMode : '') || l.paymentMode || 'Lumpsum',
        amount: Number(r.amount) || 0,
      });
    });
    const rest = (Number(l.amountReceived) || 0) - counted;
    if (rest > 0.009) {
      const first = !receipts.length && isReg;
      rows.push({
        date: (first ? l.registrationPaymentDate : null) || l.paymentDate || l.createdAt || fallback,
        reference: (first ? l.registrationTransactionId : '') || l.transactionId || '',
        mode: (first ? l.registrationPaymentMode : '') || l.paymentMode || 'Lumpsum',
        amount: rest,
      });
    }
  }
  for (const l of (order.loans || []) as any[]) {
    if (l?.disbursementStatus === 'Cancelled' || !(Number(l.loanAmount) > 0)) continue;
    rows.push({
      date: l.disbursementDate || l.loanDate || fallback,
      reference: l.partnerLoanReference || '',
      mode: `${l.loanPartner?.name || 'Partner'} Loan`,
      amount: Number(l.loanAmount) || 0,
    });
  }
  for (const s of (order.subscriptions || []) as any[]) {
    for (const p of (s.paymentHistory || []) as any[]) {
      if (p?.status !== 'SUCCESS') continue;
      rows.push({ date: p.paidAt || p.scheduledDate || fallback, reference: p.gatewayPaymentId || '', mode: `Autopay${p.installmentNo ? ` #${p.installmentNo}` : ''}`, amount: Number(p.amount) || 0 });
    }
  }
  for (const c of (order.credits || []) as any[]) {
    if (c?.status !== 'Paid') continue;
    rows.push({ date: c.paymentDate || c.updatedAt || fallback, reference: c.paymentReferenceId || '', mode: c.paymentMode || 'Credit', amount: Number(c.amount) || 0 });
  }
  // Older orders without the v2 structure.
  if (!rows.length && order.lumpsumDetails?.totalReceived) {
    rows.push({ date: order.lumpsumDetails.registrationDate || order.orderDate, reference: '', mode: 'Lumpsum', amount: Number(order.lumpsumDetails.totalReceived) || 0 });
  }
  if (!rows.length && order.loanDetails?.loanAmount) {
    rows.push({ date: order.loanDetails.loanDate || fallback, reference: '', mode: 'Loan', amount: Number(order.loanDetails.loanAmount) || 0 });
  }
  return rows.sort((a, b) => new Date(a.date || 0).getTime() - new Date(b.date || 0).getTime());
}

/** Totals used by the receipt and the email. */
function breakdown(order: any) {
  const payments = receiptPayments(order);
  const received = Math.round(payments.reduce((s, p) => s + p.amount, 0) * 100) / 100;
  const finalFee = Number(order.finalFee) || 0;
  const discount = Number(order.discount) || 0;
  const gstOn = !!order.GSTEnabled;
  const totalFee = Math.round((finalFee + discount) * 100) / 100;
  const due = Math.max(0, Math.round((finalFee - received) * 100) / 100);
  // GST is included in what was paid: rate saved on the order (else derived from the amount, else 18%).
  const gstAmount = Number(order.GSTAmount) || 0;
  const preFee = finalFee - gstAmount;
  const savedRate = Number(order.GSTPercentage);
  const rate =
    gstOn && Number.isFinite(savedRate) && savedRate > 0
      ? savedRate
      : gstOn && gstAmount > 0 && preFee > 0
        ? Math.round((gstAmount / preFee) * 100)
        : 18;
  const preGst = gstOn ? Math.round(received / (1 + rate / 100)) : received;
  const tax = gstOn ? Math.round((received - preGst) * 100) / 100 : 0;
  return { payments, finalFee, totalFee, discount, received, due, gstOn, rate, preGst, tax };
}

/** Renders the fee receipt (no GST) / tax invoice (GST) PDF in the spreadsheet layout. */
export function renderInvoicePdf(order: any): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const b = breakdown(order);
    const title = b.gstOn ? 'Tax Invoice' : 'Receipt';
    const receiptNo = order.receiptNo ? String(order.receiptNo) : order.invoiceNumber || invoiceNumberFor(order);
    const doc = new PDFDocument({ size: 'A4', margin: 36, info: { Title: `${title} ${receiptNo}`, Author: RECEIPT_COMPANY.legalName } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const L = 40;
    const W = 515;
    const R = L + W;
    const ROW = 20;
    doc.lineWidth(0.8).strokeColor('#000000');

    /** Bordered cell with vertically centred text. */
    const cell = (x: number, y: number, w: number, h: number, text: string, o: { align?: 'left' | 'center' | 'right'; bold?: boolean; size?: number; border?: boolean; color?: string } = {}) => {
      if (o.border !== false) doc.rect(x, y, w, h).stroke();
      const size = o.size || 9;
      doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(o.color || '#000000');
      const pad = 4;
      doc.text(String(text ?? ''), x + pad, y + (h - size) / 2 + 1, { width: w - pad * 2, align: o.align || 'left', lineBreak: false, ellipsis: true, height: size + 2 });
    };

    let y = 40;
    // Title
    cell(L, y, W, 22, title, { align: 'center', bold: true, size: 12 });
    y += 22;

    // Company block
    const blockH = 112;
    doc.rect(L, y, W, blockH).stroke();
    try {
      const lw = 150;
      const lh = (lw * UPSKILLAB_WORDMARK_SIZE.height) / UPSKILLAB_WORDMARK_SIZE.width;
      doc.image(UPSKILLAB_WORDMARK_PNG, L + (W - lw) / 2, y + 8, { width: lw, height: lh });
    } catch {
      doc.font('Helvetica-Bold').fontSize(20).fillColor('#000').text('Upskillab', L, y + 14, { width: W, align: 'center' });
    }
    const lines: [string, boolean?][] = [
      [RECEIPT_COMPANY.legalName],
      [`Address :  ${RECEIPT_COMPANY.address}`],
      [`Contact No. - ${RECEIPT_COMPANY.phone}  Email: ${RECEIPT_COMPANY.email}`],
    ];
    let ly = y + 52;
    for (const [t] of lines) {
      doc.font('Helvetica').fontSize(9).fillColor('#000').text(t, L, ly, { width: W, align: 'center', lineBreak: false });
      ly += 13;
    }
    doc.font('Helvetica').fontSize(9).fillColor('#000');
    const webLabel = 'Website : ';
    const webW = doc.widthOfString(webLabel) + doc.widthOfString(RECEIPT_COMPANY.website);
    const wx = L + (W - webW) / 2;
    doc.text(webLabel, wx, ly, { lineBreak: false });
    doc.fillColor('#1155cc').text(RECEIPT_COMPANY.website, wx + doc.widthOfString(webLabel), ly, {
      width: doc.widthOfString(RECEIPT_COMPANY.website) + 2,
      lineBreak: false,
      underline: true,
      link: `https://${RECEIPT_COMPANY.website.replace(/^https?:\/\//, '')}`,
    });
    y += blockH;
    cell(L, y, W, ROW, `GST: ${RECEIPT_COMPANY.gstin}`, { align: 'center' });
    y += ROW;

    // Receipt | no | Batch | batch | Date | date
    const c6 = [70, 90, 60, 90, 70, 135];
    const vals = ['Receipt', receiptNo, 'Batch', order.lms?.batchCode || order.batch || '-', 'Date', date(order.approvedAt || new Date())];
    let x = L;
    vals.forEach((v, i) => {
      cell(x, y, c6[i], ROW, v, { align: i === 5 ? 'right' : 'left', bold: i % 2 === 0 });
      x += c6[i];
    });
    y += ROW;

    // Student (left) | fee (right)
    const leftW = 330;
    const rightW = W - leftW;
    const studentRows: [string, string][] = [
      ['Student Name:', order.studentName],
      ['Contact Number:', order.mobile],
      ['Email:', order.email],
      ['Course:', order.courseName],
    ];
    doc.rect(L, y, leftW, ROW * 4).stroke();
    doc.rect(L + leftW, y, rightW, ROW * 4).stroke();
    studentRows.forEach(([k, v], i) => {
      cell(L, y + i * ROW, 95, ROW, k, { border: false, size: 8.5 });
      cell(L + 95, y + i * ROW, leftW - 95, ROW, v || '-', { border: false, size: 8.5 });
    });
    const feeRows: [string, string][] = [
      ['Total Fee', plain(b.totalFee)],
      ['Discount', plain(b.discount)],
      ['Fee Due', plain(b.due)],
    ];
    feeRows.forEach(([k, v], i) => {
      cell(L + leftW, y + i * ROW, rightW - 70, ROW, k, { border: false, align: 'right', size: 8.5 });
      cell(R - 70, y + i * ROW, 70, ROW, v, { border: false, align: 'right', size: 8.5, bold: k === 'Total Fee' });
    });
    y += ROW * 4;

    // Payment details
    cell(L, y, W, ROW, 'Payment Details', { align: 'center', size: 9 });
    y += ROW;
    const cols = [95, 210, 120, 90];
    const head = ['Date', 'Transaction ID', 'Mode of Payment', 'Amount'];
    x = L;
    head.forEach((h, i) => {
      cell(x, y, cols[i], ROW, h, { align: 'center', bold: true });
      x += cols[i];
    });
    y += ROW;
    const ensure = (h: number) => {
      if (y + h > 780) {
        doc.addPage();
        y = 40;
      }
    };
    for (const p of b.payments) {
      ensure(ROW);
      const row = [date(p.date), p.reference || '', p.mode, plain(p.amount)];
      x = L;
      row.forEach((v, i) => {
        cell(x, y, cols[i], ROW, v, { align: i === 0 || i === 2 ? 'center' : i === 3 ? 'right' : 'left' });
        x += cols[i];
      });
      y += ROW;
    }
    if (!b.payments.length) {
      cell(L, y, W, ROW, 'No payment received yet', { align: 'center', color: '#555555' });
      y += ROW;
    }
    // total of the payments
    ensure(ROW);
    cell(L, y, cols[0], ROW, '');
    cell(L + cols[0], y, cols[1] + cols[2], ROW, 'Total', { align: 'right', bold: true });
    cell(R - cols[3], y, cols[3], ROW, plain(b.received), { align: 'right', bold: true });
    y += ROW;

    // Tax block (GST) / total paid
    const summary: [string, string][] = b.gstOn
      ? [
          ['Pre GST Amount', plain(b.preGst)],
          ['GST', `${b.rate}%`],
          ['Tax Amount', plain(b.tax)],
          ['Total Paid', plain(b.received)],
        ]
      : [['Total Paid', plain(b.received)]];
    ensure(ROW * summary.length);
    const sumH = ROW * summary.length;
    doc.rect(L, y, cols[0] + cols[1], sumH).stroke();
    summary.forEach(([k, v], i) => {
      cell(L + cols[0] + cols[1], y + i * ROW, cols[2], ROW, k, { align: 'center', bold: k === 'Total Paid' });
      cell(R - cols[3], y + i * ROW, cols[3], ROW, v, { align: 'right', bold: k === 'Total Paid' });
    });
    y += sumH;

    // Paid amount in words
    ensure(ROW * 2);
    cell(L, y, 160, ROW, 'Paid Amount in Words', { size: 9 });
    cell(L + 160, y, W - 160, ROW, amountInWords(b.received), { size: 8.5 });
    y += ROW;
    cell(L, y, W, ROW + 2, 'This is a system-generated receipt and does not require a signature.', { align: 'center', size: 9.5 });
    y += ROW + 2;

    // Order remarks are internal notes: not printed on the receipt.
    doc.end();
  });
}

@Injectable()
export class OrderInvoiceService {
  private readonly logger = new Logger(OrderInvoiceService.name);

  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<Order>,
    private readonly email: EmailService,
  ) {}

  private load(orderId: string) {
    return this.orderModel
      .findById(orderId)
      .populate('counsellorId', 'name email')
      .populate('loans.loanPartner', 'name')
      .lean();
  }

  /** Sequential receipt number, given once per order. */
  async ensureReceiptNo(orderId: string): Promise<number | undefined> {
    const current: any = await this.orderModel.findById(orderId).select('receiptNo').lean();
    if (!current) return undefined;
    if (current.receiptNo) return current.receiptNo;
    const res: any = await this.orderModel.db
      .collection('ordercounters')
      .findOneAndUpdate({ _id: 'receipt' as any }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
    const seq = (res?.value ?? res)?.seq || 1;
    const updated: any = await this.orderModel
      .findOneAndUpdate({ _id: orderId, receiptNo: { $exists: false } }, { $set: { receiptNo: seq } }, { new: true })
      .select('receiptNo')
      .lean();
    if (updated?.receiptNo) return updated.receiptNo;
    const again: any = await this.orderModel.findById(orderId).select('receiptNo').lean();
    return again?.receiptNo;
  }

  async pdf(orderId: string) {
    const exists = await this.orderModel.exists({ _id: orderId });
    if (!exists) return null;
    await this.ensureReceiptNo(orderId).catch(() => undefined);
    const order: any = await this.load(orderId);
    if (!order) return null;
    return { order, buffer: await renderInvoicePdf(order) };
  }

  /**
   * After admin approval: email the invoice to the student and the counsellor.
   * Runs once per order (invoiceSentAt); never throws.
   */
  async sendApprovalInvoice(orderId: string) {
    try {
      if (!Types.ObjectId.isValid(orderId)) return;
      // claim first so two concurrent approvals don't both send
      const invoiceNumber = invoiceNumberFor({ _id: orderId, approvedAt: new Date() });
      const claimed = await this.orderModel.findOneAndUpdate(
        // invoiceSentAt null = never sent, or cleared when a registration became the admission
        { _id: orderId, Approved: true, invoiceSentAt: null },
        { $set: { invoiceSentAt: new Date(), invoiceNumber } },
        { new: true },
      );
      if (!claimed) return;

      await this.ensureReceiptNo(orderId).catch(() => undefined);
      const order: any = await this.load(orderId);
      const buffer = await renderInvoicePdf(order);
      const docName = order.GSTEnabled ? 'Tax-Invoice' : 'Fee-Receipt';
      const filename = `Upskillab-${docName}-${order.receiptNo || order.invoiceNumber}.pdf`;
      const attachments = [{ filename, content: buffer, contentType: 'application/pdf' }];
      const from = process.env.ORDER_MAIL_FROM || undefined;
      const { finalFee, received, due, gstOn } = breakdown(order);
      const docLabel = gstOn ? 'Tax Invoice' : 'Fee Receipt';
      const refNo = order.receiptNo ? `No. ${order.receiptNo}` : order.invoiceNumber;

      const html = (greeting: string, intro: string) => `
      <div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#0f172a">
        <div style="background:#f97316;padding:20px 24px;border-radius:12px 12px 0 0">
          <h2 style="margin:0;color:#fff;font-size:20px">Upskillab – ${docLabel}</h2>
          <p style="margin:4px 0 0;color:#ffedd5;font-size:13px">${docLabel} ${esc(refNo)}</p>
        </div>
        <div style="border:1px solid #e2e8f0;border-top:0;padding:24px;border-radius:0 0 12px 12px">
          <p>${greeting}</p>
          <p>${intro}</p>
          <table style="width:100%;border-collapse:collapse;font-size:14px;margin:16px 0">
            <tr><td style="padding:8px;border-bottom:1px solid #e2e8f0;color:#64748b">Student</td><td style="padding:8px;border-bottom:1px solid #e2e8f0;text-align:right"><b>${esc(order.studentName)}</b></td></tr>
            <tr><td style="padding:8px;border-bottom:1px solid #e2e8f0;color:#64748b">Course</td><td style="padding:8px;border-bottom:1px solid #e2e8f0;text-align:right">${esc(order.courseName)}</td></tr>
            <tr><td style="padding:8px;border-bottom:1px solid #e2e8f0;color:#64748b">Total fee payable</td><td style="padding:8px;border-bottom:1px solid #e2e8f0;text-align:right">${esc(money(finalFee))}</td></tr>
            <tr><td style="padding:8px;border-bottom:1px solid #e2e8f0;color:#64748b">Amount paid</td><td style="padding:8px;border-bottom:1px solid #e2e8f0;text-align:right;color:#059669"><b>${esc(money(received))}</b></td></tr>
            <tr><td style="padding:8px;color:#64748b">Balance outstanding</td><td style="padding:8px;text-align:right;color:#f97316"><b>${esc(money(due))}</b></td></tr>
          </table>
          <p style="font-size:13px;color:#475569">Your ${docLabel.toLowerCase()} is attached as a PDF for your records. For any query about your fee or enrolment, simply reply to this email or call us at ${esc(RECEIPT_COMPANY.phone)}.</p>
          <p>Warm regards,<br/>Admissions Team, Upskillab<br/><span style="color:#64748b;font-size:12px">${esc(RECEIPT_COMPANY.legalName)}</span></p>
        </div>
      </div>`;

      const sends: Promise<boolean>[] = [];
      if (order.email) {
        sends.push(
          this.email.sendMail(
            order.email,
            `Welcome to Upskillab – your ${docLabel.toLowerCase()} for ${order.courseName || 'your course'}`,
            html(
              `Dear ${esc(order.studentName)},`,
              `Thank you for choosing Upskillab. We are pleased to confirm your enrolment in <b>${esc(order.courseName)}</b>. Here is a summary of your fee account:`,
            ),
            { from, attachments },
          ),
        );
      }
      const bda = order.counsellorId;
      if (bda?.email) {
        sends.push(
          this.email.sendMail(
            bda.email,
            `Order approved – ${order.studentName} (${refNo})`,
            html(
              `Hi ${esc(bda.name)},`,
              `The order for <b>${esc(order.studentName)}</b> has received final approval. The ${docLabel.toLowerCase()} below has been emailed to the student; a copy is attached for your records.`,
            ),
            { from, attachments },
          ),
        );
      }
      const results = await Promise.all(sends);
      if (!results.length || results.some((ok) => !ok)) {
        this.logger.warn(`Invoice ${order.invoiceNumber}: some emails failed (${results.join(',')})`);
      }
    } catch (e: any) {
      this.logger.error(`Invoice email failed for order ${orderId}: ${e?.message}`);
    }
  }
}

import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import axios from 'axios';
import { Model, Types } from 'mongoose';
import {
  CreditStatus,
  LoanDisbursementStatus,
  Order,
  OrderStatus,
} from 'src/schema/order_Management/order.schema';
import { User } from 'src/schema/user.schema';
import { UpskillabBatch } from 'src/schema/enrolled_leads/upskillab-catalog.schema';
import { OrderFinancialService } from '../financial/order-financial.service';
import { LUMPSUM_EXCLUDED_STATUSES, calculateActualRevenue, toMoney } from '../financial/order-financial.util';

/** Wait this long after a money change before pushing (several edits → one call). */
const SYNC_DEBOUNCE_MS = 3000;

/**
 * Link between a CRM order and the Upskillab LMS.
 *
 * - On admin approval the admin can choose to create the LMS user: the order is
 *   sent to Upskillab (POST /external/crm/orders). Upskillab creates the
 *   student (inactive) and keeps the order apart from its website orders until
 *   its admin approves it and emails the LMS login.
 * - Whenever the order's money changes here (payments, payment links, credits,
 *   final fee) the new amounts are pushed (PATCH /external/crm/orders/:id).
 *   A half-hourly job re-sends any order whose last push failed or is behind.
 */
@Injectable()
export class OrderLmsService implements OnModuleInit {
  private readonly logger = new Logger(OrderLmsService.name);
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<Order>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectModel(UpskillabBatch.name) private readonly batchModel: Model<UpskillabBatch>,
    private readonly financialService: OrderFinancialService,
  ) {}

  onModuleInit() {
    this.financialService.onFinancialChange = (orderId) => this.syncSoon(orderId);
  }

  /* ---------------- Upskillab API ---------------- */

  get isConfigured() {
    return !!this.apiKey;
  }

  private get apiKey() {
    return String(process.env.UPSKILLAB_CRM_API_KEY || '').trim().replace(/^["']|["']$/g, '');
  }

  private get baseUrl() {
    return String(process.env.UPSKILLAB_API_URL || 'https://api.upskillab.com')
      .trim()
      .replace(/^["']|["']$/g, '')
      .replace(/\/+$/, '');
  }

  private async call(method: 'get' | 'post' | 'patch', path: string, data?: any) {
    if (!this.isConfigured) throw new BadRequestException('UPSKILLAB_CRM_API_KEY is not set on the CRM backend');
    try {
      const res = await axios.request({
        method,
        url: `${this.baseUrl}/external/crm${path}`,
        data,
        headers: { 'x-api-key': this.apiKey, 'Content-Type': 'application/json' },
        timeout: 20000,
      });
      return res.data;
    } catch (e: any) {
      const status = e?.response?.status;
      const msg = e?.response?.data?.message;
      const text = Array.isArray(msg) ? msg.join(', ') : msg || e?.message || 'Upskillab request failed';
      throw new Error(status ? `Upskillab ${status}: ${text}` : text);
    }
  }

  /* ---------------- payload ---------------- */

  private async payload(order: any) {
    const counsellor: any = order.counsellorId
      ? await this.userModel.findById(order.counsellorId).select('name email').lean()
      : null;
    const lines: any[] = [];
    (order.lumpsumPayments || []).forEach((e: any, i: number) => {
      if (LUMPSUM_EXCLUDED_STATUSES.includes(e?.status)) return;
      lines.push({
        source: 'Lumpsum',
        label: `Lumpsum #${i + 1}`,
        amount: toMoney(e?.amountReceived),
        received: toMoney(e?.amountReceived),
        mode: e?.paymentMode || undefined,
        status: e?.status || undefined,
        date: iso(e?.paymentDate),
      });
    });
    (order.loans || []).forEach((l: any, i: number) => {
      if (l?.disbursementStatus === LoanDisbursementStatus.CANCELLED) return;
      lines.push({
        source: 'Loan',
        label: `Loan #${i + 1}`,
        amount: toMoney(l?.loanAmount),
        received: toMoney(l?.disbursementAmount),
        mode: 'Loan',
        status: l?.disbursementStatus || undefined,
        date: iso(l?.disbursementDate || l?.loanDate),
      });
    });
    (order.subscriptions || []).forEach((s: any, i: number) => {
      const received = (s?.paymentHistory || [])
        .filter((p: any) => p?.status === 'SUCCESS')
        .reduce((sum: number, p: any) => sum + toMoney(p?.amount), 0);
      lines.push({
        source: 'Subscription',
        label: `Subscription #${i + 1}${s?.numberOfInstallments ? ` (${s.numberOfInstallments} × ${toMoney(s?.installmentAmount)})` : ''}`,
        amount: toMoney(toMoney(s?.installmentAmount) * (Number(s?.numberOfInstallments) || 0)),
        received: toMoney(received || s?.totalReceived),
        mode: 'Subscription',
        status: s?.status || undefined,
        date: iso(s?.lastPaymentAt || s?.firstInstallmentDate),
      });
    });
    (order.credits || []).forEach((c: any, i: number) => {
      lines.push({
        source: 'Credit',
        label: `Due #${i + 1}`,
        amount: toMoney(c?.amount),
        received: c?.status === CreditStatus.PAID ? toMoney(c?.amount) : 0,
        mode: c?.paymentMode || undefined,
        status: c?.status || undefined,
        date: iso(c?.paymentDate),
        dueDate: iso(c?.dueDate),
      });
    });

    const finalFee = toMoney(order.finalFee);
    const amountReceived = toMoney(calculateActualRevenue(order).total);
    return {
      courseName: order.courseName || undefined,
      counsellorName: counsellor?.name || order.counsellorName || undefined,
      counsellorEmail: counsellor?.email || undefined,
      orderType: order.orderType || 'Admission',
      orderDate: iso(order.orderDate),
      crmApprovedAt: iso(order.approvedAt),
      paymentStatus: order.status || undefined,
      totalFee: toMoney(order.totalFee),
      discount: toMoney(order.discount),
      gstAmount: order.GSTEnabled ? toMoney(order.GSTAmount) : 0,
      finalFee,
      amountReceived,
      payments: lines,
    };
  }

  /* ---------------- create on Upskillab ---------------- */

  /** Sends an approved order to Upskillab. Never throws for Upskillab errors – the result says what happened. */
  async send(orderId: string, actorId: string, lmsBatchId?: string) {
    if (!Types.ObjectId.isValid(orderId)) throw new BadRequestException('Invalid order id');
    const order: any = await this.orderModel.findById(orderId).lean();
    if (!order) throw new NotFoundException('Order not found');
    if (!order.Approved) throw new BadRequestException('Approve the order before creating the LMS user');
    if (order.status === OrderStatus.CANCELLED) throw new BadRequestException('This order is cancelled');
    if (!order.email) throw new BadRequestException('The order has no student email');

    let batch: any = null;
    if (lmsBatchId) {
      batch = await this.batchModel.findOne({ upskillabId: lmsBatchId }).select('upskillabId batchCode').lean();
      if (!batch) throw new BadRequestException('Upskillab batch not found – run the enrolled leads sync first');
    }

    const body = {
      crmOrderId: String(order._id),
      name: order.studentName,
      email: String(order.email).trim().toLowerCase(),
      mobileNumber: order.mobile ? String(order.mobile) : undefined,
      ...(batch ? { lmsBatchId: batch.upskillabId } : {}),
      ...(await this.payload(order)),
    };
    try {
      const res: any = await this.call('post', '/orders', body);
      const lms = {
        status: 'sent' as const,
        lmsOrderId: res?.lmsOrderId,
        lmsStatus: res?.status,
        existingUser: !!res?.existingUser,
        batchId: batch?.upskillabId,
        batchCode: batch?.batchCode,
        sentAt: new Date(),
        sentBy: Types.ObjectId.isValid(actorId) ? new Types.ObjectId(actorId) : undefined,
        lastSyncedAt: new Date(),
        lastSyncedReceived: body.amountReceived,
        lastSyncedFinalFee: body.finalFee,
      };
      await this.orderModel.updateOne({ _id: order._id }, { $set: { lms } });
      this.logger.log(`Order ${orderId} sent to Upskillab (${res?.status})`);
      return { ok: true, ...lms, message: res?.existingUser ? 'Existing Upskillab student – order sent for approval' : 'Student created on Upskillab – waiting for Upskillab admin approval' };
    } catch (e: any) {
      const lms = {
        ...(order.lms || {}),
        status: order.lms?.lmsOrderId ? order.lms.status : ('failed' as const),
        error: e.message,
        errorAt: new Date(),
      };
      await this.orderModel.updateOne({ _id: order._id }, { $set: { lms } });
      this.logger.warn(`Order ${orderId} not sent to Upskillab: ${e.message}`);
      return { ok: false, status: 'failed', error: e.message, message: `Could not create the LMS user: ${e.message}` };
    }
  }

  /* ---------------- amount sync ---------------- */

  /** Debounced push after a money change. */
  syncSoon(orderId: string) {
    if (!this.isConfigured) return;
    const old = this.timers.get(orderId);
    if (old) clearTimeout(old);
    const t = setTimeout(() => {
      this.timers.delete(orderId);
      this.sync(orderId).catch(() => undefined);
    }, SYNC_DEBOUNCE_MS);
    t.unref?.();
    this.timers.set(orderId, t);
  }

  /** Pushes the current amounts of a linked order. Unlinked orders are skipped. */
  async sync(orderId: string) {
    const order: any = await this.orderModel.findById(orderId).lean();
    if (!order?.lms?.lmsOrderId) return { ok: false, skipped: true, message: 'This order is not linked to Upskillab' };
    const body = await this.payload(order);
    try {
      const res: any = await this.call('patch', `/orders/${encodeURIComponent(String(order._id))}`, body);
      await this.orderModel.updateOne(
        { _id: order._id },
        {
          $set: {
            'lms.lastSyncedAt': new Date(),
            'lms.lastSyncedReceived': body.amountReceived,
            'lms.lastSyncedFinalFee': body.finalFee,
            'lms.lmsStatus': res?.status || order.lms.lmsStatus,
            'lms.status': 'sent',
          },
          $unset: { 'lms.error': '', 'lms.errorAt': '' },
        },
      );
      return { ok: true, lmsStatus: res?.status, amountReceived: body.amountReceived, finalFee: body.finalFee };
    } catch (e: any) {
      await this.orderModel.updateOne(
        { _id: order._id },
        { $set: { 'lms.error': `Sync failed: ${e.message}`, 'lms.errorAt': new Date() } },
      );
      this.logger.warn(`Upskillab sync failed for order ${orderId}: ${e.message}`);
      return { ok: false, error: e.message };
    }
  }

  /** Latest Upskillab status (pending / approved / rejected). */
  async refreshStatus(orderId: string) {
    const order: any = await this.orderModel.findById(orderId).select('lms').lean();
    if (!order?.lms?.lmsOrderId) throw new BadRequestException('This order is not linked to Upskillab');
    try {
      const res: any = await this.call('get', `/orders/${encodeURIComponent(orderId)}`);
      await this.orderModel.updateOne({ _id: orderId }, { $set: { 'lms.lmsStatus': res?.status } });
      return { ok: true, ...res };
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }
  }

  /** Safety net: re-push linked orders whose amounts are behind or whose last push failed. */
  @Cron('*/30 * * * *', { name: 'upskillab-order-sync', timeZone: 'Asia/Kolkata' })
  async syncBehind() {
    if (!this.isConfigured) return;
    const linked: any[] = await this.orderModel
      .find({ 'lms.lmsOrderId': { $exists: true } })
      .select('_id finalFee lms lumpsumPayments loans subscriptions credits paymentSchemaVersion paymentMode lumpsumDetails loanDetails subscriptionDetails')
      .lean();
    let pushed = 0;
    for (const o of linked) {
      const behind =
        !!o.lms?.error ||
        toMoney(o.finalFee) !== toMoney(o.lms?.lastSyncedFinalFee) ||
        toMoney(calculateActualRevenue(o).total) !== toMoney(o.lms?.lastSyncedReceived);
      if (!behind) continue;
      const r = await this.sync(String(o._id));
      if (r.ok) pushed += 1;
    }
    if (pushed) this.logger.log(`Upskillab sync: ${pushed} order(s) updated`);
  }
}

const iso = (v: any) => {
  if (!v) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};

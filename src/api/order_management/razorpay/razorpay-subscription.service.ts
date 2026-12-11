import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import axios, { AxiosError } from 'axios';
import crypto from 'crypto';
import { Model, Types } from 'mongoose';
import { Order } from 'src/schema/order_Management/order.schema';
import { Subscription } from 'src/schema/order_Management/subscription.schema';
import { SubscriptionPayment } from 'src/schema/order_Management/subscription-payment.schema';
import { NotificationEngineService } from 'src/notifications/services/notification-engine.service';
import { NOTIFICATION_EVENT } from 'src/notifications/enums/notification-event.enum';
import { NOTIFICATION_ENTITY } from 'src/notifications/enums/notification-entity.enum';
import { OrderFinancialService } from '../financial/order-financial.service';
import { PERMISSIONS } from 'src/common/constants/permissions.constant';
import { hasPermission, isAdminUser } from 'src/common/utils/has-permission.util';
import {
  getBusinessTimezone,
  startOfDayInTimezone,
  toDateKey,
} from '../financial/order-financial.util';

export const RAZORPAY_OVERDUE_CRON_NAME = 'razorpay-subscription-overdue';
const RAZORPAY_API = 'https://api.razorpay.com/v1';
/** Razorpay subscription states after which nothing more will be charged. */
const FINISHED_STATES = ['COMPLETED', 'CANCELLED', 'EXPIRED'];

export interface RazorpayEntryResult {
  subscriptionEntryId: string;
  status: 'created' | 'exists' | 'skipped' | 'failed';
  razorpaySubscriptionId?: string;
  authLink?: string;
  message?: string;
}

/**
 * Razorpay recurring payments for the subscription plans of an order.
 *
 * Flow
 *  1. Admin gives the final approval → createForOrder() makes one Razorpay
 *     plan + subscription per subscription entry of the order. Razorpay
 *     sends the student the mandate link (also stored as authLink).
 *  2. Razorpay webhooks (POST /razorpay/webhook) keep the status in sync and,
 *     on `subscription.charged`, add the money to the order through
 *     OrderFinancialService.recordSubscriptionPayment (idempotent on the
 *     Razorpay payment id, so retried webhooks are never counted twice).
 *  3. Daily cron (RAZORPAY_OVERDUE_CRON, default 10 AM business time): every
 *     unpaid installment whose due date has passed is notified once to the
 *     employee who created the order, asking them to call the student.
 *
 * Env: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET,
 * optional RAZORPAY_OVERDUE_CRON, RAZORPAY_OVERDUE_NOTIFICATIONS_ENABLED=false.
 */
@Injectable()
export class RazorpaySubscriptionService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(RazorpaySubscriptionService.name);
  /** Orders whose subscriptions are being created right now (double-click guard). */
  private readonly creating = new Set<string>();

  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<Order>,
    @InjectModel(Subscription.name)
    private readonly subModel: Model<Subscription>,
    @InjectModel(SubscriptionPayment.name)
    private readonly paymentModel: Model<SubscriptionPayment>,
    private readonly financialService: OrderFinancialService,
    private readonly notificationEngine: NotificationEngineService,
    @Optional() private readonly schedulerRegistry?: SchedulerRegistry,
  ) {}

  /* =======================================================================
     CRON REGISTRATION (SchedulerRegistry, so DISABLE_CRONS also stops it)
     ======================================================================= */

  onModuleInit() {
    if (
      String(
        process.env.RAZORPAY_OVERDUE_NOTIFICATIONS_ENABLED,
      ).toLowerCase() === 'false' ||
      !this.schedulerRegistry
    ) {
      return;
    }
    const expression = process.env.RAZORPAY_OVERDUE_CRON || '0 10 * * *';
    const timeZone = getBusinessTimezone();
    try {
      const job = new CronJob(
        expression,
        () => {
          this.notifyOverdueInstallments().catch((error) =>
            this.logger.error(
              `Overdue installment run failed: ${error?.message}`,
              error?.stack,
            ),
          );
        },
        null,
        false,
        timeZone,
      );
      this.schedulerRegistry.addCronJob(RAZORPAY_OVERDUE_CRON_NAME, job as any);
      job.start();
      this.logger.log(
        `Razorpay overdue installment check scheduled "${expression}" (${timeZone})`,
      );
    } catch (error: any) {
      this.logger.error(
        `Invalid RAZORPAY_OVERDUE_CRON "${expression}": ${error?.message}`,
      );
    }
  }

  onModuleDestroy() {
    try {
      this.schedulerRegistry?.deleteCronJob(RAZORPAY_OVERDUE_CRON_NAME);
    } catch {
      // not scheduled
    }
  }

  /* =======================================================================
     RAZORPAY API
     ======================================================================= */

  isConfigured() {
    return !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
  }

  private async api<T = any>(method: 'get' | 'post', path: string, data?: any) {
    try {
      const res = await axios.request<T>({
        method,
        url: `${RAZORPAY_API}${path}`,
        data,
        auth: {
          username: process.env.RAZORPAY_KEY_ID as string,
          password: process.env.RAZORPAY_KEY_SECRET as string,
        },
        timeout: 20000,
      });
      return res.data;
    } catch (error) {
      const err = error as AxiosError<any>;
      const description =
        err.response?.data?.error?.description || err.message;
      throw new BadRequestException(`Razorpay: ${description}`);
    }
  }

  /* =======================================================================
     CREATE (after admin approval, or retried by an admin)
     ======================================================================= */

  /**
   * Creates a Razorpay subscription for every subscription plan of the order
   * that is not linked to a gateway yet. Never throws for a single plan: the
   * result of each plan is returned so the approval itself is not undone.
   */
  async createForOrder(orderId: string): Promise<{
    ok: boolean;
    results: RazorpayEntryResult[];
    message?: string;
  }> {
    if (!Types.ObjectId.isValid(orderId)) {
      throw new BadRequestException('Invalid order id');
    }
    const order: any = await this.orderModel.findById(orderId).lean();
    if (!order) throw new NotFoundException('Order not found');
    if (!order.Approved) {
      throw new BadRequestException(
        'The order must be approved by the admin before the Razorpay subscription is created',
      );
    }

    // The financial view upgrades legacy orders to the v2 entries.
    const view = await this.financialService.getFinancialSummary(orderId);
    const entries: any[] = view.subscriptions || [];
    if (!entries.length) {
      return { ok: true, results: [], message: 'Order has no subscription plan' };
    }
    if (!this.isConfigured()) {
      return {
        ok: false,
        results: [],
        message: 'Razorpay keys are not configured (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET)',
      };
    }
    if (this.creating.has(orderId)) {
      throw new BadRequestException(
        'Razorpay subscription is already being created for this order',
      );
    }

    this.creating.add(orderId);
    try {
      const results: RazorpayEntryResult[] = [];
      for (const entry of entries) {
        results.push(await this.createForEntry(order, entry));
      }
      return { ok: results.every((r) => r.status !== 'failed'), results };
    } finally {
      this.creating.delete(orderId);
    }
  }

  private async createForEntry(order: any, entry: any): Promise<RazorpayEntryResult> {
    const entryId = entry._id.toString();
    if (entry.gatewaySubscriptionId || entry.cashfreeSubscriptionId) {
      return {
        subscriptionEntryId: entryId,
        status: 'exists',
        razorpaySubscriptionId:
          entry.gateway === 'Razorpay' ? entry.gatewaySubscriptionId : undefined,
        authLink: entry.authLink,
        message: `Already linked to ${entry.gateway || 'a gateway'}`,
      };
    }

    const installmentAmount = Number(entry.installmentAmount || 0);
    const totalInstallments = Number(entry.numberOfInstallments || 0);
    if (!(installmentAmount > 0) || !(totalInstallments > 0)) {
      return {
        subscriptionEntryId: entryId,
        status: 'skipped',
        message: 'Installment amount / count missing on the plan',
      };
    }

    // Installments already paid by hand are not charged again.
    const alreadyPaid = Math.min(
      totalInstallments,
      Math.floor(Number(entry.totalReceived || 0) / installmentAmount),
    );
    const remaining = totalInstallments - alreadyPaid;
    if (remaining <= 0) {
      return {
        subscriptionEntryId: entryId,
        status: 'skipped',
        message: 'All installments of this plan are already paid',
      };
    }

    // Due date of the first installment Razorpay will charge.
    const now = new Date();
    let firstDue = entry.firstInstallmentDate
      ? new Date(entry.firstInstallmentDate)
      : now;
    firstDue = this.addMonths(firstDue, alreadyPaid);
    // Razorpay needs start_at in the future; a due date of today or earlier
    // means the first installment is charged when the student authorises.
    const startsLater = firstDue.getTime() > now.getTime() + 15 * 60 * 1000;
    if (!startsLater) firstDue = now;

    let rzpSubscriptionId: string | undefined;
    try {
      const plan = await this.api('post', '/plans', {
        period: 'monthly',
        interval: 1,
        item: {
          name: `${order.courseName || 'Course'} – ${order.studentName || ''}`
            .trim()
            .slice(0, 100),
          amount: Math.round(installmentAmount * 100),
          currency: 'INR',
          description: `Order ${order._id} installment`,
        },
        notes: { orderId: String(order._id), subscriptionEntryId: entryId },
      });

      const notifyInfo: any = {};
      const phone = String(order.mobile || '').replace(/\D/g, '').slice(-10);
      if (phone.length === 10) notifyInfo.notify_phone = phone;
      if (order.email && /@/.test(order.email)) notifyInfo.notify_email = order.email;

      const rzpSub = await this.api('post', '/subscriptions', {
        plan_id: plan.id,
        total_count: remaining,
        quantity: 1,
        customer_notify: 1,
        ...(startsLater ? { start_at: Math.floor(firstDue.getTime() / 1000) } : {}),
        ...(Object.keys(notifyInfo).length ? { notify_info: notifyInfo } : {}),
        notes: {
          orderId: String(order._id),
          subscriptionEntryId: entryId,
          studentName: String(order.studentName || '').slice(0, 250),
        },
      });
      rzpSubscriptionId = rzpSub.id;

      const installments = Array.from({ length: remaining }, (_, i) => ({
        installmentNo: alreadyPaid + i + 1,
        dueDate: this.addMonths(firstDue, i),
        amount: installmentAmount,
        isPaid: false,
        reminderSent: false,
      }));

      const doc = await this.subModel.create({
        gateway: 'Razorpay',
        orderId: order._id,
        orderSubscriptionEntryId: entry._id,
        subscriptionId: rzpSub.id,
        planId: plan.id,
        razorpayPlanId: plan.id,
        authLink: rzpSub.short_url,
        counsellorId: order.counsellorId,
        studentName: order.studentName,
        mobile: order.mobile,
        email: order.email,
        counselorName: order.counsellorName,
        totalAmount: installmentAmount * remaining,
        installmentAmount,
        numberOfInstallments: remaining,
        firstInstallmentDate: installments[0].dueDate,
        lastInstallmentDate: installments[installments.length - 1].dueDate,
        installments,
        authStatus: 'PENDING',
        status: String(rzpSub.status || 'created').toUpperCase(),
        paidCount: rzpSub.paid_count || 0,
        remainingCount: rzpSub.remaining_count ?? remaining,
        nextChargeAt: rzpSub.charge_at ? new Date(rzpSub.charge_at * 1000) : undefined,
        paymentRecords: [],
        webhookLogs: [],
      });

      try {
        await this.financialService.linkSubscriptionEntry(
          String(order._id),
          entryId,
          {
            gatewaySubscriptionId: rzpSub.id,
            subscriptionRef: doc._id,
            status: doc.status,
            gateway: 'Razorpay',
            authLink: rzpSub.short_url,
          },
        );
      } catch (linkError) {
        // Do not leave a chargeable subscription the order does not know about.
        await this.subModel.deleteOne({ _id: doc._id });
        throw linkError;
      }

      return {
        subscriptionEntryId: entryId,
        status: 'created',
        razorpaySubscriptionId: rzpSub.id,
        authLink: rzpSub.short_url,
      };
    } catch (error: any) {
      if (rzpSubscriptionId) {
        await this.api('post', `/subscriptions/${rzpSubscriptionId}/cancel`, {
          cancel_at_cycle_end: 0,
        }).catch((e) =>
          this.logger.error(
            `Could not cancel orphan Razorpay subscription ${rzpSubscriptionId}: ${e?.message}`,
          ),
        );
      }
      this.logger.error(
        `Razorpay subscription for order ${order._id} plan ${entryId} failed: ${error?.message}`,
      );
      return {
        subscriptionEntryId: entryId,
        status: 'failed',
        message: error?.message || 'Razorpay subscription could not be created',
      };
    }
  }

  async listForOrder(orderId: string, user?: any) {
    if (!Types.ObjectId.isValid(orderId)) {
      throw new BadRequestException('Invalid order id');
    }
    if (user) {
      const order: any = await this.orderModel.findById(orderId).select('counsellorId').lean();
      if (!order) throw new NotFoundException('Order not found');
      const allowed =
        isAdminUser(user) ||
        !!user?.isSuperAdmin ||
        String(order.counsellorId) === String(user.userId) ||
        [
          PERMISSIONS.Orders.ACTIONS.READ_ALL,
          PERMISSIONS.Orders.ACTIONS.APPROVE,
          PERMISSIONS.Orders.ACTIONS.MANAGER_APPROVE,
        ].some((a) => hasPermission(user, PERMISSIONS.Orders.MODULE, a));
      if (!allowed) throw new ForbiddenException('You do not have access to this order');
    }
    return this.subModel
      .find({ orderId: new Types.ObjectId(orderId), gateway: 'Razorpay', replacedAt: null })
      .select('-webhookLogs')
      .sort({ createdAt: 1 })
      .lean();
  }

  /* =======================================================================
     WEBHOOK
     ======================================================================= */

  private verifySignature(rawBody: string, signature?: string) {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) {
      throw new BadRequestException('RAZORPAY_WEBHOOK_SECRET is not configured');
    }
    if (!signature) throw new UnauthorizedException('Missing X-Razorpay-Signature');
    const expected = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(String(signature));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new UnauthorizedException('Invalid Razorpay webhook signature');
    }
  }

  async handleWebhook(req: any) {
    const rawBody = Buffer.isBuffer(req?.rawBody)
      ? req.rawBody.toString('utf8')
      : typeof req?.rawBody === 'string'
        ? req.rawBody
        : JSON.stringify(req?.body || {});
    this.verifySignature(rawBody, req?.headers?.['x-razorpay-signature']);

    const body = req?.body && typeof req.body === 'object' ? req.body : JSON.parse(rawBody);
    const event: string = body?.event;
    const eventId: string | undefined = req?.headers?.['x-razorpay-event-id'];
    const rzpSub = body?.payload?.subscription?.entity;
    const payment = body?.payload?.payment?.entity;

    // One-time link for an overdue installment (see createInstallmentLink).
    const link = body?.payload?.payment_link?.entity;
    if (event?.startsWith('payment_link.') && link?.notes?.kind === 'subscription-installment') {
      const rzpSubId = String(link.notes.razorpaySubscriptionId || '');
      if (!rzpSubId) return { message: 'Event ignored', event };
      return this.serialize(rzpSubId, () =>
        this.withVersionRetry(() =>
          this.processPaymentLinkEvent(body, event, eventId, rzpSubId, link, payment),
        ),
      );
    }

    if (!event || !rzpSub?.id) {
      // payment.*, order.* … events without a subscription are not ours.
      return { message: 'Event ignored', event };
    }

    // Razorpay fires authenticated / activated / charged within the same
    // second: process one subscription's events one at a time, and reload +
    // retry if another server instance saved the record in between.
    return this.serialize(rzpSub.id, () =>
      this.withVersionRetry(() =>
        this.processEvent(body, event, eventId, rzpSub, payment),
      ),
    );
  }

  private readonly queues = new Map<string, Promise<unknown>>();

  private serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) || Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    const tail = run.catch(() => undefined);
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return run;
  }

  private async withVersionRetry<T>(task: () => Promise<T>, attempts = 4): Promise<T> {
    for (let i = 1; ; i++) {
      try {
        return await task();
      } catch (error: any) {
        if (error?.name !== 'VersionError' || i >= attempts) throw error;
        await new Promise((r) => setTimeout(r, 150 * i));
      }
    }
  }

  private async processEvent(
    body: any,
    event: string,
    eventId: string | undefined,
    rzpSub: any,
    payment: any,
  ) {
    const subscription: any = await this.subModel.findOne({
      subscriptionId: rzpSub.id,
      gateway: 'Razorpay',
    });
    if (!subscription) {
      return { message: 'Subscription not found, event ignored', event };
    }
    if (subscription.replacedAt) {
      return { message: 'Subscription was replaced after a plan change, event ignored', event };
    }
    if (
      eventId &&
      (subscription.webhookLogs || []).some((l: any) => l?.eventId === eventId)
    ) {
      return { message: 'Duplicate event ignored', event };
    }

    // Status and counters from Razorpay (every subscription.* event).
    subscription.status = String(rzpSub.status || subscription.status).toUpperCase();
    if (typeof rzpSub.paid_count === 'number') subscription.paidCount = rzpSub.paid_count;
    if (typeof rzpSub.remaining_count === 'number')
      subscription.remainingCount = rzpSub.remaining_count;
    subscription.nextChargeAt = rzpSub.charge_at
      ? new Date(rzpSub.charge_at * 1000)
      : undefined;
    if (rzpSub.payment_method) subscription.paymentMethod = rzpSub.payment_method;
    if (['subscription.authenticated', 'subscription.activated'].includes(event)) {
      subscription.authStatus = 'ACTIVE';
    }

    const firstNo = subscription.installments?.[0]?.installmentNo || 1;

    const alreadyRecorded: any =
      event === 'subscription.charged' && payment?.id
        ? await this.paymentModel
            .findOne({
              subscriptionRef: subscription._id,
              paymentId: payment.id,
              installmentStatus: 'PAID',
            })
            .lean()
        : null;

    // The money and the payment record were saved by an earlier attempt that
    // failed before the installment was marked: finish that now.
    if (
      alreadyRecorded &&
      !subscription.installments.some(
        (i: any) => String(i.paymentRecordId || '') === String(alreadyRecorded._id),
      )
    ) {
      const target =
        subscription.installments.find(
          (i: any) => i.installmentNo === alreadyRecorded.installmentNo && !i.isPaid,
        ) || subscription.installments.find((i: any) => !i.isPaid);
      if (target) {
        target.isPaid = true;
        target.paidAt = alreadyRecorded.eventTime || alreadyRecorded.createdAt || new Date();
        target.paymentRecordId = alreadyRecorded._id;
        target.paymentStatus = alreadyRecorded.paymentStatus || 'captured';
        target.lastEventType = event;
        target.failedAt = undefined;
        target.failureReason = undefined;
      }
      if (
        !(subscription.paymentRecords || []).some(
          (id: any) => String(id) === String(alreadyRecorded._id),
        )
      ) {
        subscription.paymentRecords = [...(subscription.paymentRecords || []), alreadyRecorded._id];
      }
    }

    if (event === 'subscription.charged' && payment?.id && !alreadyRecorded) {
      const installmentNo = firstNo - 1 + Number(rzpSub.paid_count || 0);
      const target =
        subscription.installments.find(
          (i: any) => i.installmentNo === installmentNo && !i.isPaid,
        ) || subscription.installments.find((i: any) => !i.isPaid);
      const amount = Number(payment.amount || 0) / 100;
      const paidAt = payment.created_at
        ? new Date(payment.created_at * 1000)
        : new Date();

      // Money first: a failure here makes Razorpay retry the webhook.
      const financial = await this.financialService.recordSubscriptionPayment({
        gateway: 'razorpay',
        orderId: subscription.orderId?.toString(),
        gatewaySubscriptionId: subscription.subscriptionId,
        subscriptionEntryId: subscription.orderSubscriptionEntryId?.toString(),
        gatewayPaymentId: String(payment.id),
        amount,
        paidAt,
        installmentNo: target?.installmentNo,
      });

      const record: any = await this.paymentModel.create({
        gateway: 'Razorpay',
        subscriptionRef: subscription._id,
        orderId: subscription.orderId,
        orderName: subscription.studentName,
        subscriptionId: subscription.subscriptionId,
        eventType: event,
        paymentId: payment.id,
        paymentType: payment.method,
        paymentStatus: payment.status,
        paymentAmount: amount,
        paymentCurrency: payment.currency,
        installmentNo: target?.installmentNo,
        installmentStatus: 'PAID',
        installmentDueDate: target?.dueDate,
        installmentAmount: target?.amount || subscription.installmentAmount,
        studentName: subscription.studentName,
        mobile: subscription.mobile,
        email: subscription.email,
        counselorName: subscription.counselorName,
        subscriptionStatus: subscription.status,
        rawPayload: body,
        eventTime: body?.created_at ? new Date(body.created_at * 1000) : new Date(),
      });

      // DUPLICATE here only means the money reached the order on an earlier
      // attempt that failed before this point, so finish the bookkeeping.
      subscription.paymentRecords = subscription.paymentRecords || [];
      subscription.paymentRecords.push(record._id);
      {
        if (target) {
          target.isPaid = true;
          target.paidAt = paidAt;
          target.paymentRecordId = record._id;
          target.paymentStatus = payment.status || 'captured';
          target.lastEventType = event;
          target.failedAt = undefined;
          target.failureReason = undefined;
        }
        if (target) target.paidVia = 'autopay';
        // Autopay collected it: an open one-time link must not be paid as well.
        if (target?.paymentLinkId && target.paymentLinkStatus === 'created') {
          await this.cancelPaymentLink(target.paymentLinkId);
          target.paymentLinkStatus = 'cancelled';
        }
        // Keep the next due date in line with Razorpay's own schedule.
        const next = subscription.installments.find((i: any) => !i.isPaid);
        if (next && subscription.nextChargeAt) next.dueDate = subscription.nextChargeAt;
        if (financial.status === 'APPLIED') {
          await this.notifyPaymentReceived(subscription, target, amount);
        }
      }
    }

    if (['subscription.pending', 'subscription.halted'].includes(event)) {
      const target = subscription.installments.find((i: any) => !i.isPaid);
      if (target) {
        target.failedAt = new Date();
        target.failureReason =
          event === 'subscription.halted'
            ? 'Autopay halted after failed retries'
            : 'Autopay charge failed, Razorpay is retrying';
        target.paymentStatus = 'FAILED';
        target.lastEventType = event;
      }
    }

    subscription.webhookLogs = subscription.webhookLogs || [];
    subscription.webhookLogs.push({
      eventId,
      event,
      receivedAt: new Date(),
      status: rzpSub.status,
      paymentId: payment?.id,
    });
    subscription.markModified('installments');
    await subscription.save();

    await this.financialService.updateSubscriptionEntryStatus(
      { gatewaySubscriptionId: subscription.subscriptionId },
      subscription.status,
    );

    return { message: 'Webhook processed', event };
  }

  private async notifyPaymentReceived(
    subscription: any,
    installment: any,
    amount: number,
    via = 'Razorpay autopay',
  ) {
    if (!subscription.counsellorId) return;
    try {
      await this.notificationEngine.handleEvent({
        event: NOTIFICATION_EVENT.PAYMENT_RECEIVED,
        recipients: { userIds: [subscription.counsellorId.toString()] },
        title: 'Subscription installment received',
        message: `${this.formatAmount(amount)} received from ${subscription.studentName}${
          installment ? ` (installment ${installment.installmentNo})` : ''
        } via ${via}.`,
        entity: {
          type: NOTIFICATION_ENTITY.PAYMENT,
          id: subscription.orderId.toString(),
        },
        metadata: {
          redirectUrl: '/bd/orders',
          kind: 'subscription-payment',
          orderId: subscription.orderId.toString(),
        },
      });
    } catch (error: any) {
      this.logger.warn(`Payment notification failed: ${error?.message}`);
    }
  }

  /* =======================================================================
     CHANGES AFTER APPROVAL
     ======================================================================= */

  /**
   * Plan entries of an approved order that are linked to Razorpay but the
   * student has not authorised yet (no payment): cancels the Razorpay
   * subscription and unlinks the entry so the plan can be changed; a new
   * subscription is created afterwards by createForOrder().
   * Anything already authorised, paid or linked to Cashfree is returned in
   * `locked` with the reason — those plans cannot be changed.
   */
  async releaseUnauthorized(orderId: string, entryIds: string[], actorId?: string) {
    const released: string[] = [];
    const locked: { entryId: string; reason: string }[] = [];
    const candidates: { entryId: string; entry: any; doc: any }[] = [];
    const view = await this.financialService.getFinancialSummary(orderId);
    for (const entryId of entryIds) {
      const entry: any = (view.subscriptions || []).find(
        (e: any) => e._id?.toString() === String(entryId),
      );
      if (!entry) continue;
      const paid = (entry.paymentHistory || []).length > 0 || Number(entry.totalReceived || 0) > 0;
      if (paid) {
        locked.push({ entryId, reason: 'installments have already been paid on this plan' });
        continue;
      }
      if (entry.gateway !== 'Razorpay' || !entry.gatewaySubscriptionId) {
        locked.push({
          entryId,
          reason: 'the plan is linked to Cashfree, which cannot be changed from the CRM',
        });
        continue;
      }
      const doc: any = await this.subModel.findOne({
        subscriptionId: entry.gatewaySubscriptionId,
        gateway: 'Razorpay',
      });
      // Ask Razorpay, not only our copy: the authorisation webhook may be late.
      let live: any;
      try {
        live = await this.api('get', `/subscriptions/${entry.gatewaySubscriptionId}`);
      } catch (e: any) {
        locked.push({ entryId, reason: `Razorpay could not be checked (${e?.message})` });
        continue;
      }
      if (String(live?.status) !== 'created' || Number(live?.paid_count || 0) > 0) {
        locked.push({
          entryId,
          reason: `the student has already set up autopay on Razorpay (status ${String(live?.status).toUpperCase()}); an authorised mandate cannot be changed`,
        });
        continue;
      }
      candidates.push({ entryId, entry, doc });
    }

    // All or nothing: never cancel one plan when another one is locked.
    if (locked.length) return { released, locked };

    for (const { entryId, entry, doc } of candidates) {
      await this.api('post', `/subscriptions/${entry.gatewaySubscriptionId}/cancel`, {
        cancel_at_cycle_end: 0,
      });
      if (doc) {
        doc.status = 'CANCELLED';
        doc.replacedAt = new Date();
        for (const inst of doc.installments || []) {
          if (inst.paymentLinkId && inst.paymentLinkStatus === 'created') {
            await this.cancelPaymentLink(inst.paymentLinkId);
            inst.paymentLinkStatus = 'cancelled';
          }
        }
        doc.markModified('installments');
        await doc.save();
      }
      await this.financialService.unlinkSubscriptionEntry(
        orderId,
        entryId,
        'Plan changed after approval: Razorpay subscription replaced',
        actorId,
      );
      released.push(entryId);
    }
    return { released, locked };
  }

  /** Student name / contact changed on the order: keep the subscription records in step. */
  async syncContact(orderId: string, fields: { studentName?: string; mobile?: string; email?: string }) {
    const set: any = {};
    for (const key of ['studentName', 'mobile', 'email'] as const) {
      if (fields[key] !== undefined) set[key] = fields[key];
    }
    if (!Object.keys(set).length) return;
    await this.subModel.updateMany({ orderId: new Types.ObjectId(orderId) }, { $set: set });
  }

  /* =======================================================================
     ONE-TIME PAYMENT LINK FOR AN OVERDUE INSTALLMENT
     ======================================================================= */

  /** Same rule as the per-order subscription view: own order, all-orders access or approvers. */
  private assertCanSeeOrder(user: any, counsellorId: any) {
    const allowed =
      isAdminUser(user) ||
      !!user?.isSuperAdmin ||
      String(counsellorId) === String(user?.userId) ||
      [
        PERMISSIONS.Orders.ACTIONS.READ_ALL,
        PERMISSIONS.Orders.ACTIONS.APPROVE,
        PERMISSIONS.Orders.ACTIONS.MANAGER_APPROVE,
      ].some((a) => hasPermission(user, PERMISSIONS.Orders.MODULE, a));
    if (!allowed) throw new ForbiddenException('You do not have access to this order');
  }

  /**
   * Creates (or returns the still-open) Razorpay Payment Link for one unpaid
   * installment whose due date has passed. Paid through the
   * `payment_link.paid` webhook.
   */
  async createInstallmentLink(
    subscriptionDocId: string,
    installmentNo: number,
    user: any,
    options: { regenerate?: boolean } = {},
  ) {
    if (!Types.ObjectId.isValid(subscriptionDocId)) {
      throw new BadRequestException('Invalid subscription id');
    }
    if (!this.isConfigured()) {
      throw new BadRequestException('Razorpay keys are not configured');
    }
    const key = `doc:${subscriptionDocId}`;
    return this.serialize(key, () =>
      this.withVersionRetry(async () => {
        const sub: any = await this.subModel.findById(subscriptionDocId);
        if (!sub || sub.gateway !== 'Razorpay') {
          throw new NotFoundException('Razorpay subscription not found');
        }
        const order: any = await this.orderModel
          .findById(sub.orderId)
          .select('counsellorId studentName email mobile courseName')
          .lean();
        if (!order) throw new NotFoundException('Order not found');
        this.assertCanSeeOrder(user, order.counsellorId);

        const inst = (sub.installments || []).find(
          (i: any) => i.installmentNo === Number(installmentNo),
        );
        if (!inst) throw new NotFoundException(`Installment ${installmentNo} not found`);
        if (inst.isPaid) throw new BadRequestException('This installment is already paid');
        if (new Date(inst.dueDate).getTime() > Date.now()) {
          throw new BadRequestException(
            'The due date has not passed yet — autopay will collect this installment',
          );
        }

        // Reuse the open link unless it expired or a new one is asked for.
        const open =
          inst.paymentLinkId &&
          inst.paymentLinkStatus === 'created' &&
          (!inst.paymentLinkExpiresAt || new Date(inst.paymentLinkExpiresAt) > new Date());
        if (open && !options.regenerate) {
          return this.linkResult(sub, inst, false);
        }
        if (inst.paymentLinkId && inst.paymentLinkStatus === 'created') {
          await this.cancelPaymentLink(inst.paymentLinkId);
        }

        const phone = String(order.mobile || sub.mobile || '').replace(/\D/g, '').slice(-10);
        const email = order.email || sub.email;
        const expireBy = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
        const link = await this.api('post', '/payment_links', {
          amount: Math.round(Number(inst.amount || sub.installmentAmount) * 100),
          currency: 'INR',
          accept_partial: false,
          description: `Installment ${inst.installmentNo}${order.courseName ? ` – ${order.courseName}` : ''}`.slice(0, 2048),
          reference_id: `${sub.subscriptionId}-i${inst.installmentNo}-${Date.now().toString(36)}`.slice(0, 40),
          expire_by: expireBy,
          customer: {
            name: order.studentName || sub.studentName,
            ...(email && /@/.test(email) ? { email } : {}),
            ...(phone.length === 10 ? { contact: `+91${phone}` } : {}),
          },
          notify: { sms: phone.length === 10, email: !!(email && /@/.test(email)) },
          reminder_enable: true,
          notes: {
            kind: 'subscription-installment',
            orderId: String(sub.orderId),
            subscriptionDocId: String(sub._id),
            razorpaySubscriptionId: sub.subscriptionId,
            installmentNo: String(inst.installmentNo),
          },
        });

        inst.paymentLinkId = link.id;
        inst.paymentLinkUrl = link.short_url;
        inst.paymentLinkStatus = link.status || 'created';
        inst.paymentLinkCreatedAt = new Date();
        inst.paymentLinkExpiresAt = new Date(expireBy * 1000);
        sub.markModified('installments');
        await sub.save();
        return this.linkResult(sub, inst, true);
      }),
    );
  }

  private linkResult(sub: any, inst: any, created: boolean) {
    return {
      created,
      subscriptionDocId: String(sub._id),
      installmentNo: inst.installmentNo,
      amount: inst.amount,
      dueDate: inst.dueDate,
      paymentLinkId: inst.paymentLinkId,
      paymentLinkUrl: inst.paymentLinkUrl,
      expiresAt: inst.paymentLinkExpiresAt,
      studentName: sub.studentName,
      mobile: sub.mobile,
      email: sub.email,
    };
  }

  private async cancelPaymentLink(id: string) {
    await this.api('post', `/payment_links/${id}/cancel`).catch((e) =>
      this.logger.warn(`Could not cancel payment link ${id}: ${e?.message}`),
    );
  }

  private async processPaymentLinkEvent(
    body: any,
    event: string,
    eventId: string | undefined,
    rzpSubId: string,
    link: any,
    payment: any,
  ) {
    const subscription: any = await this.subModel.findOne({
      subscriptionId: rzpSubId,
      gateway: 'Razorpay',
    });
    if (!subscription) return { message: 'Subscription not found, event ignored', event };

    const linked = subscription.installments.find(
      (i: any) => i.paymentLinkId === link.id,
    );
    if (event !== 'payment_link.paid') {
      // cancelled / expired / partially_paid: keep the status in step.
      if (linked && !linked.isPaid) linked.paymentLinkStatus = link.status;
      subscription.markModified('installments');
      await subscription.save();
      return { message: 'Payment link status updated', event };
    }
    if (!payment?.id) return { message: 'No payment in event', event };

    const existing: any = await this.paymentModel
      .findOne({ subscriptionRef: subscription._id, paymentId: payment.id, installmentStatus: 'PAID' })
      .lean();
    const amount = Number(payment.amount || 0) / 100;
    const paidAt = payment.created_at ? new Date(payment.created_at * 1000) : new Date();
    // The installment the link was made for; if autopay already paid it, the
    // money is an advance for the next unpaid one.
    const target =
      (existing &&
        subscription.installments.find(
          (i: any) => String(i.paymentRecordId || '') === String(existing._id),
        )) ||
      (linked && !linked.isPaid ? linked : null) ||
      subscription.installments.find((i: any) => !i.isPaid);

    let record = existing;
    let applied = false;
    if (!existing) {
      const financial = await this.financialService.recordSubscriptionPayment({
        gateway: 'razorpay',
        orderId: subscription.orderId?.toString(),
        gatewaySubscriptionId: subscription.subscriptionId,
        subscriptionEntryId: subscription.orderSubscriptionEntryId?.toString(),
        gatewayPaymentId: String(payment.id),
        amount,
        paidAt,
        installmentNo: target?.installmentNo,
      });
      applied = financial.status === 'APPLIED';
      record = await this.paymentModel.create({
        gateway: 'Razorpay',
        subscriptionRef: subscription._id,
        orderId: subscription.orderId,
        orderName: subscription.studentName,
        subscriptionId: subscription.subscriptionId,
        eventType: event,
        paymentId: payment.id,
        paymentType: payment.method,
        paymentStatus: payment.status,
        paymentAmount: amount,
        paymentCurrency: payment.currency,
        paymentRemarks: `Payment link ${link.id}`,
        installmentNo: target?.installmentNo,
        installmentStatus: 'PAID',
        installmentDueDate: target?.dueDate,
        installmentAmount: target?.amount || subscription.installmentAmount,
        studentName: subscription.studentName,
        mobile: subscription.mobile,
        email: subscription.email,
        counselorName: subscription.counselorName,
        subscriptionStatus: subscription.status,
        rawPayload: body,
        eventTime: paidAt,
      });
      subscription.paymentRecords = [...(subscription.paymentRecords || []), record._id];
    }

    if (target && !target.isPaid) {
      target.isPaid = true;
      target.paidAt = paidAt;
      target.paidVia = 'payment_link';
      target.paymentRecordId = record._id;
      target.paymentStatus = payment.status || 'captured';
      target.lastEventType = event;
      target.failedAt = undefined;
      target.failureReason = undefined;
    }
    if (linked) linked.paymentLinkStatus = 'paid';

    subscription.webhookLogs = subscription.webhookLogs || [];
    subscription.webhookLogs.push({
      eventId,
      event,
      receivedAt: new Date(),
      paymentLinkId: link.id,
      paymentId: payment.id,
    });

    // Every installment paid → stop autopay so the student is not charged again.
    const allPaid = subscription.installments.every((i: any) => i.isPaid);
    if (allPaid && !FINISHED_STATES.includes(String(subscription.status).toUpperCase())) {
      try {
        await this.api('post', `/subscriptions/${subscription.subscriptionId}/cancel`, {
          cancel_at_cycle_end: 0,
        });
        subscription.status = 'COMPLETED';
      } catch (e: any) {
        this.logger.error(
          `All installments paid but autopay ${subscription.subscriptionId} could not be cancelled: ${e?.message}`,
        );
      }
    }
    subscription.markModified('installments');
    await subscription.save();
    if (allPaid) {
      await this.financialService.updateSubscriptionEntryStatus(
        { gatewaySubscriptionId: subscription.subscriptionId },
        subscription.status,
      );
    }
    if (applied) await this.notifyPaymentReceived(subscription, target, amount, 'payment link');
    return { message: 'Payment link payment recorded', event };
  }

  /* =======================================================================
     OVERDUE INSTALLMENTS → notify the creator of the order (once each)
     ======================================================================= */

  async notifyOverdueInstallments() {
    const timeZone = getBusinessTimezone();
    const todayStart = startOfDayInTimezone(toDateKey(new Date(), timeZone), timeZone);

    const subs: any[] = await this.subModel
      .find({
        gateway: 'Razorpay',
        replacedAt: null,
        status: { $nin: FINISHED_STATES },
        installments: {
          $elemMatch: {
            isPaid: false,
            dueDate: { $lt: todayStart },
            overdueNotifiedAt: null,
          },
        },
      })
      .select('-webhookLogs')
      .lean();

    let notified = 0;
    for (const sub of subs) {
      const overdue = (sub.installments || []).filter(
        (i: any) =>
          !i.isPaid && !i.overdueNotifiedAt && new Date(i.dueDate) < todayStart,
      );
      if (!overdue.length) continue;

      let recipient = sub.counsellorId?.toString();
      let courseName = '';
      const order: any = await this.orderModel
        .findById(sub.orderId)
        .select('counsellorId courseName')
        .lean();
      recipient = recipient || order?.counsellorId?.toString();
      courseName = order?.courseName || '';
      if (!recipient) continue;

      // Claim first, so a second server / re-run does not notify again.
      const nos = overdue.map((i: any) => i.installmentNo);
      const claim = await this.subModel.updateOne(
        { _id: sub._id },
        { $set: { 'installments.$[i].overdueNotifiedAt': new Date() } },
        {
          arrayFilters: [
            { 'i.installmentNo': { $in: nos }, 'i.overdueNotifiedAt': null },
          ],
        },
      );
      if (!claim.modifiedCount) continue;

      const lines = overdue.map(
        (i: any) =>
          `installment ${i.installmentNo} of ${this.formatAmount(i.amount)} (due ${toDateKey(new Date(i.dueDate), timeZone)})`,
      );
      const notAuthorised = ['CREATED', 'PENDING_AUTH'].includes(
        String(sub.status).toUpperCase(),
      );

      await this.notificationEngine.handleEvent({
        event: NOTIFICATION_EVENT.SUBSCRIPTION_INSTALLMENT_OVERDUE,
        recipients: { userIds: [recipient] },
        title: `Installment overdue – ${sub.studentName}`,
        message:
          `${sub.studentName}${courseName ? ` (${courseName})` : ''} has not paid ${lines.join(', ')}. ` +
          (notAuthorised
            ? 'The autopay mandate was never set up — please call the student and share the payment link.'
            : 'Please call the student and share a payment link for it (Orders → green link button → Get payment link).'),
        entity: { type: NOTIFICATION_ENTITY.PAYMENT, id: sub.orderId.toString() },
        metadata: {
          redirectUrl: '/bd/orders',
          kind: 'subscription-overdue',
          orderId: sub.orderId.toString(),
          razorpaySubscriptionId: sub.subscriptionId,
          authLink: sub.authLink,
          mobile: sub.mobile,
          installments: overdue.map((i: any) => ({
            installmentNo: i.installmentNo,
            amount: i.amount,
            dueDate: i.dueDate,
            failureReason: i.failureReason,
          })),
        },
      });
      notified++;
    }

    this.logger.log(`Overdue installment check: ${notified} notification(s) sent`);
    return { checked: subs.length, notified };
  }

  /* ======================================================================= */

  private addMonths(date: Date, months: number) {
    const d = new Date(date);
    const day = d.getDate();
    d.setMonth(d.getMonth() + months);
    // 31 Jan + 1 month → last day of Feb, not 3 Mar.
    if (d.getDate() !== day) d.setDate(0);
    return d;
  }

  private formatAmount(amount: number) {
    return `₹${Number(amount || 0).toLocaleString('en-IN')}`;
  }
}

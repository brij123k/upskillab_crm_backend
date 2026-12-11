import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, PipelineStage, Types } from 'mongoose';
import { Subscription } from 'src/schema/order_Management/subscription.schema';
import { SubscriptionPayment } from 'src/schema/order_Management/subscription-payment.schema';
import { PERMISSIONS } from 'src/common/constants/permissions.constant';
import { hasPermission, isAdminUser } from 'src/common/utils/has-permission.util';

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Subscriptions page (admin + BD panels).
 *
 * Access: Admin, orders:read_all ("all orders access") or orders:create.
 * Scope:  Admin / orders:read_all → every order; orders:create only → the
 *         orders the user created (Order.counsellorId).
 */
@Injectable()
export class SubscriptionReportService {
  constructor(
    @InjectModel(Subscription.name)
    private readonly subModel: Model<Subscription>,
    @InjectModel(SubscriptionPayment.name)
    private readonly paymentModel: Model<SubscriptionPayment>,
  ) {}

  /** null = every order; otherwise the only counsellor whose orders are visible. */
  scopeFor(user: any): { all: boolean; userId?: Types.ObjectId } {
    const all =
      isAdminUser(user) ||
      !!user?.isSuperAdmin ||
      hasPermission(user, PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.READ_ALL);
    if (all) return { all: true };
    if (!hasPermission(user, PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.CREATE)) {
      throw new ForbiddenException('You do not have access to subscriptions');
    }
    return { all: false, userId: new Types.ObjectId(String(user.userId)) };
  }

  /** Can this user see the subscriptions of an order created by `counsellorId`? */
  canSeeOrder(user: any, counsellorId: any) {
    const scope = this.scopeFor(user);
    return scope.all || String(scope.userId) === String(counsellorId);
  }

  /** Joins the order (creator, course) and applies the scope + creator filter. */
  private orderStages(user: any, query: any): PipelineStage[] {
    const scope = this.scopeFor(user);
    const orderMatch: any = {};
    if (!scope.all) orderMatch['order.counsellorId'] = scope.userId;
    else if (query.counsellorId && Types.ObjectId.isValid(query.counsellorId)) {
      orderMatch['order.counsellorId'] = new Types.ObjectId(String(query.counsellorId));
    }
    return [
      {
        $lookup: {
          from: 'orders',
          localField: 'orderId',
          foreignField: '_id',
          as: 'order',
          pipeline: [
            {
              $project: {
                counsellorId: 1,
                counsellorName: 1,
                courseName: 1,
                studentName: 1,
                finalFee: 1,
                Approved: 1,
              },
            },
          ],
        },
      },
      { $unwind: '$order' },
      ...(Object.keys(orderMatch).length ? [{ $match: orderMatch }] : []),
    ];
  }

  private searchMatch(search?: string) {
    const s = String(search || '').trim();
    if (!s) return null;
    const rx = { $regex: escapeRegex(s), $options: 'i' };
    return {
      $or: [
        { studentName: rx },
        { mobile: rx },
        { email: rx },
        { subscriptionId: rx },
        { 'order.courseName': rx },
        { 'order.counsellorName': rx },
      ],
    };
  }

  private page(query: any) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 20));
    return { page, limit, skip: (page - 1) * limit };
  }

  /* ---------------------------------------------------------------------
     Every installment payment received (Razorpay + legacy Cashfree)
     --------------------------------------------------------------------- */
  async payments(user: any, query: any) {
    const { page, limit, skip } = this.page(query);
    const base: any = {
      $or: [
        { installmentStatus: 'PAID' },
        { eventType: 'SUBSCRIPTION_PAYMENT_SUCCESS' },
      ],
    };
    if (query.gateway === 'Razorpay') base.gateway = 'Razorpay';
    if (query.gateway === 'Cashfree') base.gateway = { $ne: 'Razorpay' };
    const received: any = {};
    if (query.fromDate) received.$gte = new Date(`${query.fromDate}T00:00:00+05:30`);
    if (query.toDate) received.$lte = new Date(`${query.toDate}T23:59:59.999+05:30`);
    if (Object.keys(received).length) base.createdAt = received;

    const search = this.searchMatch(query.search);
    const [res] = await this.paymentModel.aggregate([
      { $match: base },
      ...this.orderStages(user, query),
      ...(search ? [{ $match: search }] : []),
      {
        $facet: {
          data: [
            { $sort: { createdAt: -1 } },
            { $skip: skip },
            { $limit: limit },
            {
              $project: {
                orderId: 1,
                gateway: { $ifNull: ['$gateway', 'Cashfree'] },
                subscriptionId: 1,
                paymentId: { $ifNull: ['$paymentId', '$cfPaymentId'] },
                paymentType: 1,
                paymentStatus: 1,
                amount: { $ifNull: ['$paymentAmount', '$installmentAmount'] },
                installmentNo: 1,
                installmentDueDate: 1,
                receivedAt: { $ifNull: ['$eventTime', '$createdAt'] },
                studentName: { $ifNull: ['$studentName', '$order.studentName'] },
                mobile: 1,
                email: 1,
                courseName: '$order.courseName',
                counsellorId: '$order.counsellorId',
                counsellorName: '$order.counsellorName',
              },
            },
          ],
          totals: [
            {
              $group: {
                _id: null,
                count: { $sum: 1 },
                amount: { $sum: { $ifNull: ['$paymentAmount', '$installmentAmount'] } },
              },
            },
          ],
        },
      },
    ]);
    const totals = res?.totals?.[0] || { count: 0, amount: 0 };
    return {
      data: res?.data || [],
      total: totals.count,
      totalAmount: totals.amount,
      page,
      limit,
      totalPages: Math.ceil(totals.count / limit),
      scope: this.scopeFor(user).all ? 'all' : 'own',
    };
  }

  /* ---------------------------------------------------------------------
     Subscriptions with progress / next due / overdue
     --------------------------------------------------------------------- */
  async subscriptions(user: any, query: any) {
    const { page, limit, skip } = this.page(query);
    const now = new Date();
    const base: any = { replacedAt: null };
    if (query.gateway === 'Razorpay') base.gateway = 'Razorpay';
    if (query.gateway === 'Cashfree') base.gateway = { $ne: 'Razorpay' };
    if (query.status) base.status = String(query.status).toUpperCase();

    const search = this.searchMatch(query.search);
    const unpaid = {
      $filter: { input: '$installments', as: 'i', cond: { $ne: ['$$i.isPaid', true] } },
    };
    const [res] = await this.subModel.aggregate([
      { $match: base },
      ...this.orderStages(user, query),
      ...(search ? [{ $match: search }] : []),
      {
        $addFields: {
          paidInstallments: {
            $size: {
              $filter: { input: '$installments', as: 'i', cond: { $eq: ['$$i.isPaid', true] } },
            },
          },
          receivedAmount: {
            $sum: {
              $map: {
                input: {
                  $filter: { input: '$installments', as: 'i', cond: { $eq: ['$$i.isPaid', true] } },
                },
                as: 'i',
                in: '$$i.amount',
              },
            },
          },
          nextDueDate: { $min: { $map: { input: unpaid, as: 'i', in: '$$i.dueDate' } } },
          overdueInstallments: {
            $size: {
              $filter: {
                input: '$installments',
                as: 'i',
                cond: {
                  $and: [{ $ne: ['$$i.isPaid', true] }, { $lt: ['$$i.dueDate', now] }],
                },
              },
            },
          },
        },
      },
      ...(query.overdue === 'true' ? [{ $match: { overdueInstallments: { $gt: 0 } } }] : []),
      {
        $facet: {
          data: [
            { $sort: { overdueInstallments: -1, createdAt: -1 } },
            { $skip: skip },
            { $limit: limit },
            {
              $project: {
                orderId: 1,
                gateway: { $ifNull: ['$gateway', 'Cashfree'] },
                subscriptionId: 1,
                status: 1,
                authLink: 1,
                studentName: 1,
                mobile: 1,
                email: 1,
                installmentAmount: 1,
                numberOfInstallments: 1,
                paidInstallments: 1,
                receivedAmount: 1,
                nextDueDate: 1,
                overdueInstallments: 1,
                createdAt: 1,
                courseName: '$order.courseName',
                counsellorId: '$order.counsellorId',
                counsellorName: '$order.counsellorName',
              },
            },
          ],
          totals: [
            {
              $group: {
                _id: null,
                count: { $sum: 1 },
                received: { $sum: '$receivedAmount' },
                overdue: { $sum: { $cond: [{ $gt: ['$overdueInstallments', 0] }, 1, 0] } },
              },
            },
          ],
          counsellors: [
            { $group: { _id: '$order.counsellorId', name: { $first: '$order.counsellorName' } } },
            { $sort: { name: 1 } },
          ],
        },
      },
    ]);
    const totals = res?.totals?.[0] || { count: 0, received: 0, overdue: 0 };
    return {
      data: res?.data || [],
      total: totals.count,
      totalReceived: totals.received,
      overdueSubscriptions: totals.overdue,
      counsellors: (res?.counsellors || []).map((c: any) => ({ _id: c._id, name: c.name })),
      page,
      limit,
      totalPages: Math.ceil(totals.count / limit),
      scope: this.scopeFor(user).all ? 'all' : 'own',
    };
  }
}

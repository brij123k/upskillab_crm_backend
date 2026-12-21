import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  Order,
  OrderApprovalStatus,
  OrderStatus,
  OrderType,
  deriveApprovalStatus,
} from 'src/schema/order_Management/order.schema';
import { Profile } from 'src/schema/profile.schema';
import { User } from 'src/schema/user.schema';
import { Role } from 'src/schema/role.schema';
import { UserLogic } from 'src/api/user/user.logic';
import { hasPermission, isAdminUser } from 'src/common/utils/has-permission.util';
import { NotificationEngineService } from 'src/notifications/services/notification-engine.service';
import { NOTIFICATION_EVENT } from 'src/notifications/enums/notification-event.enum';
import { NOTIFICATION_ENTITY } from 'src/notifications/enums/notification-entity.enum';
import { LeadHistoryLogic } from 'src/api/lead_management/lead-history/lead-history.logic';
import { LeadActionType } from 'src/schema/lead_management/lead-history.schema';

const ALL_STATUSES = ['active', 'inactive', 'probation', 'resigned'];

/** Orders waiting for the manager step (also older orders without approvalStatus). */
export const PENDING_MANAGER_FILTER = {
  Approved: { $ne: true },
  managerApproved: { $ne: true },
  status: { $ne: OrderStatus.CANCELLED },
  approvalStatus: { $nin: [OrderApprovalStatus.REJECTED, OrderApprovalStatus.SENT_BACK] },
};
export const PENDING_ADMIN_FILTER = {
  Approved: { $ne: true },
  managerApproved: true,
  status: { $ne: OrderStatus.CANCELLED },
  approvalStatus: { $nin: [OrderApprovalStatus.REJECTED, OrderApprovalStatus.SENT_BACK] },
};

const SUMMARY_FIELDS =
  '_id studentName email mobile courseName orderType finalFee totalFee discount GSTEnabled GSTAmount GSTPercentage counsellorId counsellorName createdBy createdByName punchedFor orderDate createdAt approvalStatus approvalRemarks approvalHistory managerApproved Approved paymentSummary paymentModes paymentMode leadId registrationAmount remarks';

/**
 * Order approval workflow (MOM 2026-12-19, points 22-29):
 *  - every new / corrected order is "Pending Manager Approval";
 *  - the responsible manager (nearest senior of the counsellor with order approve
 *    rights) gets a mandatory pop-up until they Approve, Reject or Send Back;
 *  - reject / send back need remarks and notify the creator;
 *  - admins see every pending approval across teams.
 */
@Injectable()
export class OrderApprovalService {
  private readonly logger = new Logger(OrderApprovalService.name);

  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<Order>,
    @InjectModel(Profile.name) private readonly profileModel: Model<Profile>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectModel(Role.name) private readonly roleModel: Model<Role>,
    private readonly userLogic: UserLogic,
    private readonly notificationEngine: NotificationEngineService,
    private readonly leadHistoryLogic: LeadHistoryLogic,
  ) {}

  /* ------------------------------------------------------------------ */
  /* approver resolution                                                 */
  /* ------------------------------------------------------------------ */

  /** Role permissions of users (cached per call). */
  private async approverInfo(userIds: string[]) {
    const ids = [...new Set(userIds)].filter((id) => Types.ObjectId.isValid(id));
    const users: any[] = ids.length
      ? await this.userModel
          .find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) } })
          .select('_id name status isBlocked role')
          .lean()
      : [];
    const roleIds = [...new Set(users.map((u) => (u.role ? String(u.role) : '')).filter(Boolean))];
    const roles: any[] = roleIds.length
      ? await this.roleModel
          .find({ _id: { $in: roleIds.map((id) => new Types.ObjectId(id)) } })
          .select('_id name permissions isSuperAdmin')
          .lean()
      : [];
    const roleById = new Map(roles.map((r) => [String(r._id), r]));
    const out = new Map<string, { name: string; canApprove: boolean; isAdmin: boolean; active: boolean }>();
    for (const u of users) {
      const role: any = u.role ? roleById.get(String(u.role)) : null;
      const asUser = { roleName: role?.name, permissions: role?.permissions || [] };
      out.set(String(u._id), {
        name: u.name,
        isAdmin: isAdminUser(asUser) || !!role?.isSuperAdmin,
        canApprove: hasPermission(asUser, 'orders', 'approve') || hasPermission(asUser, 'orders', 'manager_approve'),
        active: u.status === 'active' && !u.isBlocked,
      });
    }
    return out;
  }

  /**
   * The manager who must approve an order of this counsellor: the nearest
   * active senior (reporting chain) with order approve rights who did not punch
   * the order. Null when the chain reaches an admin / nobody (admin approves).
   */
  async resolveApprover(counsellorId: string, creatorId?: string): Promise<string | null> {
    const seen = new Set<string>([String(counsellorId)]);
    let current = String(counsellorId);
    for (let depth = 0; depth < 12; depth++) {
      if (!Types.ObjectId.isValid(current)) return null;
      const profile: any = await this.profileModel
        .findOne({ userId: new Types.ObjectId(current) })
        .select('reportingSeniorId')
        .lean();
      const senior = profile?.reportingSeniorId ? String(profile.reportingSeniorId) : '';
      if (!senior || seen.has(senior)) return null;
      seen.add(senior);
      const info = (await this.approverInfo([senior])).get(senior);
      if (info?.isAdmin) return null;
      if (info && info.active && info.canApprove && senior !== String(creatorId || '')) return senior;
      current = senior;
    }
    return null;
  }

  private async subtreeIds(userId: string): Promise<string[]> {
    try {
      const under = await this.userLogic.getUsersUnder({ userId, roleName: 'user' } as any, ALL_STATUSES as any);
      return [...new Set([userId, ...under.map((u: any) => String(u?._id)).filter(Boolean)])];
    } catch {
      return [userId];
    }
  }

  private async adminIds(): Promise<string[]> {
    const roles: any[] = await this.roleModel
      .find({ $or: [{ name: { $regex: '^admin$', $options: 'i' } }, { isSuperAdmin: true }] })
      .select('_id')
      .lean();
    if (!roles.length) return [];
    const ids = roles.map((r) => r._id);
    const users: any[] = await this.userModel
      .find({ role: { $in: [...ids, ...ids.map(String)] }, status: 'active', isBlocked: { $ne: true } } as any)
      .select('_id')
      .lean();
    return users.map((u) => String(u._id));
  }

  /* ------------------------------------------------------------------ */
  /* workflow steps                                                      */
  /* ------------------------------------------------------------------ */

  private historyEntry(action: string, status: OrderApprovalStatus, actor: any, remarks?: string) {
    return {
      action,
      status,
      by: actor?.userId && Types.ObjectId.isValid(String(actor.userId)) ? new Types.ObjectId(String(actor.userId)) : undefined,
      byName: actor?.name || '',
      remarks: remarks || undefined,
      at: new Date(),
    };
  }

  /** New order or corrected (resubmitted) order -> Pending Manager Approval + pop-up for the manager. */
  async onSubmitted(orderId: string, actor: any, resubmitted = false) {
    try {
      const order: any = await this.orderModel.findById(orderId).select(SUMMARY_FIELDS).lean();
      if (!order) return;
      const name = await this.nameOf(actor);
      await this.orderModel.updateOne(
        { _id: orderId },
        {
          $set: { approvalStatus: OrderApprovalStatus.PENDING_MANAGER, ...(resubmitted ? { approvalRemarks: null } : {}) },
          $push: {
            approvalHistory: this.historyEntry(resubmitted ? 'resubmitted' : 'submitted', OrderApprovalStatus.PENDING_MANAGER, { ...actor, name }),
          },
        },
      );
      const approver = await this.resolveApprover(String(order.counsellorId), String(order.createdBy || order.counsellorId));
      const recipients = approver ? [approver] : await this.adminIds();
      await this.notify(recipients, actor, NOTIFICATION_EVENT.ORDER_APPROVAL_REQUIRED, order, {
        title: resubmitted ? 'Corrected order waiting for your approval' : 'New order waiting for your approval',
        message: `${order.studentName} – ${order.courseName || 'course'} (₹${fmt(order.finalFee)}) punched by ${order.createdByName || order.counsellorName || name}.`,
      });
    } catch (e: any) {
      this.logger.error(`onSubmitted failed for ${orderId}: ${e?.message}`);
    }
  }

  async onManagerApproved(orderId: string, actor: any) {
    try {
      const name = await this.nameOf(actor);
      await this.orderModel.updateOne(
        { _id: orderId },
        {
          $set: { approvalStatus: OrderApprovalStatus.PENDING_ADMIN },
          $push: { approvalHistory: this.historyEntry('manager_approved', OrderApprovalStatus.PENDING_ADMIN, { ...actor, name }) },
        },
      );
      const order: any = await this.orderModel.findById(orderId).select(SUMMARY_FIELDS).lean();
      await this.notifyCreator(order, actor, 'Order approved by manager', `${order?.studentName}'s order was approved by ${name} and now waits for admin approval.`);
      await this.logLead(order, actor, 'manager_approved');
    } catch (e: any) {
      this.logger.error(`onManagerApproved failed for ${orderId}: ${e?.message}`);
    }
  }

  async onApproved(orderId: string, actor: any) {
    try {
      const name = await this.nameOf(actor);
      await this.orderModel.updateOne(
        { _id: orderId },
        {
          $set: { approvalStatus: OrderApprovalStatus.APPROVED, approvalRemarks: null },
          $push: { approvalHistory: this.historyEntry('approved', OrderApprovalStatus.APPROVED, { ...actor, name }) },
        },
      );
      const order: any = await this.orderModel.findById(orderId).select(SUMMARY_FIELDS).lean();
      await this.notifyCreator(order, actor, 'Order approved', `${order?.studentName}'s order has been approved by ${name}.`);
      await this.logLead(order, actor, 'approved');
    } catch (e: any) {
      this.logger.error(`onApproved failed for ${orderId}: ${e?.message}`);
    }
  }

  /** Reject or Send Back for correction (remarks required). */
  async decide(orderId: string, action: 'reject' | 'send_back', remarks: string, actor: any) {
    if (!Types.ObjectId.isValid(orderId)) throw new BadRequestException('Invalid order id');
    const text = String(remarks || '').trim();
    if (text.length < 3) throw new BadRequestException('Please write the remarks for the counsellor');
    const order: any = await this.orderModel.findById(orderId).select(SUMMARY_FIELDS).lean();
    if (!order) throw new NotFoundException('Order not found');
    if (order.Approved) throw new BadRequestException('This order is already approved');
    const current = deriveApprovalStatus(order);
    if (current === OrderApprovalStatus.REJECTED || current === OrderApprovalStatus.SENT_BACK) {
      throw new BadRequestException(`This order is already ${current.toLowerCase()}`);
    }
    await this.assertCanDecide(order, actor);

    const status = action === 'reject' ? OrderApprovalStatus.REJECTED : OrderApprovalStatus.SENT_BACK;
    const name = await this.nameOf(actor);
    await this.orderModel.updateOne(
      { _id: orderId, Approved: { $ne: true } },
      {
        $set: {
          approvalStatus: status,
          approvalRemarks: text,
          // the corrected order goes through the manager again
          managerApproved: false,
          managerApprovedBy: null,
          managerApprovedAt: null,
        },
        $push: {
          approvalHistory: this.historyEntry(action === 'reject' ? 'rejected' : 'sent_back', status, { ...actor, name }, text),
          financialAuditLog: {
            action: action === 'reject' ? 'ORDER_REJECTED' : 'ORDER_SENT_BACK',
            entryType: 'order',
            entryId: orderId,
            reason: text,
            performedBy: actor?.userId ? new Types.ObjectId(String(actor.userId)) : undefined,
            source: 'API',
            performedAt: new Date(),
          },
        },
      },
    );
    await this.notifyCreator(
      order,
      actor,
      action === 'reject' ? 'Order rejected' : 'Order sent back for correction',
      `${order.studentName}'s order was ${action === 'reject' ? 'rejected' : 'sent back for correction'} by ${name}. Remarks: ${text}`,
      { remarks: text, decision: status },
    );
    await this.logLead(order, actor, action === 'reject' ? 'rejected' : 'sent_back', text);
    return this.orderModel.findById(orderId).select(SUMMARY_FIELDS).lean();
  }

  /** Admin, or a senior of the counsellor with approve rights who did not punch it. */
  async assertCanDecide(order: any, actor: any) {
    if (isAdminUser(actor) || actor?.isSuperAdmin) return;
    const me = String(actor?.userId || '');
    const can = hasPermission(actor, 'orders', 'approve') || hasPermission(actor, 'orders', 'manager_approve');
    if (!can) throw new ForbiddenException('You do not have permission to decide on orders');
    if (order.managerApproved) throw new ForbiddenException('This order already has the manager approval; only an admin can decide now');
    if (String(order.counsellorId) === me || String(order.createdBy || '') === me) {
      throw new ForbiddenException('You cannot decide on an order you punched or that is credited to you');
    }
    const team = await this.subtreeIds(me);
    if (!team.includes(String(order.counsellorId))) throw new ForbiddenException('Only a senior of the counsellor can decide');
  }

  /* ------------------------------------------------------------------ */
  /* queues                                                              */
  /* ------------------------------------------------------------------ */

  /**
   * Orders the logged-in user must act on now (the mandatory pop-up).
   * Managers: orders of their team whose responsible approver is them.
   * Admins: not blocked by a pop-up (they use the Pending Approvals page), so
   * the list is returned with blocking=false.
   */
  async mine(actor: any) {
    const me = String(actor?.userId || '');
    if (isAdminUser(actor) || actor?.isSuperAdmin) {
      const orders = await this.orderModel.find(PENDING_ADMIN_FILTER).select(SUMMARY_FIELDS).sort({ createdAt: 1 }).limit(100).lean();
      return { blocking: false, role: 'admin', orders: orders.map(withStatus) };
    }
    const can = hasPermission(actor, 'orders', 'approve') || hasPermission(actor, 'orders', 'manager_approve');
    if (!can) return { blocking: false, role: 'none', orders: [] };
    const team = (await this.subtreeIds(me)).filter((id) => id !== me);
    if (!team.length) return { blocking: true, role: 'manager', orders: [] };
    const candidates: any[] = await this.orderModel
      .find({
        ...PENDING_MANAGER_FILTER,
        counsellorId: { $in: [...team, ...team.filter(Types.ObjectId.isValid).map((id) => new Types.ObjectId(id))] },
      })
      .select(SUMMARY_FIELDS)
      .sort({ createdAt: 1 })
      .limit(200)
      .lean();
    const cache = new Map<string, string | null>();
    const mineOnly: any[] = [];
    for (const o of candidates) {
      if (String(o.createdBy || '') === me) continue;
      const key = `${o.counsellorId}|${o.createdBy || ''}`;
      if (!cache.has(key)) cache.set(key, await this.resolveApprover(String(o.counsellorId), String(o.createdBy || o.counsellorId)));
      if (cache.get(key) === me) mineOnly.push(o);
    }
    return { blocking: true, role: 'manager', orders: mineOnly.map(withStatus) };
  }

  /** Pending approvals across teams (admins: all; seniors: their team). */
  async list(query: any, actor: any) {
    const filter: any = { status: { $ne: OrderStatus.CANCELLED } };
    const wanted = String(query?.approvalStatus || 'pending');
    if (wanted === 'pending') {
      filter.Approved = { $ne: true };
      filter.approvalStatus = { $nin: [OrderApprovalStatus.REJECTED, OrderApprovalStatus.SENT_BACK] };
    } else if (wanted === OrderApprovalStatus.PENDING_MANAGER) {
      Object.assign(filter, PENDING_MANAGER_FILTER);
    } else if (wanted === OrderApprovalStatus.PENDING_ADMIN) {
      Object.assign(filter, PENDING_ADMIN_FILTER);
    } else if (wanted === OrderApprovalStatus.APPROVED) {
      filter.Approved = true;
    } else if (wanted !== 'all') {
      filter.approvalStatus = wanted;
      filter.Approved = { $ne: true };
    }
    let scope: string[] | null = null;
    if (!isAdminUser(actor) && !actor?.isSuperAdmin) scope = await this.subtreeIds(String(actor?.userId));
    if (query?.counsellorId) {
      const id = String(query.counsellorId);
      const ids = query?.team === 'true' ? await this.subtreeIds(id) : [id];
      scope = scope ? ids.filter((x) => scope!.includes(x)) : ids;
    }
    if (scope) filter.counsellorId = { $in: [...scope, ...scope.filter(Types.ObjectId.isValid).map((id) => new Types.ObjectId(id))] };
    if (query?.orderType === OrderType.REGISTRATION) filter.orderType = OrderType.REGISTRATION;
    else if (query?.orderType === OrderType.ADMISSION) filter.orderType = { $ne: OrderType.REGISTRATION };
    if (query?.from || query?.to) {
      filter.createdAt = {};
      if (query.from) filter.createdAt.$gte = new Date(`${query.from}T00:00:00+05:30`);
      if (query.to) filter.createdAt.$lte = new Date(`${query.to}T23:59:59.999+05:30`);
    }
    if (query?.search) {
      const rx = { $regex: String(query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
      filter.$or = [{ studentName: rx }, { email: rx }, { mobile: rx }, { counsellorName: rx }, { courseName: rx }];
    }
    const orders: any[] = await this.orderModel.find(filter).select(SUMMARY_FIELDS).sort({ createdAt: -1 }).limit(500).lean();

    // who is it waiting for
    const cache = new Map<string, string | null>();
    const approverIds = new Set<string>();
    for (const o of orders) {
      if (deriveApprovalStatus(o) !== OrderApprovalStatus.PENDING_MANAGER) continue;
      const key = `${o.counsellorId}|${o.createdBy || ''}`;
      if (!cache.has(key)) cache.set(key, await this.resolveApprover(String(o.counsellorId), String(o.createdBy || o.counsellorId)));
      const a = cache.get(key);
      if (a) approverIds.add(a);
    }
    const names = await this.approverInfo([...approverIds]);
    const now = Date.now();
    const rows = orders.map((o) => {
      const s = deriveApprovalStatus(o);
      const approver = s === OrderApprovalStatus.PENDING_MANAGER ? cache.get(`${o.counsellorId}|${o.createdBy || ''}`) : null;
      return {
        ...o,
        approvalStatus: s,
        waitingFor:
          s === OrderApprovalStatus.PENDING_MANAGER
            ? approver
              ? names.get(approver)?.name || 'Manager'
              : 'Admin (no manager in chain)'
            : s === OrderApprovalStatus.PENDING_ADMIN
              ? 'Admin'
              : s === OrderApprovalStatus.APPROVED
                ? '-'
                : o.counsellorName || 'Counsellor',
        ageHours: Math.round((now - new Date(o.createdAt).getTime()) / 36e5),
      };
    });
    const count = (st: string) => rows.filter((r) => r.approvalStatus === st).length;
    return {
      orders: rows,
      summary: {
        pendingManager: count(OrderApprovalStatus.PENDING_MANAGER),
        pendingAdmin: count(OrderApprovalStatus.PENDING_ADMIN),
        sentBack: count(OrderApprovalStatus.SENT_BACK),
        rejected: count(OrderApprovalStatus.REJECTED),
        approved: count(OrderApprovalStatus.APPROVED),
      },
    };
  }

  /* ------------------------------------------------------------------ */

  private async nameOf(actor: any): Promise<string> {
    if (actor?.name) return actor.name;
    if (!actor?.userId || !Types.ObjectId.isValid(String(actor.userId))) return 'User';
    const u: any = await this.userModel.findById(actor.userId).select('name').lean();
    return u?.name || 'User';
  }

  private async notifyCreator(order: any, actor: any, title: string, message: string, extra: any = {}) {
    if (!order) return;
    const ids = [order.counsellorId, order.createdBy].filter(Boolean).map(String);
    await this.notify(ids.filter((id) => id !== String(actor?.userId || '')), actor, NOTIFICATION_EVENT.ORDER_APPROVAL_DECISION, order, { title, message }, extra);
  }

  private async notify(userIds: string[], actor: any, event: NOTIFICATION_EVENT, order: any, text: { title: string; message: string }, extra: any = {}) {
    const ids = [...new Set(userIds.filter((id) => Types.ObjectId.isValid(id)))];
    if (!ids.length) return;
    try {
      await this.notificationEngine.handleEvent({
        event,
        actorId: actor?.userId && Types.ObjectId.isValid(String(actor.userId)) ? String(actor.userId) : undefined,
        recipients: { userIds: ids },
        title: text.title,
        message: text.message,
        entity: { type: NOTIFICATION_ENTITY.ORDER, id: String(order._id) },
        metadata: { redirectUrl: 'orders', orderId: String(order._id), kind: 'order-approval', ...extra },
      });
    } catch (e: any) {
      this.logger.warn(`Order notification failed: ${e?.message}`);
    }
  }

  private async logLead(order: any, actor: any, event: string, remarks?: string) {
    try {
      if (!order?.leadId || !actor?.userId) return;
      await this.leadHistoryLogic.log({
        leadId: String(order.leadId),
        actionType: LeadActionType.ORDER_LOG,
        actionBy: String(actor.userId),
        changes: {
          event,
          orderId: String(order._id),
          orderType: order.orderType || OrderType.ADMISSION,
          studentName: order.studentName,
          courseName: order.courseName,
          finalFee: order.finalFee,
          amountReceived: order.paymentSummary?.actualReceivedRevenue ?? 0,
          counsellorName: order.counsellorName,
          ...(remarks ? { remarks } : {}),
        },
      } as any);
    } catch {
      /* informational */
    }
  }
}

const fmt = (n: any) => (Number(n) || 0).toLocaleString('en-IN');
const withStatus = (o: any) => ({ ...o, approvalStatus: deriveApprovalStatus(o) });

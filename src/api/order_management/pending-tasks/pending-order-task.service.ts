import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Lead } from 'src/schema/lead_management/lead.schema';
import { Order, OrderApprovalStatus, OrderStatus, OrderType } from 'src/schema/order_Management/order.schema';
import { PendingOrderStage, PendingOrderTask } from 'src/schema/order_Management/pending-order-task.schema';
import { User } from 'src/schema/user.schema';
import { UserLogic } from 'src/api/user/user.logic';
import { isAdminUser } from 'src/common/utils/has-permission.util';

export const REGISTRATION_DONE_STAGE = 'Registration Done';
export const ADMISSION_DONE_STAGE = 'Admission Done';

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * "Order not punched yet" tasks (MOM 2026-12-19, points 16-21).
 *  - A lead moved to Registration Done / Admission Done without a matching order
 *    opens a task for the person who moved it.
 *  - That person sees a mandatory pop-up (every login) until the order exists.
 *  - Creating / converting the order closes the task automatically.
 *  - Admins see every open task; seniors see their team's.
 */
@Injectable()
export class PendingOrderTaskService {
  private readonly logger = new Logger(PendingOrderTaskService.name);

  constructor(
    @InjectModel(PendingOrderTask.name) private readonly taskModel: Model<PendingOrderTask>,
    @InjectModel(Order.name) private readonly orderModel: Model<Order>,
    @InjectModel(Lead.name) private readonly leadModel: Model<Lead>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    private readonly userLogic: UserLogic,
  ) {}

  /** Orders (not cancelled / rejected) that belong to this lead. */
  private async ordersOfLead(lead: any): Promise<any[]> {
    const or: any[] = [];
    if (lead?.leadId) or.push({ leadId: Number(lead.leadId) });
    const phone = String(lead?.phone || '').replace(/\D/g, '').slice(-10);
    if (phone.length === 10) or.push({ mobile: { $regex: `${phone}$` } });
    const email = String(lead?.email || '').trim();
    if (email) or.push({ email: { $regex: `^${escapeRegex(email)}$`, $options: 'i' } });
    if (!or.length) return [];
    return this.orderModel
      .find({ $or: or, status: { $ne: OrderStatus.CANCELLED }, approvalStatus: { $ne: OrderApprovalStatus.REJECTED } })
      .select('_id orderType')
      .lean();
  }

  /**
   * Called after every lead stage change. Never throws (the stage change must
   * not fail because of the task).
   */
  async onStageChanged(leadRef: any, stageName: string, userId: string | undefined, via = 'manual') {
    try {
      const wanted =
        stageName === REGISTRATION_DONE_STAGE
          ? PendingOrderStage.REGISTRATION
          : stageName === ADMISSION_DONE_STAGE
            ? PendingOrderStage.ADMISSION
            : null;
      if (!wanted || !userId || !Types.ObjectId.isValid(String(userId))) return;
      const lead: any =
        leadRef && leadRef._id && leadRef.leadId
          ? leadRef
          : await this.leadModel.findById(leadRef).select('_id leadId name phone email').lean();
      if (!lead?.leadId) return;

      const orders = await this.ordersOfLead(lead);
      const hasAdmission = orders.some((o) => (o.orderType || OrderType.ADMISSION) === OrderType.ADMISSION);
      if (hasAdmission) return; // every stage is covered
      if (wanted === PendingOrderStage.REGISTRATION && orders.length) return; // registration exists

      // Admission Done replaces an open "registration" task.
      if (wanted === PendingOrderStage.ADMISSION) {
        await this.taskModel.updateMany(
          { leadId: lead.leadId, stage: PendingOrderStage.REGISTRATION, status: 'open' },
          { $set: { status: 'cancelled', resolvedAt: new Date(), resolvedNote: 'Lead moved to Admission Done' } },
        );
      }
      const exists = await this.taskModel.exists({ leadId: lead.leadId, stage: wanted, status: 'open' });
      if (exists) return;
      const user: any = await this.userModel.findById(userId).select('name').lean();
      await this.taskModel.create({
        lead: lead._id,
        leadId: lead.leadId,
        leadName: lead.name,
        leadPhone: lead.phone,
        leadEmail: lead.email,
        stage: wanted,
        userId: new Types.ObjectId(String(userId)),
        userName: user?.name || '',
        via,
        status: 'open',
      });
    } catch (e: any) {
      this.logger.error(`Pending order task failed: ${e?.message}`);
    }
  }

  /** Close the open tasks this order covers. Never throws. */
  async resolveForOrder(order: any) {
    try {
      if (!order) return;
      const or: any[] = [];
      if (order.leadId) or.push({ leadId: Number(order.leadId) });
      const phone = String(order.mobile || '').replace(/\D/g, '').slice(-10);
      if (phone.length === 10) or.push({ leadPhone: { $regex: `${phone}$` } });
      const email = String(order.email || '').trim();
      if (email) or.push({ leadEmail: { $regex: `^${escapeRegex(email)}$`, $options: 'i' } });
      if (!or.length) return;
      const isAdmission = (order.orderType || OrderType.ADMISSION) === OrderType.ADMISSION;
      await this.taskModel.updateMany(
        {
          status: 'open',
          $or: or,
          ...(isAdmission ? {} : { stage: PendingOrderStage.REGISTRATION }),
        },
        { $set: { status: 'done', orderId: order._id, resolvedAt: new Date(), resolvedNote: 'Order created' } },
      );
    } catch (e: any) {
      this.logger.error(`Pending order task resolve failed: ${e?.message}`);
    }
  }

  /** Open tasks of the logged-in user (the mandatory pop-up). */
  async mine(user: any) {
    const userId = String(user?.userId || '');
    if (!Types.ObjectId.isValid(userId)) return { tasks: [] };
    const tasks = await this.taskModel
      .find({ userId: new Types.ObjectId(userId), status: 'open' })
      .sort({ createdAt: 1 })
      .lean();
    // Safety net: close tasks whose order was created some other way.
    const open: any[] = [];
    for (const t of tasks) {
      const orders = await this.ordersOfLead({ leadId: t.leadId, phone: t.leadPhone, email: t.leadEmail });
      const covered =
        orders.some((o) => (o.orderType || OrderType.ADMISSION) === OrderType.ADMISSION) ||
        (t.stage === PendingOrderStage.REGISTRATION && orders.length > 0);
      if (covered) {
        await this.taskModel.updateOne(
          { _id: t._id },
          { $set: { status: 'done', orderId: orders[0]?._id, resolvedAt: new Date(), resolvedNote: 'Order found' } },
        );
      } else {
        open.push(t);
      }
    }
    return { tasks: open };
  }

  /** Admin: every task; others: own + team. Filters: status, userId, stage, from, to, search. */
  async list(query: any, user: any) {
    const filter: any = {};
    const status = String(query?.status || 'open');
    if (status !== 'all') filter.status = status;
    if (query?.stage) filter.stage = query.stage;
    if (!isAdminUser(user) && !user?.isSuperAdmin) {
      const ids = await this.teamIds(String(user?.userId));
      filter.userId = { $in: ids.map((id) => new Types.ObjectId(id)) };
    }
    if (query?.userId && Types.ObjectId.isValid(String(query.userId))) {
      const wanted = String(query.userId);
      if (filter.userId && !filter.userId.$in.some((id: any) => String(id) === wanted)) {
        filter.userId = { $in: [] };
      } else {
        filter.userId = new Types.ObjectId(wanted);
      }
    }
    if (query?.from || query?.to) {
      filter.createdAt = {};
      if (query.from) filter.createdAt.$gte = new Date(`${query.from}T00:00:00+05:30`);
      if (query.to) filter.createdAt.$lte = new Date(`${query.to}T23:59:59.999+05:30`);
    }
    if (query?.search) {
      const rx = { $regex: escapeRegex(String(query.search).trim()), $options: 'i' };
      const n = Number(query.search);
      filter.$or = [{ leadName: rx }, { leadPhone: rx }, { leadEmail: rx }, { userName: rx }, ...(Number.isFinite(n) ? [{ leadId: n }] : [])];
    }
    const tasks = await this.taskModel.find(filter).sort({ createdAt: -1 }).limit(1000).lean();
    const now = Date.now();
    return {
      tasks: tasks.map((t: any) => ({ ...t, ageHours: Math.round((now - new Date(t.createdAt).getTime()) / 36e5) })),
      summary: {
        open: tasks.filter((t: any) => t.status === 'open').length,
        registration: tasks.filter((t: any) => t.status === 'open' && t.stage === PendingOrderStage.REGISTRATION).length,
        admission: tasks.filter((t: any) => t.status === 'open' && t.stage === PendingOrderStage.ADMISSION).length,
      },
    };
  }

  /** Admin / senior closes a task that needs no order (reason required). */
  async cancel(id: string, reason: string, user: any) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid task id');
    if (!String(reason || '').trim()) throw new BadRequestException('A reason is required');
    const task: any = await this.taskModel.findById(id).lean();
    if (!task) throw new NotFoundException('Task not found');
    if (!isAdminUser(user) && !user?.isSuperAdmin) {
      const me = String(user?.userId);
      if (String(task.userId) === me) throw new ForbiddenException('Your senior or an admin must close this task');
      const ids = await this.teamIds(me);
      if (!ids.includes(String(task.userId))) throw new ForbiddenException('This task is not in your team');
    }
    await this.taskModel.updateOne(
      { _id: id, status: 'open' },
      { $set: { status: 'cancelled', resolvedAt: new Date(), resolvedNote: `Closed by ${user?.name || 'manager'}: ${String(reason).trim()}` } },
    );
    return { ok: true };
  }

  private async teamIds(userId: string): Promise<string[]> {
    try {
      const under = await this.userLogic.getUsersUnder({ userId, roleName: 'user' } as any, ['active', 'inactive', 'probation', 'resigned'] as any);
      return [...new Set([userId, ...under.map((u: any) => String(u?._id)).filter(Boolean)])];
    } catch {
      return [userId];
    }
  }
}

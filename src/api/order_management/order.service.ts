import { containsRegex, buildDateCondition } from 'src/common/utils/filter.util';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { hasPermission, isAdminUser } from 'src/common/utils/has-permission.util';
import { PERMISSIONS } from 'src/common/constants/permissions.constant';
import { RazorpaySubscriptionService } from './razorpay/razorpay-subscription.service';
import { OrderInvoiceService } from './invoice/order-invoice.service';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Order, OrderApprovalStatus, OrderPunchedFor, OrderStatus, OrderType, deriveApprovalStatus } from 'src/schema/order_Management/order.schema';
import { OrderApprovalService } from './approval/order-approval.service';
import { PendingOrderTaskService } from './pending-tasks/pending-order-task.service';
import { LeadHistoryLogic } from '../lead_management/lead-history/lead-history.logic';
import { LeadActionType } from 'src/schema/lead_management/lead-history.schema';
import { CreateOrderDto, UpdateOrderDto } from 'src/dto/order_management/create-order.dto';
import { Pool } from 'src/schema/Pool.schema';
import { LoanEmi } from 'src/schema/order_Management/loan-emi.schema';
import { Subscription } from 'src/schema/order_Management/subscription.schema';
import { UserLogic } from '../user/user.logic';
import { EmailService } from 'src/common/services/email.service';
import { UserActivityLogic } from '../user-activity/user-activity.logic';
import { Lead } from 'src/schema/lead_management/lead.schema';
import { CallLog } from 'src/schema/call-log.schema';
import { Role } from 'src/schema/role.schema';
import { User, UserStatus } from 'src/schema/user.schema';
import { LeadStage } from 'src/schema/lead_management/lead-stage.schema';
import { LeadStageHistory } from 'src/schema/lead_management/LeadStageHistory.schema';
import {
  OrderFinancialService,
  PROTECTED_ORDER_KEYS,
} from './financial/order-financial.service';
import {
  buildActualRevenueExpression,
  buildRevenueAddFields,
  buildUnrealisedRevenueExpression,
  calculateActualRevenue,
  getBusinessTimezone,
  getServerTimezone,
  hasActualRevenueMatch,
  hasLegacyFinancialInput,
  hasV2FinancialInput,
  recalculateOrderFinancials,
  startOfDayInTimezone,
  toDateKey,
  toMoney,
} from './financial/order-financial.util';

/** Request keys describing payment sources (never written directly). */
const ORDER_PAYMENT_INPUT_KEYS = [
  'lumpsumPayments',
  'loans',
  'subscriptions',
  'credits',
  'lumpsumDetails',
  'loanDetails',
  'subscriptionDetails',
  'paymentMode',
];

/** Order stage fields set only by the service (never copied from the request). */
const ORDER_STAGE_KEYS = [
  'orderType',
  'registrationAmount',
  'registrationDate',
  'registrationPaymentMode',
  'admissionDate',
  'admissionPaymentDate',
  'admissionPaymentMode',
  'leadId',
];

/** Approval / ownership fields set only by the service. */
const ORDER_WORKFLOW_KEYS = [
  'approvalStatus',
  'approvalRemarks',
  'approvalHistory',
  'createdBy',
  'createdByName',
  'punchedFor',
  'receiptNo',
  'managerApproved',
  'managerApprovedBy',
  'managerApprovedAt',
  'approvedAt',
  'registrationApproval',
  'invoiceNumber',
  'invoiceSentAt',
  'lms',
];

const COMPANY_COUNSELLOR_NAME = 'Upskillab (Company)';

/** Day number (yyyymmdd in India time) for date-only comparisons. */
const dayKey = (v: any): number | null => {
  if (!v) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  const s = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  return Number(s.replace(/-/g, ''));
};
/** Lead history titles of order events. */
const ORDER_EVENT_TITLE: Record<string, string> = {
  registration: 'Order punched – Registration Done',
  admission: 'Order punched – Admission Done',
  converted: 'Order punched – Admission Done (registration completed)',
  updated: 'Order updated',
};

const cleanMode = (v: any): string | undefined => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s || undefined;
};

const showDay = (v: any) =>
  new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

/**
 * Final fee is always worked out on the server (MOM: the amount must not change
 * between the form and the saved order): totalFee - discount (+ GST when enabled).
 * The finalFee sent by the form must match it (with or without the GST part,
 * for older clients) or the order is refused.
 */
export const DEFAULT_GST_PERCENTAGE = 18;

/**
 * Final fee is always worked out on the server: (totalFee - discount) + GST.
 * GST is entered as a percentage (default 18%); the amount is calculated here
 * and both are stored. An old client that sends only GSTAmount keeps that amount
 * (its percentage is derived from it).
 */
export function computeOrderFees(dto: {
  totalFee?: any;
  discount?: any;
  GSTEnabled?: any;
  GSTAmount?: any;
  GSTPercentage?: any;
  finalFee?: any;
}) {
  const totalFee = toMoney(dto.totalFee);
  const discount = toMoney(dto.discount);
  if (!(totalFee > 0)) throw new BadRequestException('Total fee must be greater than 0');
  if (discount < 0) throw new BadRequestException('Discount cannot be negative');
  if (discount - totalFee > 0.009) throw new BadRequestException('Discount cannot be more than the total fee');
  const base = toMoney(totalFee - discount);
  let gst = 0;
  let gstPercentage = 0;
  if (dto.GSTEnabled) {
    const pctSent = dto.GSTPercentage !== undefined && dto.GSTPercentage !== null && dto.GSTPercentage !== '';
    const amountSent = dto.GSTAmount !== undefined && dto.GSTAmount !== null && dto.GSTAmount !== '';
    if (pctSent || !amountSent) {
      gstPercentage = pctSent ? Number(dto.GSTPercentage) : DEFAULT_GST_PERCENTAGE;
      if (!Number.isFinite(gstPercentage) || gstPercentage < 0 || gstPercentage > 100) {
        throw new BadRequestException('GST percentage must be between 0 and 100');
      }
      gst = toMoney((base * gstPercentage) / 100);
    } else {
      gst = toMoney(dto.GSTAmount);
      if (gst < 0) throw new BadRequestException('GST amount cannot be negative');
      gstPercentage = base > 0 ? Math.round((gst / base) * 10000) / 100 : 0;
    }
  }
  const finalFee = toMoney(base + gst);
  if (dto.finalFee !== undefined && dto.finalFee !== null && dto.finalFee !== '') {
    const sent = toMoney(dto.finalFee);
    if (Math.abs(sent - finalFee) > 1 && Math.abs(sent - base) > 1) {
      throw new BadRequestException(
        `Final fee mismatch: total fee ${totalFee} - discount ${discount}${gst ? ` + GST ${gstPercentage}% (${gst})` : ''} = ${finalFee}, but ${sent} was sent. Please refresh the form and try again.`,
      );
    }
  }
  return { totalFee, discount, base, gst, gstPercentage, finalFee };
}

@Injectable()
export class OrderService {
  constructor(
    @InjectModel(Order.name) private orderModel: Model<Order>,
    @InjectModel(Pool.name) private poolModel: Model<Pool>,
    @InjectModel(LoanEmi.name) private emiModel: Model<LoanEmi>,
    @InjectModel(Subscription.name) private subscriptionModel: Model<Subscription>,
    @InjectModel(Lead.name) private readonly leadModel: Model<Lead>,
    @InjectModel(CallLog.name) private readonly callLogModel: Model<CallLog>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectModel(Role.name) private readonly roleModel: Model<Role>,
    @InjectModel(LeadStage.name)
    private readonly leadStageModel: Model<LeadStage>,
    @InjectModel(LeadStageHistory.name)
    private readonly leadStageHistoryModel: Model<LeadStageHistory>,
    private readonly userLogic: UserLogic,
    private readonly emailService: EmailService,
    private readonly userActivityLogic: UserActivityLogic,
    private readonly financialService: OrderFinancialService,
    private readonly invoiceService: OrderInvoiceService,
    private readonly leadHistoryLogic: LeadHistoryLogic,
    private readonly razorpay: RazorpaySubscriptionService,
    private readonly approvals: OrderApprovalService,
    private readonly pendingTasks: PendingOrderTaskService,
  ) { }

  /**
   * EMI dates cannot be before the order date or the loan date (MOM point 8).
   */
  /**
   * Loan dates (MOM 2026-12-19 + 2026-12-20):
   *  - first EMI date: not before the order date or the loan date;
   *  - disbursement date: on / after the loan date and before the first EMI date.
   * Edits send only changed fields, so each loan is merged with the saved one
   * (by _id). A saved loan is checked only when one of its dates changes, so an
   * old order with odd dates can still be edited otherwise.
   */
  private assertLoanDates(loans: any[] | undefined, orderDate: any, savedLoans: any[] = []) {
    if (!Array.isArray(loans)) return;
    const orderDay = dayKey(orderDate || new Date());
    const saved = new Map((savedLoans || []).map((l: any) => [String(l?._id), l]));
    const DATE_KEYS = ['loanDate', 'firstEmiDate', 'disbursementDate'];
    loans.forEach((input: any, i: number) => {
      if (!input) return;
      const before: any = input._id ? saved.get(String(input._id)) : undefined;
      if (before) {
        const changed = DATE_KEYS.some(
          (k) => Object.prototype.hasOwnProperty.call(input, k) && dayKey(input[k]) !== dayKey(before[k]),
        );
        if (!changed) return;
      }
      const l = { ...(before || {}), ...input };
      if (l.disbursementStatus === 'Cancelled') return;
      const label = loans.length > 1 ? `Loan #${i + 1}` : 'Loan';
      const emi = dayKey(l.firstEmiDate);
      const loanDay = dayKey(l.loanDate);
      const disb = dayKey(l.disbursementDate);
      if (emi !== null && orderDay !== null && emi < orderDay) {
        throw new BadRequestException(`${label}: the first EMI date (${showDay(l.firstEmiDate)}) cannot be before the order date (${showDay(orderDate || new Date())})`);
      }
      if (emi !== null && loanDay !== null && emi < loanDay) {
        throw new BadRequestException(`${label}: the first EMI date (${showDay(l.firstEmiDate)}) cannot be before the loan date (${showDay(l.loanDate)})`);
      }
      if (disb !== null && loanDay !== null && disb < loanDay) {
        throw new BadRequestException(`${label}: the disbursement date (${showDay(l.disbursementDate)}) cannot be before the loan date (${showDay(l.loanDate)})`);
      }
      if (disb !== null && emi !== null && disb >= emi) {
        throw new BadRequestException(`${label}: the disbursement date (${showDay(l.disbursementDate)}) must be before the first EMI date (${showDay(l.firstEmiDate)})`);
      }
    });
  }

  /**
   * Who the order is credited to (MOM point 6). A manager (anyone with people
   * under them) may punch for a subordinate or for the company.
   */
  /**
   * The registration part of an order is frozen for everyone (admins too) once it
   * becomes the admission: while converting it, and on every later edit.
   */
  private isRegistrationFrozenForAll(existing: any, nextOrderType?: any): boolean {
    if (!(toMoney(existing?.registrationAmount) > 0)) return false;
    const wasRegistration = existing?.orderType === OrderType.REGISTRATION;
    const becomesAdmission = nextOrderType === OrderType.ADMISSION;
    return (wasRegistration && becomesAdmission) || existing?.orderType === OrderType.ADMISSION;
  }

  /** Date / mode of the money paid at admission: the first lumpsum that received money. */
  private admissionPaymentOf(lumpsums: any[], orderDate?: any): { admissionPaymentDate?: Date; admissionPaymentMode?: string } {
    const paid = (lumpsums || []).find((e: any) => toMoney(e?.amountReceived) > 0);
    if (!paid) return {};
    return {
      admissionPaymentDate: paid.paymentDate ? new Date(paid.paymentDate) : orderDate ? new Date(orderDate) : new Date(),
      admissionPaymentMode: cleanMode(paid.paymentMode),
    };
  }

  /** "Punch this order for" someone else / the company: admin or orders:create_for_others only. */
  private canPunchForOthers(user: any): boolean {
    return (
      isAdminUser(user) ||
      !!user?.isSuperAdmin ||
      hasPermission(user, PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.CREATE_FOR_OTHERS)
    );
  }

  private async resolveOrderOwner(dto: any, creator: any, actor?: any) {
    const creatorId = String(creator._id);
    const punchedFor: OrderPunchedFor =
      dto?.punchedFor === OrderPunchedFor.SUBORDINATE
        ? OrderPunchedFor.SUBORDINATE
        : dto?.punchedFor === OrderPunchedFor.COMPANY
          ? OrderPunchedFor.COMPANY
          : OrderPunchedFor.SELF;
    if (punchedFor === OrderPunchedFor.SELF) {
      return { counsellorId: creatorId, counsellorName: creator.name, punchedFor };
    }
    if (!this.canPunchForOthers(actor)) {
      throw new ForbiddenException(
        'You do not have permission to punch orders for others. Ask an admin for "Punch Orders for Others".',
      );
    }
    if (punchedFor === OrderPunchedFor.COMPANY) {
      return { counsellorId: creatorId, counsellorName: COMPANY_COUNSELLOR_NAME, punchedFor };
    }
    const subId = String(dto?.counsellorId || '');
    if (!Types.ObjectId.isValid(subId) || subId === creatorId) {
      throw new BadRequestException('Select the team member this order is for');
    }
    const sub: any = await this.userModel.findById(subId).select('name status isBlocked').lean();
    if (!sub) throw new BadRequestException('Selected counsellor not found');
    if (sub.isBlocked || !['active', 'probation'].includes(String(sub.status || ''))) {
      throw new BadRequestException(`${sub.name || 'This user'} is not active, so an order cannot be punched for them`);
    }
    return { counsellorId: subId, counsellorName: sub.name, punchedFor };
  }

  /** "Punch this order for" options of the create form (admin / orders:create_for_others only). */
  async punchOptions(user: any) {
    const me = String(user?.userId || '');
    if (!this.canPunchForOthers(user)) {
      return { canPunchForOthers: false, companyName: COMPANY_COUNSELLOR_NAME, members: [] };
    }
    const users: any[] = await this.userModel
      .find({ status: { $in: ['active', 'probation'] }, isBlocked: { $ne: true } })
      .select('_id name email employeeId')
      .sort({ name: 1 })
      .lean();
    const members = users.filter((u) => String(u._id) !== me);
    return {
      canPunchForOthers: true,
      companyName: COMPANY_COUNSELLOR_NAME,
      members: members.map((u) => ({ _id: String(u._id), name: u.name, email: u.email, employeeId: u.employeeId })),
    };
  }

  private resolveLevel(level: any): number | null {
    if (level === undefined || level === null || String(level).trim() === '') {
      return 1;
    }

    const levelNumber = Number(level);
    return Number.isNaN(levelNumber) ? null : levelNumber;
  }

  private async getRoleIdsByLevel(level: any): Promise<Types.ObjectId[]> {
    const levelNumber = this.resolveLevel(level);
    if (levelNumber === null) return [];

    const roles = await this.roleModel.find({ level: levelNumber }).select('_id').lean();
    return roles.map((role) => role._id);
  }

  private async getUserIdsByRoleLevel(level: any): Promise<Types.ObjectId[]> {
    const roleIds = await this.getRoleIdsByLevel(level);
    if (!roleIds.length) return [];

    const roleIdStrings = roleIds.map((roleId) => roleId.toString());

    const users = await this.userModel.aggregate([
      {
        $addFields: {
          normalizedRoleId: {
            $convert: {
              input: '$role',
              to: 'string',
              onError: null,
              onNull: null,
            },
          },
        },
      },
      {
        $match: {
          status: UserStatus.ACTIVE,
          isBlocked: false,
          $or: [
            { role: { $in: roleIds } },
            { normalizedRoleId: { $in: roleIdStrings } },
          ],
        },
      },
      {
        $project: {
          _id: 1,
        },
      },
    ]);

    return users.map((user) => user._id);
  }

  private async getUserAndSubordinateIds(userId: string): Promise<string[]> {
    try {
      const users = await this.userLogic.getUsersUnder({
        userId,
        roleName: 'user',
      });

      const ids = users
        .map((user: any) => user?._id?.toString?.())
        .filter(Boolean);

      ids.push(userId);
      return [...new Set(ids)];
    } catch {
      return [userId];
    }
  }
  // =========================================================
  // EMPLOYEE ACTIVITY (utilization reports)
  // =========================================================

  /** Ids as both strings and ObjectIds, for fields stored either way. */
  private toIdVariants(ids: string[]): any[] {
    return [
      ...ids,
      ...ids
        .filter((id) => Types.ObjectId.isValid(id))
        .map((id) => new Types.ObjectId(id)),
    ];
  }

  /**
   * Activity period for the utilization reports, in business time (IST):
   * - today: 12:00 AM today → now
   * - week:  Monday 12:00 AM of the current week → now (even if only a few days in)
   * - month: 1st of the current month 12:00 AM → now
   * - activityDateFrom + activityDateTo: whole days (max 31)
   * Returns null when no activity filter is sent.
   */
  private resolveActivityRange(
    query: any,
    now = new Date(),
  ): { startDate: Date; endDate: Date } | null {
    const { activityDateFilter, activityDateFrom, activityDateTo } =
      query || {};
    const tz = getBusinessTimezone();
    const DAY = 86_400_000;
    const isKey = (v: any) => /^\d{4}-\d{2}-\d{2}/.test(String(v || ''));
    const endOfDay = (key: string) => new Date(startOfDayInTimezone(key, tz).getTime() + DAY - 1);

    if (activityDateFrom || activityDateTo) {
      if (!activityDateFrom || !activityDateTo) {
        throw new BadRequestException(
          'activityDateFrom and activityDateTo are both required',
        );
      }
      if (!isKey(activityDateFrom)) throw new BadRequestException('Invalid activityDateFrom');
      if (!isKey(activityDateTo)) throw new BadRequestException('Invalid activityDateTo');
      const fromKey = String(activityDateFrom).slice(0, 10);
      const toKey = String(activityDateTo).slice(0, 10);
      if (Number.isNaN(startOfDayInTimezone(fromKey, tz).getTime())) throw new BadRequestException('Invalid activityDateFrom');
      if (Number.isNaN(startOfDayInTimezone(toKey, tz).getTime())) throw new BadRequestException('Invalid activityDateTo');

      const startDate = startOfDayInTimezone(fromKey, tz);
      const endDate = endOfDay(toKey);
      if (startDate > endDate) {
        throw new BadRequestException(
          'activityDateFrom cannot be greater than activityDateTo',
        );
      }
      const diffDays = Math.round((startOfDayInTimezone(toKey, tz).getTime() - startDate.getTime()) / DAY) + 1;
      if (diffDays > 31) {
        throw new BadRequestException(
          'activity date range cannot be more than 31 days',
        );
      }
      return { startDate, endDate };
    }

    if (!activityDateFilter || activityDateFilter === 'none') return null;

    const type = String(activityDateFilter).toLowerCase();
    const todayKey = toDateKey(now, tz);
    const [y, m, d] = todayKey.split('-').map(Number);
    let startKey: string;

    if (type === 'today') {
      startKey = todayKey;
    } else if (type === 'week') {
      // ISO week: Monday is the first day
      const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
      const back = (weekday + 6) % 7;
      startKey = new Date(Date.UTC(y, m - 1, d) - back * DAY).toISOString().slice(0, 10);
    } else if (type === 'month') {
      startKey = `${y}-${String(m).padStart(2, '0')}-01`;
    } else {
      throw new BadRequestException(
        'Invalid activityDateFilter. Allowed values: today, week, month',
      );
    }

    // Running period: ends now (the rest of today is in the future anyway).
    return { startDate: startOfDayInTimezone(startKey, tz), endDate: endOfDay(todayKey) };
  }

  /**
   * What each employee (with the given members) did in the period:
   * - leadAssigned: leads assigned to them in the period (assignedDate)
   * - newLead: new leads created in the period and assigned to them
   * - calls: dials / unique dials / answered / talk time made in the period
   * - stages: leads they moved into a stage in the period (LeadStageHistory),
   *   counted once per lead, which gives PCAT scheduled/done, registration
   *   and admission.
   */
  private async getEmployeeActivityMetrics(
    teamMap: Map<string, string[]>,
    range: { startDate: Date; endDate: Date },
  ): Promise<Map<string, any>> {
    const result = new Map<string, any>();
    const allIds = [...new Set(Array.from(teamMap.values()).flat())];
    if (!allIds.length) return result;

    const idVariants = this.toIdVariants(allIds);
    const period = { $gte: range.startDate, $lte: range.endDate };
    const toStr = (input: string) => ({
      $convert: { input, to: 'string', onError: null, onNull: null },
    });

    const [leads, callStats, stageRows] = await Promise.all([
      this.leadModel.aggregate([
        {
          $match: {
            assignedTo: { $in: idVariants },
            $or: [{ assignedDate: period }, { createdAt: period }],
          },
        },
        {
          $project: {
            assignedTo: toStr('$assignedTo'),
            assigned: {
              $and: [
                { $gte: ['$assignedDate', range.startDate] },
                { $lte: ['$assignedDate', range.endDate] },
              ],
            },
            created: {
              $and: [
                { $gte: ['$createdAt', range.startDate] },
                { $lte: ['$createdAt', range.endDate] },
              ],
            },
          },
        },
      ]),

      this.callLogModel.aggregate([
        {
          $match: {
            createdAt: period,
            $expr: { $in: [toStr('$userId'), allIds] },
          },
        },
        {
          $group: {
            _id: { userId: toStr('$userId'), customerNumber: '$customerNumber' },
            dialCount: { $sum: 1 },
            answeredCount: {
              $sum: { $cond: [{ $gt: ['$duration', 0] }, 1, 0] },
            },
            talkTime: {
              $sum: { $cond: [{ $gt: ['$duration', 0] }, '$duration', 0] },
            },
          },
        },
        {
          $group: {
            _id: '$_id.userId',
            totalDial: { $sum: '$dialCount' },
            uniqDial: { $sum: 1 },
            answeredCall: { $sum: '$answeredCount' },
            answeredTalkTime: { $sum: '$talkTime' },
          },
        },
      ]),

      // Latest stage each user moved each lead into during the period.
      this.leadStageHistoryModel.aggregate([
        {
          $match: {
            userId: { $in: idVariants },
            changedAt: period,
          },
        },
        { $sort: { changedAt: -1 } },
        {
          $group: {
            _id: { userId: toStr('$userId'), leadId: toStr('$leadId') },
            stageId: { $first: toStr('$stageId') },
            stageName: { $first: '$stageName' },
            changedAt: { $first: '$changedAt' },
          },
        },
      ]),
    ]);

    const leadsByUser = new Map<string, any[]>();
    for (const lead of leads) {
      if (!lead.assignedTo) continue;
      const list = leadsByUser.get(lead.assignedTo) || [];
      list.push(lead);
      leadsByUser.set(lead.assignedTo, list);
    }

    const callsByUser = new Map<string, any>();
    for (const row of callStats) {
      if (row._id) callsByUser.set(row._id.toString(), row);
    }

    const stagesByUser = new Map<string, any[]>();
    for (const row of stageRows) {
      const userId = row._id?.userId;
      if (!row._id?.leadId) continue;
      if (!userId) continue;
      const list = stagesByUser.get(userId) || [];
      list.push(row);
      stagesByUser.set(userId, list);
    }

    for (const [employeeId, members] of teamMap) {
      const memberIds = [...new Set(members.map((id) => id.toString()))];

      let leadAssigned = 0;
      let newLead = 0;
      const calls = {
        totalDial: 0,
        uniqDial: 0,
        answeredCall: 0,
        answeredTalkTime: 0,
      };
      const stageMap = new Map<
        string,
        { stageId: string; stageName: string; leads: Set<string> }
      >();
      // A lead counts only in the LAST stage it reached in the period
      // (moved to PCAT Schedule, then PCAT Done → counts as PCAT Done).
      const latestByLead = new Map<string, { stageId: string; stageName: string; at: number }>();

      for (const memberId of memberIds) {
        for (const lead of leadsByUser.get(memberId) || []) {
          if (lead.assigned) leadAssigned++;
          if (lead.created) newLead++;
        }

        const memberCalls = callsByUser.get(memberId);
        if (memberCalls) {
          calls.totalDial += memberCalls.totalDial || 0;
          calls.uniqDial += memberCalls.uniqDial || 0;
          calls.answeredCall += memberCalls.answeredCall || 0;
          calls.answeredTalkTime += memberCalls.answeredTalkTime || 0;
        }

        for (const row of stagesByUser.get(memberId) || []) {
          const at = new Date(row.changedAt).getTime() || 0;
          const prev = latestByLead.get(row._id.leadId);
          if (!prev || at > prev.at) {
            latestByLead.set(row._id.leadId, { stageId: row.stageId, stageName: row.stageName || 'Unknown', at });
          }
        }
      }

      for (const [leadId, latest] of latestByLead) {
        const key = latest.stageId || latest.stageName;
        const entry = stageMap.get(key) || {
          stageId: latest.stageId,
          stageName: latest.stageName,
          leads: new Set<string>(),
        };
        entry.leads.add(leadId);
        stageMap.set(key, entry);
      }

      const countLeads = (test: (stageName: string) => boolean) => {
        const ids = new Set<string>();
        for (const entry of stageMap.values()) {
          if (test(entry.stageName)) entry.leads.forEach((id) => ids.add(id));
        }
        return ids.size;
      };
      const isStage = (name: string) => (stageName: string) =>
        String(stageName || '').toLowerCase() === name;

      result.set(employeeId, {
        leadAssigned,
        newLead,
        ...calls,
        pcatScheduled: countLeads((name) => /pcat.*schedul/i.test(name)),
        pcatDone: countLeads((name) => /pcat.*done|pcat.*complete/i.test(name)),
        registrationDone: countLeads(isStage('registration done')),
        admissionDone: countLeads(isStage('admission done')),
        allStages: Array.from(stageMap.values())
          .map(({ stageId, stageName, leads: ids }) => ({
            stageId,
            stageName,
            count: ids.size,
          }))
          .sort((a, b) => a.stageName.localeCompare(b.stageName)),
      });
    }

    return result;
  }

  private async getUserAndDirectSubordinateIds(userId: string): Promise<string[]> {
    try {
      const users = await this.userLogic.getDirectUsersUnder({
        userId,
        roleName: 'user',
      });

      const ids = users
        .map((user: any) => user?._id?.toString?.())
        .filter(Boolean);

      ids.push(userId);
      return [...new Set(ids)];
    } catch {
      return [userId];
    }
  }

  async createOrder(dto: CreateOrderDto, userId: string, actor?: any) {
    try {
      const user: any = await this.userLogic.findById(userId);
      if (!user) throw new BadRequestException('Invalid counsellorId');
      for (const [key, label] of [['address', 'Address'], ['city', 'City'], ['state', 'State']] as const) {
        if (!String((dto as any)[key] || '').trim()) throw new BadRequestException(`${label} is required`);
      }
      if (!dto.courseVertical || !Types.ObjectId.isValid(String(dto.courseVertical))) {
        throw new BadRequestException('Pool (course vertical) is required');
      }
      const pool = await this.poolModel.findById(dto.courseVertical);
      if (!pool) throw new BadRequestException('Selected pool (course vertical) was not found');
      // Server-side fee (GST was added twice before: the form already sends it in finalFee).
      const fees = computeOrderFees(dto);
      const finalFee = fees.finalFee;
      // Revenue share is on the fee without GST.
      const countedRevenue = toMoney((Number(pool.revenue_percentage) || 0) * fees.base / 100);

      // An order is always punched against an existing lead (MOM point 12).
      const leadIdEarly = await this.resolveLeadId(dto.leadId, dto.mobile, dto.email);
      if (!leadIdEarly) {
        throw new BadRequestException(
          'No lead found for this student. Create the lead first (or select it in the form) – orders cannot be punched without a lead.',
        );
      }
      if (dto.orderType !== OrderType.REGISTRATION) this.assertLoanDates((dto as any).loans, dto.orderDate);
      const owner = await this.resolveOrderOwner(dto, user, actor);

      // Registration: only the registration amount is taken now. It is kept as
      // one lumpsum entry (registrationAmount) and the order is not balanced yet.
      const isRegistration = dto.orderType === OrderType.REGISTRATION;
      let financialDto: any = dto;
      let registrationAmount: number | undefined;
      let registrationDate: Date | undefined;
      if (isRegistration) {
        const first: any = (dto.lumpsumPayments || [])[0] || {};
        registrationAmount = toMoney(dto.registrationAmount ?? first.registrationAmount);
        if (!(registrationAmount > 0)) {
          throw new BadRequestException('Registration amount must be greater than 0');
        }
        if (registrationAmount - toMoney(finalFee) > 0.01) {
          throw new BadRequestException('Registration amount cannot be more than the final fee');
        }
        registrationDate = new Date(dto.registrationDate || first.paymentDate || dto.orderDate || Date.now());
        if (Number.isNaN(registrationDate.getTime())) registrationDate = new Date();
        financialDto = {
          ...dto,
          lumpsumPayments: [
            {
              registrationAmount,
              amountReceived: registrationAmount,
              paymentDate: registrationDate,
              paymentMode: first.paymentMode,
              transactionId: first.transactionId,
              remarks: first.remarks || 'Registration amount',
            },
          ],
          loans: [],
          subscriptions: [],
          credits: [],
        };
      }

      // 🔥 STEP 1: VALIDATE PAYMENT SOURCES + CREDITS (planned coverage + credits must equal finalFee;
      // a Registration only needs a valid registration entry)
      const financial = this.financialService.prepareNewOrderFinancials(
        financialDto,
        finalFee,
        userId,
        !isRegistration,
      );

      const leadId = leadIdEarly;

      const base: Record<string, any> = {
        ...dto,
        address: String(dto.address || '').trim(),
        city: String(dto.city || '').trim(),
        state: String(dto.state || '').trim(),
        totalFee: fees.totalFee,
        discount: fees.discount,
        GSTAmount: fees.gst,
        GSTPercentage: fees.gstPercentage,
      };
      for (const key of [...ORDER_PAYMENT_INPUT_KEYS, ...PROTECTED_ORDER_KEYS, ...ORDER_STAGE_KEYS, ...ORDER_WORKFLOW_KEYS]) {
        delete base[key];
      }
      if (!isRegistration && dto.registrationAmount !== undefined) {
        base.registrationAmount = dto.registrationAmount;
      }

      // 🔥 STEP 2: CREATE ORDER (+ LOAN EMI TRACKERS) ATOMICALLY
      const order = await this.financialService.runInTransaction(async (session) => {
        const orderId = new Types.ObjectId();
        const orderShape = {
          ...base,
          _id: orderId,
          // Stored exactly as before (string) – existing queries and
          // reports match counsellorId as a string.
          counsellorId: owner.counsellorId,
          counsellorName: owner.counsellorName,
          punchedFor: owner.punchedFor,
          createdBy: new Types.ObjectId(userId),
          createdByName: user.name,
          approvalStatus: OrderApprovalStatus.PENDING_MANAGER,
          orderType: isRegistration ? OrderType.REGISTRATION : OrderType.ADMISSION,
          ...(isRegistration
            ? {
                registrationAmount,
                registrationDate,
                registrationPaymentMode: cleanMode((dto.lumpsumPayments || [])[0]?.paymentMode),
              }
            : { admissionDate: new Date(), ...this.admissionPaymentOf(financial.lumpsumPayments || [], dto.orderDate) }),
          ...(leadId ? { leadId } : {}),
        };

        await this.financialService.createLoanTrackers(
          orderShape,
          financial.loans || [],
          session,
        );
        // Mirror (loanDetails.loanId) must reflect the created trackers.
        recalculateOrderFinancials(financial);

        const [created] = await this.orderModel.create(
          [
            {
              ...orderShape,
              countedRevenue,
              finalFee,
              ...this.financialService.extractFinancialFields(financial),
              financialAuditLog: [
                {
                  action: isRegistration ? 'ORDER_REGISTRATION_CREATED' : 'ORDER_CREATED',
                  entryType: 'order',
                  entryId: orderId.toString(),
                  after: { summary: financial.paymentSummary },
                  performedBy: new Types.ObjectId(userId),
                  source: 'API',
                  performedAt: new Date(),
                },
              ],
            },
          ],
          { session },
        );
        return created;
      });

      await this.userActivityLogic.log({
        userId: userId,
        action: 'Order Created',
        referenceType: 'ORDER',
        meta: {
          message: dto.remarks,
          PaymentMode: order.paymentMode,
          order
        },
      });

      await this.logOrderToLeadHistory(order, userId, isRegistration ? 'registration' : 'admission');
      // Pending Manager Approval + pop-up for the responsible manager; close the "punch the order" task.
      await this.approvals.onSubmitted(String(order._id), actor || { userId, name: user.name });
      await this.pendingTasks.resolveForOrder(order);

      return order;
    } catch (error: any) {
      if (error.code === 11000) {
        const field = Object.keys(error.keyPattern || {})[0];
        throw new BadRequestException(`${field} already exists`);
      }

      throw error;
    }
  }

  async findAll(filters: any, user: any) {
    const {
      search,
      paymentMode,
      status,
      dateFilter,
      fromDate,
      toDate,
      counsellorId,
      group,
      page = 1,
      limit = 10,
    } = filters;

    const query: any = {};

    /* ================= GROUP FILTER ================= */

    let accessibleUserIds: string[] = [];

    if (group === true || group === 'true') {
      const users = await this.userLogic.getUsersUnder(user);
      accessibleUserIds = users.map((u) => u._id.toString());
      accessibleUserIds.push(user.userId);

      query.counsellorId = { $in: accessibleUserIds };
    } else if (user.roleName === 'bd') {
      query.counsellorId = user.userId;
    }

    /* ================= COUNSELLOR FILTER ================= */

    if (counsellorId) {
      const wanted = String(counsellorId);
      if (accessibleUserIds.length) {
        // team mode: only counsellors inside the user's team
        query.counsellorId = accessibleUserIds.includes(wanted) ? wanted : { $in: [] };
      } else if (user.roleName === 'bd') {
        // own orders only
        query.counsellorId = wanted === String(user.userId) ? wanted : { $in: [] };
      } else {
        query.counsellorId = wanted;
      }
    }

    /* ================= SEARCH ================= */

    if (search) {
      query.$or = [
        { studentName: containsRegex(search) },
        { email: containsRegex(search) },
        { phone: containsRegex(search) },
        { mobile: containsRegex(search) },
      ];
    }

    /* ================= PAYMENT & STATUS ================= */

    // Multi-source orders list every source in paymentModes.
    if (paymentMode) {
      query.$and = [
        { $or: [{ paymentMode }, { paymentModes: paymentMode }] },
      ];
    }
    if (status) query.status = status;
    // Approval workflow filter (older orders have no approvalStatus field).
    if (filters.approvalStatus) {
      const a = String(filters.approvalStatus);
      const extra: any =
        a === OrderApprovalStatus.APPROVED
          ? { Approved: true }
          : a === OrderApprovalStatus.PENDING_ADMIN
            ? { Approved: { $ne: true }, managerApproved: true, approvalStatus: { $nin: [OrderApprovalStatus.REJECTED, OrderApprovalStatus.SENT_BACK] } }
            : a === OrderApprovalStatus.PENDING_MANAGER
              ? { Approved: { $ne: true }, managerApproved: { $ne: true }, approvalStatus: { $nin: [OrderApprovalStatus.REJECTED, OrderApprovalStatus.SENT_BACK] } }
              : { Approved: { $ne: true }, approvalStatus: a };
      query.$and = [...(query.$and || []), extra];
    }
    if (filters.punchedFor === OrderPunchedFor.COMPANY) query.punchedFor = OrderPunchedFor.COMPANY;
    else if (filters.punchedFor === OrderPunchedFor.SUBORDINATE) query.punchedFor = OrderPunchedFor.SUBORDINATE;
    if (filters.leadId && Number.isFinite(Number(filters.leadId))) query.leadId = Number(filters.leadId);
    if (filters.courseVertical && Types.ObjectId.isValid(String(filters.courseVertical))) {
      query.courseVertical = new Types.ObjectId(String(filters.courseVertical));
    }
    // Registration = only the registration amount taken; Admission = everything else (older orders have no type).
    if (filters.orderType === OrderType.REGISTRATION) query.orderType = OrderType.REGISTRATION;
    else if (filters.orderType === OrderType.ADMISSION) query.orderType = { $ne: OrderType.REGISTRATION };

    /* ================= DATE FILTER ================= */
    // preset (today/week/month/year) or custom range; "to" is inclusive
    const orderDateCond = buildDateCondition(dateFilter, fromDate, toDate);
    if (orderDateCond) query.orderDate = orderDateCond;

    /* ================= PAGINATION ================= */

    const skip = (page - 1) * limit;
    const [data, total] = await Promise.all([
      this.orderModel
        .find(query)
        .populate('courseVertical', 'name revenue_percentage')
        .populate('counsellorId', 'name email')
        .populate('approvedBy', 'name email')
      .populate('managerApprovedBy', 'name email')
        .populate('managerApprovedBy', 'name email')
        .populate('loanDetails.loanPartner', 'name type submissionCharge')
        .populate('loanDetails.loanId')
        .populate('loans.loanPartner', 'name type submissionCharge')
        .sort({ orderDate: -1 })
        .skip(skip)
        .limit(Number(limit)),

      this.orderModel.countDocuments(query),
    ]);

    return {
      data,
      total,
      page: Number(page),
      limit: Number(limit),
      totalPages: Math.ceil(total / limit),
    };
  }

  async findById(id: string) {
    return this.orderModel
      .findById(id)
      .populate('courseVertical', 'name revenue_percentage')
      .populate('counsellorId', 'name email')
      .populate('approvedBy', 'name email')
      .populate('managerApprovedBy', 'name email')
      .populate('loanDetails.loanPartner', 'name type submissionCharge')
      .populate('loanDetails.loanId')
      .populate('loans.loanPartner', 'name type submissionCharge')
      .populate('loans.loanId');

  }

  /**
   * Generic order update (unapproved orders only – unchanged rule).
   * Payment fields are never written directly: v2 arrays, legacy
   * *Details objects and finalFee changes are routed through the
   * financial service, which re-validates the complete order.
   */
  async update(id: string, dto: any, user: any) {
    const actor = typeof user === 'string' ? { userId: user } : user;
    const existing = await this.orderModel.findById(id);
    if (!existing) throw new BadRequestException('Order not found');
    // An approved registration can still be completed as the admission (the
    // admission then goes through manager + admin approval again).
    const convertingApproved =
      existing.orderType === OrderType.REGISTRATION && dto?.orderType === OrderType.ADMISSION;
    // Approved order: only the student's details, by an admin / approver / update_approved.
    if (existing.Approved && !convertingApproved) return this.updateApprovedDetails(existing, dto, actor);
    await this.userActivityLogic.log({
      userId: actor?.userId,
      action: 'Order Updated',
      referenceType: 'ORDER',
      meta: {
        message: "Order updated",
        order: existing
      },
    });

    const fields: Record<string, any> = { ...(dto || {}) };
    for (const key of ORDER_WORKFLOW_KEYS) delete fields[key];
    delete fields.counsellorId;

    // Fee is always recomputed on the server (no drift between form and order).
    // Address / city / state / pool stay compulsory on edits too.
    for (const [key, label] of [['address', 'Address'], ['city', 'City'], ['state', 'State']] as const) {
      if (fields[key] === undefined) continue;
      fields[key] = String(fields[key] || '').trim();
      if (!fields[key]) throw new BadRequestException(`${label} is required`);
    }
    if (fields.courseVertical !== undefined && !Types.ObjectId.isValid(String(fields.courseVertical || ''))) {
      throw new BadRequestException('Pool (course vertical) is required');
    }

    if (['totalFee', 'discount', 'GSTEnabled', 'GSTAmount', 'GSTPercentage', 'finalFee'].some((k) => fields[k] !== undefined)) {
      const pctSent = fields.GSTPercentage !== undefined;
      const merged = {
        totalFee: fields.totalFee ?? existing.totalFee,
        discount: fields.discount ?? existing.discount,
        GSTEnabled: fields.GSTEnabled ?? existing.GSTEnabled,
        // a sent percentage wins; otherwise keep the saved rate (or the saved amount on old orders)
        GSTPercentage: pctSent ? fields.GSTPercentage : (existing as any).GSTPercentage,
        GSTAmount: pctSent || (existing as any).GSTPercentage != null ? undefined : fields.GSTAmount ?? existing.GSTAmount,
        finalFee: fields.finalFee,
      };
      const fees = computeOrderFees(merged);
      fields.totalFee = fees.totalFee;
      fields.discount = fees.discount;
      fields.GSTAmount = fees.gst;
      fields.GSTPercentage = fees.gstPercentage;
      fields.finalFee = fees.finalFee;
    }

    // Registration amount is frozen once punched (MOM point 10) - only an admin can
    // change it on a registration order. Once the registration becomes the admission
    // (conversion, and every later edit) it is frozen for everyone, admins included.
    const actorIsAdmin = isAdminUser(actor) || !!actor?.isSuperAdmin;
    const regFrozenForAll = this.isRegistrationFrozenForAll(existing, fields.orderType);
    if ((!actorIsAdmin || regFrozenForAll) && toMoney(existing.registrationAmount) > 0) {
      const frozen = toMoney(existing.registrationAmount);
      const why = regFrozenForAll
        ? 'is frozen once the registration is completed as the admission'
        : 'is locked once punched. Ask an admin to correct it';
      const sentReg = fields.registrationAmount;
      if (sentReg !== undefined && sentReg !== null && Math.abs(toMoney(sentReg) - frozen) > 0.009) {
        throw new BadRequestException(`The registration amount (₹${frozen}) ${why}.`);
      }
      if (fields.registrationDate && existing.registrationDate && dayKey(fields.registrationDate) !== dayKey(existing.registrationDate)) {
        throw new BadRequestException(`The registration date ${why}.`);
      }
      if (Array.isArray(fields.lumpsumPayments)) {
        for (const entry of (existing.lumpsumPayments || []) as any[]) {
          if (!(toMoney(entry.registrationAmount) > 0)) continue;
          const next = fields.lumpsumPayments.find((e: any) => e?._id && String(e._id) === String(entry._id));
          if (!next) {
            throw new BadRequestException(`The registration payment cannot be removed: it ${why}.`);
          }
          if (next.registrationAmount !== undefined && Math.abs(toMoney(next.registrationAmount) - toMoney(entry.registrationAmount)) > 0.009) {
            throw new BadRequestException(`The registration amount (₹${toMoney(entry.registrationAmount)}) ${why}.`);
          }
        }
      }
    }

    // EMI date cannot be before the order / loan date.
    if (Array.isArray(fields.loans)) this.assertLoanDates(fields.loans, fields.orderDate || existing.orderDate, (existing as any).loans);

    // Registration -> Admission: same record (email is unique). The registration
    // amount + date stay on the order and in the lumpsum entry as history.
    const isRegistrationOrder = existing.orderType === OrderType.REGISTRATION;
    const converting = isRegistrationOrder && fields.orderType === OrderType.ADMISSION;
    if (!isRegistrationOrder && fields.orderType === OrderType.REGISTRATION) {
      throw new BadRequestException('An admission order cannot be changed back to a registration');
    }
    const stageSet: Record<string, any> = {};
    if (converting) {
      stageSet.orderType = OrderType.ADMISSION;
      stageSet.admissionDate = new Date();
      // Registration payment stays as it was; the admission payment (new money on
      // the registration entry, or a new lumpsum) is stored apart with its own date / mode.
      const regEntry: any = (existing.lumpsumPayments || []).find((e: any) => toMoney(e.registrationAmount) > 0);
      const inputs: any[] = Array.isArray(fields.lumpsumPayments) ? fields.lumpsumPayments : [];
      const topUp = regEntry
        ? inputs.find(
            (i) => i?._id && String(i._id) === String(regEntry._id) && toMoney(i.amountReceived) - toMoney(regEntry.amountReceived) > 0.009,
          )
        : undefined;
      const fresh = inputs.find((i) => !i?._id && toMoney(i?.amountReceived ?? i?.amount) > 0);
      // date / mode of the registration entry changed for the admission (no new money yet)
      const regEdited = regEntry
        ? inputs.find((i) => i?._id && String(i._id) === String(regEntry._id) && (i.paymentDate !== undefined || i.paymentMode !== undefined))
        : undefined;
      const src = topUp || fresh || regEdited;
      if (src) {
        stageSet.admissionPaymentDate = src.paymentDate ? new Date(src.paymentDate) : new Date();
        // an unchanged mode is not sent: the top-up then came the same way as the entry
        stageSet.admissionPaymentMode = cleanMode(src.paymentMode) || (src !== fresh ? cleanMode(regEntry.paymentMode) : undefined);
      }
      if (!existing.registrationPaymentMode && regEntry?.paymentMode) {
        stageSet.registrationPaymentMode = regEntry.registrationPaymentMode || regEntry.paymentMode;
      }
    } else if (isRegistrationOrder) {
      const first: any = Array.isArray(fields.lumpsumPayments) ? fields.lumpsumPayments[0] : undefined;
      const reg = fields.registrationAmount ?? first?.registrationAmount;
      if (reg !== undefined) stageSet.registrationAmount = toMoney(reg);
      if (fields.registrationDate) stageSet.registrationDate = new Date(fields.registrationDate);
    }
    if (!existing.leadId) {
      const leadId = await this.resolveLeadId(fields.leadId, fields.mobile || existing.mobile, fields.email || existing.email);
      if (leadId) stageSet.leadId = leadId;
    }
    for (const key of ORDER_STAGE_KEYS) delete fields[key];
    Object.assign(fields, stageSet);

    const hasV2 = hasV2FinancialInput(fields);
    const hasLegacy = !hasV2 && hasLegacyFinancialInput(fields);
    const finalFeeChanged =
      fields.finalFee !== undefined &&
      toMoney(fields.finalFee) !== toMoney(existing.finalFee);

    const patch: any = {};
    if (hasV2) {
      for (const key of ['lumpsumPayments', 'loans', 'subscriptions', 'credits']) {
        if (Array.isArray(fields[key])) patch[key] = fields[key];
      }
    }
    const legacyDto = hasLegacy
      ? {
          paymentMode: fields.paymentMode,
          lumpsumDetails: fields.lumpsumDetails,
          loanDetails: fields.loanDetails,
          subscriptionDetails: fields.subscriptionDetails,
        }
      : undefined;
    const newFinalFee = fields.finalFee;

    for (const key of [...ORDER_PAYMENT_INPUT_KEYS, ...PROTECTED_ORDER_KEYS, 'finalFee']) {
      delete fields[key];
    }

    if (converting && (existing.Approved || existing.managerApproved)) {
      // Keep the registration's approvals as history, then the admission is
      // approved again by the manager and admin.
      Object.assign(fields, {
        registrationApproval: {
          managerApproved: !!existing.managerApproved,
          managerApprovedBy: existing.managerApprovedBy,
          managerApprovedAt: existing.managerApprovedAt,
          approved: !!existing.Approved,
          approvedBy: existing.approvedBy,
          approvedAt: existing.approvedAt,
          invoiceNumber: existing.invoiceNumber,
          invoiceSentAt: existing.invoiceSentAt,
        },
        // the admission's approval sends its own invoice
        invoiceNumber: null,
        invoiceSentAt: null,
        Approved: false,
        approvedBy: null,
        approvedAt: null,
        managerApproved: false,
        managerApprovedBy: null,
        managerApprovedAt: null,
      });
    }

    if (converting && !(hasV2 || hasLegacy)) {
      throw new BadRequestException('Add the admission payment details to convert this registration');
    }

    if (hasV2 || hasLegacy || finalFeeChanged) {
      await this.financialService.updateFinancials(
        id,
        { ...patch, ...(newFinalFee !== undefined ? { finalFee: newFinalFee } : {}) },
        actor,
        {
          extraSet: fields,
          legacyDto,
          // A registration is not balanced until it becomes an admission.
          requireBalanced: !isRegistrationOrder || converting,
          skipRecordCheck: converting,
          allowApproved: converting,
        },
      );
      if (converting) {
        await this.orderModel.updateOne(
          { _id: id },
          {
            $push: {
              financialAuditLog: {
                action: 'ORDER_CONVERTED_TO_ADMISSION',
                entryType: 'order',
                entryId: id,
                before: {
                  orderType: OrderType.REGISTRATION,
                  registrationAmount: existing.registrationAmount,
                  registrationDate: existing.registrationDate,
                },
                after: { orderType: OrderType.ADMISSION },
                performedBy: actor?.userId ? new Types.ObjectId(actor.userId) : undefined,
                source: 'API',
                performedAt: new Date(),
              },
            },
          },
        );
      }
      await this.afterOrderEdited(existing, actor, converting);
      const updated: any = await this.findById(id);
      await this.logOrderToLeadHistory(updated, actor?.userId, converting ? 'converted' : 'updated');
      return updated;
    }

    const saved = await this.orderModel.findByIdAndUpdate(id, fields, { new: true });
    await this.afterOrderEdited(existing, actor, false);
    return saved;
  }

  /**
   * A sent back / rejected order that the counsellor corrected goes back to
   * the manager; a converted registration is a new admission to approve.
   */
  private async afterOrderEdited(existing: any, actor: any, converting: boolean) {
    const status = deriveApprovalStatus(existing);
    const id = String(existing._id);
    if (converting) {
      await this.approvals.onSubmitted(id, actor, false);
      const fresh: any = await this.orderModel.findById(id).select('_id leadId mobile email orderType').lean();
      await this.pendingTasks.resolveForOrder(fresh);
    } else if (status === OrderApprovalStatus.SENT_BACK || status === OrderApprovalStatus.REJECTED) {
      await this.approvals.onSubmitted(id, actor, true);
    }
  }

  /** Completes a Registration as the admission (see update()). */
  async convertToAdmission(id: string, dto: any, user: any) {
    const existing: any = await this.orderModel.findById(id).select('orderType').lean();
    if (!existing) throw new NotFoundException('Order not found');
    if (existing.orderType !== OrderType.REGISTRATION) {
      throw new BadRequestException('This order is already an admission');
    }
    return this.update(id, { ...(dto || {}), orderType: OrderType.ADMISSION }, user);
  }

  /**
   * Existing order of a student (by email, mobile or lead) for the create form:
   * a Registration is completed as the admission; an Admission already exists.
   */
  async lookupStudentOrder(query: { email?: string; mobile?: string; leadId?: any }, user: any) {
    const or: any[] = [];
    const email = String(query.email || '').trim();
    if (email) or.push({ email: { $regex: `^${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
    const mobile = String(query.mobile || '').replace(/\D/g, '').slice(-10);
    if (mobile.length === 10) or.push({ mobile: { $regex: `${mobile}$` } });
    const leadId = Number(query.leadId);
    if (Number.isFinite(leadId) && leadId > 0) or.push({ leadId });
    if (!or.length) return { found: false };

    const orders: any[] = await this.orderModel
      .find({ $or: or, status: { $ne: OrderStatus.CANCELLED } })
      .select('_id orderType counsellorId counsellorName studentName email mobile registrationAmount registrationDate Approved orderDate')
      .sort({ createdAt: -1 })
      .lean();
    if (!orders.length) return { found: false };
    const order =
      orders.find((o) => o.orderType === OrderType.REGISTRATION) || orders[0];
    const orderType = order.orderType || OrderType.ADMISSION;

    let accessible = isAdminUser(user);
    if (!accessible) {
      const allowed = await this.getUserAndSubordinateIds(String(user?.userId));
      accessible = allowed.includes(String(order.counsellorId));
    }
    return {
      found: true,
      accessible,
      orderType,
      orderId: String(order._id),
      counsellorName: order.counsellorName,
      studentName: order.studentName,
      registrationAmount: order.registrationAmount || 0,
      registrationDate: order.registrationDate || order.orderDate,
      order: accessible ? await this.findById(String(order._id)) : undefined,
    };
  }

  /** Lead.leadId for an order: the one sent, else the lead with the same mobile/email. */
  private async resolveLeadId(leadId?: any, mobile?: string, email?: string): Promise<number | undefined> {
    const n = Number(leadId);
    if (Number.isFinite(n) && n > 0) {
      const exists = await this.leadModel.exists({ leadId: n });
      if (exists) return n;
    }
    const phone = String(mobile || '').replace(/\D/g, '').slice(-10);
    const or: any[] = [];
    if (phone.length === 10) or.push({ phone: { $regex: `${phone}$` } });
    const mail = String(email || '').trim();
    if (mail) or.push({ email: { $regex: `^${mail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
    if (!or.length) return undefined;
    const lead: any = await this.leadModel.findOne({ $or: or }).select('leadId').sort({ createdAt: -1 }).lean();
    return lead?.leadId ? Number(lead.leadId) : undefined;
  }

  /** Order step in the lead's history (registration, admission, conversion, payment update). */
  private async logOrderToLeadHistory(
    order: any,
    actorId: string | undefined,
    event: 'registration' | 'admission' | 'converted' | 'updated',
  ) {
    try {
      if (!order?.leadId || !actorId) return;
      const summary = order.paymentSummary || {};
      await this.leadHistoryLogic.log({
        leadId: String(order.leadId),
        actionType: LeadActionType.ORDER_LOG,
        actionBy: String(actorId),
        changes: {
          event,
          title: ORDER_EVENT_TITLE[event],
          orderId: String(order._id),
          orderType: order.orderType || OrderType.ADMISSION,
          studentName: order.studentName,
          courseName: order.courseName,
          finalFee: order.finalFee,
          registrationAmount: order.registrationAmount || 0,
          registrationDate: order.registrationDate,
          registrationPaymentMode: order.registrationPaymentMode,
          admissionDate: order.admissionDate,
          admissionPaymentDate: order.admissionPaymentDate,
          admissionPaymentMode: order.admissionPaymentMode,
          punchedBy: order.createdByName,
          amountReceived: summary.actualReceivedRevenue ?? summary.lumpsumReceived ?? 0,
          paymentModes: order.paymentModes || (order.paymentMode ? [order.paymentMode] : []),
          counsellorName: order.counsellorName || order.counsellorId?.name,
        },
        reason: order.remarks,
      });
    } catch (error) {
      // History is informational – never fail the order because of it.
      console.error('Order lead history failed', error);
    }
  }

  /** PATCH /order/:id/financials – add/update payment entries and credits. */
  async updateFinancials(id: string, dto: any, user: any) {
    const before: any = await this.orderModel
      .findById(id)
      .select('paymentSummary Approved subscriptions orderDate orderType registrationAmount lumpsumPayments loans approvalStatus managerApproved')
      .lean();
    if (!before) throw new NotFoundException('Order not found');
    if (Array.isArray(dto?.loans)) this.assertLoanDates(dto.loans, before.orderDate, before.loans);
    // Registration payment stays locked for non-admins (MOM point 10), and for
    // everyone once the registration has become the admission.
    if ((this.isRegistrationFrozenForAll(before) || (!isAdminUser(user) && !user?.isSuperAdmin)) && Array.isArray(dto?.lumpsumPayments)) {
      for (const entry of (before.lumpsumPayments || []) as any[]) {
        if (!(toMoney(entry.registrationAmount) > 0)) continue;
        const next = dto.lumpsumPayments.find((e: any) => e?._id && String(e._id) === String(entry._id));
        if (!next || (next.registrationAmount !== undefined && Math.abs(toMoney(next.registrationAmount) - toMoney(entry.registrationAmount)) > 0.009)) {
          throw new BadRequestException(`The registration payment (₹${toMoney(entry.registrationAmount)}) is locked once punched. Ask an admin to correct it.`);
        }
      }
    }

    // Approved order whose gateway-linked subscription plan is changed or
    // removed: possible only while the student has not authorised the Razorpay
    // mandate (it is cancelled and re-created with the new plan). Authorised /
    // paid / Cashfree plans stay locked.
    let released: string[] = [];
    if (before.Approved && Array.isArray(dto?.subscriptions)) {
      const touched = this.linkedPlansTouched(before.subscriptions || [], dto.subscriptions);
      if (touched.length) {
        const result = await this.razorpay.releaseUnauthorized(id, touched, user?.userId);
        if (result.locked.length) {
          throw new BadRequestException(
            `This subscription plan cannot be changed: ${result.locked.map((l) => l.reason).join('; ')}. ` +
              'Only plans whose autopay link has not been used yet can be changed.',
          );
        }
        released = result.released;
      }
    }

    try {
      await this.financialService.updateFinancials(id, dto, user);
    } catch (error) {
      // Put autopay back for the unchanged plan(s).
      if (released.length) await this.razorpay.createForOrder(id).catch(() => undefined);
      throw error;
    }

    // New or changed plans of an approved order get their Razorpay autopay now.
    let razorpayResult: any;
    if (before.Approved) {
      razorpayResult = await this.razorpay
        .createForOrder(id)
        .catch((e: any) => ({ ok: false, results: [], message: e?.message }));
    }
    const order: any = await this.findById(id);
    await this.userActivityLogic.log({
      userId: user?.userId,
      action: 'Order Payments Updated',
      referenceType: 'ORDER',
      meta: {
        message: dto?.reason || 'Order payment structure updated',
        approved: before.Approved,
        before: before.paymentSummary,
        after: order?.paymentSummary,
        ...(released.length ? { razorpayReplaced: released } : {}),
      },
    });
    const created = (razorpayResult?.results || []).filter((r: any) => r.status !== 'exists');
    if (!created.length && !(razorpayResult && razorpayResult.ok === false)) return order;
    const plain = order?.toObject ? order.toObject() : order;
    return { ...plain, razorpayResult };
  }

  /** Ids of gateway-linked plan entries whose plan fields change or which are removed. */
  private linkedPlansTouched(existing: any[], input: any[]): string[] {
    const sameDay = (a: any, b: any) =>
      (!a && !b) || (!!a && !!b && new Date(a).toDateString() === new Date(b).toDateString());
    const touched: string[] = [];
    for (const entry of existing) {
      const linked = !!entry.gatewaySubscriptionId || !!entry.cashfreeSubscriptionId;
      if (!linked) continue;
      const id = String(entry._id);
      const next = input.find((e: any) => e?._id && String(e._id) === id);
      if (!next) {
        touched.push(id);
        continue;
      }
      const changed =
        (next.installmentAmount !== undefined &&
          Math.abs(Number(next.installmentAmount) - Number(entry.installmentAmount)) > 0.001) ||
        (next.numberOfInstallments !== undefined &&
          Number(next.numberOfInstallments) !== Number(entry.numberOfInstallments)) ||
        (next.firstInstallmentDate !== undefined &&
          !sameDay(next.firstInstallmentDate, entry.firstInstallmentDate)) ||
        (next.lastInstallmentDate !== undefined &&
          entry.lastInstallmentDate &&
          !sameDay(next.lastInstallmentDate, entry.lastInstallmentDate));
      if (changed) touched.push(id);
    }
    return touched;
  }

  /** Student details that may still be edited after the admin approval. */
  private static readonly APPROVED_EDITABLE = [
    'studentName',
    'fatherName',
    'dob',
    'education',
    'address',
    'city',
    'state',
    'mobile',
    'email',
    'remarks',
  ];

  canEditApprovedOrder(user: any) {
    return (
      isAdminUser(user) ||
      !!user?.isSuperAdmin ||
      hasPermission(user, PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.APPROVE) ||
      hasPermission(user, PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.UPDATE_APPROVED)
    );
  }

  /**
   * Restricted edit of an approved order. Fee, course, dates, creator and the
   * payment structure stay locked here (payments: PATCH /order/:id/financials).
   * Email is locked once the student was sent to the Upskillab LMS (it is the
   * LMS login and cannot be changed from the CRM).
   */
  private async updateApprovedDetails(existing: any, dto: any, actor: any) {
    if (!this.canEditApprovedOrder(actor)) {
      throw new ForbiddenException(
        'Editing an approved order needs the admin role or the "Edit approved orders" permission',
      );
    }
    // Non-admins: only their own orders or their team's.
    if (!isAdminUser(actor) && !actor?.isSuperAdmin) {
      const allowed = await this.getUserAndSubordinateIds(String(actor?.userId));
      if (!allowed.includes(String(existing.counsellorId))) {
        throw new ForbiddenException('You do not have access to this order');
      }
    }
    const editable = OrderService.APPROVED_EDITABLE;
    const same = (a: any, b: any) => {
      if (a instanceof Date || b instanceof Date) {
        return !!a && !!b && new Date(a).getTime() === new Date(b).getTime();
      }
      return String(a ?? '').trim() === String(b ?? '').trim();
    };

    const set: Record<string, any> = {};
    const locked: string[] = [];
    for (const [key, value] of Object.entries(dto || {})) {
      if (value === undefined) continue;
      if (editable.includes(key)) {
        if (!same(existing[key], value)) set[key] = typeof value === 'string' ? value.trim() : value;
        continue;
      }
      const isScalar = value === null || ['string', 'number', 'boolean'].includes(typeof value);
      if (isScalar && same(existing[key], value)) continue; // unchanged
      locked.push(key);
    }

    if (set.email !== undefined) {
      set.email = String(set.email).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(set.email)) {
        throw new BadRequestException('Enter a valid email address');
      }
      if (set.email === String(existing.email || '').toLowerCase()) {
        delete set.email;
      } else if (existing.lms?.status === 'sent') {
        locked.push('email (the student already has an Upskillab LMS login with the old email)');
        delete set.email;
      } else if (await this.orderModel.exists({ email: set.email, _id: { $ne: existing._id } })) {
        throw new BadRequestException('Another order already uses this email');
      }
    }
    if (set.mobile !== undefined && String(set.mobile).replace(/\D/g, '').length < 10) {
      throw new BadRequestException('Enter a valid mobile number');
    }
    if (set.studentName !== undefined && !String(set.studentName).trim()) {
      throw new BadRequestException('Student name is required');
    }

    if (locked.length) {
      throw new BadRequestException(
        `These fields cannot be changed on an approved order: ${locked.join(', ')}. ` +
          'Payment changes go through Payments & Credits.',
      );
    }
    if (!Object.keys(set).length) return this.findById(String(existing._id));

    const before: Record<string, any> = {};
    for (const key of Object.keys(set)) before[key] = existing[key];
    await this.orderModel.updateOne({ _id: existing._id }, { $set: set });
    await this.razorpay.syncContact(String(existing._id), set);
    await this.userActivityLogic.log({
      userId: actor?.userId,
      action: 'Approved Order Updated',
      referenceType: 'ORDER',
      meta: { message: 'Student details updated after approval', orderId: String(existing._id), before, after: set },
    });
    return this.findById(String(existing._id));
  }

  async markCreditPaid(id: string, creditId: string, dto: any, user: any) {
    await this.financialService.markCreditPaid(id, creditId, dto, user);
    const order = await this.findById(id);
    await this.userActivityLogic.log({
      userId: user?.userId,
      action: 'Credit Payment Recorded',
      referenceType: 'ORDER',
      meta: {
        message: `Credit ${creditId} marked Paid`,
        creditId,
        paymentReferenceId: dto?.paymentReferenceId,
        amount: dto?.amount,
      },
    });
    return order;
  }

  async revertCreditPayment(id: string, creditId: string, reason: string, user: any) {
    await this.financialService.revertCreditPayment(id, creditId, reason, user);
    const order = await this.findById(id);
    await this.userActivityLogic.log({
      userId: user?.userId,
      action: 'Credit Payment Reverted',
      referenceType: 'ORDER',
      meta: { message: reason, creditId },
    });
    return order;
  }

  getFinancialSummary(id: string) {
    return this.financialService.getFinancialSummary(id);
  }

  /**
   * Non-admin users may only work with the financials of their own orders
   * or orders of users reporting to them.
   */
  async assertOrderAccess(id: string, user: any) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid order id');
    const order: any = await this.orderModel.findById(id).select('counsellorId createdBy').lean();
    if (!order) throw new NotFoundException('Order not found');
    if (isAdminUser(user) || user?.isSuperAdmin) return;
    if (hasPermission(user, PERMISSIONS.Orders.MODULE, PERMISSIONS.Orders.ACTIONS.READ_ALL)) return;
    // the person who punched it for a subordinate / the company keeps access
    if (order.createdBy && String(order.createdBy) === String(user?.userId)) return;
    const allowed = await this.getUserAndSubordinateIds(String(user?.userId));
    if (!allowed.includes(String(order.counsellorId))) {
      throw new ForbiddenException('You do not have access to this order');
    }
  }

  /**
   * Approval keeps the existing workflow and additionally requires the order
   * to be balanced (planned coverage + credits = finalFee).
   */
  /**
   * First-level approval by the counsellor's manager (anyone above them with
   * orders:manager_approve). The order still waits for the final admin approval.
   */
  async managerApproveOrder(id: string, user: any) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid order id');
    const order: any = await this.orderModel.findById(id).select('counsellorId createdBy Approved managerApproved orderType approvalStatus').lean();
    if (!order) throw new NotFoundException('Order not found');
    if (order.Approved) throw new BadRequestException('This order is already approved by admin');
    if (order.managerApproved) throw new BadRequestException('This order is already manager approved');
    const st = deriveApprovalStatus(order);
    if (st === OrderApprovalStatus.SENT_BACK || st === OrderApprovalStatus.REJECTED) {
      throw new BadRequestException(`This order was ${st.toLowerCase()}. The counsellor must correct and resubmit it first.`);
    }
    if (!isAdminUser(user) && order.createdBy && String(order.createdBy) === String(user?.userId)) {
      throw new ForbiddenException('You cannot approve your own order. Your senior must approve it.');
    }

    const userId = String(user?.userId || '');
    if (!isAdminUser(user)) {
      const canApprove =
        hasPermission(user, 'orders', 'approve') || hasPermission(user, 'orders', 'manager_approve');
      if (!canApprove) throw new ForbiddenException('You do not have permission to approve orders');
      // The creator never approves their own order – only their seniors do.
      if (String(order.counsellorId) === userId) {
        throw new ForbiddenException('You cannot approve your own order. Your senior must approve it.');
      }
      const team = await this.getUserAndSubordinateIds(userId);
      if (!team.includes(String(order.counsellorId))) {
        throw new ForbiddenException('Only a senior of the order creator can approve it');
      }
    }

    // Same rule as the final approval: sources + credits must equal the final fee.
    await this.financialService.prepareApproval(id);

    const now = new Date();
    await this.orderModel.updateOne(
      { _id: id, Approved: { $ne: true }, managerApproved: { $ne: true } },
      {
        $set: { managerApproved: true, managerApprovedBy: new Types.ObjectId(userId), managerApprovedAt: now },
        $push: {
          financialAuditLog: {
            action: 'ORDER_MANAGER_APPROVED',
            entryType: 'order',
            entryId: id,
            performedBy: new Types.ObjectId(userId),
            source: 'API',
            performedAt: now,
          },
        },
      },
    );
    await this.userActivityLogic.log({
      userId,
      action: 'Order Manager Approved',
      referenceType: 'ORDER',
      meta: { message: 'Order approved by manager', orderId: id },
    });
    await this.approvals.onManagerApproved(id, user);
    return this.findById(id);
  }

  invoicePdf(id: string) {
    return this.invoiceService.pdf(id);
  }

  async approveOrder(id: string, approvedBy: string, actor?: any) {
    const current: any = await this.orderModel.findById(id).select('approvalStatus Approved managerApproved').lean();
    if (!current) throw new NotFoundException('Order not found');
    const st = deriveApprovalStatus(current);
    if (st === OrderApprovalStatus.SENT_BACK || st === OrderApprovalStatus.REJECTED) {
      throw new BadRequestException(`This order was ${st.toLowerCase()}. The counsellor must correct and resubmit it first.`);
    }
    const order = await this.financialService.approve(id, approvedBy);
    await this.approvals.onApproved(id, actor || { userId: approvedBy });
    // Invoice mail to student + counsellor (background, once per order).
    void this.invoiceService.sendApprovalInvoice(id);
    await this.userActivityLogic.log({
      userId: approvedBy,
      action: 'Order Approved',
      referenceType: 'ORDER',
      meta: {
        message: "Order approved",
        order: order
      },
    });
    return order;

  }

  /** Orders and actual received revenue grouped by order status. */
  async paymentReport() {
    return this.orderModel.aggregate([
      {
        $addFields: buildRevenueAddFields(),
      },
      {
        $group: {
          _id: '$status',
          totalAmount: { $sum: '$calculatedRevenue' },
          approvedAmount: {
            $sum: { $cond: [{ $eq: ['$Approved', true] }, '$calculatedRevenue', 0] },
          },
          lumpsumRevenue: { $sum: '$lumpsumRevenue' },
          loanRevenue: { $sum: '$loanRevenue' },
          subscriptionRevenue: { $sum: '$subscriptionRevenue' },
          creditRevenue: { $sum: '$creditRevenue' },
          count: { $sum: 1 },
        },
      },
    ]);
  }

async consultantPerformanceReport(query: any) {
  const now = new Date();

  const getFilterRange = (filter: any) => {
    const value = String(
      filter || '',
    ).toLowerCase();

    let startDate: Date;
    let endDate: Date;

    if (value === 'today') {
      startDate = new Date(now);
      startDate.setHours(0, 0, 0, 0);

      endDate = new Date(now);
      endDate.setHours(23, 59, 59, 999);
    } else if (value === 'week') {
      startDate = new Date(now);
      startDate.setDate(
        startDate.getDate() - 6,
      );
      startDate.setHours(0, 0, 0, 0);

      endDate = new Date(now);
      endDate.setHours(
        23,
        59,
        59,
        999,
      );
    } else if (value === 'month') {
      startDate = new Date(
        now.getFullYear(),
        now.getMonth(),
        1,
        0,
        0,
        0,
        0,
      );

      endDate = new Date(
        now.getFullYear(),
        now.getMonth() + 1,
        0,
        23,
        59,
        59,
        999,
      );
    } else if (value === 'year') {
      startDate = new Date(
        now.getFullYear(),
        0,
        1,
        0,
        0,
        0,
        0,
      );

      endDate = new Date(
        now.getFullYear(),
        11,
        31,
        23,
        59,
        59,
        999,
      );
    } else {
      throw new BadRequestException(
        `Invalid date filter: ${filter}`,
      );
    }

    return {
      $gte: startDate,
      $lte: endDate,
    };
  };

  const getCustomRange = (
    fromValue: any,
    toValue: any,
    name: string,
  ) => {
    if (!fromValue || !toValue) {
      throw new BadRequestException(
        `${name}From and ${name}To are both required`,
      );
    }

    const from = new Date(fromValue);
    const to = new Date(toValue);

    if (
      Number.isNaN(from.getTime()) ||
      Number.isNaN(to.getTime())
    ) {
      throw new BadRequestException(
        `Invalid ${name} date`,
      );
    }

    from.setHours(0, 0, 0, 0);
    to.setHours(23, 59, 59, 999);

    if (from > to) {
      throw new BadRequestException(
        `${name}From cannot be greater than ${name}To`,
      );
    }

    const diffDays =
      Math.floor(
        (to.getTime() -
          from.getTime()) /
          (1000 * 60 * 60 * 24),
      ) + 1;

    if (diffDays > 31) {
      throw new BadRequestException(
        `${name} date range cannot be more than 31 days`,
      );
    }

    return {
      $gte: from,
      $lte: to,
    };
  };

  const getDateRange = (
    filter: any,
    from: any,
    to: any,
    name: string,
  ) => {
    if (from || to) {
      return getCustomRange(
        from,
        to,
        name,
      );
    }

    if (filter) {
      return getFilterRange(filter);
    }

    return null;
  };

  const leadCreatedRange =
    getDateRange(
      query.leadCreatedDateFilter,
      query.leadCreatedDateFrom,
      query.leadCreatedDateTo,
      'leadCreatedDate',
    );

  const leadAssignedRange =
    getDateRange(
      query.leadAssignedDateFilter,
      query.leadAssignedDateFrom,
      query.leadAssignedDateTo,
      'leadAssignedDate',
    );

  const orderCreatedRange =
    getDateRange(
      query.orderCreatedDateFilter,
      query.orderCreatedDateFrom,
      query.orderCreatedDateTo,
      'orderCreatedDate',
    );

  const hasCreatedFilter =
    !!leadCreatedRange;

  const hasAssignedFilter =
    !!leadAssignedRange;

  const hasOrderFilter =
    !!orderCreatedRange;

  const hasLeadFilter =
    hasCreatedFilter ||
    hasAssignedFilter;

  const levelNumber =
    this.resolveLevel(
      query.level,
    );

  if (levelNumber === null) {
    return [];
  }

  const levelUserIds =
    await this.getUserIdsByRoleLevel(
      levelNumber,
    );

  if (!levelUserIds.length) {
    return [];
  }

  const selectedCounsellorId =
    query.counsellorId
      ? String(query.counsellorId)
      : null;

  let rootUsers =
    await this.userModel
      .find({
        _id: {
          $in: levelUserIds,
        },
        status: 'active',
      })
      .select(
        'name email employeeId role createdAt',
      )
      .lean();

  if (selectedCounsellorId) {
    const selectedCounsellor =
      await this.userModel
        .findOne({
          _id: selectedCounsellorId,
          status: 'active',
        })
        .populate(
          'role',
          'level',
        )
        .select(
          'name email employeeId role createdAt',
        )
        .lean();

    if (
      !selectedCounsellor ||
      Number(
        (selectedCounsellor as any)
          ?.role?.level,
      ) !== levelNumber
    ) {
      return [];
    }

    rootUsers = [
      selectedCounsellor,
    ];
  }

  const teamFilter =
    query.team === true ||
    query.team === 'true';

  const teamMap =
    new Map<string, string[]>();

  const directTeamMap =
  new Map<string, string[]>();

for (const user of rootUsers) {
  const rootId =
    user._id.toString();

  // =========================================================
  // FULL HIERARCHY
  // Used for ALL calculations
  // root employee + all recursive subordinates
  // =========================================================

  const subordinateIds =
    await this.getUserAndSubordinateIds(
      rootId,
    );

  const allIds = [
    rootId,
    ...subordinateIds.map(
      (id: any) =>
        id.toString(),
    ),
  ];

  const uniqueIds = [
    ...new Set(allIds),
  ];

  const activeUsers =
    await this.userModel
      .find({
        _id: {
          $in: uniqueIds,
        },
        status: 'active',
      })
      .select('_id')
      .lean();

  const activeIds =
    activeUsers.map(
      (employee) =>
        employee._id.toString(),
    );

  // Always include root employee
  if (!activeIds.includes(rootId)) {
    activeIds.push(rootId);
  }

  teamMap.set(
    rootId,
    [...new Set(activeIds)],
  );

  // =========================================================
  // DIRECT TEAM ONLY
  // Used ONLY for teamSize
  // =========================================================

  const directSubordinateIds =
    await this.getUserAndDirectSubordinateIds(
      rootId,
    );

  const directIds = [
    ...new Set(
      directSubordinateIds
        .map(
          (id: any) =>
            id.toString(),
        )
        .filter(
          (id) => id !== rootId,
        ),
    ),
  ];

  directTeamMap.set(
    rootId,
    directIds,
  );
}

const allAllowedUserIds = [
  ...new Set(
    Array.from(
      teamMap.values(),
    ).flat(),
  ),
];

if (!allAllowedUserIds.length) {
  return [];
}
  // =========================================================
  // ADMISSION DONE STAGE
  // =========================================================

  const admissionStage =
    await this.leadStageModel
      .findOne({
        name: {
          $regex: /^admission done$/i,
        },
      })
      .select('_id')
      .lean();

  const admissionStageId =
    admissionStage?._id
      ? admissionStage._id.toString()
      : null;

  // =========================================================
  // GET SELECTED LEADS
  //
  // created filter   -> created leads
  // assigned filter  -> assigned leads
  // both             -> leads satisfying BOTH
  // order-only       -> leads assigned in same order range
  // =========================================================

  let selectedLeads: any[] = [];

  const leadMatch: any = {
    normalizedAssignedTo: {
      $in: allAllowedUserIds,
    },
  };

  if (hasCreatedFilter) {
    leadMatch.createdAt =
      leadCreatedRange;
  }

  if (hasAssignedFilter) {
    leadMatch.assignedDate =
      leadAssignedRange;
  }

  if (hasLeadFilter) {
    selectedLeads =
      await this.leadModel.aggregate([
        {
          $addFields: {
            normalizedAssignedTo: {
              $convert: {
                input: '$assignedTo',
                to: 'string',
                onError: null,
                onNull: null,
              },
            },
          },
        },

        {
          $match: leadMatch,
        },

        {
          $project: {
            _id: 1,
            leadId: 1,
            name: 1,
            phone: 1,
            mobile: 1,
            email: 1,
            assignedTo: 1,
            assignedDate: 1,
            createdAt: 1,
            stageId: 1,
          },
        },
      ]);
  } else if (hasOrderFilter) {
    selectedLeads =
      await this.leadModel.aggregate([
        {
          $addFields: {
            normalizedAssignedTo: {
              $convert: {
                input: '$assignedTo',
                to: 'string',
                onError: null,
                onNull: null,
              },
            },
          },
        },

        {
          $match: {
            normalizedAssignedTo: {
              $in: allAllowedUserIds,
            },

            assignedDate:
              orderCreatedRange,
          },
        },

        {
          $project: {
            _id: 1,
            leadId: 1,
            name: 1,
            phone: 1,
            mobile: 1,
            email: 1,
            assignedTo: 1,
            assignedDate: 1,
            createdAt: 1,
            stageId: 1,
          },
        },
      ]);
  }

  // =========================================================
  // LEAD STATS
  //
  // IMPORTANT:
  // Admission Done is calculated directly from LEAD stageId.
  // It does NOT depend on orders.
  // =========================================================

  const leadStats =
    new Map<string, any>();

  const ensureLeadStats =
    (userId: string) => {
      if (
        !leadStats.has(userId)
      ) {
        leadStats.set(
          userId,
          {
            totalLeadAssigned: 0,
            admDone: 0,
          },
        );
      }

      return leadStats.get(userId);
    };

  selectedLeads.forEach(
    (lead: any) => {
      const assignedTo =
        lead.assignedTo
          ? String(
              lead.assignedTo,
            )
          : null;

      if (!assignedTo) {
        return;
      }

      const stats =
        ensureLeadStats(
          assignedTo,
        );

      stats.totalLeadAssigned += 1;

      if (
        admissionStageId &&
        lead.stageId &&
        String(lead.stageId) ===
          admissionStageId
      ) {
        stats.admDone += 1;
      }
    },
  );

  // =========================================================
  // LEAD CONTACTS FOR ORDER MATCH
  // =========================================================

  const leadMobiles = [
    ...new Set(
      selectedLeads
        .flatMap(
          (lead: any) => [
            lead.phone,
            lead.mobile,
          ],
        )
        .filter(Boolean)
        .map(
          (value: any) =>
            String(value),
        ),
    ),
  ];

  const leadEmails = [
    ...new Set(
      selectedLeads
        .map(
          (lead: any) =>
            lead.email,
        )
        .filter(Boolean)
        .map(
          (value: any) =>
            String(value)
              .toLowerCase(),
        ),
    ),
  ];

  // =========================================================
  // ORDERS
  // =========================================================

  let orderMatch: any = {
    Approved: true,
  };

  if (hasLeadFilter) {
    if (
      !leadMobiles.length &&
      !leadEmails.length
    ) {
      orderMatch._id = {
        $in: [],
      };
    } else {
      orderMatch.$or = [
        ...(leadMobiles.length
          ? [
              {
                mobile: {
                  $in: leadMobiles,
                },
              },
            ]
          : []),

        ...(leadEmails.length
          ? [
              {
                email: {
                  $in: leadEmails,
                },
              },
            ]
          : []),
      ];
    }
  } else if (hasOrderFilter) {
    orderMatch.orderDate =
      orderCreatedRange;

    orderMatch.normalizedCounsellorId = {
      $in: allAllowedUserIds,
    };
  }

  if (
    hasLeadFilter &&
    hasOrderFilter
  ) {
    orderMatch.orderDate =
      orderCreatedRange;
  }

  let orderStats: any[] = [];

  if (
    hasLeadFilter ||
    hasOrderFilter
  ) {
    orderStats =
      await this.orderModel.aggregate([
        {
          $addFields: {
            normalizedCounsellorId: {
              $convert: {
                input: '$counsellorId',
                to: 'string',
                onError: null,
                onNull: null,
              },
            },

            ...buildRevenueAddFields(),

            calculatedUnrealisedRevenue: buildUnrealisedRevenueExpression(),
          },
        },

        {
          $match: orderMatch,
        },

        {
          $sort: {
            feeDepositDate: -1,
            orderDate: -1,
            createdAt: -1,
          },
        },

        {
          $group: {
            _id:
              '$normalizedCounsellorId',

            registrationDone: {
              $sum: {
                $cond: [
                  {
                    $gt: [
                      '$registrationAmount',
                      0,
                    ],
                  },
                  1,
                  0,
                ],
              },
            },

            bookedRevenue: {
              $sum:
                '$calculatedRevenue',
            },

            realisedRevenue: {
              $sum:
                '$calculatedRevenue',
            },

            unrealisedRevenue: {
              $sum:
                '$calculatedUnrealisedRevenue',
            },

            lastSalePunchDate: {
              $first:
                '$feeDepositDate',
            },

            lastRevenuePunched: {
              $first:
                '$calculatedRevenue',
            },
          },
        },
      ]);
  }

  // =========================================================
  // LAST MONTH
  // =========================================================

  const monthStart =
    new Date(
      now.getFullYear(),
      now.getMonth() - 1,
      1,
      0,
      0,
      0,
      0,
    );

  const monthEnd =
    new Date(
      now.getFullYear(),
      now.getMonth(),
      0,
      23,
      59,
      59,
      999,
    );

  const lastMonthStats =
    await this.orderModel.aggregate([
      {
        $addFields: {
          normalizedCounsellorId: {
            $convert: {
              input: '$counsellorId',
              to: 'string',
              onError: null,
              onNull: null,
            },
          },

          ...buildRevenueAddFields(),
        },
      },

      {
        $match: {
          orderDate: {
            $gte: monthStart,
            $lte: monthEnd,
          },

          normalizedCounsellorId: {
            $in: allAllowedUserIds,
          },
        },
      },

      {
        $group: {
          _id:
            '$normalizedCounsellorId',

          tillDateRealisedInLastMonth: {
            $sum:
              '$calculatedRevenue',
          },
        },
      },
    ]);

  // =========================================================
  // COMBINE STATS
  // =========================================================

  const statsByConsultant =
    new Map<string, any>();

  const ensureStats =
    (id: string) => {
      if (
        !statsByConsultant.has(id)
      ) {
        statsByConsultant.set(
          id,
          {
            consultantId: id,

            totalLeadAssigned: 0,

            registrationDone: 0,

            // Admission Done comes ONLY from selected leads
            admDone: 0,

            bookedRevenue: 0,

            unrealisedRevenue: 0,

            realisedRevenue: 0,

            lastSalePunchDate: null,

            lastRevenuePunched: 0,

            tillDateRealisedInLastMonth: 0,
          },
        );
      }

      return statsByConsultant.get(id);
    };

  leadStats.forEach(
    (leadStat, id) => {
      const current =
        ensureStats(id);

      current.totalLeadAssigned +=
        leadStat.totalLeadAssigned || 0;

      current.admDone +=
        leadStat.admDone || 0;
    },
  );

  orderStats.forEach(
    (item) => {
      if (!item._id) {
        return;
      }

      const current =
        ensureStats(
          item._id.toString(),
        );

      current.registrationDone +=
        item.registrationDone || 0;

      current.bookedRevenue +=
        item.bookedRevenue || 0;

      current.realisedRevenue +=
        item.realisedRevenue || 0;

      current.unrealisedRevenue +=
        item.unrealisedRevenue || 0;

      if (
        item.lastSalePunchDate &&
        (
          !current.lastSalePunchDate ||
          new Date(
            item.lastSalePunchDate,
          ) >
            new Date(
              current.lastSalePunchDate,
            )
        )
      ) {
        current.lastSalePunchDate =
          item.lastSalePunchDate;

        current.lastRevenuePunched =
          item.lastRevenuePunched || 0;
      }
    },
  );

  lastMonthStats.forEach(
    (item) => {
      if (!item._id) {
        return;
      }

      const current =
        ensureStats(
          item._id.toString(),
        );

      current.tillDateRealisedInLastMonth +=
        item.tillDateRealisedInLastMonth ||
        0;
    },
  );

  // =========================================================
  // RESPONSE
  // =========================================================

  // =========================================================
// RESPONSE
// =========================================================

const report =
  rootUsers
    .map((user) => {
      const rootId =
        user._id.toString();

      // ALWAYS use complete hierarchy.
      // teamFilter does NOT affect calculation.
      const memberIds =
        teamMap.get(rootId) ||
        [rootId];

      // Direct team ONLY for teamSize
      const directMemberIds =
        directTeamMap.get(rootId) ||
        [];

      const item =
        memberIds.reduce(
          (acc, memberId) => {
            const memberStats =
              statsByConsultant.get(
                memberId,
              );

            if (!memberStats) {
              return acc;
            }

            acc.totalLeadAssigned +=
              memberStats.totalLeadAssigned || 0;

            acc.registrationDone +=
              memberStats.registrationDone || 0;

            acc.admDone +=
              memberStats.admDone || 0;

            acc.bookedRevenue +=
              Number(
                memberStats.bookedRevenue || 0,
              );

            acc.realisedRevenue +=
              Number(
                memberStats.realisedRevenue || 0,
              );

            acc.unrealisedRevenue +=
              Number(
                memberStats.unrealisedRevenue || 0,
              );

            acc.tillDateRealisedInLastMonth +=
              Number(
                memberStats.tillDateRealisedInLastMonth || 0,
              );

            if (
              memberStats.lastSalePunchDate &&
              (
                !acc.lastSalePunchDate ||
                new Date(
                  memberStats.lastSalePunchDate,
                ) >
                  new Date(
                    acc.lastSalePunchDate,
                  )
              )
            ) {
              acc.lastSalePunchDate =
                memberStats.lastSalePunchDate;

              acc.lastRevenuePunched =
                Number(
                  memberStats.lastRevenuePunched || 0,
                );
            }

            return acc;
          },
          {
            totalLeadAssigned: 0,
            registrationDone: 0,
            admDone: 0,
            bookedRevenue: 0,
            realisedRevenue: 0,
            unrealisedRevenue: 0,
            tillDateRealisedInLastMonth: 0,
            lastSalePunchDate: null,
            lastRevenuePunched: 0,
          },
        );

      const lastSalePunchDate =
        item.lastSalePunchDate
          ? new Date(
              item.lastSalePunchDate,
            )
          : null;

      const numberOfDaysOnZero =
        lastSalePunchDate
          ? Math.max(
              0,
              Math.floor(
                (
                  now.getTime() -
                  lastSalePunchDate.getTime()
                ) /
                  (1000 * 60 * 60 * 24),
              ),
            )
          : null;

      const monthlyRevenueTarget =
        null;

      const achievementPercentage =
        monthlyRevenueTarget
          ? Number(
              (
                (
                  item.realisedRevenue /
                  monthlyRevenueTarget
                ) *
                100
              ).toFixed(2),
            )
          : null;

      return {
        consultantId:
          rootId,

        consultantName:
          user.name || 'Unknown',

        consultantEmail:
          user.email || null,

        employeeId:
          user.employeeId || null,

        // =====================================================
        // LEADS
        // =====================================================

        totalLeadAssigned:
          item.totalLeadAssigned,

        // =====================================================
        // TARGET
        // =====================================================

        monthlyRevenueTarget,

        // =====================================================
        // ADMISSION DONE
        // Calculated from LEAD stage
        // =====================================================

        registrationDone:
          item.registrationDone,

        admDone:
          item.admDone,

        // =====================================================
        // REVENUE
        // Employee totalRevenue = complete hierarchy revenue
        // =====================================================

        totalRevenue:
          Number(
            item.realisedRevenue || 0,
          ),

        bookedRevenue:
          Number(
            item.bookedRevenue || 0,
          ),

        unrealisedRevenue:
          Number(
            item.unrealisedRevenue || 0,
          ),

        realisedRevenue:
          Number(
            item.realisedRevenue || 0,
          ),

        achievementPercentage,

        tillDateRealisedInLastMonth:
          Number(
            item.tillDateRealisedInLastMonth || 0,
          ),

        lastSalePunchDate,

        lastRevenuePunched:
          Number(
            item.lastRevenuePunched || 0,
          ),

        numberOfDaysOnZero,

        // =====================================================
        // TEAM
        // IMPORTANT:
        // team is ONLY returned as the frontend flag.
        // It does NOT control the calculation.
        // =====================================================

        team:
          teamFilter,

        // Direct employees only
        teamSize:
          directMemberIds.length + 1,
      };
    })
    .sort(
      (a, b) =>
        a.consultantName.localeCompare(
          b.consultantName,
        ),
    );
    const totalRevenue =
  report.reduce(
    (total, employee) =>
      total +
      Number(
        employee.totalRevenue || 0,
      ),
    0,
  );
  return {
  totalRevenue,
  team: teamFilter,
  employees: report,
};
}
async consultantPerformanceTeamReport(query: any) {
    const now = new Date();

    // =========================================================
    // DATE FILTER HELPERS
    // =========================================================

    const getFilterRange = (filter: any) => {
        const value = String(
            filter || '',
        ).toLowerCase();

        let startDate: Date;
        let endDate: Date;

        if (value === 'today') {
            startDate = new Date(now);
            startDate.setHours(
                0,
                0,
                0,
                0,
            );

            endDate = new Date(now);
            endDate.setHours(
                23,
                59,
                59,
                999,
            );
        } else if (value === 'week') {
            startDate = new Date(now);

            startDate.setDate(
                startDate.getDate() - 6,
            );

            startDate.setHours(
                0,
                0,
                0,
                0,
            );

            endDate = new Date(now);

            endDate.setHours(
                23,
                59,
                59,
                999,
            );
        } else if (value === 'month') {
            startDate = new Date(
                now.getFullYear(),
                now.getMonth(),
                1,
                0,
                0,
                0,
                0,
            );

            endDate = new Date(
                now.getFullYear(),
                now.getMonth() + 1,
                0,
                23,
                59,
                59,
                999,
            );
        } else if (value === 'year') {
            startDate = new Date(
                now.getFullYear(),
                0,
                1,
                0,
                0,
                0,
                0,
            );

            endDate = new Date(
                now.getFullYear(),
                11,
                31,
                23,
                59,
                59,
                999,
            );
        } else {
            throw new BadRequestException(
                `Invalid date filter: ${filter}`,
            );
        }

        return {
            $gte: startDate,
            $lte: endDate,
        };
    };

    const getCustomRange = (
        fromValue: any,
        toValue: any,
        name: string,
    ) => {
        if (!fromValue || !toValue) {
            throw new BadRequestException(
                `${name}From and ${name}To are both required`,
            );
        }

        const from =
            new Date(fromValue);

        const to =
            new Date(toValue);

        if (
            Number.isNaN(
                from.getTime(),
            ) ||
            Number.isNaN(
                to.getTime(),
            )
        ) {
            throw new BadRequestException(
                `Invalid ${name} date`,
            );
        }

        from.setHours(
            0,
            0,
            0,
            0,
        );

        to.setHours(
            23,
            59,
            59,
            999,
        );

        if (from > to) {
            throw new BadRequestException(
                `${name}From cannot be greater than ${name}To`,
            );
        }

        const diffDays =
            Math.floor(
                (
                    to.getTime() -
                    from.getTime()
                ) /
                    (
                        1000 *
                        60 *
                        60 *
                        24
                    ),
            ) + 1;

        if (diffDays > 31) {
            throw new BadRequestException(
                `${name} date range cannot be more than 31 days`,
            );
        }

        return {
            $gte: from,
            $lte: to,
        };
    };

    const getDateRange = (
        filter: any,
        from: any,
        to: any,
        name: string,
    ) => {
        if (from || to) {
            return getCustomRange(
                from,
                to,
                name,
            );
        }

        if (filter) {
            return getFilterRange(
                filter,
            );
        }

        return null;
    };

    // =========================================================
    // DATE FILTERS
    // =========================================================

    const leadCreatedRange =
        getDateRange(
            query.leadCreatedDateFilter,
            query.leadCreatedDateFrom,
            query.leadCreatedDateTo,
            'leadCreatedDate',
        );

    const leadAssignedRange =
        getDateRange(
            query.leadAssignedDateFilter,
            query.leadAssignedDateFrom,
            query.leadAssignedDateTo,
            'leadAssignedDate',
        );

    const orderCreatedRange =
        getDateRange(
            query.orderCreatedDateFilter,
            query.orderCreatedDateFrom,
            query.orderCreatedDateTo,
            'orderCreatedDate',
        );

    const hasCreatedFilter =
        !!leadCreatedRange;

    const hasAssignedFilter =
        !!leadAssignedRange;

    const hasOrderFilter =
        !!orderCreatedRange;

    const hasLeadFilter =
        hasCreatedFilter ||
        hasAssignedFilter;

    // =========================================================
    // TEAM FILTER
    // =========================================================

    const teamFilter =
        query.team === true ||
        query.team === 'true';

    // =========================================================
    // EMPLOYEE ID
    // =========================================================

    const selectedEmployeeId =
        query.employeeId ||
        query.counsellorId;

    if (!selectedEmployeeId) {
        throw new BadRequestException(
            'employeeId is required',
        );
    }

    if (
        !Types.ObjectId.isValid(
            selectedEmployeeId,
        )
    ) {
        throw new BadRequestException(
            'Invalid employeeId',
        );
    }

    const selectedObjectId =
        new Types.ObjectId(
            selectedEmployeeId,
        );

    // =========================================================
    // GET SELECTED EMPLOYEE
    // =========================================================

    const selectedEmployee =
        await this.userModel
            .findOne({
                _id: selectedObjectId,
                status: 'active',
            })
            .populate(
                'role',
                'level name',
            )
            .select(
                'name email employeeId role createdAt',
            )
            .lean();

    if (!selectedEmployee) {
        throw new BadRequestException(
            'Employee not found or inactive',
        );
    }

    const rootId =
        selectedEmployee._id.toString();

    // =========================================================
    // GET DIRECT TEAM
    // =========================================================

    let directTeam: any[] = [];
        directTeam =
            await this.userLogic.getDirectUsersUnder(
                selectedEmployee,
            );

    // =========================================================
    // VERY IMPORTANT
    //
    // Never allow selected employee
    // inside direct team response.
    // =========================================================

    const directTeamMap =
        new Map<string, any>();

    for (
        const user of
        directTeam || []
    ) {
        const userId =
            user?._id?.toString?.() ||
            user?.id?.toString?.();

        if (!userId) {
            continue;
        }

        if (
            userId === rootId
        ) {
            continue;
        }

        directTeamMap.set(
            userId,
            {
                ...user,
                _id: userId,
            },
        );
    }

    const visibleUsers =
        Array.from(
            directTeamMap.values(),
        );

    console.log(
        'consultantPerformanceTeamReport',
        {
            selectedEmployeeId:
                rootId,

            teamFilter,

            directTeamCount:
                visibleUsers.length,

            directTeamIds:
                visibleUsers.map(
                    (user) =>
                        user._id.toString(),
                ),
        },
    );
    const teamMap =
        new Map<
            string,
            string[]
        >();

    const teamSizeMap =
        new Map<
            string,
            number
        >();

    // ---------------------------------------------------------
    // SELECTED EMPLOYEE
    // ---------------------------------------------------------

    if (teamFilter) {
        const subordinateIds =
            await this.getUserAndSubordinateIds(
                rootId,
            );

        const uniqueSubordinateIds =
            [
                ...new Set(
                    subordinateIds.map(
                        (id: any) =>
                            id.toString(),
                    ),
                ),
            ].filter(
                (id) =>
                    id !== rootId,
            );

        teamSizeMap.set(
            rootId,
            uniqueSubordinateIds.length,
        );

        const memberIds = [
            rootId,
            ...uniqueSubordinateIds,
        ];

        const activeMembers =
            await this.userModel
                .find({
                    _id: {
                        $in: memberIds,
                    },
                    status: 'active',
                })
                .select('_id')
                .lean();

        const activeIds =
            activeMembers.map(
                (user) =>
                    user._id.toString(),
            );

        if (
            !activeIds.includes(
                rootId,
            )
        ) {
            activeIds.push(
                rootId,
            );
        }

        teamMap.set(
            rootId,
            [
                ...new Set(
                    activeIds,
                ),
            ],
        );
    } else {
        teamSizeMap.set(
            rootId,
            0,
        );

        teamMap.set(
            rootId,
            [rootId],
        );
    }

    // ---------------------------------------------------------
    // DIRECT TEAM MEMBERS
    // ---------------------------------------------------------

    for (
        const user of
        visibleUsers
    ) {
        const userId =
            user._id.toString();

        if (!teamFilter) {
            teamSizeMap.set(
                userId,
                0,
            );

            teamMap.set(
                userId,
                [userId],
            );

            continue;
        }

        const subordinateIds =
            await this.getUserAndSubordinateIds(
                userId,
            );

        const uniqueSubordinateIds =
            [
                ...new Set(
                    subordinateIds.map(
                        (id: any) =>
                            id.toString(),
                    ),
                ),
            ].filter(
                (id) =>
                    id !== userId,
            );

        // Descendants only
        teamSizeMap.set(
            userId,
            uniqueSubordinateIds.length,
        );

        const memberIds = [
            userId,
            ...uniqueSubordinateIds,
        ];

        const activeMembers =
            await this.userModel
                .find({
                    _id: {
                        $in: memberIds,
                    },
                    status: 'active',
                })
                .select('_id')
                .lean();

        const activeIds =
            activeMembers.map(
                (member) =>
                    member._id.toString(),
            );

        if (
            !activeIds.includes(
                userId,
            )
        ) {
            activeIds.push(
                userId,
            );
        }

        teamMap.set(
            userId,
            [
                ...new Set(
                    activeIds,
                ),
            ],
        );
    }

    // =========================================================
    // ALL USER IDS
    // =========================================================

    const allAllowedUserIds = [
        ...new Set(
            Array.from(
                teamMap.values(),
            )
                .flat()
                .filter(
                    (id) =>
                        Types.ObjectId.isValid(
                            id,
                        ),
                ),
        ),
    ];

    if (
        !allAllowedUserIds.length
    ) {
        return {
            employeeId: rootId,
            team: teamFilter,

            parentEmployee: {
                employeeId: rootId,
                consultantId: rootId,
                consultantName:
                    selectedEmployee.name ||
                    'Unknown',
                consultantEmail:
                    selectedEmployee.email ||
                    null,
                employeeCode:
                    selectedEmployee.employeeId ||
                    null,
                teamSize:
                    teamSizeMap.get(
                        rootId,
                    ) || 0,
                hasTeam:
                    (
                        teamSizeMap.get(
                            rootId,
                        ) || 0
                    ) > 0,
            },

            employees: [],
        };
    }

    // =========================================================
    // ADMISSION DONE STAGE
    // =========================================================

    const admissionStage =
        await this.leadStageModel
            .findOne({
                name: {
                    $regex:
                        /^admission done$/i,
                },
            })
            .select('_id')
            .lean();

    const admissionStageId =
        admissionStage?._id
            ? admissionStage._id.toString()
            : null;

    // =========================================================
    // GET LEADS
    // =========================================================

    let selectedLeads: any[] =
        [];

    const leadMatch: any = {
        normalizedAssignedTo: {
            $in:
                allAllowedUserIds,
        },
    };

    if (hasCreatedFilter) {
        leadMatch.createdAt =
            leadCreatedRange;
    }

    if (hasAssignedFilter) {
        leadMatch.assignedDate =
            leadAssignedRange;
    }

    if (hasLeadFilter) {
        selectedLeads =
            await this.leadModel
                .aggregate([
                    {
                        $addFields: {
                            normalizedAssignedTo:
                                {
                                    $convert:
                                        {
                                            input:
                                                '$assignedTo',
                                            to:
                                                'string',
                                            onError:
                                                null,
                                            onNull:
                                                null,
                                        },
                                },
                        },
                    },

                    {
                        $match:
                            leadMatch,
                    },

                    {
                        $project: {
                            _id: 1,
                            leadId: 1,
                            name: 1,
                            phone: 1,
                            mobile: 1,
                            email: 1,
                            assignedTo: 1,
                            assignedDate: 1,
                            createdAt: 1,
                            stageId: 1,
                        },
                    },
                ]);
    } else if (hasOrderFilter) {
        selectedLeads =
            await this.leadModel
                .aggregate([
                    {
                        $addFields: {
                            normalizedAssignedTo:
                                {
                                    $convert:
                                        {
                                            input:
                                                '$assignedTo',
                                            to:
                                                'string',
                                            onError:
                                                null,
                                            onNull:
                                                null,
                                        },
                                },
                        },
                    },

                    {
                        $match: {
                            normalizedAssignedTo:
                                {
                                    $in:
                                        allAllowedUserIds,
                                },

                            assignedDate:
                                orderCreatedRange,
                        },
                    },

                    {
                        $project: {
                            _id: 1,
                            leadId: 1,
                            name: 1,
                            phone: 1,
                            mobile: 1,
                            email: 1,
                            assignedTo: 1,
                            assignedDate: 1,
                            createdAt: 1,
                            stageId: 1,
                        },
                    },
                ]);
    }

    // =========================================================
    // LEAD STATS
    // =========================================================

    const leadStats =
        new Map<string, any>();

    const ensureLeadStats =
        (userId: string) => {
            if (
                !leadStats.has(
                    userId,
                )
            ) {
                leadStats.set(
                    userId,
                    {
                        totalLeadAssigned: 0,
                        admDone: 0,
                    },
                );
            }

            return leadStats.get(
                userId,
            );
        };

    selectedLeads.forEach(
        (lead: any) => {
            const assignedTo =
                lead.assignedTo
                    ? String(
                          lead.assignedTo,
                      )
                    : null;

            if (!assignedTo) {
                return;
            }

            const stats =
                ensureLeadStats(
                    assignedTo,
                );

            stats.totalLeadAssigned +=
                1;

            if (
                admissionStageId &&
                lead.stageId &&
                String(
                    lead.stageId,
                ) ===
                    admissionStageId
            ) {
                stats.admDone +=
                    1;
            }
        },
    );

    // =========================================================
    // LEAD CONTACTS
    // =========================================================

    const leadMobiles = [
        ...new Set(
            selectedLeads
                .flatMap(
                    (lead: any) => [
                        lead.phone,
                        lead.mobile,
                    ],
                )
                .filter(Boolean)
                .map(
                    (value: any) =>
                        String(value),
                ),
        ),
    ];

    const leadEmails = [
        ...new Set(
            selectedLeads
                .map(
                    (lead: any) =>
                        lead.email,
                )
                .filter(Boolean)
                .map(
                    (value: any) =>
                        String(
                            value,
                        ).toLowerCase(),
                ),
        ),
    ];

    // =========================================================
    // ORDERS
    // =========================================================

    let orderMatch: any = {
        Approved: true,
    };

    if (hasLeadFilter) {
        if (
            !leadMobiles.length &&
            !leadEmails.length
        ) {
            orderMatch._id = {
                $in: [],
            };
        } else {
            orderMatch.$or = [
                ...(leadMobiles.length
                    ? [
                          {
                              mobile: {
                                  $in:
                                      leadMobiles,
                              },
                          },
                      ]
                    : []),

                ...(leadEmails.length
                    ? [
                          {
                              email: {
                                  $in:
                                      leadEmails,
                              },
                          },
                      ]
                    : []),
            ];
        }
    } else if (hasOrderFilter) {
        orderMatch.orderDate =
            orderCreatedRange;

        orderMatch.normalizedCounsellorId =
            {
                $in:
                    allAllowedUserIds,
            };
    }

    if (
        hasLeadFilter &&
        hasOrderFilter
    ) {
        orderMatch.orderDate =
            orderCreatedRange;
    }

    let orderStats: any[] =
        [];

    if (
        hasLeadFilter ||
        hasOrderFilter
    ) {
        orderStats =
            await this.orderModel
                .aggregate([
                    {
                        $addFields: {
                            normalizedCounsellorId:
                                {
                                    $convert:
                                        {
                                            input:
                                                '$counsellorId',
                                            to:
                                                'string',
                                            onError:
                                                null,
                                            onNull:
                                                null,
                                        },
                                },

                            ...buildRevenueAddFields(),

                            calculatedUnrealisedRevenue: buildUnrealisedRevenueExpression(),
                        },
                    },

                    {
                        $match:
                            orderMatch,
                    },

                    {
                        $sort: {
                            feeDepositDate:
                                -1,
                            orderDate:
                                -1,
                            createdAt:
                                -1,
                        },
                    },

                    {
                        $group: {
                            _id:
                                '$normalizedCounsellorId',

                            registrationDone:
                                {
                                    $sum:
                                        {
                                            $cond:
                                                [
                                                    {
                                                        $gt: [
                                                            '$registrationAmount',
                                                            0,
                                                        ],
                                                    },
                                                    1,
                                                    0,
                                                ],
                                        },
                                },

                            bookedRevenue:
                                {
                                    $sum:
                                        '$calculatedRevenue',
                                },

                            realisedRevenue:
                                {
                                    $sum:
                                        '$calculatedRevenue',
                                },

                            unrealisedRevenue:
                                {
                                    $sum:
                                        '$calculatedUnrealisedRevenue',
                                },

                            lastSalePunchDate:
                                {
                                    $first:
                                        '$feeDepositDate',
                                },

                            lastRevenuePunched:
                                {
                                    $first:
                                        '$calculatedRevenue',
                                },
                        },
                    },
                ]);
    }

    // =========================================================
    // LAST MONTH
    // =========================================================

    const monthStart =
        new Date(
            now.getFullYear(),
            now.getMonth() - 1,
            1,
            0,
            0,
            0,
            0,
        );

    const monthEnd =
        new Date(
            now.getFullYear(),
            now.getMonth(),
            0,
            23,
            59,
            59,
            999,
        );

    const lastMonthStats =
        await this.orderModel
            .aggregate([
                {
                    $addFields: {
                        normalizedCounsellorId:
                            {
                                $convert:
                                    {
                                        input:
                                            '$counsellorId',
                                        to:
                                            'string',
                                        onError:
                                            null,
                                        onNull:
                                            null,
                                    },
                            },

                        ...buildRevenueAddFields(),
                    },
                },

                {
                    $match: {
                        orderDate: {
                            $gte:
                                monthStart,
                            $lte:
                                monthEnd,
                        },

                        normalizedCounsellorId:
                            {
                                $in:
                                    allAllowedUserIds,
                            },
                    },
                },

                {
                    $group: {
                        _id:
                            '$normalizedCounsellorId',

                        tillDateRealisedInLastMonth:
                            {
                                $sum:
                                    '$calculatedRevenue',
                            },
                    },
                },
            ]);

    // =========================================================
    // COMBINE STATS
    // =========================================================

    const statsByConsultant =
        new Map<string, any>();

    const ensureStats =
        (id: string) => {
            if (
                !statsByConsultant.has(
                    id,
                )
            ) {
                statsByConsultant.set(
                    id,
                    {
                        consultantId:
                            id,

                        totalLeadAssigned:
                            0,

                        registrationDone:
                            0,

                        admDone: 0,

                        bookedRevenue:
                            0,

                        unrealisedRevenue:
                            0,

                        realisedRevenue:
                            0,

                        lastSalePunchDate:
                            null,

                        lastRevenuePunched:
                            0,

                        tillDateRealisedInLastMonth:
                            0,
                    },
                );
            }

            return statsByConsultant.get(
                id,
            );
        };

    leadStats.forEach(
        (
            leadStat,
            id,
        ) => {
            const current =
                ensureStats(id);

            current.totalLeadAssigned +=
                leadStat.totalLeadAssigned ||
                0;

            current.admDone +=
                leadStat.admDone ||
                0;
        },
    );

    orderStats.forEach(
        (item) => {
            if (!item._id) {
                return;
            }

            const current =
                ensureStats(
                    item._id.toString(),
                );

            current.registrationDone +=
                item.registrationDone ||
                0;

            current.bookedRevenue +=
                item.bookedRevenue ||
                0;

            current.realisedRevenue +=
                item.realisedRevenue ||
                0;

            current.unrealisedRevenue +=
                item.unrealisedRevenue ||
                0;

            if (
                item.lastSalePunchDate &&
                (
                    !current.lastSalePunchDate ||
                    new Date(
                        item.lastSalePunchDate,
                    ) >
                        new Date(
                            current.lastSalePunchDate,
                        )
                )
            ) {
                current.lastSalePunchDate =
                    item.lastSalePunchDate;

                current.lastRevenuePunched =
                    item.lastRevenuePunched ||
                    0;
            }
        },
    );

    lastMonthStats.forEach(
        (item) => {
            if (!item._id) {
                return;
            }

            const current =
                ensureStats(
                    item._id.toString(),
                );

            current.tillDateRealisedInLastMonth +=
                item.tillDateRealisedInLastMonth ||
                0;
        },
    );

    // =========================================================
    // HELPER TO BUILD ONE CONSULTANT
    // =========================================================

    const buildConsultant =
        (
            user: any,
        ) => {
            const userId =
                user._id.toString();

            const memberIds =
                teamMap.get(
                    userId,
                ) || [userId];

            const item =
                memberIds.reduce(
                    (
                        acc,
                        memberId,
                    ) => {
                        const memberStats =
                            statsByConsultant.get(
                                memberId,
                            );

                        if (
                            !memberStats
                        ) {
                            return acc;
                        }

                        acc.totalLeadAssigned +=
                            memberStats.totalLeadAssigned ||
                            0;

                        acc.registrationDone +=
                            memberStats.registrationDone ||
                            0;

                        acc.admDone +=
                            memberStats.admDone ||
                            0;

                        acc.bookedRevenue +=
                            memberStats.bookedRevenue ||
                            0;

                        acc.realisedRevenue +=
                            memberStats.realisedRevenue ||
                            0;

                        acc.unrealisedRevenue +=
                            memberStats.unrealisedRevenue ||
                            0;

                        acc.tillDateRealisedInLastMonth +=
                            memberStats.tillDateRealisedInLastMonth ||
                            0;

                        if (
                            memberStats.lastSalePunchDate &&
                            (
                                !acc.lastSalePunchDate ||
                                new Date(
                                    memberStats.lastSalePunchDate,
                                ) >
                                    new Date(
                                        acc.lastSalePunchDate,
                                    )
                            )
                        ) {
                            acc.lastSalePunchDate =
                                memberStats.lastSalePunchDate;

                            acc.lastRevenuePunched =
                                memberStats.lastRevenuePunched ||
                                0;
                        }

                        return acc;
                    },
                    {
                        totalLeadAssigned:
                            0,

                        registrationDone:
                            0,

                        admDone: 0,

                        bookedRevenue:
                            0,

                        realisedRevenue:
                            0,

                        unrealisedRevenue:
                            0,

                        tillDateRealisedInLastMonth:
                            0,

                        lastSalePunchDate:
                            null,

                        lastRevenuePunched:
                            0,
                    },
                );

            const lastSalePunchDate =
                item.lastSalePunchDate
                    ? new Date(
                          item.lastSalePunchDate,
                      )
                    : null;

            const numberOfDaysOnZero =
                lastSalePunchDate
                    ? Math.max(
                          0,
                          Math.floor(
                              (
                                  now.getTime() -
                                  lastSalePunchDate.getTime()
                              ) /
                                  (
                                      1000 *
                                      60 *
                                      60 *
                                      24
                                  ),
                          ),
                      )
                    : null;

            const monthlyRevenueTarget =
                null;

            const achievementPercentage =
                monthlyRevenueTarget
                    ? Number(
                          (
                              (
                                  item.realisedRevenue /
                                  monthlyRevenueTarget
                              ) *
                              100
                          ).toFixed(2),
                      )
                    : null;

            // Role can be populated object
            let designation = null;

            if (user?.role) {
                designation =
                    user.role?.name ||
                    null;
            }

            return {
                consultantId:
                    userId,

                consultantName:
                    user.name ||
                    'Unknown',

                consultantEmail:
                    user.email ||
                    null,

                employeeId:
                    user.employeeId ||
                    null,

                designation,

                totalLeadAssigned:
                    item.totalLeadAssigned,

                monthlyRevenueTarget,

                registrationDone:
                    item.registrationDone,

                admDone:
                    item.admDone,

                bookedRevenue:
                    item.bookedRevenue,

                unrealisedRevenue:
                    item.unrealisedRevenue,

                realisedRevenue:
                    item.realisedRevenue,

                achievementPercentage,

                tillDateRealisedInLastMonth:
                    item.tillDateRealisedInLastMonth,

                lastSalePunchDate,

                lastRevenuePunched:
                    item.lastRevenuePunched,

                numberOfDaysOnZero,

                team:
                    teamFilter,

                // Descendants only
                teamSize:
                    Math.max(
                        0,
                        (
                            teamSizeMap.get(
                                userId,
                            ) || 0
                        ),
                    ),

                hasTeam:
                    (
                        teamSizeMap.get(
                            userId,
                        ) || 0
                    ) > 0,
            };
        };

    // =========================================================
    // BUILD DIRECT TEAM
    //
    // IMPORTANT:
    // selected employee is NOT included here.
    // =========================================================

    const employees =
        visibleUsers
            .map(
                (
                    user,
                ) =>
                    buildConsultant(
                        user,
                    ),
            )
            .filter(
                (employee) =>
                    employee.consultantId !==
                    rootId,
            )
            .sort(
                (
                    a,
                    b,
                ) =>
                    a.consultantName.localeCompare(
                        b.consultantName,
                    ),
            );

    // =========================================================
    // BUILD PARENT
    //
    // Parent is returned separately.
    // Its metrics represent the COMPLETE subtree.
    // =========================================================

    const parentEmployee =
        buildConsultant(
            {
                ...selectedEmployee,
                _id: rootId,
            },
        );

    // =========================================================
    // RESPONSE
    // =========================================================

    return {
        employeeId:
            rootId,

        team:
            teamFilter,

        leadCreatedDateFilter:
            query.leadCreatedDateFilter ||
            null,

        leadAssignedDateFilter:
            query.leadAssignedDateFilter ||
            null,

        orderCreatedDateFilter:
            query.orderCreatedDateFilter ||
            null,

        leadCreatedDateFrom:
            query.leadCreatedDateFrom ||
            null,

        leadCreatedDateTo:
            query.leadCreatedDateTo ||
            null,

        leadAssignedDateFrom:
            query.leadAssignedDateFrom ||
            null,

        leadAssignedDateTo:
            query.leadAssignedDateTo ||
            null,

        orderCreatedDateFrom:
            query.orderCreatedDateFrom ||
            null,

        orderCreatedDateTo:
            query.orderCreatedDateTo ||
            null,

        // =====================================================
        // SELECTED EMPLOYEE
        // =====================================================

        parentEmployee,

        // =====================================================
        // ONLY DIRECT TEAM MEMBERS
        // =====================================================

        employees,
    };
}

async consultantPerformanceDetails(query: any) {
  const now = new Date();

  const getFilterRange = (filter: any) => {
    const value = String(filter || '').toLowerCase();

    let from: Date;
    let to: Date;

    if (value === 'today') {
      from = new Date(now);
      from.setHours(0, 0, 0, 0);

      to = new Date(now);
      to.setHours(23, 59, 59, 999);
    } else if (value === 'week') {
      from = new Date(now);
      from.setDate(from.getDate() - 6);
      from.setHours(0, 0, 0, 0);

      to = new Date(now);
      to.setHours(23, 59, 59, 999);
    } else if (value === 'month') {
      from = new Date(
        now.getFullYear(),
        now.getMonth(),
        1,
        0,
        0,
        0,
        0,
      );

      to = new Date(
        now.getFullYear(),
        now.getMonth() + 1,
        0,
        23,
        59,
        59,
        999,
      );
    } else if (value === 'year') {
      from = new Date(
        now.getFullYear(),
        0,
        1,
        0,
        0,
        0,
        0,
      );

      to = new Date(
        now.getFullYear(),
        11,
        31,
        23,
        59,
        59,
        999,
      );
    } else {
      throw new BadRequestException(
        `Invalid date filter: ${filter}`,
      );
    }

    return { from, to };
  };

  const getCustomRange = (
    fromValue: any,
    toValue: any,
    name: string,
  ) => {
    if (!fromValue || !toValue) {
      throw new BadRequestException(
        `${name}From and ${name}To are both required`,
      );
    }

    const from = new Date(fromValue);
    const to = new Date(toValue);

    if (
      Number.isNaN(from.getTime()) ||
      Number.isNaN(to.getTime())
    ) {
      throw new BadRequestException(
        `Invalid ${name} date`,
      );
    }

    from.setHours(0, 0, 0, 0);
    to.setHours(23, 59, 59, 999);

    if (from > to) {
      throw new BadRequestException(
        `${name}From cannot be greater than ${name}To`,
      );
    }

    const diffDays =
      Math.floor(
        (to.getTime() - from.getTime()) /
          (1000 * 60 * 60 * 24),
      ) + 1;

    if (diffDays > 31) {
      throw new BadRequestException(
        `${name} date range cannot be more than 31 days`,
      );
    }

    return {
      from,
      to,
    };
  };

  const getDateRange = (
    filter: any,
    from: any,
    to: any,
    name: string,
  ) => {
    if (from || to) {
      return getCustomRange(
        from,
        to,
        name,
      );
    }

    if (filter) {
      return getFilterRange(filter);
    }

    return null;
  };

  const leadCreatedRange =
    getDateRange(
      query.leadCreatedDateFilter,
      query.leadCreatedDateFrom,
      query.leadCreatedDateTo,
      'leadCreatedDate',
    );

  const leadAssignedRange =
    getDateRange(
      query.leadAssignedDateFilter,
      query.leadAssignedDateFrom,
      query.leadAssignedDateTo,
      'leadAssignedDate',
    );

  const orderCreatedRange =
    getDateRange(
      query.orderCreatedDateFilter,
      query.orderCreatedDateFrom,
      query.orderCreatedDateTo,
      'orderCreatedDate',
    );

  const hasLeadFilter =
    !!leadCreatedRange ||
    !!leadAssignedRange;

  const hasOrderFilter =
    !!orderCreatedRange;

  if (!query.counsellorId) {
    throw new BadRequestException(
      'counsellorId is required',
    );
  }

  const counsellorId =
    String(query.counsellorId);

  if (
    !Types.ObjectId.isValid(
      counsellorId,
    )
  ) {
    throw new BadRequestException(
      'Invalid counsellorId',
    );
  }

  const counsellor =
    await this.userModel
      .findById(counsellorId)
      .select(
        'name email employeeId role',
      )
      .lean();

  if (!counsellor) {
    throw new NotFoundException(
      'Counsellor not found',
    );
  }

  const type =
    String(
      query.type ||
        'assigned-leads',
    ).toLowerCase();

  const isTeam =
    query.team === true ||
    query.team === 'true';

  // =========================================================
  // USERS
  // =========================================================

  let userIds = [
    counsellorId,
  ];

  if (isTeam) {
    const subordinateIds =
      await this.getUserAndSubordinateIds(
        counsellorId,
      );

    userIds = [
      counsellorId,
      ...subordinateIds.map(
        (id: any) =>
          id.toString(),
      ),
    ];

    userIds = [
      ...new Set(userIds),
    ];

    const activeUsers =
      await this.userModel
        .find({
          _id: {
            $in: userIds,
          },
          status: 'active',
        })
        .select('_id')
        .lean();

    userIds =
      activeUsers.map(
        (user) =>
          user._id.toString(),
      );

    if (
      !userIds.includes(
        counsellorId,
      )
    ) {
      userIds.push(
        counsellorId,
      );
    }
  }

  // =========================================================
  // SELECT LEADS
  // =========================================================

  let selectedLeads: any[] = [];

  if (hasLeadFilter) {
    const leadMatch: any = {
      assignedTo: {
        $in: userIds,
      },
    };

    if (leadCreatedRange) {
      leadMatch.createdAt = {
        $gte: leadCreatedRange.from,
        $lte: leadCreatedRange.to,
      };
    }

    if (leadAssignedRange) {
      leadMatch.assignedDate = {
        $gte: leadAssignedRange.from,
        $lte: leadAssignedRange.to,
      };
    }

    selectedLeads =
      await this.leadModel
        .find(leadMatch)
        .sort({
          assignedDate: -1,
          createdAt: -1,
        })
        .lean();
  }

  // =========================================================
  // ONLY ORDER DATE
  // =========================================================

  if (
    !hasLeadFilter &&
    hasOrderFilter
  ) {
    selectedLeads =
      await this.leadModel
        .find({
          assignedTo: {
            $in: userIds,
          },

          assignedDate: {
            $gte:
              orderCreatedRange.from,
            $lte:
              orderCreatedRange.to,
          },
        })
        .sort({
          assignedDate: -1,
          createdAt: -1,
        })
        .lean();
  }

  // =========================================================
  // LEAD CONTACT MAP
  // =========================================================

  const leadByMobile =
    new Map<string, any>();

  const leadByEmail =
    new Map<string, any>();

  selectedLeads.forEach(
    (lead: any) => {
      const mobile =
        lead.mobile ||
        lead.phone;

      if (mobile) {
        leadByMobile.set(
          String(mobile),
          lead,
        );
      }

      if (lead.email) {
        leadByEmail.set(
          String(
            lead.email,
          ).toLowerCase(),
          lead,
        );
      }
    },
  );

  const leadMobiles = [
    ...new Set(
      selectedLeads
        .map(
          (lead: any) =>
            lead.mobile ||
            lead.phone,
        )
        .filter(Boolean)
        .map(
          (value: any) =>
            String(value),
        ),
    ),
  ];

  const leadEmails = [
    ...new Set(
      selectedLeads
        .map(
          (lead: any) =>
            lead.email,
        )
        .filter(Boolean)
        .map(
          (value: any) =>
            String(value)
              .toLowerCase(),
        ),
    ),
  ];

  // =========================================================
  // ORDER MATCH
  // SAME CONDITIONS AS REPORT
  // =========================================================

  const orderMatch: any = {
    Approved: true,
    // Only orders with actual received revenue (centralised definition)
    ...hasActualRevenueMatch(),
  };

  // Lead filters mean orders MUST belong
  // to the selected leads.
  if (hasLeadFilter) {
    if (
      !leadMobiles.length &&
      !leadEmails.length
    ) {
      orderMatch._id = {
        $in: [],
      };
    } else {
      orderMatch.$and = [
        {
          $or: [
            ...(leadMobiles.length
              ? [
                  {
                    mobile: {
                      $in:
                        leadMobiles,
                    },
                  },
                ]
              : []),

            ...(leadEmails.length
              ? [
                  {
                    email: {
                      $in:
                        leadEmails,
                    },
                  },
                ]
              : []),
          ],
        },
      ];
    }
  }

  // Order date is applied AFTER
  // lead selection.
  if (hasOrderFilter) {
    orderMatch.orderDate = {
      $gte:
        orderCreatedRange.from,
      $lte:
        orderCreatedRange.to,
    };
  }

  // Only order filter:
  // orders belong to selected employee/team.
  if (
    !hasLeadFilter &&
    hasOrderFilter
  ) {
    orderMatch.counsellorId = {
      $in: userIds,
    };
  }

  // =========================================================
  // GET ORDERS
  // =========================================================

  let orders: any[] = [];

  if (
    hasLeadFilter ||
    hasOrderFilter
  ) {
    orders =
      await this.orderModel
        .find(orderMatch)
        .sort({
          createdAt: -1,
          orderDate: -1,
        })
        .lean();
  }

  // =========================================================
  // FORMAT ORDER
  // SAME REVENUE LOGIC AS REPORT
  // =========================================================
  const formattedOrders =
    orders.map(
      (order: any) => {
        // Actual received revenue (centralised definition)
        const revenueBreakdown =
          calculateActualRevenue(order);
        const revenue =
          revenueBreakdown.total;

        let lead: any = null;

        if (order.mobile) {
          lead =
            leadByMobile.get(
              String(
                order.mobile,
              ),
            ) || null;
        }

        if (
          !lead &&
          order.email
        ) {
          lead =
            leadByEmail.get(
              String(
                order.email,
              ).toLowerCase(),
            ) || null;
        }

        return {
          ...order,

          revenue,

          revenueBreakdown,

          lead:
            lead || null,

          leadId:
            lead?._id ||
            null,

          leadCreatedAt:
            lead?.createdAt ||
            null,

          leadAssignedDate:
            lead?.assignedDate ||
            null,
        };
      },
    );

  // =========================================================
  // ASSIGNED LEADS
  // =========================================================

  if (
    type === 'assigned-leads' ||
    type === 'assigned' ||
    type === 'leads'
  ) {
    return {
      type: 'assigned-leads',

      counsellor: {
        id: counsellor._id,
        name: counsellor.name,
        email: counsellor.email,
        employeeId:
          counsellor.employeeId,
      },

      team: isTeam,

      teamUserIds:
        userIds,

      leadCreatedDateRange:
        leadCreatedRange,

      leadAssignedDateRange:
        leadAssignedRange,

      orderCreatedDateRange:
        orderCreatedRange,

      total:
        selectedLeads.length,

      data:
        selectedLeads,
    };
  }

  // =========================================================
  // ADMISSION LEADS
  // EXACT SAME ORDERS AS admDone
  // =========================================================

if (
  type === 'admission-leads' ||
  type === 'admission' ||
  type === 'adm'
) {
  const admiStage =
    await this.leadStageModel
      .findOne({
        name: 'Admission Done',
      })
      .select('_id')
      .lean();

  if (!admiStage) {
    return {
      message: 'Admission Done stage is missing',
    };
  }

  const admissionStageId =
    admiStage._id.toString();

  const admissionLeads =
    selectedLeads.filter(
      (lead: any) =>
        lead.stageId &&
        lead.stageId.toString() ===
          admissionStageId,
    );

  console.log(
    'Admission Stage:',
    admissionStageId,
  );

  console.log(
    'Selected Leads:',
    selectedLeads.length,
  );

  console.log(
    'Admission Leads:',
    admissionLeads.length,
  );

  return {
    type: 'admission-leads',

    counsellor: {
      id: counsellor._id,
      name: counsellor.name,
      email: counsellor.email,
      employeeId:
        counsellor.employeeId,
    },

    team: isTeam,

    teamUserIds:
      userIds,

    leadCreatedDateRange:
      leadCreatedRange,

    leadAssignedDateRange:
      leadAssignedRange,

    orderCreatedDateRange:
      orderCreatedRange,

    total:
      admissionLeads.length,

    data:
      admissionLeads,
  };
}

  // =========================================================
  // ORDERS
  // EXACT SAME ORDERS USED FOR REVENUE
  // =========================================================

  if (type === 'orders') {
    return {
      type: 'orders',

      counsellor: {
        id: counsellor._id,
        name: counsellor.name,
        email: counsellor.email,
        employeeId:
          counsellor.employeeId,
      },

      team: isTeam,

      teamUserIds:
        userIds,

      leadCreatedDateRange:
        leadCreatedRange,

      leadAssignedDateRange:
        leadAssignedRange,

      orderCreatedDateRange:
        orderCreatedRange,

      total:
        formattedOrders.length,

      data:
        formattedOrders,
    };
  }

  throw new BadRequestException(
    'Invalid type. Use assigned-leads, admission-leads, or orders',
  );
}



async employeePoolUtilizationReport(query: any) {
  const now = new Date();

  const getDateRange = (filter?: string) => {
    const type = String(filter || 'month').toLowerCase();

    let startDate: Date;
    let endDate: Date;

    if (type === 'today') {
      startDate = new Date(now);
      startDate.setHours(0, 0, 0, 0);

      endDate = new Date(now);
      endDate.setHours(23, 59, 59, 999);
    } else if (type === 'week') {
      startDate = new Date(now);
      startDate.setDate(startDate.getDate() - 6);
      startDate.setHours(0, 0, 0, 0);

      endDate = new Date(now);
      endDate.setHours(23, 59, 59, 999);
    } else if (type === 'month') {
      startDate = new Date(
        now.getFullYear(),
        now.getMonth(),
        1,
        0,
        0,
        0,
        0,
      );

      endDate = new Date(
        now.getFullYear(),
        now.getMonth() + 1,
        0,
        23,
        59,
        59,
        999,
      );
    } else {
      throw new BadRequestException(
        'Invalid date filter. Allowed values: today, week, month',
      );
    }

    return {
      startDate,
      endDate,
    };
  };

  const getCustomRange = (
    fromValue: any,
    toValue: any,
    fieldName: string,
  ) => {
    if (!fromValue || !toValue) {
      throw new BadRequestException(
        `${fieldName}From and ${fieldName}To are both required`,
      );
    }

    const startDate = new Date(fromValue);
    const endDate = new Date(toValue);

    if (Number.isNaN(startDate.getTime())) {
      throw new BadRequestException(
        `Invalid ${fieldName}From`,
      );
    }

    if (Number.isNaN(endDate.getTime())) {
      throw new BadRequestException(
        `Invalid ${fieldName}To`,
      );
    }

    startDate.setHours(0, 0, 0, 0);
    endDate.setHours(23, 59, 59, 999);

    if (startDate > endDate) {
      throw new BadRequestException(
        `${fieldName}From cannot be greater than ${fieldName}To`,
      );
    }

    const diffDays =
      Math.floor(
        (endDate.getTime() - startDate.getTime()) /
          (1000 * 60 * 60 * 24),
      ) + 1;

    if (diffDays > 31) {
      throw new BadRequestException(
        `${fieldName} date range cannot be more than 31 days`,
      );
    }

    return {
      startDate,
      endDate,
    };
  };

  // =========================================================
  // DATE RANGES
  // =========================================================

  let assignedStartDate: Date | null = null;
  let assignedEndDate: Date | null = null;

  let createdStartDate: Date | null = null;
  let createdEndDate: Date | null = null;

  if (
    query.assignedDateFrom ||
    query.assignedDateTo
  ) {
    const range = getCustomRange(
      query.assignedDateFrom,
      query.assignedDateTo,
      'assignedDate',
    );

    assignedStartDate = range.startDate;
    assignedEndDate = range.endDate;
  } else if (query.assignedDateFilter) {
    const range = getDateRange(
      query.assignedDateFilter,
    );

    assignedStartDate = range.startDate;
    assignedEndDate = range.endDate;
  }

  if (
    query.createdDateFrom ||
    query.createdDateTo
  ) {
    const range = getCustomRange(
      query.createdDateFrom,
      query.createdDateTo,
      'createdDate',
    );

    createdStartDate = range.startDate;
    createdEndDate = range.endDate;
  } else if (query.createdDateFilter) {
    const range = getDateRange(
      query.createdDateFilter,
    );

    createdStartDate = range.startDate;
    createdEndDate = range.endDate;
  }

  // Activity filter: count what employees did in the period
  const activityRange =
    this.resolveActivityRange(query);

  if (activityRange) {
    assignedStartDate = null;
    assignedEndDate = null;
    createdStartDate = null;
    createdEndDate = null;
  }

  // No filter = current month
  if (
    !activityRange &&
    !assignedStartDate &&
    !createdStartDate
  ) {
    const range = getDateRange('month');

    assignedStartDate = range.startDate;
    assignedEndDate = range.endDate;

    createdStartDate = range.startDate;
    createdEndDate = range.endDate;
  }

  // =========================================================
  // LEVEL
  // =========================================================

  const levelNumber =
    this.resolveLevel(query.level);

  if (levelNumber === null) {
    return {
      assignedStartDate,
      assignedEndDate,
      createdStartDate,
      createdEndDate,
      employees: [],
    };
  }

  const levelUserIds =
    await this.getUserIdsByRoleLevel(
      levelNumber,
    );

  if (!levelUserIds.length) {
    return {
      assignedStartDate,
      assignedEndDate,
      createdStartDate,
      createdEndDate,
      employees: [],
    };
  }

  // =========================================================
  // TEAM
  // =========================================================

  const teamFilter =
    query.team === true ||
    query.team === 'true';

  const rootUsers =
    await this.userModel
      .find({
        _id: {
          $in: levelUserIds,
        },
        status: 'active',
      })
      .select(
        'name email number employeeId role createdAt',
      )
      .lean();

  if (!rootUsers.length) {
    return {
      assignedStartDate,
      assignedEndDate,
      createdStartDate,
      createdEndDate,
      employees: [],
    };
  }

  const teamMap =
    new Map<string, string[]>();

  const directTeamMap =
  new Map<string, string[]>();
  for (const rootUser of rootUsers) {
  const rootId =
    rootUser._id.toString();

  // =========================================================
  // FULL TEAM
  // Own + direct + indirect subordinates
  // Used for calculating combined data
  // =========================================================

  const allSubordinateIds =
    await this.getUserAndSubordinateIds(
      rootId,
    );

  const allMemberIds = [
    rootId,
    ...allSubordinateIds.map(
      (id: any) => id.toString(),
    ),
  ];

  const uniqueMemberIds = [
    ...new Set(allMemberIds),
  ];

  const activeMembers =
    await this.userModel
      .find({
        _id: {
          $in: uniqueMemberIds,
        },
        status: 'active',
      })
      .select('_id')
      .lean();

  const activeMemberIds =
    activeMembers.map(
      (member) =>
        member._id.toString(),
    );

  // Always keep root employee
  if (!activeMemberIds.includes(rootId)) {
    activeMemberIds.push(rootId);
  }

  // This is the FULL hierarchy.
  // Example A => [A, B, C, D, E]
  teamMap.set(
    rootId,
    [...new Set(activeMemberIds)],
  );

  // =========================================================
  // DIRECT TEAM
  // Own + ONLY direct subordinates
  // Used ONLY for teamSize
  // =========================================================

  const directSubordinateIds =
    await this.getUserAndDirectSubordinateIds(
      rootId,
    );

  const directMemberIds = [
    ...new Set(
      directSubordinateIds.map(
        (id: any) => id.toString(),
      ),
    ),
  ];

  directTeamMap.set(
    rootId,
    directMemberIds,
  );
}

  // =========================================================
  // GET ALL LEADS
  // =========================================================

  const allRootTeamUserIds = [
    ...new Set(
      Array.from(teamMap.values()).flat(),
    ),
  ];

  const leadMatch: any = {
    assignedTo: {
      $in: allRootTeamUserIds,
    },
  };

  /*
   * If both filters exist:
   * assignedDate AND createdAt must match.
   *
   * If only one exists:
   * only that field is checked.
   */

  if (
    assignedStartDate &&
    assignedEndDate &&
    createdStartDate &&
    createdEndDate
  ) {
    leadMatch.assignedDate = {
      $gte: assignedStartDate,
      $lte: assignedEndDate,
    };

    leadMatch.createdAt = {
      $gte: createdStartDate,
      $lte: createdEndDate,
    };
  } else if (
    assignedStartDate &&
    assignedEndDate
  ) {
    leadMatch.assignedDate = {
      $gte: assignedStartDate,
      $lte: assignedEndDate,
    };
  } else if (
    createdStartDate &&
    createdEndDate
  ) {
    leadMatch.createdAt = {
      $gte: createdStartDate,
      $lte: createdEndDate,
    };
  }

  const allLeads: any[] = activityRange
    ? []
    : await this.leadModel.aggregate([
      {
        $match: leadMatch,
      },

      {
        $lookup: {
          from: 'leadstages',
          localField: 'stageId',
          foreignField: '_id',
          as: 'stage',
        },
      },

      {
        $unwind: {
          path: '$stage',
          preserveNullAndEmptyArrays: true,
        },
      },

      {
        $addFields: {
          normalizedAssignedTo: {
            $convert: {
              input: '$assignedTo',
              to: 'string',
              onError: null,
              onNull: null,
            },
          },
        },
      },

      {
        $project: {
          _id: 1,
          assignedTo: 1,
          normalizedAssignedTo: 1,
          assignedDate: 1,
          createdAt: 1,
          stageId: 1,
          stageName: {
            $ifNull: [
              '$stage.name',
              'Unknown',
            ],
          },
        },
      },
    ]);

  // =========================================================
  // CALL DATA
  // =========================================================

  const callDateMatch: any = {};

  if (
    createdStartDate &&
    createdEndDate
  ) {
    callDateMatch.createdAt = {
      $gte: createdStartDate,
      $lte: createdEndDate,
    };
  } else if (
    assignedStartDate &&
    assignedEndDate
  ) {
    callDateMatch.createdAt = {
      $gte: assignedStartDate,
      $lte: assignedEndDate,
    };
  }

  const callStats: any[] = activityRange
    ? []
    : await this.callLogModel.aggregate([
      {
        $match: {
          ...callDateMatch,

          $expr: {
            $in: [
              {
                $convert: {
                  input: '$userId',
                  to: 'string',
                  onError: null,
                  onNull: null,
                },
              },
              allRootTeamUserIds,
            ],
          },
        },
      },

      {
        $group: {
          _id: {
            userId: {
              $convert: {
                input: '$userId',
                to: 'string',
                onError: null,
                onNull: null,
              },
            },
            customerNumber:
              '$customerNumber',
          },

          dialCount: {
            $sum: 1,
          },

          answeredCount: {
            $sum: {
              $cond: [
                {
                  $gt: [
                    '$duration',
                    0,
                  ],
                },
                1,
                0,
              ],
            },
          },

          talkTime: {
            $sum: {
              $cond: [
                {
                  $gt: [
                    '$duration',
                    0,
                  ],
                },
                '$duration',
                0,
              ],
            },
          },
        },
      },

      {
        $group: {
          _id:
            '$_id.userId',

          totalDial: {
            $sum: '$dialCount',
          },

          uniqDial: {
            $sum: 1,
          },

          answeredCall: {
            $sum: '$answeredCount',
          },

          answeredTalkTime: {
            $sum: '$talkTime',
          },
        },
      },
    ]);

  const activityMetrics =
    activityRange
      ? await this.getEmployeeActivityMetrics(
          teamMap,
          activityRange,
        )
      : null;

  const callStatsMap =
    new Map<string, any>();

  callStats.forEach((item) => {
    if (!item._id) return;

    callStatsMap.set(
      item._id.toString(),
      {
        totalDial:
          item.totalDial || 0,
        uniqDial:
          item.uniqDial || 0,
        answeredCall:
          item.answeredCall || 0,
        answeredTalkTime:
          item.answeredTalkTime || 0,
      },
    );
  });

  // =========================================================
  // ROLES
  // =========================================================

  const roleIds = [
    ...new Set(
      rootUsers
        .map(
          (user) =>
            user.role?.toString(),
        )
        .filter(Boolean),
    ),
  ];

  const roles =
    roleIds.length
      ? await this.roleModel
          .find({
            _id: {
              $in: roleIds.map(
                (id) =>
                  new Types.ObjectId(id),
              ),
            },
          })
          .select('name')
          .lean()
      : [];

  const rolesById =
    new Map(
      roles.map((role) => [
        role._id.toString(),
        role.name,
      ]),
    );

  // =========================================================
  // EMPLOYEES
  // =========================================================

  const employees =
    rootUsers
      .map((user) => {
        const employeeId =
          user._id.toString();

        const memberIds =
          teamMap.get(employeeId) ||
          [employeeId];

        const employeeLeads =
          allLeads.filter((lead) =>
            memberIds.includes(
              lead.normalizedAssignedTo,
            ),
          );

        // Every selected lead
        const leadAssigned =
          employeeLeads.length;

        // New Lead from SAME selected leads
        const newLead =
          employeeLeads.filter(
            (lead) =>
              String(
                lead.stageName || '',
              ).toLowerCase() ===
              'new lead',
          ).length;

        // ===================================================
        // STAGES FROM SAME LEADS
        // ===================================================

        const stageMap =
          new Map<
            string,
            {
              stageId: string;
              stageName: string;
              count: number;
            }
          >();

        employeeLeads.forEach(
          (lead) => {
            const stageName =
              lead.stageName ||
              'Unknown';

            const key =
              lead.stageId?.toString() ||
              stageName;

            const existing =
              stageMap.get(key);

            if (existing) {
              existing.count++;
            } else {
              stageMap.set(
                key,
                {
                  stageId:
                    lead.stageId?.toString(),
                  stageName,
                  count: 1,
                },
              );
            }
          },
        );

        const allStages =
          Array.from(
            stageMap.values(),
          ).sort((a, b) =>
            a.stageName.localeCompare(
              b.stageName,
            ),
          );

        // ===================================================
        // STAGE COUNTS
        // ===================================================

        const pcatScheduled =
          employeeLeads.filter(
            (lead) =>
              /pcat.*schedul/i.test(
                lead.stageName || '',
              ),
          ).length;

        const pcatDone =
          employeeLeads.filter(
            (lead) =>
              /pcat.*done|pcat.*complete/i.test(
                lead.stageName || '',
              ),
          ).length;

        const registrationDone =
          employeeLeads.filter(
            (lead) =>
              String(
                lead.stageName || '',
              ).toLowerCase() ===
              'registration done',
          ).length;

        const admissionDone =
          employeeLeads.filter(
            (lead) =>
              String(
                lead.stageName || '',
              ).toLowerCase() ===
              'admission done',
          ).length;

        // ===================================================
        // CALLS
        // ===================================================

        const callData =
          memberIds.reduce(
            (acc, memberId) => {
              const calls =
                callStatsMap.get(
                  memberId,
                );

              if (calls) {
                acc.totalDial +=
                  calls.totalDial || 0;

                acc.uniqDial +=
                  calls.uniqDial || 0;

                acc.answeredCall +=
                  calls.answeredCall || 0;

                acc.answeredTalkTime +=
                  calls.answeredTalkTime || 0;
              }

              return acc;
            },
            {
              totalDial: 0,
              uniqDial: 0,
              answeredCall: 0,
              answeredTalkTime: 0,
            },
          );

        const vintage = user.createdAt
          ? `${Math.floor(
              (
                now.getTime() -
                new Date(
                  user.createdAt,
                ).getTime()
              ) /
                (1000 *
                  60 *
                  60 *
                  24),
            )}d`
          : null;
const directMemberIds =
  directTeamMap.get(employeeId) || [];

const teamSize =
  directMemberIds.filter(
    (id) => id !== employeeId,
  ).length+1;
        return {
          employeeId,

          employeeName:
            user.name || 'Unknown',

          designation:
            user.role
              ? rolesById.get(
                  user.role.toString(),
                ) || null
              : null,

          vintage,

          leadAssigned,

          newLead,

          totalDial:
            callData.totalDial,

          uniqDial:
            callData.uniqDial,

          answeredCall:
            callData.answeredCall,

          answeredTalkTime:
            callData.answeredTalkTime,

          pcatScheduled,

          pcatDone,

          registrationDone,

          admissionDone,

          allStages,

          // Activity filter: replace the lead-based numbers
          ...(activityMetrics?.get(employeeId) || {}),

          employeeEmail:
            user.email || null,

          employeeNumber:
            user.number || null,

          employeeEmployeeId:
            user.employeeId || null,

          team:
            teamFilter,

          teamSize
        };
      })
      .sort((a, b) =>
        a.employeeName.localeCompare(
          b.employeeName,
        ),
      );

  return {
    assignedStartDate,
    assignedEndDate,

    createdStartDate,
    createdEndDate,

    assignedDateFilter:
      query.assignedDateFilter ||
      null,

    createdDateFilter:
      query.createdDateFilter ||
      null,

    mode: activityRange
      ? 'activity'
      : 'lead',

    activityStartDate:
      activityRange?.startDate || null,

    activityEndDate:
      activityRange?.endDate || null,

    activityDateFilter:
      activityRange
        ? query.activityDateFilter ||
          'custom'
        : null,

    team:
      teamFilter,

    level:
      levelNumber,

    employees,
  };
}

async employeePoolUtilizationTeamReport(query: any) {
  const now = new Date();
  const getDateRange = (filter?: string) => {
    const type =
      String(filter || 'month').toLowerCase();

    let startDate: Date;
    let endDate: Date;

    if (type === 'today') {
      startDate = new Date(now);
      startDate.setHours(0, 0, 0, 0);

      endDate = new Date(now);
      endDate.setHours(23, 59, 59, 999);
    } else if (type === 'week') {
      startDate = new Date(now);
      startDate.setDate(
        startDate.getDate() - 6,
      );
      startDate.setHours(0, 0, 0, 0);

      endDate = new Date(now);
      endDate.setHours(23, 59, 59, 999);
    } else if (type === 'month') {
      startDate = new Date(
        now.getFullYear(),
        now.getMonth(),
        1,
        0,
        0,
        0,
        0,
      );

      endDate = new Date(
        now.getFullYear(),
        now.getMonth() + 1,
        0,
        23,
        59,
        59,
        999,
      );
    } else {
      throw new BadRequestException(
        'Invalid date filter. Allowed values: today, week, month',
      );
    }

    return {
      startDate,
      endDate,
    };
  };

  const getCustomRange = (
    fromValue: any,
    toValue: any,
    fieldName: string,
  ) => {
    if (!fromValue || !toValue) {
      throw new BadRequestException(
        `${fieldName}From and ${fieldName}To are both required`,
      );
    }

    const startDate =
      new Date(fromValue);

    const endDate =
      new Date(toValue);

    if (
      Number.isNaN(
        startDate.getTime(),
      )
    ) {
      throw new BadRequestException(
        `Invalid ${fieldName}From`,
      );
    }

    if (
      Number.isNaN(
        endDate.getTime(),
      )
    ) {
      throw new BadRequestException(
        `Invalid ${fieldName}To`,
      );
    }

    startDate.setHours(
      0,
      0,
      0,
      0,
    );

    endDate.setHours(
      23,
      59,
      59,
      999,
    );

    if (startDate > endDate) {
      throw new BadRequestException(
        `${fieldName}From cannot be greater than ${fieldName}To`,
      );
    }

    const diffDays =
      Math.floor(
        (
          endDate.getTime() -
          startDate.getTime()
        ) /
          (1000 *
            60 *
            60 *
            24),
      ) + 1;

    if (diffDays > 31) {
      throw new BadRequestException(
        `${fieldName} date range cannot be more than 31 days`,
      );
    }

    return {
      startDate,
      endDate,
    };
  };

  // =========================================================
  // DATE RANGES
  // =========================================================

  let assignedStartDate: Date | null =
    null;

  let assignedEndDate: Date | null =
    null;

  let createdStartDate: Date | null =
    null;

  let createdEndDate: Date | null =
    null;

  if (
    query.assignedDateFrom ||
    query.assignedDateTo
  ) {
    const range =
      getCustomRange(
        query.assignedDateFrom,
        query.assignedDateTo,
        'assignedDate',
      );

    assignedStartDate =
      range.startDate;

    assignedEndDate =
      range.endDate;
  } else if (
    query.assignedDateFilter
  ) {
    const range =
      getDateRange(
        query.assignedDateFilter,
      );

    assignedStartDate =
      range.startDate;

    assignedEndDate =
      range.endDate;
  }

  if (
    query.createdDateFrom ||
    query.createdDateTo
  ) {
    const range =
      getCustomRange(
        query.createdDateFrom,
        query.createdDateTo,
        'createdDate',
      );

    createdStartDate =
      range.startDate;

    createdEndDate =
      range.endDate;
  } else if (
    query.createdDateFilter
  ) {
    const range =
      getDateRange(
        query.createdDateFilter,
      );

    createdStartDate =
      range.startDate;

    createdEndDate =
      range.endDate;
  }

  // Activity filter: count what employees did in the period
  const activityRange =
    this.resolveActivityRange(query);

  if (activityRange) {
    assignedStartDate = null;
    assignedEndDate = null;
    createdStartDate = null;
    createdEndDate = null;
  }

  // No filter = current month
  if (
    !activityRange &&
    !assignedStartDate &&
    !createdStartDate
  ) {
    const range =
      getDateRange('month');

    assignedStartDate =
      range.startDate;

    assignedEndDate =
      range.endDate;

    createdStartDate =
      range.startDate;

    createdEndDate =
      range.endDate;
  }

  // =========================================================
  // EMPLOYEE ID
  // =========================================================

  const employeeId =
    query.employeeId ||
    query.counsellorId;

  if (!employeeId) {
    throw new BadRequestException(
      'employeeId is required',
    );
  }

  if (
    !Types.ObjectId.isValid(
      employeeId,
    )
  ) {
    throw new BadRequestException(
      'Invalid employeeId',
    );
  }

  const employeeObjectId =
    new Types.ObjectId(
      employeeId,
    );

  // =========================================================
  // GET SELECTED EMPLOYEE
  // =========================================================

  const selectedEmployee =
    await this.userModel
      .findOne({
        _id: employeeObjectId,
        status: 'active',
      })
      .select(
        'name email number employeeId role createdAt',
      )
      .lean();

  if (!selectedEmployee) {
    throw new BadRequestException(
      'Employee not found or inactive',
    );
  }

  const selectedEmployeeId =
    selectedEmployee._id.toString();

  // =========================================================
  // TEAM FILTER
  // =========================================================

  const teamFilter =
    query.team === true ||
    query.team === 'true';

  // =========================================================
  // GET DIRECT TEAM
  // =========================================================

  let directTeam: any[] = [];

    directTeam =
      await this.userLogic.getDirectUsersUnder(
        selectedEmployee,
      );

  console.log(
    'employeePoolUtilizationTeamReport',
    {
      selectedEmployeeId,
      teamFilter,
      directTeamCount:
        directTeam?.length || 0,
    },
  );

  // =========================================================
  // IMPORTANT
  //
  // selected employee + ONLY direct team
  // =========================================================

const rawUsers = (
  teamFilter
    ? directTeam || []
    : []
).filter((user: any) => {
  const userId =
    user?._id?.toString?.() ||
    user?.id?.toString?.();

  return (
    userId &&
    userId !== selectedEmployeeId
  );
});

  // Remove duplicates
  const usersMap =
    new Map<string, any>();

  for (const user of rawUsers) {
    const id =
      user?._id?.toString?.() ||
      user?.id?.toString?.();

    if (!id) {
      continue;
    }

    usersMap.set(
      id,
      {
        ...user,
        _id: id,
      },
    );
  }

  const visibleUsers =
    Array.from(
      usersMap.values(),
    );

  // =========================================================
  // BUILD TEAM SCOPE
  // =========================================================

  const teamMap =
    new Map<
      string,
      string[]
    >();

  const teamSizeMap =
    new Map<
      string,
      number
    >();

  for (const user of visibleUsers) {
    const userId =
      user._id.toString();

    // Complete subtree for metrics
    const subordinateIds =
      await this.getUserAndSubordinateIds(
        userId,
      );

    const uniqueSubordinateIds =
      [
        ...new Set(
          subordinateIds.map(
            (id: any) =>
              id.toString(),
          ),
        ),
      ].filter(
        (id) =>
          id !== userId,
      );

    // teamSize excludes self
    teamSizeMap.set(
      userId,
      uniqueSubordinateIds.length,
    );

    const memberIds = [
      userId,
      ...uniqueSubordinateIds,
    ];

    // Only active users
    const activeMembers =
      await this.userModel
        .find({
          _id: {
            $in: memberIds,
          },
          status: 'active',
        })
        .select('_id')
        .lean();

    const activeMemberIds =
      activeMembers.map(
        (member) =>
          member._id.toString(),
      );

    // Make sure root itself exists
    if (
      !activeMemberIds.includes(
        userId,
      )
    ) {
      activeMemberIds.push(
        userId,
      );
    }

    teamMap.set(
      userId,
      [
        ...new Set(
          activeMemberIds,
        ),
      ],
    );
  }

  // =========================================================
  // ALL USERS REQUIRED FOR QUERY
  // =========================================================

  const allUserIds = [
    ...new Set(
      Array.from(
        teamMap.values(),
      ).flat(),
    ),
  ];

  // =========================================================
  // LEAD MATCH
  // =========================================================

  const leadMatch: any = {
    assignedTo: {
      $in: allUserIds,
    },
  };

  if (
    assignedStartDate &&
    assignedEndDate &&
    createdStartDate &&
    createdEndDate
  ) {
    leadMatch.assignedDate = {
      $gte: assignedStartDate,
      $lte: assignedEndDate,
    };

    leadMatch.createdAt = {
      $gte: createdStartDate,
      $lte: createdEndDate,
    };
  } else if (
    assignedStartDate &&
    assignedEndDate
  ) {
    leadMatch.assignedDate = {
      $gte: assignedStartDate,
      $lte: assignedEndDate,
    };
  } else if (
    createdStartDate &&
    createdEndDate
  ) {
    leadMatch.createdAt = {
      $gte: createdStartDate,
      $lte: createdEndDate,
    };
  }

  // =========================================================
  // GET LEADS
  // =========================================================

  const allLeads: any[] = activityRange
    ? []
    : await this.leadModel.aggregate([
      {
        $match: leadMatch,
      },

      {
        $lookup: {
          from: 'leadstages',
          localField: 'stageId',
          foreignField: '_id',
          as: 'stage',
        },
      },

      {
        $unwind: {
          path: '$stage',
          preserveNullAndEmptyArrays: true,
        },
      },

      {
        $addFields: {
          normalizedAssignedTo: {
            $convert: {
              input: '$assignedTo',
              to: 'string',
              onError: null,
              onNull: null,
            },
          },
        },
      },

      {
        $project: {
          _id: 1,
          assignedTo: 1,
          normalizedAssignedTo: 1,
          assignedDate: 1,
          createdAt: 1,
          stageId: 1,

          stageName: {
            $ifNull: [
              '$stage.name',
              'Unknown',
            ],
          },
        },
      },
    ]);

  // =========================================================
  // CALL DATA
  // =========================================================

  const callDateMatch: any = {};

  if (
    createdStartDate &&
    createdEndDate
  ) {
    callDateMatch.createdAt = {
      $gte: createdStartDate,
      $lte: createdEndDate,
    };
  } else if (
    assignedStartDate &&
    assignedEndDate
  ) {
    callDateMatch.createdAt = {
      $gte: assignedStartDate,
      $lte: assignedEndDate,
    };
  }

  const callStats: any[] = activityRange
    ? []
    : await this.callLogModel.aggregate([
      {
        $match: {
          ...callDateMatch,

          $expr: {
            $in: [
              {
                $convert: {
                  input: '$userId',
                  to: 'string',
                  onError: null,
                  onNull: null,
                },
              },
              allUserIds,
            ],
          },
        },
      },

      {
        $group: {
          _id: {
            userId: {
              $convert: {
                input: '$userId',
                to: 'string',
                onError: null,
                onNull: null,
              },
            },

            customerNumber:
              '$customerNumber',
          },

          dialCount: {
            $sum: 1,
          },

          answeredCount: {
            $sum: {
              $cond: [
                {
                  $gt: [
                    '$duration',
                    0,
                  ],
                },
                1,
                0,
              ],
            },
          },

          talkTime: {
            $sum: {
              $cond: [
                {
                  $gt: [
                    '$duration',
                    0,
                  ],
                },
                '$duration',
                0,
              ],
            },
          },
        },
      },

      {
        $group: {
          _id:
            '$_id.userId',

          totalDial: {
            $sum: '$dialCount',
          },

          uniqDial: {
            $sum: 1,
          },

          answeredCall: {
            $sum:
              '$answeredCount',
          },

          answeredTalkTime: {
            $sum:
              '$talkTime',
          },
        },
      },
    ]);

  const activityMetrics =
    activityRange
      ? await this.getEmployeeActivityMetrics(
          teamMap,
          activityRange,
        )
      : null;

  const callStatsMap =
    new Map<string, any>();

  callStats.forEach(
    (item) => {
      if (!item._id) {
        return;
      }

      callStatsMap.set(
        item._id.toString(),
        {
          totalDial:
            item.totalDial || 0,

          uniqDial:
            item.uniqDial || 0,

          answeredCall:
            item.answeredCall || 0,

          answeredTalkTime:
            item.answeredTalkTime || 0,
        },
      );
    },
  );

  // =========================================================
// ROLES
// =========================================================

const roleIds = [
  ...new Set(
    visibleUsers
      .map((user: any) => {
        // role can be:
        // 1. ObjectId
        // 2. populated object
        // 3. string

        if (!user?.role) {
          return null;
        }

        if (
          typeof user.role === 'object' &&
          user.role._id
        ) {
          return user.role._id.toString();
        }

        return user.role.toString();
      })
      .filter(
        (id: any) =>
          id &&
          Types.ObjectId.isValid(id),
      ),
  ),
];

console.log(
  roleIds,
  'roleIds',
);

const roles =
  roleIds.length
    ? await this.roleModel
        .find({
          _id: {
            $in: roleIds.map(
              (id) =>
                new Types.ObjectId(id),
            ),
          },
        })
        .select('name')
        .lean()
    : [];

const rolesById =
  new Map(
    roles.map(
      (role: any) => [
        role._id.toString(),
        role.name,
      ],
    ),
  );
  // =========================================================
  // BUILD EMPLOYEES
  // =========================================================

  const employees =
    visibleUsers
      .map((user: any) => {
        const userId =
          user._id.toString();

        const memberIds =
          teamMap.get(userId) ||
          [userId];

        // -----------------------------------------------------
        // Leads belonging to this employee/team
        // -----------------------------------------------------

        const employeeLeads =
          allLeads.filter(
            (lead) =>
              memberIds.includes(
                lead.normalizedAssignedTo,
              ),
          );

        // -----------------------------------------------------
        // Lead Assigned
        // -----------------------------------------------------

        const leadAssigned =
          employeeLeads.length;

        // -----------------------------------------------------
        // New Lead
        // -----------------------------------------------------

        const newLead =
          employeeLeads.filter(
            (lead) =>
              String(
                lead.stageName || '',
              ).toLowerCase() ===
              'new lead',
          ).length;

        // -----------------------------------------------------
        // Stage Map
        // -----------------------------------------------------

        const stageMap =
          new Map<
            string,
            {
              stageId: string;
              stageName: string;
              count: number;
            }
          >();

        employeeLeads.forEach(
          (lead) => {
            const stageName =
              lead.stageName ||
              'Unknown';

            const key =
              lead.stageId?.toString() ||
              stageName;

            const existing =
              stageMap.get(key);

            if (existing) {
              existing.count++;
            } else {
              stageMap.set(
                key,
                {
                  stageId:
                    lead.stageId?.toString(),

                  stageName,

                  count: 1,
                },
              );
            }
          },
        );

        const allStages =
          Array.from(
            stageMap.values(),
          ).sort((a, b) =>
            a.stageName.localeCompare(
              b.stageName,
            ),
          );

        // -----------------------------------------------------
        // PCAT
        // -----------------------------------------------------

        const pcatScheduled =
          employeeLeads.filter(
            (lead) =>
              /pcat.*schedul/i.test(
                lead.stageName || '',
              ),
          ).length;

        const pcatDone =
          employeeLeads.filter(
            (lead) =>
              /pcat.*done|pcat.*complete/i.test(
                lead.stageName || '',
              ),
          ).length;

        // -----------------------------------------------------
        // Registration
        // -----------------------------------------------------

        const registrationDone =
          employeeLeads.filter(
            (lead) =>
              String(
                lead.stageName || '',
              ).toLowerCase() ===
              'registration done',
          ).length;

        // -----------------------------------------------------
        // Admission
        // -----------------------------------------------------

        const admissionDone =
          employeeLeads.filter(
            (lead) =>
              String(
                lead.stageName || '',
              ).toLowerCase() ===
              'admission done',
          ).length;

        // -----------------------------------------------------
        // CALLS
        // -----------------------------------------------------

        const callData =
          memberIds.reduce(
            (
              acc,
              memberId,
            ) => {
              const calls =
                callStatsMap.get(
                  memberId,
                );

              if (calls) {
                acc.totalDial +=
                  calls.totalDial ||
                  0;

                acc.uniqDial +=
                  calls.uniqDial ||
                  0;

                acc.answeredCall +=
                  calls.answeredCall ||
                  0;

                acc.answeredTalkTime +=
                  calls.answeredTalkTime ||
                  0;
              }

              return acc;
            },
            {
              totalDial: 0,
              uniqDial: 0,
              answeredCall: 0,
              answeredTalkTime: 0,
            },
          );

        // -----------------------------------------------------
        // VINTAGE
        // -----------------------------------------------------

        const vintage =
          user.createdAt
            ? `${Math.floor(
                (
                  now.getTime() -
                  new Date(
                    user.createdAt,
                  ).getTime()
                ) /
                  (1000 *
                    60 *
                    60 *
                    24),
              )}d`
            : null;

        // -----------------------------------------------------
        // FINAL EMPLOYEE
        // -----------------------------------------------------
const teamSize=teamSizeMap.get(
              userId,
            ) || 0;
        return {
          employeeId:
            userId,

          employeeName:
            user.name ||
            'Unknown',

          designation: (() => {
                  if (!user?.role) {
                    return null;
                  }

                  const roleId =
                    typeof user.role === 'object' &&
                    user.role._id
                      ? user.role._id.toString()
                      : user.role.toString();

                  return (
                    rolesById.get(roleId) ||
                    user.role?.name ||
                    null
                  );
                })(),

          vintage,

          leadAssigned,

          newLead,

          totalDial:
            callData.totalDial,

          uniqDial:
            callData.uniqDial,

          answeredCall:
            callData.answeredCall,

          answeredTalkTime:
            callData.answeredTalkTime,

          pcatScheduled,

          pcatDone,

          registrationDone,

          admissionDone,

          allStages,

          // Activity filter: replace the lead-based numbers
          ...(activityMetrics?.get(userId) || {}),

          employeeEmail:
            user.email || null,

          employeeNumber:
            user.number || null,

          employeeEmployeeId:
            user.employeeId || null,

          team:
            teamFilter,

          // IMPORTANT:
          // descendants only
          teamSize:teamSize +1,

          hasTeam:
            (
              teamSizeMap.get(
                userId,
              ) || 0
            ) > 0,
        };
      })
      .sort((a, b) =>
        a.employeeName.localeCompare(
          b.employeeName,
        ),
      );

  // =========================================================
  // RESPONSE
  // =========================================================
const teamSize=teamSizeMap.get(
          selectedEmployeeId,
        ) || 0;
  return {
    assignedStartDate,
    assignedEndDate,

    createdStartDate,
    createdEndDate,

    assignedDateFilter:
      query.assignedDateFilter ||
      null,

    createdDateFilter:
      query.createdDateFilter ||
      null,

    mode: activityRange
      ? 'activity'
      : 'lead',

    activityStartDate:
      activityRange?.startDate || null,

    activityEndDate:
      activityRange?.endDate || null,

    activityDateFilter:
      activityRange
        ? query.activityDateFilter ||
          'custom'
        : null,

    team:
      teamFilter,

    employeeId:
      selectedEmployeeId,

    parentEmployee: {
      employeeId:
        selectedEmployeeId,

      employeeName:
        selectedEmployee.name ||
        'Unknown',

      employeeEmail:
        selectedEmployee.email ||
        null,

      employeeNumber:
        selectedEmployee.number ||
        null,

      employeeEmployeeId:
        selectedEmployee.employeeId ||
        null,

      teamSize:teamSize + 1,

      hasTeam:
        (
          teamSizeMap.get(
            selectedEmployeeId,
          ) || 0
        ) > 0,
    },

    employees,
  };
}

async employeeStageLeads(query: any) {
  const {
    employeeId,
    stageId,

    assignedDateFilter,
    assignedDateFrom,
    assignedDateTo,

    createdDateFilter,
    createdDateFrom,
    createdDateTo,

    // Backward compatibility
    startDate,
    endDate,
    dateType = 'assigned',

    team,
    page = 1,
    limit = 20,
  } = query;

  if (!employeeId) {
    throw new BadRequestException(
      'employeeId is required',
    );
  }

  if (!stageId) {
    throw new BadRequestException(
      'stageId is required',
    );
  }

  if (!Types.ObjectId.isValid(employeeId)) {
    throw new BadRequestException(
      'Invalid employeeId',
    );
  }

  if (!Types.ObjectId.isValid(stageId)) {
    throw new BadRequestException(
      'Invalid stageId',
    );
  }

  const isTeam =
    team === true ||
    team === 'true';

  // =========================================================
  // DATE HELPERS
  // =========================================================

  const getFilterRange = (
    filter: string,
  ) => {
    const type =
      String(filter).toLowerCase();

    const now = new Date();

    let from: Date;
    let to: Date;

    if (type === 'today') {
      from = new Date(now);
      from.setHours(
        0,
        0,
        0,
        0,
      );

      to = new Date(now);
      to.setHours(
        23,
        59,
        59,
        999,
      );
    } else if (type === 'week') {
      from = new Date(now);

      from.setDate(
        from.getDate() - 6,
      );

      from.setHours(
        0,
        0,
        0,
        0,
      );

      to = new Date(now);

      to.setHours(
        23,
        59,
        59,
        999,
      );
    } else if (type === 'month') {
      from = new Date(
        now.getFullYear(),
        now.getMonth(),
        1,
        0,
        0,
        0,
        0,
      );

      to = new Date(
        now.getFullYear(),
        now.getMonth() + 1,
        0,
        23,
        59,
        59,
        999,
      );
    } else {
      throw new BadRequestException(
        `Invalid date filter: ${filter}`,
      );
    }

    return {
      from,
      to,
    };
  };

  const getCustomRange = (
    fromValue: any,
    toValue: any,
    name: string,
  ) => {
    if (!fromValue || !toValue) {
      throw new BadRequestException(
        `${name}From and ${name}To are both required`,
      );
    }

    const from =
      new Date(fromValue);

    const to =
      new Date(toValue);

    if (
      Number.isNaN(
        from.getTime(),
      )
    ) {
      throw new BadRequestException(
        `Invalid ${name}From`,
      );
    }

    if (
      Number.isNaN(
        to.getTime(),
      )
    ) {
      throw new BadRequestException(
        `Invalid ${name}To`,
      );
    }

    from.setHours(
      0,
      0,
      0,
      0,
    );

    to.setHours(
      23,
      59,
      59,
      999,
    );

    if (from > to) {
      throw new BadRequestException(
        `${name}From cannot be greater than ${name}To`,
      );
    }

    const diffDays =
      Math.floor(
        (
          to.getTime() -
          from.getTime()
        ) /
          (
            1000 *
            60 *
            60 *
            24
          ),
      ) + 1;

    if (diffDays > 31) {
      throw new BadRequestException(
        `${name} date range cannot be more than 31 days`,
      );
    }

    return {
      from,
      to,
    };
  };

  // =========================================================
  // ASSIGNED DATE RANGE
  // =========================================================

  let assignedRange:
    | {
        from: Date;
        to: Date;
      }
    | null = null;

  if (
    assignedDateFrom ||
    assignedDateTo
  ) {
    assignedRange =
      getCustomRange(
        assignedDateFrom,
        assignedDateTo,
        'assignedDate',
      );
  } else if (
    assignedDateFilter
  ) {
    assignedRange =
      getFilterRange(
        assignedDateFilter,
      );
  }

  // =========================================================
  // CREATED DATE RANGE
  // =========================================================

  let createdRange:
    | {
        from: Date;
        to: Date;
      }
    | null = null;

  if (
    createdDateFrom ||
    createdDateTo
  ) {
    createdRange =
      getCustomRange(
        createdDateFrom,
        createdDateTo,
        'createdDate',
      );
  } else if (
    createdDateFilter
  ) {
    createdRange =
      getFilterRange(
        createdDateFilter,
      );
  }

  // =========================================================
  // OLD FORMAT SUPPORT
  // =========================================================

  if (
    !assignedRange &&
    !createdRange &&
    startDate &&
    endDate
  ) {
    const oldRange =
      getCustomRange(
        startDate,
        endDate,
        dateType === 'created'
          ? 'createdDate'
          : 'assignedDate',
      );

    if (
      String(dateType).toLowerCase() ===
      'created'
    ) {
      createdRange = oldRange;
    } else {
      assignedRange = oldRange;
    }
  }

  // =========================================================
  // DEFAULT
  // =========================================================

  if (
    !assignedRange &&
    !createdRange
  ) {
    assignedRange =
      getFilterRange('month');
    createdRange =
      getFilterRange('month');
  }

  // =========================================================
  // USERS
  // =========================================================

  let assignedUserIds: string[] = [
    employeeId.toString(),
  ];

  if (isTeam) {
    const employee =
      await this.userModel
        .findOne({
          _id: employeeId,
          status: 'active',
        })
        .lean();

    if (!employee) {
      throw new BadRequestException(
        'Active employee not found',
      );
    }

    const subordinateIds =
      await this.getUserAndSubordinateIds(
        employeeId.toString(),
      );

    assignedUserIds = [
      employeeId.toString(),

      ...subordinateIds.map(
        (id: any) =>
          id.toString(),
      ),
    ];

    assignedUserIds = [
      ...new Set(
        assignedUserIds,
      ),
    ];

    const activeUsers =
      await this.userModel
        .find({
          _id: {
            $in: assignedUserIds,
          },
          status: 'active',
        })
        .select('_id')
        .lean();

    assignedUserIds =
      activeUsers.map(
        (user) =>
          user._id.toString(),
      );

    if (
      !assignedUserIds.includes(
        employeeId.toString(),
      )
    ) {
      assignedUserIds.push(
        employeeId.toString(),
      );
    }
  }

  // =========================================================
  // MATCH
  // =========================================================

  const match: any = {
    assignedTo: {
      $in: assignedUserIds,
    },

    stageId:
      new Types.ObjectId(stageId),
  };

  /*
   * If both are supplied:
   *
   * assignedDate MUST match
   * AND
   * createdAt MUST match
   */

  if (assignedRange) {
    match.assignedDate = {
      $gte: assignedRange.from,
      $lte: assignedRange.to,
    };
  }

  if (createdRange) {
    match.createdAt = {
      $gte: createdRange.from,
      $lte: createdRange.to,
    };
  }

  // Activity filter: leads the employee/team moved into this stage
  // in the period (whatever stage they are in now).
  const activityRange =
    this.resolveActivityRange(query);

  // leadId → when it was moved into this stage (activity mode only)
  const movedAtByLead = new Map<string, Date>();

  if (activityRange) {
    // Only leads whose LAST stage reached in the period is this stage – a lead
    // moved to PCAT Schedule and later to PCAT Done in the period is a
    // PCAT Done lead, not a PCAT Schedule one.
    const latest = await this.leadStageHistoryModel.aggregate([
      {
        $match: {
          userId: { $in: this.toIdVariants(assignedUserIds) },
          changedAt: { $gte: activityRange.startDate, $lte: activityRange.endDate },
        },
      },
      { $sort: { changedAt: -1 } },
      {
        $group: {
          _id: '$leadId',
          stageId: { $first: '$stageId' },
          changedAt: { $first: '$changedAt' },
        },
      },
      { $match: { stageId: new Types.ObjectId(stageId) } },
    ]);
    const leadIds = latest.map((r: any) => r._id);
    for (const r of latest) movedAtByLead.set(String(r._id), r.changedAt);

    Object.keys(match).forEach(
      (key) => delete match[key],
    );

    match._id = {
      $in: leadIds.map((id: any) =>
        Types.ObjectId.isValid(String(id))
          ? new Types.ObjectId(String(id))
          : id,
      ),
    };
  }

  // =========================================================
  // PAGINATION
  // =========================================================

  const pageNumber =
    Math.max(
      1,
      Number(page) || 1,
    );

  const limitNumber =
    Math.max(
      1,
      Number(limit) || 20,
    );

  const skip =
    (pageNumber - 1) *
    limitNumber;

  // =========================================================
  // DATA + TOTAL
  // =========================================================

  const [data, total] =
    await Promise.all([
      this.leadModel.aggregate([
        {
          $match: match,
        },

        // Stage
        {
          $lookup: {
            from: 'leadstages',

            localField:
              'stageId',

            foreignField:
              '_id',

            as: 'stage',
          },
        },

        {
          $unwind: {
            path: '$stage',

            preserveNullAndEmptyArrays:
              true,
          },
        },

        // Employee
        {
          $lookup: {
            from: 'users',

            let: {
              assignedToId: {
                $convert: {
                  input:
                    '$assignedTo',

                  to: 'objectId',

                  onError: null,

                  onNull: null,
                },
              },
            },

            pipeline: [
              {
                $match: {
                  $expr: {
                    $eq: [
                      '$_id',
                      '$$assignedToId',
                    ],
                  },
                },
              },

              {
                $project: {
                  _id: 1,
                  name: 1,
                  employeeId: 1,
                  email: 1,
                  number: 1,
                },
              },
            ],

            as: 'employee',
          },
        },

        {
          $unwind: {
            path: '$employee',

            preserveNullAndEmptyArrays:
              true,
          },
        },

        // Root employee
        {
          $lookup: {
            from: 'users',

            let: {
              rootEmployeeId: {
                $convert: {
                  input:
                    employeeId,

                  to: 'objectId',

                  onError: null,

                  onNull: null,
                },
              },
            },

            pipeline: [
              {
                $match: {
                  $expr: {
                    $eq: [
                      '$_id',
                      '$$rootEmployeeId',
                    ],
                  },
                },
              },

              {
                $project: {
                  _id: 1,
                  name: 1,
                  employeeId: 1,
                  email: 1,
                  number: 1,
                },
              },
            ],

            as: 'rootEmployee',
          },
        },

        {
          $unwind: {
            path: '$rootEmployee',

            preserveNullAndEmptyArrays:
              true,
          },
        },

        // Response
        {
          $project: {
            _id: 1,

            leadId: 1,

            name: 1,

            phone: 1,

            email: 1,

            source: 1,

            assignedTo: 1,

            stageName:
              '$stage.name',

            employeeName:
              '$employee.name',

            employeeEmployeeId:
              '$employee.employeeId',

            employeeEmail:
              '$employee.email',

            employeeNumber:
              '$employee.number',

            rootEmployeeName:
              '$rootEmployee.name',

            rootEmployeeId:
              '$rootEmployee._id',

            assignedDate: 1,

            createdAt: 1,
          },
        },

        {
          $sort: {
            assignedDate: -1,
            createdAt: -1,
          },
        },

        {
          $skip: skip,
        },

        {
          $limit:
            limitNumber,
        },
      ]),

      this.leadModel.countDocuments(
        match,
      ),
    ]);

  // =========================================================
  // RESPONSE
  // =========================================================

  return {
    total,

    page: pageNumber,

    limit: limitNumber,

    totalPages:
      Math.ceil(
        total /
          limitNumber,
      ),

    team: isTeam,

    employeeId,

    assignedDateRange:
      assignedRange
        ? {
            from:
              assignedRange.from,
            to:
              assignedRange.to,
          }
        : null,

    createdDateRange:
      createdRange
        ? {
            from:
              createdRange.from,
            to:
              createdRange.to,
          }
        : null,

    teamUserIds:
      isTeam
        ? assignedUserIds
        : [employeeId],

    mode: activityRange
      ? 'activity'
      : 'lead',

    activityDateRange:
      activityRange
        ? {
            from: activityRange.startDate,
            to: activityRange.endDate,
          }
        : null,

    // activity mode: when the lead was moved into this stage
    data: movedAtByLead.size
      ? data.map((row: any) => ({ ...row, stageMovedAt: movedAtByLead.get(String(row._id)) || null }))
      : data,
  };
}

async sourceCampaignWiseLeadRevenueReport(query: any) {
  const now = new Date();

  const getFilterRange = (filter: any) => {
    const value =
      String(filter || '').toLowerCase();

    let startDate: Date;
    let endDate: Date;

    if (value === 'today') {
      startDate = new Date(now);
      startDate.setHours(
        0,
        0,
        0,
        0,
      );

      endDate = new Date(now);
      endDate.setHours(
        23,
        59,
        59,
        999,
      );
    } else if (value === 'week') {
      startDate = new Date(now);
      startDate.setDate(
        startDate.getDate() - 6,
      );
      startDate.setHours(
        0,
        0,
        0,
        0,
      );

      endDate = new Date(now);
      endDate.setHours(
        23,
        59,
        59,
        999,
      );
    } else if (value === 'month') {
      startDate = new Date(
        now.getFullYear(),
        now.getMonth(),
        1,
        0,
        0,
        0,
        0,
      );

      endDate = new Date(
        now.getFullYear(),
        now.getMonth() + 1,
        0,
        23,
        59,
        59,
        999,
      );
    } else if (value === 'year') {
      startDate = new Date(
        now.getFullYear(),
        0,
        1,
        0,
        0,
        0,
        0,
      );

      endDate = new Date(
        now.getFullYear(),
        11,
        31,
        23,
        59,
        59,
        999,
      );
    } else {
      throw new BadRequestException(
        `Invalid date filter: ${filter}`,
      );
    }

    return {
      $gte: startDate,
      $lte: endDate,
    };
  };

  const getCustomRange = (
    fromValue: any,
    toValue: any,
    name: string,
  ) => {
    if (!fromValue || !toValue) {
      throw new BadRequestException(
        `${name}From and ${name}To are both required`,
      );
    }

    const from =
      new Date(fromValue);

    const to =
      new Date(toValue);

    if (
      Number.isNaN(from.getTime()) ||
      Number.isNaN(to.getTime())
    ) {
      throw new BadRequestException(
        `Invalid ${name} date`,
      );
    }

    from.setHours(
      0,
      0,
      0,
      0,
    );

    to.setHours(
      23,
      59,
      59,
      999,
    );

    if (from > to) {
      throw new BadRequestException(
        `${name}From cannot be greater than ${name}To`,
      );
    }

    const diffDays =
      Math.floor(
        (
          to.getTime() -
          from.getTime()
        ) /
          (
            1000 *
            60 *
            60 *
            24
          ),
      ) + 1;

    if (diffDays > 31) {
      throw new BadRequestException(
        `${name} date range cannot be more than 31 days`,
      );
    }

    return {
      $gte: from,
      $lte: to,
    };
  };

  const getDateRange = (
    filter: any,
    from: any,
    to: any,
    name: string,
  ) => {
    if (from || to) {
      return getCustomRange(
        from,
        to,
        name,
      );
    }

    if (filter) {
      return getFilterRange(
        filter,
      );
    }

    return null;
  };

  // =========================================================
  // LEAD CREATED DATE FILTER
  // =========================================================

  const leadCreatedRange =
    getDateRange(
      query.leadCreatedDateFilter,
      query.leadCreatedDateFrom,
      query.leadCreatedDateTo,
      'leadCreatedDate',
    );

  // =========================================================
  // ORDER CREATED DATE FILTER
  // =========================================================

  const orderCreatedRange =
    getDateRange(
      query.orderCreatedDateFilter,
      query.orderCreatedDateFrom,
      query.orderCreatedDateTo,
      'orderCreatedDate',
    );

  const hasLeadCreatedFilter =
    !!leadCreatedRange;

  const hasOrderCreatedFilter =
    !!orderCreatedRange;

  // =========================================================
  // DEFAULT
  // Current calendar month based on LEAD CREATED DATE
  // =========================================================

  const defaultLeadCreatedRange =
    !hasLeadCreatedFilter &&
    !hasOrderCreatedFilter
      ? getFilterRange('month')
      : null;

  // =========================================================
  // GET ADMISSION DONE STAGE
  // =========================================================

  const admissionStage =
    await this.leadStageModel
      .findOne({
        name: {
          $regex:
            /^admission done$/i,
        },
      })
      .select('_id')
      .lean();

  if (!admissionStage) {
    throw new BadRequestException(
      'Admission Done stage not found',
    );
  }

  // =========================================================
  // LEADS
  // Only required when:
  // 1. Lead created date filter exists
  // 2. Both lead + order filters exist
  // 3. No filter exists -> default current month
  // =========================================================

  let selectedLeads: any[] = [];

  const shouldFilterByLead =
    hasLeadCreatedFilter ||
    !!defaultLeadCreatedRange;

  if (shouldFilterByLead) {
    const leadMatch: any = {
      stageId:
        admissionStage._id,

      createdAt:
        leadCreatedRange ||
        defaultLeadCreatedRange,
    };

    if (query.source) {
      leadMatch.source =
        String(
          query.source,
        ).toLowerCase();
    }

    if (query.state) {
      leadMatch.state =
        query.state;
    }

    if (query.source_campaign) {
      leadMatch.source_campaign = {
        $regex:
          query.source_campaign,
        $options: 'i',
      };
    }

    selectedLeads =
      await this.leadModel
        .find(leadMatch)
        .select(
          `
            _id
            leadId
            name
            phone
            mobile
            email
            source
            source_campaign
            stageId
            createdAt
            assignedDate
          `,
        )
        .lean();
  }

  // =========================================================
  // LEAD CONTACTS
  // =========================================================

  const leadMobiles =
    shouldFilterByLead
      ? [
          ...new Set(
            selectedLeads
              .flatMap(
                (lead: any) => [
                  lead.phone,
                  lead.mobile,
                ],
              )
              .filter(Boolean)
              .map(
                (value: any) =>
                  String(value),
              ),
          ),
        ]
      : [];

  // =========================================================
  // ORDER MATCH
  // =========================================================

  const orderMatch: any = {
    Approved: true,

    // Only orders with actual received revenue (centralised definition)
    ...hasActualRevenueMatch(),
  };

  // ---------------------------------------------------------
  // CASE:
  // Lead created date is applied
  // Orders must belong to selected Admission Done leads
  // ---------------------------------------------------------

  if (shouldFilterByLead) {
    if (!leadMobiles.length) {
      orderMatch.mobile = {
        $in: [],
      };
    } else {
      orderMatch.mobile = {
        $in: leadMobiles,
      };
    }
  }

  // ---------------------------------------------------------
  // CASE:
  // Order created date is applied
  // Direct order date filtering
  // ---------------------------------------------------------

  if (hasOrderCreatedFilter) {
    orderMatch.orderDate =
      orderCreatedRange;
  }

  // =========================================================
  // GET ORDERS
  // =========================================================

  const orders =
    await this.orderModel
      .find(orderMatch)
      .lean();

  // =========================================================
  // CALCULATE ORDER REVENUE
  // =========================================================

  const formattedOrders =
    orders
      .map((order: any) => {
        // Actual received revenue (centralised definition)
        const revenue =
          calculateActualRevenue(order).total;

        return {
          ...order,

          calculatedRevenue:
            revenue,
        };
      })
      .filter(
        (order: any) =>
          Number(
            order.calculatedRevenue ||
              0,
          ) > 0,
      );

  // =========================================================
  // ORDER DATE ONLY
  // Get leads for campaign/source mapping
  // But DO NOT filter orders using lead date
  // =========================================================

  if (
    !shouldFilterByLead &&
    formattedOrders.length
  ) {
    const orderMobiles = [
      ...new Set(
        formattedOrders
          .map(
            (order: any) =>
              order.mobile,
          )
          .filter(Boolean)
          .map(
            (value: any) =>
              String(value),
          ),
      ),
    ];

    const leadMatch: any = {
      phone: {
        $in: orderMobiles,
      },
    };

    if (query.source) {
      leadMatch.source =
        String(
          query.source,
        ).toLowerCase();
    }

    if (query.state) {
      leadMatch.state =
        query.state;
    }

    if (query.stageId) {
      leadMatch.stageId =
        new Types.ObjectId(
          query.stageId,
        );
    }

    if (query.stage) {
      const stage =
        await this.leadStageModel
          .findOne({
            name: {
              $regex:
                query.stage,
              $options: 'i',
            },
          })
          .select('_id')
          .lean();

      if (stage) {
        leadMatch.stageId =
          stage._id;
      }
    }

    selectedLeads =
      await this.leadModel
        .find(leadMatch)
        .populate(
          'stageId',
          'name order',
        )
        .lean();
  }

  // =========================================================
  // EMPTY RESPONSE
  // =========================================================

  if (!formattedOrders.length) {
    return {
      startDate:
        shouldFilterByLead
          ? (
              leadCreatedRange ||
              defaultLeadCreatedRange
            )?.$gte || null
          : orderCreatedRange?.$gte ||
            null,

      endDate:
        shouldFilterByLead
          ? (
              leadCreatedRange ||
              defaultLeadCreatedRange
            )?.$lte || null
          : orderCreatedRange?.$lte ||
            null,

      campaigns: [],

      data: [],

      totals: {
        total: {
          totalLead: 0,
          revenue: 0,
        },

        byCampaign: {},
      },

      stats: {
        totalLead: 0,
        totalRevenue: 0,
        totalOrders: 0,
      },
    };
  }

  // =========================================================
  // MAP LEADS BY PHONE
  // =========================================================

  const leadByPhone =
    new Map<string, any>();

  selectedLeads.forEach(
    (lead: any) => {
      if (lead.phone) {
        leadByPhone.set(
          String(lead.phone),
          lead,
        );
      }

      if (lead.mobile) {
        leadByPhone.set(
          String(lead.mobile),
          lead,
        );
      }
    },
  );

  // =========================================================
  // GROUP DATA
  // =========================================================

  const groupedData =
    new Map<string, any>();

  formattedOrders.forEach(
    (order: any) => {
      const lead =
        leadByPhone.get(
          String(order.mobile),
        );

      if (!lead) {
        return;
      }

      const source =
        lead.source ||
        'Unknown';

      const campaignName =
        lead.source_campaign ||
        'Unknown';

      if (
        !groupedData.has(source)
      ) {
        groupedData.set(
          source,
          {
            source,

            campaigns:
              new Map(),
          },
        );
      }

      const sourceGroup =
        groupedData.get(source);

      if (
        !sourceGroup.campaigns.has(
          campaignName,
        )
      ) {
        sourceGroup.campaigns.set(
          campaignName,
          {
            campaignName,

            revenue: 0,

            leadIds:
              new Set<string>(),

            orders: [],
          },
        );
      }

      const campaign =
        sourceGroup.campaigns.get(
          campaignName,
        );

      campaign.revenue +=
        Number(
          order.calculatedRevenue ||
            0,
        );

      campaign.leadIds.add(
        String(lead._id),
      );

      campaign.orders.push({
        ...order,

        lead: {
          _id: lead._id,

          leadId:
            lead.leadId,

          name:
            lead.name,

          phone:
            lead.phone,

          email:
            lead.email,

          source:
            lead.source,

          source_campaign:
            lead.source_campaign,

          stageId:
            lead.stageId,
        },

        calculatedRevenue:
          Number(
            order.calculatedRevenue ||
              0,
          ),
      });
    },
  );

  // =========================================================
  // CAMPAIGNS
  // =========================================================

  const allCampaigns =
    new Set<string>();

  const sourceNames:
    string[] = [];

  groupedData.forEach(
    (item) => {
      sourceNames.push(
        item.source,
      );

      item.campaigns.forEach(
        (campaign: any) => {
          allCampaigns.add(
            campaign.campaignName,
          );
        },
      );
    },
  );

  const campaigns =
    Array.from(
      allCampaigns,
    ).sort();

  const activeRange =
    shouldFilterByLead
      ? (
          leadCreatedRange ||
          defaultLeadCreatedRange
        )
      : orderCreatedRange;

  const response: any = {
    startDate:
      activeRange?.$gte || null,

    endDate:
      activeRange?.$lte || null,

    campaigns,

    data: [],

    totals: {
      total: {
        totalLead: 0,

        revenue: 0,
      },

      byCampaign: {},
    },

    stats: {
      totalLead: 0,

      totalRevenue: 0,

      totalOrders:
        formattedOrders.length,
    },
  };

  // =========================================================
  // RESPONSE DATA
  // =========================================================

  sourceNames
    .sort()
    .forEach(
      (source) => {
        const sourceData =
          groupedData.get(
            source,
          );

        const row: any = {
          source,
        };

        campaigns.forEach(
          (campaignName) => {
            const campaign =
              sourceData.campaigns.get(
                campaignName,
              );

            if (campaign) {
              const leadCount =
                campaign.leadIds.size;

              row[
                `${campaignName}_lead`
              ] =
                leadCount;

              row[
                `${campaignName}_revenue`
              ] =
                campaign.revenue;

              row[
                `${campaignName}_orders`
              ] =
                campaign.orders;

              if (
                !response
                  .totals
                  .byCampaign[
                    campaignName
                  ]
              ) {
                response
                  .totals
                  .byCampaign[
                    campaignName
                  ] = {
                    totalLead: 0,

                    revenue: 0,
                  };
              }

              response
                .totals
                .byCampaign[
                  campaignName
                ]
                .totalLead +=
                leadCount;

              response
                .totals
                .byCampaign[
                  campaignName
                ]
                .revenue +=
                campaign.revenue;

              response
                .totals
                .total
                .totalLead +=
                leadCount;

              response
                .totals
                .total
                .revenue +=
                campaign.revenue;

              response
                .stats
                .totalRevenue +=
                campaign.revenue;

              response
                .stats
                .totalLead +=
                leadCount;
            } else {
              row[
                `${campaignName}_lead`
              ] = 0;

              row[
                `${campaignName}_revenue`
              ] = 0;

              row[
                `${campaignName}_orders`
              ] = [];
            }
          },
        );

        row.totalLead =
          campaigns.reduce(
            (sum, campaign) =>
              sum +
              (
                row[
                  `${campaign}_lead`
                ] || 0
              ),
            0,
          );

        row.totalRevenue =
          campaigns.reduce(
            (sum, campaign) =>
              sum +
              (
                row[
                  `${campaign}_revenue`
                ] || 0
              ),
            0,
          );

        response.data.push(
          row,
        );
      },
    );

  return response;
}

  async stateLeadStageRevenueReport(query: any) {
    const now = new Date();
    let startDate = new Date(now.getFullYear(), now.getMonth(), 1);
    let endDate = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

    if (query.dateFilter) {
      const filter = query.dateFilter.toString().toLowerCase();
      if (filter === 'today') {
        startDate = new Date(now);
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
      } else if (filter === 'week') {
        startDate = new Date(now);
        startDate.setDate(now.getDate() - 6);
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
      } else if (filter === 'month') {
        startDate = new Date(now.getFullYear(), now.getMonth(), 1);
        endDate = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
      } else if (filter === 'year') {
        startDate = new Date(now.getFullYear(), 0, 1);
        endDate = new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999);
      }
    }

    if (query.fromDate) {
      const from = new Date(query.fromDate);
      if (!Number.isNaN(from.getTime())) {
        startDate = new Date(from);
        startDate.setHours(0, 0, 0, 0);
      }
    }

    if (query.toDate) {
      const to = new Date(query.toDate);
      if (!Number.isNaN(to.getTime())) {
        endDate = new Date(to);
        endDate.setHours(23, 59, 59, 999);
      }
    }

    const leadMatch: any = {
      createdAt: { $gte: startDate, $lte: endDate },
    };

    if (query.state) {
      leadMatch.state = containsRegex(query.state);
    }

    const leads = await this.leadModel
      .find(leadMatch)
      .populate('stageId', 'name order')
      .select('phone state stageId')
      .lean();

    const filteredLeads = query.leadStage
      ? leads.filter((lead) => {
        const stageName = String((lead.stageId as any)?.name || '').toLowerCase();
        return stageName.includes(String(query.leadStage).toLowerCase());
      })
      : leads;

    if (!filteredLeads.length) {
      return {
        startDate,
        endDate,
        filters: {
          state: query.state || null,
          leadStage: query.leadStage || null,
        },
        states: [],
        leadStages: [],
        data: [],
        summary: {
          totalRevenue: 0,
          totalLeads: 0,
          totalOrders: 0,
        },
      };
    }

    const leadPhones = filteredLeads.map((lead) => lead.phone).filter(Boolean);
    // Approved orders only; revenue = actual received revenue (centralised
    // definition) computed in MongoDB. Previously countedRevenue was used.
    const orders: any[] = await this.orderModel.aggregate([
      {
        $match: {
          Approved: true,
          mobile: { $in: leadPhones },
          orderDate: { $gte: startDate, $lte: endDate },
        },
      },
      { $project: { mobile: 1, calculatedRevenue: buildActualRevenueExpression() } },
    ]);

    const ordersByPhone = new Map<string, any[]>();
    orders.forEach((order) => {
      const key = String(order.mobile || '');
      if (!key) return;
      if (!ordersByPhone.has(key)) {
        ordersByPhone.set(key, []);
      }
      ordersByPhone.get(key)?.push(order);
    });

    const stateSet = new Set<string>();
    const stageSet = new Set<string>();
    const rowMap = new Map<string, any>();

    const getRevenueForLead = (phone: string) => {
      const leadOrders = ordersByPhone.get(phone) || [];
      return leadOrders.reduce((sum, order) => sum + (order.calculatedRevenue || 0), 0);
    };

    filteredLeads.forEach((lead: any) => {
      const state = lead.state || 'Unknown';
      const stageName = (lead.stageId as any)?.name || 'Unknown';
      const stageOrder = Number((lead.stageId as any)?.order || 999999);
      const revenue = getRevenueForLead(String(lead.phone || ''));

      stateSet.add(state);
      stageSet.add(stageName);

      const rowKey = stageName;
      const existing = rowMap.get(rowKey) || {
        leadStage: stageName,
        stageOrder,
        totalRevenue: 0,
        totalLeads: 0,
      };

      existing[state] = (existing[state] || 0) + revenue;
      existing.totalRevenue += revenue;
      existing.totalLeads += 1;
      existing.stageOrder = Math.min(existing.stageOrder || 999999, stageOrder);
      rowMap.set(rowKey, existing);
    });

    const states = Array.from(stateSet).sort((a, b) => a.localeCompare(b));
    const leadStages = Array.from(stageSet).sort((a, b) => a.localeCompare(b));

    const data = Array.from(rowMap.values())
      .map((row: any) => {
        const finalRow: any = {
          leadStage: row.leadStage,
          totalRevenue: row.totalRevenue,
          totalLeads: row.totalLeads,
        };

        states.forEach((state) => {
          finalRow[state] = row[state] || 0;
        });

        return finalRow;
      })
      .sort((a, b) => {
        const aRow = rowMap.get(a.leadStage);
        const bRow = rowMap.get(b.leadStage);
        return (aRow?.stageOrder || 999999) - (bRow?.stageOrder || 999999);
      });

    const summary = {
      totalRevenue: orders.reduce((sum, order) => sum + (order.calculatedRevenue || 0), 0),
      totalLeads: filteredLeads.length,
      totalOrders: orders.length,
    };

    return {
      startDate,
      endDate,
      filters: {
        state: query.state || null,
        leadStage: query.leadStage || null,
      },
      states,
      leadStages,
      data,
      summary,
    };
  }

async employeePoolRevenueReport(query: any) {
  const now = new Date();

  let startDate = new Date(
    now.getFullYear(),
    now.getMonth(),
    1,
  );

  let endDate = new Date(
    now.getFullYear(),
    now.getMonth() + 1,
    0,
    23,
    59,
    59,
    999,
  );

  // ============================================================
  // DATE FILTER
  // ============================================================

  if (query.dateFilter) {
    const filter = query.dateFilter
      .toString()
      .toLowerCase();

    if (filter === 'month') {
      startDate = new Date(
        now.getFullYear(),
        now.getMonth(),
        1,
      );

      endDate = new Date(
        now.getFullYear(),
        now.getMonth() + 1,
        0,
        23,
        59,
        59,
        999,
      );
    }

    if (filter === 'today') {
      startDate = new Date(now);
      startDate.setHours(0, 0, 0, 0);

      endDate = new Date(now);
      endDate.setHours(23, 59, 59, 999);
    }

    if (filter === 'week') {
      startDate = new Date(now);
      startDate.setDate(now.getDate() - 6);
      startDate.setHours(0, 0, 0, 0);

      endDate = new Date(now);
      endDate.setHours(23, 59, 59, 999);
    }

    if (filter === 'year') {
      startDate = new Date(
        now.getFullYear(),
        0,
        1,
      );

      endDate = new Date(
        now.getFullYear(),
        11,
        31,
        23,
        59,
        59,
        999,
      );
    }
  }

  // ============================================================
  // CUSTOM DATE RANGE
  // ============================================================

  if (query.fromDate) {
    const from = new Date(query.fromDate);

    if (!Number.isNaN(from.getTime())) {
      startDate = new Date(from);
      startDate.setHours(0, 0, 0, 0);
    }
  }

  if (query.toDate) {
    const to = new Date(query.toDate);

    if (!Number.isNaN(to.getTime())) {
      endDate = new Date(to);
      endDate.setHours(23, 59, 59, 999);
    }
  }

  // ============================================================
  // LEVEL
  // ============================================================

  const levelNumber = this.resolveLevel(query.level);

  if (levelNumber === null) {
    return {
      startDate,
      endDate,
      months: [],
      pools: [],
      employees: [],
    };
  }

  const levelUserIds =
    await this.getUserIdsByRoleLevel(levelNumber);

  if (!levelUserIds.length) {
    return {
      startDate,
      endDate,
      months: [],
      pools: [],
      employees: [],
    };
  }

  // ============================================================
  // TEAM FILTER
  // ============================================================

  const teamFilter =
    query.team === true ||
    query.team === 'true' ||
    query.teamFilter === true ||
    query.teamFilter === 'true';

  const selectedCounsellorId =
    query.counsellorId
      ? String(query.counsellorId)
      : null;

  // ============================================================
  // GET ROOT EMPLOYEES
  // ============================================================

  let rootUsers = await this.userModel
    .find({
      _id: {
        $in: levelUserIds,
      },
      status: 'active',
    })
    .select(
      'name email number employeeId role createdAt',
    )
    .lean();

  // ============================================================
  // SELECTED COUNSELLOR
  // ============================================================

  if (selectedCounsellorId) {
    const selectedCounsellor =
      await this.userModel
        .findOne({
          _id: selectedCounsellorId,
          status: 'active',
        })
        .populate('role', 'level')
        .select(
          'name email number employeeId role createdAt',
        )
        .lean();

    if (
      !selectedCounsellor ||
      Number(
        (selectedCounsellor as any)?.role?.level,
      ) !== levelNumber
    ) {
      return {
        startDate,
        endDate,
        months: [],
        pools: [],
        employees: [],
      };
    }

    rootUsers = [selectedCounsellor];
  }

  // ============================================================
  // BUILD USER SCOPE
  // ============================================================

  const rootUsersById =
    new Map<string, any>();

  const ownerByUserId =
    new Map<string, string>();

  const allAllowedUserIds =
    new Set<string>();
const teamSizeByEmployeeId =
  new Map<string, number>();

for (const rootUser of rootUsers) {
  const rootId =
    rootUser._id.toString();

  rootUsersById.set(
    rootId,
    rootUser,
  );

  // ============================================================
  // FULL SUBTREE
  // Root + direct + indirect subordinates
  //
  // Example:
  // A -> [A, B, C, D, E]
  // ============================================================

  const subtreeIds =
    await this.getUserAndSubordinateIds(
      rootId,
    );

  const uniqueSubtreeIds =
    [
      ...new Set(
        subtreeIds.map(
          (id: any) => id.toString(),
        ),
      ),
    ];

  // ============================================================
  // DIRECT SUBORDINATES
  // Used ONLY for teamSize
  //
  // Example:
  // A -> [A, B, C]
  // teamSize = 2
  // ============================================================

  const directSubordinateIds =
    await this.getUserAndDirectSubordinateIds(
      rootId,
    );

  const uniqueDirectSubordinateIds =
    [
      ...new Set(
        directSubordinateIds
          .map(
            (id: any) => id.toString(),
          )
          .filter(
            (id) => id !== rootId,
          ),
      ),
    ];

  teamSizeByEmployeeId.set(
    rootId,
    uniqueDirectSubordinateIds.length,
  );

  // ============================================================
  // ALL USERS WHOSE REVENUE BELONGS TO THIS ROOT
  // ============================================================

  for (const memberId of uniqueSubtreeIds) {
    const id = memberId.toString();

    allAllowedUserIds.add(id);

    // IMPORTANT:
    // Always assign the employee to its root.
    // Do NOT depend on teamFilter.
    ownerByUserId.set(
      id,
      rootId,
    );
  }
}

  if (!allAllowedUserIds.size) {
    return {
      startDate,
      endDate,
      months: [],
      pools: [],
      employees: [],
    };
  }

  const allowedUserIdStrings =
    Array.from(allAllowedUserIds);

  // ============================================================
  // POOL FILTER
  // ============================================================

  let poolObjectId: Types.ObjectId | null = null;

  if (
    query.poolId &&
    Types.ObjectId.isValid(query.poolId)
  ) {
    poolObjectId =
      new Types.ObjectId(query.poolId);
  }

  // ============================================================
  // REVENUE AGGREGATION
  // ============================================================

  const revenueRows =
    await this.orderModel.aggregate([
      {
        $addFields: {
          normalizedPoolId: {
            $convert: {
              input: '$courseVertical',
              to: 'objectId',
              onError: null,
              onNull: null,
            },
          },

          normalizedEmployeeId: {
            $convert: {
              input: '$counsellorId',
              to: 'string',
              onError: null,
              onNull: null,
            },
          },

          monthLabel: {
            $concat: [
              {
                $dateToString: {
                  format: '%b',
                  date: '$orderDate',
                  timezone: getServerTimezone(),
                },
              },
              "'",
              {
                $substr: [
                  {
                    $toString: {
                      $year: { date: '$orderDate', timezone: getServerTimezone() },
                    },
                  },
                  2,
                  2,
                ],
              },
            ],
          },

          ...buildRevenueAddFields(),
        },
      },

      {
        $match: {
          Approved: true,

          orderDate: {
            $gte: startDate,
            $lte: endDate,
          },

          normalizedPoolId: {
            $ne: null,
          },

          normalizedEmployeeId: {
            $in: allowedUserIdStrings,
          },

          calculatedRevenue: {
            $gt: 0,
          },

          ...(poolObjectId
            ? {
                normalizedPoolId:
                  poolObjectId,
              }
            : {}),
        },
      },

      {
        $group: {
          _id: {
            poolId:
              '$normalizedPoolId',

            employeeId:
              '$normalizedEmployeeId',

            month:
              '$monthLabel',
          },

          revenue: {
            $sum: '$calculatedRevenue',
          },

          orders: {
            $push: {
              orderId: '$_id',

              studentName: '$studentName',

              email: '$email',

              mobile: '$mobile',

              fatherName: '$fatherName',

              courseName: '$courseName',

              courseDuration:
                '$courseDuration',

              paymentMode:
                '$paymentMode',

              orderDate:
                '$orderDate',

              feeDepositDate:
                '$feeDepositDate',

              totalFee:
                '$totalFee',

              discount:
                '$discount',

              finalFee:
                '$finalFee',

              revenue:
                '$calculatedRevenue',

              // Per-source actual received revenue (centralised definition)
              loanDisbursementAmount:
                '$loanRevenue',

              lumpsumTotalReceived:
                '$lumpsumRevenue',

              subscriptionRevenue:
                '$subscriptionRevenue',

              creditRevenue:
                '$creditRevenue',

              status: '$status',

              approved: '$Approved',
            },
          },
        },
      },

      {
        $lookup: {
          from: 'pools',

          localField:
            '_id.poolId',

          foreignField: '_id',

          as: 'pool',
        },
      },

      {
        $unwind: {
          path: '$pool',

          preserveNullAndEmptyArrays: true,
        },
      },

      {
        $project: {
          poolId:
            '$_id.poolId',

          poolName: {
            $ifNull: [
              '$pool.name',
              'Unknown',
            ],
          },

          employeeId:
            '$_id.employeeId',

          month:
            '$_id.month',

          revenue: 1,

          orders: 1,
        },
      },

      {
        $sort: {
          employeeId: 1,
          poolName: 1,
          month: 1,
        },
      },
    ]);

  // ============================================================
  // MONTH ORDER
  // ============================================================

  const monthOrder = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];

  const months = Array.from(
    new Set(
      revenueRows.map(
        (row) => row.month,
      ),
    ),
  ).sort((a, b) => {
    const [ma, ya] =
      String(a).split("'");

    const [mb, yb] =
      String(b).split("'");

    const valueA =
      Number(`20${ya}`) * 100 +
      monthOrder.indexOf(ma);

    const valueB =
      Number(`20${yb}`) * 100 +
      monthOrder.indexOf(mb);

    return valueA - valueB;
  });

  // ============================================================
  // EMPLOYEE MAP
  // ============================================================

  const employeeMap =
    new Map<string, any>();

  for (const rootUser of rootUsers) {
    const rootId =
      rootUser._id.toString();
    const teamSize = teamSizeByEmployeeId.get(
            rootId,
          ) || 0;
    employeeMap.set(
      rootId,
      {
        employeeId:
          rootId,

        employeeName:
          rootUser.name || 'Unknown',

        employeeEmail:
          rootUser.email || null,

        employeeNumber:
          rootUser.number || null,

        employeeEmployeeId:
          rootUser.employeeId || null,

        // NEW
        teamSize:teamSize + 1,

        hasTeam:
          (teamSizeByEmployeeId.get(
            rootId,
          ) || 0) > 0,

        poolData:
          new Map<string, any>(),
      },
    );
  }

  // ============================================================
  // BUILD REVENUE DATA
  // ============================================================
const totalRevenue =
  revenueRows.reduce(
    (total, row) =>
      total + Number(row.revenue || 0),
    0,
  );
  revenueRows.forEach((row) => {
    const employeeId =
      String(
        row.employeeId || '',
      );

    if (!employeeId) {
      return;
    }

    const rootId =
  ownerByUserId.get(employeeId) ||
  employeeId;

    const sourceUser =
      rootUsersById.get(rootId);

    const existing =
      employeeMap.get(rootId) || {
        employeeId:
          rootId,

        employeeName:
          sourceUser?.name ||
          'Unknown',

        employeeEmail:
          sourceUser?.email ||
          null,

        employeeNumber:
          sourceUser?.number ||
          null,

        employeeEmployeeId:
          sourceUser?.employeeId ||
          null,

        teamSize:
          teamSizeByEmployeeId.get(
            rootId,
          ) || 0,

        hasTeam:
          (teamSizeByEmployeeId.get(
            rootId,
          ) || 0) > 0,

        poolData:
          new Map<string, any>(),
      };

    const poolId =
      row.poolId?.toString() ||
      'unknown';

    const poolEntry =
      existing.poolData.get(poolId) || {
        poolId,

        poolName:
          row.poolName ||
          'Unknown',

        revenueByMonth: {},

        orders: [],
      };

    poolEntry.revenueByMonth[
      row.month
    ] =
      (
        poolEntry.revenueByMonth[
          row.month
        ] || 0
      ) + row.revenue;

    if (
      Array.isArray(row.orders) &&
      row.orders.length
    ) {
      poolEntry.orders.push(
        ...row.orders,
      );
    }

    existing.poolData.set(
      poolId,
      poolEntry,
    );

    employeeMap.set(
      rootId,
      existing,
    );
  });

  // ============================================================
  // POOLS
  // ============================================================

  const pools =
    Array.from(
      new Map(
        revenueRows
          .map(
            (row) =>
              [
                row.poolId?.toString(),
                row.poolName ||
                  'Unknown',
              ] as const,
          )
          .filter(
            ([poolId]) =>
              Boolean(poolId),
          ),
      ).entries(),
    ).map(
      ([poolId, poolName]) => ({
        poolId,
        poolName,
      }),
    );

  // ============================================================
  // FINAL RESPONSE
  // ============================================================

  const employees =
  Array.from(
    employeeMap.values(),
  )
    .map((emp) => {
      // ============================================================
      // TOTAL REVENUE FOR THIS EMPLOYEE
      // Own + complete subordinate hierarchy
      // ============================================================

      const employeeTotalRevenue =
        Array.from(
          emp.poolData.values(),
        ).reduce(
          (
            total: number,
            pool: any,
          ) => {
            const monthlyRevenue =
              Object.values(
                pool.revenueByMonth || {},
              ) as number[];

            const poolRevenue =
              monthlyRevenue.reduce(
                (
                  sum: number,
                  value: number,
                ) => {
                  return (
                    sum +
                    Number(value || 0)
                  );
                },
                0,
              );

            return total + poolRevenue;
          },
          0,
        );

      return {
        employeeId:
          emp.employeeId,

        employeeName:
          emp.employeeName,

        employeeEmail:
          emp.employeeEmail,

        employeeNumber:
          emp.employeeNumber,

        employeeEmployeeId:
          emp.employeeEmployeeId,

        // Direct subordinate count only
        teamSize:
          emp.teamSize,

        hasTeam:
          emp.hasTeam,

        // Combined revenue:
        // Own + all employees under this employee
        totalRevenue:
          employeeTotalRevenue,

        pools:
          pools.map(
            (reportPool) => {
              const existingPool =
                emp.poolData.get(
                  reportPool.poolId,
                );

              // ======================================================
              // TOTAL REVENUE FOR THIS PARTICULAR POOL
              // Across all selected months
              // ======================================================

              const monthlyPoolRevenue =
                Object.values(
                  existingPool
                    ?.revenueByMonth || {},
                ) as number[];

              const poolTotalRevenue =
                monthlyPoolRevenue.reduce(
                  (
                    sum: number,
                    value: number,
                  ) => {
                    return (
                      sum +
                      Number(value || 0)
                    );
                  },
                  0,
                );

              return {
                poolId:
                  reportPool.poolId,

                poolName:
                  reportPool.poolName,

                // Total revenue for this particular pool
                // for the selected date range
                totalRevenue:
                  poolTotalRevenue,

                revenueByMonth:
                  months.map(
                    (month) => ({
                      month,

                      revenue:
                        Number(
                          existingPool
                            ?.revenueByMonth
                            ?.[month] || 0,
                        ),
                    }),
                  ),

                orders:
                  existingPool
                    ?.orders || [],
              };
            },
          ),
      };
    })
    .sort((a, b) =>
      a.employeeName.localeCompare(
        b.employeeName,
      ),
    );

  return {
    startDate,
    endDate,

    months,
    totalRevenue,
    pools,

    employees,

    filters: {
      level:
        levelNumber,

      team:
        teamFilter,

      counsellorId:
        selectedCounsellorId,
    },
  };
}

async employeePoolRevenueTeamReport(query: any) {
  const now = new Date();

  // ============================================================
  // DATE FILTER
  // ============================================================

  let startDate = new Date(
    now.getFullYear(),
    now.getMonth(),
    1,
  );

  let endDate = new Date(
    now.getFullYear(),
    now.getMonth() + 1,
    0,
    23,
    59,
    59,
    999,
  );

  if (query.dateFilter) {
    const filter =
      query.dateFilter
        .toString()
        .toLowerCase();

    if (filter === 'month') {
      startDate = new Date(
        now.getFullYear(),
        now.getMonth(),
        1,
      );

      endDate = new Date(
        now.getFullYear(),
        now.getMonth() + 1,
        0,
        23,
        59,
        59,
        999,
      );
    }

    if (filter === 'today') {
      startDate = new Date(now);
      startDate.setHours(0, 0, 0, 0);

      endDate = new Date(now);
      endDate.setHours(23, 59, 59, 999);
    }

    if (filter === 'week') {
      startDate = new Date(now);
      startDate.setDate(now.getDate() - 6);
      startDate.setHours(0, 0, 0, 0);

      endDate = new Date(now);
      endDate.setHours(23, 59, 59, 999);
    }

    if (filter === 'year') {
      startDate = new Date(
        now.getFullYear(),
        0,
        1,
      );

      endDate = new Date(
        now.getFullYear(),
        11,
        31,
        23,
        59,
        59,
        999,
      );
    }
  }

  // ============================================================
  // CUSTOM DATE
  // ============================================================

  if (query.fromDate) {
    const from =
      new Date(query.fromDate);

    if (!Number.isNaN(from.getTime())) {
      startDate = new Date(from);
      startDate.setHours(0, 0, 0, 0);
    }
  }

  if (query.toDate) {
    const to =
      new Date(query.toDate);

    if (!Number.isNaN(to.getTime())) {
      endDate = new Date(to);
      endDate.setHours(23, 59, 59, 999);
    }
  }

  // ============================================================
  // REQUIRED EMPLOYEE ID
  // ============================================================

  const employeeId =
    query.employeeId ||
    query.counsellorId;

  if (!employeeId) {
    return {
      message: 'employeeId is required',
      startDate,
      endDate,
      months: [],
      pools: [],
      employees: [],
    };
  }

  const employeeObjectId =
    Types.ObjectId.isValid(employeeId)
      ? new Types.ObjectId(employeeId)
      : null;

  if (!employeeObjectId) {
    return {
      message: 'Invalid employeeId',
      startDate,
      endDate,
      months: [],
      pools: [],
      employees: [],
    };
  }

  // ============================================================
  // GET SELECTED EMPLOYEE
  // ============================================================

  const selectedEmployee =
    await this.userModel
      .findOne({
        _id: employeeObjectId,
        status: 'active',
      })
      .populate(
        'role',
        'level',
      )
      .select(
        'name email number employeeId role createdAt',
      )
      .lean();

  if (!selectedEmployee) {
    return {
      message: 'Employee not found',
      startDate,
      endDate,
      months: [],
      pools: [],
      employees: [],
    };
  }

  const selectedEmployeeId =
    selectedEmployee._id.toString();

  // ============================================================
  // GET DIRECT TEAM MEMBERS
  // ============================================================

  const directTeam =
    await this.userLogic.getDirectUsersUnder(
      selectedEmployee,
    );

  // ============================================================
  // NORMALIZE USERS
  // ============================================================

  const teamUsers =
    directTeam
      .map((member: any) => {
        const id =
          member?._id?.toString?.() ||
          member?.id?.toString?.();

        if (!id) {
          return null;
        }

        return {
          ...member,
          _id: id,
        };
      })
      .filter(Boolean)
      .filter(
        (member: any, index: number, arr: any[]) =>
          arr.findIndex(
            (item: any) =>
              item._id === member._id,
          ) === index,
      );

  // ============================================================
  // USER IDS
  // ============================================================

  const allAllowedUserIds =
    new Set<string>();

  const ownerByUserId =
    new Map<string, string>();

  const teamSizeByUserId =
    new Map<string, number>();

  const employeeMap =
    new Map<string, any>();

  // ============================================================
  // PROCESS SELECTED EMPLOYEE + DIRECT MEMBERS
  // ============================================================

  for (const member of teamUsers) {
    const memberId =
      member._id.toString();

    // ----------------------------------------------------------
    // Selected employee himself
    // ----------------------------------------------------------

    if (memberId === selectedEmployeeId) {
      allAllowedUserIds.add(
        memberId,
      );

      ownerByUserId.set(
        memberId,
        memberId,
      );

      // Get complete descendants
      const subtreeIds =
        await this.getUserAndSubordinateIds(
          memberId,
        );

      const uniqueSubtreeIds =
        Array.from(
          new Set(
            subtreeIds.map((id: any) =>
              id.toString(),
            ),
          ),
        ).filter(
          (id) =>
            id !== memberId,
        );

      // Number of people below selected employee
      teamSizeByUserId.set(
        memberId,
        uniqueSubtreeIds.length,
      );

      // For revenue:
      // selected employee owns his complete subtree
      for (const childId of uniqueSubtreeIds) {
        allAllowedUserIds.add(
          childId,
        );

        ownerByUserId.set(
          childId,
          memberId,
        );
      }

      continue;
    }

    // ----------------------------------------------------------
    // Direct team member
    // ----------------------------------------------------------

    allAllowedUserIds.add(
      memberId,
    );

    ownerByUserId.set(
      memberId,
      memberId,
    );

    // Get this employee's complete subtree
    const subtreeIds =
      await this.getUserAndSubordinateIds(
        memberId,
      );

    const uniqueSubtreeIds =
      Array.from(
        new Set(
          subtreeIds.map((id: any) =>
            id.toString(),
          ),
        ),
      ).filter(
        (id) =>
          id !== memberId,
      );

    // teamSize = descendants only
    teamSizeByUserId.set(
      memberId,
      uniqueSubtreeIds.length,
    );

    // Add descendants for revenue
    for (const childId of uniqueSubtreeIds) {
      allAllowedUserIds.add(
        childId,
      );

      ownerByUserId.set(
        childId,
        memberId,
      );
    }
  }

  // ============================================================
  // DEBUG
  // ============================================================

  console.log(
    'employeePoolRevenueTeamReport hierarchy',
    {
      selectedEmployeeId,

      returnedEmployees:
        teamUsers.map(
          (user: any) => ({
            id: user._id,
            name: user.name,
          }),
        ),

      teamSizes:
        Array.from(
          teamSizeByUserId.entries(),
        ),

      allAllowedUserIds:
        Array.from(
          allAllowedUserIds,
        ),
    },
  );

  // ============================================================
  // NO USERS
  // ============================================================

  if (!allAllowedUserIds.size) {
    return {
      startDate,
      endDate,
      months: [],
      pools: [],
      employees: [],
      parentEmployee: {
        employeeId:
          selectedEmployeeId,
        employeeName:
          selectedEmployee.name,
        employeeEmail:
          selectedEmployee.email,
        employeeNumber:
          selectedEmployee.number,
        employeeEmployeeId:
          selectedEmployee.employeeId,
      },
      filters: {
        level:
          (selectedEmployee as any)
            ?.role?.level || null,

        team: true,

        employeeId:
          selectedEmployeeId,
      },
    };
  }

  const allowedUserIdStrings =
    Array.from(
      allAllowedUserIds,
    );

  // ============================================================
  // POOL FILTER
  // ============================================================

  let poolObjectId:
    Types.ObjectId | null = null;

  if (
    query.poolId &&
    Types.ObjectId.isValid(
      query.poolId,
    )
  ) {
    poolObjectId =
      new Types.ObjectId(
        query.poolId,
      );
  }

  // ============================================================
  // REVENUE AGGREGATION
  // ============================================================

  const revenueRows =
    await this.orderModel.aggregate([
      {
        $addFields: {
          normalizedPoolId: {
            $convert: {
              input: '$courseVertical',
              to: 'objectId',
              onError: null,
              onNull: null,
            },
          },

          normalizedEmployeeId: {
            $convert: {
              input: '$counsellorId',
              to: 'string',
              onError: null,
              onNull: null,
            },
          },

          monthLabel: {
            $concat: [
              {
                $dateToString: {
                  format: '%b',
                  date: '$orderDate',
                  timezone: getServerTimezone(),
                },
              },
              "'",
              {
                $substr: [
                  {
                    $toString: {
                      $year: { date: '$orderDate', timezone: getServerTimezone() },
                    },
                  },
                  2,
                  2,
                ],
              },
            ],
          },

          ...buildRevenueAddFields(),
        },
      },

      {
        $match: {
          Approved: true,

          orderDate: {
            $gte: startDate,
            $lte: endDate,
          },

          normalizedPoolId: {
            $ne: null,
          },

          normalizedEmployeeId: {
            $in:
              allowedUserIdStrings,
          },

          calculatedRevenue: {
            $gt: 0,
          },

          ...(poolObjectId
            ? {
                normalizedPoolId:
                  poolObjectId,
              }
            : {}),
        },
      },

      {
        $group: {
          _id: {
            poolId:
              '$normalizedPoolId',

            employeeId:
              '$normalizedEmployeeId',

            month:
              '$monthLabel',
          },

          revenue: {
            $sum:
              '$calculatedRevenue',
          },

          orders: {
            $push: {
              orderId: '$_id',

              studentName:
                '$studentName',

              email:
                '$email',

              mobile:
                '$mobile',

              fatherName:
                '$fatherName',

              courseName:
                '$courseName',

              courseDuration:
                '$courseDuration',

              paymentMode:
                '$paymentMode',

              orderDate:
                '$orderDate',

              feeDepositDate:
                '$feeDepositDate',

              totalFee:
                '$totalFee',

              discount:
                '$discount',

              finalFee:
                '$finalFee',

              revenue:
                '$calculatedRevenue',

              // Per-source actual received revenue (centralised definition)
              loanDisbursementAmount:
                '$loanRevenue',

              lumpsumTotalReceived:
                '$lumpsumRevenue',

              subscriptionRevenue:
                '$subscriptionRevenue',

              creditRevenue:
                '$creditRevenue',

              status: '$status',

              approved: '$Approved',
            },
          },
        },
      },

      // ========================================================
      // POOL LOOKUP
      // ========================================================

      {
        $lookup: {
          from: 'pools',

          localField:
            '_id.poolId',

          foreignField: '_id',

          as: 'pool',
        },
      },

      {
        $unwind: {
          path: '$pool',

          preserveNullAndEmptyArrays: true,
        },
      },

      {
        $project: {
          poolId:
            '$_id.poolId',

          poolName: {
            $ifNull: [
              '$pool.name',
              'Unknown',
            ],
          },

          employeeId:
            '$_id.employeeId',

          month:
            '$_id.month',

          revenue: 1,

          orders: 1,
        },
      },

      {
        $sort: {
          employeeId: 1,

          poolName: 1,

          month: 1,
        },
      },
    ]);

  // ============================================================
  // MONTH ORDER
  // ============================================================

  const monthOrder = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];

  const months =
    Array.from(
      new Set(
        revenueRows.map(
          (row) => row.month,
        ),
      ),
    ).sort((a, b) => {
      const [ma, ya] =
        String(a).split("'");

      const [mb, yb] =
        String(b).split("'");

      const valueA =
        Number(`20${ya}`) * 100 +
        monthOrder.indexOf(ma);

      const valueB =
        Number(`20${yb}`) * 100 +
        monthOrder.indexOf(mb);

      return valueA - valueB;
    });

  // ============================================================
  // CREATE EVERY EMPLOYEE
  // INCLUDING ZERO REVENUE EMPLOYEES
  // ============================================================

  for (const member of teamUsers) {
    const memberId =
      member._id.toString();

    const teamSize =
      teamSizeByUserId.get(
        memberId,
      ) || 0;

    employeeMap.set(
      memberId,
      {
        employeeId:
          memberId,

        employeeName:
          member.name || 'Unknown',

        employeeEmail:
          member.email || null,

        employeeNumber:
          member.number || null,

        employeeEmployeeId:
          member.employeeId || null,

        teamSize,

        hasTeam:
          teamSize > 0,

        poolData:
          new Map<string, any>(),
      },
    );
  }

  // ============================================================
  // BUILD REVENUE
  // ============================================================

  revenueRows.forEach((row) => {
    const sourceEmployeeId =
      String(
        row.employeeId || '',
      );

    if (!sourceEmployeeId) {
      return;
    }

    const rootId =
      ownerByUserId.get(
        sourceEmployeeId,
      );

    if (!rootId) {
      return;
    }

    const existing =
      employeeMap.get(rootId);

    if (!existing) {
      return;
    }

    const poolId =
      row.poolId?.toString() ||
      'unknown';

    const poolEntry =
      existing.poolData.get(
        poolId,
      ) || {
        poolId,

        poolName:
          row.poolName ||
          'Unknown',

        revenueByMonth: {},

        orders: [],
      };

    poolEntry.revenueByMonth[
      row.month
    ] =
      (
        poolEntry.revenueByMonth[
          row.month
        ] || 0
      ) + row.revenue;

    if (
      Array.isArray(row.orders) &&
      row.orders.length
    ) {
      poolEntry.orders.push(
        ...row.orders,
      );
    }

    existing.poolData.set(
      poolId,
      poolEntry,
    );
  });

  // ============================================================
  // POOLS
  // ============================================================

  const pools =
    Array.from(
      new Map(
        revenueRows
          .map(
            (row) =>
              [
                row.poolId?.toString(),

                row.poolName ||
                  'Unknown',
              ] as const,
          )
          .filter(
            ([poolId]) =>
              Boolean(poolId),
          ),
      ).entries(),
    ).map(
      ([poolId, poolName]) => ({
        poolId,
        poolName,
      }),
    );

  // ============================================================
  // FINAL RESPONSE
  // ============================================================
const employees =
  Array.from(
    employeeMap.values(),
  )
    .map((emp) => {
      // ============================================================
      // TOTAL REVENUE FOR THIS EMPLOYEE
      // Own + complete subordinate hierarchy
      // ============================================================

      const employeeTotalRevenue =
        Array.from(
          emp.poolData.values(),
        ).reduce(
          (
            total: number,
            pool: any,
          ) => {
            const monthlyRevenue =
              Object.values(
                pool.revenueByMonth || {},
              ) as number[];

            const poolRevenue =
              monthlyRevenue.reduce(
                (
                  sum: number,
                  value: number,
                ) => {
                  return (
                    sum +
                    Number(value || 0)
                  );
                },
                0,
              );

            return total + poolRevenue;
          },
          0,
        );

      return {
        employeeId:
          emp.employeeId,

        employeeName:
          emp.employeeName,

        employeeEmail:
          emp.employeeEmail,

        employeeNumber:
          emp.employeeNumber,

        employeeEmployeeId:
          emp.employeeEmployeeId,

        // Direct subordinate count only
        teamSize:
          emp.teamSize,

        hasTeam:
          emp.hasTeam,

        // Employee's combined revenue
        // Own + all employees under this employee
        totalRevenue:
          employeeTotalRevenue,

        pools:
          pools.map(
            (reportPool) => {
              const existingPool =
                emp.poolData.get(
                  reportPool.poolId,
                );

              // ======================================================
              // TOTAL REVENUE FOR THIS PARTICULAR POOL
              // Own + complete subordinate hierarchy
              // ======================================================

              const monthlyPoolRevenue =
                Object.values(
                  existingPool
                    ?.revenueByMonth || {},
                ) as number[];

              const poolTotalRevenue =
                monthlyPoolRevenue.reduce(
                  (
                    sum: number,
                    value: number,
                  ) => {
                    return (
                      sum +
                      Number(value || 0)
                    );
                  },
                  0,
                );

              return {
                poolId:
                  reportPool.poolId,

                poolName:
                  reportPool.poolName,

                // Combined total for this pool
                totalRevenue:
                  poolTotalRevenue,

                revenueByMonth:
                  months.map(
                    (month) => ({
                      month,

                      revenue:
                        Number(
                          existingPool
                            ?.revenueByMonth
                            ?.[month] || 0,
                        ),
                    }),
                  ),

                orders:
                  existingPool
                    ?.orders || [],
              };
            },
          ),
      };
    })
    .sort((a, b) =>
      a.employeeName.localeCompare(
        b.employeeName,
      ),
    );

    const teamSize=
      teamSizeByUserId.get(
        selectedEmployeeId,
      ) || 0;
// ============================================================
// RESPONSE
// ============================================================

return {
  startDate,

  endDate,

  months,

  pools,

  employees,

  parentEmployee: {
    employeeId:
      selectedEmployeeId,

    employeeName:
      selectedEmployee.name,

    employeeEmail:
      selectedEmployee.email,

    employeeNumber:
      selectedEmployee.number,

    employeeEmployeeId:
      selectedEmployee.employeeId,

    teamSize:teamSize+1 || 0,

    hasTeam:
      (
        teamSizeByUserId.get(
          selectedEmployeeId,
        ) || 0
      ) > 0,
  },

  filters: {
    level:
      (selectedEmployee as any)
        ?.role?.level || null,

    team: true,

    employeeId:
      selectedEmployeeId,

    poolId:
      query.poolId || null,

    dateFilter:
      query.dateFilter || null,

    fromDate:
      query.fromDate || null,

    toDate:
      query.toDate || null,
  },
};
}

  /**
   * Applies a received (lumpsum / credit) payment to an order through the
   * centralised, idempotent financial service. `paymentKey` must uniquely
   * identify the gateway payment so that retries are never counted twice.
   */
  async applyPayment(
    orderId: string,
    amount: number,
    paymentKey: string,
    options: {
      referenceId?: string;
      creditId?: string;
      lumpsumEntryId?: string;
      paidAt?: Date;
      paymentMode?: string;
    } = {},
  ) {
    if (!paymentKey) {
      throw new BadRequestException('A unique payment key is required to apply a payment');
    }
    return this.financialService.recordLinkPayment({
      orderId,
      amount,
      gatewayPaymentKey: paymentKey,
      ...options,
    });
  }

  async getAllEmi(query: any, user: any) {

    const {
      search,
      orderId,
      status,
      loanPartner,
      counsellorId,
      group,
      dateFilter,
      fromDate,
      toDate,
      page = 1,
      limit = 10,
    } = query;

    const filter: any = {};

    /* ================= GROUP FILTER ================= */

    let accessibleUserIds: string[] = [];

    if (group === true || group === 'true') {
      const users = await this.userLogic.getUsersUnder(user);

      accessibleUserIds = users.map((u) => u._id.toString());
      accessibleUserIds.push(user.userId);

      filter.couselorId = {
        $in: accessibleUserIds.map((id) => id),
      };
    }
    else if (user.roleName === 'bd') {
      filter.couselorId = user.userId;
    }

    /* ================= COUNSELLOR FILTER ================= */

    if (counsellorId) {
      const wanted = String(counsellorId);
      if (accessibleUserIds.length) {
        filter.couselorId = accessibleUserIds.includes(wanted) ? wanted : { $in: [] };
      } else if (user.roleName === 'bd') {
        filter.couselorId = wanted === String(user.userId) ? wanted : { $in: [] };
      } else {
        filter.couselorId = wanted;
      }
    }

    /* ================= LOAN PARTNER FILTER ================= */

    if (loanPartner) {
      filter.LoanPartner = loanPartner;
    }

    /* ================= SEARCH ================= */

    if (search) {
      filter.$or = [
        { learnerName: containsRegex(search) },
        { mobile: containsRegex(search) },
        { counselorName: containsRegex(search) },
      ];
    }

    /* ================= OTHER FILTERS ================= */

    if (orderId) filter.orderId = new Types.ObjectId(orderId);
    if (status) filter.status = status;

    /* ================= DATE FILTER ================= */
    const createdCond = buildDateCondition(dateFilter, fromDate, toDate);
    if (createdCond) filter.createdAt = createdCond;

    /* ================= PAGINATION ================= */

    const pageNumber = Number(page);
    const limitNumber = Number(limit);
    const skip = (pageNumber - 1) * limitNumber;

    const [data, total] = await Promise.all([
      this.emiModel
        .find(filter)
        .populate('LoanPartner', 'name type submissionCharge')
        .populate('couselorId', 'name email employeeId')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNumber),

      this.emiModel.countDocuments(filter),
    ]);

    return {
      data,
      total,
      page: pageNumber,
      limit: limitNumber,
      totalPages: Math.ceil(total / limitNumber),
    };
  }

  async updateInstallments(dto: any, user: any, id: string) {
    const existing = await this.emiModel.findById(id);
    if (!existing) throw new BadRequestException('Loan not found');
    if (existing.couselorId.toString() !== user.userId && user.roleName !== 'admin') {
      throw new BadRequestException('Not authorized to update this loan');
    }
    if (dto.firstEmi) {
      existing.firstEmi = true;
    } else if (dto.secondEmi) {
      existing.secondEmi = true;
    } else if (dto.thirdEmi) {
      existing.thirdEmi = true;
    }
    await existing.save();
    return existing;
  }

  async sendReminder(id: string, body: any) {
    const { reminderText, reminderNumber } = body;
    const existing = await this.emiModel.findById(id);
    if (!existing) throw new Error('Loan not found');

    if (existing.status === 'COMPLETED') {
      throw new Error('Loan Completed');
    }

    // 🔥 Determine which reminder to update
    let updateField = '';
    let emiDate: Date | null = null;

    if (reminderNumber === 1) {
      // if (existing.firstReminderSent) {
      //   throw new Error('First reminder already sent');
      // }
      updateField = 'firstReminderSent';
      emiDate = existing.firstEmiDate;
    }
    else if (reminderNumber === 2) {
      // if (existing.secondReminderSent) {
      //   throw new Error('Second reminder already sent');
      // }
      updateField = 'secondReminderSent';
      emiDate = existing.secondEmiDate;
    }
    else if (reminderNumber === 3) {
      // if (existing.thirdReminderSent) {
      //   throw new Error('Third reminder already sent');
      // }
      updateField = 'thirdReminderSent';
      emiDate = existing.thirdEmiDate;
    }
    else {
      throw new Error('Invalid reminder number');
    }
    await this.emailService.sendReminder(existing.email, reminderText);


    // 🔥 Update reminder flag
    existing[updateField] = true;

    await existing.save();

    return {
      message: `Reminder ${reminderNumber} sent successfully`,
      loanId: id,
      emiDate,
    };
  }
async monthlyRevenueGraph(
  query: any,
  currentUser: any,
) {
  const now = new Date();
  let year = now.getFullYear();

  if (query.year) {
    const requestedYear =
      Number(query.year);

    if (
      Number.isInteger(requestedYear) &&
      requestedYear >= 2000 &&
      requestedYear <= 2100
    ) {
      year = requestedYear;
    }
  }
  const startDate = new Date(
    year,
    0,
    1,
    0,
    0,
    0,
    0,
  );

  const endDate = new Date(
    year,
    11,
    31,
    23,
    59,
    59,
    999,
  );

  // ---------------------------------------------------------
  // MONTHS
  // ---------------------------------------------------------

  const monthNames = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];

  // =========================================================
  // FIND USERS WHOSE ORDERS SHOULD BE INCLUDED
  // =========================================================

  const currentUserId =
    currentUser?._id ||
    currentUser?.userId;

  if (!currentUserId) {
    throw new BadRequestException(
      'User information not found',
    );
  }

  const userId =
    currentUserId.toString();

  // ---------------------------------------------------------
  // Determine role
  // ---------------------------------------------------------

  let roleName =
    currentUser?.roleName ||
    currentUser?.role?.name ||
    '';

  roleName =
    String(roleName)
      .toLowerCase();

  // ---------------------------------------------------------
  // ADMIN
  //
  // Admin sees ALL orders.
  // ---------------------------------------------------------

  let allowedUserIds:
    | string[]
    | null = null;
  if (roleName === 'admin') {
    // null means don't filter counsellorId
    allowedUserIds = null;
  }

  // ---------------------------------------------------------
  // BD
  //
  // BD sees:
  // 1. Own orders
  // 2. Orders of everyone under them
  // ---------------------------------------------------------
  
  else if (roleName === 'bd') {
    const userIds =
      await this.getUserAndSubordinateIds(
        userId,
      );
    allowedUserIds = [
      ...new Set([
        userId,
        ...userIds.map((id) =>
          id.toString(),
        ),
      ]),
    ];
  }

  // ---------------------------------------------------------
  // FALLBACK
  //
  // If some other role reaches this endpoint,
  // only show their own orders.
  // ---------------------------------------------------------

  else {
    allowedUserIds = [
      userId,
    ];
  }

  // =========================================================
  // ORDER MATCH
  // =========================================================

  const orderMatch: any = {
    orderDate: {
      $gte: startDate,
      $lte: endDate,
    },

    Approved: true,

    // -------------------------------------------------------
    // Only actual revenue orders
    // -------------------------------------------------------

    // Only orders with actual received revenue (centralised definition)
    ...hasActualRevenueMatch(),
  };

  // ---------------------------------------------------------
  // Apply counsellor filter only for BD/non-admin
  // ---------------------------------------------------------

  if (
    allowedUserIds !== null
  ) {
    // aggregate() does not cast: match ObjectId and legacy string ids
    orderMatch.counsellorId = {
      $in: [
        ...allowedUserIds,
        ...allowedUserIds
          .filter((id) => Types.ObjectId.isValid(id))
          .map((id) => new Types.ObjectId(id)),
      ],
    };
  }

  // =========================================================
  // AGGREGATE REVENUE
  // =========================================================

  const revenueRows =
    await this.orderModel.aggregate([
      {
        $match:
          orderMatch,
      },

      // -----------------------------------------------------
      // CALCULATE REVENUE
      // -----------------------------------------------------

      {
        $addFields: {
          ...buildRevenueAddFields(),

          monthNumber: {
            $month:
              { date: '$orderDate', timezone: getServerTimezone() },
          },
        },
      },

      // -----------------------------------------------------
      // SAFETY CHECK
      // -----------------------------------------------------

      {
        $match: {
          calculatedRevenue: {
            $gt: 0,
          },
        },
      },

      // -----------------------------------------------------
      // GROUP BY MONTH
      // -----------------------------------------------------

      {
        $group: {
          _id:
            '$monthNumber',

          revenue: {
            $sum:
              '$calculatedRevenue',
          },
        },
      },

      {
        $sort: {
          _id: 1,
        },
      },
    ]);

  // =========================================================
  // MAP REVENUE BY MONTH
  // =========================================================

  const revenueByMonth =
    new Map<number, number>();

  revenueRows.forEach(
    (row: any) => {
      revenueByMonth.set(
        Number(row._id),
        Number(
          row.revenue || 0,
        ),
      );
    },
  );

  // =========================================================
  // RETURN ALL 12 MONTHS
  // =========================================================

  const data =
    monthNames.map(
      (month, index) => {
        const monthNumber =
          index + 1;

        // Future months of current year
        // should return 0.

        const isFutureMonth =
          year ===
            now.getFullYear() &&
          monthNumber >
            now.getMonth() + 1;

        return {
          month,

          monthNumber,

          revenue:
            isFutureMonth
              ? 0
              : revenueByMonth.get(
                  monthNumber,
                ) || 0,
        };
      },
    );

  // =========================================================
  // TOTAL REVENUE
  // =========================================================

  const totalRevenue =
    data.reduce(
      (sum, item) =>
        sum +
        Number(
          item.revenue || 0,
        ),
      0,
    );

  // =========================================================
  // RESPONSE
  // =========================================================

  return {
    year,

    startDate,

    endDate,

    data,

    totalRevenue,
  };
}
}

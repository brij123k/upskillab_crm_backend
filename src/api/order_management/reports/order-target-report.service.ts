import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  LoanDisbursementStatus,
  Order,
  OrderApprovalStatus,
  OrderPunchedFor,
  OrderStatus,
  OrderType,
  deriveApprovalStatus,
} from 'src/schema/order_Management/order.schema';
import { Target } from 'src/schema/target.schema';
import { Profile } from 'src/schema/profile.schema';
import { User } from 'src/schema/user.schema';
import { Role } from 'src/schema/role.schema';
import { Lead } from 'src/schema/lead_management/lead.schema';
import { LeadStage } from 'src/schema/lead_management/lead-stage.schema';
import { LeadStageHistory } from 'src/schema/lead_management/LeadStageHistory.schema';
import { UserLogic } from '../../user/user.logic';
import { isAdminUser } from 'src/common/utils/has-permission.util';
import {
  LUMPSUM_EXCLUDED_STATUSES,
  calculateActualRevenue,
  calculateReceivedAmounts,
  getBusinessTimezone,
  isV2Order,
  startOfDayInTimezone,
  toDateKey,
  toMoney,
} from '../financial/order-financial.util';

const ALL_STATUSES = ['active', 'inactive', 'probation', 'resigned'];

/**
 * Level-wise monthly order report (the "Team <senior>" sheet), shown the same
 * way as the other level-wise reports (rebuilt 2026-12-20).
 *
 *  level     - rows are the active employees whose role has this level.
 *  team      - each row is the person + everyone under them combined
 *              (targets included); a row can be expanded (parentId) to list
 *              its direct team with the same columns.
 *  parentId  - rows are the direct reports of this person.
 *
 *  Reg            - registration orders of the month (registration date in the month),
 *                   unless admitted in the same month (then it is only an Adm).
 *  Adm            - admission orders of the month (admission date in the month).
 *                   Both count approved and not-yet-approved orders; rejected are out.
 *  Target         - Targets -> revenue for the month.
 *
 *  MOM 2026-12-19 columns (money: loans count with the LOAN amount once disbursed;
 *  the partner's cut is shown as Subvention instead of being "unrealised"):
 *  Booked           - fee of every order punched in the month, approved or not
 *                     (rejected / cancelled excluded).
 *  Realised (Pending Approval) - money received on orders not approved yet.
 *  Till Date Realised In Last Month - money received this month on last month's admissions.
 *  Realised (Incl. Last Month)  - money received on approved orders (this month's
 *                     admissions + registrations + last month's admissions).
 *  Subvention       - loan amount - disbursed amount on those loans.
 *  Unrealised       - fee - everything received (gross) on this month's orders.
 *  Net Realised     - Realised (Incl.) - Subvention; Achievement % = Net / Target.
 *  Orders punched in the company's name are kept out of the people rows (shown as company totals).
 *  Every approved order counts, whatever its payment status (Fully / Partially Paid).
 *  Booked         - full final fee of the approved orders of the month: registrations
 *                   (registration date in the month, not admitted the same month) and
 *                   admissions (admission date in the month). An admission whose
 *                   registration was already booked in an earlier month is not booked again.
 *  Realised       - every rupee realised this month:
 *                   - registrations: whatever has been received on them (0, the
 *                     registration amount or more), up to the end of the month,
 *                   - admissions: money received from the 1st (a registration paid
 *                     in an earlier month is not counted again),
 *                   - money received this month on last month's admissions.
 *  Unrealised     - final fee - everything received, on this month's orders.
 *  Till date realised in last month - the last part of Realised, also shown alone.
 *  Achievement %  - realised / target.
 */
@Injectable()
export class OrderTargetReportService {
  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<Order>,
    @InjectModel(Target.name) private readonly targetModel: Model<Target>,
    @InjectModel(Profile.name) private readonly profileModel: Model<Profile>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectModel(Role.name) private readonly roleModel: Model<Role>,
    private readonly userLogic: UserLogic,
    @InjectModel(LeadStageHistory.name) private readonly stageHistoryModel: Model<LeadStageHistory>,
    @InjectModel(Lead.name) private readonly leadModel: Model<Lead>,
    @InjectModel(LeadStage.name) private readonly leadStageModel: Model<LeadStage>,
  ) {}

  async report(query: any, user: any) {
    const ctx = await this.prepare(query, user);
    const { base, roots, membersOf, teamSizeOf, perOrder, targets } = ctx;
    if (!roots.length) return { ...base, rows: [], totals: totalsOf([]), company: null };

    // Per-person numbers.
    const own = new Map<string, any>();
    const ownRow = (userId: string) => {
      let r = own.get(userId);
      if (!r) {
        r = blankMetrics();
        own.set(userId, r);
      }
      return r;
    };
    for (const t of targets) ownRow(String(t.userId)).target += toMoney(t?.targets?.revenue);
    // Reg / Adm = this month's registration / admission orders (approved or not;
    // rejected ones are out). Money per the column rules (see the file header).
    for (const o of perOrder) {
      const r = ownRow(o.counsellorId);
      if (o.kind === 'registration') r.registrations += 1;
      else if (o.kind === 'admission') r.admissions += 1;
      for (const k of MONEY_KEYS) r[k] += o[k];
    }

    /* ---------------- reporting senior (team name) + role ---------------- */
    const rootIds = roots.map((r) => String(r._id));
    const profiles: any[] = await this.profileModel
      .find({ userId: { $in: rootIds.filter(Types.ObjectId.isValid).map((id) => new Types.ObjectId(id)) } })
      .select('userId reportingSeniorId')
      .lean();
    const seniorOf = new Map(profiles.map((p) => [String(p.userId), p.reportingSeniorId ? String(p.reportingSeniorId) : '']));
    const seniorIds = [...new Set([...seniorOf.values()].filter(Boolean))];
    const roleIds = [...new Set(roots.map((r) => (r.role ? String(r.role) : '')).filter(Boolean))];
    const [seniors, roles] = await Promise.all([
      seniorIds.length
        ? this.userModel
            .find({ _id: { $in: seniorIds.filter(Types.ObjectId.isValid).map((id) => new Types.ObjectId(id)) } })
            .select('_id name')
            .lean()
        : [],
      roleIds.length
        ? this.roleModel
            .find({ _id: { $in: roleIds.filter(Types.ObjectId.isValid).map((id) => new Types.ObjectId(id)) } })
            .select('_id name level')
            .lean()
        : [],
    ]);
    const seniorName = new Map((seniors as any[]).map((s) => [String(s._id), s.name]));
    const roleById = new Map((roles as any[]).map((r) => [String(r._id), r]));

    const rows = roots
      .map((u: any) => {
        const id = String(u._id);
        const members = membersOf.get(id) || [id];
        const sum: any = blankMetrics();
        let active = false;
        for (const mId of members) {
          const r = own.get(mId);
          if (!r) continue;
          active = true;
          sum.registrations += r.registrations;
          sum.admissions += r.admissions;
          sum.target += r.target;
          for (const k of MONEY_KEYS) sum[k] += r[k];
        }
        const target = toMoney(sum.target);
        // Realised already holds every kind: admissions, registrations, last month's.
        const realised = toMoney(sum.realised);
        const seniorId = seniorOf.get(id) || '';
        const role: any = u.role ? roleById.get(String(u.role)) : null;
        return {
          userId: id,
          name: u.name,
          email: u.email,
          employeeId: u.employeeId,
          status: u.status,
          roleName: role?.name || '',
          level: role?.level ?? null,
          teamSize: teamSizeOf.get(id) || 0,
          members: members.length,
          teamId: seniorId || 'none',
          teamName: seniorId ? `Team ${seniorName.get(seniorId) || 'Unknown'}` : 'No reporting senior',
          hasData: active,
          registrations: sum.registrations,
          admissions: sum.admissions,
          target,
          booked: toMoney(sum.booked),
          pendingRealised: toMoney(sum.pendingRealised),
          lastMonthRealised: toMoney(sum.lastMonthRealised),
          realised,
          subvention: toMoney(sum.subvention),
          unrealised: toMoney(sum.unrealised),
          netRealised: toMoney(sum.netRealised),
          regRevenue: toMoney(sum.regRevenue),
          achievementPct: target > 0 ? round2((toMoney(sum.netRealised) / target) * 100) : null,
        };
      })
      // Leavers in a team list only when they still have numbers this month.
      .filter((r) => r.status === 'active' || r.hasData)
      .sort(
        (a, b) =>
          a.teamName.localeCompare(b.teamName) || b.realised - a.realised || b.booked - a.booked || a.name.localeCompare(b.name),
      );

    const company = ctx.companyOrders.length ? sumOrders(ctx.companyOrders) : null;
    return { ...base, rows, totals: totalsOf(rows), company };
  }

  /** Scope, rows, members and the classified approved orders of the month. */
  private async prepare(query: any, user: any) {
    const tz = getBusinessTimezone();
    const now = new Date();
    const todayKey = toDateKey(now, tz);
    const monthKey = /^\d{4}-\d{2}$/.test(String(query?.month || ''))
      ? String(query.month)
      : todayKey.slice(0, 7);
    const teamMode = query?.team === true || query?.team === 'true';
    const parentId = query?.parentId ? String(query.parentId) : '';
    const levelNumber = Number(query?.level ?? 1);
    const level = Number.isFinite(levelNumber) ? levelNumber : 1;

    const [y, m] = monthKey.split('-').map(Number);
    const prevKey = monthKeyOf(y, m - 1);
    const nextKey = monthKeyOf(y, m + 1);
    const start = startOfDayInTimezone(`${monthKey}-01`, tz);
    const end = startOfDayInTimezone(`${nextKey}-01`, tz);
    const prevStart = startOfDayInTimezone(`${prevKey}-01`, tz);
    const totalDays = new Date(Date.UTC(y, m, 0)).getUTCDate();
    // "Till date": this month's collections stop at now for the current month.
    const collectedUntil = end.getTime() < now.getTime() ? end : now;
    // Days left in the month, today included (0 for a past month).
    const todayStart = startOfDayInTimezone(todayKey, tz);
    const remainingDays =
      now.getTime() >= end.getTime()
        ? 0
        : now.getTime() < start.getTime()
          ? totalDays
          : Math.max(1, Math.round((end.getTime() - todayStart.getTime()) / 86400000));

    const base = {
      month: monthKey,
      monthLabel: monthLabel(monthKey),
      previousMonth: prevKey,
      previousMonthLabel: monthLabel(prevKey),
      today: todayKey,
      totalDays,
      remainingDays,
      level,
      team: teamMode,
      parentId: parentId || null,
    };

    /* ---------------- scope (admins: everyone; others: self + under) ---------------- */
    const scope: Set<string> | null = isAdminUser(user) ? null : await this.scopeIds(user);
    if (parentId && scope && !scope.has(parentId)) {
      throw new ForbiddenException('You can only see your own team');
    }

    /* ---------------- rows: level users, or a person's direct team ---------------- */
    let roots: any[];
    if (parentId) {
      roots = (await this.directReports(parentId)).filter((u) => !scope || scope.has(String(u._id)));
    } else {
      roots = await this.usersAtLevel(level);
      if (scope) roots = roots.filter((u) => scope.has(String(u._id)));
    }

    // Team mode: a row = the person + everyone under them.
    const membersOf = new Map<string, string[]>();
    const teamSizeOf = new Map<string, number>();
    await Promise.all(
      roots.map(async (r) => {
        const id = String(r._id);
        if (!teamMode) {
          membersOf.set(id, [id]);
          return;
        }
        const [subtree, direct] = await Promise.all([this.subtreeIds(id), this.directReports(id, ['active'])]);
        membersOf.set(id, subtree);
        teamSizeOf.set(id, direct.length);
      }),
    );
    const allIds = [...new Set([...membersOf.values()].flat())];
    const objectIds = allIds.filter(Types.ObjectId.isValid).map((id) => new Types.ObjectId(id));

    /* ---------------- data (approved orders only) ---------------- */
    const [orders, targets] = await Promise.all([
      allIds.length
        ? this.orderModel
            .find({
              counsellorId: { $in: [...allIds, ...objectIds] },
              status: { $ne: OrderStatus.CANCELLED },
              // Booked revenue counts orders before approval too (MOM point 14);
              // rejected orders are out.
              approvalStatus: { $ne: OrderApprovalStatus.REJECTED },
              ...ctxFilters(query),
              $and: [
                {
                  $or: [
                    { orderDate: { $gte: prevStart, $lt: end } },
                    { registrationDate: { $gte: start, $lt: end } },
                    { admissionDate: { $gte: prevStart, $lt: end } },
                  ],
                },
              ],
            })
            .select(
              'counsellorId counsellorName createdByName punchedFor studentName email mobile courseName courseDuration courseVertical totalFee discount GSTEnabled GSTAmount GSTPercentage leadId orderType orderDate registrationDate registrationAmount admissionDate finalFee status Approved managerApproved approvalStatus registrationApproval approvedAt paymentSchemaVersion paymentMode paymentModes lumpsumPayments loans subscriptions credits lumpsumDetails loanDetails subscriptionDetails',
            )
            .lean()
        : [],
      objectIds.length
        ? this.targetModel.find({ monthKey, userId: { $in: objectIds } }).select('userId targets').lean()
        : [],
    ]);

    const inMonth = (d?: Date | null) => !!d && d >= start && d < end;
    const inPrev = (d?: Date | null) => !!d && d >= prevStart && d < start;
    const EPOCH = new Date(0);
    const FOREVER = new Date(8640000000000000);

    // Every order that shows in a number, with its amounts.
    const perOrder: ReportOrder[] = [];
    const companyOrders: ReportOrder[] = [];
    for (const o of orders as any[]) {
      const isRegistration = o.orderType === OrderType.REGISTRATION;
      const hasRegStage = isRegistration || !!o.registrationDate;
      const approval = deriveApprovalStatus(o);
      // Approved = admin approved (a converted registration keeps its earlier approval for the registration part).
      const regApproved = isRegistration ? !!o.Approved : !!o.registrationApproval?.approved || !!o.Approved;
      const admApproved = !isRegistration && !!o.Approved;
      const regDate = hasRegStage ? asDate(o.registrationDate) || asDate(o.orderDate) : null;
      const admDate = isRegistration ? null : asDate(o.admissionDate) || asDate(o.orderDate);
      const admittedThisMonth = !isRegistration && inMonth(admDate);
      const v2 = isV2Order(o);
      const all = v2 ? moneyBetween(o, EPOCH, FOREVER) : legacyMoney(o);
      const totalReceived = all.gross;
      const fee = toMoney(o.finalFee);
      const common = {
        orderId: String(o._id),
        counsellorId: String(o.counsellorId),
        counsellorName: o.counsellorName || '',
        createdByName: o.createdByName || '',
        punchedFor: o.punchedFor || OrderPunchedFor.SELF,
        studentName: o.studentName || '',
        email: o.email || '',
        mobile: o.mobile || '',
        courseName: o.courseName || '',
        leadId: o.leadId ?? null,
        orderType: isRegistration ? 'Registration' : 'Admission',
        orderDate: asDate(o.orderDate),
        registrationDate: regDate,
        admissionDate: admDate,
        finalFee: fee,
        registrationAmount: toMoney(o.registrationAmount),
        totalReceived,
        totalSubvention: all.subvention,
        paymentStatus: o.status,
        approvalStatus: approval,
        paymentModes: o.paymentModes || (o.paymentMode ? [o.paymentMode] : []),
        // same columns as the Orders page table
        courseDuration: o.courseDuration ?? null,
        totalFee: toMoney(o.totalFee),
        discount: toMoney(o.discount),
        GSTAmount: o.GSTEnabled ? toMoney(o.GSTAmount) : 0,
        GSTPercentage: o.GSTEnabled ? Number(o.GSTPercentage) || 0 : 0,
        managerApproved: !!(o.managerApproved || o.Approved),
        adminApproved: !!o.Approved,
      };
      const unrealised = toMoney(Math.max(0, fee - totalReceived));
      const push = (row: Omit<ReportOrder, keyof typeof common | 'approved'>, approved: boolean) => {
        const money = { ...row };
        if (!approved) {
          // not approved yet: money is "Realised (Pending Approval)" only
          money.pendingRealised = toMoney(money.realised);
          money.realised = 0;
          money.lastMonthRealised = 0;
          money.regRevenue = 0;
          money.subvention = 0;
          money.netRealised = 0;
        } else {
          money.pendingRealised = 0;
          money.netRealised = toMoney(money.realised - money.subvention);
        }
        const entry = { ...common, ...money, approved } as ReportOrder;
        (common.punchedFor === OrderPunchedFor.COMPANY ? companyOrders : perOrder).push(entry);
      };

      // Registration of this month (not admitted the same month): the full fee is
      // booked; whatever was received on it up to the month end is realised.
      if (hasRegStage && inMonth(regDate) && !admittedThisMonth) {
        const got = v2 ? moneyBetween(o, EPOCH, collectedUntil) : all;
        push(
          { kind: 'registration', booked: fee, realised: got.gross, subvention: got.subvention, unrealised, regRevenue: got.gross, lastMonthRealised: 0, receivedBefore: 0, pendingRealised: 0, netRealised: 0, sources: got.sources },
          regApproved,
        );
      }
      if (admittedThisMonth) {
        // Only the registration amount of an earlier month was realised before;
        // every other payment (also a lumpsum top-up dated on the registration
        // day) is realised in the admission month.
        const regEarlier = hasRegStage && !!regDate && regDate < start;
        // Every payment received on the admission so far (lumpsum + loan + ...).
        const got = all;
        const before = regEarlier ? Math.min(toMoney(o.registrationAmount), v2 ? moneyBetween(o, EPOCH, start).gross : 0) : 0;
        const realised = toMoney(Math.max(0, got.gross - before));
        push(
          {
            kind: 'admission',
            // a registration booked in an earlier month is not booked again
            booked: regEarlier ? 0 : fee,
            realised,
            subvention: got.subvention,
            receivedBefore: toMoney(before),
            unrealised,
            regRevenue: 0,
            lastMonthRealised: 0,
            pendingRealised: 0,
            netRealised: 0,
            // the registration received earlier came out of the lumpsum
            sources: { ...got.sources, lumpsum: toMoney(Math.max(0, got.sources.lumpsum - before)) },
          },
          admApproved,
        );
      } else if (!isRegistration && inPrev(admDate)) {
        const got = moneyBetween(o, start, collectedUntil);
        if (got.gross > 0) {
          push(
            { kind: 'lastMonth', booked: 0, realised: got.gross, subvention: got.subvention, unrealised: 0, regRevenue: 0, lastMonthRealised: got.gross, receivedBefore: 0, pendingRealised: 0, netRealised: 0, sources: got.sources },
            admApproved,
          );
        }
      }
    }

    return { base, roots, membersOf, teamSizeOf, perOrder, companyOrders, targets: targets as any[], allIds };
  }

  /**
   * Orders behind the numbers of one row (userId, with team = the whole team)
   * or of every row of the current view (no userId). The UI filters by kind.
   */
  async details(query: any, user: any) {
    const ctx = await this.prepare(query, user);
    const userId = query?.userId ? String(query.userId) : '';
    let ids: string[];
    if (userId) {
      if (!ctx.membersOf.has(userId)) throw new ForbiddenException('This person is not in the report');
      ids = ctx.membersOf.get(userId)!;
    } else {
      ids = [...new Set([...ctx.membersOf.values()].flat())];
    }
    const idSet = new Set(ids);
    const orders = ctx.perOrder
      .filter((o) => idSet.has(o.counsellorId))
      .sort((a, b) => {
        const da = (a.admissionDate || a.registrationDate)?.getTime() || 0;
        const db = (b.admissionDate || b.registrationDate)?.getTime() || 0;
        return db - da;
      });
    const target = toMoney(
      ctx.targets.filter((t) => idSet.has(String(t.userId))).reduce((s, t) => s + toMoney(t?.targets?.revenue), 0),
    );
    const sum = (k: keyof ReportOrder) => toMoney(orders.reduce((s, o) => s + (Number(o[k]) || 0), 0));
    const realised = sum('realised');
    const regRevenue = sum('regRevenue');
    const lastMonthRealised = sum('lastMonthRealised');
    const netRealised = sum('netRealised');
    // Realised (approved orders) by where the money came from.
    const realisedSources = noSources();
    for (const o of orders) {
      if (!o.approved) continue;
      for (const k of Object.keys(realisedSources) as (keyof MoneySources)[]) realisedSources[k] += Number(o.sources?.[k]) || 0;
    }
    (Object.keys(realisedSources) as (keyof MoneySources)[]).forEach((k) => (realisedSources[k] = toMoney(realisedSources[k])));
    return {
      ...ctx.base,
      userId: userId || null,
      orders,
      companyOrders: userId ? [] : ctx.companyOrders,
      leads: [],
      summary: {
        registrations: orders.filter((o) => o.kind === 'registration').length,
        admissions: orders.filter((o) => o.kind === 'admission').length,
        target,
        booked: sum('booked'),
        pendingRealised: sum('pendingRealised'),
        /** realised on approved orders: admissions + registrations + last month's */
        realised,
        /** realised on this month's admissions only */
        admissionRealised: toMoney(realised - regRevenue - lastMonthRealised),
        receivedBefore: sum('receivedBefore'),
        subvention: sum('subvention'),
        unrealised: sum('unrealised'),
        netRealised,
        regRevenue,
        lastMonthRealised,
        achievementPct: target > 0 ? round2((netRealised / target) * 100) : null,
        realisedSources,
        approvedOrders: orders.filter((o) => o.approved).length,
        pendingOrders: orders.filter((o) => !o.approved).length,
      },
    };
  }

  /** Active, unblocked users whose role has this level (same rule as the other level reports). */
  private async usersAtLevel(level: number): Promise<any[]> {
    const roles = await this.roleModel.find({ level } as any).select('_id').lean();
    if (!roles.length) return [];
    const roleIds = roles.map((r: any) => r._id);
    return this.userModel
      .find({
        status: 'active',
        isBlocked: { $ne: true },
        role: { $in: [...roleIds, ...roleIds.map((id: any) => String(id))] },
      } as any)
      .select('_id name email employeeId status role')
      .lean();
  }

  /** Direct reports of a person. */
  private async directReports(userId: string, statuses: string[] = ALL_STATUSES): Promise<any[]> {
    let ids: string[] = [];
    try {
      const direct = await this.userLogic.getDirectUsersUnder({ userId, roleName: 'user' }, statuses);
      ids = direct.map((u: any) => String(u?._id)).filter((id: string) => id && id !== userId);
    } catch {
      return [];
    }
    if (!ids.length) return [];
    return this.userModel
      .find({ _id: { $in: ids.filter(Types.ObjectId.isValid).map((id) => new Types.ObjectId(id)) }, status: { $in: statuses } })
      .select('_id name email employeeId status role')
      .lean();
  }

  /** The person + everyone under them (any status, so leavers' orders still count). */
  private async subtreeIds(userId: string): Promise<string[]> {
    try {
      const under = await this.userLogic.getUsersUnder({ userId, roleName: 'user' }, ALL_STATUSES);
      return [...new Set([userId, ...under.map((u: any) => String(u?._id)).filter(Boolean)])];
    } catch {
      return [userId]; // no profile / department
    }
  }

  private async scopeIds(user: any): Promise<Set<string>> {
    const selfId = String(user?.userId || user?._id || '');
    return new Set(await this.subtreeIds(selfId));
  }
}

/* ------------------------------------------------------------------ */

const asDate = (v: any): Date | null => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const round2 = (n: number) => Math.round(n * 100) / 100;

const monthKeyOf = (year: number, month: number) => {
  const d = new Date(Date.UTC(year, month - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

const monthLabel = (key: string) =>
  new Date(`${key}-01T00:00:00.000Z`).toLocaleString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });

/** Where the money came from (gross: a disbursed loan at its full loan amount). */
export type MoneySources = { lumpsum: number; loan: number; subscription: number; credit: number };
type Money = { gross: number; net: number; subvention: number; sources: MoneySources };
const noSources = (): MoneySources => ({ lumpsum: 0, loan: 0, subscription: 0, credit: 0 });

/**
 * Money received on an order between two instants: lumpsum receipts, loans
 * (gross = loan amount once disbursed, net = disbursed amount, subvention = the
 * difference), successful subscription payments and paid credits.
 * A lumpsum entry whose receipts add up to less than its received amount (older
 * data) gets the rest on its payment date.
 */
function moneyBetween(order: any, from: Date, to: Date): Money {
  if (!isV2Order(order)) return { gross: 0, net: 0, subvention: 0, sources: noSources() };
  const inRange = (v: any) => {
    const d = asDate(v);
    return !!d && d >= from && d < to;
  };
  let gross = 0;
  let subvention = 0;
  const src = noSources();
  for (const e of order.lumpsumPayments || []) {
    if (LUMPSUM_EXCLUDED_STATUSES.includes(e?.status)) continue;
    const receipts = Array.isArray(e?.receipts) ? e.receipts : [];
    let counted = 0;
    for (const r of receipts) {
      counted += toMoney(r?.amount);
      if (inRange(r?.receivedAt || e?.paymentDate || e?.createdAt)) src.lumpsum += toMoney(r?.amount);
    }
    const rest = toMoney(toMoney(e?.amountReceived) - counted);
    if (rest > 0.009 && inRange(e?.paymentDate || e?.createdAt)) src.lumpsum += rest;
  }
  for (const l of order.loans || []) {
    if (l?.disbursementStatus === LoanDisbursementStatus.CANCELLED) continue;
    const disbursed = toMoney(l?.disbursementAmount);
    if (disbursed > 0 && inRange(l?.disbursementDate || l?.loanDate)) {
      const loanAmount = Math.max(toMoney(l?.loanAmount), disbursed);
      src.loan += loanAmount;
      subvention += toMoney(loanAmount - disbursed);
    }
  }
  for (const s of order.subscriptions || []) {
    for (const p of s?.paymentHistory || []) {
      if (p?.status === 'SUCCESS' && inRange(p?.paidAt)) src.subscription += toMoney(p?.amount);
    }
  }
  for (const c of order.credits || []) {
    if (c?.status === 'Paid' && inRange(c?.paymentDate)) src.credit += toMoney(c?.amount);
  }
  (Object.keys(src) as (keyof MoneySources)[]).forEach((k) => (src[k] = toMoney(src[k])));
  gross = toMoney(src.lumpsum + src.loan + src.subscription + src.credit);
  subvention = toMoney(subvention);
  return { gross, net: toMoney(gross - subvention), subvention, sources: src };
}

/** Older (non-v2) orders: everything received so far. */
function legacyMoney(order: any): Money {
  const received = calculateReceivedAmounts(order);
  const revenue = calculateActualRevenue(order);
  const loanDisbursed = toMoney(revenue.loan);
  const loanGross = loanDisbursed > 0 ? Math.max(toMoney(received.loan), loanDisbursed) : 0;
  const gross = toMoney(toMoney(received.total) - toMoney(received.loan) + loanGross);
  const subvention = toMoney(loanGross - loanDisbursed);
  return { gross, net: toMoney(gross - subvention), subvention, sources: { ...noSources(), lumpsum: toMoney(gross - loanGross), loan: loanGross } };
}

const MONEY_KEYS = ['booked', 'pendingRealised', 'lastMonthRealised', 'realised', 'subvention', 'unrealised', 'netRealised', 'regRevenue'] as const;

function blankMetrics(): any {
  return { registrations: 0, admissions: 0, target: 0, booked: 0, pendingRealised: 0, lastMonthRealised: 0, realised: 0, subvention: 0, unrealised: 0, netRealised: 0, regRevenue: 0 };
}

function sumOrders(orders: ReportOrder[]) {
  const out: any = { orders: orders.length };
  for (const k of MONEY_KEYS) out[k] = toMoney(orders.reduce((s, o) => s + (Number((o as any)[k]) || 0), 0));
  return out;
}

/** Extra report filters (MOM point 13): course vertical, course name, payment mode, order type. */
function ctxFilters(query: any) {
  const f: any = {};
  if (query?.courseVertical && Types.ObjectId.isValid(String(query.courseVertical))) {
    f.courseVertical = { $in: [new Types.ObjectId(String(query.courseVertical)), String(query.courseVertical)] };
  }
  if (query?.courseName) {
    f.courseName = { $regex: String(query.courseName).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  }
  if (query?.paymentMode) {
    f.$or = [{ paymentMode: String(query.paymentMode) }, { paymentModes: String(query.paymentMode) }];
  }
  if (query?.orderType === OrderType.REGISTRATION) f.orderType = OrderType.REGISTRATION;
  else if (query?.orderType === OrderType.ADMISSION) f.orderType = { $ne: OrderType.REGISTRATION };
  return f;
}

function totalsOf(rows: any[]) {
  const sum = (k: string) => toMoney(rows.reduce((s, r) => s + (Number(r[k]) || 0), 0));
  const target = sum('target');
  const netRealised = sum('netRealised');
  return {
    people: rows.length,
    registrations: rows.reduce((s, r) => s + r.registrations, 0),
    admissions: rows.reduce((s, r) => s + r.admissions, 0),
    target,
    booked: sum('booked'),
    pendingRealised: sum('pendingRealised'),
    lastMonthRealised: sum('lastMonthRealised'),
    realised: sum('realised'),
    subvention: sum('subvention'),
    unrealised: sum('unrealised'),
    netRealised,
    regRevenue: sum('regRevenue'),
    achievementPct: target > 0 ? round2((netRealised / target) * 100) : null,
  };
}

export interface ReportOrder {
  orderId: string;
  counsellorId: string;
  counsellorName: string;
  studentName: string;
  email: string;
  mobile: string;
  courseName: string;
  leadId: number | null;
  orderType: string;
  orderDate: Date | null;
  registrationDate: Date | null;
  admissionDate: Date | null;
  finalFee: number;
  registrationAmount: number;
  totalReceived: number;
  /** loan partner cut on this order so far */
  totalSubvention: number;
  paymentStatus: string;
  approvalStatus: string;
  approved: boolean;
  createdByName: string;
  punchedFor: string;
  paymentModes: string[];
  courseDuration: number | null;
  totalFee: number;
  discount: number;
  GSTAmount: number;
  GSTPercentage: number;
  managerApproved: boolean;
  adminApproved: boolean;
  /** registration | admission | lastMonth (admission of the previous month collecting now) */
  kind: 'registration' | 'admission' | 'lastMonth';
  booked: number;
  /** received on an order that is not approved yet */
  pendingRealised: number;
  /** received on an approved order (gross: loans with the loan amount) */
  realised: number;
  subvention: number;
  netRealised: number;
  /** Received before the month started (admissions: usually the registration). */
  receivedBefore: number;
  unrealised: number;
  regRevenue: number;
  lastMonthRealised: number;
  /** split of this row's money (realised, or pending approval when not approved) */
  sources: MoneySources;
}

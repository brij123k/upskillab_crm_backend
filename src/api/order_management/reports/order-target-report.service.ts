import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  LoanDisbursementStatus,
  Order,
  OrderStatus,
  OrderType,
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
  getBusinessTimezone,
  isV2Order,
  startOfDayInTimezone,
  toDateKey,
  toMoney,
} from '../financial/order-financial.util';

const ALL_STATUSES = ['active', 'inactive', 'probation', 'resigned'];

/**
 * Level-wise monthly order report (the "Team <senior>" sheet), shown the same
 * way as the other level-wise reports. Counts come from the Leads section,
 * money from approved orders only.
 *
 *  level     - rows are the active employees whose role has this level.
 *  team      - each row is the person + everyone under them combined
 *              (targets included); a row can be expanded (parentId) to list
 *              its direct team with the same columns.
 *  parentId  - rows are the direct reports of this person.
 *
 *  Registration   - leads first moved to "Registration Done" this month (by
 *                   this person) that had not reached "Admission Done" by the
 *                   end of the month (those count only as admissions).
 *  Adm Done       - leads first moved to "Admission Done" this month.
 *  Monthly Target - Targets -> revenue for the month.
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
    const { base, roots, membersOf, teamSizeOf, perOrder, perLead, targets } = ctx;
    if (!roots.length) return { ...base, rows: [], totals: totalsOf([]) };

    // Per-person numbers.
    const own = new Map<string, any>();
    const ownRow = (userId: string) => {
      let r = own.get(userId);
      if (!r) {
        r = { registrations: 0, admissions: 0, target: 0, booked: 0, lastMonthRealised: 0, realised: 0, unrealised: 0, regRevenue: 0 };
        own.set(userId, r);
      }
      return r;
    };
    for (const t of targets) ownRow(String(t.userId)).target += toMoney(t?.targets?.revenue);
    // Registration / Adm Done = leads moved to those stages (Leads section).
    for (const l of perLead) {
      const r = ownRow(l.userId);
      if (l.kind === 'registration') r.registrations += 1;
      else r.admissions += 1;
    }
    // Money = approved orders (any payment status).
    for (const o of perOrder) {
      const r = ownRow(o.counsellorId);
      r.booked += o.booked;
      r.realised += o.realised;
      r.unrealised += o.unrealised;
      r.regRevenue += o.regRevenue;
      r.lastMonthRealised += o.lastMonthRealised;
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
        const sum = { registrations: 0, admissions: 0, target: 0, booked: 0, lastMonthRealised: 0, realised: 0, unrealised: 0, regRevenue: 0 };
        let active = false;
        for (const mId of members) {
          const r = own.get(mId);
          if (!r) continue;
          active = true;
          sum.registrations += r.registrations;
          sum.admissions += r.admissions;
          sum.target += r.target;
          sum.booked += r.booked;
          sum.lastMonthRealised += r.lastMonthRealised;
          sum.realised += r.realised;
          sum.unrealised += r.unrealised;
          sum.regRevenue += r.regRevenue;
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
          lastMonthRealised: toMoney(sum.lastMonthRealised),
          realised,
          unrealised: toMoney(sum.unrealised),
          regRevenue: toMoney(sum.regRevenue),
          achievementPct: target > 0 ? round2((realised / target) * 100) : null,
        };
      })
      // Leavers in a team list only when they still have numbers this month.
      .filter((r) => r.status === 'active' || r.hasData)
      .sort(
        (a, b) =>
          a.teamName.localeCompare(b.teamName) || b.realised - a.realised || b.booked - a.booked || a.name.localeCompare(b.name),
      );

    return { ...base, rows, totals: totalsOf(rows) };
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
              $and: [
                {
                  $or: [
                    { Approved: true },
                    { 'registrationApproval.approved': true },
                  ],
                },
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
              'counsellorId counsellorName studentName email mobile courseName leadId orderType orderDate registrationDate registrationAmount admissionDate finalFee status Approved registrationApproval approvedAt paymentSchemaVersion paymentMode lumpsumPayments loans subscriptions credits lumpsumDetails loanDetails subscriptionDetails',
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

    // Every order that shows in a number, with its amounts.
    const perOrder: ReportOrder[] = [];
    for (const o of orders as any[]) {
      const isRegistration = o.orderType === OrderType.REGISTRATION;
      const hasRegStage = isRegistration || !!o.registrationDate;
      const regApproved = isRegistration ? !!o.Approved : !!o.registrationApproval?.approved || !!o.Approved;
      const admApproved = !isRegistration && !!o.Approved;
      const regDate = hasRegStage ? asDate(o.registrationDate) || asDate(o.orderDate) : null;
      const admDate = isRegistration ? null : asDate(o.admissionDate) || asDate(o.orderDate);
      const admittedThisMonth = admApproved && inMonth(admDate);
      const totalReceived = toMoney(calculateActualRevenue(o).total);
      const common = {
        orderId: String(o._id),
        counsellorId: String(o.counsellorId),
        counsellorName: o.counsellorName || '',
        studentName: o.studentName || '',
        email: o.email || '',
        mobile: o.mobile || '',
        courseName: o.courseName || '',
        leadId: o.leadId ?? null,
        orderType: isRegistration ? 'Registration' : 'Admission',
        registrationDate: regDate,
        admissionDate: admDate,
        finalFee: toMoney(o.finalFee),
        registrationAmount: toMoney(o.registrationAmount),
        totalReceived,
        paymentStatus: o.status,
      };

      const fee = toMoney(o.finalFee);
      const unrealised = toMoney(Math.max(0, fee - totalReceived));
      // An approved registration books the order: its full fee is Booked and
      // whatever has been received on it (0, the registration amount or more)
      // is Realised. The payment status (Fully / Partially Paid) is not checked.
      const registrationCounted = regApproved && inMonth(regDate) && !admittedThisMonth;
      if (registrationCounted) {
        // Money received up to the end of the month (till today for this month);
        // later payments count in the month they come in.
        const got = isV2Order(o) ? receivedBetween(o, EPOCH, collectedUntil) : totalReceived;
        perOrder.push({ ...common, kind: 'registration', booked: fee, realised: got, unrealised, regRevenue: got, lastMonthRealised: 0, receivedBefore: 0 });
      }
      if (admittedThisMonth) {
        const receivedBefore = isV2Order(o) ? receivedBetween(o, EPOCH, start) : 0;
        const realised = toMoney(Math.max(0, totalReceived - receivedBefore));
        // Already booked as an approved registration in an earlier month: the fee
        // is not booked a second time (its money of this month is still realised).
        const bookedEarlier = hasRegStage && regApproved && !!regDate && regDate < start;
        perOrder.push({
          ...common,
          kind: 'admission',
          booked: bookedEarlier ? 0 : fee,
          realised,
          receivedBefore,
          unrealised,
          regRevenue: 0,
          lastMonthRealised: 0,
        });
      } else if (admApproved && inPrev(admDate)) {
        const got = receivedBetween(o, start, collectedUntil);
        // Collected this month, so it is realised revenue of the month too.
        perOrder.push({ ...common, kind: 'lastMonth', booked: 0, realised: got, unrealised: 0, regRevenue: 0, lastMonthRealised: got, receivedBefore: 0 });
      }
    }

    const perLead = await this.stageLeads(allIds, objectIds, start, end);

    return { base, roots, membersOf, teamSizeOf, perOrder, perLead, targets: targets as any[], allIds };
  }

  /**
   * Leads moved to "Registration Done" / "Admission Done" this month (Leads
   * section stage history), credited to the person who moved them.
   *  - A lead counts once per stage: its first move to that stage.
   *  - A lead that reached Admission Done by the end of the month is not a
   *    registration of this month (it shows only as an admission).
   */
  private async stageLeads(allIds: string[], objectIds: Types.ObjectId[], start: Date, end: Date): Promise<ReportLead[]> {
    if (!allIds.length || !this.stageHistoryModel) return [];
    const STAGES = [REG_STAGE, ADM_STAGE];
    const leadIds: any[] = await this.stageHistoryModel.distinct('leadId', {
      stageName: { $in: STAGES },
      changedAt: { $gte: start, $lt: end },
      userId: { $in: objectIds },
    } as any);
    if (!leadIds.length) return [];

    const history: any[] = await this.stageHistoryModel
      .find({ leadId: { $in: leadIds }, stageName: { $in: STAGES }, changedAt: { $lt: end } } as any)
      .select('leadId stageName userId changedAt')
      .sort({ changedAt: 1 })
      .lean();
    const first = new Map<string, { reg?: any; adm?: any }>();
    for (const h of history) {
      const key = String(h.leadId);
      const f = first.get(key) || {};
      if (h.stageName === REG_STAGE && !f.reg) f.reg = h;
      if (h.stageName === ADM_STAGE && !f.adm) f.adm = h;
      first.set(key, f);
    }

    const inMonth = (d?: Date) => !!d && d >= start && d < end;
    const scope = new Set(allIds);
    const picked: { leadId: string; kind: 'registration' | 'admission'; userId: string; changedAt: Date }[] = [];
    for (const [leadId, f] of first) {
      if (f.adm && inMonth(f.adm.changedAt)) {
        if (scope.has(String(f.adm.userId))) picked.push({ leadId, kind: 'admission', userId: String(f.adm.userId), changedAt: f.adm.changedAt });
      } else if (!f.adm && f.reg && inMonth(f.reg.changedAt) && scope.has(String(f.reg.userId))) {
        picked.push({ leadId, kind: 'registration', userId: String(f.reg.userId), changedAt: f.reg.changedAt });
      }
    }
    if (!picked.length) return [];

    const leads: any[] = await this.leadModel
      .find({ _id: { $in: picked.map((p) => new Types.ObjectId(p.leadId)) } })
      .select('leadId name phone email city state source assignedTo stageId status')
      .lean();
    const leadById = new Map(leads.map((l) => [String(l._id), l]));
    const stageIds = [...new Set(leads.map((l) => (l.stageId ? String(l.stageId) : '')).filter(Boolean))];
    const userIds = [...new Set([...picked.map((p) => p.userId), ...leads.map((l) => (l.assignedTo ? String(l.assignedTo) : ''))].filter(Boolean))];
    const [stages, users] = await Promise.all([
      this.leadStageModel.find({ _id: { $in: stageIds.map((id) => new Types.ObjectId(id)) } }).select('_id name').lean(),
      this.userModel.find({ _id: { $in: userIds.filter(Types.ObjectId.isValid).map((id) => new Types.ObjectId(id)) } }).select('_id name').lean(),
    ]);
    const stageName = new Map((stages as any[]).map((s) => [String(s._id), s.name]));
    const userName = new Map((users as any[]).map((u) => [String(u._id), u.name]));

    return picked
      .filter((p) => leadById.has(p.leadId))
      .map((p) => {
        const l = leadById.get(p.leadId);
        return {
          id: p.leadId,
          leadId: l.leadId ?? null,
          name: l.name || '',
          phone: l.phone || '',
          email: l.email || '',
          city: l.city || '',
          state: l.state || '',
          source: l.source || '',
          kind: p.kind,
          userId: p.userId,
          movedBy: userName.get(p.userId) || '',
          assignedTo: l.assignedTo ? userName.get(String(l.assignedTo)) || '' : '',
          stageDate: p.changedAt,
          currentStage: l.stageId ? stageName.get(String(l.stageId)) || '' : '',
          status: l.status || '',
        };
      });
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
    const leads = ctx.perLead
      .filter((l) => idSet.has(l.userId))
      .sort((a, b) => b.stageDate.getTime() - a.stageDate.getTime());
    const target = toMoney(
      ctx.targets.filter((t) => idSet.has(String(t.userId))).reduce((s, t) => s + toMoney(t?.targets?.revenue), 0),
    );
    const sum = (k: keyof ReportOrder) => toMoney(orders.reduce((s, o) => s + (Number(o[k]) || 0), 0));
    const realised = sum('realised');
    const regRevenue = sum('regRevenue');
    const lastMonthRealised = sum('lastMonthRealised');
    return {
      ...ctx.base,
      userId: userId || null,
      orders,
      leads,
      summary: {
        registrations: leads.filter((l) => l.kind === 'registration').length,
        admissions: leads.filter((l) => l.kind === 'admission').length,
        target,
        booked: sum('booked'),
        /** everything realised this month: admissions + registrations + last month's */
        realised,
        /** realised on this month's admissions only */
        admissionRealised: toMoney(realised - regRevenue - lastMonthRealised),
        receivedBefore: sum('receivedBefore'),
        unrealised: sum('unrealised'),
        regRevenue,
        lastMonthRealised,
        achievementPct: target > 0 ? round2((realised / target) * 100) : null,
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

/**
 * Money received on an order between two instants: lumpsum receipts, loan
 * disbursements, successful subscription payments and paid credits.
 */
function receivedBetween(order: any, from: Date, to: Date): number {
  if (!isV2Order(order)) return 0;
  const inRange = (v: any) => {
    const d = asDate(v);
    return !!d && d >= from && d < to;
  };
  let total = 0;
  for (const e of order.lumpsumPayments || []) {
    if (LUMPSUM_EXCLUDED_STATUSES.includes(e?.status)) continue;
    const receipts = Array.isArray(e?.receipts) ? e.receipts : [];
    if (receipts.length) {
      for (const r of receipts) if (inRange(r?.receivedAt)) total += toMoney(r?.amount);
    } else if (inRange(e?.paymentDate)) {
      total += toMoney(e?.amountReceived);
    }
  }
  for (const l of order.loans || []) {
    if (l?.disbursementStatus === LoanDisbursementStatus.CANCELLED) continue;
    if (toMoney(l?.disbursementAmount) > 0 && inRange(l?.disbursementDate || l?.loanDate)) {
      total += toMoney(l.disbursementAmount);
    }
  }
  for (const s of order.subscriptions || []) {
    for (const p of s?.paymentHistory || []) {
      if (p?.status === 'SUCCESS' && inRange(p?.paidAt)) total += toMoney(p?.amount);
    }
  }
  for (const c of order.credits || []) {
    if (c?.status === 'Paid' && inRange(c?.paymentDate)) total += toMoney(c?.amount);
  }
  return toMoney(total);
}

function totalsOf(rows: any[]) {
  const sum = (k: string) => toMoney(rows.reduce((s, r) => s + (Number(r[k]) || 0), 0));
  const target = sum('target');
  const realised = sum('realised');
  return {
    people: rows.length,
    registrations: rows.reduce((s, r) => s + r.registrations, 0),
    admissions: rows.reduce((s, r) => s + r.admissions, 0),
    target,
    booked: sum('booked'),
    lastMonthRealised: sum('lastMonthRealised'),
    realised,
    unrealised: sum('unrealised'),
    regRevenue: sum('regRevenue'),
    achievementPct: target > 0 ? round2((realised / target) * 100) : null,
  };
}

const REG_STAGE = 'Registration Done';
const ADM_STAGE = 'Admission Done';

export interface ReportLead {
  /** Lead _id */
  id: string;
  leadId: number | null;
  name: string;
  phone: string;
  email: string;
  city: string;
  state: string;
  source: string;
  kind: 'registration' | 'admission';
  /** who moved the lead to the stage (gets the credit) */
  userId: string;
  movedBy: string;
  assignedTo: string;
  /** when it was moved to the stage */
  stageDate: Date;
  currentStage: string;
  status: string;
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
  registrationDate: Date | null;
  admissionDate: Date | null;
  finalFee: number;
  registrationAmount: number;
  totalReceived: number;
  paymentStatus: string;
  /** registration | admission | lastMonth (admission of the previous month collecting now) */
  kind: 'registration' | 'admission' | 'lastMonth';
  booked: number;
  realised: number;
  /** Received before the month started (admissions: usually the registration). */
  receivedBefore: number;
  unrealised: number;
  regRevenue: number;
  lastMonthRealised: number;
}

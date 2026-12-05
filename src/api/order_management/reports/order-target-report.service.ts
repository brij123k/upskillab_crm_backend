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
 * way as the other level-wise reports:
 *
 *  level     – rows are the active employees whose role has this level.
 *  team      – each row is the person + everyone under them combined
 *              (targets included); a row can be expanded (parentId) to list
 *              its direct team with the same columns.
 *  parentId  – rows are the direct reports of this person.
 *
 *  Registration   – orders whose registration fell in the month (registration
 *                   date, or the order date for direct admissions).
 *  Adm Done       – orders that became an admission in the month.
 *  Monthly Target – Targets → revenue for the month.
 *  Booked         – final fee of those admissions.
 *  Realised       – money received so far on those admissions (loans count
 *                   when disbursed, same rule as the other reports).
 *  Unrealised     – booked − realised.
 *  Till date realised in last month – money received this month (till today)
 *                   on admissions booked in the previous month.
 *  Achievement %  – realised / target.
 *  Per day needed – (target − realised) / remaining days (UI can change the days).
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
  ) {}

  async report(query: any, user: any) {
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
    const currentMonthKey = todayKey.slice(0, 7);
    const remainingDays =
      monthKey === currentMonthKey
        ? totalDays - Number(todayKey.slice(8, 10)) + 1
        : monthKey > currentMonthKey
          ? totalDays
          : 0;
    // "Till date": this month's collections stop at now for the current month.
    const collectedUntil = end.getTime() < now.getTime() ? end : now;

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
    if (!roots.length) return { ...base, rows: [], totals: totalsOf([], remainingDays) };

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

    /* ---------------- data ---------------- */
    const [orders, targets] = await Promise.all([
      this.orderModel
        .find({
          counsellorId: { $in: [...allIds, ...objectIds] },
          status: { $ne: OrderStatus.CANCELLED },
          $or: [
            { orderDate: { $gte: prevStart, $lt: end } },
            { registrationDate: { $gte: start, $lt: end } },
            { admissionDate: { $gte: prevStart, $lt: end } },
          ],
        })
        .select(
          'counsellorId orderType orderDate registrationDate admissionDate finalFee status Approved paymentSchemaVersion paymentMode lumpsumPayments loans subscriptions credits lumpsumDetails loanDetails subscriptionDetails',
        )
        .lean(),
      this.targetModel.find({ monthKey, userId: { $in: objectIds } }).select('userId targets').lean(),
    ]);

    const inMonth = (d?: Date | null) => !!d && d >= start && d < end;
    const inPrev = (d?: Date | null) => !!d && d >= prevStart && d < start;

    // Per-person numbers.
    const own = new Map<string, any>();
    const ownRow = (userId: string) => {
      let r = own.get(userId);
      if (!r) {
        r = { registrations: 0, admissions: 0, target: 0, booked: 0, lastMonthRealised: 0, realised: 0 };
        own.set(userId, r);
      }
      return r;
    };
    for (const t of targets as any[]) ownRow(String(t.userId)).target += toMoney(t?.targets?.revenue);
    for (const o of orders as any[]) {
      const isRegistration = o.orderType === OrderType.REGISTRATION;
      const regDate = asDate(o.registrationDate) || asDate(o.orderDate);
      const admDate = isRegistration ? null : asDate(o.admissionDate) || asDate(o.orderDate);
      const r = ownRow(String(o.counsellorId));
      if (inMonth(regDate)) r.registrations += 1;
      if (inMonth(admDate)) {
        r.admissions += 1;
        r.booked += toMoney(o.finalFee);
        r.realised += calculateActualRevenue(o).total;
      } else if (inPrev(admDate)) {
        r.lastMonthRealised += receivedBetween(o, start, collectedUntil);
      }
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
        const sum = { registrations: 0, admissions: 0, target: 0, booked: 0, lastMonthRealised: 0, realised: 0, unrealised: 0 };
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
          sum.unrealised += Math.max(0, r.booked - r.realised);
        }
        const target = toMoney(sum.target);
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
          achievementPct: target > 0 ? round2((realised / target) * 100) : null,
          perDayNeeded: remainingDays > 0 && target > 0 ? Math.round(Math.max(0, target - realised) / remainingDays) : 0,
        };
      })
      // Leavers in a team list only when they still have numbers this month.
      .filter((r) => r.status === 'active' || r.hasData)
      .sort(
        (a, b) =>
          a.teamName.localeCompare(b.teamName) || b.realised - a.realised || b.booked - a.booked || a.name.localeCompare(b.name),
      );

    return { ...base, rows, totals: totalsOf(rows, remainingDays) };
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

function totalsOf(rows: any[], remainingDays: number) {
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
    achievementPct: target > 0 ? round2((realised / target) * 100) : null,
    perDayNeeded: rows.reduce((s, r) => s + (Number(r.perDayNeeded) || 0), 0),
  };
}

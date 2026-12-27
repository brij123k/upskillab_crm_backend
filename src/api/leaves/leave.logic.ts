import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { LeaveData } from './leave.data';
import { LeavePolicyData } from './leave-policy.data';
import { LeavePolicy } from 'src/schema/leave-policy.schema';
import { LeaveRevokeStatus, LeaveStatus, LeaveType } from 'src/schema/leave.schema';
import { hasPermission, isAdminUser } from 'src/common/utils/has-permission.util';
import { PERMISSIONS } from 'src/common/constants/permissions.constant';
import { LeaveScope } from './leave.data';
import { User } from 'src/schema/user.schema';
import { Profile } from 'src/schema/profile.schema';
import { Role } from 'src/schema/role.schema';
import { NotificationEngineService } from 'src/notifications/services/notification-engine.service';
import { NOTIFICATION_EVENT } from 'src/notifications/enums/notification-event.enum';
import { NOTIFICATION_ENTITY } from 'src/notifications/enums/notification-entity.enum';
import { CreateLeavePolicyDto, UpdateLeavePolicyDto } from 'src/dto/leave-policy.dto';
import { UserLeaveBalanceService } from './user-leave-balance/user-leave-balance.service';
import { CreateLeaveDto } from 'src/dto/create-leave.dto';
import { LeaveDecisionDto } from 'src/dto/leave-decision.dto';
import { CancelLeaveDto } from 'src/dto/cancel-leave.dto';

type LeaveRangeInput = {
  leaveFrom?: string;
  leaveTo?: string;
  leaveDate?: string;
};

type LeavePolicyInput = {
  roleId?: string;
  casualLeavePerMonth?: number;
  earnedLeavePerYear?: number;
  earnedLeaveCarryForwardCap?: number;
  allowEarnedLeaveCarryForward?: boolean;
};

@Injectable()
export class LeaveLogic implements OnModuleInit {
  constructor(
  private readonly data: LeaveData,
  private readonly policyData: LeavePolicyData,
  private readonly notificationEngine: NotificationEngineService,

  @InjectModel(User.name)
  private readonly userModel: Model<User>,

  @InjectModel(Role.name)
  private readonly roleModel: Model<Role>,

  @InjectModel(Profile.name)
  private readonly profileModel: Model<Profile>,

  @InjectModel(LeavePolicy.name)
  private readonly leavePolicyModel: Model<LeavePolicy>,

  private readonly leaveBalanceService: UserLeaveBalanceService,

  private readonly moduleRef: ModuleRef,
) {}

  private readonly logger = new Logger(LeaveLogic.name);

  /**
   * Leave policies are one per role PER YEAR (unique { roleId, year }).
   * Older databases still carry a unique index on roleId alone (roleId_1),
   * which refuses a 2027 policy when the role has a 2026 one. Drop it and
   * let the schema indexes (roleId non-unique + { roleId, year } unique) be built.
   */
  async onModuleInit() {
    await this.fixLeavePolicyIndexes();
  }

  async fixLeavePolicyIndexes() {
    try {
      const indexes: any[] = await this.leavePolicyModel.collection.indexes();
      const legacy = indexes.filter((ix) => {
        const keys = Object.keys(ix.key || {});
        return ix.unique && keys.length === 1 && keys[0] === 'roleId';
      });
      for (const ix of legacy) {
        await this.leavePolicyModel.collection.dropIndex(ix.name);
        this.logger.warn(`Dropped legacy unique leave policy index ${ix.name} (one policy per role per year is allowed)`);
      }
      if (legacy.length) await this.leavePolicyModel.createIndexes();
      return legacy.map((ix) => ix.name);
    } catch (e: any) {
      // e.g. the collection does not exist yet – nothing to fix
      if (e?.codeName !== 'NamespaceNotFound') {
        this.logger.error(`Could not check leave policy indexes: ${e?.message}`);
      }
      return [];
    }
  }

  /**
   * Re-decides the attendance of the leave days that already happened (today
   * included) after a leave changes. AttendanceLogic is looked up lazily: the
   * attendance module depends on this one.
   */
  private async refreshAttendance(userId: string, from: Date, to: Date) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { AttendanceLogic } = require('../attendance/attendance.logic');
      const attendance = this.moduleRef.get(AttendanceLogic, { strict: false });
      await attendance?.redecideRange?.(userId, from, to);
    } catch (e: any) {
      this.logger.warn(`Attendance refresh after leave change failed: ${e?.message}`);
    }
  }

  private dayCount(from: Date, to: Date) {
    const a = this.normalizeDate(from);
    const b = this.normalizeDate(to);
    return Math.round((b.getTime() - a.getTime()) / 86400000) + 1;
  }

  /**
   * Until when an approved (or pending) leave starting on `day` can be
   * cancelled: the policy's leave cancel time on that day, or the start of
   * the day when no time is set.
   */
  async cancelDeadline(userId: string, day: Date) {
    const deadline = this.normalizeDate(day);
    let cutoff = '';
    try {
      cutoff = String((await this.getPolicyForUser(userId))?.leaveCancelCutoff || '').trim();
    } catch {
      cutoff = '';
    }
    const m = cutoff.match(/^(\d{1,2}):(\d{2})$/);
    if (m) deadline.setHours(Number(m[1]), Number(m[2]), 0, 0);
    return { deadline, cutoff: m ? cutoff : '' };
  }

  private normalizeDate(value: any) {
    const d = new Date(value);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  private endOfDay(value: any) {
    const d = new Date(value);
    d.setHours(23, 59, 59, 999);
    return d;
  }

  private startOfMonth(input = new Date()) {
    const d = new Date(input);
    d.setDate(1);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  private endOfMonth(input = new Date()) {
    const d = new Date(input);
    d.setMonth(d.getMonth() + 1);
    d.setDate(0);
    d.setHours(23, 59, 59, 999);
    return d;
  }

  private startOfYear(input = new Date()) {
    const d = new Date(input);
    d.setMonth(0, 1);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  private endOfYear(input = new Date()) {
    const d = new Date(input);
    d.setMonth(11, 31);
    d.setHours(23, 59, 59, 999);
    return d;
  }

  private getLeaveBounds(dto: LeaveRangeInput) {
    const fromRaw = dto.leaveFrom || dto.leaveDate;
    const toRaw = dto.leaveTo || dto.leaveFrom || dto.leaveDate;

    if (!fromRaw) {
      throw new BadRequestException('leaveFrom is required');
    }

    const leaveFrom = this.normalizeDate(fromRaw);
    const leaveTo = this.normalizeDate(toRaw || fromRaw);

    if (leaveTo.getTime() < leaveFrom.getTime()) {
      throw new BadRequestException('leaveTo cannot be before leaveFrom');
    }

    return {
      leaveFrom,
      leaveTo,
      leaveDate: leaveFrom,
    };
  }

  private getDaysInRange(leaveFrom: Date, leaveTo: Date, windowStart?: Date, windowEnd?: Date) {
    const start = windowStart ? new Date(Math.max(leaveFrom.getTime(), windowStart.getTime())) : new Date(leaveFrom);
    const end = windowEnd ? new Date(Math.min(leaveTo.getTime(), windowEnd.getTime())) : new Date(leaveTo);
    if (end.getTime() < start.getTime()) return 0;
    const millis = end.getTime() - start.getTime();
    return Math.floor(millis / (24 * 60 * 60 * 1000)) + 1;
  }

  private getMonthKey(date: Date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
  }

  private getYearKey(date: Date) {
    return date.getFullYear();
  }

  private splitByMonth(from: Date, to: Date) {
    const segments: Array<{ key: string; start: Date; end: Date }> = [];
    const cursor = new Date(from);
    while (cursor.getTime() <= to.getTime()) {
      const start = new Date(cursor);
      const monthEnd = this.endOfMonth(cursor);
      const end = new Date(Math.min(monthEnd.getTime(), to.getTime()));
      segments.push({ key: this.getMonthKey(start), start, end });
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
    }
    return segments;
  }

  private splitByYear(from: Date, to: Date) {
    const segments: Array<{ key: number; start: Date; end: Date }> = [];
    const cursor = new Date(from);
    while (cursor.getTime() <= to.getTime()) {
      const start = new Date(cursor);
      const yearEnd = this.endOfYear(cursor);
      const end = new Date(Math.min(yearEnd.getTime(), to.getTime()));
      segments.push({ key: this.getYearKey(start), start, end });
      cursor.setFullYear(cursor.getFullYear() + 1, 0, 1);
      cursor.setHours(0, 0, 0, 0);
    }
    return segments;
  }

  private async getCurrentUser(userId: string) {
    const user = await this.userModel.findById(userId).select('name role').populate('role', 'name level isSuperAdmin');
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  private async getPolicyByRoleId(
  roleId: string,
  year: number,
) {
  return this.policyData.findByRoleAndYear(
    roleId,
    year,
  );
}

  private async getPolicyForUser(userId: string) {
    const user = await this.userModel.findById(userId).select('role').populate('role', 'name level isSuperAdmin');
    const roleId = user?.role?._id?.toString?.() || user?.role?.toString?.();

    if (!roleId) {
      throw new BadRequestException('User role is required to apply leave');
    }

    const currentYear = new Date().getFullYear();

    const policy = await this.getPolicyByRoleId(
      roleId,
      currentYear,
    );
    if (!policy) {
      throw new BadRequestException('Leave policy not configured for this role');
    }

    return policy;
  }

  private async getApproverId(userId: string, dtoReportTo?: string) {
    if (dtoReportTo) return dtoReportTo;
    const profile = await this.profileModel.findOne({ userId: new Types.ObjectId(userId) }).select('reportingSeniorId');
    return profile?.reportingSeniorId?.toString() || null;
  }

  private async getApproverIds(userId: string, dto: any) {
    const rawIds = Array.isArray(dto.reportToUserIds) ? dto.reportToUserIds : [];
    if (rawIds.length) {
      return [...new Set(rawIds.map((id: any) => String(id)).filter(Boolean))];
    }

    const single = dto.reportToUserId ? String(dto.reportToUserId) : await this.getApproverId(userId, dto.reportToUserId);
    return single ? [String(single)] : [];
  }

  /* ------------------------- approvers & seniors ------------------------- */

  private viewerId(viewer: any) {
    return String(viewer?.userId || viewer?._id || '');
  }

  private isAdminViewer(viewer: any) {
    return isAdminUser(viewer) || viewer?.isSuperAdmin === true;
  }

  /** "Approve team leaves" permission (leave:approve). */
  private canApproveTeam(viewer: any) {
    return hasPermission(viewer, PERMISSIONS.LEAVE.MODULE, PERMISSIONS.LEAVE.ACTIONS.APPROVE);
  }

  /** Active Admin-role users: every leave request goes to them for approval. */
  private async adminUserIds(excludeId?: string): Promise<string[]> {
    const roles = await this.roleModel
      .find({ $or: [{ name: { $regex: '^admin$', $options: 'i' } }, { isSuperAdmin: true }] })
      .select('_id')
      .lean();
    if (!roles.length) return [];
    const users = await this.userModel
      .find({ role: { $in: roles.map((r: any) => r._id) }, status: 'active', isBlocked: { $ne: true } })
      .select('_id')
      .lean();
    return users.map((u: any) => String(u._id)).filter((id) => id !== String(excludeId || ''));
  }

  /** Everyone above the user in the reporting chain (senior, senior's senior, …). */
  private async seniorIdsOf(userId: string): Promise<string[]> {
    const out: string[] = [];
    const seen = new Set<string>([String(userId)]);
    let current = String(userId);
    for (let i = 0; i < 25 && Types.ObjectId.isValid(current); i++) {
      const p: any = await this.profileModel.findOne({ userId: new Types.ObjectId(current) }).select('reportingSeniorId').lean();
      const senior = p?.reportingSeniorId ? String(p.reportingSeniorId) : '';
      if (!senior || seen.has(senior)) break;
      seen.add(senior);
      out.push(senior);
      current = senior;
    }
    return out;
  }

  /** Everyone below the user in the reporting chain (direct and indirect). */
  private async subordinateIdsOf(userId: string): Promise<string[]> {
    const out = new Set<string>();
    let frontier = [new Types.ObjectId(userId)];
    for (let i = 0; i < 25 && frontier.length; i++) {
      const rows: any[] = await this.profileModel.find({ reportingSeniorId: { $in: frontier } }).select('userId').lean();
      const next: Types.ObjectId[] = [];
      for (const r of rows) {
        const id = r?.userId ? String(r.userId) : '';
        if (!id || id === String(userId) || out.has(id)) continue;
        out.add(id);
        next.push(new Types.ObjectId(id));
      }
      frontier = next;
    }
    return [...out];
  }

  /**
   * What the viewer may do with a leave:
   *  - see it: admins, every senior of the applicant, or the approver named on an old leave
   *  - approve / reject it: admins, or a senior (or old named approver) with leave:approve
   */
  private async accessFor(viewer: any, leave: any) {
    const vid = this.viewerId(viewer);
    const applicant = String(leave?.userId?._id || leave?.userId || '');
    const own = applicant === vid;
    const admin = this.isAdminViewer(viewer);
    const named = [leave?.reportToUserId, ...(leave?.reportToUserIds || [])].some((x: any) => String(x?._id || x || '') === vid);
    const senior = !own && (await this.seniorIdsOf(applicant)).includes(vid);
    const canView = admin || senior || named || own;
    const canDecide = !own && (admin || ((senior || named) && this.canApproveTeam(viewer)));
    return { own, admin, senior, canView, canDecide };
  }

  /** Scope of leaves a non-admin viewer sees: their whole team below them. */
  private async scopeFor(viewer: any): Promise<{ scope: LeaveScope | null; team: Set<string> }> {
    if (this.isAdminViewer(viewer)) return { scope: null, team: new Set() };
    const vid = this.viewerId(viewer);
    const team = await this.subordinateIdsOf(vid);
    return { scope: { userIds: team, approverId: vid, excludeUserId: vid }, team: new Set(team) };
  }

  private withDecideFlag(viewer: any, leave: any, team: Set<string>) {
    const obj = typeof leave?.toObject === 'function' ? leave.toObject() : leave;
    const vid = this.viewerId(viewer);
    const applicant = String(obj?.userId?._id || obj?.userId || '');
    const named = [obj?.reportToUserId, ...(obj?.reportToUserIds || [])].some((x: any) => String(x?._id || x || '') === vid);
    const canDecide =
      applicant !== vid && (this.isAdminViewer(viewer) || ((team.has(applicant) || named) && this.canApproveTeam(viewer)));
    return { ...obj, canDecide };
  }

  /** Tells the admins (approvers) and the applicant's seniors about a leave event. */
  private async notifyLeaveWatchers(
    applicantId: string,
    leaveId: string,
    adminIds: string[],
    content: { title: string; message: string; kind: string },
  ) {
    const admins = adminIds.filter((id) => id && id !== applicantId);
    const seniors = (await this.seniorIdsOf(applicantId)).filter((id) => !admins.includes(id));
    const send = (userIds: string[], redirectUrl: string) =>
      userIds.length
        ? this.notificationEngine
            .handleEvent({
              event: NOTIFICATION_EVENT.LEAVE_REQUEST,
              actorId: applicantId,
              recipients: { userIds },
              title: content.title,
              message: content.message,
              entity: { type: NOTIFICATION_ENTITY.LEAVE, id: leaveId },
              metadata: { redirectUrl, leaveId, kind: content.kind },
            })
            .catch((e) => this.logger.warn(`Leave notification failed: ${e?.message || e}`))
        : Promise.resolve();
    await Promise.all([send(admins, `/admin/leave-requests/${leaveId}`), send(seniors, `/bd/leave-requests/${leaveId}`)]);
  }

  private async getLeavesForPeriod(userId: string, start: Date, end: Date, options: { excludeId?: string; leaveType?: LeaveType } = {}) {
    return this.data.findByUserInRange(userId, start, end, {
      excludeId: options.excludeId,
      leaveType: options.leaveType,
      statuses: [LeaveStatus.PENDING, LeaveStatus.APPROVED],
    });
  }

  private calculateUsedDaysInWindow(leaves: any[], windowStart: Date, windowEnd: Date) {
    return leaves.reduce((total, leave: any) => {
      const leaveFrom = this.normalizeDate(leave.leaveFrom || leave.leaveDate);
      const leaveTo = this.normalizeDate(leave.leaveTo || leave.leaveFrom || leave.leaveDate);
      return total + this.getDaysInRange(leaveFrom, leaveTo, windowStart, windowEnd);
    }, 0);
  }

  private async getClUsageForMonth(userId: string, monthDate: Date, excludeId?: string) {
    const start = this.startOfMonth(monthDate);
    const end = this.endOfMonth(monthDate);
    const leaves = await this.getLeavesForPeriod(userId, start, end, { excludeId, leaveType: LeaveType.CL });
    return this.calculateUsedDaysInWindow(leaves, start, end);
  }

  private async getElUsageForYear(userId: string, yearDate: Date, excludeId?: string) {
    const start = this.startOfYear(yearDate);
    const end = this.endOfYear(yearDate);
    const leaves = await this.getLeavesForPeriod(userId, start, end, { excludeId, leaveType: LeaveType.EL });
    return this.calculateUsedDaysInWindow(leaves, start, end);
  }

  private async getFirstLeaveYear(userId: string) {
    const earliest = await this.data.findEarliestLeaveDate(userId);
    if (!earliest) return null;
    const raw = earliest.leaveFrom || earliest.leaveDate;
    if (!raw) return null;
    return new Date(raw).getFullYear();
  }

  private async getEarnedLeaveOpeningForYear(userId: string, policy: any, year: number): Promise<number> {
    const firstYear = await this.getFirstLeaveYear(userId);
    if (firstYear === null || year <= firstYear) {
      return Number(policy.earnedLeavePerYear || 0);
    }

    const previousOpening = await this.getEarnedLeaveOpeningForYear(userId, policy, year - 1);
    const previousUsed = await this.getElUsageForYear(userId, new Date(year - 1, 0, 1));
    const previousRemaining = Math.max(0, previousOpening - previousUsed);

    if (policy.allowEarnedLeaveCarryForward === false) {
      return Number(policy.earnedLeavePerYear || 0);
    }

    const carryCap = Number(policy.earnedLeaveCarryForwardCap || 0);
    const carryForward = carryCap > 0 ? Math.min(previousRemaining, carryCap) : previousRemaining;
    return Number(policy.earnedLeavePerYear || 0) + carryForward;
  }

  private async validateLeaveQuota(userId: string, policy: any, leaveFrom: Date, leaveTo: Date, leaveType: LeaveType, excludeId?: string) {
    if (leaveType === LeaveType.CL) {
      const segments = this.splitByMonth(leaveFrom, leaveTo);
      for (const segment of segments) {
        const requestedDays = this.getDaysInRange(leaveFrom, leaveTo, segment.start, segment.end);
        const usedDays = await this.getClUsageForMonth(userId, segment.start, excludeId);
        const limit = Number(policy.casualLeavePerMonth || 0);
        if (usedDays + requestedDays > limit) {
          const label = segment.start.toLocaleString('en-US', { month: 'long', year: 'numeric' });
          throw new BadRequestException(`No CL leave remaining for ${label}`);
        }
      }
      return;
    }

    if (leaveType === LeaveType.EL) {
      const segments = this.splitByYear(leaveFrom, leaveTo);
      for (const segment of segments) {
        const requestedDays = this.getDaysInRange(leaveFrom, leaveTo, segment.start, segment.end);
        const opening = await this.getEarnedLeaveOpeningForYear(userId, policy, segment.key);
        const usedDays = await this.getElUsageForYear(userId, segment.start, excludeId);
        if (usedDays + requestedDays > opening) {
          throw new BadRequestException(`No EL leave remaining for ${segment.key}`);
        }
      }
      return;
    }

    throw new BadRequestException('leaveType must be CL or EL');
  }

  private async notifyLeaveDecision(leave: any) {
    const recipients = new Set<string>();
    const userId = leave.userId?._id?.toString?.() || leave.userId?.toString?.();
    const createdBy = leave.createdBy?._id?.toString?.() || leave.createdBy?.toString?.();
    if (userId) recipients.add(userId);
    if (createdBy) recipients.add(createdBy);

    if (!recipients.size) return;

    const approvedBy = leave.approvedBy?.name || 'Approver';
    const actionLabel = leave.status === LeaveStatus.APPROVED ? 'approved' : 'rejected';
    await this.notificationEngine.handleEvent({
      event: NOTIFICATION_EVENT.LEAVE_DECISION,
      actorId: leave.approvedBy?._id?.toString?.() || undefined,
      recipients: {
        userIds: Array.from(recipients),
      },
      title: `Your leave was ${actionLabel}`,
      message: `${leave.subject} was ${actionLabel} by ${approvedBy}${leave.approvalReason ? `: ${leave.approvalReason}` : ''}.`,
      entity: {
        type: NOTIFICATION_ENTITY.LEAVE,
        id: leave._id.toString(),
      },
      metadata: {
        redirectUrl: `/bd/leaves/${leave._id}`,
        leaveId: leave._id.toString(),
        kind: 'leave-decision',
        status: leave.status,
      },
    });
  }

  /* -------------------------------------------------------------------------- */
/*                              LEAVE POLICY                                  */
/* -------------------------------------------------------------------------- */

async createPolicy(dto: CreateLeavePolicyDto) {
  const role = await this.roleModel.findById(dto.roleId);

  if (!role) {
    throw new NotFoundException('Role not found');
  }

  const exists = await this.policyData.findByRoleAndYear(
    dto.roleId,
    dto.year,
  );

  if (exists) {
    throw new BadRequestException(
      `Leave policy already exists for ${role.name} (${dto.year})`,
    );
  }

  const doc = {
    roleId: new Types.ObjectId(dto.roleId),
    year: dto.year,
    monthlyCL: dto.monthlyCL,
    monthlyEL: dto.monthlyEL,
    allowEarnedLeaveCarryForward:
      dto.allowEarnedLeaveCarryForward ?? true,
    allowEarnedLeaveEncashment:
      dto.allowEarnedLeaveEncashment ?? true,
    maxCarryForwardEL:
      dto.maxCarryForwardEL ?? 0,
    leaveCancelCutoff: dto.leaveCancelCutoff?.trim() || undefined,
    isActive: dto.isActive ?? true,
  };

  let policy;
  try {
    policy = await this.policyData.create(doc);
  } catch (e: any) {
    if (e?.code !== 11000) throw e;
    // A leftover one-policy-per-role index can still refuse it: repair once and retry.
    const fixed = await this.fixLeavePolicyIndexes();
    if (!fixed.length || (await this.policyData.findByRoleAndYear(dto.roleId, dto.year))) {
      throw new BadRequestException(`Leave policy already exists for ${role.name} (${dto.year})`);
    }
    policy = await this.policyData.create(doc);
  }

  return {
    success: true,
    message: 'Leave policy created successfully.',
    data: policy,
  };
}

async updatePolicy(
  id: string,
  dto: UpdateLeavePolicyDto,
) {
  const policy = await this.policyData.findById(id);

  if (!policy) {
    throw new NotFoundException(
      'Leave policy not found',
    );
  }

  const payload: any = {};

  if (dto.monthlyCL !== undefined) {
    payload.monthlyCL = dto.monthlyCL;
  }

  if (dto.monthlyEL !== undefined) {
    payload.monthlyEL = dto.monthlyEL;
  }

  if (
    dto.allowEarnedLeaveCarryForward !== undefined
  ) {
    payload.allowEarnedLeaveCarryForward =
      dto.allowEarnedLeaveCarryForward;
  }

  if (
    dto.allowEarnedLeaveEncashment !== undefined
  ) {
    payload.allowEarnedLeaveEncashment =
      dto.allowEarnedLeaveEncashment;
  }

  if (dto.maxCarryForwardEL !== undefined) {
    payload.maxCarryForwardEL =
      dto.maxCarryForwardEL;
  }

  if (dto.leaveCancelCutoff !== undefined) {
    payload.leaveCancelCutoff = dto.leaveCancelCutoff.trim();
  }

  if (dto.isActive !== undefined) {
    payload.isActive = dto.isActive;
  }

  const updated =
    await this.policyData.update(
      id,
      payload,
    );

  return {
    success: true,
    message: 'Leave policy updated successfully.',
    data: updated,
  };
}

async deletePolicy(id: string) {
  const policy =
    await this.policyData.findById(id);

  if (!policy) {
    throw new NotFoundException(
      'Leave policy not found',
    );
  }

  await this.policyData.delete(id);

  return {
    success: true,
    message: 'Leave policy deleted successfully.',
  };
}

async getPolicies(query?: any) {
  const policies =
    await this.policyData.findAll(query);

  return {
    success: true,
    data: policies,
  };
}

async getPolicyById(id: string) {
  const policy =
    await this.policyData.findById(id);

  if (!policy) {
    throw new NotFoundException(
      'Leave policy not found',
    );
  }

  return {
    success: true,
    data: policy,
  };
}

async getPolicyByRole(
  roleId: string,
  year: number,
) {
  const policy =
    await this.policyData.findByRoleAndYear(
      roleId,
      year,
    );

  if (!policy) {
    throw new NotFoundException(
      'Leave policy not found',
    );
  }

  return {
    success: true,
    data: policy,
  };
}



  async createLeave(
  dto: CreateLeaveDto,
  currentUserId: string,
) {

  if (!dto.subject) {
    throw new BadRequestException(
      'Subject is required',
    );
  }

  if (!dto.reason) {
    throw new BadRequestException(
      'Reason is required',
    );
  }

  const leaveFrom = new Date(dto.leaveFrom);

  const leaveTo = dto.leaveTo
    ? new Date(dto.leaveTo)
    : leaveFrom;

  if (leaveTo < leaveFrom) {
    throw new BadRequestException(
      'Leave To cannot be before Leave From',
    );
  }

  /**
   * Number of leave days
   */
  const totalDays =
    Math.floor(
      (leaveTo.getTime() -
        leaveFrom.getTime()) /
        (1000 * 60 * 60 * 24),
    ) + 1;

  /**
   * Current Balance
   */
  const balance =
    await this.leaveBalanceService.ensureBalance(
      currentUserId,
    );

  if (dto.leaveType === LeaveType.CL) {

    if (balance.availableCL < totalDays) {
      throw new BadRequestException(
        'Insufficient Casual Leave.',
      );
    }

  } else if (dto.leaveType === LeaveType.CO) {

    if ((balance.availableCompOff || 0) < totalDays) {
      throw new BadRequestException(
        'Insufficient Comp Off. Comp off is earned by working on a week off or holiday with the KRA complete.',
      );
    }

  } else {

    if (balance.availableEL < totalDays) {
      throw new BadRequestException(
        'Insufficient Earned Leave.',
      );
    }

  }

  /**
   * Prevent duplicate leave
   */
  const overlap =
    await this.data.findByUserInRange(
      currentUserId,
      leaveFrom,
      leaveTo,
      {
        statuses: [
          LeaveStatus.PENDING,
          LeaveStatus.APPROVED,
        ],
      },
    );

  if (overlap.length) {
    throw new BadRequestException(
      'Leave already exists for selected dates.',
    );
  }
const user = await this.userModel.findById(currentUserId).select('name role').populate('role', 'name level isSuperAdmin');
if(!user){
  throw new NotFoundException('User not found');
}  
// No "report to" choice any more: the request goes straight to the Admin-role
// users; the applicant's seniors can see it (and approve with leave:approve).
const adminIds = await this.adminUserIds(currentUserId);
const payload = {

    userId: new Types.ObjectId(
      currentUserId,
    ),

    createdBy: new Types.ObjectId(
      currentUserId,
    ),

    ...(adminIds[0] ? { reportToUserId: new Types.ObjectId(adminIds[0]) } : {}),

    reportToUserIds: adminIds.map((id) => new Types.ObjectId(id)),

    subject: dto.subject,

    leaveType: dto.leaveType,

    leaveFrom,

    leaveTo,

    leaveDate: leaveFrom,

    reason: dto.reason,

    status: LeaveStatus.PENDING,
  };

  const leave =
    await this.data.create(payload);
await this.notifyLeaveWatchers(currentUserId, String(leave._id), adminIds, {
    title: `Leave request from ${user.name || 'employee'}`,
    message: `${dto.subject}: ${user.name || 'Employee'} requested ${dto.leaveType || 'leave'} from ${leaveFrom.toLocaleDateString('en-IN')}${dto.leaveTo ? ` to ${leaveTo.toLocaleDateString('en-IN')}` : ''}.`,
    kind: 'leave-request',
  });
  return {

    success: true,

    message:
      'Leave request submitted successfully.',

    data: leave,
  };
}

  // async updateMyLeave(id: string, userId: string, dto: any) {
  //   const existing = await this.data.findByUserAndId(userId, id);
  //   if (!existing) throw new NotFoundException('Leave request not found');
  //   if (existing.status !== LeaveStatus.PENDING && existing.status !== LeaveStatus.CANCELLED) {
  //     throw new BadRequestException('Only pending or cancelled leaves can be updated');
  //   }

  //   const payload: any = {};
  //   if (dto.subject !== undefined) payload.subject = dto.subject;
  //   if (dto.reason !== undefined) payload.reason = dto.reason;
  //   if (dto.leaveType !== undefined) payload.leaveType = String(dto.leaveType).toUpperCase();

  //   if (dto.leaveFrom !== undefined || dto.leaveTo !== undefined || dto.leaveDate !== undefined) {
  //     const bounds = this.getLeaveBounds({
  //       leaveFrom: dto.leaveFrom || dto.leaveDate || existing.leaveFrom,
  //       leaveTo: dto.leaveTo || dto.leaveFrom || existing.leaveTo || dto.leaveFrom || dto.leaveDate,
  //     });
  //     payload.leaveFrom = bounds.leaveFrom;
  //     payload.leaveTo = bounds.leaveTo;
  //     payload.leaveDate = bounds.leaveDate;
  //   }

  //   if (dto.reportToUserId !== undefined) payload.reportToUserId = new Types.ObjectId(dto.reportToUserId);
  //   if (dto.reportToUserIds !== undefined) {
  //     payload.reportToUserIds = Array.isArray(dto.reportToUserIds)
  //       ? dto.reportToUserIds.map((id: string) => new Types.ObjectId(id))
  //       : [];
  //   }

  //   const leaveType = String(payload.leaveType || existing.leaveType || LeaveType.CL).toUpperCase() as LeaveType;
  //   const finalLeaveFrom = payload.leaveFrom || existing.leaveFrom;
  //   const finalLeaveTo = payload.leaveTo || existing.leaveTo || finalLeaveFrom;
  //   const policy = await this.getPolicyForUser(userId);
  //   await this.validateLeaveQuota(userId, policy, finalLeaveFrom, finalLeaveTo, leaveType, id);
  //   payload.leaveType = leaveType;

  //   const approverIds = [
  //     ...(payload.reportToUserIds ? payload.reportToUserIds.map((id: any) => String(id)) : []),
  //     payload.reportToUserId ? String(payload.reportToUserId) : null,
  //   ].filter(Boolean);

  //   if (approverIds.includes(String(userId))) {
  //     throw new BadRequestException('A user cannot approve their own leave');
  //   }

  //   const updated = await this.data.update(id, payload);
  //   return { success: true, data: updated };
  // }

  // async cancelMyLeave(id: string, userId: string) {
  //   const existing = await this.data.findByUserAndId(userId, id);
  //   if (!existing) throw new NotFoundException('Leave request not found');
  //   if (existing.status === LeaveStatus.APPROVED) {
  //     throw new BadRequestException('Approved leave cannot be cancelled');
  //   }
  //   const updated = await this.data.update(id, { status: LeaveStatus.CANCELLED });
  //   return { success: true, data: updated };
  // }

  // async getMyLeaveSummary(userId: string, date = new Date()) {
  //   const policy = await this.getPolicyForUser(userId);
  //   const monthStart = this.startOfMonth(date);
  //   const yearStart = this.startOfYear(date);
  //   const clUsed = await this.getClUsageForMonth(userId, date);
  //   const elUsed = await this.getElUsageForYear(userId, date);
  //   const elOpening = await this.getEarnedLeaveOpeningForYear(userId, policy, date.getFullYear());

  //   return {
  //     policy,
  //     month: {
  //       key: this.getMonthKey(date),
  //       casualLeaveLimit: Number(policy.casualLeave || 0),
  //       casualLeaveUsed: clUsed,
  //       casualLeaveRemaining: Math.max(0, Number(policy.casualLeave || 0) - clUsed),
  //       start: monthStart,
  //       end: this.endOfMonth(date),
  //     },
  //     year: {
  //       key: date.getFullYear(),
  //       earnedLeaveOpening: elOpening,
  //       earnedLeaveUsed: elUsed,
  //       earnedLeaveRemaining: Math.max(0, elOpening - elUsed),
  //       start: yearStart,
  //       end: this.endOfYear(date),
  //     },
  //   };
  // }

  // getMyLeaves(userId: string, filters: any = {}) {
  //   return this.data.findAllByUser(userId, filters);
  // }

  // getMyLeaveById(userId: string, id: string) {
  //   return this.data.findByUserAndId(userId, id);
  // }

  getRequests(userId: string, filters: any = {}) {
    return this.data.findAllByApprover(userId, filters);
  }

  // getRequestById(userId: string, id: string) {
  //   return this.data.findByApproverAndId(userId, id);
  // }

  // async decideLeave(id: string, approverId: string, dto: any) {
  //   const existing = await this.data.findByApproverAndId(approverId, id);
  //   if (!existing) throw new NotFoundException('Leave request not found');
  //   if (String(existing.userId?._id || existing.userId) === String(approverId)) {
  //     throw new BadRequestException('You cannot approve your own leave');
  //   }
  //   if (existing.status !== LeaveStatus.PENDING) {
  //     throw new BadRequestException('Only pending leave requests can be updated');
  //   }
  //   if (!dto.status || ![LeaveStatus.APPROVED, LeaveStatus.REJECTED].includes(dto.status)) {
  //     throw new BadRequestException('status must be approved or rejected');
  //   }
  //   if (dto.status === LeaveStatus.REJECTED && !dto.reason) {
  //     throw new BadRequestException('reason is required when rejecting a leave');
  //   }

  //   const updated = await this.data.update(id, {
  //     status: dto.status,
  //     approvalReason: dto.reason || null,
  //     approvedBy: new Types.ObjectId(approverId),
  //     approvedAt: new Date(),
  //   });

  //   await this.notifyLeaveDecision(updated);

  //   return { success: true, data: updated };
  // }

  /**
   * Approve / reject a leave. Admins can decide any leave; a senior of the
   * applicant can decide it when they have leave:approve. A decision can be
   * changed later (approved ↔ rejected) – the leave balance and attendance
   * follow the new decision.
   */
  async decideLeave(
  leaveId: string,
  viewer: any,
  dto: LeaveDecisionDto,
) {
  const approverId = this.viewerId(viewer);
  const leave: any = Types.ObjectId.isValid(leaveId) ? await this.data.findById(leaveId) : null;
  if (!leave) {
    throw new NotFoundException('Leave request not found.');
  }
  const access = await this.accessFor(viewer, leave);
  if (!access.canView) {
    throw new NotFoundException('Leave request not found.');
  }
  if (access.own) {
    throw new BadRequestException('You cannot approve your own leave.');
  }
  if (!access.canDecide) {
    throw new ForbiddenException('You can see this leave, but you do not have permission to approve or reject it.');
  }
  if (![LeaveStatus.APPROVED, LeaveStatus.REJECTED].includes(dto.status as LeaveStatus)) {
    throw new BadRequestException('status must be approved or rejected');
  }
  if (leave.status === LeaveStatus.CANCELLED) {
    throw new BadRequestException('This leave was cancelled.');
  }
  if (leave.status === dto.status) {
    throw new BadRequestException(`Leave is already ${dto.status}.`);
  }
  if (dto.status === LeaveStatus.REJECTED && !dto.reason?.trim()) {
    throw new BadRequestException('Reason is required.');
  }

  const applicantId = String(leave.userId?._id || leave.userId);
  const leaveFrom = new Date(leave.leaveFrom);
  const leaveTo = new Date(leave.leaveTo || leave.leaveFrom);
  const totalDays = Math.floor((leaveTo.getTime() - leaveFrom.getTime()) / (1000 * 60 * 60 * 24)) + 1;

  if (dto.status === LeaveStatus.APPROVED) {
    if (leave.status === LeaveStatus.REJECTED) {
      // Re-approving a rejected leave: its days must still be free.
      const overlap = await this.data.findByUserInRange(applicantId, leaveFrom, leaveTo, {
        excludeId: String(leave._id),
        statuses: [LeaveStatus.PENDING, LeaveStatus.APPROVED],
      });
      if (overlap.length) {
        throw new BadRequestException('Another leave already covers these dates, so this one cannot be approved.');
      }
    }
    await this.leaveBalanceService.deductLeave(applicantId, leave.leaveType, totalDays);
  } else if (leave.status === LeaveStatus.APPROVED) {
    // Rejecting an approved leave: give the days back (revoked days were already returned).
    const openRevokes = (leave.revocations || []).filter((r: any) => r.status === LeaveRevokeStatus.PENDING);
    if (openRevokes.length) {
      throw new BadRequestException('Decide the pending revoke request of this leave first.');
    }
    const revoked = (leave.revocations || []).filter((r: any) => r.status === LeaveRevokeStatus.APPROVED).length;
    const back = Math.max(0, totalDays - revoked);
    if (back) await this.leaveBalanceService.restoreLeave(applicantId, leave.leaveType, back);
  }

  const updated = await this.data.update(leaveId, {
    status: dto.status,
    approvalReason: dto.reason?.trim() || null,
    approvedBy: new Types.ObjectId(approverId),
    approvedAt: new Date(),
  });

  await this.notifyLeaveDecision(updated);

  // Approved → leave days become leave; rejected → they follow the work done.
  await this.refreshAttendance(applicantId, leaveFrom, leaveTo);

  const changed = leave.status !== LeaveStatus.PENDING;
  return {
    success: true,
    message:
      dto.status === LeaveStatus.APPROVED
        ? changed ? 'Decision changed: leave approved.' : 'Leave approved successfully.'
        : changed ? 'Decision changed: leave rejected.' : 'Leave rejected successfully.',
    data: updated,
  };
}

async cancelLeave(
  leaveId: string,
  userId: string,
  dto: CancelLeaveDto,
) {
  const leave =
    await this.data.findByUserAndId(
      userId,
      leaveId,
    );

  if (!leave) {
    throw new NotFoundException(
      'Leave request not found.',
    );
  }

  if (
    leave.status === LeaveStatus.CANCELLED
  ) {
    throw new BadRequestException(
      'Leave already cancelled.',
    );
  }

  if (
    leave.status === LeaveStatus.REJECTED
  ) {
    throw new BadRequestException(
      'Rejected leave cannot be cancelled.',
    );
  }

  /**
   * Cancel allowed until the leave cancel time of the first leave day
   * (Leave Policy). After that an approved day can only be revoked.
   */

  const leaveFrom = new Date(
    leave.leaveFrom,
  );

  leaveFrom.setHours(0, 0, 0, 0);

  const userIdOfLeave = leave.userId?._id?.toString?.() || leave.userId?.toString?.();
  const { deadline, cutoff } = await this.cancelDeadline(userIdOfLeave, leaveFrom);

  if (Date.now() >= deadline.getTime()) {
    throw new BadRequestException(
      leave.status === LeaveStatus.APPROVED
        ? `The leave cancel time has passed (${cutoff ? `${cutoff} on ` : 'start of '}${leaveFrom.toLocaleDateString('en-IN')}). If you came to work on a leave day, ask to revoke that day instead.`
        : `The leave cancel time has passed (${cutoff ? `${cutoff} on ` : 'start of '}${leaveFrom.toLocaleDateString('en-IN')}).`,
    );
  }

  /**
   * Restore balance if approved
   */

  if (
    leave.status === LeaveStatus.APPROVED
  ) {
    const leaveTo = new Date(
      leave.leaveTo ||
        leave.leaveFrom,
    );

    const totalDays =
      Math.floor(
        (leaveTo.getTime() -
          leaveFrom.getTime()) /
          (1000 * 60 * 60 * 24),
      ) + 1;

    await this.leaveBalanceService.restoreLeave(
      leave.userId._id.toString(),
      leave.leaveType,
      totalDays,
    );
  }

  /**
   * Cancel leave
   */

  const updated =
    await this.data.update(
      leaveId,
      {
        status:
          LeaveStatus.CANCELLED,

        cancelledBy:
          new Types.ObjectId(
            userId,
          ),

        cancelledAt:
          new Date(),

        cancelReason:
          dto.reason || null,
      },
    );

  // A cancel on the first leave day (before the cancel time) frees today.
  await this.refreshAttendance(
    userIdOfLeave,
    leaveFrom,
    new Date(leave.leaveTo || leave.leaveFrom),
  );

  return {
    success: true,
    message:
      'Leave cancelled successfully.',
    data: updated,
  };
}

/* -------------------------------------------------------------------------- */
/*                               REVOKE LEAVE                                  */
/* -------------------------------------------------------------------------- */

/**
 * The employee came to work on a day of an approved leave after the leave
 * cancel time: they ask to revoke that day. The approver decides; approved →
 * the day is no longer leave (1 day returned to the balance) and attendance
 * follows the work done (KRA): present / half day / absent.
 */
async requestRevoke(
  leaveId: string,
  userId: string,
  dto: { date: string; reason: string },
) {
  const leave: any = await this.data.findByUserAndId(userId, leaveId);
  if (!leave) {
    throw new NotFoundException('Leave request not found.');
  }
  if (leave.status !== LeaveStatus.APPROVED) {
    throw new BadRequestException('Only an approved leave can be revoked.');
  }
  if (!dto?.reason?.trim()) {
    throw new BadRequestException('Reason is required.');
  }
  const day = this.normalizeDate(dto?.date);
  if (Number.isNaN(day.getTime())) {
    throw new BadRequestException('Choose the day to revoke.');
  }
  const from = this.normalizeDate(leave.leaveFrom);
  const to = this.normalizeDate(leave.leaveTo || leave.leaveFrom);
  if (day < from || day > to) {
    throw new BadRequestException('The day is not part of this leave.');
  }
  if (day.getTime() > this.normalizeDate(new Date()).getTime()) {
    throw new BadRequestException('You can revoke a leave day only on or after that day. Cancel the leave instead.');
  }
  const { deadline } = await this.cancelDeadline(userId, from);
  if (Date.now() < deadline.getTime()) {
    throw new BadRequestException('The leave can still be cancelled. Cancel it instead of revoking.');
  }
  const same = (leave.revocations || []).find(
    (r: any) => this.normalizeDate(r.date).getTime() === day.getTime() && r.status !== LeaveRevokeStatus.REJECTED,
  );
  if (same) {
    throw new BadRequestException(
      same.status === LeaveRevokeStatus.APPROVED ? 'This day is already revoked.' : 'A revoke request for this day is already pending.',
    );
  }

  const updated = await this.data.update(leaveId, {
    $push: {
      revocations: {
        date: day,
        reason: dto.reason.trim(),
        status: LeaveRevokeStatus.PENDING,
        requestedAt: new Date(),
      },
    },
  });

  await this.notifyLeaveWatchers(userId, leaveId, await this.adminUserIds(userId), {
    title: `Revoke leave request from ${leave.userId?.name || 'employee'}`,
    message: `${leave.userId?.name || 'Employee'} came to work on ${day.toLocaleDateString('en-IN')} (${leave.leaveType} leave) and asks to revoke that day: ${dto.reason.trim()}`,
    kind: 'leave-revoke',
  });

  return {
    success: true,
    message: 'Revoke request sent for approval.',
    data: updated,
  };
}

/** Approver (or admin) approves / rejects a revoke request. */
async decideRevoke(
  leaveId: string,
  revocationId: string,
  approver: any,
  dto: { status: 'approved' | 'rejected'; reason?: string },
) {
  const approverId = this.viewerId(approver);
  const leave: any = Types.ObjectId.isValid(leaveId) ? await this.data.findById(leaveId) : null;
  if (!leave) {
    throw new NotFoundException('Leave request not found.');
  }
  const access = await this.accessFor(approver, leave);
  if (!access.canView) {
    throw new NotFoundException('Leave request not found.');
  }
  if (!access.own && !access.canDecide) {
    throw new ForbiddenException('You do not have permission to decide this revoke request.');
  }
  const leaveUserId = leave.userId?._id?.toString?.() || leave.userId?.toString?.();
  if (leaveUserId === approverId) {
    throw new ForbiddenException('You cannot decide your own revoke request.');
  }
  const rev = (leave.revocations || []).find((r: any) => String(r._id) === String(revocationId));
  if (!rev) {
    throw new NotFoundException('Revoke request not found.');
  }
  if (rev.status !== LeaveRevokeStatus.PENDING) {
    throw new BadRequestException('Revoke request already processed.');
  }
  if (!['approved', 'rejected'].includes(dto?.status)) {
    throw new BadRequestException('status must be approved or rejected');
  }
  if (dto.status === 'rejected' && !dto.reason?.trim()) {
    throw new BadRequestException('Reason is required.');
  }

  if (dto.status === 'approved' && leave.status === LeaveStatus.APPROVED) {
    // The day is no longer leave: give it back.
    await this.leaveBalanceService.restoreLeave(leaveUserId, leave.leaveType, 1);
  }

  const updated = await this.data.updateRevocation(leaveId, revocationId, {
    status: dto.status === 'approved' ? LeaveRevokeStatus.APPROVED : LeaveRevokeStatus.REJECTED,
    reviewedBy: new Types.ObjectId(approverId),
    reviewedAt: new Date(),
    reviewRemark: dto.reason?.trim() || undefined,
  });

  if (dto.status === 'approved') {
    await this.refreshAttendance(leaveUserId, rev.date, rev.date);
  }

  await this.notificationEngine
    .handleEvent({
      event: NOTIFICATION_EVENT.LEAVE_DECISION,
      actorId: approverId,
      recipients: { userIds: [leaveUserId] },
      title: `Your revoke leave request was ${dto.status}`,
      message: `Revoke of ${new Date(rev.date).toLocaleDateString('en-IN')} was ${dto.status}${dto.reason ? `: ${dto.reason}` : ''}.`,
      entity: { type: NOTIFICATION_ENTITY.LEAVE, id: leaveId },
      metadata: { redirectUrl: `/bd/leaves/${leaveId}`, leaveId, kind: 'leave-revoke-decision', status: dto.status },
    })
    .catch(() => undefined);

  return {
    success: true,
    message: dto.status === 'approved' ? 'Leave day revoked. Attendance now follows the work done.' : 'Revoke request rejected.',
    data: updated,
  };
}

/** Revoke requests the user can decide: admins see all, seniors with leave:approve their team's. */
async getRevokeRequests(approver: any, query: any = {}) {
  if (!this.isAdminViewer(approver) && !this.canApproveTeam(approver)) return [];
  const { scope } = await this.scopeFor(approver);
  return this.data.findWithRevocations(scope, query?.status || 'pending');
}

async getMyLeaves(
  userId: string,
  query: any,
) {
  return this.data.findAllByUser(
    userId,
    query,
  );
}

/**
 * Leave requests the viewer can see: admins see every request; everyone else
 * sees the requests of all employees below them in the reporting chain (any
 * status), plus old requests that named them. Each item says whether the
 * viewer can approve / reject it.
 */
async getLeaveRequests(
  viewer: any,
  query: any,
) {
  const { scope, team } = await this.scopeFor(viewer);
  const result: any = await this.data.findAllScoped(scope, query);
  return {
    ...result,
    data: (result.data || []).map((leave: any) => this.withDecideFlag(viewer, leave, team)),
    access: {
      isAdmin: this.isAdminViewer(viewer),
      canApprove: this.isAdminViewer(viewer) || this.canApproveTeam(viewer),
      teamSize: team.size,
    },
  };
}

/** Whether the viewer has anyone's leave requests to see (sidebar link). */
async getLeaveRequestAccess(viewer: any) {
  const admin = this.isAdminViewer(viewer);
  const teamSize = admin ? 0 : (await this.subordinateIdsOf(this.viewerId(viewer))).length;
  return {
    canView: admin || teamSize > 0 || this.canApproveTeam(viewer),
    canApprove: admin || this.canApproveTeam(viewer),
    isAdmin: admin,
    teamSize,
  };
}

async getLeaveRequestById(
  viewer: any,
  leaveId: string,
) {
  const leave: any = Types.ObjectId.isValid(leaveId) ? await this.data.findById(leaveId) : null;
  const access = leave ? await this.accessFor(viewer, leave) : null;
  if (!leave || !access?.canView || access.own) {
    throw new NotFoundException(
      'Leave request not found.',
    );
  }

  return {
    success: true,
    data: { ...leave.toObject(), canDecide: access.canDecide },
  };
}
}

import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Model, Types } from 'mongoose';
import { CreateAttendanceDto } from 'src/dto/attendance/create-attendance.dto';
import { UpdateAttendanceDto } from 'src/dto/attendance/update-attendance.dto';
import { AttendanceLeaveType, AttendanceStatus } from 'src/schema/attendance.schema';
import { AttendanceData } from './attendance.data';
import { KraLogic } from '../KRA/kra.logic';
import { ProfileData } from '../profile/profile.data';
import { LeaveData } from '../leaves/leave.data';
import { LeaveRevokeStatus, LeaveStatus, LeaveType } from 'src/schema/leave.schema';
import { ChangeAttendanceStatusDto } from 'src/dto/attendance/change-attendance-status.dto';
import { HolidayLogic } from '../holiday/holiday.logic';
import { HOLIDAY_TYPE_LABELS, HolidayType, NOT_PUBLIC_HOLIDAY_LIMIT } from 'src/schema/holiday.schema';
import { UserLeaveBalanceService } from '../leaves/user-leave-balance/user-leave-balance.service';
import { EmailService } from 'src/common/services/email.service';
import { User } from 'src/schema/user.schema';
import { Profile } from 'src/schema/profile.schema';

/** Employees whose attendance is kept (inactive / resigned ones are left out). */
const WORKING_STATUSES = ['active', 'probation'];

const LEAVE_LABELS: Record<string, string> = {
  CL: 'Casual Leave (CL)',
  EL: 'Earned Leave (EL)',
  CO: 'Comp Off (CO)',
};

@Injectable()
export class AttendanceLogic {
  constructor(
    private readonly data: AttendanceData,
    private readonly kraLogic: KraLogic,
    private readonly profileData: ProfileData,
    private readonly leaveData: LeaveData,
    private readonly holidayLogic: HolidayLogic,
    private readonly leaveBalanceService: UserLeaveBalanceService,
    private readonly emailService: EmailService,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectModel(Profile.name) private readonly profileModel: Model<Profile>,
  ) {}

  private readonly logger = new Logger(AttendanceLogic.name);

  private startOfDay(input = new Date()) {
    const d = new Date(input);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  private roundWorkHours(loginTime: Date, logoutTime: Date) {
    const hours = (logoutTime.getTime() - loginTime.getTime()) / (1000 * 60 * 60);
    return Math.max(0, Math.round(hours * 100) / 100);
  }

  private calculateVintage(createdAt?: Date | string) {
    if (!createdAt) return null;

    const start = new Date(createdAt);
    if (Number.isNaN(start.getTime())) return null;

    const now = new Date();
    const diffDays = Math.floor((now.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));

    if (diffDays < 0) return '0D';
    if (diffDays >= 365) {
      const years = Math.floor(diffDays / 365);
      const remainingDays = diffDays % 365;
      return remainingDays > 0 ? `${years}Y ${remainingDays}D` : `${years}Y`;
    }

    return `${diffDays}D`;
  }

  private endOfDay(input = new Date()) {
    const d = new Date(input);
    d.setHours(23, 59, 59, 999);
    return d;
  }

  private addDays(input: Date, days: number) {
    const d = new Date(input);
    d.setDate(d.getDate() + days);
    return d;
  }

  private getAutoWorkHours(status: AttendanceStatus) {
    switch (status) {
      case AttendanceStatus.PRESENT:
        return 8;
      case AttendanceStatus.HALF_DAY:
        return 4;
      case AttendanceStatus.LEAVE:
      case AttendanceStatus.ABSENT:
      default:
        return 0;
    }
  }

  private getAttendanceDateRange(date: Date) {
    const start = this.startOfDay(date);
    const end = this.endOfDay(date);
    return { start, end };
  }

  private isSunday(date: Date) {
    return new Date(date).getDay() === 0;
  }

  private buildWeekOffPayload(date: Date, loginTime = this.startOfDay(date)) {
    return {
      loginTime,
      workHours: 0,
      status: AttendanceStatus.WEEK_OFF,
      reason: 'Auto-marked week off for Sunday',
    };
  }

  /* ======================================================================== */
  /*  Day decision                                                            */
  /* ======================================================================== */

  /** Leave of the day: approved first, then pending (newest first). */
  private async findLeaveForDate(userId: string, date: Date) {
    const { start, end } = this.getAttendanceDateRange(date);
    const leaves = await this.leaveData.findByUserInRange(userId, start, end, {
      statuses: [LeaveStatus.APPROVED, LeaveStatus.PENDING],
    });

    if (!Array.isArray(leaves) || !leaves.length) {
      return null;
    }

    return [...leaves].sort((a: any, b: any) => {
      const statusWeight = (value: any) => (String(value?.status) === LeaveStatus.APPROVED ? 0 : 1);
      const aTime = new Date(a?.updatedAt || a?.createdAt || a?.leaveFrom || a?.leaveDate || 0).getTime();
      const bTime = new Date(b?.updatedAt || b?.createdAt || b?.leaveFrom || b?.leaveDate || 0).getTime();
      return statusWeight(a) - statusWeight(b) || bTime - aTime;
    })[0];
  }

  private getLeaveAttendanceReason(leave: any) {
    const leaveType = String(leave?.leaveType || '').toUpperCase();
    const leaveStatus = String(leave?.status || '').toLowerCase();
    const rangeStart = leave?.leaveFrom || leave?.leaveDate;
    const rangeEnd = leave?.leaveTo || leave?.leaveFrom || leave?.leaveDate;
    const rangeLabel = rangeStart
      ? `${new Date(rangeStart).toLocaleDateString('en-IN')}${rangeEnd ? ` to ${new Date(rangeEnd).toLocaleDateString('en-IN')}` : ''}`
      : 'selected date';
    const approvalState = leaveStatus === LeaveStatus.APPROVED ? 'approved' : 'pending';
    return `${LEAVE_LABELS[leaveType] || leaveType || 'Leave'} (${approvalState}) for ${rangeLabel}`;
  }

  private getLeaveType(value: any) {
    const normalized = String(value || '').toUpperCase();
    if (normalized === LeaveType.EL) return AttendanceLeaveType.EL;
    if (normalized === LeaveType.CO) return AttendanceLeaveType.CO;
    return AttendanceLeaveType.CL;
  }

  private toUserReference(userId: string) {
    return Types.ObjectId.isValid(userId) ? new Types.ObjectId(userId) : userId;
  }

  /** The approved revoke request of this day, if any. */
  private revocationOf(leave: any, day: Date) {
    const key = this.startOfDay(day).getTime();
    return (leave?.revocations || []).find(
      (r: any) => r?.status === LeaveRevokeStatus.APPROVED && this.startOfDay(new Date(r.date)).getTime() === key,
    );
  }

  /**
   * The employee really logged in on the day: recorded at login, or (older
   * records) a login time that is not the auto-created midnight.
   */
  private hasRealLogin(record: any, day: Date) {
    if (!record) return false;
    if (record.loggedIn) return true;
    const login = record.loginTime ? new Date(record.loginTime).getTime() : 0;
    return !!login && login !== this.startOfDay(day).getTime();
  }

  /**
   * Not-a-public holidays the employee took (day off, not logged in) in the
   * year of `day`, before `day`. A day set to holiday by hand counts too.
   */
  async notPublicHolidaysTaken(userId: string, day: Date) {
    const yearStart = new Date(day.getFullYear(), 0, 1);
    const holidays: any[] = await this.holidayLogic.notPublicBetween(yearStart, this.startOfDay(day));
    if (!holidays.length) return [] as Date[];
    const keys = new Set(holidays.map((h) => this.startOfDay(h.date).getTime()));
    const records: any[] = await this.data.findByUserBetween(userId, yearStart, new Date(this.startOfDay(day).getTime() - 1));
    return records
      .filter((r) => r.status === AttendanceStatus.HOLIDAY && keys.has(this.startOfDay(new Date(r.date)).getTime()))
      .map((r) => this.startOfDay(new Date(r.date)))
      .sort((a, b) => a.getTime() - b.getTime());
  }

  /**
   * The employee's not-a-public holidays of a year: how many were taken (up
   * to today), how many are left, and the holiday list with what happened.
   */
  async notPublicSummary(userId: string, year: number) {
    const today = this.startOfDay();
    const yearEnd = new Date(year + 1, 0, 1);
    const upTo = today < yearEnd ? today : yearEnd;
    const [taken, all] = await Promise.all([
      this.notPublicHolidaysTaken(userId, upTo),
      this.holidayLogic.notPublicBetween(new Date(year, 0, 1), yearEnd),
    ]);
    const used = taken.length;
    return {
      limit: NOT_PUBLIC_HOLIDAY_LIMIT,
      used,
      remaining: Math.max(0, NOT_PUBLIC_HOLIDAY_LIMIT - used),
      limitReached: used >= NOT_PUBLIC_HOLIDAY_LIMIT,
      takenDates: taken,
      totalInYear: (all as any[]).length,
    };
  }

  /** What a not-a-public holiday means for this employee (shown on the calendar). */
  private notPublicDayState(holiday: any, summary: { limit: number; used: number; limitReached: boolean; takenDates: Date[] }) {
    const day = this.startOfDay(holiday.date);
    const taken = summary.takenDates.some((d) => d.getTime() === day.getTime());
    if (taken) {
      return { state: 'taken', message: `Taken – ${summary.used} / ${summary.limit} used this year.` };
    }
    if (day < this.startOfDay()) {
      return { state: 'not_taken', message: 'Not counted.' };
    }
    if (summary.limitReached) {
      return {
        state: 'limit_reached',
        message: `You can't take this holiday: you have already used all ${summary.limit} optional holidays this year. If you don't log in on this day it will be marked absent.`,
      };
    }
    return {
      state: 'available',
      message: `${summary.used} / ${summary.limit} used this year.`,
    };
  }

  /**
   * Decides one past day of one employee and saves it:
   *  1. week off / holiday – worked with the KRA complete → present + comp off
   *     (added to the leave balance once); otherwise week off / holiday;
   *  2. approved leave (day not revoked) → leave (CL / EL / CO);
   *  3. otherwise the KRA levels of the role decide (pending leave included:
   *     not logged in → absent; a revoked leave day follows the work done).
   * Days changed by hand (admin / approved attendance request) are kept.
   */
  async decideDay(userId: string, date: Date, opts: { notify?: boolean } = {}) {
    const day = this.startOfDay(date);
    const existing: any = await this.data.findByUserAndDate(userId, day);
    if (existing?.statusChangedBy) {
      return existing; // changed by hand
    }

    const loggedIn = this.hasRealLogin(existing, day);
    const sunday = this.isSunday(day);
    let holiday: any = sunday ? null : await this.holidayLogic.isHoliday(day);

    // Not a public holiday: logged in → an ordinary working day (not counted);
    // not logged in → one of the yearly allowance; past the limit → absent.
    let notPublicNote: string | null = null;
    let notPublicInfo: Record<string, any> | null = null;
    let notPublicLimitReached = false;
    if (holiday && holiday.type === HolidayType.NOT_PUBLIC) {
      const label = `Optional holiday (${holiday.name})`;
      if (loggedIn) {
        notPublicNote = `${label} – logged in, counted as a working day`;
        holiday = null;
      } else {
        const taken = await this.notPublicHolidaysTaken(userId, day);
        if (taken.length >= NOT_PUBLIC_HOLIDAY_LIMIT) {
          notPublicLimitReached = true;
          notPublicNote = `${label} – yearly limit of ${NOT_PUBLIC_HOLIDAY_LIMIT} already used, not logged in = absent`;
          notPublicInfo = {
            holidayId: holiday?._id?.toString?.() || null,
            holidayName: holiday?.name || null,
            holidayType: HolidayType.NOT_PUBLIC,
            notPublicUsed: taken.length,
            notPublicLimit: NOT_PUBLIC_HOLIDAY_LIMIT,
          };
          holiday = null;
        } else {
          notPublicInfo = {
            holidayType: HolidayType.NOT_PUBLIC,
            notPublicUsed: taken.length + 1,
            notPublicLimit: NOT_PUBLIC_HOLIDAY_LIMIT,
          };
        }
      }
    }
    const offType: 'week_off' | 'holiday' | null = sunday ? 'week_off' : holiday ? 'holiday' : null;

    let payload: Record<string, any> | null = null;
    const unset: Record<string, ''> = {};

    if (offType) {
      const offLabel = offType === 'week_off' ? 'week off' : `holiday (${holiday?.name || 'Holiday'})`;
      const holidayInfo = holiday
        ? {
            holidayId: holiday?._id?.toString?.() || null,
            holidayName: holiday?.name || null,
            holidayDescription: holiday?.description || null,
            holidayType: holiday?.type || HolidayType.NATIONAL,
            ...(notPublicInfo || {}),
          }
        : {};
      if (loggedIn) {
        const kra: any = await this.kraLogic.compareByUser(userId, day);
        const complete = kra?.appliedCriteria !== 'none' && kra?.status === AttendanceStatus.PRESENT;
        if (complete) {
          payload = {
            status: AttendanceStatus.PRESENT,
            dayType: offType,
            compOff: true,
            reason: `Worked on ${offLabel} with KRA complete – Comp Off earned`,
            kraResult: { ...kra, source: 'comp_off', dayType: offType, ...holidayInfo },
          };
        }
      }
      if (!payload) {
        payload =
          offType === 'week_off'
            ? {
                status: AttendanceStatus.WEEK_OFF,
                dayType: 'week_off',
                compOff: false,
                reason: loggedIn ? 'Week off (logged in, KRA not complete – no comp off)' : 'Week off (Sunday)',
                kraResult: { source: 'week_off' },
              }
            : {
                status: AttendanceStatus.HOLIDAY,
                dayType: 'holiday',
                compOff: false,
                reason: [
                  holiday?.name || 'Holiday',
                  holiday?.description,
                  notPublicInfo ? `Optional holiday ${notPublicInfo.notPublicUsed} of ${NOT_PUBLIC_HOLIDAY_LIMIT} used` : null,
                ].filter(Boolean).join(' – '),
                kraResult: { source: 'holiday', ...holidayInfo },
              };
      }
      unset.leaveType = '';
    } else {
      const leave: any = await this.findLeaveForDate(userId, day);
      const revoked = leave && leave.status === LeaveStatus.APPROVED ? this.revocationOf(leave, day) : null;

      if (leave && leave.status === LeaveStatus.APPROVED && !revoked) {
        const leaveType = this.getLeaveType(leave.leaveType);
        payload = {
          status: AttendanceStatus.LEAVE,
          leaveType,
          compOff: false,
          reason: this.getLeaveAttendanceReason(leave),
          kraResult: {
            source: 'leave',
            leaveId: leave?._id?.toString?.() || null,
            leaveType,
            leaveStatus: LeaveStatus.APPROVED,
          },
        };
      } else if (notPublicLimitReached) {
        payload = {
          status: AttendanceStatus.ABSENT,
          compOff: false,
          reason: notPublicNote,
          kraResult: { source: 'not_public_limit', ...notPublicInfo },
        };
        unset.leaveType = '';
      } else {
        const kra: any = await this.kraLogic.compareByUser(userId, day);
        const status = (kra?.status || AttendanceStatus.PRESENT) as AttendanceStatus;
        const notes: string[] = [];
        if (notPublicNote) notes.push(notPublicNote);
        if (!loggedIn && !existing) notes.push('Not logged in');
        if (leave && leave.status === LeaveStatus.PENDING) {
          notes.push(`${LEAVE_LABELS[String(leave.leaveType).toUpperCase()] || 'Leave'} pending approval`);
        }
        if (revoked) notes.push('Leave revoked (approved) – counted by work done');
        payload = {
          status,
          compOff: false,
          reason: [...notes, kra?.reason || 'Auto-marked from KRA comparison'].join(' – '),
          kraResult: {
            ...kra,
            ...(leave && leave.status === LeaveStatus.PENDING
              ? {
                  leave: {
                    leaveId: leave?._id?.toString?.() || null,
                    leaveType: this.getLeaveType(leave.leaveType),
                    leaveStatus: LeaveStatus.PENDING,
                  },
                }
              : {}),
            ...(revoked
              ? {
                  revokedLeave: {
                    leaveId: leave?._id?.toString?.() || null,
                    leaveType: this.getLeaveType(leave.leaveType),
                    revokedAt: revoked.reviewedAt || null,
                  },
                }
              : {}),
          },
        };
        unset.leaveType = '';
      }
      unset.dayType = '';
    }

    // Comp off balance follows the day (added once, taken back if it no longer qualifies).
    const credited = !!existing?.compOffCredited;
    if (payload.compOff && !credited) {
      payload.compOffCredited = await this.adjustCompOff(userId, 1, day);
    } else if (!payload.compOff && credited) {
      payload.compOffCredited = !(await this.adjustCompOff(userId, -1, day));
    }

    const status = payload.status as AttendanceStatus;
    payload.workHours = existing?.logoutTime ? existing.workHours ?? 0 : this.getAutoWorkHours(status);

    for (const k of Object.keys(unset)) {
      if (payload[k] !== undefined) delete unset[k];
    }

    let record: any;
    if (existing) {
      record = await this.data.update(existing._id.toString(), {
        $set: payload,
        ...(Object.keys(unset).length ? { $unset: unset } : {}),
      });
    } else {
      record = await this.data.upsert(userId, day, {
        userId: this.toUserReference(userId),
        date: day,
        loginTime: day,
        ...payload,
      });
    }

    if (opts.notify && status === AttendanceStatus.ABSENT) {
      await this.sendAbsentMail(record);
    }
    return record;
  }

  /** Adds / takes back comp off on the leave balance. True when it worked. */
  private async adjustCompOff(userId: string, days: number, day: Date) {
    try {
      await this.leaveBalanceService.adjustCompOff(userId, days);
      return true;
    } catch (e: any) {
      this.logger.warn(`Comp off ${days > 0 ? 'credit' : 'reversal'} failed for ${userId} on ${day.toDateString()}: ${e?.message}`);
      return false;
    }
  }

  /* ======================================================================== */
  /*  Sandwich leave policy                                                   */
  /* ======================================================================== */

  /**
   * SANDWICH LEAVE POLICY: a run of week offs / holidays / leave days with an
   * absent day (uninformed or unapproved leave) right before AND right after
   * it counts as absent – every day of the run, Sundays included. The days get
   * their real status back when the rule no longer applies (e.g. an absent day
   * is changed to present).
   *
   * Only a day WITHOUT a login counts as a side: an employee who logged in but
   * was marked absent because the KRA was not met is not sandwiched.
   *
   * opts.onlyWithin: change only off days inside [from, to] (a re-run of a
   * few days must not touch the days around them).
   */
  async applySandwich(
    userId: string,
    from: Date,
    to: Date,
    opts: { notify?: boolean; onlyWithin?: boolean } = {},
  ) {
    const rangeStart = this.addDays(this.startOfDay(from), -10);
    const rangeEnd = this.addDays(this.startOfDay(to), 10);
    const records: any[] = await this.data.findByUserBetween(userId, rangeStart, this.endOfDay(rangeEnd));
    const byDay = new Map<number, any>();
    for (const r of records) byDay.set(this.startOfDay(new Date(r.date)).getTime(), r);

    const isSandwich = (r: any) => r?.kraResult?.source === 'sandwich';
    const isOff = (r: any) =>
      !!r &&
      !r.statusChangedBy &&
      (isSandwich(r) ||
        [AttendanceStatus.WEEK_OFF, AttendanceStatus.HOLIDAY, AttendanceStatus.LEAVE].includes(r.status));
    const isAbsent = (r: any) =>
      !!r && r.status === AttendanceStatus.ABSENT && !isSandwich(r) && !this.hasRealLogin(r, new Date(r.date));
    const windowStart = this.startOfDay(from).getTime();
    const windowEnd = this.startOfDay(to).getTime();
    const inWindow = (rec: any) => {
      if (!opts.onlyWithin) return true;
      const t = this.startOfDay(new Date(rec.date)).getTime();
      return t >= windowStart && t <= windowEnd;
    };

    let changed = 0;
    for (let d = new Date(rangeStart); d <= rangeEnd; ) {
      const r = byDay.get(d.getTime());
      if (!isOff(r)) {
        d = this.addDays(d, 1);
        continue;
      }
      // A run of off days.
      const block: any[] = [];
      let cur = new Date(d);
      while (isOff(byDay.get(cur.getTime()))) {
        block.push(byDay.get(cur.getTime()));
        cur = this.addDays(cur, 1);
      }
      const before = byDay.get(this.addDays(d, -1).getTime());
      const after = byDay.get(cur.getTime());
      const sandwiched = isAbsent(before) && isAbsent(after);

      for (const rec of block) {
        if (!inWindow(rec)) continue;
        if (sandwiched && !isSandwich(rec)) {
          const label = rec.status === AttendanceStatus.LEAVE ? `${rec.leaveType || ''} leave`.trim() : rec.status === AttendanceStatus.HOLIDAY ? 'holiday' : 'week off';
          const updated = await this.data.update(String(rec._id), {
            $set: {
              status: AttendanceStatus.ABSENT,
              workHours: 0,
              reason: `Sandwich leave policy – absent on ${this.fmt(before.date)} and ${this.fmt(after.date)}, so this ${label} counts as absent`,
              kraResult: {
                source: 'sandwich',
                before: before.date,
                after: after.date,
                original: {
                  status: rec.status,
                  reason: rec.reason || null,
                  leaveType: rec.leaveType || null,
                  kraResult: rec.kraResult || null,
                },
              },
            },
            $unset: { leaveType: '' },
          });
          changed += 1;
          if (opts.notify) await this.sendAbsentMail(updated);
        } else if (!sandwiched && isSandwich(rec)) {
          const o = rec.kraResult?.original || {};
          await this.data.update(String(rec._id), {
            $set: {
              status: o.status || AttendanceStatus.WEEK_OFF,
              reason: o.reason || '',
              kraResult: o.kraResult || null,
              workHours: 0,
              ...(o.leaveType ? { leaveType: o.leaveType } : {}),
            },
          });
          changed += 1;
        }
      }
      d = cur;
    }
    return changed;
  }

  private fmt(v: any) {
    return new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  /* ======================================================================== */
  /*  Absent mail                                                             */
  /* ======================================================================== */

  /** Mails the employee once per absent day with the reason. */
  private async sendAbsentMail(record: any) {
    try {
      if (!record || record.status !== AttendanceStatus.ABSENT || record.absentMailSentAt) return;
      const user: any =
        record.userId && typeof record.userId === 'object' && record.userId.email
          ? record.userId
          : await this.userModel.findById(record.userId).select('name email status isBlocked').lean();
      const email = String(user?.email || '').trim();
      if (!email) return;
      const full: any = user.status ? user : await this.userModel.findById(user._id).select('status isBlocked').lean();
      if (!WORKING_STATUSES.includes(full?.status) || full?.isBlocked) return;

      const html = this.absentMailHtml(user?.name || 'Employee', record);
      const sent = await this.emailService.sendMail(email, `Attendance: marked absent on ${this.fmt(record.date)}`, html);
      if (sent) {
        await this.data.update(String(record._id), { $set: { absentMailSentAt: new Date() } });
      }
    } catch (e: any) {
      this.logger.warn(`Absent mail failed: ${e?.message}`);
    }
  }

  private absentMailHtml(name: string, record: any) {
    const esc = (v: any) =>
      String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
    const kra = record.kraResult || {};
    const rows: string[] = [];
    if (kra.source === 'sandwich') {
      rows.push(`<p>The <b>sandwich leave policy</b> applies: you were absent on ${esc(this.fmt(kra.before))} and ${esc(this.fmt(kra.after))}, so the week off / holiday / leave days in between also count as absent.</p>`);
    } else {
      const levels: any[] = Array.isArray(kra.levels) ? kra.levels : [];
      const shown = levels.find((l) => l?.met) || levels[0];
      if (shown?.criteria?.length) {
        rows.push(
          `<p>KRA needed for <b>${esc(shown.name)}</b>:</p><table cellpadding="6" style="border-collapse:collapse;border:1px solid #ddd">` +
            `<tr style="background:#f5f5f5"><th align="left">KRA</th><th>Needed</th><th>Done</th></tr>` +
            shown.criteria
              .map(
                (c: any) =>
                  `<tr><td>${esc(c.label)}</td><td align="center">${esc(c.min)}</td><td align="center" style="color:${c.met ? '#15803d' : '#b91c1c'}">${esc(c.actual)}</td></tr>`,
              )
              .join('') +
            `</table>`,
        );
      }
      if (kra.leave?.leaveStatus === 'pending') {
        rows.push(`<p>Your ${esc(kra.leave.leaveType)} leave for this day was still <b>pending approval</b>, so the day was decided by your work.</p>`);
      }
    }
    return `
      <div style="font-family:Arial,sans-serif;font-size:14px;color:#1f2937">
        <p>Hi ${esc(name)},</p>
        <p>You have been marked <b style="color:#b91c1c">absent</b> on <b>${esc(this.fmt(record.date))}</b>.</p>
        <p><b>Reason:</b> ${esc(record.reason || kra.reason || 'KRA not met')}</p>
        ${rows.join('')}
        <p>If this is not correct, open <b>Attendance</b> in the CRM and send an attendance request with the reason. Your manager / HR will review it.</p>
        <p style="color:#6b7280;font-size:12px">This is an automatic message from the CRM attendance system.</p>
      </div>`;
  }

  /* ======================================================================== */
  /*  Runs                                                                    */
  /* ======================================================================== */

  /** Working employees (active / probation, not blocked) with their joining day. */
  async workingEmployees(): Promise<{ userId: string; joinedOn: Date | null }[]> {
    const users: any[] = await this.userModel
      .find({ status: { $in: WORKING_STATUSES }, isBlocked: { $ne: true } } as any)
      .select('_id createdAt')
      .lean();
    if (!users.length) return [];
    const profiles: any[] = await this.profileModel
      .find({ userId: { $in: users.map((u) => u._id) } })
      .select('userId statutoryDetails.dateOfJoining')
      .lean();
    const profileOf = new Map(profiles.map((p) => [String(p.userId), p]));
    return users
      .filter((u) => profileOf.has(String(u._id))) // employees have a profile
      .map((u) => {
        const doj = profileOf.get(String(u._id))?.statutoryDetails?.dateOfJoining;
        const joined = doj ? new Date(doj) : u.createdAt ? new Date(u.createdAt) : null;
        return { userId: String(u._id), joinedOn: joined && !Number.isNaN(joined.getTime()) ? this.startOfDay(joined) : null };
      });
  }

  /** Re-decides the past days (yesterday at most) of a range, then the sandwich rule. */
  async redecideRange(userId: string, from: Date, to: Date, opts: { notify?: boolean; onlyWithin?: boolean } = {}) {
    const yesterday = this.addDays(this.startOfDay(new Date()), -1);
    const last = this.startOfDay(to) > yesterday ? yesterday : this.startOfDay(to);
    let count = 0;
    for (let d = this.startOfDay(from); d <= last; d = this.addDays(d, 1)) {
      await this.decideDay(userId, d, opts);
      count += 1;
    }
    if (count) await this.applySandwich(userId, from, last, opts);
    return count;
  }

  /** On login: the last few days of this employee (absent mails on). */
  async reconcileAttendanceForUser(userId: string, referenceDate = new Date(), days = 4) {
    const ref = this.startOfDay(referenceDate);
    const safeDays = Math.max(0, Number(days) || 0);
    if (!safeDays) return [];
    const processed: any[] = [];
    for (let offset = safeDays; offset >= 1; offset -= 1) {
      const day = this.addDays(ref, -offset);
      const rec: any = await this.decideDay(userId, day, { notify: true });
      processed.push({ date: day, status: rec?.status || null });
    }
    await this.applySandwich(userId, this.addDays(ref, -safeDays), this.addDays(ref, -1), { notify: true });
    return processed;
  }

  /** Every working employee, last `days` days. */
  async reconcileAttendanceForAllUsers(referenceDate = new Date(), days = 30, opts: { notify?: boolean } = {}) {
    const employees = await this.workingEmployees();
    const ref = this.startOfDay(referenceDate);
    const results: any[] = [];
    for (const e of employees) {
      try {
        const from = this.addDays(ref, -Math.max(1, Number(days) || 1));
        const start = e.joinedOn && e.joinedOn > from ? e.joinedOn : from;
        const count = await this.redecideRange(e.userId, start, this.addDays(ref, -1), opts);
        results.push({ userId: e.userId, days: count });
      } catch (err: any) {
        results.push({ userId: e.userId, error: err?.message });
      }
    }
    return { processedUsers: employees.length, days, referenceDate: ref, results };
  }

  /**
   * Every night: yesterday (and the 2 days before, for late leave decisions)
   * of every working employee is decided, absent mails are sent.
   */
  @Cron('0 30 0 * * *', { name: 'attendance-daily-finalize', timeZone: 'Asia/Kolkata' })
  async finalizeRecentDays() {
    try {
      const out = await this.reconcileAttendanceForAllUsers(new Date(), 3, { notify: true });
      this.logger.log(`Attendance: decided the last 3 days of ${out.processedUsers} employees`);
    } catch (e: any) {
      this.logger.warn(`Attendance daily run failed: ${e?.message}`);
    }
  }

  /* ---------------- month re-run (background job) ---------------- */

  private rerun: {
    running: boolean;
    month: string | null;
    total: number;
    done: number;
    failed: number;
    startedAt: Date | null;
    finishedAt: Date | null;
    startedBy: string | null;
    error: string | null;
  } = { running: false, month: null, total: 0, done: 0, failed: 0, startedAt: null, finishedAt: null, startedBy: null, error: null };

  rerunStatus() {
    return { ...this.rerun };
  }

  /**
   * Re-decides every day of a month (till yesterday) for every working
   * employee with the current KRA levels, leaves, holidays, sandwich rule and
   * comp off. Days changed by hand are kept. No absent mails (old days).
   */
  startMonthRerun(month: string | undefined, startedBy: string) {
    if (this.rerun.running) {
      throw new BadRequestException(`A re-run of ${this.rerun.month} is already running (${this.rerun.done}/${this.rerun.total} employees)`);
    }
    const now = new Date();
    const key = /^\d{4}-\d{2}$/.test(String(month || '')) ? String(month) : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const [y, m] = key.split('-').map(Number);
    const first = new Date(y, m - 1, 1);
    const lastOfMonth = new Date(y, m, 0);
    if (first > now) throw new BadRequestException('This month has not started yet');

    this.rerun = { running: true, month: key, total: 0, done: 0, failed: 0, startedAt: new Date(), finishedAt: null, startedBy, error: null };
    void (async () => {
      try {
        const employees = await this.workingEmployees();
        this.rerun.total = employees.length;
        for (const e of employees) {
          try {
            const from = e.joinedOn && e.joinedOn > first ? e.joinedOn : first;
            if (from <= lastOfMonth) await this.redecideRange(e.userId, from, lastOfMonth, { notify: false });
          } catch (err: any) {
            this.rerun.failed += 1;
            this.logger.warn(`Attendance re-run failed for ${e.userId}: ${err?.message}`);
          }
          this.rerun.done += 1;
        }
      } catch (err: any) {
        this.rerun.error = err?.message || 'Re-run failed';
      } finally {
        this.rerun.running = false;
        this.rerun.finishedAt = new Date();
        this.logger.log(`Attendance re-run of ${key}: ${this.rerun.done} employees (${this.rerun.failed} failed)`);
      }
    })();
    return this.rerunStatus();
  }

  /* ======================================================================== */
  /*  Calendar                                                                */
  /* ======================================================================== */

  private holidayForCalendar(h: any) {
    return {
      _id: h._id,
      date: h.date,
      name: h.name,
      description: h.description || '',
      type: h.type || HolidayType.NATIONAL,
      typeLabel: HOLIDAY_TYPE_LABELS[h.type || HolidayType.NATIONAL],
    };
  }

  /** Working employees who had joined by `day` (or with no joining date). */
  private async employeesOn(day: Date) {
    return (await this.workingEmployees()).filter((e) => !e.joinedOn || e.joinedOn <= day);
  }

  /**
   * The month of ALL working employees for the calendar (no employee
   * selected): per day how many are present / absent / ..., and holidays.
   */
  async monthOverview(monthQuery?: string, yearQuery?: string) {
    const now = new Date();
    const year = yearQuery ? Number(yearQuery) : now.getFullYear();
    const month = monthQuery ? Number(monthQuery) : now.getMonth() + 1;
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
      throw new BadRequestException('Invalid month / year');
    }
    const start = new Date(year, month - 1, 1);
    const end = new Date(year, month, 1);
    const employees = await this.workingEmployees();
    const ids = employees.map((e) => new Types.ObjectId(e.userId));
    const [rows, holidays] = await Promise.all([
      ids.length ? this.data.countByDayAndStatus(ids, start, end) : Promise.resolve([] as any[]),
      this.holidayLogic.findAll({ month: String(month), year: String(year), isActive: 'true' }),
    ]);
    const byDay = new Map<number, Record<string, number>>();
    for (const r of rows as any[]) {
      const key = this.startOfDay(new Date(r._id.date)).getTime();
      const counts = byDay.get(key) || {};
      const status = r._id.status || 'other';
      counts[status] = (counts[status] || 0) + r.n;
      byDay.set(key, counts);
    }
    return {
      month,
      year,
      totalEmployees: employees.length,
      days: [...byDay.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([t, counts]) => ({ date: new Date(t), counts })),
      holidays: (holidays as any[]).map((h) => this.holidayForCalendar(h)),
    };
  }

  /**
   * One day of ALL working employees: each with their attendance record of
   * that day (same shape as the calendar records) or null.
   */
  async dayOverview(dateQuery?: string) {
    const m = String(dateQuery || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) throw new BadRequestException('date must be YYYY-MM-DD');
    const day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (Number.isNaN(day.getTime())) throw new BadRequestException('Invalid date');
    const employees = await this.employeesOn(day);
    const [users, records, holiday] = await Promise.all([
      this.userModel
        .find({ _id: { $in: employees.map((e) => new Types.ObjectId(e.userId)) } })
        .select('_id name email employeeId')
        .lean(),
      this.data.findAll({ fromDate: day, toDate: this.endOfDay(day) }),
      this.holidayLogic.isHoliday(day),
    ]);
    const recordOf = new Map<string, any>();
    for (const r of records as any[]) {
      const uid = r?.userId?._id?.toString?.() || r?.userId?.toString?.();
      if (uid && !recordOf.has(uid)) recordOf.set(uid, r);
    }
    return {
      date: day,
      holiday: holiday ? this.holidayForCalendar(holiday) : null,
      employees: (users as any[])
        .map((u) => ({
          _id: String(u._id),
          name: u.name || '',
          email: u.email || '',
          employeeId: u.employeeId ?? null,
          record: recordOf.get(String(u._id)) || null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  /**
   * A month of one employee for the calendar: attendance records, holidays
   * (with their reason, future ones too) and leaves (pending / approved).
   */
  async calendar(userId: string, monthQuery?: string, yearQuery?: string) {
    const now = new Date();
    const year = yearQuery ? Number(yearQuery) : now.getFullYear();
    const month = monthQuery ? Number(monthQuery) : now.getMonth() + 1;
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
      throw new BadRequestException('Invalid month / year');
    }
    const start = new Date(year, month - 1, 1);
    const end = this.endOfDay(new Date(year, month, 0));
    const notPublic = await this.notPublicSummary(userId, year);
    const [records, holidays, leaves] = await Promise.all([
      this.data.findAll({ userId, month: String(month), year: String(year) }),
      this.holidayLogic.findAll({ month: String(month), year: String(year), isActive: 'true' }),
      this.leaveData.findByUserInRange(userId, start, end, {
        statuses: [LeaveStatus.APPROVED, LeaveStatus.PENDING],
      }),
    ]);
    return {
      month,
      year,
      records,
      holidays: (holidays as any[]).map((h: any) => ({
        _id: h._id,
        date: h.date,
        name: h.name,
        description: h.description || '',
        type: h.type || HolidayType.NATIONAL,
        typeLabel: HOLIDAY_TYPE_LABELS[h.type || HolidayType.NATIONAL],
        ...(h.type === HolidayType.NOT_PUBLIC ? { notPublic: this.notPublicDayState(h, notPublic) } : {}),
      })),
      notPublicHolidays: notPublic,
      leaves: (leaves as any[]).map((l: any) => ({
        _id: l._id,
        leaveType: l.leaveType,
        status: l.status,
        subject: l.subject || '',
        leaveFrom: l.leaveFrom || l.leaveDate,
        leaveTo: l.leaveTo || l.leaveFrom || l.leaveDate,
        revocations: (l.revocations || []).map((r: any) => ({ _id: r._id, date: r.date, status: r.status })),
      })),
    };
  }

  async getUserDailyMetrics(userId: string, referenceDate = new Date(), days = 30) {
    if (!userId) {
      throw new BadRequestException('userId is required');
    }

    const normalizedReferenceDate = this.startOfDay(referenceDate);
    const safeDays = Math.max(0, Number(days) || 0);
    const results: any[] = [];

    for (let offset = 1; offset <= safeDays; offset += 1) {
      const targetDate = this.startOfDay(this.addDays(normalizedReferenceDate, -offset));
      const existing = await this.data.findByUserAndDate(userId, targetDate);
      const leave = await this.findLeaveForDate(userId, targetDate);
      const kraResult = await this.kraLogic.compareByUser(userId, targetDate);
      const status = leave
        ? AttendanceStatus.LEAVE
        : kraResult?.status || AttendanceStatus.PRESENT;

      results.push({
        date: targetDate,
        hasAttendance: Boolean(existing),
        leave: leave ? {
          leaveId: leave?._id?.toString?.() || null,
          leaveType: leave?.leaveType || null,
          status: leave?.status || null,
        } : null,
        metrics: kraResult?.metrics || null,
        status,
        reason: leave
          ? this.getLeaveAttendanceReason(leave)
          : kraResult?.reason || 'KRA comparison result',
        kraResult,
      });
    }

    return {
      userId,
      days: safeDays,
      referenceDate: normalizedReferenceDate,
      results,
    };
  }

  private getSalarySheetRange(query: any) {
    const now = new Date();
    let startDate = new Date(now.getFullYear(), now.getMonth(), 1);
    let endDate = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

    const hasExplicitRange = Boolean(query?.fromDate || query?.toDate);
    if (hasExplicitRange) {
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
      } else if (query.fromDate) {
        endDate = new Date(startDate);
        endDate.setHours(23, 59, 59, 999);
      }

      if (startDate > endDate) {
        const swap = startDate;
        startDate = endDate;
        endDate = swap;
      }
    }

    const monthLabel = startDate.toLocaleString('en-US', { month: 'long', year: 'numeric' });
    const monthRangeLabel = `${startDate.toLocaleDateString('en-GB')} - ${endDate.toLocaleDateString('en-GB')}`;

    return {
      startDate,
      endDate,
      label: hasExplicitRange ? monthRangeLabel : monthLabel,
    };
  }

  async salarySheetReport(query: any = {}) {
    const { startDate, endDate, label } = this.getSalarySheetRange(query);

    const [profiles, attendanceRecords] = await Promise.all([
      this.profileData.findAll(),
      this.data.findAll({
        fromDate: startDate.toISOString(),
        toDate: endDate.toISOString(),
      }),
    ]);

    const attendanceByUser = new Map<string, Record<string, number>>();
    for (const record of attendanceRecords || []) {
      const userId = record?.userId?._id?.toString?.() || record?.userId?.toString?.();
      if (!userId) continue;

      const status = String(record?.status || '').toLowerCase();
      const existing = attendanceByUser.get(userId) || {
        present: 0,
        half_day: 0,
        leave: 0,
        absent: 0,
        week_off: 0,
        holiday: 0,
        late: 0,
        logged_in: 0,
        other: 0,
      };

      if (status in existing) {
        existing[status] = (existing[status] || 0) + 1;
      } else {
        existing.other = (existing.other || 0) + 1;
      }

      attendanceByUser.set(userId, existing);
    }

    const employees = (profiles || [])
      .map((profile: any) => {
        const user = profile?.userId;
        const userId = user?._id?.toString?.() || profile?.userId?.toString?.();
        if (!userId) return null;

        const counts = attendanceByUser.get(userId) || {
          present: 0,
          half_day: 0,
          leave: 0,
          absent: 0,
          week_off: 0,
          holiday: 0,
          late: 0,
          logged_in: 0,
          other: 0,
        };

        const salary = Number(profile?.salary || 0);
        const totalPresent = (counts.present || 0) + (counts.late || 0) + (counts.logged_in || 0);
        const totalHalfDay = counts.half_day || 0;
        const totalLeave = counts.leave || 0;
        const totalAbsent = counts.absent || 0;
        const wo = (counts.week_off || 0) + (counts.holiday || 0);
        const totalWorkingDays = totalPresent + totalHalfDay + totalLeave;
        const totalPayableDays = Math.max(0, totalWorkingDays + wo - totalAbsent);
        const basicSalary = salary / 30;
        const finalSalary = Math.round(basicSalary * totalPayableDays);

        return {
          userId,
          empId: user?.employeeId || '-',
          empName: user?.name || 'Unknown',
          designation: user?.role?.name || '-',
          vintage: this.calculateVintage(user?.createdAt || profile?.createdAt),
          salary,
          totalWorkingDays,
          totalPresent,
          totalHalfDay,
          totalLeave,
          wo,
          totalAbsent,
          totalPayableDays,
          basicSalary,
          finalSalary,
          email: user?.email || null,
        };
      })
      .filter(Boolean)
      .sort((a: any, b: any) => {
        const aValue = String(a?.empId ?? a?.empName ?? '');
        const bValue = String(b?.empId ?? b?.empName ?? '');
        return aValue.localeCompare(bValue, undefined, { numeric: true, sensitivity: 'base' });
      });

    const totalPayroll = employees.reduce((sum: number, row: any) => sum + (row?.finalSalary || 0), 0);

    return {
      period: {
        startDate,
        endDate,
        label,
      },
      summary: {
        totalEmployees: employees.length,
        totalPayroll,
      },
      employees,
    };
  }

  async recordLogin(userId: string, loginTime = new Date()) {
    // Last days are (re)decided in the background: login does not wait for it.
    void this.reconcileAttendanceForUser(userId, loginTime, 4).catch((e: any) =>
      this.logger.warn(`Attendance catch-up on login failed: ${e?.message}`),
    );

    const date = this.startOfDay(loginTime);
    const existing = await this.data.findByUserAndDate(userId, date);
    if (existing) {
      if (!existing.loggedIn || !existing.loginTime) {
        return this.data.update(existing._id.toString(), {
          loginTime: existing.loggedIn && existing.loginTime ? existing.loginTime : loginTime,
          loggedIn: true,
          status: existing.status || AttendanceStatus.LOGGEDIN,
          date,
        });
      }

      return existing;
    }

    if (this.isSunday(date)) {
      return this.data.create({
        userId: new Types.ObjectId(userId),
        date,
        loggedIn: true,
        ...this.buildWeekOffPayload(date, loginTime),
      });
    }

    return this.data.create({
      userId: new Types.ObjectId(userId),
      loginTime,
      loggedIn: true,
      date,
      status: AttendanceStatus.LOGGEDIN,
      workHours: 0,
    });
  }

  async recordLogout(userId: string, logoutTime = new Date()) {
    const date = this.startOfDay(logoutTime);
    const existing = await this.data.findByUserAndDate(userId, date);
    const kraResult = await this.kraLogic.compareByUser(userId, logoutTime);

    if (!existing) {
      return this.data.create({
        userId: new Types.ObjectId(userId),
        loginTime: logoutTime,
        loggedIn: true,
        logoutTime,
        workHours: 0,
        status: kraResult.status || AttendanceStatus.PRESENT,
        date,
        reason: kraResult.reason || 'Auto-created on logout',
        kraResult,
      });
    }

    const loginTime = existing.loginTime || logoutTime;
    const workHours = this.roundWorkHours(new Date(loginTime), logoutTime);

    const lockedStatus =
      existing.status === AttendanceStatus.LEAVE ||
      existing.status === AttendanceStatus.WEEK_OFF ||
      existing.status === AttendanceStatus.HOLIDAY ||
      existing.status === AttendanceStatus.OTHER;

    const status = lockedStatus
      ? existing.status
      : kraResult.status || AttendanceStatus.PRESENT;

    return this.data.update(existing._id.toString(), {
      logoutTime,
      workHours,
      status,
      reason: lockedStatus ? existing.reason : kraResult.reason,
      kraResult: lockedStatus ? existing.kraResult || null : kraResult,
    });
  }

  create(dto: CreateAttendanceDto) {
    const loginTime = new Date(dto.loginTime);
    const logoutTime = dto.logoutTime ? new Date(dto.logoutTime) : undefined;
    const date = this.startOfDay(new Date(dto.date));

    const workHours =
      loginTime && logoutTime ? this.roundWorkHours(loginTime, logoutTime) : 0;

    return this.data.create({
      userId: new Types.ObjectId(dto.userId),
      loginTime,
      logoutTime,
      workHours,
      status: dto.status || AttendanceStatus.PRESENT,
      date,
      reason: dto.reason,
      leaveType: dto.leaveType,
    });
  }

  async update(id: string, dto: UpdateAttendanceDto) {
    const existing = await this.data.findById(id);
    if (!existing) {
      throw new NotFoundException('Attendance not found');
    }

    const payload: any = {};
    if (dto.loginTime !== undefined) payload.loginTime = new Date(dto.loginTime);
    if (dto.logoutTime !== undefined) payload.logoutTime = new Date(dto.logoutTime);
    if (dto.status !== undefined) payload.status = dto.status;
    if (dto.date !== undefined) payload.date = this.startOfDay(new Date(dto.date));
    if (dto.reason !== undefined) payload.reason = dto.reason;
    if (dto.leaveType !== undefined) payload.leaveType = dto.leaveType;

    if (payload.loginTime || payload.logoutTime) {
      const login = payload.loginTime || existing.loginTime;
      const logout = payload.logoutTime || existing.logoutTime;
      if (login && logout) {
        payload.workHours = this.roundWorkHours(new Date(login), new Date(logout));
      }
    }

    return this.data.update(id, payload);
  }

  delete(id: string) {
    return this.data.delete(id);
  }

  findAll(filters: any = {}) {
    return this.data.findAll(filters);
  }

  findById(id: string) {
    return this.data.findById(id);
  }

 getMyAttendance(
  userId: string,
  filters: any = {},
) {
  return this.data.findByUser(
    userId,
    filters,
  );
}


  async changeStatus(
  id: string,
  dto: ChangeAttendanceStatusDto,
  changedBy: string,
) {
  const existing = await this.data.findById(id);

  if (!existing) {
    throw new NotFoundException('Attendance not found');
  }

  if (!changedBy) {
    throw new BadRequestException(
      'User who changed attendance is required',
    );
  }

  const updated = await this.data.changeStatus(
    id,
    dto.status,
    dto.remark,
    changedBy,
  );

  if (!updated) {
    throw new NotFoundException('Attendance not found');
  }

  // The employee's pending recheck for this day is answered by this change
  // (otherwise it keeps showing on the calendar and in the requests list).
  try {
    await this.data.closePendingRechecks(id, changedBy, `Attendance marked ${dto.status} by admin / HR`);
  } catch (e: any) {
    this.logger.warn(`Could not close the recheck requests of attendance ${id}: ${e?.message}`);
  }

  // The change can start / end a sandwich (absent ↔ present) around this day.
  const owner = (updated as any).userId?._id?.toString?.() || (updated as any).userId?.toString?.();
  if (owner) {
    await this.applySandwich(owner, updated.date, updated.date).catch(() => undefined);
  }

  return updated;
}
}

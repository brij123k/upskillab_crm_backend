import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { LeadHistory, LeadActionType } from 'src/schema/lead_management/lead-history.schema';
import { CallLog } from 'src/schema/call-log.schema';
import { User } from 'src/schema/user.schema';
import { AttendanceStatus } from 'src/schema/attendance.schema';
import { KraData } from './kra.data';
import { KRA_LEVEL_STATUSES, KRA_METRICS, KraCriterion, KraLevel, KraMetricKey } from 'src/schema/kra.schema';

const METRIC_LABELS: Record<KraMetricKey, string> = {
  answeredCalls: 'Answered Calls',
  talkTime: 'Talk Time',
  dialCalls: 'Dial Calls',
  bookings: 'Bookings',
  demoConducts: 'Demo Conducts',
};
const METRIC_SHORT: Record<KraMetricKey, string> = {
  answeredCalls: 'AC',
  talkTime: 'TT',
  dialCalls: 'DC',
  bookings: 'BK',
  demoConducts: 'DM',
};
const STATUS_LABELS: Record<string, string> = {
  present: 'Present',
  half_day: 'Half Day',
  late: 'Late',
  other: 'Other',
  absent: 'Absent',
};
/** Old fixed fields: [metric, field suffix]. */
const LEGACY_FIELDS: [KraMetricKey, string][] = [
  ['answeredCalls', 'AnsweredCalls'],
  ['talkTime', 'TalkTime'],
  ['dialCalls', 'DialCalls'],
  ['bookings', 'Bookings'],
  ['demoConducts', 'DemoConducts'],
];
import { LeadStageHistoryService } from '../lead_management/LeadStageHistory/LeadStageHistory.service';

type KraMetrics = {
  answeredCalls: number;
  talkTime: number;
  dialCalls: number;
  bookings: number;
  demoConducts: number;
};

@Injectable()
export class KraLogic {
  constructor(
    private readonly data: KraData,
    @InjectModel(CallLog.name) private readonly callLogModel: Model<CallLog>,
    @InjectModel(LeadHistory.name) private readonly leadHistoryModel: Model<LeadHistory>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    private readonly leadStageHistoryService:LeadStageHistoryService,
  ) {}

  private startOfDay(input = new Date()) {
    const d = new Date(input);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  private endOfDay(input = new Date()) {
    const d = new Date(input);
    d.setHours(23, 59, 59, 999);
    return d;
  }

  private normalizeText(value: any) {
    return String(value || '').trim().toLowerCase();
  }

  /* ---------------- levels ---------------- */

  /** Checks and cleans levels sent by the admin screen. */
  private normalizeLevels(input: any): KraLevel[] {
    if (!Array.isArray(input) || !input.length) {
      throw new BadRequestException('Add at least one attendance level');
    }
    return input.map((raw: any, i: number) => {
      const status = String(raw?.status || '').trim();
      if (!(KRA_LEVEL_STATUSES as readonly string[]).includes(status)) {
        throw new BadRequestException(`Level ${i + 1}: choose a valid attendance status`);
      }
      const criteria = (Array.isArray(raw?.criteria) ? raw.criteria : []).map((c: any, j: number) => {
        const metric = String(c?.metric || '');
        if (!(KRA_METRICS as readonly string[]).includes(metric)) {
          throw new BadRequestException(`Level ${i + 1}, criterion ${j + 1}: choose a metric`);
        }
        const min = Number(c?.min);
        if (!Number.isFinite(min) || min < 0) {
          throw new BadRequestException(`Level ${i + 1}, ${METRIC_LABELS[metric as KraMetricKey]}: enter a value of 0 or more`);
        }
        return { metric: metric as KraMetricKey, min };
      });
      const seen = new Set<string>();
      for (const c of criteria) {
        if (seen.has(c.metric)) {
          throw new BadRequestException(`Level ${i + 1}: ${METRIC_LABELS[c.metric]} is added twice`);
        }
        seen.add(c.metric);
      }
      return {
        name: String(raw?.name || '').trim() || STATUS_LABELS[status] || status,
        status,
        match: raw?.match === 'any' ? 'any' : 'all',
        criteria,
      } as KraLevel;
    });
  }

  private normalizeFallback(value: any) {
    const v = String(value || 'absent');
    return (KRA_LEVEL_STATUSES as readonly string[]).includes(v) ? v : 'absent';
  }

  /** Levels of a KRA; old KRAs (full / half day fields) become two levels. */
  levelsOf(kra: any): KraLevel[] {
    if (Array.isArray(kra?.levels) && kra.levels.length) return kra.levels;
    const legacy = (prefix: 'fullDay' | 'halfDay'): KraCriterion[] =>
      LEGACY_FIELDS.map(([metric, suffix]) => ({ metric, min: Number(kra?.[`${prefix}${suffix}`] || 0) })).filter(
        (c) => c.min > 0,
      );
    return [
      { name: 'Full Day', status: 'present', match: 'all', criteria: legacy('fullDay') },
      { name: 'Half Day', status: 'half_day', match: 'all', criteria: legacy('halfDay') },
    ];
  }

  private checkLevel(level: KraLevel, metrics: KraMetrics) {
    const results = (level.criteria || []).map((c) => {
      const actual = Number(metrics[c.metric] || 0);
      return { metric: c.metric, label: METRIC_LABELS[c.metric], short: METRIC_SHORT[c.metric], min: c.min, actual, met: actual >= c.min };
    });
    const met = !results.length || (level.match === 'any' ? results.some((r) => r.met) : results.every((r) => r.met));
    return { met, results };
  }

  async createOrUpdate(dto: any) {
    if (!dto?.roleId) {
      throw new BadRequestException('roleId is required');
    }
    if (dto.levels !== undefined) {
      return this.data.upsertByRoleId(dto.roleId, {
        levels: this.normalizeLevels(dto.levels),
        fallbackStatus: this.normalizeFallback(dto.fallbackStatus),
      });
    }

    return this.data.upsertByRoleId(dto.roleId, {
      fullDayAnsweredCalls: Number(dto.fullDayAnsweredCalls || 0),
      fullDayTalkTime: Number(dto.fullDayTalkTime || 0),
      fullDayDialCalls: Number(dto.fullDayDialCalls || 0),
      fullDayBookings: Number(dto.fullDayBookings || 0),
      fullDayDemoConducts: Number(dto.fullDayDemoConducts || 0),
      halfDayAnsweredCalls: Number(dto.halfDayAnsweredCalls || 0),
      halfDayTalkTime: Number(dto.halfDayTalkTime || 0),
      halfDayDialCalls: Number(dto.halfDayDialCalls || 0),
      halfDayBookings: Number(dto.halfDayBookings || 0),
      halfDayDemoConducts: Number(dto.halfDayDemoConducts || 0),
    });
  }

  findAll() {
    return this.data.findAll();
  }

  findById(id: string) {
    return this.data.findById(id);
  }

  findByRoleId(roleId: string) {
    return this.data.findByRoleId(roleId);
  }

  update(id: string, dto: any) {
    const payload: any = {};

    const fields = [
      'fullDayAnsweredCalls',
      'fullDayTalkTime',
      'fullDayDialCalls',
      'fullDayBookings',
      'fullDayDemoConducts',
      'halfDayAnsweredCalls',
      'halfDayTalkTime',
      'halfDayDialCalls',
      'halfDayBookings',
      'halfDayDemoConducts',
      'roleId',
    ];

    for (const field of fields) {
      if (dto[field] !== undefined) {
        payload[field] = field === 'roleId' ? dto[field] : Number(dto[field]);
      }
    }
    if (dto.levels !== undefined) payload.levels = this.normalizeLevels(dto.levels);
    if (dto.fallbackStatus !== undefined) payload.fallbackStatus = this.normalizeFallback(dto.fallbackStatus);

    return this.data.update(id, payload);
  }

  delete(id: string) {
    return this.data.delete(id);
  }

  private async getMetrics(
  userId: string,
  startDate: Date,
  endDate: Date,
): Promise<KraMetrics> {
  const [
    dialLeadIds,
    answeredResult,
    talkTimeResult,
    stageResult,
  ] = await Promise.all([
    this.callLogModel.distinct('leadId', {
      userId,
      createdAt: {
        $gte: startDate,
        $lte: endDate,
      },
    }),

    this.callLogModel.countDocuments({
      userId,
      createdAt: {
        $gte: startDate,
        $lte: endDate,
      },
      duration: { $gt: 0 },
    }),

    this.callLogModel.aggregate([
      {
        $match: {
          userId,
          createdAt: {
            $gte: startDate,
            $lte: endDate,
          },
        },
      },
      {
        $group: {
          _id: null,
          talkTime: {
            $sum: {
              $ifNull: ['$duration', 0],
            },
          },
        },
      },
    ]),

    this.leadStageHistoryService.getUserAllStageCountsByDate(
      userId,
      startDate,
    ),
  ]);

  const pcatScheduled =
    stageResult.stages.find(
      (x) =>
        x.stageName
          .toLowerCase()
          .trim() ===
        'pcat schedule',
    )?.count || 0;

  const pcatDone =
    stageResult.stages.find(
      (x) =>
        x.stageName
          .toLowerCase()
          .trim() ===
        'pcat done',
    )?.count || 0;

  return {
    dialCalls: dialLeadIds.length,
    answeredCalls: answeredResult || 0,
    talkTime: talkTimeResult[0]?.talkTime || 0,

    // Existing KRA fields
    bookings: pcatScheduled,
    demoConducts: pcatDone,
  };
}

  async compareByRoleAndUser(roleId: string, userId: string, date = new Date()) {
    if (!userId) {
      throw new BadRequestException('userId is required');
    }

    const user = await this.userModel.findById(userId).populate('role');

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const startDate = this.startOfDay(date);
    const endDate = this.endOfDay(date);
    const metrics = await this.getMetrics(userId, startDate, endDate);
    console.log('Metrics:', metrics);
    const kra: any = roleId ? await this.data.findByRoleId(roleId) : null;

    if (!roleId || !kra) {
      return {
        roleId: roleId || null,
        userId,
        status: AttendanceStatus.PRESENT,
        appliedCriteria: 'none',
        metrics,
        thresholds: null,
        reason: 'KRA not configured for this role',
        startDate,
        endDate,
      };
    }

    // Levels are checked top to bottom; the first one met gives the status.
    const levels = this.levelsOf(kra);
    const checked = levels.map((level) => ({ level, ...this.checkLevel(level, metrics) }));
    const hit = checked.find((c) => c.met);
    const shown = hit || checked[checked.length - 1];
    const thresholds = shown
      ? Object.fromEntries(shown.level.criteria.map((c) => [c.metric, c.min]))
      : null;

    let reason: string;
    if (hit) {
      reason = hit.results.length
        ? `${hit.level.name} criteria met: ${hit.results.map((r) => `${r.short} ${r.actual}/${r.min}`).join(', ')}`
        : `${hit.level.name} (no criteria)`;
    } else {
      const missed = (shown?.results || []).filter((r) => !r.met);
      reason = `No level met${shown ? ` – ${shown.level.name} needs ${missed.map((r) => `${r.short} ${r.actual}/${r.min}`).join(', ')}` : ''}`;
    }

    return {
      roleId,
      userId,
      status: (hit ? hit.level.status : this.normalizeFallback(kra.fallbackStatus)) as AttendanceStatus,
      appliedCriteria: hit ? hit.level.name : 'none',
      metrics,
      thresholds,
      levels: checked.map((c) => ({
        name: c.level.name,
        status: c.level.status,
        match: c.level.match,
        met: c.met,
        criteria: c.results,
      })),
      reason,
      startDate,
      endDate,
    };
  }

  async compareByUser(userId: string, date = new Date()) {
    const user = await this.userModel.findById(userId).select('role');
    if (!user?.role) {
      return this.compareByRoleAndUser('', userId, date);
    }
    return this.compareByRoleAndUser(user.role.toString(), userId, date);
  }
}

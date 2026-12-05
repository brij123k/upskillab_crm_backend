import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

/** Metrics a KRA criterion can check (per day). */
export const KRA_METRICS = ['answeredCalls', 'talkTime', 'dialCalls', 'bookings', 'demoConducts'] as const;
export type KraMetricKey = (typeof KRA_METRICS)[number];

/** Attendance statuses a KRA level can give. */
export const KRA_LEVEL_STATUSES = ['present', 'half_day', 'late', 'other', 'absent'] as const;

export interface KraCriterion {
  metric: KraMetricKey;
  /** minimum value for the day (talk time in seconds) */
  min: number;
}

/**
 * One attendance level of a role's KRA, e.g. "Present: AC >= 20 and TT >= 5400".
 * Levels are checked in order; the first one met gives the day's status.
 */
export interface KraLevel {
  name: string;
  status: string;
  /** all = every criterion must be met; any = one is enough */
  match: 'all' | 'any';
  criteria: KraCriterion[];
}

@Schema({ timestamps: true })
export class Kra extends Document {
  @Prop({ type: Types.ObjectId, ref: 'Role', required: true, unique: true, index: true })
  roleId: Types.ObjectId;

  @Prop({ type: Number, required: true, default: 0, min: 0 })
  fullDayAnsweredCalls: number;

  @Prop({ type: Number, required: true, default: 0, min: 0 })
  fullDayTalkTime: number;

  @Prop({ type: Number, required: true, default: 0, min: 0 })
  fullDayDialCalls: number;

  @Prop({ type: Number, required: true, default: 0, min: 0 })
  fullDayBookings: number;

  @Prop({ type: Number, required: true, default: 0, min: 0 })
  fullDayDemoConducts: number;

  @Prop({ type: Number, required: true, default: 0, min: 0 })
  halfDayAnsweredCalls: number;

  @Prop({ type: Number, required: true, default: 0, min: 0 })
  halfDayTalkTime: number;

  @Prop({ type: Number, required: true, default: 0, min: 0 })
  halfDayDialCalls: number;

  @Prop({ type: Number, required: true, default: 0, min: 0 })
  halfDayBookings: number;

  @Prop({ type: Number, required: true, default: 0, min: 0 })
  halfDayDemoConducts: number;

  /**
   * Admin-defined attendance levels (checked top to bottom). When empty, the
   * legacy full-day / half-day fields above are used.
   */
  @Prop({
    type: [
      {
        _id: false,
        name: { type: String, trim: true },
        status: { type: String, enum: KRA_LEVEL_STATUSES },
        match: { type: String, enum: ['all', 'any'], default: 'all' },
        criteria: [{ _id: false, metric: { type: String, enum: KRA_METRICS }, min: { type: Number, min: 0 } }],
      },
    ],
    default: undefined,
  })
  levels?: KraLevel[];

  /** Status when no level is met (default absent). */
  @Prop({ type: String, enum: KRA_LEVEL_STATUSES, default: 'absent' })
  fallbackStatus?: string;

  createdAt: Date;
  updatedAt: Date;
}

export const KraSchema = SchemaFactory.createForClass(Kra);

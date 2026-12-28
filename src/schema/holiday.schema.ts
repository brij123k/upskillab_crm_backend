import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

/**
 * national / regional / government: everyone is off.
 * not_public: an optional day off. Not logging in uses one of the yearly
 * allowance (NOT_PUBLIC_HOLIDAY_LIMIT); after that a missed day is absent.
 * Logging in means the day is worked and not counted.
 */
export enum HolidayType {
  NATIONAL = 'national',
  REGIONAL = 'regional',
  GOVERNMENT = 'government',
  NOT_PUBLIC = 'not_public',
}

export const HOLIDAY_TYPE_LABELS: Record<string, string> = {
  national: 'National Holiday',
  regional: 'Regional Holiday',
  government: 'Government Holiday',
  not_public: 'Not a public Holiday',
};

/** Not-a-public holidays an employee may take in a calendar year. */
export const NOT_PUBLIC_HOLIDAY_LIMIT = 5;

@Schema({ timestamps: true })
export class Holiday extends Document {
  @Prop({ required: true, trim: true })
  name: string;

  @Prop({ required: true, index: true })
  date: Date;

  @Prop({ trim: true })
  description?: string;

  /** Older holidays have no type: they are read as national. */
  @Prop({ type: String, enum: Object.values(HolidayType), default: HolidayType.NATIONAL, index: true })
  type: HolidayType;

  @Prop({ default: true, index: true })
  isActive: boolean;

  createdAt: Date;
  updatedAt: Date;
}

export const HolidaySchema = SchemaFactory.createForClass(Holiday);

// One holiday per date
HolidaySchema.index({ date: 1 }, { unique: true });
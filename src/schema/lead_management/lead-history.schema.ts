import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export enum LeadActionType {
  CREATED= 'created',
  UPDATED='updated',
  ASSIGNED = 'assigned',
  PULLED_BACK = 'pulled_back',
  REASSIGNED = 'reassigned',
  STATUS_CHANGED = 'status_changed',
  STAGE_CHANGED = 'stage_changed',
  POOL_CHANGED = 'pool_changed',
  POOL_ADDED = 'pool_added',
  STAGE_CHANGED_CallS = 'stage_changed_by_calls',
  CALL_LOG = 'call_log',
  MEET_LOG = 'meet_log',
  MEET_LOG_FEEDBACK = 'meet_log_feedback',
  LEAD_SCHEDULE = 'lead_schedule',
  INTERACTION_LOG='intraction Log',
  PAYMENTLOG='payment Log',
  /** Order created / converted from registration to admission / payments updated. */
  ORDER_LOG = 'order_log',
}

@Schema({ timestamps: true })
export class LeadHistory extends Document {
  @Prop({ required: true })
  leadId: string;

  @Prop({ enum: LeadActionType, required: true })
  actionType: LeadActionType;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  fromUser?: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  toUser?: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  actionBy: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'MeetingLog', required: false })
  meet_log: Types.ObjectId;

  @Prop({ type: Object })
  changes?: Record<string, any>;

  @Prop()
  reason?:string

  createdAt: Date;
}

export const LeadHistorySchema =
  SchemaFactory.createForClass(LeadHistory);

// Lead history timeline + stage-history backfill read by lead and time.
LeadHistorySchema.index({ leadId: 1, createdAt: 1 });


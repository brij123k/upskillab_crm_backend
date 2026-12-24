import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';

export enum EnrolledEmailStatus {
  SENDING = 'SENDING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
}

/**
 * One bulk email to selected enrolled students. The mails are sent in the
 * background, one per student; this record keeps the progress and failures.
 */
@Schema({ timestamps: true, collection: 'enrolled_email_campaigns' })
export class EnrolledEmailCampaign {
  @Prop({ required: true, trim: true })
  subject: string;

  /** Sender mailbox (from the backend's configured senders). */
  @Prop({ required: true })
  fromEmail: string;

  @Prop()
  fromName?: string;

  @Prop({ type: Types.ObjectId, ref: 'User', index: true })
  createdBy?: Types.ObjectId;

  /** Students selected. */
  @Prop({ default: 0 })
  total: number;

  /** Students with an email address (the ones we try to send to). */
  @Prop({ default: 0 })
  recipients: number;

  @Prop({ default: 0 })
  sent: number;

  @Prop({ default: 0 })
  failed: number;

  /** Selected students without a valid email address. */
  @Prop({ default: 0 })
  skipped: number;

  @Prop({ enum: EnrolledEmailStatus, default: EnrolledEmailStatus.SENDING, index: true })
  status: EnrolledEmailStatus;

  @Prop({ type: [String], default: [] })
  attachmentNames: string[];

  @Prop({ default: 0 })
  inlineImages: number;

  /** First failures (capped), so the sender can see who did not get it. */
  @Prop({
    type: [{ _id: false, name: String, email: String, error: String }],
    default: [],
  })
  failures: { name?: string; email?: string; error?: string }[];

  @Prop()
  error?: string;

  @Prop()
  finishedAt?: Date;

  createdAt?: Date;
}

export const EnrolledEmailCampaignSchema = SchemaFactory.createForClass(EnrolledEmailCampaign);
EnrolledEmailCampaignSchema.index({ createdAt: -1 });

import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';

export enum EnrolledEmailStatus {
  /** Jobs are in the queue (waiting or being sent). */
  SENDING = 'SENDING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  /** Stopped by the user: mails not sent yet were dropped. */
  CANCELLED = 'CANCELLED',
}

/**
 * One bulk email to selected enrolled students. Every recipient is a job in
 * `enrolled_email_jobs` (a MongoDB queue, so a restart or crash does not lose
 * mails); this record keeps the mail, the counts and the first failures.
 */
@Schema({ timestamps: true, collection: 'enrolled_email_campaigns' })
export class EnrolledEmailCampaign {
  @Prop({ required: true, trim: true })
  subject: string;

  /** The mail as written, with inline images as cid: references. */
  @Prop()
  html?: string;

  /** Id of the sender mailbox (resolved again when the queue sends). */
  @Prop()
  senderId?: string;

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

  /** Students with an email address (one job each). */
  @Prop({ default: 0 })
  recipients: number;

  @Prop({ default: 0 })
  sent: number;

  @Prop({ default: 0 })
  failed: number;

  /** Selected students without a valid email address. */
  @Prop({ default: 0 })
  skipped: number;

  /** Jobs dropped because the user stopped the send. */
  @Prop({ default: 0 })
  cancelled: number;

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
  startedAt?: Date;

  @Prop()
  finishedAt?: Date;

  createdAt?: Date;
}

export const EnrolledEmailCampaignSchema = SchemaFactory.createForClass(EnrolledEmailCampaign);
EnrolledEmailCampaignSchema.index({ createdAt: -1 });

/* ------------------------------------------------------------------ */
/* Queue: one job per recipient                                        */
/* ------------------------------------------------------------------ */

export enum EnrolledEmailJobStatus {
  PENDING = 'PENDING',
  PROCESSING = 'PROCESSING',
  SENT = 'SENT',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
}

@Schema({ timestamps: true, collection: 'enrolled_email_jobs' })
export class EnrolledEmailJob {
  @Prop({ type: Types.ObjectId, ref: 'EnrolledEmailCampaign', required: true, index: true })
  campaignId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'EnrolledLead' })
  enrolledLeadId?: Types.ObjectId;

  @Prop()
  name?: string;

  @Prop({ required: true })
  email: string;

  @Prop({ enum: EnrolledEmailJobStatus, default: EnrolledEmailJobStatus.PENDING })
  status: EnrolledEmailJobStatus;

  @Prop({ default: 0 })
  attempts: number;

  /** Not before this time (retry back-off). */
  @Prop({ default: () => new Date() })
  runAt: Date;

  /** When a worker took the job; a stale lock means the server stopped mid-send. */
  @Prop()
  lockedAt?: Date;

  @Prop()
  lockedBy?: string;

  @Prop()
  error?: string;

  @Prop()
  sentAt?: Date;
}

export const EnrolledEmailJobSchema = SchemaFactory.createForClass(EnrolledEmailJob);
EnrolledEmailJobSchema.index({ status: 1, runAt: 1, _id: 1 });
EnrolledEmailJobSchema.index({ campaignId: 1, status: 1 });

/* ------------------------------------------------------------------ */
/* Files of a queued mail (attachments + inline images)                */
/* ------------------------------------------------------------------ */

/** Kept until the campaign has finished, so queued mails survive a restart. */
@Schema({ timestamps: true, collection: 'enrolled_email_files' })
export class EnrolledEmailFile {
  @Prop({ type: Types.ObjectId, ref: 'EnrolledEmailCampaign', required: true, index: true })
  campaignId: Types.ObjectId;

  @Prop({ required: true })
  filename: string;

  @Prop()
  contentType?: string;

  /** Set for images shown inside the mail. */
  @Prop()
  cid?: string;

  @Prop({ type: Buffer, required: true })
  content: Buffer;

  @Prop({ default: 0 })
  size: number;

  /** Order of the files in the mail. */
  @Prop({ default: 0 })
  order: number;
}

export const EnrolledEmailFileSchema = SchemaFactory.createForClass(EnrolledEmailFile);

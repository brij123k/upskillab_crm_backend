import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export enum PendingOrderStage {
  REGISTRATION = 'Registration',
  ADMISSION = 'Admission',
}

/**
 * A lead was moved to "Registration Done" / "Admission Done" but its order has
 * not been punched yet (MOM 2026-12-19). While open, the user who moved the
 * lead gets a mandatory pop-up on every login until the order is created; the
 * task closes itself when the matching order exists.
 */
@Schema({ timestamps: true, collection: 'pending_order_tasks' })
export class PendingOrderTask extends Document {
  /** Lead._id */
  @Prop({ type: Types.ObjectId, ref: 'Lead', required: true, index: true })
  lead: Types.ObjectId;

  /** Lead.leadId (number shown in the CRM). */
  @Prop({ required: true, index: true })
  leadId: number;

  @Prop()
  leadName: string;

  @Prop()
  leadPhone: string;

  @Prop()
  leadEmail: string;

  @Prop({ enum: PendingOrderStage, required: true })
  stage: PendingOrderStage;

  /** Who moved the lead (the order must be punched by / for them). */
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  userId: Types.ObjectId;

  @Prop()
  userName: string;

  /** How the stage was changed: manual | bulk | payment_link | call. */
  @Prop()
  via: string;

  @Prop({ default: 'open', index: true })
  status: 'open' | 'done' | 'cancelled';

  @Prop({ type: Types.ObjectId, ref: 'Order' })
  orderId?: Types.ObjectId;

  @Prop()
  resolvedAt?: Date;

  @Prop()
  resolvedNote?: string;

  createdAt: Date;
  updatedAt: Date;
}

export const PendingOrderTaskSchema = SchemaFactory.createForClass(PendingOrderTask);
PendingOrderTaskSchema.index({ status: 1, userId: 1, createdAt: -1 });
PendingOrderTaskSchema.index({ leadId: 1, stage: 1, status: 1 });

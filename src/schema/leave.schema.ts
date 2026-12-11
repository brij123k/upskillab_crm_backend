import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export enum LeaveStatus {
  PENDING = 'pending',
  APPROVED = 'approved',
  REJECTED = 'rejected',
  CANCELLED = 'cancelled',
}

export enum LeaveType {
  CL = 'CL',
  EL = 'EL',
  /** Comp off (earned by working on a week off / holiday) */
  CO = 'CO',
}

export enum LeaveRevokeStatus {
  PENDING = 'pending',
  APPROVED = 'approved',
  REJECTED = 'rejected',
}

/**
 * "Revoke leave": the employee came to work on a day of an approved leave
 * after the cancel time had passed. Approved → that day is no longer leave
 * (balance returned) and attendance follows the work done (KRA).
 */
export interface LeaveRevocation {
  _id?: Types.ObjectId;
  date: Date;
  reason: string;
  status: LeaveRevokeStatus;
  requestedAt: Date;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  reviewRemark?: string;
}

@Schema({ timestamps: true })
export class LeaveRequest extends Document {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  userId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  createdBy: Types.ObjectId;

  // Approvers at the time of applying: the Admin-role users. Seniors in the
  // reporting chain see the leave too (worked out live from profiles).
  @Prop({ type: Types.ObjectId, ref: 'User', index: true })
  reportToUserId: Types.ObjectId;

  @Prop({ type: [{ type: Types.ObjectId, ref: 'User' }], default: [] })
  reportToUserIds: Types.ObjectId[];

  @Prop({ required: true })
  subject: string;

  @Prop({ enum: LeaveType, default: LeaveType.CL, index: true })
  leaveType: LeaveType;

  @Prop({ required: true })
  leaveFrom: Date;

  @Prop()
  leaveTo?: Date;

  @Prop()
  leaveDate?: Date;

  @Prop({ required: true })
  reason: string;

  @Prop({ enum: LeaveStatus, default: LeaveStatus.PENDING, index: true })
  status: LeaveStatus;

  @Prop()
  approvalReason?: string;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  approvedBy?: Types.ObjectId;

  @Prop()
  approvedAt?: Date;


  @Prop({
  type: Types.ObjectId,
  ref: 'User',
})
cancelledBy?: Types.ObjectId;

@Prop()
cancelledAt?: Date;

@Prop()
cancelReason?: string;

  @Prop({
    type: [
      {
        date: { type: Date, required: true },
        reason: { type: String, required: true },
        status: { type: String, enum: Object.values(LeaveRevokeStatus), default: LeaveRevokeStatus.PENDING },
        requestedAt: { type: Date, default: Date.now },
        reviewedBy: { type: Types.ObjectId, ref: 'User' },
        reviewedAt: Date,
        reviewRemark: String,
      },
    ],
    default: [],
  })
  revocations: LeaveRevocation[];


  createdAt: Date;
  updatedAt: Date;
}

export const LeaveRequestSchema = SchemaFactory.createForClass(LeaveRequest);

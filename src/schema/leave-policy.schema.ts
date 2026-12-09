import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

@Schema({ timestamps: true })
export class LeavePolicy extends Document {
  @Prop({
    type: Types.ObjectId,
    ref: 'Role',
    required: true,
    index: true,
  })
  roleId: Types.ObjectId;

  /**
   * Policy Year
   * Example: 2026, 2027
   */
  @Prop({
    required: true,
    index: true,
  })
  year: number;

  /**
   * Monthly Casual Leave
   */
  @Prop({
    required: true,
    default: 0,
    min: 0,
  })
  monthlyCL: number;

  /**
   * Monthly Earned Leave
   */
  @Prop({
    required: true,
    default: 0,
    min: 0,
  })
  monthlyEL: number;

  /**
   * Allow EL Carry Forward
   */
  @Prop({
    default: true,
  })
  allowEarnedLeaveCarryForward: boolean;

  /**
   * Allow EL Encashment
   */
  @Prop({
    default: true,
  })
  allowEarnedLeaveEncashment: boolean;

  /**
   * Maximum EL Carry Forward
   * 0 = Unlimited
   */
  @Prop({
    default: 0,
    min: 0,
  })
  maxCarryForwardEL: number;

  /**
   * Leave cancel time (HH:mm, 24h). An approved leave can be cancelled until
   * this time on the first leave day; after that the employee has to ask to
   * revoke the day. Empty = until the leave day starts (00:00).
   */
  @Prop({ trim: true })
  leaveCancelCutoff?: string;

  /**
   * Active Policy
   */
  @Prop({
    default: true,
  })
  isActive: boolean;

  createdAt: Date;
  updatedAt: Date;
}

export const LeavePolicySchema =
  SchemaFactory.createForClass(LeavePolicy);

/**
 * One policy per Role per Year
 */
LeavePolicySchema.index(
  {
    roleId: 1,
    year: 1,
  },
  {
    unique: true,
  },
);
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type SubscriptionDocument = Subscription & Document;

@Schema({ timestamps: true })
export class Subscription {
  @Prop({ type: Types.ObjectId, ref: 'Order' })
  orderId: Types.ObjectId;

  /** _id of the Order.subscriptions[] entry this gateway subscription pays. */
  @Prop({ type: Types.ObjectId })
  orderSubscriptionEntryId: Types.ObjectId;

  @Prop()
  subscriptionId: string;

  @Prop()
  planId: string;

  @Prop()
  studentName: string;

  @Prop()
  mobile: string;

  @Prop()
  email: string;

  @Prop()
  counselorName: string;

  @Prop()
  totalAmount: number;

  @Prop()
  installmentAmount: number;

  @Prop()
  numberOfInstallments: number;

  @Prop()
  firstInstallmentDate: Date;

  @Prop()
  lastInstallmentDate: Date;

  // 🔥 TRACK PAYMENTS
  @Prop({
    type: [
      {
        installmentNo: Number,
        dueDate: Date,
        amount: Number,
        isPaid: { type: Boolean, default: false },
        paidAt: Date,
        reminderSent: { type: Boolean, default: false },
        paymentRecordId: { type: Types.ObjectId, ref: 'SubscriptionPayment' },
        failedAt: Date,
        failureReason: String,
        paymentStatus: String,
        lastEventType: String,
        /** Set when the creator of the order was told this installment is overdue. */
        overdueNotifiedAt: Date,
        /** One-time Razorpay Payment Link for an overdue installment. */
        paymentLinkId: String,
        paymentLinkUrl: String,
        paymentLinkStatus: String,
        paymentLinkCreatedAt: Date,
        paymentLinkExpiresAt: Date,
        /** autopay | payment_link */
        paidVia: String,
      },
    ],
    default: [],
  })
  installments: any[];

  @Prop()
  paymentMethod: string;

  @Prop({ type: Object })
  paymentDetails: any;

  @Prop()
  cashfreeSubscriptionId: string;

  @Prop({ default: 'PENDING' })
  authStatus: string;

  @Prop({ type: Array, default: [] })
  webhookLogs: any[];

  @Prop({
    type: [{ type: Types.ObjectId, ref: 'SubscriptionPayment' }],
    default: [],
  })
  paymentRecords: Types.ObjectId[];

  @Prop({ default: 'PENDING_AUTH' })
  status: string;

  /** Cashfree (legacy, default) | Razorpay */
  @Prop({ default: 'Cashfree' })
  gateway: string;

  /** Razorpay plan_xxx created for this subscription. */
  @Prop()
  razorpayPlanId: string;

  /** Link the student opens to set up the autopay mandate (Razorpay short_url). */
  @Prop()
  authLink: string;

  /** Employee who created the order (gets the overdue installment notifications). */
  @Prop({ type: Types.ObjectId, ref: 'User' })
  counsellorId: Types.ObjectId;

  /** Razorpay counters, refreshed from every webhook. */
  @Prop()
  paidCount: number;

  @Prop()
  remainingCount: number;

  @Prop()
  nextChargeAt: Date;

  /** Set when the plan was changed before authorisation and a new Razorpay subscription replaced this one. */
  @Prop()
  replacedAt: Date;
}

export const SubscriptionSchema = SchemaFactory.createForClass(Subscription);
SubscriptionSchema.index({ orderId: 1, orderSubscriptionEntryId: 1 });
SubscriptionSchema.index({ subscriptionId: 1 });

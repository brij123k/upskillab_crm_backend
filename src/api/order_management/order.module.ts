import { RazorpayModule } from './razorpay/razorpay.module';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Order, OrderSchema } from 'src/schema/order_Management/order.schema';
import { OrderController } from './order.controller';
import { OrderService } from './order.service';
import { Pool, PoolSchema } from 'src/schema/Pool.schema';
import { EmiCronService } from './emi-cron.service';
import {
  LoanEmi,
  LoanEmiSchema,
} from 'src/schema/order_Management/loan-emi.schema';
import {
  Subscription,
  SubscriptionSchema,
} from 'src/schema/order_Management/subscription.schema';
import { UserModule } from '../user/user.module';
import {
  SubscriptionsPlan,
  SubscriptionsPlanSchema,
} from 'src/schema/order_Management/subscriptions-plan.schema';
import { UserActivityModule } from '../user-activity/user-activity.module';
import { Lead, LeadSchema } from 'src/schema/lead_management/lead.schema';
import { User, UserSchema } from 'src/schema/user.schema';
import { CallLog, CallLogSchema } from 'src/schema/call-log.schema';
import { Role, RoleSchema } from 'src/schema/role.schema';
import {
  LeadStage,
  LeadStageSchema,
} from 'src/schema/lead_management/lead-stage.schema';
import {
  LeadStageHistory,
  LeadStageHistorySchema,
} from 'src/schema/lead_management/LeadStageHistory.schema';
import {
  CreditNotificationLog,
  CreditNotificationLogSchema,
  CreditNotificationRun,
  CreditNotificationRunSchema,
} from 'src/schema/order_Management/credit-notification.schema';
import { NotificationModule } from 'src/notifications/notification.module';
import { OrderFinancialModule } from './financial/order-financial.module';
import { PendingCreditService } from './credits/pending-credit.service';
import { PendingCreditNotificationService } from './credits/pending-credit-notification.service';
import { OrderInvoiceService } from './invoice/order-invoice.service';
import { LeadHistoryModule } from '../lead_management/lead-history/lead-history.module';
import { Target, TargetSchema } from 'src/schema/target.schema';
import { Profile, ProfileSchema } from 'src/schema/profile.schema';
import { OrderTargetReportService } from './reports/order-target-report.service';
import { OrderLmsService } from './lms/order-lms.service';
import {
  UpskillabBatch,
  UpskillabBatchSchema,
} from 'src/schema/enrolled_leads/upskillab-catalog.schema';
import { OrderApprovalService } from './approval/order-approval.service';
import { PendingOrderTaskModule } from './pending-tasks/pending-order-task.module';
@Module({
  imports: [
    UserModule,
    MongooseModule.forFeature([
      { name: Order.name, schema: OrderSchema },
      { name: Pool.name, schema: PoolSchema },
      { name: LoanEmi.name, schema: LoanEmiSchema },
      { name: Subscription.name, schema: SubscriptionSchema },
      { name: SubscriptionsPlan.name, schema: SubscriptionsPlanSchema },
      { name: Lead.name, schema: LeadSchema },
      { name: User.name, schema: UserSchema },
      { name: CallLog.name, schema: CallLogSchema },
      { name: Role.name, schema: RoleSchema },
      { name: LeadStage.name, schema: LeadStageSchema },
      { name: LeadStageHistory.name, schema: LeadStageHistorySchema },
      { name: CreditNotificationLog.name, schema: CreditNotificationLogSchema },
      { name: CreditNotificationRun.name, schema: CreditNotificationRunSchema },
      { name: Target.name, schema: TargetSchema },
      { name: Profile.name, schema: ProfileSchema },
      { name: UpskillabBatch.name, schema: UpskillabBatchSchema },
    ]),
    LeadHistoryModule,
    UserActivityModule,
    NotificationModule,
    OrderFinancialModule,
    RazorpayModule,
    PendingOrderTaskModule,
  ],
  controllers: [OrderController],
  providers: [
    OrderService,
    EmiCronService,
    PendingCreditService,
    PendingCreditNotificationService,
    OrderInvoiceService,
    OrderTargetReportService,
    OrderLmsService,
    OrderApprovalService,
  ],
  exports: [OrderService, EmiCronService, OrderFinancialModule],
})
export class OrderModule {}

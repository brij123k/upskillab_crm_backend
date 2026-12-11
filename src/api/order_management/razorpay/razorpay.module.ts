import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Order, OrderSchema } from 'src/schema/order_Management/order.schema';
import {
  Subscription,
  SubscriptionSchema,
} from 'src/schema/order_Management/subscription.schema';
import {
  SubscriptionPayment,
  SubscriptionPaymentSchema,
} from 'src/schema/order_Management/subscription-payment.schema';
import { NotificationModule } from 'src/notifications/notification.module';
import { OrderFinancialModule } from '../financial/order-financial.module';
import { RazorpayController } from './razorpay.controller';
import { RazorpaySubscriptionService } from './razorpay-subscription.service';
import { SubscriptionReportService } from './subscription-report.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Order.name, schema: OrderSchema },
      { name: Subscription.name, schema: SubscriptionSchema },
      { name: SubscriptionPayment.name, schema: SubscriptionPaymentSchema },
    ]),
    OrderFinancialModule,
    NotificationModule,
  ],
  controllers: [RazorpayController],
  providers: [RazorpaySubscriptionService, SubscriptionReportService],
  exports: [RazorpaySubscriptionService],
})
export class RazorpayModule {}

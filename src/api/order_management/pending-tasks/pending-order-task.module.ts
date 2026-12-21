import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Lead, LeadSchema } from 'src/schema/lead_management/lead.schema';
import { Order, OrderSchema } from 'src/schema/order_Management/order.schema';
import { PendingOrderTask, PendingOrderTaskSchema } from 'src/schema/order_Management/pending-order-task.schema';
import { User, UserSchema } from 'src/schema/user.schema';
import { UserModule } from 'src/api/user/user.module';
import { PendingOrderTaskService } from './pending-order-task.service';

/** Stand-alone so both LeadModule (stage changes) and OrderModule (order created) can use it. */
@Module({
  imports: [
    UserModule,
    MongooseModule.forFeature([
      { name: PendingOrderTask.name, schema: PendingOrderTaskSchema },
      { name: Order.name, schema: OrderSchema },
      { name: Lead.name, schema: LeadSchema },
      { name: User.name, schema: UserSchema },
    ]),
  ],
  providers: [PendingOrderTaskService],
  exports: [PendingOrderTaskService],
})
export class PendingOrderTaskModule {}

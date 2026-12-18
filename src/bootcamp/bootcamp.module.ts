import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { BootcampController } from './bootcamp.controller';
import { LeadModule } from 'src/api/lead_management/lead/lead.module';
import { PaymentModule } from 'src/api/order_management/payment/payment.module';
import { BootCampService } from './bootcamp.service';
import { WhatsappModule } from 'src/api/whatsapp/whatsapp.module';
import { CommonModule } from 'src/common/services/common.module';
import { Lead, LeadSchema } from 'src/schema/lead_management/lead.schema';
import { LeadStage,LeadStageSchema } from 'src/schema/lead_management/lead-stage.schema';
import { User, UserSchema } from 'src/schema/user.schema';
import { BootcampApiKeyGuard } from './bootcamp-api-key.guard';
@Module({
  imports: [
    MongooseModule.forFeature([
          { name: Lead.name, schema: LeadSchema },
          { name: LeadStage.name, schema: LeadStageSchema },
          { name: User.name, schema: UserSchema },
        ]),
    LeadModule,
    PaymentModule,
    WhatsappModule,
    CommonModule,
  ],
  providers: [
    BootCampService,
    BootcampApiKeyGuard,
  ],
  controllers: [
    BootcampController,
  ],
})
export class BootcampModule {}
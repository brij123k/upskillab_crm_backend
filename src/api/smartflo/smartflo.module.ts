import { LeadStage, LeadStageSchema } from 'src/schema/lead_management/lead-stage.schema';
import { LeadStageHistory, LeadStageHistorySchema } from 'src/schema/lead_management/LeadStageHistory.schema';
import { Module } from '@nestjs/common';
import { IvrSetting, IvrSettingSchema } from 'src/schema/ivr-setting.schema';
import { MongooseModule } from '@nestjs/mongoose';
import { Profile, ProfileSchema } from 'src/schema/profile.schema';
import { UserActivityModule } from '../user-activity/user-activity.module';
import { SmartfloService } from './smartflo.service';
import { IVRController } from './smartflo.controller';
import { ScheduleModule } from '@nestjs/schedule';
import { LeadSchedule, LeadScheduleSchema } from 'src/schema/lead_management/lead-schedule.schema';
import { Lead, LeadSchema } from 'src/schema/lead_management/lead.schema';
import { CallLog, CallLogSchema } from 'src/schema/call-log.schema';
import { SocketModule } from '../socket/socket.module';
import { LeadHistoryModule } from '../lead_management/lead-history/lead-history.module';
import { CallLogReview, CallLogReviewSchema } from 'src/schema/all-log-review.schema';
import { User, UserSchema } from 'src/schema/user.schema';
import {
  EnrolledLead,
  EnrolledLeadSchema,
} from 'src/schema/enrolled_leads/enrolled-lead.schema';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    MongooseModule.forFeature([
      { name: CallLog.name, schema: CallLogSchema },
      { name: Lead.name, schema: LeadSchema },
      { name: User.name, schema: UserSchema },
      { name: CallLogReview.name, schema: CallLogReviewSchema },
      { name: EnrolledLead.name, schema: EnrolledLeadSchema },
      { name: LeadStage.name, schema: LeadStageSchema },
      { name: LeadStageHistory.name, schema: LeadStageHistorySchema },
      { name: IvrSetting.name, schema: IvrSettingSchema },
    ]),
    SocketModule,
    LeadHistoryModule,
    UserActivityModule,
  ],
  controllers: [IVRController],
  providers: [SmartfloService],
  exports: [SmartfloService]
})
export class SmartfloModule { }

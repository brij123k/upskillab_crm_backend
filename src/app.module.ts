import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { RoleModule } from './api/roles/role.module';
import { DatabaseModule } from './database/database.module';
import { ConfigModule } from '@nestjs/config';
import { CommonModule } from './common/services/common.module';
import { UserModule } from './api/user/user.module';
import { DepartmentModule } from './api/departments/department.module';
import { AuthModule } from './common/auth.module';
import { LeadStageModule } from './api/lead_management/lead-stage/lead-stage.module';
import { LeadModule } from './api/lead_management/lead/lead.module';
import { callLogModule } from './api/call-logs/call-log.module';
import { UserActivityModule } from './api/user-activity/user-activity.module';
import { AppAuthModule } from './api/auth/app-auth/app-auth.module';
import { MeetingLogModule } from './api/meeting-logs/meeting-log.module';
import { NotificationModule } from './notifications/notification.module';
import { LeadScheduleModule } from './api/lead_management/lead-schedule/lead-schedule.module';
import { PoolModule } from './api/pool/pool.module';
import { InteractionLogModule } from './api/interaction-log/lead-interaction-log.module';
import { OrderModule } from './api/order_management/order.module';
import { PaymentModule } from './api/order_management/payment/payment.module';
import { LoanPartnerModule } from './api/order_management/loan-partner/loan-partner.module';
import { SubscriptionModule } from './api/order_management/subscription/subscription.module';
import { SmartfloModule } from './api/smartflo/smartflo.module';
import { TaskModule } from './api/tasks/task.module';
import { AnnouncementModule } from './api/announcements/announcement.module';
import { PerformanceWarningModule } from './api/performance-warnings/performance-warning.module';
import { LeaveModule } from './api/leaves/leave.module';
import { SourceCampaignModule } from './api/source-campaigns/source-campaign.module';
import { TargetsModule } from './api/targets/targets.module';
import { UserReportModule } from './api/reports/user-activity/user-report.module';
import { ProfileUploadModule } from './api/file-uploader/file-uploader.module';
import {LevelModule} from './api/level/level.module';
import { UserLeaveBalanceModule } from './api/leaves/user-leave-balance/user-leave-balance.module';
import { LeadStatsModule } from './api/leadStats/leadStats.module';
import { CampaignsModule } from './api/campaigns/campaigns.module';
import { HolidayModule } from './api/holiday/holiday.module';
import { BootcampModule } from './bootcamp/bootcamp.module';
import { EnrolledLeadModule } from './api/enrolled_leads/enrolled-lead.module';
import { OnboardingModule } from './api/onboarding/onboarding.module';
import { PayrollModule } from './api/payroll/payroll.module';
import { HrModule } from './api/hr/hr.module';
import { LettersModule } from './api/letters/letters.module';
@Module({
  imports: [
ConfigModule.forRoot({
      isGlobal: true,
    }),
    AuthModule,
    DatabaseModule,
    RoleModule,
    CommonModule,
    UserModule,
    OnboardingModule,
    PayrollModule,
    HrModule,
    LettersModule,
    DepartmentModule,
    LeadStageModule,
    LeadModule,
    callLogModule,
    InteractionLogModule,
    UserActivityModule,
    AppAuthModule,
    MeetingLogModule,
    NotificationModule,
    LeadScheduleModule,
    PoolModule,
    OrderModule,
    PaymentModule,
    LoanPartnerModule,
    SubscriptionModule,
    SmartfloModule,
    TaskModule,
    AnnouncementModule,
    PerformanceWarningModule,
    SourceCampaignModule,
    TargetsModule,
    UserReportModule,
    ProfileUploadModule,
    LevelModule,
    LeaveModule,
    UserLeaveBalanceModule,
    LeadStatsModule,
    CampaignsModule,
    HolidayModule,
    BootcampModule,
    EnrolledLeadModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}

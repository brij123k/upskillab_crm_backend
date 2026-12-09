import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AttendanceController } from './attendance.controller';
import { AttendanceData } from './attendance.data';
import { AttendanceLogic } from './attendance.logic';
import { Attendance, AttendanceSchema } from 'src/schema/attendance.schema';
import { KraModule } from '../KRA/kra.module';
import { ProfileModule } from '../profile/profile.module';
import { LeaveModule } from '../leaves/leave.module';
import {
  AttendanceRecheckRequest,
  AttendanceRecheckRequestSchema,
} from 'src/schema/attendance-recheck-request.schema';

import {
  AttendanceRecheckController,
} from './attendance-recheck.controller';

import {
  AttendanceRecheckLogic,
} from './attendance-recheck.logic';

import {
  AttendanceRecheckData,
} from './attendance-recheck.data';
import { HolidayModule } from '../holiday/holiday.module';
import { UserLeaveBalanceModule } from '../leaves/user-leave-balance/user-leave-balance.module';
import { CommonModule } from 'src/common/services/common.module';
import { User, UserSchema } from 'src/schema/user.schema';
import { Profile, ProfileSchema } from 'src/schema/profile.schema';
@Module({
  imports: [
    KraModule,
    ProfileModule,
    LeaveModule,
    HolidayModule,
    UserLeaveBalanceModule,
    CommonModule,
    MongooseModule.forFeature([
      { name: Attendance.name, schema: AttendanceSchema },
      { name: User.name, schema: UserSchema },
      { name: Profile.name, schema: ProfileSchema },
      {
        name: AttendanceRecheckRequest.name,
        schema: AttendanceRecheckRequestSchema,
      },
    ]),
  ],
  // Recheck first: its static paths (GET /attendance/recheck, /recheck/me) must
  // be matched before AttendanceController's catch-all GET /attendance/:id.
  controllers: [
    AttendanceRecheckController,
    AttendanceController,
  ],

  providers: [
    AttendanceLogic,
    AttendanceData,
    AttendanceRecheckLogic,
    AttendanceRecheckData,
  ],
  exports: [AttendanceLogic],
})
export class AttendanceModule {}

import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { User, UserSchema } from 'src/schema/user.schema';
import { Profile, ProfileSchema } from 'src/schema/profile.schema';
import { EmployeeDocument, EmployeeDocumentSchema, ExitRequest, ExitRequestSchema } from 'src/schema/hr/hr.schema';
import { UserModule } from '../user/user.module';
import { NotificationModule } from 'src/notifications/notification.module';
import { LettersController, OfferLetterPublicController } from './letters.controller';
import { LettersService } from './letters.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: Profile.name, schema: ProfileSchema },
      { name: ExitRequest.name, schema: ExitRequestSchema },
      { name: EmployeeDocument.name, schema: EmployeeDocumentSchema },
    ]),
    UserModule,
    NotificationModule,
  ],
  controllers: [LettersController, OfferLetterPublicController],
  providers: [LettersService],
  exports: [LettersService],
})
export class LettersModule {}

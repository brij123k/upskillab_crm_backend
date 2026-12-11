import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export enum UserStatus {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
  PROBATION = 'probation',
  RESIGNED = 'resigned',
}

export enum OnboardingStatus {
  NOT_SHARED = 'not_shared',
  PENDING = 'pending', // link shared, waiting for employee
  SUBMITTED = 'submitted', // employee submitted, waiting for review
  CHANGES_REQUESTED = 'changes_requested', // HR sent it back with a note; link open again
  APPROVED = 'approved', // reviewed & approved by admin / bd
}

@Schema({ _id: false })
export class Onboarding {
  @Prop({ index: true, sparse: true })
  token?: string;

  @Prop({ enum: OnboardingStatus, default: OnboardingStatus.NOT_SHARED })
  status: OnboardingStatus;

  @Prop({ default: false })
  linkActive: boolean;

  @Prop()
  sharedAt?: Date;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  sharedBy?: Types.ObjectId;

  @Prop()
  submittedAt?: Date;

  @Prop({ default: 0 })
  submissionCount: number;

  @Prop()
  approvedAt?: Date;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  approvedBy?: Types.ObjectId;

  /** Note HR wrote when sending the form back; shown to the employee on the link. */
  @Prop()
  correctionNote?: string;

  @Prop()
  correctionRequestedAt?: Date;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  correctionRequestedBy?: Types.ObjectId;

  @Prop({ type: [Object], default: [] })
  correctionHistory?: { note: string; at: Date; by?: Types.ObjectId }[];
}

export const OnboardingSchema = SchemaFactory.createForClass(Onboarding);

export enum OfferLetterStatus {
  GENERATED = 'generated', // PDF made, not sent yet
  SENT = 'sent', // emailed, waiting for the candidate
  ACCEPTED = 'accepted',
  DECLINED = 'declined',
}

/** Offer letter generated after onboarding approval. */
@Schema({ _id: false })
export class OfferLetter {
  @Prop({ enum: OfferLetterStatus })
  status?: OfferLetterStatus;

  @Prop()
  number?: string;

  @Prop()
  designation?: string;

  @Prop()
  department?: string;

  @Prop()
  annualCtc?: number;

  /** Expected joining date, YYYY-MM-DD. */
  @Prop()
  joiningDate?: string;

  @Prop()
  fileUrl?: string;

  @Prop()
  generatedAt?: Date;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  generatedBy?: Types.ObjectId;

  @Prop()
  sentAt?: Date;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  sentBy?: Types.ObjectId;

  @Prop({ default: 0 })
  sentCount?: number;

  /** Public accept / decline link token. */
  @Prop({ index: true, sparse: true })
  token?: string;

  @Prop()
  respondedAt?: Date;

  @Prop()
  declineReason?: string;
}
export const OfferLetterSchema = SchemaFactory.createForClass(OfferLetter);

export enum JoiningStatus {
  READY = 'ready', // account approved by HR, waiting for the joining day
  JOINED = 'joined', // panel activated and credentials sent
}

@Schema({ _id: false })
export class Joining {
  @Prop({ enum: JoiningStatus })
  status?: JoiningStatus;

  @Prop()
  approvedAt?: Date;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  approvedBy?: Types.ObjectId;

  /** Actual joining date, YYYY-MM-DD. */
  @Prop()
  joinedOn?: string;

  @Prop()
  activatedAt?: Date;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  activatedBy?: Types.ObjectId;

  @Prop()
  credentialsSentAt?: Date;

  @Prop()
  companyEmail?: string;

  @Prop()
  lmsEmail?: string;

  /** Email the employee registered with (the CRM login moves to the company email). */
  @Prop()
  personalEmail?: string;
}
export const JoiningSchema = SchemaFactory.createForClass(Joining);

@Schema({ timestamps: true })
export class 
User extends Document {
  @Prop({ required: true })
  name: string;

  @Prop({ required: true, unique: true, index: true })
  employeeId:number;

  @Prop({ required: true, unique: true })
  email: string;

  @Prop({ required: true })
  number: string;

  // Empty until joining day (CRM password = FirstName@<first 4 phone digits>).
  @Prop()
  password: string;

  @Prop({ enum: UserStatus, default: UserStatus.INACTIVE })
  status: UserStatus;

  @Prop({ default: false })
  isBlocked: boolean;

  @Prop()
  lastLoginAt: Date;

  @Prop({ default: false })
  isDashboardEnabled: boolean;

  @Prop({ type: Types.ObjectId, ref: 'Role' })
  role: Types.ObjectId;

  @Prop()
  otp: string;

  @Prop({default:false})
  IVREnabled:boolean

  @Prop()
  CallerIds:number[];

  /** Smartflo user id (GET /v1/users "id"), used to PATCH the caller ID on Smartflo. */
  @Prop()
  smartfloUserId?: string;

  /** DID this employee calls out from (sent as caller_id in click to call). */
  @Prop()
  ivrCallerNumber?: string;

  @Prop()
  otpExpiry: Date;

  @Prop({ type: OnboardingSchema, default: () => ({}) })
  onboarding: Onboarding;

  @Prop({ type: OfferLetterSchema, default: undefined })
  offerLetter?: OfferLetter;

  @Prop({ type: JoiningSchema, default: undefined })
  joining?: Joining;

  createdAt: Date;
  updatedAt: Date;
}

export const UserSchema = SchemaFactory.createForClass(User);

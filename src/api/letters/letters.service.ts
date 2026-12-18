import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { randomBytes } from 'crypto';
import * as bcrypt from 'bcrypt';
import {
  JoiningStatus,
  OfferLetterStatus,
  OnboardingStatus,
  User,
  UserStatus,
} from 'src/schema/user.schema';
import { Profile } from 'src/schema/profile.schema';
import { EmployeeDocument, ExitRequest, ExitStatus } from 'src/schema/hr/hr.schema';
import { EmailService } from 'src/common/services/email.service';
import { hasPermission, isAdminUser } from 'src/common/utils/has-permission.util';
import { UserLogic } from '../user/user.logic';
import { NotificationEngineService } from 'src/notifications/services/notification-engine.service';
import { NOTIFICATION_EVENT } from 'src/notifications/enums/notification-event.enum';
import { NOTIFICATION_ENTITY } from 'src/notifications/enums/notification-entity.enum';
import { getBusinessTimezone, startOfDayInTimezone, toDateKey } from '../order_management/financial/order-financial.util';

/**
 * Letter permissions (module "hr"):
 *  offer_letters        – generate / send offer letters, approve the account after acceptance
 *  offer_notifications  – get a notification when a candidate accepts / declines
 *  joining              – activate the panel on the joining day and send login credentials
 *  promotion_letters    – generate / send promotion letters
 *  relieving_letters    – generate / send relieving letters (Exit Management)
 */
export const LETTER_PERMISSIONS = {
  MODULE: 'hr',
  OFFER: 'offer_letters',
  OFFER_NOTIFY: 'offer_notifications',
  JOINING: 'joining',
  PROMOTION: 'promotion_letters',
  RELIEVING: 'relieving_letters',
} as const;

export type LetterType = 'offer' | 'promotion' | 'relieving';
const NUMBER_CODES: Record<LetterType, string> = { offer: 'OL', promotion: 'PL', relieving: 'RL' };

const oid = (v: any) => new Types.ObjectId(String(v));
const isId = (v: any) => !!v && Types.ObjectId.isValid(String(v));
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

@Injectable()
export class LettersService {
  private readonly logger = new Logger(LettersService.name);

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectModel(Profile.name) private readonly profileModel: Model<Profile>,
    @InjectModel(ExitRequest.name) private readonly exitModel: Model<ExitRequest>,
    @InjectModel(EmployeeDocument.name) private readonly documentModel: Model<EmployeeDocument>,
    private readonly userLogic: UserLogic,
    private readonly email: EmailService,
    private readonly notifications: NotificationEngineService,
  ) {}

  /* ------------------------------------------------------------------ */
  /* helpers                                                             */
  /* ------------------------------------------------------------------ */

  private get db() {
    return this.userModel.db;
  }

  private me(user: any) {
    const id = user?.userId || user?._id;
    if (!isId(id)) throw new ForbiddenException('Invalid session');
    return String(id);
  }

  isAdmin(user: any) {
    return isAdminUser(user) || !!user?.isSuperAdmin;
  }

  can(user: any, action: string) {
    return this.isAdmin(user) || hasPermission(user, LETTER_PERMISSIONS.MODULE, action);
  }

  private assert(user: any, action: string, message: string) {
    if (!this.can(user, action)) throw new ForbiddenException(message);
  }

  /** Permission + the target must be in the user's scope (team, or everyone with user:all_users). */
  private async assertFor(user: any, action: string, employeeId: string, message: string) {
    this.assert(user, action, message);
    if (!isId(employeeId)) throw new BadRequestException('Invalid employee');
    await this.userLogic.assertCanManageUser(user, employeeId);
  }

  private today() {
    return toDateKey(new Date(), getBusinessTimezone());
  }

  private cleanUrl(url?: string) {
    const u = String(url || '').trim();
    if (!/^https:\/\/[^\s]+$/i.test(u)) throw new BadRequestException('Generate the letter PDF first');
    return u;
  }

  private publicBase(req?: any, baseUrl?: string) {
    // Links go to candidates: never a localhost / dev address (an email sent
    // from a local run would otherwise carry a link nobody else can open).
    const ok = (v?: string) => !!v && /^https?:\/\//i.test(v) && !/^https?:\/\/(localhost|127\.|0\.0\.0\.0|192\.168\.|10\.)/i.test(v);
    const candidate = [process.env.CRM_FRONTEND_URL, baseUrl, req?.headers?.origin].find(ok) || 'https://crm.upskillab.in';
    return candidate.replace(/\/+$/, '');
  }

  /**
   * Onboarding salary saved without an "effective from" date starts on the
   * joining date: move it (and its revision) whenever the joining date is set.
   */
  private async salaryFollowsJoining(userId: any, joiningDate?: string) {
    if (!joiningDate || !DATE_RE.test(joiningDate)) return;
    const at = startOfDayInTimezone(joiningDate, getBusinessTimezone());
    const s: any = await this.db
      .collection('salarystructures')
      .findOne({ employeeId: oid(String(userId)), status: 'approved', source: 'onboarding', followsJoiningDate: true }, { sort: { createdAt: -1 } });
    if (!s || new Date(s.effectiveFrom).getTime() === at.getTime()) return;
    try {
      await this.db.collection('salarystructures').updateOne({ _id: s._id }, { $set: { effectiveFrom: at } });
      await this.db.collection('salaryrevisions').updateMany({ toStructureId: s._id }, { $set: { effectiveFrom: at } });
    } catch (e: any) {
      // e.g. another approved structure already starts on that day
      this.logger.warn(`Salary start not moved to joining date ${joiningDate} for ${userId}: ${e?.message}`);
    }
  }

  private async findUser(id: string) {
    if (!isId(id)) throw new BadRequestException('Invalid employee');
    const user: any = await this.userModel.findById(id).populate('role', 'name').lean();
    if (!user) throw new NotFoundException('Employee not found');
    return user;
  }

  /** Access flags for the frontend. */
  access(user: any) {
    return {
      offerLetters: this.can(user, LETTER_PERMISSIONS.OFFER),
      offerNotifications: this.can(user, LETTER_PERMISSIONS.OFFER_NOTIFY),
      joining: this.can(user, LETTER_PERMISSIONS.JOINING),
      promotionLetters: this.can(user, LETTER_PERMISSIONS.PROMOTION),
      relievingLetters: this.can(user, LETTER_PERMISSIONS.RELIEVING),
    };
  }

  /** Next reference number, e.g. UPL/HR/OL/2026/007 (numbers are reserved, gaps are fine). */
  async reserveNumber(type: LetterType, user: any) {
    const need = { offer: LETTER_PERMISSIONS.OFFER, promotion: LETTER_PERMISSIONS.PROMOTION, relieving: LETTER_PERMISSIONS.RELIEVING }[type];
    if (!need) throw new BadRequestException('Unknown letter type');
    this.assert(user, need, 'You cannot create this letter');
    const year = this.today().slice(0, 4);
    const res: any = await this.db
      .collection('lettercounters')
      .findOneAndUpdate({ _id: `${type}-${year}` as any }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
    const seq = (res?.value ?? res)?.seq || 1;
    return { number: `UPL/HR/${NUMBER_CODES[type]}/${year}/${String(seq).padStart(3, '0')}` };
  }

  /* ------------------------------------------------------------------ */
  /* data for the letter templates                                       */
  /* ------------------------------------------------------------------ */

  async employeeData(employeeId: string, user: any) {
    const allowed = [LETTER_PERMISSIONS.OFFER, LETTER_PERMISSIONS.JOINING, LETTER_PERMISSIONS.PROMOTION, LETTER_PERMISSIONS.RELIEVING];
    if (!allowed.some((a) => this.can(user, a))) throw new ForbiddenException('You cannot create HR letters');
    if (!isId(employeeId)) throw new BadRequestException('Invalid employee');
    await this.userLogic.assertCanManageUser(user, employeeId);
    return this.buildEmployeeData(employeeId, user);
  }

  /**
   * Annexure I (compensation details) of an employee's current approved salary
   * structure. The employee can print their own; HR (letter / payroll
   * permissions) can print it for anyone in their scope.
   */
  async annexureData(employeeId: string, user: any) {
    if (!isId(employeeId)) throw new BadRequestException('Invalid employee');
    const own = this.me(user) === String(employeeId);
    if (!own) {
      const letters = [LETTER_PERMISSIONS.OFFER, LETTER_PERMISSIONS.JOINING, LETTER_PERMISSIONS.PROMOTION, LETTER_PERMISSIONS.RELIEVING];
      const ok = letters.some((a) => this.can(user, a)) || hasPermission(user, 'payroll', 'read') || hasPermission(user, 'user', 'onboarding');
      if (!ok) throw new ForbiddenException('You cannot view salary details of other employees');
      await this.userLogic.assertCanManageUser(user, employeeId);
    }
    const d: any = await this.buildEmployeeData(employeeId, user);
    if (!d.salary) throw new NotFoundException('This employee has no approved salary structure yet');
    return {
      employee: d.employee,
      salary: d.salary,
      designation: d.offerLetter?.designation || d.employee.designation,
    };
  }

  private async buildEmployeeData(employeeId: string, user: any) {
    const u = await this.findUser(employeeId);
    const p: any = await this.profileModel
      .findOne({ userId: u._id })
      .populate('departmentId', 'name')
      .populate('reportingSeniorId', 'name')
      .lean();
    const structure: any = await this.db
      .collection('salarystructures')
      .find({ employeeId: u._id, status: 'approved' })
      .sort({ effectiveFrom: -1 })
      .limit(1)
      .next();
    const exit: any = await this.exitModel
      .findOne({ employeeId: u._id, status: ExitStatus.APPROVED })
      .sort({ decisionAt: -1 })
      .lean();
    const addr = p?.currentAddress?.addressLine1 ? p.currentAddress : p?.address || {};
    const doj =
      p?.statutoryDetails?.dateOfJoining ||
      u.joining?.joinedOn ||
      u.offerLetter?.joiningDate ||
      (u.onboarding?.approvedAt ? toDateKey(new Date(u.onboarding.approvedAt), getBusinessTimezone()) : null);
    const b = structure?.breakup || {};
    return {
      employee: {
        _id: String(u._id),
        name: u.name,
        firstName: String(u.name || '').trim().split(/\s+/)[0] || u.name,
        employeeId: u.employeeId,
        email: u.email,
        number: u.number,
        status: u.status,
        designation: u.offerLetter?.designation || u.role?.name || '',
        role: u.role?.name || '',
        department: p?.departmentId?.name || '',
        reportingSenior: p?.reportingSeniorId?.name || '',
        dateOfJoining: doj,
        gender: p?.personalDetails?.gender || '',
        address: [addr.addressLine1, addr.addressLine2, addr.city, addr.state, addr.pincode].filter((x: any) => x && String(x).trim()).join(', '),
        city: addr.city || '',
      },
      salary: structure
        ? {
            annualCtc: structure.annualCtc,
            effectiveFrom: structure.effectiveFrom,
            grossMonthly: b.grossMonthly,
            netMonthly: b.netMonthly,
            earnings: (b.earnings || []).map((l: any) => ({ name: l.name, monthly: l.monthly, annual: l.annual })),
            deductions: (b.deductions || []).map((l: any) => ({ name: l.name, monthly: l.monthly, annual: l.annual })),
            employerContributions: (b.employerContributions || []).map((l: any) => ({ name: l.name, monthly: l.monthly, annual: l.annual, inCtc: !!l.inCtc })),
            employerPfInCtc: !!b.employerPfInCtc,
            pfCategory: b.pfCategory || null,
            // the whole breakup, for Annexure I (monthly + annual, Gross, Total CTC, Net)
            breakup: b,
          }
        : null,
      onboardingStatus: u.onboarding?.status || 'not_shared',
      offerLetter: u.offerLetter || null,
      joining: u.joining || null,
      exit: exit
        ? {
            _id: String(exit._id),
            lastWorkingDay: exit.lastWorkingDay || exit.requestedLastWorkingDay,
            reasonCategory: exit.reasonCategory,
            decisionAt: exit.decisionAt,
            createdAt: exit.createdAt,
            relievingLetter: exit.relievingLetter || null,
          }
        : null,
      access: this.access(user),
    };
  }

  /* ------------------------------------------------------------------ */
  /* offer letter                                                        */
  /* ------------------------------------------------------------------ */

  async saveOffer(
    employeeId: string,
    dto: { number?: string; designation: string; department?: string; joiningDate: string; annualCtc?: number; fileUrl: string },
    user: any,
  ) {
    await this.assertFor(user, LETTER_PERMISSIONS.OFFER, employeeId, 'You cannot generate offer letters');
    const u = await this.findUser(employeeId);
    if (u.onboarding?.status !== OnboardingStatus.APPROVED) {
      throw new BadRequestException('Approve the onboarding form before generating the offer letter');
    }
    if (u.offerLetter?.status === OfferLetterStatus.ACCEPTED) {
      throw new BadRequestException('The candidate has already accepted the offer');
    }
    if (!DATE_RE.test(String(dto.joiningDate || ''))) throw new BadRequestException('Choose the expected joining date');
    if (!String(dto.designation || '').trim()) throw new BadRequestException('Enter the designation');
    const fileUrl = this.cleanUrl(dto.fileUrl);
    const set: any = {
      'offerLetter.status': OfferLetterStatus.GENERATED,
      'offerLetter.number': String(dto.number || '').trim() || undefined,
      'offerLetter.designation': String(dto.designation).trim(),
      'offerLetter.department': String(dto.department || '').trim() || undefined,
      'offerLetter.joiningDate': dto.joiningDate,
      'offerLetter.annualCtc': Number(dto.annualCtc) > 0 ? Number(dto.annualCtc) : undefined,
      'offerLetter.fileUrl': fileUrl,
      'offerLetter.generatedAt': new Date(),
      'offerLetter.generatedBy': oid(this.me(user)),
    };
    // A new letter replaces the old one. The candidate's link keeps working
    // (same token): an offer already sent stays open and shows the new letter;
    // after a decline the old link waits for the new letter to be sent.
    const wasSent = u.offerLetter?.status === OfferLetterStatus.SENT && !!u.offerLetter?.token;
    if (wasSent) set['offerLetter.status'] = OfferLetterStatus.SENT;
    await this.userModel.updateOne(
      { _id: u._id },
      { $set: set, $unset: { 'offerLetter.respondedAt': '', 'offerLetter.declineReason': '' } },
    );
    await this.salaryFollowsJoining(u._id, dto.joiningDate);
    return this.offerState(employeeId);
  }

  async offerState(employeeId: string) {
    const u: any = await this.userModel.findById(employeeId).select('name email employeeId status isDashboardEnabled onboarding.status offerLetter joining').lean();
    if (!u) throw new NotFoundException('Employee not found');
    const o = u.offerLetter || null;
    return {
      onboardingStatus: u.onboarding?.status || 'not_shared',
      status: u.status,
      offerLetter: o ? { ...o, token: undefined, hasLink: !!o.token } : null,
      joining: u.joining || null,
    };
  }

  async sendOffer(employeeId: string, user: any, req?: any, baseUrl?: string) {
    await this.assertFor(user, LETTER_PERMISSIONS.OFFER, employeeId, 'You cannot send offer letters');
    const u = await this.findUser(employeeId);
    const o = u.offerLetter;
    if (!o?.fileUrl || ![OfferLetterStatus.GENERATED, OfferLetterStatus.SENT].includes(o.status)) {
      throw new BadRequestException('Generate the offer letter first');
    }
    const token = o.token || randomBytes(24).toString('hex');
    const link = `${this.publicBase(req, baseUrl)}/offer-letter/${token}`;
    const emailSent = await this.email.offerLetter(u.email, u.name, link, {
      designation: o.designation,
      joiningDate: o.joiningDate ? this.longDate(o.joiningDate) : undefined,
      fileUrl: o.fileUrl,
      number: o.number,
    });
    if (!emailSent) throw new BadRequestException('The email could not be sent. Check the mail settings and try again.');
    await this.userModel.updateOne(
      { _id: u._id },
      {
        $set: { 'offerLetter.status': OfferLetterStatus.SENT, 'offerLetter.token': token, 'offerLetter.sentAt': new Date(), 'offerLetter.sentBy': oid(this.me(user)) },
        $inc: { 'offerLetter.sentCount': 1 },
      },
    );
    await this.fileDocument(String(u._id), 'offer_letter', `Offer Letter${o.number ? ` ${o.number}` : ''}`, o.fileUrl, o.joiningDate, user, `Designation: ${o.designation || '-'}`);
    return { ...(await this.offerState(employeeId)), link, emailSent };
  }

  /** Candidate accepted → HR approves the account; it is activated on the joining day. */
  async approveAccount(employeeId: string, dto: { joiningDate?: string }, user: any) {
    await this.assertFor(user, LETTER_PERMISSIONS.OFFER, employeeId, 'You cannot approve this account');
    const u = await this.findUser(employeeId);
    if (u.offerLetter?.status !== OfferLetterStatus.ACCEPTED) throw new BadRequestException('The candidate has not accepted the offer yet');
    if (u.joining?.status === JoiningStatus.JOINED) throw new BadRequestException('This employee has already joined');
    const set: any = { 'joining.status': JoiningStatus.READY, 'joining.approvedAt': new Date(), 'joining.approvedBy': oid(this.me(user)) };
    if (dto?.joiningDate) {
      if (!DATE_RE.test(dto.joiningDate)) throw new BadRequestException('Invalid joining date');
      set['offerLetter.joiningDate'] = dto.joiningDate;
    }
    await this.userModel.updateOne({ _id: u._id }, { $set: set });
    await this.salaryFollowsJoining(u._id, dto?.joiningDate || u.offerLetter?.joiningDate);
    return this.offerState(employeeId);
  }

  /**
   * CRM password: employee's first name + "@" + first 4 digits of the phone
   * number, e.g. "Rahul Sharma" / 9876543210 -> "Rahul@9876".
   */
  crmPasswordFor(name: string, number: string) {
    const first = String(name || '').trim().split(/\s+/)[0] || 'Employee';
    const firstName = first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
    let digits = String(number || '').replace(/\D/g, '');
    if (digits.length > 10) digits = digits.slice(-10);
    if (digits.length < 4) throw new BadRequestException('This employee has no valid phone number – update it before activating');
    return `${firstName}@${digits.slice(0, 4)}`;
  }

  /**
   * Joining day: activate the panel and email the login details.
   * The company email becomes the CRM login and the CRM password is
   * FirstName@<first 4 phone digits>. The email goes to the personal email
   * the employee registered with. Sending again resets the CRM password to it.
   */
  async activateJoining(
    employeeId: string,
    dto: { joinedOn?: string; companyEmail?: string; companyEmailPassword?: string; mailLoginUrl?: string; crmLoginUrl?: string; resendOnly?: boolean },
    user: any,
    req?: any,
  ) {
    await this.assertFor(user, LETTER_PERMISSIONS.JOINING, employeeId, 'You cannot activate employee accounts');
    const u = await this.findUser(employeeId);
    const joined = u.joining?.status === JoiningStatus.JOINED;
    if (!joined && u.joining?.status !== JoiningStatus.READY) {
      throw new BadRequestException('Approve the account after the offer is accepted first');
    }
    const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const companyEmail = String(dto.companyEmail || '').trim().toLowerCase();
    if (!emailRe.test(companyEmail)) throw new BadRequestException('Enter the company email');
    if (!String(dto.companyEmailPassword || '').trim()) throw new BadRequestException('Enter the company email password');
    const taken = await this.userModel
      .findOne({ email: { $regex: `^${companyEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' }, _id: { $ne: u._id } })
      .select('name')
      .lean();
    if (taken) throw new BadRequestException(`${companyEmail} is already the CRM login of ${(taken as any).name}`);

    const joinedOn = dto.joinedOn && DATE_RE.test(dto.joinedOn) ? dto.joinedOn : u.joining?.joinedOn || this.today();
    // Keep the email they registered with – the credentials are sent there.
    const personalEmail = u.joining?.personalEmail || u.email;
    const crmPassword = this.crmPasswordFor(u.name, u.number);

    const set: any = {
      email: companyEmail,
      password: await bcrypt.hash(crmPassword, 10),
      'joining.companyEmail': companyEmail,
      'joining.personalEmail': personalEmail,
    };
    if (!joined || !dto.resendOnly) {
      const profile = await this.profileModel.findOne({ userId: u._id }).select('_id').lean();
      if (!profile) throw new BadRequestException('This employee has no profile yet – approve the onboarding form first');
      Object.assign(set, {
        status: UserStatus.ACTIVE,
        isDashboardEnabled: true,
        'joining.status': JoiningStatus.JOINED,
        'joining.joinedOn': joinedOn,
        'joining.activatedAt': u.joining?.activatedAt || new Date(),
        'joining.activatedBy': u.joining?.activatedBy || oid(this.me(user)),
      });
    }
    await this.userModel.updateOne({ _id: u._id }, { $set: set });
    if (set['joining.joinedOn']) {
      await this.profileModel.updateOne({ userId: u._id }, { $set: { 'statutoryDetails.dateOfJoining': joinedOn } });
      await this.salaryFollowsJoining(u._id, joinedOn);
    }

    const base = this.publicBase(req);
    const emailSent = await this.email.joiningCredentials(personalEmail, u.name, {
      employeeId: u.employeeId,
      companyEmail,
      companyEmailPassword: dto.companyEmailPassword,
      mailLoginUrl: String(dto.mailLoginUrl || process.env.PROFESSIONAL_MAIL_LOGIN_URL || '').trim() || undefined,
      crmLoginUrl: String(dto.crmLoginUrl || '').trim() || (base ? `${base}/login` : undefined),
      crmPassword,
    });
    if (emailSent) await this.userModel.updateOne({ _id: u._id }, { $set: { 'joining.credentialsSentAt': new Date() } });
    return {
      ...(await this.offerState(employeeId)),
      emailSent,
      sentTo: personalEmail,
      message: emailSent
        ? `Panel activated – login details emailed to ${personalEmail}`
        : 'Panel activated, but the email could not be sent. Use "Email login details again".',
    };
  }

  /* ---------------- public (candidate) ---------------- */

  private async findByToken(token: string) {
    if (!token || !/^[a-f0-9]{32,128}$/i.test(token)) throw new NotFoundException('Invalid offer link');
    const u: any = await this.userModel.findOne({ 'offerLetter.token': token }).select('name offerLetter').lean();
    if (!u) throw new NotFoundException('This offer link is not valid any more');
    return u;
  }

  /** An open (sent, unanswered) offer can be answered until the end of the joining day. */
  private offerExpired(o: any) {
    if (o?.status !== OfferLetterStatus.SENT || !DATE_RE.test(String(o?.joiningDate || ''))) return false;
    return this.today() > o.joiningDate;
  }

  async publicOffer(token: string) {
    const u = await this.findByToken(token);
    const o = u.offerLetter || {};
    if (this.offerExpired(o)) {
      throw new GoneException('This offer has expired – the joining date has passed. Please contact HR.');
    }
    return {
      name: u.name,
      designation: o.designation,
      joiningDate: o.joiningDate,
      number: o.number,
      fileUrl: o.fileUrl,
      status: o.status,
      respondedAt: o.respondedAt,
      declineReason: o.declineReason,
      hrEmail: process.env.ONBOARDING_HR_EMAIL || 'hr@upskillab.com',
    };
  }

  async respond(token: string, dto: { accept: boolean; reason?: string }) {
    const u = await this.findByToken(token);
    if (u.offerLetter?.status === OfferLetterStatus.GENERATED) {
      throw new BadRequestException('This offer is being updated by HR. Please wait for the new email.');
    }
    if (u.offerLetter?.status !== OfferLetterStatus.SENT) {
      throw new BadRequestException('You have already responded to this offer');
    }
    if (this.offerExpired(u.offerLetter)) {
      throw new GoneException('This offer has expired – the joining date has passed. Please contact HR.');
    }
    const accept = dto.accept === true;
    const reason = String(dto.reason || '').trim();
    if (!accept && !reason) throw new BadRequestException('Please tell us why you are declining the offer');
    if (reason.length > 1000) throw new BadRequestException('The reason is too long (max 1000 characters)');
    const res = await this.userModel.updateOne(
      { _id: u._id, 'offerLetter.token': token, 'offerLetter.status': OfferLetterStatus.SENT },
      {
        $set: {
          'offerLetter.status': accept ? OfferLetterStatus.ACCEPTED : OfferLetterStatus.DECLINED,
          'offerLetter.respondedAt': new Date(),
          ...(accept ? {} : { 'offerLetter.declineReason': reason }),
        },
      },
    );
    if (!res.modifiedCount) throw new BadRequestException('You have already responded to this offer');
    await this.notifyOfferResponse(u, accept, reason).catch((e) => this.logger.warn(`Offer notification failed: ${e?.message}`));
    return this.publicOffer(token);
  }

  /** Everyone with hr:offer_notifications (or hr:* / super admin) gets an in-app notification. */
  async offerNotificationRecipients() {
    const actions = [LETTER_PERMISSIONS.OFFER_NOTIFY, '*'];
    const match = { $elemMatch: { module: { $in: [LETTER_PERMISSIONS.MODULE, '*'] }, actions: { $in: actions } } };
    const roles = await this.db
      .collection('roles')
      .find({ $or: [{ isSuperAdmin: true }, { permissions: match }] }, { projection: { _id: 1, name: 1 } })
      .toArray();
    const extra = await this.db.collection('profiles').find({ extraAccessControls: match }, { projection: { userId: 1 } }).toArray();
    const users = await this.db
      .collection('users')
      .find(
        { status: 'active', isBlocked: { $ne: true }, $or: [{ role: { $in: roles.map((r: any) => r._id) } }, { _id: { $in: extra.map((p: any) => p.userId) } }] },
        { projection: { _id: 1, role: 1 } },
      )
      .toArray();
    const adminRoles = new Set(roles.filter((r: any) => r.name === 'Admin').map((r: any) => String(r._id)));
    return {
      admin: users.filter((x: any) => adminRoles.has(String(x.role))).map((x: any) => String(x._id)),
      others: users.filter((x: any) => !adminRoles.has(String(x.role))).map((x: any) => String(x._id)),
    };
  }

  private async notifyOfferResponse(u: any, accept: boolean, reason: string) {
    const { admin, others } = await this.offerNotificationRecipients();
    const title = accept ? 'Offer letter accepted' : 'Offer letter declined';
    const message = accept
      ? `${u.name} accepted the offer${u.offerLetter?.designation ? ` for ${u.offerLetter.designation}` : ''}. Approve the account and activate it on the joining day${u.offerLetter?.joiningDate ? ` (${this.longDate(u.offerLetter.joiningDate)})` : ''}.`
      : `${u.name} declined the offer. Reason: ${reason}`;
    for (const [ids, panel] of [[admin, 'admin'], [others, 'bd']] as const) {
      if (!ids.length) continue;
      await this.notifications.handleEvent({
        event: NOTIFICATION_EVENT.OFFER_LETTER_RESPONSE,
        recipients: { userIds: ids },
        title,
        message,
        entity: { type: NOTIFICATION_ENTITY.USER, id: String(u._id) },
        metadata: { redirectUrl: `/${panel}/users`, employeeId: String(u._id), accepted: accept },
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* promotion & relieving letters                                       */
  /* ------------------------------------------------------------------ */

  private async fileDocument(employeeId: string, type: string, title: string, fileUrl: string, date: string | Date | undefined, user: any, notes?: string) {
    const existing: any = await this.documentModel.findOne({ employeeId: oid(employeeId), type, fileUrl, deleted: false }).lean();
    if (existing) return existing;
    const documentDate = date ? new Date(typeof date === 'string' && DATE_RE.test(date) ? `${date}T00:00:00+05:30` : date) : undefined;
    const created = await this.documentModel.create({
      employeeId: oid(employeeId),
      type,
      title,
      fileUrl,
      fileName: `${title.replace(/[^A-Za-z0-9 _-]/g, '-')}.pdf`,
      documentDate: documentDate && !Number.isNaN(documentDate.getTime()) ? documentDate : undefined,
      notes,
      uploadedBy: oid(this.me(user)),
    });
    return created.toObject();
  }

  async promotion(
    employeeId: string,
    dto: { number?: string; fileUrl: string; newDesignation: string; previousDesignation?: string; effectiveDate: string; newAnnualCtc?: number; send?: boolean },
    user: any,
  ) {
    await this.assertFor(user, LETTER_PERMISSIONS.PROMOTION, employeeId, 'You cannot create promotion letters');
    const u = await this.findUser(employeeId);
    if (!String(dto.newDesignation || '').trim()) throw new BadRequestException('Enter the new designation');
    if (!DATE_RE.test(String(dto.effectiveDate || ''))) throw new BadRequestException('Choose the effective date');
    const fileUrl = this.cleanUrl(dto.fileUrl);
    const notes = [
      dto.number && `Ref ${dto.number}`,
      dto.previousDesignation && `From: ${dto.previousDesignation}`,
      `To: ${dto.newDesignation}`,
      Number(dto.newAnnualCtc) > 0 && `Revised CTC: ₹${Number(dto.newAnnualCtc).toLocaleString('en-IN')}`,
    ]
      .filter(Boolean)
      .join(' · ');
    const doc = await this.fileDocument(String(u._id), 'promotion_letter', `Promotion Letter – ${dto.newDesignation.trim()}`, fileUrl, dto.effectiveDate, user, notes);
    let emailSent = false;
    if (dto.send) {
      emailSent = await this.email.hrLetter(u.email, u.name, {
        title: 'Promotion Letter',
        intro: `Congratulations! We are pleased to inform you of your promotion to <b>${this.email.esc(dto.newDesignation)}</b>, effective ${this.email.esc(this.longDate(dto.effectiveDate))}.`,
        fileUrl,
        fileName: 'Upskillab-Promotion-Letter.pdf',
      });
    }
    return { document: doc, emailSent };
  }

  async relieving(exitId: string, dto: { number?: string; fileUrl: string; send?: boolean }, user: any) {
    if (!isId(exitId)) throw new BadRequestException('Invalid exit request');
    const exit: any = await this.exitModel.findById(exitId).lean();
    if (!exit) throw new NotFoundException('Exit request not found');
    if (exit.status !== ExitStatus.APPROVED) throw new BadRequestException('Only approved exits get a relieving letter');
    // Former employees are inactive, so the team scope may not find them any more – permission is enough.
    this.assert(user, LETTER_PERMISSIONS.RELIEVING, 'You cannot create relieving letters');
    const u = await this.findUser(String(exit.employeeId));
    const fileUrl = this.cleanUrl(dto.fileUrl);
    const lwd = exit.lastWorkingDay || exit.requestedLastWorkingDay;
    const doc = await this.fileDocument(String(u._id), 'relieving_letter', `Relieving Letter${dto.number ? ` ${dto.number}` : ''}`, fileUrl, lwd, user, dto.number ? `Ref ${dto.number}` : undefined);
    let emailSent = false;
    if (dto.send) {
      emailSent = await this.email.hrLetter(u.email, u.name, {
        title: 'Relieving Letter',
        intro: `Please find your relieving letter from Upskillab${lwd ? `, confirming your last working day as <b>${this.email.esc(this.longDate(lwd))}</b>` : ''}. We thank you for your contribution and wish you the very best.`,
        fileUrl,
        fileName: 'Upskillab-Relieving-Letter.pdf',
      });
    }
    await this.exitModel.updateOne(
      { _id: exit._id },
      {
        $set: {
          relievingLetter: {
            number: dto.number || exit.relievingLetter?.number,
            fileUrl,
            generatedAt: new Date(),
            generatedBy: oid(this.me(user)),
            sentAt: emailSent ? new Date() : exit.relievingLetter?.sentAt,
            documentId: (doc as any)._id,
          },
        },
      },
    );
    return { relievingLetter: (await this.exitModel.findById(exit._id).lean())?.relievingLetter, emailSent };
  }

  async resendRelieving(exitId: string, user: any) {
    this.assert(user, LETTER_PERMISSIONS.RELIEVING, 'You cannot send relieving letters');
    if (!isId(exitId)) throw new BadRequestException('Invalid exit request');
    const exit: any = await this.exitModel.findById(exitId).lean();
    if (!exit?.relievingLetter?.fileUrl) throw new BadRequestException('Generate the relieving letter first');
    return this.relieving(exitId, { number: exit.relievingLetter.number, fileUrl: exit.relievingLetter.fileUrl, send: true }, user);
  }

  /** "1 December 2026" */
  longDate(d: string | Date) {
    const date = typeof d === 'string' && DATE_RE.test(d) ? new Date(`${d}T00:00:00+05:30`) : new Date(d);
    if (Number.isNaN(date.getTime())) return String(d);
    return date.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: getBusinessTimezone() });
  }
}

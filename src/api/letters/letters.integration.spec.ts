/**
 * Offer letter → accept / decline → notification → approve account →
 * joining-day activation; promotion & relieving letters; onboarding
 * experience + "send back for correction".
 */
import mongoose, { Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import * as bcrypt from 'bcrypt';
import { User, UserSchema } from 'src/schema/user.schema';
import { Role, RoleSchema } from 'src/schema/role.schema';
import { Profile, ProfileSchema } from 'src/schema/profile.schema';
import { EmployeeDocument, EmployeeDocumentSchema, ExitRequest, ExitRequestSchema } from 'src/schema/hr/hr.schema';
// The notification schema can't be compiled by ts-jest (enum prop metadata); the engine is faked below anyway.
jest.mock('src/notifications/services/notification-engine.service', () => ({ NotificationEngineService: class {} }));
import { LettersService } from './letters.service';
import { OnboardingLogic } from '../onboarding/onboarding.logic';

const HR = new Types.ObjectId();
const CAND = new Types.ObjectId();
const NOTIFY = new Types.ObjectId();
const OTHER = new Types.ObjectId();
const ADMIN = new Types.ObjectId();
const ROLE_NOTIFY = new Types.ObjectId();
const ROLE_PLAIN = new Types.ObjectId();
const ROLE_ADMIN = new Types.ObjectId();

const hr = (actions: string[]) => ({ userId: String(HR), roleName: 'bd', permissions: [{ module: 'hr', actions }] });
const PDF = 'https://bucket.s3.ap-south-1.amazonaws.com/crm/letters/x.pdf';

describe('HR letters', () => {
  let mongo: MongoMemoryServer;
  let svc: LettersService;
  let onboarding: OnboardingLogic;
  let userModel: Model<User>;
  let exitModel: Model<ExitRequest>;
  let docModel: Model<EmployeeDocument>;
  const mails: { kind: string; to: string; data: any }[] = [];
  const notes: any[] = [];

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { dbName: 'letters_test' });
    mongoose.model(Role.name, RoleSchema);
    userModel = mongoose.model(User.name, UserSchema) as unknown as Model<User>;
    const profileModel = mongoose.model(Profile.name, ProfileSchema) as unknown as Model<Profile>;
    exitModel = mongoose.model(ExitRequest.name, ExitRequestSchema) as unknown as Model<ExitRequest>;
    docModel = mongoose.model(EmployeeDocument.name, EmployeeDocumentSchema) as unknown as Model<EmployeeDocument>;
    const email: any = {
      esc: (v: any) => String(v),
      offerLetter: async (to: string, _n: string, link: string, data: any) => (mails.push({ kind: 'offer', to, data: { link, ...data } }), true),
      joiningCredentials: async (to: string, _n: string, data: any) => (mails.push({ kind: 'credentials', to, data }), true),
      hrLetter: async (to: string, _n: string, data: any) => (mails.push({ kind: 'letter', to, data }), true),
      onboardingCorrection: async (to: string, _n: string, link: string, note: string) => (mails.push({ kind: 'correction', to, data: { link, note } }), true),
    };
    const userLogic: any = {
      assertCanManageUser: async () => undefined,
      canManageOnboarding: () => true,
    };
    const notifications: any = { handleEvent: async (p: any) => notes.push(p) };
    svc = new LettersService(userModel, profileModel, exitModel, docModel, userLogic, email, notifications);
    onboarding = new OnboardingLogic(userModel, profileModel, userLogic, email, {} as any, {} as any);

    const db = mongoose.connection.db!;
    await db.collection('roles').insertMany([
      { _id: ROLE_NOTIFY, name: 'HR', permissions: [{ module: 'hr', actions: ['offer_notifications'] }] },
      { _id: ROLE_PLAIN, name: 'BD', permissions: [{ module: 'leads', actions: ['read'] }] },
      { _id: ROLE_ADMIN, name: 'Admin', isSuperAdmin: true, permissions: [] },
    ]);
    const base = { number: '9999999999', password: 'x', isDashboardEnabled: true, status: 'active' };
    await userModel.insertMany([
      { _id: HR, name: 'HR Person', email: 'hr@x.com', employeeId: 1, role: ROLE_PLAIN, ...base },
      { _id: NOTIFY, name: 'Notified', email: 'n@x.com', employeeId: 2, role: ROLE_NOTIFY, ...base },
      { _id: OTHER, name: 'Other', email: 'o@x.com', employeeId: 3, role: ROLE_PLAIN, ...base },
      { _id: ADMIN, name: 'Admin', email: 'a@x.com', employeeId: 4, role: ROLE_ADMIN, ...base },
      {
        _id: CAND,
        name: 'Riya Sharma',
        email: 'riya@x.com',
        employeeId: 5,
        number: '9999999999',
        password: await bcrypt.hash('old-password', 4),
        role: ROLE_PLAIN,
        status: 'inactive',
        isDashboardEnabled: false,
        onboarding: { status: 'submitted', token: 'a'.repeat(48), linkActive: false },
      },
    ]);
    await profileModel.create({ userId: CAND });
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  it('onboarding: send back for correction re-opens the link with the note', async () => {
    const r: any = await onboarding.requestChanges({ userId: String(HR), roleName: 'Admin' }, String(CAND), 'Upload a clear PAN card', 'https://crm.test');
    expect(r.onboarding).toMatchObject({ status: 'changes_requested', linkActive: true, correctionNote: 'Upload a clear PAN card' });
    expect(mails.find((m) => m.kind === 'correction')?.data.note).toBe('Upload a clear PAN card');
    const pub: any = await onboarding.getByToken('a'.repeat(48));
    expect(pub.correctionNote).toBe('Upload a clear PAN card');
    await expect(onboarding.requestChanges({ userId: String(HR), roleName: 'Admin' }, String(CAND), '   ')).rejects.toThrow('correct');
  });

  it('onboarding: experienced employees must add 1-2 companies with letters and 3 salary slips', async () => {
    const valid: any = {
      personalDetails: { dateOfBirth: '2000-01-01', gender: 'Female', bloodGroup: 'O+', emergencyContactName: 'A', emergencyContactNumber: '9876543210', emergencyContactRelation: 'Mother', aadhaarNumber: '123412341234', panNumber: 'ABCDE1234F' },
      address: { addressLine1: 'a', city: 'c', state: 's', pincode: '201301' },
      currentAddress: { addressLine1: 'a', city: 'c', state: 's', pincode: '201301' },
      documents: { aadhaarFront: 'u', aadhaarBack: 'u', panCard: 'u', passbook: 'u' },
      bankDetails: { accountHolderName: 'R', bankName: 'B', accountNumber: '123456', ifscCode: 'HDFC0001234', branchName: 'b', accountType: 'Savings' },
      educationalDetails: ['10th', '12th', "Bachelor's"].map((q) => ({ qualification: q, instituteName: 'i', boardOrUniversity: 'b', passingYear: 2015, percentageOrCGPA: '80', certificate: 'u' })),
    };
    const token = 'a'.repeat(48);
    await expect(onboarding.submit(token, valid)).rejects.toThrow('fresher or experienced');
    await expect(onboarding.submit(token, { ...valid, experience: { isFresher: false, companies: [] } })).rejects.toThrow('at least one');
    const company = { companyName: 'Acme', designation: 'Exec', ctc: 300000, offerLetter: 'u', salarySlips: ['u', 'u'] };
    await expect(onboarding.submit(token, { ...valid, experience: { isFresher: false, companies: [company] } })).rejects.toThrow('last 3 salary slips');
    await expect(
      onboarding.submit(token, { ...valid, experience: { isFresher: false, companies: [company, company, company] } }),
    ).rejects.toThrow('at most 2');
    // older company needs experience + relieving letters; the latest one may skip them
    const full = { ...company, salarySlips: ['u', 'u', 'u'] };
    await expect(onboarding.submit(token, { ...valid, experience: { isFresher: false, companies: [full, full] } })).rejects.toThrow('Company 2: experience letter');
    const res = await onboarding.submit(token, { ...valid, experience: { isFresher: false, companies: [full] } });
    expect(res.message).toMatch(/submitted/);
    const user: any = await userModel.findById(CAND).lean();
    expect(user.onboarding.status).toBe('submitted');
    expect(user.onboarding.correctionNote).toBeUndefined();
    const profile: any = await mongoose.connection.db!.collection('profiles').findOne({ userId: CAND });
    expect(profile.experience).toMatchObject({ isFresher: false, companies: [{ companyName: 'Acme', ctc: 300000 }] });
  });

  const OFFER_JOINING = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  it('offer letter needs the permission and an approved onboarding', async () => {
    // always in the future, or the offer counts as expired (joining date passed)
    const dto = { designation: 'BDE', joiningDate: OFFER_JOINING, annualCtc: 360000, fileUrl: PDF };
    await expect(svc.saveOffer(String(CAND), dto, hr([]))).rejects.toThrow('offer letters');
    await expect(svc.saveOffer(String(CAND), dto, hr(['offer_letters']))).rejects.toThrow('Approve the onboarding');
    await userModel.updateOne({ _id: CAND }, { $set: { 'onboarding.status': 'approved' } });
    await expect(svc.saveOffer(String(CAND), { ...dto, fileUrl: 'not-a-url' }, hr(['offer_letters']))).rejects.toThrow('PDF');
    const s: any = await svc.saveOffer(String(CAND), { ...dto, number: 'UPL/HR/OL/2026/001' }, hr(['offer_letters']));
    expect(s.offerLetter).toMatchObject({ status: 'generated', designation: 'BDE', joiningDate: OFFER_JOINING });
  });

  it('reference numbers go up', async () => {
    const a = await svc.reserveNumber('offer', hr(['offer_letters']));
    const b = await svc.reserveNumber('offer', hr(['offer_letters']));
    expect(a.number).toMatch(/^UPL\/HR\/OL\/\d{4}\/001$/);
    expect(b.number).toMatch(/\/002$/);
  });

  let token = '';
  it('send → public link, offer letter filed in documents', async () => {
    const r: any = await svc.sendOffer(String(CAND), hr(['offer_letters']), undefined, 'https://crm.test');
    expect(r.offerLetter.status).toBe('sent');
    expect(r.link).toMatch(/^https:\/\/crm\.test\/offer-letter\/[a-f0-9]{48}$/);
    token = r.link.split('/').pop();
    expect(mails.find((m) => m.kind === 'offer')?.data.fileUrl).toBe(PDF);
    expect(await docModel.countDocuments({ employeeId: CAND, type: 'offer_letter' })).toBe(1);
    const pub: any = await svc.publicOffer(token);
    expect(pub).toMatchObject({ name: 'Riya Sharma', status: 'sent', fileUrl: PDF });
  });

  it('decline needs a reason; accept notifies only people with hr:offer_notifications (and admins)', async () => {
    await expect(svc.respond(token, { accept: false })).rejects.toThrow('why');
    const r: any = await svc.respond(token, { accept: true });
    expect(r.status).toBe('accepted');
    await expect(svc.respond(token, { accept: false, reason: 'x' })).rejects.toThrow('already responded');
    const ids = notes.flatMap((n) => n.recipients.userIds);
    expect(ids).toEqual(expect.arrayContaining([String(NOTIFY), String(ADMIN)]));
    expect(ids).not.toContain(String(OTHER));
    expect(ids).not.toContain(String(HR));
    expect(notes.find((n) => n.recipients.userIds.includes(String(ADMIN))).metadata.redirectUrl).toBe('/admin/users');
  });

  it('approve account → activate on the joining day: company email becomes the CRM login, password = FirstName@first 4 phone digits', async () => {
    const creds = { companyEmail: 'r@upskillab.com', companyEmailPassword: 'p' };
    await expect(svc.activateJoining(String(CAND), creds, hr(['joining']))).rejects.toThrow('Approve the account');
    const a: any = await svc.approveAccount(String(CAND), {}, hr(['offer_letters']));
    expect(a.joining.status).toBe('ready');
    await expect(svc.activateJoining(String(CAND), { ...creds, companyEmail: 'bad' }, hr(['joining']))).rejects.toThrow('company email');
    await expect(svc.activateJoining(String(CAND), creds, hr(['offer_letters']))).rejects.toThrow('activate');
    // someone else already logs in with that email
    await expect(svc.activateJoining(String(CAND), { ...creds, companyEmail: 'O@x.com' }, hr(['joining']))).rejects.toThrow('already the CRM login of Other');

    const r: any = await svc.activateJoining(
      String(CAND),
      { joinedOn: '2026-12-15', companyEmail: 'R@Upskillab.com', companyEmailPassword: 'Mail#1', mailLoginUrl: 'https://mail.test', crmLoginUrl: 'https://crm.test/login' },
      hr(['joining']),
    );
    expect(r.emailSent).toBe(true);
    expect(r.sentTo).toBe('riya@x.com');
    const u: any = await userModel.findById(CAND).lean();
    expect(u).toMatchObject({ status: 'active', isDashboardEnabled: true, email: 'r@upskillab.com' });
    expect(u.joining).toMatchObject({ status: 'joined', joinedOn: '2026-12-15', companyEmail: 'r@upskillab.com', personalEmail: 'riya@x.com' });
    const profile: any = await mongoose.connection.db!.collection('profiles').findOne({ userId: CAND });
    expect(profile.statutoryDetails.dateOfJoining).toBe('2026-12-15');
    const mail = mails.filter((m) => m.kind === 'credentials').pop()!;
    expect(mail.to).toBe('riya@x.com'); // personal email, not the new company email
    expect(mail.data).toMatchObject({ companyEmail: 'r@upskillab.com', companyEmailPassword: 'Mail#1', mailLoginUrl: 'https://mail.test', crmLoginUrl: 'https://crm.test/login' });
    expect(mail.data.crmPassword).toBe('Riya@9999');
    expect(await bcrypt.compare(mail.data.crmPassword, u.password)).toBe(true);

    // sending again: still to the personal email, password reset to the same rule
    const again: any = await svc.activateJoining(String(CAND), { companyEmail: 'r@upskillab.com', companyEmailPassword: 'Mail#1', resendOnly: true }, hr(['joining']));
    expect(again.sentTo).toBe('riya@x.com');
    const mail2 = mails.filter((m) => m.kind === 'credentials').pop()!;
    expect(mail2.data.crmPassword).toBe('Riya@9999');
    const u2: any = await userModel.findById(CAND).lean();
    expect(await bcrypt.compare(mail2.data.crmPassword, u2.password)).toBe(true);
  });

  it('promotion letter is saved to Employee Documents and emailed', async () => {
    await expect(svc.promotion(String(CAND), { fileUrl: PDF, newDesignation: 'Senior BDE', effectiveDate: '2027-04-01' }, hr(['offer_letters']))).rejects.toThrow('promotion');
    const r: any = await svc.promotion(String(CAND), { fileUrl: PDF, newDesignation: 'Senior BDE', previousDesignation: 'BDE', effectiveDate: '2027-04-01', send: true }, hr(['promotion_letters']));
    expect(r.emailSent).toBe(true);
    expect(r.document).toMatchObject({ type: 'promotion_letter', title: 'Promotion Letter – Senior BDE' });
  });

  it('relieving letter only for approved exits; stored on the exit', async () => {
    const exit = await exitModel.create({ employeeId: CAND, reasonCategory: 'Other', reason: 'x', requestedLastWorkingDay: new Date('2027-06-30'), status: 'pending' });
    await expect(svc.relieving(String(exit._id), { fileUrl: PDF }, hr(['relieving_letters']))).rejects.toThrow('approved exits');
    await exitModel.updateOne({ _id: exit._id }, { $set: { status: 'approved', lastWorkingDay: new Date('2027-06-30') } });
    await expect(svc.relieving(String(exit._id), { fileUrl: PDF }, hr(['approve_exit']))).rejects.toThrow('relieving');
    const r: any = await svc.relieving(String(exit._id), { fileUrl: PDF, number: 'UPL/HR/RL/2027/001', send: true }, hr(['relieving_letters']));
    expect(r.emailSent).toBe(true);
    expect(r.relievingLetter).toMatchObject({ fileUrl: PDF, number: 'UPL/HR/RL/2027/001' });
    expect(r.relievingLetter.sentAt).toBeTruthy();
    expect(await docModel.countDocuments({ employeeId: CAND, type: 'relieving_letter' })).toBe(1);
  });
});

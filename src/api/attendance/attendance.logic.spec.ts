/**
 * Attendance day decision against an in-memory MongoDB: week off / holiday
 * comp off, approved vs pending leave, revoked leave days, the sandwich leave
 * policy, days changed by hand and the absent mail. KRA, holidays, leaves,
 * leave balance and mail are stubbed.
 */
import mongoose, { Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Attendance, AttendanceSchema, AttendanceStatus } from 'src/schema/attendance.schema';
import { User, UserSchema } from 'src/schema/user.schema';
import { Profile, ProfileSchema } from 'src/schema/profile.schema';
import { LeaveRevokeStatus, LeaveStatus } from 'src/schema/leave.schema';
import { AttendanceData } from './attendance.data';
import { AttendanceLogic } from './attendance.logic';

jest.setTimeout(120000);

let mongo: MongoMemoryServer;
let attendanceModel: Model<any>;
let userModel: Model<any>;
let profileModel: Model<any>;
let logic: AttendanceLogic;

const EMP = new Types.ObjectId();
const LEFT = new Types.ObjectId(); // resigned employee
const ADMIN = new Types.ObjectId();

const key = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
const day = (y: number, m: number, d: number) => new Date(y, m - 1, d);
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

// A past week: Sunday and the days around it.
const SUN = (() => {
  const d = day(2026, 11, 8);
  while (d.getDay() !== 0) d.setDate(d.getDate() + 1);
  return d;
})();
const SAT = addDays(SUN, -1);
const MON = addDays(SUN, 1);
const TUE = addDays(SUN, 2);
const WED = addDays(SUN, 3);
const THU = addDays(SUN, 4);

/* ---------------- stubs ---------------- */
let kraByDay: Record<string, any> = {};
let holidays: Record<string, any> = {};
let leaves: any[] = [];

const kra = (status: string, appliedCriteria = status === 'absent' ? 'none' : 'Full Day') => ({
  status,
  appliedCriteria,
  reason: status === 'absent' ? 'No level met – Full Day needs AC 3/40' : `${appliedCriteria} criteria met`,
  levels: [{ name: 'Full Day', status: 'present', met: status === 'present', criteria: [{ label: 'Answered Calls', min: 40, actual: status === 'present' ? 45 : 3, met: status === 'present' }] }],
});
const kraLogic: any = {
  compareByUser: jest.fn(async (_u: string, d: Date) => kraByDay[key(d)] || { ...kra('absent'), appliedCriteria: 'none' }),
};
const holidayLogic: any = {
  isHoliday: jest.fn(async (d: Date) => holidays[key(d)] || null),
  findAll: jest.fn(async () => Object.values(holidays)),
  notPublicBetween: jest.fn(async () => []),
};
const leaveData: any = {
  findByUserInRange: jest.fn(async (_u: string, start: Date, end: Date, opts: any) =>
    leaves.filter(
      (l) => l.leaveFrom <= end && (l.leaveTo || l.leaveFrom) >= start && (!opts?.statuses || opts.statuses.includes(l.status)),
    ),
  ),
};
const balance: any = { adjustCompOff: jest.fn(async () => ({})) };
const email: any = { sendMail: jest.fn(async () => true) };

const rec = (d: Date) => attendanceModel.findOne({ userId: EMP, date: d }).lean<any>();
const put = (d: Date, fields: any) =>
  attendanceModel.collection.insertOne({ userId: EMP, date: d, loginTime: d, workHours: 0, ...fields });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  attendanceModel = mongoose.model(Attendance.name, AttendanceSchema) as any;
  userModel = mongoose.model(User.name, UserSchema) as any;
  profileModel = mongoose.model(Profile.name, ProfileSchema) as any;
  await userModel.collection.insertMany([
    { _id: EMP, name: 'Riya', email: 'riya@test.local', status: 'active', isBlocked: false, createdAt: day(2026, 1, 1) },
    { _id: LEFT, name: 'Old', email: 'old@test.local', status: 'resigned', isBlocked: false, createdAt: day(2026, 1, 1) },
    { _id: ADMIN, name: 'Admin', email: 'admin@test.local', status: 'active', isBlocked: false },
  ]);
  await profileModel.collection.insertMany([{ userId: EMP }, { userId: LEFT }]);
  const data = new AttendanceData(attendanceModel as any, { findActiveByAttendanceIds: async () => [] } as any);
  logic = new AttendanceLogic(data, kraLogic, {} as any, leaveData, holidayLogic, balance, email, userModel as any, profileModel as any);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await attendanceModel.deleteMany({});
  kraByDay = {};
  holidays = {};
  leaves = [];
  jest.clearAllMocks();
});

describe('week off / holiday and comp off', () => {
  it('a Sunday without login is a week off', async () => {
    await logic.decideDay(String(EMP), SUN);
    expect(await rec(SUN)).toMatchObject({ status: AttendanceStatus.WEEK_OFF, dayType: 'week_off', compOff: false });
    expect(kraLogic.compareByUser).not.toHaveBeenCalled();
  });

  it('working a Sunday with the KRA complete = present + comp off, credited once and taken back if it no longer qualifies', async () => {
    await put(SUN, { status: 'week_off', loggedIn: true, loginTime: new Date(SUN.getTime() + 10 * 3600e3) });
    kraByDay[key(SUN)] = kra('present');

    await logic.decideDay(String(EMP), SUN);
    await logic.decideDay(String(EMP), SUN); // again: no second credit
    expect(await rec(SUN)).toMatchObject({ status: 'present', dayType: 'week_off', compOff: true, compOffCredited: true });
    expect(balance.adjustCompOff).toHaveBeenCalledTimes(1);
    expect(balance.adjustCompOff).toHaveBeenCalledWith(String(EMP), 1);

    kraByDay[key(SUN)] = kra('half_day', 'Half Day'); // KRA not complete any more
    await logic.decideDay(String(EMP), SUN);
    expect(await rec(SUN)).toMatchObject({ status: 'week_off', compOff: false, compOffCredited: false });
    expect(balance.adjustCompOff).toHaveBeenLastCalledWith(String(EMP), -1);
  });

  it('a holiday shows its name and reason; worked with KRA complete = comp off', async () => {
    holidays[key(TUE)] = { _id: new Types.ObjectId(), name: 'Diwali', description: 'Festival', date: TUE };
    await logic.decideDay(String(EMP), TUE);
    expect(await rec(TUE)).toMatchObject({ status: 'holiday', reason: 'Diwali – Festival', kraResult: { source: 'holiday', holidayName: 'Diwali' } });

    await attendanceModel.updateOne({ userId: EMP, date: TUE }, { $set: { loggedIn: true } });
    kraByDay[key(TUE)] = kra('present');
    await logic.decideDay(String(EMP), TUE);
    expect(await rec(TUE)).toMatchObject({ status: 'present', dayType: 'holiday', compOff: true, kraResult: { source: 'comp_off', holidayName: 'Diwali' } });
  });

  it('a role without KRA levels earns no comp off', async () => {
    await put(SUN, { status: 'week_off', loggedIn: true });
    kraByDay[key(SUN)] = { ...kra('present'), appliedCriteria: 'none' };
    await logic.decideDay(String(EMP), SUN);
    expect(await rec(SUN)).toMatchObject({ status: 'week_off', compOff: false });
    expect(balance.adjustCompOff).not.toHaveBeenCalled();
  });
});

describe('leave days', () => {
  it('approved leave = leave with its type; pending leave + no login = absent (KRA) with the pending note', async () => {
    leaves = [
      { _id: new Types.ObjectId(), leaveType: 'EL', status: LeaveStatus.APPROVED, leaveFrom: MON, leaveTo: MON },
      { _id: new Types.ObjectId(), leaveType: 'CL', status: LeaveStatus.PENDING, leaveFrom: TUE, leaveTo: TUE },
    ];
    await logic.decideDay(String(EMP), MON);
    await logic.decideDay(String(EMP), TUE);
    expect(await rec(MON)).toMatchObject({ status: 'leave', leaveType: 'EL', kraResult: { source: 'leave', leaveStatus: 'approved' } });
    const tue = await rec(TUE);
    expect(tue).toMatchObject({ status: 'absent', kraResult: { leave: { leaveStatus: 'pending', leaveType: 'CL' } } });
    expect(tue.reason).toContain('Not logged in');
    expect(tue.reason).toContain('pending approval');
    expect(tue.leaveType).toBeUndefined();
  });

  it('a revoked (approved) leave day follows the work done', async () => {
    leaves = [
      {
        _id: new Types.ObjectId(),
        leaveType: 'CL',
        status: LeaveStatus.APPROVED,
        leaveFrom: MON,
        leaveTo: TUE,
        revocations: [{ _id: new Types.ObjectId(), date: TUE, status: LeaveRevokeStatus.APPROVED, reason: 'came to work' }],
      },
    ];
    kraByDay[key(TUE)] = kra('present');
    await logic.decideDay(String(EMP), MON);
    await logic.decideDay(String(EMP), TUE);
    expect(await rec(MON)).toMatchObject({ status: 'leave', leaveType: 'CL' });
    const tue = await rec(TUE);
    expect(tue).toMatchObject({ status: 'present', kraResult: { revokedLeave: { leaveType: 'CL' } } });
    expect(tue.reason).toContain('Leave revoked');
  });

  it('a day changed by hand is kept', async () => {
    await put(MON, { status: 'present', statusChangedBy: ADMIN, reason: 'approved request' });
    await logic.decideDay(String(EMP), MON);
    expect(await rec(MON)).toMatchObject({ status: 'present', reason: 'approved request' });
    expect(kraLogic.compareByUser).not.toHaveBeenCalled();
  });
});

describe('sandwich leave policy', () => {
  it('absent before and after a week off: the Sunday counts as absent; undone when an absent day is changed to present', async () => {
    await put(SAT, { status: 'absent', reason: 'KRA' });
    await put(SUN, { status: 'week_off', reason: 'Week off (Sunday)', kraResult: { source: 'week_off' } });
    await put(MON, { status: 'absent', reason: 'KRA' });

    await logic.applySandwich(String(EMP), SAT, MON);
    const sun = await rec(SUN);
    expect(sun).toMatchObject({ status: 'absent', kraResult: { source: 'sandwich', original: { status: 'week_off' } } });
    expect(sun.reason).toContain('Sandwich leave policy');

    // Monday approved as present → Sunday is a week off again.
    const mon = await rec(MON);
    await logic.changeStatus(String(mon._id), { status: 'present', remark: 'worked' } as any, String(ADMIN));
    expect(await rec(SUN)).toMatchObject({ status: 'week_off', reason: 'Week off (Sunday)', kraResult: { source: 'week_off' } });
  });

  it('a run of holiday + week off + leave days between two absences is all absent (leave type removed)', async () => {
    await put(addDays(SAT, -1), { status: 'absent' }); // Friday
    await put(SAT, { status: 'holiday', reason: 'Holi' });
    await put(SUN, { status: 'week_off' });
    await put(MON, { status: 'leave', leaveType: 'CL' });
    await put(TUE, { status: 'absent' });

    await logic.applySandwich(String(EMP), SAT, TUE);
    for (const d of [SAT, SUN, MON]) {
      const r = await rec(d);
      expect(r.status).toBe('absent');
      expect(r.kraResult.source).toBe('sandwich');
      expect(r.leaveType).toBeUndefined();
    }
    expect((await rec(MON)).kraResult.original).toMatchObject({ status: 'leave', leaveType: 'CL' });
  });

  it('only one side absent: no sandwich', async () => {
    await put(SAT, { status: 'absent' });
    await put(SUN, { status: 'week_off' });
    await put(MON, { status: 'present' });
    await logic.applySandwich(String(EMP), SAT, MON);
    expect((await rec(SUN)).status).toBe('week_off');
  });

  it('logged in but absent on KRA (before or after): no sandwich', async () => {
    await put(SAT, { status: 'absent', reason: 'No level met', loggedIn: true, loginTime: new Date(SAT.getTime() + 10 * 3600e3) });
    await put(SUN, { status: 'week_off' });
    await put(MON, { status: 'absent', reason: 'Not logged in' });
    await logic.applySandwich(String(EMP), SAT, MON);
    expect((await rec(SUN)).status).toBe('week_off');
  });

  it('onlyWithin: off days outside the re-run window are not touched', async () => {
    await put(SAT, { status: 'absent' });
    await put(SUN, { status: 'week_off' });
    await put(MON, { status: 'absent' });
    await logic.applySandwich(String(EMP), MON, MON, { onlyWithin: true });
    expect((await rec(SUN)).status).toBe('week_off');
    await logic.applySandwich(String(EMP), SUN, MON, { onlyWithin: true });
    expect((await rec(SUN)).status).toBe('absent');
  });

  it('a pending-leave absence on both sides also sandwiches (unapproved leave)', async () => {
    leaves = [{ _id: new Types.ObjectId(), leaveType: 'CL', status: LeaveStatus.PENDING, leaveFrom: SAT, leaveTo: MON }];
    await logic.redecideRange(String(EMP), SAT, MON);
    expect((await rec(SAT)).status).toBe('absent');
    expect((await rec(MON)).status).toBe('absent');
    expect(await rec(SUN)).toMatchObject({ status: 'absent', kraResult: { source: 'sandwich' } });
  });
});

describe('absent mail and working employees', () => {
  it('mails the employee once per absent day with the reason (only when notify is on)', async () => {
    await logic.decideDay(String(EMP), WED); // no notify
    expect(email.sendMail).not.toHaveBeenCalled();

    await logic.decideDay(String(EMP), THU, { notify: true });
    await logic.decideDay(String(EMP), THU, { notify: true });
    expect(email.sendMail).toHaveBeenCalledTimes(1);
    const [to, subject, html] = email.sendMail.mock.calls[0];
    expect(to).toBe('riya@test.local');
    expect(subject).toContain('absent');
    expect(html).toContain('No level met');
    expect((await rec(THU)).absentMailSentAt).toBeTruthy();
  });

  it('inactive / resigned employees are left out of attendance runs', async () => {
    const list = await logic.workingEmployees();
    expect(list.map((e) => e.userId)).toEqual([String(EMP)]); // ADMIN has no profile, LEFT resigned
  });
});

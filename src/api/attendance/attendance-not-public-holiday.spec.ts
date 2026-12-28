/**
 * "Not a public Holiday": not logged in → holiday, counted (5 a year);
 * logged in → ordinary working day, not counted; the 6th not logged in →
 * absent. Other holiday types are never limited. KRA, holidays, leaves,
 * leave balance and mail are stubbed; attendance runs on an in-memory MongoDB.
 */
import mongoose, { Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Attendance, AttendanceSchema, AttendanceStatus } from 'src/schema/attendance.schema';
import { User, UserSchema } from 'src/schema/user.schema';
import { Profile, ProfileSchema } from 'src/schema/profile.schema';
import { AttendanceData } from './attendance.data';
import { AttendanceLogic } from './attendance.logic';

jest.setTimeout(120000);

let mongo: MongoMemoryServer;
let attendanceModel: Model<any>;
let logic: AttendanceLogic;

const EMP = new Types.ObjectId();
const key = (d: Date) => d.getTime();
const day = (m: number, d: number) => new Date(2026, m - 1, d);

let holidays: Record<number, any> = {};
const hol = (d: Date, type: string, name = `H${d.getDate()}/${d.getMonth() + 1}`) =>
  (holidays[key(d)] = { _id: new Types.ObjectId(), name, date: d, type, isActive: true });

const kraLogic: any = {
  compareByUser: jest.fn(async () => ({ status: 'absent', appliedCriteria: 'none', reason: 'No level met' })),
};
const holidayLogic: any = {
  isHoliday: jest.fn(async (d: Date) => holidays[key(d)] || null),
  findAll: jest.fn(async () => Object.values(holidays)),
  notPublicBetween: jest.fn(async (from: Date, to: Date) =>
    Object.values(holidays)
      .filter((h: any) => h.type === 'not_public' && h.date >= from && h.date < to)
      .sort((a: any, b: any) => a.date - b.date),
  ),
};
const leaveData: any = { findByUserInRange: jest.fn(async () => []) };

const rec = (d: Date) => attendanceModel.findOne({ userId: EMP, date: d }).lean<any>();
const login = (d: Date) =>
  attendanceModel.collection.insertOne({
    userId: EMP, date: d, loggedIn: true, loginTime: new Date(d.getTime() + 10 * 3600e3), status: 'logged_in', workHours: 0,
  });

// Weekdays (no Sundays) of 2026.
const D = [day(1, 26), day(3, 3), day(3, 20), day(4, 14), day(8, 14), day(9, 15), day(10, 20), day(11, 10)];

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  attendanceModel = mongoose.model(Attendance.name, AttendanceSchema) as any;
  const userModel = mongoose.model(User.name, UserSchema) as any;
  const profileModel = mongoose.model(Profile.name, ProfileSchema) as any;
  const data = new AttendanceData(attendanceModel as any, { findActiveByAttendanceIds: async () => [] } as any);
  logic = new AttendanceLogic(
    data, kraLogic, {} as any, leaveData, holidayLogic,
    { adjustCompOff: jest.fn(async () => ({})) } as any, { sendMail: jest.fn(async () => true) } as any,
    userModel, profileModel,
  );
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await attendanceModel.deleteMany({});
  holidays = {};
  jest.clearAllMocks();
});

it('not logged in on 5 of them = holiday (counted); the 6th = absent with the reason', async () => {
  D.slice(0, 6).forEach((d) => hol(d, 'not_public'));
  for (const d of D.slice(0, 6)) await logic.decideDay(String(EMP), d);

  for (let i = 0; i < 5; i++) {
    expect(await rec(D[i])).toMatchObject({
      status: AttendanceStatus.HOLIDAY,
      kraResult: { source: 'holiday', holidayType: 'not_public', notPublicUsed: i + 1, notPublicLimit: 5 },
    });
  }
  const sixth = await rec(D[5]);
  expect(sixth).toMatchObject({ status: AttendanceStatus.ABSENT, kraResult: { source: 'not_public_limit', notPublicUsed: 5 } });
  expect(sixth.reason).toMatch(/limit of 5 already used/);
});

it('a login on one is a working day and is not counted', async () => {
  D.slice(0, 7).forEach((d) => hol(d, 'not_public'));
  await login(D[1]);
  for (const d of D.slice(0, 7)) await logic.decideDay(String(EMP), d);

  const worked = await rec(D[1]);
  expect(worked.status).not.toBe(AttendanceStatus.HOLIDAY);
  expect(worked.reason).toMatch(/logged in, counted as a working day/);
  // 6 not logged in: 5 counted, then absent.
  expect((await rec(D[5])).status).toBe(AttendanceStatus.HOLIDAY);
  expect((await rec(D[6])).status).toBe(AttendanceStatus.ABSENT);
});

it('national / regional / government holidays are never limited', async () => {
  D.forEach((d, i) => hol(d, ['national', 'regional', 'government', undefined][i % 4] as any));
  for (const d of D) await logic.decideDay(String(EMP), d);
  for (const d of D) expect((await rec(d)).status).toBe(AttendanceStatus.HOLIDAY);
  expect(holidayLogic.notPublicBetween).not.toHaveBeenCalled();
});

it('the calendar shows the count and why a day cannot be taken', async () => {
  D.slice(0, 6).forEach((d) => hol(d, 'not_public'));
  for (const d of D.slice(0, 5)) await logic.decideDay(String(EMP), d);
  const summary = await logic.notPublicSummary(String(EMP), 2026);
  expect(summary).toMatchObject({ limit: 5, used: 5, remaining: 0, limitReached: true, totalInYear: 6 });

  const state = (logic as any).notPublicDayState({ date: new Date(2099, 0, 5) }, summary);
  expect(state.state).toBe('limit_reached');
  expect(state.message).toMatch(/can't take this holiday/);
  const open = (logic as any).notPublicDayState({ date: new Date(2099, 0, 5) }, { ...summary, used: 2, limitReached: false });
  expect(open).toMatchObject({ state: 'available' });
  expect(open.message).toBe('2 / 5 used this year.');
});

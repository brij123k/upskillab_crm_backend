/**
 * Attendance requests (recheck) against an in-memory MongoDB: approve marks
 * the day and closes the request, reject keeps the day and records the
 * reason, and a day changed directly by admin / HR answers its pending
 * request – so nothing stays "pending" on the calendar.
 */
import mongoose, { Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Attendance, AttendanceSchema } from 'src/schema/attendance.schema';
import {
  AttendanceRecheckRequest,
  AttendanceRecheckRequestSchema,
} from 'src/schema/attendance-recheck-request.schema';
import { User, UserSchema } from 'src/schema/user.schema';
import { AttendanceData } from './attendance.data';
import { AttendanceRecheckData } from './attendance-recheck.data';
import { AttendanceRecheckLogic } from './attendance-recheck.logic';
import { AttendanceLogic } from './attendance.logic';
import { AttendanceRecheckAction } from 'src/dto/attendance/review-recheck-request.dto';

jest.setTimeout(120000);

let mongo: MongoMemoryServer;
let attendanceModel: Model<any>;
let recheckModel: Model<any>;
let data: AttendanceData;
let recheck: AttendanceRecheckLogic;
let attendanceLogic: AttendanceLogic;
const sandwich = jest.fn(async () => undefined);

const EMP = new Types.ObjectId();
const ADMIN = new Types.ObjectId();
const day = (d: number) => new Date(2026, 11, d);

const absentDay = async (d: number) =>
  attendanceModel.create({ userId: EMP, date: day(d), loginTime: day(d), workHours: 0, status: 'absent' });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  attendanceModel = mongoose.model(Attendance.name, AttendanceSchema) as any;
  recheckModel = mongoose.model(AttendanceRecheckRequest.name, AttendanceRecheckRequestSchema) as any;
  const users = mongoose.model(User.name, UserSchema);
  await users.collection.insertMany([
    { _id: EMP, name: 'Harsh', email: 'harsh@test.local', employeeId: 106381 },
    { _id: ADMIN, name: 'Admin', email: 'admin@test.local' },
  ]);
  const recheckData = new AttendanceRecheckData(recheckModel as any);
  data = new AttendanceData(attendanceModel as any, recheckData);
  attendanceLogic = new AttendanceLogic(data, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, users as any, {} as any);
  // The sandwich re-check is covered by attendance.logic.spec; here only that it is asked for.
  (attendanceLogic as any).applySandwich = sandwich;
  recheck = new AttendanceRecheckLogic(recheckData, data, attendanceLogic);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const ask = (attendanceId: string, reason = 'please recheck') =>
  recheck.createRequest(attendanceId, String(EMP), { requestedStatus: 'present', requestReason: reason } as any);

it('approve marks the requested status and closes the request', async () => {
  const att = await absentDay(7);
  const req: any = await ask(String(att._id));

  const reviewed: any = await recheck.reviewRequest(String(req._id), String(ADMIN), {
    action: AttendanceRecheckAction.APPROVE,
  });

  expect(reviewed.status).toBe('completed');
  expect(String(reviewed.reviewedBy?._id || reviewed.reviewedBy)).toBe(String(ADMIN));
  const after: any = await attendanceModel.findById(att._id).lean();
  expect(after.status).toBe('present');
  expect(String(after.statusChangedBy)).toBe(String(ADMIN));
  expect(sandwich).toHaveBeenCalled();

  // Nothing pending is left for the requests list.
  expect(await recheck.getAllRequests({ status: 'pending' })).toHaveLength(0);
  // A second click is refused, not applied twice.
  await expect(
    recheck.reviewRequest(String(req._id), String(ADMIN), { action: AttendanceRecheckAction.APPROVE }),
  ).rejects.toThrow('already been processed');
});

it('reject needs a reason, keeps the day and records why', async () => {
  const att = await absentDay(8);
  const req: any = await ask(String(att._id));

  await expect(
    recheck.reviewRequest(String(req._id), String(ADMIN), { action: AttendanceRecheckAction.REJECT }),
  ).rejects.toThrow('Rejection reason is required');

  const reviewed: any = await recheck.reviewRequest(String(req._id), String(ADMIN), {
    action: AttendanceRecheckAction.REJECT,
    remark: 'No calls that day',
  });
  expect(reviewed).toMatchObject({ status: 'rejected', rejectedReason: 'No calls that day' });
  expect(((await attendanceModel.findById(att._id).lean()) as any).status).toBe('absent');
  expect(await recheck.getAllRequests({ status: 'pending' })).toHaveLength(0);
});

it('marking the day directly (calendar) answers its pending request', async () => {
  const att = await absentDay(14);
  const req: any = await ask(String(att._id), 'crm connectivity was low');

  await attendanceLogic.changeStatus(String(att._id), { status: 'present', remark: 'checked' } as any, String(ADMIN));

  const closed: any = await recheckModel.findById(req._id).lean();
  expect(closed.status).toBe('completed');
  expect(closed.reviewRemark).toContain('present');
  expect(await recheck.getAllRequests({ status: 'pending' })).toHaveLength(0);
  // The calendar only flags pending requests: completed ones are not attached at all.
  expect(await (data as any).attendanceRecheckData.findActiveByAttendanceIds([String(att._id)])).toHaveLength(0);
});

it('approving one request also closes a duplicate pending request for the same day', async () => {
  const att = await absentDay(15);
  const first: any = await ask(String(att._id));
  // A second pending request for the same day (e.g. created before the duplicate check).
  const second: any = await recheckModel.create({
    attendanceId: att._id,
    requestedBy: EMP,
    requestedStatus: 'present',
    requestReason: 'again',
    status: 'pending',
  });

  await recheck.reviewRequest(String(first._id), String(ADMIN), { action: AttendanceRecheckAction.APPROVE });

  expect(((await recheckModel.findById(second._id).lean()) as any).status).toBe('completed');
  expect(await recheck.getAllRequests({ status: 'pending' })).toHaveLength(0);
});

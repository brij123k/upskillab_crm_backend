/**
 * Leave policies are one per role PER YEAR. Old databases still have a unique
 * index on roleId alone (roleId_1) that refuses a 2027 policy when the role
 * already has a 2026 one; LeaveLogic drops it on startup / on the first clash.
 */
import mongoose, { Model, Types } from 'mongoose';
import { Logger } from '@nestjs/common';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { LeavePolicy, LeavePolicySchema } from 'src/schema/leave-policy.schema';
// Not used here; its schema does not load under jest.
jest.mock('src/notifications/services/notification-engine.service', () => ({ NotificationEngineService: class {} }));
import { LeaveLogic } from './leave.logic';

let mongo: MongoMemoryServer;
let policies: Model<any>;
const roleId = new Types.ObjectId();

/** Just the parts of LeaveLogic that createPolicy / the index repair use. */
const logic = () => {
  const policyData = {
    create: (d: any) => policies.create(d),
    findByRoleAndYear: (r: string, year: number) => policies.findOne({ roleId: new Types.ObjectId(r), year }),
  };
  const self: any = Object.create(LeaveLogic.prototype);
  Object.assign(self, {
    leavePolicyModel: policies,
    policyData,
    roleModel: { findById: async () => ({ _id: roleId, name: 'BDA' }) },
    logger: new Logger('test'),
  });
  return self as LeaveLogic;
};

const dto = (year: number) => ({ roleId: String(roleId), year, monthlyCL: 1, monthlyEL: 1 }) as any;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  // No background index build: each test sets up the indexes itself.
  policies = mongoose.model(LeavePolicy.name, LeavePolicySchema.clone().set('autoIndex', false));
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await policies.collection.drop().catch(() => undefined);
  // The live database: a unique index on roleId only.
  await policies.collection.createIndex({ roleId: 1 }, { unique: true, name: 'roleId_1' });
  await policies.collection.insertOne({ roleId, year: 2026, monthlyCL: 1, monthlyEL: 1, isActive: true });
});

it('reproduces the clash: the old index refuses a second year', async () => {
  await expect(policies.collection.insertOne({ roleId, year: 2027 })).rejects.toMatchObject({ code: 11000 });
});

it('startup repair drops the legacy index; a 2027 policy can then be created', async () => {
  const l = logic();
  expect(await l.fixLeavePolicyIndexes()).toEqual(['roleId_1']);
  const indexes = await policies.collection.indexes();
  expect(indexes.find((ix: any) => ix.name === 'roleId_1')?.unique).toBeFalsy();
  expect(indexes.some((ix: any) => ix.key?.roleId === 1 && ix.key?.year === 1 && ix.unique)).toBe(true);

  const res: any = await l.createPolicy(dto(2027));
  expect(res.success).toBe(true);
  expect(await policies.countDocuments({ roleId })).toBe(2);
  // Running it again finds nothing to fix.
  expect(await l.fixLeavePolicyIndexes()).toEqual([]);
});

it('without the startup repair, createPolicy repairs on the clash and retries', async () => {
  const res: any = await logic().createPolicy(dto(2027));
  expect(res.data.year).toBe(2027);
  expect(await policies.countDocuments({ roleId })).toBe(2);
});

it('the same role + year is still refused with a clear message', async () => {
  const l = logic();
  await l.fixLeavePolicyIndexes();
  await expect(l.createPolicy(dto(2026))).rejects.toThrow('Leave policy already exists for BDA (2026)');
});

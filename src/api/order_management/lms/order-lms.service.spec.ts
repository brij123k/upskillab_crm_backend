/**
 * OrderLmsService against an in-memory MongoDB with the Upskillab API stubbed.
 */
import mongoose, { Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import axios from 'axios';
import {
  CreditStatus,
  Order,
  OrderSchema,
  OrderStatus,
} from 'src/schema/order_Management/order.schema';
import { User, UserSchema } from 'src/schema/user.schema';
import {
  UpskillabBatch,
  UpskillabBatchSchema,
} from 'src/schema/enrolled_leads/upskillab-catalog.schema';
import { OrderLmsService } from './order-lms.service';

jest.mock('axios', () => ({ __esModule: true, default: { request: jest.fn() } }));
jest.setTimeout(120000);

const request = (axios as any).request as jest.Mock;
let mongo: MongoMemoryServer;
let orderModel: Model<any>;
let userModel: Model<any>;
let batchModel: Model<any>;
let service: OrderLmsService;
const financialStub: any = {};
const ADMIN = new Types.ObjectId().toString();
const COUNSELLOR = new Types.ObjectId();

async function makeOrder(overrides: any = {}) {
  const doc = await orderModel.collection.insertOne({
    studentName: 'Aman Student',
    email: 'Aman@Example.com',
    mobile: '9876543210',
    courseName: 'Psychology',
    orderType: 'Admission',
    orderDate: new Date('2026-12-01'),
    counsellorId: COUNSELLOR,
    totalFee: 50000,
    discount: 5000,
    finalFee: 45000,
    GSTEnabled: false,
    GSTAmount: 0,
    status: OrderStatus.PARTIALLY_PAID,
    Approved: true,
    approvedAt: new Date('2026-12-02'),
    paymentSchemaVersion: 2,
    lumpsumPayments: [
      { amountReceived: 10000, paymentMode: 'UPI', paymentDate: new Date('2026-12-01'), status: 'Completed' },
    ],
    loans: [],
    subscriptions: [],
    credits: [
      { _id: new Types.ObjectId(), amount: 35000, dueDate: new Date('2027-01-01'), status: CreditStatus.PENDING },
    ],
    ...overrides,
  });
  return String(doc.insertedId);
}

beforeAll(async () => {
  process.env.UPSKILLAB_CRM_API_KEY = 'test-key';
  process.env.UPSKILLAB_API_URL = 'https://lms.test/';
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'lms_test' });
  orderModel = mongoose.models[Order.name] || mongoose.model(Order.name, OrderSchema);
  userModel = mongoose.models[User.name] || mongoose.model(User.name, UserSchema);
  batchModel = mongoose.models[UpskillabBatch.name] || mongoose.model(UpskillabBatch.name, UpskillabBatchSchema);
  service = new OrderLmsService(orderModel as any, userModel as any, batchModel as any, financialStub);
  service.onModuleInit();
  await userModel.collection.insertOne({ _id: COUNSELLOR, name: 'Riya BD', email: 'riya@crm.test', employeeId: 'E1', userName: 'riya' });
  await batchModel.create({ upskillabId: 'batch-1', batchCode: 'PSY-JAN', courseId: 'c1' });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  request.mockReset();
  await orderModel.deleteMany({});
});

describe('OrderLmsService', () => {
  it('registers the money-change hook on the financial service', () => {
    expect(typeof financialStub.onFinancialChange).toBe('function');
  });

  it('sends an approved order with student, amounts and payment lines', async () => {
    const id = await makeOrder();
    request.mockResolvedValueOnce({ data: { lmsOrderId: 'lms-1', status: 'PENDING', existingUser: false } });

    const res: any = await service.send(id, ADMIN, 'batch-1');

    expect(res.ok).toBe(true);
    const call = request.mock.calls[0][0];
    expect(call.method).toBe('post');
    expect(call.url).toBe('https://lms.test/external/crm/orders');
    expect(call.headers['x-api-key']).toBe('test-key');
    expect(call.data).toMatchObject({
      crmOrderId: id,
      name: 'Aman Student',
      email: 'aman@example.com',
      mobileNumber: '9876543210',
      lmsBatchId: 'batch-1',
      counsellorName: 'Riya BD',
      counsellorEmail: 'riya@crm.test',
      finalFee: 45000,
      amountReceived: 10000,
      discount: 5000,
    });
    expect(call.data.payments).toHaveLength(2);
    expect(call.data.payments[1]).toMatchObject({ source: 'Credit', amount: 35000, received: 0 });

    const saved: any = await orderModel.findById(id).lean();
    expect(saved.lms).toMatchObject({ status: 'sent', lmsOrderId: 'lms-1', batchCode: 'PSY-JAN', lastSyncedReceived: 10000 });
  });

  it('records a failure without throwing', async () => {
    const id = await makeOrder({ email: 'fail@example.com' });
    request.mockRejectedValueOnce({ response: { status: 409, data: { message: 'Email belongs to a non-student account' } } });

    const res: any = await service.send(id, ADMIN);

    expect(res.ok).toBe(false);
    expect(res.error).toContain('409');
    const saved: any = await orderModel.findById(id).lean();
    expect(saved.lms.status).toBe('failed');
    expect(saved.lms.error).toContain('non-student');
  });

  it('refuses an order that is not approved', async () => {
    const id = await makeOrder({ Approved: false });
    await expect(service.send(id, ADMIN)).rejects.toThrow(/Approve the order/);
    expect(request).not.toHaveBeenCalled();
  });

  it('pushes new amounts when a due is paid, and skips unlinked orders', async () => {
    const id = await makeOrder();
    request.mockResolvedValueOnce({ data: { lmsOrderId: 'lms-2', status: 'PENDING' } });
    await service.send(id, ADMIN);

    await orderModel.updateOne({ _id: id }, { $set: { 'credits.0.status': CreditStatus.PAID, 'credits.0.paymentDate': new Date() } });
    request.mockResolvedValueOnce({ data: { status: 'APPROVED' } });
    const res: any = await service.sync(id);

    expect(res.ok).toBe(true);
    const call = request.mock.calls[1][0];
    expect(call.method).toBe('patch');
    expect(call.url).toBe(`https://lms.test/external/crm/orders/${id}`);
    expect(call.data.amountReceived).toBe(45000);
    const saved: any = await orderModel.findById(id).lean();
    expect(saved.lms).toMatchObject({ lastSyncedReceived: 45000, lmsStatus: 'APPROVED' });

    const unlinked = await makeOrder({ email: 'other@example.com' });
    const skipped: any = await service.sync(unlinked);
    expect(skipped.skipped).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('the half-hourly job re-sends only orders that are behind', async () => {
    await orderModel.deleteMany({});
    const upToDate = await makeOrder();
    const behind = await makeOrder({ email: 'behind@example.com' });
    request.mockResolvedValue({ data: { lmsOrderId: 'x', status: 'PENDING' } });
    await service.send(upToDate, ADMIN);
    await service.send(behind, ADMIN);
    request.mockClear();

    await orderModel.updateOne(
      { _id: behind },
      { $push: { lumpsumPayments: { amountReceived: 5000, paymentMode: 'UPI', paymentDate: new Date(), status: 'Completed' } } },
    );
    await service.syncBehind();

    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0].url).toContain(behind);
    expect(request.mock.calls[0][0].data.amountReceived).toBe(15000);
  });
});

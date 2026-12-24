/**
 * Bulk email to enrolled students through the MongoDB queue (SMTP mocked),
 * against an in-memory MongoDB.
 */
import mongoose, { Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  EnrolledEmailCampaign,
  EnrolledEmailCampaignSchema,
  EnrolledEmailFile,
  EnrolledEmailFileSchema,
  EnrolledEmailJob,
  EnrolledEmailJobSchema,
} from 'src/schema/enrolled_leads/enrolled-email-campaign.schema';
import {
  EnrolledLeadHistory,
  EnrolledLeadHistorySchema,
} from 'src/schema/enrolled_leads/enrolled-lead-meta.schema';
import { User, UserSchema } from 'src/schema/user.schema';
import { EnrolledEmailService } from './enrolled-email.service';

const sent: any[] = [];
const transports: any[] = [];
const flakyCalls: Record<string, number> = {};
jest.mock('nodemailer', () => ({
  createTransport: (opts: any) => {
    transports.push(opts);
    return {
      sendMail: async (mail: any) => {
        const to = mail.to.address;
        if (to === 'bounce@example.com') {
          throw Object.assign(new Error('550 mailbox unavailable'), { responseCode: 550, response: '550 mailbox unavailable' });
        }
        if (to.startsWith('flaky')) {
          flakyCalls[to] = (flakyCalls[to] || 0) + 1;
          if (flakyCalls[to] === 1) {
            throw Object.assign(new Error('421 too many connections'), { responseCode: 421, response: '421 too many connections' });
          }
        }
        sent.push(mail);
        return { messageId: 'x' };
      },
      close: () => undefined,
    };
  },
}));

let mongo: MongoMemoryServer;
let campaigns: Model<any>;
let jobs: Model<any>;
let files: Model<any>;
let history: Model<any>;
let service: EnrolledEmailService;

const ADMIN = { userId: new Types.ObjectId().toString(), roleName: 'Admin', permissions: [{ module: '*', actions: ['*'] }] };
const BD = { userId: new Types.ObjectId().toString(), roleName: 'bd', permissions: [{ module: 'enrolled_leads', actions: ['update'] }] };

const oid = () => new Types.ObjectId();
const students = [
  { _id: oid(), fullName: 'Asha <Rao>', email: 'Asha@Example.com' },
  { _id: oid(), fullName: 'Bina', email: 'bounce@example.com' },
  { _id: oid(), fullName: 'Chirag', email: '' },
  { _id: oid(), username: 'dev', email: 'dev@example.com' },
  { _id: oid(), fullName: 'Asha again', email: 'asha@example.com' },
  { _id: oid(), fullName: 'Farah', email: 'flaky1@example.com' },
  { _id: oid(), fullName: 'Gita', email: 'gita@example.com' },
  { _id: oid(), fullName: 'Hari', email: 'hari@example.com' },
  { _id: oid(), fullName: 'Isha', email: 'isha@example.com' },
];
const S = (i: number) => String(students[i]._id);
const leadsStub: any = {
  findAccessibleForEmail: async (wanted: string[]) => students.filter((s) => wanted.includes(String(s._id))),
};

const mail = (ids: string[], extra: any = {}) => ({
  enrolledLeadIds: JSON.stringify(ids),
  senderId: 'default',
  subject: 'Hello {{name}}',
  html: '<p>Dear {{ name }},</p>',
  ...extra,
});

beforeAll(async () => {
  process.env.MAIL_HOST = 'smtp.test';
  process.env.MAIL_PORT = '465';
  process.env.MAIL_USER = 'info@upskillab.com';
  process.env.MAIL_PASS = 'secret';
  process.env.MAIL_FROM = '"CRM System <info@upskillab.com>"';
  process.env.MAIL_SENDERS = JSON.stringify([
    { email: 'support@upskillab.com', pass: 'p2', name: 'Upskillab Support', port: 587 },
    { email: 'broken', pass: 'x' },
  ]);
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  campaigns = mongoose.model(EnrolledEmailCampaign.name, EnrolledEmailCampaignSchema);
  jobs = mongoose.model(EnrolledEmailJob.name, EnrolledEmailJobSchema);
  files = mongoose.model(EnrolledEmailFile.name, EnrolledEmailFileSchema);
  history = mongoose.model(EnrolledLeadHistory.name, EnrolledLeadHistorySchema);
  const users = mongoose.model(User.name, UserSchema);
  await users.collection.insertMany([
    { _id: new Types.ObjectId(ADMIN.userId), name: 'Admin' },
    { _id: new Types.ObjectId(BD.userId), name: 'BD One' },
  ]);
  // The worker timer is not started (no onModuleInit): tests run the queue with drain().
  service = new EnrolledEmailService(campaigns as any, jobs as any, files as any, history as any, leadsStub);
});

afterAll(async () => {
  service.onModuleDestroy();
  delete process.env.MAIL_SENDERS;
  await mongoose.disconnect();
  await mongo.stop();
});

describe('bulk email to enrolled students (queue)', () => {
  it('lists the backend sender mailboxes without passwords', () => {
    const { senders, limits } = service.listSenders();
    expect(senders).toEqual([
      { id: 'default', email: 'info@upskillab.com', name: 'Upskillab' },
      { id: 'support@upskillab.com', email: 'support@upskillab.com', name: 'Upskillab Support' },
    ]);
    expect(JSON.stringify(senders)).not.toContain('secret');
    expect(limits.maxAttachments).toBe(10);
  });

  it('validates the mail before queueing', async () => {
    const base = mail([S(0)], { subject: 'Hi', html: '<p>Hello</p>' });
    await expect(service.send({ ...base, subject: ' ' }, [], ADMIN)).rejects.toThrow('Subject is required');
    await expect(service.send({ ...base, html: '<p> </p>' }, [], ADMIN)).rejects.toThrow('Write the mail');
    await expect(service.send({ ...base, enrolledLeadIds: '[]' }, [], ADMIN)).rejects.toThrow('Select at least one');
    await expect(service.send({ ...base, senderId: 'nobody@x.com' }, [], ADMIN)).rejects.toThrow('sender');
    await expect(service.send(mail([S(2)]), [], ADMIN)).rejects.toThrow('has an email address');
    const big = { originalname: 'big.pdf', mimetype: 'application/pdf', size: 11 * 1024 * 1024, buffer: Buffer.alloc(1) };
    await expect(service.send(base, [big], ADMIN)).rejects.toThrow('larger than 10 MB');
    expect(await jobs.countDocuments()).toBe(0);
  });

  it('queues one job per student, retries temporary errors, fails permanent ones, then closes the campaign', async () => {
    sent.length = 0;
    const png = Buffer.from('fake-png').toString('base64');
    const file = { originalname: 'brochure.pdf', mimetype: 'application/pdf', size: 4, buffer: Buffer.from('%PDF') };
    const campaign: any = await service.send(
      mail([0, 1, 2, 3, 4, 5].map(S), {
        senderId: 'support@upskillab.com',
        html: `<p>Dear {{ name }},</p><img src="data:image/png;base64,${png}" alt="banner">`,
      }),
      [file],
      BD,
    );
    // Queued, nothing sent yet; the reply does not carry the mail body.
    expect(campaign).toMatchObject({ status: 'SENDING', total: 6, recipients: 4, skipped: 2, inlineImages: 1, fromEmail: 'support@upskillab.com' });
    expect(campaign.html).toBeUndefined();
    expect(sent).toHaveLength(0);
    expect(await jobs.countDocuments({ campaignId: campaign._id, status: 'PENDING' })).toBe(4);
    expect(await files.countDocuments({ campaignId: campaign._id })).toBe(2);

    // First pass: asha + dev sent, bounce failed for good, flaky got 421 → back in the queue later.
    expect(await service.drain()).toBe(4);
    expect(sent.map((m) => m.to.address).sort()).toEqual(['asha@example.com', 'dev@example.com']);
    let c: any = await service.getCampaign(String(campaign._id), BD);
    expect(c).toMatchObject({ status: 'SENDING', sent: 2, failed: 1, queued: 1 });
    expect(c.failures).toEqual([expect.objectContaining({ email: 'bounce@example.com', error: expect.stringContaining('550') })]);
    const flaky: any = await jobs.findOne({ email: 'flaky1@example.com' }).lean();
    expect(flaky).toMatchObject({ status: 'PENDING', attempts: 1 });
    expect(flaky.runAt.getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect(await service.drain()).toBe(0); // not due yet

    // Retry time reached → sent; queue empty → campaign completed, files removed.
    await jobs.updateOne({ _id: flaky._id }, { $set: { runAt: new Date() } });
    expect(await service.drain()).toBe(1);
    c = await service.getCampaign(String(campaign._id), BD);
    expect(c).toMatchObject({ status: 'COMPLETED', sent: 3, failed: 1, queued: 0 });
    expect(c.finishedAt).toBeTruthy();
    expect(await files.countDocuments({ campaignId: campaign._id })).toBe(0);

    // Mail content: sender, {{name}}, inline image as CID, attachment.
    const asha = sent.find((m) => m.to.address === 'asha@example.com');
    expect(asha.from).toEqual({ name: 'Upskillab Support', address: 'support@upskillab.com' });
    expect(asha.subject).toBe('Hello Asha <Rao>');
    expect(asha.html).toContain('Dear Asha &lt;Rao&gt;,');
    expect(asha.html).not.toContain('data:image');
    const cid = /src="cid:([^"]+)"/.exec(asha.html)?.[1];
    expect(cid).toBeTruthy();
    expect(asha.attachments).toEqual([
      expect.objectContaining({ cid, contentType: 'image/png', content: Buffer.from('fake-png') }),
      expect.objectContaining({ filename: 'brochure.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF') }),
    ]);
    expect(sent.find((m) => m.to.address === 'dev@example.com').subject).toBe('Hello dev');
    expect(transports.some((t) => t.port === 587 && t.secure === false && t.auth.user === 'support@upskillab.com')).toBe(true);

    // History only on the students who got it.
    const h = await history.find({ actionType: 'email', 'changes.emailCampaignId': String(campaign._id) }).lean();
    expect(h.map((x: any) => String(x.enrolledLeadId)).sort()).toEqual([S(0), S(3), S(5)].sort());
    expect(h[0].note).toContain('Hello {{name}}');
    expect(String(h[0].actionBy)).toBe(BD.userId);
  });

  it('picks up mails left half-done by a stopped server', async () => {
    sent.length = 0;
    const campaign: any = await service.send(mail([S(6)]), [], ADMIN);
    // Simulate a crash mid-send: the job stays "processing" with an old lock.
    await jobs.updateOne(
      { campaignId: campaign._id },
      { $set: { status: 'PROCESSING', lockedAt: new Date(Date.now() - 10 * 60_000), lockedBy: 'dead-server' } },
    );
    expect(await service.drain()).toBe(0);
    expect(await service.recoverStale()).toBe(1);
    expect(await service.drain()).toBe(1);
    expect(sent.map((m) => m.to.address)).toEqual(['gita@example.com']);
    expect((await service.getCampaign(String(campaign._id), ADMIN)).status).toBe('COMPLETED');
  });

  it('a fresh lock is not taken over (another server is sending it)', async () => {
    const campaign: any = await service.send(mail([S(7)]), [], ADMIN);
    await jobs.updateOne({ campaignId: campaign._id }, { $set: { status: 'PROCESSING', lockedAt: new Date(), lockedBy: 'other' } });
    expect(await service.recoverStale()).toBe(0);
    expect(await service.drain()).toBe(0);
    await jobs.updateOne({ campaignId: campaign._id }, { $set: { status: 'PENDING' } });
    await service.drain();
  });

  it('stop drops the mails still in the queue', async () => {
    sent.length = 0;
    const campaign: any = await service.send(mail([S(7), S(8)]), [
      { originalname: 'a.txt', mimetype: 'text/plain', size: 1, buffer: Buffer.from('a') },
    ], BD);
    const other = { ...BD, userId: new Types.ObjectId().toString() };
    await expect(service.cancel(String(campaign._id), other)).rejects.toThrow('not found');

    const c: any = await service.cancel(String(campaign._id), BD);
    expect(c).toMatchObject({ status: 'CANCELLED', cancelled: 2, sent: 0, queued: 0 });
    expect(c.finishedAt).toBeTruthy();
    expect(await files.countDocuments({ campaignId: campaign._id })).toBe(0);
    expect(await service.drain()).toBe(0);
    expect(sent).toHaveLength(0);
    await expect(service.cancel(String(campaign._id), BD)).rejects.toThrow('not sending');
  });

  it('shows each user their own emails; admins see all', async () => {
    const mine = (await service.listCampaigns(BD)) as any[];
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((c) => String(c.createdBy?._id) === BD.userId)).toBe(true);
    expect(mine.every((c) => c.html === undefined)).toBe(true);
    const other = { ...BD, userId: new Types.ObjectId().toString() };
    expect(await service.listCampaigns(other)).toHaveLength(0);
    expect(((await service.listCampaigns(ADMIN)) as any[]).length).toBeGreaterThan(mine.length);
  });

  it('the worker sends queued mails on its own', async () => {
    sent.length = 0;
    process.env.BULK_MAIL_DELAY_MS = '0';
    (service as any).pausedUntil = 0; // the 421 earlier paused the queue for a minute
    service.onModuleInit();
    const campaign: any = await service.send(mail([S(8)]), [], ADMIN);
    for (let i = 0; i < 100 && !sent.length; i++) await new Promise((r) => setTimeout(r, 30));
    for (let i = 0; i < 100; i++) {
      if ((await campaigns.findById(campaign._id).lean() as any).status !== 'SENDING') break;
      await new Promise((r) => setTimeout(r, 30));
    }
    service.onModuleDestroy();
    delete process.env.BULK_MAIL_DELAY_MS;
    expect(sent.map((m) => m.to.address)).toEqual(['isha@example.com']);
    expect(((await campaigns.findById(campaign._id).lean()) as any).status).toBe('COMPLETED');
  }, 15000);
});

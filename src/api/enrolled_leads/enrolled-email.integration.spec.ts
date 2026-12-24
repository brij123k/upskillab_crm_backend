/**
 * Bulk email to enrolled students (SMTP mocked), against an in-memory MongoDB.
 */
import mongoose, { Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  EnrolledEmailCampaign,
  EnrolledEmailCampaignSchema,
} from 'src/schema/enrolled_leads/enrolled-email-campaign.schema';
import {
  EnrolledLeadHistory,
  EnrolledLeadHistorySchema,
} from 'src/schema/enrolled_leads/enrolled-lead-meta.schema';
import { User, UserSchema } from 'src/schema/user.schema';
import { EnrolledEmailService } from './enrolled-email.service';

const sent: any[] = [];
const transports: any[] = [];
jest.mock('nodemailer', () => ({
  createTransport: (opts: any) => {
    transports.push(opts);
    return {
      sendMail: async (mail: any) => {
        if (mail.to.address === 'bounce@example.com') throw new Error('550 mailbox unavailable');
        sent.push(mail);
        return { messageId: 'x' };
      },
    };
  },
}));

let mongo: MongoMemoryServer;
let campaigns: Model<any>;
let history: Model<any>;
let service: EnrolledEmailService;

const ADMIN = { userId: new Types.ObjectId().toString(), roleName: 'Admin', permissions: [{ module: '*', actions: ['*'] }] };
const BD = { userId: new Types.ObjectId().toString(), roleName: 'bd', permissions: [{ module: 'enrolled_leads', actions: ['update'] }] };

const ids = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
const students = [
  { _id: ids[0], fullName: 'Asha <Rao>', email: 'Asha@Example.com' },
  { _id: ids[1], fullName: 'Bina', email: 'bounce@example.com' },
  { _id: ids[2], fullName: 'Chirag', email: '' },
  { _id: ids[3], username: 'dev', email: 'dev@example.com' },
  { _id: ids[4], fullName: 'Asha again', email: 'asha@example.com' },
];
const leadsStub: any = {
  findAccessibleForEmail: async (wanted: string[]) =>
    students.filter((s) => wanted.includes(String(s._id))),
};

const waitDone = async (id: string) => {
  for (let i = 0; i < 100; i++) {
    const c: any = await campaigns.findById(id).lean();
    if (c.status !== 'SENDING') return c;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('campaign did not finish');
};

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
  history = mongoose.model(EnrolledLeadHistory.name, EnrolledLeadHistorySchema);
  mongoose.model(User.name, UserSchema);
  service = new EnrolledEmailService(campaigns as any, history as any, leadsStub);
});

afterAll(async () => {
  delete process.env.MAIL_SENDERS;
  await mongoose.disconnect();
  await mongo.stop();
});

describe('bulk email to enrolled students', () => {
  it('lists the backend sender mailboxes without passwords', () => {
    const { senders, limits } = service.listSenders();
    expect(senders).toEqual([
      { id: 'default', email: 'info@upskillab.com', name: 'Upskillab' },
      { id: 'support@upskillab.com', email: 'support@upskillab.com', name: 'Upskillab Support' },
    ]);
    expect(JSON.stringify(senders)).not.toContain('secret');
    expect(limits.maxAttachments).toBe(10);
  });

  it('validates the mail before sending', async () => {
    const base = { enrolledLeadIds: JSON.stringify([String(ids[0])]), senderId: 'default', subject: 'Hi', html: '<p>Hello</p>' };
    await expect(service.send({ ...base, subject: ' ' }, [], ADMIN)).rejects.toThrow('Subject is required');
    await expect(service.send({ ...base, html: '<p> </p>' }, [], ADMIN)).rejects.toThrow('Write the mail');
    await expect(service.send({ ...base, enrolledLeadIds: '[]' }, [], ADMIN)).rejects.toThrow('Select at least one');
    await expect(service.send({ ...base, senderId: 'nobody@x.com' }, [], ADMIN)).rejects.toThrow('sender');
    await expect(
      service.send({ ...base, enrolledLeadIds: JSON.stringify([String(ids[2])]) }, [], ADMIN),
    ).rejects.toThrow('has an email address');
    const big = { originalname: 'big.pdf', mimetype: 'application/pdf', size: 11 * 1024 * 1024, buffer: Buffer.alloc(1) };
    await expect(service.send(base, [big], ADMIN)).rejects.toThrow('larger than 10 MB');
  });

  it('sends one mail per student with inline images, attachments and {{name}}, in the background', async () => {
    sent.length = 0;
    const png = Buffer.from('fake-png').toString('base64');
    const file = { originalname: 'brochure.pdf', mimetype: 'application/pdf', size: 4, buffer: Buffer.from('%PDF') };
    const campaign: any = await service.send(
      {
        enrolledLeadIds: JSON.stringify(ids.map(String)),
        senderId: 'support@upskillab.com',
        subject: 'Hello {{name}}',
        html: `<p>Dear {{ name }},</p><img src="data:image/png;base64,${png}" alt="banner">`,
      },
      [file],
      BD,
    );
    expect(campaign.status).toBe('SENDING');
    expect(campaign).toMatchObject({ total: 5, recipients: 3, skipped: 2, fromEmail: 'support@upskillab.com', inlineImages: 1 });

    const done = await waitDone(String(campaign._id));
    expect(done).toMatchObject({ status: 'COMPLETED', sent: 2, failed: 1 });
    expect(done.failures).toEqual([expect.objectContaining({ email: 'bounce@example.com', error: expect.stringContaining('550') })]);

    expect(sent.map((m) => m.to.address).sort()).toEqual(['asha@example.com', 'dev@example.com']);
    const asha = sent.find((m) => m.to.address === 'asha@example.com');
    expect(asha.from).toEqual({ name: 'Upskillab Support', address: 'support@upskillab.com' });
    expect(asha.subject).toBe('Hello Asha <Rao>');
    expect(asha.html).toContain('Dear Asha &lt;Rao&gt;,');
    expect(asha.html).not.toContain('data:image');
    const cid = /src="cid:([^"]+)"/.exec(asha.html)?.[1];
    expect(cid).toBeTruthy();
    expect(asha.attachments).toEqual([
      expect.objectContaining({ cid, contentType: 'image/png', content: Buffer.from('fake-png') }),
      expect.objectContaining({ filename: 'brochure.pdf', contentType: 'application/pdf' }),
    ]);
    expect(sent.find((m) => m.to.address === 'dev@example.com').subject).toBe('Hello dev');
    expect(transports.some((t) => t.port === 587 && t.secure === false && t.auth.user === 'support@upskillab.com')).toBe(true);

    // History only on the students who got it.
    const h = await history.find({ actionType: 'email' }).lean();
    expect(h.map((x: any) => String(x.enrolledLeadId)).sort()).toEqual([String(ids[0]), String(ids[3])].sort());
    expect(h[0].note).toContain('Hello {{name}}');

    // The sender sees their own emails; another non-admin does not.
    expect((await service.listCampaigns(BD)).map((c: any) => String(c._id))).toContain(String(campaign._id));
    const other = { ...BD, userId: new Types.ObjectId().toString() };
    expect(await service.listCampaigns(other)).toHaveLength(0);
    await expect(service.getCampaign(String(campaign._id), other)).rejects.toThrow('not found');
    expect((await service.getCampaign(String(campaign._id), ADMIN)).sent).toBe(2);
  });
});

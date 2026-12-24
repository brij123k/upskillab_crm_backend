import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as nodemailer from 'nodemailer';
import { hostname } from 'os';
import { randomUUID } from 'crypto';
import {
  EnrolledEmailCampaign,
  EnrolledEmailFile,
  EnrolledEmailJob,
  EnrolledEmailJobStatus,
  EnrolledEmailStatus,
} from 'src/schema/enrolled_leads/enrolled-email-campaign.schema';
import {
  EnrolledLeadAction,
  EnrolledLeadHistory,
} from 'src/schema/enrolled_leads/enrolled-lead-meta.schema';
import { isAdminUser } from 'src/common/utils/has-permission.util';
import { EnrolledLeadService } from './enrolled-lead.service';

/** Limits for one bulk email. */
export const EMAIL_LIMITS = {
  maxRecipients: 1000,
  maxAttachments: 10,
  /** Per attached file / inline image. */
  maxFileBytes: 10 * 1024 * 1024,
  /** Attachments + inline images together (most mail servers refuse ~25 MB). */
  maxTotalBytes: 20 * 1024 * 1024,
  maxSubject: 200,
  /** The written mail with its inline images (base64). */
  maxHtmlChars: 15 * 1024 * 1024,
};

const num = (v: any, fallback: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min ? Math.min(n, max) : fallback;
};

/** Queue settings (env overrides). */
const QUEUE = {
  /** Mails sent at the same time by one server. */
  concurrency: () => num(process.env.BULK_MAIL_CONCURRENCY, 2, 1, 10),
  /** Pause after each mail, per sending slot (keeps under the SMTP rate limit). */
  delayMs: () => num(process.env.BULK_MAIL_DELAY_MS, 1000, 0, 60000),
  /** How often an idle worker looks for new jobs. */
  pollMs: 3000,
  /** Tries per mail for temporary errors (connection, 4xx). */
  maxAttempts: 3,
  /** Wait before the 2nd and 3rd try. */
  backoffMs: [60_000, 5 * 60_000],
  /** A job "processing" longer than this was left by a stopped server: queue it again. */
  staleLockMs: 5 * 60_000,
  /** The SMTP server said "slow down": pause the whole queue this long. */
  throttlePauseMs: 60_000,
  /** Campaign files cached in memory this long after their last use. */
  cacheTtlMs: 10 * 60_000,
};

const MAX_FAILURES_KEPT = 200;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface SenderConfig {
  id: string;
  email: string;
  name: string;
  host: string;
  port: number;
  user: string;
  pass: string;
}

export interface UploadedMailFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

interface CampaignContext {
  campaign: any;
  sender?: SenderConfig;
  attachments: { filename: string; content: Buffer; contentType?: string; cid?: string }[];
  usedAt: number;
}

const clean = (v: any) => String(v ?? '').trim().replace(/^["']|["']$/g, '');

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const ACTIVE_JOB = [EnrolledEmailJobStatus.PENDING, EnrolledEmailJobStatus.PROCESSING];

/**
 * Bulk email to selected enrolled students, through a MongoDB queue.
 *
 * Senders are the mailboxes the backend already sends from:
 * - the main account (MAIL_USER / MAIL_PASS on MAIL_HOST), always listed;
 * - optional extra mailboxes in MAIL_SENDERS, a JSON array:
 *   [{"email":"support@upskillab.com","pass":"…","name":"Upskillab Support","host"?:"…","port"?:465}]
 *
 * Queue: sending a mail stores the campaign, its files and one job per
 * student, then returns. A worker in every backend process takes jobs one at
 * a time (atomic claim, so two servers never send the same job), at most
 * BULK_MAIL_CONCURRENCY at once with BULK_MAIL_DELAY_MS between mails.
 * Temporary SMTP errors are retried with back-off; a "slow down" answer
 * pauses the queue; jobs left half-done by a restart are picked up again.
 * BULK_MAIL_WORKER=false turns the worker off in a process (the mails then
 * wait for another server).
 */
@Injectable()
export class EnrolledEmailService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EnrolledEmailService.name);
  private readonly transports = new Map<string, nodemailer.Transporter>();
  private readonly contexts = new Map<string, CampaignContext>();
  private readonly workerId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  private running = false;
  private active = 0;
  private pausedUntil = 0;
  private pollTimer?: NodeJS.Timeout;
  private maintenanceTimer?: NodeJS.Timeout;

  constructor(
    @InjectModel(EnrolledEmailCampaign.name)
    private readonly campaignModel: Model<EnrolledEmailCampaign>,
    @InjectModel(EnrolledEmailJob.name)
    private readonly jobModel: Model<EnrolledEmailJob>,
    @InjectModel(EnrolledEmailFile.name)
    private readonly fileModel: Model<EnrolledEmailFile>,
    @InjectModel(EnrolledLeadHistory.name)
    private readonly historyModel: Model<EnrolledLeadHistory>,
    private readonly leads: EnrolledLeadService,
  ) {}

  /* ---------------- worker lifecycle ---------------- */

  onModuleInit() {
    if (clean(process.env.BULK_MAIL_WORKER).toLowerCase() === 'false') {
      this.logger.warn('BULK_MAIL_WORKER=false – bulk emails queued here are sent by another server');
      return;
    }
    this.running = true;
    void this.recoverStale();
    this.maintenanceTimer = setInterval(() => {
      void this.recoverStale();
      this.evictContexts();
    }, 60_000);
    this.maintenanceTimer.unref?.();
    this.schedule(1000);
  }

  onModuleDestroy() {
    this.running = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
    this.transports.forEach((t) => t.close?.());
  }

  private schedule(ms: number) {
    if (!this.running) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => void this.pump(), ms);
    this.pollTimer.unref?.();
  }

  /** Start a sending slot for every free place (wakes up right after a new send). */
  private async pump() {
    if (!this.running) return;
    const wait = this.pausedUntil - Date.now();
    if (wait > 0) return this.schedule(wait);
    while (this.active < QUEUE.concurrency()) {
      this.active++;
      void this.slot().finally(() => this.active--);
    }
  }

  /** One sending slot: takes jobs until the queue is empty, then the poll takes over. */
  private async slot() {
    try {
      while (this.running && Date.now() >= this.pausedUntil) {
        const job = await this.claim();
        if (!job) break;
        await this.process(job);
        const delay = QUEUE.delayMs();
        if (delay) await new Promise((r) => setTimeout(r, delay));
      }
    } catch (e: any) {
      this.logger.error(`Bulk email worker error: ${e?.message}`);
    }
    if (this.active <= 1) this.schedule(Math.max(QUEUE.pollMs, this.pausedUntil - Date.now()));
  }

  /** Takes the next due job (atomic: no other worker gets it). */
  private claim() {
    const now = new Date();
    return this.jobModel
      .findOneAndUpdate(
        { status: EnrolledEmailJobStatus.PENDING, runAt: { $lte: now } },
        {
          $set: { status: EnrolledEmailJobStatus.PROCESSING, lockedAt: now, lockedBy: this.workerId },
          $inc: { attempts: 1 },
        },
        { sort: { runAt: 1, _id: 1 }, new: true },
      )
      .lean();
  }

  /** Jobs left "processing" by a server that stopped mid-send go back in the queue. */
  async recoverStale() {
    try {
      const res = await this.jobModel.updateMany(
        {
          status: EnrolledEmailJobStatus.PROCESSING,
          lockedAt: { $lt: new Date(Date.now() - QUEUE.staleLockMs) },
        },
        { $set: { status: EnrolledEmailJobStatus.PENDING, runAt: new Date() }, $unset: { lockedAt: 1, lockedBy: 1 } },
      );
      if (res.modifiedCount) this.logger.warn(`Bulk email: ${res.modifiedCount} interrupted mails queued again`);
      return res.modifiedCount;
    } catch (e: any) {
      this.logger.error(`Bulk email recovery failed: ${e?.message}`);
      return 0;
    }
  }

  /**
   * Sends every job that is due now, one after the other, and returns how
   * many were processed. For tests and scripts; the worker does this itself.
   */
  async drain(maxJobs = 10_000) {
    let n = 0;
    while (n < maxJobs) {
      const job = await this.claim();
      if (!job) break;
      await this.process(job);
      n++;
    }
    return n;
  }

  /* ---------------- senders ---------------- */

  private senders(): SenderConfig[] {
    const host = clean(process.env.MAIL_HOST);
    const port = Number(clean(process.env.MAIL_PORT)) || 465;
    const list: SenderConfig[] = [];

    const mainUser = clean(process.env.MAIL_USER);
    if (mainUser && clean(process.env.MAIL_PASS)) {
      const fromMatch = /<([^>]+)>/.exec(clean(process.env.MAIL_FROM));
      list.push({
        id: 'default',
        email: (fromMatch?.[1] || mainUser).trim().toLowerCase(),
        name: clean(process.env.BULK_MAIL_FROM_NAME) || 'Upskillab',
        host,
        port,
        user: mainUser,
        pass: clean(process.env.MAIL_PASS),
      });
    }

    const raw = clean(process.env.MAIL_SENDERS);
    if (raw) {
      try {
        const extra = JSON.parse(raw);
        (Array.isArray(extra) ? extra : []).forEach((s: any) => {
          const email = String(s?.email || s?.user || '').trim().toLowerCase();
          if (!EMAIL_RE.test(email) || !s?.pass) return;
          if (list.some((x) => x.email === email)) return;
          list.push({
            id: email,
            email,
            name: String(s?.name || 'Upskillab').trim(),
            host: String(s?.host || host),
            port: Number(s?.port) || port,
            user: String(s?.user || email),
            pass: String(s.pass),
          });
        });
      } catch {
        this.logger.warn('MAIL_SENDERS is not valid JSON – only the main mailbox is offered');
      }
    }
    return list;
  }

  /** Sender mailboxes for the compose screen (no passwords). */
  listSenders() {
    return {
      senders: this.senders().map((s) => ({ id: s.id, email: s.email, name: s.name })),
      limits: EMAIL_LIMITS,
    };
  }

  private transport(s: SenderConfig) {
    const key = `${s.user}@${s.host}:${s.port}`;
    let t = this.transports.get(key);
    if (!t) {
      t = nodemailer.createTransport({
        host: s.host,
        port: s.port,
        secure: s.port === 465,
        auth: { user: s.user, pass: s.pass },
        pool: true,
        maxConnections: QUEUE.concurrency(),
      });
      this.transports.set(key, t);
    }
    return t;
  }

  /* ---------------- compose ---------------- */

  /**
   * Images pasted / inserted in the editor arrive as data: URLs; they become
   * inline (CID) attachments so mail clients show them.
   */
  private embedImages(html: string) {
    const images: { filename: string; content: Buffer; contentType: string; cid: string }[] = [];
    const stamp = Date.now();
    const out = html.replace(
      /src\s*=\s*(["'])data:(image\/[a-z0-9.+-]+);base64,([^"']+)\1/gi,
      (_m, q, type, data) => {
        const cid = `img${images.length + 1}.${stamp}@crm`;
        const ext = (type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '');
        images.push({
          filename: `image-${images.length + 1}.${ext}`,
          content: Buffer.from(data.replace(/\s+/g, ''), 'base64'),
          contentType: type,
          cid,
        });
        return `src=${q}cid:${cid}${q}`;
      },
    );
    return { html: out, images };
  }

  /** Plain wrapper so the mail reads the same in every client. */
  private wrap(body: string) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#ffffff">
<div style="max-width:680px;margin:0 auto;padding:20px 16px;font-family:'Segoe UI',Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#1e293b">
<style>img{max-width:100%;height:auto}</style>
${body}
</div></body></html>`;
  }

  /** {{name}} → the student's name (subject and body). */
  private personalise(text: string, name: string, html: boolean) {
    const value = html ? escapeHtml(name) : name;
    return text.replace(/\{\{\s*name\s*\}\}/gi, value);
  }

  /* ---------------- queue a send ---------------- */

  async send(body: any, files: UploadedMailFile[], user: any) {
    const subject = String(body?.subject || '').trim();
    const rawHtml = String(body?.html || '');
    const senderId = String(body?.senderId || 'default').trim();

    let ids: string[] = [];
    const rawIds = body?.enrolledLeadIds;
    if (Array.isArray(rawIds)) ids = rawIds.map(String);
    else if (typeof rawIds === 'string' && rawIds.trim()) {
      try {
        const parsed = JSON.parse(rawIds);
        ids = Array.isArray(parsed) ? parsed.map(String) : [String(parsed)];
      } catch {
        ids = rawIds.split(',').map((s) => s.trim()).filter(Boolean);
      }
    }

    if (!subject) throw new BadRequestException('Subject is required');
    if (subject.length > EMAIL_LIMITS.maxSubject) {
      throw new BadRequestException(`Subject can be at most ${EMAIL_LIMITS.maxSubject} characters`);
    }
    const textOnly = rawHtml.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();
    if (!textOnly && !/<img\b/i.test(rawHtml)) throw new BadRequestException('Write the mail before sending');
    if (rawHtml.length > EMAIL_LIMITS.maxHtmlChars) {
      throw new BadRequestException('The mail is too large – use smaller images');
    }
    if (!ids.length) throw new BadRequestException('Select at least one enrolled student');
    if (ids.length > EMAIL_LIMITS.maxRecipients) {
      throw new BadRequestException(`You can email at most ${EMAIL_LIMITS.maxRecipients} students at a time`);
    }

    const sender = this.senders().find((s) => s.id === senderId);
    if (!sender) throw new BadRequestException('Choose one of the sender emails');

    files = files || [];
    if (files.length > EMAIL_LIMITS.maxAttachments) {
      throw new BadRequestException(`At most ${EMAIL_LIMITS.maxAttachments} attachments`);
    }
    const big = files.find((f) => f.size > EMAIL_LIMITS.maxFileBytes);
    if (big) throw new BadRequestException(`${big.originalname} is larger than 10 MB`);

    const { html: embeddedHtml, images } = this.embedImages(rawHtml);
    if (images.some((i) => i.content.length > EMAIL_LIMITS.maxFileBytes)) {
      throw new BadRequestException('An image in the mail is larger than 10 MB');
    }
    const totalBytes =
      files.reduce((s, f) => s + (f.size || 0), 0) + images.reduce((s, i) => s + i.content.length, 0);
    if (totalBytes > EMAIL_LIMITS.maxTotalBytes) {
      throw new BadRequestException('Attachments and images together must be under 20 MB');
    }

    const students = await this.leads.findAccessibleForEmail(ids, user);
    const withEmail = students
      .map((s: any) => ({
        _id: s._id,
        name: String(s.fullName || s.username || '').trim() || 'Student',
        email: String(s.email || '').trim().toLowerCase(),
      }))
      .filter((s) => EMAIL_RE.test(s.email));
    // The same address twice (two student records) gets one mail.
    const seen = new Set<string>();
    const recipients = withEmail.filter((s) => (seen.has(s.email) ? false : (seen.add(s.email), true)));
    if (!recipients.length) throw new BadRequestException('None of the selected students has an email address');

    const campaign = await this.campaignModel.create({
      subject,
      html: embeddedHtml,
      senderId: sender.id,
      fromEmail: sender.email,
      fromName: sender.name,
      createdBy: Types.ObjectId.isValid(user?.userId) ? new Types.ObjectId(user.userId) : undefined,
      total: students.length,
      recipients: recipients.length,
      skipped: students.length - recipients.length,
      status: EnrolledEmailStatus.SENDING,
      attachmentNames: files.map((f) => f.originalname),
      inlineImages: images.length,
    });

    try {
      const fileDocs = [
        ...images.map((i) => ({ ...i, size: i.content.length })),
        ...files.map((f) => ({ filename: f.originalname, content: f.buffer, contentType: f.mimetype, size: f.size })),
      ].map((f, order) => ({ ...f, order, campaignId: campaign._id }));
      // One by one: each document stays well under MongoDB's 16 MB limit.
      for (const doc of fileDocs) await this.fileModel.create(doc);

      const now = new Date();
      await this.jobModel.insertMany(
        recipients.map((r) => ({
          campaignId: campaign._id,
          enrolledLeadId: r._id,
          name: r.name,
          email: r.email,
          status: EnrolledEmailJobStatus.PENDING,
          runAt: now,
        })),
      );
    } catch (e: any) {
      // Nothing half-queued: drop what was stored.
      await Promise.all([
        this.jobModel.deleteMany({ campaignId: campaign._id }),
        this.fileModel.deleteMany({ campaignId: campaign._id }),
        this.campaignModel.updateOne(
          { _id: campaign._id },
          { $set: { status: EnrolledEmailStatus.FAILED, error: `Could not queue the mail: ${e?.message}`, finishedAt: new Date() } },
        ),
      ]);
      throw new BadRequestException(`Could not queue the mail: ${e?.message}`);
    }

    this.schedule(0);
    const { html: _html, ...plain } = campaign.toObject() as any;
    return plain;
  }

  /* ---------------- process one job ---------------- */

  private async context(campaignId: string): Promise<CampaignContext | null> {
    const cached = this.contexts.get(campaignId);
    if (cached) {
      cached.usedAt = Date.now();
      return cached;
    }
    const campaign: any = await this.campaignModel.findById(campaignId).lean();
    if (!campaign) return null;
    const files = await this.fileModel.find({ campaignId: campaign._id }).sort({ order: 1 }).lean();
    const ctx: CampaignContext = {
      campaign,
      sender: this.senders().find((s) => s.id === campaign.senderId) ||
        this.senders().find((s) => s.email === campaign.fromEmail),
      attachments: files.map((f: any) => ({
        filename: f.filename,
        content: Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content?.buffer || f.content),
        contentType: f.contentType,
        ...(f.cid ? { cid: f.cid } : {}),
      })),
      usedAt: Date.now(),
    };
    this.contexts.set(campaignId, ctx);
    return ctx;
  }

  private evictContexts() {
    const cutoff = Date.now() - QUEUE.cacheTtlMs;
    this.contexts.forEach((c, id) => {
      if (c.usedAt < cutoff) this.contexts.delete(id);
    });
  }

  /** Permanent SMTP answers (5xx, bad address) are not retried. */
  private isPermanent(e: any) {
    const code = Number(e?.responseCode);
    if (code >= 500 && code < 600) return true;
    return e?.code === 'EENVELOPE';
  }

  /** "Too many messages / slow down" from the SMTP server. */
  private isThrottle(e: any) {
    const code = Number(e?.responseCode);
    const text = String(e?.response || e?.message || '').toLowerCase();
    return code === 421 || code === 451 || code === 452 || /rate|too many|limit exceeded|try again later/.test(text);
  }

  private async process(job: any) {
    const campaignId = String(job.campaignId);
    const ctx = await this.context(campaignId);
    if (!ctx) {
      await this.jobModel.updateOne({ _id: job._id }, { $set: { status: EnrolledEmailJobStatus.CANCELLED, error: 'Campaign deleted' } });
      return;
    }
    if (ctx.campaign.status === EnrolledEmailStatus.CANCELLED) {
      await this.finishJob(job, EnrolledEmailJobStatus.CANCELLED);
      return;
    }
    if (!ctx.sender) {
      await this.finishJob(job, EnrolledEmailJobStatus.FAILED, `Sender ${ctx.campaign.fromEmail} is no longer set up on the backend`);
      return;
    }
    if (!ctx.campaign.startedAt) {
      ctx.campaign.startedAt = new Date();
      await this.campaignModel.updateOne(
        { _id: job.campaignId, startedAt: { $exists: false } },
        { $set: { startedAt: ctx.campaign.startedAt } },
      );
    }

    try {
      await this.transport(ctx.sender).sendMail({
        from: { name: ctx.sender.name, address: ctx.sender.email },
        to: { name: job.name || '', address: job.email },
        subject: this.personalise(ctx.campaign.subject, job.name || 'Student', false),
        html: this.wrap(this.personalise(ctx.campaign.html || '', job.name || 'Student', true)),
        attachments: ctx.attachments,
      });
      await this.finishJob(job, EnrolledEmailJobStatus.SENT);
    } catch (e: any) {
      const message = String(e?.response || e?.message || 'Send failed').slice(0, 300);
      if (this.isThrottle(e)) {
        this.pausedUntil = Date.now() + QUEUE.throttlePauseMs;
        this.logger.warn(`Bulk email: SMTP asked to slow down – queue paused ${QUEUE.throttlePauseMs / 1000}s`);
      }
      const attempts = Number(job.attempts) || 1;
      if (!this.isPermanent(e) && attempts < QUEUE.maxAttempts) {
        const wait = QUEUE.backoffMs[attempts - 1] ?? QUEUE.backoffMs[QUEUE.backoffMs.length - 1];
        await this.jobModel.updateOne(
          { _id: job._id, status: EnrolledEmailJobStatus.PROCESSING },
          {
            $set: { status: EnrolledEmailJobStatus.PENDING, runAt: new Date(Date.now() + wait), error: message },
            $unset: { lockedAt: 1, lockedBy: 1 },
          },
        );
        return;
      }
      await this.finishJob(job, EnrolledEmailJobStatus.FAILED, message);
    }
  }

  /** Final state of a job + campaign counters; closes the campaign when its queue is empty. */
  private async finishJob(job: any, status: EnrolledEmailJobStatus, error?: string) {
    const res = await this.jobModel.updateOne(
      { _id: job._id, status: EnrolledEmailJobStatus.PROCESSING },
      {
        $set: { status, ...(error ? { error } : {}), ...(status === EnrolledEmailJobStatus.SENT ? { sentAt: new Date() } : {}) },
        $unset: { lockedAt: 1, lockedBy: 1 },
      },
    );
    if (!res.modifiedCount) return; // someone else finished it already

    const update: any = {};
    if (status === EnrolledEmailJobStatus.SENT) update.$inc = { sent: 1 };
    if (status === EnrolledEmailJobStatus.CANCELLED) update.$inc = { cancelled: 1 };
    if (status === EnrolledEmailJobStatus.FAILED) {
      update.$inc = { failed: 1 };
      update.$push = { failures: { $each: [{ name: job.name, email: job.email, error }], $slice: MAX_FAILURES_KEPT } };
    }
    await this.campaignModel.updateOne({ _id: job.campaignId }, update);

    if (status === EnrolledEmailJobStatus.SENT && job.enrolledLeadId) {
      const ctx = this.contexts.get(String(job.campaignId));
      await this.historyModel.create({
        enrolledLeadId: job.enrolledLeadId,
        actionType: EnrolledLeadAction.EMAIL,
        note: `Email sent: "${ctx?.campaign.subject || ''}" (from ${ctx?.campaign.fromEmail || ''})`,
        actionBy: ctx?.campaign.createdBy,
        changes: { emailCampaignId: String(job.campaignId) },
      });
    }
    await this.closeIfDone(String(job.campaignId));
  }

  private async closeIfDone(campaignId: string) {
    const id = new Types.ObjectId(campaignId);
    const left = await this.jobModel.countDocuments({ campaignId: id, status: { $in: ACTIVE_JOB } });
    if (left) return;
    const c: any = await this.campaignModel.findById(id).select('sent failures status').lean();
    if (!c) return;
    if (c.status === EnrolledEmailStatus.SENDING) {
      await this.campaignModel.updateOne(
        { _id: id, status: EnrolledEmailStatus.SENDING },
        {
          $set: {
            status: c.sent ? EnrolledEmailStatus.COMPLETED : EnrolledEmailStatus.FAILED,
            ...(c.sent ? {} : { error: c.failures?.[0]?.error || 'No mail could be sent' }),
            finishedAt: new Date(),
          },
        },
      );
      this.logger.log(`Bulk email ${campaignId} finished`);
    } else {
      await this.campaignModel.updateOne({ _id: id, finishedAt: { $exists: false } }, { $set: { finishedAt: new Date() } });
    }
    // The files were only kept for the queue.
    await this.fileModel.deleteMany({ campaignId: id });
    this.contexts.delete(campaignId);
  }

  /* ---------------- history / stop ---------------- */

  private canSee(c: any, user: any) {
    const mine = String(c.createdBy?._id || c.createdBy || '') === String(user?.userId || '');
    return mine || isAdminUser(user) || !!user?.isSuperAdmin;
  }

  /** Recent bulk emails: admins see all, others their own. */
  async listCampaigns(user: any, limit = 20) {
    const filter: any = isAdminUser(user) || user?.isSuperAdmin
      ? {}
      : { createdBy: Types.ObjectId.isValid(user?.userId) ? new Types.ObjectId(user.userId) : null };
    return this.campaignModel
      .find(filter)
      .select('-html')
      .sort({ createdAt: -1 })
      .limit(Math.min(100, Math.max(1, limit)))
      .populate('createdBy', 'name')
      .lean();
  }

  async getCampaign(id: string, user: any) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid id');
    // Ownership from the stored id (populate gives null when the user record is gone).
    const owner: any = await this.campaignModel.findById(id).select('createdBy').lean();
    if (!owner || !this.canSee(owner, user)) throw new NotFoundException('Email not found');
    const c: any = await this.campaignModel.findById(id).select('-html').populate('createdBy', 'name').lean();
    if (!c) throw new NotFoundException('Email not found');
    const queued = await this.jobModel.countDocuments({ campaignId: c._id, status: { $in: ACTIVE_JOB } });
    return { ...c, queued };
  }

  /** Stops a send: mails still in the queue are dropped (the ones already sent stay sent). */
  async cancel(id: string, user: any) {
    const c = await this.getCampaign(id, user);
    if (c.status !== EnrolledEmailStatus.SENDING) {
      throw new BadRequestException('This email is not sending any more');
    }
    await this.campaignModel.updateOne(
      { _id: c._id, status: EnrolledEmailStatus.SENDING },
      { $set: { status: EnrolledEmailStatus.CANCELLED } },
    );
    const ctx = this.contexts.get(String(c._id));
    if (ctx) ctx.campaign.status = EnrolledEmailStatus.CANCELLED;
    const res = await this.jobModel.updateMany(
      { campaignId: c._id, status: EnrolledEmailJobStatus.PENDING },
      { $set: { status: EnrolledEmailJobStatus.CANCELLED, error: 'Stopped by user' } },
    );
    if (res.modifiedCount) {
      await this.campaignModel.updateOne({ _id: c._id }, { $inc: { cancelled: res.modifiedCount } });
    }
    await this.closeIfDone(String(c._id));
    return this.getCampaign(id, user);
  }
}

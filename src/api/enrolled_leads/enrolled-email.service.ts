import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as nodemailer from 'nodemailer';
import {
  EnrolledEmailCampaign,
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
  /** Per attached file. */
  maxFileBytes: 10 * 1024 * 1024,
  /** Attachments + inline images together (most mail servers refuse ~25 MB). */
  maxTotalBytes: 20 * 1024 * 1024,
  maxSubject: 200,
  /** The written mail with its inline images (base64). */
  maxHtmlChars: 15 * 1024 * 1024,
};

/** Mails sent at the same time (SMTP servers throttle bigger bursts). */
const CONCURRENCY = 3;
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

const clean = (v: any) => String(v ?? '').trim().replace(/^["']|["']$/g, '');

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

/**
 * Bulk email to selected enrolled students.
 *
 * Senders are the mailboxes the backend already sends from:
 * - the main account (MAIL_USER / MAIL_PASS on MAIL_HOST), always listed;
 * - optional extra mailboxes in MAIL_SENDERS, a JSON array:
 *   [{"email":"support@upskillab.com","pass":"…","name":"Upskillab Support","host"?:"…","port"?:465}]
 *   (host / port default to MAIL_HOST / MAIL_PORT).
 *
 * Each student gets their own mail (no one sees the other addresses).
 * Images pasted in the mail are sent embedded (CID), so they show without
 * "load images"; attachments go with every mail.
 */
@Injectable()
export class EnrolledEmailService {
  private readonly logger = new Logger(EnrolledEmailService.name);
  private readonly transports = new Map<string, nodemailer.Transporter>();

  constructor(
    @InjectModel(EnrolledEmailCampaign.name)
    private readonly campaignModel: Model<EnrolledEmailCampaign>,
    @InjectModel(EnrolledLeadHistory.name)
    private readonly historyModel: Model<EnrolledLeadHistory>,
    private readonly leads: EnrolledLeadService,
  ) {}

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
        maxConnections: CONCURRENCY,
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
    const out = html.replace(
      /src\s*=\s*(["'])data:(image\/[a-z0-9.+-]+);base64,([^"']+)\1/gi,
      (_m, q, type, data) => {
        const cid = `img${images.length + 1}.${Date.now()}@crm`;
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

  /* ---------------- send ---------------- */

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

    const attachments = [
      ...images,
      ...files.map((f) => ({ filename: f.originalname, content: f.buffer, contentType: f.mimetype })),
    ];

    // Sent in the background: the screen follows the campaign's progress.
    void this.deliver(String(campaign._id), sender, subject, embeddedHtml, attachments, recipients, user).catch(
      async (e) => {
        this.logger.error(`Bulk email ${campaign._id} stopped`, e);
        await this.campaignModel.updateOne(
          { _id: campaign._id },
          { $set: { status: EnrolledEmailStatus.FAILED, error: e?.message, finishedAt: new Date() } },
        );
      },
    );

    return campaign.toObject();
  }

  private async deliver(
    campaignId: string,
    sender: SenderConfig,
    subject: string,
    html: string,
    attachments: any[],
    recipients: { _id: any; name: string; email: string }[],
    user: any,
  ) {
    const transport = this.transport(sender);
    const from = { name: sender.name, address: sender.email };
    const actionBy = Types.ObjectId.isValid(user?.userId) ? new Types.ObjectId(user.userId) : undefined;
    let sent = 0;
    let failed = 0;
    const failures: { name: string; email: string; error: string }[] = [];
    const sentIds: any[] = [];
    let next = 0;

    const flush = () =>
      this.campaignModel.updateOne(
        { _id: campaignId },
        { $set: { sent, failed, failures: failures.slice(0, MAX_FAILURES_KEPT) } },
      );

    const worker = async () => {
      while (next < recipients.length) {
        const r = recipients[next++];
        try {
          await transport.sendMail({
            from,
            to: { name: r.name, address: r.email },
            subject: this.personalise(subject, r.name, false),
            html: this.wrap(this.personalise(html, r.name, true)),
            attachments,
          });
          sent++;
          sentIds.push(r._id);
        } catch (e: any) {
          failed++;
          failures.push({ name: r.name, email: r.email, error: String(e?.response || e?.message || 'Send failed').slice(0, 300) });
        }
        if ((sent + failed) % 10 === 0) await flush();
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, recipients.length) }, worker));

    if (sentIds.length) {
      const note = `Email sent: "${subject}" (from ${sender.email})`;
      await this.historyModel.insertMany(
        sentIds.map((id) => ({
          enrolledLeadId: id,
          actionType: EnrolledLeadAction.EMAIL,
          note,
          actionBy,
          changes: { emailCampaignId: campaignId },
        })),
      );
    }

    await this.campaignModel.updateOne(
      { _id: campaignId },
      {
        $set: {
          sent,
          failed,
          failures: failures.slice(0, MAX_FAILURES_KEPT),
          status: sent ? EnrolledEmailStatus.COMPLETED : EnrolledEmailStatus.FAILED,
          ...(sent ? {} : { error: failures[0]?.error || 'No mail could be sent' }),
          finishedAt: new Date(),
        },
      },
    );
    this.logger.log(`Bulk email ${campaignId}: ${sent} sent, ${failed} failed`);
  }

  /* ---------------- history ---------------- */

  /** Recent bulk emails: admins see all, others their own. */
  async listCampaigns(user: any, limit = 20) {
    const filter: any = isAdminUser(user) || user?.isSuperAdmin
      ? {}
      : { createdBy: Types.ObjectId.isValid(user?.userId) ? new Types.ObjectId(user.userId) : null };
    return this.campaignModel
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(Math.min(100, Math.max(1, limit)))
      .populate('createdBy', 'name')
      .lean();
  }

  async getCampaign(id: string, user: any) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid id');
    const c: any = await this.campaignModel.findById(id).populate('createdBy', 'name').lean();
    if (!c) throw new NotFoundException('Email not found');
    const mine = String(c.createdBy?._id || c.createdBy || '') === String(user?.userId || '');
    if (!mine && !isAdminUser(user) && !user?.isSuperAdmin) throw new NotFoundException('Email not found');
    return c;
  }
}

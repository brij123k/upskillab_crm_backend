import { Injectable, Logger } from '@nestjs/common';
import * as nodemailer from 'nodemailer';

@Injectable()
export class EmailService {
  private transporter;
  private readonly logger = new Logger(EmailService.name);

  constructor() {
    this.transporter = nodemailer.createTransport({
      host: process.env.MAIL_HOST,
      port: Number(process.env.MAIL_PORT),
      secure: true,
      auth: {
        user: process.env.MAIL_USER,
        pass: process.env.MAIL_PASS,
      },
    });
  }

  async sendMail(
    to: string,
    subject: string,
    html: string,
    options: {
      from?: string;
      replyTo?: string;
      attachments?: { filename: string; content: Buffer; contentType?: string }[];
    } = {},
  ): Promise<boolean> {
    try {
      await this.transporter.sendMail({
        from: options.from || process.env.MAIL_FROM,
        replyTo: options.replyTo,
        attachments: options.attachments,
        to,
        subject,
        html,
      });

      this.logger.log(`Email sent to ${to}`);
      return true;
    } catch (error) {
      this.logger.error('Email sending failed', error);
      return false;
    }
  }

  // 🔥 PREMADE OTP EMAIL
  async sendOtpEmail(email: string, otp: string) {
    const html = `
      <h2>CRM OTP Verification</h2>
      <p>Your OTP is:</p>
      <h1>${otp}</h1>
      <p>This OTP is valid for 5 minutes.</p>
    `;

    return this.sendMail(email, 'OTP Verification', html);
  }

  async registerDetail(email:string,password:string){
    const html = `
    <h2>Complayee Employee Registration</h2>
    <h3>Email : </h3><p>${email}</p>
    <h3>Password : </h3><p>${password}</p>
    please wait for approvel
    `
    return this.sendMail(email, 'User Registered', html);
  }

  async dashboardUpdate(email:string, employeeId:number){
    const html = `
    <h2>CRM Update</h2>
    <p>Your CRM Dashboard Now activated now u can visit you dashboard</p>
    <p>Here is your employee Id : ${employeeId}</p>
    `

    return this.sendMail(email, 'CRM UPDATE', html);
  }

  async onboardingLink(email: string, name: string, link: string) {
    const hrEmail = process.env.ONBOARDING_HR_EMAIL || 'hr@upskillab.com';
    // Shown to the employee as the sender. The SMTP account must be allowed
    // to send as this address; override with ONBOARDING_MAIL_FROM if not.
    const from = process.env.ONBOARDING_MAIL_FROM || `Upskillab HR <${hrEmail}>`;
    const safeName = String(name || '').replace(/[<>&"]/g, '');
    const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#1e293b">
      <div style="background:#f97316;padding:20px 24px;border-radius:12px 12px 0 0">
        <h2 style="margin:0;color:#ffffff;font-size:20px">Welcome to Upskillab</h2>
      </div>
      <div style="border:1px solid #e2e8f0;border-top:0;padding:24px;border-radius:0 0 12px 12px">
        <p>Dear ${safeName},</p>
        <p>We are delighted to have you on board. To complete your joining formalities, please fill in your onboarding form using the secure link below.</p>
        <p style="margin:24px 0">
          <a href="${link}" style="background:#f97316;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:bold">Start onboarding</a>
        </p>
        <p style="font-size:13px;color:#475569">Please keep these ready: Aadhaar card (front &amp; back), PAN card, bank passbook or cancelled cheque, and your 10th, 12th and Bachelor's marksheets.</p>
        <p style="font-size:13px;color:#475569">The form can be submitted once. If you need to change anything afterwards, write to us at <a href="mailto:${hrEmail}">${hrEmail}</a>.</p>
        <p style="font-size:12px;color:#94a3b8;word-break:break-all">If the button does not work, copy this link: ${link}</p>
        <p>Regards,<br/>HR Team, Upskillab</p>
      </div>
    </div>`;
    return this.sendMail(email, 'Welcome to Upskillab – complete your onboarding', html, {
      from,
      replyTo: hrEmail,
    });
  }

  /* ------------------------------------------------------------------ */
  /* HR letters & onboarding                                             */
  /* ------------------------------------------------------------------ */

  private hrSender() {
    const hrEmail = process.env.ONBOARDING_HR_EMAIL || 'hr@upskillab.com';
    return { hrEmail, from: process.env.ONBOARDING_MAIL_FROM || `Upskillab HR <${hrEmail}>` };
  }

  /** HTML-escape a value for the email body. */
  esc(v: any) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
  }

  /** Same orange header card as the onboarding email. */
  private hrLayout(title: string, body: string) {
    const { hrEmail } = this.hrSender();
    return `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:580px;margin:0 auto;color:#1e293b">
      <div style="background:#f86306;padding:20px 24px;border-radius:12px 12px 0 0">
        <h2 style="margin:0;color:#ffffff;font-size:20px">${title}</h2>
      </div>
      <div style="border:1px solid #e2e8f0;border-top:0;padding:24px;border-radius:0 0 12px 12px;font-size:14px;line-height:1.6">
        ${body}
        <p style="font-size:12px;color:#94a3b8;margin-top:24px">Questions? Write to <a href="mailto:${hrEmail}">${hrEmail}</a>.</p>
        <p>Regards,<br/>HR Team, Upskillab</p>
      </div>
    </div>`;
  }

  private button(link: string, label: string) {
    return `<p style="margin:22px 0"><a href="${link}" style="background:#f86306;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:bold;display:inline-block">${label}</a></p>`;
  }

  /** Download a generated PDF so it can go out as an attachment (link stays in the body too). */
  private async pdfAttachment(url?: string, filename = 'letter.pdf') {
    if (!url) return undefined;
    try {
      const res = await fetch(url);
      if (!res.ok) return undefined;
      const content = Buffer.from(await res.arrayBuffer());
      if (content.length > 15 * 1024 * 1024) return undefined;
      return [{ filename, content, contentType: 'application/pdf' }];
    } catch (e) {
      this.logger.warn(`Could not attach ${url}: ${(e as any)?.message}`);
      return undefined;
    }
  }

  async onboardingCorrection(email: string, name: string, link: string, note: string) {
    const { hrEmail, from } = this.hrSender();
    const html = this.hrLayout(
      'Please update your onboarding form',
      `<p>Dear ${this.esc(name)},</p>
       <p>Thank you for submitting your onboarding form. Our HR team needs a few corrections before we can approve it:</p>
       <div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:12px 14px;white-space:pre-wrap">${this.esc(note)}</div>
       <p>Your form is open again with everything you filled in. Please make the changes and submit it once more.</p>
       ${this.button(link, 'Update my form')}
       <p style="font-size:12px;color:#94a3b8;word-break:break-all">If the button does not work, copy this link: ${link}</p>`,
    );
    return this.sendMail(email, 'Action needed – update your Upskillab onboarding form', html, { from, replyTo: hrEmail });
  }

  async offerLetter(email: string, name: string, link: string, opts: { designation?: string; joiningDate?: string; fileUrl?: string; number?: string }) {
    const { hrEmail, from } = this.hrSender();
    const html = this.hrLayout(
      'Your offer letter from Upskillab',
      `<p>Dear ${this.esc(name)},</p>
       <p>We are pleased to offer you the position of <b>${this.esc(opts.designation || 'the role discussed')}</b> at Upskillab${opts.joiningDate ? `, with an expected joining date of <b>${this.esc(opts.joiningDate)}</b>` : ''}.</p>
       <p>Your offer letter is attached. Please open the link below to read it and tell us whether you <b>accept</b> or <b>decline</b> the offer.</p>
       ${this.button(link, 'View & respond to the offer')}
       <p style="font-size:12px;color:#94a3b8;word-break:break-all">If the button does not work, copy this link: ${link}</p>`,
    );
    const attachments = await this.pdfAttachment(opts.fileUrl, `Upskillab-Offer-Letter${opts.number ? `-${opts.number.replace(/[^A-Za-z0-9-]/g, '-')}` : ''}.pdf`);
    return this.sendMail(email, 'Offer letter – Upskillab', html, { from, replyTo: hrEmail, attachments });
  }

  /**
   * Joining-day email (sent to the personal email): company email login and
   * the CRM login – the company email is also the CRM login email, and the
   * CRM password was generated by the system.
   */
  async joiningCredentials(
    email: string,
    name: string,
    c: {
      employeeId?: number | string;
      companyEmail: string;
      companyEmailPassword?: string;
      mailLoginUrl?: string;
      crmLoginUrl?: string;
      crmPassword: string;
    },
  ) {
    const { hrEmail, from } = this.hrSender();
    const row = (k: string, v?: any, mono = false) =>
      v
        ? `<tr><td style="padding:7px 12px;color:#64748b;width:38%;border-bottom:1px solid #e2e8f0">${k}</td><td style="padding:7px 12px;font-weight:bold;border-bottom:1px solid #e2e8f0;${mono ? 'font-family:Consolas,monospace;font-size:15px;letter-spacing:.5px' : ''}">${this.esc(v)}</td></tr>`
        : '';
    const link = (url?: string, label?: string) =>
      url ? `<tr><td style="padding:7px 12px;color:#64748b">Login link</td><td style="padding:7px 12px"><a href="${url}" style="color:#f86306;font-weight:bold">${label}</a></td></tr>` : '';
    const table = (rows: string) =>
      `<table style="border-collapse:collapse;width:100%;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;font-size:14px">${rows}</table>`;
    const html = this.hrLayout(
      'Welcome to Upskillab – your login details',
      `<p>Dear ${this.esc(name)},</p>
       <p>Welcome to the Upskillab team! Your account is now active${c.employeeId ? ` (Employee ID <b>${this.esc(c.employeeId)}</b>)` : ''}. Below are your login details for your company email and the Upskillab CRM.</p>

       <h3 style="margin:22px 0 8px;font-size:15px;color:#f86306">1. Company email</h3>
       ${table(row('Email', c.companyEmail) + row('Password', c.companyEmailPassword, true) + link(c.mailLoginUrl, 'Open email login'))}

       <h3 style="margin:22px 0 8px;font-size:15px;color:#f86306">2. Upskillab CRM</h3>
       ${table(row('Login email', c.companyEmail) + row('Password', c.crmPassword, true) + link(c.crmLoginUrl, 'Open CRM login'))}
       <p style="font-size:13px;color:#475569;margin:8px 0 0">Your company email is also your CRM login email. The CRM password above was generated automatically by the system.</p>

       <h3 style="margin:24px 0 8px;font-size:15px;color:#0f172a">Instructions</h3>
       <ol style="margin:0;padding-left:20px;color:#334155;font-size:14px">
         <li style="margin-bottom:6px">Log in to your <b>company email</b> first${c.mailLoginUrl ? ' using the email login link above' : ''}, and change the password when asked.</li>
         <li style="margin-bottom:6px">Open the <b>CRM</b>${c.crmLoginUrl ? ' using the CRM login link' : ''}, sign in with your <b>company email</b> and the CRM password above.</li>
         <li style="margin-bottom:6px">After your first login, change your CRM password (use <i>Forgot password</i> on the login page if you get locked out – the reset code comes to your company email).</li>
         <li style="margin-bottom:6px">From today, use your company email for all official communication; HR and CRM emails will come there.</li>
         <li style="margin-bottom:6px">Mark your attendance in the CRM every working day and complete your profile if anything is missing.</li>
         <li style="margin-bottom:6px">Keep these passwords private. Never share them with anyone, including colleagues – HR will never ask for your password.</li>
       </ol>
       <p style="margin-top:18px;font-size:13px;color:#b45309">If any login does not work, reply to this email or contact HR at <a href="mailto:${hrEmail}">${hrEmail}</a>.</p>`,
    );
    return this.sendMail(email, 'Welcome to Upskillab – your company email & CRM login', html, { from, replyTo: hrEmail });
  }

  /** Promotion / relieving letters: short note + PDF attached + download link. */
  async hrLetter(email: string, name: string, opts: { title: string; intro: string; fileUrl: string; fileName: string }) {
    const { hrEmail, from } = this.hrSender();
    const html = this.hrLayout(
      this.esc(opts.title),
      `<p>Dear ${this.esc(name)},</p>
       <p>${opts.intro}</p>
       <p>The letter is attached to this email. You can also download it here:</p>
       ${this.button(opts.fileUrl, 'Download letter (PDF)')}`,
    );
    const attachments = await this.pdfAttachment(opts.fileUrl, opts.fileName);
    return this.sendMail(email, `${opts.title} – Upskillab`, html, { from, replyTo: hrEmail, attachments });
  }

  async sendReminder(email: string, reminderText: string) {
    const formattedText = reminderText.replace(/\n/g, '<br>');
    const html = `
      <h2>Loan EMI Reminder</h2>
      <p>${formattedText}</p>
    `;
    return this.sendMail(email, 'Loan EMI Reminder', html);
  }

}

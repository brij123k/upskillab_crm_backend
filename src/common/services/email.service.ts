import { Injectable, Logger } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import { UPSKILLAB_LOGO_PNG } from '../assets/upskillab-logo';

/** Content-ID of the inline logo in the branded CRM emails. */
const BRAND_LOGO_CID = 'upskillab-logo@crm';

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
      attachments?: { filename: string; content: Buffer; contentType?: string; cid?: string }[];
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

  /* ------------------------------------------------------------------ */
  /* Branded CRM layout (OTP / registration / dashboard activation)      */
  /* ------------------------------------------------------------------ */

  /** Logo sent as an inline (CID) attachment: shows in Gmail / Outlook, unlike data: URLs. */
  private logoAttachment() {
    return [{ filename: 'upskillab-logo.png', content: UPSKILLAB_LOGO_PNG, contentType: 'image/png', cid: BRAND_LOGO_CID }];
  }

  private crmUrl() {
    return (process.env.CRM_FRONTEND_URL || 'https://crm.upskillab.in').replace(/\/+$/, '');
  }

  /**
   * Orange header band, white card, Upskillab logo at the bottom.
   * Table based with inline styles so it renders the same in every mail client.
   */
  private brandLayout(opts: { preheader: string; title: string; subtitle?: string; body: string }) {
    const year = new Date().getFullYear();
    return `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${this.esc(opts.title)}</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;-webkit-text-size-adjust:100%">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${this.esc(opts.preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f5f7">
    <tr><td align="center" style="padding:32px 12px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;font-family:'Segoe UI',Arial,Helvetica,sans-serif;color:#1e293b">
        <tr><td style="background:#f86306;background-image:linear-gradient(135deg,#f86306 0%,#ff8a3d 100%);border-radius:16px 16px 0 0;padding:28px 32px">
          <p style="margin:0 0 6px;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#ffe3cf;font-weight:600">Upskillab CRM</p>
          <h1 style="margin:0;font-size:24px;line-height:1.3;color:#ffffff;font-weight:700">${opts.title}</h1>
          ${opts.subtitle ? `<p style="margin:8px 0 0;font-size:14px;color:#fff1e6">${opts.subtitle}</p>` : ''}
        </td></tr>
        <tr><td style="background:#ffffff;padding:32px;border-left:1px solid #eceef2;border-right:1px solid #eceef2;font-size:15px;line-height:1.65">
          ${opts.body}
        </td></tr>
        <tr><td align="center" style="background:#fff7f1;border:1px solid #eceef2;border-top:3px solid #f86306;border-radius:0 0 16px 16px;padding:24px 32px">
          <img src="cid:${BRAND_LOGO_CID}" width="56" height="56" alt="Upskillab" style="display:block;border:0;outline:none;width:56px;height:56px;margin:0 auto 8px">
          <p style="margin:0;font-size:16px;font-weight:700;color:#f86306;letter-spacing:.5px">Upskillab</p>
          <p style="margin:4px 0 0;font-size:12px;color:#94a3b8">Learn. Upskill. Grow.</p>
        </td></tr>
        <tr><td align="center" style="padding:16px 12px 0;font-size:11px;color:#94a3b8;line-height:1.5">
          This is an automated message from the Upskillab CRM. Please do not reply.<br>&copy; ${year} Upskillab. All rights reserved.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
  }

  private brandButton(link: string, label: string) {
    return `
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:26px 0 8px">
        <tr><td style="border-radius:10px;background:#f86306">
          <a href="${link}" target="_blank" style="display:inline-block;padding:13px 28px;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:10px">${label}</a>
        </td></tr>
      </table>`;
  }

  /** Label / value rows in a soft orange box. */
  private brandDetails(rows: [string, string, boolean?][]) {
    const tr = rows
      .map(
        ([k, v, mono], i) => `
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#64748b;width:40%;${i ? 'border-top:1px solid #fde2cf;' : ''}">${k}</td>
          <td style="padding:12px 16px;font-size:15px;font-weight:700;color:#0f172a;word-break:break-all;${i ? 'border-top:1px solid #fde2cf;' : ''}${mono ? "font-family:Consolas,'Courier New',monospace;letter-spacing:.5px;" : ''}">${v}</td>
        </tr>`,
      )
      .join('');
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#fff7f1;border:1px solid #fde2cf;border-radius:12px;margin:18px 0">${tr}</table>`;
  }

  // 🔥 PREMADE OTP EMAIL
  async sendOtpEmail(email: string, otp: string) {
    const digits = String(otp ?? '')
      .split('')
      .map(
        (d) =>
          `<td style="padding:0 4px"><div style="width:44px;height:54px;line-height:54px;text-align:center;background:#fff7f1;border:2px solid #f86306;border-radius:10px;font-size:26px;font-weight:800;color:#f86306;font-family:Consolas,'Courier New',monospace">${this.esc(d)}</div></td>`,
      )
      .join('');
    const html = this.brandLayout({
      preheader: `Your Upskillab CRM verification code is ${otp}. It expires in 5 minutes.`,
      title: 'Verify it’s you',
      subtitle: 'Use this one-time code to continue',
      body: `
        <p style="margin:0 0 6px">Hello,</p>
        <p style="margin:0">We received a request that needs verification on your Upskillab CRM account. Enter the code below to continue.</p>
        <table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:28px auto 10px"><tr>${digits}</tr></table>
        <p style="margin:0 0 24px;text-align:center;font-size:13px;color:#64748b">This code is valid for <b style="color:#0f172a">5 minutes</b>.</p>
        <div style="background:#f8fafc;border-left:4px solid #f86306;border-radius:8px;padding:12px 16px;font-size:13px;color:#475569">
          🔒 Never share this code with anyone — Upskillab will never ask for it. If you didn’t request it, you can safely ignore this email.
        </div>`,
    });

    return this.sendMail(email, `${otp} is your Upskillab CRM verification code`, html, {
      attachments: this.logoAttachment(),
    });
  }

  async registerDetail(email: string, password: string) {
    const html = this.brandLayout({
      preheader: 'Your Upskillab CRM account has been created and is waiting for approval.',
      title: 'Welcome to Upskillab CRM',
      subtitle: 'Your employee account has been created',
      body: `
        <p style="margin:0 0 6px">Hello,</p>
        <p style="margin:0">Your employee registration on the <b>Upskillab CRM</b> is complete. Here are your login details — please keep them safe.</p>
        ${this.brandDetails([
          ['Login email', this.esc(email)],
          ['Password', this.esc(password), true],
        ])}
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#fffbeb;border:1px solid #fde68a;border-radius:12px">
          <tr><td style="padding:14px 16px;font-size:14px;color:#92400e">
            ⏳ <b>Awaiting approval</b><br>
            <span style="color:#a16207">Your account will be activated once an admin approves it. We’ll email you as soon as your dashboard is ready.</span>
          </td></tr>
        </table>
        <p style="margin:20px 0 0;font-size:13px;color:#64748b">For your security, change your password after your first login and never share it with anyone.</p>`,
    });
    return this.sendMail(email, 'Your Upskillab CRM account is created – awaiting approval', html, {
      attachments: this.logoAttachment(),
    });
  }

  async dashboardUpdate(email: string, employeeId: number) {
    const url = this.crmUrl();
    const html = this.brandLayout({
      preheader: 'Your Upskillab CRM dashboard is now active. Log in to get started.',
      title: 'Your dashboard is live! 🎉',
      subtitle: 'Your Upskillab CRM account has been activated',
      body: `
        <p style="margin:0 0 6px">Hello,</p>
        <p style="margin:0">Great news — your account has been approved and your <b>Upskillab CRM dashboard</b> is now active. You can log in and start working right away.</p>
        ${this.brandDetails([
          ['Employee ID', this.esc(employeeId)],
          ['Login email', this.esc(email)],
        ])}
        ${this.brandButton(url, 'Open my dashboard →')}
        <p style="margin:0 0 22px;font-size:12px;color:#94a3b8;word-break:break-all">Or copy this link: <a href="${url}" style="color:#f86306">${url}</a></p>
        <p style="margin:0 0 8px;font-weight:700;color:#0f172a">Getting started</p>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="font-size:14px;color:#334155">
          <tr><td style="padding:3px 10px 3px 0;color:#f86306;font-weight:700;vertical-align:top">1</td><td style="padding:3px 0">Log in with your email and password.</td></tr>
          <tr><td style="padding:3px 10px 3px 0;color:#f86306;font-weight:700;vertical-align:top">2</td><td style="padding:3px 0">Complete your profile and mark your attendance every working day.</td></tr>
          <tr><td style="padding:3px 10px 3px 0;color:#f86306;font-weight:700;vertical-align:top">3</td><td style="padding:3px 0">Keep your Employee ID handy for HR and payroll queries.</td></tr>
        </table>`,
    });

    return this.sendMail(email, 'Your Upskillab CRM dashboard is now active', html, {
      attachments: this.logoAttachment(),
    });
  }

  async onboardingLink(email: string, name: string, link: string) {
    const hrEmail = process.env.ONBOARDING_HR_EMAIL || 'hr@upskillab.com';
    // Shown to the employee as the sender. The SMTP account must be allowed
    // to send as this address; override with ONBOARDING_MAIL_FROM if not.
    const from = process.env.ONBOARDING_MAIL_FROM || `Upskillab HR <${hrEmail}>`;
    const safeName = this.esc(name);
    const li = (t: string) => `<li style="margin:4px 0">${t}</li>`;
   
const html = `
<div style="font-family:Arial,Helvetica,sans-serif;width:100%;margin:0;box-sizing:border-box;color:#1e293b;font-size:14px;line-height:1.6">

  <div style="background:#f86306;padding:20px 24px;border-radius:12px 12px 0 0">
    <h2 style="margin:0;color:#ffffff;font-size:20px">A Warm Welcome to UPSKILLAB!</h2>
  </div>

  <div style="border:1px solid #e2e8f0;border-top:0;padding:24px;border-radius:0 0 12px 12px">

    <p>Dear ${safeName},</p>

    <p><b>A Warm Welcome to UPSKILLAB!</b></p>

    <p>We are excited to welcome you to the UPSKILLAB family! 🎉</p>

    <p><b>Congratulations on taking this important step in your professional journey.</b> </br> We believe that great organisations are built by great people, and we are delighted to have you as part of our growing team.</p>

    <p>At UPSKILLAB, we believe in Learning, Ownership, Innovation and Growth. Your skills, ideas and dedication will play an important role in our collective success. We look forward to building an exciting and rewarding journey together.</p>

    <p style="margin-bottom:4px"><b>Complete Your Joining Formalities</b></p>

    <p>To officially begin your journey with us, please complete your employee onboarding process using the secure link below.</p>

    <p style="margin:24px 0;text-align:center">
      <a href="${link}" style="background:#f86306;color:#ffffff;text-decoration:none;padding:13px 26px;border-radius:8px;font-weight:bold;display:inline-block;letter-spacing:.3px">START YOUR ONBOARDING</a>
    </p>

    <p style="margin-bottom:4px"><b>Documents Required</b></p>

    <p style="margin-top:0">Please keep the following documents ready before starting the process:</p>

    <ol style="padding-left:20px;margin-top:4px">
      ${li('Aadhaar Card (Front &amp; Back)')}
      ${li('PAN Card')}
      ${li('Bank Passbook / Cancelled Cheque')}
      ${li('Class 10th Marksheet')}
      ${li('Class 12th Marksheet')}
      ${li("Graduation / Bachelor's Degree Marksheet")}
      ${li('Recent Passport-size Photograph')}
    </ol>

    <p style="margin-bottom:4px"><b>Your Next Steps</b></p>

    <ul style="padding-left:20px;margin-top:4px">
      ${li('Complete the onboarding form with accurate information.')}
      ${li('Upload all required documents.')}
      ${li('Review your details carefully before submitting.')}
      ${li('Keep your registered email address and contact number active for further communication.')}
    </ul>

    <div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:12px 14px;margin:16px 0">
      <b>Important:</b> The onboarding form can be submitted only once. In case of any corrections or assistance after submission, please contact our HR team at
      <a href="mailto:hr@upskillab.com">hr@upskillab.com</a>.
    </div>

    <p><b>Let's Grow Together!</b></p>

    <p>We don't just offer a workplace; we offer an environment where people learn, take ownership, challenge themselves and grow professionally.</p>

    <p>We wish you tremendous success in your new role and look forward to achieving great milestones together.</p>

    <p><b>Welcome aboard! Your journey with UPSKILLAB starts here.</b></p>

    <p style="font-size:12px;color:#94a3b8;word-break:break-all">
      If the button does not work, copy this link into your browser: <a href="${link}">Click Here</a>
    </p>

    <p style="margin-top:20px">
      Warm Regards,<br/>
      <b>Human Resources Team</b><br/>
      UPSKILLAB | A Unit of Trivision Partners Private Limited<br/>
      Email: <a href="mailto:hr@upskillab.com">hr@upskillab.com</a><br/>
      Website: <a href="https://www.upskillab.com">www.upskillab.com</a>
    </p>

  </div>
</div>`;

    return this.sendMail(email, 'Welcome to UPSKILLAB | Let\'s Begin Your Journey Together!', html, {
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
    <div style="font-family:Arial,Helvetica,sans-serif;width:100%;margin:0;box-sizing:border-box;color:#1e293b">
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
    
const html = `
<div style="font-family:Arial,Helvetica,sans-serif;width:100%;margin:0;box-sizing:border-box;color:#1e293b;font-size:14px;line-height:1.6">

  <div style="background:#f86306;padding:20px 24px;border-radius:12px 12px 0 0">
    <h2 style="margin:0;color:#ffffff;font-size:20px">Action Required: Update Your Onboarding Form</h2>
  </div>

  <div style="border:1px solid #e2e8f0;border-top:0;padding:24px;border-radius:0 0 12px 12px">

    <p>Dear ${this.esc(name)},</p>

    <p>Thank you for submitting your onboarding form.</p>

    <p>During the verification process, our HR team identified an issue with the <b>${this.esc(note)}</b> provided in your application. We request you to review and update this information before we proceed with your onboarding approval.</p>

    <p>Your onboarding form has been reopened, and all previously submitted information has been retained. You only need to make the necessary correction and resubmit the form.</p>

    <p><b>Please follow the steps below:</b></p>

    <ol style="padding-left:20px;margin-top:4px">
      <li style="margin:4px 0">Click on the <b>Update Your Onboarding Form</b> button.</li>
      <li style="margin:4px 0">Review and correct your PAN details.</li>
      <li style="margin:4px 0">Verify the updated information and resubmit the form.</li>
    </ol>

    <p style="margin:24px 0;text-align:center">
      <a href="${link}" style="background:#f86306;color:#ffffff;text-decoration:none;padding:13px 26px;border-radius:8px;font-weight:bold;display:inline-block;letter-spacing:.3px">
        Update Your Onboarding Form
      </a>
    </p>

    <p>We request you to complete this correction at the earliest to avoid any delay in your joining formalities and employee documentation.</p>

    <p>In case of any assistance, please contact us at <a href="mailto:hr@upskillab.com">hr@upskillab.com</a>.</p>

    <p>Thank you for your prompt attention and cooperation.</p>

    <p style="margin-top:20px">
      Best Regards,<br/>
      <b>HR &amp; People Operations Team</b><br/>
      <b>UPSKILLAB</b>
    </p>

  </div>
</div>`;

    return this.sendMail(email, 'Action Required: Update Your UPSKILLAB Onboarding Form', html, { from, replyTo: hrEmail });
  }

  async offerLetter(email: string, name: string, link: string, opts: { designation?: string; joiningDate?: string; fileUrl?: string; number?: string }) {
    const { hrEmail, from } = this.hrSender();
   

const html = this.hrLayout(
  'Congratulations! Your Offer Letter from UPSKILLAB',
  `<p>Dear ${this.esc(name)},</p>

   <p><b>Congratulations! 🎉</b></p>

   <p>We are delighted to offer you an opportunity to join <b>UPSKILLAB, a Unit of Trivision Partners Private Limited</b>. We are excited about the prospect of having you as part of our growing team and look forward to the skills, experience, and dedication you will bring to our organisation.</p>

   <p>We are pleased to offer you the position of <b>${this.esc(opts.designation || 'the role discussed')}</b> at UPSKILLAB${opts.joiningDate ? `, with an expected joining date of <b>${this.esc(opts.joiningDate)}</b>` : ''}.</p>

   <p>At UPSKILLAB, we believe in fostering a culture built on <b>Learning, Ownership, Innovation, and Growth</b>. We are confident that this opportunity will mark the beginning of a rewarding professional journey, and we look forward to growing together.</p>

   <p><b>Your Offer Letter</b></p>

   <p>Your official offer letter is attached to this email. We request you to review the document carefully, including the employment terms, compensation details, and other relevant information.</p>

   <p>To formally communicate your decision, please use the secure link below to review your offer and <b>Accept</b>the offer.</p>

   ${this.button(link, 'View & Respond to the Offer')}

   <p>We kindly request you to review and respond to the offer at your earliest convenience so that our HR team can proceed with the necessary joining formalities and documentation.</p>

   <p><b>Need Assistance?</b></p>

   <p>If you have any questions or require clarification regarding your offer, employment terms, or joining process, please feel free to contact our HR team. We will be happy to assist you.</p>

   <p><b>Let's Grow Together!</b></p>

   <p>We believe that great organisations are built by great people. We look forward to welcoming you to the UPSKILLAB family and building a successful professional journey together.</p>

   <p>Once again, congratulations on this achievement. We wish you all the best for this exciting new chapter!</p>

   <p style="font-size:12px;color:#94a3b8;word-break:break-all">If the button does not work, copy and paste this link into your browser: ${link}</p>

   <p style="margin-top:20px">
     Warm Regards,<br/>
     <b>Human Resources Team</b><br/>
     UPSKILLAB<br/>
     A Unit of Trivision Partners Private Limited<br/>
     Email: <a href="mailto:hr@upskillab.com">hr@upskillab.com</a><br/>
     Website: <a href="https://www.upskillab.com">www.upskillab.com</a>
   </p>`,
);


    const attachments = await this.pdfAttachment(opts.fileUrl, `Upskillab-Offer-Letter${opts.number ? `-${opts.number.replace(/[^A-Za-z0-9-]/g, '-')}` : ''}.pdf`);
    return this.sendMail(email, 'Offer letter – Upskillab', html, { from, replyTo: hrEmail, attachments });
  }

  /**
   * Joining-day email (sent to the personal email): company email login and
   * the CRM login – the company email is also the CRM login email, and the
   * CRM password is FirstName@<first 4 phone digits>.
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
       <p style="font-size:13px;color:#475569;margin:8px 0 0">Your company email is also your CRM login email. Your CRM password is your first name, then <b>@</b>, then the first 4 digits of your mobile number (for example <i>Rahul@9876</i>).</p>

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

import { logger } from '@/app/lib/monitoring/logger';
import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import { escapeHtml, unescapeHtml } from '@/app/lib/text/html-escape';
import { isDevelopmentLike } from '@/lib/security/tls-policy';
import { intEnv } from '@/lib/config/int-env';

export interface EmailOptions {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  from?: string;
}

export interface TeamInvitationEmailData {
  to: string;
  teamName: string;
  inviterName: string;
  invitationUrl: string;
  expiresAt: Date;
  message?: string;
}

// Bounded waits: callers (sessions, team invitations) await the send inside the request, and nodemailer's
// defaults (2 min connect, 10 min socket) would hold those requests for minutes when SMTP does not answer.
const SMTP_TIMEOUTS = {
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 30_000,
};

/**
 * The nodemailer options for the SMTP server in the environment. Port 465 is implicit TLS; otherwise the connection
 * starts in the clear and STARTTLS upgrades it unless SMTP_SECURE=true. Outside development and test STARTTLS is
 * required (`requireTLS`): a relay that does not offer it is not sent to, so the login and the message never travel in
 * the clear.
 */
export function smtpTransportOptions(env: NodeJS.ProcessEnv = process.env) {
  const port = intEnv(
    { name: 'SMTP_PORT', min: 1, max: 65_535, fallback: 587 },
    env
  );
  const secure = env['SMTP_SECURE']
    ? env['SMTP_SECURE'] === 'true'
    : port === 465;
  return {
    host: env['SMTP_HOST'],
    port,
    secure,
    requireTLS: !secure && !isDevelopmentLike(env['NODE_ENV']),
    auth: env['SMTP_USER']
      ? { user: env['SMTP_USER'], pass: env['SMTP_PASS'] }
      : undefined,
    ...SMTP_TIMEOUTS,
  };
}

export class EmailService {
  private static transporter: Transporter | null = null;
  /** The transport renders the message as JSON and sends nothing out (outside production, with no SMTP_HOST) */
  private static localOnly = false;

  /**
   * Initialize email transporter
   */
  private static async getTransporter(): Promise<Transporter> {
    if (!this.transporter) {
      // Bracket access: bundlers / Vitest replace `process.env.NODE_ENV` at build time
      if (process.env['NODE_ENV'] === 'production') {
        // Fail closed: without SMTP_HOST there is nowhere legitimate to send (the old default host with an undefined
        // user / password only failed at authentication). sendEmail() turns this into success: false.
        if (!process.env.SMTP_HOST) {
          throw new Error('SMTP_HOST is not configured');
        }
        this.transporter = nodemailer.createTransport(smtpTransportOptions());
      } else if (process.env.EMAIL_DEV_TRANSPORT === 'ethereal') {
        // Opt-in only: Ethereal is an external service, and messages carry invitation links and personal data
        const testAccount = await nodemailer.createTestAccount();
        this.transporter = nodemailer.createTransport({
          host: 'smtp.ethereal.email',
          port: 587,
          secure: false,
          auth: {
            user: testAccount.user,
            pass: testAccount.pass,
          },
          ...SMTP_TIMEOUTS,
        });
      } else if (process.env.SMTP_HOST) {
        // A local SMTP catcher (e.g. MailHog on 1025) when configured
        this.transporter = nodemailer.createTransport(smtpTransportOptions());
      } else {
        // Default outside production: nothing leaves the machine; the message is rendered as JSON
        this.transporter = nodemailer.createTransport({ jsonTransport: true });
        this.localOnly = true;
      }
    }
    return this.transporter;
  }

  /**
   * Send email
   */
  static async sendEmail(options: EmailOptions): Promise<{
    success: boolean;
    messageId?: string;
    previewUrl?: string;
    error?: string;
    /** True when nothing left this machine (the message was only rendered); absent otherwise */
    local?: true;
  }> {
    try {
      const transporter = await this.getTransporter();

      const info = await transporter.sendMail({
        from:
          options.from ||
          process.env.EMAIL_FROM ||
          'Ceviora Security Platform <noreply@example.invalid>',
        to: Array.isArray(options.to) ? options.to.join(', ') : options.to,
        subject: options.subject,
        text: options.text || this.htmlToText(options.html),
        html: options.html,
      });

      // Log email in development
      if (process.env.NODE_ENV !== 'production') {
        logger.debug('Email preview URL', {
          metadata: { previewUrl: nodemailer.getTestMessageUrl(info) || null },
        });
      }

      return {
        success: true,
        messageId: info.messageId,
        previewUrl: nodemailer.getTestMessageUrl(info) || undefined,
        ...(this.localOnly && { local: true as const }),
      };
    } catch (error) {
      logger.error('Email send failed:', error);

      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to send email',
      };
    }
  }

  /**
   * Send team invitation email
   */
  static async sendTeamInvitation(data: TeamInvitationEmailData): Promise<{
    success: boolean;
    error?: string;
  }> {
    // The team name, the inviter's name and the message are typed by people, so they are escaped before they go into
    // the HTML (a message must not add a link or markup of its own to a mail sent from this instance)
    const teamName = escapeHtml(data.teamName);
    const inviterName = escapeHtml(data.inviterName);
    const message = data.message ? escapeHtml(data.message) : '';
    const invitationUrl = escapeHtml(data.invitationUrl);
    const html = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <title>Team Invitation - Ceviora</title>
          <style>
            body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .content { background: #fff; padding: 30px; border: 1px solid #e5e7eb; border-radius: 0 0 10px 10px; }
            .button { display: inline-block; padding: 12px 30px; background: #667eea; color: white; text-decoration: none; border-radius: 5px; margin: 20px 0; }
            .footer { text-align: center; padding: 20px; color: #6b7280; font-size: 14px; }
            .message-box { background: #f3f4f6; padding: 15px; border-radius: 5px; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1>You're Invited to Join ${teamName}</h1>
            </div>
            <div class="content">
              <p>Hello,</p>
              <p><strong>${inviterName}</strong> has invited you to join the <strong>${teamName}</strong> team on Ceviora Security Platform.</p>
              
              ${
                message
                  ? `
                <div class="message-box">
                  <p><strong>Message from ${inviterName}:</strong></p>
                  <p>${message}</p>
                </div>
              `
                  : ''
              }
              
              <p>Click the button below to accept the invitation and join the team:</p>
              
              <div style="text-align: center;">
                <a href="${invitationUrl}" class="button">Accept Invitation</a>
              </div>
              
              <p style="color: #6b7280; font-size: 14px;">
                Or copy and paste this link into your browser:<br>
                <code>${invitationUrl}</code>
              </p>
              
              <p style="color: #ef4444; font-size: 14px;">
                This invitation will expire on ${data.expiresAt.toLocaleDateString(
                  'en-US',
                  {
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  }
                )}.
              </p>
            </div>
            <div class="footer">
              <p>If you didn't expect this invitation, you can safely ignore this email.</p>
              <p>Sent by your Ceviora instance.</p>
            </div>
          </div>
        </body>
      </html>
    `;

    return this.sendEmail({
      to: data.to,
      subject: `Invitation to join ${data.teamName} on Ceviora`,
      html,
    });
  }

  /** The text part made from an HTML mail: tags removed, and the entities escapeHtml wrote come back as their characters (once) */
  private static htmlToText(html: string): string {
    return unescapeHtml(
      html
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    );
  }
}

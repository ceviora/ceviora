/**
 * Email notification channel implementation
 *
 * Sends through EmailService, the way the product's own mail (vendor incidents, findings, invitations) goes: the
 * configuration, the sender and the transport are the ones of the real mail, so a test shows what a real mail would do.
 */

import { EmailService } from '@/app/lib/services/email';
import { textToMailHtml } from '@/app/lib/text/html-escape';
import { NotificationPayload, NotificationResult } from '../types';

export class EmailChannel {
  async send(payload: NotificationPayload): Promise<NotificationResult> {
    const subject = payload.subject || 'Ceviora notification';
    const html = textToMailHtml(payload.content);
    const sent = await EmailService.sendEmail({
      to: payload.recipient,
      subject,
      html,
      text: payload.content,
    });
    // The reason stays in EmailService's log; a thrown plain Error is an unknown failure for the caller (HTTP 500)
    if (!sent.success) throw new Error('Email not sent');

    return {
      success: true,
      channel: 'EMAIL',
      deliveredAt: new Date(),
      ...(sent.local === true && { local: true }),
    };
  }
}

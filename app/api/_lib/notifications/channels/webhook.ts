/**
 * Webhook notification channel implementation
 *
 * The body is `ceviora.notification.v1` (app/lib/notifications/outbound-message.ts). An address of Slack's Incoming
 * Webhook host does not belong here (Slack has its own field and its own payload), so it is refused before anything
 * is sent.
 */

import { NotificationPayload, NotificationResult } from '../types';
import {
  UnsafeOutboundUrlError,
  safeOutboundFetch,
} from '@/lib/security/outbound-url';
import {
  buildWebhookBody,
  webhookHeaders,
} from '@/app/lib/notifications/outbound-message';
import {
  DestinationError,
  SendConfigError,
  isSlackWebhookHostUrl,
} from '@/app/lib/notifications/send-failure';

export const WEBHOOK_TIMEOUT_MS = 10_000;

export class WebhookChannel {
  async send(payload: NotificationPayload): Promise<NotificationResult> {
    const webhookUrl = payload.recipient;

    if (isSlackWebhookHostUrl(webhookUrl))
      throw new SendConfigError('WEBHOOK_URL_IS_SLACK');

    const body = buildWebhookBody(
      {
        type: payload.type ?? 'test',
        severity: payload.severity ?? 'INFO',
        title: payload.subject ?? '',
        text: payload.content,
        path: payload.path,
        ...(payload.data !== undefined && { data: payload.data }),
      },
      { id: payload.alertId, createdAt: payload.createdAt ?? new Date() }
    );

    // The URL is user-supplied: validate it (https, public addresses only, redirects re-validated) right before sending
    let response: Response;
    try {
      response = await safeOutboundFetch(webhookUrl, {
        method: 'POST',
        headers: webhookHeaders(payload.alertId),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof UnsafeOutboundUrlError) throw error;
      // No answer (network, timeout): the cause is not kept, it can name the address
      throw new DestinationError(null);
    }

    // The answer is not read: release the connection
    await response.body?.cancel().catch(() => undefined);

    if (!response.ok) throw new DestinationError(response.status);

    return {
      success: true,
      channel: 'WEBHOOK',
      deliveredAt: new Date(),
    };
  }
}

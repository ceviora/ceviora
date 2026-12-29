/**
 * Slack notification channel implementation
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { IncomingWebhook, type FetchFunction } from '@slack/webhook';
import { NotificationPayload, NotificationResult } from '../types';
import { buildSlackMessage } from '@/app/lib/notifications/outbound-message';
import { readLimitedResponse } from '@/lib/http/read-limited-response';
import {
  abortable,
  checkSlackWebhookUrl,
  isNullBodyStatus,
  PINNED_ADDRESSES,
  pinnedFetch,
  resolveSafeOutboundUrl,
  SLACK_WEBHOOK_HOSTS,
} from '@/lib/security/outbound-url';

/** Slack answers `ok` (a few bytes); anything near this is not a Slack answer. */
export const SLACK_RESPONSE_MAX_BYTES = 64 * 1024;
export const SLACK_TIMEOUT_MS = 10_000;

/**
 * The fetch of IncomingWebhook: the name is resolved once per request, every address must be public (and the host
 * hooks.slack.com), and the connection is pinned to exactly those addresses. It never follows a redirect. The answer is
 * read up to SLACK_RESPONSE_MAX_BYTES (a larger one fails and the connection is dropped) and handed on as a buffered
 * Response.
 */
/**
 * Where `slackPinnedFetch` leaves the status of Slack's response for a caller that asks (the external notification
 * worker): the status is read here, from the response itself, and not from the shape of the library's error. The
 * error that `send` throws is unchanged (tests/unit/notifications/slack-error-contract.test.ts).
 */
export interface SlackStatusSink {
  /** The HTTP status of the last response, or null when there was none */
  status: number | null;
}
const statusSink = new AsyncLocalStorage<SlackStatusSink>();

const slackPinnedFetch: FetchFunction = async (url, init) => {
  const { url: checked, addresses } = await abortable(
    resolveSafeOutboundUrl(String(url), { allowedHosts: SLACK_WEBHOOK_HOSTS }),
    init?.signal
  );
  const response = await pinnedFetch(checked, {
    ...init,
    [PINNED_ADDRESSES]: addresses,
  });
  const sink = statusSink.getStore();
  if (sink) sink.status = response.status;
  const bytes = await readLimitedResponse(
    response,
    SLACK_RESPONSE_MAX_BYTES,
    () => new Error('Slack response too large')
  );
  return new Response(
    isNullBodyStatus(response.status) ? null : new Uint8Array(bytes),
    {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }
  );
};

export class SlackChannel {
  private webhooks: Map<string, IncomingWebhook> = new Map();

  async send(
    payload: NotificationPayload,
    observe?: SlackStatusSink
  ): Promise<NotificationResult> {
    const webhookUrl = payload.recipient; // Slack webhook URL

    if (!webhookUrl) {
      throw new Error('Slack webhook URL not provided');
    }

    // Only https://hooks.slack.com/services/... (user-supplied URL); the addresses are checked when it is sent
    checkSlackWebhookUrl(webhookUrl);

    // Cache webhook instances
    if (!this.webhooks.has(webhookUrl)) {
      this.webhooks.set(
        webhookUrl,
        new IncomingWebhook(webhookUrl, {
          fetch: slackPinnedFetch,
          timeout: SLACK_TIMEOUT_MS,
        })
      );
    }

    const webhook = this.webhooks.get(webhookUrl)!;

    // The words are the notification's own title and body (plain_text); see outbound-message.ts
    const message = buildSlackMessage({
      title: payload.subject ?? '',
      text: payload.content,
      path: payload.path,
    });
    if (observe) {
      observe.status = null;
      await statusSink.run(observe, () => webhook.send(message));
    } else await webhook.send(message);

    return {
      success: true,
      channel: 'SLACK',
      deliveredAt: new Date(),
    };
  }
}

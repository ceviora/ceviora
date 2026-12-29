/**
 * ADR-0031: what Ceviora sends to a destination the person supplied (a Slack Incoming Webhook, a generic webhook).
 * Pure functions: the same input gives the same output, the clock and the configured origin are passed in.
 *
 * The words are the ones of the in-app notification (title and body already kept free of secrets, hashes and e-mail
 * addresses by the schema of `notification_logs.content`), never anything else. Nothing that comes from outside is put
 * into Slack mrkdwn: the title and the body go out as `plain_text`, and the only mrkdwn is the link, which Ceviora
 * builds itself from a validated origin and a checked in-app path.
 */
import { validatedAppBaseUrl } from '@/lib/config/app-url';
import { isSafeNotificationLink } from '@/app/lib/notifications/link';
import {
  truncateToColumn,
  type FINDING_NOTIFICATION_TYPE,
  type SUSPICIOUS_NOTIFICATION_TYPE,
  type VENDOR_INCIDENT_NOTIFICATION_TYPE,
} from '@/app/lib/notifications/user-notifications';

export const SLACK_HEADER_MAX = 150;
export const SLACK_SECTION_MAX = 2900;
export const SLACK_TEXT_MAX = 150;
export const WEBHOOK_TEXT_MAX = 8000;
export const WEBHOOK_SCHEMA = 'ceviora.notification.v1';
export const LINK_LABEL = 'Open in Ceviora';
export const EMPTY_TITLE = 'Ceviora notification';
export const EMPTY_BODY = '(no details)';
export const ELLIPSIS = '…';

export type WebhookNotificationType =
  | typeof SUSPICIOUS_NOTIFICATION_TYPE
  | typeof VENDOR_INCIDENT_NOTIFICATION_TYPE
  | typeof FINDING_NOTIFICATION_TYPE
  | 'test';

export interface OutboundMessage {
  /** Notification type (the in-app one), or `test` */
  type: WebhookNotificationType;
  severity: string;
  title: string;
  /** The in-app body */
  text: string;
  /** A path inside this app (see `isSafeNotificationLink`); the link is left out when it does not pass */
  path?: string | null | undefined;
  /** Ids only: `teamId` / `projectId` / `incidentId` */
  data?: Record<string, string>;
}

/** `&`, `<` and `>` are the only characters Slack reads as markup in text that is not plain_text */
export function escapeSlackText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * The link to the page of the notification, or null. It needs a validated origin (`validatedAppBaseUrl`), a path that
 * passes `isSafeNotificationLink`, and a result without `|`, `<`, `>` or white space (they would end the mrkdwn link).
 */
export function notificationUrl(
  path: string | null | undefined,
  baseUrl: string | null
): string | null {
  if (baseUrl === null || !isSafeNotificationLink(path)) return null;
  const url = `${baseUrl}${path}`;
  return /[|<>\s]/.test(url) ? null : url;
}

const nonEmpty = (value: string, fallback: string): string =>
  value.trim() === '' ? fallback : value;

type PlainText = { type: 'plain_text'; text: string; emoji: false };
export type SlackBlock =
  | { type: 'header'; text: PlainText }
  | {
      type: 'section';
      text: PlainText | { type: 'mrkdwn'; text: string };
    };

export interface SlackMessage {
  text: string;
  /** Always false: the top-level text is the (escaped) title and is not read as mrkdwn */
  mrkdwn: false;
  blocks: SlackBlock[];
}

/** The payload of a Slack Incoming Webhook. No button (an Incoming Webhook has no interactivity). */
export function buildSlackMessage(
  message: Pick<OutboundMessage, 'title' | 'text' | 'path'>,
  baseUrl: string | null = validatedAppBaseUrl()
): SlackMessage {
  const title = nonEmpty(message.title, EMPTY_TITLE);
  const blocks: SlackMessage['blocks'] = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: truncateToColumn(title, SLACK_HEADER_MAX),
        emoji: false,
      },
    },
    {
      type: 'section',
      text: {
        type: 'plain_text',
        text: truncateToColumn(
          nonEmpty(message.text, EMPTY_BODY),
          SLACK_SECTION_MAX
        ),
        emoji: false,
      },
    },
  ];
  const url = notificationUrl(message.path, baseUrl);
  if (url !== null)
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `<${url}|${LINK_LABEL}>` },
    });
  return {
    text: escapeSlackText(truncateToColumn(title, SLACK_TEXT_MAX)),
    mrkdwn: false,
    blocks,
  };
}

export interface WebhookBody {
  schema: typeof WEBHOOK_SCHEMA;
  id: string;
  type: WebhookNotificationType;
  severity: string;
  title: string;
  text: string;
  url: string | null;
  createdAt: string;
  data: Record<string, string>;
}

/** The JSON body of a generic webhook, version 1 */
export function buildWebhookBody(
  message: OutboundMessage,
  meta: { id: string; createdAt: Date },
  baseUrl: string | null = validatedAppBaseUrl()
): WebhookBody {
  return {
    schema: WEBHOOK_SCHEMA,
    id: meta.id,
    type: message.type,
    severity: message.severity,
    title: nonEmpty(message.title, EMPTY_TITLE),
    text: truncateToColumn(
      nonEmpty(message.text, EMPTY_BODY),
      WEBHOOK_TEXT_MAX
    ),
    url: notificationUrl(message.path, baseUrl),
    createdAt: meta.createdAt.toISOString(),
    data: { ...message.data },
  };
}

/** The headers of a webhook request */
export function webhookHeaders(id: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'User-Agent': 'Ceviora-Notify/1',
    'X-Ceviora-Delivery': id,
  };
}

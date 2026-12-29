/**
 * ADR-0031: why a send to a person's own destination failed, as a closed vocabulary (send-failure-codes.ts). Only
 * these codes are shown to a person, stored in `notification_logs.errorMessage` and returned by POST
 * /api/notifications/test. What the other side answered (its status line, its body, the text of the library's error)
 * and why Ceviora refused an address are never part of them: the first can carry anything, the second would let a
 * person probe our network by name.
 *
 * `classifySendFailure` does not change what a channel throws (callers test for `UnsafeOutboundUrlError` and the
 * Slack library's errors); it only reads it.
 */
import {
  UnsafeOutboundUrlError,
  normalizeHost,
} from '@/lib/security/outbound-url';
import type {
  ConfigFailureCode,
  SendFailureCode,
} from '@/app/lib/notifications/send-failure-codes';

export type {
  ConfigFailureCode,
  DestinationFailureCode,
  SendFailureCode,
} from '@/app/lib/notifications/send-failure-codes';

export interface SendFailure {
  status: 400 | 422 | 500;
  code: SendFailureCode;
  /**
   * What the destination answered (a number), or null for no answer. For the server's own log only: it is never in a
   * response or in `notification_logs`.
   */
  upstreamStatus?: number | null;
}

/** A setting of the person makes the send impossible (never contains a value of the setting) */
export class SendConfigError extends Error {
  constructor(readonly code: ConfigFailureCode) {
    super(code);
    this.name = 'SendConfigError';
  }
}

/**
 * The destination answered with `status`, or did not answer (`status` null: network error, timeout). The message holds
 * nothing of the answer.
 */
export class DestinationError extends Error {
  constructor(readonly status: number | null) {
    super(status === null ? 'Destination unreachable' : 'Destination answered');
    this.name = 'DestinationError';
  }
}

/**
 * True when a URL names the Slack Incoming Webhook host (it belongs in the Slack field, not in a webhook). The host
 * is normalized the way the outbound URL check does (lower case, no trailing dot), so `hooks.slack.com.` and its
 * percent-encoded forms (which the URL parser decodes) are recognized too.
 */
export function isSlackWebhookHostUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  try {
    return normalizeHost(new URL(raw).hostname) === 'hooks.slack.com';
  } catch {
    return false;
  }
}

const fromStatus = (status: number | null): SendFailure => {
  const code: SendFailureCode =
    status === 429
      ? 'DESTINATION_RATE_LIMITED'
      : status === null || status === 408 || status >= 500
        ? 'DESTINATION_UNAVAILABLE'
        : 'DESTINATION_REJECTED';
  return { status: 422, code, upstreamStatus: status };
};

/** The error itself and its `cause` / `original` chain (a few levels: the Slack library wraps what its fetch threw) */
export function chain(error: unknown): unknown[] {
  const seen: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined; depth++) {
    seen.push(current);
    if (typeof current !== 'object' || current === null) break;
    const next = current as { cause?: unknown; original?: unknown };
    current = next.cause ?? next.original;
  }
  return seen;
}

/** A failure known by its type */
function byType(item: unknown): SendFailure | null {
  if (item instanceof SendConfigError) return { status: 400, code: item.code };
  if (item instanceof UnsafeOutboundUrlError)
    return { status: 422, code: 'DESTINATION_NOT_ALLOWED' };
  if (item instanceof DestinationError) return fromStatus(item.status);
  return null;
}

/** The Slack library's own errors, by the fields it documents */
function bySlackLibrary(error: unknown): SendFailure | null {
  if (typeof error !== 'object' || error === null) return null;
  const { code, statusCode } = error as {
    code?: unknown;
    statusCode?: unknown;
  };
  if (code === 'slack_webhook_http_error')
    return fromStatus(typeof statusCode === 'number' ? statusCode : 500);
  if (code === 'slack_webhook_request_error') return fromStatus(null);
  return null;
}

/**
 * The failure a send error stands for. A config error and a refused address are known by their type; the Slack
 * library's errors by their documented fields (`slack_webhook_http_error` carries the `statusCode`,
 * `slack_webhook_request_error` means no answer). Anything else is UNKNOWN (500, the fixed text).
 */
export function classifySendFailure(error: unknown): SendFailure {
  for (const item of chain(error)) {
    const known = byType(item);
    if (known) return known;
  }
  return bySlackLibrary(error) ?? { status: 500, code: 'UNKNOWN' };
}

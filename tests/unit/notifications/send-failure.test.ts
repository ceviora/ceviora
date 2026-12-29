/** ADR-0031: a failed send is one code of a closed set; nothing of what the other side answered is part of it */
import { describe, expect, it } from 'vitest';
import {
  DestinationError,
  SendConfigError,
  classifySendFailure,
  isSlackWebhookHostUrl,
} from '@/app/lib/notifications/send-failure';
import { UnsafeOutboundUrlError } from '@/lib/security/outbound-url';
import {
  TestEmailNotVerifiedError,
  TestRecipientNotAllowedError,
} from '@/app/api/_lib/notifications/test-recipient';

const slackHttp = (statusCode: number) =>
  Object.assign(new Error('An HTTP protocol error occurred'), {
    code: 'slack_webhook_http_error',
    statusCode,
    body: 'secret body from the other side',
  });

describe('classifySendFailure', () => {
  it.each([
    'CHANNEL_NOT_ENABLED',
    'DESTINATION_MISSING',
    'CHANNEL_NOT_SUPPORTED',
    'WEBHOOK_URL_IS_SLACK',
  ] as const)('%s is a 400 for the person', code => {
    expect(classifySendFailure(new SendConfigError(code))).toEqual({
      status: 400,
      code,
    });
  });

  it('the recipient errors keep their class and give 400 with their code', () => {
    expect(classifySendFailure(new TestRecipientNotAllowedError())).toEqual({
      status: 400,
      code: 'TEST_EMAIL_OWN_ADDRESS_ONLY',
    });
    const unverified = new TestEmailNotVerifiedError();
    expect(unverified).toBeInstanceOf(TestRecipientNotAllowedError);
    expect(classifySendFailure(unverified)).toEqual({
      status: 400,
      code: 'TEST_EMAIL_NOT_VERIFIED',
    });
  });

  it('a refused address is a 422 and never says why', () => {
    for (const reason of ['host-not-allowed', 'private-address', 'dns'])
      expect(
        classifySendFailure(new UnsafeOutboundUrlError(reason))
      ).toMatchObject({
        status: 422,
        code: 'DESTINATION_NOT_ALLOWED',
      });
  });

  it('a webhook status: 429 limited, 408 and 5xx and no answer unavailable, other statuses rejected', () => {
    const code = (status: number | null) =>
      classifySendFailure(new DestinationError(status));
    expect(code(429)).toMatchObject({
      status: 422,
      code: 'DESTINATION_RATE_LIMITED',
    });
    for (const s of [408, 500, 502, 503, 599, null])
      expect(code(s)).toMatchObject({
        status: 422,
        code: 'DESTINATION_UNAVAILABLE',
      });
    for (const s of [301, 400, 401, 403, 404, 410, 422])
      expect(code(s)).toMatchObject({
        status: 422,
        code: 'DESTINATION_REJECTED',
      });
  });

  it('the Slack library: its HTTP error by status, its request error as no answer', () => {
    expect(classifySendFailure(slackHttp(404)).code).toBe(
      'DESTINATION_REJECTED'
    );
    expect(classifySendFailure(slackHttp(429)).code).toBe(
      'DESTINATION_RATE_LIMITED'
    );
    expect(classifySendFailure(slackHttp(503)).code).toBe(
      'DESTINATION_UNAVAILABLE'
    );
    expect(
      classifySendFailure(
        Object.assign(new Error('A request error occurred'), {
          code: 'slack_webhook_request_error',
          original: new Error('socket hang up'),
        })
      ).code
    ).toBe('DESTINATION_UNAVAILABLE');
  });

  it('the Slack library wrapping a refused address is still a refused address', () => {
    const wrapped = Object.assign(new Error('A request error occurred'), {
      code: 'slack_webhook_request_error',
      original: new UnsafeOutboundUrlError('private-address'),
    });
    expect(classifySendFailure(wrapped).code).toBe('DESTINATION_NOT_ALLOWED');
    const caused = new Error('x', {
      cause: new UnsafeOutboundUrlError('dns'),
    });
    expect(classifySendFailure(caused).code).toBe('DESTINATION_NOT_ALLOWED');
  });

  it('anything else, and anything that is not an error, is an unknown 500', () => {
    for (const e of [
      new Error('smtp down at 10.0.0.5'),
      new TypeError('x'),
      'text',
      null,
      undefined,
      42,
      { code: 'ECONNREFUSED' },
      { code: 'CHANNEL_NOT_ENABLED' }, // a plain object with a code of the set is not trusted
    ])
      expect(classifySendFailure(e)).toEqual({ status: 500, code: 'UNKNOWN' });
  });

  it('the code never contains the text of the error or the answer', () => {
    const out = JSON.stringify([
      classifySendFailure(slackHttp(404)),
      classifySendFailure(new DestinationError(500)),
      classifySendFailure(new Error('internal-host.corp:6379')),
    ]);
    expect(out).not.toContain('secret body');
    expect(out).not.toContain('internal-host');
    expect(new DestinationError(500).message).not.toMatch(/\d{3}/);
  });

  it('a cause chain that loops ends', () => {
    const a: { cause?: unknown } = new Error('a');
    a.cause = a;
    expect(classifySendFailure(a)).toEqual({ status: 500, code: 'UNKNOWN' });
  });
});

describe('isSlackWebhookHostUrl', () => {
  it('is true only for the Incoming Webhook host', () => {
    expect(
      isSlackWebhookHostUrl('https://hooks.slack.com/services/T0/B0/XXXX')
    ).toBe(true);
    expect(isSlackWebhookHostUrl('https://HOOKS.SLACK.COM/anything')).toBe(
      true
    );
    for (const v of [
      'https://hooks.slack.com./services/T/B/X',
      'https://hooks.slack.com../services/T/B/X',
      'https://hooks%2Eslack.com/services/T/B/X',
      'https://hooks.slack.com%2E/services/T/B/X',
    ])
      expect(isSlackWebhookHostUrl(v), v).toBe(true);
    for (const v of [
      'https://hooks.slack.com.evil.example/services/x',
      'https://example.com/hooks.slack.com',
      'https://slack.com/x',
      'not a url',
      '',
      undefined,
      null,
      12,
    ])
      expect(isSlackWebhookHostUrl(v), String(v)).toBe(false);
  });
});

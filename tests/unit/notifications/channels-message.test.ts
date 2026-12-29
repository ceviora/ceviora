/** ADR-0031: what the three channels send (Slack payload, webhook v1 body, the real mailer) and how they fail */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UnsafeOutboundUrlError } from '@/lib/security/outbound-url';
import { classifySendFailure } from '@/app/lib/notifications/send-failure';

const outbound = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/security/outbound-url', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/security/outbound-url')>()),
  safeOutboundFetch: (...a: unknown[]) => outbound.fetch(...a),
}));
const slack = vi.hoisted(() => ({ sent: vi.fn() }));
vi.mock('@slack/webhook', () => ({
  IncomingWebhook: class {
    send = (message: unknown) => slack.sent(message);
  },
}));
const mailer = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@/app/lib/services/email', () => ({
  EmailService: { sendEmail: (...a: unknown[]) => mailer.send(...a) },
}));

import { WebhookChannel } from '@/app/api/_lib/notifications/channels/webhook';
import { SlackChannel } from '@/app/api/_lib/notifications/channels/slack';
import { EmailChannel } from '@/app/api/_lib/notifications/channels/email';

const HOOK = 'https://hooks.example.com/notify/abcdef123456';
const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXX';
const payload = (over: Record<string, unknown> = {}) =>
  ({
    alertId: 'test-1',
    userId: 'u1',
    channel: 'WEBHOOK',
    recipient: HOOK,
    subject: 'Test Notification from Ceviora',
    content: 'This is a test.',
    ...over,
  }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  outbound.fetch.mockResolvedValue(
    new Response('{"secret":"x"}', { status: 200 })
  );
  slack.sent.mockResolvedValue({ text: 'ok' });
  mailer.send.mockResolvedValue({ success: true });
});

describe('WebhookChannel', () => {
  it('posts a ceviora.notification.v1 body with the user agent and delivery id', async () => {
    const result = await new WebhookChannel().send(payload());
    expect(result.success).toBe(true);
    const [url, init] = outbound.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(HOOK);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      'User-Agent': 'Ceviora-Notify/1',
      'X-Ceviora-Delivery': 'test-1',
    });
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({
      schema: 'ceviora.notification.v1',
      id: 'test-1',
      type: 'test',
      severity: 'INFO',
      title: 'Test Notification from Ceviora',
      text: 'This is a test.',
      data: {},
    });
    expect(Object.keys(body).sort()).toEqual(
      [
        'createdAt',
        'data',
        'id',
        'schema',
        'severity',
        'text',
        'title',
        'type',
        'url',
      ].sort()
    );
    // the old shape is gone
    for (const key of [
      'alertId',
      'subject',
      'content',
      'metadata',
      'timestamp',
    ])
      expect(body).not.toHaveProperty(key);
  });

  it('refuses a URL on the Slack host before anything is sent, with its own code', async () => {
    const error = await new WebhookChannel()
      .send(payload({ recipient: SLACK }))
      .catch(e => e);
    expect(classifySendFailure(error)).toEqual({
      status: 400,
      code: 'WEBHOOK_URL_IS_SLACK',
    });
    expect(outbound.fetch).not.toHaveBeenCalled();
  });

  it('a refused address stays an UnsafeOutboundUrlError (422 DESTINATION_NOT_ALLOWED)', async () => {
    outbound.fetch.mockRejectedValue(
      new UnsafeOutboundUrlError('private-address')
    );
    const error = await new WebhookChannel().send(payload()).catch(e => e);
    expect(error).toBeInstanceOf(UnsafeOutboundUrlError);
    expect(classifySendFailure(error).code).toBe('DESTINATION_NOT_ALLOWED');
  });

  it.each([
    [429, 'DESTINATION_RATE_LIMITED'],
    [503, 'DESTINATION_UNAVAILABLE'],
    [404, 'DESTINATION_REJECTED'],
  ])(
    'an answer of %i is %s, and the answer is not in the error',
    async (status, code) => {
      outbound.fetch.mockResolvedValue(
        new Response('internal detail 10.0.0.5', { status, statusText: 'Nope' })
      );
      const error = await new WebhookChannel().send(payload()).catch(e => e);
      expect(classifySendFailure(error)).toMatchObject({ status: 422, code });
      expect(String(error.message)).not.toContain('10.0.0.5');
      expect(String(error.message)).not.toContain('Nope');
    }
  );

  it('a network failure or a timeout is DESTINATION_UNAVAILABLE and the cause (an address) is dropped', async () => {
    outbound.fetch.mockRejectedValue(
      Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:443'), {
        code: 'ECONNREFUSED',
      })
    );
    const error = await new WebhookChannel().send(payload()).catch(e => e);
    expect(classifySendFailure(error).code).toBe('DESTINATION_UNAVAILABLE');
    expect(JSON.stringify([error.message, error.cause])).not.toContain(
      '10.1.2.3'
    );
  });

  it('a body that cannot be released does not change the outcome (success, or the status failure)', async () => {
    const ok = new Response('x', { status: 200 });
    vi.spyOn(ok.body!, 'cancel').mockRejectedValue(new Error('locked'));
    outbound.fetch.mockResolvedValue(ok);
    await expect(new WebhookChannel().send(payload())).resolves.toMatchObject({
      success: true,
    });
    const bad = new Response('x', { status: 503 });
    vi.spyOn(bad.body!, 'cancel').mockRejectedValue(new Error('locked'));
    outbound.fetch.mockResolvedValue(bad);
    const error = await new WebhookChannel().send(payload()).catch(e => e);
    expect(classifySendFailure(error).code).toBe('DESTINATION_UNAVAILABLE');
  });

  it('a Slack-host URL is refused whatever its spelling (trailing dot, case, encoded dot) before anything is sent', async () => {
    for (const recipient of [
      'https://hooks.slack.com./services/T/B/X',
      'https://HOOKS.SLACK.COM/services/T/B/X',
      'https://hooks%2Eslack.com/services/T/B/X',
      'https://hooks.slack.com%2E/services/T/B/X',
    ]) {
      const error = await new WebhookChannel()
        .send(payload({ recipient }))
        .catch(e => e);
      expect(classifySendFailure(error).code, recipient).toBe(
        'WEBHOOK_URL_IS_SLACK'
      );
    }
    expect(outbound.fetch).not.toHaveBeenCalled();
  });

  it('the response body is released, not read', async () => {
    const response = new Response('x', { status: 200 });
    const cancel = vi.spyOn(response.body!, 'cancel');
    outbound.fetch.mockResolvedValue(response);
    await new WebhookChannel().send(payload());
    expect(cancel).toHaveBeenCalled();
  });
});

describe('SlackChannel', () => {
  it('sends the plain_text payload built from the title and body', async () => {
    await new SlackChannel().send(
      payload({
        channel: 'SLACK',
        recipient: SLACK,
        subject: 'Hi <!channel>',
        content: 'Body *x*',
      })
    );
    const sent = slack.sent.mock.calls[0]![0] as {
      text: string;
      blocks: Array<{ type: string; text: { type: string; text: string } }>;
    };
    expect(sent.text).toBe('Hi &lt;!channel&gt;');
    expect(sent.blocks[0]).toMatchObject({
      type: 'header',
      text: { type: 'plain_text', text: 'Hi <!channel>' },
    });
    expect(sent.blocks[1]).toMatchObject({
      type: 'section',
      text: { type: 'plain_text', text: 'Body *x*' },
    });
    // the old layout (severity fields, a "View Alert" button to /dashboard/alerts) is gone
    expect(JSON.stringify(sent)).not.toMatch(
      /View Alert|dashboard\/alerts|CVSS|actions/
    );
  });

  it('no subject gives the fixed title, and the payload says mrkdwn is off', async () => {
    await new SlackChannel().send(
      payload({
        channel: 'SLACK',
        recipient: SLACK,
        subject: undefined,
        content: 'b',
      })
    );
    const sent = slack.sent.mock.calls[0]![0] as {
      text: string;
      mrkdwn: boolean;
      blocks: Array<{ text: { text: string } }>;
    };
    expect(sent.blocks[0]!.text.text).toBe('Ceviora notification');
    expect(sent.text).toBe('Ceviora notification');
    expect(sent.mrkdwn).toBe(false);
  });

  it('an empty recipient rejects and nothing is sent', async () => {
    await expect(
      new SlackChannel().send(payload({ channel: 'SLACK', recipient: '' }))
    ).rejects.toThrow();
    expect(slack.sent).not.toHaveBeenCalled();
  });

  it('a Slack HTTP error is classified by its status', async () => {
    slack.sent.mockRejectedValue(
      Object.assign(new Error('An HTTP protocol error occurred'), {
        code: 'slack_webhook_http_error',
        statusCode: 404,
      })
    );
    const error = await new SlackChannel()
      .send(payload({ channel: 'SLACK', recipient: SLACK }))
      .catch(e => e);
    expect(classifySendFailure(error).code).toBe('DESTINATION_REJECTED');
  });
});

describe('EmailChannel', () => {
  it('sends through the same mailer as the product mail, as escaped paragraphs, with no link to the old alerts page', async () => {
    await new EmailChannel().send(
      payload({
        channel: 'EMAIL',
        recipient: 'me@example.com',
        content: 'a <b>\nsecond & line',
      })
    );
    expect(mailer.send).toHaveBeenCalledTimes(1);
    const mail = mailer.send.mock.calls[0]![0] as {
      to: string;
      subject: string;
      html: string;
      text: string;
    };
    expect(mail.to).toBe('me@example.com');
    expect(mail.subject).toBe('Test Notification from Ceviora');
    expect(mail.html).toBe('<p>a &lt;b&gt;</p><p>second &amp; line</p>');
    expect(mail.text).toBe('a <b>\nsecond & line');
    expect(JSON.stringify(mail)).not.toContain('/dashboard/alerts');
  });

  it('a mail that was only rendered here is passed on as local', async () => {
    mailer.send.mockResolvedValue({ success: true, local: true });
    await expect(
      new EmailChannel().send(
        payload({ channel: 'EMAIL', recipient: 'me@example.com' })
      )
    ).resolves.toMatchObject({ success: true, local: true });
  });

  it('a mail that was not sent is an unknown failure (500) and carries no reason', async () => {
    mailer.send.mockResolvedValue({
      success: false,
      error: 'smtp 10.0.0.9 refused',
    });
    const error = await new EmailChannel()
      .send(payload({ channel: 'EMAIL', recipient: 'me@example.com' }))
      .catch(e => e);
    expect(classifySendFailure(error)).toEqual({
      status: 500,
      code: 'UNKNOWN',
    });
    expect(error.message).not.toContain('10.0.0.9');
  });
});

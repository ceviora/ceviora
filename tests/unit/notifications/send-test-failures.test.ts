/** ADR-0031: sendTestNotification fails with a code of the closed set, and the log keeps the code only */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifySendFailure } from '@/app/lib/notifications/send-failure';
import { UnsafeOutboundUrlError } from '@/lib/security/outbound-url';

const findUser = vi.fn();
const findSetting = vi.fn();
const logCreate = vi.fn();
const channelSend = vi.fn();
const findFirst = vi.fn();

vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    user: { findUnique: (...a: unknown[]) => findUser(...a) },
    notificationSetting: {
      findUnique: (...a: unknown[]) => findSetting(...a),
      findFirst: (...a: unknown[]) => findFirst(...a),
    },
    notificationLog: { create: (...a: unknown[]) => logCreate(...a) },
  },
}));
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueue: () => ({ add: vi.fn(), close: vi.fn() }),
}));
vi.mock('bullmq', () => ({
  Worker: class {
    on() {}
  },
}));
vi.mock('@/lib/config/redis.config', () => ({
  getBullMQConnection: () => ({}),
}));
vi.mock('@/app/api/_lib/notifications/channels/email', () => ({
  EmailChannel: class {
    send = (...a: unknown[]) => channelSend('EmailChannel', ...a);
  },
}));
vi.mock('@/app/api/_lib/notifications/channels/slack', () => ({
  SlackChannel: class {
    send = (...a: unknown[]) => channelSend('SlackChannel', ...a);
  },
}));
vi.mock('@/app/api/_lib/notifications/channels/webhook', () => ({
  WebhookChannel: class {
    send = (...a: unknown[]) => channelSend('WebhookChannel', ...a);
  },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

async function test(channel: string, settings: object | null, enabled = true) {
  findSetting.mockResolvedValue(
    settings === null ? null : { channel, isEnabled: enabled, settings }
  );
  const { NotificationService } =
    await import('@/app/api/_lib/notifications/service');
  const svc = new NotificationService();
  await new Promise(resolve => setTimeout(resolve, 0));
  return svc.sendTestNotification('u1', channel as never);
}
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'sent',
    e => classifySendFailure(e)
  );

beforeEach(() => {
  vi.clearAllMocks();
  findFirst.mockResolvedValue({ id: 'setting-1' });
  findUser.mockResolvedValue({
    id: 'u1',
    email: 'me@example.com',
    emailVerified: true,
  });
  channelSend.mockResolvedValue({ success: true, deliveredAt: new Date() });
});

describe('sendTestNotification failures', () => {
  it('a channel that is not saved as on is CHANNEL_NOT_ENABLED (400); nothing is sent', async () => {
    expect(await code(test('SLACK', null))).toEqual({
      status: 400,
      code: 'CHANNEL_NOT_ENABLED',
    });
    expect(
      await code(
        test(
          'SLACK',
          { webhookUrl: 'https://hooks.slack.com/services/T/B/X' },
          false
        )
      )
    ).toEqual({
      status: 400,
      code: 'CHANNEL_NOT_ENABLED',
    });
    expect(channelSend).not.toHaveBeenCalled();
  });

  it('SMS is CHANNEL_NOT_SUPPORTED (it used to answer success with nothing sent)', async () => {
    expect(await code(test('SMS', { phoneNumber: '+819012345678' }))).toEqual({
      status: 400,
      code: 'CHANNEL_NOT_SUPPORTED',
    });
    expect(channelSend).not.toHaveBeenCalled();
  });

  it.each([
    ['SLACK', { webhookUrl: null }],
    ['SLACK', {}],
    ['WEBHOOK', { url: '' }],
    ['WEBHOOK', {}],
  ])(
    '%s without a saved URL (%j) is DESTINATION_MISSING',
    async (channel, settings) => {
      expect(await code(test(channel, settings))).toEqual({
        status: 400,
        code: 'DESTINATION_MISSING',
      });
      expect(channelSend).not.toHaveBeenCalled();
    }
  );

  it('an unverified account address is TEST_EMAIL_NOT_VERIFIED', async () => {
    findUser.mockResolvedValue({
      id: 'u1',
      email: 'me@example.com',
      emailVerified: false,
    });
    expect(await code(test('EMAIL', {}))).toEqual({
      status: 400,
      code: 'TEST_EMAIL_NOT_VERIFIED',
    });
  });

  it('a send that is refused is logged with the code, never with the text of the error', async () => {
    channelSend.mockRejectedValue(
      new UnsafeOutboundUrlError('private-address')
    );
    expect(
      await code(test('WEBHOOK', { url: 'https://hooks.example.com/x/abcdef' }))
    ).toMatchObject({
      status: 422,
      code: 'DESTINATION_NOT_ALLOWED',
    });
    expect(logCreate).toHaveBeenCalledTimes(1);
    const data = (
      logCreate.mock.calls[0]![0] as { data: Record<string, unknown> }
    ).data;
    expect(data).toMatchObject({
      status: 'FAILED',
      errorMessage: 'DESTINATION_NOT_ALLOWED',
    });
    expect(JSON.stringify(data)).not.toContain('Destination not allowed');
  });

  it('an unknown failure is logged as UNKNOWN, not with its message', async () => {
    channelSend.mockRejectedValue(new Error('smtp 10.0.0.9 refused'));
    expect(
      await code(test('WEBHOOK', { url: 'https://hooks.example.com/x/abcdef' }))
    ).toEqual({
      status: 500,
      code: 'UNKNOWN',
    });
    const data = (
      logCreate.mock.calls[0]![0] as { data: Record<string, unknown> }
    ).data;
    expect(data['errorMessage']).toBe('UNKNOWN');
  });

  it('the test payload is a test: type test, and the channel gets the saved destination', async () => {
    await test('WEBHOOK', { url: 'https://hooks.example.com/x/abcdef' });
    const [, sent] = channelSend.mock.calls[0] as [
      string,
      { type: string; recipient: string },
    ];
    expect(sent.type).toBe('test');
    expect(sent.recipient).toBe('https://hooks.example.com/x/abcdef');
  });
});

describe('a person with no saved e-mail row (ADR-0031)', () => {
  it('can test e-mail: on by default, sent to the account address, and no delivery log is written (it needs a row)', async () => {
    findFirst.mockResolvedValue(null); // logDelivery looks the row up and finds none
    await expect(test('EMAIL', null)).resolves.toEqual({ local: false });
    const [, sent] = channelSend.mock.calls[0] as [
      string,
      { recipient: string },
    ];
    expect(sent.recipient).toBe('me@example.com');
    expect(logCreate).not.toHaveBeenCalled();
  });

  it('a saved row that is off is still CHANNEL_NOT_ENABLED', async () => {
    expect(await code(test('EMAIL', {}, false))).toEqual({
      status: 400,
      code: 'CHANNEL_NOT_ENABLED',
    });
  });

  it('Slack and webhook with no row are CHANNEL_NOT_ENABLED', async () => {
    for (const channel of ['SLACK', 'WEBHOOK'])
      expect(await code(test(channel, null))).toMatchObject({
        code: 'CHANNEL_NOT_ENABLED',
      });
  });
});

describe('where an e-mail test goes', () => {
  it.each([
    [{ email: 'victim@example.org' }],
    [{ email: ['me@example.com'] }],
    [{ email: null }],
  ])(
    'a saved address (%j) is never read: the account address',
    async settings => {
      await test('EMAIL', settings);
      const [, sent] = channelSend.mock.calls[0] as [
        string,
        { recipient: string },
      ];
      expect(sent.recipient).toBe('me@example.com');
    }
  );
});

describe('NotificationService channels and the local flag', () => {
  it('every channel is set in the constructor, so a send right after creation finds it', async () => {
    const { NotificationService } =
      await import('@/app/api/_lib/notifications/service');
    const svc = new NotificationService() as unknown as {
      channels: Map<string, unknown>;
    };
    expect([...svc.channels.keys()].sort()).toEqual([
      'EMAIL',
      'SLACK',
      'WEBHOOK',
    ]);
    findSetting.mockResolvedValue({
      channel: 'SLACK',
      isEnabled: true,
      settings: {
        webhookUrl: 'https://hooks.slack.com/services/T000/B000/XXXX',
      },
    });
    await expect(
      (
        svc as unknown as {
          sendTestNotification(u: string, c: string): Promise<unknown>;
        }
      ).sendTestNotification('u1', 'SLACK')
    ).resolves.toEqual({ local: false });
  });

  it('a mail that only rendered the message is reported as local; a sent one is not', async () => {
    channelSend.mockResolvedValueOnce({ success: true, local: true });
    await expect(test('EMAIL', {})).resolves.toEqual({ local: true });
    channelSend.mockResolvedValueOnce({ success: true });
    await expect(test('EMAIL', {})).resolves.toEqual({ local: false });
  });
});

describe('other failures of the service', () => {
  it('an unknown user is an unknown failure (500), and nothing is sent', async () => {
    findUser.mockResolvedValue(null);
    expect(
      await code(
        test('SLACK', { webhookUrl: 'https://hooks.slack.com/services/T/B/X' })
      )
    ).toEqual({
      status: 500,
      code: 'UNKNOWN',
    });
    expect(channelSend).not.toHaveBeenCalled();
  });

  it('a channel the service does not know is an unknown failure, logged as UNKNOWN', async () => {
    const { NotificationService } =
      await import('@/app/api/_lib/notifications/service');
    const svc = new NotificationService() as unknown as {
      processNotification(p: unknown): Promise<unknown>;
    };
    await expect(
      svc.processNotification({
        alertId: 'a',
        userId: 'u1',
        channel: 'FAX',
        recipient: 'x',
        content: 'c',
      })
    ).rejects.toThrow('Unsupported channel');
    expect(logCreate.mock.calls[0]?.[0]).toMatchObject({
      data: { errorMessage: 'UNKNOWN' },
    });
  });
});

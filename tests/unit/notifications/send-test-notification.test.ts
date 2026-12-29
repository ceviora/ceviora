/** NotificationService.sendTestNotification checks the recipient where it is chosen */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestRecipientNotAllowedError } from '@/app/api/_lib/notifications/test-recipient';

const findUser = vi.fn();
const findSetting = vi.fn();
const queueAdd = vi.fn();

vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    user: { findUnique: (...a: unknown[]) => findUser(...a) },
    notificationSetting: {
      findUnique: (...a: unknown[]) => findSetting(...a),
      findFirst: vi.fn(async () => null),
    },
    notificationLog: { create: vi.fn() },
  },
}));
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueue: () => ({ add: queueAdd, close: vi.fn() }),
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
    async initialize() {}
  },
}));
vi.mock('@/app/api/_lib/notifications/channels/slack', () => ({
  SlackChannel: class {},
}));
vi.mock('@/app/api/_lib/notifications/channels/webhook', () => ({
  WebhookChannel: class {},
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

async function service() {
  const { NotificationService } =
    await import('@/app/api/_lib/notifications/service');
  const svc = new NotificationService();
  const process = vi.fn(async () => ({ success: true, channel: 'EMAIL' }));
  (svc as unknown as { processNotification: unknown }).processNotification =
    process;
  return { svc, process };
}

beforeEach(() => {
  vi.clearAllMocks();
  findUser.mockResolvedValue({
    id: 'u1',
    email: 'me@example.com',
    emailVerified: true,
  });
});

describe('sendTestNotification (EMAIL)', () => {
  it.each([false, undefined, null])(
    'an account address that is not verified (%s) rejects and nothing is sent or queued',
    async emailVerified => {
      findUser.mockResolvedValue({
        id: 'u1',
        email: 'me@example.com',
        emailVerified,
      });
      findSetting.mockResolvedValue({
        channel: 'EMAIL',
        isEnabled: true,
        settings: { email: 'me@example.com' },
      });
      const { svc, process } = await service();
      await expect(
        svc.sendTestNotification('u1', 'EMAIL' as never)
      ).rejects.toBeInstanceOf(TestRecipientNotAllowedError);
      expect(process).not.toHaveBeenCalled();
    }
  );

  const saved = (email: unknown) =>
    findSetting.mockResolvedValue({
      channel: 'EMAIL',
      isEnabled: true,
      settings: { email },
    });

  it.each([['victim@example.org'], [['me@example.com']], [{ x: 1 }]])(
    'a saved address that is not the account address, or not a string (%j), is ignored: one send, to the account address',
    async email => {
      saved(email);
      const { svc, process } = await service();
      await svc.sendTestNotification('u1', 'EMAIL' as never);
      expect(process).toHaveBeenCalledTimes(1);
      const payload = (
        process.mock.calls[0] as unknown as [{ recipient: string }]
      )[0];
      expect(payload.recipient).toBe('me@example.com');
      expect(queueAdd).not.toHaveBeenCalled();
    }
  );

  it.each([' ME@example.com ', 'me@example.com', ''])(
    'the account address (%j) is the recipient, as the account has it',
    async email => {
      saved(email);
      const { svc, process } = await service();
      await svc.sendTestNotification('u1', 'EMAIL' as never);
      expect(process).toHaveBeenCalledTimes(1);
      const payload = (
        process.mock.calls[0] as unknown as [{ recipient: string }]
      )[0];
      expect(payload.recipient).toBe('me@example.com');
    }
  );
});

describe('sendTestNotification (other channels)', () => {
  it('a Slack test does not depend on the account email being verified', async () => {
    findUser.mockResolvedValue({
      id: 'u1',
      email: 'me@example.com',
      emailVerified: false,
    });
    findSetting.mockResolvedValue({
      channel: 'SLACK',
      isEnabled: true,
      settings: {
        webhookUrl: 'https://hooks.slack.com/services/T000/B000/XXXX',
      },
    });
    const { svc, process } = await service();
    await svc.sendTestNotification('u1', 'SLACK' as never);
    expect(process).toHaveBeenCalledTimes(1);
  });
});

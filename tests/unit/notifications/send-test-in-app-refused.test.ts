/** The test send of an enabled IN_APP row is CHANNEL_NOT_SUPPORTED (400): no log row, nothing sent (ADR-0031 §2) */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifySendFailure } from '@/app/lib/notifications/send-failure';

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

beforeEach(() => {
  vi.clearAllMocks();
  findFirst.mockResolvedValue({ id: 'setting-1' });
  findUser.mockResolvedValue({
    id: 'u1',
    email: 'me@example.com',
    emailVerified: true,
  });
});

describe('sendTestNotification of IN_APP', () => {
  it('an enabled IN_APP row is CHANNEL_NOT_SUPPORTED (400), writes no log row and sends nothing', async () => {
    findSetting.mockResolvedValue({
      channel: 'IN_APP',
      isEnabled: true,
      settings: {},
    });
    const { NotificationService } =
      await import('@/app/api/_lib/notifications/service');
    const failure = await new NotificationService()
      .sendTestNotification('u1', 'IN_APP' as never)
      .then(
        () => 'sent',
        e => classifySendFailure(e)
      );
    expect(failure).toEqual({ status: 400, code: 'CHANNEL_NOT_SUPPORTED' });
    expect(channelSend).not.toHaveBeenCalled();
    expect(logCreate).not.toHaveBeenCalled();
  });

  it('a disabled IN_APP row stays CHANNEL_NOT_ENABLED (the enabled check comes first)', async () => {
    findSetting.mockResolvedValue({
      channel: 'IN_APP',
      isEnabled: false,
      settings: {},
    });
    const { NotificationService } =
      await import('@/app/api/_lib/notifications/service');
    const failure = await new NotificationService()
      .sendTestNotification('u1', 'IN_APP' as never)
      .then(
        () => 'sent',
        e => classifySendFailure(e)
      );
    expect(failure).toEqual({ status: 400, code: 'CHANNEL_NOT_ENABLED' });
  });
});

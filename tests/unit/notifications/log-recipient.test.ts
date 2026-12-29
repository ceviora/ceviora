/** notification_logs.recipient never holds a Slack / webhook URL in full */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { maskDestination } from '@/app/lib/notifications/preference-redact';

const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXX';
const HOOK = 'https://hooks.example.com/notify/abcdef123456';

const findUser = vi.fn();
const findSetting = vi.fn();
const logCreate = vi.fn();

vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    user: { findUnique: (...a: unknown[]) => findUser(...a) },
    notificationSetting: {
      findUnique: (...a: unknown[]) => findSetting(...a),
      findFirst: vi.fn(async () => ({ id: 'setting-1' })),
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
const sent = { success: true, deliveredAt: new Date() };
vi.mock('@/app/api/_lib/notifications/channels/email', () => ({
  EmailChannel: class {
    async initialize() {}
    send = async () => sent;
  },
}));
vi.mock('@/app/api/_lib/notifications/channels/slack', () => ({
  SlackChannel: class {
    send = async () => sent;
  },
}));
vi.mock('@/app/api/_lib/notifications/channels/webhook', () => ({
  WebhookChannel: class {
    send = async () => sent;
  },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

async function test(channel: string, settings: object) {
  findSetting.mockResolvedValue({ channel, isEnabled: true, settings });
  const { NotificationService } =
    await import('@/app/api/_lib/notifications/service');
  const svc = new NotificationService();
  await new Promise(resolve => setTimeout(resolve, 0)); // the channels are set up after the constructor
  await svc.sendTestNotification('u1', channel as never);
}
const logged = () =>
  (logCreate.mock.calls[0] as unknown as [{ data: { recipient: string } }])[0]
    .data.recipient;

beforeEach(() => {
  vi.clearAllMocks();
  findUser.mockResolvedValue({
    id: 'u1',
    email: 'me@example.com',
    emailVerified: new Date(),
  });
});

describe('the recipient that is logged', () => {
  it('Slack: no URL in full', async () => {
    await test('SLACK', { webhookUrl: SLACK });
    expect(logged()).toBe('https://hooks.slack.com/services/…XXXX');
    expect(logged()).not.toContain('T000');
  });

  it('webhook: no URL in full', async () => {
    await test('WEBHOOK', { url: HOOK });
    expect(logged()).toBe('https://hooks.example.com/…3456');
    expect(logged()).not.toContain('abcdef');
  });
});

describe('maskDestination', () => {
  it('keeps the address and the last 4 characters; a value that is no URL keeps its last 4', () => {
    expect(maskDestination(SLACK)).toBe(
      'https://hooks.slack.com/services/…XXXX'
    );
    expect(maskDestination(HOOK)).toBe('https://hooks.example.com/…3456');
    expect(maskDestination('not a url at all')).toBe('… all');
  });

  it('is the same form on the screen and in the log, and idempotent', () => {
    for (const url of [SLACK, HOOK])
      expect(maskDestination(maskDestination(url))).toBe(maskDestination(url));
  });
});

/** ADR-0031: EmailService tells the caller when nothing left this machine (the JSON transport), and only then */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendMail = vi.fn(async () => ({ messageId: 'msg-1' }));
const createTransport = vi.fn(() => ({ sendMail }));
vi.mock('nodemailer', () => {
  const api = {
    createTransport,
    createTestAccount: vi.fn(),
    getTestMessageUrl: vi.fn(() => false),
  };
  return { default: api, ...api };
});
vi.mock('@/app/lib/prisma', () => ({
  prisma: { notificationLog: { create: vi.fn() } },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const KEYS = ['SMTP_HOST', 'EMAIL_DEV_TRANSPORT'];
async function send() {
  const { EmailService } = await import('@/app/lib/services/email');
  return EmailService.sendEmail({
    to: 'a@example.invalid',
    subject: 'S',
    html: '<p>Hi</p>',
  });
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  for (const key of KEYS) delete process.env[key];
});

describe('EmailService local flag', () => {
  it('no SMTP_HOST outside production: local true (the message is only rendered)', async () => {
    expect(await send()).toMatchObject({ success: true, local: true });
    expect(createTransport).toHaveBeenCalledWith({ jsonTransport: true });
  });

  it('with SMTP_HOST the mail goes to the server: no local flag', async () => {
    process.env['SMTP_HOST'] = 'smtp.example.test';
    const result = await send();
    expect(result.success).toBe(true);
    expect(result).not.toHaveProperty('local');
  });

  it('a failed send has no local flag', async () => {
    sendMail.mockRejectedValueOnce(new Error('boom'));
    const result = await send();
    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty('local');
  });
});

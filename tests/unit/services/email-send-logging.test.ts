/** EmailService.sendEmail: no delivery log row, and nothing of the body in the failure log */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendMail = vi.fn(async (_mail: unknown) => ({ messageId: 'msg-1' }));
vi.mock('nodemailer', () => {
  const api = {
    createTransport: vi.fn(() => ({ sendMail })),
    createTestAccount: vi.fn(async () => ({ user: 'u', pass: 'p' })),
    getTestMessageUrl: vi.fn(() => false),
  };
  return { default: api, ...api };
});

const create = vi.fn(async () => ({}));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { notificationLog: { create } },
}));
const loggerError = vi.fn();
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: (...a: unknown[]) => loggerError(...a),
  },
}));

// stand-ins built at run time so that no literal looks like a secret
const TOKEN = 'ef56'.repeat(16);
const BODY_MARK = 'body-mark-' + 'zq'.repeat(4);
const mail = {
  to: 'someone@example.test',
  subject: 'Subject',
  html: `<p>${BODY_MARK}</p><a href="https://app.example.test/accept?token=${TOKEN}">link</a>`,
};

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SMTP_HOST', 'smtp.example.invalid');
});

describe('EmailService.sendEmail', () => {
  it('a rejected send answers { success: false, error } and logs only the error', async () => {
    sendMail.mockRejectedValueOnce(new Error('smtp down'));
    const { EmailService } = await import('@/app/lib/services/email');
    const result = await EmailService.sendEmail(mail);
    expect(result).toEqual({ success: false, error: 'smtp down' });
    expect(loggerError).toHaveBeenCalledTimes(1);
    const args = loggerError.mock.calls[0] as unknown[];
    expect(args[0]).toBe('Email send failed:');
    const text = args
      .map(a => (a instanceof Error ? a.message : JSON.stringify(a)))
      .join(' ');
    expect(text).not.toContain(BODY_MARK);
    expect(text).not.toContain(TOKEN);
    expect(create).not.toHaveBeenCalled();
  });

  it('a delivered send logs no error and writes no notification log', async () => {
    const { EmailService } = await import('@/app/lib/services/email');
    const result = await EmailService.sendEmail(mail);
    expect(result.success).toBe(true);
    expect(loggerError).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});

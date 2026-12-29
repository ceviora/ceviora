/**
 * EmailService called `nodemailer.createTransporter(...)`, which does not exist (the API is `createTransport`), so
 * every email (team invitations, MFA, session notices) threw at runtime. Pins the transport selection and sending.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sendMail = vi.fn(async () => ({ messageId: 'msg-1' }));
const createTransport = vi.fn(() => ({ sendMail }));
const createTestAccount = vi.fn(async () => ({ user: 'ethereal-user', pass: 'ethereal-pass' }));

vi.mock('nodemailer', () => {
  const api = {
    createTransport,
    createTestAccount,
    getTestMessageUrl: vi.fn(() => false),
  };
  return { default: api, ...api };
});
const notificationLogCreate = vi.fn(async () => ({}));
vi.mock('@/app/lib/prisma', () => ({ prisma: { notificationLog: { create: notificationLogCreate } } }));

const SMTP_KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_DEV_TRANSPORT'];

async function send() {
  const { EmailService } = await import('@/app/lib/services/email');
  return EmailService.sendEmail({ to: ['a@example.invalid', 'b@example.invalid'], subject: 'S', html: '<p>Hi</p>' });
}

describe('EmailService transport', () => {
  beforeEach(() => {
    vi.resetModules();
    sendMail.mockClear();
    createTransport.mockClear();
    createTestAccount.mockClear();
    notificationLogCreate.mockClear();
    for (const key of SMTP_KEYS) delete process.env[key];
    (globalThis as { logger?: unknown }).logger ??= { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const key of SMTP_KEYS) delete process.env[key];
  });

  it('production: SMTP transport from SMTP_* with bounded timeouts, then sends', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SMTP_HOST', 'smtp.example.invalid');
    vi.stubEnv('SMTP_PORT', '2525');
    vi.stubEnv('SMTP_USER', 'mailer');
    vi.stubEnv('SMTP_PASS', 'pw');

    const result = await send();

    expect(result.success).toBe(true);
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'smtp.example.invalid',
        port: 2525,
        secure: false,
        auth: { user: 'mailer', pass: 'pw' },
        connectionTimeout: 10_000,
        socketTimeout: 30_000,
      })
    );
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: 'a@example.invalid, b@example.invalid', subject: 'S' }));
  });

  it('production: port 465 defaults to implicit TLS', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SMTP_HOST', 'smtp.example.invalid');
    vi.stubEnv('SMTP_PORT', '465');
    await send();
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ port: 465, secure: true }));
  });

  it('production: fails closed without SMTP_HOST (no transport, success: false)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const result = await send();
    expect(result.success).toBe(false);
    expect(createTransport).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('development default: renders locally (jsonTransport) and contacts no external service', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const result = await send();
    expect(result.success).toBe(true);
    expect(createTransport).toHaveBeenCalledWith({ jsonTransport: true });
    expect(createTestAccount).not.toHaveBeenCalled();
  });

  it('development: Ethereal only when EMAIL_DEV_TRANSPORT=ethereal', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('EMAIL_DEV_TRANSPORT', 'ethereal');
    const result = await send();
    expect(result.success).toBe(true);
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ host: 'smtp.ethereal.email' }));
  });

  it('development: Ethereal unavailable (offline) yields success: false instead of throwing', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('EMAIL_DEV_TRANSPORT', 'ethereal');
    createTestAccount.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND api.nodemailer.com'));
    const result = await send();
    expect(result.success).toBe(false);
    expect(sendMail).not.toHaveBeenCalled();
  });
});

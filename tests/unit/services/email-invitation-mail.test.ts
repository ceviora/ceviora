/**
 * The invitation mail as it is sent: the people-typed values are escaped in the HTML, and the mail service writes
 * nothing to the notification log (delivered or failed).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendMail = vi.fn(async (_mail: { html: string }) => ({
  messageId: 'msg-1',
}));
vi.mock('nodemailer', () => {
  const api = {
    createTransport: vi.fn(() => ({ sendMail })),
    createTestAccount: vi.fn(async () => ({ user: 'u', pass: 'p' })),
    getTestMessageUrl: vi.fn(() => false),
  };
  return { default: api, ...api };
});

const create = vi.fn(async (_arg: { data: { content?: string } }) => ({}));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { notificationLog: { create } },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// a stand-in for an invitation token, built at run time so that no literal looks like a secret
const TOKEN = 'cd34'.repeat(16);
const invitation = (over: Record<string, string> = {}) => ({
  to: 'invitee@example.test',
  teamName: 'Team A',
  inviterName: 'Owner',
  invitationUrl: `https://app.example.test/teams/accept-invitation?token=${TOKEN}`,
  expiresAt: new Date('2026-12-10T00:00:00Z'),
  ...over,
});
const sentHtml = () =>
  (sendMail.mock.calls.at(-1)?.[0] as { html: string }).html;

beforeEach(() => {
  vi.resetModules();
  create.mockClear();
  sendMail.mockClear();
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SMTP_HOST', 'smtp.example.invalid');
});

describe('the invitation mail and the notification log', () => {
  it('a delivered mail writes no delivery log', async () => {
    const { EmailService } = await import('@/app/lib/services/email');
    const result = await EmailService.sendTeamInvitation(invitation());
    expect(result.success).toBe(true);
    expect(sentHtml()).toContain(TOKEN); // the mail itself carries the link
    expect(create).not.toHaveBeenCalled();
  });

  it('a mail that fails to send writes no delivery log', async () => {
    sendMail.mockRejectedValueOnce(new Error('smtp down'));
    const { EmailService } = await import('@/app/lib/services/email');
    const result = await EmailService.sendTeamInvitation(invitation());
    expect(result.success).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('the invitation mail text part', () => {
  it('reads the names as written, not as HTML entities', async () => {
    const { EmailService } = await import('@/app/lib/services/email');
    await EmailService.sendTeamInvitation(
      invitation({
        inviterName: `O'Brien`,
        teamName: 'R&D',
        message: `Let's go <now>`,
      })
    );
    const text = (
      sendMail.mock.calls.at(-1)?.[0] as unknown as { text: string }
    ).text;
    expect(text).toContain(`O'Brien`);
    expect(text).toContain('R&D');
    expect(text).toContain(`Let's go <now>`);
    expect(text).not.toMatch(/&(?:#39|amp|lt|gt|quot);/);
  });
});

describe('the invitation mail HTML', () => {
  const LINK = '<a href="https://evil.example.test/">sign in again</a>';
  const BREAK = '"><img src=x onerror=alert(1)>';

  it.each([
    ['message', { message: LINK }],
    ['message', { message: BREAK }],
    ['inviterName', { inviterName: LINK }],
    ['teamName', { teamName: BREAK }],
  ])(
    'a %s with markup is escaped, never sent as markup',
    async (_field, over) => {
      const { EmailService } = await import('@/app/lib/services/email');
      await EmailService.sendTeamInvitation(invitation(over));
      const html = sentHtml();
      expect(html).not.toContain('<a href="https://evil.example.test/">');
      expect(html).not.toContain('<img src=x');
      expect(html).toMatch(/&lt;(a href|img src)/);
    }
  );

  it('keeps the real accept link working', async () => {
    const { EmailService } = await import('@/app/lib/services/email');
    await EmailService.sendTeamInvitation(invitation());
    expect(sentHtml()).toContain(
      `href="https://app.example.test/teams/accept-invitation?token=${TOKEN}"`
    );
  });
});

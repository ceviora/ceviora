// @vitest-environment node
/**
 * The cancel and the resend routes are behind the unified rate limiter (it acts when UNIFIED_RATE_LIMITING=true, set
 * before the routes are loaded): 20 an hour per user. The cancel has a counter of its own; the resend shares the counter
 * of new invitations (the same mail budget). The 21st request is a 429 whatever the invitation, and another user is not
 * affected. In-memory counting, no Redis.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { call, type Handler } from '../../helpers/route-call';

vi.stubEnv('JWT_SECRET', 'team-invitation-rate-limit-test-key-0123456789abcd');
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  teamInvitation: { findUnique: vi.fn(), update: vi.fn() },
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: db }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: {
    log: vi.fn(async () => undefined),
    logTeamEvent: vi.fn(async () => undefined),
  },
}));
vi.mock('@/app/lib/services/email', () => ({
  EmailService: { sendTeamInvitation: vi.fn(async () => ({ success: true })) },
}));

let auth: typeof import('@/app/api/_lib/auth');
let cancel: { DELETE: Handler };
let resend: { POST: Handler };
let members: { POST: Handler };
const redisUrl = process.env['REDIS_URL'];

beforeAll(async () => {
  vi.resetModules();
  process.env['UNIFIED_RATE_LIMITING'] = 'true';
  delete process.env['REDIS_URL'];
  db.user.findUnique.mockImplementation(
    async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      name: 'U',
      email: `${where.id}@example.invalid`,
      role: 'USER',
      deletedAt: null,
      lockedUntil: null,
      userPermissions: [],
      teamMembers: [],
    })
  );
  db.teamMember.findFirst.mockResolvedValue({ id: 'm', role: 'OWNER' });
  db.teamInvitation.findUnique.mockResolvedValue(null);
  auth = await import('@/app/api/_lib/auth');
  cancel =
    (await import('@/app/api/teams/[teamId]/invitations/[invitationId]/route')) as unknown as {
      DELETE: Handler;
    };
  members =
    (await import('@/app/api/teams/[teamId]/members/route')) as unknown as {
      POST: Handler;
    };
  resend =
    (await import('@/app/api/teams/[teamId]/invitations/[invitationId]/resend/route')) as unknown as {
      POST: Handler;
    };
});
afterAll(() => {
  delete process.env['UNIFIED_RATE_LIMITING'];
  if (redisUrl) process.env['REDIS_URL'] = redisUrl;
  vi.resetModules();
  vi.unstubAllEnvs();
});

const jwt = (who: string) =>
  auth.signAccessToken({
    sub: who,
    email: `${who}@example.invalid`,
    role: 'USER',
  });
const cancelAs = (who: string, i = 0) =>
  call(cancel.DELETE, 'DELETE', `/api/teams/t/invitations/i${i}`, {
    bearer: jwt(who),
    params: { teamId: 't', invitationId: `i${i}` },
    allowEmptyBody: true,
    headers: { 'x-ceviora-client-ip': '198.51.100.131' },
  });
const resendAs = (who: string, i = 0) =>
  call(resend.POST, 'POST', `/api/teams/t/invitations/i${i}/resend`, {
    bearer: jwt(who),
    params: { teamId: 't', invitationId: `i${i}` },
    allowEmptyBody: true,
    headers: { 'x-ceviora-client-ip': '198.51.100.131' },
  });

describe('invitation cancel / resend rate limit', () => {
  it('the 21st cancel in an hour is a 429; another user and the resend counter are not affected', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 20; i++)
      statuses.push((await cancelAs('rl-a', i)).status);
    expect(statuses).not.toContain(429); // 404 (no such invitation): counted, not limited
    expect((await cancelAs('rl-a', 21)).status).toBe(429);
    expect((await cancelAs('rl-b')).status).not.toBe(429);
    expect((await resendAs('rl-a')).status).not.toBe(429);
  });

  it('the 21st resend in an hour is a 429', async () => {
    for (let i = 0; i < 20; i++)
      expect((await resendAs('rl-c', i)).status).not.toBe(429);
    expect((await resendAs('rl-c', 21)).status).toBe(429);
  });

  it('a resend and a new invitation share one budget of 20 an hour (the same counter)', async () => {
    const invite = (who: string) =>
      call(members.POST, 'POST', '/api/teams/t/members', {
        bearer: jwt(who),
        params: { teamId: 't' },
        body: { nope: true }, // counted before the body is read: a 400, not a 429
        headers: { 'x-ceviora-client-ip': '198.51.100.131' },
      });
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await invite('rl-d')).status);
    for (let i = 0; i < 10; i++)
      statuses.push((await resendAs('rl-d', i)).status);
    expect(statuses).not.toContain(429);
    expect((await resendAs('rl-d', 21)).status).toBe(429);
    expect((await invite('rl-d')).status).toBe(429);
  });
});

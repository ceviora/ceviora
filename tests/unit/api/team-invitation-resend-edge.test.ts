// @vitest-environment node
/**
 * The edge of "never resent" (PR #390 TDA-18 / CRO-13): an invitation whose updatedAt is at most 2,000 ms after its
 * createdAt was never resent and its first resend is not held (200); 2,001 ms means a resend happened a moment ago and
 * the five-minute interval applies (429). createdAt is a minute ago, so the interval (counted from updatedAt) is still
 * running for the 2,001 ms case.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { call, type Handler } from '../../helpers/route-call';

vi.stubEnv('JWT_SECRET', 'team-invitation-edge-test-key-0123456789abcdef012');
vi.stubEnv('JWT_REFRESH_SECRET', undefined);
vi.stubEnv('APP_URL', 'https://app.example.test');
vi.stubEnv('NEXT_PUBLIC_APP_URL', '');

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  teamInvitation: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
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
const sendTeamInvitation = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/services/email', () => ({
  EmailService: { sendTeamInvitation },
}));

let auth: typeof import('@/app/api/_lib/auth');
let resend: { POST: Handler };

beforeAll(async () => {
  vi.resetModules();
  auth = await import('@/app/api/_lib/auth');
  resend =
    (await import('@/app/api/teams/[teamId]/invitations/[invitationId]/resend/route')) as unknown as {
      POST: Handler;
    };
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

const MINUTE = 60_000;
const invitation = (gap: number) => {
  const createdAt = new Date(Date.now() - MINUTE);
  return {
    id: 'inv-1',
    teamId: 'team-A',
    email: 'invitee@example.test',
    role: 'MEMBER',
    status: 'PENDING',
    invitedById: 'owner',
    createdAt,
    updatedAt: new Date(createdAt.getTime() + gap),
    team: { name: 'Team A', isActive: true, deletedAt: null },
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  db.user.findUnique.mockResolvedValue({
    id: 'owner',
    name: 'Owner',
    email: 'owner@example.invalid',
    role: 'USER',
    deletedAt: null,
    lockedUntil: null,
    userPermissions: [],
    teamMembers: [],
  });
  db.teamMember.findFirst.mockResolvedValue({ id: 'm-owner', role: 'OWNER' });
  db.teamInvitation.findFirst.mockResolvedValue(null);
  db.teamInvitation.update.mockResolvedValue({});
  sendTeamInvitation.mockResolvedValue({ success: true });
});

const post = () =>
  call(resend.POST, 'POST', '/api/teams/team-A/invitations/inv-1/resend', {
    bearer: auth.signAccessToken({
      sub: 'owner',
      email: 'owner@example.invalid',
      role: 'USER',
    }),
    params: { teamId: 'team-A', invitationId: 'inv-1' },
    allowEmptyBody: true,
  });

describe('resend: the 2-second edge of "never resent"', () => {
  it('updatedAt 2,000 ms after createdAt: never resent, 200', async () => {
    db.teamInvitation.findUnique.mockResolvedValue(invitation(2_000));
    expect((await post()).status).toBe(200);
    expect(sendTeamInvitation).toHaveBeenCalledTimes(1);
  });

  it('updatedAt 2,001 ms after createdAt: a resend happened, 429 with Retry-After and nothing is sent', async () => {
    db.teamInvitation.findUnique.mockResolvedValue(invitation(2_001));
    const res = await post();
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(sendTeamInvitation).not.toHaveBeenCalled();
    expect(db.teamInvitation.update).not.toHaveBeenCalled();
  });
});

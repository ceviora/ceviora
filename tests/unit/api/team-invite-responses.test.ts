// @vitest-environment node
/** POST /api/teams/[teamId]/members: what each refusal of the invitation service becomes on the wire. */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { NextRequest } from 'next/server';

vi.stubEnv('JWT_SECRET', 'team-invite-responses-test-key-0123456789abcdef01');
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const invitations = vi.hoisted(() => ({ createInvitation: vi.fn() }));
vi.mock('@/app/lib/services/team-invitation', () => ({
  TeamInvitationService: invitations,
}));
const prismaMock = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn(), findMany: vi.fn() },
  teamInvitation: { findMany: vi.fn() },
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: prismaMock }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: {
    log: vi.fn(async () => undefined),
    logTeamEvent: vi.fn(async () => undefined),
  },
}));

let auth: typeof import('@/app/api/_lib/auth');
let route: typeof import('@/app/api/teams/[teamId]/members/route');

beforeAll(async () => {
  vi.resetModules();
  auth = await import('@/app/api/_lib/auth');
  route = await import('@/app/api/teams/[teamId]/members/route');
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.user.findUnique.mockResolvedValue({
    name: null,
    deletedAt: null,
    lockedUntil: null,
    userPermissions: [],
    id: 'owner',
    email: 'owner@example.invalid',
    role: 'USER',
    isActive: true,
    teamMembers: [
      { teamId: 'team-A', role: 'OWNER', leftAt: null, team: { id: 'team-A' } },
    ],
  });
  prismaMock.teamMember.findFirst.mockResolvedValue({
    id: 'm-owner',
    teamId: 'team-A',
    userId: 'owner',
    role: 'OWNER',
    leftAt: null,
  });
});

const post = (who: string | null = 'owner') =>
  route.POST(
    new NextRequest('http://localhost:33000/api/teams/team-A/members', {
      method: 'POST',
      headers: {
        host: 'localhost:33000',
        'content-type': 'application/json',
        ...(who
          ? {
              authorization: `Bearer ${auth.signAccessToken({ sub: who, email: `${who}@example.invalid`, role: 'USER' })}`,
            }
          : {}),
      },
      body: JSON.stringify({ email: 'bob@example.com', role: 'MEMBER' }),
    }),
    { params: Promise.resolve({ teamId: 'team-A' }) }
  );

describe('the answer to a refused invitation', () => {
  it.each([
    [
      'Invitation e-mail could not be sent',
      503,
      {
        error: 'Invitation e-mail could not be sent',
        code: 'INVITATION_MAIL_FAILED',
      },
    ],
    [
      'Invitation e-mail is not configured',
      503,
      {
        error: 'Invitation e-mail is not configured',
        code: 'INVITATION_MAIL_NOT_CONFIGURED',
      },
    ],
    [
      'No account exists for this email address',
      400,
      { error: 'No account exists for this email address' },
    ],
    ['Failed to create invitation', 500, { error: 'Failed to invite member' }],
    [
      'An invitation is already pending for this email',
      400,
      { error: 'An invitation is already pending for this email' },
    ],
    [
      'User is already a team member',
      400,
      { error: 'User is already a team member' },
    ],
  ])('%s is %s', async (error, status, body) => {
    invitations.createInvitation.mockResolvedValue({ success: false, error });
    const res = await post();
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(body);
  });

  it('a 500 says nothing of the inside of the service', async () => {
    invitations.createInvitation.mockResolvedValue({
      success: false,
      error: 'Failed to create invitation',
    });
    const res = await post();
    expect(JSON.stringify(await res.json())).not.toMatch(/create invitation/i);
  });

  it('a created invitation is 201, and a request without a token is 401', async () => {
    invitations.createInvitation.mockResolvedValue({
      success: true,
      invitationId: 'inv-1',
    });
    expect((await post()).status).toBe(201);
    expect((await post(null)).status).toBe(401);
  });
});

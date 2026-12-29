// @vitest-environment node
/**
 * Team.name is unique across teams: renaming to (or creating with) a name another team holds is a 409 with one neutral
 * text, never the generic 500 (CWE-203: the 500 told that the name is taken by someone else's team). A unique violation
 * of the slug is not this one.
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

vi.stubEnv('JWT_SECRET', 'team-name-conflict-test-key-0123456789abcdef0123');
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  team: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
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

let auth: typeof import('@/app/api/_lib/auth');
let teamRoute: { PATCH: Handler };
let teamsRoute: { POST: Handler };

beforeAll(async () => {
  vi.resetModules();
  auth = await import('@/app/api/_lib/auth');
  teamRoute = (await import('@/app/api/teams/[teamId]/route')) as unknown as {
    PATCH: Handler;
  };
  teamsRoute = (await import('@/app/api/teams/route')) as unknown as {
    POST: Handler;
  };
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

const p2002 = (meta: Record<string, unknown>) =>
  Object.assign(new Error('Unique constraint failed on the fields: (`name`)'), {
    code: 'P2002',
    meta,
  });

beforeEach(() => {
  vi.clearAllMocks();
  db.user.findUnique.mockResolvedValue({
    id: 'u1',
    name: 'U',
    email: 'u1@example.invalid',
    role: 'SUPER_ADMIN',
    deletedAt: null,
    lockedUntil: null,
    userPermissions: [],
    teamMembers: [],
  });
  db.teamMember.findFirst.mockResolvedValue({ id: 'm1', role: 'OWNER' });
  db.team.findUnique.mockResolvedValue(null);
});

const bearer = () =>
  auth.signAccessToken({
    sub: 'u1',
    email: 'u1@example.invalid',
    role: 'SUPER_ADMIN',
  });
const rename = () =>
  call(teamRoute.PATCH, 'PATCH', '/api/teams/team-A', {
    bearer: bearer(),
    params: { teamId: 'team-A' },
    body: { name: 'Taken name' },
  });
const create = () =>
  call(teamsRoute.POST, 'POST', '/api/teams', {
    bearer: bearer(),
    body: { name: 'Taken name', slug: 'fresh-slug' },
  });

const NEUTRAL = {
  error: 'Team name is unavailable',
  code: 'TEAM_NAME_UNAVAILABLE',
};

describe.each([
  ['rename', rename, db.team.update],
  ['create', create, db.team.create],
] as const)('%s onto a name that is taken', (_name, act, write) => {
  it.each([
    ['target', { target: ['name'] }],
    [
      'pg adapter fields',
      { driverAdapterError: { cause: { constraint: { fields: ['name'] } } } },
    ],
    ['no detail', {}],
  ])('409 with the neutral text (%s)', async (_label, meta) => {
    write.mockRejectedValue(p2002(meta));
    const res = await act();
    expect(res.status).toBe(409);
    expect(res.body).toEqual(NEUTRAL);
  });

  it('another error stays a 500 that says nothing of its inside', async () => {
    write.mockRejectedValue(new Error('connection to "db" refused'));
    const res = await act();
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/refused|db/);
  });
});

describe('the shape the pg adapter reports (constraint.index)', () => {
  const byIndex = (index: string) =>
    p2002({ driverAdapterError: { cause: { constraint: { index } } } });

  it.each([
    ['rename', rename, db.team.update],
    ['create', create, db.team.create],
  ] as const)(
    '%s: teams_name_key is a 409, teams_slug_key stays a 500',
    async (_n, act, write) => {
      write.mockRejectedValue(byIndex('teams_name_key'));
      expect((await act()).status).toBe(409);
      write.mockRejectedValue(byIndex('teams_slug_key'));
      expect((await act()).status).toBe(500);
    }
  );
});

describe('create: a violation of the slug is not the name one', () => {
  it('a slug race stays a 500 (the slug is checked before, with its own 400)', async () => {
    db.team.create.mockRejectedValue(p2002({ target: ['slug'] }));
    const res = await create();
    expect(res.status).toBe(500);
  });
});

/**
 * Next.js 16 passes route `params` as a Promise. PATCH / DELETE of /api/teams/[teamId] and DELETE of
 * /api/teams/[teamId]/members/[memberId] read it synchronously: teamId was undefined, and Prisma drops an undefined
 * filter, so "is the user an OWNER / ADMIN of this team" matched the user's membership in ANY team.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

type Where = { teamId?: string; userId?: string; role?: string | { in: string[] }; id?: string; leftAt?: null };
// user-1 is the OWNER of team-A only; member-B belongs to team-B
const MEMBERSHIPS = [
  { id: 'm-1', teamId: 'team-A', userId: 'user-1', role: 'OWNER', leftAt: null },
  { id: 'm-B', teamId: 'team-B', userId: 'user-2', role: 'MEMBER', leftAt: null },
];
const matches = (m: (typeof MEMBERSHIPS)[number], where: Where) =>
  Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true; // what Prisma does with an undefined filter
    if (key === 'role') return typeof value === 'object' ? (value as { in: string[] }).in.includes(m.role) : m.role === value;
    return (m as Record<string, unknown>)[key] === value;
  });

const prismaMock = vi.hoisted(() => ({
  teamMember: { findFirst: vi.fn(), update: vi.fn(async () => ({})), count: vi.fn(async () => 2) },
  team: { update: vi.fn(async () => ({})) },
  $transaction: vi.fn(async (fn: unknown) => (typeof fn === 'function' ? fn(prismaMock) : [])),
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: prismaMock }));
vi.mock('@/app/lib/services/audit', () => ({ AuditService: { log: vi.fn(async () => undefined), logTeamEvent: vi.fn(async () => undefined) } }));
// RBAC itself is covered elsewhere: here the handler runs as user-1 (a USER, not a SUPER_ADMIN)
vi.mock('@/app/lib/auth/rbac', () => ({
  createProtectedHandler:
    (handler: (req: NextRequest, ctx: unknown) => Promise<Response>) => (req: NextRequest, ctx: unknown) => {
      (req as unknown as { user: unknown }).user = { id: 'user-1', email: 'u1@example.invalid', role: 'USER' };
      return handler(req, ctx);
    },
}));

let teamRoute: typeof import('@/app/api/teams/[teamId]/route');
let memberRoute: typeof import('@/app/api/teams/[teamId]/members/[memberId]/route');

beforeAll(async () => {
  // vitest runs with isolate: false: drop modules another file cached with its own mocks, so this file's mocks bind
  vi.resetModules();
  teamRoute = await import('@/app/api/teams/[teamId]/route');
  memberRoute = await import('@/app/api/teams/[teamId]/members/[memberId]/route');
});
afterAll(() => vi.resetModules());
beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.teamMember.findFirst.mockImplementation(async ({ where }: { where: Where }) => MEMBERSHIPS.find(m => matches(m, where)) ?? null);
});

const call = (method: string, body?: unknown) =>
  new NextRequest('http://localhost:33000/api/teams/x', {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

describe('an OWNER of team-A on team-B', () => {
  it('cannot PATCH team-B', async () => {
    const res = await teamRoute.PATCH(call('PATCH', { name: 'renamed' }), { params: Promise.resolve({ teamId: 'team-B' }) });
    expect(res.status).toBe(403);
    expect(prismaMock.team.update).not.toHaveBeenCalled();
  });

  it('cannot DELETE team-B', async () => {
    const res = await teamRoute.DELETE(call('DELETE'), { params: Promise.resolve({ teamId: 'team-B' }) });
    expect(res.status).toBe(403);
    expect(prismaMock.team.update).not.toHaveBeenCalled();
  });

  it('cannot remove a member of team-B', async () => {
    const res = await memberRoute.DELETE(call('DELETE'), { params: Promise.resolve({ teamId: 'team-B', memberId: 'm-B' }) });
    expect(res.status).toBe(403);
    expect(prismaMock.teamMember.update).not.toHaveBeenCalled();
  });

  it('looks the membership up with the teamId of the URL', async () => {
    await teamRoute.PATCH(call('PATCH', { name: 'x' }), { params: Promise.resolve({ teamId: 'team-B' }) });
    expect(prismaMock.teamMember.findFirst.mock.calls[0]?.[0].where.teamId).toBe('team-B');
  });

  it('can still PATCH and DELETE team-A', async () => {
    expect((await teamRoute.PATCH(call('PATCH', { name: 'renamed' }), { params: Promise.resolve({ teamId: 'team-A' }) })).status).toBe(200);
    expect((await teamRoute.DELETE(call('DELETE'), { params: Promise.resolve({ teamId: 'team-A' }) })).status).toBe(200);
  });
});

// @vitest-environment node
/**
 * DELETE /api/teams/[teamId] deletes a team once: `deletedAt` starts the 30 days after which the data of its projects is
 * removed, so a second request must not move it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('deleting a team twice', () => {
  let db: PrismaClient;
  let route: { DELETE: Handler };
  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  const teams: string[] = [];
  const call = callerFor(users, { clientIp: '198.51.100.85' });
  const remove = (as: string, teamId: string) =>
    call(route.DELETE, 'DELETE', `/api/teams/${teamId}`, {
      as,
      params: { teamId },
    });
  const team = async (name: string) => {
    const t = await db.team.create({
      data: {
        name: `${name}-${stamp}`,
        slug: `${name}-${stamp}`,
        members: { create: { userId: users['owner']!.id, role: 'OWNER' } },
      },
    });
    teams.push(t.id);
    return t.id;
  };
  const deletions = (teamId: string) =>
    db.auditLog.count({ where: { resource: 'team', resourceId: teamId } });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    route = (await import('@/app/api/teams/[teamId]/route')) as never;
    for (const [key, role] of [
      ['owner', 'ADMIN'],
      ['super', 'SUPER_ADMIN'],
      ['outsider', 'ADMIN'],
    ] as const) {
      const u = await db.user.create({
        data: {
          email: `${key}-td-${stamp}@example.test`,
          passwordHash: 'x',
          role,
        },
      });
      users[key] = {
        id: u.id,
        jwt: signAccessToken({ sub: u.id, email: u.email, role }),
      };
    }
  });

  afterAll(async () => {
    if (!db) return;
    await db.auditLog.deleteMany({
      where: { resource: 'team', resourceId: { in: teams } },
    });
    await db.team.deleteMany({ where: { id: { in: teams } } });
    await db.user.deleteMany({
      where: { id: { in: Object.values(users).map(u => u.id) } },
    });
    await db.$disconnect();
  });

  it.each(['owner', 'super'])(
    'the second request of %s is 404, moves nothing and records nothing',
    async again => {
      const id = await team(`td-${again}`);
      const other = await team(`td-other-${again}`);
      expect((await remove('owner', id)).status).toBe(200);
      const first = await db.team.findUniqueOrThrow({ where: { id } });
      expect(first.deletedAt).not.toBeNull();
      expect(first.isActive).toBe(false);
      expect(await deletions(id)).toBe(1);

      expect((await remove(again, id)).status).toBe(404);
      const second = await db.team.findUniqueOrThrow({ where: { id } });
      expect(second.deletedAt).toEqual(first.deletedAt);
      expect(await deletions(id)).toBe(1);
      // only the named team
      const beside = await db.team.findUniqueOrThrow({ where: { id: other } });
      expect(beside).toMatchObject({ deletedAt: null, isActive: true });
    }
  );

  it('a team that does not exist is 404 for a SUPER_ADMIN, and 403 for a person outside the team', async () => {
    expect((await remove('super', `none-${stamp}`)).status).toBe(404);
    const id = await team('td-outside');
    expect((await remove('outsider', id)).status).toBe(403);
    const row = await db.team.findUniqueOrThrow({ where: { id } });
    expect(row.deletedAt).toBeNull();
  });
});

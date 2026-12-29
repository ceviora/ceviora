// @vitest-environment node
/**
 * A team has no settings and a user no avatarUrl (the columns are gone): a body that sends settings is accepted and
 * the key is ignored, and no team route returns either name.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('team routes and the dropped columns', () => {
  let db: PrismaClient;
  let list: { GET: Handler; POST: Handler };
  let one: { GET: Handler; PATCH: Handler };
  let members: { GET: Handler };
  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  const teams: string[] = [];
  let teamId = '';
  const call = callerFor(users, { clientIp: '198.51.100.84' });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    list = (await import('@/app/api/teams/route')) as never;
    one = (await import('@/app/api/teams/[teamId]/route')) as never;
    members = (await import('@/app/api/teams/[teamId]/members/route')) as never;
    const user = await db.user.create({
      data: {
        email: `owner-ts-${stamp}@example.test`,
        passwordHash: 'x',
        name: 'owner',
        role: 'ADMIN', // team:create
      },
    });
    users['owner'] = {
      id: user.id,
      jwt: signAccessToken({ sub: user.id, email: user.email, role: 'ADMIN' }),
    };
    const team = await db.team.create({
      data: {
        name: `ts-${stamp}`,
        slug: `ts-${stamp}`,
      },
    });
    teams.push(team.id);
    teamId = team.id;
    await db.teamMember.create({
      data: { userId: user.id, teamId, role: 'OWNER' },
    });
  });

  afterAll(async () => {
    await db.auditLog.deleteMany({
      where: { resource: 'team', resourceId: { in: teams } },
    });
    await db.team.deleteMany({ where: { id: { in: teams } } });
    await db.user.deleteMany({
      where: { id: { in: Object.values(users).map(u => u.id) } },
    });
    await db.$disconnect();
  });

  it('the list does not carry settings', async () => {
    const res = await call(list.GET, 'GET', '/api/teams', { as: 'owner' });
    expect(res.status).toBe(200);
    const mine = JSON.stringify(res.body);
    expect(mine).toContain(`ts-${stamp}`);
    expect(mine).not.toContain('"settings"');
  });

  it('the one-team read does not carry settings', async () => {
    const res = await call(one.GET, 'GET', `/api/teams/${teamId}`, {
      as: 'owner',
      params: { teamId },
    });
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(teamId);
    expect('settings' in res.body).toBe(false);
  });

  it('an update that sends settings changes the rest and returns no settings', async () => {
    const res = await call(one.PATCH, 'PATCH', `/api/teams/${teamId}`, {
      as: 'owner',
      params: { teamId },
      body: { description: 'd', settings: { secretish: true } },
    });
    expect(res.status).toBe(200);
    expect(res.body.description).toBe('d');
    expect('settings' in res.body).toBe(false);
    const row = await db.team.findUniqueOrThrow({ where: { id: teamId } });
    expect(row.description).toBe('d');
    expect(JSON.stringify(row)).not.toContain('secretish');
  });

  it('a create that sends settings makes the team and returns no settings', async () => {
    const slug = `ts-new-${stamp}`;
    const res = await call(list.POST, 'POST', '/api/teams', {
      as: 'owner',
      body: {
        name: `New ${stamp}`,
        slug,
        settings: { a: 'x'.repeat(17 * 1024) },
      },
    });
    expect(res.status).toBe(201);
    expect('settings' in res.body).toBe(false);
    teams.push(res.body.id);
    const row = await db.team.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row.slug).toBe(slug);
    expect('settings' in row).toBe(false);
  });

  it('no team route returns an avatarUrl of a user', async () => {
    const seen = async (r: Promise<{ status: number; body: unknown }>) => {
      const res = await r;
      expect(res.status).toBeLessThan(300);
      return JSON.stringify(res.body);
    };
    const bodies = [
      await seen(call(list.GET, 'GET', '/api/teams', { as: 'owner' })),
      await seen(
        call(one.GET, 'GET', `/api/teams/${teamId}`, {
          as: 'owner',
          params: { teamId },
        })
      ),
      await seen(
        call(members.GET, 'GET', `/api/teams/${teamId}/members`, {
          as: 'owner',
          params: { teamId },
        })
      ),
    ];
    const created = await call(list.POST, 'POST', '/api/teams', {
      as: 'owner',
      body: { name: `Av ${stamp}`, slug: `ts-av-${stamp}` },
    });
    if (created.body?.id) teams.push(created.body.id);
    expect(created.status).toBe(201);
    bodies.push(JSON.stringify(created.body));
    for (const body of bodies) {
      expect(body).not.toContain('avatarUrl');
    }
    expect(bodies[2]).toContain('owner-ts-'); // the member list itself still has the member
  });
});

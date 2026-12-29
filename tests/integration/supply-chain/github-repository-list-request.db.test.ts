// @vitest-environment node
/**
 * Asking the worker to list an installation's repositories again (ADR-0026 section 3): POST
 * /api/github/installations/:id/sync against a real PostgreSQL. Only a team OWNER / ADMIN may; the mark is set only
 * when it is not set already (one audit row per set mark), a suspended installation is accepted, a removed one is 409,
 * and anything the caller may not see is the same 404 with no mark.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { afterEach } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';
import { githubInstallationData } from '../../helpers/github-db-fixtures';
import {
  REPOSITORY_LIST_REQUEST_AUDIT,
  REPOSITORY_LIST_REQUEST_COOLDOWN_MS,
  requestRepositoryList,
} from '@/app/lib/github/connections';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
type Role = 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER';
const EARLIER = new Date('2026-11-10T00:00:00.000Z');
const originalSyncFlag = process.env['GITHUB_APP_SYNC_ENABLED'];

describe.skipIf(!url)('repository list request against PostgreSQL', () => {
  let db: PrismaClient;
  let route: { POST: Handler };
  const stamp = `${Date.now()}`;
  const base = BigInt(9_400_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
  let seq = 0;
  const users: Record<string, { id: string; jwt: string }> = {};
  const teams: string[] = [];
  let teamA = '';
  let teamB = '';
  const call = callerFor(users, { clientIp: '198.51.100.73' });
  const post = (
    as: string | null,
    id: string,
    headers?: Record<string, string>
  ) =>
    call(route.POST, 'POST', `/api/github/installations/${id}/sync`, {
      as,
      params: { id },
      ...(headers ? { headers } : {}),
    });
  const installation = (teamId: string, extra: Record<string, unknown> = {}) =>
    db.githubInstallation.create({
      data: githubInstallationData(teamId, base + BigInt(++seq), extra),
    });
  const mark = async (id: string) =>
    (await db.githubInstallation.findUniqueOrThrow({ where: { id } }))
      .repositoriesSyncRequestedAt;
  const audits = (id: string) =>
    db.auditLog.count({
      where: { action: REPOSITORY_LIST_REQUEST_AUDIT, resourceId: id },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    process.env['GITHUB_APP_SYNC_ENABLED'] = 'true';
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    route = await import('@/app/api/github/installations/[id]/sync/route');
    const team = async (name: string) => {
      const t = await db.team.create({
        data: { name: `${name}-${stamp}`, slug: `${name}-${stamp}` },
      });
      teams.push(t.id);
      return t.id;
    };
    teamA = await team('rla');
    teamB = await team('rlb');
    const person = async (
      name: string,
      teamId: string | null,
      role: Role,
      leftAt: Date | null = null
    ) => {
      const user = await db.user.create({
        data: {
          email: `${name}-rl-${stamp}@example.test`,
          passwordHash: 'x',
          name,
        },
      });
      if (teamId)
        await db.teamMember.create({
          data: { userId: user.id, teamId, role, leftAt },
        });
      users[name] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email: user.email, role: 'USER' }),
      };
    };
    await person('owner', teamA, 'OWNER');
    await person('admin', teamA, 'ADMIN');
    await person('member', teamA, 'MEMBER');
    await person('viewer', teamA, 'VIEWER');
    await person('left', teamA, 'OWNER', new Date());
    await person('outsider', teamB, 'OWNER');
  });

  afterAll(async () => {
    if (originalSyncFlag === undefined)
      delete process.env['GITHUB_APP_SYNC_ENABLED'];
    else process.env['GITHUB_APP_SYNC_ENABLED'] = originalSyncFlag;
    await db.auditLog.deleteMany({
      where: { action: REPOSITORY_LIST_REQUEST_AUDIT },
    });
    await db.githubInstallation.deleteMany({
      where: { teamId: { in: teams } },
    });
    await db.team.deleteMany({ where: { id: { in: teams } } });
    await db.user.deleteMany({
      where: { id: { in: Object.values(users).map(u => u.id) } },
    });
    await db.$disconnect();
  });

  it.each(['owner', 'admin'])(
    'an %s sets the mark once and leaves one audit row',
    async as => {
      const i = await installation(teamA);
      const first = await post(as, i.id);
      expect(first.status).toBe(202);
      expect(first.body).toEqual({
        installation: { id: i.id, repositoriesSyncPending: true },
        requested: true,
      });
      const set = await mark(i.id);
      expect(set).not.toBeNull();
      expect(await audits(i.id)).toBe(1);
      // a second request while the mark is set changes nothing
      const second = await post(as, i.id);
      expect(second.status).toBe(202);
      expect(second.body.requested).toBe(false);
      expect(await mark(i.id)).toEqual(set);
      expect(await audits(i.id)).toBe(1);
    }
  );

  it('keeps a mark that was already set (by a webhook or the daily job)', async () => {
    const i = await installation(teamA, {
      repositoriesSyncRequestedAt: EARLIER,
    });
    const res = await post('owner', i.id);
    expect(res.status).toBe(202);
    expect(res.body.requested).toBe(false);
    expect(await mark(i.id)).toEqual(EARLIER);
    expect(await audits(i.id)).toBe(0);
  });

  it('two requests at once set the mark once', async () => {
    const i = await installation(teamA);
    const audit = {
      userId: users['owner']!.id,
      ipAddress: '198.51.100.73',
      userAgent: null,
    };
    const results = await Promise.all([
      requestRepositoryList(db, users['owner']!.id, i.id, audit, new Date()),
      requestRepositoryList(db, users['owner']!.id, i.id, audit, new Date()),
    ]);
    expect(results.filter(r => r.ok && r.requested)).toHaveLength(1);
    expect(await audits(i.id)).toBe(1);
  });

  it('does not take a request again within the cooldown, and does after it (SEC-1 / TPA-4)', async () => {
    const i = await installation(teamA);
    const audit = {
      userId: users['owner']!.id,
      ipAddress: '198.51.100.73',
      userAgent: null,
    };
    const ask = (at: Date) =>
      requestRepositoryList(db, users['owner']!.id, i.id, audit, at);
    expect(await ask(new Date())).toEqual({ ok: true, requested: true });
    // the worker lists the repositories and clears the mark
    await db.githubInstallation.update({
      where: { id: i.id },
      data: { repositoriesSyncRequestedAt: null },
    });
    expect(await ask(new Date())).toEqual({ ok: true, requested: false });
    expect(await mark(i.id)).toBeNull();
    expect(await audits(i.id)).toBe(1);
    const later = new Date(
      Date.now() + REPOSITORY_LIST_REQUEST_COOLDOWN_MS + 60_000
    );
    expect(await ask(later)).toEqual({ ok: true, requested: true });
    expect(await mark(i.id)).toEqual(later);
    expect(await audits(i.id)).toBe(2);
  });

  it('keeps the cooldown of one installation to itself', async () => {
    const a = await installation(teamA);
    const b = await installation(teamA);
    expect((await post('owner', a.id)).body.requested).toBe(true);
    expect((await post('owner', b.id)).body.requested).toBe(true);
  });

  it('accepts a suspended installation (the worker lists it too)', async () => {
    const i = await installation(teamA, { suspendedAt: new Date() });
    expect((await post('owner', i.id)).status).toBe(202);
    expect(await mark(i.id)).not.toBeNull();
  });

  it('refuses a removed installation with 409 and no mark', async () => {
    const i = await installation(teamA, { removedAt: new Date() });
    const res = await post('owner', i.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INSTALLATION_REMOVED');
    expect(await mark(i.id)).toBeNull();
    expect(await audits(i.id)).toBe(0);
  });

  it.each(['member', 'viewer'])('a %s gets 403 and no mark', async as => {
    const i = await installation(teamA);
    expect((await post(as, i.id)).status).toBe(403);
    expect(await mark(i.id)).toBeNull();
  });

  it('another team, a member who left and a deleted team are the same 404', async () => {
    const i = await installation(teamA);
    for (const as of ['outsider', 'left']) {
      const res = await post(as, i.id);
      expect(res.status).toBe(404);
    }
    const gone = await db.team.create({
      data: { name: `rlg-${stamp}`, slug: `rlg-${stamp}` },
    });
    teams.push(gone.id);
    await db.teamMember.create({
      data: { userId: users['owner']!.id, teamId: gone.id, role: 'OWNER' },
    });
    const g = await installation(gone.id);
    await db.team.update({
      where: { id: gone.id },
      data: { deletedAt: new Date() },
    });
    expect((await post('owner', g.id)).status).toBe(404);
    expect(await mark(i.id)).toBeNull();
    expect(await mark(g.id)).toBeNull();
  });

  it('an unknown or malformed id is 404', async () => {
    expect(
      (await post('owner', '00000000-0000-4000-8000-000000000000')).status
    ).toBe(404);
    expect((await post('owner', 'not-an-id')).status).toBe(404);
  });

  it('needs a session, and a cookie only from the same origin', async () => {
    const i = await installation(teamA);
    expect((await post(null, i.id)).status).toBe(401);
    const cross = await post(null, i.id, {
      cookie: `access_token=${users['owner']!.jwt}`,
      'sec-fetch-site': 'cross-site',
    });
    expect(cross.status).toBe(403);
    expect(await mark(i.id)).toBeNull();
    const same = await post(null, i.id, {
      cookie: `access_token=${users['owner']!.jwt}`,
      'sec-fetch-site': 'same-origin',
    });
    expect(same.status).toBe(202);
    expect(await mark(i.id)).not.toBeNull();
  });

  describe('while the sync flag is off', () => {
    const FLAG = 'GITHUB_APP_SYNC_ENABLED';
    const turnOff = (value: string | undefined) => {
      if (value === undefined) delete process.env[FLAG];
      else process.env[FLAG] = value;
    };
    afterEach(() => {
      process.env[FLAG] = 'true';
    });

    it.each([undefined, '', '1', 'TRUE', 'false'])(
      'with the flag %j an OWNER gets 409 SYNC_STOPPED, no mark and no audit row',
      async value => {
        turnOff(value);
        const i = await installation(teamA);
        const res = await post('owner', i.id);
        expect(res.status).toBe(409);
        expect(res.body).toEqual({
          error: 'The repository sync is stopped',
          code: 'SYNC_STOPPED',
        });
        expect(JSON.stringify(res.body)).not.toContain(FLAG);
        expect(await mark(i.id)).toBeNull();
        expect(await audits(i.id)).toBe(0);
      }
    );

    it('a member is 403, another team is 404, and nobody is written', async () => {
      turnOff(undefined);
      const i = await installation(teamA);
      expect((await post('member', i.id)).status).toBe(403);
      expect((await post('outsider', i.id)).status).toBe(404);
      expect(await mark(i.id)).toBeNull();
      expect(await audits(i.id)).toBe(0);
    });

    it('a session is still needed and a cross-site cookie is 403', async () => {
      turnOff(undefined);
      const i = await installation(teamA);
      expect((await post(null, i.id)).status).toBe(401);
      const cross = await post(null, i.id, {
        cookie: `access_token=${users['owner']!.jwt}`,
        'sec-fetch-site': 'cross-site',
      });
      expect(cross.status).toBe(403);
      expect(await mark(i.id)).toBeNull();
    });

    it('a removed installation is still INSTALLATION_REMOVED', async () => {
      turnOff(undefined);
      const i = await installation(teamA, { removedAt: new Date() });
      const res = await post('owner', i.id);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INSTALLATION_REMOVED');
    });

    it('a mark that is already set keeps its value and gets no audit row', async () => {
      turnOff(undefined);
      const i = await installation(teamA, {
        repositoriesSyncRequestedAt: EARLIER,
      });
      expect((await post('owner', i.id)).status).toBe(409);
      expect(await mark(i.id)).toEqual(EARLIER);
      expect(await audits(i.id)).toBe(0);
    });
  });
});

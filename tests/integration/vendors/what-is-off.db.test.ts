// @vitest-environment node
/**
 * The answers behind the overview and the inbox say what does not run in this environment (StoppedNotice), against a real
 * PostgreSQL: `noticesOff` of the findings, and `watchOff` of the vendor incidents, only for a team that uses a vendor now.
 *
 *   VENDOR_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/vendors/what-is-off.db.test.ts
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';
import { logger } from '@/app/lib/monitoring/logger';
import { warnNoVendorSource } from '@/app/workers/vendor-incident-worker';

const url = process.env['VENDOR_IT_DATABASE_URL'];

describe.skipIf(!url)('what is off, in the answers of the API', () => {
  let db: PrismaClient;
  let incidents: { GET: Handler };
  let findings: { GET: Handler };
  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  let teamId: string;
  let vendorId: string;
  const call = callerFor(users, { clientIp: '198.51.100.52' });
  const get = (route: { GET: Handler }, path: string, as = 'owner') =>
    call(route.GET, 'GET', `/api/teams/${teamId}/${path}`, {
      as,
      params: { teamId },
    });
  const user = async (name: string) => {
    const created = await db.user.create({
      data: {
        email: `${name}-off-${stamp}@example.test`,
        passwordHash: 'x',
        name,
      },
    });
    users[name] = {
      id: created.id,
      jwt: signAccessToken({
        sub: created.id,
        email: created.email,
        role: 'USER',
      }),
    };
    return created.id;
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    incidents = await import('@/app/api/teams/[teamId]/vendor-incidents/route');
    findings = await import('@/app/api/teams/[teamId]/findings/route');
    teamId = (
      await db.team.create({
        data: { name: `off-${stamp}`, slug: `off-${stamp}` },
      })
    ).id;
    await db.teamMember.create({
      data: { userId: await user('owner'), teamId, role: 'OWNER' },
    });
    await user('outsider');
    vendorId = (
      await db.saasVendor.create({
        data: { slug: `off-${stamp}`, displayName: 'Acme' },
      })
    ).id;
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await db.teamVendor.deleteMany({ where: { teamId } });
    await db.saasVendor.deleteMany({ where: { id: vendorId } });
    await db.team.deleteMany({ where: { id: teamId } });
    await db.user.deleteMany({
      where: { id: { in: Object.values(users).map(u => u.id) } },
    });
    await db.$disconnect();
  });

  it('watchOff: while nothing looks for breaches, and noVendors for a team that uses none', async () => {
    const both = async () => {
      const [all, open] = [
        (await get(incidents, 'vendor-incidents')).body,
        (await get(incidents, 'vendor-incidents?state=open')).body,
      ];
      expect([open.watchOff, open.noVendors]).toEqual([
        all.watchOff,
        all.noVendors,
      ]);
      return [all.watchOff, all.noVendors];
    };
    vi.stubEnv('VENDOR_INCIDENT_FETCH_ENABLED', 'false');
    vi.stubEnv('VENDOR_INCIDENT_JOB_ENABLED', 'false');
    expect(await both()).toEqual([true, true]); // no vendor yet
    const { id } = await db.teamVendor.create({ data: { teamId, vendorId } });
    expect(await both()).toEqual([true, undefined]);

    // The job alone reads nothing: a fresh environment has no news feed
    await db.securityNewsSource.updateMany({
      where: { isActive: true },
      data: { isActive: false },
    });
    vi.stubEnv('VENDOR_INCIDENT_JOB_ENABLED', 'true');
    expect(await both()).toEqual([true, undefined]);
    const feed = {
      name: `off-${stamp}`,
      type: 'RSS' as const,
      url: 'https://news.example.test/feed',
    };
    const legacy = await db.securityNewsSource.create({ data: feed });
    expect(await both()).toEqual([true, undefined]); // a legacy row is not fetched
    await db.securityNewsSource.update({
      where: { id: legacy.id },
      data: { registeredAt: new Date() },
    });
    expect(await both()).toEqual([undefined, undefined]);
    await db.securityNewsSource.delete({ where: { id: legacy.id } });
    vi.stubEnv('VENDOR_INCIDENT_FETCH_ENABLED', 'true');
    expect(await both()).toEqual([true, undefined]); // the vendor of the team has no feed
    await db.saasVendor.updateMany({ data: { sources: [] } });
    const warn = vi.spyOn(logger, 'warn').mockReturnValue(undefined);
    await warnNoVendorSource(process.env, db);
    expect(warn).toHaveBeenCalledTimes(1);
    const sources = [{ url: 'https://off.example.test/feed', kind: 'rss' }];
    await db.saasVendor.update({ where: { id: vendorId }, data: { sources } });
    expect(await both()).toEqual([undefined, undefined]); // the vendors' own feeds
    await warnNoVendorSource(process.env, db);
    expect(warn).toHaveBeenCalledTimes(1);

    vi.stubEnv('VENDOR_INCIDENT_JOB_ENABLED', 'false');
    await db.teamVendor.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
    expect(await both()).toEqual([true, true]); // the team removed it
  });

  it('noticesOff: while the switch or its start time is not set', async () => {
    const off = async () => (await get(findings, 'findings')).body.noticesOff;
    vi.stubEnv('SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED', '');
    vi.stubEnv('SUPPLY_CHAIN_FINDING_NOTIFY_SINCE', '');
    expect(await off()).toBe(true);
    vi.stubEnv('SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED', 'true');
    expect(await off()).toBe(true);
    vi.stubEnv('SUPPLY_CHAIN_FINDING_NOTIFY_SINCE', '2026-12-24T00:00:00Z');
    expect(await off()).toBeUndefined();
    vi.stubEnv('SUPPLY_CHAIN_NOTIFY_QUEUE', 'off'); // the queue stops them too
    expect(await off()).toBe(true);
  });

  it('says nothing to someone who is not in the team', async () => {
    for (const [route, path] of [
      [incidents, 'vendor-incidents'],
      [findings, 'findings'],
    ] as const) {
      const answer = await get(route, path, 'outsider');
      expect(answer.status).toBe(404);
      expect(JSON.stringify(answer.body)).not.toMatch(
        /watchOff|noVendors|noticesOff/
      );
    }
  });
});

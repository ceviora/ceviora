// @vitest-environment node
/**
 * When the screens may say that the vendors of a team are watched, against a real PostgreSQL: a news feed that was read
 * lately covers all of them; without one, each vendor in use needs a feed of its own and the fetch switched on.
 *
 *   VENDOR_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/vendors/vendor-sources-read.db.test.ts
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import {
  vendorSourceExists,
  vendorWatchState,
} from '@/app/lib/vendors/service';
import { warnNoVendorSource } from '@/app/workers/vendor-incident-worker';

const url = process.env['VENDOR_IT_DATABASE_URL'];
const NOW = new Date('2026-12-24T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

describe.skipIf(!url)('whether the vendors of a team are watched', () => {
  let db: PrismaClient;
  const stamp = `${Date.now()}`;
  let team: string;
  let other: string;
  let withFeed: string;
  let without: string;
  let feedId: string;

  const watched = async () => await vendorWatchState(db, team, NOW);
  const use = (teamId: string, vendorId: string, deletedAt?: Date) =>
    db.teamVendor.create({
      data: { teamId, vendorId, ...(deletedAt ? { deletedAt } : {}) },
    });
  const vendor = async (name: string, sources: object[]) =>
    (
      await db.saasVendor.create({
        data: { slug: `${name}-${stamp}`, displayName: name, sources },
      })
    ).id;

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url!, max: 5 });
    await db.securityNewsSource.updateMany({ data: { isActive: false } });
    await db.saasVendor.updateMany({ data: { sources: [] } });
    const make = async (n: string) =>
      (
        await db.team.create({
          data: { name: `${n}-${stamp}`, slug: `${n}-${stamp}` },
        })
      ).id;
    team = await make('read');
    other = await make('read-other');
    withFeed = await vendor('fed', [
      { url: 'https://fed.example.test/feed', kind: 'rss' },
    ]);
    without = await vendor('unfed', []);
    feedId = (
      await db.securityNewsSource.create({
        data: {
          name: `read-${stamp}`,
          type: 'RSS',
          url: 'https://news.example.test/feed',
          isActive: false,
        },
      })
    ).id;
  });
  beforeEach(() => {
    vi.stubEnv('VENDOR_INCIDENT_JOB_ENABLED', 'true');
    vi.stubEnv('VENDOR_INCIDENT_FETCH_ENABLED', 'true');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await db.teamVendor.deleteMany({
      where: { teamId: { in: [team, other] } },
    });
    await db.securityNewsSource.update({
      where: { id: feedId },
      data: {
        isActive: false,
        lastFetchedAt: null,
        lastFetchError: null,
        lastItemCount: null,
      },
    });
  });
  afterAll(async () => {
    if (!db) return;
    await db.team.deleteMany({ where: { id: { in: [team, other] } } });
    await db.saasVendor.deleteMany({
      where: { id: { in: [withFeed, without] } },
    });
    await db.securityNewsSource.delete({ where: { id: feedId } });
    await db.$disconnect();
  });

  it.each([
    ['read an hour ago', { lastSuccessAt: hoursAgo(1) }, true],
    ['not read for 25 hours', { lastSuccessAt: hoursAgo(25) }, false],
    ['just registered, not read yet', { lastSuccessAt: null }, true],
    [
      'never read since it was registered 25 hours ago',
      { lastSuccessAt: null, registeredAt: hoursAgo(25) },
      false,
    ],
    [
      'read an hour ago, except for some items',
      {
        lastSuccessAt: null,
        registeredAt: hoursAgo(50),
        lastFetchedAt: hoursAgo(1),
        lastFetchError: 'partial',
        lastItemCount: 3,
      },
      true,
    ],
    [
      'fetched an hour ago with no item stored',
      {
        lastSuccessAt: null,
        registeredAt: hoursAgo(50),
        lastFetchedAt: hoursAgo(1),
        lastFetchError: 'partial',
        lastItemCount: 0,
      },
      false,
    ],
    [
      'last read in part 25 hours ago',
      {
        lastSuccessAt: null,
        registeredAt: hoursAgo(50),
        lastFetchedAt: hoursAgo(25),
        lastFetchError: 'partial',
        lastItemCount: 3,
      },
      false,
    ],
    [
      'read an hour ago and then switched off',
      { lastSuccessAt: hoursAgo(1), isActive: false },
      false,
    ],
  ])('a news feed that was %s', async (_name, data, on) => {
    await use(team, without);
    await db.securityNewsSource.update({
      where: { id: feedId },
      data: { isActive: true, registeredAt: hoursAgo(1), ...data },
    });
    expect(await watched()).toEqual(on ? {} : { watchOff: true });
    expect(await vendorSourceExists(db, false, NOW)).toBe(on);
    vi.stubEnv('VENDOR_INCIDENT_JOB_ENABLED', 'false'); // the crawler runs without the job
    expect(await watched()).toEqual({ watchOff: true });
  });

  it('counts the feeds of the vendors that this team uses now', async () => {
    await use(other, withFeed);
    await use(team, without);
    expect(await watched()).toEqual({ watchOff: true }); // the feed is of a vendor of another team
    await use(team, withFeed);
    expect(await watched()).toEqual({ watchOff: true }); // one of the two is still not watched
    await db.teamVendor.updateMany({
      where: { teamId: team, vendorId: without },
      data: { deletedAt: NOW },
    });
    expect(await watched()).toEqual({}); // the one without a feed was removed
  });

  it('is not changed by what another team uses', async () => {
    await use(other, without);
    await use(team, withFeed);
    expect(await watched()).toEqual({});
  });

  it('does not count the feed of a vendor that the team removed', async () => {
    await use(team, withFeed, NOW);
    await use(team, without);
    expect(await watched()).toEqual({ watchOff: true });
  });

  it('needs the fetch for a feed of a vendor', async () => {
    await use(team, withFeed);
    expect(await watched()).toEqual({});
    vi.stubEnv('VENDOR_INCIDENT_FETCH_ENABLED', 'false');
    expect(await watched()).toEqual({ watchOff: true });
    const warn = vi.spyOn(logger, 'warn').mockReturnValue(undefined);
    await warnNoVendorSource(process.env, db);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('looks at the whole catalog for a team without vendors', async () => {
    expect(await watched()).toEqual({});
    vi.stubEnv('VENDOR_INCIDENT_FETCH_ENABLED', 'false');
    expect(await watched()).toEqual({ watchOff: true, noVendors: true });
    vi.stubEnv('VENDOR_INCIDENT_FETCH_ENABLED', 'true');
    const { sources } = await db.saasVendor.findUniqueOrThrow({
      where: { id: withFeed },
    });
    await db.saasVendor.update({
      where: { id: withFeed },
      data: { sources: [] },
    });
    expect(await watched()).toEqual({ watchOff: true, noVendors: true }); // the built-in catalog
    await db.saasVendor.update({
      where: { id: withFeed },
      data: { sources: sources as object[] },
    });
  });
});

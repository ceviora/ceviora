// @vitest-environment node
/**
 * The sample data of `./ceviora demo` (scripts/demo/seed-demo.ts) against a real PostgreSQL:
 *  - an empty database gets the demo in English;
 *  - loading again in the same language adds no row and only moves the clock on;
 *  - loading in the other language replaces the demo's rows (the same rows, in the other words);
 *  - a team or a user that is not the demo's makes it refuse, before any write.
 * Everything runs in one transaction that is rolled back at the end, after the rows of other tests have been removed
 * inside it, so nothing is left in the database and nothing else sees the changes.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=<url of a database with the schema> pnpm exec vitest run --no-file-parallelism tests/integration/vendors/demo-seed.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  applyDemo,
  purge,
  refreshClock,
  write,
} from '../../../scripts/demo/seed-demo';
import { buildDemoPlan } from '../../../scripts/demo/demo-data';
import {
  DEMO_DATABASE,
  DEMO_SEED_ENV,
  DEMO_SEED_VALUE,
} from '../../../scripts/demo/seed-demo-guard';

const url =
  process.env['VENDOR_IT_DATABASE_URL'] ??
  process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

const ENV = {
  [DEMO_SEED_ENV]: DEMO_SEED_VALUE,
  DATABASE_URL: `postgresql://u:p@postgres:5432/${DEMO_DATABASE}`,
};
const input = (locale: 'en' | 'ja', now: Date) => ({
  locale,
  now,
  env: ENV,
  currentDatabase: DEMO_DATABASE,
});
const HOUR = 60 * 60 * 1000;

class Rollback extends Error {}

describe.skipIf(!url)('demo seed against PostgreSQL', () => {
  let db: PrismaClient;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    process.env['CEVIORA_DEMO_PASSWORD'] = 'Demo.0123abcd!';
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  /** Runs `body` on a database that holds nothing, and rolls everything back. */
  const inEmptyDatabase = async (
    body: (
      tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]
    ) => Promise<void>
  ) => {
    await expect(
      db.$transaction(
        async tx => {
          // other tests' rows go inside this transaction only (it is rolled back below)
          await tx.team.deleteMany({});
          await tx.user.deleteMany({});
          // and the rows the demo shares with no team: the loader would otherwise meet other tests' ids and names
          await tx.vendorIncident.deleteMany({});
          await tx.saasVendor.deleteMany({});
          await tx.osvAdvisory.deleteMany({});
          await tx.osvSyncRun.deleteMany({});
          await tx.securityNewsSource.deleteMany({});
          await body(tx);
          throw new Rollback();
        },
        { timeout: 180_000, maxWait: 30_000 }
      )
    ).rejects.toBeInstanceOf(Rollback);
  };

  const counts = async (
    tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]
  ) => ({
    teams: await tx.team.count(),
    users: await tx.user.count(),
    projects: await tx.supplyChainProject.count(),
    sets: await tx.setComponent.count(),
    findings: await tx.projectFinding.count(),
    periods: await tx.projectFindingPeriod.count(),
    advisories: await tx.osvAdvisory.count(),
    workflow: await tx.workflowFinding.count(),
    vendors: await tx.saasVendor.count(),
    incidents: await tx.vendorIncident.count(),
    notices: await tx.teamIncidentNotice.count(),
    news: await tx.securityNews.count(),
  });

  it('loads the demo into an empty database, in the language asked for', async () => {
    const now = new Date('2026-12-27T12:00:00Z');
    await inEmptyDatabase(async tx => {
      expect(await applyDemo(tx, input('en', now))).toEqual({
        result: 'loaded',
      });
      const c = await counts(tx);
      expect(c).toMatchObject({
        teams: 1,
        users: 2,
        projects: 5,
        workflow: 4,
        vendors: 4,
        incidents: 3,
      });
      expect(c.findings).toBeGreaterThanOrEqual(8);
      expect(c.periods).toBe(1);
      const team = await tx.team.findUniqueOrThrow({
        where: { slug: 'demo-team' },
      });
      expect(team.name).toMatch(/sample data/i);
      // the self-hosted-runner example belongs to the job, not to a step
      const runner = await tx.workflowFinding.findFirstOrThrow({
        where: { rule: 'self-hosted-runner' },
      });
      expect(runner.step).toBeNull();
      expect(runner.key.endsWith(':-')).toBe(true);
    });
  });

  it('adds nothing the second time and moves only the clock on', async () => {
    const first = new Date('2026-12-27T12:00:00Z');
    const later = new Date(first.getTime() + 72 * HOUR);
    await inEmptyDatabase(async tx => {
      await applyDemo(tx, input('en', first));
      const before = await counts(tx);
      const head = await tx.projectRefHead.findFirstOrThrow({
        orderBy: { projectId: 'asc' },
      });
      const sync = await tx.osvSyncRun.findFirstOrThrow({});
      // something a person did stays
      const finding = await tx.projectFinding.findFirstOrThrow({
        where: { acknowledgedAt: null, resolvedAt: null },
      });
      await tx.projectFinding.update({
        where: { id: finding.id },
        data: { acknowledgedAt: first },
      });

      expect(await applyDemo(tx, input('en', later))).toEqual({
        result: 'refreshed',
      });
      expect(await counts(tx)).toEqual(before);
      const head2 = await tx.projectRefHead.findUniqueOrThrow({
        where: { projectId_ref: { projectId: head.projectId, ref: head.ref } },
      });
      expect(head2.lastSeenAt.getTime() - head.lastSeenAt.getTime()).toBe(
        72 * HOUR
      );
      const sync2 = await tx.osvSyncRun.findFirstOrThrow({});
      expect(sync2.startedAt.getTime() - sync.startedAt.getTime()).toBe(
        72 * HOUR
      );
      expect(
        (
          await tx.projectFinding.findUniqueOrThrow({
            where: { id: finding.id },
          })
        ).acknowledgedAt
      ).toEqual(first);
    });
  });

  it('replaces the demo when the language changes, with the same rows in the other words', async () => {
    const now = new Date('2026-12-27T12:00:00Z');
    await inEmptyDatabase(async tx => {
      await applyDemo(tx, input('en', now));
      const before = await counts(tx);
      const ids = (
        await tx.supplyChainProject.findMany({
          select: { id: true },
          orderBy: { id: 'asc' },
        })
      ).map(p => p.id);
      expect(await applyDemo(tx, input('ja', now))).toEqual({
        result: 'loaded',
      });
      expect(await counts(tx)).toEqual(before);
      expect(
        (
          await tx.supplyChainProject.findMany({
            select: { id: true },
            orderBy: { id: 'asc' },
          })
        ).map(p => p.id)
      ).toEqual(ids);
      const team = await tx.team.findUniqueOrThrow({
        where: { slug: 'demo-team' },
      });
      expect(team.name).toContain('サンプル');
      const advisory = await tx.osvAdvisory.findUniqueOrThrow({
        where: { id: 'MAL-DEMO-0001' },
      });
      expect(advisory.summary).toContain('サンプル');
    });
  });

  it('refuses, before any write, when the database has a team or a user that is not the demo', async () => {
    const now = new Date('2026-12-27T12:00:00Z');
    await inEmptyDatabase(async tx => {
      await tx.team.create({ data: { name: 'Acme', slug: 'acme' } });
      const refused = await applyDemo(tx, input('en', now));
      expect(refused).toMatchObject({ result: 'refused', hadDemo: false });
      expect((refused as { reason: string }).reason).toMatch(/team/);
      expect(await tx.supplyChainProject.count()).toBe(0);
      expect(
        await tx.osvAdvisory.count({
          where: { id: { startsWith: 'MAL-DEMO' } },
        })
      ).toBe(0);
    });
    await inEmptyDatabase(async tx => {
      await tx.user.create({
        data: { email: 'someone@example.org', passwordHash: 'x' },
      });
      expect(await applyDemo(tx, input('en', now))).toMatchObject({
        result: 'refused',
      });
      expect(await tx.team.count()).toBe(0);
    });
  });

  it('refuses a language change when the demo has been given a team of its own, and keeps the demo as it was', async () => {
    const now = new Date('2026-12-27T12:00:00Z');
    await inEmptyDatabase(async tx => {
      await applyDemo(tx, input('en', now));
      await tx.team.create({ data: { name: 'Mine', slug: 'mine' } });
      const refused = await applyDemo(tx, input('ja', now));
      expect(refused).toMatchObject({ result: 'refused', hadDemo: true });
      expect(
        (await tx.team.findUniqueOrThrow({ where: { slug: 'demo-team' } })).name
      ).toMatch(/sample data/i);
    });
  });

  it('purge removes the demo rows and nothing else; refreshClock on an empty database changes nothing', async () => {
    const now = new Date('2026-12-27T12:00:00Z');
    await inEmptyDatabase(async tx => {
      const plan = buildDemoPlan('en', now);
      await refreshClock(tx, plan);
      expect(await counts(tx)).toMatchObject({ teams: 0, projects: 0 });
      await write(tx, plan, now);
      await tx.saasVendor.create({
        data: { slug: 'acme-vendor', displayName: 'Acme' },
      });
      await purge(tx, plan);
      const c = await counts(tx);
      expect(c).toMatchObject({
        teams: 0,
        projects: 0,
        findings: 0,
        advisories: 0,
        incidents: 0,
        vendors: 1,
      });
    });
  });
});

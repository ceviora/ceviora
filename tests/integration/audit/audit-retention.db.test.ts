// @vitest-environment node
/**
 * LCC-5: the audit log retention against a real PostgreSQL. Rows are seeded with dates relative to a fixed `now`.
 * Operational rows (the allowlist) go after the short retention, every other row after the long one.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/audit/audit-retention.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  auditLogOverdueAge,
  pruneAuditLogs,
  refreshAuditRetentionMetrics,
} from '@/app/lib/audit/retention';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-15T12:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const RES = `audit-ret-${Date.now()}`;
const SHORT = 'LOCKOUT_STATE';

describe.skipIf(!url)('audit log retention (LCC-5)', () => {
  let db: PrismaClient;

  const seed = (action: string, days: number, n = 1) =>
    db.auditLog.createMany({
      data: Array.from({ length: n }, () => ({
        action,
        resource: RES,
        createdAt: ago(days),
      })),
    });
  const reset = () => db.auditLog.deleteMany({ where: { resource: RES } });
  const remaining = (action?: string) =>
    db.auditLog.count({
      where: { resource: RES, ...(action ? { action } : {}) },
    });
  const run = (opts: Parameters<typeof pruneAuditLogs>[1] = {}) =>
    pruneAuditLogs(db, { now: NOW, ...opts });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    await reset();
  });
  afterAll(async () => {
    if (db) {
      await reset();
      await db.$disconnect();
    }
  });

  it('operational rows (the allowlist) go after 90 days: older goes, newer and the boundary stay', async () => {
    await reset();
    await seed(SHORT, 91, 2);
    await seed(SHORT, 200);
    await seed('github.inbox.first_view', 100);
    await seed(SHORT, 89, 2);
    await seed(SHORT, 0);
    const r = await run();
    expect(r.truncated).toBe(false);
    expect(await remaining()).toBe(3);
  });

  it('every other row goes after 365 days: 400 days goes, 200 days stays', async () => {
    await reset();
    for (const action of [
      'FAILED_LOGIN',
      'PERMISSION_DENIED',
      'supply_chain.finding.acknowledge',
      'SECURITY_LOGIN_FAILED',
      'SECURITYXLOGIN',
      'A_NEW_ACTION_NOBODY_LISTED',
    ]) {
      await seed(action, 400);
      await seed(action, 200);
      await seed(action, 364);
    }
    await run();
    // 200 and 364 days stay for all six
    expect(await remaining()).toBe(12);
    expect(
      await db.auditLog.count({ where: { resource: RES, createdAt: ago(400) } })
    ).toBe(0);
  });

  it('SECURITY_ rows are not kept forever: they go at the upper bound', async () => {
    await reset();
    await seed('SECURITY_BREACH', 3651, 2);
    await seed('SECURITY_BREACH', 3000);
    await run({ retentionDays: 90, securityRetentionDays: 3650 });
    expect(await remaining()).toBe(1);
  });

  it('honours the two periods, and the long one is never shorter than the short one', async () => {
    await reset();
    await seed(SHORT, 130, 2);
    await seed(SHORT, 100);
    await seed('FAILED_LOGIN', 130);
    await seed('FAILED_LOGIN', 450);
    await run({ retentionDays: 120, securityRetentionDays: 400 });
    expect(await remaining(SHORT)).toBe(1);
    expect(await remaining('FAILED_LOGIN')).toBe(1); // 450 went, 130 stays
    // a long period below the short one is raised to it: a 200-day-old FAILED_LOGIN is kept at retentionDays 365
    await reset();
    await seed('FAILED_LOGIN', 200);
    await seed('FAILED_LOGIN', 400);
    await run({ retentionDays: 365, securityRetentionDays: 30 });
    expect(await remaining()).toBe(1);
  });

  it('a retention below the minimum (-1, 0, NaN, 30) deletes nothing younger than 90 days', async () => {
    for (const bad of [-1, 0, Number.NaN, 30]) {
      await reset();
      await seed(SHORT, 89, 2);
      await seed(SHORT, 91);
      await run({ retentionDays: bad });
      expect(await remaining(), String(bad)).toBe(2);
    }
  });

  it('deletes in batches, at most maxBatches per run, and the next run continues', async () => {
    await reset();
    await seed(SHORT, 120, 25);
    const first = await run({ batchSize: 10, maxBatches: 2 });
    expect(first.truncated).toBe(true);
    // two full batches, never more than the batch size each
    expect(first.deleted).toBe(20);
    expect(await remaining()).toBe(5);
    const second = await run({ batchSize: 10, maxBatches: 50 });
    expect(second.truncated).toBe(false);
    expect(await remaining()).toBe(0);
  });

  it('the overdue gauge is the days since the row furthest past its retention came due (0 when none)', async () => {
    await reset();
    // other rows of the shared database are younger than the real clock's 90 days: only these are overdue
    await seed(SHORT, 100);
    await seed('FAILED_LOGIN', 380);
    await refreshAuditRetentionMetrics(db, NOW);
    const value = (await auditLogOverdueAge.get()).values[0]?.value ?? -1;
    expect(value).toBeCloseTo(15, 3);
    await run();
    await refreshAuditRetentionMetrics(db, NOW);
    expect((await auditLogOverdueAge.get()).values[0]?.value).toBe(0);
  });
});

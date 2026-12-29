// @vitest-environment node
/**
 * PR #338 CRO-1: the audit log overdue gauge counts the days past each row's own retention (short or long), not the
 * row's age. A healthy daily job leaves rows only a day or so past, so the alert at 3 days stays quiet.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/it DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/audit/audit-overdue-gauge.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  auditLogOverdueAge,
  refreshAuditRetentionMetrics,
} from '@/app/lib/audit/retention';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-15T12:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const RES = `audit-gauge-${Date.now()}`;
const SHORT = 'LOCKOUT_STATE';

describe.skipIf(!url)('audit log overdue gauge: days past due', () => {
  let db: PrismaClient;

  const seed = (action: string, days: number) =>
    db.auditLog.create({
      data: { action, resource: RES, createdAt: ago(days) },
    });
  const reset = () => db.auditLog.deleteMany({ where: { resource: RES } });
  const value = async () =>
    (await auditLogOverdueAge.get()).values[0]?.value ?? -1;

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

  it('a short-retention row a day past its 90 days is 1, below the alert at 3', async () => {
    await reset();
    await seed(SHORT, 91);
    await refreshAuditRetentionMetrics(db, NOW);
    expect(await value()).toBeCloseTo(1, 3);
  });

  it('the oldest row is not the most overdue one: each row is measured against its own retention', async () => {
    await reset();
    // short: 120 - 90 = 30 days past; long: 380 - 365 = 15 days past (the older row, but less overdue)
    await seed(SHORT, 120);
    await seed('FAILED_LOGIN', 380);
    await refreshAuditRetentionMetrics(db, NOW);
    expect(await value()).toBeCloseTo(30, 3);
  });
});

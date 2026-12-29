// @vitest-environment node
/**
 * Retention of `sessions` (ADR-0027) against a real PostgreSQL, with dates relative to a fixed `now`: a row goes 30
 * days after its absolute expiry or after its revocation; live rows, recently expired rows and recently revoked rows
 * stay.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39783/postgres pnpm exec vitest run --no-file-parallelism tests/integration/auth/session-retention.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { pruneSessions } from '@/app/lib/auth/session-retention';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-15T12:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const ahead = (days: number) => new Date(NOW.getTime() + days * DAY);

describe.skipIf(!url)('session retention', () => {
  let db: PrismaClient;
  let userId: string;
  const stamp = `${Date.now()}`;

  const seed = async (
    name: string,
    expiresAt: Date,
    revokedAt: Date | null = null
  ) =>
    (
      await db.session.create({
        data: {
          userId,
          token: `${name}-${randomUUID()}`,
          expiresAt,
          revokedAt,
          isActive: revokedAt === null,
        },
      })
    ).id;
  const exists = async (id: string) =>
    (await db.session.findUnique({ where: { id } })) !== null;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    userId = (
      await db.user.create({
        data: {
          email: `retention-${stamp}@example.test`,
          passwordHash: 'x',
          name: 'r',
        },
      })
    ).id;
  });
  afterAll(async () => {
    if (db) {
      await db.user.deleteMany({ where: { id: userId } }); // cascades to its sessions
      await db.$disconnect();
    }
  });

  it('deletes rows 30+ days past expiry or revocation, keeps the rest (boundaries included)', async () => {
    const gone = [
      await seed('expired-31', ago(31)),
      await seed('revoked-31', ahead(10), ago(31)),
      await seed('both-old', ago(40), ago(35)),
    ];
    const kept = [
      await seed('live', ahead(10)),
      await seed('expired-29', ago(29)),
      await seed('revoked-29', ahead(10), ago(29)),
      await seed('expired-just-now', ago(0)),
      await seed('revoked-at-30', ahead(10), ago(30)), // not older than 30 days: kept
    ];
    const result = await pruneSessions(db, { now: NOW });
    expect(result.truncated).toBe(false);
    expect(result.deleted).toBeGreaterThanOrEqual(gone.length);
    for (const id of gone) expect(await exists(id), id).toBe(false);
    for (const id of kept) expect(await exists(id), id).toBe(true);
  });

  it('works in batches and reports a truncated run', async () => {
    const ids = await Promise.all(
      Array.from({ length: 5 }, (_, i) => seed(`bulk-${i}`, ago(60)))
    );
    const first = await pruneSessions(db, {
      now: NOW,
      batchSize: 2,
      maxBatches: 1,
    });
    expect(first).toEqual({ deleted: 2, truncated: true });
    const rest = await pruneSessions(db, {
      now: NOW,
      batchSize: 2,
      maxBatches: 10,
    });
    expect(rest.deleted).toBe(3);
    for (const id of ids) expect(await exists(id)).toBe(false);
  });
});

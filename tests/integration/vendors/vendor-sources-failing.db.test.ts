// @vitest-environment node
/**
 * A news feed that has answered 404 for days is not read, although it still has the count of its last good read. Against
 * a real PostgreSQL (VENDOR_IT_DATABASE_URL, as in vendor-sources-read.db.test.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { vendorSourceExists } from '@/app/lib/vendors/service';

const url = process.env['VENDOR_IT_DATABASE_URL'];
const NOW = new Date('2026-12-24T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

describe.skipIf(!url)('a news feed that keeps failing', () => {
  let db: PrismaClient;
  let id: string;
  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url!, max: 2 });
    await db.securityNewsSource.updateMany({ data: { isActive: false } });
    id = (
      await db.securityNewsSource.create({
        data: {
          name: `failing-${Date.now()}`,
          type: 'RSS',
          url: 'https://news.example.test/failing',
          registeredAt: hoursAgo(90),
          lastSuccessAt: hoursAgo(50),
          lastFetchedAt: hoursAgo(1),
          lastFetchStatus: 'error',
          lastFetchError: 'http-status:404',
          lastItemCount: 3,
        },
      })
    ).id;
  });
  afterAll(async () => {
    if (!db) return;
    await db.securityNewsSource.delete({ where: { id } });
    await db.$disconnect();
  });

  it('is not a source that was read', async () => {
    expect(await vendorSourceExists(db, false, NOW)).toBe(false);
    await db.securityNewsSource.update({
      where: { id },
      data: { lastFetchError: 'partial' },
    });
    expect(await vendorSourceExists(db, false, NOW)).toBe(true);
  });
});

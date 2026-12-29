// @vitest-environment node
/**
 * A version added to a record that is already stored is there after the next sync, although the bucket answers the same
 * URL with its old copy for an hour. Real source, real sync, real PostgreSQL; only the bucket is made up.
 *
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> SUPPLY_CHAIN_IT_DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/osv-sync-cached-bucket.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { createOsvSource } from '@/app/lib/supply-chain/osv-source';
import { runOsvSync } from '@/app/lib/supply-chain/osv-sync';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const ID = 'MAL-2026-990001';
const NAME = `cached-bucket-${Date.now()}`;

describe.skipIf(!url)('a record that changed, behind the cache', () => {
  let db: PrismaClient;
  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url!, max: 5 });
    await db.projectFinding.deleteMany({});
    await db.osvAdvisory.deleteMany({});
    await db.osvSyncRun.deleteMany({});
  });
  afterAll(async () => {
    await db?.osvAdvisory.deleteMany({ where: { id: ID } });
    await db?.$disconnect();
  });

  it('has the added version after the next run', async () => {
    let modified = '2026-12-24T02:45:14Z';
    let versions = ['1.0.1'];
    const copies = new Map<string, string>();
    const bucket = async (address: string) => {
      if (!copies.has(address))
        copies.set(
          address,
          address.includes('modified_id.csv')
            ? `${modified},${ID}\n`
            : JSON.stringify({
                id: ID,
                modified,
                published: '2026-12-24T02:45:14Z',
                affected: [
                  { package: { ecosystem: 'npm', name: NAME }, versions },
                ],
              })
        );
      return new Response(copies.get(address));
    };
    let time = Date.parse('2026-12-24T03:01:00Z');
    const source = createOsvSource(bucket, () => time);
    const sync = () =>
      runOsvSync({
        db,
        source,
        ecosystem: 'npm',
        attempts: 1,
        now: () => new Date(time),
      });
    const stored = async () =>
      (
        await db.osvAffectedVersion.findMany({
          where: { advisoryId: ID },
          select: { version: true },
          orderBy: { version: 'asc' },
        })
      ).map(v => v.version);

    expect(await sync()).toMatchObject({ status: 'succeeded', stored: 1 });
    expect(await stored()).toEqual(['1.0.1']);
    modified = '2026-12-24T03:05:00Z';
    versions = ['1.0.1', '1.0.2'];
    time += 15 * 60_000;
    expect(await sync()).toMatchObject({ status: 'succeeded', stored: 1 });
    expect(await stored()).toEqual(['1.0.1', '1.0.2']);
  });
});

// @vitest-environment node
/**
 * runOsvSync reports the PyPI packages it left out because their stored name is outside PEP 508 (CRO-2 of the
 * PR-3 follow-ups): the count reaches the result the worker logs, and the rest of the record is stored.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/osv-sync-unmatchable-names.db.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { runOsvSync } from '@/app/lib/supply-chain/osv-sync';
import type {
  ModifiedEntry,
  OsvSource,
} from '@/app/lib/supply-chain/osv-source';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const day = new Date(Date.UTC(2026, 11, 1));

/** One PyPI record about the given package names. */
class OneRecord implements OsvSource {
  constructor(private readonly names: string[]) {}
  async listIndex(ecosystem: string): Promise<ModifiedEntry[]> {
    return ecosystem === 'PyPI' ? [{ id: 'PYSEC-2026-91', modified: day }] : [];
  }
  async fetchRecord() {
    return {
      id: 'PYSEC-2026-91',
      modified: day.toISOString(),
      affected: this.names.map(name => ({
        package: { ecosystem: 'PyPI', name },
        versions: ['1.0'],
      })),
    };
  }
}

describe.skipIf(!url)('the unmatchable names of a sync', () => {
  let db: PrismaClient;

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 4 });
  });
  beforeEach(async () => {
    await db.projectFinding.deleteMany({});
    await db.osvAffectedVersion.deleteMany({});
    await db.osvAffectedRange.deleteMany({});
    await db.osvAdvisoryEcosystem.deleteMany({});
    await db.osvAdvisory.deleteMany({});
    await db.osvSyncRun.deleteMany({});
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it('counts a name outside PEP 508 in the result and stores the rest of the record', async () => {
    const result = await runOsvSync({
      db,
      source: new OneRecord(['requests', 'naïve', 'Keras']),
      ecosystem: 'pypi',
      attempts: 1,
    });
    expect(result).toMatchObject({
      status: 'succeeded',
      stored: 1,
      unmatchableNames: 1,
      oversizedNames: 0,
    });
    // The Kelvin sign lower-cases to `keras`, a name a CI component can carry (SEC-1)
    expect(
      (await db.osvAffectedVersion.findMany({ orderBy: { name: 'asc' } })).map(
        v => v.name
      )
    ).toEqual(['keras', 'requests']);
  });
});

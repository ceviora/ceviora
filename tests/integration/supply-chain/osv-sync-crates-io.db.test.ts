// @vitest-environment node
/**
 * runOsvSync for crates.io (ADR-0032 section 7) against a real PostgreSQL: the OSV bucket `crates.io` is stored under
 * the key `crates.io` with the crates.io name form, a name that is not a crate is left out and counted, an id shared
 * with npm keeps the other ecosystem's rows, and a small crates.io index next to a large npm mirror is not a shrunken
 * index (and the reverse).
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/osv-sync-crates-io.db.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { runOsvSync } from '@/app/lib/supply-chain/osv-sync';
import type {
  ModifiedEntry,
  OsvSource,
} from '@/app/lib/supply-chain/osv-source';
import {
  GHSA_ECOSYSTEM_RANGE,
  RUSTSEC_UNMAINTAINED,
  RUSTSEC_UNSOUND,
  GHSA_NOT_A_CRATE,
  GHSA_LAST_AFFECTED,
  MAL_VERSION_LIST_ONLY,
  RUSTSEC_ALL_VERSIONS,
} from '../../fixtures/supply-chain/osv-crates-io-records';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const day = (d: number) => new Date(Date.UTC(2026, 11, d));

/** An in-memory OSV with one bucket per OSV ecosystem name. */
class Buckets implements OsvSource {
  index = new Map<string, ModifiedEntry[]>();
  records = new Map<string, unknown>();
  asked: string[] = [];
  put(bucket: string, record: { id: string }, modified: Date) {
    this.records.set(`${bucket}/${record.id}`, {
      ...record,
      modified: modified.toISOString(),
    });
    const list = (this.index.get(bucket) ?? []).filter(e => e.id !== record.id);
    this.index.set(bucket, list.concat({ id: record.id, modified }));
  }
  async listIndex(bucket: string) {
    this.asked.push(bucket);
    return [...(this.index.get(bucket) ?? [])];
  }
  async fetchRecord(bucket: string, id: string) {
    return this.records.get(`${bucket}/${id}`) ?? null;
  }
}

describe.skipIf(!url)('runOsvSync for crates.io', () => {
  let db: PrismaClient;
  const sync = (source: OsvSource, ecosystem: string, concurrency = 4) =>
    runOsvSync({ db, source, ecosystem, attempts: 1, concurrency });

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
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

  it('reads the bucket crates.io and stores real records under the key crates.io', async () => {
    const source = new Buckets();
    source.put('crates.io', RUSTSEC_ALL_VERSIONS, day(1));
    source.put('crates.io', GHSA_LAST_AFFECTED, day(1));
    source.put('crates.io', MAL_VERSION_LIST_ONLY, day(1));
    expect(await sync(source, 'crates.io')).toMatchObject({
      status: 'succeeded',
      stored: 3,
    });
    expect(source.asked).toEqual(['crates.io']);

    const ranges = await db.osvAffectedRange.findMany({
      orderBy: { name: 'asc' },
    });
    expect(
      ranges.map(r => [
        r.ecosystem,
        r.name,
        r.rangeType,
        r.introduced,
        r.fixed,
        r.lastAffected,
      ])
    ).toEqual([
      ['crates.io', 'parse-duration', 'SEMVER', '0', null, '2.1.1'],
      ['crates.io', 'tempdir', 'SEMVER', '0.0.0-0', null, null],
    ]);
    const versions = await db.osvAffectedVersion.findMany();
    expect(versions.map(v => [v.ecosystem, v.name, v.version])).toEqual([
      ['crates.io', 'proton-pfff', '99.99.5'],
    ]);
    expect(
      await db.osvAdvisoryEcosystem.count({ where: { ecosystem: 'crates.io' } })
    ).toBe(3);
  });

  it('stores a GHSA ECOSYSTEM range as SEMVER, and leaves out an unmaintained RustSec entry, counting both outcomes', async () => {
    const source = new Buckets();
    source.put('crates.io', GHSA_ECOSYSTEM_RANGE, day(1));
    source.put('crates.io', RUSTSEC_UNMAINTAINED, day(1));
    source.put('crates.io', RUSTSEC_UNSOUND, day(1));
    expect(await sync(source, 'crates.io')).toMatchObject({
      status: 'succeeded',
      stored: 3,
      informationalEntries: 1,
      unreadRanges: 0,
    });
    const ranges = await db.osvAffectedRange.findMany({
      orderBy: { name: 'asc' },
    });
    expect(ranges.map(r => [r.name, r.rangeType, r.fixed])).toEqual([
      ['atty', 'SEMVER', null],
      ['russh', 'SEMVER', '0.65.0'],
    ]);
  });

  it('leaves out a name that is not a crate, and still records the advisory', async () => {
    const source = new Buckets();
    source.put('crates.io', GHSA_NOT_A_CRATE, day(1));
    expect(await sync(source, 'crates.io')).toMatchObject({
      status: 'succeeded',
      stored: 1,
    });
    expect(await db.osvAffectedRange.count()).toBe(0);
    expect(await db.osvAdvisoryEcosystem.count()).toBe(1);
  });

  it('an id shared with npm keeps the rows of both, and one sync replaces only its own', async () => {
    const source = new Buckets();
    const shared = (bucket: string, name: string, version: string) => ({
      id: 'MAL-2026-77',
      affected: [{ package: { ecosystem: bucket, name }, versions: [version] }],
    });
    source.put('npm', shared('npm', 'evil', '1.0.0'), day(1));
    source.put('crates.io', shared('crates.io', 'evil', '2.0.0'), day(1));
    await sync(source, 'npm');
    await sync(source, 'crates.io');
    expect(await db.osvAdvisory.count()).toBe(1);
    expect(
      (
        await db.osvAdvisoryEcosystem.findMany({
          orderBy: { ecosystem: 'asc' },
        })
      ).map(r => r.ecosystem)
    ).toEqual(['crates.io', 'npm']);

    source.put('crates.io', shared('crates.io', 'evil', '3.0.0'), day(5));
    await sync(source, 'crates.io');
    const rows = await db.osvAffectedVersion.findMany({
      orderBy: { ecosystem: 'asc' },
    });
    expect(rows.map(v => [v.ecosystem, v.version])).toEqual([
      ['crates.io', '3.0.0'],
      ['npm', '1.0.0'],
    ]);
  });

  it('a small crates.io index next to a large npm mirror is not a shrunken index, and npm’s own is still refused', async () => {
    const source = new Buckets();
    for (let i = 0; i < 1100; i++)
      source.put(
        'npm',
        {
          id: `GHSA-npm-${String(i).padStart(4, '0')}`,
          affected: [
            {
              package: { ecosystem: 'npm', name: `n${i}` },
              versions: ['1.0.0'],
            },
          ],
        },
        day(1)
      );
    source.put('crates.io', RUSTSEC_ALL_VERSIONS, day(1));
    await sync(source, 'npm', 8);
    expect(await sync(source, 'crates.io')).toMatchObject({
      status: 'succeeded',
      listed: 1,
      stored: 1,
    });
    source.index.set('npm', (source.index.get('npm') ?? []).slice(0, 10));
    await expect(sync(source, 'npm')).rejects.toThrow(/shrunken index/);
  });
});

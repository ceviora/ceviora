// @vitest-environment node
/**
 * runOsvSync with more than one ecosystem (ADR-0032) against a real PostgreSQL: osv_advisory_ecosystems scopes the
 * stored count, the pending list, the stale-copy check and the replaced ranges and versions by ecosystem; the backfill
 * enters the advisories stored before the table as npm, once; a run stops taking records at its time budget; resync
 * makes one ecosystem pending again.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/osv-sync-ecosystems.db.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  backfillAdvisoryEcosystems,
  fillAdvisoryEcosystemsIfEmpty,
  runOsvSync,
} from '@/app/lib/supply-chain/osv-sync';
import type {
  ModifiedEntry,
  OsvSource,
} from '@/app/lib/supply-chain/osv-source';
import { resyncEcosystem } from '@/app/lib/supply-chain/rollout';

/** A source that serves its own copy of each record per OSV ecosystem name (a shared id can differ between buckets). */
class PerBucket implements OsvSource {
  index = new Map<string, ModifiedEntry[]>();
  records = new Map<string, unknown>();
  put(
    bucket: 'npm' | 'PyPI',
    id: string,
    modified: Date,
    extra: object,
    versions: string[]
  ) {
    this.records.set(`${bucket}/${id}`, {
      id,
      modified: modified.toISOString(),
      ...extra,
      affected: [
        {
          package: { ecosystem: bucket, name: 'shared' },
          ranges: [
            {
              type: bucket === 'npm' ? 'SEMVER' : 'ECOSYSTEM',
              events: [{ introduced: '0' }],
            },
          ],
          versions,
        },
      ],
    });
    const list = (this.index.get(bucket) ?? []).filter(e => e.id !== id);
    this.index.set(bucket, list.concat({ id, modified }));
  }
  async listIndex(bucket: string) {
    return [...(this.index.get(bucket) ?? [])];
  }
  async fetchRecord(bucket: string, id: string) {
    return this.records.get(`${bucket}/${id}`) ?? null;
  }
}

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const day = (d: number) => new Date(Date.UTC(2026, 11, d));

type Pkg = { ecosystem: 'npm' | 'PyPI'; name: string; versions: string[] };

/** An in-memory OSV with one bucket per OSV ecosystem name; a record lists the packages it is about. */
class Buckets implements OsvSource {
  index = new Map<string, ModifiedEntry[]>();
  records = new Map<string, unknown>();
  asked: string[] = [];
  put(id: string, modified: Date, packages: Pkg[]) {
    this.records.set(id, {
      id,
      modified: modified.toISOString(),
      affected: packages.map(p => ({
        package: { ecosystem: p.ecosystem, name: p.name },
        ranges: [
          {
            type: p.ecosystem === 'npm' ? 'SEMVER' : 'ECOSYSTEM',
            events: [{ introduced: '0' }],
          },
        ],
        versions: p.versions,
      })),
    });
    for (const p of packages) {
      const list = (this.index.get(p.ecosystem) ?? []).filter(e => e.id !== id);
      this.index.set(p.ecosystem, list.concat({ id, modified }));
    }
  }
  async listIndex(ecosystem: string) {
    this.asked.push(ecosystem);
    return [...(this.index.get(ecosystem) ?? [])];
  }
  async fetchRecord(_ecosystem: string, id: string) {
    return this.records.get(id) ?? null;
  }
}

describe.skipIf(!url)('runOsvSync with several ecosystems', () => {
  let db: PrismaClient;
  const sync = (
    source: OsvSource,
    ecosystem: string,
    extra: Partial<Parameters<typeof runOsvSync>[0]> = {}
  ) => runOsvSync({ db, source, ecosystem, attempts: 1, ...extra });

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

  it('reads the OSV bucket of the registry name and stores PyPI under the key pypi, normalized', async () => {
    const source = new Buckets();
    source.put('PYSEC-2026-1', day(1), [
      { ecosystem: 'PyPI', name: 'Evil_Pkg', versions: ['1.0RC1', 'odd one'] },
    ]);
    expect(await sync(source, 'pypi')).toMatchObject({
      status: 'succeeded',
      stored: 1,
    });
    expect(source.asked).toEqual(['PyPI']);
    const versions = await db.osvAffectedVersion.findMany({
      orderBy: { version: 'asc' },
    });
    expect(versions.map(v => [v.ecosystem, v.name, v.version])).toEqual([
      ['pypi', 'evil-pkg', '1.0rc1'],
      ['pypi', 'evil-pkg', 'odd one'],
    ]);
    expect(
      await db.osvAdvisoryEcosystem.findMany({ select: { ecosystem: true } })
    ).toEqual([{ ecosystem: 'pypi' }]);
  });

  it('keeps a shared id once, with a mapping row and its own rows per ecosystem; one replaces only its own', async () => {
    const source = new Buckets();
    const both = (npmVersions: string[], pypiVersions: string[]): Pkg[] => [
      { ecosystem: 'npm', name: 'shared', versions: npmVersions },
      { ecosystem: 'PyPI', name: 'shared', versions: pypiVersions },
    ];
    source.put('MAL-2026-9', day(1), both(['1.0.0'], ['1.0']));
    await sync(source, 'npm');
    await sync(source, 'pypi');
    expect(await db.osvAdvisory.count()).toBe(1);
    expect(
      (
        await db.osvAdvisoryEcosystem.findMany({
          orderBy: { ecosystem: 'asc' },
        })
      ).map(r => r.ecosystem)
    ).toEqual(['npm', 'pypi']);

    // A newer copy: only the PyPI sync runs, so only the PyPI rows are replaced
    source.put('MAL-2026-9', day(5), both(['9.9.9'], ['2.0', '2.1']));
    await sync(source, 'pypi');
    const rows = await db.osvAffectedVersion.findMany({
      orderBy: [{ ecosystem: 'asc' }, { version: 'asc' }],
    });
    expect(rows.map(v => [v.ecosystem, v.version])).toEqual([
      ['npm', '1.0.0'],
      ['pypi', '2.0'],
      ['pypi', '2.1'],
    ]);
    expect(
      await db.osvAffectedRange.count({ where: { ecosystem: 'npm' } })
    ).toBe(1);
    // npm still sees its copy as older, so its next run fetches it
    expect(await sync(source, 'npm')).toMatchObject({ pending: 1, stored: 1 });
    expect(
      (
        await db.osvAffectedVersion.findMany({ where: { ecosystem: 'npm' } })
      ).map(v => v.version)
    ).toEqual(['9.9.9']);
  });

  it('judges an older copy by the mapping row of the same ecosystem', async () => {
    const source = new Buckets();
    source.put('MAL-2026-2', day(1), [
      { ecosystem: 'PyPI', name: 'p', versions: ['1.0'] },
    ]);
    await sync(source, 'pypi');
    // The PyPI index goes back to an older modified: nothing pending, nothing replaced
    source.index.set('PyPI', [{ id: 'MAL-2026-2', modified: day(1) }]);
    await db.osvAdvisoryEcosystem.update({
      where: {
        ecosystem_advisoryId: { ecosystem: 'pypi', advisoryId: 'MAL-2026-2' },
      },
      data: { modified: day(3) },
    });
    expect(await sync(source, 'pypi')).toMatchObject({ pending: 0, stored: 0 });
  });

  it('counts stored records per ecosystem: a small PyPI index next to a large npm mirror is not a shrunken index', async () => {
    const source = new Buckets();
    for (let i = 0; i < 1100; i++)
      source.put(`GHSA-npm-${String(i).padStart(4, '0')}`, day(1), [
        { ecosystem: 'npm', name: `n${i}`, versions: ['1.0.0'] },
      ]);
    source.put('PYSEC-2026-5', day(1), [
      { ecosystem: 'PyPI', name: 'p', versions: ['1.0'] },
    ]);
    await sync(source, 'npm', { concurrency: 8 });
    expect(await sync(source, 'pypi')).toMatchObject({
      status: 'succeeded',
      listed: 1,
      stored: 1,
    });
    // and npm's own shrunken index is still refused
    source.index.set('npm', (source.index.get('npm') ?? []).slice(0, 10));
    await expect(sync(source, 'npm')).rejects.toThrow(/shrunken index/);
  });

  it('refuses an ecosystem that is not a registry key before recording a run', async () => {
    const source = new Buckets();
    for (const bad of ['PyPI', 'rubygems', '../npm'])
      await expect(sync(source, bad)).rejects.toThrow('unsupported ecosystem');
    expect(await db.osvSyncRun.count()).toBe(0);
    expect(source.asked).toEqual([]);
  });

  it('backfills the advisories stored before the table as npm, once, and leaves a filled table alone', async () => {
    for (const id of ['OLD-1', 'OLD-2'])
      await db.osvAdvisory.create({
        data: { id, modified: day(1), aliases: [], raw: {} },
      });
    // A PyPI run is the first run after the deploy: the old rows are entered as npm, before its own
    const source = new Buckets();
    source.put('PYSEC-2026-7', day(2), [
      { ecosystem: 'PyPI', name: 'p', versions: ['1.0'] },
    ]);
    await sync(source, 'pypi');
    const rows = await db.osvAdvisoryEcosystem.findMany({
      orderBy: { advisoryId: 'asc' },
    });
    expect(rows.map(r => [r.advisoryId, r.ecosystem])).toEqual([
      ['OLD-1', 'npm'],
      ['OLD-2', 'npm'],
      ['PYSEC-2026-7', 'pypi'],
    ]);
    expect(rows[0]!.modified.toISOString()).toBe(day(1).toISOString());
    // Another advisory without a mapping row is not entered: the table is no longer empty
    await db.osvAdvisory.create({
      data: { id: 'OLD-3', modified: day(1), aliases: [], raw: {} },
    });
    expect(await backfillAdvisoryEcosystems(db)).toBe(0);
    expect(
      await db.osvAdvisoryEcosystem.count({ where: { advisoryId: 'OLD-3' } })
    ).toBe(0);
  });

  it('enters every old advisory once when two backfills race on an empty table', async () => {
    for (let i = 0; i < 50; i++)
      await db.osvAdvisory.create({
        data: { id: `RACE-${i}`, modified: day(1), aliases: [], raw: {} },
      });
    const counts = await Promise.all([
      backfillAdvisoryEcosystems(db),
      backfillAdvisoryEcosystems(db),
    ]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(50);
    expect(
      await db.osvAdvisoryEcosystem.count({ where: { ecosystem: 'npm' } })
    ).toBe(50);
  });

  it('stops taking records at the time budget and leaves the rest pending', async () => {
    const source = new Buckets();
    for (let i = 0; i < 6; i++)
      source.put(`MAL-2026-10${i}`, day(1), [
        { ecosystem: 'npm', name: `b${i}`, versions: ['1.0.0'] },
      ]);
    // Each record takes "one minute" of the injected clock; a three-minute budget stores three
    let clock = Date.UTC(2026, 11, 10);
    const now = () => new Date((clock += 60_000));
    const first = await sync(source, 'npm', {
      now,
      budgetMs: 3 * 60_000 + 1,
      concurrency: 1,
    });
    expect(first).toMatchObject({
      status: 'partial',
      budgetReached: true,
      remaining: 6 - first.stored,
    });
    expect(first.stored).toBeGreaterThan(0);
    expect(first.stored).toBeLessThan(6);
    const second = await sync(source, 'npm');
    expect(second).toMatchObject({
      status: 'succeeded',
      budgetReached: false,
      stored: 6 - first.stored,
      remaining: 0,
    });
  });

  it('resync makes one ecosystem pending again and keeps its mapping rows', async () => {
    const source = new Buckets();
    source.put('MAL-2026-20', day(1), [
      { ecosystem: 'npm', name: 'a', versions: ['1.0.0'] },
      { ecosystem: 'PyPI', name: 'a', versions: ['1.0'] },
    ]);
    await sync(source, 'npm');
    await sync(source, 'pypi');
    expect(await resyncEcosystem(db, 'pypi', false)).toBe(1);
    expect(await resyncEcosystem(db, 'pypi', true)).toBe(1);
    expect(await db.osvAdvisoryEcosystem.count()).toBe(2);
    expect(await sync(source, 'npm')).toMatchObject({ pending: 0 });
    expect(await sync(source, 'pypi')).toMatchObject({
      pending: 1,
      stored: 1,
      status: 'succeeded',
    });
  });

  it("does not replace this ecosystem's rows with a fetched copy older than the one it holds", async () => {
    const source = new Buckets();
    source.put('MAL-2026-30', day(3), [
      { ecosystem: 'PyPI', name: 'p', versions: ['3.0'] },
    ]);
    await sync(source, 'pypi');
    // The index says newer, but the copy served is older than the one stored (a stale mirror of OSV)
    source.put('MAL-2026-30', day(2), [
      { ecosystem: 'PyPI', name: 'p', versions: ['2.0'] },
    ]);
    source.index.set('PyPI', [{ id: 'MAL-2026-30', modified: day(5) }]);
    await sync(source, 'pypi');
    expect(
      (
        await db.osvAffectedVersion.findMany({ where: { ecosystem: 'pypi' } })
      ).map(v => v.version)
    ).toEqual(['3.0']);
    const row = await db.osvAdvisoryEcosystem.findUniqueOrThrow({
      where: {
        ecosystem_advisoryId: { ecosystem: 'pypi', advisoryId: 'MAL-2026-30' },
      },
    });
    expect(row.modified.toISOString()).toBe(day(3).toISOString());
  });

  it('the locked insert enters nothing once a row exists, so a PyPI id is never entered as npm', async () => {
    await db.osvAdvisory.create({
      data: { id: 'PYSEC-2026-40', modified: day(1), aliases: [], raw: {} },
    });
    await db.osvAdvisory.create({
      data: { id: 'OLD-40', modified: day(1), aliases: [], raw: {} },
    });
    // A PyPI run committed its first row before this insert took the lock
    await db.osvAdvisoryEcosystem.create({
      data: {
        ecosystem: 'pypi',
        advisoryId: 'PYSEC-2026-40',
        modified: day(1),
      },
    });
    expect(await fillAdvisoryEcosystemsIfEmpty(db)).toBe(0);
    expect(
      await db.osvAdvisoryEcosystem.count({ where: { ecosystem: 'npm' } })
    ).toBe(0);
  });

  it("keeps the shared advisory row of a newer copy, and still writes this ecosystem's rows from its older copy (ADR-0032 section 2 (b))", async () => {
    const source = new PerBucket();
    source.put('PyPI', 'MAL-2026-50', day(1), {}, ['1.0']);
    await sync(source, 'pypi');
    source.put('npm', 'MAL-2026-50', day(5), { summary: 'npm copy' }, [
      '5.0.0',
    ]);
    await sync(source, 'npm');
    // PyPI's next copy is newer than its own mapping row (day 1) but older than the advisory row npm wrote (day 5)
    source.put('PyPI', 'MAL-2026-50', day(3), { summary: 'pypi copy' }, [
      '3.0',
    ]);
    await sync(source, 'pypi');
    const advisory = await db.osvAdvisory.findUniqueOrThrow({
      where: { id: 'MAL-2026-50' },
    });
    expect(advisory.modified.toISOString()).toBe(day(5).toISOString());
    expect(advisory.summary).toBe('npm copy');
    expect(
      (
        await db.osvAffectedVersion.findMany({ where: { ecosystem: 'pypi' } })
      ).map(v => v.version)
    ).toEqual(['3.0']);
    const mapped = await db.osvAdvisoryEcosystem.findUniqueOrThrow({
      where: {
        ecosystem_advisoryId: { ecosystem: 'pypi', advisoryId: 'MAL-2026-50' },
      },
    });
    expect(mapped.modified.toISOString()).toBe(day(3).toISOString());
  });

  it('serializes the stores of one id across ecosystems: an older copy never overwrites a newer one that commits meanwhile', async () => {
    const source = new PerBucket();
    source.put('PyPI', 'MAL-2026-60', day(3), {}, ['3.0']);
    source.put(
      'npm',
      'MAL-2026-60',
      day(5),
      { withdrawn: day(5).toISOString() },
      ['5.0.0']
    );
    // The PyPI run stops inside its store, just before it writes the advisory row; the npm run goes on meanwhile
    let reached!: () => void;
    const atUpsert = new Promise<void>(r => (reached = r));
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const paused = new Proxy(db, {
      get(target, prop) {
        if (prop !== '$transaction') return Reflect.get(target, prop);
        return (fn: unknown, opts?: object) =>
          typeof fn !== 'function'
            ? target.$transaction(fn as never)
            : target.$transaction(
                (tx: PrismaClient) =>
                  (fn as (t: unknown) => Promise<unknown>)(
                    new Proxy(tx, {
                      get(t, p) {
                        if (p !== 'osvAdvisory') return Reflect.get(t, p);
                        const model = Reflect.get(
                          t,
                          p
                        ) as PrismaClient['osvAdvisory'];
                        return new Proxy(model, {
                          get(m, q) {
                            if (q !== 'upsert') return Reflect.get(m, q);
                            return async (
                              args: Parameters<typeof model.upsert>[0]
                            ) => {
                              reached();
                              await gate;
                              return model.upsert(args);
                            };
                          },
                        });
                      },
                    })
                  ),
                { timeout: 20_000, ...(opts ?? {}) }
              );
      },
    }) as PrismaClient;
    const pypi = runOsvSync({
      db: paused,
      source,
      ecosystem: 'pypi',
      attempts: 1,
    });
    await atUpsert;
    const npm = runOsvSync({ db, source, ecosystem: 'npm', attempts: 1 });
    await new Promise(r => setTimeout(r, 500));
    release();
    await Promise.all([pypi, npm]);
    const advisory = await db.osvAdvisory.findUniqueOrThrow({
      where: { id: 'MAL-2026-60' },
    });
    expect(advisory.modified.toISOString()).toBe(day(5).toISOString());
    expect(advisory.withdrawn?.toISOString()).toBe(day(5).toISOString());
  });

  it('keeps a version whose canonical form would not fit the column as written, and leaves out only a name that would not fit', async () => {
    const source = new Buckets();
    // 254 characters that normalize to 257 (`-r5` becomes `.post5`): the canonical form would not fit VarChar(256)
    const long = '1' + '.0'.repeat(125) + '-r5';
    source.put('PYSEC-2026-70', day(1), [
      { ecosystem: 'PyPI', name: 'p', versions: ['1.0', long] },
      { ecosystem: 'PyPI', name: '\u0130'.repeat(300), versions: ['1.0'] },
    ]);
    const result = await sync(source, 'pypi');
    expect(result).toMatchObject({ stored: 1, invalid: 0, oversizedNames: 1 });
    expect(
      (
        await db.osvAffectedVersion.findMany({ orderBy: { version: 'asc' } })
      ).map(v => [v.name, v.version])
    ).toEqual([
      ['p', '1.0'],
      ['p', long],
    ]);
  });
});

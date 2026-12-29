// @vitest-environment node
/**
 * runOsvSync against a real PostgreSQL with an in-memory OSV source (no network). The database, the transactions and
 * the reconciliation are real.
 *
 *   docker run -d --name sc-it-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=t -p 127.0.0.1:39778:5432 pgvector/pgvector:pg16
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/osv-sync.db.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  latestSuccessfulSync,
  runOsvSync,
} from '@/app/lib/supply-chain/osv-sync';
import {
  PermanentFetchError,
  type ModifiedEntry,
  type OsvSource,
} from '@/app/lib/supply-chain/osv-source';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const ECO = 'npm';

const record = (
  id: string,
  modified: Date,
  name: string,
  versions = ['1.0.0']
) => ({
  id,
  modified: modified.toISOString(),
  affected: [
    {
      package: { ecosystem: 'npm', name },
      ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }] }],
      versions,
    },
  ],
});

class MemorySource implements OsvSource {
  index: ModifiedEntry[] = [];
  records = new Map<string, unknown>();
  failing = new Set<string>();
  permanent = new Set<string>();
  absent = new Set<string>();
  put(id: string, modified: Date, name = `pkg-${id}`, versions?: string[]) {
    this.index = this.index.filter(e => e.id !== id).concat({ id, modified });
    this.records.set(id, record(id, modified, name, versions));
  }
  async listIndex() {
    return [...this.index].sort(
      (a, b) => a.modified.getTime() - b.modified.getTime()
    );
  }
  async fetchRecord(_ecosystem: string, id: string) {
    if (this.failing.has(id)) throw new Error('network');
    if (this.permanent.has(id)) throw new PermanentFetchError('not JSON');
    if (this.absent.has(id)) return null;
    return this.records.get(id) ?? null;
  }
}

const day = (d: number) => new Date(Date.UTC(2026, 10, d));

describe.skipIf(!url)('runOsvSync against PostgreSQL', () => {
  let db: PrismaClient;
  const sync = (
    source: OsvSource,
    extra: Partial<Parameters<typeof runOsvSync>[0]> = {}
  ) => runOsvSync({ db, source, ecosystem: ECO, attempts: 1, ...extra });

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
  });
  beforeEach(async () => {
    await db.projectFinding.deleteMany({});
    await db.osvAffectedVersion.deleteMany({});
    await db.osvAffectedRange.deleteMany({});
    await db.osvAdvisory.deleteMany({});
    await db.osvSyncRun.deleteMany({});
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it('spreads the first import over runs and counts as synced only once it has caught up (from the start of that run)', async () => {
    const source = new MemorySource();
    for (let d = 1; d <= 4; d++) source.put(`MAL-2026-${d}`, day(d));

    const first = await sync(source, { maxRecords: 3 });
    expect(first).toMatchObject({ status: 'partial', stored: 3, remaining: 1 });
    expect(await latestSuccessfulSync(db, ECO)).toBeNull(); // verdicts stay stale (fail closed)

    const started = new Date('2026-11-12T10:00:00Z');
    const second = await sync(source, { maxRecords: 3, now: () => started });
    expect(second).toMatchObject({
      status: 'succeeded',
      remaining: 0,
      pending: 1,
    });
    expect(await latestSuccessfulSync(db, ECO)).toEqual({
      id: second.runId,
      dataSyncedAt: started,
    });
  });

  it('picks up a record that appears late with an older modified time (upstream import delay)', async () => {
    const source = new MemorySource();
    source.put('GHSA-new1-aaaa-bbbb', day(10));
    await sync(source);

    source.put('MAL-2026-LATE', day(5)); // older than everything already synced
    const result = await sync(source);

    expect(result).toMatchObject({ status: 'succeeded', stored: 1 });
    expect(await db.osvAdvisory.count({ where: { id: 'MAL-2026-LATE' } })).toBe(
      1
    );
  });

  it('keeps a record that failed to store pending, and stores it on the next run', async () => {
    const source = new MemorySource();
    for (let d = 1; d <= 3; d++) source.put(`MAL-2026-${d}`, day(d));
    // The database refuses the first transaction of the run (a failover, a pool timeout...)
    let failures = 1;
    const flaky = new Proxy(db, {
      get(target, prop) {
        if (prop === '$transaction' && failures > 0) {
          failures -= 1;
          return async () => Promise.reject(new Error('connection lost'));
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PrismaClient;

    const first = await runOsvSync({
      db: flaky,
      source,
      ecosystem: ECO,
      attempts: 1,
      concurrency: 1,
    });
    expect(first).toMatchObject({ status: 'partial', stored: 2, retry: 1 });
    expect(await latestSuccessfulSync(db, ECO)).toBeNull();

    const second = await sync(source);
    expect(second).toMatchObject({ status: 'succeeded', stored: 1 });
    expect(await db.osvAdvisory.count()).toBe(3);
  });

  it('keeps a record that failed to download or was not there yet pending', async () => {
    const source = new MemorySource();
    const recent = new Date(Date.now() - 3_600_000); // published an hour ago: the object may lag the index
    source.put('MAL-2026-1', recent);
    source.put('MAL-2026-2', recent);
    source.failing.add('MAL-2026-1');
    source.absent.add('MAL-2026-2');

    expect(await sync(source)).toMatchObject({ status: 'partial', retry: 2 });

    source.failing.clear();
    source.absent.clear();
    expect(await sync(source)).toMatchObject({
      status: 'succeeded',
      stored: 2,
    });
  });

  it('counts invalid records without holding the mirror back', async () => {
    const source = new MemorySource();
    source.put('MAL-2026-1', day(1));
    source.put('MAL-2026-2', day(2));
    source.put('MAL-2026-3', day(3));
    source.records.set('MAL-2026-2', {
      id: 'MAL-2026-2',
      modified: 'not a time',
    });
    source.permanent.add('MAL-2026-3');
    const skipped: string[] = [];

    const result = await sync(source, { onSkip: id => skipped.push(id) });

    expect(result).toMatchObject({
      status: 'succeeded',
      stored: 1,
      invalid: 2,
    });
    expect(skipped.sort()).toEqual(['MAL-2026-2', 'MAL-2026-3']);
  });

  it('does not count as caught up when many records are invalid (a format change upstream)', async () => {
    const source = new MemorySource();
    for (let i = 0; i < 50; i++) {
      const id = `GHSA-fmt-${String(i).padStart(4, '0')}`;
      source.put(id, day(1));
      source.records.set(id, { id, modified: 'changed format' });
    }

    expect(await sync(source)).toMatchObject({
      status: 'partial',
      invalid: 50,
    });
    expect(await latestSuccessfulSync(db, ECO)).toBeNull();
  });

  it('never stalls on a record the database will always refuse (CRO-10)', async () => {
    const source = new MemorySource();
    source.put('MAL-2026-1', day(1));
    source.put('MAL-2026-2', day(2));
    source.put('MAL-2026-3', day(3), 'evil\u0000name');
    source.records.set('MAL-2026-2', {
      ...(source.records.get('MAL-2026-2') as object),
      summary: 'has a \u0000 in it',
      aliases: ['A\u0000B'],
    });

    const first = await sync(source);
    expect(first).toMatchObject({ status: 'succeeded', stored: 2, invalid: 1 });
    expect(
      (await db.osvAdvisory.findUniqueOrThrow({ where: { id: 'MAL-2026-2' } }))
        .summary
    ).toBe('has a  in it');
    expect(await sync(source)).toMatchObject({ status: 'succeeded' });
  });

  it('stores a record whose text mentions the escape "\\u0000" (it is not a NUL) unchanged', async () => {
    // Trimmed from npm/GHSA-xhjh-pmcv-23jw.json as served (the JSON text has `\\u0000`: a backslash, then "u0000").
    // Stripping NUL from the JSON text turned it into `\` + the next character: unparsable, so the record was retried
    // on every run and never stored (also GHSA-2rp8-mm9q-fp49, -gm3r-q2wp-hw87, -j839-gqq4-gf9j, -mw96-cpmx-2vgc).
    const wire = String.raw`{"id":"GHSA-xhjh-pmcv-23jw","modified":"2026-09-10T03:50:48.032269033Z","summary":"Axios: Null Byte Injection via Reverse-Encoding in AxiosURLSearchParams","details":"Direct toString(): \"file=test\\u0000.txt\" and /[\\u0000-\\u001F\"#]/ and a real NUL: [\u0000]","affected":[{"package":{"name":"axios","ecosystem":"npm"},"ranges":[{"type":"SEMVER","events":[{"introduced":"1.0.0"},{"fixed":"1.15.1"}]}]}]}`;
    const record = JSON.parse(wire) as Record<string, unknown>;
    const source = new MemorySource();
    source.index = [
      {
        id: 'GHSA-xhjh-pmcv-23jw',
        modified: new Date(String(record['modified'])),
      },
    ];
    source.records.set('GHSA-xhjh-pmcv-23jw', record);
    const skipped: string[] = [];

    expect(
      await sync(source, { onSkip: (id, why) => skipped.push(`${id}: ${why}`) })
    ).toMatchObject({ status: 'succeeded', stored: 1, invalid: 0, retry: 0 });
    expect(skipped).toEqual([]);
    const stored = await db.osvAdvisory.findUniqueOrThrow({
      where: { id: 'GHSA-xhjh-pmcv-23jw' },
      include: { ranges: true },
    });
    // The text is kept as written; only the real NUL character (which jsonb cannot hold) is removed
    expect((stored.raw as Record<string, unknown>)['details']).toBe(
      String.raw`Direct toString(): "file=test\u0000.txt" and /[\u0000-\u001F"#]/ and a real NUL: []`
    );
    expect(stored.ranges).toMatchObject([
      { name: 'axios', introduced: '1.0.0', fixed: '1.15.1' },
    ]);
  });

  it('stores the npm package of a record that also has a git-only entry without a package', async () => {
    // Trimmed from npm/EEF-CVE-2026-56812.json: OSV says a GIT entry "should use no package field"; this one has null
    const record = {
      id: 'EEF-CVE-2026-56812',
      modified: '2026-09-24T21:30:06.586470584Z',
      affected: [
        {
          package: { name: 'phoenix', ecosystem: 'Hex' },
          ranges: [
            {
              type: 'SEMVER',
              events: [{ introduced: '1.8.0-rc.0' }, { fixed: '1.8.9' }],
            },
          ],
          versions: ['1.8.0'],
        },
        {
          package: { name: 'phoenix', ecosystem: 'npm' },
          ranges: [
            {
              type: 'SEMVER',
              events: [{ introduced: '1.8.0-rc.0' }, { fixed: '1.8.9' }],
            },
          ],
        },
        {
          package: null,
          ranges: [
            {
              type: 'GIT',
              repo: 'https://github.com/phoenixframework/phoenix',
              events: [
                { introduced: '2270aaf21bd02c6a6a1022820564efb605a97655' },
                { fixed: '7f7b971c1ea0994e3fbd1c11ddb05e780bd38ad8' },
              ],
            },
          ],
          versions: ['v1.7.23'],
        },
      ],
    };
    const source = new MemorySource();
    source.index = [{ id: record.id, modified: new Date(record.modified) }];
    source.records.set(record.id, record);

    expect(await sync(source)).toMatchObject({
      status: 'succeeded',
      stored: 1,
      invalid: 0,
    });
    const stored = await db.osvAdvisory.findUniqueOrThrow({
      where: { id: record.id },
      include: { ranges: true, versions: true },
    });
    expect(stored.ranges).toMatchObject([
      {
        ecosystem: 'npm',
        name: 'phoenix',
        rangeType: 'SEMVER',
        introduced: '1.8.0-rc.0',
        fixed: '1.8.9',
      },
    ]);
    expect(stored.versions).toEqual([]);
  });

  it('counts the non-GIT ranges of entries without a package', async () => {
    const source = new MemorySource();
    source.put('GHSA-aaaa-bbbb-cccc', day(1));
    source.records.set('GHSA-aaaa-bbbb-cccc', {
      ...(source.records.get('GHSA-aaaa-bbbb-cccc') as object),
      affected: [
        {
          package: null,
          ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }] }],
        },
      ],
    });

    expect(await sync(source)).toMatchObject({
      status: 'succeeded',
      stored: 1,
      packagelessRanges: 1,
    });
  });

  it('stores records with lone surrogates (U+FFFD in their place) and catches up (SEC-1)', async () => {
    const source = new MemorySource();
    for (const [i, extra] of [
      // aliases (text[]): Prisma failed with "JSON Error" and no code, so the record was retried on every run
      { aliases: ['CVE-2026-1\uD800'] },
      // jsonb raw: 22P02, so the whole record was invalid
      { details: 'x\uD800y' },
      { database_specific: { 'k\uDC00': 'v\uDC00' } },
      { summary: `${'a'.repeat(4095)}\u{1F600}` },
    ].entries()) {
      const id = `GHSA-surr-ogat-e00${i}`;
      source.put(id, day(1));
      source.records.set(id, {
        ...(source.records.get(id) as object),
        ...extra,
      });
    }
    const skipped: string[] = [];

    expect(
      await sync(source, {
        onSkip: (id, why) => skipped.push(`${id}: ${why}`),
      })
    ).toMatchObject({ status: 'succeeded', stored: 4, invalid: 0, retry: 0 });
    expect(skipped).toEqual([]);
    const rows = await db.osvAdvisory.findMany({ orderBy: { id: 'asc' } });
    expect(rows[0]!.aliases).toEqual(['CVE-2026-1�']);
    expect((rows[1]!.raw as Record<string, unknown>)['details']).toBe('x�y');
    expect(
      (rows[2]!.raw as Record<string, unknown>)['database_specific']
    ).toEqual({ 'k�': 'v�' });
    expect(rows[3]!.summary).toBe(`${'a'.repeat(4095)}�`);
    expect(await latestSuccessfulSync(db, ECO)).not.toBeNull();
  });

  it('treats a database error that will repeat as invalid data, not as a reason to stay stale', async () => {
    const source = new MemorySource();
    source.put('MAL-2026-1', day(1));
    source.put('MAL-2026-2', day(2));
    const refusing = new Proxy(db, {
      get(target, prop) {
        if (prop === '$transaction') {
          return async (fn: (tx: unknown) => unknown, ...rest: unknown[]) =>
            (target.$transaction as (...a: unknown[]) => Promise<unknown>)(
              async (tx: {
                osvAdvisory: {
                  upsert: (a: { where: { id: string } }) => unknown;
                };
              }) => {
                const wrapped = new Proxy(tx, {
                  get(t, p) {
                    if (p !== 'osvAdvisory') return Reflect.get(t, p);
                    return new Proxy(t.osvAdvisory, {
                      get(m, name) {
                        if (name === 'upsert') {
                          return async (args: { where: { id: string } }) => {
                            if (args.where.id === 'MAL-2026-1')
                              throw Object.assign(
                                new Error('value too long for type'),
                                { code: 'P2000' }
                              );
                            return m.upsert(args);
                          };
                        }
                        const v = Reflect.get(m, name);
                        return typeof v === 'function' ? v.bind(m) : v;
                      },
                    });
                  },
                });
                return fn(wrapped);
              },
              ...rest
            );
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PrismaClient;

    expect(
      await runOsvSync({ db: refusing, source, ecosystem: ECO, attempts: 1 })
    ).toMatchObject({ status: 'succeeded', stored: 1, invalid: 1 });
  });

  it('gives up on a record listed in the index but missing for over a day', async () => {
    const source = new MemorySource();
    source.put('MAL-2026-1', day(1));
    source.put('MAL-2026-2', day(2));
    source.absent.add('MAL-2026-2');

    expect(
      await sync(source, { now: () => new Date('2026-11-12T00:00:00Z') })
    ).toMatchObject({ status: 'succeeded', stored: 1, invalid: 1 });
  });

  it('updates an advisory in place when the index has a newer version; findings that reference it survive', async () => {
    const source = new MemorySource();
    source.put('MAL-2026-1', day(1), 'evil', ['1.0.0']);
    await sync(source);
    const team = await db.team.create({
      data: { name: `sync-${Date.now()}`, slug: `sync-${Date.now()}` },
    });
    const project = await db.supplyChainProject.create({
      data: { teamId: team.id, name: 'p', slug: 'p' },
    });
    await db.projectFinding.create({
      data: {
        projectId: project.id,
        advisoryId: 'MAL-2026-1',
        ecosystem: 'npm',
        name: 'evil',
        version: '1.0.0',
        isMalicious: true,
      },
    });

    source.put('MAL-2026-1', day(9), 'evil', ['1.0.0', '1.0.1']);
    await sync(source);

    const versions = await db.osvAffectedVersion.findMany({
      where: { advisoryId: 'MAL-2026-1' },
      orderBy: { version: 'asc' },
    });
    expect(versions.map(v => v.version)).toEqual(['1.0.0', '1.0.1']);
    expect(
      await db.projectFinding.count({ where: { projectId: project.id } })
    ).toBe(1);
    expect(await sync(source)).toMatchObject({
      pending: 0,
      status: 'succeeded',
    }); // nothing to do when unchanged
    await db.team.delete({ where: { id: team.id } });
  });

  it('refuses an index that shrank (a truncated or replaced index must not look complete)', async () => {
    const source = new MemorySource();
    for (let i = 0; i < 1200; i++)
      source.put(`GHSA-bulk-${String(i).padStart(4, '0')}`, day(1));
    await sync(source, { concurrency: 8 });
    source.index = source.index.slice(0, 100);

    await expect(sync(source)).rejects.toThrow(/shrunken index/);
    expect(await db.osvSyncRun.count({ where: { status: 'failed' } })).toBe(1);
  });

  it('does nothing while another run is in progress, and marks an abandoned run failed', async () => {
    const source = new MemorySource();
    source.put('MAL-2026-1', day(1));
    await db.osvSyncRun.create({
      data: { ecosystem: ECO, status: 'running', startedAt: new Date() },
    });

    expect(await sync(source)).toMatchObject({ status: 'skipped' });

    await db.osvSyncRun.updateMany({
      where: { status: 'running' },
      data: { startedAt: new Date(Date.now() - 2 * 3_600_000) },
    });
    expect(await sync(source)).toMatchObject({ status: 'succeeded' });
    expect(
      await db.osvSyncRun.count({
        where: { status: 'failed', error: 'abandoned (worker stopped)' },
      })
    ).toBe(1);
  });
});

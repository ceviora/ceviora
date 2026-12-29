// @vitest-environment node
/**
 * DB-3 (ADR-0023 section 7): the baseline comparison of a submission is one scan of `set_components` for all the
 * baseline sets (`diffAgainstSets`) instead of one EXCEPT per set. The meaning must not change: for every baseline, the
 * count and the number of components the submission lacks are what the per-set statement gave. The old statement is
 * kept here as the reference. Real PostgreSQL.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/suspicious-diff.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

/** A small deterministic generator (mulberry32), so a failure can be replayed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe.skipIf(!url)('baseline comparison in one scan (DB-3)', () => {
  let db: PrismaClient;
  let diffAgainstSets: typeof import('@/app/lib/supply-chain/suspicious').diffAgainstSets;
  let withHashJoin: typeof import('@/app/lib/supply-chain/suspicious').withHashJoin;
  let baselineDiffQuery: typeof import('@/app/lib/supply-chain/suspicious').baselineDiffQuery;
  let insertSetComponents: typeof import('@/app/lib/supply-chain/check-service').insertSetComponents;
  let projectId: string;
  let stamp: number;

  /** What the code did before: one statement per baseline set. */
  const legacy = (setId: string, currentSetId: string) =>
    db.$queryRaw<Array<{ count: number; missing: number }>>`
      SELECT cs."componentCount" AS count,
        (SELECT count(*)::int FROM (
          SELECT b.ecosystem, b.name, b.version FROM set_components b WHERE b."componentSetId" = cs.id
          EXCEPT
          SELECT c.ecosystem, c.name, c.version FROM set_components c WHERE c."componentSetId" = ${currentSetId}
        ) AS gone) AS missing
      FROM component_sets cs WHERE cs.id = ${setId}`;

  const makeSet = async (
    label: string,
    components: Array<{ name: string; version: string }>
  ) => {
    const set = await db.componentSet.create({
      data: {
        projectId,
        digest: `${label}-${stamp}`.padEnd(64, '0').slice(0, 64),
        componentCount: components.length,
      },
    });
    await db.$transaction(tx =>
      insertSetComponents(
        tx,
        set.id,
        components.map(c => ({
          ecosystem: 'npm',
          name: c.name,
          version: c.version,
          direct: true,
          dev: false,
        }))
      )
    );
    return set.id;
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    ({ diffAgainstSets, withHashJoin, baselineDiffQuery } =
      await import('@/app/lib/supply-chain/suspicious'));
    ({ insertSetComponents } =
      await import('@/app/lib/supply-chain/check-service'));
    stamp = Date.now();
    const team = await db.team.create({
      data: { name: `sd-${stamp}`, slug: `sd-${stamp}` },
    });
    const project = await db.supplyChainProject.create({
      data: { teamId: team.id, name: 'sd', slug: `sd-${stamp}` },
    });
    projectId = project.id;
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  it('gives, for every baseline, the count and the loss of the one-statement-per-set query (random sets)', async () => {
    const rand = rng(20261112);
    // 120 packages x 3 versions: sets overlap partly, differ by version, and include empty and single-component ones
    const universe = Array.from({ length: 360 }, (_, i) => ({
      name: `u-${i % 120}`,
      version: `${1 + Math.floor(i / 120)}.0.0`,
    }));
    const pick = (size: number) => {
      const pool = [...universe];
      const out: typeof universe = [];
      for (let i = 0; i < size && pool.length > 0; i += 1)
        out.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]!);
      return out;
    };
    const sizes = [0, 1, 2, 5, 9, 40, 120, 200, 300, 360];
    const sets: string[] = [];
    for (let i = 0; i < 24; i += 1)
      sets.push(
        await makeSet(
          `rnd-${i}`,
          pick(i < sizes.length ? sizes[i]! : Math.floor(rand() * 360))
        )
      );

    for (const current of [
      sets[0]!,
      sets[3]!,
      sets[9]!,
      sets[17]!,
      sets[23]!,
    ]) {
      // Duplicates and the current set itself among the baselines are fine
      const ids = [...sets, sets[4]!, sets[4]!, current];
      const got = await db.$transaction(tx =>
        diffAgainstSets(tx, ids, current)
      );
      const unique = [...new Set(ids)];
      expect(got).toHaveLength(unique.length);
      const expected = (
        await Promise.all(unique.map(id => legacy(id, current)))
      ).flat();
      const key = (r: { count: number; missing: number }) =>
        `${r.count}/${r.missing}`;
      expect(got.map(key).sort()).toEqual(expected.map(key).sort());
      // The same pairing per set, not only the same multiset: ask for one set at a time
      for (const id of [sets[1]!, sets[8]!, sets[23]!]) {
        const [one] = await db.$transaction(tx =>
          diffAgainstSets(tx, [id], current)
        );
        const [ref] = await legacy(id, current);
        expect(one).toEqual(ref);
      }
    }
  });

  it('counts the right numbers on a hand-made case, and the same id twice is one set', async () => {
    const a = await makeSet('hand-a', [
      { name: 'a', version: '1.0.0' },
      { name: 'b', version: '1.0.0' },
      { name: 'c', version: '1.0.0' },
      { name: 'd', version: '1.0.0' },
    ]);
    const cur = await makeSet('hand-cur', [
      { name: 'a', version: '1.0.0' },
      { name: 'b', version: '2.0.0' }, // same package, another version: b@1.0.0 is missing
      { name: 'x', version: '1.0.0' },
    ]);
    const got = await db.$transaction(tx =>
      diffAgainstSets(tx, [a, a, a], cur)
    );
    expect(got).toEqual([{ count: 4, missing: 3 }]);
  });

  it('puts enable_nestloop and enable_mergejoin back after the comparison (later statements keep the planner default)', async () => {
    const a = await makeSet('nl-a', [{ name: 'a', version: '1.0.0' }]);
    const cur = await makeSet('nl-cur', [{ name: 'b', version: '1.0.0' }]);
    const seen = await db.$transaction(async tx => {
      const read = async () =>
        (
          await tx.$queryRaw<
            Array<{ v: string }>
          >`SELECT current_setting('enable_nestloop') || '/' || current_setting('enable_mergejoin') AS v`
        )[0]!.v;
      const before = await read();
      await diffAgainstSets(tx, [a], cur);
      return [before, await read()];
    });
    expect(seen).toEqual(['on/on', 'on/on']);
  });

  it('gives nothing for no baseline, and an unknown id is ignored', async () => {
    const cur = await makeSet('empty-cur', [{ name: 'a', version: '1.0.0' }]);
    expect(await db.$transaction(tx => diffAgainstSets(tx, [], cur))).toEqual(
      []
    );
    expect(
      await db.$transaction(tx => diffAgainstSets(tx, ['no-such-set'], cur))
    ).toEqual([]);
  });

  it('insertSetComponents keeps the flags, and a repeated component throws (componentCount must equal the rows)', async () => {
    const set = await db.componentSet.create({
      data: {
        projectId,
        digest: `ins-${stamp}`.padEnd(64, '0'),
        componentCount: 2,
      },
    });
    const comps = [
      {
        ecosystem: 'NPM',
        name: 'a',
        version: '1.0.0',
        direct: true,
        dev: false,
      },
      { ecosystem: 'npm', name: 'b', version: '1.0.0', dev: true },
    ];
    await db.$transaction(tx => insertSetComponents(tx, set.id, comps));
    await db.$transaction(tx => insertSetComponents(tx, set.id, []));
    const rows = await db.setComponent.findMany({
      where: { componentSetId: set.id },
      orderBy: { name: 'asc' },
    });
    expect(
      rows.map(r => [r.ecosystem, r.name, r.version, r.direct, r.dev])
    ).toEqual([
      ['npm', 'a', '1.0.0', true, false],
      ['npm', 'b', '1.0.0', false, true],
    ]);

    const dup = await db.componentSet.create({
      data: {
        projectId,
        digest: `dup-${stamp}`.padEnd(64, '0'),
        componentCount: 3,
      },
    });
    await expect(
      db.$transaction(tx =>
        insertSetComponents(tx, dup.id, [...comps, comps[0]!])
      )
    ).rejects.toThrow(/1 of 3 components were repeated/);
    // The transaction rolled back: no partial set is left behind
    expect(
      await db.setComponent.count({ where: { componentSetId: dup.id } })
    ).toBe(0);
  });

  it('plans the comparison as a hash join (no nested loop or merge join) while the settings are forced', async () => {
    const a = await makeSet('plan-a', [
      { name: 'a', version: '1.0.0' },
      { name: 'b', version: '1.0.0' },
    ]);
    const cur = await makeSet('plan-cur', [{ name: 'a', version: '1.0.0' }]);
    const { settings, plan } = await db.$transaction(tx =>
      withHashJoin(tx, async () => {
        const [{ v }] = await tx.$queryRaw<Array<{ v: string }>>`
          SELECT current_setting('enable_nestloop') || '/' || current_setting('enable_mergejoin') AS v`;
        const [row] = await tx.$queryRaw<Array<{ 'QUERY PLAN': unknown }>>(
          Prisma.sql`EXPLAIN (FORMAT JSON) ${baselineDiffQuery([a], cur)}`
        );
        return { settings: v, plan: JSON.stringify(row!['QUERY PLAN']) };
      })
    );
    expect(settings).toBe('off/off');
    expect(plan).not.toMatch(/"Nested Loop"|"Merge Join"/);
    expect(plan).toMatch(/"Hash Join"|"Hash Anti Join"|"Hash Right Anti Join"/);
  });

  it('stores 20,000 components in one statement', async () => {
    const set = await db.componentSet.create({
      data: {
        projectId,
        digest: `big-${stamp}`.padEnd(64, '0'),
        componentCount: 20000,
      },
    });
    const comps = Array.from({ length: 20000 }, (_, i) => ({
      ecosystem: 'npm',
      name: `big-${i}`,
      version: '1.0.0',
      direct: i % 2 === 0,
      dev: i % 3 === 0,
    }));
    await db.$transaction(tx => insertSetComponents(tx, set.id, comps), {
      timeout: 30_000,
    });
    expect(
      await db.setComponent.count({ where: { componentSetId: set.id } })
    ).toBe(20000);
    expect(
      await db.setComponent.count({
        where: { componentSetId: set.id, direct: true, dev: true },
      })
    ).toBe(Math.ceil(20000 / 6));
  });
});

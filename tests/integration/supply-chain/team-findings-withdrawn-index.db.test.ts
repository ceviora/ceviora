// @vitest-environment node
/**
 * The inbox reads "is the advisory withdrawn" as a set (`advisoryId IN (SELECT unnest(ARRAY(SELECT id FROM
 * osv_advisories WHERE withdrawn IS NOT NULL)))`, `eligibleSql` in team-findings.ts), served by the index
 * `osv_advisories (withdrawn, id)`. Against a real
 * PostgreSQL (the schema pushed with `prisma db push`):
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/team-findings-withdrawn-index.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('withdrawn advisories in the inbox', () => {
  let db: PrismaClient;
  let mod: typeof import('@/app/lib/supply-chain/team-findings');
  const stamp = `${Date.now()}`;
  let seq = 0;

  const world = async () => {
    const n = ++seq;
    const team = await db.team.create({
      data: { name: `wi-${n}-${stamp}`, slug: `wi-${n}-${stamp}` },
    });
    const user = await db.user.create({
      data: {
        email: `wi-${n}-${stamp}@example.test`,
        passwordHash: 'x',
        name: 'owner',
      },
    });
    await db.teamMember.create({
      data: { userId: user.id, teamId: team.id, role: 'OWNER' },
    });
    const project = await db.supplyChainProject.create({
      data: { teamId: team.id, name: `P${n}`, slug: `wi-p-${n}-${stamp}` },
    });
    return { teamId: team.id, userId: user.id, projectId: project.id };
  };

  const advisory = async (withdrawn: boolean, isMalicious: boolean) => {
    const id = `GHSA-wi-${stamp}-${++seq}`;
    await db.osvAdvisory.create({
      data: {
        id,
        modified: new Date('2026-11-01T00:00:00Z'),
        isMalicious,
        withdrawn: withdrawn ? new Date('2026-11-05T00:00:00Z') : null,
        aliases: [],
        summary: `summary of ${id}`,
        raw: {},
      },
    });
    return id;
  };

  /** One open finding of its own version (so each is its own item), for each of the four ranks. */
  const fourRanks = async (projectId: string) => {
    const ids: Record<string, string> = {};
    for (const [key, withdrawn, malicious] of [
      ['rank0', false, true],
      ['rank1', false, false],
      ['rank2', true, true],
      ['rank3', true, false],
    ] as const) {
      const advisoryId = await advisory(withdrawn, malicious);
      ids[key] = (
        await db.projectFinding.create({
          data: {
            projectId,
            advisoryId,
            ecosystem: 'npm',
            name: `pkg-${key}`,
            version: '1.0.0',
            isMalicious: malicious,
          } as never,
        })
      ).id;
    }
    return ids;
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    mod = await import('@/app/lib/supply-chain/team-findings');
  });
  afterAll(async () => {
    // the ANALYZE of the hash test is not rolled back (reltuples and dead rows stay): take the statistics again
    await db?.$executeRawUnsafe('ANALYZE osv_advisories');
    await db?.$disconnect();
  });

  it('osv_advisories has the (withdrawn, id) index', async () => {
    const rows = await db.$queryRaw<Array<{ indexdef: string }>>`
      SELECT indexdef FROM pg_indexes
      WHERE schemaname = current_schema() AND tablename = 'osv_advisories' AND indexdef LIKE '%(withdrawn, id)%'`;
    expect(rows).toHaveLength(1);
  });

  it('the set read of the withdrawn ids can use that index', async () => {
    const plan = await db.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      const rows = await tx.$queryRaw<Array<{ 'QUERY PLAN': string }>>`
        EXPLAIN SELECT w.id FROM osv_advisories w WHERE w.withdrawn IS NOT NULL`;
      return rows.map(r => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toContain('osv_advisories_withdrawn_id_idx');
  });

  it('the inbox statement agrees with the join form of "withdrawn" on 40 findings of the team', async () => {
    const w = await world();
    for (let i = 0; i < 40; i++) {
      const malicious = i % 2 === 0;
      const advisoryId = await advisory(i % 3 === 0, malicious);
      await db.projectFinding.create({
        data: {
          projectId: w.projectId,
          advisoryId,
          ecosystem: 'npm',
          name: `pkg-${i}`,
          version: '1.0.0',
          isMalicious: malicious,
        } as never,
      });
    }
    const viaJoin = await db.$queryRaw<
      Array<{ id: string; withdrawn: boolean; isMalicious: boolean }>
    >`
      SELECT f.id, (a.withdrawn IS NOT NULL) AS withdrawn, f."isMalicious"
      FROM project_findings f JOIN osv_advisories a ON a.id = f."advisoryId"
      WHERE f."projectId" = ${w.projectId}`;
    const r = await db.$transaction(tx =>
      mod.listTeamFindings(tx, w.userId, w.teamId, { limit: 200 } as never)
    );
    if (r === null || r === 'project-not-found') throw new Error(String(r));
    expect(viaJoin).toHaveLength(40);
    expect(viaJoin.some(x => x.withdrawn)).toBe(true);
    expect(viaJoin.some(x => !x.withdrawn)).toBe(true);
    // every finding is its own version, so every item is the finding itself
    expect(r.findings).toHaveLength(40);
    expect(new Map(r.findings.map(f => [f.id, f.advisory.withdrawn]))).toEqual(
      new Map(viaJoin.map(x => [x.id, x.withdrawn]))
    );
    expect(r.counts).toEqual({
      malicious: viaJoin.filter(x => !x.withdrawn && x.isMalicious).length,
      vulnerable: viaJoin.filter(x => !x.withdrawn && !x.isMalicious).length,
    });
  });

  it('withdrawn advisories are rank 2 and 3: not counted, still listed after the live ones', async () => {
    const w = await world();
    const ids = await fourRanks(w.projectId);
    const r = await db.$transaction(tx =>
      mod.listTeamFindings(tx, w.userId, w.teamId, {} as never)
    );
    if (r === null || r === 'project-not-found') throw new Error(String(r));
    expect(r.counts).toEqual({ malicious: 1, vulnerable: 1 });
    expect(r.byProject).toEqual([
      { projectId: w.projectId, malicious: 1, vulnerable: 1 },
    ]);
    expect(r.findings.map(f => f.id)).toEqual([
      ids['rank0'],
      ids['rank1'],
      ids['rank2'],
      ids['rank3'],
    ]);
    expect(r.findings.map(f => f.advisory.withdrawn)).toEqual([
      false,
      false,
      true,
      true,
    ]);
  });

  it('the set is hashed in every branch even when its size estimate is far above work_mem (no linear probe per row)', async () => {
    const w = await world();
    await fourRanks(w.projectId);
    const rollback = new Error('rollback');
    let plan = '';
    await db
      .$transaction(async tx => {
        await tx.$executeRawUnsafe(`SET LOCAL work_mem = '64kB'`);
        await tx.$executeRawUnsafe(`
          INSERT INTO osv_advisories (id, modified, withdrawn, aliases, raw)
          SELECT 'WI-HASH-${stamp}-' || g, now(), now(), '{}', '{}' FROM generate_series(1, 5000) g`);
        await tx.$executeRawUnsafe('ANALYZE osv_advisories');
        let captured: { text: string; values: unknown[] } | null = null;
        const spy = new Proxy(tx as never as Record<string, unknown>, {
          get(target, prop) {
            if (prop === '$queryRaw') {
              return (
                sql: { text?: string; values?: unknown[] },
                ...rest: unknown[]
              ) => {
                if (sql?.text?.includes('WITH eligible'))
                  captured = { text: sql.text, values: sql.values ?? [] };
                return (target['$queryRaw'] as (...a: unknown[]) => unknown)(
                  sql,
                  ...rest
                );
              };
            }
            const v = target[prop as string];
            return typeof v === 'function'
              ? (v as (...a: unknown[]) => unknown).bind(target)
              : v;
          },
        });
        await mod.listTeamFindings(
          spy as never,
          w.userId,
          w.teamId,
          {} as never
        );
        const c = captured as { text: string; values: unknown[] } | null;
        if (!c) throw new Error('the statement was not captured');
        const rows = await tx.$queryRawUnsafe<Array<{ 'QUERY PLAN': string }>>(
          'EXPLAIN (VERBOSE) ' + c.text,
          ...c.values
        );
        plan = rows.map(r => r['QUERY PLAN']).join('\n');
        throw rollback;
      })
      .catch(e => {
        if (e !== rollback) throw e;
      });
    // two branches (open rows, malicious resolved rows), each with its own hashed set
    expect(
      new Set(plan.match(/hashed SubPlan \d+/g)).size
    ).toBeGreaterThanOrEqual(2);
  });

  it('the same data gives the same list twice', async () => {
    const w = await world();
    await fourRanks(w.projectId);
    const read = () =>
      db.$transaction(tx =>
        mod.listTeamFindings(tx, w.userId, w.teamId, {} as never)
      );
    expect(await read()).toEqual(await read());
  });
});

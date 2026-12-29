// @vitest-environment node
/**
 * The inbox counts, lists and acknowledges a vulnerable VERSION of a project once, however many advisories (rows of
 * project_findings) it has: counts, the list and its size, paging, which row heads a version, the acknowledgement's
 * team / project / lock rules, the reads that race with a delete, and the jit setting of the shared connection. Against
 * a real PostgreSQL, like team-findings.db.test.ts. The two tests that call the acknowledge route are in
 * team-findings-acknowledge-lock-timeout.db.test.ts and team-findings-acknowledge-lock-wait.db.test.ts (they need their
 * own lock_timeout / transaction timeout when the shared client is created).
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/team-findings-per-version.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe.skipIf(!url)('the inbox folds the advisories of a version', () => {
  let db: PrismaClient;
  let mod: typeof import('@/app/lib/supply-chain/team-findings');
  let findings: typeof import('@/app/lib/supply-chain/findings');
  const stamp = `${Date.now()}`;
  let seq = 0;

  const audit = { userId: null, ipAddress: '198.51.100.7', userAgent: 'test' };

  /** A team with an OWNER and a live project (more projects via `project`). */
  const world = async () => {
    const n = ++seq;
    const team = await db.team.create({
      data: { name: `pv-${n}-${stamp}`, slug: `pv-${n}-${stamp}` },
    });
    const user = await db.user.create({
      data: {
        email: `pv-${n}-${stamp}@example.test`,
        passwordHash: 'x',
        name: 'owner',
      },
    });
    await db.teamMember.create({
      data: { userId: user.id, teamId: team.id, role: 'OWNER' },
    });
    const project = async (deleted = false) =>
      (
        await db.supplyChainProject.create({
          data: {
            teamId: team.id,
            name: `P${++seq}`,
            slug: `pv-p-${seq}-${stamp}`,
            deletedAt: deleted ? new Date() : null,
          },
        })
      ).id;
    return { teamId: team.id, userId: user.id, project, p1: await project() };
  };
  type World = Awaited<ReturnType<typeof world>>;

  const baseWorld = world;

  const advisory = async (
    over: {
      isMalicious?: boolean;
      withdrawn?: boolean;
      summary?: string | null;
    } = {}
  ) => {
    const id = `GHSA-pv-${stamp}-${++seq}`;
    await db.osvAdvisory.create({
      data: {
        id,
        modified: new Date('2026-11-01T00:00:00Z'),
        isMalicious: over.isMalicious ?? false,
        withdrawn: over.withdrawn ? new Date('2026-11-05T00:00:00Z') : null,
        aliases: [],
        summary: over.summary === undefined ? `summary of ${id}` : over.summary,
        raw: {},
      },
    });
    return id;
  };

  const row = async (
    projectId: string,
    advisoryId: string,
    over: Record<string, unknown> = {}
  ) =>
    (
      await db.projectFinding.create({
        data: {
          projectId,
          advisoryId,
          ecosystem: 'npm',
          name: 'tar',
          version: '7.5.22',
          ...over,
        } as never,
      })
    ).id;

  /** `n` advisories on one version of a project; returns the row ids. */
  const manyRows = async (
    projectId: string,
    n: number,
    over: Record<string, unknown> = {}
  ) => {
    const out: string[] = [];
    for (let i = 0; i < n; i++)
      out.push(await row(projectId, await advisory(), over));
    return out;
  };

  const malGone = async (projectId: string, over = {}) =>
    row(projectId, await advisory({ isMalicious: true }), {
      isMalicious: true,
      resolvedAt: new Date(),
      ...over,
    });

  const list = (w: World, query: Record<string, unknown> = {}) =>
    db.$transaction(tx =>
      mod.listTeamFindings(tx, w.userId, w.teamId, query as never)
    );
  const page = async (w: World, query: Record<string, unknown> = {}) => {
    const r = await list(w, query);
    if (r === null || r === 'project-not-found') throw new Error(String(r));
    return r;
  };
  const ack = (w: World, findingId: string, userId = w.userId) =>
    db.$transaction(tx =>
      mod.acknowledgeFinding(
        tx,
        userId,
        w.teamId,
        findingId,
        { ...audit, userId },
        new Date()
      )
    );
  const acked = async (ids: string[]) =>
    (
      await db.projectFinding.findMany({
        where: { id: { in: ids } },
        select: { acknowledgedAt: true },
      })
    ).filter(r => r.acknowledgedAt !== null).length;
  const audits = (w: World) =>
    db.auditLog.count({
      where: { action: 'supply_chain.finding.acknowledge', userId: w.userId },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    mod = await import('@/app/lib/supply-chain/team-findings');
    findings = await import('@/app/lib/supply-chain/findings');
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  describe('counts and list', () => {
    it('a version with 20 advisories is 1 vulnerable, 1 item, advisoryCount 20 and 20 advisories', async () => {
      const w = await world();
      await manyRows(w.p1, 20);
      const r = await page(w);
      expect(r.counts).toEqual({ malicious: 0, vulnerable: 1 });
      expect(r.byProject).toEqual([
        { projectId: w.p1, malicious: 0, vulnerable: 1 },
      ]);
      expect(r.findings).toHaveLength(1);
      const f = r.findings[0]!;
      expect(f.advisoryCount).toBe(20);
      expect(f.advisories).toHaveLength(20);
      expect(f.advisories[0]!.id).toBe(f.advisory.id);
      expect(new Set(f.advisories.map(a => a.id)).size).toBe(20);
    });

    it('lists at most 50 advisories but counts all of them (55)', async () => {
      const w = await world();
      await manyRows(w.p1, 55);
      const [f] = (await page(w)).findings;
      expect(f!.advisoryCount).toBe(55);
      expect(f!.advisories).toHaveLength(50);
      expect(f!.advisories[0]!.id).toBe(f!.advisory.id);
    });

    it('the same version in 2 projects is 2 items and 2 counts', async () => {
      const w = await world();
      const p2 = await w.project();
      await manyRows(w.p1, 3);
      await manyRows(p2, 2);
      const r = await page(w);
      expect(r.counts).toEqual({ malicious: 0, vulnerable: 2 });
      expect(r.findings.map(f => f.project.id).sort()).toEqual(
        [w.p1, p2].sort()
      );
      expect(r.findings.map(f => f.advisoryCount).sort()).toEqual([2, 3]);
    });

    it('two versions of one package are two items', async () => {
      const w = await world();
      await row(w.p1, await advisory());
      await row(w.p1, await advisory(), { version: '7.5.23' });
      expect((await page(w)).counts.vulnerable).toBe(2);
    });

    it('a malicious and a vulnerable advisory on one version: 1 malicious, 0 vulnerable, one malicious item', async () => {
      const w = await world();
      await manyRows(w.p1, 3);
      const mal = await row(w.p1, await advisory({ isMalicious: true }), {
        isMalicious: true,
      });
      const r = await page(w);
      expect(r.counts).toEqual({ malicious: 1, vulnerable: 0 });
      expect(r.findings).toHaveLength(1);
      expect(r.findings[0]).toMatchObject({
        id: mal,
        isMalicious: true,
        advisoryCount: 4,
      });
      expect(r.findings[0]!.advisories[0]!.isMalicious).toBe(true);
      expect(r.findings[0]!.advisories.map(a => a.isMalicious)).toEqual([
        true,
        false,
        false,
        false,
      ]);
    });

    it('a version with only withdrawn advisories counts 0 but stays in the list', async () => {
      const w = await world();
      await row(w.p1, await advisory({ withdrawn: true }));
      await row(w.p1, await advisory({ withdrawn: true }));
      const r = await page(w);
      expect(r.counts).toEqual({ malicious: 0, vulnerable: 0 });
      expect(r.byProject).toEqual([]);
      expect(r.findings).toHaveLength(1);
      expect(r.findings[0]).toMatchObject({
        advisoryCount: 2,
        advisory: { withdrawn: true },
      });
    });

    it('a withdrawn advisory next to a live one is not folded into its advisories', async () => {
      const w = await world();
      await manyRows(w.p1, 2);
      await row(w.p1, await advisory({ withdrawn: true }));
      const [f] = (await page(w)).findings;
      expect(f!.advisoryCount).toBe(2);
      expect(f!.advisories.every(a => !a.withdrawn)).toBe(true);
    });

    it('a finding of another team is in neither the list nor the counts', async () => {
      const w = await world();
      const other = await world();
      await manyRows(other.p1, 4);
      await row(w.p1, await advisory());
      const r = await page(w);
      expect(r.counts).toEqual({ malicious: 0, vulnerable: 1 });
      expect(r.findings).toHaveLength(1);
      expect(r.findings[0]!.project.id).toBe(w.p1);
      expect((await page(other)).findings[0]!.advisoryCount).toBe(4);
    });
  });

  describe('byProject', () => {
    it('sums per project, sorted by project id, and leaves out what needs no action', async () => {
      const w = await world();
      const p2 = await w.project();
      const deleted = await w.project(true);
      const empty = await w.project();
      void empty;
      // p1: 2 vulnerable versions + 1 malicious version
      await row(w.p1, await advisory(), { version: '1.0.0' });
      await manyRows(w.p1, 2, { version: '1.0.1' });
      await row(w.p1, await advisory({ isMalicious: true }), {
        isMalicious: true,
        name: 'evil',
      });
      // p2: a malicious one resolved and not acknowledged is counted; resolved vulnerable and acknowledged are not
      await row(p2, await advisory({ isMalicious: true }), {
        isMalicious: true,
        resolvedAt: new Date(),
      });
      await row(p2, await advisory(), {
        name: 'gone',
        resolvedAt: new Date(),
      });
      await row(p2, await advisory({ isMalicious: true }), {
        isMalicious: true,
        name: 'done',
        resolvedAt: new Date(),
        acknowledgedAt: new Date(),
      });
      // a deleted project is not counted
      await row(deleted, await advisory());
      const r = await page(w);
      const expected = [
        { projectId: w.p1, malicious: 1, vulnerable: 2 },
        { projectId: p2, malicious: 1, vulnerable: 0 },
      ].sort((a, b) => (a.projectId < b.projectId ? -1 : 1));
      expect(r.byProject).toEqual(expected);
      expect(r.counts).toEqual({ malicious: 2, vulnerable: 2 });
      expect(
        await db.$transaction(tx =>
          mod.countTeamFindingsByProject(tx, w.teamId, p2)
        )
      ).toEqual([{ projectId: p2, malicious: 1, vulnerable: 0 }]);
      expect(
        await db.$transaction(tx => mod.countTeamFindings(tx, w.teamId, w.p1))
      ).toEqual({ malicious: 1, vulnerable: 2 });
    });

    it('is empty for a team with no finding', async () => {
      const w = await world();
      expect(
        await db.$transaction(tx =>
          mod.countTeamFindingsByProject(tx, w.teamId)
        )
      ).toEqual([]);
      expect((await page(w)).findings).toEqual([]);
    });

    it('a deleted project is not listed and projectId narrows the page', async () => {
      const w = await world();
      const deleted = await w.project(true);
      const p2 = await w.project();
      await row(deleted, await advisory());
      await row(w.p1, await advisory());
      await row(p2, await advisory());
      expect((await page(w)).findings).toHaveLength(2);
      const only = await page(w, { projectId: p2 });
      expect(only.findings.map(f => f.project.id)).toEqual([p2]);
      expect(only.counts).toEqual({ malicious: 0, vulnerable: 1 });
      expect(await list(w, { projectId: deleted })).toBe('project-not-found');
    });
  });

  describe('paging', () => {
    it('limit 1, 2 and 3 walk every version once, in the order of a single page', async () => {
      const w = await world();
      const p2 = await w.project();
      // versions of several sizes and ranks, with equal and distinct openedAt
      const t = (d: number) => new Date(Date.UTC(2026, 10, d));
      await manyRows(w.p1, 4, { version: '1.0.0', openedAt: t(1) });
      await manyRows(w.p1, 1, { version: '1.0.1', openedAt: t(2) });
      await manyRows(w.p1, 3, { version: '1.0.2', openedAt: t(2) });
      await manyRows(p2, 2, { version: '1.0.0', openedAt: t(2) });
      await row(w.p1, await advisory({ isMalicious: true }), {
        isMalicious: true,
        name: 'evil',
        openedAt: t(1),
      });
      await row(w.p1, await advisory({ withdrawn: true }), {
        name: 'old',
        openedAt: t(9),
      });
      await row(p2, await advisory({ isMalicious: true, withdrawn: true }), {
        isMalicious: true,
        name: 'oldmal',
        openedAt: t(9),
        resolvedAt: new Date(),
      });
      const all = await page(w);
      expect(all.findings).toHaveLength(7);
      expect(all.nextCursor).toBeNull();
      const allIds = all.findings.map(f => f.id);
      for (const limit of [1, 2, 3]) {
        const seen: string[] = [];
        let cursor: ReturnType<typeof mod.decodeFindingsCursor> | undefined;
        for (let i = 0; i < 20; i++) {
          const r = await page(w, { limit, cursor });
          expect(r.findings.length).toBeLessThanOrEqual(limit);
          seen.push(...r.findings.map(f => f.id));
          if (!r.nextCursor) break;
          expect(r.truncated).toBe(true);
          cursor = mod.decodeFindingsCursor(r.nextCursor!) ?? undefined;
        }
        expect(seen).toEqual(allIds);
        expect(new Set(seen).size).toBe(seen.length);
      }
    });
  });

  describe('acknowledge: one version at once', () => {
    it('acknowledges every resolved malicious row of the version at once, with one audit row', async () => {
      const w = await world();
      const ids: string[] = [];
      for (let i = 0; i < 3; i++)
        ids.push(
          await row(w.p1, await advisory({ isMalicious: true }), {
            isMalicious: true,
            resolvedAt: new Date(),
          })
        );
      const vuln = await row(w.p1, await advisory(), {
        resolvedAt: new Date(),
      });
      const otherVersion = await row(
        w.p1,
        await advisory({ isMalicious: true }),
        {
          isMalicious: true,
          version: '9.9.9',
          resolvedAt: new Date(),
        }
      );
      const [item] = (await page(w)).findings.filter(
        f => f.version === '7.5.22'
      );
      expect(item!.advisoryCount).toBe(3);
      expect(await ack(w, item!.id)).toBe('ok');
      expect(await acked(ids)).toBe(3);
      expect(await acked([vuln, otherVersion])).toBe(0);
      const logs = await db.auditLog.findMany({
        where: {
          action: 'supply_chain.finding.acknowledge',
          userId: w.userId,
        },
      });
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        resourceId: item!.id,
        details: {
          teamId: w.teamId,
          findingId: item!.id,
          projectId: w.p1,
          ecosystem: 'npm',
          name: 'tar',
          version: '7.5.22',
          count: 3,
        },
      });
      expect(
        (logs[0]!.details as { findingIds: string[] }).findingIds.sort()
      ).toEqual([...ids].sort());
      // again: ok, and no second audit row
      expect(await ack(w, item!.id)).toBe('ok');
      expect(
        await db.auditLog.count({
          where: {
            action: 'supply_chain.finding.acknowledge',
            userId: w.userId,
          },
        })
      ).toBe(1);
    });

    it('a malicious row still installed holds the whole version back: 409 and nothing changes', async () => {
      const w = await world();
      const gone = await row(w.p1, await advisory({ isMalicious: true }), {
        isMalicious: true,
        resolvedAt: new Date(),
      });
      const open = await row(w.p1, await advisory({ isMalicious: true }), {
        isMalicious: true,
      });
      expect(await ack(w, gone)).toBe('still-installed');
      expect(await ack(w, open)).toBe('still-installed');
      expect(await acked([gone, open])).toBe(0);
      expect(
        await db.auditLog.count({
          where: {
            action: 'supply_chain.finding.acknowledge',
            userId: w.userId,
          },
        })
      ).toBe(0);
    });

    it('a vulnerable row or a withdrawn row of the version does not hold it back', async () => {
      const w = await world();
      const gone = await row(w.p1, await advisory({ isMalicious: true }), {
        isMalicious: true,
        resolvedAt: new Date(),
      });
      await row(w.p1, await advisory()); // open, vulnerable
      await row(w.p1, await advisory({ isMalicious: true, withdrawn: true }), {
        isMalicious: true,
      }); // open, malicious, withdrawn
      expect(await ack(w, gone)).toBe('ok');
      expect(await acked([gone])).toBe(1);
    });

    it('the id of another team is not-found and nothing changes; so is a vulnerable row', async () => {
      const w = await world();
      const other = await world();
      const theirs = await row(
        other.p1,
        await advisory({ isMalicious: true }),
        {
          isMalicious: true,
          resolvedAt: new Date(),
        }
      );
      expect(await ack(w, theirs)).toBe('not-found');
      expect(await acked([theirs])).toBe(0);
      const vuln = await row(w.p1, await advisory(), {
        resolvedAt: new Date(),
      });
      expect(await ack(w, vuln)).toBe('not-found');
      expect(await ack(w, randomUUID())).toBe('not-found');
      // a user who is not a member
      const stranger = await db.user.create({
        data: {
          email: `pv-s-${++seq}-${stamp}@example.test`,
          passwordHash: 'x',
          name: 's',
        },
      });
      expect(await ack(other, theirs, stranger.id)).toBe('not-found');
      expect(await acked([theirs])).toBe(0);
    });
  });

  it('the connection of the shared client has jit off', async () => {
    const [own] = await db.$queryRaw<Array<{ jit: string }>>`SHOW jit`;
    expect(own!.jit).toBe('off');
    const { prisma } = await import('@/app/lib/prisma');
    const [shared] = await prisma.$queryRaw<Array<{ jit: string }>>`SHOW jit`;
    expect(shared!.jit).toBe('off');
    await prisma.$disconnect();
  });

  describe('acknowledge: team, project and lock rules', () => {
    it('an open, withdrawn, malicious row is still-installed and nothing changes', async () => {
      const w = await world();
      const open = await row(
        w.p1,
        await advisory({ isMalicious: true, withdrawn: true }),
        { isMalicious: true }
      );
      expect(await ack(w, open)).toBe('still-installed');
      expect(await acked([open])).toBe(0);
      expect(await audits(w)).toBe(0);
    });

    it('acknowledges only the project of the finding: the same version in another project of the team and in another team stays', async () => {
      const w = await world();
      const p2 = await w.project();
      const other = await world();
      const mine = [await malGone(w.p1), await malGone(w.p1)];
      const sameTeam = await malGone(p2);
      const otherTeam = await malGone(other.p1);
      expect(await ack(w, mine[0]!)).toBe('ok');
      expect(await acked(mine)).toBe(2);
      expect(await acked([sameTeam, otherTeam])).toBe(0);
      expect(await audits(w)).toBe(1);
    });

    it('a finding of a deleted project is not-found: rows and audit log unchanged', async () => {
      const w = await world();
      const deleted = await w.project(true);
      const id = await malGone(deleted);
      expect(await ack(w, id)).toBe('not-found');
      expect(await acked([id])).toBe(0);
      expect(await audits(w)).toBe(0);
    });

    it('is not-found when the finding is deleted after the update matched nothing', async () => {
      const w = await world();
      const open = await row(
        w.p1,
        await advisory({ isMalicious: true, withdrawn: true }),
        { isMalicious: true }
      );
      let reads = 0;
      const result = await db.$transaction(async tx => {
        const racing = new Proxy(tx, {
          get(target, key) {
            if (key !== 'projectFinding') return Reflect.get(target, key);
            return new Proxy(target.projectFinding, {
              get(model, op) {
                if (op !== 'findFirst') return Reflect.get(model, op);
                return async (args: never) => {
                  if (++reads === 2)
                    await target.projectFinding.delete({ where: { id: open } });
                  return model.findFirst(args);
                };
              },
            });
          },
        });
        return mod.acknowledgeFinding(
          racing,
          w.userId,
          w.teamId,
          open,
          { ...audit, userId: w.userId },
          new Date()
        );
      });
      expect(result).toBe('not-found');
    });

    it('waits for the lock of the project, like every other writer of its findings', async () => {
      const w = await world();
      const id = await malGone(w.p1);
      let settled = false;
      let pending!: Promise<string>;
      await db.$transaction(async tx => {
        await findings.lockProject(tx, w.p1);
        pending = ack(w, id).then(r => {
          settled = true;
          return r;
        });
        await new Promise(r => setTimeout(r, 400));
        expect(settled).toBe(false);
        expect(await acked([id])).toBe(0);
      });
      expect(await pending).toBe('ok');
      expect(await acked([id])).toBe(1);
    });
  });

  describe('the list', () => {
    it('cuts the summaries and keeps the answer small: 2 versions x 50 advisories x 4096 characters', async () => {
      const w = await world();
      const long = 'a'.repeat(4096);
      for (const version of ['1.0.0', '1.0.1'])
        for (let i = 0; i < 50; i++)
          await row(w.p1, await advisory({ summary: long }), { version });
      const r = await page(w);
      expect(r.findings).toHaveLength(2);
      for (const f of r.findings) {
        expect(f.advisoryCount).toBe(50);
        expect(f.advisories).toHaveLength(50);
        for (const a of f.advisories)
          expect(a.summary!.length).toBeLessThanOrEqual(
            mod.ADVISORY_SUMMARY_MAX
          );
        expect(f.advisory.summary!.length).toBeLessThanOrEqual(
          mod.ADVISORY_SUMMARY_MAX
        );
      }
      // per item: 51 summaries of 300 + ids (<= 64) + keys, about 25 kB; two items and the envelope stay under 60 kB
      expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThan(60_000);
    });

    it('keeps a null summary null', async () => {
      const w = await world();
      await row(w.p1, await advisory({ summary: null }));
      const [f] = (await page(w)).findings;
      expect(f!.advisory.summary).toBeNull();
      expect(f!.advisories[0]!.summary).toBeNull();
    });

    it('a version with an open and a resolved malicious row is headed by the open one', async () => {
      const w = await world();
      const resolved = await malGone(w.p1, {
        openedAt: new Date('2026-11-20T00:00:00Z'), // newer than the open one: the open row still heads
      });
      const open = await row(w.p1, await advisory({ isMalicious: true }), {
        isMalicious: true,
        openedAt: new Date('2026-11-01T00:00:00Z'),
      });
      const r = await page(w);
      expect(r.findings).toHaveLength(1);
      expect(r.findings[0]).toMatchObject({
        id: open,
        resolvedAt: null,
        advisoryCount: 2,
      });
      expect(r.findings[0]!.advisories[0]!.id).toBe(r.findings[0]!.advisory.id);
      void resolved;
    });

    it('skips a version whose head row is deleted between the two reads', async () => {
      const w = await world();
      const keep = await row(w.p1, await advisory(), { name: 'keep' });
      const gone = await row(w.p1, await advisory(), { name: 'gone' });
      const r = await db.$transaction(async tx => {
        const racing = new Proxy(tx, {
          get(target, key) {
            if (key !== 'projectFinding') return Reflect.get(target, key);
            return new Proxy(target.projectFinding, {
              get(model, op) {
                if (op !== 'findMany') return Reflect.get(model, op);
                return async (args: never) => {
                  await target.projectFinding.delete({ where: { id: gone } });
                  return model.findMany(args);
                };
              },
            });
          },
        });
        return mod.listTeamFindings(racing, w.userId, w.teamId, {});
      });
      if (r === null || r === 'project-not-found') throw new Error(String(r));
      expect(r.findings.map(f => f.id)).toEqual([keep]);
    });

    it('a user who is not a member gets null', async () => {
      const w = await world();
      const stranger = await db.user.create({
        data: {
          email: `pr-s-${++seq}-${stamp}@example.test`,
          passwordHash: 'x',
          name: 's',
        },
      });
      expect(
        await db.$transaction(tx =>
          mod.listTeamFindings(tx, stranger.id, w.teamId, {})
        )
      ).toBeNull();
      expect(
        await db.$transaction(tx =>
          mod.acknowledgeFinding(
            tx,
            stranger.id,
            w.teamId,
            randomUUID(),
            audit,
            new Date()
          )
        )
      ).toBe('not-found');
    });
  });

  describe('the head advisory of an item', () => {
    // These two tests name their advisories and read the project as `projectId`; thin forms of the helpers above
    const world = async (_tag: string) => {
      const w = await baseWorld();
      return { ...w, projectId: w.p1 };
    };
    const advisory = async (
      id: string,
      summary: string,
      opts: { isMalicious?: boolean; withdrawn?: Date } = {}
    ) => {
      await db.osvAdvisory.create({
        data: {
          id,
          modified: new Date('2026-11-01T00:00:00Z'),
          isMalicious: opts.isMalicious ?? false,
          aliases: [],
          summary,
          raw: {},
          ...(opts.withdrawn ? { withdrawn: opts.withdrawn } : {}),
        },
      });
      return id;
    };

    it('cuts a summary once, by character: the head summary is the first of the list and has no lone surrogate', async () => {
      const w = await world('a');
      const id = await advisory(
        `GHSA-r2-${stamp}-emoji`,
        `a${'😀'.repeat(400)}`
      );
      await db.projectFinding.create({
        data: {
          projectId: w.projectId,
          advisoryId: id,
          ecosystem: 'npm',
          name: 'emoji',
          version: '1.0.0',
        },
      });
      const r = await db.$transaction(tx =>
        mod.listTeamFindings(tx, w.userId, w.teamId, {})
      );
      if (r === null || r === 'project-not-found') throw new Error(String(r));
      const [f] = r.findings;
      expect(f!.advisory.summary).toBe(f!.advisories[0]!.summary);
      expect(Array.from(f!.advisory.summary!)).toHaveLength(
        mod.ADVISORY_SUMMARY_MAX
      );
      expect(LONE_SURROGATE.test(f!.advisory.summary!)).toBe(false);
    });

    it('takes the head advisory (id, summary, withdrawn) from the first entry of the list', async () => {
      const w = await world('a');
      // three advisories of one version; the newest open one is the head
      for (const [i, opened] of [
        '2026-11-01T00:00:00Z',
        '2026-11-03T00:00:00Z',
        '2026-11-02T00:00:00Z',
      ].entries()) {
        await db.projectFinding.create({
          data: {
            projectId: w.projectId,
            advisoryId: await advisory(`GHSA-r3-${stamp}-${i}`, `summary ${i}`),
            ecosystem: 'npm',
            name: 'head',
            version: '1.0.0',
            openedAt: new Date(opened),
          },
        });
      }
      // a version whose only advisory was withdrawn: its head is withdrawn too
      await db.projectFinding.create({
        data: {
          projectId: w.projectId,
          advisoryId: await advisory(`GHSA-r3-${stamp}-w`, 'withdrawn one', {
            withdrawn: new Date('2026-11-05T00:00:00Z'),
          }),
          ecosystem: 'npm',
          name: 'gone',
          version: '2.0.0',
        },
      });
      const r = await db.$transaction(tx =>
        mod.listTeamFindings(tx, w.userId, w.teamId, {})
      );
      if (r === null || r === 'project-not-found') throw new Error(String(r));
      expect(r.findings).toHaveLength(2);
      for (const f of r.findings) {
        expect(f.advisory).toEqual({
          id: f.advisories[0]!.id,
          summary: f.advisories[0]!.summary,
          withdrawn: f.advisories[0]!.withdrawn,
        });
      }
      const head = r.findings.find(f => f.name === 'head')!;
      expect(head.advisory).toEqual({
        id: `GHSA-r3-${stamp}-1`,
        summary: 'summary 1',
        withdrawn: false,
      });
      expect(r.findings.find(f => f.name === 'gone')!.advisory.withdrawn).toBe(
        true
      );
    });
  });
});

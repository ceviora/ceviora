// @vitest-environment node
/**
 * ADR-0023 section 5 (PR-3 of task 01a26586): the inbox orders the vulnerable versions of a rank by the severity copied
 * on the finding (4 to 1, anything else unknown and last), pages through that order without skipping, lists each
 * advisory with its severity now (from the advisory) and its source, and its CVSS entries only when they check out;
 * the per-project counts carry the highest known severity. Against a real PostgreSQL.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://<user>:<pw>@127.0.0.1:<port>/<db> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/team-findings-severity.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

const V31 = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H';

describe.skipIf(!url)('the inbox by severity', () => {
  let db: PrismaClient;
  let mod: typeof import('@/app/lib/supply-chain/team-findings');
  const stamp = `${Date.now()}`;
  let seq = 0;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 3 });
    mod = await import('@/app/lib/supply-chain/team-findings');
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  const world = async () => {
    const n = ++seq;
    const team = await db.team.create({
      data: { name: `sv-${n}-${stamp}`, slug: `sv-${n}-${stamp}` },
    });
    const user = await db.user.create({
      data: {
        email: `sv-${n}-${stamp}@example.test`,
        passwordHash: 'x',
        name: 'owner',
      },
    });
    await db.teamMember.create({
      data: { userId: user.id, teamId: team.id, role: 'OWNER' },
    });
    const project = async () =>
      (
        await db.supplyChainProject.create({
          data: {
            teamId: team.id,
            name: `P${++seq}`,
            slug: `sv-p-${seq}-${stamp}`,
          },
        })
      ).id;
    return { teamId: team.id, userId: user.id, project, p1: await project() };
  };
  type World = Awaited<ReturnType<typeof world>>;

  const advisory = async (
    over: {
      severity?: number | null;
      severitySource?: string | null;
      cvss?: unknown;
      isMalicious?: boolean;
    } = {}
  ) => {
    const id = `GHSA-sv-${stamp}-${++seq}`;
    await db.osvAdvisory.create({
      data: {
        id,
        modified: new Date('2026-11-01T00:00:00Z'),
        isMalicious: over.isMalicious ?? false,
        aliases: [],
        summary: `summary of ${id}`,
        raw: {},
        severity: over.severity ?? null,
        severitySource: over.severitySource ?? null,
        ...(over.cvss === undefined ? {} : { cvss: over.cvss as never }),
      },
    });
    return id;
  };

  /** One version (name) with one advisory; `copy` is the rank copied on the finding. */
  const version = async (
    projectId: string,
    name: string,
    copy: number | null,
    openedAt: string,
    adv: Parameters<typeof advisory>[0] = {}
  ) => {
    const advisoryId = await advisory(adv);
    return (
      await db.projectFinding.create({
        data: {
          projectId,
          advisoryId,
          ecosystem: 'npm',
          name,
          version: '1.0.0',
          isMalicious: adv.isMalicious ?? false,
          severity: copy,
          openedAt: new Date(openedAt),
        } as never,
      })
    ).id;
  };

  /** One more advisory row on an existing version (`name`), for versions with several advisories. */
  const another = async (
    projectId: string,
    name: string,
    copy: number | null,
    openedAt: string,
    adv: Parameters<typeof advisory>[0] = {},
    resolvedAt: string | null = null
  ) => {
    const advisoryId = await advisory(adv);
    return (
      await db.projectFinding.create({
        data: {
          projectId,
          advisoryId,
          ecosystem: 'npm',
          name,
          version: '1.0.0',
          isMalicious: adv.isMalicious ?? false,
          severity: copy,
          openedAt: new Date(openedAt),
          resolvedAt: resolvedAt ? new Date(resolvedAt) : null,
        } as never,
      })
    ).id;
  };

  const withdraw = async (findingId: string) => {
    const f = await db.projectFinding.findUniqueOrThrow({
      where: { id: findingId },
      select: { advisoryId: true },
    });
    await db.osvAdvisory.update({
      where: { id: f.advisoryId },
      data: { withdrawn: new Date('2026-11-30T00:00:00Z') },
    });
  };

  const page = async (w: World, query: Record<string, unknown> = {}) => {
    const r = await db.$transaction(tx =>
      mod.listTeamFindings(tx, w.userId, w.teamId, query as never)
    );
    if (r === null || r === 'project-not-found') throw new Error(String(r));
    return r;
  };

  it('orders a rank by the copied severity, values outside 1 to 4 as unknown, malicious first', async () => {
    const w = await world();
    await version(w.p1, 'low', 1, '2026-11-20T00:00:00Z');
    await version(w.p1, 'none', null, '2026-11-25T00:00:00Z');
    await version(w.p1, 'crit', 4, '2026-11-01T00:00:00Z');
    await version(w.p1, 'seven', 7, '2026-11-26T00:00:00Z');
    await version(w.p1, 'neg', -1, '2026-11-24T00:00:00Z');
    await version(w.p1, 'high', 3, '2026-11-02T00:00:00Z');
    await version(w.p1, 'mal', null, '2026-10-01T00:00:00Z', {
      isMalicious: true,
    });
    const r = await page(w);
    expect(r.findings.map(f => f.name)).toEqual([
      'mal',
      'crit',
      'high',
      'low',
      'seven',
      'none',
      'neg',
    ]);
  });

  it('pages through that order without skipping or repeating', async () => {
    const w = await world();
    const names: string[] = [];
    for (let i = 0; i < 9; i++) {
      const name = `v${i}`;
      names.push(name);
      await version(
        w.p1,
        name,
        [4, 3, null, 1, 2, 4, null, 3, 1][i]!,
        `2026-11-${String(10 + i).padStart(2, '0')}T00:00:00Z`
      );
    }
    const all = (await page(w)).findings.map(f => f.name);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const r = await page(w, {
        limit: 2,
        ...(cursor ? { cursor: mod.decodeFindingsCursor(cursor) } : {}),
      });
      seen.push(...r.findings.map(f => f.name));
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
    }
    expect(seen).toEqual(all);
    expect(new Set(seen).size).toBe(9);
  });

  it('takes a cursor made before the severity key: it may repeat, never skip', async () => {
    const w = await world();
    await version(w.p1, 'a', 4, '2026-11-01T00:00:00Z');
    await version(w.p1, 'b', 2, '2026-11-03T00:00:00Z');
    await version(w.p1, 'c', null, '2026-11-02T00:00:00Z');
    const first = await page(w, { limit: 1 });
    expect(first.findings.map(f => f.name)).toEqual(['a']);
    const head = first.findings[0]!;
    const old = mod.decodeFindingsCursor(
      Buffer.from(
        JSON.stringify({ r: 1, o: head.openedAt.toISOString(), i: head.id })
      ).toString('base64url')
    );
    expect(old).not.toBeNull();
    const rest = await page(w, { cursor: old });
    expect(rest.findings.map(f => f.name)).toEqual(['b', 'c']);
  });

  it('lists the advisory severity now, not the copy, with its source; null outside 1 to 4', async () => {
    const w = await world();
    await version(w.p1, 'now', 1, '2026-11-01T00:00:00Z', {
      severity: 4,
      severitySource: 'ghsa',
    });
    await version(w.p1, 'odd', 2, '2026-11-02T00:00:00Z', {
      severity: 9,
      severitySource: 'ghsa',
    });
    await version(w.p1, 'src', 2, '2026-11-03T00:00:00Z', {
      severity: 2,
      severitySource: 'nvd',
    });
    const r = await page(w);
    const by = new Map(r.findings.map(f => [f.name, f.advisories[0]!]));
    expect(by.get('now')).toMatchObject({
      severity: 4,
      severitySource: 'ghsa',
    });
    expect(by.get('odd')).toMatchObject({
      severity: null,
      severitySource: null,
    });
    // A source outside ghsa / cvss makes the pair unknown (CRO-4)
    expect(by.get('src')).toMatchObject({
      severity: null,
      severitySource: null,
    });
    // The head advisory keeps its shape (the severity is on the list)
    expect(Object.keys(r.findings[0]!.advisory).sort()).toEqual([
      'id',
      'summary',
      'withdrawn',
    ]);
  });

  it('gives the CVSS entries only when they check out, and none for malicious', async () => {
    const w = await world();
    await version(w.p1, 'ok', 4, '2026-11-01T00:00:00Z', {
      severity: 4,
      severitySource: 'cvss',
      cvss: [{ version: '3.1', vector: V31, baseScore: 9.8 }],
    });
    await version(w.p1, 'lie', 4, '2026-11-02T00:00:00Z', {
      severity: 4,
      severitySource: 'cvss',
      cvss: [{ version: '3.1', vector: V31, baseScore: 1.0 }],
    });
    await version(w.p1, 'junk', null, '2026-11-03T00:00:00Z', {
      cvss: { not: 'a list' },
    });
    await version(w.p1, 'mal', null, '2026-11-04T00:00:00Z', {
      isMalicious: true,
      cvss: [{ version: '3.1', vector: V31, baseScore: 9.8 }],
    });
    const r = await page(w);
    const by = new Map(r.findings.map(f => [f.name, f.advisories[0]!]));
    expect(by.get('ok')!.cvss).toEqual([
      { version: '3.1', vector: V31, baseScore: 9.8 },
    ]);
    expect(by.get('lie')!.cvss).toEqual([]);
    expect(by.get('junk')!.cvss).toEqual([]);
    expect(by.get('mal')!.cvss).toEqual([]);
    expect(by.get('mal')!.severity).toBeNull();
  });

  it('gives each project its highest known severity, and leaves the key out when none is known', async () => {
    const w = await world();
    const p2 = await w.project();
    const p3 = await w.project();
    await version(w.p1, 'a', 2, '2026-11-01T00:00:00Z');
    await version(w.p1, 'b', 3, '2026-11-02T00:00:00Z');
    await version(w.p1, 'c', 8, '2026-11-03T00:00:00Z');
    await version(p2, 'd', null, '2026-11-01T00:00:00Z');
    await version(p3, 'm', 4, '2026-11-01T00:00:00Z', { isMalicious: true });
    const r = await page(w);
    const by = new Map(r.byProject.map(p => [p.projectId, p]));
    expect(by.get(w.p1)).toEqual({
      projectId: w.p1,
      malicious: 0,
      vulnerable: 3,
      vulnerableSeverity: 3,
    });
    expect(by.get(p2)).toEqual({ projectId: p2, malicious: 0, vulnerable: 1 });
    expect(by.get(p3)).toEqual({ projectId: p3, malicious: 1, vulnerable: 0 });
    const counted = await mod.countTeamFindingsByProject(db, w.teamId);
    expect(counted).toEqual(
      [...r.byProject].sort((x, y) =>
        x.projectId < y.projectId ? -1 : x.projectId > y.projectId ? 1 : 0
      )
    );
  });
  it('never ranks a malicious version by severity, even with a vulnerable advisory on it (CRO-2)', async () => {
    const w = await world();
    // Newer malicious-only version, and an older version with a malicious and a Critical vulnerable advisory
    await version(w.p1, 'mal-only', null, '2026-11-20T00:00:00Z', {
      isMalicious: true,
    });
    await version(w.p1, 'both', null, '2026-11-01T00:00:00Z', {
      isMalicious: true,
    });
    await another(w.p1, 'both', 4, '2026-11-02T00:00:00Z', {
      severity: 4,
      severitySource: 'ghsa',
    });
    await version(w.p1, 'crit', 4, '2026-11-03T00:00:00Z');
    const r = await page(w);
    // Malicious first by newest, whatever the vulnerable advisory of "both" is
    expect(r.findings.map(f => f.name)).toEqual(['mal-only', 'both', 'crit']);
    // Paging one by one gives the same order
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard++) {
      const p = await page(w, {
        limit: 1,
        ...(cursor ? { cursor: mod.decodeFindingsCursor(cursor) } : {}),
      });
      seen.push(...p.findings.map(f => f.name));
      if (!p.nextCursor) break;
      cursor = p.nextCursor;
    }
    expect(seen).toEqual(['mal-only', 'both', 'crit']);
  });

  it('orders and heads a version with several advisories by its highest copied severity (CRO-2)', async () => {
    const w = await world();
    // "mixed": an older Critical and a newer Low; "high": one High, newer than both
    await version(w.p1, 'mixed', 4, '2026-11-01T00:00:00Z', {
      severity: 4,
      severitySource: 'ghsa',
    });
    await another(w.p1, 'mixed', 1, '2026-11-10T00:00:00Z', {
      severity: 1,
      severitySource: 'ghsa',
    });
    await version(w.p1, 'high', 3, '2026-11-20T00:00:00Z');
    const r = await page(w);
    expect(r.findings.map(f => f.name)).toEqual(['mixed', 'high']);
    const mixed = r.findings[0]!;
    expect(mixed.advisories[0]!.severity).toBe(4);
    expect(mixed.advisories.map(a => a.severity)).toEqual([4, 1]);
    const by = new Map(r.byProject.map(p => [p.projectId, p]));
    expect(by.get(w.p1)!.vulnerableSeverity).toBe(4);
  });

  it('leaves a withdrawn advisory out of the severity of its version (CRO-2)', async () => {
    const w = await world();
    const gone = await version(w.p1, 'v', 4, '2026-11-01T00:00:00Z', {
      severity: 4,
      severitySource: 'ghsa',
    });
    await another(w.p1, 'v', 1, '2026-11-02T00:00:00Z', {
      severity: 1,
      severitySource: 'ghsa',
    });
    await version(w.p1, 'mod', 2, '2026-11-03T00:00:00Z');
    await withdraw(gone);
    const r = await page(w);
    // "v" is Low now (its Critical is withdrawn), so it comes after Moderate
    expect(r.findings.map(f => f.name)).toEqual(['mod', 'v']);
    expect(r.findings[1]!.advisories.map(a => a.severity)).toEqual([1]);
    const by = new Map(r.byProject.map(p => [p.projectId, p]));
    expect(by.get(w.p1)!.vulnerableSeverity).toBe(2);
  });

  it('gives the rank and its source together or not at all (CRO-4)', async () => {
    const w = await world();
    await version(w.p1, 'no-rank', null, '2026-11-01T00:00:00Z', {
      severity: null,
      severitySource: 'ghsa',
    });
    await version(w.p1, 'bad-src', 2, '2026-11-02T00:00:00Z', {
      severity: 2,
      severitySource: 'nvd',
    });
    await version(w.p1, 'ok', 3, '2026-11-03T00:00:00Z', {
      severity: 3,
      severitySource: 'ghsa',
    });
    const r = await page(w);
    const by = new Map(r.findings.map(f => [f.name, f.advisories[0]!]));
    expect(by.get('no-rank')).toMatchObject({
      severity: null,
      severitySource: null,
    });
    expect(by.get('bad-src')).toMatchObject({
      severity: null,
      severitySource: null,
    });
    expect(by.get('ok')).toMatchObject({ severity: 3, severitySource: 'ghsa' });
  });

  it('gives a rank computed from CVSS as unknown when no vector checks out (LCC-1)', async () => {
    const w = await world();
    await version(w.p1, 'stale', 4, '2026-11-01T00:00:00Z', {
      severity: 4,
      severitySource: 'cvss',
      cvss: [{ version: '3.1', vector: V31, baseScore: 1.0 }],
    });
    await version(w.p1, 'ghsa', 4, '2026-11-02T00:00:00Z', {
      severity: 4,
      severitySource: 'ghsa',
      cvss: [{ version: '3.1', vector: V31, baseScore: 1.0 }],
    });
    const r = await page(w);
    const by = new Map(r.findings.map(f => [f.name, f.advisories[0]!]));
    expect(by.get('stale')).toMatchObject({
      severity: null,
      severitySource: null,
      cvss: [],
    });
    // A GitHub label does not depend on the vectors
    expect(by.get('ghsa')).toMatchObject({
      severity: 4,
      severitySource: 'ghsa',
      cvss: [],
    });
  });

  it('gives a rank computed from CVSS only when it is the rank of the newest score (CRO-10)', async () => {
    const w = await world();
    // 9.8 is Critical: the stored 4 holds, a stored 2 (before a backfill) does not
    await version(w.p1, 'holds', 4, '2026-11-01T00:00:00Z', {
      severity: 4,
      severitySource: 'cvss',
      cvss: [{ version: '3.1', vector: V31, baseScore: 9.8 }],
    });
    await version(w.p1, 'stale', 2, '2026-11-02T00:00:00Z', {
      severity: 2,
      severitySource: 'cvss',
      cvss: [{ version: '3.1', vector: V31, baseScore: 9.8 }],
    });
    // A GitHub label is kept even when it differs from the score
    await version(w.p1, 'label', 2, '2026-11-03T00:00:00Z', {
      severity: 2,
      severitySource: 'ghsa',
      cvss: [{ version: '3.1', vector: V31, baseScore: 9.8 }],
    });
    const r = await page(w);
    const by = new Map(r.findings.map(f => [f.name, f.advisories[0]!]));
    expect(by.get('holds')).toMatchObject({
      severity: 4,
      severitySource: 'cvss',
    });
    expect(by.get('stale')).toMatchObject({
      severity: null,
      severitySource: null,
    });
    // The vectors are still shown: they check out, only the stored rank is stale
    expect(by.get('stale')!.cvss).toHaveLength(1);
    expect(by.get('label')).toMatchObject({
      severity: 2,
      severitySource: 'ghsa',
    });
  });
});

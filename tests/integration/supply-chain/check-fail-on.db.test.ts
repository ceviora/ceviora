// @vitest-environment node
/**
 * A CI check with `failOn` against a real PostgreSQL (ADR-0023 section 6, PR-4 of decision 01a265da): the threshold is
 * taken from `osv_advisories.severity` of the candidate advisories at the time of the check (never from the copy on the
 * project's findings), a stored value outside 1 to 4 is unknown, an unknown rank fails, and the response repeats the
 * threshold with its count. Without `failOn` the response has neither key.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://... pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/check-fail-on.db.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { CheckResponseSchema } from '@/app/lib/supply-chain/contract';
import {
  clearCheckDb,
  closeCheckDb,
  newCheckProject,
  openCheckDb,
  type CheckDb,
} from './check-db-fixture';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const NOW = new Date('2097-05-01T12:00:00Z');

describe.skipIf(!url)('a CI check with a severity threshold', () => {
  let fx: CheckDb;
  let db: PrismaClient;
  let stamp: number;
  let counter = 0;
  const advisoryIds: string[] = [];

  const advisory = async (
    name: string,
    severity: number | null,
    malicious = false
  ) => {
    const id = `${malicious ? 'MAL' : 'GHSA'}-${stamp}-${++counter}`;
    advisoryIds.push(id);
    await db.osvAdvisory.create({
      data: {
        id,
        modified: NOW,
        syncedAt: NOW,
        isMalicious: malicious,
        aliases: [],
        summary: `advisory for ${name}`,
        raw: {},
        severity,
        severitySource: severity === null ? null : 'ghsa',
        cvss: [],
        ranges: {
          create: [
            { ecosystem: 'npm', name, rangeType: 'SEMVER', introduced: '0' },
          ],
        },
      },
    });
    return id;
  };

  type Project = Awaited<ReturnType<typeof newCheckProject>>;
  const check = async (name: string, failOn?: string, project?: Project) => {
    const p =
      project ??
      (await newCheckProject(db, fx.teamId, `failon-${stamp}-${++counter}`));
    const response = await fx.service.runCheck(
      db,
      { projectId: p.projectId, tokenId: p.tokenId, now: NOW } as never,
      {
        ref: 'main',
        lockfileKind: 'pnpm-lock',
        failOnVulnerable: false,
        ...(failOn ? { failOn } : {}),
        components: [
          {
            ecosystem: 'npm',
            name,
            version: '1.0.0',
            direct: true,
            dev: false,
          },
        ],
      } as never
    );
    expect(CheckResponseSchema.safeParse(response).success).toBe(true);
    return { response, project: p };
  };

  beforeAll(async () => {
    stamp = Date.now();
    fx = await openCheckDb(url as string, 'failon', stamp);
    db = fx.db;
    await db.osvSyncRun.create({
      data: {
        ecosystem: 'npm',
        status: 'succeeded',
        startedAt: NOW,
        finishedAt: NOW,
      },
    });
  });
  afterEach(async () => {
    await db.projectFinding.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await db.osvAffectedRange.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await clearCheckDb(fx, advisoryIds);
  });
  afterAll(async () => {
    await db.osvSyncRun.deleteMany({ where: { startedAt: NOW } });
    await closeCheckDb(fx);
  });

  it('passes below the threshold and fails at it', async () => {
    const name = `pkg-${stamp}-below`;
    await advisory(name, 2);
    expect((await check(name, 'high')).response).toMatchObject({
      status: 'vulnerable',
      fail: false,
      failOn: 'high',
      severityFailures: 0,
    });
    expect((await check(name, 'moderate')).response).toMatchObject({
      fail: true,
      failOn: 'moderate',
      severityFailures: 1,
    });
  });

  it('fails on an unknown rank and on a stored value outside 1 to 4 (fail-closed)', async () => {
    for (const stored of [null, 0, 5, 7]) {
      const name = `pkg-${stamp}-unknown-${String(stored)}`;
      await advisory(name, stored);
      expect((await check(name, 'critical')).response).toMatchObject({
        fail: true,
        failOn: 'critical',
        severityFailures: 1,
      });
    }
  });

  it('reads the advisory at the time of the check, not the copy on the project finding', async () => {
    const name = `pkg-${stamp}-copy`;
    const id = await advisory(name, 4);
    const first = await check(name, 'critical');
    expect(first.response).toMatchObject({ fail: true, severityFailures: 1 });
    // The advisory is downgraded; the project's finding still holds the old copy until it is written again
    await db.osvAdvisory.update({ where: { id }, data: { severity: 1 } });
    await db.projectFinding.updateMany({
      where: { projectId: first.project.projectId },
      data: { severity: 4 },
    });
    const again = await check(name, 'critical', first.project);
    expect(again.response).toMatchObject({ fail: false, severityFailures: 0 });
    // The copy was not what decided: it still says 4 (the check of the same head does not rewrite an open finding)
    const copy = await db.projectFinding.findFirstOrThrow({
      where: { projectId: first.project.projectId, advisoryId: id },
      select: { severity: true },
    });
    expect(copy.severity).toBe(4);
  });

  it('leaves a malicious finding to its own failure, and adds no keys without a threshold', async () => {
    const name = `pkg-${stamp}-mal`;
    await advisory(name, 4, true);
    expect((await check(name, 'low')).response).toMatchObject({
      status: 'compromised',
      fail: true,
      failOn: 'low',
      severityFailures: 0,
    });
    const plain = `pkg-${stamp}-plain`;
    await advisory(plain, 4);
    const { response } = await check(plain);
    expect(response).toMatchObject({ status: 'vulnerable', fail: false });
    expect(Object.hasOwn(response, 'failOn')).toBe(false);
    expect(Object.hasOwn(response, 'severityFailures')).toBe(false);
  });
});

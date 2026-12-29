// @vitest-environment node
/**
 * A PyPI CI check and re-match against a real PostgreSQL (ADR-0032 PR-3, decision 01a24da6): the boundary stores the
 * PEP 503 name and the PEP 440 canonical version, an ECOSYSTEM range matches with `ecosystem-range`, freshness is the
 * PyPI sync's own, a component of another ecosystem is a 400, and a re-match opens and keeps a PyPI finding.
 *
 *   docker run -d --name sc-it-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=t -p 127.0.0.1:39778:5432 pgvector/pgvector:pg16
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t DATABASE_URL=... pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/ci-check-pypi.db.test.ts
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { ciRateLimit } from '@/app/lib/supply-chain/ci-rate-limit';
import {
  COMPROMISED_REMEDIATION,
  PYPI_COMPROMISED_REMEDIATION,
} from '@/app/lib/supply-chain/match';

markClientIpHeadersTrusted();

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
// Far from the real clock and from rematch.db.test.ts's NOW: a re-match reads every advisory synced since its run
const NOW = new Date('2098-06-01T12:00:00Z');
const HOUR = 60 * 60 * 1000;

describe.skipIf(!url)('a PyPI CI check against PostgreSQL', () => {
  let db: PrismaClient;
  let teamId: string;
  let stamp: number;
  let counter = 0;
  let runCheck: typeof import('@/app/lib/supply-chain/check-service').runCheck;
  let flush: () => Promise<void>;
  let rematchRun: typeof import('@/app/lib/supply-chain/rematch').rematchRun;
  let setNotifyQueueForTesting: typeof import('@/app/lib/supply-chain/notify-queue').setNotifyQueueForTesting;
  let POST: (request: NextRequest) => Promise<Response>;
  const advisoryIds: string[] = [];

  const unique = (label: string) => `${label}-${stamp}-${++counter}`;

  const newProject = async () => {
    const n = unique('py');
    const project = await db.supplyChainProject.create({
      data: { teamId, name: n, slug: n },
    });
    const t = generateProjectToken();
    const token = await db.projectToken.create({
      data: {
        projectId: project.id,
        name: 'ci',
        prefix: t.prefix,
        tokenHash: t.tokenHash,
        scopes: ['check:submit'],
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    return { projectId: project.id, tokenId: token.id, token: t.token };
  };
  type Fx = Awaited<ReturnType<typeof newProject>>;

  const syncRun = (ecosystem: string, startedAt = NOW) =>
    db.osvSyncRun.create({
      data: {
        ecosystem,
        status: 'succeeded',
        startedAt,
        finishedAt: new Date(startedAt.getTime() + 1000),
      },
    });

  /** A PyPI advisory as the sync stores it: PEP 503 name, canonical versions, ECOSYSTEM ranges. */
  const newAdvisory = async (
    name: string,
    opts: {
      malicious?: boolean;
      introduced?: string;
      fixed?: string;
      versions?: string[];
      syncedAt?: Date;
      /** Also store a SEMVER range (not read for PyPI); off for an advisory that has the ECOSYSTEM range only. */
      semverToo?: boolean;
    } = {}
  ) => {
    const id = unique(opts.malicious ? 'MAL-py' : 'PYSEC');
    advisoryIds.push(id);
    await db.osvAdvisory.create({
      data: {
        id,
        modified: opts.syncedAt ?? NOW,
        syncedAt: opts.syncedAt ?? NOW,
        isMalicious: opts.malicious ?? false,
        aliases: [],
        summary: `advisory for ${name}`,
        raw: {},
        ranges: {
          create: [
            {
              ecosystem: 'pypi',
              name,
              rangeType: 'ECOSYSTEM',
              introduced: opts.introduced ?? '0',
              fixed: opts.fixed ?? null,
            },
            // A range of the other type is not read for PyPI
            ...(opts.semverToo === false
              ? []
              : [
                  {
                    ecosystem: 'pypi',
                    name,
                    rangeType: 'SEMVER',
                    introduced: '0',
                  },
                ]),
          ],
        },
        versions: opts.versions
          ? {
              create: opts.versions.map(version => ({
                ecosystem: 'pypi',
                name,
                version,
              })),
            }
          : undefined,
      },
    });
    return id;
  };

  const check = (
    fx: Fx,
    packages: Array<[string, string]>,
    lockfileKind = 'uv-lock',
    now = NOW
  ) =>
    runCheck(db, { projectId: fx.projectId, tokenId: fx.tokenId, now }, {
      ref: 'main',
      lockfileKind,
      failOnVulnerable: false,
      components: packages.map(([name, version]) => ({
        ecosystem: 'pypi',
        name,
        version,
        direct: true,
        dev: false,
      })),
    } as never);

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    stamp = Date.now();
    teamId = (
      await db.team.create({
        data: { name: `py-${stamp}`, slug: `py-${stamp}` },
      })
    ).id;
    ({ runCheck, flushSuspiciousNotifications: flush } =
      await import('@/app/lib/supply-chain/check-service'));
    ({ rematchRun } = await import('@/app/lib/supply-chain/rematch'));
    ({ setNotifyQueueForTesting } =
      await import('@/app/lib/supply-chain/notify-queue'));
    setNotifyQueueForTesting({ add: (async () => undefined) as never });
    ({ POST } = await import('@/app/api/ci/check/route'));
  });
  afterEach(async () => {
    await flush();
    await db.projectFinding.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
    advisoryIds.length = 0;
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.osvSyncRun.deleteMany({
      where: { ecosystem: { in: ['npm', 'pypi'] } },
    });
  });
  afterAll(async () => {
    setNotifyQueueForTesting?.(null);
    if (db) {
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    }
  });

  it('matches an ECOSYSTEM range on the stored name and canonical version, and stores them', async () => {
    await syncRun('pypi');
    const name = unique('requests');
    const id = await newAdvisory(name, { introduced: '2.0', fixed: '2.31.0' });
    const fx = await newProject();

    // The lockfile's spelling: capitals, an underscore, a non-canonical version
    const verdict = await check(fx, [
      [name.toUpperCase().replace(/-/g, '_'), '2.30.0-RC1'],
    ]);

    expect(verdict.status).toBe('vulnerable');
    expect(verdict.unknown).toBe(0);
    expect(verdict.findings).toEqual([
      expect.objectContaining({
        advisoryId: id,
        ecosystem: 'pypi',
        name,
        version: '2.30.0rc1',
        reason: 'ecosystem-range',
      }),
    ]);
    const stored = await db.setComponent.findMany({
      where: { componentSet: { projectId: fx.projectId } },
      select: { ecosystem: true, name: true, version: true },
    });
    expect(stored).toEqual([{ ecosystem: 'pypi', name, version: '2.30.0rc1' }]);
  });

  it('merges two spellings of one package version into one component (no 500)', async () => {
    await syncRun('pypi');
    const name = unique('foo-bar');
    const fx = await newProject();
    const verdict = await check(fx, [
      [name.replace(/-/g, '_'), '1.0'],
      [name.replace(/-/g, '.'), '1.0.0'.slice(0, 3)],
    ]);
    expect(verdict.status).toBe('clean');
    expect(
      await db.setComponent.count({
        where: { componentSet: { projectId: fx.projectId } },
      })
    ).toBe(1);
  });

  it('answers compromised with the PyPI remediation, a listed version naming a local build too', async () => {
    await syncRun('pypi');
    const name = unique('evil');
    const id = await newAdvisory(name, {
      malicious: true,
      introduced: '9.0',
      versions: ['1.0'],
    });
    const fx = await newProject();

    const verdict = await check(fx, [[name, '1.0+cu118']]);

    expect(verdict.status).toBe('compromised');
    expect(verdict.findings.map(f => [f.advisoryId, f.reason])).toEqual([
      [id, 'listed-version'],
    ]);
    expect(verdict.remediation).toEqual([...PYPI_COMPROMISED_REMEDIATION]);
    expect(verdict.remediation).not.toEqual([...COMPROMISED_REMEDIATION]);
  });

  it('counts a version that does not parse as unknown, and still matches a whole-package range', async () => {
    await syncRun('pypi');
    const name = unique('weird');
    await newAdvisory(name, { malicious: true });
    const fx = await newProject();
    const clean = await check(fx, [[unique('other'), 'not.a_version-x']]);
    expect([clean.status, clean.unknown, clean.fail]).toEqual([
      'unknown',
      1,
      true,
    ]);
    const hit = await check(fx, [[name, 'not.a_version-x']]);
    expect(hit.status).toBe('compromised');
  });

  it('reads the freshness of the PyPI sync, not npm’s (and npm’s, not PyPI’s)', async () => {
    const fx = await newProject();
    await syncRun('npm');
    const py = await check(fx, [[unique('a'), '1.0']]);
    expect([py.status, py.dataSyncedAt]).toEqual(['stale', null]);

    await db.osvSyncRun.deleteMany({ where: { ecosystem: 'npm' } });
    const run = await syncRun('pypi', new Date(NOW.getTime() - HOUR));
    const fresh = await check(fx, [[unique('a'), '1.0']]);
    expect([fresh.status, fresh.syncId]).toEqual(['clean', run.id]);

    const npm = await runCheck(
      db,
      { projectId: fx.projectId, tokenId: fx.tokenId, now: NOW },
      {
        ref: 'web',
        lockfileKind: 'pnpm-lock',
        failOnVulnerable: false,
        components: [
          {
            ecosystem: 'npm',
            name: 'left-pad',
            version: '1.3.0',
            direct: true,
            dev: false,
          },
        ],
      }
    );
    expect([npm.status, npm.dataSyncedAt]).toEqual(['stale', null]);
  });

  it('answers an empty uv.lock with the PyPI freshness', async () => {
    const fx = await newProject();
    await syncRun('npm');
    expect((await check(fx, [])).status).toBe('stale');
    await syncRun('pypi');
    expect((await check(fx, [])).status).toBe('clean');
  });

  it('refuses a component of another ecosystem than the lockfile kind with 400', async () => {
    ciRateLimit.reset();
    const fx = await newProject();
    const send = async (body: unknown) =>
      (
        await POST(
          new NextRequest('http://localhost:33000/api/ci/check', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-ceviora-client-ip': '198.51.100.11',
              authorization: `Bearer ${fx.token}`,
            },
            body: JSON.stringify(body),
          })
        )
      ).status;
    const py = { ecosystem: 'pypi', name: 'requests', version: '2.0' };
    const js = { ecosystem: 'npm', name: 'left-pad', version: '1.3.0' };
    expect(
      await send({ ref: 'main', lockfileKind: 'uv-lock', components: [js] })
    ).toBe(400);
    expect(
      await send({
        ref: 'main',
        lockfileKind: 'poetry-lock',
        components: [py, js],
      })
    ).toBe(400);
    expect(
      await send({ ref: 'main', lockfileKind: 'pnpm-lock', components: [py] })
    ).toBe(400);
  });

  it('opens a PyPI finding on re-match with an ECOSYSTEM range, and does not close the one a check opened', async () => {
    await syncRun('pypi', new Date(NOW.getTime() - 2 * HOUR));
    const name = unique('urllib');
    const first = await newAdvisory(name, {
      introduced: '1.0',
      fixed: '2.0',
      syncedAt: new Date(NOW.getTime() - 2 * HOUR),
      semverToo: false,
    });
    const fx = await newProject();
    const verdict = await check(fx, [[name, '1.5']]);
    expect(verdict.findings.map(f => f.advisoryId)).toEqual([first]);

    // A later run stores a second advisory, and moves the first one again
    const later = new Date(NOW.getTime() + HOUR);
    const run = await syncRun('pypi', later);
    // Only an ECOSYSTEM range: the re-match must read it to find the package's heads at all
    const second = await newAdvisory(name, {
      introduced: '1.4',
      fixed: '1.6',
      syncedAt: later,
      semverToo: false,
    });
    await db.osvAdvisory.update({
      where: { id: first },
      data: { syncedAt: later },
    });
    await rematchRun(db, run.id, { now: () => later });

    const open = await db.projectFinding.findMany({
      where: { projectId: fx.projectId, resolvedAt: null },
      orderBy: { advisoryId: 'asc' },
      select: { advisoryId: true, ecosystem: true, name: true, version: true },
    });
    expect(open).toEqual(
      [first, second].sort().map(advisoryId => ({
        advisoryId,
        ecosystem: 'pypi',
        name,
        version: '1.5',
      }))
    );
  });
});

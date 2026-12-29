// @vitest-environment node
/**
 * The first audit of ADR-0032 PR-3, against a real PostgreSQL: many local builds of one public version read each listed
 * row once (SEC-1), a version whose canonical form is too long to store is unknown (SEC-3), and a ref whose head is a
 * lockfile of another ecosystem refuses the submission before anything moves (TPA-1 / CRO-1), counted per ecosystem
 * (TPA-6). Set up as ci-check-pypi.db.test.ts says.
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
} from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { ciRateLimit } from '@/app/lib/supply-chain/ci-rate-limit';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';

markClientIpHeadersTrusted();

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
// Far from the other files' NOW: a re-match reads every advisory synced since its run
const NOW = new Date('2097-03-01T12:00:00Z');

const ecosystemCounter = async (labels: Record<string, string>) =>
  (
    await metricsRegistry
      .getSingleMetric('ceviora_ci_check_ecosystem_total')!
      .get()
  ).values.find(v =>
    Object.entries(labels).every(([k, x]) => v.labels[k] === x)
  )?.value ?? 0;

describe.skipIf(!url)('limits of a PyPI CI check against PostgreSQL', () => {
  let db: PrismaClient;
  let teamId: string;
  let stamp: number;
  let counter = 0;
  let service: typeof import('@/app/lib/supply-chain/check-service');
  let setNotifyQueueForTesting: typeof import('@/app/lib/supply-chain/notify-queue').setNotifyQueueForTesting;
  let POST: (request: NextRequest) => Promise<Response>;
  const advisoryIds: string[] = [];

  const unique = (label: string) => `${label}-${stamp}-${++counter}`;

  const newProject = async () => {
    const n = unique('pyl');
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

  const submit = (
    fx: Fx,
    lockfileKind: string,
    components: Array<{ ecosystem: string; name: string; version: string }>,
    ref = 'main'
  ) =>
    service.runCheck(
      db,
      { projectId: fx.projectId, tokenId: fx.tokenId, now: NOW },
      {
        ref,
        lockfileKind,
        failOnVulnerable: false,
        components: components.map(c => ({ ...c, direct: true, dev: false })),
      } as never
    );

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    stamp = Date.now();
    teamId = (
      await db.team.create({
        data: { name: `pyl-${stamp}`, slug: `pyl-${stamp}` },
      })
    ).id;
    service = await import('@/app/lib/supply-chain/check-service');
    ({ setNotifyQueueForTesting } =
      await import('@/app/lib/supply-chain/notify-queue'));
    setNotifyQueueForTesting({ add: (async () => undefined) as never });
    ({ POST } = await import('@/app/api/ci/check/route'));
  });
  afterEach(async () => {
    await service.flushSuspiciousNotifications();
    await db.projectFinding.deleteMany({
      where: { advisoryId: { in: advisoryIds } },
    });
    await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
    advisoryIds.length = 0;
    await db.supplyChainProject.deleteMany({ where: { teamId } });
  });
  afterAll(async () => {
    setNotifyQueueForTesting?.(null);
    if (db) {
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    }
  });

  it('reads a listed row once for 20 000 local builds of one public version, and finds every build within the limit (SEC-1, SEC-4)', async () => {
    const name = unique('torch');
    const id = unique('MAL-py');
    advisoryIds.push(id);
    await db.osvAdvisory.create({
      data: {
        id,
        modified: NOW,
        syncedAt: NOW,
        isMalicious: true,
        aliases: [],
        raw: {},
        versions: { create: [{ ecosystem: 'pypi', name, version: '1.0' }] },
      },
    });
    const builds = Array.from({ length: 20_000 }, (_, i) => ({
      ecosystem: 'pypi',
      name,
      version: `1.0+l${i}`,
      direct: false,
      dev: false,
    }));

    const candidates = await service.loadCandidateAdvisories(db, builds);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.versions).toEqual([
      expect.objectContaining({ ecosystem: 'pypi', name, version: '1.0' }),
    ]);

    // Within the findings limit of one match (5 000): every build is found
    const fx = await newProject();
    const within = await submit(fx, 'uv-lock', builds.slice(0, 5_000));
    expect(within.status).toBe('compromised');
    expect(within.findings).toHaveLength(5_000);

    // Past it, the malicious findings are cut, never dropped: compromised and failing, the first 5 000 in order are
    // answered and recorded, and the versions count as unknown (SEC-7; a fresh PyPI sync, so that it is not stale)
    const run = await db.osvSyncRun.create({
      data: {
        ecosystem: 'pypi',
        status: 'succeeded',
        startedAt: NOW,
        finishedAt: NOW,
        rematchedAt: NOW,
      },
    });
    onTestFinished(() => db.osvSyncRun.delete({ where: { id: run.id } }));
    const past = await newProject();
    const verdict = await submit(past, 'uv-lock', builds);
    expect(verdict.status).toBe('compromised');
    expect(verdict.fail).toBe(true);
    expect(verdict.unknown).toBe(20_000);
    expect(verdict.findings).toHaveLength(5_000);
    expect(verdict.findings.every(f => f.isMalicious)).toBe(true);
    expect(
      await db.projectFinding.count({
        where: { projectId: past.projectId, resolvedAt: null },
      })
    ).toBe(5_000);
  });

  it('answers unknown, not a 500, for a version whose canonical form is too long to store (SEC-3)', async () => {
    // 255 characters; the canonical form spells `c1` as `rc1` and `-1` as `.post1`: 260, past the column's 256
    const version = `1${'.0'.repeat(125)}c1-1`;
    expect(version).toHaveLength(255);
    const fx = await newProject();
    const verdict = await submit(fx, 'uv-lock', [
      { ecosystem: 'pypi', name: unique('long'), version },
    ]);
    expect(verdict.status).not.toBe('clean');
    expect(verdict.unknown).toBe(1);
    expect(verdict.fail).toBe(true);
    const stored = await db.setComponent.findMany({
      where: { componentSet: { projectId: fx.projectId } },
      select: { version: true },
    });
    expect(stored).toEqual([{ version }]);
  });

  it('refuses a lockfile of another ecosystem on a ref whose head is npm, before the head moves (TPA-1, CRO-1)', async () => {
    const fx = await newProject();
    const npm = [
      { ecosystem: 'npm', name: unique('left-pad'), version: '1.3.0' },
    ];
    const py = [
      { ecosystem: 'pypi', name: unique('requests'), version: '2.0' },
    ];
    await submit(fx, 'pnpm-lock', npm);

    await expect(submit(fx, 'uv-lock', py)).rejects.toBeInstanceOf(
      service.EcosystemMismatchError
    );
    const head = await db.projectRefHead.findUniqueOrThrow({
      where: { projectId_ref: { projectId: fx.projectId, ref: 'main' } },
      select: { snapshot: { select: { lockfileKind: true } } },
    });
    expect(head.snapshot.lockfileKind).toBe('pnpm-lock');
    expect(
      await db.dependencySnapshot.count({ where: { projectId: fx.projectId } })
    ).toBe(1);

    // The other npm lockfile on the same ref, and PyPI on its own ref, are taken
    await expect(submit(fx, 'package-lock', npm)).resolves.toBeDefined();
    await expect(submit(fx, 'uv-lock', py, 'python')).resolves.toBeDefined();
    // And the PyPI ref refuses npm in turn
    await expect(submit(fx, 'pnpm-lock', npm, 'python')).rejects.toBeInstanceOf(
      service.EcosystemMismatchError
    );
  });

  it('answers the refusal with 422 and counts it under the ecosystem of the request (TPA-1, TPA-6)', async () => {
    ciRateLimit.reset();
    const fx = await newProject();
    const send = async (body: unknown) =>
      POST(
        new NextRequest('http://localhost:33000/api/ci/check', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-ceviora-client-ip': '198.51.100.12',
            authorization: `Bearer ${fx.token}`,
          },
          body: JSON.stringify(body),
        })
      );
    const before = {
      refused: await ecosystemCounter({
        ecosystem: 'pypi',
        result: 'ecosystem_mismatch',
        status: 'none',
      }),
      npm: await ecosystemCounter({ ecosystem: 'npm', result: 'ok' }),
    };

    const first = await send({
      ref: 'main',
      lockfileKind: 'pnpm-lock',
      components: [{ ecosystem: 'npm', name: 'left-pad', version: '1.3.0' }],
    });
    expect(first.status).toBe(200);
    const refused = await send({
      ref: 'main',
      lockfileKind: 'uv-lock',
      components: [{ ecosystem: 'pypi', name: 'requests', version: '2.0' }],
    });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({
      error:
        'This ref already has a lockfile of another ecosystem: use another project or ref for it',
    });

    expect(
      await ecosystemCounter({
        ecosystem: 'pypi',
        result: 'ecosystem_mismatch',
        status: 'none',
      })
    ).toBe(before.refused + 1);
    expect(await ecosystemCounter({ ecosystem: 'npm', result: 'ok' })).toBe(
      before.npm + 1
    );
  });

  it('keeps one ecosystem when the first submissions of a new ref of two ecosystems race (SEC-5, CRO-5)', async () => {
    const fx = await newProject();
    for (let round = 0; round < 5; round++) {
      const ref = `race-${round}`;
      const npm = [
        { ecosystem: 'npm', name: unique('left-pad'), version: '1.3.0' },
      ];
      const py = [
        { ecosystem: 'pypi', name: unique('requests'), version: '2.0' },
      ];
      const results = await Promise.allSettled([
        submit(fx, 'pnpm-lock', npm, ref),
        submit(fx, 'uv-lock', py, ref),
      ]);
      const refused = results.filter(r => r.status === 'rejected');
      expect(refused).toHaveLength(1);
      expect((refused[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        service.EcosystemMismatchError
      );
      const taken =
        results[0]!.status === 'fulfilled' ? 'pnpm-lock' : 'uv-lock';
      const head = await db.projectRefHead.findUniqueOrThrow({
        where: { projectId_ref: { projectId: fx.projectId, ref } },
        select: { snapshot: { select: { lockfileKind: true } } },
      });
      expect(head.snapshot.lockfileKind).toBe(taken);
    }
  });

  it('refuses a submission on a ref whose head is of a lockfile kind the registry does not know (TDA-10)', async () => {
    const fx = await newProject();
    const npm = [
      { ecosystem: 'npm', name: unique('left-pad'), version: '1.3.0' },
    ];
    await submit(fx, 'pnpm-lock', npm);
    const head = await db.projectRefHead.findUniqueOrThrow({
      where: { projectId_ref: { projectId: fx.projectId, ref: 'main' } },
      select: { snapshotId: true },
    });
    // A free-text column: a kind written by a later version, or by hand
    await db.dependencySnapshot.update({
      where: { id: head.snapshotId },
      data: { lockfileKind: 'bun-lock' },
    });
    await expect(submit(fx, 'pnpm-lock', npm)).rejects.toBeInstanceOf(
      service.EcosystemMismatchError
    );
  });
});

// @vitest-environment node
/**
 * POST /api/ci/check against a real PostgreSQL. Nothing is mocked: the route reads the project token from the
 * database, stores the submission and matches against advisory rows inserted here.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/ci-check.db.test.ts
 *   (set up the database as in osv-sync.db.test.ts; DATABASE_URL must point at the same database)
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { CheckResponseSchema } from '@/app/lib/supply-chain/contract';
import {
  CI_AUTH_FAILURES_PER_MINUTE,
  CI_SUBMISSIONS_PER_TOKEN_PER_MINUTE,
  ciRateLimit,
} from '@/app/lib/supply-chain/ci-rate-limit';
import {
  MAX_REFS_PER_PROJECT,
  runCheck,
} from '@/app/lib/supply-chain/check-service';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('POST /api/ci/check against PostgreSQL', () => {
  let db: PrismaClient;
  let POST: (request: NextRequest) => Promise<Response>;
  let teamId: string;
  let projectId: string;
  let otherProjectId: string;
  let token: string;

  const component = (name: string, version: string, direct = true) => ({
    ecosystem: 'npm',
    name,
    version,
    direct,
    dev: false,
  });
  const send = async (
    body: unknown,
    bearer: string | null = token,
    extraHeaders: Record<string, string> = {}
  ) => {
    const response = await POST(
      new NextRequest('http://localhost:33000/api/ci/check', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // the header server.ts writes after resolving the client address (lib/client-ip.ts)
          'x-ceviora-client-ip': '198.51.100.10',
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          ...extraHeaders,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      })
    );
    return { status: response.status, body: await response.json() };
  };
  const request = (
    components: unknown[],
    extra: Record<string, unknown> = {}
  ) => ({
    ref: 'main',
    lockfileKind: 'pnpm-lock',
    components,
    ...extra,
  });
  const issue = async (
    over: Record<string, unknown> = {},
    project = projectId
  ) => {
    const t = generateProjectToken();
    await db.projectToken.create({
      data: {
        projectId: project,
        name: 'ci',
        prefix: t.prefix,
        tokenHash: t.tokenHash,
        scopes: ['check:submit'],
        expiresAt: new Date(Date.now() + 86_400_000),
        ...over,
      },
    });
    return t.token;
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    const stamp = Date.now();
    const team = await db.team.create({
      data: { name: `ci-${stamp}`, slug: `ci-${stamp}` },
    });
    teamId = team.id;
    projectId = (
      await db.supplyChainProject.create({
        data: { teamId, name: 'web', slug: 'web' },
      })
    ).id;
    otherProjectId = (
      await db.supplyChainProject.create({
        data: { teamId, name: 'other', slug: 'other' },
      })
    ).id;
    token = await issue();

    await db.projectFinding.deleteMany({});
    await db.osvAffectedVersion.deleteMany({});
    await db.osvAffectedRange.deleteMany({});
    await db.osvAdvisory.deleteMany({
      where: { id: { in: ['MAL-2026-IT1', 'GHSA-it-cookie'] } },
    });
    await db.osvAdvisory.create({
      data: {
        id: 'MAL-2026-IT1',
        modified: new Date(),
        isMalicious: true,
        aliases: [],
        summary: 'Malicious code in keyv (npm)',
        raw: {},
        versions: {
          create: [{ ecosystem: 'npm', name: 'keyv', version: '5.5.1' }],
        },
      },
    });
    await db.osvAdvisory.create({
      data: {
        id: 'GHSA-it-cookie',
        modified: new Date(),
        isMalicious: false,
        aliases: [],
        raw: {},
        ranges: {
          create: [
            {
              ecosystem: 'npm',
              name: 'cookie',
              rangeType: 'SEMVER',
              introduced: '0',
              fixed: '0.7.0',
            },
          ],
        },
      },
    });
    ({ POST } = await import('@/app/api/ci/check/route'));
  });

  beforeEach(async () => {
    ciRateLimit.reset();
    await db.osvSyncRun.deleteMany({});
    await db.osvSyncRun.create({
      data: { ecosystem: 'npm', status: 'succeeded', finishedAt: new Date() },
    });
  });

  afterAll(async () => {
    if (db) {
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    }
  });

  it('fails CI on a compromised version, with remediation, in the documented response shape', async () => {
    const { status, body } = await send(
      request([component('keyv', '5.5.1'), component('react', '19.3.1')])
    );

    expect(status).toBe(200);
    expect(CheckResponseSchema.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({
      contractVersion: 1,
      status: 'compromised',
      fail: true,
      malicious: 1,
    });
    expect(body.findings[0]).toMatchObject({
      advisoryId: 'MAL-2026-IT1',
      name: 'keyv',
      version: '5.5.1',
      reason: 'listed-version',
    });
    expect(body.remediation.length).toBeGreaterThan(3);
    expect(
      await db.projectFinding.count({
        where: { projectId, advisoryId: 'MAL-2026-IT1' },
      })
    ).toBe(1);
  });

  it('passes a clean lockfile, and reports known vulnerabilities without failing unless asked', async () => {
    expect(
      (await send(request([component('keyv', '5.5.0')]))).body
    ).toMatchObject({ status: 'clean', fail: false });
    expect(
      (await send(request([component('cookie', '0.6.0')]))).body
    ).toMatchObject({ status: 'vulnerable', fail: false });
    expect(
      (
        await send(
          request([component('cookie', '0.6.0')], { failOnVulnerable: true })
        )
      ).body
    ).toMatchObject({ fail: true });
  });

  it('answers stale (and fails) until the mirror has caught up', async () => {
    await db.osvSyncRun.deleteMany({});

    expect(
      (await send(request([component('react', '19.3.1')]))).body
    ).toMatchObject({ status: 'stale', fail: true, dataSyncedAt: null });
  });

  it('keeps one head per ref and reuses the set of an identical submission', async () => {
    const body = request([component('express', '4.19.2')], {
      ref: 'feature/x',
    });
    await send(body);
    await send(body);

    expect(
      await db.projectRefHead.count({ where: { projectId, ref: 'feature/x' } })
    ).toBe(1);
    expect(
      await db.dependencySnapshot.count({
        where: { projectId, ref: 'feature/x' },
      })
    ).toBe(2);
    const sets = await db.dependencySnapshot.findMany({
      where: { projectId, ref: 'feature/x' },
      select: { componentSetId: true, submittedByTokenId: true },
    });
    expect(new Set(sets.map(s => s.componentSetId)).size).toBe(1);
    expect(sets.every(s => s.submittedByTokenId !== null)).toBe(true);
  });

  it('uses the project of the token, never one named in the body', async () => {
    await send({
      ...request([component('keyv', '5.5.1')], { ref: 'body-project' }),
      projectId: otherProjectId,
    });

    expect(
      await db.dependencySnapshot.count({
        where: { projectId: otherProjectId },
      })
    ).toBe(0);
    expect(
      await db.dependencySnapshot.count({
        where: { projectId, ref: 'body-project' },
      })
    ).toBe(1);
  });

  it('reopens a resolved finding when the version comes back: openedAt moves, notifiedAt stays, the acknowledgement is cleared', async () => {
    await send(request([component('keyv', '5.5.1')]));
    const notifiedAt = new Date(Date.now() - 3 * 86_400_000);
    const openedAt = new Date(Date.now() - 4 * 86_400_000);
    const acknowledger = await db.user.create({
      data: {
        email: `ack-${Date.now()}@example.test`,
        passwordHash: 'x',
        name: 'ack',
      },
    });
    await db.projectFinding.updateMany({
      where: { projectId },
      data: {
        resolvedAt: new Date(),
        notifiedAt,
        openedAt,
        acknowledgedAt: new Date(),
        acknowledgedById: acknowledger.id,
      },
    });

    await send(request([component('keyv', '5.5.1')]));

    const finding = await db.projectFinding.findFirstOrThrow({
      where: { projectId, advisoryId: 'MAL-2026-IT1' },
    });
    expect(finding.resolvedAt).toBeNull();
    expect(finding.notifiedAt).toEqual(notifiedAt);
    expect(finding.openedAt.getTime()).toBeGreaterThan(openedAt.getTime());
    // installed again: the earlier acknowledgement does not cover the new installs (ADR-0023 §5, SEC-1)
    expect(finding.acknowledgedAt).toBeNull();
    expect(finding.acknowledgedById).toBeNull();

    // the acknowledging user's row going away keeps the finding (SetNull)
    await db.projectFinding.updateMany({
      where: { projectId },
      data: { acknowledgedAt: new Date(), acknowledgedById: acknowledger.id },
    });
    await db.user.delete({ where: { id: acknowledger.id } });
    const kept = await db.projectFinding.findFirstOrThrow({
      where: { projectId, advisoryId: 'MAL-2026-IT1' },
    });
    expect(kept.acknowledgedById).toBeNull();
    expect(kept.acknowledgedAt).not.toBeNull();
  });

  it.each([
    ['no token', async () => null],
    ['a malformed token', async () => 'cvr_nope'],
    [
      'a token with a broken checksum',
      async () => `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`,
    ],
    ['a revoked token', async () => issue({ revokedAt: new Date() })],
    [
      'an expired token',
      async () => issue({ expiresAt: new Date(Date.now() - 1000) }),
    ],
    ['a token without the scope', async () => issue({ scopes: [] })],
  ])(
    'answers the same 401 to %s, and stores nothing',
    async (_label, bearer) => {
      const before = await db.dependencySnapshot.count();

      const { status, body } = await send(
        request([component('react', '19.3.1')]),
        await bearer()
      );

      expect(status).toBe(401);
      expect(body).toEqual({ error: 'Unauthorized' });
      expect(await db.dependencySnapshot.count()).toBe(before);
    }
  );

  it('answers 401 for a token of a deleted project or an inactive team', async () => {
    const deleted = (
      await db.supplyChainProject.create({
        data: {
          teamId,
          name: 'gone',
          slug: `gone-${Date.now()}`,
          deletedAt: new Date(),
        },
      })
    ).id;
    expect((await send(request([]), await issue({}, deleted))).status).toBe(
      401
    );

    const team = await db.team.create({
      data: {
        name: `off-${Date.now()}`,
        slug: `off-${Date.now()}`,
        isActive: false,
      },
    });
    const inactive = (
      await db.supplyChainProject.create({
        data: { teamId: team.id, name: 'p', slug: 'p' },
      })
    ).id;
    expect((await send(request([]), await issue({}, inactive))).status).toBe(
      401
    );
    await db.team.delete({ where: { id: team.id } });
  });

  it('does not read a user session cookie as a credential', async () => {
    expect(
      (await send(request([]), null, { cookie: 'access_token=anything' }))
        .status
    ).toBe(401);
  });

  it('rejects an oversized body with 413 and an invalid one with 400', async () => {
    const huge = JSON.stringify(
      request(
        Array.from({ length: 30_000 }, (_, i) =>
          component(`pkg-${i}-${'x'.repeat(40)}`, '1.0.0')
        )
      )
    );
    expect((await send(huge)).status).toBe(413);
    expect((await send('{not json')).status).toBe(400);
    expect(
      (
        await send(
          request([
            { ecosystem: 'npm', name: '../etc/passwd', version: '1.0.0' },
          ])
        )
      ).status
    ).toBe(400);
  });
  it('blocks an address after repeated failed authentications, without blocking other pipelines', async () => {
    for (let i = 0; i < CI_AUTH_FAILURES_PER_MINUTE; i++) {
      expect(
        (
          await send(request([]), 'cvr_nope', {
            'x-ceviora-client-ip': '203.0.113.9',
          })
        ).status
      ).toBe(401);
    }

    const blocked = await send(request([]), token, {
      'x-ceviora-client-ip': '203.0.113.9',
    });
    expect(blocked.status).toBe(429);
    expect(
      (
        await send(request([]), token, {
          'x-ceviora-client-ip': '203.0.113.10',
        })
      ).status
    ).toBe(200);
  });

  it('does not count authenticated submissions against the shared address', async () => {
    const shared = { 'x-ceviora-client-ip': '192.0.2.50' };
    for (let i = 0; i < CI_AUTH_FAILURES_PER_MINUTE + 5; i++) {
      const own = await issue(); // many pipelines behind one NAT, each with its own token
      expect((await send(request([]), own, shared)).status).toBe(200);
    }
  });

  it('limits submissions per token', async () => {
    const own = await issue();
    for (let i = 0; i < CI_SUBMISSIONS_PER_TOKEN_PER_MINUTE; i++) {
      expect((await send(request([]), own)).status).toBe(200);
    }

    expect((await send(request([]), own)).status).toBe(429);
  });

  it('refuses a new ref once the project has the maximum, but keeps accepting known refs', async () => {
    const full = (
      await db.supplyChainProject.create({
        data: { teamId, name: 'full', slug: `full-${Date.now()}` },
      })
    ).id;
    const set = await db.componentSet.create({
      data: { projectId: full, digest: 'd'.repeat(64), componentCount: 0 },
    });
    const snap = await db.dependencySnapshot.create({
      data: {
        projectId: full,
        componentSetId: set.id,
        ref: 'seed',
        lockfileKind: 'pnpm-lock',
      },
    });
    await db.projectRefHead.createMany({
      data: Array.from({ length: MAX_REFS_PER_PROJECT }, (_, i) => ({
        projectId: full,
        ref: `r${i}`,
        snapshotId: snap.id,
      })),
    });
    const own = await issue({}, full);

    expect((await send(request([], { ref: 'one-more' }), own)).status).toBe(
      422
    );
    expect((await send(request([], { ref: 'r7' }), own)).status).toBe(200);
    expect(await db.projectRefHead.count({ where: { projectId: full } })).toBe(
      MAX_REFS_PER_PROJECT
    );
  });

  it('keeps open findings when another submission sends an empty list', async () => {
    await send(request([component('keyv', '5.5.1')], { ref: 'empty-test' }));
    const own = await issue();

    expect(
      (await send(request([], { ref: 'empty-test' }), own)).body
    ).toMatchObject({ status: 'clean' });
    const finding = await db.projectFinding.findFirstOrThrow({
      where: { projectId, advisoryId: 'MAL-2026-IT1' },
    });
    expect(finding.resolvedAt).toBeNull();
  });

  it('moves the head to the newer set', async () => {
    await send(request([component('express', '4.19.2')], { ref: 'moving' }));
    await send(request([component('express', '4.21.0')], { ref: 'moving' }));

    const head = await db.projectRefHead.findUniqueOrThrow({
      where: { projectId_ref: { projectId, ref: 'moving' } },
      include: {
        snapshot: {
          include: { componentSet: { include: { components: true } } },
        },
      },
    });
    expect(head.snapshot.componentSet.components.map(c => c.version)).toEqual([
      '4.21.0',
    ]);
  });

  it('keeps the later submission as the head when an earlier one finishes last', async () => {
    const token0 = await db.projectToken.findFirstOrThrow({
      where: { projectId },
    });
    const at = (ms: number) => ({
      projectId,
      tokenId: token0.id,
      now: new Date(Date.UTC(2026, 10, 12, 0, 0, 0, ms)),
    });
    const body = (version: string) => ({
      ...request([component('lodash', version)], { ref: 'out-of-order' }),
      failOnVulnerable: false,
    });

    await runCheck(db, at(2000), body('4.17.21')); // the job that started later finishes first
    await runCheck(db, at(1000), body('4.17.20'));

    const head = await db.projectRefHead.findUniqueOrThrow({
      where: { projectId_ref: { projectId, ref: 'out-of-order' } },
      include: {
        snapshot: {
          include: { componentSet: { include: { components: true } } },
        },
      },
    });
    expect(head.snapshot.componentSet.components.map(c => c.version)).toEqual([
      '4.17.21',
    ]);
  });

  it('stores concurrent identical submissions once as a set', async () => {
    const body = request(
      [component('zod', '4.1.0'), component('semver', '7.8.6')],
      { ref: 'concurrent' }
    );
    // Eight at once is more than a team may run by default (half of CI_CHECK_MAX_CONCURRENCY = 4)
    process.env['CI_CHECK_MAX_CONCURRENCY'] = '16'; // a team may hold half of the slots
    let results: Awaited<ReturnType<typeof send>>[];
    try {
      results = await Promise.all(Array.from({ length: 8 }, () => send(body)));
    } finally {
      delete process.env['CI_CHECK_MAX_CONCURRENCY'];
    }

    expect(results.map(r => r.status)).toEqual(Array(8).fill(200));
    expect(
      await db.dependencySnapshot.count({
        where: { projectId, ref: 'concurrent' },
      })
    ).toBe(8);
    const sets = await db.dependencySnapshot.findMany({
      where: { projectId, ref: 'concurrent' },
      select: { componentSetId: true },
    });
    expect(new Set(sets.map(s => s.componentSetId)).size).toBe(1);
  });
});

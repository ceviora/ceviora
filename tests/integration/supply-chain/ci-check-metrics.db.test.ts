// @vitest-environment node
/**
 * PTL-5 (ADR-0023): POST /api/ci/check counts its outcomes in `ceviora_ci_check_total{result,status}` and times them in
 * `ceviora_ci_check_duration_seconds{result}`. The values are read back from the registry that /api/metrics serves.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/ci-check-metrics.db.test.ts
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import * as bodyReader from '@/app/lib/http/read-limited-body';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import {
  CI_AUTH_FAILURES_PER_MINUTE,
  ciRateLimit,
} from '@/app/lib/supply-chain/ci-rate-limit';
import {
  MAX_REFS_PER_PROJECT,
  flushSuspiciousNotifications,
} from '@/app/lib/supply-chain/check-service';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

type Labels = Record<string, string | number>;
const series = async (name: string) =>
  (await metricsRegistry.getSingleMetric(name)!.get()).values;
const counter = async (labels: Labels) =>
  (await series('ceviora_ci_check_total')).find(v =>
    Object.entries(labels).every(([k, x]) => v.labels[k] === x)
  )?.value ?? 0;

describe.skipIf(!url)('CI check metrics (PTL-5)', () => {
  let db: PrismaClient;
  let POST: (request: NextRequest) => Promise<Response>;
  let teamId: string;
  let projectId: string;
  let token: string;
  let tokenId: string;
  let tokenPrefix: string;

  const send = async (
    body: unknown,
    bearer: string | null = token,
    raw?: string
  ) =>
    (
      await POST(
        new NextRequest('http://localhost:33000/api/ci/check', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-ceviora-client-ip': '198.51.100.20',
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          },
          body: raw ?? JSON.stringify(body),
        })
      )
    ).status;
  const request = (components: unknown[], ref = 'main') => ({
    ref,
    lockfileKind: 'pnpm-lock',
    components,
  });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    const stamp = Date.now();
    teamId = (
      await db.team.create({
        data: { name: `met-${stamp}`, slug: `met-${stamp}` },
      })
    ).id;
    projectId = (
      await db.supplyChainProject.create({
        data: { teamId, name: 'web', slug: 'web' },
      })
    ).id;
    const t = generateProjectToken();
    tokenPrefix = t.prefix;
    token = t.token;
    tokenId = (
      await db.projectToken.create({
        data: {
          projectId,
          name: 'ci',
          prefix: t.prefix,
          tokenHash: t.tokenHash,
          scopes: ['check:submit'],
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      })
    ).id;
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
      await flushSuspiciousNotifications();
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    }
  });

  it('counts a successful check with the status of its verdict, and times it', async () => {
    const before = await counter({ result: 'ok', status: 'clean' });
    const timed = (await series('ceviora_ci_check_duration_seconds')).find(
      v =>
        v.metricName === 'ceviora_ci_check_duration_seconds_count' &&
        v.labels['result'] === 'ok'
    );

    expect(await send(request([]))).toBe(200);

    expect(await counter({ result: 'ok', status: 'clean' })).toBe(before + 1);
    const after = (await series('ceviora_ci_check_duration_seconds')).find(
      v =>
        v.metricName === 'ceviora_ci_check_duration_seconds_count' &&
        v.labels['result'] === 'ok'
    );
    expect(after!.value).toBe((timed?.value ?? 0) + 1);
  });

  it('counts unauthorized, invalid, too_large and rate_limited with status none', async () => {
    const before = {
      unauthorized: await counter({ result: 'unauthorized', status: 'none' }),
      invalid: await counter({ result: 'invalid', status: 'none' }),
      too_large: await counter({ result: 'too_large', status: 'none' }),
      rate_limited: await counter({ result: 'rate_limited', status: 'none' }),
    };

    expect(await send({ nope: true })).toBe(400);
    expect(await send(null, token, '{'.padEnd(3_000_000, ' '))).toBe(413);
    // Failed authentications until the address is blocked; the 401s are counted as unauthorized
    let unauthorized = 0;
    for (let i = 0; i < CI_AUTH_FAILURES_PER_MINUTE; i += 1)
      if ((await send(request([]), null)) === 401) unauthorized += 1;
    expect(unauthorized).toBeGreaterThan(0);
    expect(await send(request([]))).toBe(429);

    expect(await counter({ result: 'unauthorized', status: 'none' })).toBe(
      before.unauthorized + unauthorized
    );
    expect(await counter({ result: 'invalid', status: 'none' })).toBe(
      before.invalid + 1
    );
    expect(await counter({ result: 'too_large', status: 'none' })).toBe(
      before.too_large + 1
    );
    expect(await counter({ result: 'rate_limited', status: 'none' })).toBe(
      before.rate_limited + 1
    );
  });

  it('counts timeout when the body does not arrive in time, and error when the check fails', async () => {
    const timeoutBefore = await counter({ result: 'timeout', status: 'none' });
    const errorBefore = await counter({ result: 'error', status: 'none' });

    const reader = vi
      .spyOn(bodyReader, 'readLimitedBody')
      .mockResolvedValueOnce(bodyReader.TIMED_OUT);
    expect(await send(request([]))).toBe(408);
    reader.mockRestore();

    const { prisma } = await import('@/app/lib/prisma');
    const store = vi
      .spyOn(prisma, '$transaction')
      .mockRejectedValueOnce(new Error('db down') as never);
    expect(await send(request([]))).toBe(500);
    store.mockRestore();

    expect(await counter({ result: 'timeout', status: 'none' })).toBe(
      timeoutBefore + 1
    );
    expect(await counter({ result: 'error', status: 'none' })).toBe(
      errorBefore + 1
    );
  });

  it('counts ref_limit when a new ref is refused', async () => {
    const full = (
      await db.supplyChainProject.create({
        data: { teamId, name: 'full', slug: `full-${Date.now()}` },
      })
    ).id;
    const t = generateProjectToken();
    await db.projectToken.create({
      data: {
        projectId: full,
        name: 'ci',
        prefix: t.prefix,
        tokenHash: t.tokenHash,
        scopes: ['check:submit'],
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const set = await db.componentSet.create({
      data: { projectId: full, digest: 'e'.repeat(64), componentCount: 0 },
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
    const before = await counter({ result: 'ref_limit', status: 'none' });

    expect(await send(request([], 'one-more'), t.token)).toBe(422);

    expect(await counter({ result: 'ref_limit', status: 'none' })).toBe(
      before + 1
    );
  });

  it('never puts a project, ref or token into a label', async () => {
    await send(request([], 'feature/secret-branch'));
    await send(request([]), `cvr_${'0'.repeat(16)}_nope`);

    const allowedKeys: Record<string, string[]> = {
      ceviora_ci_check_total: ['result', 'status'],
      ceviora_ci_check_duration_seconds: ['result', 'le'],
    };
    const everything: string[] = [];
    for (const [name, keys] of Object.entries(allowedKeys)) {
      for (const v of await series(name)) {
        expect(
          Object.keys(v.labels).filter(k => k !== 'app' && k !== 'env')
        ).toSatisfy((ks: string[]) => ks.every(k => keys.includes(k)));
        everything.push(...Object.values(v.labels).map(String));
      }
    }
    const text = everything.join('|');
    for (const secret of [
      projectId,
      tokenId,
      tokenPrefix,
      token,
      'feature/secret-branch',
    ])
      expect(text).not.toContain(secret);
  });
});

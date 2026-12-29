// @vitest-environment node
/**
 * POST /api/ci/check against a real PostgreSQL: the check's timeouts never go above the API client's own (the values it
 * really runs with, from DATABASE_API_STATEMENT_TIMEOUT_MS and DATABASE_LOCK_TIMEOUT_MS), not above the defaults
 * (ADR-0023 section 7).
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39881/postgres DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/ci-check-api-limits.db.test.ts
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
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { ciRateLimit } from '@/app/lib/supply-chain/ci-rate-limit';
import { ciCheckInFlight } from '@/app/lib/supply-chain/ci-check-capacity';
import { PROJECT_LOCK_NAMESPACE } from '@/app/lib/supply-chain/findings';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('POST /api/ci/check API client limits', () => {
  let db: PrismaClient;
  let POST: (request: NextRequest) => Promise<Response>;
  let teamId: string;
  let projectId: string;
  let seq = 0;
  const saved: Record<string, string | undefined> = {};
  const KEYS = [
    'DATABASE_URL',
    'DATABASE_API_STATEMENT_TIMEOUT_MS',
    'DATABASE_LOCK_TIMEOUT_MS',
    'CI_CHECK_STATEMENT_TIMEOUT_MS',
  ];

  const send = async () => {
    const t = generateProjectToken();
    await db.projectToken.create({
      data: {
        projectId,
        name: 'ci',
        prefix: t.prefix,
        tokenHash: t.tokenHash,
        scopes: ['check:submit'],
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    return POST(
      new NextRequest('http://localhost:33000/api/ci/check', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ceviora-client-ip': '198.51.100.21',
          authorization: `Bearer ${t.token}`,
        },
        body: JSON.stringify({
          ref: `main-${seq++}`,
          lockfileKind: 'pnpm-lock',
          components: [
            {
              ecosystem: 'npm',
              name: 'react',
              version: '19.3.1',
              direct: true,
              dev: false,
            },
          ],
        }),
      })
    );
  };

  /** Holds a lock taken in another connection until the returned function is called. */
  const hold = async (take: (tx: PrismaClient) => Promise<unknown>) => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let locked!: () => void;
    const taken = new Promise<void>(resolve => (locked = resolve));
    const holder = db.$transaction(
      async tx => {
        await take(tx as unknown as PrismaClient);
        locked();
        await gate;
      },
      { timeout: 60_000 }
    );
    await taken;
    return async () => {
      release();
      await holder;
    };
  };

  beforeAll(async () => {
    for (const key of KEYS) saved[key] = process.env[key];
    process.env['DATABASE_URL'] = url;
    // The API client runs with a 5 s statement_timeout (the check's own default is 10 s, and CI_CHECK_STATEMENT_TIMEOUT_MS
    // is not set); the default lock_timeout of 10 s stays, so the table lock below is ended by the statement timeout
    process.env['DATABASE_API_STATEMENT_TIMEOUT_MS'] = '5000';
    delete process.env['DATABASE_LOCK_TIMEOUT_MS'];
    delete process.env['CI_CHECK_STATEMENT_TIMEOUT_MS'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    const stamp = `lim-${Date.now()}`;
    const team = await db.team.create({ data: { name: stamp, slug: stamp } });
    teamId = team.id;
    projectId = (
      await db.supplyChainProject.create({
        data: { teamId, name: 'web', slug: 'web' },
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
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (db) {
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    }
  });

  it('answers 503 after the API client statement timeout (5 s), not after the 10 s default of the check', async () => {
    const unlock = await hold(tx =>
      tx.$executeRawUnsafe('LOCK TABLE component_sets IN ACCESS EXCLUSIVE MODE')
    );
    const started = performance.now();
    const response = await send();
    const elapsed = performance.now() - started;
    await unlock();

    expect(response.status).toBe(503);
    expect(elapsed).toBeGreaterThan(3_000);
    expect(elapsed).toBeLessThan(8_000);
    expect(ciCheckInFlight()).toBe(0);
  }, 30_000);

  it('waits for the project lock no longer than the API client lock timeout (500 ms), not the 2 s of the findings transaction', async () => {
    // A second API client, with the 500 ms lock_timeout (the client is built when the module is first imported)
    process.env['DATABASE_LOCK_TIMEOUT_MS'] = '500';
    vi.resetModules();
    (globalThis as { prisma?: unknown }).prisma = undefined;
    const { prisma: strict } = await import('@/app/lib/prisma');
    ({ POST } = await import('@/app/api/ci/check/route'));
    const unlock = await hold(
      tx =>
        tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROJECT_LOCK_NAMESPACE}::int, hashtext(${projectId}))`
    );
    const started = performance.now();
    const response = await send();
    const elapsed = performance.now() - started;
    await unlock();

    expect(response.status).toBe(200);
    expect(elapsed).toBeGreaterThan(300);
    expect(elapsed).toBeLessThan(1_500);
    await strict.$disconnect();
  }, 30_000);
});

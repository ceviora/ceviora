// @vitest-environment node
/**
 * POST /api/ci/check against a real PostgreSQL: the concurrency limits, the statement / lock timeouts and the refund of
 * a refused request (ADR-0023 section 7, PTL-4).
 *
 * A check is held in flight by a lock taken from another connection (a table lock, or the project's finding lock), so
 * the tests do not depend on timing: the check waits until the lock is released or a timeout cancels it.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/ci-check-capacity.db.test.ts
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { ciRateLimit } from '@/app/lib/supply-chain/ci-rate-limit';
import { ciCheckInFlight } from '@/app/lib/supply-chain/ci-check-capacity';
import { PROJECT_LOCK_NAMESPACE } from '@/app/lib/supply-chain/findings';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('POST /api/ci/check capacity (PostgreSQL)', () => {
  let db: PrismaClient;
  let POST: (request: NextRequest) => Promise<Response>;
  const teams: string[] = [];
  let projectA: string;
  let projectB: string;
  let seq = 0;
  const saved: Record<string, string | undefined> = {};

  const issue = async (projectId: string) => {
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
    return t.token;
  };
  const send = async (token: string) =>
    POST(
      new NextRequest('http://localhost:33000/api/ci/check', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ceviora-client-ip': '198.51.100.20',
          authorization: `Bearer ${token}`,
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

  /** Holds a lock until `release()`: `sql` runs inside a transaction that then waits; resolves once it is taken. */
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
  const lockTable = (table: string) =>
    hold(tx =>
      tx.$executeRawUnsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`)
    );
  const lockProject = (projectId: string) =>
    hold(
      tx =>
        tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROJECT_LOCK_NAMESPACE}::int, hashtext(${projectId}))`
    );

  const waitForInFlight = async (n: number) => {
    const deadline = Date.now() + 10_000;
    while (ciCheckInFlight() < n) {
      if (Date.now() > deadline)
        throw new Error(`only ${ciCheckInFlight()} checks in flight`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };

  const rejected = async () =>
    (
      await metricsRegistry
        .getSingleMetric('ceviora_ci_check_rejected_total')!
        .get()
    ).values.find(v => v.labels['reason'] === 'concurrency')?.value ?? 0;

  const newTeam = async (label: string) => {
    const stamp = `${label}-${Date.now()}`;
    const team = await db.team.create({ data: { name: stamp, slug: stamp } });
    teams.push(team.id);
    return (
      await db.supplyChainProject.create({
        data: { teamId: team.id, name: 'web', slug: 'web' },
      })
    ).id;
  };

  beforeAll(async () => {
    for (const key of [
      'DATABASE_URL',
      'DATABASE_API_STATEMENT_TIMEOUT_MS',
      'CI_CHECK_MAX_CONCURRENCY',
      'CI_CHECK_STATEMENT_TIMEOUT_MS',
    ])
      saved[key] = process.env[key];
    process.env['DATABASE_URL'] = url;
    // The pool's own statement_timeout (15 s by default) is what bounds the advisory reads, which run outside a
    // transaction; a short one lets the test wait for it
    // It is also the ceiling of the check's own timeout (10 s by default): 5 s stays above the 300 / 700 ms set below.
    process.env['DATABASE_API_STATEMENT_TIMEOUT_MS'] = '5000';
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    projectA = await newTeam('capa');
    projectB = await newTeam('capb');
    ({ POST } = await import('@/app/api/ci/check/route'));
  });

  beforeEach(async () => {
    ciRateLimit.reset();
    // 8 slots: a team may hold 4 of them
    process.env['CI_CHECK_MAX_CONCURRENCY'] = '8';
    delete process.env['CI_CHECK_STATEMENT_TIMEOUT_MS'];
    await db.osvSyncRun.deleteMany({});
    await db.osvSyncRun.create({
      data: { ecosystem: 'npm', status: 'succeeded', finishedAt: new Date() },
    });
  });

  afterEach(() => {
    delete process.env['CI_CHECK_MAX_CONCURRENCY'];
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (db) {
      for (const id of teams) await db.team.delete({ where: { id } });
      await db.$disconnect();
    }
  });

  it('refuses a team its 5th concurrent check with 429 and Retry-After, while another team still gets a slot', async () => {
    const a = await Promise.all([1, 2, 3, 4, 5].map(() => issue(projectA)));
    const b = await issue(projectB);
    const before = await rejected();
    const unlock = await lockTable('component_sets');
    const running = a.slice(0, 4).map(t => send(t));
    await waitForInFlight(4);

    const fifth = await send(a[4]!);
    expect(fifth.status).toBe(429);
    expect(Number(fifth.headers.get('retry-after'))).toBe(5);
    expect(await fifth.json()).toEqual({ error: 'Too many requests' });
    expect(await rejected()).toBe(before + 1);
    // Refused before any database work: it did not take a slot
    expect(ciCheckInFlight()).toBe(4);

    const other = send(b);
    await waitForInFlight(5);
    await unlock();
    const finished = await Promise.all([...running, other]);
    expect(finished.map(r => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(ciCheckInFlight()).toBe(0);
    expect((await send(a[4]!)).status).toBe(200);
  });

  it('refuses beyond the whole instance limit', async () => {
    process.env['CI_CHECK_MAX_CONCURRENCY'] = '2'; // a team may hold 1
    const [a, b, c] = await Promise.all([
      issue(projectA),
      issue(projectB),
      issue(await newTeam('capc')),
    ]);
    const unlock = await lockTable('component_sets');
    const running = [send(a), send(b)];
    await waitForInFlight(2);

    expect((await send(c)).status).toBe(429);

    await unlock();
    expect((await Promise.all(running)).map(r => r.status)).toEqual([200, 200]);
  });

  it('does not count a check refused for capacity against the token (max 1: the refused request leaves its allowance alone)', async () => {
    process.env['CI_CHECK_MAX_CONCURRENCY'] = '1';
    const holder = await issue(projectA);
    const refused = await issue(projectA);
    const unlock = await lockTable('component_sets');
    const running = send(holder);
    await waitForInFlight(1);

    // 40 refusals: more than the 30 checks a token may make in a minute
    for (let i = 0; i < 40; i++) expect((await send(refused)).status).toBe(429);
    await unlock();
    expect((await running).status).toBe(200);

    // The token still has its whole allowance: 30 checks, none of them 429
    const statuses: number[] = [];
    for (let i = 0; i < 30; i++) statuses.push((await send(refused)).status);
    expect(statuses.every(s => s === 200)).toBe(true);
  }, 120_000);

  it('answers 503 when a statement runs past the statement timeout, and gives every slot back', async () => {
    process.env['CI_CHECK_STATEMENT_TIMEOUT_MS'] = '300';
    const tokens = await Promise.all([1, 2, 3, 4].map(() => issue(projectA)));
    const unlock = await lockTable('component_sets');
    const results = await Promise.all(tokens.map(t => send(t)));
    await unlock();

    expect(results.map(r => r.status)).toEqual([503, 503, 503, 503]);
    expect(await results[0]!.json()).toEqual({ error: 'Check timed out' });
    expect(ciCheckInFlight()).toBe(0);
    expect((await send(tokens[0]!)).status).toBe(200);
  });

  it('applies the pool statement timeout to the advisory reads (outside a transaction) and answers 503 in time', async () => {
    const token = await issue(projectA);
    const unlock = await lockTable('osv_affected_versions');
    const started = performance.now();
    const response = await send(token);
    const elapsed = performance.now() - started;
    await unlock();

    expect(response.status).toBe(503);
    // 5 s pool timeout (set in beforeAll), not the 15 s default and not a hang
    expect(elapsed).toBeGreaterThan(500);
    expect(elapsed).toBeLessThan(8_000);
    expect(ciCheckInFlight()).toBe(0);
  });

  it('answers 200 within seconds when the project lock is held elsewhere (lock_timeout of the findings transaction), and returns the slot', async () => {
    const token = await issue(projectA);
    const unlock = await lockProject(projectA);
    const started = performance.now();
    const response = await send(token);
    const elapsed = performance.now() - started;
    await unlock();

    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe('clean');
    // Waited for the lock for its 2 s lock_timeout, then answered (findings are made up for by the next check)
    expect(elapsed).toBeGreaterThan(1_500);
    expect(elapsed).toBeLessThan(4_000);
    expect(ciCheckInFlight()).toBe(0);
  });

  it('does not leave the timeouts on the pooled connection (SET LOCAL ends with the transaction)', async () => {
    const { prisma } = await import('@/app/lib/prisma');
    const settings = async () => {
      const seen = new Set<string>();
      for (let i = 0; i < 12; i++) {
        const [row] = await prisma.$queryRaw<
          Array<{ value: string }>
        >`SELECT current_setting('statement_timeout') || '/' || current_setting('lock_timeout') AS value`;
        seen.add(row!.value);
      }
      return [...seen];
    };
    const before = await settings();
    process.env['CI_CHECK_STATEMENT_TIMEOUT_MS'] = '700';
    expect((await send(await issue(projectA))).status).toBe(200);

    expect(await settings()).toEqual(before);
    expect(before.join()).not.toContain('700ms');
    expect(before.join()).not.toContain('/2s');
  });
});

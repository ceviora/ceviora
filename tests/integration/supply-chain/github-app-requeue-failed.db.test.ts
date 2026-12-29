// @vitest-environment node
/**
 * An installation whose check or listing keeps failing is listed after the ones that did not fail, so more than a few
 * dozen of them cannot keep the installations behind them from being listed, and its mark is not rewritten, so the
 * alert and the screen still see how long the list has been waited for (ADR-0026 section 3), against a real PostgreSQL.
 *
 * The setup is the same as in github-app-poll-blocked.db.test.ts: accepted as a copy (decision 01a23d4d, as for the
 * inbox db tests; a shared fixture is not allowed, decision 01a23c4b).
 *
 *   docker run -d --name sc-it-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=t -p 127.0.0.1:39778:5432 pgvector/pgvector:pg16
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-requeue-failed.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { GithubClient } from '@/app/lib/github-app/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';
import {
  INSTALLATIONS_PER_TICK,
  runTick,
} from '@/app/lib/github-app/sync-runner';
import {
  githubInstallationListOldestMarkAge,
  refreshGithubInstallationListMetrics,
} from '@/app/lib/supply-chain/metrics';
import { githubInstallationData } from '../../helpers/github-db-fixtures';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghq-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(7_000_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const SECOND = 1000;
const TICK = 60 * SECOND;

describe.skipIf(!url)('installations whose check keeps failing', () => {
  let db: PrismaClient;
  let seq = 0;
  let NOW: Date;
  const teamIds: string[] = [];
  /** The GitHub ids that the installation check was asked about. */
  let probed: string[] = [];
  /** Runs while GitHub "answers" the check of an installation (a webhook arriving in the meantime). */
  let duringProbe: ((githubId: string) => Promise<void>) | undefined;
  let failing: Set<string>;
  /** GitHub answers the token and the list too (an empty list), so a listing succeeds. */
  let recovered = false;

  const github = async (input: string | URL | Request) => {
    const asked = /\/app\/installations\/(\d+)$/.exec(String(input));
    if (recovered && /access_tokens$/.test(String(input)))
      return new Response(
        JSON.stringify({
          token: 'ghs_fake',
          expires_at: '2099-01-01T00:00:00Z',
        }),
        { status: 201 }
      );
    if (recovered && /\/installation\/repositories/.test(String(input)))
      return new Response(
        JSON.stringify({ total_count: 0, repositories: [] }),
        { status: 200 }
      );
    if (!asked) return new Response('{}', { status: 500 });
    probed.push(asked[1]!);
    await duringProbe?.(asked[1]!);
    return failing.has(asked[1]!)
      ? new Response('{}', { status: 500 })
      : new Response(
          JSON.stringify({
            id: Number(asked[1]),
            suspended_at: null,
            account: { id: 9_000_000_500 },
          }),
          { status: 200 }
        );
  };

  const makeDeps = (gate: RateLimitGate): SyncDeps => ({
    db,
    client: new GithubClient({ fetchImpl: github as typeof fetch }),
    signer: { sign: async () => 'c2ln' },
    appId: '12345',
    now: () => NOW,
    gate,
    check: vi.fn() as unknown as SyncDeps['check'],
  });

  const markedInstallation = async (markedAgoSeconds: number) => {
    const t = await db.team.create({
      data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}` },
    });
    teamIds.push(t.id);
    return db.githubInstallation.create({
      data: githubInstallationData(t.id, base + BigInt(++seq), {
        repositoriesSyncRequestedAt: new Date(
          NOW.getTime() - markedAgoSeconds * SECOND
        ),
      }),
    });
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    for (const level of ['debug', 'info', 'warn', 'error'] as const)
      vi.spyOn(IsomorphicLogger.prototype, level).mockImplementation(() => {});
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 6 });
  });
  afterAll(async () => {
    await db.githubInstallation.deleteMany({
      where: { teamId: { in: teamIds } },
    });
    await db.team.deleteMany({ where: { id: { in: teamIds } } });
    await db.$disconnect();
  });

  const reset = async () => {
    await db.githubInstallation.deleteMany();
    NOW = new Date();
    probed = [];
    duringProbe = undefined;
    failing = new Set();
    recovered = false;
  };

  it('lists an installation behind 65 that fail on their own, within a few ticks', async () => {
    await reset();
    for (let i = 0; i < 65; i++) {
      const stuck = await markedInstallation(90_000 - i);
      failing.add(String(stuck.githubInstallationId));
    }
    const waiting = await markedInstallation(10);
    const gate = new RateLimitGate(() => NOW);
    const deps = makeDeps(gate);
    for (let tick = 0; tick < 14; tick++) {
      await runTick(deps);
      NOW = new Date(NOW.getTime() + TICK);
    }
    expect(probed).toContain(String(waiting.githubInstallationId));
  });

  it.each(['check', 'listing'] as const)(
    'keeps the mark of an installation whose %s keeps failing, so the gauge passes 900 seconds within 2 hours',
    async step => {
      await reset();
      const stuck = await markedInstallation(20 * 60);
      // a failing check is a 500 on the installation; a failing listing is a check that passes and a token that is refused
      if (step === 'check') failing.add(String(stuck.githubInstallationId));
      const first = (
        await db.githubInstallation.findUniqueOrThrow({
          where: { id: stuck.id },
        })
      ).repositoriesSyncRequestedAt!;
      const gate = new RateLimitGate(() => NOW);
      const deps = makeDeps(gate);
      const start = NOW.getTime();
      for (let tick = 0; tick < 24; tick++) {
        await runTick(deps);
        NOW = new Date(NOW.getTime() + 5 * 60 * SECOND + SECOND);
      }
      // it was asked again after each pause, and failed each time
      expect(probed.length).toBeGreaterThanOrEqual(20);
      const after = await db.githubInstallation.findUniqueOrThrow({
        where: { id: stuck.id },
      });
      expect(after.repositoriesSyncRequestedAt?.getTime()).toBe(
        first.getTime()
      );
      await refreshGithubInstallationListMetrics(db, NOW);
      const [{ value }] = (await githubInstallationListOldestMarkAge.get())
        .values as [{ value: number }];
      expect(value).toBeGreaterThan(900);
      expect(value).toBeGreaterThanOrEqual(
        (NOW.getTime() - first.getTime()) / SECOND - 1
      );
      expect(NOW.getTime()).toBeGreaterThan(start + 2 * 60 * 60 * SECOND);
    }
  );

  it('records an installation whose check or listing failed, keeps its mark, and forgets it after a success', async () => {
    await reset();
    const stuck = await markedInstallation(5000);
    failing.add(String(stuck.githubInstallationId));
    // the check of this one passes and the listing then fails (the fake answers 500 to it)
    const other = await markedInstallation(100);
    const gate = new RateLimitGate(() => NOW);
    await runTick(makeDeps(gate));
    expect(gate.failingInstallations().sort()).toEqual(
      [stuck.id, other.id].sort()
    );
    const marks = await db.githubInstallation.findMany({
      where: { id: { in: [stuck.id, other.id] } },
      select: { id: true, repositoriesSyncRequestedAt: true },
    });
    expect(marks.every(m => m.repositoriesSyncRequestedAt !== null)).toBe(true);

    // GitHub answers the check again: the one that was found is listed, so it is forgotten (the mark is cleared)
    failing.clear();
    recovered = true;
    NOW = new Date(NOW.getTime() + 6 * 60 * SECOND);
    await runTick(makeDeps(gate));
    expect(gate.failingInstallations()).toEqual([]);
  });

  it('forgets a failing installation whose mark is gone, and lists it in the order of its marks when a mark comes again', async () => {
    await reset();
    const stuck = await markedInstallation(300);
    failing.add(String(stuck.githubInstallationId));
    const gate = new RateLimitGate(() => NOW);
    await runTick(makeDeps(gate));
    expect(gate.failingInstallations()).toEqual([stuck.id]);

    // another process listed it and cleared the mark; the pause is over
    await db.githubInstallation.update({
      where: { id: stuck.id },
      data: { repositoriesSyncRequestedAt: null },
    });
    NOW = new Date(NOW.getTime() + 6 * 60 * SECOND);
    await runTick(makeDeps(gate));
    expect(gate.failingInstallations()).toEqual([]);

    // a new mark: it is not behind the installations that did not fail (its mark is the older one)
    failing.clear();
    recovered = true;
    probed = [];
    await db.githubInstallation.update({
      where: { id: stuck.id },
      data: {
        repositoriesSyncRequestedAt: new Date(NOW.getTime() - 300 * SECOND),
      },
    });
    const later = await markedInstallation(100);
    await runTick(makeDeps(gate));
    expect(probed).toEqual([
      String(stuck.githubInstallationId),
      String(later.githubInstallationId),
    ]);
  });

  it('lists a failing installation only when the installations that did not fail leave room', async () => {
    await reset();
    const stuck = await markedInstallation(5000);
    failing.add(String(stuck.githubInstallationId));
    const gate = new RateLimitGate(() => NOW);
    await runTick(makeDeps(gate));
    expect(gate.failingInstallations()).toEqual([stuck.id]);

    // the pause is over, and 10 installations that did not fail are waiting
    NOW = new Date(NOW.getTime() + 6 * 60 * SECOND);
    recovered = true;
    probed = [];
    for (let i = 0; i < INSTALLATIONS_PER_TICK; i++)
      await markedInstallation(100 - i);
    await runTick(makeDeps(gate));
    expect(probed).toHaveLength(INSTALLATIONS_PER_TICK);
    expect(probed).not.toContain(String(stuck.githubInstallationId));

    // with room (those 10 are done), it is tried
    probed = [];
    await runTick(makeDeps(gate));
    expect(probed).toEqual([String(stuck.githubInstallationId)]);
  });

  it('checks 10 installations when 9 did not fail and 3 failing ones wait out their pause: one of them is a failing one', async () => {
    await reset();
    const stuck = [];
    for (let i = 0; i < 3; i++) {
      const s = await markedInstallation(90_000 - i);
      failing.add(String(s.githubInstallationId));
      stuck.push(String(s.githubInstallationId));
    }
    const gate = new RateLimitGate(() => NOW);
    await runTick(makeDeps(gate));
    expect(gate.failingInstallations()).toHaveLength(3);

    // the pause is over; 9 installations that did not fail are waiting
    NOW = new Date(NOW.getTime() + 6 * 60 * SECOND);
    probed = [];
    for (let i = 0; i < INSTALLATIONS_PER_TICK - 1; i++)
      await markedInstallation(100 - i);
    await runTick(makeDeps(gate));
    expect(probed).toHaveLength(INSTALLATIONS_PER_TICK);
    expect(probed.filter(id => stuck.includes(id))).toHaveLength(1);
  });
});

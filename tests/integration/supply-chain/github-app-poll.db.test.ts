// @vitest-environment node
/**
 * The opt-in poll of the GitHub App sync (ADR-0026 section 3) against a real PostgreSQL. GitHub is a `fetch` that answers
 * from memory and writes down each request it got (method and path); the real `GithubClient`, its allowlist, `runTick`,
 * the sync of a repository and the check are the ones the worker runs.
 *
 *   docker run -d --name sc-it-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=t -p 127.0.0.1:39778:5432 pgvector/pgvector:pg16
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-poll.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { GithubApiError, GithubClient } from '@/app/lib/github-app/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';
import { syncRepository } from '@/app/lib/github-app/repo-sync';
import {
  POLL_REPOSITORIES_PER_ROUND,
  REPOSITORIES_PER_TICK,
  runTick,
} from '@/app/lib/github-app/sync-runner';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(7_000_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const hex = (n: number | bigint) => BigInt(n).toString(16).padStart(40, '0');
const INTERVAL = 60_000;
/** The comment that the poll's candidate query carries: a test tells it from the pickup's by it. */
const POLL_QUERY_MARK = 'github-app-poll-mark';
const SECOND = 1000;

const LOCKFILE = `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      a1:\n        specifier: ^1.0.0\n        version: 1.0.0\n\npackages:\n\n  a1@1.0.0:\n    resolution: {integrity: sha512-x}\n\nsnapshots:\n\n  a1@1.0.0: {}\n`;
const lockSha = (head: number) => hex(head + 700_000);

interface World {
  head: number;
  /** No lockfile in the root tree. */
  noLockfile?: boolean;
  /** `.github` is in the root tree and its listing is cut (a check that can only be partial). */
  github?: boolean;
  /** GitHub no longer knows the repository. */
  gone?: boolean;
  /** The lockfile is the one of this head (a push that does not touch the lockfile keeps it). */
  lockHead?: number;
}

describe.skipIf(!url)('GitHub App poll against PostgreSQL', () => {
  let db: PrismaClient;
  let seq = 0;
  let userId: string;
  let NOW: Date;
  let check: ReturnType<typeof vi.fn>;
  const teamIds: string[] = [];
  const worlds = new Map<bigint, World>();
  /** Every request GitHub got, as `METHOD /path?query`. */
  const asked: string[] = [];
  const logged: Array<{ level: string; text: string }> = [];

  const reply = (status: number, body?: unknown, raw?: string) =>
    new Response(raw ?? (body === undefined ? null : JSON.stringify(body)), {
      status,
    });
  const fakeGithub = async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = `${u.pathname}${u.search}`;
    asked.push(`${method} ${path}`);
    if (/^\/app\/installations\/\d+\/access_tokens$/.test(path))
      return reply(201, {
        token: 'ghs_fake',
        expires_at: '2099-01-01T00:00:00Z',
      });
    const repo = /^\/repositories\/(\d+)(\/.*)?$/.exec(u.pathname);
    const world = repo ? worlds.get(BigInt(repo[1]!)) : undefined;
    if (!repo || !world || world.gone)
      return reply(404, { message: 'Not Found' });
    const rest = repo[2] ?? '';
    if (rest === '')
      return reply(200, {
        full_name: `octo-org/r${repo[1]}`,
        private: true,
        default_branch: 'main',
      });
    if (rest === '/git/ref/heads/main')
      return reply(200, { object: { sha: hex(world.head) } });
    if (rest.startsWith('/git/trees/') && u.search === '?recursive=1')
      return reply(200, {
        truncated: true,
        tree: [
          { path: 'workflows/ci.yml', type: 'blob', sha: hex(5), size: 20 },
        ],
      });
    if (rest.startsWith('/git/trees/'))
      return reply(200, {
        truncated: false,
        tree: [
          ...(world.noLockfile
            ? []
            : [
                {
                  path: 'pnpm-lock.yaml',
                  type: 'blob',
                  sha: lockSha(world.lockHead ?? world.head),
                  size: LOCKFILE.length,
                },
              ]),
          { path: 'src', type: 'tree', sha: hex(1) },
          ...(world.github
            ? [{ path: '.github', type: 'tree', sha: hex(2) }]
            : []),
        ],
      });
    if (rest.startsWith('/git/blobs/'))
      return reply(
        200,
        undefined,
        rest.endsWith(hex(5)) ? 'on: push\n' : LOCKFILE
      );
    throw new Error(`unexpected request ${method} ${path}`);
  };

  const makeDeps = (extra: Partial<SyncDeps> = {}): SyncDeps => ({
    db,
    client: new GithubClient({ fetchImpl: fakeGithub as typeof fetch }),
    signer: { sign: async () => 'c2ln' },
    appId: '12345',
    now: () => NOW,
    gate: new RateLimitGate(() => NOW),
    check: check as unknown as SyncDeps['check'],
    ...extra,
  });
  /** One tick: what it did and the requests it made. */
  const tick = async (
    extra: Partial<SyncDeps> = {},
    deps = makeDeps(extra)
  ) => {
    const before = asked.length;
    const result = await runTick(deps);
    return { result, asked: asked.slice(before) };
  };
  /** The installation is under its own (primary) limit for the next 10 minutes. */
  const limitPrimary = (
    deps: SyncDeps,
    inst: { githubInstallationId: bigint }
  ) =>
    deps.gate.record(
      inst.githubInstallationId,
      new GithubApiError('rate-limited', 403, {
        limit: 'primary',
        retryAfterMs: 600_000,
      })
    );
  const polled = (extra: Partial<SyncDeps> = {}) =>
    tick({ pollIntervalMs: INTERVAL, ...extra });

  const team = async (extra: Record<string, unknown> = {}) => {
    const t = await db.team.create({
      data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}`, ...extra },
    });
    teamIds.push(t.id);
    return t;
  };
  const installation = (teamId: string, extra: Record<string, unknown> = {}) =>
    db.githubInstallation.create({
      data: githubInstallationData(teamId, base + BigInt(++seq), {
        boundById: userId,
        ...extra,
      }),
    });
  /** A repository that was last checked `ageSeconds` ago, in `ok` (the head and lockfile it has are the world's), no mark. */
  const repo = async (
    inst: { id: string; teamId: string },
    options: {
      ageSeconds?: number;
      world?: World;
      row?: Record<string, unknown>;
      projectExtra?: Record<string, unknown>;
    } = {}
  ) => {
    const ghId = base + 100_000n + BigInt(++seq);
    const world = options.world ?? { head: 100 };
    worlds.set(ghId, world);
    const project = await db.supplyChainProject.create({
      data: {
        teamId: inst.teamId,
        name: `o/r${ghId}`,
        slug: `p-${ghId}-${seq}`,
        ...options.projectExtra,
      },
    });
    const created = await db.githubRepository.create({
      data: githubRepositoryData(inst.id, ghId, {
        fullName: `octo-org/r${ghId}`,
        projectId: project.id,
        syncRequestedAt: new Date(NOW.getTime() - SECOND),
      }),
    });
    // The first check is a real one (it leaves the head's record that a later check of the same head touches), and
    // then the row is put as the test needs it
    await syncRepository(makeDeps(), created.id);
    return db.githubRepository.update({
      where: { id: created.id },
      data: {
        syncRequestedAt: null,
        requestedSha: null,
        lastSyncedAt: new Date(
          NOW.getTime() - (options.ageSeconds ?? 600) * SECOND
        ),
        ...options.row,
      },
    });
  };
  const reload = (id: string) =>
    db.githubRepository.findUniqueOrThrow({ where: { id } });
  const worldOf = (r: { githubRepositoryId: bigint }) =>
    worlds.get(r.githubRepositoryId)!;
  /** `kind` of each request: what the poll is allowed to cost. */
  const kinds = (requests: string[]) =>
    requests.map(r =>
      r
        .replace(/^(\w+) \/app\/installations\/\d+\/access_tokens$/, 'token')
        .replace(/^GET \/repositories\/\d+$/, 'repo')
        .replace(/^GET \/repositories\/\d+\/git\/ref\/.*$/, 'ref')
        .replace(
          /^GET \/repositories\/\d+\/git\/trees\/\w+\?recursive=1$/,
          'github-tree'
        )
        .replace(/^GET \/repositories\/\d+\/git\/trees\/\w+$/, 'tree')
        .replace(/^GET \/repositories\/\d+\/git\/blobs\/\w+$/, 'blob')
    );
  const tokensFor = (requests: string[]) =>
    requests
      .map(
        r => /^POST \/app\/installations\/(\d+)\/access_tokens$/.exec(r)?.[1]
      )
      .filter((id): id is string => id !== undefined);
  /** Clear every mark, so that the round under test sees only the rows it made. */
  const fresh = async () => {
    await db.githubInstallation.deleteMany();
    NOW = new Date();
    worlds.clear();
    asked.length = 0;
    logged.length = 0;
    check.mockClear();
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    for (const level of ['debug', 'info', 'warn', 'error'] as const)
      vi.spyOn(IsomorphicLogger.prototype, level).mockImplementation(
        (...args: unknown[]) => {
          logged.push({
            level,
            text: args
              .map(a => (typeof a === 'string' ? a : JSON.stringify(a)))
              .join(' '),
          });
        }
      );
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 12 });
    const { runCheck } = await import('@/app/lib/supply-chain/check-service');
    check = vi.fn(runCheck);
    const queue = await import('@/app/lib/supply-chain/notify-queue');
    queue.setNotifyQueueForTesting({ add: (async () => undefined) as never });
    userId = (
      await db.user.create({
        data: {
          email: `${tag}@example.test`,
          passwordHash: 'x',
          name: 'binder',
        },
      })
    ).id;
  });
  afterAll(async () => {
    await db.githubInstallation.deleteMany({
      where: { teamId: { in: teamIds } },
    });
    await db.supplyChainProject.deleteMany({
      where: { teamId: { in: teamIds } },
    });
    await db.team.deleteMany({ where: { id: { in: teamIds } } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  });

  describe('off', () => {
    it.each([undefined, 0])(
      'marks nothing and asks GitHub for nothing (pollIntervalMs %j)',
      async interval => {
        await fresh();
        const inst = await installation((await team()).id);
        const r = await repo(inst, { ageSeconds: 86_400 });
        const { result, asked: requests } = await tick(
          interval === undefined ? {} : { pollIntervalMs: interval }
        );
        expect(result).toEqual({ installations: 0, repositories: [] });
        expect(requests).toEqual([]);
        expect((await reload(r.id)).syncRequestedAt).toBeNull();
      }
    );
  });

  describe('on', () => {
    it('costs 3 requests when the head is the one it has, clears its own mark and moves lastSyncedAt', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const r = await repo(inst);
      const { result, asked: requests } = await polled();
      expect(result.repositories).toEqual(['unchanged']);
      expect(kinds(requests)).toEqual(['token', 'repo', 'ref']);
      expect(requests[0]).toBe(
        `POST /app/installations/${inst.githubInstallationId}/access_tokens`
      );
      const after = await reload(r.id);
      expect(after.syncRequestedAt).toBeNull();
      expect(after.requestedSha).toBeNull();
      expect(after.lastSyncedAt).toEqual(NOW);
      expect(after.syncStatus).toBe('ok');
    });

    it('checks a repository that has a new head in the same tick, and says so without a name', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const r = await repo(inst);
      worldOf(r).head = 101;
      check.mockClear();
      const { result } = await polled();
      expect(result.repositories).toEqual(['synced']);
      expect((await reload(r.id)).lastSyncedSha).toBe(hex(101));
      expect(check).toHaveBeenCalledTimes(1);
      const found = logged.filter(l =>
        l.text.includes('poll found a new head')
      );
      expect(found).toHaveLength(1);
      expect(found[0]!.level).toBe('info');
      expect(found[0]!.text).toContain(String(r.githubRepositoryId));
      expect(found[0]!.text).not.toContain('octo-org');
    });

    it('says it for a head that moved without the lockfile, and not for a check that found the same head', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const moved = await repo(inst, { ageSeconds: 700 });
      const same = await repo(inst, { ageSeconds: 600 });
      Object.assign(worldOf(moved), { head: 101, lockHead: 100 });
      await polled();
      const found = logged.filter(l =>
        l.text.includes('poll found a new head')
      );
      expect(found).toHaveLength(1);
      expect(found[0]!.text).toContain(String(moved.githubRepositoryId));
      expect(found[0]!.text).not.toContain(String(same.githubRepositoryId));
      expect((await reload(moved.id)).lastSyncedSha).toBe(hex(101));
    });

    it('does not say a new head was found for a repository whose head is the same', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      await repo(inst);
      await polled();
      expect(logged.filter(l => l.text.includes('poll found'))).toEqual([]);
    });

    it('takes a repository without a lockfile for 4 requests and never reads a blob', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const r = await repo(inst, { world: { head: 100, noLockfile: true } });
      const { result, asked: requests } = await polled();
      expect(result.repositories).toEqual(['failed']);
      expect(kinds(requests)).toEqual(['token', 'repo', 'ref', 'tree']);
      expect((await reload(r.id)).syncStatus).toBe('no-lockfile');
    });
  });

  describe('the interval', () => {
    it('leaves a repository checked within the interval (less 30 seconds) alone, and takes it once it is older', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const inside = await repo(inst, { ageSeconds: 29 });
      const outside = await repo(inst, { ageSeconds: 31 });
      const { result } = await polled();
      expect(result.repositories).toHaveLength(1);
      expect((await reload(inside.id)).lastSyncedAt).not.toEqual(NOW);
      expect((await reload(outside.id)).lastSyncedAt).toEqual(NOW);
      // The clock moves on and the one that was inside is now due
      NOW = new Date(NOW.getTime() + 2 * SECOND);
      expect((await polled()).result.repositories).toHaveLength(1);
      expect((await reload(inside.id)).lastSyncedAt).toEqual(NOW);
    });

    it('leaves a repository checked exactly the interval less 30 seconds ago alone (the bound is strict)', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const edge = await repo(inst, { ageSeconds: 30 });
      const { asked: requests } = await polled();
      expect(requests).toEqual([]);
      expect((await reload(edge.id)).lastSyncedAt).toEqual(
        new Date(NOW.getTime() - 30 * SECOND)
      );
    });

    it('takes the same repository on two ticks in a row, a minute apart (60000 is every minute, not every other)', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const r = await repo(inst);
      expect((await polled()).result.repositories).toEqual(['unchanged']);
      NOW = new Date(NOW.getTime() + 60 * SECOND);
      expect((await polled()).result.repositories).toEqual(['unchanged']);
      NOW = new Date(NOW.getTime() + 60 * SECOND);
      expect((await polled()).result.repositories).toEqual(['unchanged']);
      expect((await reload(r.id)).lastSyncedAt).toEqual(NOW);
    });

    it('waits a longer interval out', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      await repo(inst, { ageSeconds: 600 });
      const hour = { pollIntervalMs: 3_600_000 };
      expect((await tick(hour)).asked).toEqual([]);
      NOW = new Date(NOW.getTime() + 3_000 * SECOND);
      expect((await tick(hour)).result.repositories).toEqual(['unchanged']);
    });
  });

  describe('how many, and in which order', () => {
    it('takes the oldest 5 of 7 due repositories, then the other 2 on the next tick', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const rows = [];
      for (let i = 0; i < 7; i++)
        rows.push(await repo(inst, { ageSeconds: 1_000 + i }));
      // rows[6] is the oldest
      const first = await polled();
      expect(first.result.repositories).toHaveLength(
        POLL_REPOSITORIES_PER_ROUND
      );
      const checkedNow = async () =>
        (await Promise.all(rows.map(r => reload(r.id)))).map(
          r => r.lastSyncedAt!.getTime() === NOW.getTime()
        );
      expect(await checkedNow()).toEqual([
        false,
        false,
        true,
        true,
        true,
        true,
        true,
      ]);
      expect(tokensFor(first.asked)).toHaveLength(POLL_REPOSITORIES_PER_ROUND);
      const second = await polled();
      expect(second.result.repositories).toHaveLength(2);
      expect(await checkedNow()).toEqual(Array(7).fill(true));
    });

    /** `marks` repositories with a mark, and 3 that are due (the oldest is the last); one tick with the poll on. */
    const withMarks = async (marks: number) => {
      await fresh();
      const inst = await installation((await team()).id);
      // One at a time: every check holds a connection for its lock
      const due = [];
      for (let i = 0; i < 3; i++)
        due.push(await repo(inst, { ageSeconds: 1_000 + i }));
      for (let i = 0; i < marks; i++)
        await repo(inst, {
          ageSeconds: 30,
          row: {
            syncRequestedAt: new Date(NOW.getTime() - (marks - i) * SECOND),
          },
        });
      const { result } = await polled();
      const checked = (await Promise.all(due.map(r => reload(r.id)))).map(
        r => r.lastSyncedAt!.getTime() === NOW.getTime()
      );
      return { result, checked };
    };

    it('adds nothing while 20 marks wait', async () => {
      const { result, checked } = await withMarks(REPOSITORIES_PER_TICK);
      expect(result.repositories).toHaveLength(REPOSITORIES_PER_TICK);
      expect(checked).toEqual([false, false, false]);
    });

    it('adds only the room that is left when 18 marks wait (the oldest two)', async () => {
      const { result, checked } = await withMarks(18);
      expect(result.repositories).toHaveLength(REPOSITORIES_PER_TICK);
      expect(checked).toEqual([false, true, true]);
    });

    it('leaves the mark of a push as it is, and checks it', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const pushed = await repo(inst, {
        ageSeconds: 30,
        row: {
          syncRequestedAt: new Date(NOW.getTime() - SECOND),
          requestedSha: hex(101),
        },
      });
      worldOf(pushed).head = 101;
      const due = await repo(inst, { ageSeconds: 600 });
      const { result } = await polled();
      expect([...result.repositories].sort()).toEqual(['synced', 'unchanged']);
      const after = await reload(pushed.id);
      expect(after.lastSyncedSha).toBe(hex(101));
      expect(after.syncRequestedAt).toBeNull();
      expect((await reload(due.id)).lastSyncedAt).toEqual(NOW);
    });
  });

  describe('which repositories', () => {
    it.each([
      'unsupported-lockfile',
      'too-large',
      'error',
      'forbidden',
      'not-found',
      'pending',
    ])('does not take a repository in %s', async status => {
      await fresh();
      const inst = await installation((await team()).id);
      const r = await repo(inst, { row: { syncStatus: status } });
      const { asked: requests } = await polled();
      expect(requests).toEqual([]);
      expect((await reload(r.id)).syncRequestedAt).toBeNull();
    });

    it('does not take one that has a mark already (a push or the daily mark is the sync that follows)', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const mark = new Date(NOW.getTime() - 60 * SECOND);
      // A failure that waits out its 10 minutes: the pickup leaves it, and the poll must not move its mark
      const r = await repo(inst, {
        ageSeconds: 30,
        row: { syncRequestedAt: mark, syncStatus: 'error' },
      });
      const { asked: requests } = await polled();
      expect(requests).toEqual([]);
      expect((await reload(r.id)).syncRequestedAt).toEqual(mark);
    });

    it.each([
      ['a repository that is switched off', 'repo'],
      ['an installation that is suspended', 'suspended'],
      ['an installation that is removed', 'removed'],
      ['a project that is deleted', 'project'],
      ['a team that is stopped', 'team'],
    ])('does not take %s', async (_name, what) => {
      await fresh();
      const t = await team(what === 'team' ? { isActive: false } : {});
      const inst = await installation(t.id, {
        ...(what === 'suspended' ? { suspendedAt: NOW } : {}),
        ...(what === 'removed' ? { removedAt: NOW } : {}),
      });
      const r = await repo(inst, {
        row: what === 'repo' ? { enabled: false } : {},
        projectExtra: what === 'project' ? { deletedAt: NOW } : {},
      });
      const { asked: requests } = await polled();
      expect(requests).toEqual([]);
      expect((await reload(r.id)).syncRequestedAt).toBeNull();
    });

    it('leaves an installation that is under its own limit alone and takes the others', async () => {
      await fresh();
      const limited = await installation((await team()).id);
      const free = await installation((await team()).id);
      const blocked = await repo(limited);
      const open = await repo(free);
      const deps = makeDeps({ pollIntervalMs: INTERVAL });
      limitPrimary(deps, limited);
      const { asked: requests } = await tick({}, deps);
      expect(tokensFor(requests)).toEqual([String(free.githubInstallationId)]);
      expect((await reload(blocked.id)).syncRequestedAt).toBeNull();
      expect((await reload(open.id)).lastSyncedAt).toEqual(NOW);
    });

    it('asks nothing while GitHub has asked everyone to slow down', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const r = await repo(inst);
      const deps = makeDeps({ pollIntervalMs: INTERVAL });
      deps.gate.record(
        inst.githubInstallationId,
        new GithubApiError('rate-limited', 403, {
          limit: 'secondary',
          retryAfterMs: 600_000,
        })
      );
      const { result, asked: requests } = await tick({}, deps);
      expect(result.repositories).toEqual(['paused']);
      expect(requests).toEqual([]);
      expect((await reload(r.id)).syncRequestedAt).toBeNull();
    });
  });

  describe('after a failure', () => {
    it('does not take a repository again on the next tick when its check ended in not-found', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const r = await repo(inst);
      worldOf(r).gone = true;
      const first = await polled();
      expect(first.result.repositories).toEqual(['failed']);
      expect((await reload(r.id)).syncStatus).toBe('not-found');
      NOW = new Date(NOW.getTime() + 60 * SECOND);
      const second = await polled();
      expect(second.asked).toEqual([]);
      expect(second.result.repositories).toEqual([]);
    });
  });

  describe('the check of the workflows', () => {
    it('does not read .github again on a poll while the last check of this head was partial', async () => {
      await fresh();
      const inst = await installation((await team()).id, {
        workflowScanEnabledAt: NOW,
      });
      const r = await repo(inst, {
        world: { head: 100, github: true },
        row: { syncRequestedAt: NOW, workflowScanStatus: 'pending' },
      });
      // The first check is an ordinary one (a mark): it lists .github, and the listing is cut
      const first = await tick({ workflowScan: true });
      expect(kinds(first.asked)).toContain('github-tree');
      const stored = await reload(r.id);
      expect(stored.workflowScanStatus).toBe('partial');
      expect(stored.syncRequestedAt).toBeNull();

      for (let i = 1; i <= 2; i++) {
        NOW = new Date(NOW.getTime() + 60 * SECOND);
        const poll = await polled({ workflowScan: true });
        expect(poll.result.repositories).toEqual(['unchanged']);
        expect(kinds(poll.asked)).toEqual(['token', 'repo', 'ref', 'tree']);
        expect((await reload(r.id)).workflowScanStatus).toBe('partial');
      }
    });
  });

  describe('installations under a limit', () => {
    it('do not hold the front of the line: a repository of another installation is marked past 25 of theirs', async () => {
      await fresh();
      const limited = await installation((await team()).id);
      const free = await installation((await team()).id);
      // Never checked (their installation is under a limit), so they are rows only; older than the free one
      for (let i = 0; i < 26; i++) {
        const ghId = base + 200_000n + BigInt(++seq);
        const project = await db.supplyChainProject.create({
          data: { teamId: limited.teamId, name: `l${ghId}`, slug: `l-${ghId}` },
        });
        await db.githubRepository.create({
          data: githubRepositoryData(limited.id, ghId, {
            fullName: `octo-org/l${ghId}`,
            projectId: project.id,
            syncStatus: 'ok',
            lastSyncedSha: hex(100),
            lastLockfileSha: lockSha(100),
            lastSyncedAt: new Date(NOW.getTime() - 5_000 * SECOND - i),
          }),
        });
      }
      const open = await repo(free, { ageSeconds: 600 });
      const deps = makeDeps({ pollIntervalMs: INTERVAL });
      limitPrimary(deps, limited);
      const { asked: requests } = await tick({}, deps);
      expect(tokensFor(requests)).toEqual([String(free.githubInstallationId)]);
      expect((await reload(open.id)).lastSyncedAt).toEqual(NOW);
      expect(
        await db.githubRepository.count({
          where: { installationId: limited.id, syncRequestedAt: { not: null } },
        })
      ).toBe(0);
    });
  });

  describe('a change in between the choice and the mark', () => {
    /** The database, with `change` run right after the poll's candidate query returned. */
    const changingAfterChoice = (change: () => Promise<unknown>) =>
      new Proxy(db, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (property === '$queryRaw')
            return async (...args: unknown[]) => {
              const rows = await (
                value as (...a: unknown[]) => Promise<unknown>
              ).apply(target, args);
              if (
                (args[0] as TemplateStringsArray)
                  .join?.('')
                  .includes(POLL_QUERY_MARK)
              )
                await change();
              return rows;
            };
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as PrismaClient;

    it('a push keeps its mark and its requestedSha', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const r = await repo(inst, { ageSeconds: 600 });
      const pushMark = new Date(NOW.getTime() - SECOND);
      const racing = changingAfterChoice(() =>
        db.githubRepository.update({
          where: { id: r.id },
          data: { syncRequestedAt: pushMark, requestedSha: hex(101) },
        })
      );
      const { result, asked: requests } = await tick(
        {},
        makeDeps({ pollIntervalMs: INTERVAL, db: racing })
      );
      // Not queued by the poll (the mark was not its to set), and what the push wrote is untouched
      expect(requests).toEqual([]);
      expect(result.repositories).toEqual([]);
      const after = await reload(r.id);
      expect(after.syncRequestedAt).toEqual(pushMark);
      expect(after.requestedSha).toBe(hex(101));
    });

    it('a repository that is switched off is not marked', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const r = await repo(inst, { ageSeconds: 600 });
      const racing = changingAfterChoice(() =>
        db.githubRepository.update({
          where: { id: r.id },
          data: { enabled: false },
        })
      );
      const { result } = await tick(
        {},
        makeDeps({ pollIntervalMs: INTERVAL, db: racing })
      );
      expect(result.repositories).toEqual([]);
      expect((await reload(r.id)).syncRequestedAt).toBeNull();
    });
  });

  describe('a mark that waits', () => {
    it('does not use up the room of the poll: 5 older repositories that wait do not keep a due one from being taken', async () => {
      await fresh();
      const inst = await installation((await team()).id, {
        workflowScanEnabledAt: NOW,
      });
      for (let i = 0; i < 5; i++)
        await repo(inst, {
          ageSeconds: 500 + i,
          row: {
            syncRequestedAt: new Date(NOW.getTime() - 900 * SECOND),
            workflowScanStatus: 'partial',
          },
        });
      const due = await repo(inst, { ageSeconds: 100 });
      await polled({ workflowScan: true });
      expect((await reload(due.id)).lastSyncedAt).toEqual(NOW);
    });

    it('is not taken or moved: a partial workflow check keeps its mark and the pickup leaves it for 10 minutes', async () => {
      await fresh();
      const inst = await installation((await team()).id, {
        workflowScanEnabledAt: NOW,
      });
      const mark = new Date(NOW.getTime() - 60 * SECOND);
      const r = await repo(inst, {
        ageSeconds: 31,
        row: { syncRequestedAt: mark, workflowScanStatus: 'partial' },
      });
      const { result, asked: requests } = await polled({ workflowScan: true });
      expect(requests).toEqual([]);
      expect(result.repositories).toEqual([]);
      expect((await reload(r.id)).syncRequestedAt).toEqual(mark);
    });
  });

  describe('a failure to read the heads after the syncs', () => {
    it('is logged as a warning, and the sync that was made stands', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const r = await repo(inst, { ageSeconds: 600 });
      Object.assign(worldOf(r), { head: 101 });
      const failing = new Proxy(db, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (property !== 'githubRepository')
            return typeof value === 'function' ? value.bind(target) : value;
          return new Proxy(value as object, {
            get(delegate, method) {
              const member = Reflect.get(delegate, method, delegate);
              if (method !== 'findMany')
                return typeof member === 'function'
                  ? member.bind(delegate)
                  : member;
              return (args?: { select?: Record<string, boolean> }) =>
                JSON.stringify(args?.select) ===
                JSON.stringify({ id: true, lastSyncedSha: true })
                  ? Promise.reject(new Error('the heads could not be read'))
                  : (member as (a?: unknown) => unknown).call(delegate, args);
            },
          });
        },
      }) as PrismaClient;
      const { result } = await tick(
        {},
        makeDeps({ pollIntervalMs: INTERVAL, db: failing })
      );
      expect(result.repositories).toEqual(['synced']);
      expect((await reload(r.id)).lastSyncedSha).toBe(hex(101));
      const warned = logged.filter(
        l => l.level === 'warn' && l.text.includes('could not read the heads')
      );
      expect(warned).toHaveLength(1);
      expect(warned[0]!.text).not.toContain('the heads could not be read');
      expect(logged.filter(l => l.text.includes('found a new head'))).toEqual(
        []
      );
    });
  });

  describe('a failure of the mark', () => {
    it('is logged, adds nothing, and the marks that exist are still checked', async () => {
      await fresh();
      const inst = await installation((await team()).id);
      const marked = await repo(inst, {
        ageSeconds: 30,
        row: { syncRequestedAt: new Date(NOW.getTime() - SECOND) },
      });
      const due = await repo(inst, { ageSeconds: 600 });
      let queries = 0;
      const failing = new Proxy(db, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (property === '$queryRaw')
            return (...args: unknown[]) =>
              // the poll's candidate query carries POLL_QUERY_MARK
              (args[0] as TemplateStringsArray)
                .join?.('')
                .includes(POLL_QUERY_MARK) && ++queries
                ? Promise.reject(new Error('connection to the poll query lost'))
                : (value as (...a: unknown[]) => unknown).apply(target, args);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as PrismaClient;
      const { result } = await tick(
        {},
        makeDeps({ pollIntervalMs: INTERVAL, db: failing })
      );
      expect(queries).toBe(1);
      expect(result.repositories).toEqual(['unchanged']);
      const errors = logged.filter(
        l => l.level === 'error' && l.text.includes('poll mark failed')
      );
      expect(errors).toHaveLength(1);
      expect(errors[0]!.text).not.toContain(
        'connection to the poll query lost'
      );
      expect((await reload(marked.id)).syncRequestedAt).toBeNull();
      expect((await reload(due.id)).lastSyncedAt!.getTime()).not.toBe(
        NOW.getTime()
      );
    });
  });
});

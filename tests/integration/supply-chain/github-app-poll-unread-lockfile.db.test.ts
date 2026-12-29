// @vitest-environment node
/**
 * The opt-in poll (ADR-0026 section 3) takes a repository that is `unsupported-lockfile` by a name only (a Cargo.lock,
 * a go.sum: nothing was read), like one without a lockfile, and leaves out one whose lockfile was read and not
 * understood. GitHub is a `fetch` that answers from memory; the real client, `runTick` and the sync are the worker's.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://... pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-poll-unread-lockfile.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { GithubClient } from '@/app/lib/github-app/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';
import { syncRepository } from '@/app/lib/github-app/repo-sync';
import { runTick } from '@/app/lib/github-app/sync-runner';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghu-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(7_500_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const hex = (n: number | bigint) => BigInt(n).toString(16).padStart(40, '0');
const INTERVAL = 60_000;
const SECOND = 1000;
/** The fake GitHub's installation token (a placeholder, not a credential). */
const FAKE_INSTALLATION_TOKEN = ['ghs', 'fake'].join('_');

const LOCKFILE = `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      a1:\n        specifier: ^1.0.0\n        version: 1.0.0\n\npackages:\n\n  a1@1.0.0:\n    resolution: {integrity: sha512-x}\n\nsnapshots:\n\n  a1@1.0.0: {}\n`;

interface World {
  head: number;
  /** The root files besides `src`: names only (a blob each). */
  files: string[];
}

describe.skipIf(!url)(
  'GitHub App poll of a repository with an unread lockfile',
  () => {
    let db: PrismaClient;
    let seq = 0;
    let userId: string;
    let NOW: Date;
    let check: SyncDeps['check'];
    const teamIds: string[] = [];
    const worlds = new Map<bigint, World>();
    const asked: string[] = [];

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
          token: FAKE_INSTALLATION_TOKEN,
          expires_at: '2099-01-01T00:00:00Z',
        });
      const repo = /^\/repositories\/(\d+)(\/.*)?$/.exec(u.pathname);
      const world = repo ? worlds.get(BigInt(repo[1]!)) : undefined;
      if (!repo || !world) return reply(404, { message: 'Not Found' });
      const rest = repo[2] ?? '';
      if (rest === '')
        return reply(200, {
          full_name: `octo-org/r${repo[1]}`,
          private: true,
          default_branch: 'main',
        });
      if (rest === '/git/ref/heads/main')
        return reply(200, { object: { sha: hex(world.head) } });
      if (rest.startsWith('/git/trees/'))
        return reply(200, {
          truncated: false,
          tree: [
            ...world.files.map((name, i) => ({
              path: name,
              type: 'blob',
              sha: hex(world.head * 100 + i + 1),
              size: LOCKFILE.length,
            })),
            { path: 'src', type: 'tree', sha: hex(1) },
          ],
        });
      if (rest.startsWith('/git/blobs/'))
        return reply(200, undefined, LOCKFILE);
      throw new Error(`unexpected request ${method} ${path}`);
    };

    const makeDeps = (): SyncDeps => ({
      db,
      client: new GithubClient({ fetchImpl: fakeGithub as typeof fetch }),
      signer: { sign: async () => 'c2ln' },
      appId: '12345',
      now: () => NOW,
      gate: new RateLimitGate(() => NOW),
      check,
    });
    const kinds = (requests: string[]) =>
      requests.map(r =>
        r
          .replace(/^(\w+) \/app\/installations\/\d+\/access_tokens$/, 'token')
          .replace(/^GET \/repositories\/\d+$/, 'repo')
          .replace(/^GET \/repositories\/\d+\/git\/ref\/.*$/, 'ref')
          .replace(/^GET \/repositories\/\d+\/git\/trees\/\w+$/, 'tree')
          .replace(/^GET \/repositories\/\d+\/git\/blobs\/\w+$/, 'blob')
      );
    const polled = async () => {
      const before = asked.length;
      const result = await runTick({
        ...makeDeps(),
        pollIntervalMs: INTERVAL,
      });
      return { result, asked: asked.slice(before) };
    };
    const reload = (id: string) =>
      db.githubRepository.findUniqueOrThrow({ where: { id } });

    const setup = async (world: World) => {
      await db.githubInstallation.deleteMany();
      NOW = new Date();
      worlds.clear();
      asked.length = 0;
      const team = await db.team.create({
        data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}` },
      });
      teamIds.push(team.id);
      const inst = await db.githubInstallation.create({
        data: githubInstallationData(team.id, base + BigInt(++seq), {
          boundById: userId,
        }),
      });
      const ghId = base + 100_000n + BigInt(++seq);
      worlds.set(ghId, world);
      const project = await db.supplyChainProject.create({
        data: {
          teamId: team.id,
          name: `o/r${ghId}`,
          slug: `p-${ghId}-${seq}`,
        },
      });
      const created = await db.githubRepository.create({
        data: githubRepositoryData(inst.id, ghId, {
          fullName: `octo-org/r${ghId}`,
          projectId: project.id,
          syncRequestedAt: new Date(NOW.getTime() - SECOND),
        }),
      });
      return created;
    };
    /** The repository was last checked ten minutes ago and has no mark: the poll's to take. */
    const age = (id: string) =>
      db.githubRepository.update({
        where: { id },
        data: {
          syncRequestedAt: null,
          requestedSha: null,
          lastSyncedAt: new Date(NOW.getTime() - 600 * SECOND),
        },
      });

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      for (const level of ['debug', 'info', 'warn', 'error'] as const)
        vi.spyOn(IsomorphicLogger.prototype, level).mockImplementation(
          () => undefined
        );
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 6 });
      const { runCheck } = await import('@/app/lib/supply-chain/check-service');
      check = runCheck as unknown as SyncDeps['check'];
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

    it.each([['Cargo.lock'], ['go.sum'], ['bun.lock']])(
      'takes a repository with only %s for 4 requests and never reads a blob',
      async name => {
        const r = await setup({ head: 100, files: [name] });
        await syncRepository(makeDeps(), r.id);
        const synced = await reload(r.id);
        expect(synced.syncStatus).toBe('unsupported-lockfile');
        expect(synced.lastLockfileSha).toBeNull();
        await age(r.id);
        const { result, asked: requests } = await polled();
        expect(result.repositories).toHaveLength(1);
        expect(kinds(requests)).toEqual(['token', 'repo', 'ref', 'tree']);
        const after = await reload(r.id);
        expect(after.syncStatus).toBe('unsupported-lockfile');
        expect(after.lastSyncedAt).toEqual(NOW);
      }
    );

    it('clears the lockfile sha of a repository whose pnpm lockfile gave way to a Cargo.lock, and then polls it', async () => {
      const world: World = { head: 100, files: ['pnpm-lock.yaml'] };
      const r = await setup(world);
      await syncRepository(makeDeps(), r.id);
      const first = await reload(r.id);
      expect(first.syncStatus).toBe('ok');
      expect(first.lastLockfileSha).not.toBeNull();

      world.head = 101;
      world.files = ['Cargo.lock'];
      await db.githubRepository.update({
        where: { id: r.id },
        data: { syncRequestedAt: new Date(NOW.getTime() - SECOND) },
      });
      await syncRepository(makeDeps(), r.id);
      const second = await reload(r.id);
      expect(second.syncStatus).toBe('unsupported-lockfile');
      expect(second.lastLockfileSha).toBeNull();

      await age(r.id);
      const { asked: requests } = await polled();
      expect(kinds(requests)).toEqual(['token', 'repo', 'ref', 'tree']);
    });

    it('leaves out an unsupported-lockfile repository whose lockfile was read (it keeps its sha)', async () => {
      const r = await setup({ head: 100, files: ['Cargo.lock'] });
      await syncRepository(makeDeps(), r.id);
      await db.githubRepository.update({
        where: { id: r.id },
        data: { lastLockfileSha: hex(42) },
      });
      await age(r.id);
      const { asked: requests } = await polled();
      expect(requests).toEqual([]);
      expect((await reload(r.id)).syncRequestedAt).toBeNull();
    });
  }
);

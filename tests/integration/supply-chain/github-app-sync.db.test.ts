// @vitest-environment node
/**
 * The GitHub App sync (ADR-0026 section 3, 4) against a real PostgreSQL, with a fake GitHub (no network): the repository
 * list and its projects, the sync of one repository and every status code, the conditions under which nothing is synced,
 * the marks that are cleared only when unchanged, the daily jobs, and the `CheckContext` of the App.
 *
 *   docker run -d --name sc-it-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=t -p 127.0.0.1:39778:5432 pgvector/pgvector:pg16
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-sync.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Prisma, PrismaClient } from '@/lib/generated/prisma/client';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { GithubApiError, type GithubClient } from '@/app/lib/github-app/client';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { REPOSITORY_LOCK_NAMESPACE } from '@/app/lib/github-app/deps';
import {
  MAX_REPOSITORIES_PER_INSTALLATION,
  reconcileInstallations,
  syncInstallationRepositories,
} from '@/app/lib/github-app/installation-sync';
import {
  REMOVED_RETENTION_MS,
  deleteExpiredInstallStates,
  markDailyReconcile,
  purgeRemovedInstallations,
} from '@/app/lib/github-app/maintenance';
import { syncRepository } from '@/app/lib/github-app/repo-sync';
import { runDaily, runTick } from '@/app/lib/github-app/sync-runner';
import { SYNC_STATUS } from '@/app/lib/github-app/sync-status';
import { issueToken } from '@/app/lib/supply-chain/management';

// A parse that the test makes slow or broken; unset, the real isolated parse runs
const parseOverride = vi.hoisted(() => ({
  result: null as null | { ok: false; reason: 'timeout' | 'thread-failed' },
}));
vi.mock('@/app/lib/github-app/lockfile', async importOriginal => {
  const original =
    await importOriginal<typeof import('@/app/lib/github-app/lockfile')>();
  return {
    ...original,
    parseLockfileIsolated: (
      ...args: Parameters<typeof original.parseLockfileIsolated>
    ) =>
      parseOverride.result
        ? Promise.resolve(parseOverride.result)
        : original.parseLockfileIsolated(...args),
  };
});

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
const tag = `ghs-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(8_000_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const hex = (n: number | bigint) => BigInt(n).toString(16).padStart(40, '0');

const pnpmLock = (packages: Array<[string, string]>) =>
  `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n${packages
    .map(
      ([n, v]) =>
        `      ${n}:\n        specifier: ^${v}\n        version: ${v}\n`
    )
    .join('')}\npackages:\n\n${packages
    .map(([n, v]) => `  ${n}@${v}:\n    resolution: {integrity: sha512-x}\n`)
    .join(
      '\n'
    )}\nsnapshots:\n\n${packages.map(([n, v]) => `  ${n}@${v}: {}\n`).join('')}`;
const SIX: Array<[string, string]> = [
  ['a1', '1.0.0'],
  ['a2', '1.0.0'],
  ['a3', '1.0.0'],
  ['a4', '1.0.0'],
  ['a5', '1.0.0'],
  ['a6', '1.0.0'],
];

interface FakeRepo {
  head: { sha: string; treeSha: string } | null;
  entries: Array<{ path: string; type: string; sha: string; size?: number }>;
  truncated?: boolean;
  blobs: Map<string, string>;
}

/** A GitHub that answers from memory and records what was asked (and with which scope). */
class FakeGithub {
  calls: string[] = [];
  scopes: Array<{ repositoryIds?: bigint[]; contents: boolean }> = [];
  repos = new Map<bigint, FakeRepo>();
  listed: Array<{
    githubRepositoryId: bigint;
    fullName: string;
    private: boolean;
    defaultBranch: string;
  }> = [];
  listTotal: number | null = null;
  installationState: { suspended: boolean } | GithubApiError = {
    suspended: false,
  };
  failAt: Partial<Record<string, Error>> = {};
  onCall: Partial<Record<string, () => Promise<void>>> = {};

  private async step(name: string) {
    this.calls.push(name);
    await this.onCall[name]?.();
    const failure = this.failAt[name];
    if (failure) throw failure;
  }
  setRepo(
    id: bigint,
    lock: { name: string; content: string } | null,
    headN: number,
    extra: FakeRepo['entries'] = []
  ) {
    const blobSha = hex(
      BigInt(headN) * 1000n + (lock ? BigInt(lock.content.length) : 0n)
    );
    this.repos.set(id, {
      head: { sha: hex(headN), treeSha: hex(headN + 500_000) },
      entries: [
        ...(lock
          ? [
              {
                path: lock.name,
                type: 'blob',
                sha: blobSha,
                size: lock.content.length,
              },
            ]
          : []),
        { path: 'src', type: 'tree', sha: hex(1) },
        ...extra,
      ],
      blobs: new Map(lock ? [[blobSha, lock.content]] : []),
    });
    return blobSha;
  }
  async createInstallationToken(
    _jwt: string,
    _id: bigint,
    scope: { repositoryIds?: bigint[]; contents: boolean }
  ) {
    this.scopes.push(scope);
    await this.step('token');
    return 'ghs_fake';
  }
  async listRepositories() {
    await this.step('list');
    return {
      total: this.listTotal ?? this.listed.length,
      repositories: this.listed,
    };
  }
  installationStates = new Map<
    bigint,
    { suspended: boolean } | GithubApiError
  >();
  async getInstallation(_jwt: string, id: bigint) {
    await this.step('installation');
    const state = this.installationStates.get(id) ?? this.installationState;
    if (state instanceof Error) throw state;
    return state;
  }
  meta = new Map<
    bigint,
    { fullName: string; private: boolean; defaultBranch: string }
  >();
  async getRepository(_t: string, id: bigint) {
    await this.step('repo');
    if (!this.repos.has(id)) throw new GithubApiError('not-found', 404);
    return (
      this.meta.get(id) ?? {
        fullName: `octo-org/r${id}`,
        private: true,
        defaultBranch: 'main',
      }
    );
  }
  async getBranchHead(_t: string, id: bigint, branch: string) {
    await this.step('head');
    this.branches.push(branch);
    return this.repos.get(id)?.head?.sha ?? null;
  }
  branches: string[] = [];
  async getTree(_t: string, id: bigint) {
    await this.step('tree');
    const repo = this.repos.get(id)!;
    return { truncated: repo.truncated ?? false, tree: repo.entries };
  }
  async getBlob(_t: string, id: bigint, sha: string) {
    await this.step('blob');
    return Buffer.from(this.repos.get(id)!.blobs.get(sha) ?? '');
  }
}

describe.skipIf(!url)('GitHub App sync against PostgreSQL', () => {
  let db: PrismaClient;
  let seq = 0;
  let userId: string;
  let fake: FakeGithub;
  let check: ReturnType<typeof vi.fn>;
  let NOW: Date;
  const teamIds: string[] = [];

  const makeDeps = (): SyncDeps => {
    fake = new FakeGithub();
    return {
      db,
      client: fake as unknown as GithubClient,
      signer: { sign: async () => 'c2ln' },
      appId: '12345',
      now: () => NOW,
      gate: new RateLimitGate(() => NOW),
      check: check as unknown as SyncDeps['check'],
    };
  };
  let deps: SyncDeps;

  const team = async (extra: Record<string, unknown> = {}) => {
    const t = await db.team.create({
      data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}`, ...extra },
    });
    teamIds.push(t.id);
    return t;
  };
  const installation = (teamId: string, extra: Record<string, unknown> = {}) =>
    db.githubInstallation.create({
      data: {
        githubInstallationId: base + BigInt(++seq),
        teamId,
        githubAccountId: base + 500n,
        accountLogin: 'octo-org',
        accountType: 'Organization',
        repositorySelection: 'selected',
        permissions: { contents: 'read', metadata: 'read' },
        boundById: userId,
        ...extra,
      },
    });
  /** A repository row with its project, marked for sync. */
  const repoWithProject = async (
    inst: { id: string; teamId: string },
    ghId: bigint,
    extra: Record<string, unknown> = {},
    projectTeam = inst.teamId
  ) => {
    const project = await db.supplyChainProject.create({
      data: {
        teamId: projectTeam,
        name: `o/r${ghId}`,
        slug: `p-${ghId}-${++seq}`,
      },
    });
    const repo = await db.githubRepository.create({
      data: {
        installationId: inst.id,
        githubRepositoryId: ghId,
        fullName: `octo-org/r${ghId}`,
        private: true,
        defaultBranch: 'main',
        projectId: project.id,
        syncRequestedAt: new Date(NOW.getTime() - 1000),
        ...extra,
      },
    });
    return { project, repo };
  };
  const reload = (id: string) =>
    db.githubRepository.findUniqueOrThrow({ where: { id } });
  /** The database is shared by the tests of this file: a round of the worker picks up every mark, so clear the others. */
  const quiet = async (except: string[] = []) => {
    await db.githubRepository.updateMany({
      where: { id: { notIn: except } },
      data: { syncRequestedAt: null },
    });
    await db.githubInstallation.updateMany({
      data: { repositoriesSyncRequestedAt: null },
    });
  };
  const ghId = () => base + 100_000n + BigInt(++seq);

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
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
    await db.supplyChainProject.deleteMany({
      where: { teamId: { in: teamIds } },
    });
    await db.team.deleteMany({ where: { id: { in: teamIds } } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  });
  const fresh = async () => {
    // Every test starts without installations: the daily and tick rounds act on all of them
    await db.githubInstallation.deleteMany();
    NOW = new Date();
    check.mockClear();
    deps = makeDeps();
  };

  describe('repository list of an installation', () => {
    it('creates the rows and the projects, resolves a slug that a team project already has, clears the mark', async () => {
      await fresh();
      const t = await team();
      await db.supplyChainProject.create({
        data: { teamId: t.id, name: 'x', slug: 'octo-org-app' },
      });
      const inst = await installation(t.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      const idA = ghId();
      const idB = ghId();
      fake.listed = [
        {
          githubRepositoryId: idA,
          fullName: 'Octo-Org/App',
          private: true,
          defaultBranch: 'main',
        },
        {
          githubRepositoryId: idB,
          fullName: 'octo-org/other',
          private: false,
          defaultBranch: 'trunk',
        },
      ];
      const result = await syncInstallationRepositories(deps, inst.id);
      expect(result).toEqual({
        result: 'synced',
        created: 2,
        updated: 0,
        vanished: 0,
      });
      // The token for the list has no repository ids and no contents permission
      expect(fake.scopes).toEqual([{ contents: false }]);

      const rows = await db.githubRepository.findMany({
        where: { installationId: inst.id },
        include: { project: true },
      });
      const a = rows.find(r => r.githubRepositoryId === idA)!;
      expect(a.project).toMatchObject({
        name: 'Octo-Org/App',
        slug: 'octo-org-app-2',
        teamId: t.id,
        createdById: userId,
      });
      expect(a.syncStatus).toBe('pending');
      expect(a.syncRequestedAt).not.toBeNull();
      expect(rows.find(r => r.githubRepositoryId === idB)!.project!.slug).toBe(
        'octo-org-other'
      );
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: inst.id },
          })
        ).repositoriesSyncRequestedAt
      ).toBeNull();
    });

    it('stops at 50 repositories', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      fake.listed = Array.from({ length: 55 }, (_, i) => ({
        githubRepositoryId: ghId(),
        fullName: `octo-org/many-${i}`,
        private: true,
        defaultBranch: 'main',
      }));
      const result = await syncInstallationRepositories(deps, inst.id);
      expect(result).toMatchObject({
        result: 'synced',
        created: MAX_REPOSITORIES_PER_INSTALLATION,
      });
      expect(
        await db.githubRepository.count({ where: { installationId: inst.id } })
      ).toBe(50);
      expect(
        await db.supplyChainProject.count({ where: { teamId: t.id } })
      ).toBe(50);
    });

    it('updates a renamed repository and asks for a sync when the default branch changed', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      const { repo } = await repoWithProject(inst, ghId(), {
        syncRequestedAt: null,
      });
      fake.listed = [
        {
          githubRepositoryId: repo.githubRepositoryId,
          fullName: 'octo-org/renamed',
          private: false,
          defaultBranch: 'trunk',
        },
      ];
      expect(await syncInstallationRepositories(deps, inst.id)).toMatchObject({
        created: 0,
        updated: 1,
      });
      expect(await reload(repo.id)).toMatchObject({
        fullName: 'octo-org/renamed',
        private: false,
        defaultBranch: 'trunk',
      });
      expect((await reload(repo.id)).syncRequestedAt).not.toBeNull();
    });

    it('does not clear a mark that was set again while the list was being read', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id, {
        repositoriesSyncRequestedAt: new Date(NOW.getTime() - 5000),
      });
      fake.listed = [];
      const newer = new Date(NOW.getTime() + 7000);
      fake.onCall['list'] = async () => {
        await db.githubInstallation.update({
          where: { id: inst.id },
          data: { repositoriesSyncRequestedAt: newer },
        });
      };
      await syncInstallationRepositories(deps, inst.id);
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: inst.id },
          })
        ).repositoriesSyncRequestedAt
      ).toEqual(newer);
    });

    it('keeps the mark when GitHub fails, and does nothing for a removed or inactive-team installation', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      fake.failAt['list'] = new GithubApiError('server', 502);
      expect(await syncInstallationRepositories(deps, inst.id)).toEqual({
        result: 'failed',
      });
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: inst.id },
          })
        ).repositoriesSyncRequestedAt
      ).not.toBeNull();

      for (const extra of [{ removedAt: NOW }]) {
        const other = await installation(t.id, {
          repositoriesSyncRequestedAt: NOW,
          ...extra,
        });
        fake.calls = [];
        expect(await syncInstallationRepositories(deps, other.id)).toEqual({
          result: 'ineligible',
        });
        expect(fake.calls).toEqual([]);
      }
      for (const teamExtra of [{ isActive: false }, { deletedAt: NOW }]) {
        const dead = await team(teamExtra);
        const di = await installation(dead.id, {
          repositoriesSyncRequestedAt: NOW,
        });
        expect(await syncInstallationRepositories(deps, di.id)).toEqual({
          result: 'ineligible',
        });
      }
    });

    it('settles the installation with GitHub before listing: deleted, suspended, unsuspended, unreachable', async () => {
      await fresh();
      const t = await team();
      const mark = () => ({ repositoriesSyncRequestedAt: NOW });
      const row = (id: string) =>
        db.githubInstallation.findUniqueOrThrow({ where: { id } });

      // installation.deleted: GitHub says 404 -> removedAt, repositories disabled (projects kept), mark cleared, no list
      const gone = await installation(t.id, mark());
      const goneRepo = await repoWithProject(gone, ghId());
      fake.installationState = new GithubApiError('not-found', 404);
      expect(await syncInstallationRepositories(deps, gone.id)).toEqual({
        result: 'removed',
      });
      expect(await row(gone.id)).toMatchObject({
        removedAt: NOW,
        repositoriesSyncRequestedAt: null,
      });
      expect(await reload(goneRepo.repo.id)).toMatchObject({
        enabled: false,
        projectId: goneRepo.project.id,
      });
      expect(fake.calls).not.toContain('list');

      // suspend
      fake.calls = [];
      const susp = await installation(t.id, mark());
      fake.installationState = { suspended: true };
      expect(await syncInstallationRepositories(deps, susp.id)).toEqual({
        result: 'suspended',
      });
      expect(await row(susp.id)).toMatchObject({
        suspendedAt: NOW,
        repositoriesSyncRequestedAt: null,
      });
      expect(fake.calls).toEqual(['installation']);

      // unsuspend: a suspended installation is picked up, resumed and listed
      const id = ghId();
      await db.githubInstallation.update({
        where: { id: susp.id },
        data: mark(),
      });
      fake.installationState = { suspended: false };
      fake.listed = [
        {
          githubRepositoryId: id,
          fullName: 'octo-org/back',
          private: true,
          defaultBranch: 'main',
        },
      ];
      expect(await syncInstallationRepositories(deps, susp.id)).toMatchObject({
        result: 'synced',
        created: 1,
      });
      expect(await row(susp.id)).toMatchObject({
        suspendedAt: null,
        repositoriesSyncRequestedAt: null,
      });

      // GitHub unreachable: nothing is written and the mark stays
      const flaky = await installation(t.id, mark());
      fake.installationState = new GithubApiError('server', 502);
      expect(await syncInstallationRepositories(deps, flaky.id)).toEqual({
        result: 'failed',
      });
      expect(await row(flaky.id)).toMatchObject({
        removedAt: null,
        suspendedAt: null,
      });
      expect((await row(flaky.id)).repositoriesSyncRequestedAt).not.toBeNull();

      // a removed installation that is marked again (a stale hint) is not picked up
      const picked = await db.githubInstallation.findMany({
        where: {
          id: gone.id,
          removedAt: null,
          repositoriesSyncRequestedAt: { not: null },
        },
      });
      expect(picked).toEqual([]);
    });

    it('a reinstall in the same team takes over the project; another team gets a new one', async () => {
      await fresh();
      const t = await team();
      const other = await team();
      const old = await installation(t.id, {
        removedAt: new Date(NOW.getTime() - DAY),
      });
      const id = ghId();
      const { project, repo: oldRepo } = await repoWithProject(old, id, {
        enabled: false,
        syncRequestedAt: null,
      });
      const fresh1 = await installation(t.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      fake.listed = [
        {
          githubRepositoryId: id,
          fullName: 'octo-org/r',
          private: true,
          defaultBranch: 'main',
        },
      ];
      await syncInstallationRepositories(deps, fresh1.id);
      const moved = await db.githubRepository.findFirstOrThrow({
        where: { installationId: fresh1.id },
      });
      expect(moved.projectId).toBe(project.id);
      expect((await reload(oldRepo.id)).projectId).toBeNull();

      const foreign = await installation(other.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      await syncInstallationRepositories(deps, foreign.id);
      const own = await db.githubRepository.findFirstOrThrow({
        where: { installationId: foreign.id },
      });
      expect(own.projectId).not.toBeNull();
      expect(own.projectId).not.toBe(project.id);
      expect(
        (
          await db.supplyChainProject.findUniqueOrThrow({
            where: { id: own.projectId! },
          })
        ).teamId
      ).toBe(other.id);
    });
  });

  describe('sync of one repository', () => {
    it('reads head, tree and lockfile, checks it as the App, and records the sync', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const { project, repo } = await repoWithProject(inst, ghId(), {
        requestedSha: hex(9),
      });
      const blobSha = fake.setRepo(
        repo.githubRepositoryId,
        { name: 'pnpm-lock.yaml', content: pnpmLock(SIX) },
        7
      );

      expect(await syncRepository(deps, repo.id)).toEqual({
        result: 'synced',
        status: 'ok',
      });
      expect(fake.calls).toEqual(['token', 'repo', 'head', 'tree', 'blob']);
      // narrowed to this repository, contents read
      expect(fake.scopes).toEqual([
        { repositoryIds: [repo.githubRepositoryId], contents: true },
      ]);

      const row = await reload(repo.id);
      expect(row).toMatchObject({
        syncStatus: 'ok',
        lastSyncedSha: hex(7),
        lastLockfileSha: blobSha,
        syncRequestedAt: null,
        requestedSha: null,
      });
      expect(row.lastSyncedAt).toEqual(NOW);

      const snapshot = await db.dependencySnapshot.findFirstOrThrow({
        where: { projectId: project.id },
      });
      expect(snapshot).toMatchObject({
        ref: 'main',
        commitSha: hex(7),
        lockfileKind: 'pnpm-lock',
        submittedByTokenId: null,
        submitterSubject: `github-app:${inst.githubInstallationId}:${repo.githubRepositoryId}`,
      });
      expect(
        await db.projectRefHead.count({
          where: { projectId: project.id, ref: 'main' },
        })
      ).toBe(1);
      // BigInt ids reached the check as strings
      expect(check.mock.calls[0][1].githubApp).toEqual({
        installationId: String(inst.githubInstallationId),
        repositoryId: String(repo.githubRepositoryId),
      });
    });

    it('same lockfile blob under a new head: no check, but the head is seen again', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const { project, repo } = await repoWithProject(inst, ghId());
      const lock = { name: 'pnpm-lock.yaml', content: pnpmLock(SIX) };
      const blobSha = fake.setRepo(repo.githubRepositoryId, lock, 7);
      await syncRepository(deps, repo.id);
      expect(check).toHaveBeenCalledTimes(1);

      // A push that did not touch the lockfile: another head and tree, the same blob
      NOW = new Date(NOW.getTime() + 3 * DAY);
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { syncRequestedAt: NOW },
      });
      fake.calls = [];
      const same = fake.repos.get(repo.githubRepositoryId)!;
      same.head = { sha: hex(8), treeSha: hex(500_008) };
      expect(await syncRepository(deps, repo.id)).toEqual({
        result: 'unchanged',
        status: 'ok',
      });
      expect(check).toHaveBeenCalledTimes(1);
      expect(fake.calls).toEqual(['token', 'repo', 'head', 'tree']); // the blob is not read again
      const head = await db.projectRefHead.findUniqueOrThrow({
        where: { projectId_ref: { projectId: project.id, ref: 'main' } },
      });
      expect(head.lastSeenAt).toEqual(NOW);
      expect(await reload(repo.id)).toMatchObject({
        lastSyncedSha: hex(8),
        lastLockfileSha: blobSha,
        syncRequestedAt: null,
      });
      expect(
        await db.dependencySnapshot.count({ where: { projectId: project.id } })
      ).toBe(1);
    });

    it('same head as the last time (the daily reconcile): only the tree and blob reads are skipped', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const { project, repo } = await repoWithProject(inst, ghId());
      fake.setRepo(
        repo.githubRepositoryId,
        { name: 'pnpm-lock.yaml', content: pnpmLock(SIX) },
        7
      );
      await syncRepository(deps, repo.id);
      NOW = new Date(NOW.getTime() + DAY);
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { syncRequestedAt: NOW },
      });
      fake.calls = [];
      expect(await syncRepository(deps, repo.id)).toEqual({
        result: 'unchanged',
        status: 'ok',
      });
      expect(fake.calls).toEqual(['token', 'repo', 'head']);
      expect(check).toHaveBeenCalledTimes(1);
      expect(
        (
          await db.projectRefHead.findUniqueOrThrow({
            where: { projectId_ref: { projectId: project.id, ref: 'main' } },
          })
        ).lastSeenAt
      ).toEqual(NOW);
    });

    it('checks again when the lockfile changed, and when the head row is gone', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const { project, repo } = await repoWithProject(inst, ghId());
      fake.setRepo(
        repo.githubRepositoryId,
        { name: 'pnpm-lock.yaml', content: pnpmLock(SIX) },
        7
      );
      await syncRepository(deps, repo.id);
      fake.setRepo(
        repo.githubRepositoryId,
        {
          name: 'pnpm-lock.yaml',
          content: pnpmLock([...SIX, ['a7', '1.0.0']]),
        },
        8
      );
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { syncRequestedAt: NOW },
      });
      expect(await syncRepository(deps, repo.id)).toEqual({
        result: 'synced',
        status: 'ok',
      });
      expect(check).toHaveBeenCalledTimes(2);

      // Retention removed the head: an unchanged blob cannot be skipped, there is nothing to touch
      await db.projectRefHead.deleteMany({ where: { projectId: project.id } });
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { syncRequestedAt: NOW },
      });
      expect(await syncRepository(deps, repo.id)).toEqual({
        result: 'synced',
        status: 'ok',
      });
      expect(check).toHaveBeenCalledTimes(3);
      expect(
        await db.projectRefHead.count({ where: { projectId: project.id } })
      ).toBe(1);
    });

    it.each([
      [
        'no-lockfile (none in the root)',
        (f: FakeGithub, id: bigint) => f.setRepo(id, null, 7),
        'no-lockfile',
      ],
      [
        'no-lockfile (empty repository)',
        (f: FakeGithub, id: bigint) => {
          f.setRepo(id, null, 7);
          f.repos.get(id)!.head = null;
        },
        'no-lockfile',
      ],
      [
        'unsupported-lockfile (bun.lock only)',
        (f: FakeGithub, id: bigint) =>
          f.setRepo(id, null, 7, [
            { path: 'bun.lock', type: 'blob', sha: hex(3), size: 5 },
          ]),
        'unsupported-lockfile',
      ],
      [
        'unsupported-lockfile (a version that is not understood)',
        (f: FakeGithub, id: bigint) =>
          f.setRepo(
            id,
            { name: 'pnpm-lock.yaml', content: "lockfileVersion: '3.0'\n" },
            7
          ),
        'unsupported-lockfile',
      ],
      [
        'no-lockfile (a directory named like the lockfile)',
        (f: FakeGithub, id: bigint) =>
          f.setRepo(id, null, 7, [
            { path: 'pnpm-lock.yaml', type: 'tree', sha: hex(3) },
          ]),
        'no-lockfile',
      ],
      [
        'too-large (tree truncated)',
        (f: FakeGithub, id: bigint) => {
          f.setRepo(id, null, 7);
          f.repos.get(id)!.truncated = true;
        },
        'too-large',
      ],
      [
        'too-large (blob over the cap)',
        (f: FakeGithub, id: bigint) =>
          f.setRepo(id, null, 7, [
            {
              path: 'pnpm-lock.yaml',
              type: 'blob',
              sha: hex(3),
              size: 50 * 1024 * 1024,
            },
          ]),
        'too-large',
      ],
    ])('%s', async (_label, arrange, status) => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const { repo } = await repoWithProject(inst, ghId());
      arrange(fake, repo.githubRepositoryId);
      expect(await syncRepository(deps, repo.id)).toMatchObject({
        result: 'failed',
        status,
      });
      expect(check).not.toHaveBeenCalled();
      const row = await reload(repo.id);
      expect(row.syncStatus).toBe(status);
      expect(row.syncRequestedAt).toBeNull(); // a terminal status clears the mark
      expect(row.lastSyncedAt).toEqual(NOW);
    });

    it.each([
      ['token', new GithubApiError('not-found', 404), 'not-found'],
      ['repo', new GithubApiError('not-found', 404), 'not-found'],
      ['token', new GithubApiError('forbidden', 403), 'forbidden'],
      ['tree', new GithubApiError('unauthorized', 401), 'forbidden'],
      ['blob', new GithubApiError('too-large'), 'too-large'],
    ])('GitHub failure at %s (%s) becomes %s', async (step, error, status) => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const { repo } = await repoWithProject(inst, ghId());
      fake.setRepo(
        repo.githubRepositoryId,
        { name: 'pnpm-lock.yaml', content: pnpmLock(SIX) },
        7
      );
      fake.failAt[step] = error;
      expect(await syncRepository(deps, repo.id)).toMatchObject({ status });
      expect((await reload(repo.id)).syncStatus).toBe(status);
    });

    it('a transient error keeps the mark and the last synced values; the pickup waits before retrying', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const { repo } = await repoWithProject(inst, ghId(), {
        lastSyncedSha: hex(1),
        lastLockfileSha: hex(2),
        syncStatus: 'ok',
      });
      fake.setRepo(
        repo.githubRepositoryId,
        { name: 'pnpm-lock.yaml', content: pnpmLock(SIX) },
        7
      );
      fake.failAt['tree'] = new GithubApiError('server', 502);
      expect(await syncRepository(deps, repo.id)).toEqual({
        result: 'failed',
        status: 'error',
      });
      const row = await reload(repo.id);
      expect(row).toMatchObject({
        syncStatus: 'error',
        lastSyncedSha: hex(1),
        lastLockfileSha: hex(2),
      });
      expect(row.syncRequestedAt).not.toBeNull();

      // not picked up again at once, picked up after the pause
      await quiet([repo.id]);
      const tickAt = (now: Date) => runTick({ ...deps, now: () => now });
      await tickAt(new Date(NOW.getTime() + 60_000));
      expect(await reload(repo.id)).toMatchObject({
        syncStatus: 'error',
        lastSyncedAt: NOW,
      });
      fake.failAt = {};
      await tickAt(new Date(NOW.getTime() + 11 * 60_000));
      expect(await reload(repo.id)).toMatchObject({
        syncStatus: 'ok',
        syncRequestedAt: null,
      });
    });

    it('a crash of the key or an invalid ref is an error, never ok', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const { repo } = await repoWithProject(inst, ghId(), {
        defaultBranch: 'weird branch#',
      });
      fake.setRepo(
        repo.githubRepositoryId,
        { name: 'pnpm-lock.yaml', content: pnpmLock(SIX) },
        7
      );
      expect(await syncRepository(deps, repo.id)).toEqual({
        result: 'failed',
        status: 'error',
      });
      expect(check).not.toHaveBeenCalled();
      const failing = {
        ...deps,
        signer: {
          sign: async () => {
            throw new Error('no key');
          },
        },
      };
      const second = await repoWithProject(inst, ghId());
      fake.setRepo(
        second.repo.githubRepositoryId,
        { name: 'pnpm-lock.yaml', content: pnpmLock(SIX) },
        7
      );
      expect(await syncRepository(failing, second.repo.id)).toEqual({
        result: 'failed',
        status: 'error',
      });
    });

    it('does not sync, and does not even ask GitHub, when the repository, project, installation or team is not eligible', async () => {
      await fresh();
      const t = await team();
      const cases: Array<[string, () => Promise<string>]> = [
        [
          'repository disabled',
          async () =>
            (
              await repoWithProject(await installation(t.id), ghId(), {
                enabled: false,
              })
            ).repo.id,
        ],
        [
          'installation removed',
          async () =>
            (
              await repoWithProject(
                await installation(t.id, { removedAt: NOW }),
                ghId()
              )
            ).repo.id,
        ],
        [
          'installation suspended',
          async () =>
            (
              await repoWithProject(
                await installation(t.id, { suspendedAt: NOW }),
                ghId()
              )
            ).repo.id,
        ],
        [
          'project deleted',
          async () => {
            const { project, repo } = await repoWithProject(
              await installation(t.id),
              ghId()
            );
            await db.supplyChainProject.update({
              where: { id: project.id },
              data: { deletedAt: NOW },
            });
            return repo.id;
          },
        ],
        [
          'team inactive',
          async () =>
            (
              await repoWithProject(
                await installation((await team({ isActive: false })).id),
                ghId()
              )
            ).repo.id,
        ],
        [
          'team deleted',
          async () =>
            (
              await repoWithProject(
                await installation((await team({ deletedAt: NOW })).id),
                ghId()
              )
            ).repo.id,
        ],
        [
          'no project',
          async () => {
            const { repo } = await repoWithProject(
              await installation(t.id),
              ghId()
            );
            await db.githubRepository.update({
              where: { id: repo.id },
              data: { projectId: null },
            });
            return repo.id;
          },
        ],
        [
          'project of another team',
          async () => {
            const other = await team();
            return (
              await repoWithProject(
                await installation(t.id),
                ghId(),
                {},
                other.id
              )
            ).repo.id;
          },
        ],
      ];
      for (const [label, arrange] of cases) {
        const id = await arrange();
        fake.calls = [];
        expect(await syncRepository(deps, id), label).toEqual({
          result: 'ineligible',
        });
        expect(fake.calls, label).toEqual([]);
        expect((await reload(id)).syncStatus, label).toBe('pending');
      }
      expect(check).not.toHaveBeenCalled();
      expect(
        await db.dependencySnapshot.count({
          where: { project: { teamId: t.id } },
        })
      ).toBe(0);
    });

    it('does not write the result when the installation was removed while GitHub was being read', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const { repo } = await repoWithProject(inst, ghId());
      fake.setRepo(repo.githubRepositoryId, null, 7);
      fake.onCall['tree'] = async () => {
        await db.githubInstallation.update({
          where: { id: inst.id },
          data: { removedAt: NOW },
        });
      };
      expect(await syncRepository(deps, repo.id)).toEqual({
        result: 'ineligible',
      });
      expect((await reload(repo.id)).syncStatus).toBe('pending');
    });

    it('does not clear a mark that a push set again during the sync', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const { repo } = await repoWithProject(inst, ghId());
      fake.setRepo(
        repo.githubRepositoryId,
        { name: 'pnpm-lock.yaml', content: pnpmLock(SIX) },
        7
      );
      const newer = new Date(NOW.getTime() + 9000);
      fake.onCall['head'] = async () => {
        // The web's webhook is not blocked by the worker: the UPDATE goes through while the sync is running
        await db.githubRepository.update({
          where: { id: repo.id },
          data: { syncRequestedAt: newer, requestedSha: hex(99) },
        });
      };
      await syncRepository(deps, repo.id);
      expect(await reload(repo.id)).toMatchObject({
        syncStatus: 'ok',
        syncRequestedAt: newer,
        requestedSha: hex(99),
      });
    });

    it('two workers do not sync the same repository at once: the second skips it', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const { repo } = await repoWithProject(inst, ghId());
      fake.setRepo(
        repo.githubRepositoryId,
        { name: 'pnpm-lock.yaml', content: pnpmLock(SIX) },
        7
      );
      let second: unknown;
      fake.onCall['head'] = async () => {
        second = await syncRepository({ ...deps }, repo.id);
      };
      expect(await syncRepository(deps, repo.id)).toMatchObject({
        status: 'ok',
      });
      expect(second).toEqual({ result: 'busy' });
      expect(check).toHaveBeenCalledTimes(1);
      expect(REPOSITORY_LOCK_NAMESPACE).toBe(0x67687379);
    });
  });

  describe('the App as the submitter of runCheck', () => {
    const component = (name: string) => ({
      ecosystem: 'npm' as const,
      name,
      version: '1.0.0',
      direct: true,
      dev: false,
    });
    const six = ['a', 'b', 'c', 'd', 'e', 'f'].map(component);
    const request = (components: ReturnType<typeof component>[]) => ({
      ref: 'main',
      lockfileKind: 'pnpm-lock' as const,
      components,
      failOnVulnerable: false,
    });
    const suspicious = (projectId: string) =>
      db.auditLog.count({
        where: {
          action: 'supply_chain.submission.suspicious',
          resourceId: projectId,
        },
      });

    it('records no suspicious submission for the App, and does for a token (the same shrink)', async () => {
      const { runCheck } = await import('@/app/lib/supply-chain/check-service');
      const t = await team();
      const app = await db.supplyChainProject.create({
        data: { teamId: t.id, name: 'app', slug: `app-${tag}` },
      });
      const tok = await db.supplyChainProject.create({
        data: { teamId: t.id, name: 'tok', slug: `tok-${tag}` },
      });
      const generated = generateProjectToken();
      const token = await db.projectToken.create({
        data: {
          projectId: tok.id,
          name: 'ci',
          prefix: generated.prefix,
          tokenHash: generated.tokenHash,
          scopes: ['check:submit'],
          expiresAt: new Date(Date.now() + DAY),
        },
      });
      const now = new Date();
      const owner = await installation(t.id);
      const subject = `${owner.githubInstallationId}:2`;
      const ctxApp = {
        projectId: app.id,
        githubApp: {
          installationId: String(owner.githubInstallationId),
          repositoryId: '2',
        },
        now,
      };
      const ctxTok = {
        projectId: tok.id,
        tokenId: token.id,
        ipAddress: '198.51.100.5',
        now,
      };

      await runCheck(db, ctxApp, request(six));
      await runCheck(db, ctxApp, request([])); // an empty set after six
      await runCheck(db, ctxTok, request(six));
      await runCheck(db, ctxTok, request([]));
      expect(await suspicious(app.id)).toBe(0);
      expect(await suspicious(tok.id)).toBeGreaterThan(0);

      const appSnap = await db.dependencySnapshot.findFirstOrThrow({
        where: { projectId: app.id },
      });
      expect(appSnap).toMatchObject({
        submittedByTokenId: null,
        submitterSubject: `github-app:${subject}`,
      });
      const tokSnap = await db.dependencySnapshot.findFirstOrThrow({
        where: { projectId: tok.id },
      });
      expect(tokSnap).toMatchObject({
        submittedByTokenId: token.id,
        submitterSubject: null,
      });
    });
  });

  describe('one entry per project', () => {
    it('refuses to issue a CI token for a project fed by a repository', async () => {
      await fresh();
      const t = await team();
      await db.teamMember.create({
        data: { teamId: t.id, userId, role: 'OWNER' },
      });
      const inst = await installation(t.id);
      const { project } = await repoWithProject(inst, ghId());
      const plain = await db.supplyChainProject.create({
        data: { teamId: t.id, name: 'plain', slug: `plain-${tag}` },
      });
      const audit = { ipAddress: null, userAgent: null } as never;
      const issue = (id: string) =>
        db.$transaction(tx =>
          issueToken(
            tx,
            userId,
            id,
            { name: 'ci', expiresInDays: 30 } as never,
            audit,
            NOW
          )
        );
      expect(await issue(project.id)).toEqual({
        ok: false,
        reason: 'repo-bound',
      });
      expect(
        await db.projectToken.count({ where: { projectId: project.id } })
      ).toBe(0);
      expect(await issue(plain.id)).toMatchObject({ ok: true });
      await db.teamMember.deleteMany({ where: { teamId: t.id } });
    });
  });

  describe('daily jobs', () => {
    it('marks the repositories and installations that are active, and only those', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const dead = await team({ isActive: false });
      const deadInst = await installation(dead.id);
      const removed = await installation(t.id, { removedAt: NOW });
      const a = await repoWithProject(inst, ghId(), { syncRequestedAt: null });
      const off = await repoWithProject(inst, ghId(), {
        syncRequestedAt: null,
        enabled: false,
      });
      const inDead = await repoWithProject(deadInst, ghId(), {
        syncRequestedAt: null,
      });
      const inRemoved = await repoWithProject(removed, ghId(), {
        syncRequestedAt: null,
      });
      const early = new Date(NOW.getTime() - 5000);
      const already = await repoWithProject(inst, ghId(), {
        syncRequestedAt: early,
      });
      const deleted = await repoWithProject(inst, ghId(), {
        syncRequestedAt: null,
      });
      await db.supplyChainProject.update({
        where: { id: deleted.project.id },
        data: { deletedAt: NOW },
      });

      await markDailyReconcile(db, NOW);
      expect((await reload(a.repo.id)).syncRequestedAt).toEqual(NOW);
      expect((await reload(already.repo.id)).syncRequestedAt).toEqual(early); // an earlier mark is kept
      for (const other of [off, inDead, inRemoved, deleted])
        expect((await reload(other.repo.id)).syncRequestedAt).toBeNull();
      const row = (id: string) =>
        db.githubInstallation.findUniqueOrThrow({ where: { id } });
      expect((await row(inst.id)).repositoriesSyncRequestedAt).toEqual(NOW);
      expect((await row(deadInst.id)).repositoriesSyncRequestedAt).toBeNull();
      expect((await row(removed.id)).repositoriesSyncRequestedAt).toBeNull();
    });

    it('deletes expired install states and keeps the live ones', async () => {
      await fresh();
      const t = await team();
      const mk = (label: string, expiresAt: Date) =>
        db.githubInstallState.create({
          data: {
            stateHash: `${tag}-${label}`.padEnd(64, '0').slice(0, 64),
            teamId: t.id,
            userId,
            expiresAt,
          },
        });
      const old = await mk('old', new Date(NOW.getTime() - 1000));
      const live = await mk('live', new Date(NOW.getTime() + 600_000));
      await deleteExpiredInstallStates(db, NOW);
      expect(
        await db.githubInstallState.findUnique({ where: { id: old.id } })
      ).toBeNull();
      expect(
        await db.githubInstallState.findUnique({ where: { id: live.id } })
      ).not.toBeNull();
    });

    it('purges an installation removed 30 days ago with the projects made from it, and nothing else', async () => {
      await fresh();
      const t = await team();
      const other = await team();
      const past = new Date(NOW.getTime() - REMOVED_RETENTION_MS - 1000);
      const due = await installation(t.id, { removedAt: past });
      const recent = await installation(t.id, {
        removedAt: new Date(NOW.getTime() - 29 * DAY),
      });
      const active = await installation(t.id);
      const mine = await repoWithProject(due, ghId());
      const keep = await repoWithProject(recent, ghId());
      const alive = await repoWithProject(active, ghId());
      const unrelated = await db.supplyChainProject.create({
        data: { teamId: t.id, name: 'manual', slug: `man-${tag}` },
      });
      // A row that points at another team's project (it must never happen): that project is not deleted
      const crossed = await repoWithProject(due, ghId(), {}, other.id);
      await db.dependencySnapshot.count();

      const result = await purgeRemovedInstallations(db, () => NOW);
      expect(result.installations).toBeGreaterThanOrEqual(1);
      expect(
        await db.githubInstallation.findUnique({ where: { id: due.id } })
      ).toBeNull();
      expect(
        await db.githubRepository.findUnique({ where: { id: mine.repo.id } })
      ).toBeNull();
      expect(
        await db.supplyChainProject.findUnique({
          where: { id: mine.project.id },
        })
      ).toBeNull();
      for (const survivor of [
        keep.project.id,
        alive.project.id,
        unrelated.id,
        crossed.project.id,
      ])
        expect(
          await db.supplyChainProject.findUnique({ where: { id: survivor } })
        ).not.toBeNull();
      expect(
        await db.githubInstallation.findUnique({ where: { id: recent.id } })
      ).not.toBeNull();
      expect(
        await db.githubInstallation.findUnique({ where: { id: active.id } })
      ).not.toBeNull();
    });

    it('does not purge an installation reconnected after it was picked, nor its projects', async () => {
      await fresh();
      const t = await team();
      const past = new Date(NOW.getTime() - REMOVED_RETENTION_MS - 1000);
      const due = await installation(t.id, { removedAt: past });
      const mine = await repoWithProject(due, ghId());
      // The reconnect lands between the pick (findMany) and the purge's own transaction
      const racing = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop !== 'githubInstallation')
            return Reflect.get(target, prop, receiver);
          const delegate = target.githubInstallation;
          return new Proxy(delegate, {
            get(d, key, r) {
              if (key !== 'findMany') return Reflect.get(d, key, r);
              return async (...args: Parameters<typeof d.findMany>) => {
                const picked = await d.findMany(...args);
                await d.updateMany({
                  where: { id: due.id },
                  data: { removedAt: null },
                });
                return picked;
              };
            },
          });
        },
      }) as typeof db;

      const result = await purgeRemovedInstallations(racing, () => NOW);
      expect(
        await db.githubInstallation.findUnique({ where: { id: due.id } })
      ).not.toBeNull();
      expect(
        await db.supplyChainProject.findUnique({
          where: { id: mine.project.id },
        })
      ).not.toBeNull();
      expect(
        await db.githubRepository.findUnique({ where: { id: mine.repo.id } })
      ).not.toBeNull();
      expect(result).toEqual({ installations: 0, projects: 0, failed: 0 });
    });

    it('does not purge an installation removed again after it was picked (removedAt newer than the cutoff)', async () => {
      await fresh();
      const t = await team();
      const past = new Date(NOW.getTime() - REMOVED_RETENTION_MS - 1000);
      const due = await installation(t.id, { removedAt: past });
      const mine = await repoWithProject(due, ghId());
      const racing = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop !== 'githubInstallation')
            return Reflect.get(target, prop, receiver);
          const delegate = target.githubInstallation;
          return new Proxy(delegate, {
            get(d, key, r) {
              if (key !== 'findMany') return Reflect.get(d, key, r);
              return async (...args: Parameters<typeof d.findMany>) => {
                const picked = await d.findMany(...args);
                await d.updateMany({
                  where: { id: due.id },
                  data: { removedAt: NOW },
                });
                return picked;
              };
            },
          });
        },
      }) as typeof db;
      expect(await purgeRemovedInstallations(racing, () => NOW)).toEqual({
        installations: 0,
        projects: 0,
        failed: 0,
      });
      expect(
        await db.supplyChainProject.findUnique({
          where: { id: mine.project.id },
        })
      ).not.toBeNull();
    });

    it('does not delete a project that a reinstall takes over while the purge runs', async () => {
      await fresh();
      const t = await team();
      const past = new Date(NOW.getTime() - REMOVED_RETENTION_MS - 1000);
      const old = await installation(t.id, { removedAt: past });
      const mine = await repoWithProject(old, ghId());
      const newer = await installation(t.id);
      let release!: () => void;
      const gate = new Promise<void>(r => (release = r));
      let takeover: Promise<unknown> | undefined;
      // Right after the purge has locked the old installation, a reinstall's takeover starts in another
      // transaction and holds its writes until released
      const startTakeover = async () => {
        let started!: () => void;
        const ready = new Promise<void>(r => (started = r));
        takeover = db.$transaction(
          async t3 => {
            await t3.githubRepository.update({
              where: { id: mine.repo.id },
              data: { projectId: null },
            });
            await t3.githubRepository.create({
              data: {
                installationId: newer.id,
                githubRepositoryId: mine.repo.githubRepositoryId,
                fullName: mine.repo.fullName,
                private: true,
                defaultBranch: 'main',
                projectId: mine.project.id,
              },
            });
            started();
            await gate;
          },
          { timeout: 20_000 }
        );
        await ready;
        setTimeout(release, 300);
      };
      const racing = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop !== '$transaction')
            return Reflect.get(target, prop, receiver);
          return (
            fn: (tx: Prisma.TransactionClient) => Promise<unknown>,
            opts?: object
          ) =>
            target.$transaction(
              tx =>
                fn(
                  new Proxy(tx, {
                    get(t2, key, r) {
                      if (key !== '$queryRaw') return Reflect.get(t2, key, r);
                      return async (...args: unknown[]) => {
                        const res = await (
                          t2.$queryRaw as (...a: unknown[]) => Promise<unknown>
                        )(...args);
                        if (!takeover) await startTakeover();
                        return res;
                      };
                    },
                  })
                ),
              opts
            );
        },
      }) as typeof db;

      const result = await purgeRemovedInstallations(racing, () => NOW);
      await takeover;
      expect(result.installations).toBe(1);
      expect(
        await db.supplyChainProject.findUnique({
          where: { id: mine.project.id },
        })
      ).not.toBeNull();
      const moved = await db.githubRepository.findFirstOrThrow({
        where: { installationId: newer.id },
      });
      expect(moved.projectId).toBe(mine.project.id);
    });

    it('asks GitHub about each installation: gone is removed (rows disabled), suspended and resumed are followed', async () => {
      await fresh();
      const t = await team();
      const gone = await installation(t.id);
      const goneRepo = await repoWithProject(gone, ghId());
      fake.installationState = new GithubApiError('not-found', 404);
      await reconcileInstallations(deps);
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: gone.id },
          })
        ).removedAt
      ).toEqual(NOW);
      expect((await reload(goneRepo.repo.id)).enabled).toBe(false);
      expect((await reload(goneRepo.repo.id)).projectId).toBe(
        goneRepo.project.id
      ); // not detached

      const live = await installation(t.id);
      fake.installationState = { suspended: true };
      await reconcileInstallations(deps);
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: live.id },
          })
        ).suspendedAt
      ).toEqual(NOW);
      fake.installationState = { suspended: false };
      await reconcileInstallations(deps);
      const resumed = await db.githubInstallation.findUniqueOrThrow({
        where: { id: live.id },
      });
      expect(resumed.suspendedAt).toBeNull();
      expect(resumed.repositoriesSyncRequestedAt).toEqual(NOW);

      // a failed call changes nothing
      fake.installationState = new GithubApiError('server', 502);
      await reconcileInstallations(deps);
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: live.id },
          })
        ).removedAt
      ).toBeNull();
    });

    it('runDaily runs the steps in an order that does not mark a removed installation', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const { repo } = await repoWithProject(inst, ghId(), {
        syncRequestedAt: null,
      });
      fake.installationState = new GithubApiError('not-found', 404);
      await runDaily(deps);
      expect((await reload(repo.id)).syncRequestedAt).toBeNull();
    });
  });

  describe('one round of the worker', () => {
    it('serves every installation: one with many repositories does not starve another', async () => {
      await fresh();
      const t = await team();
      const big = await installation(t.id);
      const small = await installation(t.id);
      const early = (i: number) => new Date(NOW.getTime() - 100_000 + i);
      const bigIds: string[] = [];
      for (let i = 0; i < 25; i++) {
        const r = await repoWithProject(big, ghId(), {
          syncRequestedAt: early(i),
        });
        fake.setRepo(r.repo.githubRepositoryId, null, 7 + i);
        bigIds.push(r.repo.id);
      }
      const smallIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const r = await repoWithProject(small, ghId(), {
          syncRequestedAt: new Date(NOW.getTime() - 1000),
        });
        fake.setRepo(r.repo.githubRepositoryId, null, 70 + i);
        smallIds.push(r.repo.id);
      }
      await runTick(deps);
      const status = async (ids: string[]) =>
        Promise.all(ids.map(async id => (await reload(id)).syncStatus));
      expect(await status(smallIds)).toEqual([
        'no-lockfile',
        'no-lockfile',
        'no-lockfile',
      ]);
      expect(
        (await status(bigIds)).filter(x => x === 'no-lockfile')
      ).toHaveLength(17); // 20 per round
    });

    it('syncs everything that waits, up to 20, when nothing else waits', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const ids: string[] = [];
      for (let i = 0; i < 7; i++) {
        const r = await repoWithProject(inst, ghId());
        fake.setRepo(r.repo.githubRepositoryId, null, 7 + i);
        ids.push(r.repo.id);
      }
      await runTick(deps);
      expect(
        (
          await Promise.all(ids.map(async id => (await reload(id)).syncStatus))
        ).every(x => x === 'no-lockfile')
      ).toBe(true);
    });

    it('pushes come before the daily marks', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const ids: string[] = [];
      for (let i = 0; i < 20; i++) {
        const r = await repoWithProject(inst, ghId(), {
          syncRequestedAt: new Date(NOW.getTime() - 50_000 + i),
        });
        fake.setRepo(r.repo.githubRepositoryId, null, 7 + i);
      }
      const push = await repoWithProject(inst, ghId(), {
        syncRequestedAt: NOW,
        requestedSha: hex(5),
      });
      fake.setRepo(push.repo.githubRepositoryId, null, 99);
      ids.push(push.repo.id);
      await runTick(deps);
      expect((await reload(push.repo.id)).syncStatus).toBe('no-lockfile');
    });

    it('does not pick up a row the sync would refuse (a project of another team) and leaves its mark', async () => {
      await fresh();
      const t = await team();
      const other = await team();
      const inst = await installation(t.id);
      const { repo } = await repoWithProject(inst, ghId(), {}, other.id);
      fake.setRepo(repo.githubRepositoryId, null, 7);
      await runTick(deps);
      expect(fake.calls).toEqual([]);
      expect((await reload(repo.id)).syncRequestedAt).not.toBeNull();
    });

    it('derives the queue gauges from the database: only eligible marked repositories count, the oldest non-error mark sets the age, and statuses are counted', async () => {
      await fresh();
      const t = await team();
      const other = await team();
      const inst = await installation(t.id);
      await repoWithProject(inst, ghId(), {
        syncRequestedAt: new Date(NOW.getTime() - 600_000),
      });
      await repoWithProject(inst, ghId(), {
        syncRequestedAt: new Date(NOW.getTime() - 60_000),
      });
      // not marked, and a project of another team (not eligible): neither counts
      await repoWithProject(inst, ghId(), { syncRequestedAt: null });
      await repoWithProject(
        inst,
        ghId(),
        { syncRequestedAt: new Date(NOW.getTime() - 9_000_000) },
        other.id
      );
      // an error repository waits out its pause: it counts as pending but not in the age of the oldest mark
      await repoWithProject(inst, ghId(), {
        syncStatus: 'error',
        syncRequestedAt: new Date(NOW.getTime() - 3_600_000),
      });
      const {
        refreshGithubAppSyncMetrics,
        githubSyncPending,
        githubSyncOldestMarkAge,
        githubRepositoriesByStatus,
      } = await import('@/app/lib/supply-chain/metrics');
      await refreshGithubAppSyncMetrics(db, NOW);
      expect((await githubSyncPending.get()).values[0]?.value).toBe(3);
      expect((await githubSyncOldestMarkAge.get()).values[0]?.value).toBe(600);
      const byStatus = Object.fromEntries(
        (await githubRepositoriesByStatus.get()).values.map(v => [
          v.labels['sync_status'],
          v.value,
        ])
      );
      // the repository of another team is not eligible: 3 pending (two marked, one not), 1 error
      expect(byStatus).toMatchObject({ pending: 3, error: 1, ok: 0 });
    });

    it('waits 10 minutes after a transient error, except for a push that came after the attempt', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const attempt = new Date(NOW.getTime() - 60_000);
      const stale = await repoWithProject(inst, ghId(), {
        syncStatus: 'error',
        lastSyncedAt: attempt,
        syncRequestedAt: new Date(attempt.getTime() - 5000),
      });
      const newer = await repoWithProject(inst, ghId(), {
        syncStatus: 'error',
        lastSyncedAt: attempt,
        syncRequestedAt: NOW,
      });
      for (const r of [stale, newer])
        fake.setRepo(r.repo.githubRepositoryId, null, 7);
      await runTick(deps);
      expect((await reload(stale.repo.id)).lastSyncedAt).toEqual(attempt);
      expect((await reload(newer.repo.id)).syncStatus).toBe('no-lockfile');
    });
  });

  describe('failures of the check and of the connection', () => {
    const lockfileRepo = async (extra: Record<string, unknown> = {}) => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id);
      const made = await repoWithProject(inst, ghId(), extra);
      fake.setRepo(
        made.repo.githubRepositoryId,
        { name: 'pnpm-lock.yaml', content: pnpmLock(SIX) },
        7
      );
      return { t, inst, ...made };
    };

    it('CRO-1: a check whose findings could not be recorded is an error that keeps the mark and the lockfile sha', async () => {
      const { project, repo } = await lockfileRepo();
      let release: () => void = () => undefined;
      const held = new Promise<void>(r => (release = r));
      const { lockProject } = await import('@/app/lib/supply-chain/findings');
      let locked: () => void = () => undefined;
      const lockTaken = new Promise<void>(r => (locked = r));
      // Another transaction holds the project lock, so the findings' write times out (lock_timeout 2 s)
      const holder = db.$transaction(
        async tx => {
          await lockProject(tx, project.id);
          locked();
          await held;
        },
        { timeout: 30_000 }
      );
      await lockTaken;
      const first = await syncRepository(deps, repo.id);
      release();
      await holder;
      expect(first).toEqual({ result: 'failed', status: 'error' });
      expect(await reload(repo.id)).toMatchObject({
        syncStatus: 'error',
        lastLockfileSha: null,
      });
      expect((await reload(repo.id)).syncRequestedAt).not.toBeNull();

      // The same lockfile is checked again, not skipped as unchanged
      const second = await syncRepository(deps, repo.id);
      expect(second).toEqual({ result: 'synced', status: 'ok' });
      expect(check).toHaveBeenCalledTimes(2);
    }, 20_000);

    it('CRO-2: no transaction sits idle while GitHub is slow (idle_in_transaction_session_timeout 1.5 s, head 2.5 s late)', async () => {
      const { repo } = await lockfileRepo();
      const { createPrismaClient } = await import('@/lib/prisma-client');
      const tight = createPrismaClient(
        {},
        {
          connectionString: url,
          max: 6,
          idle_in_transaction_session_timeout: 1500,
        }
      );
      try {
        fake.onCall['head'] = () => new Promise(r => setTimeout(r, 2500));
        const result = await syncRepository(
          { ...deps, db: tight, lockKeepAliveMs: 400 },
          repo.id
        );
        expect(result).toEqual({ result: 'synced', status: 'ok' });
        expect(await reload(repo.id)).toMatchObject({
          syncStatus: 'ok',
          syncRequestedAt: null,
        });
      } finally {
        await tight.$disconnect();
      }
    }, 20_000);

    it('a sync past its deadline is an error that keeps the mark and records the attempt', async () => {
      const { repo } = await lockfileRepo();
      fake.onCall['head'] = () => new Promise(r => setTimeout(r, 600));
      const result = await syncRepository(
        { ...deps, deadlineMs: 150 },
        repo.id
      );
      expect(result).toEqual({ result: 'failed', status: 'error' });
      const row = await reload(repo.id);
      expect(row).toMatchObject({ syncStatus: 'error', lastSyncedAt: NOW });
      expect(row.syncRequestedAt).not.toBeNull();
      expect(check).not.toHaveBeenCalled();
    });

    it('records the attempt even when the result cannot be written', async () => {
      const { repo } = await lockfileRepo();
      const real = db.$transaction.bind(db);
      let n = 0;
      // The first transaction is the advisory lock's; the second is the write of the result
      const broken = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === '$transaction')
            return (fn: never, opts: never) =>
              ++n === 2
                ? Promise.reject(new Error('write failed'))
                : real(fn, opts);
          return Reflect.get(target, prop, receiver);
        },
      }) as PrismaClient;
      expect(await syncRepository({ ...deps, db: broken }, repo.id)).toEqual({
        result: 'failed',
        status: 'error',
      });
      expect(await reload(repo.id)).toMatchObject({
        syncStatus: 'error',
        lastSyncedAt: NOW,
      });
    });

    it('a permanent failure clears the mark; a transient one keeps it', async () => {
      const permanent = await lockfileRepo();
      fake.failAt['tree'] = new GithubApiError('forbidden', 403);
      await syncRepository(deps, permanent.repo.id);
      expect((await reload(permanent.repo.id)).syncRequestedAt).toBeNull();
      const transient = await lockfileRepo();
      for (const kind of ['timeout', 'network', 'server'] as const) {
        await db.githubRepository.update({
          where: { id: transient.repo.id },
          data: { syncRequestedAt: NOW },
        });
        fake.failAt['tree'] = new GithubApiError(kind);
        await syncRepository(deps, transient.repo.id);
        expect(
          (await reload(transient.repo.id)).syncRequestedAt,
          kind
        ).not.toBeNull();
      }
    });

    it('a parse timeout is an error that clears the mark: no 10-minute retry, one try per daily reconcile', async () => {
      const { repo } = await lockfileRepo();
      parseOverride.result = { ok: false, reason: 'timeout' };
      try {
        expect(await syncRepository(deps, repo.id)).toEqual({
          result: 'failed',
          status: 'error',
        });
        const row = await reload(repo.id);
        expect(row.syncStatus).toBe('error');
        expect(row.syncRequestedAt).toBeNull(); // the mark is cleared: the 10-minute pickup has nothing to retry
        expect(row.lastLockfileSha).toBeNull();
        expect(check).not.toHaveBeenCalled();

        // a tick 11 minutes later does not touch it again
        await quiet([repo.id]);
        const later = new Date(NOW.getTime() + 11 * 60_000);
        await runTick({ ...deps, now: () => later });
        expect((await reload(repo.id)).lastSyncedAt).toEqual(NOW);

        // the daily reconcile marks it and the sync tries once more
        const nextDay = new Date(NOW.getTime() + DAY);
        await markDailyReconcile(db, nextDay);
        expect((await reload(repo.id)).syncRequestedAt).toEqual(nextDay);
        parseOverride.result = null; // the lockfile reads fine this time
        await syncRepository({ ...deps, now: () => nextDay }, repo.id);
        expect(await reload(repo.id)).toMatchObject({
          syncStatus: 'ok',
          syncRequestedAt: null,
        });
        expect(check).toHaveBeenCalledTimes(1);
      } finally {
        parseOverride.result = null;
      }
    });

    it('a thread that did not start stays an error that keeps the mark and is retried', async () => {
      const { repo } = await lockfileRepo();
      parseOverride.result = { ok: false, reason: 'thread-failed' };
      try {
        expect(await syncRepository(deps, repo.id)).toEqual({
          result: 'failed',
          status: 'error',
        });
        const row = await reload(repo.id);
        expect(row.syncStatus).toBe('error');
        expect(row.syncRequestedAt).not.toBeNull();
        expect(row.lastLockfileSha).toBeNull();
      } finally {
        parseOverride.result = null;
      }
    });

    it('an invalid default branch is decided without a call to GitHub, and is not retried', async () => {
      const { repo } = await lockfileRepo({ defaultBranch: '../x' });
      fake.calls = [];
      expect(await syncRepository(deps, repo.id)).toEqual({
        result: 'failed',
        status: 'error',
      });
      expect(fake.calls).toEqual([]);
      expect((await reload(repo.id)).syncRequestedAt).toBeNull();
    });

    it('uses the default branch GitHub reports now (a rename) as the ref and records it', async () => {
      const { project, repo } = await lockfileRepo();
      fake.meta.set(repo.githubRepositoryId, {
        fullName: 'octo-org/moved',
        private: false,
        defaultBranch: 'trunk',
      });
      await syncRepository(deps, repo.id);
      expect(fake.branches).toEqual(['trunk']);
      expect(await reload(repo.id)).toMatchObject({
        defaultBranch: 'trunk',
        fullName: 'octo-org/moved',
        private: false,
      });
      expect(
        (
          await db.dependencySnapshot.findFirstOrThrow({
            where: { projectId: project.id },
          })
        ).ref
      ).toBe('trunk');
    });

    it('the first success writes one milestone audit row with ids and a count only', async () => {
      const { inst, repo } = await lockfileRepo();
      await syncRepository(deps, repo.id);
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { syncRequestedAt: NOW },
      });
      await syncRepository(deps, repo.id);
      const rows = await db.auditLog.findMany({
        where: { action: 'github.sync.first_success', resourceId: repo.id },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.userId).toBeNull();
      expect(rows[0]!.details).toEqual({
        installationId: String(inst.githubInstallationId),
        repositoryId: String(repo.githubRepositoryId),
        components: 6,
      });
    });

    it('SEC-2: the check writes nothing for a deleted project or a project of another team', async () => {
      const { runCheck, GithubAppSubmissionRefused } =
        await import('@/app/lib/supply-chain/check-service');
      const t = await team();
      const other = await team();
      const inst = await installation(t.id);
      const ctx = (projectId: string) => ({
        projectId,
        githubApp: {
          installationId: String(inst.githubInstallationId),
          repositoryId: '5',
        },
        now: new Date(),
      });
      const req = {
        ref: 'main',
        lockfileKind: 'pnpm-lock' as const,
        components: [],
        failOnVulnerable: false,
      };
      const foreign = await db.supplyChainProject.create({
        data: { teamId: other.id, name: 'f', slug: `f-${tag}-${seq}` },
      });
      const deleted = await db.supplyChainProject.create({
        data: {
          teamId: t.id,
          name: 'd',
          slug: `d-${tag}-${seq}`,
          deletedAt: new Date(),
        },
      });
      for (const id of [foreign.id, deleted.id]) {
        await expect(runCheck(db, ctx(id), req)).rejects.toBeInstanceOf(
          GithubAppSubmissionRefused
        );
        expect(
          await db.dependencySnapshot.count({ where: { projectId: id } })
        ).toBe(0);
        expect(await db.componentSet.count({ where: { projectId: id } })).toBe(
          0
        );
      }
    });
  });

  describe('limits of GitHub', () => {
    it('a secondary limit pauses every request until the time GitHub gave; a primary one only that installation', async () => {
      await fresh();
      const t = await team();
      const a = await installation(t.id);
      const b = await installation(t.id);
      const ra = await repoWithProject(a, ghId());
      const rb = await repoWithProject(b, ghId());
      for (const r of [ra, rb])
        fake.setRepo(
          r.repo.githubRepositoryId,
          { name: 'pnpm-lock.yaml', content: pnpmLock(SIX) },
          7
        );

      // primary: only installation a
      fake.failAt['tree'] = new GithubApiError('rate-limited', 403, {
        limit: 'primary',
        retryAfterMs: 120_000,
      });
      await syncRepository(deps, ra.repo.id);
      fake.failAt = {};
      expect(await syncRepository(deps, ra.repo.id)).toEqual({
        result: 'throttled',
      });
      expect(await syncRepository(deps, rb.repo.id)).toMatchObject({
        status: 'ok',
      });

      // secondary: everything, until the time
      fake.failAt['head'] = new GithubApiError('rate-limited', 429, {
        limit: 'secondary',
        retryAfterMs: 120_000,
      });
      await db.githubRepository.update({
        where: { id: rb.repo.id },
        data: { syncRequestedAt: NOW, lastLockfileSha: null },
      });
      await syncRepository(deps, rb.repo.id);
      fake.failAt = {};
      fake.calls = [];
      expect(deps.gate.allBlocked()).toBe(true);
      expect(await runTick(deps)).toEqual({
        installations: 0,
        repositories: ['paused'],
      });
      expect(fake.calls).toEqual([]);
      // the daily reconcile stops too
      expect(await reconcileInstallations(deps)).toMatchObject({
        stopped: true,
        checked: 0,
      });
      NOW = new Date(NOW.getTime() + 121_000);
      expect(deps.gate.allBlocked()).toBe(false);
    });
  });

  describe('repositories that leave the selection', () => {
    const list = (ids: bigint[], extra = 0) => {
      fake.listed = ids.map(id => ({
        githubRepositoryId: id,
        fullName: `octo-org/r${id}`,
        private: true,
        defaultBranch: 'main',
      }));
      fake.listTotal = ids.length + extra;
    };

    it('disables a row that is gone from a complete list, and brings it back when it returns', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      const keep = await repoWithProject(inst, ghId(), {
        syncRequestedAt: null,
      });
      const drop = await repoWithProject(inst, ghId(), {
        syncRequestedAt: new Date(NOW.getTime() - 1000),
      });
      list([keep.repo.githubRepositoryId]);
      expect(await syncInstallationRepositories(deps, inst.id)).toMatchObject({
        result: 'synced',
        vanished: 1,
      });
      expect(await reload(drop.repo.id)).toMatchObject({
        enabled: false,
        syncStatus: 'not-found',
        syncRequestedAt: null,
        projectId: drop.project.id,
      });
      expect((await reload(keep.repo.id)).enabled).toBe(true);

      await db.githubInstallation.update({
        where: { id: inst.id },
        data: { repositoriesSyncRequestedAt: NOW },
      });
      list([keep.repo.githubRepositoryId, drop.repo.githubRepositoryId]);
      await syncInstallationRepositories(deps, inst.id);
      expect(await reload(drop.repo.id)).toMatchObject({
        enabled: true,
        syncStatus: 'pending',
      });
      expect((await reload(drop.repo.id)).syncRequestedAt).not.toBeNull();
    });

    it('does not treat a repository beyond the first 50 as gone when the list was cut', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      const beyond = await repoWithProject(inst, ghId(), {
        syncRequestedAt: null,
      });
      list([ghId()], 59); // 60 in all, one read
      await syncInstallationRepositories(deps, inst.id);
      expect((await reload(beyond.repo.id)).enabled).toBe(true);
    });

    it('counts only enabled rows against the limit of 50', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      for (let i = 0; i < 49; i++)
        await repoWithProject(inst, ghId(), { syncRequestedAt: null });
      for (let i = 0; i < 5; i++)
        await repoWithProject(inst, ghId(), {
          syncRequestedAt: null,
          enabled: false,
          syncStatus: 'not-found',
        });
      const present = (
        await db.githubRepository.findMany({
          where: { installationId: inst.id, enabled: true },
        })
      ).map(r => r.githubRepositoryId);
      const fresh1 = ghId();
      const fresh2 = ghId();
      list([...present, fresh1, fresh2]);
      fake.listTotal = 50; // the list holds 49 + 2 > 50 entries: only the first 50 may be read
      await syncInstallationRepositories(deps, inst.id);
      const created = await db.githubRepository.findMany({
        where: {
          installationId: inst.id,
          githubRepositoryId: { in: [fresh1, fresh2] },
        },
      });
      expect(created).toHaveLength(1); // 49 enabled + 1 = 50, the 51st is left out
    });

    it('deletes a dropped repository and its project after 30 days, with the notifications that name the project', async () => {
      await fresh();
      const { purgeDroppedRepositories } =
        await import('@/app/lib/github-app/maintenance');
      const t = await team();
      const inst = await installation(t.id);
      const old = await repoWithProject(inst, ghId(), {
        enabled: false,
        syncStatus: 'not-found',
        syncRequestedAt: null,
      });
      const young = await repoWithProject(inst, ghId(), {
        enabled: false,
        syncStatus: 'not-found',
        syncRequestedAt: null,
      });
      const userDisabled = await repoWithProject(inst, ghId(), {
        enabled: false,
        syncRequestedAt: null,
      });
      await db.$executeRaw`UPDATE github_repositories SET "updatedAt" = ${new Date(NOW.getTime() - 31 * DAY).toISOString()}::timestamp WHERE id IN (${old.repo.id}, ${userDisabled.repo.id})`;
      const note = (projectId: string, key: string, metadata: object) =>
        db.userNotification.create({
          data: {
            userId,
            type: 'supply_chain.finding.test',
            title: 't',
            body: 'b',
            dedupeKey: `${tag}-${key}`,
            metadata,
          },
        });
      const mine = await note(old.project.id, 'a', {
        projectId: old.project.id,
      });
      const vendor = await note(old.project.id, 'b', { vendorId: 'v1' });
      const other = await note(young.project.id, 'c', {
        projectId: young.project.id,
      });

      const result = await purgeDroppedRepositories(db, () => NOW);
      expect(result).toMatchObject({ repositories: 1, projects: 1, failed: 0 });
      expect(
        await db.githubRepository.findUnique({ where: { id: old.repo.id } })
      ).toBeNull();
      expect(
        await db.supplyChainProject.findUnique({
          where: { id: old.project.id },
        })
      ).toBeNull();
      expect(
        await db.userNotification.findUnique({ where: { id: mine.id } })
      ).toBeNull();
      for (const keep of [vendor.id, other.id])
        expect(
          await db.userNotification.findUnique({ where: { id: keep } })
        ).not.toBeNull();
      expect(
        await db.githubRepository.findUnique({ where: { id: young.repo.id } })
      ).not.toBeNull();
      expect(
        await db.githubRepository.findUnique({
          where: { id: userDisabled.repo.id },
        })
      ).not.toBeNull(); // a row the team disabled itself keeps its status and stays (only `not-found` rows go)
    });
  });

  describe('installation hints and the brake on 404', () => {
    it('three 404s with no installation found withdraw the removal; one found lets the others go', async () => {
      await fresh();
      const t = await team();
      const gone = [
        await installation(t.id),
        await installation(t.id),
        await installation(t.id),
      ];
      fake.installationState = new GithubApiError('not-found', 404);
      const first = await reconcileInstallations(deps);
      expect(first).toMatchObject({ removed: 0, withheld: 3 });
      for (const i of gone)
        expect(
          (
            await db.githubInstallation.findUniqueOrThrow({
              where: { id: i.id },
            })
          ).removedAt
        ).toBeNull();

      // one is found: the 404s are believed
      deps.gate = new RateLimitGate(() => NOW);
      fake.installationStates.set(gone[0]!.githubInstallationId, {
        suspended: false,
      });
      const second = await reconcileInstallations(deps);
      expect(second).toMatchObject({ removed: 2, checked: 3 });
    });

    it('the single-installation path is braked the same way', async () => {
      await fresh();
      const t = await team();
      fake.installationState = new GithubApiError('not-found', 404);
      const results: string[] = [];
      for (let i = 0; i < 3; i++) {
        const inst = await installation(t.id, {
          repositoriesSyncRequestedAt: NOW,
        });
        results.push(
          (await syncInstallationRepositories(deps, inst.id)).result
        );
      }
      expect(results).toEqual(['removed', 'removed', 'failed']);
    });

    it('a failed check is not repeated at once', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      fake.installationState = new GithubApiError('server', 502);
      expect(await syncInstallationRepositories(deps, inst.id)).toEqual({
        result: 'failed',
      });
      fake.calls = [];
      expect(await syncInstallationRepositories(deps, inst.id)).toEqual({
        result: 'throttled',
      });
      expect(fake.calls).toEqual([]);
    });

    it('an unsuspend marks the enabled repositories that have no mark', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id, {
        suspendedAt: new Date(NOW.getTime() - DAY),
        repositoriesSyncRequestedAt: NOW,
      });
      const on = await repoWithProject(inst, ghId(), { syncRequestedAt: null });
      const off = await repoWithProject(inst, ghId(), {
        syncRequestedAt: null,
        enabled: false,
      });
      fake.listed = [
        {
          githubRepositoryId: on.repo.githubRepositoryId,
          fullName: on.repo.fullName,
          private: true,
          defaultBranch: 'main',
        },
      ];
      await syncInstallationRepositories(deps, inst.id);
      expect((await reload(on.repo.id)).syncRequestedAt).toEqual(NOW);
      expect((await reload(off.repo.id)).syncRequestedAt).toBeNull();
    });

    it('a reinstall whose old installation still looks active: it is asked first, then its project moves', async () => {
      await fresh();
      const t = await team();
      const oldInst = await installation(t.id);
      const id = ghId();
      const { project, repo: oldRepo } = await repoWithProject(oldInst, id, {
        syncRequestedAt: null,
      });
      const newInst = await installation(t.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      fake.installationStates.set(
        oldInst.githubInstallationId,
        new GithubApiError('not-found', 404)
      );
      fake.listed = [
        {
          githubRepositoryId: id,
          fullName: 'octo-org/r',
          private: true,
          defaultBranch: 'main',
        },
      ];
      await syncInstallationRepositories(deps, newInst.id);
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: oldInst.id },
          })
        ).removedAt
      ).not.toBeNull();
      expect(
        (
          await db.githubRepository.findFirstOrThrow({
            where: { installationId: newInst.id },
          })
        ).projectId
      ).toBe(project.id);
      expect((await reload(oldRepo.id)).projectId).toBeNull();
    });

    it('slugs: a long name that clashes gets suffixes inside 100 characters, also against suffixed ones', async () => {
      await fresh();
      const t = await team();
      const long = `${'a'.repeat(39)}/${'b'.repeat(100)}`;
      const inst = await installation(t.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      fake.listed = [1, 2, 3].map(n => ({
        githubRepositoryId: ghId(),
        fullName: long,
        private: true,
        defaultBranch: 'main',
      }));
      await syncInstallationRepositories(deps, inst.id);
      const slugs = (
        await db.supplyChainProject.findMany({ where: { teamId: t.id } })
      ).map(p => p.slug);
      expect(new Set(slugs).size).toBe(3);
      for (const slug of slugs) expect(slug.length).toBeLessThanOrEqual(100);
    });
  });

  describe('purge', () => {
    it('keeps going after an installation that fails, stops at its time budget, and takes one without rows', async () => {
      await fresh();
      const t = await team();
      const past = new Date(NOW.getTime() - REMOVED_RETENTION_MS - 1000);
      const empty = await installation(t.id, { removedAt: past });
      const bad = await installation(t.id, { removedAt: past });
      const real = db.$transaction.bind(db);
      let n = 0;
      const flaky = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === '$transaction')
            return (fn: never, opts: never) => {
              if (++n === 1) return Promise.reject(new Error('boom'));
              return real(fn, opts);
            };
          return Reflect.get(target, prop, receiver);
        },
      }) as PrismaClient;
      const result = await purgeRemovedInstallations(flaky, () => NOW);
      expect(result).toMatchObject({ installations: 1, failed: 1 });
      const left = [empty, bad].filter(Boolean);
      const remaining = await db.githubInstallation.count({
        where: { id: { in: left.map(i => i.id) } },
      });
      expect(remaining).toBe(1);
      expect(await purgeRemovedInstallations(db, () => NOW, 0)).toEqual({
        installations: 0,
        projects: 0,
        failed: 0,
      });
    });

    it('deletes the notifications that name the purged projects', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id, {
        removedAt: new Date(NOW.getTime() - REMOVED_RETENTION_MS - 1000),
      });
      const { project } = await repoWithProject(inst, ghId());
      const hit = await db.userNotification.create({
        data: {
          userId,
          type: 'supply_chain.finding.test',
          title: 't',
          body: 'b',
          dedupeKey: `${tag}-purge`,
          metadata: { projectId: project.id },
        },
      });
      await purgeRemovedInstallations(db, () => NOW);
      expect(
        await db.userNotification.findUnique({ where: { id: hit.id } })
      ).toBeNull();
    });
  });

  describe('deleted team and deleted project', () => {
    it('a deleted team starts the 30 days from its deletedAt, and the purge then deletes the projects', async () => {
      await fresh();
      const { removeInstallationsOfDeletedTeams } =
        await import('@/app/lib/github-app/maintenance');
      const deletedAt = new Date(NOW.getTime() - REMOVED_RETENTION_MS - 5000);
      const gone = await team({ deletedAt });
      const young = await team({ deletedAt: new Date(NOW.getTime() - DAY) });
      const live = await team();
      const old = await installation(gone.id);
      const recent = await installation(young.id);
      const alive = await installation(live.id);
      const oldRepo = await repoWithProject(old, ghId());
      const recentRepo = await repoWithProject(recent, ghId());
      const liveRepo = await repoWithProject(alive, ghId());

      expect(await removeInstallationsOfDeletedTeams(db)).toBe(2);
      const row = (id: string) =>
        db.githubInstallation.findUniqueOrThrow({ where: { id } });
      expect((await row(old.id)).removedAt).toEqual(deletedAt);
      expect((await row(recent.id)).removedAt).toEqual(young.deletedAt);
      expect((await row(alive.id)).removedAt).toBeNull();
      expect((await reload(oldRepo.repo.id)).enabled).toBe(false);
      expect((await reload(liveRepo.repo.id)).enabled).toBe(true);
      expect(await removeInstallationsOfDeletedTeams(db)).toBe(0); // idempotent

      const purged = await purgeRemovedInstallations(db, () => NOW);
      expect(purged.installations).toBe(1);
      expect(
        await db.supplyChainProject.findUnique({
          where: { id: oldRepo.project.id },
        })
      ).toBeNull();
      expect(
        await db.supplyChainProject.findUnique({
          where: { id: recentRepo.project.id },
        })
      ).not.toBeNull(); // 29 days: not yet
      expect(
        await db.supplyChainProject.findUnique({
          where: { id: liveRepo.project.id },
        })
      ).not.toBeNull();
    });

    it('the daily job does it before it asks GitHub (no call for the installation of a deleted team)', async () => {
      await fresh();
      const gone = await team({ deletedAt: new Date(NOW.getTime() - DAY) });
      const inst = await installation(gone.id);
      fake.calls = [];
      const result = await runDaily(deps);
      expect(result.teamDeleted).toBe(1);
      expect(fake.calls).toEqual([]);
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: inst.id },
          })
        ).removedAt
      ).not.toBeNull();
    });

    it('a repository whose project was deleted is not brought back by a list that has it again', async () => {
      await fresh();
      const t = await team();
      const inst = await installation(t.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      const { project, repo } = await repoWithProject(inst, ghId(), {
        enabled: false,
        syncStatus: 'not-found',
        syncRequestedAt: null,
      });
      await db.supplyChainProject.update({
        where: { id: project.id },
        data: { deletedAt: NOW },
      });
      fake.listed = [
        {
          githubRepositoryId: repo.githubRepositoryId,
          fullName: repo.fullName,
          private: true,
          defaultBranch: 'main',
        },
      ];
      await syncInstallationRepositories(deps, inst.id);
      expect(await reload(repo.id)).toMatchObject({
        enabled: false,
        syncStatus: 'not-found',
      });
    });
  });

  describe('order of installations', () => {
    it('one that keeps failing does not hold the front of the line', async () => {
      await fresh();
      const t = await team();
      const bad: string[] = [];
      for (let i = 0; i < 12; i++) {
        const inst = await installation(t.id, {
          repositoriesSyncRequestedAt: new Date(NOW.getTime() - 100_000 + i),
        });
        bad.push(inst.id);
        deps.gate.deferInstallation(inst.id);
      }
      const good = await installation(t.id, {
        repositoriesSyncRequestedAt: NOW,
      });
      fake.listed = [];
      const outcome = await runTick(deps);
      expect(outcome.installations).toBe(1);
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: good.id },
          })
        ).repositoriesSyncRequestedAt
      ).toBeNull();
    });
  });

  describe('a sync that throws', () => {
    /** A db whose first `$transaction` (the lock of a sync) fails; everything else is the real client. */
    const failingOnce = () => {
      const real = db.$transaction.bind(db);
      let n = 0;
      return new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === '$transaction')
            return (fn: never, opts: never) =>
              ++n === 1
                ? Promise.reject(new Error('secret ghs_token in a message'))
                : real(fn, opts);
          return Reflect.get(target, prop, receiver);
        },
      }) as PrismaClient;
    };

    it('the round goes on: the other repositories are synced, the crash is counted, and no message is logged', async () => {
      await fresh();
      const { logger } = await import('@/app/lib/monitoring/logger');
      const errors = vi
        .spyOn(logger, 'error')
        .mockImplementation(() => undefined);
      try {
        const t = await team();
        const inst = await installation(t.id);
        const ids: string[] = [];
        for (let i = 0; i < 3; i++) {
          const r = await repoWithProject(inst, ghId());
          fake.setRepo(r.repo.githubRepositoryId, null, 7 + i);
          ids.push(r.repo.id);
        }
        const outcome = await runTick({ ...deps, db: failingOnce() });
        expect(outcome.repositories.filter(r => r === 'crashed')).toHaveLength(
          1
        );
        expect(outcome.repositories.filter(r => r === 'failed')).toHaveLength(
          2
        );
        const statuses = await Promise.all(
          ids.map(async id => (await reload(id)).syncStatus)
        );
        expect(statuses.filter(x => x === 'no-lockfile')).toHaveLength(2);
        expect(statuses.filter(x => x === 'pending')).toHaveLength(1);

        const logged = JSON.stringify(errors.mock.calls);
        expect(logged).toContain('GitHub App repository sync crashed');
        expect(logged).toContain('"kind":"Error"');
        expect(logged).not.toContain('secret');
        expect(logged).not.toContain('ghs_token');
      } finally {
        errors.mockRestore();
      }
    });

    it('an installation sync that throws does not stop the round either', async () => {
      await fresh();
      const { logger } = await import('@/app/lib/monitoring/logger');
      const errors = vi
        .spyOn(logger, 'error')
        .mockImplementation(() => undefined);
      try {
        const t = await team();
        const inst = await installation(t.id, {
          repositoriesSyncRequestedAt: NOW,
        });
        const r = await repoWithProject(inst, ghId(), { syncRequestedAt: NOW });
        fake.setRepo(r.repo.githubRepositoryId, null, 7);
        // the first transaction is the installation's lock: it throws; the repository after it is synced
        const outcome = await runTick({ ...deps, db: failingOnce() });
        expect(outcome.installations).toBe(1);
        expect(outcome.repositories).toEqual(['failed']);
        expect(JSON.stringify(errors.mock.calls)).toContain(
          'GitHub App installation sync crashed'
        );
        expect(JSON.stringify(errors.mock.calls)).not.toContain('secret');
        expect((await reload(r.repo.id)).syncStatus).toBe('no-lockfile');
      } finally {
        errors.mockRestore();
      }
    });
  });

  describe('purge of dropped repositories that fails once', () => {
    it('counts the failure, goes on with the other rows, and logs only the kind', async () => {
      await fresh();
      const { purgeDroppedRepositories } =
        await import('@/app/lib/github-app/maintenance');
      const { logger } = await import('@/app/lib/monitoring/logger');
      const errors = vi
        .spyOn(logger, 'error')
        .mockImplementation(() => undefined);
      try {
        const t = await team();
        const inst = await installation(t.id);
        const rows = [
          await repoWithProject(inst, ghId(), {
            enabled: false,
            syncStatus: 'not-found',
            syncRequestedAt: null,
          }),
          await repoWithProject(inst, ghId(), {
            enabled: false,
            syncStatus: 'not-found',
            syncRequestedAt: null,
          }),
        ];
        const old = new Date(NOW.getTime() - 31 * DAY).toISOString();
        await db.$executeRaw`UPDATE github_repositories SET "updatedAt" = ${old}::timestamp WHERE id IN (${rows[0]!.repo.id}, ${rows[1]!.repo.id})`;
        const real = db.$transaction.bind(db);
        let n = 0;
        const flaky = new Proxy(db, {
          get(target, prop, receiver) {
            if (prop === '$transaction')
              return (fn: never, opts: never) =>
                ++n === 1
                  ? Promise.reject(new Error('secret detail'))
                  : real(fn, opts);
            return Reflect.get(target, prop, receiver);
          },
        }) as PrismaClient;

        const result = await purgeDroppedRepositories(flaky, () => NOW);
        expect(result).toMatchObject({
          repositories: 1,
          projects: 1,
          failed: 1,
        });
        const left = await db.githubRepository.count({
          where: { id: { in: rows.map(r => r.repo.id) } },
        });
        expect(left).toBe(1); // one went, the one that failed is for the next day
        expect(JSON.stringify(errors.mock.calls)).toContain(
          'dropped repository purge failed'
        );
        expect(JSON.stringify(errors.mock.calls)).not.toContain('secret');
      } finally {
        errors.mockRestore();
      }
    });
  });

  describe('purge: rows without a usable project', () => {
    it('takes an installation whose rows have no project, or only a project of another team, and deletes nothing foreign', async () => {
      await fresh();
      const { purgeDroppedRepositories } =
        await import('@/app/lib/github-app/maintenance');
      const t = await team();
      const other = await team();
      const past = new Date(NOW.getTime() - REMOVED_RETENTION_MS - 1000);
      const noProject = await installation(t.id, { removedAt: past });
      const orphan = await repoWithProject(noProject, ghId());
      await db.githubRepository.update({
        where: { id: orphan.repo.id },
        data: { projectId: null },
      });
      const crossed = await installation(t.id, { removedAt: past });
      const foreign = await repoWithProject(crossed, ghId(), {}, other.id);

      const result = await purgeRemovedInstallations(db, () => NOW);
      expect(result).toMatchObject({
        installations: 2,
        projects: 0,
        failed: 0,
      });
      expect(
        await db.githubInstallation.count({
          where: { id: { in: [noProject.id, crossed.id] } },
        })
      ).toBe(0);
      expect(
        await db.supplyChainProject.findUnique({
          where: { id: foreign.project.id },
        })
      ).not.toBeNull();
      expect(
        await db.supplyChainProject.findUnique({
          where: { id: orphan.project.id },
        })
      ).not.toBeNull();

      // a dropped repository without a project goes alone
      const live = await installation(t.id);
      const dropped = await repoWithProject(live, ghId(), {
        enabled: false,
        syncStatus: 'not-found',
        syncRequestedAt: null,
      });
      await db.githubRepository.update({
        where: { id: dropped.repo.id },
        data: { projectId: null },
      });
      const old = new Date(NOW.getTime() - 31 * DAY).toISOString();
      await db.$executeRaw`UPDATE github_repositories SET "updatedAt" = ${old}::timestamp WHERE id = ${dropped.repo.id}`;
      expect(await purgeDroppedRepositories(db, () => NOW)).toMatchObject({
        repositories: 1,
        projects: 0,
        failed: 0,
      });
      expect(
        await db.githubRepository.findUnique({ where: { id: dropped.repo.id } })
      ).toBeNull();
    });
  });
});

// @vitest-environment node
/**
 * The skip of an incomplete workflow check (ADR-0028 section 4) through `syncRepository` against a real PostgreSQL, with a
 * fake GitHub (no network): a cause the input decides is skipped from the second run, one it does not decide after two
 * in a row, the time of the check stays when a run is skipped, 20 hours end the skip, and a new visibility clears it.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=<throwaway> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-incomplete-skip.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { GithubApiError, type GithubClient } from '@/app/lib/github-app/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';
import { syncRepository } from '@/app/lib/github-app/repo-sync';
import { applyListedRepository } from '@/app/lib/github-app/installation-sync';
import { WORKFLOW_SCAN_VERSION } from '@/app/lib/github-app/workflow-scan';
import { githubInstallationData } from '../../helpers/github-db-fixtures';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const HOUR = 60 * 60 * 1000;
const tag = `ghi-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(9_700_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const hex = (n: number | bigint) => BigInt(n).toString(16).padStart(40, '0');

const PINNED = `on: push
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
const UNPINNED = `on: push
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: some-org/deploy@main
`;
interface FakeFile {
  path: string;
  text: string;
  size?: number;
  mode?: string;
}

/** A GitHub that answers one repository's head from memory, `.github` included. */
class FakeGithub {
  calls: string[] = [];
  head: string | null = hex(1);
  defaultBranch = 'main';
  rootTruncated = false;
  files: FakeFile[] = [];
  rootExtra: Array<{ path: string; type: string; sha: string }> = [];
  failAt: Partial<Record<string, Error>> = {};
  onCall: Partial<Record<string, () => Promise<void>>> = {};
  isPrivate = true;
  private shaOf = new Map<string, string>();
  private textOf = new Map<string, string>();
  private n = 1000;

  private async step(name: string) {
    this.calls.push(name);
    await this.onCall[name]?.();
    const failure = this.failAt[name];
    if (failure) throw failure;
  }
  private sha(text: string) {
    let s = this.shaOf.get(text);
    if (!s) {
      s = hex(++this.n);
      this.shaOf.set(text, s);
      this.textOf.set(s, text);
    }
    return s;
  }
  /** The `.github` tree sha changes whenever its files do. */
  private githubSha() {
    return this.sha(
      JSON.stringify(this.files.filter(f => f.path.startsWith('.github/')))
    );
  }
  async createInstallationToken() {
    await this.step('token');
    return 'ghs_fake';
  }
  async getRepository() {
    await this.step('repo');
    return {
      fullName: 'octo-org/app',
      private: this.isPrivate,
      defaultBranch: this.defaultBranch,
    };
  }
  async getBranchHead() {
    await this.step('head');
    return this.head;
  }
  async getTree() {
    await this.step('tree');
    const github = this.files.some(f => f.path.startsWith('.github/'));
    return {
      truncated: this.rootTruncated,
      tree: [
        { path: 'src', type: 'tree', sha: hex(2) },
        ...(github
          ? [{ path: '.github', type: 'tree', sha: this.githubSha() }]
          : []),
        ...this.files
          .filter(f => !f.path.includes('/'))
          .map(f => ({
            path: f.path,
            type: 'blob',
            sha: this.sha(f.text),
            size: f.size ?? f.text.length,
            mode: '100644',
          })),
        ...this.rootExtra,
      ],
    };
  }
  async getBlob(_t: string, _id: bigint, sha: string) {
    await this.step('blob');
    return Buffer.from(this.textOf.get(sha) ?? '');
  }
  async getGithubTree(
    _t: string,
    _id: bigint,
    entry: { path: string; type: string; sha: string }
  ) {
    await this.step('github-tree');
    expect(entry).toMatchObject({ path: '.github', type: 'tree' });
    const dirs = new Set<string>();
    const blobs = this.files
      .filter(f => f.path.startsWith('.github/'))
      .map(f => {
        const rel = f.path.slice('.github/'.length);
        dirs.add(rel.split('/')[0]);
        return {
          path: rel,
          type: 'blob',
          sha: this.sha(f.text),
          size: f.size ?? f.text.length,
          mode: f.mode ?? '100644',
        };
      });
    return {
      truncated: false,
      tree: [
        ...[...dirs].map(d => ({ path: d, type: 'tree', sha: hex(3) })),
        ...blobs,
      ],
    };
  }
  async getWorkflowBlob(_t: string, _id: bigint, sha: string) {
    await this.step('workflow-blob');
    return Buffer.from(this.textOf.get(sha) ?? '');
  }
}

describe.skipIf(!url)(
  'skip of an incomplete workflow check against PostgreSQL',
  () => {
    let db: PrismaClient;
    let seq = 0;
    let fake: FakeGithub;
    let NOW: Date;
    let check: SyncDeps['check'];
    const teamIds: string[] = [];
    const vendorSlugs = ['github', 'aws', 'sentry'];

    let clock: (() => number) | undefined;
    const deps = (workflowScan = true): SyncDeps => ({
      clock,
      db,
      client: fake as unknown as GithubClient,
      signer: { sign: async () => 'c2ln' },
      appId: '12345',
      now: () => NOW,
      gate: new RateLimitGate(() => NOW),
      check,
      workflowScan,
    });

    const setup = async (enabled = true) => {
      fake = new FakeGithub();
      clock = undefined;
      NOW = new Date();
      const t = await db.team.create({
        data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}` },
      });
      teamIds.push(t.id);
      const inst = await db.githubInstallation.create({
        data: githubInstallationData(t.id, base + BigInt(++seq), {
          workflowScanEnabledAt: enabled ? NOW : null,
        }),
      });
      const project = await db.supplyChainProject.create({
        data: {
          teamId: t.id,
          name: `${tag}-p${++seq}`,
          slug: `${tag}-p${seq}`,
        },
      });
      const repo = await db.githubRepository.create({
        data: {
          installationId: inst.id,
          githubRepositoryId: base + 50_000n + BigInt(++seq),
          fullName: 'octo-org/app',
          private: true,
          defaultBranch: 'main',
          projectId: project.id,
          syncRequestedAt: new Date(NOW.getTime() - 1000),
        },
      });
      return { team: t, inst, project, repo };
    };
    const sync = async (repoId: string, workflowScan = true) => {
      await db.githubRepository.update({
        where: { id: repoId },
        data: { syncRequestedAt: new Date(NOW.getTime() - 1000) },
      });
      NOW = new Date(NOW.getTime() + 60_000);
      return syncRepository(deps(workflowScan), repoId);
    };
    const reload = (id: string) =>
      db.githubRepository.findUniqueOrThrow({ where: { id } });
    const findings = (projectId: string) =>
      db.workflowFinding.findMany({
        where: { projectId },
        orderBy: { key: 'asc' },
      });

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 6 });
      // the real dependency check, as in the stage 1 test (its notifications go nowhere)
      check = (await import('@/app/lib/supply-chain/check-service')).runCheck;
      const queue = await import('@/app/lib/supply-chain/notify-queue');
      queue.setNotifyQueueForTesting({ add: (async () => undefined) as never });
      for (const slug of vendorSlugs)
        await db.saasVendor.upsert({
          where: { slug },
          create: { slug, displayName: slug },
          update: {},
        });
    });
    afterAll(async () => {
      if (!db) return;
      await db.supplyChainProject.deleteMany({
        where: { teamId: { in: teamIds } },
      });
      await db.team.deleteMany({ where: { id: { in: teamIds } } });
      await db.$disconnect();
    });

    const incomplete = async (id: string) => {
      const r = await reload(id);
      return {
        sha: r.workflowIncompleteInputSha,
        version: r.workflowIncompleteVersion,
        at: r.workflowIncompleteAt,
        status: r.workflowScanStatus,
      };
    };
    const reads = () =>
      fake.calls.filter(c => c === 'github-tree' || c === 'workflow-blob')
        .length;
    const OVER_CAP = 2 * 1024 * 1024;

    it('a partial run from a limit of the input writes the three columns, and the same input is then not read again', async () => {
      const { repo } = await setup();
      fake.files = [
        { path: '.github/workflows/ci.yml', text: PINNED, size: OVER_CAP },
      ];
      await sync(repo.id);
      const first = await incomplete(repo.id);
      expect(first).toMatchObject({
        status: 'partial',
        version: WORKFLOW_SCAN_VERSION,
      });
      expect(first.sha).toMatch(/^[0-9a-f]{64}$/);
      expect(first.at).toBeInstanceOf(Date);
      const before = reads();
      fake.calls.length = 0;
      await sync(repo.id);
      expect(fake.calls).not.toContain('github-tree');
      expect(fake.calls).not.toContain('workflow-blob');
      expect(before).toBeGreaterThan(0);
      // the time of the check that was made does not move
      expect((await incomplete(repo.id)).at).toEqual(first.at);
    });

    it('an unsupported answer (bad-response) is saved at once and skipped', async () => {
      const { repo } = await setup();
      fake.files = [{ path: '.github/workflows/ci.yml', text: PINNED }];
      fake.failAt['github-tree'] = new GithubApiError('bad-response');
      await sync(repo.id);
      const first = await incomplete(repo.id);
      expect(first).toMatchObject({
        status: 'unsupported',
        version: WORKFLOW_SCAN_VERSION,
      });
      expect(first.sha).not.toBeNull();
      expect(first.at).not.toBeNull();
      fake.calls.length = 0;
      await sync(repo.id);
      expect(fake.calls).not.toContain('github-tree');
    });

    it.each([
      ['a listing that is gone', 'github-tree'],
      ['a file that is gone', 'workflow-blob'],
    ] as const)(
      '%s is read again once, and skipped after two in a row',
      async (_name, step) => {
        const { repo } = await setup();
        fake.files = [{ path: '.github/workflows/ci.yml', text: PINNED }];
        fake.failAt[step] = new GithubApiError('not-found');
        await sync(repo.id);
        // the first run keeps the input and version, and no time: nothing is skipped yet
        expect(await incomplete(repo.id)).toMatchObject({
          version: WORKFLOW_SCAN_VERSION,
          at: null,
        });
        expect((await incomplete(repo.id)).sha).not.toBeNull();
        fake.calls.length = 0;
        await sync(repo.id);
        expect(fake.calls).toContain('github-tree');
        expect((await incomplete(repo.id)).at).not.toBeNull();
        // two in a row: the third is skipped
        fake.calls.length = 0;
        await sync(repo.id);
        expect(fake.calls).not.toContain('github-tree');
        expect(fake.calls).not.toContain('workflow-blob');
      }
    );

    it('20 hours after the check the same input is read again', async () => {
      const { repo } = await setup();
      fake.files = [
        { path: '.github/workflows/ci.yml', text: PINNED, size: OVER_CAP },
      ];
      await sync(repo.id);
      const first = await incomplete(repo.id);
      NOW = new Date(first.at!.getTime() + 20 * HOUR - 120_000);
      fake.calls.length = 0;
      await sync(repo.id);
      expect(fake.calls).not.toContain('github-tree');
      NOW = new Date(first.at!.getTime() + 20 * HOUR);
      fake.calls.length = 0;
      await sync(repo.id);
      expect(fake.calls).toContain('github-tree');
      expect((await incomplete(repo.id)).at!.getTime()).toBeGreaterThan(
        first.at!.getTime()
      );
    });

    it('a changed input is read again, and a complete check clears the columns', async () => {
      const { repo } = await setup();
      fake.files = [
        { path: '.github/workflows/ci.yml', text: PINNED, size: OVER_CAP },
      ];
      await sync(repo.id);
      expect((await incomplete(repo.id)).sha).not.toBeNull();
      fake.files = [{ path: '.github/workflows/ci.yml', text: PINNED }];
      fake.calls.length = 0;
      await sync(repo.id);
      expect(fake.calls).toContain('github-tree');
      expect(await incomplete(repo.id)).toMatchObject({
        status: 'ok',
        sha: null,
        version: null,
        at: null,
      });
    });

    it('a new visibility clears the columns (the installation list)', async () => {
      const { repo, inst } = await setup();
      fake.files = [
        { path: '.github/workflows/ci.yml', text: PINNED, size: OVER_CAP },
      ];
      await sync(repo.id);
      expect((await incomplete(repo.id)).at).not.toBeNull();
      await db.$transaction(async tx => {
        await applyListedRepository(tx, {
          installation: { id: inst.id, teamId: inst.teamId, boundById: null },
          now: NOW,
          repo: {
            githubRepositoryId: repo.githubRepositoryId,
            fullName: 'octo-org/app',
            private: false,
            defaultBranch: 'main',
          } as never,
          known: (await tx.githubRepository.findUniqueOrThrow({
            where: { id: repo.id },
          })) as never,
          room: true,
        });
      });
      expect(await incomplete(repo.id)).toMatchObject({
        sha: null,
        version: null,
        at: null,
      });
    });

    it('a run that keeps the mark clears the columns', async () => {
      const { repo } = await setup();
      fake.files = [
        { path: '.github/workflows/ci.yml', text: PINNED, size: OVER_CAP },
      ];
      await sync(repo.id);
      expect((await incomplete(repo.id)).sha).not.toBeNull();
      // a server error of the listing is transient: the mark stays, and the stored key goes
      fake.files = [{ path: '.github/workflows/ci.yml', text: UNPINNED }];
      fake.failAt['github-tree'] = new GithubApiError('server');
      await sync(repo.id);
      expect(await incomplete(repo.id)).toMatchObject({
        sha: null,
        version: null,
        at: null,
      });
    });
  }
);

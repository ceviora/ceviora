// @vitest-environment node
/**
 * A repository whose workflow check always ends `error` or `unsupported` (ADR-0028 section 4) through `syncRepository`
 * against a real PostgreSQL, with a fake GitHub: the run writes the dependency hints of the lockfile it parsed, and the
 * next run with the same lockfile does not parse it again (the version of the incomplete columns counts), while a
 * changed lockfile is parsed and its hints replace the old ones.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=<throwaway> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-incomplete-lockfile-skip.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { GithubApiError, type GithubClient } from '@/app/lib/github-app/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';
import { syncRepository } from '@/app/lib/github-app/repo-sync';
import { WORKFLOW_SCAN_VERSION } from '@/app/lib/github-app/workflow-scan';
import { githubInstallationData } from '../../helpers/github-db-fixtures';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(9_800_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const hex = (n: number | bigint) => BigInt(n).toString(16).padStart(40, '0');

const lockOf = (name: string) =>
  [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    `      '${name}':`,
    '        specifier: ^1.0.0',
    '        version: 1.0.0',
    '',
    'packages:',
    '',
    `  '${name}@1.0.0':`,
    '    resolution: {integrity: sha512-x}',
    '',
    'snapshots:',
    '',
    `  '${name}@1.0.0': {}`,
    '',
  ].join('\n');

/** A GitHub whose `.github` listing always fails with `listingFailure`; the root holds one lockfile. */
class FakeGithub {
  calls: string[] = [];
  lock = lockOf('@sentry/node');
  listingFailure: Error | null = new GithubApiError('forbidden');
  /** With no listing failure: the one workflow of `.github`, and the sha of the `.github` tree. */
  workflow = 'on: push\npermissions:\n  contents: read\njobs: {}\n';
  githubSha = hex(7);
  head = hex(1);
  /** How long the `.github` listing takes (ms). */
  listingDelayMs = 0;
  private lockSha() {
    return hex(5000 + this.lock.length);
  }
  async createInstallationToken() {
    return 'ghs_fake';
  }
  async getRepository() {
    return {
      fullName: 'octo-org/app',
      private: true,
      defaultBranch: 'main',
    };
  }
  async getBranchHead() {
    return this.head;
  }
  async getTree() {
    this.calls.push('tree');
    return {
      truncated: false,
      tree: [
        {
          path: 'pnpm-lock.yaml',
          type: 'blob',
          sha: this.lockSha(),
          size: this.lock.length,
          mode: '100644',
        },
        { path: '.github', type: 'tree', sha: this.githubSha },
      ],
    };
  }
  async getBlob() {
    this.calls.push('blob');
    return Buffer.from(this.lock);
  }
  async getGithubTree() {
    this.calls.push('github-tree');
    if (this.listingDelayMs > 0)
      await new Promise(r => setTimeout(r, this.listingDelayMs));
    if (this.listingFailure) throw this.listingFailure;
    return {
      truncated: false,
      tree: [
        { path: 'workflows', type: 'tree', sha: hex(8) },
        {
          path: 'workflows/ci.yml',
          type: 'blob',
          sha: hex(9),
          size: this.workflow.length,
          mode: '100644',
        },
      ],
    };
  }
  async getWorkflowBlob() {
    this.calls.push('workflow-blob');
    return Buffer.from(this.workflow);
  }
}

describe.skipIf(!url)(
  'an incomplete workflow check and the lockfile parse against PostgreSQL',
  () => {
    let db: PrismaClient;
    let fake: FakeGithub;
    let NOW: Date;
    let seq = 0;
    let check: SyncDeps['check'];
    const teamIds: string[] = [];

    let clock: (() => number) | undefined;
    let deadlineMs: number | undefined;
    const deps = (): SyncDeps => ({
      clock,
      deadlineMs,
      db,
      client: fake as unknown as GithubClient,
      signer: { sign: async () => 'c2ln' },
      appId: '12345',
      now: () => NOW,
      gate: new RateLimitGate(() => NOW),
      check,
      workflowScan: true,
    });

    const setup = async () => {
      fake = new FakeGithub();
      clock = undefined;
      deadlineMs = undefined;
      NOW = new Date();
      const team = await db.team.create({
        data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}` },
      });
      teamIds.push(team.id);
      const inst = await db.githubInstallation.create({
        data: githubInstallationData(team.id, base + BigInt(++seq), {
          workflowScanEnabledAt: NOW,
        }),
      });
      const project = await db.supplyChainProject.create({
        data: {
          teamId: team.id,
          name: `${tag}-p${++seq}`,
          slug: `${tag}-p${seq}`,
        },
      });
      return db.githubRepository.create({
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
    };
    const sync = async (id: string) => {
      await db.githubRepository.update({
        where: { id },
        data: { syncRequestedAt: new Date(NOW.getTime() - 1000) },
      });
      NOW = new Date(NOW.getTime() + 60_000);
      fake.calls = [];
      return syncRepository(deps(), id);
    };
    const hintOf = async (repositoryId: string, slug: string) =>
      (
        await db.githubRepositoryVendorHint.findFirst({
          where: { repositoryId, vendor: { slug } },
        })
      )?.evidence ?? null;

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 6 });
      check = (await import('@/app/lib/supply-chain/check-service')).runCheck;
      const queue = await import('@/app/lib/supply-chain/notify-queue');
      queue.setNotifyQueueForTesting({ add: (async () => undefined) as never });
      for (const slug of ['sentry', 'aws'])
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

    it.each([
      ['error', new GithubApiError('forbidden')],
      ['unsupported', new GithubApiError('bad-response')],
    ] as const)(
      'a check that ends %s writes the dependency hints, and the same lockfile is not parsed again',
      async (status, failure) => {
        const repo = await setup();
        fake.listingFailure = failure;
        await sync(repo.id);
        const first = await db.githubRepository.findUniqueOrThrow({
          where: { id: repo.id },
        });
        expect(first).toMatchObject({
          syncStatus: 'ok',
          workflowScanStatus: status,
          workflowScanVersion: null,
          workflowIncompleteVersion: WORKFLOW_SCAN_VERSION,
        });
        expect(fake.calls).toContain('blob');
        expect(await hintOf(repo.id, 'sentry')).toEqual([
          { kind: 'dependency', value: '@sentry/node' },
        ]);

        // the same lockfile: no parse, and the hints are still there
        await sync(repo.id);
        expect(fake.calls).toContain('tree');
        expect(fake.calls).not.toContain('blob');
        expect(await hintOf(repo.id, 'sentry')).toEqual([
          { kind: 'dependency', value: '@sentry/node' },
        ]);

        // a changed lockfile is parsed again, and its hints replace the old ones
        fake.lock = lockOf('aws-sdk');
        await sync(repo.id);
        expect(fake.calls).toContain('blob');
        expect(await hintOf(repo.id, 'aws')).toEqual([
          { kind: 'dependency', value: 'aws-sdk' },
        ]);
        expect(await hintOf(repo.id, 'sentry')).toBeNull();
      }
    );

    it('a transient failure still parses the lockfile on every run (the mark stays)', async () => {
      const repo = await setup();
      fake.listingFailure = new GithubApiError('server');
      await sync(repo.id);
      expect(await hintOf(repo.id, 'sentry')).toEqual([
        { kind: 'dependency', value: '@sentry/node' },
      ]);
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: repo.id },
          })
        ).workflowIncompleteVersion
      ).toBeNull();
      await sync(repo.id);
      expect(fake.calls).toContain('blob');
    });

    it('a run postponed for time after the lockfile was parsed still writes its dependency hints', async () => {
      const repo = await setup();
      fake.listingFailure = null;
      await sync(repo.id);
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: repo.id },
          })
        ).workflowScanStatus
      ).toBe('ok');
      expect(await hintOf(repo.id, 'sentry')).toEqual([
        { kind: 'dependency', value: '@sentry/node' },
      ]);

      // a new dependency and a changed `.github`, and the time of the workflow part is already over
      fake.lock = lockOf('aws-sdk');
      fake.githubSha = hex(70);
      fake.head = hex(2);
      let first = true;
      clock = () => {
        if (!first) return 1e12;
        first = false;
        return 0;
      };
      await sync(repo.id);
      expect(fake.calls).not.toContain('github-tree');
      expect(await hintOf(repo.id, 'aws')).toEqual([
        { kind: 'dependency', value: 'aws-sdk' },
      ]);

      // the same lockfile is not parsed again, and its hints stay
      clock = undefined;
      await sync(repo.id);
      expect(fake.calls).not.toContain('blob');
      expect(await hintOf(repo.id, 'aws')).toEqual([
        { kind: 'dependency', value: 'aws-sdk' },
      ]);
    });

    it('a workflow part that outlives its time after the lockfile was parsed writes its dependency hints', async () => {
      const repo = await setup();
      fake.listingFailure = null;
      await sync(repo.id);
      expect(await hintOf(repo.id, 'sentry')).not.toBeNull();

      // a new dependency and a changed `.github`; the listing takes 1 s but only 200 ms are left for the part
      fake.lock = lockOf('aws-sdk');
      fake.githubSha = hex(70);
      fake.head = hex(2);
      fake.listingDelayMs = 1000;
      deadlineMs = 600_000;
      let calls = 0;
      // the call that fixes the end, the one that measures what is left, and then a time that leaves plenty
      clock = () => (++calls === 1 ? 0 : calls === 2 ? deadlineMs! - 200 : 0);
      await sync(repo.id);
      expect(fake.calls).toContain('github-tree');
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: repo.id },
          })
        ).workflowScanStatus
      ).toBe('partial');
      expect(await hintOf(repo.id, 'aws')).toEqual([
        { kind: 'dependency', value: 'aws-sdk' },
      ]);

      // the same lockfile is not parsed again
      clock = undefined;
      deadlineMs = undefined;
      fake.listingDelayMs = 0;
      await sync(repo.id);
      expect(fake.calls).not.toContain('blob');
    });
  }
);

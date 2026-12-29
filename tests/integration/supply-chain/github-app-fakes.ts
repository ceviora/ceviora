/**
 * Shared fakes for the GitHub App database tests: a GitHub whose repository holds one pnpm lockfile and a `.github`
 * listing that can fail or be slow, and the `SyncDeps` that go with it.
 */
import { createHash } from 'node:crypto';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import type { GithubClient } from '@/app/lib/github-app/client';
import { GithubApiError } from '@/app/lib/github-app/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';
import { syncRepository } from '@/app/lib/github-app/repo-sync';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';

export const hex = (n: number | bigint) =>
  BigInt(n).toString(16).padStart(40, '0');

export const lockOf = (name: string) =>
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
export class FakeGithub {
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
    return hex(
      BigInt('0x' + createHash('sha1').update(this.lock).digest('hex'))
    );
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
  /** A failure of the workflow blob read (`not-found` makes the run partial). */
  blobFailure: Error | null = null;
  async getWorkflowBlob() {
    this.calls.push('workflow-blob');
    if (this.blobFailure) throw this.blobFailure;
    return Buffer.from(this.workflow);
  }
}

/** The `SyncDeps` for `fake` against `db`; `now` is read each time so a test can move the clock. */
export const makeSyncDeps = (
  db: PrismaClient,
  fake: FakeGithub,
  now: () => Date,
  extra: Partial<SyncDeps> & Pick<SyncDeps, 'check'>
): SyncDeps => ({
  db,
  client: fake as unknown as GithubClient,
  signer: { sign: async () => 'c2ln' },
  appId: '12345',
  now,
  gate: new RateLimitGate(now),
  workflowScan: true,
  ...extra,
});

const FIXTURE_BASE =
  BigInt(9_600_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
let fixtureSeq = 0;

/**
 * An installation, a project and a repository for `teamId` (the caller makes and removes the team), and a `sync` that
 * asks for a sync of the repository, moves the clock 60 seconds on, clears `fake.calls` and runs `syncRepository`.
 */
export const createRepoFixture = async (
  db: PrismaClient,
  fake: FakeGithub,
  options: {
    teamId: string;
    check: SyncDeps['check'];
    enabled?: boolean;
    workflowScan?: boolean;
  }
) => {
  const seq = ++fixtureSeq;
  let now = new Date();
  const inst = await db.githubInstallation.create({
    data: githubInstallationData(options.teamId, FIXTURE_BASE + BigInt(seq), {
      workflowScanEnabledAt: now,
    }),
  });
  const project = await db.supplyChainProject.create({
    data: {
      teamId: options.teamId,
      name: `fx-${FIXTURE_BASE}-p${seq}`,
      slug: `fx-${FIXTURE_BASE}-p${seq}`,
    },
  });
  const repo = await db.githubRepository.create({
    data: githubRepositoryData(inst.id, FIXTURE_BASE + 50_000n + BigInt(seq), {
      projectId: project.id,
      enabled: options.enabled ?? true,
      syncRequestedAt: new Date(now.getTime() - 1000),
    }),
  });
  const sync = async (workflowScan = options.workflowScan ?? true) => {
    await db.githubRepository.update({
      where: { id: repo.id },
      data: { syncRequestedAt: new Date(now.getTime() - 1000) },
    });
    now = new Date(now.getTime() + 60_000);
    fake.calls = [];
    return syncRepository(
      makeSyncDeps(db, fake, () => now, {
        check: options.check,
        workflowScan,
      }),
      repo.id
    );
  };
  return { repo, project, sync };
};

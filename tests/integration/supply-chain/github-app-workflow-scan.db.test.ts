// @vitest-environment node
/**
 * The workflow check of the GitHub App sync (ADR-0028) against a real PostgreSQL, with a fake GitHub (no network): when
 * it runs, what it reads, the findings it opens, keeps, closes and reopens (per file, with the baseline), the statuses,
 * the vendor hints and when their time moves, the check turned off during a sync, and the 30-day purge of a deleted
 * project.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=<throwaway> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-workflow-scan.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { GithubApiError, type GithubClient } from '@/app/lib/github-app/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';
import { syncRepository } from '@/app/lib/github-app/repo-sync';
import { runTick } from '@/app/lib/github-app/sync-runner';
import { applyListedRepository } from '@/app/lib/github-app/installation-sync';
import { logger } from '@/app/lib/monitoring/logger';
import {
  purgeDeletedProjectFindings,
  REMOVED_RETENTION_MS,
} from '@/app/lib/github-app/maintenance';
import { WORKFLOW_SCAN_STATUS } from '@/app/lib/github-app/sync-status';
import { WORKFLOW_SCAN_VERSION } from '@/app/lib/github-app/workflow-scan';
import {
  githubWorkflowScansByStatus,
  refreshGithubWorkflowScanMetrics,
} from '@/app/lib/supply-chain/metrics';
import { githubInstallationData } from '../../helpers/github-db-fixtures';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
const tag = `ghw-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(9_300_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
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
const TWO_UNPINNED = `on: push
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: some-org/deploy@main
      - uses: aws-actions/configure-aws-credentials@v4
`;

const lockOf = (names: string[]) =>
  [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    ...names.flatMap(n => [
      `      '${n}':`,
      '        specifier: ^1.0.0',
      '        version: 1.0.0',
    ]),
    '',
    'packages:',
    '',
    ...names.flatMap(n => [
      `  '${n}@1.0.0':`,
      '    resolution: {integrity: sha512-x}',
      '',
    ]),
    'snapshots:',
    '',
    ...names.map(n => `  '${n}@1.0.0': {}`),
    '',
  ].join('\n');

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

describe.skipIf(!url)('GitHub App workflow check against PostgreSQL', () => {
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
      data: { teamId: t.id, name: `${tag}-p${++seq}`, slug: `${tag}-p${seq}` },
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

  it('does nothing of stage 2 with the flag off, or for an installation that did not turn the check on', async () => {
    for (const [flag, enabled] of [
      [false, true],
      [true, false],
    ] as const) {
      const { repo, project } = await setup(enabled);
      fake.files = [{ path: '.github/workflows/ci.yml', text: UNPINNED }];
      await sync(repo.id, flag);
      expect(fake.calls).not.toContain('github-tree');
      expect(fake.calls).not.toContain('workflow-blob');
      expect((await reload(repo.id)).workflowScanStatus).toBe('pending');
      expect(await findings(project.id)).toEqual([]);
    }
  });

  it('checks the workflows on the first sync: findings are the baseline, the input and version are written, hints are made', async () => {
    const { repo, project } = await setup();
    fake.files = [
      { path: '.github/workflows/ci.yml', text: UNPINNED },
      { path: '.github/workflows/ok.yml', text: PINNED },
    ];
    await sync(repo.id);
    const row = await reload(repo.id);
    expect(row).toMatchObject({
      workflowScanStatus: WORKFLOW_SCAN_STATUS.ok,
      workflowScanVersion: WORKFLOW_SCAN_VERSION,
      lastWorkflowScanSha: fake.head,
      syncRequestedAt: null,
    });
    expect(row.workflowInputSha).toMatch(/^[0-9a-f]{64}$/);
    const rows = await findings(project.id);
    expect(
      rows.map(f => [f.rule, f.path, f.job, f.step, f.subject, f.baseline])
    ).toEqual([
      [
        'unpinned-action',
        '.github/workflows/ci.yml',
        'build',
        0,
        'some-org/deploy@main',
        true,
      ],
    ]);
    // only the listing and the two files: nothing else of the repository is read for the check
    expect(
      fake.calls.filter(c => c === 'github-tree' || c === 'workflow-blob')
    ).toEqual(['github-tree', 'workflow-blob', 'workflow-blob']);
    const hints = await db.githubRepositoryVendorHint.findMany({
      where: { repositoryId: repo.id },
      include: { vendor: { select: { slug: true } } },
    });
    expect(hints.map(h => [h.vendor.slug, h.evidence])).toEqual([
      ['github', [{ kind: 'file', value: '.github/workflows' }]],
    ]);

    // the same head again: the root tree is read (no lockfile, as in stage 1), but nothing of .github: the input is
    // the same under the same version
    fake.calls = [];
    await sync(repo.id);
    expect(fake.calls).toEqual(['token', 'repo', 'head', 'tree']);
  });

  it('with a lockfile: the same head reads nothing more, and the dependency hints stay when the lockfile is not parsed again', async () => {
    const { repo } = await setup();
    const lock = [
      "lockfileVersion: '9.0'",
      '',
      'importers:',
      '',
      '  .:',
      '    dependencies:',
      "      '@sentry/node':",
      '        specifier: ^8.0.0',
      '        version: 8.0.0',
      '',
      'packages:',
      '',
      "  '@sentry/node@8.0.0':",
      '    resolution: {integrity: sha512-x}',
      '',
      'snapshots:',
      '',
      "  '@sentry/node@8.0.0': {}",
      '',
    ].join('\n');
    fake.files = [
      { path: 'pnpm-lock.yaml', text: lock },
      { path: '.github/workflows/ci.yml', text: UNPINNED },
    ];
    await sync(repo.id);
    expect((await reload(repo.id)).syncStatus).toBe('ok');
    const sentry = () =>
      db.githubRepositoryVendorHint.findFirst({
        where: { repositoryId: repo.id, vendor: { slug: 'sentry' } },
      });
    expect((await sentry())?.evidence).toEqual([
      { kind: 'dependency', value: '@sentry/node' },
    ]);
    fake.calls = [];
    await sync(repo.id);
    expect(fake.calls).toEqual(['token', 'repo', 'head']);
    // a new head with the same lockfile: the lockfile is not parsed, the workflows are checked, the dependency stays
    fake.head = hex(20);
    fake.files = [
      { path: 'pnpm-lock.yaml', text: lock },
      { path: '.github/workflows/ci.yml', text: TWO_UNPINNED },
    ];
    fake.calls = [];
    await sync(repo.id);
    expect(fake.calls).not.toContain('blob');
    expect(fake.calls).toContain('workflow-blob');
    expect((await sentry())?.evidence).toEqual([
      { kind: 'dependency', value: '@sentry/node' },
    ]);
  });

  it('opens new findings as reported, closes fixed and removed ones per file, and reopens one that comes back', async () => {
    const { repo, project } = await setup();
    fake.files = [
      { path: '.github/workflows/ci.yml', text: UNPINNED },
      { path: '.github/workflows/old.yml', text: UNPINNED },
    ];
    await sync(repo.id);
    const firstOpened = (await findings(project.id))[0]!.openedAt;

    // a new head: ci.yml gains a finding, old.yml is removed
    fake.head = hex(2);
    fake.files = [{ path: '.github/workflows/ci.yml', text: TWO_UNPINNED }];
    await sync(repo.id);
    let rows = await findings(project.id);
    expect(
      rows.map(f => [f.path, f.step, f.resolvedAt === null, f.baseline])
    ).toEqual([
      ['.github/workflows/ci.yml', 0, true, true],
      ['.github/workflows/ci.yml', 1, true, false],
      ['.github/workflows/old.yml', 0, false, true],
    ]);
    const hint = await db.githubRepositoryVendorHint.findMany({
      where: { repositoryId: repo.id, vendor: { slug: 'aws' } },
    });
    expect(hint).toHaveLength(1);

    // the step is fixed, then comes back: reopened, reported as new
    fake.head = hex(3);
    fake.files = [{ path: '.github/workflows/ci.yml', text: UNPINNED }];
    await sync(repo.id);
    expect(
      (await findings(project.id)).find(f => f.step === 1)?.resolvedAt
    ).not.toBeNull();
    // the aws hint goes with the action (a complete run replaces the set)
    expect(
      await db.githubRepositoryVendorHint.count({
        where: { repositoryId: repo.id, vendor: { slug: 'aws' } },
      })
    ).toBe(0);
    fake.head = hex(4);
    fake.files = [{ path: '.github/workflows/ci.yml', text: TWO_UNPINNED }];
    await sync(repo.id);
    rows = await findings(project.id);
    const back = rows.find(f => f.step === 1)!;
    expect(back).toMatchObject({ resolvedAt: null, baseline: false });
    expect(back.openedAt.getTime()).toBeGreaterThan(firstOpened.getTime());
  });

  it('keeps the findings of a file it could not read, and clears the input on a partial run', async () => {
    const { repo, project } = await setup();
    fake.files = [
      { path: '.github/workflows/a.yml', text: UNPINNED },
      { path: '.github/workflows/b.yml', text: UNPINNED },
    ];
    await sync(repo.id);
    const input = (await reload(repo.id)).workflowInputSha;
    // b.yml becomes too large: not read, its finding stays open; a.yml is fixed and closes
    fake.head = hex(9);
    fake.files = [
      { path: '.github/workflows/a.yml', text: PINNED },
      {
        path: '.github/workflows/b.yml',
        text: UNPINNED,
        size: 2 * 1024 * 1024,
      },
    ];
    await sync(repo.id);
    const row = await reload(repo.id);
    expect(row.workflowScanStatus).toBe(WORKFLOW_SCAN_STATUS.partial);
    // a partial run clears the shortcut's key (the next run reads again)
    expect(input).not.toBeNull();
    expect(row.workflowInputSha).toBeNull();
    const rows = await findings(project.id);
    expect(rows.map(f => [f.path, f.resolvedAt === null])).toEqual([
      ['.github/workflows/a.yml', false],
      ['.github/workflows/b.yml', true],
    ]);
  });

  it('closes everything when the workflows are gone (no-workflows)', async () => {
    const { repo, project } = await setup();
    fake.files = [{ path: '.github/workflows/ci.yml', text: UNPINNED }];
    await sync(repo.id);
    fake.head = hex(5);
    fake.files = [];
    await sync(repo.id);
    expect((await reload(repo.id)).workflowScanStatus).toBe(
      WORKFLOW_SCAN_STATUS.noWorkflows
    );
    expect((await findings(project.id)).every(f => f.resolvedAt !== null)).toBe(
      true
    );
  });

  it('a transient failure is an error that keeps the mark and leaves the findings and the lockfile result alone', async () => {
    const { repo, project } = await setup();
    fake.files = [{ path: '.github/workflows/ci.yml', text: UNPINNED }];
    await sync(repo.id);
    fake.head = hex(6);
    fake.files = [{ path: '.github/workflows/ci.yml', text: PINNED }];
    fake.failAt['workflow-blob'] = new GithubApiError('server', 502);
    await sync(repo.id);
    const row = await reload(repo.id);
    expect(row.workflowScanStatus).toBe(WORKFLOW_SCAN_STATUS.error);
    expect(row.syncStatus).toBe('no-lockfile');
    expect(row.syncRequestedAt).not.toBeNull();
    expect((await findings(project.id))[0]!.resolvedAt).toBeNull();
  });

  it('a listing of another shape is unsupported (not retried)', async () => {
    const { repo } = await setup();
    fake.files = [{ path: '.github/workflows/ci.yml', text: UNPINNED }];
    fake.failAt['github-tree'] = new GithubApiError('bad-response');
    await sync(repo.id);
    const row = await reload(repo.id);
    expect(row.workflowScanStatus).toBe(WORKFLOW_SCAN_STATUS.unsupported);
    expect(row.syncRequestedAt).toBeNull();
  });

  it('writes nothing of the check when it was turned off during the sync', async () => {
    const { repo, project, inst } = await setup();
    fake.files = [{ path: '.github/workflows/ci.yml', text: UNPINNED }];
    fake.onCall['workflow-blob'] = async () => {
      await db.githubInstallation.update({
        where: { id: inst.id },
        data: { workflowScanEnabledAt: null },
      });
    };
    await sync(repo.id);
    expect((await reload(repo.id)).workflowScanStatus).toBe('pending');
    expect(await findings(project.id)).toEqual([]);
    expect(
      await db.githubRepositoryVendorHint.count({
        where: { repositoryId: repo.id },
      })
    ).toBe(0);
  });

  it('moves evidenceChangedAt only when an item is added', async () => {
    const { repo } = await setup();
    fake.files = [{ path: '.github/workflows/ci.yml', text: TWO_UNPINNED }];
    await sync(repo.id);
    const at = async () =>
      (
        await db.githubRepositoryVendorHint.findFirstOrThrow({
          where: { repositoryId: repo.id, vendor: { slug: 'github' } },
        })
      ).evidenceChangedAt.getTime();
    const first = await at();
    // the same evidence on a new head: unchanged
    fake.head = hex(7);
    fake.files = [
      { path: '.github/workflows/ci.yml', text: `${TWO_UNPINNED}\n` },
    ];
    await sync(repo.id);
    expect(await at()).toBe(first);
    // a new item for the github vendor (an actions/ action): moves
    fake.head = hex(8);
    fake.files = [
      {
        path: '.github/workflows/ci.yml',
        text: `${TWO_UNPINNED}      - uses: actions/checkout@v4\n`,
      },
    ];
    await sync(repo.id);
    const second = await at();
    expect(second).toBeGreaterThan(first);
    // the item goes away again: does not move
    fake.head = hex(10);
    fake.files = [{ path: '.github/workflows/ci.yml', text: TWO_UNPINNED }];
    await sync(repo.id);
    expect(await at()).toBe(second);
  });

  it('a change of visibility checks again even on the same head', async () => {
    const { repo, project } = await setup();
    fake.files = [
      {
        path: '.github/workflows/ci.yml',
        text: 'on: push\npermissions:\n  contents: read\njobs:\n  b:\n    runs-on: self-hosted\n    steps:\n      - run: x\n',
      },
    ];
    await sync(repo.id);
    expect(
      (await findings(project.id)).find(f => f.rule === 'self-hosted-runner')
        ?.severity
    ).toBe('medium');
    fake.isPrivate = false;
    fake.calls = [];
    await sync(repo.id);
    expect(fake.calls).toContain('github-tree');
    expect(
      (await findings(project.id)).find(f => f.rule === 'self-hosted-runner')
        ?.severity
    ).toBe('high');
  });

  it('purges the findings and hints of a project deleted 30 days ago, not of one deleted 29 days ago', async () => {
    const old = await setup();
    const recent = await setup();
    for (const s of [old, recent]) {
      fake = new FakeGithub();
      fake.files = [{ path: '.github/workflows/ci.yml', text: UNPINNED }];
      await sync(s.repo.id);
    }
    const now = new Date();
    await db.supplyChainProject.update({
      where: { id: old.project.id },
      data: { deletedAt: new Date(now.getTime() - REMOVED_RETENTION_MS - DAY) },
    });
    await db.supplyChainProject.update({
      where: { id: recent.project.id },
      data: { deletedAt: new Date(now.getTime() - REMOVED_RETENTION_MS + DAY) },
    });
    const result = await purgeDeletedProjectFindings(db, () => now);
    expect(result.workflowFindings).toBeGreaterThanOrEqual(1);
    expect(await findings(old.project.id)).toEqual([]);
    expect(
      await db.githubRepositoryVendorHint.count({
        where: { repositoryId: old.repo.id },
      })
    ).toBe(0);
    expect((await findings(recent.project.id)).length).toBe(1);
    expect(
      await db.githubRepositoryVendorHint.count({
        where: { repositoryId: recent.repo.id },
      })
    ).toBe(1);
  });

  it('counts the repositories by workflow status for installations with the check on', async () => {
    const on = await setup();
    fake.files = [];
    await sync(on.repo.id);
    await setup(false);
    await refreshGithubWorkflowScanMetrics(db);
    const metric = await githubWorkflowScansByStatus.get();
    const value = (status: string) =>
      metric.values.find(v => v.labels.workflow_scan_status === status)
        ?.value ?? 0;
    expect(value('no-workflows')).toBeGreaterThanOrEqual(1);
    expect(
      metric.values.map(v => v.labels.workflow_scan_status).sort()
    ).toEqual([
      'error',
      'no-workflows',
      'ok',
      'partial',
      'pending',
      'unsupported',
    ]);
  });

  describe('what the audits found (regressions)', () => {
    it('keeps the findings when the .github listing is over its cap (nothing of it was read)', async () => {
      const { repo, project } = await setup();
      fake.files = [{ path: '.github/workflows/ci.yml', text: UNPINNED }];
      await sync(repo.id);
      // .github changes (so it is listed again), and the listing is over its cap
      fake.head = hex(30);
      fake.files.push({ path: '.github/workflows/b.yml', text: PINNED });
      fake.failAt['github-tree'] = new GithubApiError('too-large');
      await sync(repo.id);
      expect((await reload(repo.id)).workflowScanStatus).toBe(
        WORKFLOW_SCAN_STATUS.partial
      );
      expect((await findings(project.id))[0]!.resolvedAt).toBeNull();
    });

    it('keeps the findings and the status when the head was not read (a default branch the contract cannot take)', async () => {
      const { repo, project } = await setup();
      fake.files = [{ path: '.github/workflows/ci.yml', text: UNPINNED }];
      await sync(repo.id);
      fake.defaultBranch = 'release#1';
      await sync(repo.id);
      const row = await reload(repo.id);
      expect(row.syncStatus).toBe('error');
      expect(row.workflowScanStatus).toBe(WORKFLOW_SCAN_STATUS.ok);
      expect((await findings(project.id))[0]!.resolvedAt).toBeNull();
      // no head (an empty repository, or a branch gone between two calls): nothing is known, nothing closes, and when
      // the head is back with the same .github the findings are still open and the check is current (CRO re-audit)
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { defaultBranch: 'main' },
      });
      fake.defaultBranch = 'main';
      fake.head = null;
      await sync(repo.id);
      expect((await reload(repo.id)).workflowScanStatus).toBe(
        WORKFLOW_SCAN_STATUS.ok
      );
      expect((await findings(project.id))[0]!.resolvedAt).toBeNull();
      fake.head = hex(1);
      await sync(repo.id);
      expect((await reload(repo.id)).workflowScanStatus).toBe(
        WORKFLOW_SCAN_STATUS.ok
      );
      expect((await findings(project.id))[0]!.resolvedAt).toBeNull();
    });

    it('a run that read again without a complete result clears the shortcut, so the same input is read once more', async () => {
      const { repo, project } = await setup();
      fake.files = [{ path: '.github/workflows/ci.yml', text: UNPINNED }];
      await sync(repo.id);
      expect((await reload(repo.id)).workflowInputSha).not.toBeNull();
      // a transient failure: the input is cleared
      fake.head = hex(40);
      fake.files.push({ path: '.github/workflows/b.yml', text: PINNED });
      fake.failAt['workflow-blob'] = new GithubApiError('server', 502);
      await sync(repo.id);
      expect((await reload(repo.id)).workflowInputSha).toBeNull();
      delete fake.failAt['workflow-blob'];
      fake.calls = [];
      await sync(repo.id);
      expect(fake.calls).toContain('github-tree');
      expect((await reload(repo.id)).workflowScanStatus).toBe(
        WORKFLOW_SCAN_STATUS.ok
      );
      expect((await findings(project.id))[0]!.resolvedAt).toBeNull();
    });

    it('a deadline shorter than the time reserve postpones the workflow part as partial with the mark kept, and the lockfile result stays', async () => {
      const { repo } = await setup();
      fake.files = [
        { path: 'pnpm-lock.yaml', text: lockOf(['left-pad']) },
        { path: '.github/workflows/a.yml', text: UNPINNED },
      ];
      // The deadline (800 ms) is shorter than the reserve for one request and one check, so the workflow part is
      // postponed before any request; the catch of a request that outlives the deadline is covered by
      // github-app-incomplete-lockfile-skip.db.test.ts
      clock = () => 0;
      fake.onCall['github-tree'] = () => new Promise(r => setTimeout(r, 3000));
      const result = await syncRepository(
        { ...deps(), deadlineMs: 800 },
        repo.id
      );
      expect(result).toMatchObject({ status: 'ok' });
      const row = await reload(repo.id);
      expect(row.syncStatus).toBe('ok');
      expect(row.workflowScanStatus).toBe(WORKFLOW_SCAN_STATUS.partial);
      expect(row.syncRequestedAt).not.toBeNull();
    });

    it('a part postponed for time is partial, keeps the mark and waits 10 minutes like any partial run', async () => {
      const { repo } = await setup();
      await db.githubRepository.updateMany({
        where: { id: { not: repo.id } },
        data: { syncRequestedAt: null },
      });
      await db.githubInstallation.updateMany({
        data: { repositoriesSyncRequestedAt: null },
      });
      fake.files = [
        { path: 'pnpm-lock.yaml', text: lockOf(['left-pad']) },
        { path: '.github/workflows/a.yml', text: UNPINNED },
      ];
      // the lockfile part takes 61 of the 90 seconds: less than one request and one check are left
      let t = 0;
      clock = () => t;
      fake.onCall['blob'] = async () => {
        t += 61_000;
      };
      await sync(repo.id);
      const row = await reload(repo.id);
      expect(row.syncStatus).toBe('ok');
      expect(row.workflowScanStatus).toBe(WORKFLOW_SCAN_STATUS.partial);
      expect(row.syncRequestedAt).not.toBeNull();
      expect(fake.calls).not.toContain('github-tree');
      fake.calls = [];
      NOW = new Date(row.lastSyncedAt!.getTime() + 5 * 60_000);
      await runTick(deps());
      expect(fake.calls).toEqual([]);
      NOW = new Date(row.lastSyncedAt!.getTime() + 11 * 60_000);
      await runTick(deps());
      expect(fake.calls).toContain('repo');
    });

    it('keeps the lockfile result when the workflow part runs out of time', async () => {
      const { repo } = await setup();
      fake.files = [
        { path: 'pnpm-lock.yaml', text: lockOf(['left-pad']) },
        { path: '.github/workflows/a.yml', text: UNPINNED },
        { path: '.github/workflows/b.yml', text: PINNED },
      ];
      let t = 0;
      clock = () => t;
      // the first file takes most of the 90 seconds
      fake.onCall['workflow-blob'] = async () => {
        t += 61_000;
      };
      await sync(repo.id);
      const row = await reload(repo.id);
      expect(row.syncStatus).toBe('ok');
      expect(row.lastLockfileSha).not.toBeNull();
      expect(row.workflowScanStatus).toBe(WORKFLOW_SCAN_STATUS.partial);
      // cut by time: the mark stays for a retry
      expect(row.syncRequestedAt).not.toBeNull();
    });

    it('writes the dependency hints of a new lockfile even when .github did not change', async () => {
      const { repo } = await setup();
      fake.files = [
        { path: 'pnpm-lock.yaml', text: lockOf(['left-pad']) },
        { path: '.github/workflows/ci.yml', text: UNPINNED },
      ];
      await sync(repo.id);
      fake.head = hex(31);
      fake.files = [
        { path: 'pnpm-lock.yaml', text: lockOf(['left-pad', '@sentry/node']) },
        { path: '.github/workflows/ci.yml', text: UNPINNED },
      ];
      fake.calls = [];
      await sync(repo.id);
      expect(fake.calls).not.toContain('github-tree');
      const sentry = await db.githubRepositoryVendorHint.findFirst({
        where: { repositoryId: repo.id, vendor: { slug: 'sentry' } },
      });
      expect(sentry?.evidence).toEqual([
        { kind: 'dependency', value: '@sentry/node' },
      ]);
    });

    it('reports what is added to a repository that never gets a complete check', async () => {
      const { repo, project } = await setup();
      fake.files = [
        { path: '.github/workflows/broken.yml', text: 'a: [' },
        { path: '.github/workflows/a.yml', text: UNPINNED },
      ];
      await sync(repo.id);
      expect((await reload(repo.id)).workflowScanStatus).toBe(
        WORKFLOW_SCAN_STATUS.partial
      );
      fake.head = hex(32);
      fake.files.push({ path: '.github/workflows/b.yml', text: UNPINNED });
      await sync(repo.id);
      const rows = await findings(project.id);
      expect(rows.map(f => [f.path, f.baseline])).toEqual([
        ['.github/workflows/a.yml', true],
        ['.github/workflows/b.yml', false],
      ]);
    });

    it('stores nothing of a secret written into a job key, and logs nothing of it', async () => {
      const warn = vi.spyOn(logger, 'warn');
      const info = vi.spyOn(logger, 'info');
      try {
        const { repo, project } = await setup();
        fake.files = [
          {
            path: '.github/workflows/ci.yml',
            text: [
              'on: push',
              'jobs:',
              '  "use ${{ secrets.MY_SECRET_NAME }} AKIAABCDEFGHIJKLMNOP":',
              '    runs-on: self-hosted',
              '    env:',
              '      T: ${{ secrets.MY_SECRET_NAME }}',
              '    steps:',
              '      - uses: docker://u:${{ secrets.MY_SECRET_NAME }}@x/y',
              '',
            ].join('\n'),
          },
        ];
        await sync(repo.id);
        const rows = await findings(project.id);
        expect(rows.length).toBeGreaterThan(0);
        const stored = JSON.stringify(
          [
            rows,
            await db.githubRepositoryVendorHint.findMany({
              where: { repositoryId: repo.id },
            }),
            await reload(repo.id),
          ],
          (_k, v) => (typeof v === 'bigint' ? v.toString() : v)
        );
        const logged = JSON.stringify([warn.mock.calls, info.mock.calls]);
        for (const leak of ['MY_SECRET_NAME', 'AKIA', 'secrets.', '${{'])
          for (const text of [stored, logged]) expect(text).not.toContain(leak);
        expect(rows.every(f => f.job === null)).toBe(true);
      } finally {
        warn.mockRestore();
        info.mockRestore();
      }
    });

    it('caps the findings of a file (partial), and the lockfile result is still written', async () => {
      const { repo, project } = await setup();
      const many = [
        'on: push',
        'permissions:',
        '  contents: read',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        ...Array.from({ length: 250 }, (_, i) => `      - uses: o/r${i}@main`),
        '',
      ].join('\n');
      fake.files = [
        { path: 'pnpm-lock.yaml', text: lockOf(['left-pad']) },
        { path: '.github/workflows/many.yml', text: many },
        { path: '.github/workflows/ci.yml', text: UNPINNED },
      ];
      await sync(repo.id);
      const row = await reload(repo.id);
      expect(row.syncStatus).toBe('ok');
      expect(row.workflowScanStatus).toBe(WORKFLOW_SCAN_STATUS.partial);
      expect((await findings(project.id)).map(f => f.path)).toEqual([
        '.github/workflows/ci.yml',
      ]);
    });

    it('checks again after the installation list says the visibility changed', async () => {
      const { repo, project, inst } = await setup();
      fake.files = [
        {
          path: '.github/workflows/ci.yml',
          text: 'on: push\npermissions:\n  contents: read\njobs:\n  b:\n    runs-on: self-hosted\n    steps:\n      - run: x\n',
        },
      ];
      await sync(repo.id);
      // the daily list writes the new visibility first
      await db.$transaction(async tx => {
        const known = await tx.githubRepository.findUniqueOrThrow({
          where: { id: repo.id },
        });
        await applyListedRepository(tx, {
          installation: { id: inst.id, teamId: inst.teamId, boundById: null },
          now: NOW,
          repo: {
            githubRepositoryId: known.githubRepositoryId,
            fullName: known.fullName,
            private: false,
            defaultBranch: known.defaultBranch,
          },
          known,
          room: true,
        });
      });
      expect((await reload(repo.id)).workflowInputSha).toBeNull();
      fake.isPrivate = false;
      fake.calls = [];
      await sync(repo.id);
      expect(fake.calls).toContain('github-tree');
      expect(
        (await findings(project.id)).find(f => f.rule === 'self-hosted-runner')
          ?.severity
      ).toBe('high');
    });

    it('moves the hints with their times to the new row of a reinstall', async () => {
      const { repo, inst, team: t } = await setup();
      fake.files = [{ path: '.github/workflows/ci.yml', text: UNPINNED }];
      await sync(repo.id);
      const before = await db.githubRepositoryVendorHint.findMany({
        where: { repositoryId: repo.id },
      });
      expect(before.length).toBeGreaterThan(0);
      await db.githubInstallation.update({
        where: { id: inst.id },
        data: { removedAt: NOW },
      });
      const again = await db.githubInstallation.create({
        data: githubInstallationData(t.id, base + BigInt(++seq), {
          workflowScanEnabledAt: NOW,
        }),
      });
      await db.$transaction(tx =>
        applyListedRepository(tx, {
          installation: { id: again.id, teamId: t.id, boundById: null },
          now: NOW,
          repo: {
            githubRepositoryId: repo.githubRepositoryId,
            fullName: repo.fullName,
            private: true,
            defaultBranch: 'main',
          },
          known: undefined,
          room: true,
        })
      );
      const moved = await db.githubRepository.findFirstOrThrow({
        where: { installationId: again.id },
        include: { vendorHints: true },
      });
      expect(
        moved.vendorHints.map(h => [h.vendorId, h.evidenceChangedAt.getTime()])
      ).toEqual(before.map(h => [h.vendorId, h.evidenceChangedAt.getTime()]));
    });

    it('waits 10 minutes before it picks up again a repository whose workflow check failed', async () => {
      const { repo } = await setup();
      // nothing else of this shared database is waiting
      await db.githubRepository.updateMany({
        where: { id: { not: repo.id } },
        data: { syncRequestedAt: null },
      });
      await db.githubInstallation.updateMany({
        data: { repositoriesSyncRequestedAt: null },
      });
      fake.files = [{ path: '.github/workflows/ci.yml', text: UNPINNED }];
      fake.failAt['workflow-blob'] = new GithubApiError('server', 502);
      await sync(repo.id);
      const row = await reload(repo.id);
      expect(row.workflowScanStatus).toBe(WORKFLOW_SCAN_STATUS.error);
      expect(row.syncRequestedAt).not.toBeNull();
      fake.calls = [];
      NOW = new Date(row.lastSyncedAt!.getTime() + 5 * 60_000);
      await runTick(deps());
      expect(fake.calls).toEqual([]);
      NOW = new Date(row.lastSyncedAt!.getTime() + 11 * 60_000);
      await runTick(deps());
      expect(fake.calls).toContain('repo');
    });
  });
});

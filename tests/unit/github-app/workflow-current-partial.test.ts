// @vitest-environment node
/**
 * `workflowCurrent` (repo-sync.ts): on the same head, a repository whose last workflow check is not complete is read
 * again, even when its stored input and version match (a run that read nothing keeps the input, ADR-0028 section 4).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/app/lib/database/advisory-lock', () => ({
  withAdvisoryLock: async (_db: unknown, _key: unknown, fn: () => unknown) => ({
    ran: true,
    value: await fn(),
  }),
}));
vi.mock('@/app/lib/github-app/eligibility', () => ({
  isRepositoryEligible: async () => true,
  lockRepositoryProject: async () => true,
}));
vi.mock('@/app/lib/github-app/deps', async importOriginal => ({
  ...(await importOriginal<object>()),
  appJwt: async () => 'jwt',
}));

import { syncRepository } from '@/app/lib/github-app/repo-sync';
import { WORKFLOW_SCAN_VERSION } from '@/app/lib/github-app/workflow-scan';

const HEAD = 'a'.repeat(40);

async function run(workflowScanStatus: string) {
  const row = {
    id: 'r-1',
    projectId: 'p-1',
    githubRepositoryId: 7n,
    defaultBranch: 'main',
    private: true,
    syncStatus: 'ok',
    lastLockfileSha: 'b'.repeat(40),
    checkedLockfile: 'pnpm-lock.yaml',
    lastHintLockfileSha: 'b'.repeat(40),
    lastWorkflowSeenSha: HEAD,
    lastSyncedSha: HEAD,
    workflowScanStatus,
    workflowScanVersion: WORKFLOW_SCAN_VERSION,
    workflowInputSha: 'c'.repeat(64),
    installation: {
      githubInstallationId: 8n,
      workflowScanEnabledAt: new Date(),
    },
  };
  const getTree = vi.fn(async () => {
    throw new Error('stop here');
  });
  const deps = {
    db: {
      githubRepository: {
        findUnique: async () => row,
        updateMany: async () => ({ count: 1 }),
      },
      projectRefHead: { updateMany: async () => ({ count: 1 }) },
      $transaction: async () => {
        throw new Error('not written');
      },
    },
    client: {
      createInstallationToken: async () => 't',
      getRepository: async () => ({ private: true, defaultBranch: 'main' }),
      getBranchHead: async () => HEAD,
      getTree,
    },
    gate: { isBlocked: () => false, record: vi.fn() },
    now: () => new Date(),
    workflowScan: true,
  };
  await syncRepository(deps as never, 'r-1');
  return getTree;
}

describe('workflowCurrent', () => {
  it('a complete check under this version and input is current: the tree is not read again', async () => {
    expect(await run('ok')).not.toHaveBeenCalled();
  });

  it('a partial check that kept its input is not current: the workflow part runs (the tree is read)', async () => {
    expect(await run('partial')).toHaveBeenCalledTimes(1);
  });
});

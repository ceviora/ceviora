// @vitest-environment node
/**
 * The same-head skip (repo-sync.ts `reasonsCurrent`) reads the head's ecosystem only when the row holds a readable name
 * among its unchecked lockfiles. With none, no environment reason can hold, so the head is not queried and the skip holds.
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

const ABSENT = Symbol('absent');
type Column = string[] | typeof ABSENT;

async function run(
  uncheckedLockfiles: Column,
  syncDetails: Column,
  withHeadTable: boolean,
  options: {
    headKind?: string | null;
    synced?: string[];
    checked?: string;
  } = {}
) {
  const row = {
    id: 'r-1',
    projectId: 'p-1',
    githubRepositoryId: 7n,
    defaultBranch: 'main',
    private: true,
    syncStatus: 'ok',
    lastLockfileSha: 'b'.repeat(40),
    checkedLockfile: options.checked ?? 'pnpm-lock.yaml',
    ...(uncheckedLockfiles === ABSENT ? {} : { uncheckedLockfiles }),
    ...(syncDetails === ABSENT ? {} : { syncDetails }),
    lastHintLockfileSha: 'b'.repeat(40),
    lastWorkflowSeenSha: HEAD,
    lastSyncedSha: HEAD,
    workflowScanStatus: 'ok',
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
  const findUnique = vi.fn(async () =>
    options.headKind === null
      ? null
      : { snapshot: { lockfileKind: options.headKind ?? 'pnpm-lock' } }
  );
  const record = vi.fn();
  const deps = {
    db: {
      githubRepository: {
        findUnique: async () => row,
        updateMany: async () => ({ count: 1 }),
      },
      projectRefHead: withHeadTable
        ? { findUnique, updateMany: async () => ({ count: 1 }) }
        : { updateMany: async () => ({ count: 1 }) },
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
    gate: { isBlocked: () => false, record },
    now: () => new Date(),
    workflowScan: true,
    ...(options.synced ? { syncedEcosystems: options.synced } : {}),
  };
  await syncRepository(deps as never, 'r-1');
  return { getTree, findUnique, record };
}

describe('the same-head skip and the head read', () => {
  it('no unchecked lockfile: the head is not read, the skip holds (no tree, no failure recorded)', async () => {
    const { getTree, record } = await run([], [], false);
    expect(getTree).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('only unread names unchecked: the head is not read either', async () => {
    const { getTree, record } = await run(['bun.lock'], [], false);
    expect(getTree).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('a readable unchecked name: the head is read once', async () => {
    const { findUnique } = await run(['uv.lock'], ['ecosystem-off'], true);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('a row without the two columns (undefined) is read as empty: the skip holds, with no error recorded', async () => {
    const { getTree, record } = await run(ABSENT, ABSENT, false);
    expect(getTree).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('no head and a mismatch stored: the project is the checked ecosystem, the skip holds', async () => {
    const { getTree, record, findUnique } = await run(
      ['Cargo.lock'],
      ['ecosystem-mismatch'],
      true,
      { headKind: null, synced: ['npm', ['crates', 'io'].join('.')] }
    );
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(getTree).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('an unread name with a stored off reason is not current: the tree is read again', async () => {
    const { getTree } = await run(['bun.lock'], ['ecosystem-off'], false);
    expect(getTree).toHaveBeenCalledTimes(1);
  });

  it('a reason this code does not know is not current (fail-closed): the tree is read again', async () => {
    const { getTree } = await run([], ['bogus'], false);
    expect(getTree).toHaveBeenCalledTimes(1);
  });

  it('an unchecked name this code does not know is not current (fail-closed): the tree is read again', async () => {
    const { getTree } = await run(['bogus.lock'], [], false);
    expect(getTree).toHaveBeenCalledTimes(1);
  });
});

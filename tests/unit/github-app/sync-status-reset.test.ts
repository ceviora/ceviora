// @vitest-environment node
/**
 * The reset constants of the workflow columns live in the leaf `sync-status.ts` (the sync modules import them from
 * there); the management service re-exports them. And the sync judges the age of an incomplete check on the time it
 * writes with (`now`), not on the deadline's clock.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  WORKFLOW_INCOMPLETE_RESET,
  WORKFLOW_INPUT_RESET,
} from '@/app/lib/github-app/sync-status';
import {
  WORKFLOW_COLUMNS_RESET,
  WORKFLOW_INPUT_RESET as REEXPORTED,
} from '@/app/lib/github/workflow-scan';
import {
  WORKFLOW_SCAN_VERSION,
  workflowInputSha,
} from '@/app/lib/github-app/workflow-scan';
import { readWorkflowsForSync } from '@/app/lib/github-app/workflow-sync';

describe('the workflow reset constants', () => {
  it('the incomplete reset is the three columns of the skip', () => {
    expect(WORKFLOW_INCOMPLETE_RESET).toEqual({
      workflowIncompleteInputSha: null,
      workflowIncompleteVersion: null,
      workflowIncompleteAt: null,
    });
  });

  it('the input reset is the complete check input and the incomplete reset', () => {
    expect(WORKFLOW_INPUT_RESET).toEqual({
      workflowInputSha: null,
      ...WORKFLOW_INCOMPLETE_RESET,
    });
  });

  it('the management service re-exports the same constant and expands it into the columns reset', () => {
    expect(REEXPORTED).toBe(WORKFLOW_INPUT_RESET);
    expect(WORKFLOW_COLUMNS_RESET).toMatchObject({
      ...WORKFLOW_INPUT_RESET,
      workflowScanStatus: 'pending',
      workflowScanVersion: null,
    });
  });
});

describe('readWorkflowsForSync: the age is judged on `now`', () => {
  it('a recent incomplete check is skipped though the deadline clock is far from the store time', async () => {
    const sha = (n: number) => n.toString(16).padStart(40, '0');
    const root = [{ path: '.github', type: 'tree', sha: sha(1) }];
    const NOW = Date.UTC(2026, 11, 1, 12);
    const client = {
      getGithubTree: vi.fn(),
      getWorkflowBlob: vi.fn(),
    };
    const out = await readWorkflowsForSync({
      client,
      token: 't',
      repositoryId: 7n,
      installationId: 8n,
      headSha: sha(99),
      root,
      rootTruncated: false,
      isPrivate: true,
      row: {
        workflowInputSha: null,
        workflowScanVersion: WORKFLOW_SCAN_VERSION,
        workflowScanStatus: 'error',
        workflowIncompleteInputSha: workflowInputSha({
          githubTreeSha: sha(1),
          root,
          isPrivate: true,
        }),
        workflowIncompleteVersion: WORKFLOW_SCAN_VERSION,
        workflowIncompleteAt: new Date(NOW - 60_000),
      },
      components: null,
      stopAt: 10_000_000,
      clock: () => 5, // a monotonic clock: far from the store's time
      now: () => new Date(NOW),
    });
    expect(out.unchanged).toBe(true);
    expect(client.getGithubTree).not.toHaveBeenCalled();
  });
});

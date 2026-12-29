// @vitest-environment node
/**
 * The baseline of a workflow check (ADR-0028 section 4): the first check is baseline; the first check under a new
 * version is baseline only when the input is the one the last complete check read, so a push that brought findings is
 * not silently baseline. A partial run passes its input for that judgment but stores it only with a complete check.
 */
import { describe, expect, it, vi } from 'vitest';
import { GithubApiError } from '@/app/lib/github-app/client';
import {
  WORKFLOW_SCAN_VERSION,
  workflowInputSha,
} from '@/app/lib/github-app/workflow-scan';
import { readWorkflows } from '@/app/lib/github-app/workflow-sync';
import {
  writeWorkflowOutcome,
  type WorkflowOutcome,
} from '@/app/lib/github-app/workflow-store';

const INPUT = 'c'.repeat(64);
const OTHER_INPUT = 'd'.repeat(64);

const finding = {
  key: 'unpinned-action:.github/workflows/ci.yml:build:1',
  rule: 'unpinned-action',
  severity: 'high',
  path: '.github/workflows/ci.yml',
  job: 'build',
  step: 1,
  line: 8,
  subject: null,
};

function outcome(over: Partial<WorkflowOutcome> = {}): WorkflowOutcome {
  return {
    status: 'ok',
    keepMark: false,
    inputSha: INPUT,
    headSha: 'a'.repeat(40),
    scan: {
      checked: new Set([finding.path]),
      listed: new Set([finding.path]),
      findings: [finding as never],
    },
    ...over,
  };
}

async function write(
  repo: { workflowScanVersion: string | null; workflowInputSha: string | null },
  out: WorkflowOutcome
) {
  const createMany = vi.fn(async () => ({ count: 1 }));
  const update = vi.fn(async () => ({}));
  const tx = {
    $queryRaw: async () => [
      { id: 'r-1', projectId: 'p-1', enabled: true, ...repo },
    ],
    githubRepository: { update },
    workflowFinding: {
      findMany: async () => [],
      updateMany: async () => ({ count: 0 }),
      createMany,
    },
  };
  await writeWorkflowOutcome(tx as never, 'r-1', out as never, new Date());
  const created = (
    createMany.mock.calls[0] as unknown as [
      { data: Array<{ baseline: boolean }> },
    ]
  )[0].data;
  return {
    baseline: created[0].baseline,
    stored: (
      update.mock.calls[0] as unknown as [
        { data: { workflowInputSha?: string | null } },
      ]
    )[0].data.workflowInputSha,
  };
}

describe('writeWorkflowOutcome: the baseline', () => {
  it('the first check of a repository is baseline', async () => {
    const r = await write(
      { workflowScanVersion: null, workflowInputSha: null },
      outcome()
    );
    expect(r.baseline).toBe(true);
  });

  it('a new version over the same input is baseline (the rules changed, not the repository)', async () => {
    const r = await write(
      { workflowScanVersion: 'old-version', workflowInputSha: INPUT },
      outcome()
    );
    expect(r.baseline).toBe(true);
  });

  it('a new version over a changed input is not baseline (the push may have brought the findings)', async () => {
    const r = await write(
      { workflowScanVersion: 'old-version', workflowInputSha: OTHER_INPUT },
      outcome()
    );
    expect(r.baseline).toBe(false);
  });

  it('a new version after a check that was not complete (no stored input) is not baseline', async () => {
    const r = await write(
      { workflowScanVersion: 'old-version', workflowInputSha: null },
      outcome()
    );
    expect(r.baseline).toBe(false);
  });

  it('the same version is never baseline after the first check', async () => {
    const r = await write(
      { workflowScanVersion: WORKFLOW_SCAN_VERSION, workflowInputSha: INPUT },
      outcome()
    );
    expect(r.baseline).toBe(false);
  });

  it('a partial run that carries its input stores no input, and a complete run stores it', async () => {
    const partial = await write(
      { workflowScanVersion: 'old-version', workflowInputSha: INPUT },
      outcome({ status: 'partial' })
    );
    expect(partial.stored).toBeNull();
    expect(partial.baseline).toBe(true);
    const complete = await write(
      { workflowScanVersion: WORKFLOW_SCAN_VERSION, workflowInputSha: null },
      outcome()
    );
    expect(complete.stored).toBe(INPUT);
  });
});

describe('readWorkflows: a partial run passes its input', () => {
  it('carries inputSha when a file could not be read', async () => {
    const sha = (n: number) => n.toString(16).padStart(40, '0');
    const root = [{ path: '.github', type: 'tree', sha: sha(1) }];
    const client = {
      getGithubTree: vi.fn(async () => ({
        truncated: false,
        tree: [
          { path: 'workflows', type: 'tree', sha: sha(2) },
          {
            path: 'workflows/a.yml',
            type: 'blob',
            sha: sha(10),
            size: 100,
            mode: '100644',
          },
        ],
      })),
      getWorkflowBlob: vi.fn(async () => {
        throw new GithubApiError('not-found');
      }),
    };
    const out = await readWorkflows({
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
        workflowScanVersion: null,
        workflowScanStatus: 'pending',
      },
      components: null,
      stopAt: 1_000_000,
      clock: () => 0,
    } as never);
    expect(out.status).toBe('partial');
    expect(out.inputSha).toBe(
      workflowInputSha({ githubTreeSha: sha(1), root, isPrivate: true })
    );
  });
});

describe('writeWorkflowOutcome: the input between a version bump and the first complete check', () => {
  const OLD = { workflowScanVersion: 'old-version' };

  // writes the in-between run on a row, then the next complete run on the row as the first run left it
  async function twoRuns(between: WorkflowOutcome, next: WorkflowOutcome) {
    let row: {
      workflowScanVersion: string | null;
      workflowInputSha: string | null;
    } = {
      ...OLD,
      workflowInputSha: INPUT,
    };
    const run = async (out: WorkflowOutcome) => {
      const update = vi.fn(async () => ({}));
      const createMany = vi.fn(async () => ({ count: 1 }));
      const tx = {
        $queryRaw: async () => [
          { id: 'r-1', projectId: 'p-1', enabled: true, ...row },
        ],
        githubRepository: { update },
        workflowFinding: {
          findMany: async () => [],
          updateMany: async () => ({ count: 0 }),
          createMany,
        },
      };
      await writeWorkflowOutcome(tx as never, 'r-1', out as never, new Date());
      const data = (
        update.mock.calls[0] as unknown as [{ data: Record<string, unknown> }]
      )[0].data;
      // what the update does to the row
      row = {
        workflowScanVersion:
          'workflowScanVersion' in data
            ? (data.workflowScanVersion as string)
            : row.workflowScanVersion,
        workflowInputSha:
          'workflowInputSha' in data
            ? (data.workflowInputSha as string | null)
            : row.workflowInputSha,
      };
      const calls = createMany.mock.calls as unknown as Array<
        [{ data: Array<{ baseline: boolean }> }]
      >;
      return calls[0]?.[0].data[0]?.baseline;
    };
    await run(between);
    return run(next);
  }

  it('a run that read nothing (postponed), then a complete one over the same input, is baseline', async () => {
    expect(
      await twoRuns({ status: 'partial', keepMark: true }, outcome())
    ).toBe(true);
  });

  it('a run cut by time, then a complete one over the same input, is baseline', async () => {
    expect(
      await twoRuns(
        outcome({ status: 'partial', writeVersion: false }),
        outcome()
      )
    ).toBe(true);
  });

  it('a complete run over a changed input after such a run is not baseline', async () => {
    expect(
      await twoRuns(
        { status: 'partial', keepMark: true },
        outcome({ inputSha: OTHER_INPUT })
      )
    ).toBe(false);
  });

  it('a transient error between the runs clears the input: the next complete run is not baseline (the loss that remains)', async () => {
    expect(await twoRuns({ status: 'error', keepMark: true }, outcome())).toBe(
      false
    );
  });

  it('a partial run without its input (the listing was not read) over a stored input is not baseline', async () => {
    const r = await write(
      { workflowScanVersion: 'old-version', workflowInputSha: INPUT },
      outcome({ status: 'partial', inputSha: undefined })
    );
    expect(r.baseline).toBe(false);
  });
});

describe('the stored input of a run that is not complete is never taken for a complete check', () => {
  const sha = (n: number) => n.toString(16).padStart(40, '0');
  const root = [{ path: '.github', type: 'tree', sha: sha(1) }];
  const same = workflowInputSha({
    githubTreeSha: sha(1),
    root,
    isPrivate: true,
  });

  it('readWorkflows does not take the shortcut over a partial status, though the input and the version match', async () => {
    const client = {
      getGithubTree: vi.fn(async () => ({
        truncated: false,
        tree: [] as never[],
      })),
      getWorkflowBlob: vi.fn(),
    };
    const out = await readWorkflows({
      client,
      token: 't',
      repositoryId: 7n,
      installationId: 8n,
      headSha: sha(99),
      root,
      rootTruncated: false,
      isPrivate: true,
      row: {
        workflowInputSha: same,
        workflowScanVersion: WORKFLOW_SCAN_VERSION,
        workflowScanStatus: 'partial',
      },
      components: null,
      stopAt: 1_000_000,
      clock: () => 0,
    } as never);
    expect(out.unchanged).toBeUndefined();
    expect(client.getGithubTree).toHaveBeenCalledTimes(1);
  });
});

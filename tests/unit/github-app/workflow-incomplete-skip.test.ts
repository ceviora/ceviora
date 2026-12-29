// @vitest-environment node
/**
 * The skip of an incomplete workflow check (ADR-0028 section 4): an input that was checked incompletely (partial,
 * unsupported, error) under this version less than 20 hours ago is not read again; what is written for it, and when
 * the columns are cleared.
 */
import { describe, expect, it, vi } from 'vitest';
import { GithubApiError } from '@/app/lib/github-app/client';
import {
  WORKFLOW_SCAN_VERSION,
  workflowInputSha,
} from '@/app/lib/github-app/workflow-scan';
import {
  INCOMPLETE_SKIP_MS,
  POSTPONED,
  readWorkflows,
  readWorkflowsForSync,
} from '@/app/lib/github-app/workflow-sync';
import {
  writeWorkflowOutcome,
  type WorkflowOutcome,
} from '@/app/lib/github-app/workflow-store';
import {
  WORKFLOW_COLUMNS_RESET,
  WORKFLOW_INPUT_RESET,
} from '@/app/lib/github/workflow-scan';

const sha = (n: number) => n.toString(16).padStart(40, '0');
const root = [{ path: '.github', type: 'tree', sha: sha(1) }];
const INPUT = workflowInputSha({
  githubTreeSha: sha(1),
  root,
  isPrivate: true,
});
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

type Row = {
  workflowInputSha: string | null;
  workflowScanVersion: string | null;
  workflowScanStatus: string;
  workflowIncompleteInputSha: string | null;
  workflowIncompleteVersion: string | null;
  workflowIncompleteAt: Date | null;
};

const currentRow = (over: Partial<Row> = {}): Row => ({
  workflowInputSha: null,
  workflowScanVersion: WORKFLOW_SCAN_VERSION,
  workflowScanStatus: 'partial',
  workflowIncompleteInputSha: INPUT,
  workflowIncompleteVersion: WORKFLOW_SCAN_VERSION,
  workflowIncompleteAt: new Date(NOW - 60_000),
  ...over,
});

function client(
  failWith?: GithubApiError,
  blobKind: 'not-found' | 'too-large' = 'not-found'
) {
  return {
    getGithubTree: vi.fn(async () => {
      if (failWith) throw failWith;
      return {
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
      };
    }),
    getWorkflowBlob: vi.fn(async () => {
      throw new GithubApiError(blobKind);
    }),
  };
}

async function read(
  row: Row,
  over: {
    rootTruncated?: boolean;
    c?: ReturnType<typeof client>;
    now?: number;
  } = {}
) {
  const c = over.c ?? client();
  const out = await readWorkflows({
    client: c,
    token: 't',
    repositoryId: 7n,
    installationId: 8n,
    headSha: sha(99),
    root,
    rootTruncated: over.rootTruncated ?? false,
    isPrivate: true,
    row,
    components: null,
    stopAt: NOW + 10_000_000,
    clock: () => over.now ?? NOW,
  } as never);
  return { out, c };
}

describe('readWorkflows: the skip', () => {
  it('same input, version and a status of an incomplete check, within 20 hours: nothing is read', async () => {
    const { out, c } = await read(currentRow());
    expect(out).toMatchObject({
      unchanged: true,
      status: 'partial',
      keepMark: false,
    });
    expect(c.getGithubTree).not.toHaveBeenCalled();
    expect(out.incompleteInputSha).toBeUndefined();
  });

  it.each(['partial', 'unsupported', 'error'])('skips for %s', async status => {
    const { out, c } = await read(currentRow({ workflowScanStatus: status }));
    expect(out).toMatchObject({ unchanged: true, status });
    expect(c.getGithubTree).not.toHaveBeenCalled();
  });

  it('the boundary: 20 hours less a millisecond skips, 20 hours exactly reads', async () => {
    const at = new Date(NOW - INCOMPLETE_SKIP_MS + 1);
    const inside = await read(currentRow({ workflowIncompleteAt: at }));
    expect(inside.out.unchanged).toBe(true);
    const edge = await read(
      currentRow({ workflowIncompleteAt: new Date(NOW - INCOMPLETE_SKIP_MS) })
    );
    expect(edge.out.unchanged).toBeUndefined();
    expect(edge.c.getGithubTree).toHaveBeenCalledTimes(1);
  });

  it('the age is judged on the time the store writes (now), not on the clock of the deadline', async () => {
    const c = client();
    const input = {
      client: c,
      token: 't',
      repositoryId: 7n,
      installationId: 8n,
      headSha: sha(99),
      root,
      rootTruncated: false,
      isPrivate: true,
      row: currentRow(),
      components: null,
      stopAt: NOW + 10_000_000,
      clock: () => NOW + 100 * 60 * 60 * 1000,
      now: () => new Date(NOW),
    } as never;
    expect((await readWorkflows(input)).unchanged).toBe(true);
    expect(c.getGithubTree).not.toHaveBeenCalled();
  });

  it('a time in the future does not skip', async () => {
    const { c } = await read(
      currentRow({ workflowIncompleteAt: new Date(NOW + 1000) })
    );
    expect(c.getGithubTree).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another version', { workflowIncompleteVersion: 'other' }],
    ['another input', { workflowIncompleteInputSha: 'f'.repeat(64) }],
    ['no input', { workflowIncompleteInputSha: null }],
    ['no time', { workflowIncompleteAt: null }],
    ['a complete status', { workflowScanStatus: 'ok' }],
    ['a pending status', { workflowScanStatus: 'pending' }],
  ])('reads again with %s', async (_name, over) => {
    const { c } = await read(currentRow(over as Partial<Row>));
    expect(c.getGithubTree).toHaveBeenCalledTimes(1);
  });

  it('reads again when the root tree was cut', async () => {
    const { c } = await read(currentRow(), { rootTruncated: true });
    expect(c.getGithubTree).toHaveBeenCalledTimes(1);
  });

  it('a repository whose columns were reset (check turned off and on again) is read', async () => {
    const reset = { ...currentRow(), ...WORKFLOW_COLUMNS_RESET } as Row;
    const { c } = await read(reset);
    expect(c.getGithubTree).toHaveBeenCalledTimes(1);
  });
});

describe('readWorkflows: what an incomplete run passes', () => {
  const fresh = currentRow({
    workflowIncompleteInputSha: null,
    workflowIncompleteAt: null,
  });

  it('a partial run with a file that is gone passes its input, not as reproducible (two in a row)', async () => {
    const { out } = await read(fresh);
    expect(out.status).toBe('partial');
    expect(out.incompleteInputSha).toBe(INPUT);
    expect(out.incompleteReproducible).toBeUndefined();
  });

  it('a partial run with a file over its cap is reproducible', async () => {
    const { out } = await read(fresh, { c: client(undefined, 'too-large') });
    expect(out).toMatchObject({
      status: 'partial',
      incompleteInputSha: INPUT,
      incompleteReproducible: true,
    });
  });

  it('a listing over its cap (not read) is a partial that is reproducible', async () => {
    const { out } = await read(fresh, {
      c: client(new GithubApiError('too-large')),
    });
    expect(out).toMatchObject({
      status: 'partial',
      incompleteInputSha: INPUT,
      incompleteReproducible: true,
    });
    expect(out.inputSha).toBeUndefined();
  });

  it('a root tree that was cut passes none', async () => {
    const { out } = await read(fresh, { rootTruncated: true });
    expect(out.incompleteInputSha).toBeUndefined();
  });

  it('a failed run passes the input; one that keeps the mark, and one on a cut root, do not', async () => {
    const run = async (e: GithubApiError, rootTruncated = false) => {
      const c = client(e);
      const input = {
        client: c,
        token: 't',
        repositoryId: 7n,
        installationId: 8n,
        headSha: sha(99),
        root,
        rootTruncated,
        isPrivate: true,
        row: fresh,
        components: null,
        stopAt: NOW + 10_000_000,
        clock: () => NOW,
      } as never;
      return readWorkflowsForSync(input);
    };
    expect(await run(new GithubApiError('bad-response'))).toMatchObject({
      status: 'unsupported',
      incompleteInputSha: INPUT,
      incompleteReproducible: true,
    });
    const gone = await run(new GithubApiError('not-found'));
    expect(gone).toMatchObject({ status: 'error', incompleteInputSha: INPUT });
    expect(gone.incompleteReproducible).toBeUndefined();
    const transient = await run(new GithubApiError('server'));
    expect(transient).toMatchObject({ status: 'error', keepMark: true });
    expect(transient.incompleteInputSha).toBeUndefined();
    const cut = await run(new GithubApiError('bad-response'), true);
    expect(cut.incompleteInputSha).toBeUndefined();
  });
});

describe('writeWorkflowOutcome: the columns', () => {
  const at = new Date(NOW);
  type Prev = {
    workflowIncompleteInputSha: string | null;
    workflowIncompleteVersion: string | null;
    workflowIncompleteAt: Date | null;
  };
  const none: Prev = {
    workflowIncompleteInputSha: null,
    workflowIncompleteVersion: null,
    workflowIncompleteAt: null,
  };
  async function written(out: WorkflowOutcome, prev: Prev = none) {
    const update = vi.fn(async () => ({}));
    const tx = {
      $queryRaw: async () => [
        {
          id: 'r-1',
          projectId: 'p-1',
          enabled: true,
          workflowScanVersion: null,
          workflowInputSha: null,
          ...prev,
        },
      ],
      githubRepository: { update },
      workflowFinding: {
        findMany: async () => [],
        updateMany: async () => ({ count: 0 }),
        createMany: async () => ({ count: 0 }),
      },
    };
    await writeWorkflowOutcome(tx as never, 'r-1', out, at);
    return (
      update.mock.calls[0] as unknown as [{ data: Record<string, unknown> }]
    )[0].data;
  }
  const keys = [
    'workflowIncompleteInputSha',
    'workflowIncompleteVersion',
    'workflowIncompleteAt',
  ];
  const cleared = {
    workflowIncompleteInputSha: null,
    workflowIncompleteVersion: null,
    workflowIncompleteAt: null,
  };

  it.each(['partial', 'unsupported', 'error'] as const)(
    'a reproducible incomplete %s run writes the three columns at once (time = now)',
    async status => {
      const data = await written({
        status,
        keepMark: false,
        incompleteInputSha: INPUT,
        incompleteReproducible: true,
      });
      expect(data).toMatchObject({
        workflowIncompleteInputSha: INPUT,
        workflowIncompleteVersion: WORKFLOW_SCAN_VERSION,
        workflowIncompleteAt: at,
      });
    }
  );

  it('a run the input does not decide writes the input and version, and no time', async () => {
    const out: WorkflowOutcome = {
      status: 'error',
      keepMark: false,
      incompleteInputSha: INPUT,
    };
    expect(await written(out)).toMatchObject({
      workflowIncompleteInputSha: INPUT,
      workflowIncompleteVersion: WORKFLOW_SCAN_VERSION,
      workflowIncompleteAt: null,
    });
  });

  it('the second such run in a row (same input and version, no time) writes the time', async () => {
    const out: WorkflowOutcome = {
      status: 'partial',
      keepMark: false,
      incompleteInputSha: INPUT,
    };
    const prev = {
      workflowIncompleteInputSha: INPUT,
      workflowIncompleteVersion: WORKFLOW_SCAN_VERSION,
      workflowIncompleteAt: null,
    };
    expect(await written(out, prev)).toMatchObject({
      workflowIncompleteAt: at,
    });
    expect(
      await written(out, {
        ...prev,
        workflowIncompleteInputSha: 'e'.repeat(64),
      })
    ).toMatchObject({ workflowIncompleteAt: null });
    expect(
      await written(out, { ...prev, workflowIncompleteVersion: 'old' })
    ).toMatchObject({ workflowIncompleteAt: null });
  });

  it('an incomplete run without its input clears them', async () => {
    expect(await written({ status: 'partial', keepMark: false })).toMatchObject(
      cleared
    );
  });

  it('a run that keeps the mark, and a postponed one, clear them', async () => {
    expect(
      await written({
        status: 'partial',
        keepMark: true,
        incompleteInputSha: INPUT,
      })
    ).toMatchObject(cleared);
    expect(await written(POSTPONED)).toMatchObject(cleared);
  });

  it.each(['ok', 'no-workflows'] as const)(
    'a complete %s run clears them',
    async status => {
      expect(
        await written({
          status,
          keepMark: false,
          inputSha: INPUT,
          incompleteInputSha: INPUT,
        })
      ).toMatchObject(cleared);
    }
  );

  it('a run that read nothing again (unchanged) leaves the columns and the time alone', async () => {
    const data = await written({
      status: 'partial',
      keepMark: false,
      unchanged: true,
    });
    for (const k of keys) expect(data).not.toHaveProperty(k);
  });
});

describe('the resets', () => {
  it('a new visibility clears the input keys', () => {
    expect(WORKFLOW_INPUT_RESET).toEqual({
      workflowInputSha: null,
      workflowIncompleteInputSha: null,
      workflowIncompleteVersion: null,
      workflowIncompleteAt: null,
    });
  });

  it('turning the check off clears the three columns', () => {
    expect(WORKFLOW_COLUMNS_RESET).toMatchObject({
      workflowIncompleteInputSha: null,
      workflowIncompleteVersion: null,
      workflowIncompleteAt: null,
    });
  });
});

describe('a change of visibility (installation list)', () => {
  const known = (isPrivate: boolean) => ({
    id: 'r-1',
    enabled: true,
    projectId: 'p-1',
    syncStatus: 'ok',
    fullName: 'o/r',
    private: isPrivate,
    defaultBranch: 'main',
  });
  async function apply(nextPrivate: boolean) {
    const { applyListedRepository } =
      await import('@/app/lib/github-app/installation-sync');
    const update = vi.fn(async () => ({}));
    await applyListedRepository({ githubRepository: { update } } as never, {
      installation: { id: 'i-1', teamId: 't-1', boundById: null },
      now: new Date(NOW),
      repo: {
        githubRepositoryId: 7n,
        fullName: 'o/r',
        private: nextPrivate,
        defaultBranch: 'main',
      } as never,
      known: known(true) as never,
      room: true,
    });
    return update.mock.calls[0] as unknown as
      [{ data: Record<string, unknown> }] | undefined;
  }

  it('clears the three columns when the repository becomes public', async () => {
    const call = await apply(false);
    expect(call?.[0].data).toMatchObject({
      workflowInputSha: null,
      workflowIncompleteInputSha: null,
      workflowIncompleteVersion: null,
      workflowIncompleteAt: null,
    });
  });

  it('leaves them when only the name is unchanged (no update)', async () => {
    expect(await apply(true)).toBeUndefined();
  });
});

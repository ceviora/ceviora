// @vitest-environment node
/**
 * A reusable workflow's findings depend on its callers (ADR-0028 section 4): in a run that did not read every file they
 * are neither closed nor lowered, new ones may still be added; a run that read everything closes them as before.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  readWorkflows,
  WORKFLOW_TIME_RESERVE_MS,
  type WorkflowSyncInput,
} from '@/app/lib/github-app/workflow-sync';
import { writeWorkflowOutcome } from '@/app/lib/github-app/workflow-store';
import { workflowResultOfThread } from '@/app/lib/github-app/workflow-scan';
import { findingKey } from '../../../cli/lib/findings.mjs';

const sha = (n: number) => n.toString(16).padStart(40, '0');
const BUILD = '.github/workflows/build.yml';
const CALLER = '.github/workflows/caller.yml';
const SHA = 'a'.repeat(40);
const build = `name: build
on: workflow_call
permissions: {}
jobs:
  b:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA}
        with:
          ref: \${{ github.event.pull_request.head.sha }}
`;
const caller = `name: caller
on: pull_request_target
permissions: {}
jobs:
  c:
    uses: ./.github/workflows/build.yml
`;
const blob = (path: string, n: number) => ({
  path,
  type: 'blob',
  sha: sha(n),
  size: 100,
  mode: '100644',
});
const texts = new Map([
  [sha(10), build],
  [sha(11), caller],
]);

function input(over: Partial<WorkflowSyncInput> = {}): WorkflowSyncInput {
  return {
    client: {
      getGithubTree: vi.fn(async () => ({
        truncated: false,
        tree: [
          blob('workflows/build.yml', 10),
          blob('workflows/caller.yml', 11),
        ],
      })),
      getWorkflowBlob: vi.fn(async (_t: string, _id: bigint, s: string) =>
        Buffer.from(texts.get(s) ?? '')
      ),
    },
    token: 't',
    repositoryId: 7n,
    installationId: 8n,
    headSha: sha(99),
    root: [{ path: '.github', type: 'tree', sha: sha(1) }],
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
    ...over,
  } as WorkflowSyncInput;
}

describe('which findings a run may close', () => {
  it('a complete run lets the callee close (nothing is dependent)', async () => {
    const out = await readWorkflows(input());
    expect(out.status).toBe('ok');
    expect(out.scan?.dependent).toBeUndefined();
    expect(
      out.scan?.findings.some(f => f.rule === 'pwn-request' && f.path === BUILD)
    ).toBe(true);
  });

  it('a run cut after build.yml marks build.yml dependent', async () => {
    let calls = 0;
    // the first two checks of the time pass (before the listing and before build.yml), the next one is the cut
    const clock = () =>
      ++calls <= 2 ? 0 : 1_000_000 - WORKFLOW_TIME_RESERVE_MS + 1;
    const out = await readWorkflows(input({ clock }));
    expect(out.status).toBe('partial');
    expect(out.scan?.checked.has(BUILD)).toBe(true);
    expect(out.scan?.checked.has(CALLER)).toBe(false);
    expect(out.scan?.dependent?.has(BUILD)).toBe(true);
    // without its caller the callee shows no pwn-request here
    expect(out.scan?.findings.some(f => f.rule === 'pwn-request')).toBe(false);
  });

  it('a run whose caller does not parse marks the callee dependent', async () => {
    texts.set(sha(12), 'on: [unclosed');
    const out = await readWorkflows(
      input({
        client: {
          getGithubTree: vi.fn(async () => ({
            truncated: false,
            tree: [
              blob('workflows/build.yml', 10),
              blob('workflows/caller.yml', 12),
            ],
          })),
          getWorkflowBlob: vi.fn(async (_t: string, _id: bigint, s: string) =>
            Buffer.from(texts.get(s) ?? '')
          ),
        },
      })
    );
    expect(out.status).toBe('partial');
    expect(out.scan?.dependent?.has(BUILD)).toBe(true);
    expect(out.scan?.dependent?.has(CALLER)).toBeFalsy();
  });

  it('a thread message without `callable` is read as every checked file being callable', () => {
    const planned = [{ path: BUILD, sha: sha(10), kind: 'workflow' as const }];
    const r = workflowResultOfThread(
      {
        kind: 'message',
        message: { files: [{ path: BUILD, ok: true }], findings: [], uses: [] },
      },
      planned
    );
    expect(r.ok && [...r.callable]).toEqual([BUILD]);
  });
});

describe('what the store does with a dependent file', () => {
  const stored = (rule: string, severity: string) => ({
    id: `id-${rule}`,
    key: findingKey([rule, BUILD, 'b', '0']),
    resolvedAt: null,
    rule,
    severity,
    path: BUILD,
    job: 'b',
    step: 0,
    line: 9,
    subject: null,
  });
  function run(existing: ReturnType<typeof stored>[], scan: object) {
    const update = vi.fn(async () => ({}));
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const repo = {
      id: 'r',
      projectId: 'p',
      enabled: true,
      workflowScanVersion: 'v',
    };
    const tx = {
      $queryRaw: async () => [repo],
      githubRepository: { update: async () => ({}) },
      workflowFinding: {
        findMany: async () => existing,
        update,
        updateMany,
        createMany: vi.fn(async () => ({ count: 0 })),
      },
    };
    return writeWorkflowOutcome(
      tx as never,
      'r',
      { status: 'partial', keepMark: false, scan } as never,
      new Date('2026-11-22T00:00:00Z')
    ).then(() => ({ update, updateMany }));
  }
  const closedIds = (updateMany: ReturnType<typeof vi.fn>) =>
    updateMany.mock.calls
      .filter(c => (c[0] as { data: { resolvedAt?: Date } }).data.resolvedAt)
      .flatMap(c => (c[0] as { where: { id: { in: string[] } } }).where.id.in);

  it('keeps an open finding of a dependent file open, and closes it when the file is not dependent', async () => {
    const pwn = stored('pwn-request', 'critical');
    const base = { checked: new Set([BUILD]), listed: null, findings: [] };
    const kept = await run([pwn], { ...base, dependent: new Set([BUILD]) });
    expect(closedIds(kept.updateMany)).toEqual([]);
    const closed = await run([pwn], base);
    expect(closedIds(closed.updateMany)).toEqual([pwn.id]);
  });

  it('reopens a closed finding at the severity found now (the hold is for open findings only)', async () => {
    const closed = {
      ...stored('checkout-credentials', 'high'),
      resolvedAt: new Date('2026-08-01T00:00:00Z'),
    };
    const t = await run([closed], {
      checked: new Set([BUILD]),
      listed: null,
      dependent: new Set([BUILD]),
      findings: [
        {
          key: closed.key,
          rule: closed.rule,
          severity: 'low',
          path: BUILD,
          job: 'b',
          step: 0,
          line: 9,
          subject: null,
        },
      ],
    });
    const reopen = t.updateMany.mock.calls.find(
      c => (c[0] as { where: { resolvedAt?: unknown } }).where.resolvedAt
    );
    expect(reopen?.[0]).toMatchObject({
      data: { severity: 'low', resolvedAt: null },
    });
  });

  it('does not lower the severity of a finding that comes back lower in a run without the callers', async () => {
    const cred = stored('checkout-credentials', 'high');
    const lower = { ...cred, severity: 'low' };
    const scan = (dependent: boolean) => ({
      checked: new Set([BUILD]),
      listed: null,
      findings: [
        {
          key: cred.key,
          rule: cred.rule,
          severity: 'low',
          path: BUILD,
          job: 'b',
          step: 0,
          line: 9,
          subject: null,
        },
      ],
      ...(dependent ? { dependent: new Set([BUILD]) } : {}),
    });
    const held = await run([cred], scan(true));
    expect(held.update).not.toHaveBeenCalled();
    const normal = await run([cred], scan(false));
    expect(normal.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ severity: lower.severity }),
      })
    );
  });
});

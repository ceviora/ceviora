// @vitest-environment node
/**
 * A workflow that calls a file of this repository by its full form has a finding that depends on that callee being
 * read: in a run where the callee did not parse, the caller is `dependent` (its open finding is neither closed nor
 * lowered), so the finding does not close and open again on the next complete run (ADR-0028 sections 2 and 4).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  readWorkflows,
  type WorkflowSyncInput,
} from '@/app/lib/github-app/workflow-sync';
import { writeWorkflowOutcome } from '@/app/lib/github-app/workflow-store';
import { scanWorkflowFiles } from '@/app/lib/github-app/workflow-scan-core.mjs';
import { findingKey } from '../../../cli/lib/findings.mjs';

const sha = (n: number) => n.toString(16).padStart(40, '0');
const CALLEE = '.github/workflows/build.yml';
const CALLER = '.github/workflows/caller.yml';
const callee = `name: build
on: workflow_call
permissions: {}
jobs:
  b:
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
`;
const caller = `name: caller
on: pull_request_target
permissions: {}
jobs:
  c:
    uses: acme/app/.github/workflows/build.yml@main
`;
const blob = (path: string, n: number) => ({
  path,
  type: 'blob',
  sha: sha(n),
  size: 100,
  mode: '100644',
});

function input(calleeText: string): WorkflowSyncInput {
  const texts = new Map([
    [sha(10), calleeText],
    [sha(11), caller],
  ]);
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
  } as WorkflowSyncInput;
}

describe('the thread result for a full-form call of a file of this repository', () => {
  const files = (calleeText: string) => [
    { path: CALLEE, kind: 'workflow' as const, text: calleeText },
    { path: CALLER, kind: 'workflow' as const, text: caller },
  ];
  const scan = (calleeText: string) =>
    scanWorkflowFiles({
      files: files(calleeText),
      isPrivate: true,
      hasYarnrcYml: false,
    });

  it('lists the caller as callable (its findings depend on another file) as well as the callee', () => {
    expect(scan(callee).callable.sort()).toEqual([CALLEE, CALLER]);
  });

  it('lists the caller when the callee does not parse', () => {
    const r = scan('on: [unclosed');
    expect(r.files.find(f => f.path === CALLEE)?.ok).toBe(false);
    expect(r.callable).toContain(CALLER);
  });

  it('reports the medium finding on the caller when the callee was read', () => {
    expect(
      scan(callee).findings.filter(
        f => f.rule === 'pwn-request' && f.path === CALLER
      )
    ).toHaveLength(1);
  });
});

describe('a run in which the callee does not parse', () => {
  it('is partial and marks the caller dependent', async () => {
    const out = await readWorkflows(input('on: [unclosed'));
    expect(out.status).toBe('partial');
    expect(out.scan?.dependent?.has(CALLER)).toBe(true);
  });

  it('does not close the open finding of the caller in the store', async () => {
    const out = await readWorkflows(input('on: [unclosed'));
    const open = {
      id: 'id-1',
      key: findingKey(['pwn-request', CALLER, 'c', '-']),
      resolvedAt: null,
      rule: 'pwn-request',
      severity: 'medium',
      path: CALLER,
      job: 'c',
      step: null,
      line: 6,
      subject: null,
    };
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const tx = {
      $queryRaw: async () => [
        { id: 'r', projectId: 'p', enabled: true, workflowScanVersion: 'v' },
      ],
      githubRepository: { update: async () => ({}) },
      workflowFinding: {
        findMany: async () => [open],
        update: vi.fn(async () => ({})),
        updateMany,
        createMany: vi.fn(async () => ({ count: 0 })),
      },
    };
    await writeWorkflowOutcome(
      tx as never,
      'r',
      { status: 'partial', keepMark: false, scan: out.scan } as never,
      new Date('2026-11-23T00:00:00Z')
    );
    const closed = updateMany.mock.calls
      .filter(c => (c[0] as { data: { resolvedAt?: Date } }).data.resolvedAt)
      .flatMap(c => (c[0] as { where: { id: { in: string[] } } }).where.id.in);
    expect(closed).toEqual([]);
  });
});

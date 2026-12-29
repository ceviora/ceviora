// @vitest-environment node
/**
 * The workflow part of a sync (app/lib/github-app/workflow-sync.ts, ADR-0028 section 4) with a fake GitHub and a fake
 * clock: which status each way of ending gives, and whether the mark stays. The database side is in
 * tests/integration/supply-chain/github-app-workflow-scan.db.test.ts.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { GithubApiError } from '@/app/lib/github-app/client';
import {
  readWorkflows,
  WORKFLOW_TIME_RESERVE_MS,
  type WorkflowSyncInput,
} from '@/app/lib/github-app/workflow-sync';
import {
  WORKFLOW_SCAN_VERSION,
  workflowInputSha,
} from '@/app/lib/github-app/workflow-scan';

const sha = (n: number) => n.toString(16).padStart(40, '0');
const WORKFLOW = `on: push
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: some-org/deploy@main
`;
const ROOT = [{ path: '.github', type: 'tree', sha: sha(1) }];
const blob = (path: string, n: number, size = 100) => ({
  path,
  type: 'blob',
  sha: sha(n),
  size,
  mode: '100644',
});

function input(over: Partial<WorkflowSyncInput> = {}) {
  const texts = new Map([
    [sha(10), WORKFLOW],
    [sha(11), WORKFLOW],
  ]);
  const client = {
    getGithubTree: vi.fn(async () => ({
      truncated: false,
      tree: [
        { path: 'workflows', type: 'tree', sha: sha(2) },
        blob('workflows/a.yml', 10),
        blob('workflows/b.yml', 11),
      ],
    })),
    getWorkflowBlob: vi.fn(async (_t: string, _id: bigint, s: string) =>
      Buffer.from(texts.get(s) ?? '')
    ),
  };
  const base: WorkflowSyncInput = {
    client,
    token: 't',
    repositoryId: 7n,
    installationId: 8n,
    headSha: sha(99),
    root: ROOT,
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
  };
  return { client, input: { ...base, ...over } };
}

describe('readWorkflows', () => {
  it('reads the listing and the files, and ends ok with the input written', async () => {
    const { input: i, client } = input();
    const out = await readWorkflows(i);
    expect(out).toMatchObject({
      status: 'ok',
      keepMark: false,
      writeVersion: true,
    });
    expect(out.inputSha).toMatch(/^[0-9a-f]{64}$/);
    expect(client.getWorkflowBlob).toHaveBeenCalledTimes(2);
    expect(out.scan?.findings).toHaveLength(2);
  });

  it('does nothing of .github when nothing changed, but still gives the dependencies it parsed', async () => {
    const { input: i, client } = input();
    const inputSha = workflowInputSha({
      githubTreeSha: sha(1),
      root: ROOT,
      isPrivate: true,
    });
    const row = {
      workflowInputSha: inputSha,
      workflowScanVersion: WORKFLOW_SCAN_VERSION,
      workflowScanStatus: 'ok',
    };
    expect(await readWorkflows({ ...i, row })).toEqual({
      status: 'ok',
      keepMark: false,
      unchanged: true,
    });
    const withDeps = await readWorkflows({
      ...i,
      row,
      components: [{ name: '@sentry/node', direct: true }],
    });
    expect(withDeps.hints).toMatchObject({
      scope: 'dependencies',
      keepDependencies: false,
    });
    expect([...withDeps.hints!.bySlug.keys()]).toEqual(['sentry']);
    expect(client.getGithubTree).not.toHaveBeenCalled();
  });

  it('is partial without the input, and keeps nothing open for closing, when the listing is over its cap', async () => {
    const { input: i, client } = input();
    client.getGithubTree.mockRejectedValueOnce(new GithubApiError('too-large'));
    const out = await readWorkflows(i);
    expect(out).toMatchObject({ status: 'partial', keepMark: false });
    expect(out.inputSha).toBeUndefined();
    expect(out.scan?.listed).toBeNull();
  });

  it('is partial when the root tree was cut (what it hides is not known)', async () => {
    const { input: i } = input({ rootTruncated: true });
    const out = await readWorkflows(i);
    expect(out.status).toBe('partial');
    expect(out.scan?.listed).toBeNull();
  });

  it('leaves out a file that is gone or too large (partial), and fails on a transient error (error, mark kept)', async () => {
    const gone = input();
    gone.client.getWorkflowBlob.mockRejectedValueOnce(
      new GithubApiError('not-found', 404)
    );
    expect(await readWorkflows(gone.input)).toMatchObject({
      status: 'partial',
      keepMark: false,
    });

    const down = input();
    const onError = vi.fn();
    down.client.getWorkflowBlob.mockRejectedValueOnce(
      new GithubApiError('rate-limited', 403)
    );
    expect(await readWorkflows({ ...down.input, onError })).toEqual({
      status: 'error',
      keepMark: true,
    });
    // the sync's rate-limit gate hears of it
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'rate-limited' })
    );

    const odd = input();
    odd.client.getGithubTree.mockRejectedValueOnce(
      new GithubApiError('bad-response')
    );
    expect(await readWorkflows(odd.input)).toEqual({
      status: 'unsupported',
      keepMark: false,
    });
  });

  it('stops for time: postponed before anything is read, partial and kept when cut between files', async () => {
    const { input: early, client } = input({
      stopAt: WORKFLOW_TIME_RESERVE_MS - 1,
    });
    // partial is written (the pickup then waits), the mark stays, nothing else is written
    expect(await readWorkflows(early)).toEqual({
      status: 'partial',
      keepMark: true,
    });
    expect(client.getGithubTree).not.toHaveBeenCalled();

    // the listing is read, then no time is left for the first file: postponed, no check
    let at = 0;
    const listed = input({
      stopAt: WORKFLOW_TIME_RESERVE_MS + 10,
      clock: () => at,
    });
    listed.client.getGithubTree.mockImplementationOnce(async () => {
      at = 11;
      return {
        truncated: false,
        tree: [blob('workflows/a.yml', 10)],
      };
    });
    expect(await readWorkflows(listed.input)).toEqual({
      status: 'partial',
      keepMark: true,
    });
    expect(listed.client.getWorkflowBlob).not.toHaveBeenCalled();

    let now = 0;
    const cut = input({
      stopAt: WORKFLOW_TIME_RESERVE_MS + 10,
      clock: () => now,
    });
    cut.client.getWorkflowBlob.mockImplementation(async () => {
      now += 20;
      return Buffer.from(WORKFLOW);
    });
    const out = await readWorkflows(cut.input);
    expect(out).toMatchObject({
      status: 'partial',
      keepMark: true,
      writeVersion: false,
    });
    expect(cut.client.getWorkflowBlob).toHaveBeenCalledTimes(1);
  });

  it('maps a thread that fails: not run is error kept, too slow is error cleared, a bad message is unsupported', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wf-sync-'));
    const script = (name: string, body: string) => {
      const p = join(dir, name);
      writeFileSync(p, body);
      return p;
    };
    const throws = script('throws.mjs', "throw new Error('boom');\n");
    const slow = script('slow.mjs', 'for (;;) {}\n');
    const bad = script(
      'bad.mjs',
      "import { parentPort } from 'node:worker_threads';\nparentPort.postMessage({ nope: true });\n"
    );
    expect(
      await readWorkflows({ ...input().input, scan: { script: throws } })
    ).toEqual({
      status: 'error',
      keepMark: true,
    });
    expect(
      await readWorkflows({
        ...input().input,
        scan: { script: slow, timeoutMs: 100 },
      })
    ).toEqual({ status: 'error', keepMark: false });
    expect(
      await readWorkflows({ ...input().input, scan: { script: bad } })
    ).toEqual({
      status: 'unsupported',
      keepMark: false,
    });
  });

  it('ends no-workflows (with the input) when .github holds no workflow or action', async () => {
    const { input: i, client } = input();
    client.getGithubTree.mockResolvedValueOnce({
      truncated: false,
      tree: [blob('dependabot.yml', 30)],
    });
    const out = await readWorkflows(i);
    expect(out).toMatchObject({ status: 'no-workflows', keepMark: false });
    expect(out.inputSha).toBeDefined();
    expect(out.scan?.listed?.size).toBe(0);
  });

  it('rethrows when the sync was aborted', async () => {
    const controller = new AbortController();
    const { input: i, client } = input({ signal: controller.signal });
    client.getGithubTree.mockImplementationOnce(async () => {
      controller.abort(new Error('deadline'));
      throw new Error('aborted');
    });
    await expect(readWorkflows(i)).rejects.toThrow();
  });
});

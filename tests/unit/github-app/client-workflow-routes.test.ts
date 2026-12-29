// @vitest-environment node
/**
 * The two routes of stage 2 (ADR-0028 section 1): the recursive listing of `.github` and the workflow blob are reachable
 * from their own methods only, and the listing only for the root tree's `.github` entry. The generic allowlist still
 * refuses a recursive tree.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  GithubApiError,
  GithubClient,
  isAllowedRequest,
  matchRoute,
  MAX_WORKFLOW_FILE_BYTES,
} from '@/app/lib/github-app/client';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

function client(body: string | Buffer = '{"truncated":false,"tree":[]}') {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (url: URL | string) => {
    calls.push(String(url));
    return new Response(body, { status: 200 });
  });
  return {
    calls,
    c: new GithubClient({ fetchImpl: fetchImpl as unknown as typeof fetch }),
  };
}

describe('the allowlist', () => {
  it('matches the new routes by name only, with the recursive value 1 only', () => {
    const tree = `/repositories/77/git/trees/${SHA}`;
    expect(isAllowedRequest('GET', `${tree}?recursive=1`)).toBe(false);
    expect(
      matchRoute('GET', `${tree}?recursive=1`, 'tree-recursive')?.name
    ).toBe('tree-recursive');
    for (const value of ['true', '0', '1&recursive=1', '1=1', ''])
      expect(
        matchRoute('GET', `${tree}?recursive=${value}`, 'tree-recursive')
      ).toBeNull();
    // the named route needs its key: without it, it is not the recursive listing
    expect(matchRoute('GET', tree, 'tree-recursive')).toBeNull();
    // a plain tree stays what it was
    expect(matchRoute('GET', tree)?.name).toBe('tree');
    const blob = `/repositories/77/git/blobs/${SHA}`;
    expect(matchRoute('GET', blob)?.name).toBe('blob');
    expect(matchRoute('GET', blob, 'workflow-blob')?.maxBytes).toBe(
      MAX_WORKFLOW_FILE_BYTES
    );
    expect(matchRoute('GET', `${blob}?x=1`, 'workflow-blob')).toBeNull();
  });
});

describe('getGithubTree', () => {
  it('lists the .github tree recursively', async () => {
    const { c, calls } = client();
    await c.getGithubTree('t', 77n, {
      path: '.github',
      type: 'tree',
      sha: SHA,
    });
    expect(calls).toEqual([
      `https://api.github.com/repositories/77/git/trees/${SHA}?recursive=1`,
    ]);
  });

  it('refuses any other entry before a request is made', async () => {
    const { c, calls } = client();
    for (const entry of [
      { path: '.github', type: 'blob', sha: SHA },
      { path: 'src', type: 'tree', sha: SHA },
      { path: '', type: 'tree', sha: OTHER },
      { path: '.github', type: 'tree', sha: 'HEAD' },
      { path: '.github', type: 'tree', sha: `${SHA}?recursive=1` },
    ])
      await expect(c.getGithubTree('t', 77n, entry)).rejects.toMatchObject({
        kind: 'not-allowed',
      });
    expect(calls).toEqual([]);
  });

  it('reads the entries mode, and refuses a response of another shape', async () => {
    const ok = client(
      JSON.stringify({
        truncated: true,
        tree: [
          {
            path: 'workflows/a.yml',
            type: 'blob',
            sha: SHA,
            size: 3,
            mode: '100644',
          },
        ],
      })
    );
    expect(
      await ok.c.getGithubTree('t', 77n, {
        path: '.github',
        type: 'tree',
        sha: SHA,
      })
    ).toEqual({
      truncated: true,
      tree: [
        {
          path: 'workflows/a.yml',
          type: 'blob',
          sha: SHA,
          size: 3,
          mode: '100644',
        },
      ],
    });
    const bad = client('{"tree":"no"}');
    await expect(
      bad.c.getGithubTree('t', 77n, { path: '.github', type: 'tree', sha: SHA })
    ).rejects.toBeInstanceOf(GithubApiError);
  });
});

describe('getWorkflowBlob', () => {
  it('reads up to 1 MiB and refuses more as too-large', async () => {
    const small = client(Buffer.alloc(10, 'a'));
    expect((await small.c.getWorkflowBlob('t', 77n, SHA)).length).toBe(10);
    const big = client(Buffer.alloc(MAX_WORKFLOW_FILE_BYTES + 1, 'a'));
    await expect(big.c.getWorkflowBlob('t', 77n, SHA)).rejects.toMatchObject({
      kind: 'too-large',
    });
    await expect(
      small.c.getWorkflowBlob('t', 77n, '../x')
    ).rejects.toMatchObject({ kind: 'not-allowed' });
  });
});

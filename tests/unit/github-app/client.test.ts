import { describe, expect, it, vi } from 'vitest';
import {
  errorOfResponse,
  isSafeBranch,
  waitFromHeaders,
  GITHUB_API_ORIGIN,
  GithubApiError,
  GithubClient,
  isAllowedRequest,
} from '@/app/lib/github-app/client';

const SHA = 'a'.repeat(40);
const SHA256 = 'b'.repeat(64);

describe('allowed paths', () => {
  it.each([
    ['POST', '/app/installations/42/access_tokens'],
    ['GET', '/app/installations/42'],
    ['GET', '/installation/repositories?per_page=50&page=1'],
    ['GET', '/repositories/9007199254740'],
    ['GET', '/repositories/77/git/ref/heads/main'],
    ['GET', '/repositories/77/git/ref/heads/release/v1.2+x'],
    ['GET', `/repositories/77/git/trees/${SHA}`],
    ['GET', `/repositories/77/git/trees/${SHA256}`],
    ['GET', `/repositories/77/git/blobs/${SHA}`],
  ])('%s %s is allowed', (method, target) => {
    expect(isAllowedRequest(method, target)).toBe(true);
  });

  it.each([
    ['GET', '/repos/octo/app/git/trees/' + SHA, 'a name instead of an id'],
    [
      'GET',
      '/repositories/77/contents/pnpm-lock.yaml',
      'contents is not allowed',
    ],
    [
      'GET',
      '/repositories/77/git/trees/main',
      'a branch name instead of a sha',
    ],
    ['GET', `/repositories/77/git/trees/${SHA}?recursive=1`, 'recursive tree'],
    [
      'GET',
      `/repositories/77/git/trees/${SHA.toUpperCase()}`,
      'upper case sha',
    ],
    [
      'GET',
      '/repositories/77/git/trees/' + 'a'.repeat(41),
      'sha of a wrong length',
    ],
    [
      'GET',
      '/repositories/77/commits?per_page=1',
      'commits carry the author and are not used',
    ],
    [
      'GET',
      '/repositories/77/git/commits/' + SHA,
      'git/commits carries the author',
    ],
    ['GET', '/repositories/77/git/ref/heads/..', 'dot segment branch'],
    ['GET', '/repositories/77/git/ref/heads/a..b', 'a branch with ..'],
    ['GET', '/repositories/77/git/ref/heads/a//b', 'empty segment'],
    ['GET', '/repositories/77/git/ref/heads/a/', 'trailing slash'],
    ['GET', '/repositories/77/git/ref/heads/-x', 'leading hyphen'],
    ['GET', '/repositories/77/git/ref/heads/a?x=1', 'query'],
    ['GET', '/repositories/77/git/ref/tags/v1', 'tags'],
    ['GET', '/repositories/77/git/ref/heads/' + 'a'.repeat(201), 'too long'],
    ['GET', '/installation/repositories?per_page=1&x=1', 'unknown query key'],
    ['GET', '/installation/repositories?per_page=abc', 'non-numeric query'],
    ['GET', '/repositories/0', 'id 0'],
    ['GET', '/repositories/07', 'id with a leading zero'],
    ['GET', '/repositories/77/../77/commits', 'dot segment'],
    ['GET', '/repositories/77%2f/commits', 'encoded'],
    ['GET', '//evil.test/repositories/77/commits', 'protocol-relative'],
    ['GET', 'https://api.github.com/repositories/77/commits', 'a full URL'],
    ['GET', 'https://evil.test/repositories/77/commits', 'another origin'],
    ['DELETE', '/app/installations/42', 'DELETE'],
    ['POST', '/repositories/77/commits', 'wrong method'],
    ['GET', '/user/installations', 'user endpoints are the web side'],
    ['GET', '/app/installations/42/access_tokens', 'wrong method for tokens'],
    ['GET', '/repositories/77/commits#x', 'fragment'],
  ])('%s %s is refused (%s)', (method, target) => {
    expect(isAllowedRequest(method, target)).toBe(false);
  });
});

const jsonResponse = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });

const clientWith = (
  impl: (url: URL, init: RequestInit) => Promise<Response>
) => {
  const fetchImpl = vi.fn(impl as never) as unknown as typeof fetch &
    ReturnType<typeof vi.fn>;
  return { client: new GithubClient({ fetchImpl, timeoutMs: 500 }), fetchImpl };
};

describe('requests', () => {
  it('sends to the fixed origin, without following redirects, with the credential and the version header', async () => {
    const { client, fetchImpl } = clientWith(async () =>
      jsonResponse({ object: { sha: SHA, type: 'commit' }, ref: 'x' })
    );
    const head = await client.getBranchHead('tok_1', 77n, 'main');
    expect(head).toBe(SHA);
    const [url, init] = (fetchImpl as any).mock.calls[0];
    expect((url as URL).origin).toBe(GITHUB_API_ORIGIN);
    expect((url as URL).pathname + (url as URL).search).toBe(
      '/repositories/77/git/ref/heads/main'
    );
    expect(init.redirect).toBe('manual');
    expect(init.headers.authorization).toBe('Bearer tok_1');
    expect(init.headers['user-agent']).toBe('ceviora-github-app');
    expect(init.headers.accept).toBe('application/vnd.github+json');
    expect(init.headers['x-github-api-version']).toBe('2022-11-28');
  });

  it('creates an installation token narrowed to the repository and to contents / metadata read', async () => {
    const { client, fetchImpl } = clientWith(async () =>
      jsonResponse(
        { token: 'ghs_x', expires_at: '2026-11-15T13:00:00Z' },
        { status: 201 }
      )
    );
    await expect(
      client.createInstallationToken('jwt', 4242n, {
        repositoryIds: [77n],
        contents: true,
      })
    ).resolves.toBe('ghs_x');
    const [url, init] = (fetchImpl as any).mock.calls[0];
    expect((url as URL).pathname).toBe('/app/installations/4242/access_tokens');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      repository_ids: [77],
      permissions: { metadata: 'read', contents: 'read' },
    });
  });

  it('refuses a repository id that is not a safe integer', async () => {
    const { client, fetchImpl } = clientWith(async () => jsonResponse({}));
    await expect(
      client.createInstallationToken('jwt', 1n, {
        repositoryIds: [2n ** 60n],
        contents: true,
      })
    ).rejects.toMatchObject({ kind: 'not-allowed' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not send an installation token to an App-only endpoint, nor a JWT to a repository endpoint', async () => {
    const { client, fetchImpl } = clientWith(async () => jsonResponse({}));
    // getInstallation takes a JWT; getTree takes a token: the credential kind is fixed per route
    await expect(client.getTree('t', 1n, 'main')).rejects.toMatchObject({
      kind: 'not-allowed',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('never follows a redirect: a 301 is an error and its Location is not requested', async () => {
    const { client, fetchImpl } = clientWith(
      async () =>
        new Response(null, {
          status: 301,
          headers: { location: 'https://evil.test/x' },
        })
    );
    await expect(client.getRepository('t', 77n)).rejects.toMatchObject({
      kind: 'redirect',
      status: 301,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses a body over the byte cap (declared and streamed)', async () => {
    const declared = clientWith(
      async () =>
        new Response('x', {
          status: 200,
          headers: { 'content-length': String(50 * 1024 * 1024) },
        })
    );
    await expect(declared.client.getBlob('t', 77n, SHA)).rejects.toMatchObject({
      kind: 'too-large',
    });

    const big = Buffer.alloc(300 * 1024, 120);
    const streamed = clientWith(async () => new Response(big, { status: 200 }));
    await expect(streamed.client.getRepository('t', 77n)).rejects.toMatchObject(
      {
        kind: 'too-large',
      }
    );
  });

  it('times out a slow server', async () => {
    const { client } = clientWith(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(init.signal?.reason)
          );
        })
    );
    await expect(client.getRepository('t', 77n)).rejects.toMatchObject({
      kind: 'timeout',
    });
  });

  it.each([
    [401, {}, 'unauthorized'],
    [403, {}, 'forbidden'],
    [403, { 'x-ratelimit-remaining': '0' }, 'rate-limited'],
    [429, {}, 'rate-limited'],
    [404, {}, 'not-found'],
    [500, {}, 'server'],
  ])('maps %s %j to %s', async (status, headers, kind) => {
    const { client } = clientWith(
      async () =>
        new Response('{"message":"secret detail"}', { status, headers })
    );
    const error = await client
      .getTree('t', 77n, SHA)
      .catch((e: GithubApiError) => e);
    expect(error).toBeInstanceOf(GithubApiError);
    expect((error as GithubApiError).kind).toBe(kind);
    expect((error as Error).message).not.toContain('secret detail');
  });

  it('a branch that does not exist (an empty repository, 404) has no head', async () => {
    const { client } = clientWith(
      async () => new Response('{}', { status: 404 })
    );
    await expect(client.getBranchHead('t', 77n, 'main')).resolves.toBeNull();
  });

  it('rejects a response that does not have the expected shape, and does not echo a token', async () => {
    const { client } = clientWith(async () => jsonResponse({ token: 12 }));
    await expect(
      client.createInstallationToken('jwt', 1n, { contents: false })
    ).rejects.toMatchObject({ kind: 'bad-response' });
    const garbage = clientWith(
      async () => new Response('<html>', { status: 200 })
    );
    await expect(garbage.client.getRepository('t', 1n)).rejects.toMatchObject({
      kind: 'bad-response',
    });
  });

  it('does not use a URL from a response: a tree with a url field is read for sha, path and type only', async () => {
    const { client, fetchImpl } = clientWith(async () =>
      jsonResponse({
        truncated: false,
        tree: [
          {
            path: 'pnpm-lock.yaml',
            type: 'blob',
            sha: SHA,
            size: 10,
            url: 'https://evil.test/blob',
          },
        ],
      })
    );
    const tree = await client.getTree('t', 77n, SHA);
    expect(tree.tree[0]).toEqual({
      path: 'pnpm-lock.yaml',
      type: 'blob',
      sha: SHA,
      size: 10,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('lists repositories with ids as BigInt', async () => {
    const { client } = clientWith(async () =>
      jsonResponse({
        total_count: 1,
        repositories: [
          {
            id: 9007199254740,
            full_name: 'o/r',
            private: true,
            default_branch: 'main',
          },
        ],
      })
    );
    await expect(client.listRepositories('t', 50)).resolves.toEqual({
      total: 1,
      repositories: [
        {
          githubRepositoryId: 9007199254740n,
          fullName: 'o/r',
          private: true,
          defaultBranch: 'main',
        },
      ],
    });
  });
});

describe('rate limits', () => {
  const headers = (init: Record<string, string>) => new Headers(init);
  const NOW = 1_800_000_000_000;

  it('retry-after wins over x-ratelimit-reset, in milliseconds', () => {
    expect(
      waitFromHeaders(
        headers({
          'retry-after': '30',
          'x-ratelimit-reset': String(NOW / 1000 + 999),
        }),
        NOW
      )
    ).toBe(30_000);
    expect(
      waitFromHeaders(
        headers({ 'x-ratelimit-reset': String(NOW / 1000 + 90) }),
        NOW
      )
    ).toBe(90_000);
  });

  it('is clamped to 1 s .. 1 h, and has a default when GitHub says nothing', () => {
    expect(waitFromHeaders(headers({ 'retry-after': '0' }), NOW)).toBe(1000);
    expect(waitFromHeaders(headers({ 'retry-after': '999999' }), NOW)).toBe(
      3_600_000
    );
    expect(
      waitFromHeaders(
        headers({ 'x-ratelimit-reset': String(NOW / 1000 - 50) }),
        NOW
      )
    ).toBe(1000);
    expect(waitFromHeaders(headers({}), NOW)).toBe(60_000);
    expect(waitFromHeaders(headers({ 'retry-after': 'soon' }), NOW)).toBe(
      60_000
    );
  });

  it('an empty budget without retry-after is the primary limit; retry-after or a 429 is the secondary one', () => {
    const primary = errorOfResponse(
      {
        status: 403,
        headers: headers({
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(NOW / 1000 + 120),
        }),
      },
      NOW
    );
    expect(primary).toMatchObject({
      kind: 'rate-limited',
      limit: 'primary',
      retryAfterMs: 120_000,
    });
    const secondary = errorOfResponse(
      { status: 403, headers: headers({ 'retry-after': '45' }) },
      NOW
    );
    expect(secondary).toMatchObject({
      kind: 'rate-limited',
      limit: 'secondary',
      retryAfterMs: 45_000,
    });
    expect(
      errorOfResponse({ status: 429, headers: headers({}) }, NOW)
    ).toMatchObject({ limit: 'secondary', retryAfterMs: 60_000 });
    expect(
      errorOfResponse(
        { status: 403, headers: headers({ 'x-ratelimit-remaining': '12' }) },
        NOW
      )
    ).toMatchObject({ kind: 'forbidden' });
  });

  it('reaches the caller through the client with the wait time', async () => {
    const { client } = clientWith(
      async () =>
        new Response('{}', { status: 403, headers: { 'retry-after': '20' } })
    );
    await expect(client.getRepository('t', 77n)).rejects.toMatchObject({
      kind: 'rate-limited',
      limit: 'secondary',
      retryAfterMs: 20_000,
    });
  });
});

describe('branch names', () => {
  it.each(['main', 'release/v1.2', 'feature/a+b', 'a_b-c', '1.x'])(
    '%s is safe',
    name => {
      expect(isSafeBranch(name)).toBe(true);
    }
  );
  it.each([
    '',
    '..',
    'a..b',
    '-x',
    '.x',
    'a//b',
    'a/',
    'a b',
    'a#b',
    'a?b',
    'a%2f',
    'é',
    'x'.repeat(201),
    7,
    null,
  ])('%s is not', name => {
    expect(isSafeBranch(name)).toBe(false);
  });

  it('the client refuses an unsafe branch before any request', async () => {
    const { client, fetchImpl } = clientWith(async () => jsonResponse({}));
    await expect(client.getBranchHead('t', 77n, '../x')).rejects.toMatchObject({
      kind: 'not-allowed',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reads the repository: name, visibility, default branch', async () => {
    const { client } = clientWith(async () =>
      jsonResponse({
        full_name: 'o/r',
        private: false,
        default_branch: 'trunk',
        owner: { login: 'o' },
      })
    );
    await expect(client.getRepository('t', 77n)).resolves.toEqual({
      fullName: 'o/r',
      private: false,
      defaultBranch: 'trunk',
    });
  });

  it('reads the installation state and the root tree and a blob as raw bytes', async () => {
    const { client, fetchImpl } = clientWith(async url =>
      url.pathname.includes('/blobs/')
        ? new Response('lock text')
        : jsonResponse({
            id: 4,
            suspended_at: '2026-01-01T00:00:00Z',
            account: { id: 9 },
          })
    );
    await expect(client.getInstallation('jwt', 4n)).resolves.toEqual({
      suspended: true,
    });
    await expect(client.getBlob('t', 77n, SHA)).resolves.toEqual(
      Buffer.from('lock text')
    );
    expect((fetchImpl as any).mock.calls[1][1].headers.accept).toBe(
      'application/vnd.github.raw+json'
    );
  });
});

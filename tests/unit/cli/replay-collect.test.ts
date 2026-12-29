// @vitest-environment node
// `ceviora-replay collect` with an injected fetch: nothing here touches the network.
import { describe, expect, it, vi } from 'vitest';
import {
  ALLOWED_PATHS,
  collect,
  createReplayClient,
  isAllowedPath,
} from '../../../cli/lib/replay-collect.mjs';
import { PAT, SHA, fakeGithub, ghRun, json } from './replay-fixtures';

const ENV = {};
const DAY = 86_400_000;
const WINDOW = { start: '2025-03-14T00:00:00Z', end: '2025-03-14T23:59:59Z' };

const run = (fetchImpl: unknown, over: Record<string, unknown> = {}) =>
  collect({
    env: ENV,
    repo: 'o/r',
    token: PAT,
    period: WINDOW,
    incidentId: 'x',
    fetchImpl: fetchImpl as typeof fetch,
    sleep: async () => {},
    nowMs: () => 1_800_000_000_000,
    ...over,
  });

describe('the endpoint allowlist', () => {
  it('is fixed: six shapes, relative to the repository', () => {
    const tails = ALLOWED_PATHS.map(re => re.source.slice(-40));
    expect(ALLOWED_PATHS).toHaveLength(6);
    expect(tails[0]).toBe('^$');
    expect(tails[1]).toBe('^\\/actions\\/runs$');
    expect(tails[2]).toBe('^\\/actions\\/runs\\/\\d+\\/jobs$');
    expect(ALLOWED_PATHS[3].source).toMatch(/workflows.*ya\?ml\$$/);
    expect(ALLOWED_PATHS[4].source).toMatch(
      /package-lock.*pnpm-lock.*yarn.*\$$/
    );
    expect(ALLOWED_PATHS[5].source).toMatch(/action\\\.ya\?ml\$$/);
  });

  it.each([
    '',
    '/actions/runs',
    '/actions/runs/123/jobs',
    '/contents/.github/workflows/ci.yml',
    '/contents/.github/workflows/release.yaml',
    '/contents/package-lock.json',
    '/contents/pnpm-lock.yaml',
    '/contents/yarn.lock',
  ])('allows %s', path => expect(isAllowedPath(path)).toBe(true));

  it.each([
    '/actions/jobs/123/logs',
    '/actions/runs/123/logs',
    '/actions/runs/123/jobs/logs',
    '/actions/runs/123/attempts/1/logs',
    '/actions/runs/123',
    '/actions/runs/123/artifacts',
    '/actions/secrets',
    '/actions/organization-secrets',
    '/environments/prod/secrets',
    '/contents/.env',
    '/contents/.github/workflows/../../.env',
    '/contents/.github/workflows/sub/ci.yml',
    '/contents/src/index.ts',
    '/issues',
    '/commits',
    '/user',
  ])('refuses %s', path => expect(isAllowedPath(path)).toBe(false));

  it('the client throws before sending a request outside the list', async () => {
    const { fetchImpl } = fakeGithub({});
    const client = createReplayClient({
      env: ENV,
      repo: 'o/r',
      token: PAT,
      fetchImpl: fetchImpl as typeof fetch,
    });
    await expect(client.request('/actions/jobs/1/logs')).rejects.toThrow(
      /not an allowed endpoint/
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('a real collection only ever calls allowed paths, on GITHUB_API_URL, with GET and no redirect following', async () => {
    const { calls, fetchImpl } = fakeGithub({
      runs: [ghRun(1), ghRun(2, { head_sha: 'b'.repeat(40) })],
      files: {
        '.github/workflows/ci.yml':
          'on: push\njobs:\n  call:\n    uses: ./.github/workflows/r.yml\n',
        '.github/workflows/r.yml': 'on: workflow_call\njobs: {}\n',
      },
    });
    const result = await run(fetchImpl);
    expect(result.complete).toBe(true);
    expect(calls.length).toBeGreaterThan(5);
    for (const { url, init } of calls) {
      expect(url.origin).toBe('https://api.github.com');
      expect(url.pathname.startsWith('/repos/o/r')).toBe(true);
      expect(isAllowedPath(url.pathname.replace('/repos/o/r', ''))).toBe(true);
      expect(url.pathname).not.toMatch(/logs/);
      expect(init.method).toBe('GET');
      expect(init.redirect).toBe('manual');
    }
    // the local reusable workflow was found by the collector
    expect(Object.keys(result.files)).toContain(
      `${SHA}:.github/workflows/r.yml`
    );
  });

  it('sends the token only in the authorization header', async () => {
    const { calls, fetchImpl } = fakeGithub({ runs: [ghRun(1)] });
    await run(fetchImpl);
    for (const { url, init } of calls) {
      expect(url.href).not.toContain(PAT);
      expect(JSON.stringify(init.headers)).toContain(`Bearer ${PAT}`);
    }
  });
});

describe('where the token may go', () => {
  it('refuses a GITHUB_API_URL that is not api.github.com or the GITHUB_SERVER_URL host', async () => {
    const { fetchImpl } = fakeGithub({});
    const result = await run(fetchImpl, {
      env: { GITHUB_API_URL: 'https://evil.example/api' },
    });
    expect(result.complete).toBe(false);
    expect(result.errors[0]).toMatch(/GITHUB_API_URL/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['http://api.github.com', 'https://user:pw@api.github.com'])(
    'refuses %s',
    async url => {
      const { fetchImpl } = fakeGithub({});
      const result = await run(fetchImpl, { env: { GITHUB_API_URL: url } });
      expect(result.complete).toBe(false);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it('accepts the host of GITHUB_SERVER_URL (GitHub Enterprise Server)', async () => {
    const { calls, fetchImpl } = fakeGithub({});
    const result = await run(fetchImpl, {
      env: {
        GITHUB_API_URL: 'https://ghe.example/api/v3',
        GITHUB_SERVER_URL: 'https://ghe.example',
      },
    });
    expect(result.complete).toBe(true);
    expect(calls[0].url.origin).toBe('https://ghe.example');
    expect(calls[0].url.pathname).toBe('/api/v3/repos/o/r');
  });

  it('does not follow a redirect and stops with an incomplete collection', async () => {
    const { calls, fetchImpl } = fakeGithub({
      on: (_url, n) =>
        n === 2
          ? new Response(null, {
              status: 302,
              headers: { location: 'https://evil.example/steal' },
            })
          : undefined,
    });
    const result = await run(fetchImpl);
    expect(result.complete).toBe(false);
    expect(result.errors[0]).toMatch(/redirect/);
    expect(calls.every(c => c.url.hostname === 'api.github.com')).toBe(true);
    expect(JSON.stringify(result)).not.toContain(PAT);
  });

  it('needs a token and a well-formed repository', async () => {
    const { fetchImpl } = fakeGithub({});
    expect((await run(fetchImpl, { token: '' })).errors[0]).toMatch(
      /GITHUB_TOKEN/
    );
    expect((await run(fetchImpl, { repo: 'not a repo' })).errors[0]).toMatch(
      /owner\/name/
    );
    expect((await run(fetchImpl, { repo: '../x' })).complete).toBe(false);
  });
});

describe('what is kept', () => {
  it('keeps no actor login, no log, no step data; dependabot and fork are booleans', async () => {
    const { fetchImpl, calls } = fakeGithub({
      runs: [
        ghRun(1),
        ghRun(2, { actor: { login: 'dependabot[bot]' } }),
        ghRun(3, {
          event: 'pull_request',
          head_repository: { full_name: 'someone/r' },
        }),
      ],
    });
    const result = await run(fetchImpl);
    const text = JSON.stringify(result);
    expect(text).not.toContain('octocat-the-actor');
    expect(text).not.toContain('runner_name');
    expect(
      result.runs.map(
        (r: { id: number; dependabot: boolean; fork: boolean }) => [
          r.id,
          r.dependabot,
          r.fork,
        ]
      )
    ).toEqual([
      [1, false, false],
      [2, true, false],
      [3, false, true],
    ]);
    // Dependabot's and a private repository's fork runs are read like the others
    const jobCalls = calls
      .filter(c => /\/jobs$/.test(c.url.pathname))
      .map(c => c.url.pathname);
    expect(jobCalls).toEqual(
      [1, 2, 3].map(i => `/repos/o/r/actions/runs/${i}/jobs`)
    );
    expect(
      calls
        .filter(c => /\/jobs$/.test(c.url.pathname))
        .every(c => c.url.searchParams.get('filter') === 'all')
    ).toBe(true);
  });

  it('reads a run created before the period but re-run inside it, and not one that ran only before', async () => {
    const { calls, fetchImpl } = fakeGithub({
      runs: [
        ghRun(1, {
          created_at: '2025-03-09T10:00:00Z',
          run_started_at: '2025-03-14T10:00:00Z',
          updated_at: '2025-03-14T10:30:00Z',
        }),
        ghRun(2, {
          created_at: '2025-03-09T10:00:00Z',
          run_started_at: '2025-03-09T10:00:00Z',
          updated_at: '2025-03-09T10:30:00Z',
        }),
      ],
    });
    const result = await run(fetchImpl);
    expect(result.runs.find(r => r.id === 1)).toMatchObject({
      startedAt: '2025-03-14T10:00:00.000Z',
      updatedAt: '2025-03-14T10:30:00.000Z',
    });
    expect(
      calls.filter(c => /\/jobs$/.test(c.url.pathname)).map(c => c.url.pathname)
    ).toEqual(['/repos/o/r/actions/runs/1/jobs']);
  });

  it('reads nothing more for a pull_request run of a fork in a public repository (it gets no secrets)', async () => {
    const { calls, fetchImpl } = fakeGithub({
      visibility: 'public',
      runs: [
        ghRun(1),
        ghRun(3, {
          event: 'pull_request',
          head_repository: { full_name: 'someone/r' },
        }),
      ],
    });
    await run(fetchImpl);
    expect(
      calls.filter(c => /\/jobs$/.test(c.url.pathname)).map(c => c.url.pathname)
    ).toEqual(['/repos/o/r/actions/runs/1/jobs']);
  });

  it("keeps each file once, however many commits have it, and reads a pull request's base lockfiles", async () => {
    const BASE = 'd'.repeat(40);
    const { calls, fetchImpl } = fakeGithub({
      runs: [
        ghRun(1, {
          event: 'pull_request',
          pull_requests: [{ base: { sha: BASE } }],
        }),
        ghRun(2, { head_sha: 'c'.repeat(40) }),
      ],
      files: { 'package-lock.json': '{"same":1}' },
    });
    const result = await run(fetchImpl);
    const refs = calls
      .filter(c => c.url.pathname.endsWith('/contents/package-lock.json'))
      .map(c => c.url.searchParams.get('ref'));
    expect(refs).toContain(BASE);
    expect(result.runs[0].baseSha).toBe(BASE);
    expect(Object.keys(result.contents)).toEqual(['c1']);
    expect(result.contents.c1).toBe('{"same":1}');
    expect(result.files[`${SHA}:package-lock.json`]).toBe('c1');
    expect(result.files[`${BASE}:package-lock.json`]).toBe('c1');
    expect(result.files[`${BASE}:pnpm-lock.yaml`]).toBeNull();
  });

  it('fetches each (commit, path) once', async () => {
    const { calls, fetchImpl } = fakeGithub({
      runs: [ghRun(1), ghRun(2), ghRun(3)],
    });
    await run(fetchImpl);
    const contents = calls
      .filter(c => c.url.pathname.includes('/contents/'))
      .map(c => `${c.url.searchParams.get('ref')}${c.url.pathname}`);
    expect(new Set(contents).size).toBe(contents.length);
    expect(contents).toHaveLength(4); // the workflow and three lockfiles, for one commit
    expect(
      Object.values((await run(fetchImpl)).files).every(v => v === null)
    ).toBe(true); // 404 is a recorded absence
  });

  it('refuses a workflow path that is not .github/workflows/<name>.yml', async () => {
    const { calls, fetchImpl } = fakeGithub({
      runs: [ghRun(1, { path: '../../etc/passwd' })],
    });
    const result = await run(fetchImpl);
    expect(calls.some(c => c.url.pathname.includes('passwd'))).toBe(false);
    expect(Object.keys(result.files).some(k => k.includes('passwd'))).toBe(
      false
    );
  });

  it('strips an @ref suffix of a workflow path', async () => {
    const { fetchImpl } = fakeGithub({
      runs: [ghRun(1, { path: '.github/workflows/ci.yml@refs/heads/main' })],
    });
    expect((await run(fetchImpl)).runs[0].workflowPath).toBe(
      '.github/workflows/ci.yml'
    );
  });
});

describe('listing runs', () => {
  it('splits the window by day', async () => {
    const { calls, fetchImpl } = fakeGithub({});
    await run(fetchImpl, {
      period: { start: '2025-03-14T00:00:00Z', end: '2025-03-16T12:00:00Z' },
    });
    const created = calls
      .filter(
        c =>
          c.url.pathname.endsWith('/actions/runs') &&
          c.url.searchParams.get('per_page') === '100'
      )
      .map(c => c.url.searchParams.get('created'));
    // listed from 30 days before the incident starts, one request per day
    expect(created).toHaveLength(33);
    expect(created[0]).toBe('2025-02-12T00:00:00Z..2025-02-12T23:59:59Z');
    expect(created[29]).toBe('2025-03-13T00:00:00Z..2025-03-13T23:59:59Z');
    expect(created.slice(30)).toEqual([
      '2025-03-14T00:00:00Z..2025-03-14T23:59:59Z',
      '2025-03-15T00:00:00Z..2025-03-15T23:59:59Z',
      '2025-03-16T00:00:00Z..2025-03-16T12:00:00Z',
    ]);
  });

  it('first asks whether any run older than the incident exists (the history may not reach back)', async () => {
    const { calls, fetchImpl } = fakeGithub({
      on: url =>
        url.pathname.endsWith('/actions/runs') &&
        url.searchParams.get('per_page') === '1'
          ? json({ total_count: 0, workflow_runs: [] })
          : undefined,
    });
    const result = await run(fetchImpl);
    const probe = calls.find(c => c.url.searchParams.get('per_page') === '1')!;
    expect(probe.url.searchParams.get('created')).toBe('<2025-03-14T00:00:00Z');
    expect(result.retention).toEqual({ olderRunFound: false });
    expect(result.complete).toBe(true); // the card decides what that means
  });

  it('collects until --until, not only to the end of the period', async () => {
    const { calls, fetchImpl } = fakeGithub({});
    await run(fetchImpl, { until: '2025-03-18T00:00:00Z' });
    const last = calls
      .filter(c => c.url.pathname.endsWith('/actions/runs'))
      .at(-1)!;
    expect(last.url.searchParams.get('created')).toBe(
      '2025-03-18T00:00:00Z..2025-03-18T00:00:00Z'
    );
    expect(
      (await run(fetchImpl, { until: '2025-03-13T00:00:00Z' })).errors[0]
    ).toMatch(/--until/);
  });

  it('refuses a period longer than 400 days', async () => {
    const { fetchImpl } = fakeGithub({});
    const result = await run(fetchImpl, {
      period: { start: '2024-01-01T00:00:00Z', end: '2025-06-01T00:00:00Z' },
    });
    expect(result.complete).toBe(false);
    expect(result.errors[0]).toMatch(/400 days/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('halves an interval whose total is above the 1,000 result cap, so no run is silently dropped', async () => {
    const seen: string[] = [];
    const day = Date.parse('2025-03-14T10:00:00Z');
    const { fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      total: q => {
        const [from, to] = q.get('created')!.split('..');
        if (!to) return 0;
        const inside = Date.parse(from) <= day && day <= Date.parse(to);
        if (from.startsWith('2025-03-14')) seen.push(`${from}..${to}`);
        return inside && Date.parse(to) - Date.parse(from) > DAY / 2 ? 1500 : 1;
      },
    });
    const result = await run(fetchImpl);
    expect(seen[0]).toBe('2025-03-14T00:00:00Z..2025-03-14T23:59:59Z');
    expect(seen[1]).toBe('2025-03-14T00:00:00Z..2025-03-14T11:59:59Z');
    expect(seen).toContain('2025-03-14T12:00:00Z..2025-03-14T23:59:59Z');
    expect(result.complete).toBe(true);
    expect(result.runs.map((r: { id: number }) => r.id)).toEqual([1]); // the same run seen twice is kept once
  });

  it('is incomplete when the list ends before the count the API reported', async () => {
    const { fetchImpl } = fakeGithub({ runs: [ghRun(1)], total: () => 3 });
    const result = await run(fetchImpl);
    expect(result.complete).toBe(false);
    expect(result.errors[0]).toMatch(/ended before/);
  });

  it('is incomplete when even one second holds more than 1,000 runs', async () => {
    const { fetchImpl } = fakeGithub({ runs: [], total: () => 5000 });
    const result = await run(fetchImpl, {
      period: { start: '2025-03-14T00:00:00Z', end: '2025-03-14T00:00:05Z' },
    });
    expect(result.complete).toBe(false);
    expect(result.errors[0]).toMatch(/1000 runs/);
  });

  it('pages through a list of more than 100 runs', async () => {
    const all = Array.from({ length: 150 }, (_, i) =>
      ghRun(i + 1, { dependabot: false })
    );
    const { fetchImpl } = fakeGithub({
      total: () => 150,
      on: (url, _n) => {
        if (url.pathname.endsWith('/actions/runs')) {
          const page = Number(url.searchParams.get('page'));
          return json({
            total_count: 150,
            workflow_runs: all.slice((page - 1) * 100, page * 100),
          });
        }
      },
    });
    const result = await run(fetchImpl);
    expect(result.runs).toHaveLength(150);
  });
});

describe('answers that are not what GitHub documents', () => {
  it.each([
    ['a run without a head sha', [{ ...ghRun(1), head_sha: 'short' }]],
    ['a run that is not an object', [null]],
    ['a run without a created_at', [{ ...ghRun(1), created_at: 'never' }]],
  ])('%s: incomplete', async (_n, runs) => {
    const result = await run(fakeGithub({ runs }).fetchImpl);
    expect(result.complete).toBe(false);
    expect(result.errors[0]).toMatch(/expected shape/);
  });

  it('a second page that is not a list, and a job list that is not a list: incomplete', async () => {
    const page2 = fakeGithub({
      total: () => 150,
      on: url =>
        url.pathname.endsWith('/actions/runs') &&
        url.searchParams.get('page') === '2'
          ? json({ total_count: 150 })
          : url.pathname.endsWith('/actions/runs') &&
              url.searchParams.get('per_page') === '100'
            ? json({
                total_count: 150,
                workflow_runs: Array.from({ length: 100 }, (_, i) =>
                  ghRun(i + 1)
                ),
              })
            : undefined,
    });
    expect((await run(page2.fetchImpl)).errors[0]).toMatch(/expected shape/);
    const jobs = fakeGithub({
      runs: [ghRun(1)],
      on: url =>
        url.pathname.endsWith('/jobs') ? json({ jobs: 'x' }) : undefined,
    });
    expect((await run(jobs.fetchImpl)).errors[0]).toMatch(/job list/);
  });

  it('pages through more than 100 jobs of a run, and records the attempt of each', async () => {
    const jobs = Array.from({ length: 130 }, (_, i) => ({
      id: i,
      name: `j${i}`,
      conclusion: 'success',
      run_attempt: 2,
      started_at: '2025-03-14T10:00:00Z',
    }));
    const { fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      on: url =>
        url.pathname.endsWith('/jobs')
          ? json({
              total_count: 130,
              jobs: jobs.slice(
                (Number(url.searchParams.get('page')) - 1) * 100,
                Number(url.searchParams.get('page')) * 100
              ),
            })
          : undefined,
    });
    const result = await run(fetchImpl);
    expect(result.jobs['1']).toHaveLength(130);
    expect(result.jobs['1'][0]).toMatchObject({
      attempt: 2,
      startedAt: '2025-03-14T10:00:00Z',
    });
  });
});

describe('rate limits and failures', () => {
  it('waits for retry-after and goes on', async () => {
    const sleep = vi.fn(async () => {});
    let limited = false;
    const { fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      on: url => {
        if (url.pathname.endsWith('/actions/runs') && !limited) {
          limited = true;
          return new Response('{}', {
            status: 403,
            headers: { 'retry-after': '7' },
          });
        }
      },
    });
    const result = await run(fetchImpl, { sleep });
    expect(result.complete).toBe(true);
    expect(sleep).toHaveBeenCalledWith(7000);
  });

  it('waits until x-ratelimit-reset when the quota is used up', async () => {
    const sleep = vi.fn(async () => {});
    const now = 1_800_000_000_000;
    let limited = false;
    const { fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      on: url => {
        if (url.pathname.endsWith('/actions/runs') && !limited) {
          limited = true;
          return new Response('{}', {
            status: 403,
            headers: {
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(now / 1000 + 30),
            },
          });
        }
      },
    });
    const result = await run(fetchImpl, { sleep, nowMs: () => now });
    expect(result.complete).toBe(true);
    expect(sleep).toHaveBeenCalledWith(31_000);
  });

  it('stops instead of waiting for more than ten minutes', async () => {
    const sleep = vi.fn(async () => {});
    const { fetchImpl } = fakeGithub({
      on: () =>
        new Response('{}', { status: 429, headers: { 'retry-after': '3600' } }),
    });
    const result = await run(fetchImpl, { sleep });
    expect(result.complete).toBe(false);
    expect(result.errors[0]).toMatch(/rate limited/);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('a plain 403 (no rate limit) is an error, not a retry', async () => {
    const { fetchImpl, calls } = fakeGithub({
      on: () => new Response('{}', { status: 403 }),
    });
    const result = await run(fetchImpl);
    expect(result.complete).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('a failure half-way gives an incomplete collection that keeps what it read', async () => {
    const { fetchImpl } = fakeGithub({
      runs: [ghRun(1), ghRun(2, { head_sha: 'c'.repeat(40) })],
      on: url =>
        url.pathname.endsWith('/runs/2/jobs')
          ? new Response('{}', { status: 500 })
          : undefined,
    });
    const result = await run(fetchImpl);
    expect(result.complete).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/answered 500/);
    expect(result.runs).toHaveLength(2);
    expect(result.jobs['1']).toHaveLength(1);
  });

  it('a network error and a malformed answer are incomplete, not thrown', async () => {
    const down = await run(
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      })
    );
    expect(down.complete).toBe(false);
    const bad = await run(
      fakeGithub({
        on: url =>
          url.pathname.endsWith('/actions/runs')
            ? json({ nope: 1 })
            : undefined,
      }).fetchImpl
    );
    expect(bad.complete).toBe(false);
  });

  it('records timing and the number of calls, with the clock injected', async () => {
    const ticks = [1_800_000_000_000, 1_800_000_005_000];
    let i = 0;
    const { fetchImpl, calls } = fakeGithub({});
    const result = await run(fetchImpl, {
      nowMs: () => ticks[Math.min(i++, ticks.length - 1)],
    });
    expect(result.apiCalls).toBe(calls.length);
    expect(result.durationMs).toBe(5000);
  });
});

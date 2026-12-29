// @vitest-environment node
// The collector's rules from the audit: the start of a run, limits on directories and other repositories' actions, what
// a refused or oversized file of another repository means, who may be read, and the file discovery loop. fetch is a fake.
import { describe, expect, it, vi } from 'vitest';
import {
  ACTION_FILE,
  ALLOWED_PATHS,
  collect,
  createFileStore,
  MAX_DIR_LOCKFILE_FETCHES,
  MAX_ROUNDS,
  resolveRunFiles,
} from '../../../cli/lib/replay-collect.mjs';
import { buildCard } from '../../../cli/lib/replay-card.mjs';
import { MAX_EXTERNAL_ACTIONS } from '../../../cli/lib/replay-paths.mjs';
import {
  PAT,
  SHA,
  contentCalls,
  fakeGithub,
  ghRun,
  incident,
  json,
} from './replay-fixtures';

const NOW = 1_800_000_000_000;
const PERIOD = { start: '2025-03-14T00:00:00Z', end: '2025-03-15T00:00:00Z' };
const run = (fetchImpl: unknown, over: Record<string, unknown> = {}) =>
  collect({
    env: {},
    repo: 'o/r',
    token: PAT,
    period: PERIOD,
    incidentId: 'test-incident',
    fetchImpl: fetchImpl as typeof fetch,
    sleep: async () => {},
    nowMs: () => NOW,
    ...over,
  });
const wf = (steps: string) =>
  `on: push\njobs:\n  b:\n    runs-on: x\n    steps:\n${steps}`;
const node20 = 'runs:\n  using: node20\n  main: x.js\n';
const WF = 'o/r:.github/workflows/ci.yml';

describe('the start of a run is its creation (a re-run changes run_started_at)', () => {
  // created in the period, re-run after it: run_started_at is the later attempt's start, attempt 1 ran in the period
  const reRun = ghRun(1, {
    created_at: '2025-03-14T10:00:00Z',
    run_started_at: '2025-03-20T10:00:00Z',
    updated_at: '2025-03-20T10:30:00Z',
    run_attempt: 2,
  });
  const jobs = {
    '1': [
      {
        id: 1,
        name: 'build',
        conclusion: 'success',
        run_attempt: 1,
        started_at: '2025-03-14T10:00:00Z',
        completed_at: '2025-03-14T10:05:00Z',
      },
      {
        id: 2,
        name: 'build',
        conclusion: 'success',
        run_attempt: 2,
        started_at: '2025-03-20T10:00:00Z',
        completed_at: '2025-03-20T10:05:00Z',
      },
    ],
  };
  const files = {
    [WF]: wf('      - uses: tj-actions/changed-files@v45\n'),
    'tj-actions/changed-files:action.yml': node20,
  };

  it('collect reads the jobs of such a run (the gate starts at created_at)', async () => {
    const { calls, fetchImpl } = fakeGithub({ runs: [reRun], files, jobs });
    const result = await run(fetchImpl);
    expect(
      calls.some(c => c.url.pathname === '/repos/o/r/actions/runs/1/jobs')
    ).toBe(true);
    expect(result.jobs['1']).toHaveLength(2);
  });

  it('collect -> card: the run is affected (attempt 1 ran in the period)', async () => {
    const { fetchImpl } = fakeGithub({ runs: [reRun], files, jobs });
    const collection = await run(fetchImpl);
    const card = buildCard({ collection, incident: incident(), now: NOW });
    expect(
      card.runs.map((r: { id: number; status: string }) => [r.id, r.status])
    ).toEqual([[1, 'affected']]);
    expect(card.status).not.toBe('incomplete');
  });

  it('a run created before the period and re-run inside it is read, too (it overlaps through its last update)', async () => {
    const early = ghRun(2, {
      created_at: '2025-03-10T10:00:00Z',
      updated_at: '2025-03-14T12:00:00Z',
      run_started_at: '2025-03-14T11:00:00Z',
    });
    const { calls, fetchImpl } = fakeGithub({ runs: [early], files });
    await run(fetchImpl);
    expect(
      calls.some(c => c.url.pathname === '/repos/o/r/actions/runs/2/jobs')
    ).toBe(true);
  });

  it('a run that ended before the period is not read', async () => {
    const old = ghRun(3, {
      created_at: '2025-03-10T10:00:00Z',
      updated_at: '2025-03-10T10:30:00Z',
    });
    const { calls, fetchImpl } = fakeGithub({ runs: [old], files });
    await run(fetchImpl);
    expect(calls.some(c => /\/runs\/3\/jobs$/.test(c.url.pathname))).toBe(
      false
    );
  });
});

describe('directories', () => {
  const steps = (n: number) =>
    Array.from(
      { length: n },
      (_, i) => `      - run: cd d${i} && npm ci\n`
    ).join('');

  it('1,000 `cd dN && npm ci` steps ask for at most 20 directories (60 lockfiles), not 1,000', async () => {
    const { calls, fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      files: { [WF]: wf(steps(1000)) },
    });
    const result = await run(fetchImpl);
    const dirLocks = contentCalls(calls).filter(c => /\/d\d+\//.test(c));
    expect(dirLocks).toHaveLength(60);
    expect(result.coverage.lockfileDirs).toBe(true);
  });

  it('past MAX_DIR_LOCKFILE_FETCHES across runs the directories are not read: coverage.lockfileDirs is false', async () => {
    const runs = Array.from({ length: 12 }, (_, i) =>
      ghRun(i + 1, { head_sha: String(i + 1).padStart(40, 'a') })
    );
    const { calls, fetchImpl } = fakeGithub({
      runs,
      files: { [WF]: wf(steps(20)) },
    });
    const result = await run(fetchImpl);
    const dirLocks = contentCalls(calls).filter(c => /\/d\d+\//.test(c));
    expect(dirLocks.length).toBeLessThanOrEqual(MAX_DIR_LOCKFILE_FETCHES);
    expect(dirLocks.length).toBeGreaterThan(MAX_DIR_LOCKFILE_FETCHES - 60);
    expect(result.coverage.lockfileDirs).toBe(false);
    expect(result.complete).toBe(true);
  });
});

describe("another repository's action file", () => {
  const uses = (u: string) => ({ [WF]: wf(`      - uses: ${u}\n`) });
  const fileKey = 'ext:other/act@v1:action.yml';

  it.each([403, 451, 401, 400])(
    'a %i is "cannot be read": the file is recorded as null and the collection goes on',
    async status => {
      const { fetchImpl } = fakeGithub({
        runs: [ghRun(1)],
        files: uses('other/act@v1'),
        on: url =>
          url.pathname === '/repos/other/act/contents/action.yml'
            ? new Response('{}', { status })
            : undefined,
      });
      const result = await run(fetchImpl);
      expect(result.complete).toBe(true);
      expect(result.files[fileKey]).toBeNull();
    }
  );

  it('an action file over 1 MB is "cannot be read" (null), and a limit is applied to the request', async () => {
    const big = `runs:\n  using: composite\n  # ${'x'.repeat(1_100_000)}\n`;
    const { fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      files: { ...uses('other/act@v1'), 'other/act:action.yml': big },
    });
    const result = await run(fetchImpl);
    expect(result.complete).toBe(true);
    expect(result.files[fileKey]).toBeNull();
  });

  it.each([
    ['a rate limit (429)', 429],
    ['a server error (503)', 503],
  ])('%s stops the collection, as before', async (_n, status) => {
    const { fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      files: uses('other/act@v1'),
      on: url =>
        url.pathname === '/repos/other/act/contents/action.yml'
          ? new Response('{}', { status })
          : undefined,
    });
    const result = await run(fetchImpl);
    expect(result.complete).toBe(false);
  });

  it('a 403 that says rate limit is not "cannot be read": it is waited out, then stops', async () => {
    const sleep = vi.fn(async () => {});
    const { fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      files: uses('other/act@v1'),
      on: url =>
        url.pathname === '/repos/other/act/contents/action.yml'
          ? new Response('{}', {
              status: 403,
              headers: { 'x-ratelimit-remaining': '0', 'retry-after': '2' },
            })
          : undefined,
    });
    const result = await run(fetchImpl, { sleep });
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(result.complete).toBe(false);
  });

  it('the same refusals in our own repository still stop the collection', async () => {
    for (const status of [403, 451]) {
      const { fetchImpl } = fakeGithub({
        runs: [ghRun(1)],
        files: { [WF]: wf('      - uses: ./.github/actions/x\n') },
        on: url =>
          url.pathname.endsWith('/.github/actions/x/action.yml')
            ? new Response('{}', { status })
            : undefined,
      });
      expect((await run(fetchImpl)).complete, String(status)).toBe(false);
    }
  });

  it('our own action file over 1 MB stops the collection (the limit is 1 MB for every action file)', async () => {
    const big = `runs:\n  using: composite\n  # ${'x'.repeat(1_100_000)}\n`;
    const { fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      files: { [WF]: wf('      - uses: ./x\n'), 'o/r:x/action.yml': big },
    });
    const result = await run(fetchImpl);
    expect(result.complete).toBe(false);
    expect(result.errors[0]).toMatch(/larger than the limit/);
  });
});

describe('who may be read: the same owner, or a public repository', () => {
  const uses = (u: string) => ({ [WF]: wf(`      - uses: ${u}\n`) });
  const repoCalls = (calls: { url: URL }[]) =>
    calls
      .filter(c => /^\/repos\/[^/]+\/[^/]+$/.test(c.url.pathname))
      .map(c => c.url.pathname);

  it('a private repository of another owner is not read: no contents request, null', async () => {
    const { calls, fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      files: { ...uses('other/act@v1'), 'other/act:action.yml': node20 },
      repos: { 'other/act': { visibility: 'private', private: true } },
    });
    const result = await run(fetchImpl);
    expect(contentCalls(calls).some(c => c.startsWith('other/act/'))).toBe(
      false
    );
    expect(result.files['ext:other/act@v1:action.yml']).toBeNull();
    expect(result.complete).toBe(true);
  });

  it('a public repository of another owner is read', async () => {
    const { calls, fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      files: { ...uses('other/act@v1'), 'other/act:action.yml': node20 },
      repos: { 'other/act': { visibility: 'public' } },
    });
    const result = await run(fetchImpl);
    expect(contentCalls(calls)).toContain('other/act/action.yml@v1');
    expect(result.files['ext:other/act@v1:action.yml']).toBeTypeOf('string');
  });

  it('a private repository of the same owner (any case) is read, and its metadata is not even asked for', async () => {
    const { calls, fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      files: {
        ...uses('O/internal-action@v1'),
        'o/internal-action:action.yml': node20,
      },
      repos: { 'o/internal-action': { visibility: 'private' } },
    });
    const result = await run(fetchImpl);
    expect(contentCalls(calls)).toContain('o/internal-action/action.yml@v1');
    expect(repoCalls(calls)).not.toContain('/repos/o/internal-action');
    expect(result.files['ext:o/internal-action@v1:action.yml']).toBeTypeOf(
      'string'
    );
  });

  it("asks a repository's metadata once, however many files and refs", async () => {
    const steps =
      '      - uses: other/act@v1\n      - uses: other/act/sub@v2\n      - uses: other/act@v3\n';
    const { calls, fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      files: { [WF]: wf(steps) },
    });
    await run(fetchImpl);
    expect(repoCalls(calls).filter(p => p === '/repos/other/act')).toHaveLength(
      1
    );
  });

  it('a repository whose metadata is refused (404, 403) is not read; a server error stops', async () => {
    for (const status of [404, 403]) {
      const { calls, fetchImpl } = fakeGithub({
        runs: [ghRun(1)],
        files: uses('other/act@v1'),
        on: url =>
          url.pathname === '/repos/other/act'
            ? new Response('{}', { status })
            : undefined,
      });
      const result = await run(fetchImpl);
      expect(result.complete, String(status)).toBe(true);
      expect(contentCalls(calls).some(c => c.startsWith('other/act/'))).toBe(
        false
      );
      expect(result.files['ext:other/act@v1:action.yml']).toBeNull();
    }
    const { fetchImpl } = fakeGithub({
      runs: [ghRun(1)],
      files: uses('other/act@v1'),
      on: url =>
        url.pathname === '/repos/other/act'
          ? new Response('{}', { status: 500 })
          : undefined,
    });
    expect((await run(fetchImpl)).complete).toBe(false);
  });
});

describe('MAX_EXTERNAL_ACTIONS', () => {
  it("stops asking for other repositories' action files past 300 in one collection", async () => {
    const files: Record<string, string> = {};
    const runs = [];
    for (let r = 0; r < 12; r++) {
      const steps = Array.from(
        { length: 30 },
        (_, i) => `      - uses: org${r}x${i}/act@v1\n`
      ).join('');
      files[`o/r:.github/workflows/w${r}.yml`] = wf(steps);
      runs.push(ghRun(r + 1, { path: `.github/workflows/w${r}.yml` }));
      for (let i = 0; i < 30; i++)
        files[`org${r}x${i}/act:action.yml`] = node20;
    }
    const { calls, fetchImpl } = fakeGithub({ runs, files });
    const result = await run(fetchImpl);
    const external = contentCalls(calls).filter(c =>
      /^org\d+x\d+\/act\/action\.yml@v1$/.test(c)
    );
    expect(MAX_EXTERNAL_ACTIONS).toBe(300);
    expect(external.length).toBeLessThanOrEqual(MAX_EXTERNAL_ACTIONS);
    expect(external.length).toBeGreaterThan(250);
    expect(
      Object.keys(result.files).filter(k => k.startsWith('ext:'))
    ).toHaveLength(external.length);
    expect(result.complete).toBe(true);
  });
});

describe('the allowlist: shapes and the action file', () => {
  it('has six shapes, and the action file shape is a named constant that is one of them', () => {
    expect(ALLOWED_PATHS).toHaveLength(6);
    expect(ALLOWED_PATHS).toContain(ACTION_FILE);
  });

  it('matches this snapshot of the shapes (a new endpoint is a deliberate change)', () => {
    expect(ALLOWED_PATHS.map(re => re.source)).toMatchInlineSnapshot(`
      [
        "^$",
        "^\\/actions\\/runs$",
        "^\\/actions\\/runs\\/\\d+\\/jobs$",
        "^\\/contents\\/\\.github\\/workflows\\/[A-Za-z0-9_.-]+\\.ya?ml$",
        "^\\/contents\\/(?:(?!\\.{1,2}(?:\\/|$))(?!\\.git(?:\\/|$))[A-Za-z0-9_@+.-]+(?:\\/(?!\\.{1,2}(?:\\/|$))(?!\\.git(?:\\/|$))[A-Za-z0-9_@+.-]+){0,5}\\/)?(?:package-lock\\.json|pnpm-lock\\.yaml|yarn\\.lock)$",
        "^\\/contents\\/(?:(?!\\.{1,2}(?:\\/|$))(?!\\.git(?:\\/|$))[A-Za-z0-9_@+.-]+(?:\\/(?!\\.{1,2}(?:\\/|$))(?!\\.git(?:\\/|$))[A-Za-z0-9_@+.-]+){0,5}\\/)?action\\.ya?ml$",
      ]
    `);
  });
});

describe('file discovery', () => {
  const result = () => ({
    files: {} as Record<string, string | null>,
    contents: {} as Record<string, string>,
    coverage: { lockfileDirs: true },
  });

  it('stops after MAX_ROUNDS when it is still asking for something, and says so (false)', async () => {
    const fetchFile = vi.fn(async () => {});
    const store = {
      getKey: () => undefined,
      fetchFile,
      state: { externalReads: 0, dirFetches: 0 },
    };
    const finished = await resolveRunFiles(
      {
        id: 1,
        event: 'push',
        headSha: SHA,
        baseSha: null,
        workflowPath: '.github/workflows/ci.yml',
      },
      store as never,
      result() as never
    );
    expect(finished).toBe(false);
    expect(fetchFile.mock.calls.length).toBeGreaterThanOrEqual(MAX_ROUNDS); // the workflow was asked for in every round
    expect(MAX_ROUNDS).toBe(4 + 3 + 3);
  });

  it('finishes (true) when a round asks for nothing new, with a real store', async () => {
    const { fetchImpl } = fakeGithub({
      runs: [],
      files: { [WF]: wf('      - run: echo\n') },
    });
    const res = { ...result(), files: {}, contents: {} } as never;
    const store = createFileStore({
      client: {
        request: async (p: string, o: { repo?: string }) =>
          (
            await fetchImpl(
              `https://api.github.com/repos/${o.repo ?? 'o/r'}${p}`,
              {} as RequestInit
            )
          ).text(),
      } as never,
      result: res,
      repo: 'o/r',
    });
    const finished = await resolveRunFiles(
      {
        id: 1,
        event: 'push',
        headSha: SHA,
        baseSha: null,
        workflowPath: '.github/workflows/ci.yml',
      },
      store,
      res
    );
    expect(finished).toBe(true);
  });

  it('a file store only trusts its own properties: toString, constructor and __proto__ are not files', () => {
    const res = {
      files: { k: 'toString', j: 'c1' },
      contents: { c1: 'text' },
      coverage: { lockfileDirs: true },
    } as never;
    const store = createFileStore({
      client: {} as never,
      result: res,
      repo: 'o/r',
    });
    for (const key of [
      'toString',
      'constructor',
      '__proto__',
      'hasOwnProperty',
    ])
      expect(store.getKey(key), key).toBeUndefined();
    expect(store.getKey('k')).toBeUndefined(); // an id that is not an own content
    expect(store.getKey('j')).toBe('text');
    expect(json({}).status).toBe(200);
  });
});

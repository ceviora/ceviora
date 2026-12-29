// @vitest-environment node
// What `ceviora-replay collect` reads beyond the run list: lockfiles of directories, composite actions (local and from
// other repositories), and how a stopped collection is resumed. fetch is a fake; nothing touches the network.
import { describe, expect, it, vi } from 'vitest';
import {
  checkResume,
  collect,
  createReplayClient,
  isAllowedPath,
} from '../../../cli/lib/replay-collect.mjs';
import {
  PAT,
  SHA,
  contentCalls,
  fakeGithub as fake,
  ghRun,
} from './replay-fixtures';

const NOW = 1_800_000_000_000;
const PERIOD = { start: '2025-03-14T00:00:00Z', end: '2025-03-14T23:59:59Z' };

const run = (fetchImpl: unknown, over: Record<string, unknown> = {}) =>
  collect({
    env: {},
    repo: 'o/r',
    token: PAT,
    period: PERIOD,
    incidentId: 'x',
    fetchImpl: fetchImpl as typeof fetch,
    sleep: async () => {},
    nowMs: () => NOW,
    ...over,
  });

const wf = (steps: string, extra = '') =>
  `on: push\n${extra}jobs:\n  build:\n    runs-on: x\n    steps:\n${steps}`;
const action = (steps: string, using = 'composite') =>
  `name: a\nruns:\n  using: ${using}\n  steps:\n${steps}`;

describe('lockfiles of directories', () => {
  it.each([
    ['cd', '      - run: cd packages/app && npm ci\n', ['packages/app']],
    [
      'working-directory',
      '      - run: npm ci\n        working-directory: ./web/\n',
      ['web'],
    ],
    ['--prefix', '      - run: npm --prefix tools ci\n', ['tools']],
  ])(
    'reads the lockfiles of the directory a step uses (%s)',
    async (_n, steps, dirs) => {
      const { calls, fetchImpl } = fake({
        runs: [ghRun(1)],
        files: { 'o/r:.github/workflows/ci.yml': wf(steps) },
      });
      const result = await run(fetchImpl);
      const read = contentCalls(calls);
      for (const dir of dirs) {
        for (const lock of [
          'package-lock.json',
          'pnpm-lock.yaml',
          'yarn.lock',
        ]) {
          expect(read, `${dir}/${lock}`).toContain(`o/r/${dir}/${lock}@${SHA}`);
        }
      }
      expect(read).toContain(`o/r/package-lock.json@${SHA}`);
      expect(result.coverage).toEqual({ actions: true, lockfileDirs: true });
    }
  );

  it('defaults.run.working-directory counts, and so does a directory in a reusable workflow', async () => {
    const files = {
      'o/r:.github/workflows/ci.yml':
        'on: push\njobs:\n  call:\n    uses: ./.github/workflows/r.yml\n',
      'o/r:.github/workflows/r.yml':
        'on: workflow_call\ndefaults:\n  run:\n    working-directory: apps/web\njobs:\n  b:\n    runs-on: x\n    steps:\n      - run: pnpm install\n',
    };
    const { calls, fetchImpl } = fake({ runs: [ghRun(1)], files });
    await run(fetchImpl);
    expect(contentCalls(calls)).toContain(`o/r/apps/web/pnpm-lock.yaml@${SHA}`);
  });

  it.each([
    [
      'an expression',
      '      - run: npm ci\n        working-directory: ${{ matrix.dir }}\n',
    ],
    ['a parent directory', '      - run: cd ../x && npm ci\n'],
    [
      'an absolute path',
      '      - run: npm ci\n        working-directory: /etc\n',
    ],
    ['a variable', '      - run: cd "$DIR" && npm ci\n'],
    ['.git', '      - run: cd .git && npm ci\n'],
    ['a deep path', '      - run: cd a/b/c/d/e/f/g && npm ci\n'],
  ])('never asks for a directory made of %s', async (_n, steps) => {
    const { calls, fetchImpl } = fake({
      runs: [ghRun(1)],
      files: { 'o/r:.github/workflows/ci.yml': wf(steps) },
    });
    await run(fetchImpl);
    const read = contentCalls(calls).filter(c => /lock/.test(c));
    expect(read).toHaveLength(3); // the root's only
  });

  it("reads the base commit's directory lockfiles for a pull request", async () => {
    const BASE = 'd'.repeat(40);
    const { calls, fetchImpl } = fake({
      runs: [
        ghRun(1, {
          event: 'pull_request',
          pull_requests: [{ base: { sha: BASE } }],
        }),
      ],
      files: {
        'o/r:.github/workflows/ci.yml': wf('      - run: cd app && npm ci\n'),
      },
    });
    await run(fetchImpl);
    expect(contentCalls(calls)).toContain(`o/r/app/yarn.lock@${BASE}`);
  });
});

describe('composite actions', () => {
  it('reads a local action (action.yml, then action.yaml) and what it uses, down to a limit', async () => {
    const files = {
      'o/r:.github/workflows/ci.yml': wf(
        '      - uses: ./.github/actions/setup\n'
      ),
      'o/r:.github/actions/setup/action.yaml': action(
        '    - uses: ./.github/actions/inner\n    - run: npx tool\n'
      ),
      'o/r:.github/actions/inner/action.yml': action(
        '    - uses: reviewdog/action-setup@v1\n'
      ),
      'reviewdog/action-setup:action.yml': action(
        '    - uses: tj-actions/changed-files@v45\n'
      ),
    };
    const { calls, fetchImpl } = fake({ runs: [ghRun(1)], files });
    const result = await run(fetchImpl);
    const read = contentCalls(calls);
    expect(read).toContain(`o/r/.github/actions/setup/action.yml@${SHA}`);
    expect(read).toContain(`o/r/.github/actions/setup/action.yaml@${SHA}`);
    expect(read).toContain(`o/r/.github/actions/inner/action.yml@${SHA}`);
    expect(read).toContain('reviewdog/action-setup/action.yml@v1');
    // the third level is read; the action it uses is seen (it can match an incident) but its own file is past the limit
    expect(read).not.toContain('tj-actions/changed-files/action.yml@v45');
    expect(result.complete).toBe(true);
  });

  it("reads another repository's action at its ref, with the same token and host, and a sub-path", async () => {
    const files = {
      'o/r:.github/workflows/ci.yml': wf(
        '      - uses: Owner/Repo/sub/dir@v1.2\n'
      ),
    };
    const { calls, fetchImpl } = fake({ runs: [ghRun(1)], files });
    await run(fetchImpl);
    const call = calls.find(
      c => c.url.pathname === '/repos/owner/repo/contents/sub/dir/action.yml'
    )!;
    expect(call.url.origin).toBe('https://api.github.com');
    expect(call.url.searchParams.get('ref')).toBe('v1.2');
    expect((call.init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${PAT}`
    );
    expect(call.init.redirect).toBe('manual');
  });

  it('stops at the depth limit (3) and at a cycle', async () => {
    const chain = (n: number) => action(`    - uses: o2/a${n + 1}@v1\n`);
    const files: Record<string, string> = {
      'o/r:.github/workflows/ci.yml': wf('      - uses: o2/a1@v1\n'),
    };
    for (let i = 1; i <= 8; i++) files[`o2/a${i}:action.yml`] = chain(i);
    const { calls, fetchImpl } = fake({ runs: [ghRun(1)], files });
    await run(fetchImpl);
    const ext = contentCalls(calls).filter(
      c => c.startsWith('o2/') && c.includes('action.yml')
    );
    expect(ext).toEqual([
      'o2/a1/action.yml@v1',
      'o2/a2/action.yml@v1',
      'o2/a3/action.yml@v1',
    ]);

    const loop = {
      'o/r:.github/workflows/ci.yml': wf('      - uses: o2/a@v1\n'),
      'o2/a:action.yml': action('    - uses: o2/a@v1\n'),
    };
    const again = fake({ runs: [ghRun(1)], files: loop });
    expect((await run(again.fetchImpl)).complete).toBe(true);
    expect(
      contentCalls(again.calls).filter(c => c.startsWith('o2/a/'))
    ).toHaveLength(1);
  });

  it('reads at most 30 actions for a run', async () => {
    const steps = Array.from(
      { length: 40 },
      (_, i) => `      - uses: org${i}/act@v1\n`
    ).join('');
    const { calls, fetchImpl } = fake({
      runs: [ghRun(1)],
      files: { 'o/r:.github/workflows/ci.yml': wf(steps) },
    });
    await run(fetchImpl);
    const actionFiles = contentCalls(calls).filter(c =>
      /^org\d+\/act\/action\.yml@/.test(c)
    );
    expect(actionFiles).toHaveLength(30);
  });

  it.each([
    ['a ref with ..', 'owner/repo@../evil'],
    ['a ref with a query', 'owner/repo@v1?x=y'],
    ['a ref that starts with -', 'owner/repo@-v1'],
    ['a sub-path with ..', 'owner/repo/../x@v1'],
    ['an owner that is not an owner', '../repo@v1'],
    ['a repository called ..', 'owner/..@v1'],
    ['an expression', '${{ inputs.a }}'],
  ])('never asks for %s', async (_n, uses) => {
    const { calls, fetchImpl } = fake({
      runs: [ghRun(1)],
      files: { 'o/r:.github/workflows/ci.yml': wf(`      - uses: ${uses}\n`) },
    });
    await run(fetchImpl);
    expect(contentCalls(calls).filter(c => /action\.ya?ml/.test(c))).toEqual(
      []
    );
  });

  it('does not read a JavaScript action twice, and reads one action once for many runs', async () => {
    const files = {
      'o/r:.github/workflows/ci.yml': wf('      - uses: actions/checkout@v4\n'),
      'actions/checkout:action.yml': action('', 'node20'),
    };
    const { calls, fetchImpl } = fake({
      runs: [ghRun(1), ghRun(2), ghRun(3)],
      files,
    });
    await run(fetchImpl);
    expect(
      contentCalls(calls).filter(c => c.startsWith('actions/checkout/'))
    ).toEqual(['actions/checkout/action.yml@v4']);
  });

  it('records the jobs of every attempt with their times', async () => {
    const { fetchImpl } = fake({ runs: [ghRun(1)] });
    const result = await run(fetchImpl);
    expect(result.jobs['1']).toEqual([
      {
        id: 9,
        name: 'build',
        conclusion: 'success',
        attempt: 1,
        startedAt: '2025-03-14T10:00:00Z',
        completedAt: '2025-03-14T10:05:00Z',
      },
    ]);
  });
});

describe('the allowlist for another repository', () => {
  const client = () =>
    createReplayClient({
      env: {},
      repo: 'o/r',
      token: PAT,
      fetchImpl: fake({}).fetchImpl as unknown as typeof fetch,
    });

  it.each([
    '/actions/runs',
    '/actions/runs/1/jobs',
    '/contents/package-lock.json',
    '/contents/.github/workflows/ci.yml',
    '/contents/action.yml.bak',
    '/contents/../action.yml',
    '/contents/a/../action.yml',
    '/contents/.git/action.yml',
  ])('refuses %s in another repository', async path => {
    await expect(
      client().request(path, { repo: 'other/repo' })
    ).rejects.toThrow(/not an allowed endpoint/);
  });

  it.each(['other/../repo', 'other', 'a/b/c', '../x', 'other/.'])(
    'refuses the repository %s',
    async target => {
      await expect(
        client().request('/contents/action.yml', { repo: target })
      ).rejects.toThrow(/not an allowed endpoint/);
    }
  );

  it('allows an action file there, and lockfiles and action files in directories of this repository', () => {
    expect(isAllowedPath('/contents/action.yml', { external: true })).toBe(
      true
    );
    expect(isAllowedPath('/contents/a/b/action.yaml', { external: true })).toBe(
      true
    );
    for (const ok of [
      '/contents/packages/app/yarn.lock',
      '/contents/.github/actions/x/action.yml',
      '/contents/a/b/c/d/e/pnpm-lock.yaml',
    ]) {
      expect(isAllowedPath(ok), ok).toBe(true);
    }
    for (const bad of [
      '/contents/a/b/c/d/e/f/g/yarn.lock',
      '/contents//yarn.lock',
      '/contents/a b/yarn.lock',
      '/contents/a%2F..%2Fb/yarn.lock',
      '/contents/a/yarn.lock/x',
      '/contents/.git/yarn.lock',
      '/contents/a/./yarn.lock',
    ]) {
      expect(isAllowedPath(bad), bad).toBe(false);
    }
  });
});

describe('resume', () => {
  const files = {
    'o/r:.github/workflows/ci.yml': wf('      - uses: actions/checkout@v4\n'),
    'actions/checkout:action.yml': action('', 'node20'),
  };

  it('fills a collection that stopped, without fetching what it has', async () => {
    const first = fake({
      runs: [ghRun(1), ghRun(2, { head_sha: 'b'.repeat(40) })],
      files,
      failJobsFor: 2,
    });
    const stopped = await run(first.fetchImpl);
    expect(stopped.complete).toBe(false);
    expect(Object.keys(stopped.jobs)).toEqual(['1']); // a half-read list is never kept
    const before = JSON.stringify(stopped.files);

    const second = fake({
      runs: [ghRun(1), ghRun(2, { head_sha: 'b'.repeat(40) })],
      files,
    });
    const done = await run(second.fetchImpl, {
      resume: JSON.parse(JSON.stringify(stopped)),
    });
    expect(done.complete).toBe(true);
    expect(done.resumed).toEqual({ collectedAt: stopped.collectedAt });
    expect(Object.keys(done.jobs).sort()).toEqual(['1', '2']);
    const jobCalls = second.calls
      .filter(c => /\/jobs$/.test(c.url.pathname))
      .map(c => c.url.pathname);
    expect(jobCalls).toEqual([
      '/repos/o/r/actions/runs/1/jobs',
      '/repos/o/r/actions/runs/2/jobs',
    ]); // the jobs are cheap, and a half-read list is worse than none: only the files are reused
    const read = contentCalls(second.calls);
    expect(read.filter(c => c.endsWith(`@${SHA}`))).toEqual([]); // nothing of the first commit again
    expect(read.some(c => c.endsWith(`@${'b'.repeat(40)}`))).toBe(true);
    expect(read).not.toContain('actions/checkout/action.yml@v4');
    for (const [key, id] of Object.entries(JSON.parse(before)))
      expect(done.files[key]).toBe(id);
  });

  it('keeps the content ids, and gives a new text a new id', async () => {
    const first = await run(fake({ runs: [ghRun(1)], files }).fetchImpl);
    const ids = Object.keys(first.contents);
    const next = await run(
      fake({
        runs: [ghRun(1), ghRun(2, { head_sha: 'c'.repeat(40) })],
        files: { ...files, 'o/r:package-lock.json': '{"x":1}' },
      }).fetchImpl,
      { resume: first }
    );
    for (const id of ids) expect(next.contents[id]).toBe(first.contents[id]);
    expect(Object.keys(next.contents).length).toBeGreaterThan(ids.length);
    expect(new Set(Object.keys(next.contents)).size).toBe(
      Object.keys(next.contents).length
    );
  });

  it('is refused for another incident, repository, period or schema, before anything is fetched', async () => {
    const base = await run(fake({ runs: [ghRun(1)], files }).fetchImpl);
    const target = { repo: 'o/r', incidentId: 'x', period: PERIOD };
    expect(() => checkResume(base, target)).not.toThrow();
    const bad: [string, unknown][] = [
      ['another incident', { ...base, incidentId: 'y' }],
      ['another repository', { ...base, repository: 'someone/else' }],
      [
        'another period',
        { ...base, period: { ...PERIOD, end: '2025-03-20T00:00:00Z' } },
      ],
      ['another schema', { ...base, schema: 'x/2' }],
      ['no contents table', { ...base, contents: undefined }],
      ['a content that is not text', { ...base, contents: { c1: 5 } }],
      ['a file pointing at nothing', { ...base, files: { k: 'c99' } }],
      [
        'a file naming a content that is not its own (toString)',
        { ...base, files: { k: 'toString' } },
      ],
      ['a file naming __proto__', { ...base, files: { k: '__proto__' } }],
      ['a file naming constructor', { ...base, files: { k: 'constructor' } }],
      ['null', null],
    ];
    for (const [name, resume] of bad)
      expect(() => checkResume(resume, target), name).toThrow(/--resume/);
    const { fetchImpl } = fake({ runs: [ghRun(1)], files });
    const refused = await run(fetchImpl, { resume: bad[1][1] });
    expect(refused.complete).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('accepts the repository name in another case', () => {
    const base = {
      schema: 'ceviora-replay-collection/1',
      incidentId: 'x',
      repository: 'O/R',
      period: PERIOD,
      contents: {},
      files: {},
      jobs: {},
    };
    expect(() =>
      checkResume(base, { repo: 'o/r', incidentId: 'x', period: PERIOD })
    ).not.toThrow();
  });
});

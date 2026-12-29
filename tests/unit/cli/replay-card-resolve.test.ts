// @vitest-environment node
// The card with what the collector reads beyond the root: lockfiles of directories, composite actions (local and from
// other repositories), and the period decided by the jobs' own times. Pure: no I/O.
import { describe, expect, it } from 'vitest';
import { buildCard } from '../../../cli/lib/replay-card.mjs';
import {
  NOW,
  SHA,
  collection,
  incident,
  npmIncident,
  run,
  usesStep,
  wfFile,
  workflow,
} from './replay-fixtures';

const COVERAGE = { coverage: { actions: true, lockfileDirs: true } };
const ACTION = 'tj-actions/changed-files@v45';
const composite = (steps: string) =>
  `name: a\nruns:\n  using: composite\n  steps:\n${steps}`;
const node20 = 'name: a\nruns:\n  using: node20\n  main: index.js\n';
const EMPTY = '{"lockfileVersion":3,"packages":{"":{}}}';
const HIT = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': {},
    'node_modules/keyv': {
      version: '6.0.0',
      resolved: 'https://registry.npmjs.org/keyv/-/keyv-6.0.0.tgz',
    },
  },
});

const build = (
  files: Record<string, string | null>,
  inc = incident(),
  over: Record<string, unknown> = COVERAGE,
  runs = [run(1)]
) =>
  buildCard({
    collection: collection(runs, files, over),
    incident: inc,
    now: NOW,
  });

describe('lockfiles of directories', () => {
  const inc = npmIncident();
  const ws = wfFile(workflow('      - run: cd packages/app && npm ci\n'));
  // the collector reads all three names in a directory: the ones that do not exist are recorded as absent
  const dirLock = (text: string | null, name = 'package-lock.json') => ({
    [`${SHA}:packages/app/package-lock.json`]: null,
    [`${SHA}:packages/app/pnpm-lock.yaml`]: null,
    [`${SHA}:packages/app/yarn.lock`]: null,
    [`${SHA}:packages/app/${name}`]: text,
  });

  it('finds an affected version in the directory lockfile', () => {
    const c = build(
      { ...ws, ...dirLock(HIT), [`${SHA}:package-lock.json`]: EMPTY },
      inc
    );
    expect(c.runs[0]).toMatchObject({
      status: 'affected',
      evidence: ['keyv@6.0.0'],
    });
    expect(c.runs[0].reasons).not.toContain('subdir-lockfile-unread');
  });

  it('is judged, not asked about, when the directory was read and holds a clean lockfile', () => {
    const c = build(
      { ...ws, ...dirLock(EMPTY), [`${SHA}:package-lock.json`]: EMPTY },
      inc
    );
    expect(c.runs).toEqual([]);
  });

  it('a hit in the root lockfile is still a hit; the directory without a lockfile of its own is asked about (it is not a listed workspace)', () => {
    const files = {
      ...ws,
      [`${SHA}:package-lock.json`]: HIT,
      ...dirLock(null),
      ...dirLock(null, 'pnpm-lock.yaml'),
      ...dirLock(null, 'yarn.lock'),
    };
    const c = build(files, inc);
    expect(c.runs[0].status).toBe('affected');
    expect(c.runs[0].reasons).toEqual(['no-lockfile']);
  });

  it('asks when the directory lockfiles were never collected', () => {
    const c = build({ ...ws, [`${SHA}:package-lock.json`]: EMPTY }, inc);
    expect(c.runs[0].reasons).toContain('subdir-lockfile-unread');
  });

  it('asks for every directory when the collection predates the directory reading', () => {
    const c = build(
      { ...ws, ...dirLock(EMPTY), [`${SHA}:package-lock.json`]: EMPTY },
      inc,
      {}
    );
    expect(c.runs[0].reasons).toContain('subdir-lockfile-unread');
  });

  it('asks about a directory that cannot be named, even with the reading on', () => {
    const files = {
      ...wfFile(
        workflow(
          '      - run: npm ci\n        working-directory: ${{ matrix.dir }}\n'
        )
      ),
      [`${SHA}:package-lock.json`]: EMPTY,
    };
    expect(build(files, inc).runs[0].reasons).toContain(
      'subdir-lockfile-unread'
    );
  });

  it("reads the base commit's directory lockfile of a pull request too", () => {
    const BASE = 'd'.repeat(40);
    const files = {
      ...ws,
      [`${SHA}:package-lock.json`]: EMPTY,
      [`${SHA}:packages/app/package-lock.json`]: EMPTY,
      [`${BASE}:package-lock.json`]: EMPTY,
      [`${BASE}:packages/app/package-lock.json`]: HIT,
    };
    const c = build(files, inc, COVERAGE, [
      run(1, { event: 'pull_request', baseSha: BASE }),
    ]);
    expect(c.runs[0].status).toBe('affected');
  });
});

describe('composite actions', () => {
  it('a local composite action that uses the compromised action is affected', () => {
    const files = {
      ...wfFile(workflow(usesStep('./.github/actions/lint'))),
      [`${SHA}:.github/actions/lint/action.yml`]: composite(
        `    - uses: ${ACTION}\n`
      ),
      'ext:tj-actions/changed-files@v45:action.yml': node20,
    };
    const c = build(files);
    expect(c.runs[0]).toMatchObject({
      status: 'affected',
      evidence: ['tj-actions/changed-files@v45'],
    });
    expect(c.runs[0].reasons).not.toContain('local-action-not-opened');
  });

  it('is judged and left out when the composite action uses nothing affected', () => {
    const files = {
      ...wfFile(workflow(usesStep('./.github/actions/lint'))),
      [`${SHA}:.github/actions/lint/action.yaml`]: composite(
        '    - run: echo hi\n      shell: bash\n'
      ),
      [`${SHA}:.github/actions/lint/action.yml`]: null,
    };
    expect(build(files).runs).toEqual([]);
  });

  it('a JavaScript or Docker action is resolved: its code is in its bundle (a permanent limit)', () => {
    const files = {
      ...wfFile(workflow(usesStep('./.github/actions/js'))),
      [`${SHA}:.github/actions/js/action.yml`]: node20,
    };
    expect(build(files).runs).toEqual([]);
  });

  it.each([
    ['a local action that was never collected', {}],
    [
      'a local action that does not exist',
      {
        [`${SHA}:.github/actions/lint/action.yml`]: null,
        [`${SHA}:.github/actions/lint/action.yaml`]: null,
      },
    ],
    [
      'a local action that is not YAML',
      { [`${SHA}:.github/actions/lint/action.yml`]: 'a: [unclosed' },
    ],
  ])('keeps local-action-not-opened for %s', (_n, extra) => {
    const files = {
      ...wfFile(workflow(usesStep('./.github/actions/lint'))),
      ...extra,
    };
    expect(build(files).runs[0].reasons).toEqual(['local-action-not-opened']);
  });

  it('without the collector reading actions (an older collection) a local action is still asked about', () => {
    const files = {
      ...wfFile(workflow(usesStep('./.github/actions/lint'))),
      [`${SHA}:.github/actions/lint/action.yml`]: composite(
        `    - uses: ${ACTION}\n`
      ),
    };
    const c = build(files, incident(), {});
    expect(c.runs[0]).toMatchObject({
      status: 'needs-review',
      reasons: ['local-action-not-opened'],
    });
  });

  it('a local action at the root of the repository is read from action.yml', () => {
    const files = {
      ...wfFile(workflow(usesStep('./'))),
      [`${SHA}:action.yml`]: composite(`    - uses: ${ACTION}\n`),
    };
    expect(build(files).runs[0].status).toBe('affected');
  });

  it('an npx in a composite action is outside the lockfile, and a directory in it counts', () => {
    const files = {
      ...wfFile(workflow(usesStep('./.github/actions/x'))),
      [`${SHA}:.github/actions/x/action.yml`]: composite(
        '    - run: npx some-tool\n      shell: bash\n    - run: npm ci\n      shell: bash\n      working-directory: sub\n'
      ),
      [`${SHA}:package-lock.json`]: EMPTY,
      [`${SHA}:sub/package-lock.json`]: EMPTY,
      [`${SHA}:sub/pnpm-lock.yaml`]: null,
      [`${SHA}:sub/yarn.lock`]: null,
    };
    const c = build(files, npmIncident());
    expect(c.runs[0].reasons).toContain('lockfile-external-install');
    expect(c.runs[0].reasons).not.toContain('subdir-lockfile-unread');
  });
});

describe("a transitive dependency through another party's action", () => {
  const REVIEWDOG = `reviewdog/action-setup@${'c'.repeat(40)}`; // a commit: what it is made of cannot change
  const ext = (use: string, text: string | null, file = 'action.yml') => ({
    [`ext:${use.replace('@', '@')}:${file}`]: text,
  });

  it('an action that wraps the compromised action is found (the reviewdog -> tj-actions shape)', () => {
    const files = {
      ...wfFile(workflow(usesStep(REVIEWDOG))),
      ...ext(REVIEWDOG, composite(`    - uses: ${ACTION}\n`)),
      ...ext(ACTION, node20),
    };
    const c = build(files);
    expect(c.runs[0]).toMatchObject({
      status: 'affected',
      evidence: ['tj-actions/changed-files@v45'],
    });
    expect(c.runs[0].reasons).toEqual([]);
  });

  it('follows one wrapper through another', () => {
    const files = {
      ...wfFile(workflow(usesStep('a/one@v1'))),
      ...ext('a/one@v1', composite('    - uses: b/two@v2\n')),
      ...ext('b/two@v2', composite(`    - uses: ${ACTION}\n`)),
      ...ext(ACTION, node20),
    };
    expect(build(files).runs[0].status).toBe('affected');
  });

  it('a sub-path action is read from its directory, and the .yaml name is tried second', () => {
    const files = {
      ...wfFile(workflow(usesStep('a/mono/tools/x@v1'))),
      ...ext('a/mono@v1', null, 'tools/x/action.yml'),
      ...ext(
        'a/mono@v1',
        composite(`    - uses: ${ACTION}\n`),
        'tools/x/action.yaml'
      ),
      ...ext(ACTION, node20),
    };
    expect(build(files).runs[0].status).toBe('affected');
  });

  it('is left out when what the wrapper uses is not affected', () => {
    const files = {
      ...wfFile(workflow(usesStep(REVIEWDOG))),
      ...ext(REVIEWDOG, composite('    - uses: actions/cache@v4\n')),
      ...ext('actions/cache@v4', node20),
    };
    expect(build(files).runs).toEqual([]);
  });

  it.each([
    ['not collected', {}],
    [
      'not found (private, or gone)',
      { ...ext(REVIEWDOG, null), ...ext(REVIEWDOG, null, 'action.yaml') },
    ],
  ])('an action that is %s is asked about', (_n, extra) => {
    const c = build({ ...wfFile(workflow(usesStep(REVIEWDOG))), ...extra });
    expect(c.runs[0]).toMatchObject({
      status: 'needs-review',
      reasons: ['external-action-not-opened'],
    });
  });

  it('is not asked about when the collection did not read actions (an older collection)', () => {
    const c = build(wfFile(workflow(usesStep(REVIEWDOG))), incident(), {});
    expect(c.runs).toEqual([]);
  });

  it('is not asked about for a vendor incident: what an action runs does not matter there', () => {
    const vendor = incident({ kind: 'vendor', match: { secretNames: ['K'] } });
    const text = `${workflow(usesStep(REVIEWDOG))}`.replace(
      '      - uses',
      '      - run: echo ${{ secrets.K }}\n      - uses'
    );
    const c = build(wfFile(text), vendor);
    expect(c.runs[0].reasons).toEqual([]);
  });

  it('a chain deeper than the limit leaves the last action unopened and asks', () => {
    const files = {
      ...wfFile(workflow(usesStep('o/a1@v1'))),
      ...ext('o/a1@v1', composite('    - uses: o/a2@v1\n')),
      ...ext('o/a2@v1', composite('    - uses: o/a3@v1\n')),
      ...ext('o/a3@v1', composite('    - uses: o/a4@v1\n')),
      ...ext('o/a4@v1', composite('    - run: echo\n      shell: bash\n')),
    };
    // composite actions by tag: the ref can move, which is also asked about
    expect(build(files).runs[0].reasons).toEqual([
      'external-action-not-opened',
      'external-action-ref-mutable',
    ]);
  });

  it('more than 30 actions in a run leaves the rest unopened and asks', () => {
    const steps = Array.from({ length: 35 }, (_, i) =>
      usesStep(`org${i}/act@v1`)
    ).join('');
    const files: Record<string, string | null> = { ...wfFile(workflow(steps)) };
    for (let i = 0; i < 35; i++)
      files[`ext:org${i}/act@v1:action.yml`] = node20;
    expect(build(files).runs[0].reasons).toEqual([
      'external-action-not-opened',
    ]);
  });

  it('a cycle between two actions does not loop', () => {
    const files = {
      ...wfFile(workflow(usesStep('o/a@v1'))),
      ...ext('o/a@v1', composite('    - uses: o/b@v1\n')),
      ...ext('o/b@v1', composite('    - uses: o/a@v1\n')),
    };
    expect(build(files).runs[0].reasons).toEqual([
      'external-action-not-opened',
      'external-action-ref-mutable',
    ]);
  });
});

describe('the period is decided by the jobs, not by metadata updates', () => {
  const files = wfFile(
    workflow(
      `${usesStep(ACTION)}        with:\n          t: \${{ secrets.K }}\n`,
      'permissions:\n  contents: read\n'
    )
  );
  const job = (
    startedAt: string | null,
    completedAt: string | null,
    over: Record<string, unknown> = {}
  ) => ({
    id: 1,
    name: 'build',
    conclusion: 'success',
    attempt: 1,
    startedAt,
    completedAt,
    ...over,
  });
  const withJobs = (r: ReturnType<typeof run>, jobs: unknown[]) =>
    buildCard({
      collection: collection([r], files, { jobs: { [r.id]: jobs } }),
      incident: incident(),
      now: NOW,
    });
  // a schedule run of the day before the period whose metadata was updated long after (the case seen in a drill)
  const stale = run(1, {
    createdAt: '2025-03-13T10:00:00.000Z',
    startedAt: '2025-03-13T10:00:00.000Z',
    updatedAt: '2026-11-08T00:00:00.000Z',
  });

  it('a run that ran before the period is left out although it was updated afterwards', () => {
    const c = withJobs(stale, [
      job('2025-03-13T10:00:00Z', '2025-03-13T10:05:00Z'),
    ]);
    expect(c.runs).toEqual([]);
    expect(c.excluded.runs['outside-window']).toBe(1);
  });

  it("the same run, when no job has a time, falls back on the run's own times (wide: it is in)", () => {
    expect(withJobs(stale, [job(null, null)]).runs.map(r => r.id)).toEqual([1]);
    expect(withJobs(stale, []).runs.map(r => r.id)).toEqual([1]);
  });

  it('one attempt inside the period is enough, and a job that ends after the period still counts', () => {
    const rerun = run(1, {
      createdAt: '2025-03-10T10:00:00.000Z',
      startedAt: '2025-03-10T10:00:00.000Z',
      updatedAt: '2025-03-10T11:00:00.000Z',
    });
    const c = withJobs(rerun, [
      job('2025-03-10T10:00:00Z', '2025-03-10T10:05:00Z', { id: 1 }),
      job('2025-03-14T20:00:00Z', '2025-03-16T01:00:00Z', {
        id: 2,
        attempt: 2,
      }),
    ]);
    expect(c.runs.map(r => r.id)).toEqual([1]);
  });

  it('a job that started before the period and ends inside it overlaps; a job without an end is a point', () => {
    expect(
      withJobs(run(1), [job('2025-03-13T23:00:00Z', '2025-03-14T01:00:00Z')])
        .runs
    ).toHaveLength(1);
    expect(
      withJobs(run(1, { createdAt: '2025-03-16T10:00:00.000Z' }), [
        job('2025-03-16T10:00:00Z', null),
      ]).runs
    ).toEqual([]);
  });

  it('a job with a time and one without: the one without keeps the run-level decision', () => {
    const c = withJobs(stale, [
      job('2025-03-13T10:00:00Z', '2025-03-13T10:05:00Z', { id: 1 }),
      job(null, null, { id: 2 }),
    ]);
    expect(c.runs.map(r => r.id)).toEqual([1]);
  });

  it("rotation is compared with the last job of an affected run, not with the run's metadata update", () => {
    const inventory = {
      repository: [{ name: 'K', updated_at: '2025-03-20T00:00:00Z' }],
    };
    const r = run(1, {
      createdAt: '2025-03-14T10:00:00.000Z',
      updatedAt: '2026-11-08T00:00:00.000Z',
    });
    const c = buildCard({
      collection: collection([r], files, {
        jobs: { 1: [job('2025-03-14T10:00:00Z', '2025-03-14T10:05:00Z')] },
      }),
      incident: incident(),
      now: NOW,
      inventory,
    });
    expect(c.verification.find(v => v.type === 'secret')).toMatchObject({
      rotatedAfterPeriod: true,
    });
  });
});

// @vitest-environment node
// Card rules added with the audit: a directory without a lockfile, workspace members, actions by a moving ref, jobs with
// no end time, local actions that carry a lockfile, the bundle note, a run's first creation as its start. Pure.
import { describe, expect, it } from 'vitest';
import { buildCard, renderText } from '../../../cli/lib/replay-card.mjs';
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
const node20 = 'name: a\nruns:\n  using: node20\n  main: index.js\n';
const composite = (steps: string) =>
  `name: a\nruns:\n  using: composite\n  steps:\n${steps}`;
const EMPTY = '{"lockfileVersion":3,"packages":{"":{}}}';
const HIT = (resolved = 'https://registry.npmjs.org/keyv/-/keyv-6.0.0.tgz') =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: { '': {}, 'node_modules/keyv': { version: '6.0.0', resolved } },
  });
const lock = (
  dir: string,
  text: string | null,
  name = 'package-lock.json'
) => ({
  [`${SHA}:${dir}/package-lock.json`]: null,
  [`${SHA}:${dir}/pnpm-lock.yaml`]: null,
  [`${SHA}:${dir}/yarn.lock`]: null,
  [`${SHA}:${dir}/${name}`]: text,
});
const build = (
  files: Record<string, string | null>,
  inc = incident(),
  over: Record<string, unknown> = COVERAGE,
  runs = [run(1)],
  extra: Record<string, unknown> = {}
) =>
  buildCard({
    collection: collection(runs, files, over),
    incident: inc,
    now: NOW,
    ...extra,
  });

describe('a directory with no lockfile of its own', () => {
  const inc = npmIncident();
  const ws = (cd = 'packages/app') =>
    wfFile(workflow(`      - run: cd ${cd} && npm ci\n`));
  const none = lock('packages/app', null);
  const rootLock = (text: string) => ({ [`${SHA}:package-lock.json`]: text });

  it('is not judged by the root lockfile: no-lockfile', () => {
    const c = build({ ...ws(), ...none, ...rootLock(EMPTY) }, inc);
    expect(c.runs[0]).toMatchObject({
      status: 'needs-review',
      reasons: ['no-lockfile'],
    });
  });

  it('is judged by the root lockfile when npm lists it as a workspace (packages["<dir>"])', () => {
    const root = JSON.stringify({
      lockfileVersion: 3,
      packages: { '': {}, 'packages/app': { name: 'app', version: '1.0.0' } },
    });
    expect(build({ ...ws(), ...none, ...rootLock(root) }, inc).runs).toEqual(
      []
    );
  });

  it('a workspace member of a root lockfile that has the affected version is affected', () => {
    const root = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {},
        'packages/app': { name: 'app' },
        'node_modules/keyv': {
          version: '6.0.0',
          resolved: 'https://registry.npmjs.org/keyv/-/keyv-6.0.0.tgz',
        },
      },
    });
    expect(
      build({ ...ws(), ...none, ...rootLock(root) }, inc).runs[0].status
    ).toBe('affected');
  });

  it('is judged by pnpm-lock.yaml when it lists the directory as an importer', () => {
    const pnpm = (importers: string) =>
      `lockfileVersion: '9.0'\n\nimporters:\n${importers}\npackages: {}\n`.replace(
        'packages: {}\n',
        '\n'
      );
    const listed = pnpm(
      '  .:\n    dependencies: {}\n\n  packages/app:\n    dependencies: {}\n'
    );
    const quoted = pnpm("  'packages/app':\n    dependencies: {}\n");
    const other = pnpm(
      '  .:\n    dependencies: {}\n\n  packages/other:\n    dependencies: {}\n'
    );
    const files = (text: string) => ({
      ...ws(),
      ...none,
      [`${SHA}:pnpm-lock.yaml`]: text,
    });
    expect(build(files(listed), inc).runs).toEqual([]);
    expect(build(files(quoted), inc).runs).toEqual([]);
    expect(build(files(other), inc).runs[0].reasons).toEqual(['no-lockfile']);
  });

  it('is judged by a berry yarn.lock that lists the workspace', () => {
    const yarn = (dir: string) =>
      `__metadata:\n  version: 8\n\n"app@workspace:${dir}":\n  version: 0.0.0-use.local\n  resolution: "app@workspace:${dir}"\n`;
    const files = (text: string) => ({
      ...ws(),
      ...none,
      [`${SHA}:yarn.lock`]: text,
    });
    expect(build(files(yarn('packages/app')), inc).runs).toEqual([]);
    expect(build(files(yarn('packages/other')), inc).runs[0].reasons).toEqual([
      'no-lockfile',
    ]);
  });

  it('a classic yarn.lock lists no workspace: not a member', () => {
    const yarn = '# yarn lockfile v1\n\nleft-pad@^1.0.0:\n  version "1.3.0"\n';
    const c = build({ ...ws(), ...none, [`${SHA}:yarn.lock`]: yarn }, inc);
    expect(c.runs[0].reasons).toEqual(['no-lockfile']);
  });

  it('a directory with a lockfile of its own is judged by it (and no-lockfile is not said)', () => {
    const files = {
      ...ws(),
      ...lock('packages/app', EMPTY),
      ...rootLock(EMPTY),
    };
    expect(build(files, inc).runs).toEqual([]);
  });

  it('an unreadable root lockfile does not make a directory a member', () => {
    const c = build({ ...ws(), ...none, ...rootLock('{not json') }, inc);
    expect(c.runs[0].reasons).toEqual(
      expect.arrayContaining(['no-lockfile', 'lockfile-unreadable'])
    );
  });

  it('a directory that was never collected is unread, not "no lockfile"', () => {
    const c = build({ ...ws(), ...rootLock(EMPTY) }, inc);
    expect(c.runs[0].reasons).toEqual(['subdir-lockfile-unread']);
  });
});

describe('a local JavaScript or Docker action that carries a lockfile', () => {
  const inc = npmIncident();
  const files = (extra: Record<string, string | null>) => ({
    ...wfFile(workflow(usesStep('./.github/actions/js'))),
    [`${SHA}:.github/actions/js/action.yml`]: node20,
    [`${SHA}:package-lock.json`]: EMPTY,
    ...extra,
  });

  it('is read like a directory: the affected version in its lockfile is found', () => {
    const c = build(files(lock('.github/actions/js', HIT())), inc);
    expect(c.runs[0]).toMatchObject({
      status: 'affected',
      evidence: ['keyv@6.0.0'],
    });
  });

  it('asks local-action-not-opened when its lockfile was never collected', () => {
    expect(build(files({}), inc).runs[0].reasons).toEqual([
      'local-action-not-opened',
    ]);
  });

  it('is left out, with no question, when it has no lockfile (its code is its own bundle)', () => {
    expect(build(files(lock('.github/actions/js', null)), inc).runs).toEqual(
      []
    );
  });
});

describe('actions by a ref that can move', () => {
  const SHA_C = 'c'.repeat(40);
  const ext = (use: string, text: string, file = 'action.yml') => ({
    [`ext:${use}:${file}`]: text,
  });
  const withRef = (ref: string, inner: string) => {
    const use = `a/wrap@${ref}`;
    return {
      ...wfFile(workflow(usesStep(use))),
      ...ext(use, composite(`    - uses: ${inner}\n`)),
    };
  };

  it('a composite action by tag that uses nothing affected needs a check: external-action-ref-mutable', () => {
    const files = {
      ...withRef('v1', 'actions/cache@v4'),
      ...ext('actions/cache@v4', node20),
    };
    const c = build(files);
    expect(c.runs[0]).toMatchObject({
      status: 'needs-review',
      reasons: ['external-action-ref-mutable'],
    });
  });

  it('by commit it needs nothing', () => {
    const files = {
      ...withRef(SHA_C, 'actions/cache@v4'),
      ...ext('actions/cache@v4', node20),
    };
    expect(build(files).runs).toEqual([]);
  });

  it('what it finds is used all the same (the wrapper by tag, the compromised action inside)', () => {
    const files = { ...withRef('v1', ACTION), ...ext(ACTION, node20) };
    const c = build(files);
    expect(c.runs[0].status).toBe('affected');
    expect(c.runs[0].reasons).toEqual(['external-action-ref-mutable']);
  });

  it('a pin on the compromised action that is not malicious does not make the run safe when it is inside a moving action', () => {
    const safe = `tj-actions/changed-files@${'d'.repeat(40)}`;
    const files = { ...withRef('v1', safe), ...ext(safe, node20) };
    const c = build(files);
    expect(c.excluded.runs['pinned-safe-sha']).toBeUndefined();
    expect(c.runs[0]).toMatchObject({
      status: 'needs-review',
      reasons: ['external-action-ref-mutable'],
    });
    // the same pin, directly in the workflow, is safe
    const direct = build({
      ...wfFile(workflow(usesStep(safe))),
      ...ext(safe, node20),
    });
    expect(direct.excluded.runs['pinned-safe-sha']).toBe(1);
  });

  it('a pin inside a wrapper pinned by commit stays safe', () => {
    const safe = `tj-actions/changed-files@${'d'.repeat(40)}`;
    const files = { ...withRef(SHA_C, safe), ...ext(safe, node20) };
    expect(build(files).excluded.runs['pinned-safe-sha']).toBe(1);
  });

  it('is not said for a vendor incident', () => {
    const vendor = incident({ kind: 'vendor', match: { secretNames: ['K'] } });
    const files = {
      ...withRef('v1', 'actions/cache@v4'),
      ...ext('actions/cache@v4', node20),
    };
    const text = String(files[`${SHA}:.github/workflows/ci.yml`]).replace(
      '      - uses',
      '      - run: echo ${{ secrets.K }}\n      - uses'
    );
    const c = build(
      { ...files, [`${SHA}:.github/workflows/ci.yml`]: text },
      vendor
    );
    expect(c.runs[0].reasons).toEqual([]);
  });
});

describe('a job with no end time', () => {
  const files = wfFile(
    workflow(
      `${usesStep(ACTION)}        with:\n          t: \${{ secrets.K }}\n`,
      'permissions:\n  contents: read\n'
    )
  );
  const withJob = (r: ReturnType<typeof run>, job: Record<string, unknown>) =>
    buildCard({
      collection: collection([r], files, {
        jobs: {
          [r.id]: [
            {
              id: 1,
              name: 'build',
              conclusion: 'success',
              attempt: 1,
              completedAt: null,
              ...job,
            },
          ],
        },
      }),
      incident: incident(),
      now: NOW,
    });

  it('is open-ended, not a point: it lasted until the run was last updated', () => {
    const r = run(1, {
      createdAt: '2025-03-13T10:00:00.000Z',
      updatedAt: '2025-03-14T09:00:00.000Z',
    });
    expect(
      withJob(r, { startedAt: '2025-03-13T10:00:00Z' }).runs.map(x => x.id)
    ).toEqual([1]);
  });

  it('but not beyond: a job that started and was last updated before the period is out', () => {
    const r = run(1, {
      createdAt: '2025-03-13T10:00:00.000Z',
      updatedAt: '2025-03-13T11:00:00.000Z',
    });
    expect(withJob(r, { startedAt: '2025-03-13T10:00:00Z' }).runs).toEqual([]);
  });

  it("with no update time the run's creation is the end", () => {
    const r = run(1, { createdAt: '2025-03-13T10:00:00.000Z' });
    expect(withJob(r, { startedAt: '2025-03-13T10:00:00Z' }).runs).toEqual([]);
  });
});

describe('a run is judged from its creation, not from run_started_at', () => {
  const files = wfFile(workflow(usesStep(ACTION)));

  it('without jobs, a run created in the period and re-run after it (started later, updated later) is in', () => {
    const r = run(1, {
      createdAt: '2025-03-14T10:00:00.000Z',
      startedAt: '2025-03-20T10:00:00.000Z',
      updatedAt: '2025-03-20T10:30:00.000Z',
    });
    const c = buildCard({
      collection: collection([r], files, { jobs: {} }),
      incident: incident(),
      now: NOW,
    });
    expect(c.runs.map(x => x.id)).toEqual([1]);
  });

  it('a run created after the period for npm is the after-period case, by its creation', () => {
    const after = run(1, {
      createdAt: '2025-03-16T10:00:00.000Z',
      startedAt: '2025-03-14T10:00:00.000Z',
    });
    const c = build(
      {
        ...wfFile(workflow('      - run: npm ci\n')),
        [`${SHA}:package-lock.json`]: HIT(),
      },
      npmIncident(),
      COVERAGE,
      [after]
    );
    expect(c.runs[0].reasons).toEqual(['lockfile-hit-after-period']);
  });
});

describe('after the period: the directories a workflow uses are read too', () => {
  it('lockfile-hit-after-period finds a version in a directory lockfile', () => {
    const after = run(1, { createdAt: '2025-03-16T10:00:00.000Z' });
    const files = {
      ...wfFile(workflow('      - run: cd app && npm ci\n')),
      [`${SHA}:package-lock.json`]: EMPTY,
      ...lock('app', HIT()),
    };
    const c = build(files, npmIncident(), COVERAGE, [after]);
    expect(c.runs[0]).toMatchObject({
      status: 'needs-review',
      reasons: ['lockfile-hit-after-period'],
    });
    const clean = build(
      { ...files, ...lock('app', EMPTY) },
      npmIncident(),
      COVERAGE,
      [after]
    );
    expect(clean.runs).toEqual([]);
  });
});

describe('what the collector could not finish, and what this tool cannot see', () => {
  it('a run whose file discovery ran out of rounds is asked about', () => {
    const files = wfFile(workflow(usesStep(ACTION)));
    const c = buildCard({
      collection: collection([run(1)], files, { unfinished: [1] }),
      incident: incident(),
      now: NOW,
    });
    expect(c.runs[0].reasons).toContain('files-not-all-read');
  });

  it('says in one fixed line, in the text and the JSON, that JavaScript / Docker bundles are not read (npm and action incidents)', () => {
    for (const inc of [incident(), npmIncident()]) {
      const c = build(
        {
          ...wfFile(workflow(usesStep(ACTION))),
          'ext:tj-actions/changed-files@v45:action.yml': node20,
        },
        inc
      );
      expect(c.notes).toHaveLength(1);
      expect(c.notes[0]).toMatch(
        /JavaScript or Docker action are not read \(a permanent limit\)/
      );
      expect(renderText(c)).toContain(c.notes[0]);
      expect(c.metrics.runs.needsReview).toBe(
        c.runs.filter((r: { reasons: string[] }) => r.reasons.length).length
      );
    }
  });

  it('is not said for a vendor incident, and does not count as a run to check', () => {
    const vendor = build(
      wfFile(workflow(usesStep(ACTION))),
      incident({ kind: 'vendor', match: { secretNames: ['K'] } })
    );
    expect(vendor.notes).toEqual([]);
    expect(renderText(vendor)).not.toMatch(/permanent limit/);
    const ok = {
      ...wfFile(workflow(usesStep(ACTION))),
      'ext:tj-actions/changed-files@v45:action.yml': node20,
    };
    expect(build(ok).status).toBe('complete'); // the note is not a run to check
  });

  it('a file whose id is not its own content (toString, __proto__) is a file that was not collected', () => {
    const files = { ...wfFile(workflow(usesStep(ACTION))) };
    const col = collection([run(1)], files);
    (col.files as Record<string, string | null>)[
      `${SHA}:.github/workflows/ci.yml`
    ] = 'toString';
    const c = buildCard({ collection: col, incident: incident(), now: NOW });
    expect(c.runs[0].reasons).toEqual(['workflow-unreadable']);
    (col.files as Record<string, string | null>)[
      `${SHA}:.github/workflows/ci.yml`
    ] = '__proto__';
    expect(
      buildCard({ collection: col, incident: incident(), now: NOW }).runs[0]
        .reasons
    ).toEqual(['workflow-unreadable']);
  });
});

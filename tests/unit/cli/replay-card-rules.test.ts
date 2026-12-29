// @vitest-environment node
// The rules that decide what a card says when it cannot be sure: partial definitions, re-runs, lockfiles from any
// registry, pull requests, pull_request_target, local actions, retention, rotation dates. Pure: no I/O.
import { describe, expect, it } from 'vitest';
import { buildCard, renderText } from '../../../cli/lib/replay-card.mjs';
import {
  NOW,
  SHA,
  SHA2,
  card,
  collection,
  incident,
  npmIncident,
  run,
  usesStep,
  wfFile,
  workflow,
} from './replay-fixtures';

const ACTION = 'tj-actions/changed-files@v45';
const withSecret = (extra = '') =>
  workflow(
    `${usesStep(ACTION)}        with:\n          t: \${{ secrets.K }}\n`,
    extra
  );
const lock = (resolved: string, version = '6.0.0') =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { keyv: '^6.0.0' } },
      'node_modules/keyv': { version, resolved },
    },
  });
const EMPTY_LOCK = '{"lockfileVersion":3,"packages":{"":{}}}';
const NPM_WF = workflow('      - run: npm ci\n');

describe('status', () => {
  it('is complete when every run is judged', () => {
    const c = card([run(1)], wfFile(withSecret()));
    expect(c.status).toBe('complete');
    expect(c.runs[0].reasons).toEqual([]);
  });

  it('is needs-review when a run cannot be judged, and still lists the affected runs', () => {
    const c = card([run(1), run(2, { headSha: SHA2 })], wfFile(withSecret()));
    expect(c.status).toBe('needs-review');
    expect(c.runs.map(r => [r.id, r.status])).toEqual([
      [1, 'affected'],
      [2, 'needs-review'],
    ]);
  });

  it('a Dependabot note alone does not need a check by hand', () => {
    const c = card([run(1, { dependabot: true })], wfFile(withSecret()));
    expect(c.runs[0].reasons).toEqual(['dependabot-secrets']);
    expect(c.status).toBe('complete');
    expect(c.metrics.runs.needsReview).toBe(0);
  });

  it('is incomplete for a partial definition, and says so first in the text', () => {
    const c = card(
      [run(1)],
      wfFile(workflow(usesStep('left/pad@v1'))),
      npmIncident({
        match: { npm: ['keyv@6.0.0'], partial: true },
      })
    );
    expect(c.status).toBe('incomplete');
    expect(c.incident.partial).toBe(true);
    expect(c.errors.join()).toMatch(/partial/);
    expect(renderText(c).split('\n')[0]).toBe(
      'DEFINITION IS PARTIAL: "0 affected" does not mean you were not affected'
    );
  });

  it('a card that is not partial has no such line', () => {
    expect(renderText(card([run(1)], wfFile(withSecret())))).not.toMatch(
      /DEFINITION IS PARTIAL/
    );
  });
});

describe('collection checks (fail closed)', () => {
  const files = wfFile(withSecret());
  const build = (over: Record<string, unknown>) =>
    buildCard({
      collection: collection([run(1)], files, over),
      incident: incident(),
      now: NOW,
    });

  it.each([
    ['no window', { window: undefined }],
    ['an unreadable window', { window: { start: 'x', end: 'y' } }],
    ['another incident', { incidentId: 'other' }],
    ['no repository', { repository: undefined }],
    ['a repository that is not owner/name', { repository: '../x' }],
    ['no retention information', { retention: undefined, repoCreatedAt: null }],
  ])('is incomplete with %s', (_n, over) => {
    expect(build(over).status).toBe('incomplete');
  });

  it('is incomplete when no run older than the incident exists, unless the repository is younger', () => {
    const old = build({ retention: { olderRunFound: false } });
    expect(old.status).toBe('incomplete');
    expect(old.errors.join()).toMatch(/reach back/);
    const young = build({
      retention: { olderRunFound: false },
      repoCreatedAt: '2025-03-14T05:00:00.000Z',
    });
    expect(young.status).toBe('complete');
  });
});

describe('re-runs and the window', () => {
  const files = wfFile(withSecret());

  it('keeps a run created before the window whose later attempt ran inside it', () => {
    const r = run(1, {
      createdAt: '2025-03-10T10:00:00.000Z',
      startedAt: '2025-03-14T10:00:00.000Z',
      updatedAt: '2025-03-14T11:00:00.000Z',
    });
    expect(card([r], files).runs.map(x => x.id)).toEqual([1]);
    const before = run(2, {
      createdAt: '2025-03-10T10:00:00.000Z',
      startedAt: '2025-03-10T10:00:00.000Z',
      updatedAt: '2025-03-10T11:00:00.000Z',
    });
    expect(card([before], files).excluded.runs['outside-window']).toBe(1);
  });

  it('a job is left out only when every attempt in the window was skipped', () => {
    const attempts = (conclusions: [string, string][]) =>
      conclusions.map(([conclusion, startedAt], i) => ({
        id: i,
        name: 'build',
        conclusion,
        attempt: i + 1,
        startedAt,
      }));
    const build = (jobs: unknown[]) =>
      buildCard({
        collection: collection([run(1)], files, { jobs: { '1': jobs } }),
        incident: incident(),
        now: NOW,
      });
    const allSkipped = build(
      attempts([
        ['skipped', '2025-03-14T10:00:00Z'],
        ['skipped', '2025-03-14T12:00:00Z'],
      ])
    );
    expect(allSkipped.excluded.jobs['job-skipped']).toBe(1);
    const reRanOk = build(
      attempts([
        ['skipped', '2025-03-14T10:00:00Z'],
        ['success', '2025-03-14T12:00:00Z'],
      ])
    );
    expect(reRanOk.excluded.jobs['job-skipped']).toBeUndefined();
    expect(reRanOk.runs[0].jobs).toHaveLength(1);
    // a skipped attempt after the window does not count against the successful one inside it
    const laterSkip = build(
      attempts([
        ['success', '2025-03-14T10:00:00Z'],
        ['skipped', '2025-03-20T10:00:00Z'],
      ])
    );
    expect(laterSkip.runs[0].jobs).toHaveLength(1);
  });
});

describe('npm campaigns: lockfiles of any registry', () => {
  const inc = npmIncident();
  const files = (lockfile: string) => ({
    ...wfFile(NPM_WF),
    [`${SHA}:package-lock.json`]: lockfile,
  });

  it('finds an affected version that came from a company mirror', () => {
    const c = card(
      [run(1)],
      files(
        lock('https://nexus.corp.example/repository/npm/keyv/-/keyv-6.0.0.tgz')
      ),
      inc
    );
    expect(c.runs[0]).toMatchObject({
      status: 'affected',
      evidence: ['keyv@6.0.0'],
    });
  });

  it.each([
    ['a git dependency', 'git+ssh://git@github.com/a/b.git#abc123'],
    ['a tarball URL that names no version', 'https://files.example/pkg.tgz'],
    [
      'a registry URL whose name cannot be read',
      'https://npm.corp/-/keyv-6.0.0.tgz',
    ],
  ])('asks for a check for %s', (_n, resolved) => {
    const c = card([run(1)], files(lock(resolved)), inc);
    expect(c.runs[0].reasons).toContain('lockfile-entries-not-judged');
  });

  it('a clean lockfile is not asked about', () => {
    expect(card([run(1)], files(EMPTY_LOCK), inc).runs).toEqual([]);
  });
});

describe('npm campaigns: things the lockfile cannot show', () => {
  const inc = npmIncident();
  const lockFor = (sha: string, text = EMPTY_LOCK) => ({
    [`${sha}:package-lock.json`]: text,
  });
  const reasonsOf = (text: string) =>
    card([run(1)], { ...wfFile(text), ...lockFor(SHA) }, inc).runs[0]?.reasons;

  it.each([
    ['npm update', '      - run: npm update\n'],
    ['npm exec', '      - run: npm exec some-tool\n'],
    ['pnpm add', '      - run: pnpm add some-tool\n'],
    ['yarn add', '      - run: yarn add some-tool\n'],
    ['bun add', '      - run: bun add some-tool\n'],
    ['pnpm dlx', '      - run: pnpm dlx some-tool\n'],
  ])('%s is outside the lockfile', (_n, step) => {
    expect(reasonsOf(workflow(step))).toContain('lockfile-external-install');
  });

  it('npm ci and pnpm install --frozen-lockfile are not', () => {
    expect(
      reasonsOf(
        workflow(
          '      - run: npm ci\n      - run: pnpm install --frozen-lockfile\n'
        )
      )
    ).toBeUndefined();
  });

  it.each([
    [
      'working-directory',
      '      - run: npm ci\n        working-directory: packages/app\n',
    ],
    ['cd dir &&', '      - run: cd packages/app && npm ci\n'],
    ['npm --prefix', '      - run: npm --prefix web ci\n'],
  ])('%s reads a lockfile that was not collected', (_n, step) => {
    expect(reasonsOf(workflow(step))).toContain('subdir-lockfile-unread');
  });

  it('cd . or a root working-directory is the root', () => {
    expect(
      reasonsOf(workflow('      - run: cd . && npm ci\n'))
    ).toBeUndefined();
  });

  it('a pull_request run is judged by the head and the base lockfile', () => {
    const hit = lock('https://registry.npmjs.org/keyv/-/keyv-6.0.0.tgz');
    const base = (head: string, baseText: string) =>
      card(
        [run(1, { event: 'pull_request', baseSha: SHA2 })],
        {
          ...wfFile(NPM_WF),
          ...lockFor(SHA, head),
          ...lockFor(SHA2, baseText),
        },
        inc
      );
    expect(base(EMPTY_LOCK, hit).runs[0].status).toBe('affected'); // the version was on the base
    expect(base(hit, EMPTY_LOCK).runs[0].status).toBe('affected');
    expect(base(EMPTY_LOCK, EMPTY_LOCK).runs).toEqual([]);
  });

  it('a pull_request run without a base commit asks for a check', () => {
    const c = card(
      [run(1, { event: 'pull_request' })],
      { ...wfFile(NPM_WF), ...lockFor(SHA) },
      inc
    );
    expect(c.runs[0].reasons).toContain('pull-request-base-unknown');
  });

  it('a lockfile that pulls the version in after the period is a run to check, not an affected one', () => {
    const hit = lock('https://registry.npmjs.org/keyv/-/keyv-6.0.0.tgz');
    const after = run(1, { createdAt: '2025-03-16T10:00:00.000Z' });
    const c = card([after], { ...wfFile(NPM_WF), ...lockFor(SHA, hit) }, inc);
    expect(c.runs[0]).toMatchObject({
      status: 'needs-review',
      reasons: ['lockfile-hit-after-period'],
    });
    const clean = card([after], { ...wfFile(NPM_WF), ...lockFor(SHA) }, inc);
    expect(clean.excluded.runs['outside-window']).toBe(1);
    // an action incident has no such rule
    const act = card([after], wfFile(withSecret()));
    expect(act.excluded.runs['outside-window']).toBe(1);
  });
});

describe('runs the tool cannot see into', () => {
  it('a local action is not opened: ask', () => {
    const c = card(
      [run(1)],
      wfFile(
        workflow(`${usesStep('./.github/actions/setup')}${usesStep(ACTION)}`)
      )
    );
    expect(c.runs[0].reasons).toContain('local-action-not-opened');
    // a vendor incident does not depend on what the action runs
    const v = card(
      [run(1)],
      wfFile(
        workflow(
          `${usesStep('./.github/actions/setup')}      - run: echo \${{ secrets.K }}\n`
        )
      ),
      incident({ kind: 'vendor', match: { secretNames: ['K'] } })
    );
    expect(v.runs[0].reasons).not.toContain('local-action-not-opened');
  });

  it.each(['pull_request_target', 'workflow_run'])(
    '%s runs a workflow that is not the one at head_sha: ask',
    event => {
      const c = card([run(1, { event })], wfFile(withSecret()));
      expect(c.runs[0]).toMatchObject({ status: 'affected' });
      expect(c.runs[0].reasons).toContain('workflow-ref-uncertain');
      const none = card(
        [run(1, { event })],
        wfFile(workflow('      - run: echo\n'))
      );
      expect(none.runs[0]).toMatchObject({
        status: 'needs-review',
        reasons: ['workflow-ref-uncertain'],
      });
    }
  );

  it('a workflow too complex to expand is asked about', () => {
    const level = (next: string) =>
      `on: workflow_call\njobs:\n${Array.from({ length: 20 }, (_, i) => `  j${i}:\n    uses: ./.github/workflows/${next}.yml\n`).join('')}`;
    const c = card([run(1)], {
      ...wfFile(level('l1')),
      [`${SHA}:.github/workflows/l1.yml`]: level('l2'),
      [`${SHA}:.github/workflows/l2.yml`]: level('l3'),
      [`${SHA}:.github/workflows/l3.yml`]: level('l4'),
      [`${SHA}:.github/workflows/l4.yml`]:
        'on: push\njobs:\n  x:\n    runs-on: y\n',
    });
    expect(c.runs[0].reasons).toContain('workflow-too-complex');
  });
});

describe('secrets: counting and rotation', () => {
  it('counts a run once however many jobs use the secret', () => {
    const text = `on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: ${ACTION}\n        with:\n          t: \${{ secrets.K }}\n  b:\n    runs-on: x\n    steps:\n      - uses: ${ACTION}\n        with:\n          t: \${{ secrets.K }}\n`;
    const col = collection([run(1)], wfFile(text));
    col.jobs = {
      '1': [
        {
          id: 1,
          name: 'a',
          conclusion: 'success',
          attempt: 1,
          startedAt: null,
        },
        {
          id: 2,
          name: 'b',
          conclusion: 'success',
          attempt: 1,
          startedAt: null,
        },
      ],
    };
    const c = buildCard({ collection: col, incident: incident(), now: NOW });
    expect(c.runs[0].jobs).toHaveLength(2);
    expect(c.scope.certain).toMatchObject([{ name: 'K', runs: 1 }]);
  });

  it('takes the oldest updated_at of a name kept in several places', () => {
    const inventory = {
      repository: [{ name: 'K', updated_at: '2025-03-20T00:00:00Z' }],
      organization: [{ name: 'K', updated_at: '2025-03-01T00:00:00Z' }],
    };
    const c = card([run(1)], wfFile(withSecret()), incident(), { inventory });
    const item = c.verification.find(v => v.type === 'secret');
    expect(item).toMatchObject({
      updatedAt: '2025-03-01T00:00:00.000Z',
      rotatedAfterPeriod: false,
    });
  });

  it('compares with the last run to check, not only the end of the period', () => {
    const inventory = {
      repository: [{ name: 'K', updated_at: '2025-03-15T12:00:00Z' }],
    };
    const inc = npmIncident();
    const hit = lock('https://registry.npmjs.org/keyv/-/keyv-6.0.0.tgz');
    const files = {
      ...wfFile(withSecret()),
      [`${SHA}:package-lock.json`]: hit,
    };
    const during = run(1);
    const later = run(2, { createdAt: '2025-03-16T10:00:00.000Z' });
    const c = card(
      [during, later],
      {
        ...files,
        ...wfFile(
          workflow(
            '      - run: npm ci\n        env:\n          K: ${{ secrets.K }}\n'
          )
        ),
      },
      inc,
      { inventory }
    );
    const item = c.verification.find(v => v.type === 'secret');
    // updated 03-15 12:00 is after the period end (03-15 00:00) but before the run on 03-16 that pulled the version in
    expect(item?.rotatedAfterPeriod).toBe(false);
  });

  it('Dependabot secrets are checked against the Dependabot list', () => {
    const inventory = {
      repository: [{ name: 'K', updated_at: '2020-01-01T00:00:00Z' }],
      dependabot: [{ name: 'K', updated_at: '2025-04-01T00:00:00Z' }],
    };
    const c = card(
      [run(1, { dependabot: true })],
      wfFile(withSecret()),
      incident(),
      { inventory }
    );
    expect(c.scope.certain[0].source).toBe('dependabot');
    expect(c.verification.find(v => v.type === 'secret')).toMatchObject({
      updatedAt: '2025-04-01T00:00:00.000Z',
      rotatedAfterPeriod: true,
    });
  });
});

describe('GITHUB_TOKEN permissions', () => {
  it('asks to check the default permissions when none are written', () => {
    const c = card([run(1)], wfFile(withSecret()));
    expect(
      c.verification.filter(v => v.type === 'token-permissions-default')
    ).toEqual([
      {
        type: 'token-permissions-default',
        workflowPath: '.github/workflows/ci.yml',
        job: 'build',
        runs: 1,
      },
    ]);
    expect(renderText(c)).toMatch(/default permissions/);
  });

  it('does not when the workflow sets them', () => {
    const c = card(
      [run(1)],
      wfFile(withSecret('permissions:\n  contents: read\n'))
    );
    expect(
      c.verification.some(v => v.type === 'token-permissions-default')
    ).toBe(false);
  });
});

describe('text output', () => {
  it('has no control characters other than a newline', () => {
    const text = renderText(
      card(
        [run(1, { workflowPath: '.github/workflows/ci.yml' })],
        wfFile(withSecret()),
        incident({ title: 'fine' }),
        {}
      )
    );
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    const c = card([run(1)], wfFile(withSecret()));
    c.repository = 'o/r\u001b[31m\u0007';
    expect(renderText(c)).not.toMatch(
      /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/
    );
  });
});

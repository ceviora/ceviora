// @vitest-environment node
// The incident card is a pure function of (collection, definition, clock): these tests feed it collections in the shape
// `ceviora-replay collect` writes, as JSON-like fixtures. No network, no file system.
import { describe, expect, it } from 'vitest';
import {
  buildCard,
  redactNames,
  renderText,
  shouldHideNames,
} from '../../../cli/lib/replay-card.mjs';
import { parseYarnLock } from '../../../cli/lib/lockfile.mjs';
import {
  BAD_SHA,
  END,
  NOW,
  SHA,
  SHA2,
  WF,
  card,
  collection,
  incident,
  npmIncident,
  run,
  usesStep,
  wfFile,
  workflow,
} from './replay-fixtures';
import { validateIncident } from '../../../cli/lib/replay-incident.mjs';

describe('window and exclusion rules', () => {
  it.each([
    [
      'one second before the start',
      '2025-03-13T23:59:59.000Z',
      'outside-window',
    ],
    ['exactly the start', '2025-03-14T00:00:00.000Z', null],
    ['exactly the end', '2025-03-15T00:00:00.000Z', null],
    ['one second after the end', '2025-03-15T00:00:01.000Z', 'outside-window'],
  ])('%s', (_name, createdAt, excludedAs) => {
    const c = card(
      [run(1, { createdAt })],
      wfFile(workflow(usesStep('tj-actions/changed-files@v45')))
    );
    if (excludedAs) {
      expect(c.excluded.runs[excludedAs]).toBe(1);
      expect(c.runs).toHaveLength(0);
    } else {
      expect(c.runs.map(r => r.id)).toEqual([1]);
    }
  });

  it('keeps a Dependabot run, flags its secrets as Dependabot secrets, and leaves out only a public fork pull_request run', () => {
    const files = wfFile(
      workflow(
        `${usesStep('tj-actions/changed-files@v45')}        with:\n          t: \${{ secrets.K }}\n`
      )
    );
    const runs = [
      run(1, { dependabot: true }),
      run(2, { fork: true, event: 'pull_request' }),
      run(3, { fork: true, event: 'pull_request_target' }),
    ];
    const open = card(runs, files);
    expect(open.runs.map(r => r.id)).toEqual([1, 2, 3]);
    expect(open.runs[0].reasons).toContain('dependabot-secrets');
    expect(open.runs[0].jobs[0]).toMatchObject({ dependabotSecrets: true });
    expect(open.runs[1].reasons).toContain('fork-pull-request');
    expect(open.excluded.runs.dependabot).toBeUndefined();
    const pub = buildCard({
      collection: collection(runs, files, { visibility: 'public' }),
      incident: incident(),
      now: NOW,
    });
    expect(pub.runs.map(r => r.id)).toEqual([1, 3]);
    expect(pub.excluded.runs.fork).toBe(1);
  });
});

describe('action references', () => {
  it.each([
    ['a malicious SHA', BAD_SHA, 'affected'],
    ['a tag (moved by the attacker)', 'v45', 'affected'],
    ['a branch', 'main', 'affected'],
    ['a SHA that is not malicious', SHA2, 'pinned-safe-sha'],
  ])('%s', (_name, ref, expected) => {
    const c = card(
      [run(1)],
      wfFile(workflow(usesStep(`tj-actions/changed-files@${ref}`)))
    );
    if (expected === 'affected') expect(c.runs[0].status).toBe('affected');
    else expect(c.excluded.runs[expected]).toBe(1);
  });

  it('with mutableRefsAffected false only the listed refs are affected', () => {
    const inc = incident({
      match: {
        action: { repo: 'tj-actions/changed-files', refs: ['v4'] },
      },
    });
    const files = (ref: string) =>
      wfFile(workflow(usesStep(`tj-actions/changed-files@${ref}`)));
    expect(card([run(1)], files('v4'), inc).runs).toHaveLength(1);
    expect(card([run(1)], files('v3'), inc).excluded.runs['not-affected']).toBe(
      1
    );
  });

  it('matches the repository case-insensitively and with a sub-path', () => {
    const c = card(
      [run(1)],
      wfFile(workflow(usesStep('TJ-Actions/Changed-Files/sub@v45')))
    );
    expect(c.runs[0].status).toBe('affected');
  });

  it('only the job that uses the action is in scope', () => {
    const text = `on: push
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: echo \${{ secrets.LINT_ONLY }}
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: tj-actions/changed-files@v45
        env:
          A: \${{ secrets.BUILD_KEY }}
`;
    const c = card([run(1)], wfFile(text));
    expect(c.runs[0].jobs.map(j => j.key)).toEqual(['build']);
    expect(c.scope.certain.map(s => s.name)).toEqual(['BUILD_KEY']);
  });
});

describe('lockfiles', () => {
  const packageLock = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { keyv: '^6.0.0' } },
      'node_modules/keyv': {
        version: '6.0.0',
        resolved: 'https://registry.npmjs.org/keyv/-/keyv-6.0.0.tgz',
      },
    },
  });
  const pnpmLock = `lockfileVersion: '9.0'

importers:
  .:
    dependencies:
      keyv:
        specifier: ^6.0.0
        version: 6.0.0

packages:

  keyv@6.0.0:
    resolution: {integrity: sha512-AAAA}

snapshots:

  keyv@6.0.0: {}
`;
  const yarnClassic = `# yarn lockfile v1\n\n"@cacheable/utils@^2.0.0", "@cacheable/utils@^2.5.0":\n  version "2.5.1"\n  resolved "https://registry.yarnpkg.com/x"\n`;
  const yarnBerry = `__metadata:\n  version: 8\n\n"keyv@npm:^6.0.0":\n  version: 6.0.0\n  resolution: "keyv@npm:6.0.0"\n`;
  const work = workflow('      - run: npm ci\n');

  it.each([
    ['package-lock.json', 'package-lock.json', packageLock, 'keyv@6.0.0'],
    ['pnpm-lock.yaml', 'pnpm-lock.yaml', pnpmLock, 'keyv@6.0.0'],
    ['yarn.lock (classic)', 'yarn.lock', yarnClassic, '@cacheable/utils@2.5.1'],
    ['yarn.lock (berry)', 'yarn.lock', yarnBerry, 'keyv@6.0.0'],
  ])('finds an affected version in %s', (_n, file, content, spec) => {
    const c = card(
      [run(1)],
      { ...wfFile(work), [`${SHA}:${file}`]: content },
      npmIncident()
    );
    expect(c.runs[0]).toMatchObject({ status: 'affected', evidence: [spec] });
  });

  it('is not affected when the version differs', () => {
    const other = packageLock
      .replace('"version":"6.0.0"', '"version":"5.9.9"')
      .replace('keyv-6.0.0', 'keyv-5.9.9');
    const c = card(
      [run(1)],
      { ...wfFile(work), [`${SHA}:package-lock.json`]: other },
      npmIncident()
    );
    expect(c.runs).toHaveLength(0);
    expect(c.excluded.runs['not-affected']).toBe(1);
  });

  it("uses the lockfile of the run's own commit", () => {
    const files = {
      ...wfFile(work),
      ...wfFile(work, SHA2),
      [`${SHA}:package-lock.json`]: packageLock,
      [`${SHA2}:package-lock.json`]: '{"lockfileVersion":3,"packages":{"":{}}}',
    };
    const c = card([run(1), run(2, { headSha: SHA2 })], files, npmIncident());
    expect(c.runs.map(r => r.id)).toEqual([1]);
  });

  it('parses yarn.lock entries and skips workspaces', () => {
    const parsed = parseYarnLock(
      `"a@workspace:.":\n  version: 0.0.0-use.local\n\nb@^1.0.0:\n  version "1.2.3"\n`
    );
    expect(parsed.components).toMatchObject([{ name: 'b', version: '1.2.3' }]);
    expect(parsed.skipped.git).toBe(0);
  });

  it.each([
    [
      'an unreadable lockfile',
      { 'package-lock.json': '{not json' },
      work,
      'lockfile-unreadable',
    ],
    [
      'npx outside the lockfile',
      {},
      workflow('      - run: npx some-tool --x\n'),
      'lockfile-external-install',
    ],
    [
      'npm install <pkg>',
      {},
      workflow('      - run: npm install -g some-tool\n'),
      'lockfile-external-install',
    ],
    ['no lockfile at all', {}, work, 'no-lockfile'],
  ])('asks for a check: %s', (_n, lock, text, reason) => {
    const files: Record<string, string> = { ...wfFile(text) };
    for (const [k, v] of Object.entries(lock))
      files[`${SHA}:${k}`] = v as string;
    const c = card([run(1)], files, npmIncident());
    expect(c.runs[0]).toMatchObject({ status: 'needs-review' });
    expect(c.runs[0].reasons).toContain(reason);
  });

  it('does not ask for a check for npm ci with a clean lockfile', () => {
    const c = card(
      [run(1)],
      {
        ...wfFile(work),
        [`${SHA}:package-lock.json`]:
          '{"lockfileVersion":3,"packages":{"":{}}}',
      },
      npmIncident()
    );
    expect(c.runs).toHaveLength(0);
  });
});

describe('secret names', () => {
  const callee = `on: workflow_call
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - run: deploy
        env:
          K: \${{ secrets.DEPLOY_KEY }}
          J: \${{ secrets['other_key'] }}
`;
  const caller = (secrets: string) => `on: push
jobs:
  call:
    uses: ./.github/workflows/r.yml
    ${secrets}
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: tj-actions/changed-files@v45
`;
  const callerWithAction = `on: push
env:
  TOP: \${{ secrets.TOP_LEVEL }}
jobs:
  call:
    runs-on: ubuntu-latest
    steps:
      - uses: tj-actions/changed-files@v45
        with:
          token: \${{ secrets.GITHUB_TOKEN }}
          other: \${{ secrets.NPM_TOKEN }}
`;
  const reusableAction = `on: workflow_call
jobs:
  inner:
    runs-on: ubuntu-latest
    steps:
      - uses: tj-actions/changed-files@v45
      - run: echo \${{ secrets.DEPLOY_KEY }}
`;
  const callerFile = (s: string) =>
    `on: push\njobs:\n  call:\n    uses: ./.github/workflows/r.yml\n    ${s}\n`;

  it('reads secrets in env, with, run and the workflow-level env, case-folded and without GITHUB_TOKEN', () => {
    const c = card([run(1)], wfFile(callerWithAction));
    expect(c.runs[0].jobs[0].secrets).toEqual(['NPM_TOKEN', 'TOP_LEVEL']);
    expect(c.excluded.names['github-token']).toBe(1);
  });

  it('resolves secrets: inherit into the reusable workflow (names, environment, uses)', () => {
    const c = card([run(1)], {
      ...wfFile(callerFile('secrets: inherit')),
      [`${SHA}:.github/workflows/r.yml`]: reusableAction,
    });
    expect(c.runs[0].status).toBe('affected');
    expect(c.runs[0].jobs).toEqual([
      { key: 'call', environments: [], secrets: ['DEPLOY_KEY'] },
    ]);
  });

  it('with an explicit map only the names given in the caller are in scope', () => {
    const c = card([run(1)], {
      ...wfFile(
        `on: push\njobs:\n  call:\n    uses: ./.github/workflows/r.yml\n    secrets:\n      DEPLOY_KEY: \${{ secrets.REAL_NAME }}\n`
      ),
      [`${SHA}:.github/workflows/r.yml`]: reusableAction,
    });
    expect(c.runs[0].jobs[0].secrets).toEqual(['REAL_NAME']);
  });

  it('inherit brings the callee names of every job, with its environment', () => {
    const inc = npmIncident();
    const c = card(
      [run(1)],
      {
        ...wfFile(caller('secrets: inherit')),
        [`${SHA}:.github/workflows/r.yml`]: callee,
        [`${SHA}:package-lock.json`]:
          '{"lockfileVersion":3,"packages":{"":{},"node_modules/keyv":{"version":"6.0.0","resolved":"https://registry.npmjs.org/keyv/-/keyv-6.0.0.tgz"}}}',
      },
      inc
    );
    const call = c.runs[0].jobs.find(j => j.key === 'call');
    expect(call).toEqual({
      key: 'call',
      environments: ['production'],
      secrets: ['DEPLOY_KEY', 'OTHER_KEY'],
    });
    expect(c.runs[0].jobs.find(j => j.key === 'scan')).toBeUndefined(); // no secrets
    expect(c.excluded.jobs['job-without-secrets']).toBe(1);
  });

  it.each([
    [
      'a reusable workflow that was not collected',
      callerFile('secrets: inherit'),
      'reusable-unresolved',
    ],
    [
      'a reusable workflow in another repository',
      `on: push\njobs:\n  call:\n    uses: other/repo/.github/workflows/x.yml@main\n    secrets: inherit\n`,
      'external-reusable',
    ],
    [
      'a dynamic uses',
      `on: push\njobs:\n  b:\n    runs-on: x\n    steps:\n      - uses: \${{ inputs.action }}\n`,
      'dynamic-uses',
    ],
    [
      'toJSON(secrets)',
      `on: push\njobs:\n  b:\n    runs-on: x\n    steps:\n      - uses: tj-actions/changed-files@v45\n        with:\n          all: \${{ toJSON(secrets) }}\n`,
      'dynamic-secrets',
    ],
    ['a workflow that cannot be read', null, 'workflow-unreadable'],
    ['a workflow that is not YAML', 'a: [unclosed', 'workflow-unparseable'],
  ])('asks for a check: %s', (_n, text, reason) => {
    const c = card([run(1)], { [`${SHA}:${WF}`]: text });
    expect(c.runs[0].reasons).toContain(reason);
    expect(c.runs).toHaveLength(1);
  });

  it('an unresolved run is kept, never dropped', () => {
    const c = card([run(1)], wfFile(callerFile('secrets: inherit')));
    expect(c.runs[0]).toMatchObject({ status: 'needs-review' });
    expect(c.excluded.runs).toEqual({});
  });

  it('skips a job that did not run and one without secrets, with counts', () => {
    const text = `on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: tj-actions/changed-files@v45\n        with:\n          t: \${{ secrets.K }}\n  b:\n    runs-on: x\n    steps:\n      - uses: tj-actions/changed-files@v45\n`;
    const col = collection([run(1)], wfFile(text));
    col.jobs = {
      '1': [
        { id: 1, name: 'a', conclusion: 'skipped' },
        { id: 2, name: 'b', conclusion: 'success' },
      ],
    };
    const c = buildCard({ collection: col, incident: incident(), now: NOW });
    expect(c.runs[0].jobs).toEqual([]);
    expect(c.excluded.jobs).toEqual({
      'job-skipped': 1,
      'job-without-secrets': 1,
    });
  });

  it('a job that the API listing does not show is kept and flagged', () => {
    const c = buildCard({
      collection: collection(
        [run(1)],
        wfFile(workflow(usesStep('tj-actions/changed-files@v45'))),
        { jobs: {} }
      ),
      incident: incident(),
      now: NOW,
    });
    expect(c.runs[0].reasons).toContain('job-unmatched');
  });
});

describe('GITHUB_TOKEN permissions', () => {
  it.each([
    [
      'contents: write',
      'permissions:\n  contents: write\n',
      ['contents: write'],
    ],
    [
      'id-token: write',
      'permissions:\n  id-token: write\n  contents: read\n',
      ['id-token: write'],
    ],
    ['write-all', 'permissions: write-all\n', ['write-all']],
  ])('%s becomes a check item', (_n, perms, expected) => {
    const c = card(
      [run(1)],
      wfFile(workflow(usesStep('tj-actions/changed-files@v45'), perms))
    );
    expect(c.verification.filter(v => v.type === 'token-permissions')).toEqual([
      {
        type: 'token-permissions',
        workflowPath: WF,
        job: 'build',
        permissions: expected,
        runs: 1,
      },
    ]);
  });

  it('read-only permissions produce no item', () => {
    const c = card(
      [run(1)],
      wfFile(
        workflow(
          usesStep('tj-actions/changed-files@v45'),
          'permissions:\n  contents: read\n'
        )
      )
    );
    expect(c.verification.some(v => v.type === 'token-permissions')).toBe(
      false
    );
  });
});

describe('two-tier scope and verification', () => {
  const files = wfFile(
    workflow(
      `${usesStep('tj-actions/changed-files@v45')}        with:\n          t: \${{ secrets.REFERENCED }}\n`,
      'permissions:\n  contents: read\n'
    ).replace('    runs-on', '    environment: prod\n    runs-on')
  );
  const inventory = {
    repository: {
      secrets: [
        {
          name: 'REFERENCED',
          updated_at: '2025-03-20T00:00:00Z',
          value: 'must-not-be-read',
        },
        { name: 'UNREFERENCED', updated_at: '2024-01-01T00:00:00Z' },
      ],
    },
    organization: [{ name: 'ORG_ONE', updated_at: '2025-01-01T00:00:00Z' }],
    environments: {
      prod: [{ name: 'PROD_ONLY', updated_at: '2025-03-16T00:00:00Z' }],
      staging: [{ name: 'STAGING_ONLY', updated_at: '2025-03-16T00:00:00Z' }],
    },
  };
  const memory = incident({
    variants: { readsRunnerMemory: true, wiper: false, selfPropagating: false },
  });

  it("certain = referenced; possible = inventory (repository, organization, the job's environments) minus certain", () => {
    const c = card([run(1)], files, memory, { inventory });
    expect(c.scope.certain.map(s => s.name)).toEqual(['REFERENCED']);
    expect(c.scope.possible?.map(s => s.name)).toEqual([
      'ORG_ONE',
      'PROD_ONLY',
      'UNREFERENCED',
    ]);
  });

  it('without --inventory the upper bound is not computed, and says why', () => {
    const c = card([run(1)], files, memory);
    expect(c.scope.possible).toBeNull();
    expect(c.scope.possibleNote).toMatch(/--inventory/);
  });

  it('a variant that does not read runner memory has no upper bound even with an inventory', () => {
    const c = card([run(1)], files, incident(), { inventory });
    expect(c.scope.possible).toBeNull();
  });

  it('checks each secret against the end of the period; a value in the inventory is never copied', () => {
    const c = card([run(1)], files, memory, { inventory });
    const byName = Object.fromEntries(
      c.verification.filter(v => v.type === 'secret').map(v => [v.name, v])
    );
    expect(byName.REFERENCED).toMatchObject({
      rotatedAfterPeriod: true,
      tier: 'certain',
    });
    expect(byName.UNREFERENCED).toMatchObject({ rotatedAfterPeriod: false });
    expect(JSON.stringify(c)).not.toContain('must-not-be-read');
    // without an inventory the rotation is unknown, not "not rotated"
    const bare = card([run(1)], files, memory);
    expect(bare.verification.find(v => v.name === 'REFERENCED')).toMatchObject({
      rotatedAfterPeriod: null,
    });
  });

  it('counts runs and the first / last time per secret, and carries the ordered steps', () => {
    const c = card(
      [run(1), run(2, { createdAt: '2025-03-14T12:00:00.000Z' })],
      files
    );
    expect(c.scope.certain).toEqual([
      {
        name: 'REFERENCED',
        runs: 2,
        firstSeen: '2025-03-14T10:00:00.000Z',
        lastSeen: '2025-03-14T12:00:00.000Z',
        source: 'actions',
      },
    ]);
    expect(c.steps).toEqual([{ text: 'Revoke it' }]);
    expect(
      c.verification.filter(v => v.type === 'period-activity').length
    ).toBeGreaterThan(0);
  });

  it('warns about wiper and self-propagating variants', () => {
    const c = card(
      [run(1)],
      files,
      incident({
        variants: {
          readsRunnerMemory: false,
          wiper: true,
          selfPropagating: true,
        },
      })
    );
    expect(c.verification.filter(v => v.type === 'warning')).toHaveLength(2);
  });

  it('vendor incidents match the secret names in their definition', () => {
    const inc = incident({
      kind: 'vendor',
      match: { secretNames: ['REFER*'] },
    });
    expect(card([run(1)], files, inc).runs).toHaveLength(1);
    expect(
      card(
        [run(1)],
        files,
        incident({ kind: 'vendor', match: { secretNames: ['OTHER'] } })
      ).runs
    ).toHaveLength(0);
  });
});

describe('determinism, completeness and metrics', () => {
  const files = wfFile(workflow(usesStep('tj-actions/changed-files@v45')));

  it('gives the same output for the same input, in any run order', () => {
    const runs = [
      run(1),
      run(2, { createdAt: '2025-03-14T11:00:00.000Z' }),
      run(3, { dependabot: true }),
    ];
    const a = card(runs, files);
    const b = card([...runs].reverse(), files);
    expect(b).toEqual(a);
    expect(JSON.stringify(card(runs, files))).toBe(JSON.stringify(a));
    expect(a.generatedAt).toBe(new Date(NOW).toISOString());
  });

  it('is incomplete when the collection stopped', () => {
    const c = buildCard({
      collection: collection([run(1)], files, {
        complete: false,
        errors: ['GET /actions/runs answered 500'],
      }),
      incident: incident(),
      now: NOW,
    });
    expect(c.status).toBe('incomplete');
    expect(c.errors).toEqual(['GET /actions/runs answered 500']);
    expect(renderText(c)).toMatch(/INCOMPLETE/);
  });

  it('is incomplete when the collected window does not cover the period', () => {
    const c = buildCard({
      collection: collection([run(1)], files, {
        window: { start: '2025-02-12T00:00:00Z', end: '2025-03-14T12:00:00Z' },
      }),
      incident: incident(),
      now: NOW,
    });
    expect(c.status).toBe('incomplete');
  });

  it('is incomplete when the runs were not listed from 30 days before the period (re-runs would be missed)', () => {
    const c = buildCard({
      collection: collection([run(1)], files, {
        window: { start: '2025-03-14T00:00:00Z', end: '2025-04-01T00:00:00Z' },
      }),
      incident: incident(),
      now: NOW,
    });
    expect(c.status).toBe('incomplete');
    expect(c.errors).toContain(
      'the collected window does not cover the incident period'
    );
  });

  it('records the numbers H1 needs', () => {
    const c = card(
      [
        run(1),
        run(2, { createdAt: '2020-01-01T00:00:00Z' }),
        run(3, { headSha: SHA2 }),
      ],
      files
    );
    expect(c.metrics).toMatchObject({
      durationMs: { collect: 12, card: null },
      apiCalls: 4,
      runs: { collected: 3, affected: 1, needsReview: 1 },
      scope: { certain: 0, possible: null },
    });
    expect(c.metrics.excluded.runs).toEqual({ 'outside-window': 1 });
    expect(c.status).toBe('needs-review'); // run 3's workflow was never collected
  });
});

describe('names are not printed for a public repository or in CI', () => {
  const files = wfFile(
    workflow(
      `${usesStep('tj-actions/changed-files@v45')}        with:\n          t: \${{ secrets.SUPER_SECRET_NAME }}\n`
    )
  );
  const base = card([run(1)], files);
  const rotated = card([run(1)], files, incident(), {
    inventory: {
      repository: [
        { name: 'SUPER_SECRET_NAME', updated_at: '2025-03-20T00:00:00Z' },
      ],
    },
  });

  it.each([
    [
      'private, no CI',
      { visibility: 'private', env: {}, showNames: false },
      false,
    ],
    [
      'internal, no CI',
      { visibility: 'internal', env: {}, showNames: false },
      false,
    ],
    ['public', { visibility: 'public', env: {}, showNames: false }, true],
    [
      'visibility unknown',
      { visibility: null, env: {}, showNames: false },
      true,
    ],
    [
      'private but CI=true',
      { visibility: 'private', env: { CI: 'true' }, showNames: false },
      true,
    ],
    [
      'public with --show-names',
      { visibility: 'public', env: { CI: 'true' }, showNames: true },
      false,
    ],
  ])('%s', (_n, input, hidden) => {
    expect(shouldHideNames(input)).toBe(hidden);
  });

  it('shows names when not hidden', () => {
    expect(JSON.stringify(base)).toContain('SUPER_SECRET_NAME');
    expect(renderText(base)).toContain('SUPER_SECRET_NAME');
  });

  it('redaction leaves counts only, in the JSON and in the text', () => {
    const hidden = redactNames(rotated);
    const json = JSON.stringify(hidden);
    expect(json).not.toContain('SUPER_SECRET_NAME');
    expect(renderText(hidden)).not.toContain('SUPER_SECRET_NAME');
    expect(hidden.namesHidden).toBe(true);
    expect(hidden.scope.certain).toEqual({ count: 1 });
    expect(hidden.runs[0].jobs[0]).toMatchObject({ secretCount: 1 });
    expect(hidden.verification.find(v => v.type === 'secrets')).toMatchObject({
      certain: 1,
      rotatedAfterPeriod: 1,
    });
    expect(rotated.scope.certain).toHaveLength(1); // the original is untouched
  });
});

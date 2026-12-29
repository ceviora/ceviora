// @vitest-environment node
// Composite actions, node directories and the checks on what becomes a URL, in the workflow analysis. Pure.
import { describe, expect, it, vi } from 'vitest';
import {
  analyzeWorkflow,
  classifyUses,
} from '../../../cli/lib/replay-workflow.mjs';
import {
  isSafeDir,
  isSafeRef,
  normalizeDir,
} from '../../../cli/lib/replay-paths.mjs';

type Entry = {
  nodeDirs: Set<string>;
  subdirNode: boolean;
  unresolved: Set<string>;
  uses: { kind: string; resolved?: boolean; repo?: string }[];
  scripts: string[];
};
const wf = (steps: string, extra = '') =>
  `on: push\n${extra}jobs:\n  b:\n    runs-on: x\n    steps:\n${steps}`;
const comp = (steps: string) => `runs:\n  using: composite\n  steps:\n${steps}`;
const analyze = (text: string, io: unknown = {}) =>
  (analyzeWorkflow(text, io as never) as Entry[])[0];

describe('node directories', () => {
  it.each([
    ['cd', '      - run: cd packages/app && npm ci\n', ['packages/app'], false],
    [
      'cd with quotes',
      '      - run: cd "packages/app" && npm ci\n',
      ['packages/app'],
      false,
    ],
    [
      'two cds',
      '      - run: cd a && npm ci && cd ../b && npm ci\n',
      ['a'],
      true,
    ],
    [
      'working-directory',
      '      - run: npm ci\n        working-directory: ./web/\n',
      ['web'],
      false,
    ],
    ['--prefix', '      - run: npm --prefix tools ci\n', ['tools'], false],
    ['-C', '      - run: pnpm -C apps/web install\n', ['apps/web'], false],
    ['the root', '      - run: cd . && npm ci\n', [], false],
    [
      'a root working-directory',
      '      - run: npm ci\n        working-directory: .\n',
      [],
      false,
    ],
    ['no node tool', '      - run: cd packages/app && make\n', [], false],
    [
      'an expression',
      '      - run: npm ci\n        working-directory: ${{ matrix.d }}\n',
      [],
      true,
    ],
    ['a variable', '      - run: cd $DIR && npm ci\n', [], true],
    ['a home directory', '      - run: cd ~/x && npm ci\n', [], true],
    ['an absolute path', '      - run: cd /srv/x && npm ci\n', [], true],
    ['a parent', '      - run: cd ../x && npm ci\n', [], true],
    ['a flag with no value', '      - run: npm --prefix\n', [], true],
  ])('%s', (_n, steps, dirs, unknown) => {
    const e = analyze(wf(steps));
    expect([...e.nodeDirs]).toEqual(dirs);
    expect(e.subdirNode).toBe(unknown);
  });

  it('defaults.run.working-directory (workflow and job) applies to the steps', () => {
    const top = analyze(
      wf(
        '      - run: yarn install\n',
        'defaults:\n  run:\n    working-directory: apps/web\n'
      )
    );
    expect([...top.nodeDirs]).toEqual(['apps/web']);
    const job = analyze(
      'on: push\njobs:\n  b:\n    runs-on: x\n    defaults:\n      run:\n        working-directory: svc\n    steps:\n      - run: npm ci\n'
    );
    expect([...job.nodeDirs]).toEqual(['svc']);
  });
});

describe('composite actions', () => {
  const io = (files: Record<string, string | null>) => ({
    workflow: () => null,
    localAction: vi.fn((dir: string) => files[`./${dir}`]),
    externalAction: vi.fn(
      (u: { repo: string; path: string; ref: string }) =>
        files[`${u.repo}/${u.path}@${u.ref}`]
    ),
  });

  it('adds the steps of a composite action to the job, and marks the use resolved', () => {
    const e = analyze(
      wf('      - uses: ./.github/actions/x\n'),
      io({
        './.github/actions/x': comp(
          '    - uses: a/b@v1\n    - run: npx t\n      shell: bash\n    - run: npm ci\n      shell: bash\n      working-directory: sub\n'
        ),
        'a/b/@v1': null,
      })
    );
    expect(e.uses.map(u => u.kind)).toEqual(['local-action', 'action']);
    expect(e.uses[0].resolved).toBe(true);
    expect(e.scripts).toContain('npx t');
    expect([...e.nodeDirs]).toEqual(['sub']);
  });

  it('does not open a JavaScript or Docker action, and asks for nothing about it', () => {
    const e = analyze(
      wf('      - uses: a/b@v1\n'),
      io({ 'a/b/@v1': 'runs:\n  using: node20\n  main: x.js\n' })
    );
    expect(e.uses[0].resolved).toBe(true);
    expect([...e.unresolved]).toEqual([]);
  });

  it('does nothing when the io cannot read actions (a function, or no handlers)', () => {
    expect([
      ...analyze(wf('      - uses: ./x\n      - uses: a/b@v1\n'), () => null)
        .unresolved,
    ]).toEqual([]);
    expect([...analyze(wf('      - uses: ./x\n')).unresolved]).toEqual([]);
  });

  it.each([
    ['not collected', undefined],
    ['absent', null],
    ['not YAML', 'a: [unclosed'],
    ['a file with no runs', 'name: x\n'],
  ])('a local action that is %s stays unresolved', (_n, text) => {
    const e = analyze(wf('      - uses: ./x\n'), io({ './x': text as string }));
    expect([...e.unresolved]).toEqual(['local-action-not-opened']);
    expect(e.uses[0].resolved).toBeUndefined();
  });

  it('a local action path that cannot be a directory is not read', () => {
    const files = io({});
    const e = analyze(
      wf('      - uses: ./../x\n      - uses: ./a/../b\n'),
      files
    );
    expect(files.localAction).not.toHaveBeenCalled();
    expect([...e.unresolved]).toEqual(['local-action-not-opened']);
  });

  it('reads an action once however often it is used', () => {
    const files = io({ 'a/b/@v1': 'runs:\n  using: node20\n' });
    analyze(
      wf('      - uses: a/b@v1\n      - uses: a/b@v1\n      - uses: A/B@v1\n'),
      files
    );
    expect(files.externalAction).toHaveBeenCalledTimes(1);
  });

  it('passes the repository, the sub-path and the ref of an external action', () => {
    const files = io({ 'owner/repo/sub/dir@v1.2': 'runs:\n  using: node20\n' });
    analyze(wf('      - uses: Owner/Repo/sub/dir@v1.2\n'), files);
    expect(files.externalAction).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: 'owner/repo',
        path: 'sub/dir',
        ref: 'v1.2',
      })
    );
  });
});

describe('what may become part of a URL', () => {
  it.each([
    ['actions/checkout@v4', 'action'],
    ['actions/checkout@0123456789abcdef0123456789abcdef01234567', 'action'],
    ['o/r/a/b@refs/heads/main', 'action'],
    ['o/r/.github/actions/x@v1', 'action'],
    ['o/r@v1.2.3-rc.1+build', 'action'],
    ['o/r@../x', 'dynamic'],
    ['o/r@v1..2', 'dynamic'],
    ['o/r@-v1', 'dynamic'],
    ['o/r@v1/', 'dynamic'],
    ['o/r@v1//x', 'dynamic'],
    ['o/r@a b', 'dynamic'],
    ['o/r/../x@v1', 'dynamic'],
    ['o/r/./x@v1', 'dynamic'],
    ['o/r/.git/x@v1', 'dynamic'],
    ['o/r/a/b/c/d/e/f/g@v1', 'dynamic'],
    ['../r@v1', 'dynamic'],
    ['o/..@v1', 'dynamic'],
    ['o%2e/r@v1', 'dynamic'],
    ['o/r%2fx@v1', 'dynamic'],
    ['-o/r@v1', 'dynamic'],
    [`${'o'.repeat(40)}/r@v1`, 'dynamic'],
    ['./.github/actions/x', 'local-action'],
    ['./', 'local-action'],
  ])('%s is %s', (value, kind) => {
    expect(classifyUses(value).kind).toBe(kind);
  });

  it('a local action path is normalized, or null', () => {
    expect(classifyUses('./.github/actions/x/')).toMatchObject({
      dir: '.github/actions/x',
    });
    expect(classifyUses('./')).toMatchObject({ dir: '' });
    expect(classifyUses('./a/../b')).toMatchObject({ dir: null });
    expect(classifyUses('./a b')).toMatchObject({ dir: null });
  });

  it('directories and refs', () => {
    expect(normalizeDir('./a/b/')).toBe('a/b');
    expect(normalizeDir('.')).toBe('');
    expect(normalizeDir('')).toBe('');
    expect(normalizeDir(5 as unknown as string)).toBeNull();
    for (const ok of [
      'a',
      'a/b',
      '.github/actions/x',
      'packages/@scope/pkg',
      'a.b/c-d_e+f',
    ])
      expect(isSafeDir(ok), ok).toBe(true);
    for (const bad of [
      '',
      '..',
      'a/..',
      'a//b',
      '/a',
      'a/',
      '.git',
      'a/.git/b',
      'a b',
      'a?b',
      'a\\b',
      'a%2fb',
      'a/b/c/d/e/f/g',
      'a'.repeat(201),
    ])
      expect(isSafeDir(bad), bad).toBe(false);
    for (const ok of [
      'v1',
      'main',
      'release/1.2',
      'v1.2.3+meta',
      'a'.repeat(40),
    ])
      expect(isSafeRef(ok), ok).toBe(true);
    for (const bad of [
      '',
      '-x',
      '/x',
      'x/',
      'a..b',
      'a//b',
      'a b',
      'a?b',
      'a#b',
      'a'.repeat(201),
      5,
    ])
      expect(isSafeRef(bad as string), String(bad)).toBe(false);
  });
});

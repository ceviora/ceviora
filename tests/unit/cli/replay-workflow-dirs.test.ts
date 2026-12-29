// @vitest-environment node
// Directories where node tools run (resolved from working-directory, cd and --prefix, in order), the limits on them,
// and composite actions fetched by a ref that can move. Pure.
import { describe, expect, it } from 'vitest';
import {
  analyzeWorkflow,
  MAX_NODE_DIRS,
} from '../../../cli/lib/replay-workflow.mjs';

type Entry = {
  nodeDirs: Set<string>;
  actionDirs: Set<string>;
  subdirNode: boolean;
  unresolved: Set<string>;
  uses: { kind: string; viaMutable?: boolean; repo?: string }[];
};
const wf = (steps: string, extra = '') =>
  `on: push\n${extra}jobs:\n  b:\n    runs-on: x\n    steps:\n${steps}`;
const analyze = (text: string, io: unknown = () => null) =>
  (analyzeWorkflow(text, io as never) as Entry[])[0];
const dirsOf = (text: string) => {
  const e = analyze(text);
  return { dirs: [...e.nodeDirs], unknown: e.subdirNode };
};

/** CPU time of this thread since `t0` (a `process.threadCpuUsage()` value) in ms: it does not grow when other test files run at the same time. */
const cpuMsSince = (t0: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(t0);
  return (used.user + used.system) / 1000;
};

describe('a cd is relative to working-directory, and cds are joined in order', () => {
  it.each([
    [
      'working-directory then cd',
      '      - run: cd app && npm ci\n        working-directory: frontend\n',
      ['frontend/app'],
      false,
    ],
    [
      'the job default, then cd',
      '      - run: cd app && npm ci\n',
      ['frontend/app'],
      false,
      '    defaults:\n      run:\n        working-directory: frontend\n',
    ],
    ['two cds', '      - run: cd a && cd b && npm ci\n', ['a/b'], false],
    [
      'two cds on two lines',
      '      - run: |\n          cd a\n          cd b\n          npm ci\n',
      ['a/b'],
      false,
    ],
    [
      'a tool before and after a cd',
      '      - run: npm ci && cd web && npm test\n',
      ['web'],
      false,
    ],
    [
      'working-directory with --prefix',
      '      - run: npm --prefix y ci\n        working-directory: x\n',
      ['x/y'],
      false,
    ],
    [
      'cd with --prefix',
      '      - run: cd a && npm --prefix b ci\n',
      ['a/b'],
      false,
    ],
    ['--prefix=', '      - run: cd a && npm --prefix=b ci\n', ['a/b'], false],
    [
      '-C after a cd',
      '      - run: cd a && pnpm -C b install\n',
      ['a/b'],
      false,
    ],
    [
      'two tools in two directories',
      '      - run: cd a && npm ci && cd ../b && npm ci\n',
      ['a'],
      true,
    ],
    ['cd ./a/', '      - run: cd ./a/ && npm ci\n', ['a'], false],
    ['cd . and cd ./', '      - run: cd . && cd ./ && npm ci\n', [], false],
    ['a quoted dir', "      - run: cd 'a b' && npm ci\n", [], true],
    ['a quoted safe dir', '      - run: cd "a" && npm ci\n', ['a'], false],
  ])('%s', (_n, steps, dirs, unknown, extra = '') => {
    const text = extra
      ? `on: push\njobs:\n  b:\n    runs-on: x\n${extra}    steps:\n${steps}`
      : wf(steps);
    expect(dirsOf(text)).toEqual({ dirs, unknown });
  });

  it.each([
    ['a parent', '      - run: cd ../x && npm ci\n'],
    ['a parent after a directory', '      - run: cd a && cd .. && npm ci\n'],
    ['a variable', '      - run: cd "$DIR" && npm ci\n'],
    ['a command substitution', '      - run: cd $(dirname x) && npm ci\n'],
    ['a bare cd (home)', '      - run: cd && npm ci\n'],
    ['cd -', '      - run: cd - && npm ci\n'],
    ['pushd', '      - run: pushd a && npm ci\n'],
    ['a cd with flags', '      - run: cd -P a && npm ci\n'],
    [
      'a subshell cd followed by more',
      '      - run: (cd a && npm ci) && npm test\n',
    ],
    [
      'an absolute path',
      '      - run: npm ci\n        working-directory: /srv/x\n',
    ],
    [
      'an expression',
      '      - run: npm ci\n        working-directory: ${{ matrix.d }}\n',
    ],
    [
      'an unknown working-directory with a cd',
      '      - run: cd app && npm ci\n        working-directory: ${{ matrix.d }}\n',
    ],
    ['a --prefix without a value', '      - run: npm --prefix\n'],
    ['a deep path', '      - run: cd a/b/c/d/e/f/g && npm ci\n'],
    ['.git', '      - run: cd .git && npm ci\n'],
    [
      'a cd after then (it may not run)',
      '      - run: |\n          if [ -d web ]; then cd web; fi\n          npm ci\n',
    ],
    ['a cd in a brace group', '      - run: "{ cd web; } && npm ci"\n'],
    [
      'a cd after do',
      '      - run: |\n          for d in a; do cd $d; done\n          npm ci\n',
    ],
    [
      'a cd that is not at the start of a command',
      '      - run: env cd web && npm ci\n',
    ],
  ])('%s cannot be joined: unknown, never guessed', (_n, steps) => {
    expect(dirsOf(wf(steps)).unknown).toBe(true);
  });

  it('a subshell is scoped: the tool inside it is where the cd left it', () => {
    expect(dirsOf(wf('      - run: (cd a && npm ci)\n'))).toEqual({
      dirs: ['a'],
      unknown: false,
    });
  });

  it('a cd without a node tool adds nothing', () => {
    expect(dirsOf(wf('      - run: cd a && make\n'))).toEqual({
      dirs: [],
      unknown: false,
    });
  });
});

describe('limits on the directories', () => {
  it('1,000 steps `cd dN && npm ci` keep MAX_NODE_DIRS directories and mark the rest unknown', () => {
    const steps = Array.from(
      { length: 1000 },
      (_, i) => `      - run: cd d${i} && npm ci\n`
    ).join('');
    const e = analyze(wf(steps));
    expect(e.nodeDirs.size).toBe(MAX_NODE_DIRS);
    expect(MAX_NODE_DIRS).toBe(20);
    expect(e.subdirNode).toBe(true);
  });

  it('the limit is per run: another job does not get a fresh 20', () => {
    const job = (n: number) =>
      `  j${n}:\n    runs-on: x\n    steps:\n${Array.from({ length: 15 }, (_, i) => `      - run: cd d${n}x${i} && npm ci\n`).join('')}`;
    const entries = analyzeWorkflow(
      `on: push\njobs:\n${job(1)}${job(2)}`,
      () => null
    ) as Entry[];
    expect(entries[0].nodeDirs.size + entries[1].nodeDirs.size).toBe(
      MAX_NODE_DIRS
    );
    expect(entries[1].subdirNode).toBe(true);
  });

  it('consecutive cd lines in one script go deeper, as a shell does (so they run out of depth, not out of count)', () => {
    const lines = Array.from(
      { length: 10 },
      (_, i) => `          cd d${i} && npm ci`
    ).join('\n');
    const e = analyze(wf(`      - run: |\n${lines}\n`));
    expect(e.subdirNode).toBe(true);
    expect([...e.nodeDirs]).toEqual([
      'd0',
      'd0/d1',
      'd0/d1/d2',
      'd0/d1/d2/d3',
      'd0/d1/d2/d3/d4',
      'd0/d1/d2/d3/d4/d5',
    ]);
  });

  it('a line longer than 4 KB is not scanned: unknown', () => {
    const e = analyze(wf(`      - run: npm ${'x'.repeat(5000)}\n`));
    expect(e.subdirNode).toBe(true);
  });

  it('a megabyte of `npm npm npm ...` in a step is answered in under 200 ms', () => {
    const text = wf(`      - run: ${'npm '.repeat(250_000)}\n`);
    const started = process.threadCpuUsage();
    const e = analyze(text);
    expect(cpuMsSince(started)).toBeLessThan(200);
    expect(e.subdirNode).toBe(true);
  });

  it('the same in the action.yml of a composite action', () => {
    const composite = `runs:\n  using: composite\n  steps:\n    - run: ${'npm '.repeat(250_000)}\n      shell: bash\n`;
    const io = { workflow: () => null, localAction: () => composite };
    const started = process.threadCpuUsage();
    const e = analyze(wf('      - uses: ./.github/actions/x\n'), io);
    expect(cpuMsSince(started)).toBeLessThan(200);
    expect(e.subdirNode).toBe(true);
  });
});

describe('actions by a ref that can move', () => {
  const io = (files: Record<string, string>) => ({
    workflow: () => null,
    localAction: (dir: string) => files[`./${dir}`],
    externalAction: (u: { repo: string; ref: string }) =>
      files[`${u.repo}@${u.ref}`],
  });
  const comp = (steps: string) =>
    `runs:\n  using: composite\n  steps:\n${steps}`;
  const SHA = 'c'.repeat(40);

  it('a composite action by tag adds external-action-ref-mutable, and marks what it uses', () => {
    const e = analyze(
      wf('      - uses: a/b@v1\n'),
      io({ 'a/b@v1': comp('    - uses: c/d@v2\n') })
    );
    expect([...e.unresolved]).toContain('external-action-ref-mutable');
    expect(e.uses.find(u => u.repo === 'c/d')?.viaMutable).toBe(true);
  });

  it('by commit it adds nothing, and nothing is marked', () => {
    const e = analyze(
      wf(`      - uses: a/b@${SHA}\n`),
      io({ [`a/b@${SHA}`]: comp('    - uses: c/d@v2\n') })
    );
    expect([...e.unresolved]).not.toContain('external-action-ref-mutable');
    expect(e.uses.find(u => u.repo === 'c/d')?.viaMutable).toBeUndefined();
  });

  it('a pinned action inside a moving one is marked too (it proves nothing)', () => {
    const e = analyze(
      wf('      - uses: a/b@main\n'),
      io({
        'a/b@main': comp(`    - uses: c/d@${SHA}\n`),
        [`c/d@${SHA}`]: comp('    - run: echo\n      shell: bash\n'),
      })
    );
    expect(e.uses.find(u => u.repo === 'c/d')?.viaMutable).toBe(true);
  });

  it('a JavaScript action by tag is not "mutable": nothing was expanded', () => {
    const e = analyze(
      wf('      - uses: a/b@v1\n'),
      io({ 'a/b@v1': 'runs:\n  using: node20\n' })
    );
    expect([...e.unresolved]).toEqual([]);
  });

  it('a local JavaScript or Docker action adds its directory, to be read as a lockfile directory', () => {
    const e = analyze(
      wf('      - uses: ./.github/actions/js\n      - uses: ./\n'),
      io({
        './.github/actions/js': 'runs:\n  using: node20\n',
        './': 'runs:\n  using: docker\n',
      })
    );
    expect([...e.nodeDirs]).toEqual(['.github/actions/js']);
    expect([...e.actionDirs]).toEqual(['.github/actions/js']);
  });

  it('a local composite action adds no directory of its own', () => {
    const e = analyze(
      wf('      - uses: ./x\n'),
      io({ './x': comp('    - run: echo\n      shell: bash\n') })
    );
    expect([...e.actionDirs]).toEqual([]);
  });
});

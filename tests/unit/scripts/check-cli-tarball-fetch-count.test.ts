// @vitest-environment node
/**
 * The fetch count of scripts/check-cli-tarball.mjs is made on a TypeScript parse of each bundle: every identifier
 * `fetch` and every string "fetch" counts, except a property of another object (`api.fetch`) and the operand of `typeof`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkDistSurface,
  distSurface,
} from '../../../scripts/check-cli-tarball.mjs';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

const SCRIPT = join(
  __dirname,
  '..',
  '..',
  '..',
  'scripts',
  'check-cli-tarball.mjs'
);
const fetches = (source: string) => distSurface(source).fetches;

describe('the name fetch, counted on the syntax tree', () => {
  it.each([
    ['a default parameter', '({ fetchImpl = fetch } = {})'],
    ['an alias', 'const f = fetch;'],
    ['an or with a polyfill', 'const f = fetch || polyfill;'],
    ['a shorthand property', 'createClient({ fetch });'],
    ['an argument', 'run(url, fetch);'],
    ['Reflect.apply', 'Reflect.apply(fetch, x, []);'],
    ['a comma call', '(0, fetch)(u);'],
    ['an optional call', 'fetch?.(u);'],
  ])('counts 1: %s (a use that is not a call)', (_n, source) => {
    expect(fetches(source)).toBe(1);
  });

  it.each([
    ['a destructuring', 'const { fetch } = globalThis;'],
    ['a destructuring assignment', '({ fetch: f } = globalThis);'],
    ['a parenthesised globalThis', '(globalThis).fetch(u);'],
    ['a template key', 'globalThis[`fetch`];'],
    ['Reflect.get', 'Reflect.get(globalThis, "fetch");'],
    ['a call', 'fetch(u);'],
    ['a line break and a comment', 'globalThis\n  ./* c */fetch(u);'],
    ['typeof of a global property', 'typeof globalThis.fetch;'],
    ['a template expression', '`x ${fetch(u)} y`;'],
    ['regex literals around a call', 'const r = /"/; fetch(u); const q = /"/;'],
  ])('counts 1: %s', (_n, source) => {
    expect(fetches(source)).toBe(1);
  });

  it.each([
    ['an object key', '({ fetch: 1 });'],
    ['a parameter', 'function run(url, fetch) {}'],
    ['a class method', 'class A { fetch() {} }'],
    ['an import', 'import { fetch } from "./x.js";'],
  ])('counts 1 (strict): %s', (_n, source) => {
    expect(fetches(source)).toBe(1);
  });

  it.each([
    ['a string', '"git fetch origin";'],
    ['a RegExp source', 'new RegExp("git\\\\s+(fetch|pull)");'],
    ['a regex literal', '/git\\s+(fetch|pull)/.test(x);'],
    ['a line comment', '// fetch(u)\nconst a = 1;'],
    ['a block comment', '/* fetch(u) */ const a = 1;'],
    ['a JSDoc comment', '/** @see fetch */ const a = 1;'],
    ['a template text', '`please fetch it`;'],
    ['an optional call of a foreign property', 'api' + '?.fetch(u);'],
    ['a method of another object', 'api.fetch(u);'],
    ['this.fetch', 'class A { m() { this.fetch(u); } }'],
    ['a private name', 'class A { #fetch = 1; }'],
    ['typeof fetch alone', 'if (typeof fetch === "function") run();'],
    ['a longer name', 'prefetch(u); fetchAll(u); refetch.bind(x);'],
    [
      'a destructured name that only contains fetch',
      'const { prefetch } = globalThis;',
    ],
  ])('counts 0: %s', (_n, source) => {
    expect(fetches(source)).toBe(0);
  });

  it.each([
    ['an alias of globalThis', 'const g = globalThis; g.fetch(u);'],
    ['a name built from parts', 'globalThis["fe" + "tch"](u);'],
  ])('counts 0 (a known limit): %s', (_n, source) => {
    expect(fetches(source)).toBe(0);
  });

  it('counts the uses, not the lines (two on one line)', () => {
    expect(fetches('fetch(a); fetch(b);')).toBe(2);
  });
});

describe('process.binding', () => {
  it.each([
    'process.binding("tcp_wrap");',
    'process' + '?.binding("x");',
    'process._linkedBinding("x");',
    'process . binding("x");',
  ])('is forbidden: %s', source => {
    expect(distSurface(source).forbidden).toEqual([['process.binding', 1]]);
  });

  it('is not taken for a longer or a different name', () => {
    expect(
      distSurface('const binding = 1; processing.binding; process.bindings;')
        .forbidden
    ).toEqual([]);
  });
});

describe('failures and the option', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'fetch-count-'));
    mkdirSync(join(root, 'dist'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const bundle = (name: string, source: string) =>
    writeFileSync(join(root, 'dist', name), source);

  it('a bundle that does not parse is one problem line', () => {
    bundle('ceviora-workflows.mjs', 'const a = {{{;\n');
    const problems = checkDistSurface(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^dist\/ceviora-workflows\.mjs: the fetch count could not be made: does not parse as JavaScript/
    );
  });

  it('typescript that cannot be loaded is one problem line per bundle', () => {
    bundle('ceviora-workflows.mjs', 'const a = 1;\n');
    const problems = checkDistSurface(root, {
      loadTypescript: () => {
        throw new Error("Cannot find module 'typescript'");
      },
    });
    expect(problems).toEqual([
      "dist/ceviora-workflows.mjs: the fetch count could not be made: Cannot find module 'typescript'",
    ]);
  });

  it('leaving the count out needs no typescript and never fails on a fetch', () => {
    bundle('ceviora-workflows.mjs', 'fetch(u); const a = {{{;\n');
    const options = {
      countFetch: false,
      loadTypescript: () => {
        throw new Error('must not be loaded');
      },
    };
    expect(checkDistSurface(root, options)).toEqual([]);
    expect(distSurface('fetch(u);', options)).toEqual({
      forbidden: [],
      fetches: 0,
    });
  });

  it('the forbidden words are still found when the count is left out', () => {
    bundle('ceviora-workflows.mjs', 'new WebSocket("wss://x");\n');
    expect(checkDistSurface(root, { countFetch: false })).toHaveLength(1);
  });

  it('is linear: 8000 shorthand properties and 80000 array elements finish in 2 s', () => {
    const started = process.threadCpuUsage();
    expect(fetches(`const { ${' fetch,'.repeat(8000)} } = x;`)).toBe(8000);
    expect(fetches(`const a = [${'fetch,'.repeat(80_000)}];`)).toBe(80_000);
    expect(cpuMsSince(started)).toBeLessThan(2_000);
  });
});

describe('the command line', () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'fetch-count-cli-'));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const NAMES = [
    'ceviora-check',
    'ceviora-issues',
    'ceviora-workflows',
    'ceviora-credentials',
    'ceviora-vendors',
    'ceviora-replay',
  ];
  const tarball = (workflowsDist: string) => {
    const put = (rel: string, content: string) => {
      mkdirSync(dirname(join(base, 'package', rel)), { recursive: true });
      writeFileSync(join(base, 'package', rel), content);
    };
    put(
      'package.json',
      JSON.stringify({
        name: 'x',
        version: '1.0.0',
        bin: Object.fromEntries(NAMES.map(n => [n, `bin/${n}.mjs`])),
        files: ['bin', 'dist', 'README.md'],
      })
    );
    put('README.md', '# x\n');
    put('LICENSE', 'MIT\n');
    put('dist/LICENSE.yaml', 'ISC\n');
    put('dist/ceviora-workflows.mjs', workflowsDist);
    for (const n of NAMES)
      put(
        `bin/${n}.mjs`,
        n === 'ceviora-check' || n === 'ceviora-issues'
          ? 'process.exitCode = 2;\n'
          : "console.log('usage');\n"
      );
    const tgz = join(base, 'cli.tgz');
    execFileSync('tar', ['-czf', tgz, '-C', base, 'package']);
    return tgz;
  };
  const run = (...args: string[]) =>
    spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8' });

  it('counts by default, and --no-fetch-count leaves it out and says so', () => {
    const tgz = tarball('await fetch(u);\n');
    const counted = run(tgz);
    expect(counted.status).toBe(1);
    expect(counted.stderr).toMatch(
      /dist\/ceviora-workflows\.mjs: fetch appears 1 time/
    );
    const skipped = run('--no-fetch-count', tgz);
    expect(skipped.status).toBe(0);
    expect(skipped.stdout).toMatch(
      /ok \(the fetch count was left out: --no-fetch-count\)/
    );
    expect(run(tgz, '--no-fetch-count').status).toBe(0);
  });

  it('prints plain ok when the count was made and found nothing', () => {
    const r = run(tarball('const a = 1;\n'));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('check-cli-tarball: ok\n');
  });

  it('an unknown option is a usage error (exit 2)', () => {
    expect(run('--nope', 'x.tgz').status).toBe(2);
    expect(run('--no-fetch-count').status).toBe(2);
    expect(run().status).toBe(2);
  });
});

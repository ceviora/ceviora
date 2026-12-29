// @vitest-environment node
/**
 * One large value that YAML aliases put in many places is read once, a workflow env read by many jobs is not
 * resolved again for each (cli/lib/workflow-rules.mjs `makeJudge`, `jobTracer`), and what one job learns of
 * $GITHUB_ENV does not reach another (ADR-0028 section 2).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';

const SHA = 'a'.repeat(40);
const HEAD = '${{ github.event.pull_request.head.sha }}';
const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

/** Writes the files (a name with a `/` is relative to the repository, else to `.github/workflows`) and audits them. */
function auditFiles(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-envjobs-'));
  sandboxes.push(dir);
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    const path = join(
      dir,
      name.includes('/') ? name : `.github/workflows/${name}`
    );
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  }
  return auditDirectory(join(dir, '.github/workflows'), { public: false });
}
type Finding = { rule: string; severity: string; job: string };
const ruleOf = (files: Record<string, string>, rule: string): Finding[] =>
  auditFiles(files).findings.filter((f: Finding) => f.rule === rule);
const pwn = (text: string): Finding[] =>
  ruleOf({ 't.yml': text }, 'pwn-request');
const y = (v: unknown) => JSON.stringify(v);
const head = `name: t\non: pull_request_target\npermissions: {}\n`;
const co = (ref: string, extra = '') =>
  `      - uses: actions/checkout@${SHA}\n${extra}        with:\n          ref: ${y(ref)}\n`;
/** CPU time of this thread since `t0` (a `process.threadCpuUsage()` value) in ms: it does not grow when other test files run at the same time. */
const cpuMsSince = (t0: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(t0);
  return (used.user + used.system) / 1000;
};
const timed = <T>(f: () => T) => {
  const t0 = process.threadCpuUsage();
  const out = f();
  expect(cpuMsSince(t0)).toBeLessThan(5000);
  return out;
};

describe('a large value placed in many jobs by an alias', () => {
  const big = (tail = '') => 'pull/'.repeat(185_000) + ' GITHUB_ENV' + tail;
  const jobs = (body: (j: number) => string) =>
    Array.from(
      { length: 49 },
      (_, j) => `  j${j}:\n    runs-on: x\n${body(j)}`
    ).join('');
  const shapes: Record<string, (j: number) => string> = {
    run: () => `    steps:\n      - run: *b\n${co('${{ env.X }}')}`,
    env: () => `    env: {X: *b}\n    steps:\n${co('${{ env.X }}')}`,
    matrix: () =>
      `    strategy: {matrix: {r: [*b]}}\n    steps:\n${co('${{ matrix.r }}')}`,
  };
  it.each(
    ['run', 'env', 'matrix'].flatMap(shape =>
      ['', " x['a']"].map(tail => [shape, tail])
    )
  )(
    '%s with the tail %j finishes in time and is judged as before',
    (shape, tail) => {
      const text = `${head}x: &b ${y(big(tail))}\njobs:\n${jobs(shapes[shape])}`;
      const found = timed(() => pwn(text));
      // only a script that writes to $GITHUB_ENV leaves the undefined X unknown; the others name no head
      expect(found.map(f => f.severity)).toEqual(
        shape === 'run' ? Array(49).fill('medium') : []
      );
    }
  );
});

describe('a workflow env read by many jobs', () => {
  it('about 1000 KiB of jobs that each read 50 of 50 names is not resolved again for each job', () => {
    const name = (i: number) => `v${i.toString(36)}`;
    const env: Record<string, string> = {};
    for (let i = 0; i < 50; i++)
      env[name(i)] =
        '${{ ' +
        Array.from(
          { length: 50 },
          (_, j) => `env.${name((i + j + 1) % 50)}`
        ).join('||') +
        ' }}';
    let text = `${head}env: ${y(env)}\njobs:\n`;
    let n = 0;
    while (text.length < 1000 * 1024) {
      const ref =
        '${{ ' +
        Array.from(
          { length: 50 },
          (_, j) => `env.${name((n * 7 + j) % 50)}`
        ).join('||') +
        ' }}';
      text += `  j${n}:\n    runs-on: x\n    steps:\n${co(ref)}`;
      n++;
    }
    const found = timed(() => pwn(text));
    expect(found).toHaveLength(n);
    expect(new Set(found.map(f => f.severity))).toEqual(new Set(['medium']));
  });
});

describe('the spellings of the step env', () => {
  const run = (
    ref: string,
    step: Record<string, string>,
    job: Record<string, string>
  ) =>
    pwn(
      `${head}jobs:\n  b:\n    runs-on: x\n    env: ${y(job)}\n    steps:\n${co(ref, `        env: ${y(step)}\n`)}`
    ).map(f => f.severity);
  it('a spelling of the step env hides a spelling of another case outside it', () => {
    expect(run('${{ env.R }}', { R: 'main' }, { r: HEAD })).toEqual([]);
    expect(run('${{ env.r }}', { r: 'main' }, { R: HEAD })).toEqual([]);
  });
  it('two spellings in the step env make the name unknown', () => {
    expect(run('${{ env.R }}', { R: 'main', r: HEAD }, {})).toEqual(['medium']);
  });
});

describe('jobs that share an env by an alias', () => {
  const writer = `      - run: ${y(`echo "X=${HEAD}" >> "$GITHUB_ENV"`)}\n`;
  const doc = (first: 'writer' | 'reader') => {
    const w = `  w:\n    runs-on: x\n    env: *e\n    steps:\n${writer}${co('${{ env.X }}')}`;
    const r = `  r:\n    runs-on: x\n    env: *e\n    steps:\n${co('${{ env.X }}')}`;
    const [a, b] = first === 'writer' ? [w, r] : [r, w];
    return `${head}jobs:\n${a.replace('env: *e', 'env: &e {X: main}')}${b}`;
  };
  it.each(['writer', 'reader'] as const)(
    'only the job that writes the head is critical (%s first)',
    first => {
      const found = pwn(doc(first));
      expect(found.map(f => `${f.job}:${f.severity}`)).toEqual(['w:critical']);
    }
  );
});

describe('a large value placed in many calls of a reusable workflow by an alias', () => {
  const callee = `name: c\non:\n  workflow_call:\n    inputs:\n      t: {type: string}\npermissions: {}\njobs:\n  b:\n    runs-on: x\n    steps:\n${co('${{ inputs.t }}')}`;
  const caller = (value: string) =>
    `${head}x: &b ${y(value)}\njobs:\n` +
    Array.from(
      { length: 49 },
      (_, j) =>
        `  j${j}:\n    uses: ./.github/workflows/c.yml\n    with: { t: *b }\n`
    ).join('');
  const base = 'pull/'.repeat(185_000);
  it.each([
    ['', []],
    [" x['a']", []],
    [' /head', ['critical']],
  ])('the value %j is judged in time, as before', (tail, expected) => {
    const t0 = process.threadCpuUsage();
    const result = auditFiles({
      'c.yml': callee,
      'p.yml': caller(base + tail),
    });
    expect(cpuMsSince(t0)).toBeLessThan(5000);
    expect(
      result.findings
        .filter((f: Finding) => f.rule === 'pwn-request')
        .map((f: Finding) => f.severity)
    ).toEqual(expected);
  });
});

describe('a checkout whose ref and repository are not both the same large value', () => {
  const big = 'pull/'.repeat(185_000) + " GITHUB_ENV x['a']";
  const checkoutOf = (ref: string, repository: string) =>
    `      - uses: actions/checkout@${SHA}\n        with:\n          ref: ${ref}\n          repository: ${repository}\n`;
  const text = (
    ref: (i: number) => string,
    repository: (i: number) => string
  ) =>
    `${head}x: &b ${y(big)}\njobs:\n  j:\n    runs-on: x\n    steps:\n` +
    Array.from({ length: 49 }, (_, i) =>
      checkoutOf(ref(i), repository(i))
    ).join('');
  it.each([
    [
      'the ref is the alias and the repository differs',
      text(
        () => '*b',
        i => y(`o/r${i}`)
      ),
    ],
    [
      'the repository is the alias and the ref differs',
      text(
        i => y(`r${i}`),
        () => '*b'
      ),
    ],
  ])('%s: judged in time, no finding', (_, body) => {
    const t0 = process.threadCpuUsage();
    const found = ruleOf({ 't.yml': body }, 'pwn-request');
    expect(cpuMsSince(t0)).toBeLessThan(5000);
    expect(found).toEqual([]);
  });
});

describe('a large expression placed in many steps by an alias', () => {
  const unit = ' '.repeat(20) + '[';
  const big = (lead: string) =>
    '${{ ' + lead + unit.repeat(Math.floor(900_000 / unit.length)) + ' }}';
  const rule = 'script-injection';
  const timedRule = (files: Record<string, string>) => {
    const t0 = process.threadCpuUsage();
    const found = ruleOf(files, rule);
    expect(cpuMsSince(t0)).toBeLessThan(5000);
    return found.map(f => f.severity);
  };
  const steps = (n: number, step: string) =>
    Array.from({ length: n }, () => step).join('');
  const wfBody = (lead: string, step: string) =>
    `${head}x: &b ${y(big(lead))}\njobs:\n  j:\n    runs-on: x\n    steps:\n${steps(49, step)}`;

  it('in a composite action', () => {
    const action = `name: a\nx: &b ${y(big('x'))}\nruns:\n  using: composite\n  steps:\n${steps(49, '    - shell: bash\n      run: *b\n')}`;
    const caller = `${head}jobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: ./.github/actions/a\n`;
    expect(
      timedRule({ 'c.yml': caller, '.github/actions/a/action.yml': action })
    ).toEqual([]);
  });
  it('in the run of a workflow', () => {
    expect(timedRule({ 't.yml': wfBody('x', '      - run: *b\n') })).toEqual(
      []
    );
  });
  it('in the script of github-script', () => {
    expect(
      timedRule({
        't.yml': wfBody(
          'x',
          `      - uses: actions/github-script@${SHA}\n        with: { script: *b }\n`
        ),
      })
    ).toEqual([]);
  });
  it('in the run of a workflow that a privileged caller calls', () => {
    const callee = `name: c\non:\n  workflow_call:\n    inputs:\n      t: {type: string}\npermissions: {}\nx: &b ${y(big('inputs.t x'))}\njobs:\n  b:\n    runs-on: x\n    steps:\n${steps(49, '      - run: *b\n')}`;
    const caller = `${head}jobs:\n  j:\n    uses: ./.github/workflows/c.yml\n    with: { t: x }\n`;
    expect(timedRule({ 'c.yml': callee, 'p.yml': caller })).toEqual([]);
  });
  it('in two files', () => {
    const body = wfBody('x', '      - run: *b\n');
    expect(timedRule({ 'a.yml': body, 'b.yml': body })).toEqual([]);
  });
  it('a finding is the same as without the alias (an outsider text in the expression)', () => {
    const bad = (n: number) =>
      `${head}x: &b ${y('${{ github.event.issue.title }}')}\njobs:\n  j:\n    runs-on: x\n    steps:\n${steps(n, '      - run: *b\n')}`;
    expect(timedRule({ 't.yml': bad(3) })).toEqual(['high', 'high', 'high']);
  });
});

describe('an index after blanks in an outsider field', () => {
  it.each([
    "github.event.commits ['0'].message",
    'github.event.workflow_run.pull_requests [ 0 ].head.ref',
  ])('%s is high', expr => {
    const text = `name: t\non: issue_comment\npermissions: {}\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: ${y(`echo "\${{ ${expr} }}"`)}\n`;
    expect(
      ruleOf({ 't.yml': text }, 'script-injection').map(f => f.severity)
    ).toEqual(['high']);
  });
});

// @vitest-environment node
/**
 * The trace of the pull request head (cli/lib/workflow-rules.mjs `jobTracer`) reads every value once and every
 * (scope, name) once per job: hostile files finish fast, and what the design accepts is pinned (ADR-0028 section 2).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

const SHA = 'a'.repeat(40);
const HEAD = '${{ github.event.pull_request.head.sha }}';
const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

function audit(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-envhostile-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(wf, name), text);
  return auditDirectory(wf, { public: false });
}
const levels = (files: Record<string, string>, rule: string) =>
  audit(files)
    .findings.filter((f: { rule: string }) => f.rule === rule)
    .map((f: { severity: string }) => f.severity);
const pwn = (text: string) => levels({ 't.yml': text }, 'pwn-request');
const y = (v: unknown) => JSON.stringify(v);
const lines = (n: number, f: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => f(i)).join('');
const checkout = (ref: string, extra = '') =>
  `      - uses: actions/checkout@${SHA}\n${extra}        with:\n          ref: ${y(ref)}\n`;
const head = `name: t\non: pull_request_target\npermissions: {}\n`;
const reads = (names: string[]) => '${{ ' + names.join(' || ') + ' }}';
const SECONDS = 5000;

/** Runs `text` and checks the time (the production thread has 10 s; a gate under load runs several times slower). */
function timed(text: string) {
  const t0 = process.threadCpuUsage();
  const found = pwn(text);
  expect(cpuMsSince(t0)).toBeLessThan(SECONDS);
  return found;
}

describe('hostile files finish in time', () => {
  it('many spellings of one name and 150 checkouts', () => {
    const spell = (i: number) =>
      [...'abcdefghij']
        .map((c, k) => ((i >> k) & 1 ? c.toUpperCase() : c))
        .join('');
    const jenv: Record<string, string> = {};
    for (let j = 0; j < 20; j++)
      jenv[`J${j}`] = reads(
        Array.from({ length: 20 }, (_, k) => `env.${spell(j * 20 + k + 1)}`)
      );
    const ref = reads(Array.from({ length: 20 }, (_, i) => `env.J${i}`));
    const text =
      head +
      `env: ${y({ abcdefghij: 'x'.repeat(400_000) + ' main' })}\njobs:\n  b:\n    runs-on: ubuntu-latest\n    env: ${y(jenv)}\n    steps:\n` +
      lines(150, () => checkout(ref));
    expect(timed(text)).toHaveLength(150);
  });

  it('1500 checkouts after 500 steps that write GITHUB_ENV', () => {
    const jenv = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`J${i}`, 'main'])
    );
    const ref = reads(Array.from({ length: 20 }, (_, i) => `env.J${i}`));
    const runs = lines(
      500,
      () =>
        `      - run: ${y('echo "Q=1" >> $GITHUB_ENV ' + 'x'.repeat(200))}\n`
    );
    const text =
      head +
      `jobs:\n  b:\n    runs-on: ubuntu-latest\n    env: ${y(jenv)}\n    steps:\n${runs}` +
      lines(1500, () => checkout(ref));
    expect(timed(text)).toHaveLength(1500);
  });

  it('3000 checkouts that read a matrix of 450 KB', () => {
    const items = Array.from({ length: 900 }, () => 'x'.repeat(500));
    const text =
      head +
      `jobs:\n  b:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        r: ${y(items)}\n    steps:\n` +
      lines(3000, () => checkout('${{ matrix.r }}'));
    expect(timed(text)).toEqual([]);
  });

  it('3000 checkouts that read a workflow env of 500 KB', () => {
    const text =
      head +
      `env:\n  A: ${y('x'.repeat(500_000) + ' ${{ github.sha }}')}\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n` +
      lines(3000, () => checkout('${{ env.A }}'));
    expect(timed(text)).toEqual([]);
  });

  it('a value of 887 KB that holds many pull/ prefixes', () => {
    const text =
      head +
      `env: ${y({ K: 'pull/'.repeat(177_000) })}\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n` +
      checkout('${{ env.K }}');
    expect(timed(text)).toEqual([]);
  });

  it('20 names of 20 spellings each over a 790 KB value', () => {
    const spell = (n: number) =>
      [...'kkkkkkkkkkkk']
        .map((c, i) => ((n >> i) & 1 ? c.toUpperCase() : c))
        .join('');
    const step: Record<string, string> = {};
    let k = 1;
    for (let i = 0; i < 20; i++)
      step[`A${i}`] = reads(
        Array.from({ length: 20 }, () => `env.${spell(k++)}`)
      );
    const text =
      head +
      `env: ${y({ KKKKKKKKKKKK: 'xxxxx'.repeat(158_000) })}\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n` +
      checkout(
        reads(Array.from({ length: 20 }, (_, i) => `env.A${i}`)),
        `        env: ${y(step)}\n`
      );
    expect(timed(text)).toEqual(['medium']);
  });

  it('150 checkouts over a job env whose 20 names read 20 workflow names', () => {
    const wenv = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`W${i}`, 'main'])
    );
    const jenv = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [
        `J${i}`,
        reads(Array.from({ length: 20 }, (_, k) => `env.W${k}`)),
      ])
    );
    const ref = reads(Array.from({ length: 20 }, (_, i) => `env.J${i}`));
    const text =
      head +
      `env: ${y(wenv)}\njobs:\n  b:\n    runs-on: ubuntu-latest\n    env: ${y(jenv)}\n    steps:\n      - run: ${y('echo "Q=1" >> "$GITHUB_ENV" ' + 'x'.repeat(900_000))}\n` +
      lines(150, () => checkout(ref));
    expect(timed(text)).toHaveLength(150);
  });
});

describe('a writer of $GITHUB_ENV or the outputs in the middle of a job', () => {
  const job = (middle: string, ref: string, env = '') =>
    head +
    `jobs:\n  b:\n    runs-on: ubuntu-latest\n${env}    steps:\n` +
    checkout(ref) +
    middle +
    checkout(ref);
  it('the checkout before is judged without it, the one after with it', () => {
    const text = job(
      `      - run: ${y('echo "J=$(jq .x f)" >> "$GITHUB_ENV"')}\n`,
      '${{ env.J }}',
      `    env: ${y({ J: 'main' })}\n`
    );
    const found = audit({ 't.yml': text }).findings.filter(
      (f: { rule: string }) => f.rule === 'pwn-request'
    );
    expect(found.map((f: { step: number }) => f.step)).toEqual([2]);
  });
  it('the outputs: unknown before, critical after a step that writes the head', () => {
    const text = job(
      `      - id: s\n        run: ${y(`echo "o=${HEAD}" >> "$GITHUB_OUTPUT"`)}\n`,
      '${{ steps.s.outputs.o }}'
    );
    expect(pwn(text)).toEqual(['medium', 'critical']);
  });
});

describe('what the trace reads of a subscript or a name', () => {
  const script = (expr: string) =>
    levels(
      {
        't.yml': `name: t\non: issue_comment\npermissions: {}\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${y(`echo "\${{ ${expr} }}"`)}\n`,
      },
      'script-injection'
    );
  it.each([
    "github.event.commits['0'].message",
    "github.event.pages['1'].page_name",
    "github.event.workflow_run.pull_requests['0'].head.ref",
    'github.event.commits[0].message',
  ])('%s is high', expr => {
    expect(script(expr)).toEqual(['high']);
  });

  const callee = (body: string) => ({
    'caller.yml': `name: c\non: issue_comment\npermissions: {}\njobs:\n  c:\n    uses: ./.github/workflows/callee.yml\n    with:\n      x: \${{ github.event.comment.body }}\n      ${'y'.repeat(101)}: \${{ github.event.comment.body }}\n`,
    'callee.yml': `name: e\non:\n  workflow_call:\n    inputs:\n      x: {type: string}\n      ${'y'.repeat(101)}: {type: string}\npermissions: {}\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${y(body)}\n`,
  });
  it.each([
    [
      '25 blanks in the subscript',
      `echo "\${{ inputs[${' '.repeat(25)}'x'] }}"`,
    ],
    ['mixed quotes', `echo "\${{ inputs['x"] }}"`],
    ['a name of 101 characters', `echo "\${{ inputs['${'y'.repeat(101)}'] }}"`],
  ])('an input read with %s is not ok', (_, body) => {
    const found = levels(callee(body), 'script-injection');
    expect(found.length).toBeGreaterThan(0);
    expect(found).not.toContain('low');
  });

  const names = (n: number) => Array.from({ length: n }, (_, i) => `env.N${i}`);
  it.each([
    [21, ['critical']],
    [50, ['critical']],
    [51, ['medium']],
  ])('%i env names, the last one holds the head', (n, expected) => {
    const env: Record<string, string> = { [`N${n - 1}`]: HEAD };
    for (let i = 0; i < n - 1; i++) env[`N${i}`] = 'main';
    const text =
      head +
      `env: ${y(env)}\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n` +
      checkout(reads(names(n)));
    expect(pwn(text)).toEqual(expected);
  });

  it('more than 50 expressions in one value are unknown', () => {
    const text =
      head +
      `jobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n` +
      checkout(lines(51, () => '${{ github.sha }}'));
    expect(pwn(text)).toEqual(['medium']);
  });

  it('a matrix of more than 1000 nodes is unknown, one nested deeper than 10 too', () => {
    const wide = Array.from({ length: 1100 }, () => 'a');
    const deep = Array.from({ length: 12 }).reduce<unknown>(a => [a], 'a');
    for (const matrix of [{ r: wide }, { r: deep }]) {
      const text =
        head +
        `jobs:\n  b:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix: ${y(matrix)}\n    steps:\n` +
        checkout('${{ matrix.r }}');
      expect(pwn(text)).toEqual(['medium']);
    }
  });

  it('a name with no definition and a write of the head to $GITHUB_ENV is critical', () => {
    const text =
      head +
      `jobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${y(`echo "SHA=${HEAD}" >> "$GITHUB_ENV"`)}\n` +
      checkout('${{ env.SHA }}');
    expect(pwn(text)).toEqual(['critical']);
  });
  it('an unrelated name of the job is critical too (accepted: the whole env may be overwritten)', () => {
    const text =
      head +
      `env: ${y({ BASE: 'main' })}\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${y(`echo "HEAD_SHA=${HEAD}" >> "$GITHUB_ENV"`)}\n` +
      checkout('${{ env.BASE }}');
    expect(pwn(text)).toEqual(['critical']);
  });
  it('a spelling of the step env that differs in case, and a write to $GITHUB_ENV', () => {
    const text =
      head +
      `jobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${y(`echo "R=${HEAD}" >> "$GITHUB_ENV"`)}\n` +
      checkout('${{ env.R }}', `        env: ${y({ r: 'main' })}\n`);
    expect(pwn(text)).toEqual(['critical']);
  });
  it('a matrix is judged as a whole (accepted): the head in another key counts', () => {
    const text =
      head +
      `jobs:\n  b:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix: ${y({ os: ['a'], other: [HEAD] })}\n    steps:\n` +
      checkout('${{ matrix.os }}');
    expect(pwn(text)).toEqual(['critical']);
  });
});

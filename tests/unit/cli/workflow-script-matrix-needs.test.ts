// @vitest-environment node
/**
 * A script that reads `matrix` or `needs.<job>.outputs.<name>` directly (tracked SEC-2, 2026-11-26): the job's matrix is read
 * as it is when an env carries it, and a `needs` output is followed to the value that job sets. An output that reads only
 * `steps` is ok (as a step output read directly in the same job); one that cannot be followed is unknown.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';
import { locator, parseWorkflow } from '../../../cli/lib/workflow-audit.mjs';
import { checkWorkflow } from '../../../cli/lib/workflow-rules.mjs';

const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

type Found = { rule: string; severity: string; file: string };
function audit(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-matrixneeds-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(wf, name), text);
  return auditDirectory(wf, { public: false }).findings as Found[];
}
const injections = (files: Record<string, string>, file = 't.yml') =>
  audit(files)
    .filter(f => f.rule === 'script-injection' && f.file.endsWith(file))
    .map(f => f.severity);
const one = (text: string) => injections({ 't.yml': text });

const COMMENT = '${{ github.event.comment.body }}';
const matrixJob = (values: string, run: string, env = '') =>
  `name: t\non: issue_comment\npermissions: {}\njobs:\n  j:\n    runs-on: x\n    strategy:\n      matrix:\n        t: ${values}\n${env}    steps:\n      - run: ${JSON.stringify(run)}\n`;

describe('a script that reads matrix directly', () => {
  it("an outsider's text in the matrix", () => {
    expect(one(matrixJob(`["${COMMENT}"]`, 'echo "${{ matrix.t }}"'))).toEqual([
      'high',
    ]);
  });

  it('the same as through an env', () => {
    expect(
      one(
        matrixJob(
          `["${COMMENT}"]`,
          'echo "${{ env.M }}"',
          '    env:\n      M: ${{ matrix.t }}\n'
        )
      )
    ).toEqual(['high']);
  });

  it('literal values', () => {
    expect(one(matrixJob('[a, b]', 'echo "${{ matrix.t }}"'))).toEqual([]);
  });

  it('a matrix that is an expression cannot be followed', () => {
    const text = `name: t\non: issue_comment\npermissions: {}\njobs:\n  j:\n    runs-on: x\n    strategy:\n      matrix: \${{ fromJSON(vars.M) }}\n    steps:\n      - run: echo "\${{ matrix.t }}"\n`;
    expect(one(text)).toEqual(['medium']);
  });
});

describe('a reusable workflow whose matrix holds an input', () => {
  const callee = `on:\n  workflow_call:\n    inputs:\n      t:\n        type: string\npermissions: {}\njobs:\n  j:\n    runs-on: x\n    strategy:\n      matrix:\n        t: ["\${{ inputs.t }}"]\n    steps:\n      - run: echo "\${{ matrix.t }}"\n`;
  const caller = (on: string, value: string) =>
    `on: ${on}\npermissions: {}\njobs:\n  c:\n    uses: ./.github/workflows/callee.yml\n    with:\n      t: ${JSON.stringify(value)}\n`;

  it.each([
    ['issues', '${{ github.event.issue.title }}'],
    ['pull_request_target', '${{ github.head_ref }}'],
  ])("a caller on %s passes an outsider's text", (on, value) => {
    expect(
      injections(
        { 'caller.yml': caller(on, value), 'callee.yml': callee },
        'callee.yml'
      )
    ).toEqual(['high']);
  });
});

const needsJobs = (output: string, read: string, extraA = '') =>
  `name: t\non: issue_comment\npermissions: {}\njobs:\n  a:\n    runs-on: x\n${extraA}    outputs:\n      o: ${output}\n    steps:\n      - id: s\n        run: echo\n  b:\n    needs: a\n    runs-on: x\n    steps:\n      - run: ${JSON.stringify(read)}\n`;

describe('a script that reads needs.<job>.outputs.<name> directly', () => {
  it.each([
    ['needs.a.outputs.o'],
    ["needs['a'].outputs['o']"],
    ['NEEDS.a.outputs.o'],
  ])("an output that is an outsider's text, read as %s", read => {
    expect(one(needsJobs(COMMENT, `echo "\${{ ${read} }}"`))).toEqual(['high']);
  });

  it('a push commit message', () => {
    const text = needsJobs(
      '${{ github.event.head_commit.message }}',
      'echo "${{ needs.a.outputs.o }}"'
    ).replace('on: issue_comment', 'on: push');
    expect(one(text)).toEqual(['high']);
  });

  it.each([
    ['${{ steps.s.outputs.v }}'],
    ['${{ fromJSON(steps.s.outputs.v) }}'],
    ['v1'],
    ['${{ github.sha }}'],
  ])('an output of %s is ok', output => {
    expect(one(needsJobs(output, 'echo "${{ needs.a.outputs.o }}"'))).toEqual(
      []
    );
  });

  it('the result of a job is ok', () => {
    expect(one(needsJobs('v1', 'echo "${{ needs.a.result }}"'))).toEqual([]);
  });

  it.each([
    [
      'an output that reads an env',
      '${{ env.V }}',
      'echo "${{ needs.a.outputs.o }}"',
    ],
    [
      'an output that reads needs again',
      '${{ needs.z.outputs.p }}',
      'echo "${{ needs.a.outputs.o }}"',
    ],
    [
      'an output that is not set',
      'v1',
      'echo "${{ needs.a.outputs.missing }}"',
    ],
    ['a job that is not there', 'v1', 'echo "${{ needs.nope.outputs.o }}"'],
    ['a read of needs as a whole', 'v1', 'echo "${{ toJSON(needs) }}"'],
  ])('%s cannot be followed', (_, output, read) => {
    expect(one(needsJobs(output, read))).toEqual(['medium']);
  });

  it('the output of a job that calls a reusable workflow cannot be followed', () => {
    const text = `name: t\non: issue_comment\npermissions: {}\njobs:\n  a:\n    uses: ./.github/workflows/x.yml\n  b:\n    needs: a\n    runs-on: x\n    steps:\n      - run: echo "\${{ needs.a.outputs.o }}"\n`;
    expect(one(text)).toEqual(['medium']);
  });

  it('through an env, as before', () => {
    const text = needsJobs(COMMENT, 'echo "${{ env.N }}"').replace(
      '  b:\n    needs: a\n    runs-on: x\n',
      '  b:\n    needs: a\n    runs-on: x\n    env:\n      N: ${{ needs.a.outputs.o }}\n'
    );
    expect(one(text)).toEqual(['medium']);
  });
});

describe('cost', () => {
  const cpuMs = (start: NodeJS.CpuUsage) => {
    const d = process.threadCpuUsage(start);
    return (d.user + d.system) / 1000;
  };

  it('the same needs output read by many steps', () => {
    const steps = Array.from(
      { length: 2000 },
      () => '      - run: echo "${{ needs.a.outputs.o }}"\n'
    ).join('');
    const text = needsJobs('${{ steps.s.outputs.v }}', 'echo').replace(
      '      - run: "echo"\n',
      `      - run: "echo"\n${steps}`
    );
    const t0 = process.threadCpuUsage();
    expect(one(text)).toEqual([]);
    expect(cpuMs(t0)).toBeLessThan(5000);
  });

  it('one expression that reads many needs outputs', () => {
    const outputs = Array.from(
      { length: 200 },
      (_, k) => `      o${k}: v${k}\n`
    ).join('');
    const read = Array.from(
      { length: 200 },
      (_, k) => `needs.a.outputs.o${k}`
    ).join(', ');
    const text = `name: t\non: issue_comment\npermissions: {}\njobs:\n  a:\n    runs-on: x\n    outputs:\n${outputs}    steps:\n      - run: echo\n  b:\n    needs: a\n    runs-on: x\n    steps:\n      - run: ${JSON.stringify(`echo "\${{ format('{0}', ${read}) }}"`)}\n`;
    const t0 = process.threadCpuUsage();
    // more than 50 outputs in one expression are not followed one by one: unknown
    expect(one(text)).toEqual(['medium']);
    expect(cpuMs(t0)).toBeLessThan(5000);
  });
});

describe('the same parsed workflow checked again with another caller', () => {
  const callee = `on:\n  workflow_call:\n    inputs:\n      t:\n        type: string\npermissions: {}\njobs:\n  a:\n    runs-on: x\n    outputs:\n      o: \${{ inputs.t }}\n    steps:\n      - run: echo\n  b:\n    needs: a\n    runs-on: x\n    steps:\n      - run: echo "\${{ needs.a.outputs.o }}"\n`;
  const parsed = () => {
    const { doc, lineCounter, data } = parseWorkflow(callee);
    return { data, ...locator(doc, lineCounter) };
  };
  const check = (
    { data, loc, isLiteral }: ReturnType<typeof parsed>,
    inherited: unknown
  ) =>
    (
      checkWorkflow({
        file: '.github/workflows/callee.yml',
        data,
        loc,
        locInfo: { isLiteral },
        options: { public: false },
        inherited,
      } as never) as Found[]
    )
      .filter(f => f.rule === 'script-injection')
      .map(f => f.severity);
  const OUTSIDER = { outsider: new Set(['t']) };

  it('is judged as a fresh one, in either order', () => {
    const first = parsed();
    expect(check(first, null)).toEqual([]);
    expect(check(first, OUTSIDER)).toEqual(['high']);
    const second = parsed();
    expect(check(second, OUTSIDER)).toEqual(['high']);
    expect(check(second, null)).toEqual([]);
  });
});

describe('more needs and matrix forms', () => {
  it.each([
    ['a job name in another case', COMMENT, 'echo "${{ needs.A.outputs.o }}"'],
    [
      'an output name in another case',
      COMMENT,
      'echo "${{ needs.a.outputs.O }}"',
    ],
    [
      'the second of two outputs in one expression',
      COMMENT,
      'echo "${{ format(\'{0}{1}\', needs.a.outputs.p, needs.a.outputs.o) }}"',
    ],
    [
      'an env and a needs output in one expression',
      COMMENT,
      'echo "${{ env.X || needs.a.outputs.o }}"',
    ],
  ])('%s is high', (_, output, read) => {
    const text = needsJobs(output, read).replace(
      '      o: ',
      '      p: v1\n      o: '
    );
    expect(one(text)).toEqual(['high']);
  });

  it('the first of two outputs in one expression stops the reading', () => {
    const text = needsJobs(
      COMMENT,
      'echo "${{ format(\'{0}{1}\', needs.a.outputs.o, needs.a.outputs.p) }}"'
    ).replace('      o: ', '      p: v1\n      o: ');
    expect(one(text)).toEqual(['high']);
  });

  it('an output read again by another expression is decided once', () => {
    const text = needsJobs(COMMENT, 'echo').replace(
      '      - run: "echo"\n',
      `      - run: "echo \\"\${{ needs.a.outputs.o }}\\""\n      - run: "echo \\"\${{ needs.a.outputs.o || 'x' }}\\""\n`
    );
    expect(one(text)).toEqual(['high', 'high']);
  });

  it('two steps that read the same output in other texts are both high', () => {
    const text = needsJobs(COMMENT, 'echo "${{ needs.a.outputs.o }}"').replace(
      /(      - run: "echo \\"\$\{\{ needs\.a\.outputs\.o \}\}\\""\n)$/,
      '$1      - run: "echo ${{needs.a.outputs.o}}"\n'
    );
    expect(one(text)).toEqual(['high', 'high']);
  });

  it.each([
    [
      'an output that is a mapping',
      '{ k: v }',
      'echo "${{ needs.a.outputs.o }}"',
    ],
    [
      'two outputs whose names differ only in case',
      'v1\n      O: v2',
      'echo "${{ needs.a.outputs.o }}"',
    ],
    ['a property of the result', 'v1', 'echo "${{ needs.a.result.x }}"'],
  ])('%s cannot be followed', (_, output, read) => {
    expect(one(needsJobs(output, read))).toEqual(['medium']);
  });

  it.each([
    ['echo "${{ github.event.label.name == \'needs-triage\' }}"'],
    ['echo "${{ format(\'needs {0}\', github.sha) }}"'],
  ])('the word needs in a string literal reads nothing: %s', read => {
    expect(one(needsJobs('v1', read))).toEqual([]);
  });

  it('an output whose text says needs outside an expression is ok', () => {
    expect(
      one(needsJobs('this needs review', 'echo "${{ needs.a.outputs.o }}"'))
    ).toEqual([]);
  });

  it("a matrix value that reads an output with an outsider's text", () => {
    const text = needsJobs(COMMENT, 'echo "${{ matrix.t }}"').replace(
      '  b:\n    needs: a\n    runs-on: x\n',
      '  b:\n    needs: a\n    runs-on: x\n    strategy:\n      matrix:\n        t: ["${{ needs.a.outputs.o }}"]\n'
    );
    expect(one(text)).toEqual(['high']);
  });

  it('an env and the matrix in one expression', () => {
    expect(
      one(matrixJob(`["${COMMENT}"]`, 'echo "${{ env.X || matrix.t }}"'))
    ).toEqual(['high']);
  });

  it('a strategy that is an expression cannot be followed', () => {
    const text = `name: t\non: issue_comment\npermissions: {}\njobs:\n  j:\n    runs-on: x\n    strategy: \${{ fromJSON(vars.S) }}\n    steps:\n      - run: echo "\${{ matrix.t }}"\n`;
    expect(one(text)).toEqual(['medium']);
  });

  it('github-script reads needs as a run does', () => {
    const text = needsJobs(COMMENT, 'echo').replace(
      '      - run: "echo"\n',
      '      - uses: actions/github-script@v7\n        with:\n          script: console.log("${{ needs.a.outputs.o }}")\n'
    );
    expect(one(text)).toEqual(['high']);
  });
});

describe('a callee matrix read through an env', () => {
  it("is high when a caller passes an outsider's text", () => {
    const callee = `on:\n  workflow_call:\n    inputs:\n      t:\n        type: string\npermissions: {}\njobs:\n  j:\n    runs-on: x\n    strategy:\n      matrix:\n        t: ["\${{ inputs.t }}"]\n    env:\n      M: \${{ matrix.t }}\n    steps:\n      - run: echo "\${{ env.M }}"\n`;
    const caller = `on: issues\npermissions: {}\njobs:\n  c:\n    uses: ./.github/workflows/callee.yml\n    with:\n      t: \${{ github.event.issue.title }}\n`;
    expect(
      injections({ 'caller.yml': caller, 'callee.yml': callee }, 'callee.yml')
    ).toEqual(['high']);
  });
});

describe('a strategy that is an expression, for a checkout', () => {
  const checkout = (on: string, strategy: string, ref: string) =>
    `name: t\non: ${on}\npermissions: {}\njobs:\n  j:\n    runs-on: x\n    strategy: ${strategy}\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ${ref}\n      - run: npm ci\n`;
  const pwn = (text: string) =>
    audit({ 't.yml': text })
      .filter(f => f.rule === 'pwn-request')
      .map(f => f.severity);

  it.each([
    [
      'pull_request_target',
      '${{ fromJSON(vars.S) }}',
      '${{ matrix.r }}',
      ['medium'],
    ],
    [
      'pull_request_target',
      '${{ fromJSON(format(\'{{"matrix":{{"r":["{0}"]}}}}\', github.event.pull_request.head.sha)) }}',
      '${{ matrix.r }}',
      ['critical'],
    ],
    ['pull_request_target', '${{ fromJSON(vars.S) }}', 'main', []],
    ['push', '${{ fromJSON(vars.S) }}', '${{ matrix.r }}', []],
  ])('on %s with %s and ref %s', (on, strategy, ref, expected) => {
    expect(pwn(checkout(on, strategy, ref))).toEqual(expected);
  });
});

describe('more literal and outputs forms', () => {
  it('the word matrix in a string literal reads nothing', () => {
    expect(
      one(
        matrixJob(
          `["${COMMENT}"]`,
          'echo "${{ format(\'matrix {0}\', github.sha) }}"'
        )
      )
    ).toEqual([]);
  });

  it('outputs that are an expression cannot be followed', () => {
    const text = needsJobs('v1', 'echo "${{ needs.a.outputs.o }}"').replace(
      '    outputs:\n      o: v1\n',
      '    outputs: ${{ fromJSON(vars.X) }}\n'
    );
    expect(one(text)).toEqual(['medium']);
  });
});

// @vitest-environment node
/**
 * An `env.NAME` that a `run` or a github-script reads is followed through the step, job and workflow env to an outsider's
 * text, like the ref of a checkout (cli/lib/workflow-rules.mjs `scriptEnvLevel`, `jobTracer` with `text`): high when an
 * outsider's text reaches it, medium when that cannot be told, nothing for a value that is safe.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';

const SHA = 'a'.repeat(40);
const TITLE = '${{ github.event.pull_request.title }}';
const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

type Finding = { rule: string; severity: string; job: string; step: number };
/** Writes the files into `.github/workflows` and audits them: the errors and every finding. */
function auditAll(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-envscript-'));
  sandboxes.push(dir);
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(dir, '.github/workflows', name), text);
  const r = auditDirectory(join(dir, '.github/workflows'), { public: false });
  return { errors: r.errors ?? [], findings: r.findings as Finding[] };
}
const injections = (found: Finding[]) =>
  found.filter(f => f.rule === 'script-injection');
const audit = (text: string) =>
  injections(auditAll({ 't.yml': text }).findings);
const levels = (text: string) => audit(text).map(f => f.severity);
const y = (v: unknown) => JSON.stringify(v);
const wf = (parts: { root?: string; job?: string; steps: string }) =>
  `name: t\non: pull_request\npermissions: {}\n${parts.root ?? ''}jobs:\n  j:\n    runs-on: ubuntu-latest\n${parts.job ?? ''}    steps:\n${parts.steps}`;
const step = (run: string, env = '') =>
  `      - run: ${y(run)}\n${env ? `        env:\n${env}` : ''}`;
const cpuMsSince = (t0: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(t0);
  return (used.user + used.system) / 1000;
};

describe('env.NAME in a script reaches an outsider text', () => {
  it('step env: high', () => {
    expect(
      levels(
        wf({ steps: step('echo "${{ env.T }}"', `          T: ${y(TITLE)}\n`) })
      )
    ).toEqual(['high']);
  });
  it('job env: high', () => {
    expect(
      levels(
        wf({
          job: `    env:\n      T: ${y(TITLE)}\n`,
          steps: step('echo "${{ env.T }}"'),
        })
      )
    ).toEqual(['high']);
  });
  it('workflow env: high', () => {
    expect(
      levels(
        wf({
          root: `env:\n  T: ${y(TITLE)}\n`,
          steps: step('echo ${{ env.T }}'),
        })
      )
    ).toEqual(['high']);
  });
  it('an issue title and the head ref of a pull request are outsider text too', () => {
    const t = (v: string) =>
      levels(
        wf({ root: `env:\n  T: ${y(v)}\n`, steps: step('echo ${{ env.T }}') })
      );
    expect(t('${{ github.event.issue.title }}')).toEqual(['high']);
    expect(t('${{ github.head_ref }}')).toEqual(['high']);
    expect(t(`prefix ${TITLE} suffix`)).toEqual(['high']);
  });
  it("a name is read in any spelling: env['T'] and a different case", () => {
    const env = `          T: ${y(TITLE)}\n`;
    expect(levels(wf({ steps: step("echo ${{ env['T'] }}", env) }))).toEqual([
      'high',
    ]);
    expect(levels(wf({ steps: step('echo ${{ env.T }}', env) }))).toEqual([
      'high',
    ]);
  });
  it('a value that is safe gives nothing', () => {
    const t = (v: string) =>
      levels(
        wf({ root: `env:\n  T: ${y(v)}\n`, steps: step('echo ${{ env.T }}') })
      );
    expect(t('${{ github.sha }}')).toEqual([]);
    expect(t('constant')).toEqual([]);
    expect(t('${{ github.event.pull_request.head.sha }}')).toEqual([]);
    expect(t('${{ github.event.pull_request.number }}')).toEqual([]);
  });
  it('the inner scope wins: a safe step env over a tainted workflow env', () => {
    expect(
      levels(
        wf({
          root: `env:\n  T: ${y(TITLE)}\n`,
          steps: step('echo ${{ env.T }}', '          T: safe\n'),
        })
      )
    ).toEqual([]);
  });
  it('a chain of env values: one env reads another, in the same or in an outer scope', () => {
    expect(
      levels(
        wf({
          root: `env:\n  A: ${y(TITLE)}\n`,
          job: `    env:\n      B: ${y('x-${{ env.A }}')}\n`,
          steps: step(
            'echo ${{ env.C }}',
            `          C: ${y('${{ env.B }}')}\n`
          ),
        })
      )
    ).toEqual(['high']);
    expect(
      levels(
        wf({
          root: `env:\n  A: constant\n`,
          job: `    env:\n      B: ${y('x-${{ env.A }}')}\n`,
          steps: step('echo ${{ env.B }}'),
        })
      )
    ).toEqual([]);
  });
  it('the script of actions/github-script reads env.NAME the same way', () => {
    const text = wf({
      root: `env:\n  T: ${y(TITLE)}\n`,
      steps: `      - uses: actions/github-script@${SHA}\n        with:\n          script: ${y('console.log("${{ env.T }}")')}\n`,
    });
    expect(levels(text)).toEqual(['high']);
  });
  it('a name that is not set anywhere cannot be followed: medium', () => {
    expect(levels(wf({ steps: step('echo ${{ env.NOPE }}') }))).toEqual([
      'medium',
    ]);
  });
});

describe('env.NAME after a step that may write $GITHUB_ENV', () => {
  it('is medium for a job env that is safe', () => {
    expect(
      levels(
        wf({
          root: `env:\n  T: safe\n`,
          steps:
            step('echo "T=${{ github.sha }}" >> "$GITHUB_ENV"') +
            step('echo ${{ env.T }}'),
        })
      )
    ).toEqual(['medium']);
  });
  it('is high when the writing step carries an outsider text', () => {
    const found = audit(
      wf({
        root: `env:\n  T: safe\n`,
        steps:
          step(`echo "T=${TITLE}" >> "$GITHUB_ENV"`) +
          step('echo ${{ env.T }}'),
      })
    );
    expect(found.map(f => [f.step, f.severity])).toEqual([
      [0, 'high'],
      [1, 'high'],
    ]);
  });
  it('does not reach the env of the step itself, and a step before it is not affected', () => {
    expect(
      levels(
        wf({
          steps:
            step('echo ${{ env.T }}', '          T: safe\n') +
            step('echo "A=b" >> "$GITHUB_ENV"') +
            step('echo ${{ env.T }}', '          T: safe\n'),
        })
      )
    ).toEqual([]);
  });
});

describe('limits are the ones of the checkout trace', () => {
  const names = (n: number) =>
    Array.from({ length: n }, (_, i) => `env.A${i}`).join(', ');
  const consts = (n: number) =>
    Array.from({ length: n }, (_, i) => `      A${i}: c\n`).join('');
  it('a script that reads more than 50 names is unknown, 50 are followed', () => {
    const t = (n: number) =>
      levels(
        wf({
          root: `env:\n${consts(n).replace(/^ {6}/gm, '  ')}`,
          steps: step(`echo \${{ format('x', ${names(n)}) }}`),
        })
      );
    expect(t(50)).toEqual([]);
    expect(t(51)).toEqual(['medium']);
  });
  // the env of a workflow cannot read `env`: a value that reads names is in the env of the job
  it('a value that reads more than 50 names is unknown', () => {
    const value = `\${{ format('x', ${names(60)}) }}`;
    expect(
      levels(
        wf({
          root: `env:\n${consts(60).replace(/^ {6}/gm, '  ')}`,
          job: `    env:\n      T: ${y(value)}\n`,
          steps: step('echo ${{ env.T }}'),
        })
      )
    ).toEqual(['medium']);
  });
  it('an outsider text among the first 50 names of a value is found', () => {
    const rest = consts(60).replace(/^ {6}/gm, '  ');
    const value = `\${{ format('x', env.EVIL, ${names(60)}) }}`;
    expect(
      levels(
        wf({
          root: `env:\n  EVIL: ${y(TITLE)}\n${rest}`,
          job: `    env:\n      T: ${y(value)}\n`,
          steps: step('echo ${{ env.T }}'),
        })
      )
    ).toEqual(['high']);
  });
});

describe('cost', () => {
  const timed = (text: string) => {
    const t0 = process.threadCpuUsage();
    const found = audit(text);
    expect(cpuMsSince(t0)).toBeLessThan(5000);
    return found;
  };
  it('many steps, each with its own env, in a file near 1 MiB', () => {
    const n = 7000;
    const steps = Array.from(
      { length: n },
      (_, i) =>
        `      - run: ${y('echo ${{ env.T }} ${{ env.U }}')}\n        env:\n          T: ${y('${{ env.Z }}')}\n          U: v${i}\n`
    ).join('');
    expect(timed(wf({ root: 'env:\n  Z: z\n', steps }))).toEqual([]);
  });
  it('a job env of many names, each reading a workflow env name', () => {
    const n = 20000;
    const rootEnv = Array.from(
      { length: n },
      (_, i) => `  R${i}: ${y(i === 0 ? TITLE : 'c')}\n`
    ).join('');
    const jobEnv = Array.from(
      { length: n },
      (_, i) => `      J${i}: ${y(`\${{ env.R${i} }}`)}\n`
    ).join('');
    const found = timed(
      wf({
        root: `env:\n${rootEnv}`,
        job: `    env:\n${jobEnv}`,
        steps: step(`echo \${{ env.J0 }} \${{ env.J${n - 1} }}`),
      })
    );
    expect(found.map(f => f.severity)).toEqual(['high']);
  });
  it('many jobs that read the same workflow env', () => {
    const jobs = Array.from(
      { length: 8000 },
      (_, i) =>
        `  j${i}:\n    runs-on: x\n    steps:\n      - run: ${y('echo ${{ env.T }}')}\n`
    ).join('');
    const text = `name: t\non: pull_request\npermissions: {}\nenv:\n  T: ${y(TITLE)}\njobs:\n${jobs}`;
    expect(timed(text)).toHaveLength(8000);
  });
  it('many env names in one step that one script reads', () => {
    const n = 20000;
    const env = Array.from(
      { length: n },
      (_, i) => `          E${i}: v\n`
    ).join('');
    const run = Array.from(
      { length: 4000 },
      (_, i) => `\${{ env.E${i} }}`
    ).join(' ');
    expect(timed(wf({ steps: step(run, env) }))).toEqual([]);
  });
  const namesOf = (prefix: string) =>
    Array.from({ length: 50 }, (_, k) => `env.${prefix}${k}`).join('||');
  it('steps that an alias repeats, each expression read for 50 names of the step env', () => {
    const jobEnv = Array.from(
      { length: 50 },
      (_, k) => `      J${k}: c\n`
    ).join('');
    let steps = '';
    for (let a = 0; a < 25; a++) {
      const script = '${{env.S}}'.repeat(2000) + ` #${a}`;
      steps += `      - run: &r${a} ${y(script)}\n        env: &e${a} { S: ${y(`\${{ ${namesOf('J')} }}`)}, K: v${a} }\n`;
      for (let k = 1; k < 49; k++)
        steps += `      - run: *r${a}\n        env: *e${a}\n`;
    }
    const text = `name: t\non: pull_request\npermissions: {}\njobs:\n  j:\n    runs-on: x\n    env:\n${jobEnv}    steps:\n${steps}`;
    expect(timed(text).length).toBeLessThan(2000);
  });
  it('a step that an alias repeats 25 times, each expression reads 50 names that each read 50', () => {
    const jobEnv = Array.from(
      { length: 50 },
      (_, k) => `      J${k}: a\n`
    ).join('');
    const stepEnv = Array.from(
      { length: 50 },
      (_, k) => `          N${k}: ${y(`\${{ ${namesOf('J')} }}`)}\n`
    ).join('');
    const expr = `\${{ ${namesOf('N')} }} `;
    const run = expr.repeat(Math.floor(900000 / expr.length));
    let text = `on: issues\npermissions: {}\njobs:\n  j0:\n    runs-on: x\n    env:\n${jobEnv}    steps:\n      - &st\n        env:\n${stepEnv}        run: ${y(run)}\n`;
    for (let k = 1; k < 25; k++) text += '      - *st\n';
    timed(text);
  });
  it('a whole step of 1000 expressions of 50 names, repeated by an alias', () => {
    const jobEnv = Array.from(
      { length: 50 },
      (_, k) => `      J${k}: c\n`
    ).join('');
    const value = `\${{ format('x', ${namesOf('J')}) }}`;
    const stepEnv = Array.from(
      { length: 50 },
      (_, k) => `          N${k}: ${y(value)}\n`
    ).join('');
    const expr = `\${{ format('x', ${namesOf('N')}) }}`;
    const run = Array.from({ length: Math.floor(900000 / (expr.length + 1)) })
      .fill(expr)
      .join(' ');
    let text = `name: t\non: pull_request\npermissions: {}\njobs:\n  j:\n    runs-on: x\n    env:\n${jobEnv}    steps:\n      - &s\n        run: ${y(run)}\n        env:\n${stepEnv}`;
    for (let k = 1; k < 50; k++) text += '      - *s\n';
    timed(text);
  });
  it('25 steps that read names that are all different, in a file of about 500 KB', () => {
    let run = '';
    for (let k = 0; run.length < 500000;) {
      const names = Array.from(
        { length: 50 },
        () => `env.v${(k++).toString(36)}`
      );
      run += `\${{ ${names.join('||')} }} `;
    }
    let text = `on: issues\npermissions: {}\njobs:\n  j0:\n    runs-on: x\n    env:\n      A: a\n    steps:\n      - &st\n        env:\n          B: b\n        run: ${y(run)}\n`;
    for (let i = 1; i < 25; i++) text += '      - *st\n';
    timed(text);
  });
});

describe('forms that the first reading missed', () => {
  it('a value of the job env that is a mapping is unknown, and the file is still read', () => {
    const { errors, findings } = auditAll({
      't.yml': wf({
        job: '    env: { T: { toString: x } }\n',
        steps: step(
          'echo "${{ env.T }}" ${{ github.event.pull_request.title }}'
        ),
      }),
    });
    expect(errors).toEqual([]);
    expect(injections(findings).map(f => f.severity)).toEqual(['high']);
    expect(
      levels(
        wf({
          job: '    env: { T: { toString: x } }\n',
          steps: step('echo "${{ env.T }}"'),
        })
      )
    ).toEqual(['medium']);
  });
  it('the matrix of the job is read for an outsider text', () => {
    expect(
      levels(
        wf({
          job: `    strategy:\n      matrix:\n        m: [${y(TITLE)}]\n    env:\n      T: \${{ matrix.m }}\n`,
          steps: step('echo ${{ env.T }}'),
        })
      )
    ).toEqual(['high']);
  });
  it('an input that a privileged caller passes an outsider text reaches the env of the callee', () => {
    const caller = `name: c\non: pull_request_target\npermissions: {}\njobs:\n  c:\n    uses: ./.github/workflows/callee.yml\n    with:\n      title: ${y(TITLE)}\n`;
    const callee = `name: callee\non:\n  workflow_call:\n    inputs:\n      title:\n        type: string\npermissions: {}\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: ${y('echo ${{ env.T }}')}\n        env:\n          T: \${{ inputs.title }}\n`;
    const { findings } = auditAll({
      'caller.yml': caller,
      'callee.yml': callee,
    });
    expect(injections(findings).map(f => f.severity)).toEqual(['high']);
  });
  it('an env of the step that is an expression may define any name: medium', () => {
    expect(
      levels(
        wf({
          root: 'env:\n  X: c\n',
          steps: `      - run: ${y('echo ${{ env.X }}')}\n        env: \${{ fromJSON(vars.E) }}\n`,
        })
      )
    ).toEqual(['medium']);
  });
  it('env read without a name is unknown', () => {
    expect(levels(wf({ steps: step('echo ${{ toJSON(env) }}') }))).toEqual([
      'medium',
    ]);
    expect(levels(wf({ steps: step('echo ${{ env[matrix.k] }}') }))).toEqual([
      'medium',
    ]);
  });
  it('a name in another case than the one that is set is unknown', () => {
    expect(
      levels(wf({ root: 'env:\n  T: c\n', steps: step('echo ${{ env.t }}') }))
    ).toEqual(['medium']);
  });
  it('an expression that reads 60 names is unknown, though all are set', () => {
    const env = Array.from({ length: 60 }, (_, k) => `  A${k}: c\n`).join('');
    const read = Array.from({ length: 60 }, (_, k) => `env.A${k}`).join(', ');
    expect(
      levels(
        wf({
          root: `env:\n${env}`,
          steps: step(`echo \${{ format('x', ${read}) }}`),
        })
      )
    ).toEqual(['medium']);
  });
  it('once a name is an outsider text, the other names of the expression are not needed', () => {
    expect(
      levels(
        wf({
          root: `env:\n  A: ${y(TITLE)}\n  B: c\n`,
          steps: step('echo ${{ env.A || env.B }}'),
        })
      )
    ).toEqual(['high']);
  });
  it('a matrix that holds an outsider text before another value', () => {
    expect(
      levels(
        wf({
          job: `    strategy:\n      matrix:\n        m: [${y(TITLE)}, x]\n        n: [y]\n    env:\n      T: \${{ matrix.m }}\n`,
          steps: step('echo ${{ env.T }}'),
        })
      )
    ).toEqual(['high']);
  });
  it('a name of the step env that two expressions of one script read', () => {
    expect(
      levels(
        wf({
          steps: step(
            "echo ${{ env.A }} ${{ format('{0}', env.A) }}",
            `          A: ${y(TITLE)}\n`
          ),
        })
      )
    ).toEqual(['high']);
  });
  it('the names of one step are not carried to the next', () => {
    const steps =
      step('echo ${{ env.A }}', '          A: ok\n') +
      step('echo ${{ env.A }}', `          A: ${y(TITLE)}\n`);
    expect(audit(wf({ steps })).map(f => [f.step, f.severity])).toEqual([
      [1, 'high'],
    ]);
  });
});

describe('an env value that is not a scalar is read as the text it becomes', () => {
  const HEAD = '${{ github.event.pull_request.head.sha }}';
  const pwn = (text: string) =>
    auditAll({ 't.yml': text }).findings.filter(f => f.rule === 'pwn-request');
  const prt = (parts: { root?: string; job?: string; stepEnv?: string }) =>
    `name: t\non: pull_request_target\npermissions: {}\n${parts.root ?? ''}jobs:\n  j:\n    runs-on: x\n${parts.job ?? ''}    steps:\n      - uses: actions/checkout@${SHA}\n${parts.stepEnv ?? ''}        with:\n          ref: \${{ env.R }}\n`;
  it.each([
    ['workflow', { root: `env:\n  R: [${y(HEAD)}]\n` }],
    ['job', { job: `    env:\n      R: [${y(HEAD)}]\n` }],
    ['step', { stepEnv: `        env:\n          R: [${y(HEAD)}]\n` }],
    ['nested', { root: `env:\n  R: [[${y(HEAD)}]]\n` }],
  ])('a sequence that holds the head in the %s env: critical', (_, parts) => {
    expect(pwn(prt(parts)).map(f => f.severity)).toEqual(['critical']);
  });
  it('a mapping is unknown for a checkout: medium', () => {
    const found = pwn(prt({ root: 'env:\n  R: { a: b }\n' }));
    expect(found.map(f => f.severity)).toEqual(['medium']);
  });
  it('a sequence that holds an outsider text in a script: high', () => {
    expect(
      levels(
        wf({
          root: `env:\n  T: [${y(TITLE)}]\n`,
          steps: step('echo ${{ env.T }}'),
        })
      )
    ).toEqual(['high']);
  });
  it('a mapping whose toString is not a function does not stop the audit', () => {
    const text = prt({ root: 'env:\n  R: { toString: x }\n' });
    const { errors, findings } = auditAll({ 't.yml': text });
    expect(errors).toEqual([]);
    expect(findings.filter(f => f.rule === 'pwn-request')).toHaveLength(1);
  });
});

describe('the memo of an expression result is dropped with the state it was computed in', () => {
  const at = (text: string) => audit(text).map(f => [f.step, f.severity]);
  it('a workflow env name read before and after a step that may write $GITHUB_ENV', () => {
    const steps =
      step('echo ${{ env.R }}') +
      step('echo "R=x" >> "$GITHUB_ENV"') +
      step('echo ${{ env.R }}');
    expect(at(wf({ root: 'env:\n  R: c\n', steps }))).toEqual([[2, 'medium']]);
  });
  it('an aliased step env read before and after a step that writes the output it names', () => {
    const steps =
      `      - run: ${y('echo ${{ env.A }}')}\n        env: &e\n          A: \${{ steps.o.outputs.v }}\n` +
      `      - id: o\n        run: ${y(`echo "v=${TITLE}" >> "$GITHUB_OUTPUT"`)}\n` +
      `      - run: ${y('echo ${{ env.A }}')}\n        env: *e\n`;
    expect(at(wf({ steps }))).toEqual([
      [0, 'medium'],
      [1, 'high'],
      [2, 'high'],
    ]);
  });
  const opaque = `      - run: ${y('echo ${{ env.R }}')}\n        env: \${{ fromJSON(vars.E) }}\n`;
  it('a step without env, then a step whose env is an expression', () => {
    expect(
      at(
        wf({
          job: '    env:\n      R: c\n',
          steps: step('echo ${{ env.R }}') + opaque,
        })
      )
    ).toEqual([[1, 'medium']]);
  });
  it('a step whose env is an expression, then a step without env', () => {
    expect(
      at(
        wf({
          job: '    env:\n      R: c\n',
          steps: opaque + step('echo ${{ env.R }}'),
        })
      )
    ).toEqual([[0, 'medium']]);
  });
  it('steps that an alias repeats, each expression read for 50 names, with a wider margin', () => {
    const namesOf = (prefix: string) =>
      Array.from({ length: 50 }, (_, k) => `env.${prefix}${k}`).join('||');
    const jobEnv = Array.from(
      { length: 50 },
      (_, k) => `      J${k}: c\n`
    ).join('');
    let steps = '';
    for (let a = 0; a < 25; a++) {
      const script = '${{env.S}}'.repeat(3000) + ` #${a}`;
      steps += `      - run: &r${a} ${y(script)}\n        env: &e${a} { S: ${y(`\${{ ${namesOf('J')} }}`)}, K: v${a} }\n`;
      for (let k = 1; k < 49; k++)
        steps += `      - run: *r${a}\n        env: *e${a}\n`;
    }
    const text = `name: t\non: pull_request\npermissions: {}\njobs:\n  j:\n    runs-on: x\n    env:\n${jobEnv}    steps:\n${steps}`;
    const t0 = process.threadCpuUsage();
    const found = audit(text);
    expect(cpuMsSince(t0)).toBeLessThan(5000);
    expect(found.length).toBeLessThan(2000);
  });
});

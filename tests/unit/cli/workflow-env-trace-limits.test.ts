// @vitest-environment node
/**
 * `jobTracer` of cli/lib/workflow-rules.mjs: the work is bounded (hostile env graphs), env names are read by spelling and
 * by scope, subscripts are read like dots, the matrix and `$GITHUB_ENV` are followed, and the run scripts look past
 * 5000 expressions (ADR-0028 section 2).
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
  const dir = mkdtempSync(join(tmpdir(), 'cvr-envlimits-'));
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

type Env = Record<string, string>;
const y = (v: unknown) => JSON.stringify(v);
const envBlock = (indent: string, env?: Env) =>
  env ? `${indent}env: ${y(env)}\n` : '';
/** A pull_request_target workflow whose checkout reads `ref`, with env at the workflow, job and step level. */
function wf(
  ref: string,
  o: {
    root?: Env;
    job?: Env;
    step?: Env;
    matrix?: unknown;
    before?: string;
  } = {}
) {
  return `name: t
on: pull_request_target
permissions: {}
${envBlock('', o.root)}jobs:
  build:
    runs-on: ubuntu-latest
${envBlock('    ', o.job)}${o.matrix === undefined ? '' : `    strategy:\n      matrix: ${y(o.matrix)}\n`}    steps:
${o.before ?? ''}      - uses: actions/checkout@${SHA}
${envBlock('        ', o.step)}        with:
          ref: ${y(ref)}
          persist-credentials: false
`;
}
const pwn = (text: string) => levels({ 't.yml': text }, 'pwn-request');

describe('the trace is bounded', () => {
  const within = (text: string, ms = 5000) => {
    const t0 = process.threadCpuUsage();
    const found = pwn(text);
    expect(cpuMsSince(t0)).toBeLessThan(ms);
    return found;
  };

  it('a name that reads itself 400 times', () => {
    const v = Array(400).fill('env.A').join(' || ');
    expect(within(wf('${{ env.A }}', { root: { A: `\${{ ${v} }}` } }))).toEqual(
      ['medium']
    );
  });

  it('160 names that read each other', () => {
    const env: Env = {};
    for (let i = 0; i < 160; i++)
      env[`V${i}`] =
        '${{ ' +
        Array.from({ length: 160 }, (_, j) => `env.V${j}`).join(' || ') +
        ' }}';
    expect(within(wf('${{ env.V0 }}', { root: env }))).toEqual(['medium']);
  });

  it('three names and a ref of 80 references each', () => {
    const refs = (n: string) =>
      '${{ ' + Array(80).fill(`env.${n}`).join(' || ') + ' }}';
    const env = { A: refs('B'), B: refs('C'), C: refs('A') };
    expect(within(wf(refs('A'), { root: env }))).toEqual(['medium']);
  });

  it('a self reference 2000 times', () => {
    const v = Array(2000).fill('env.K').join(' || ');
    expect(within(wf('${{ env.K }}', { root: { K: `\${{ ${v} }}` } }))).toEqual(
      ['medium']
    );
  });

  it('250 names that each read all the others (300 passes the 1 MiB file limit)', () => {
    const env: Env = {};
    for (let i = 1; i <= 250; i++)
      env[`A${i}`] =
        '${{ ' +
        Array.from({ length: 250 }, (_, j) => `env.A${j + 1}`).join(' || ') +
        ' }}';
    expect(within(wf('${{ env.A1 }}', { root: env }))).toEqual(['medium']);
  });

  it('a head at the end of a chain is still found', () => {
    expect(
      pwn(
        wf('${{ env.A }}', {
          step: { A: '${{ env.B }}' },
          job: { B: '${{ env.C }}' },
          root: { C: HEAD },
        })
      )
    ).toEqual(['critical']);
  });
});

describe('spellings and scopes of env', () => {
  it('(a) a name of another case in the same workflow env', () => {
    expect(pwn(wf('${{ env.r }}', { root: { R: 'main', r: HEAD } }))).toEqual([
      'critical',
    ]);
  });
  it('(b) a step env of another case does not hide the workflow env', () => {
    expect(
      pwn(wf('${{ env.R }}', { step: { r: 'main' }, root: { R: HEAD } }))
    ).toEqual(['critical']);
    expect(
      pwn(wf('${{ env.R }}', { step: { r: 'main' }, job: { R: HEAD } }))
    ).toEqual(['critical']);
  });
  it('(c) two spellings in one map: the exact one is read, the other makes it at least unknown', () => {
    expect(pwn(wf('${{ env.R }}', { root: { r: 'main', R: HEAD } }))).toEqual([
      'critical',
    ]);
    expect(pwn(wf('${{ env.r }}', { root: { r: 'main', R: HEAD } }))).toEqual([
      'medium',
    ]);
  });
  it('a spelling that differs only in case is not followed: unknown', () => {
    expect(pwn(wf('${{ env.r }}', { root: { R: HEAD } }))).toEqual(['medium']);
    expect(pwn(wf('${{ env.R }}', { root: { R: 'main', r: 'x' } }))).toEqual([
      'medium',
    ]);
  });
  it('(d) the same spelling in a nearer scope hides the outer one', () => {
    expect(
      pwn(wf('${{ env.R }}', { step: { R: 'main' }, root: { R: HEAD } }))
    ).toEqual([]);
    expect(
      pwn(wf('${{ env.R }}', { job: { R: 'main' }, root: { R: HEAD } }))
    ).toEqual([]);
    expect(
      pwn(wf('${{ env.R }}', { step: { R: 'main' }, job: { R: HEAD } }))
    ).toEqual([]);
  });
  it('the job env is used when the step has none', () => {
    expect(
      pwn(wf('${{ env.R }}', { job: { R: HEAD }, root: { R: 'main' } }))
    ).toEqual(['critical']);
  });
  it('a value of the step env reads the scopes after it', () => {
    expect(
      pwn(
        wf('${{ env.A }}', {
          step: { A: '${{ env.B }}', B: 'main' },
          job: { B: HEAD },
        })
      )
    ).toEqual(['critical']);
  });
});

describe('subscripts', () => {
  const run = (expr: string, kind = 'checkout') =>
    kind === 'checkout'
      ? pwn(wf(expr))
      : levels(
          {
            't.yml': `name: t
on: issue_comment
permissions: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - run: ${y(`echo "${expr}"`)}
`,
          },
          'script-injection'
        );
  it.each([
    "${{ github['head_ref'] }}",
    "${{ github.event['pull_request'].head.sha }}",
    "${{ github.event.pull_request.head['sha'] }}",
    '${{ github.event["pull_request"]["head"]["sha"] }}',
  ])('%s in a checkout ref is critical', expr => {
    expect(run(expr)).toEqual(['critical']);
  });
  it('the same through an env', () => {
    expect(
      pwn(
        wf('${{ env.R }}', {
          root: { R: "${{ github.event['pull_request']['head']['sha'] }}" },
        })
      )
    ).toEqual(['critical']);
  });
  it("a run reads github.event['issue'].title as high", () => {
    expect(run("${{ github.event['issue'].title }}", 'run')).toEqual(['high']);
  });
  it.each(['${{ github[x] }}', '${{ github.event[format(a)] }}'])(
    'a subscript that is not a literal (%s) is medium',
    expr => {
      expect(run(expr)).toEqual(['medium']);
      expect(run(expr, 'run')).toEqual(['medium']);
    }
  );
});

describe('matrix', () => {
  const ref = '${{ matrix.ref }}';
  it('a head in the matrix is critical', () => {
    expect(pwn(wf(ref, { matrix: { ref: [HEAD] } }))).toEqual(['critical']);
  });
  it('literals only are ok (include too)', () => {
    expect(pwn(wf(ref, { matrix: { ref: ['main', 'dev'] } }))).toEqual([]);
    expect(pwn(wf(ref, { matrix: { include: [{ ref: 'main' }] } }))).toEqual(
      []
    );
  });
  it('fromJSON in the matrix is medium', () => {
    expect(
      pwn(wf(ref, { matrix: '${{ fromJSON(needs.a.outputs.m) }}' }))
    ).toEqual(['medium']);
  });
  it('an expression in the matrix is medium', () => {
    expect(pwn(wf(ref, { matrix: { ref: ['${{ github.sha }}'] } }))).toEqual([
      'medium',
    ]);
  });
});

describe('$GITHUB_ENV', () => {
  const writer = (body: string) => `      - run: ${y(body)}\n`;
  const write = 'echo "PR_SHA=$(jq -r .x f)" >> "$GITHUB_ENV"';
  it('a static name that an earlier step may overwrite is medium', () => {
    expect(
      pwn(
        wf('${{ env.PR_SHA }}', { root: { PR_SHA: '' }, before: writer(write) })
      )
    ).toEqual(['medium']);
  });
  it('an earlier step that writes the head is critical', () => {
    expect(
      pwn(
        wf('${{ env.PR_SHA }}', {
          job: { PR_SHA: '' },
          before: writer(`echo "PR_SHA=${HEAD}" >> "$GITHUB_ENV"`),
        })
      )
    ).toEqual(['critical']);
  });
  it('the env of the checkout step itself is not overwritten', () => {
    expect(
      pwn(
        wf('${{ env.PR_SHA }}', {
          step: { PR_SHA: 'main' },
          before: writer(write),
        })
      )
    ).toEqual([]);
  });
  it('without a write the static value stands', () => {
    expect(pwn(wf('${{ env.PR_SHA }}', { root: { PR_SHA: 'main' } }))).toEqual(
      []
    );
  });
});

describe('words that look like contexts', () => {
  it('a string literal with env or steps is read as a context (accepted)', () => {
    expect(pwn(wf("${{ format('env') }}"))).toEqual(['medium']);
    expect(pwn(wf("${{ format('steps') }}"))).toEqual(['medium']);
  });
});

describe('run scripts past the expressions that are read', () => {
  const script = (body: string) => `name: t
on: issue_comment
permissions: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - run: ${y(body)}
`;
  it('5000 expressions then an outsider text is high', () => {
    const body =
      'echo ' +
      '${{ github.sha }}'.repeat(5000) +
      ' "${{ github.event.issue.title }}"';
    expect(levels({ 't.yml': script(body) }, 'script-injection')).toEqual([
      'high',
    ]);
  });
  it('an expression longer than 2000 characters is read whole', () => {
    const body = `echo \${{ '${'x'.repeat(2100)}' && github.event.issue.title }}`;
    expect(levels({ 't.yml': script(body) }, 'script-injection')).toEqual([
      'high',
    ]);
  });
});

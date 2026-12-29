// @vitest-environment node
/**
 * A local reusable workflow (`uses: ./.github/workflows/x.yml`) runs under the trigger of the workflow that calls it:
 * the CLI judges it with the privileged triggers of its callers (cli/lib/workflow-rules.mjs `reachable`), the secrets
 * they pass and the inputs they set.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  auditDirectory,
  exitCodeFor,
} from '../../../cli/lib/workflow-audit.mjs';
import {
  localReusablePath,
  reachable,
  summaryOf,
} from '../../../cli/lib/workflow-rules.mjs';
import { classifyUses } from '../../../cli/lib/replay-workflow.mjs';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

const SHA = 'a'.repeat(40);
/** What the files of a repository inherit, from the parsed workflows (the test's own graph helper). */
const inheritanceOf = (workflows: Map<string, object>) =>
  reachable(
    new Map([...workflows].map(([path, data]) => [path, summaryOf(data)]))
  );
const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

const callee = (
  on = 'workflow_call',
  ref = '${{ github.event.pull_request.head.sha }}'
) => `name: callee
on: ${on}
permissions: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA}
        with:
          ref: ${ref}
          persist-credentials: false
`;
const caller = (on: string, target: string, extra = '') => `name: caller
on: ${on}
permissions: {}
jobs:
  call:
    uses: ${target}
${extra}`;
const ref = (name: string) => `./.github/workflows/${name}`;

type Result = ReturnType<typeof auditDirectory>;
function audit(files: Record<string, string>, sub = '.github/workflows') {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-reuse-'));
  sandboxes.push(dir);
  const wfDir = join(dir, sub);
  mkdirSync(wfDir, { recursive: true });
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(wfDir, name), text);
  return auditDirectory(wfDir, { public: false });
}
const of = (r: Result, rule: string, file: string) =>
  r.findings.filter(
    (f: { rule: string; file: string }) =>
      f.rule === rule && f.file.endsWith(file)
  );
const pwn = (r: Result, file: string) => of(r, 'pwn-request', file);

describe('reusable workflows inherit the privileged triggers of the caller', () => {
  it('flags the callee that checks out the PR head when the caller is pull_request_target', () => {
    const r = audit({
      'caller.yml': caller('pull_request_target', ref('callee.yml')),
      'callee.yml': callee(),
    });
    expect(pwn(r, 'callee.yml')).toHaveLength(1);
    expect(pwn(r, 'callee.yml')[0]).toMatchObject({ severity: 'critical' });
    expect(pwn(r, 'caller.yml')).toHaveLength(0);
  });

  it('says where the trigger came from', () => {
    const r = audit({
      'caller.yml': caller('pull_request_target', ref('callee.yml')),
      'callee.yml': callee(),
    });
    expect(pwn(r, 'callee.yml')[0].details.join(' ')).toContain(
      'inherited from .github/workflows/caller.yml'
    );
  });

  it('does not flag it when the caller runs on push, or when nobody calls it', () => {
    expect(
      pwn(
        audit({
          'caller.yml': caller('push', ref('callee.yml')),
          'callee.yml': callee(),
        }),
        'callee.yml'
      )
    ).toHaveLength(0);
    expect(pwn(audit({ 'callee.yml': callee() }), 'callee.yml')).toHaveLength(
      0
    );
  });

  it('does not make a workflow without workflow_call inherit', () => {
    const r = audit({
      'caller.yml': caller('pull_request_target', ref('callee.yml')),
      'callee.yml': callee('push'),
    });
    expect(pwn(r, 'callee.yml')).toHaveLength(0);
  });

  it('keeps the key of a finding the file already had on its own', () => {
    const own = audit({ 'callee.yml': callee('pull_request_target') });
    const called = audit({
      'caller.yml': caller('pull_request_target', ref('callee.yml')),
      'callee.yml': callee('[workflow_call, pull_request_target]'),
    });
    const a = pwn(own, 'callee.yml')[0];
    const b = pwn(called, 'callee.yml')[0];
    expect(b.keyParts.slice(2)).toEqual(a.keyParts.slice(2));
    expect(pwn(called, 'callee.yml')).toHaveLength(1);
  });

  it('ends a cycle and a self call without hanging', () => {
    const twoCalls = `name: b
on: workflow_call
permissions: {}
jobs:
  x:
    uses: ${ref('c.yml')}
  y:
    uses: ${ref('a.yml')}
  z:
    uses: ${ref('b.yml')}
`;
    const r = audit({
      'a.yml': caller('pull_request_target', ref('b.yml')),
      'b.yml': twoCalls,
      'c.yml': callee(),
    });
    expect(pwn(r, 'c.yml')).toHaveLength(1);
    expect(r.errors).toEqual([]);
  });

  it('follows a chain of any length: the last callee of ten levels inherits', () => {
    const files: Record<string, string> = {
      'f0.yml': caller('pull_request_target', ref('f1.yml')),
    };
    for (let i = 1; i < 10; i++)
      files[`f${i}.yml`] = caller('workflow_call', ref(`f${i + 1}.yml`));
    files['f10.yml'] = callee();
    expect(pwn(audit(files), 'f10.yml')).toHaveLength(1);
  });

  it.each([
    ['./.github/workflows/../workflows/callee.yml'],
    ['./.github/workflows/./callee.yml'],
    ['./.github//workflows/callee.yml'],
  ])('resolves the reference %s to the file', target => {
    const r = audit({
      'caller.yml': caller('pull_request_target', target),
      'callee.yml': callee(),
    });
    expect(
      pwn(r, 'callee.yml').map((f: { severity: string }) => f.severity)
    ).toEqual(['critical']);
  });

  it('reports a ./ reference that names no workflow that was read, in a privileged workflow only', () => {
    const missing = audit({
      'caller.yml': caller('pull_request_target', ref('nope.yml')),
    });
    const f = pwn(missing, 'caller.yml');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: 'medium', job: 'call', step: null });
    expect(
      pwn(
        audit({ 'caller.yml': caller('push', ref('nope.yml')) }),
        'caller.yml'
      )
    ).toHaveLength(0);
    // a path that leaves the workflows directory
    const out = audit({
      'caller.yml': caller('workflow_run', './.github/workflows/../../x.yml'),
    });
    expect(pwn(out, 'caller.yml')).toHaveLength(1);
  });

  it('treats a caller that does not parse as a missing file (the run ends with an error, exit 2)', () => {
    const r = audit({
      'caller.yml': 'on: [unclosed',
      'other.yml': caller('pull_request_target', ref('callee.yml')),
      'callee.yml': callee(),
    });
    expect(
      r.errors.some(
        (e: string) =>
          e.startsWith('.github/workflows/caller.yml') ||
          e.includes('caller.yml')
      )
    ).toBe(true);
    expect(exitCodeFor(r.findings, r.errors, 'high')).toBe(2);
    // the files that parse are still judged
    expect(pwn(r, 'callee.yml')).toHaveLength(1);
  });

  it('ignores a job-level local action path and a workflow without jobs', () => {
    const r = audit({
      'a.yml': `name: a
on: pull_request_target
permissions: {}
jobs:
  x:
    uses: ./.github/actions/x
`,
      'b.yml': 'name: b\non: workflow_call\n',
    });
    expect(pwn(r, 'a.yml')).toHaveLength(0);
    expect(r.errors).toEqual([]);
  });

  it('does not follow calls when --dir is not the repository .github/workflows', () => {
    const r = audit(
      {
        'caller.yml': caller('pull_request_target', ref('callee.yml')),
        'callee.yml': callee(),
      },
      'other'
    );
    expect(pwn(r, 'callee.yml')).toHaveLength(0);
    expect(pwn(r, 'caller.yml')).toHaveLength(0);
  });
});

describe('secrets of a callee', () => {
  const withSecrets = `name: callee
on: workflow_call
permissions: {}
env:
  TOKEN: \${{ secrets.DEPLOY_TOKEN }}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
`;
  const secretsOf = (r: Result) => of(r, 'secrets-exposure', 'callee.yml');

  it('applies secrets-exposure when a privileged caller passes secrets (inherit or a mapping)', () => {
    for (const extra of [
      '    secrets: inherit\n',
      '    secrets:\n      DEPLOY_TOKEN: ${{ secrets.DEPLOY_TOKEN }}\n',
    ]) {
      const r = audit({
        'caller.yml': caller('pull_request_target', ref('callee.yml'), extra),
        'callee.yml': withSecrets,
      });
      expect(secretsOf(r)).toHaveLength(1);
    }
  });

  it('does not raise it from inheritance when no privileged caller passes secrets', () => {
    const r = audit({
      'caller.yml': caller('pull_request_target', ref('callee.yml')),
      'callee.yml': withSecrets,
    });
    expect(secretsOf(r)).toHaveLength(0);
    const pushCaller = audit({
      'caller.yml': caller('push', ref('callee.yml'), '    secrets: inherit\n'),
      'callee.yml': withSecrets,
    });
    expect(secretsOf(pushCaller)).toHaveLength(0);
  });

  it('keeps the finding of a callee whose own trigger is privileged', () => {
    const r = audit({
      'callee.yml': withSecrets.replace('workflow_call', 'issue_comment'),
    });
    expect(secretsOf(r)).toHaveLength(1);
  });
});

describe('inputs of a callee', () => {
  const viaInput = callee('workflow_call', '${{ inputs.ref }}');
  const withRef = (value: string) => `    with:\n      ref: ${value}\n`;
  const run = (value: string | null, calleeText = viaInput) =>
    audit({
      'caller.yml': caller(
        'pull_request_target',
        ref('callee.yml'),
        value === null ? '' : withRef(value)
      ),
      'callee.yml': calleeText,
    });

  it('is critical when the caller passes the pull request head', () => {
    const f = pwn(
      run('${{ github.event.pull_request.head.sha }}'),
      'callee.yml'
    );
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe('critical');
  });

  it('is medium (cannot trace) when the caller passes some other expression', () => {
    const f = pwn(run('${{ github.event.number }}'), 'callee.yml');
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe('medium');
  });

  it('is silent when the caller passes a literal, or nothing', () => {
    expect(pwn(run('main'), 'callee.yml')).toHaveLength(0);
    expect(pwn(run(null), 'callee.yml')).toHaveLength(0);
  });

  it('follows the head through two calls', () => {
    const middle = `name: m
on: workflow_call
permissions: {}
jobs:
  go:
    uses: ${ref('callee.yml')}
    with:
      ref: \${{ inputs.ref }}
`;
    const r = audit({
      'caller.yml': caller(
        'pull_request_target',
        ref('middle.yml'),
        withRef('${{ github.head_ref }}')
      ),
      'middle.yml': middle,
      'callee.yml': viaInput,
    });
    expect(pwn(r, 'callee.yml')[0]).toMatchObject({ severity: 'critical' });
  });

  it('does not touch a callee of an unprivileged caller', () => {
    const r = audit({
      'caller.yml': caller(
        'push',
        ref('callee.yml'),
        withRef('${{ github.event.number }}')
      ),
      'callee.yml': viaInput,
    });
    expect(pwn(r, 'callee.yml')).toHaveLength(0);
  });

  it('reports script injection through an input: the title is high, an untraceable value medium, a literal none', () => {
    const text = `name: c
on: workflow_call
permissions: {}
jobs:
  b:
    runs-on: ubuntu-latest
    steps:
      - run: echo "\${{ inputs.title }}"
`;
    const level = (value: string) =>
      of(
        audit({
          'caller.yml': caller(
            'pull_request_target',
            ref('callee.yml'),
            `    with:\n      title: ${value}\n`
          ),
          'callee.yml': text,
        }),
        'script-injection',
        'callee.yml'
      ).map((f: { severity: string }) => f.severity);
    expect(level('${{ github.event.pull_request.title }}')).toEqual(['high']);
    expect(level('${{ github.event.number }}')).toEqual(['medium']);
    expect(level('hello')).toEqual([]);
  });
});

describe('reachable', () => {
  const wf = (on: string[], calls: Array<string | [string, object]> = []) => ({
    on,
    jobs: Object.fromEntries(
      calls.map((c, i) => {
        const [name, extra] = typeof c === 'string' ? [c, {}] : c;
        return [`j${i}`, { uses: `./.github/workflows/${name}.yml`, ...extra }];
      })
    ),
  });
  const p = (n: string) => `.github/workflows/${n}.yml`;
  const run = (entries: Array<[string, object]>) =>
    inheritanceOf(new Map(entries.map(([n, d]) => [p(n), d])));

  it('gives a callee of two callers the union of their triggers', () => {
    const m = run([
      ['a', wf(['pull_request_target'], ['c'])],
      ['b', wf(['issue_comment', 'push'], ['c'])],
      ['c', wf(['workflow_call'])],
    ]);
    expect(m.get(p('c'))?.triggers).toEqual([
      'issue_comment',
      'pull_request_target',
    ]);
    expect(m.has(p('a'))).toBe(false);
  });

  it('inherits nothing from unprivileged callers', () => {
    expect(
      run([
        ['a', wf(['push'], ['c'])],
        ['c', wf(['workflow_call'])],
      ]).size
    ).toBe(0);
  });

  it('handles a self call and a ring', () => {
    const m = run([
      ['a', wf(['workflow_run', 'workflow_call'], ['a', 'b'])],
      ['b', wf(['workflow_call'], ['c'])],
      ['c', wf(['workflow_call'], ['b', 'a'])],
    ]);
    expect([...m.keys()].sort()).toEqual([p('a'), p('b'), p('c')]);
    expect(m.get(p('b'))?.triggers).toEqual(['workflow_run']);
  });

  it('ignores external and odd calls and keeps a dynamic ./ one as unresolved', () => {
    const m = inheritanceOf(
      new Map<string, object>([
        [
          p('a'),
          {
            on: 'pull_request_target',
            jobs: {
              x: { uses: 'o/r/.github/workflows/z.yml@main' },
              y: { uses: './.github/workflows/${{ matrix.f }}.yml' },
              w: { uses: 5 },
              v: null,
            },
          },
        ],
      ])
    );
    // only the dynamic ./ reference is kept, as unresolved (fail closed); the others are not calls of a local workflow
    expect([...m.keys()]).toEqual([p('a')]);
    expect(m.get(p('a'))).toMatchObject({ triggers: [], unresolved: ['y'] });
  });

  it('passes secrets only along calls that pass them, from a workflow that has them', () => {
    const m = run([
      ['a', wf(['pull_request_target'], [['b', { secrets: 'inherit' }]])],
      ['b', wf(['workflow_call'], ['c'])],
      ['c', wf(['workflow_call'])],
    ]);
    expect(m.get(p('b'))?.secrets).toBe(true);
    expect(m.get(p('c'))?.secrets).toBe(false);
  });
});

describe('localReusablePath and the replay resolution agree', () => {
  it.each([
    ['./.github/workflows/ci.yml'],
    ['./.github/workflows/ci.yaml'],
    ['./.github/workflows/a-b_c.1.yml'],
    ['./.github/workflows/a/b.yml'],
    ['./.github/workflows/ci.yml@main'],
    ['./.github/actions/x'],
    ['./.github/workflows/'],
    ['./.github/workflows/${{ x }}.yml'],
    ['owner/repo/.github/workflows/ci.yml@v1'],
    ['docker://alpine'],
    [''],
    [42],
    ['./x.yml'],
  ])('%s', value => {
    const replay = classifyUses(value);
    const mine = localReusablePath(value as string);
    if (replay.kind === 'local-reusable') expect(mine).toBe(replay.path);
    else expect(mine).toBeNull();
  });

  it('differs on purpose: a name with other characters, and ./ and .. segments', () => {
    // the App path (WORKFLOW_RE of workflow-scan.ts) accepts any name without a slash; replay's collector does not
    expect(localReusablePath('./.github/workflows/my flow.yml')).toBe(
      '.github/workflows/my flow.yml'
    );
    expect(classifyUses('./.github/workflows/my flow.yml').kind).not.toBe(
      'local-reusable'
    );
    expect(localReusablePath('./.github/workflows/../workflows/c.yml')).toBe(
      '.github/workflows/c.yml'
    );
  });
});

// ---- the classification of the inputs (two levels, read whole), the use sites and the limits ------------------------

const HEAD = '${{ github.event.pull_request.head.sha }}';
const checkoutWith = (
  refExpr: string,
  extraStep = '',
  env = ''
) => `name: callee
on: workflow_call
permissions: {}
jobs:
  build:
    runs-on: ubuntu-latest
${env}    steps:
${extraStep}      - uses: actions/checkout@${SHA}
        with:
          ref: ${refExpr}
          persist-credentials: false
`;
const withs = (entries: Record<string, string>) =>
  `    with:\n${Object.entries(entries)
    .map(([k, v]) => `      ${k}: ${v}`)
    .join('\n')}\n`;
const level = (r: Result, rule = 'pwn-request', file = 'callee.yml') =>
  of(r, rule, file).map((f: { severity: string }) => f.severity);
const run = (calleeText: string, passed: Record<string, string> | null) =>
  audit({
    'caller.yml': caller(
      'pull_request_target',
      ref('callee.yml'),
      passed === null ? '' : withs(passed)
    ),
    'callee.yml': calleeText,
  });

describe('input defaults', () => {
  const withDefault = (def: string) =>
    checkoutWith('${{ inputs.ref }}').replace(
      'on: workflow_call',
      `on:\n  workflow_call:\n    inputs:\n      ref:\n        type: string\n        default: ${def}`
    );
  it.each([
    [HEAD, ['critical']],
    ['${{ github.event.number }}', ['medium']],
    ['main', []],
  ])('a default of %s gives %j when the caller passes nothing', (def, want) => {
    expect(level(run(withDefault(def), null))).toEqual(want);
  });
  it('is merged even when the caller passes the name', () => {
    expect(level(run(withDefault(HEAD), { ref: 'main' }))).toEqual([
      'critical',
    ]);
  });
});

describe('limits of one call', () => {
  it('makes every input of the callee at least unknown past 50 expression entries', () => {
    const many: Record<string, string> = { ref: 'main' };
    for (let i = 0; i < 51; i++) many[`x${i}`] = '${{ github.event.number }}';
    expect(level(run(checkoutWith('${{ inputs.ref }}'), many))).toEqual([
      'medium',
    ]);
    const few = { ...many };
    for (let i = 0; i < 10; i++) delete few[`x${i}`];
    delete few.x40;
    expect(level(run(checkoutWith('${{ inputs.ref }}'), few))).toEqual([]);
  });
  it('reads a value whole: the head after 500 characters is still the head', () => {
    const long = `${'x'.repeat(600)} ${HEAD}`;
    expect(
      level(run(checkoutWith('${{ inputs.ref }}'), { ref: long }))
    ).toEqual(['critical']);
  });
  it('makes an input name over 100 characters medium for the callee', () => {
    expect(
      level(
        run(checkoutWith('${{ inputs.ref }}'), {
          ref: 'main',
          [`n${'x'.repeat(100)}`]: 'v',
        })
      )
    ).toEqual(['medium']);
  });
  it('makes a value with more than 20 references medium', () => {
    const refs = Array.from(
      { length: 21 },
      (_, i) => `\${{ inputs.a${i} }}`
    ).join(' ');
    expect(
      level(
        run(checkoutWith('${{ inputs.ref }}'), { ref: 'main', other: refs })
      )
    ).toEqual(['medium']);
  });
});

describe('names of inputs', () => {
  it('is not case sensitive', () => {
    expect(
      level(run(checkoutWith('${{ inputs.ref }}'), { REF: HEAD }))
    ).toEqual(['critical']);
  });
  it('does not touch the prototype, and an input nobody passes reads as a literal', () => {
    expect(
      level(
        run(
          checkoutWith('${{ inputs.__proto__ }}'),
          Object.fromEntries([['__proto__', HEAD]])
        )
      )
    ).toEqual(['critical']);
    expect(
      level(run(checkoutWith('${{ inputs.constructor }}'), { ref: HEAD }))
    ).toEqual([]);
    expect(level(run(checkoutWith('${{ inputs.toString }}'), null))).toEqual(
      []
    );
  });
});

describe('use sites of an input', () => {
  it.each([
    ["${{ inputs['ref'] }}", { ref: HEAD }, ['critical']],
    ['${{ inputs[matrix.k] }}', { ref: HEAD }, ['critical']],
    ['${{ inputs[matrix.k] }}', { ref: 'main' }, ['medium']],
    ['${{ toJSON(inputs) }}', { ref: HEAD }, ['critical']],
    ['${{ steps.x.outputs.v || inputs.ref }}', { ref: HEAD }, ['critical']],
    ['${{ steps.x.outputs.v || inputs.ref }}', { ref: 'main' }, ['medium']],
    ['${{ inputs.repo }}', { repo: HEAD }, ['critical']],
  ])('%s with %j gives %j', (expr, passed, want) => {
    expect(
      level(
        run(
          checkoutWith(
            expr,
            '      - id: x\n        run: echo "v=1" >> "$GITHUB_OUTPUT"\n'
          ),
          passed
        )
      )
    ).toEqual(want);
  });
  it('follows an input through env', () => {
    const text = checkoutWith(
      '${{ env.R }}',
      '',
      '    env:\n      R: ${{ inputs.ref }}\n'
    );
    expect(level(run(text, { ref: HEAD }))).toEqual(['critical']);
    expect(level(run(text, { ref: 'main' }))).toEqual([]);
  });
});

describe('two hops', () => {
  const middle = `name: m
on: workflow_call
permissions: {}
jobs:
  go:
    uses: ${ref('callee.yml')}
${withs({ ref: '${{ inputs.ref }}' })}`;
  const hops = (passed: string) =>
    audit({
      'caller.yml': caller(
        'pull_request_target',
        ref('middle.yml'),
        withs({ ref: passed })
      ),
      'middle.yml': middle,
      'callee.yml': checkoutWith('${{ inputs.ref }}'),
    });
  it('passes the head through, and a literal stays a literal', () => {
    expect(level(hops(HEAD))).toEqual(['critical']);
    expect(level(hops('main'))).toEqual([]);
  });
});

describe('calls that cannot be resolved', () => {
  it('reports c.yml@main in a privileged workflow as medium', () => {
    const r = audit({
      'caller.yml': caller(
        'pull_request_target',
        './.github/workflows/c.yml@main'
      ),
      'c.yml': callee('workflow_call'),
    });
    expect(level(r, 'pwn-request', 'caller.yml')).toEqual(['medium']);
    expect(level(r, 'pwn-request', 'c.yml')).toEqual([]);
  });
});

describe('inputs of a caller that runs on its own privileged trigger', () => {
  it('has none: a workflow_run caller passing its own input on gives no finding', () => {
    const r = audit({
      'a.yml': `name: a\non: [workflow_run, workflow_call]\npermissions: {}\njobs:\n  go:\n    uses: ${ref('callee.yml')}\n${withs({ ref: '${{ inputs.ref }}' })}`,
      'callee.yml': checkoutWith('${{ inputs.ref }}'),
    });
    expect(level(r)).toEqual([]);
  });
  it('two workflows that call each other on privileged triggers give no finding', () => {
    const wf = (to: string) =>
      `name: w\non: [pull_request_target, workflow_call]\npermissions: {}\njobs:\n  go:\n    uses: ${ref(to)}\n${withs({ ref: '${{ inputs.ref }}' })}`;
    const r = audit({ 'f0.yml': wf('f1.yml'), 'f1.yml': wf('f0.yml') });
    expect(
      r.findings.filter((f: { rule: string }) => f.rule === 'pwn-request')
    ).toEqual([]);
  });
});

describe('the shifting-name ring', () => {
  it('is solved in linear time with the taint on the names it reaches', () => {
    const FILES = 100;
    const NAMES = 250;
    const data = new Map<string, object>();
    const call = (to: number, shift: number) => ({
      uses: `./.github/workflows/f${to}.yml`,
      with: Object.fromEntries(
        Array.from({ length: NAMES }, (_, k) => [
          `a${k}`,
          `\${{ inputs.a${(k + shift) % NAMES} }}`,
        ])
      ),
    });
    data.set('.github/workflows/f0.yml', {
      on: 'pull_request_target',
      jobs: { go: { uses: './.github/workflows/f1.yml', with: { a0: HEAD } } },
    });
    for (let i = 1; i < FILES; i++)
      data.set(`.github/workflows/f${i}.yml`, {
        on: { workflow_call: {} },
        jobs: { go: call(i === FILES - 1 ? 1 : i + 1, 1) },
      });
    expect(JSON.stringify([...data]).length).toBeGreaterThan(650_000);
    const t0 = process.threadCpuUsage();
    const m = inheritanceOf(data);
    expect(cpuMsSince(t0)).toBeLessThan(5000);
    // f1 got a0 = head; f2.a(k) = f1.a(k+1), so a0 of f1 reaches a(NAMES-1) of f2, a(NAMES-2) of f3, ...
    expect(m.get('.github/workflows/f1.yml')?.inputs.get('a0')?.ref).toBe(
      'tainted'
    );
    expect(
      m.get('.github/workflows/f2.yml')?.inputs.get(`a${NAMES - 1}`)?.ref
    ).toBe('tainted');
    expect(
      m.get('.github/workflows/f50.yml')?.inputs.get(`a${NAMES - 49}`)?.ref
    ).toBe('tainted');
  });
});

describe('the names of contexts are not case sensitive', () => {
  it.each([
    ['${{ Inputs.ref }}', ['critical']],
    ['${{ INPUTS.REF }}', ['critical']],
    ["${{ INPUTS['Ref'] }}", ['critical']],
  ])('checkout ref %s with the head gives %j', (expr, want) => {
    expect(level(run(checkoutWith(expr), { ref: HEAD }))).toEqual(want);
  });
  it('reads run: expressions in any case', () => {
    const runWith = (expr: string) =>
      `name: c\non: workflow_call\npermissions: {}\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "${expr}"\n`;
    for (const expr of ['${{ Inputs.t }}', "${{ format('{0}', INPUTS.t) }}"])
      expect(
        level(
          run(runWith(expr), { t: '${{ github.event.pull_request.title }}' }),
          'script-injection'
        )
      ).toEqual(['high']);
  });
  it('follows an input through a middle workflow, env and step outputs in any case', () => {
    const middle = `name: m\non: workflow_call\npermissions: {}\njobs:\n  go:\n    uses: ${ref('callee.yml')}\n${withs({ ref: '${{ Inputs.ref }}' })}`;
    const viaMiddle = audit({
      'caller.yml': caller(
        'pull_request_target',
        ref('middle.yml'),
        withs({ ref: HEAD })
      ),
      'middle.yml': middle,
      'callee.yml': checkoutWith('${{ inputs.ref }}'),
    });
    expect(level(viaMiddle)).toEqual(['critical']);
    const env = (name: string) =>
      checkoutWith(
        `\${{ ${name} }}`,
        '',
        '    env:\n      R: ${{ inputs.ref }}\n'
      );
    expect(level(run(env('ENV.R'), { ref: HEAD }))).toEqual(['critical']);
    const step = checkoutWith(
      '${{ Steps.s.outputs.r }}',
      '      - id: s\n        run: echo "r=1" >> "$GITHUB_OUTPUT"\n'
    );
    expect(level(run(step, { ref: 'main' }))).toEqual(['medium']);
  });
});

describe('values that are not strings', () => {
  it('numbers and booleans are literals, and an input without a default reads as one', () => {
    expect(level(run(checkoutWith('${{ inputs.n }}'), null))).toEqual([]);
    const r = audit({
      'caller.yml': caller(
        'pull_request_target',
        ref('callee.yml'),
        '    with:\n      n: 3\n      flag: true\n'
      ),
      'callee.yml': checkoutWith('${{ inputs.n }}'),
    });
    expect(level(r)).toEqual([]);
  });
  it('a mapping flowing into the checkout ref is medium', () => {
    const r = audit({
      'caller.yml': caller(
        'pull_request_target',
        ref('callee.yml'),
        '    with:\n      ref:\n        k: v\n'
      ),
      'callee.yml': checkoutWith('${{ inputs.ref }}'),
    });
    expect(level(r)).toEqual(['medium']);
  });
});

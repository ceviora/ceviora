// @vitest-environment node
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  auditDirectory,
  formatSarif,
  formatText,
  LIMITS,
  locator,
  main,
  markdownSafe,
  parseArgs,
  parseWorkflow,
  sarifUri,
  toIssues,
} from '../../../cli/lib/workflow-audit.mjs';
import {
  checkCompositeAction,
  checkWorkflow,
  expressionsOf,
  RULES,
  plainTokenLines,
} from '../../../cli/lib/workflow-rules.mjs';
import { findingKey, validateFindings } from '../../../cli/lib/findings.mjs';
import { buildCli } from '../../../scripts/build-cli.mjs';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

const BIN = resolve('cli/bin/ceviora-workflows.mjs');
const sandboxes: string[] = [];
afterAll(() =>
  sandboxes.forEach(d => rmSync(d, { recursive: true, force: true }))
);

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-wf-'));
  sandboxes.push(dir);
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  return dir;
}

type Finding = {
  rule: string;
  severity: string;
  job: string | null;
  step: number | null;
  line: number;
  key: string;
  keyParts: string[];
  details: string[];
};

/** Run the rules on a workflow text. */
function run(
  src: string,
  options: { public?: boolean } = {},
  repo: Record<string, unknown> = {}
): Finding[] {
  const { doc, lineCounter, data } = parseWorkflow(src);
  const { loc, isLiteral } = locator(doc, lineCounter);
  return checkWorkflow({
    file: 'w.yml',
    data,
    loc,
    locInfo: { isLiteral },
    options,
    repo,
  });
}
const rules = (f: Finding[]) => f.map(x => x.rule);
const only = (f: Finding[], rule: string) => f.filter(x => x.rule === rule);

const indent = (text: string, n: number) =>
  text
    .split('\n')
    .map(l => ' '.repeat(n) + l)
    .join('\n');
const wf = (on: string, jobBody: string, top = 'permissions: {}') =>
  `name: t\non: ${on}\n${top}\njobs:\n  build:\n    runs-on: ubuntu-latest\n${indent(jobBody, 4)}\n`;
const SHA = 'a'.repeat(40);
const bomb = () => {
  let src = 'a0: &a0 [x, x, x, x, x, x, x, x, x]\n';
  for (let i = 1; i < 10; i++)
    src += `a${i}: &a${i} [${Array(9)
      .fill(`*a${i - 1}`)
      .join(', ')}]\n`;
  return src;
};

describe('pwn-request', () => {
  const checkout = (ref: string) =>
    `steps:\n  - uses: actions/checkout@${SHA}\n    with:\n      ref: ${ref}\n      persist-credentials: false`;
  it.each([
    ['pull_request_target', '${{ github.event.pull_request.head.sha }}'],
    ['pull_request_target', '${{ github.event.pull_request.head.ref }}'],
    ['pull_request_target', 'refs/pull/${{ github.event.number }}/merge'],
    ['workflow_run', '${{ github.event.workflow_run.head_sha }}'],
    ['pull_request_target', '${{ github.head_ref }}'],
  ])('flags %s with ref %s as critical', (on, ref) => {
    const f = only(run(wf(on, checkout(ref))), 'pwn-request');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: 'critical', job: 'build', step: 0 });
    expect(f[0].keyParts).toEqual(['pwn-request', 'w.yml', 'build', '0']);
  });
  it('flags a script that runs gh pr checkout', () => {
    const f = run(
      wf(
        'pull_request_target',
        'steps:\n  - run: gh pr checkout ${{ github.event.number }}'
      )
    );
    expect(rules(f)).toContain('pwn-request');
  });
  it('does not flag the default checkout (base) or a pull_request workflow', () => {
    expect(
      rules(run(wf('pull_request_target', checkout('main'))))
    ).not.toContain('pwn-request');
    expect(
      rules(
        run(
          wf(
            'pull_request',
            checkout('${{ github.event.pull_request.head.sha }}')
          )
        )
      )
    ).not.toContain('pwn-request');
  });
});

describe('unpinned-action', () => {
  const steps = (uses: string) =>
    `steps:\n  - uses: ${uses}\n    with: {persist-credentials: false}`;
  const unpinned = (uses: string) =>
    only(run(wf('push', steps(uses))), 'unpinned-action');
  it('rates third party actions high and actions/* github/* medium', () => {
    expect(unpinned('some/action@v1')[0].severity).toBe('high');
    expect(unpinned('actions/setup-node@v4')[0].severity).toBe('medium');
    expect(unpinned('github/codeql-action/init@v3')[0].severity).toBe('medium');
  });
  it('treats a missing ref and a short sha as unpinned', () => {
    expect(unpinned('some/action')).toHaveLength(1);
    expect(unpinned(`some/action@${SHA.slice(0, 7)}`)).toHaveLength(1);
  });
  it('accepts a full sha, a local action and a docker digest; flags docker without a digest', () => {
    expect(unpinned(`some/action@${SHA} # v1`)).toHaveLength(0);
    expect(unpinned('./.github/actions/x')).toHaveLength(0);
    expect(unpinned(`docker://alpine@sha256:${'b'.repeat(64)}`)).toHaveLength(
      0
    );
    expect(unpinned('docker://alpine:3.20')).toHaveLength(1);
  });
  it('checks reusable workflow calls', () => {
    const f = run(
      'on: push\npermissions: {}\njobs:\n  call:\n    uses: org/repo/.github/workflows/x.yml@main\n'
    );
    expect(only(f, 'unpinned-action')[0]).toMatchObject({
      severity: 'high',
      job: 'call',
      step: null,
    });
  });
});

describe('permissions', () => {
  it('flags a job with no permissions anywhere (medium)', () => {
    const f = only(
      run('on: push\njobs:\n  a:\n    runs-on: x\n    steps: []\n'),
      'permissions'
    );
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: 'medium', job: 'a' });
  });
  it('flags write-all at the top level and in a job (high)', () => {
    const top = only(
      run(
        'on: push\npermissions: write-all\njobs:\n  a:\n    runs-on: x\n    steps: []\n'
      ),
      'permissions'
    );
    expect(top[0]).toMatchObject({ severity: 'high', job: null });
    const job = only(
      run(
        'on: push\npermissions: {}\njobs:\n  a:\n    permissions: write-all\n    runs-on: x\n    steps: []\n'
      ),
      'permissions'
    );
    expect(job[0]).toMatchObject({ severity: 'high', job: 'a' });
  });
  it('accepts top level permissions, or permissions on every job', () => {
    expect(
      only(
        run(
          'on: push\npermissions: {contents: read}\njobs:\n  a: {runs-on: x, steps: []}\n'
        ),
        'permissions'
      )
    ).toHaveLength(0);
    expect(
      only(
        run(
          'on: push\njobs:\n  a: {runs-on: x, permissions: {contents: read}, steps: []}\n'
        ),
        'permissions'
      )
    ).toHaveLength(0);
  });
});

describe('script-injection', () => {
  const runStep = (script: string) =>
    `steps:\n  - run: |\n${indent(script, 6)}`;
  it.each([
    'github.event.issue.title',
    'github.event.issue.body',
    'github.event.pull_request.title',
    'github.event.pull_request.head.ref',
    'github.event.pull_request.head.label',
    'github.event.comment.body',
    'github.event.review.body',
    'github.event.commits[0].message',
    'github.event.commits.*.message',
    'github.event.head_commit.message',
    'github.event.head_commit.author.email',
    'github.head_ref',
  ])('flags %s in run', expr => {
    const f = only(
      run(wf('issues', runStep(`echo "\${{ ${expr} }}"`))),
      'script-injection'
    );
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe('high');
  });
  it('flags github-script, and points at the line inside a literal block', () => {
    const src = wf(
      'issues',
      `steps:\n  - uses: actions/github-script@${SHA}\n    with:\n      script: |\n        const a = 1;\n        const t = '\${{ github.event.issue.title }}';`
    );
    const f = only(run(src), 'script-injection');
    expect(f).toHaveLength(1);
    expect(src.split('\n')[f[0].line - 1]).toContain(
      'github.event.issue.title'
    );
  });
  it('merges several expressions of one step into one finding', () => {
    const f = only(
      run(
        wf(
          'issues',
          runStep(
            'echo ${{ github.event.issue.title }} ${{ github.event.issue.body }}'
          )
        )
      ),
      'script-injection'
    );
    expect(f).toHaveLength(1);
    expect(f[0].details).toHaveLength(2);
  });
  it('does not flag env indirection, trusted contexts or other values', () => {
    const env =
      'steps:\n  - run: echo "$T"\n    env:\n      T: ${{ github.event.issue.title }}';
    expect(rules(run(wf('issues', env)))).not.toContain('script-injection');
    const trusted = runStep(
      'echo ${{ github.sha }} ${{ github.event.issue.number }} ${{ github.actor }}'
    );
    expect(rules(run(wf('issues', trusted)))).not.toContain('script-injection');
  });
});

describe('secrets-exposure', () => {
  it('flags secrets: inherit', () => {
    const f = only(
      run(
        'on: push\npermissions: {}\njobs:\n  call:\n    uses: ./.github/workflows/x.yml\n    secrets: inherit\n'
      ),
      'secrets-exposure'
    );
    expect(f[0]).toMatchObject({ severity: 'high', job: 'call' });
  });
  it('flags secrets in env of a pull_request_target job (workflow, job and step env)', () => {
    const src =
      'on: pull_request_target\npermissions: {}\nenv:\n  A: ${{ secrets.A }}\njobs:\n  b:\n    runs-on: x\n    env:\n      B: ${{ secrets.B }}\n    steps:\n      - run: echo\n        env:\n          C: ${{ secrets.C }}\n';
    expect(only(run(src), 'secrets-exposure')).toHaveLength(3);
  });
  it('does not flag env secrets on push, GITHUB_TOKEN, or explicit secrets by name', () => {
    const push =
      'on: push\npermissions: {}\njobs:\n  b:\n    runs-on: x\n    env:\n      B: ${{ secrets.B }}\n    steps: []\n';
    expect(rules(run(push))).not.toContain('secrets-exposure');
    const token =
      'on: pull_request_target\npermissions: {}\njobs:\n  b:\n    runs-on: x\n    env:\n      T: ${{ secrets.GITHUB_TOKEN }}\n    steps: []\n';
    expect(rules(run(token))).not.toContain('secrets-exposure');
    const named =
      'on: push\npermissions: {}\njobs:\n  call:\n    uses: ./.github/workflows/x.yml\n    secrets:\n      A: ${{ secrets.A }}\n';
    expect(rules(run(named))).not.toContain('secrets-exposure');
  });
});

describe('checkout-credentials', () => {
  const co = (extra: string) =>
    `steps:\n  - uses: actions/checkout@${SHA}${extra}`;
  const found = (on: string, extra: string) =>
    only(run(wf(on, co(extra))), 'checkout-credentials');
  it('is low normally and high in pull_request_target', () => {
    expect(found('push', '')[0].severity).toBe('low');
    expect(found('pull_request_target', '')[0].severity).toBe('high');
  });
  it('accepts persist-credentials: false (boolean or string)', () => {
    expect(
      found('push', '\n    with:\n      persist-credentials: false')
    ).toHaveLength(0);
    expect(
      found('push', "\n    with:\n      persist-credentials: 'false'")
    ).toHaveLength(0);
  });
  it('flags persist-credentials: true', () => {
    expect(
      found('push', '\n    with:\n      persist-credentials: true')
    ).toHaveLength(1);
  });
});

describe('self-hosted-runner', () => {
  const src = (runsOn: string) =>
    `on: push\npermissions: {}\njobs:\n  a:\n    runs-on: ${runsOn}\n    steps: []\n`;
  it('is medium when visibility is unknown and high with --public', () => {
    expect(
      only(run(src('self-hosted')), 'self-hosted-runner')[0].severity
    ).toBe('medium');
    expect(
      only(
        run(src('[self-hosted, linux]'), { public: true }),
        'self-hosted-runner'
      )[0].severity
    ).toBe('high');
  });
  it('sees self-hosted behind a matrix', () => {
    const m =
      'on: push\npermissions: {}\njobs:\n  a:\n    runs-on: ${{ matrix.os }}\n    strategy:\n      matrix:\n        os: [ubuntu-latest, self-hosted]\n    steps: []\n';
    expect(only(run(m), 'self-hosted-runner')).toHaveLength(1);
  });
  it('does not flag hosted runners', () => {
    expect(
      only(run(src('ubuntu-latest'), { public: true }), 'self-hosted-runner')
    ).toHaveLength(0);
  });
});

describe('pr-target-cache', () => {
  it('flags actions/cache and setup-* cache in pull_request_target', () => {
    const a = wf(
      'pull_request_target',
      `steps:\n  - uses: actions/cache@${SHA}\n    with: {path: x, key: y}`
    );
    const b = wf(
      'pull_request_target',
      `steps:\n  - uses: actions/setup-node@${SHA}\n    with: {cache: pnpm}`
    );
    expect(only(run(a), 'pr-target-cache')).toHaveLength(1);
    expect(only(run(b), 'pr-target-cache')).toHaveLength(1);
  });
  it('does not flag other triggers, or setup-node without cache', () => {
    const push = wf(
      'push',
      `steps:\n  - uses: actions/cache@${SHA}\n    with: {path: x, key: y}`
    );
    const none = wf(
      'pull_request_target',
      `steps:\n  - uses: actions/setup-node@${SHA}\n    with: {node-version: 22}`
    );
    expect(only(run(push), 'pr-target-cache')).toHaveLength(0);
    expect(only(run(none), 'pr-target-cache')).toHaveLength(0);
  });
});

describe('install-scripts', () => {
  const r = (cmd: string, repo = {}, extra = '') =>
    only(
      run(wf('push', `steps:\n  - run: ${cmd}${extra}`), {}, repo),
      'install-scripts'
    );
  it('flags npm ci / install without --ignore-scripts, also in a chain and after a continuation', () => {
    expect(r('npm ci')).toHaveLength(1);
    expect(r('npm install --no-audit')).toHaveLength(1);
    expect(r('cd app && npm ci')).toHaveLength(1);
    expect(r('|\n      npm ci \\\n        --prefer-offline')).toHaveLength(1);
  });
  it('accepts --ignore-scripts, npm_config_ignore_scripts, and unrelated npm commands', () => {
    expect(r('npm ci --ignore-scripts')).toHaveLength(0);
    expect(
      r('npm ci', {}, '\n    env:\n      NPM_CONFIG_IGNORE_SCRIPTS: true')
    ).toHaveLength(0);
    expect(r('npm run build')).toHaveLength(0);
    expect(r('npm ci --ignore-scripts=false')).toHaveLength(1);
  });
  it('flags yarn classic, not yarn berry', () => {
    expect(r('yarn install --frozen-lockfile')).toHaveLength(1);
    expect(r('yarn')).toHaveLength(1);
    expect(r('yarn install --immutable')).toHaveLength(0);
    expect(r('yarn install', { hasYarnrcYml: true })).toHaveLength(0);
    expect(r('yarn install', { packageManager: 'yarn@4.5.0' })).toHaveLength(0);
    expect(r('yarn install --ignore-scripts')).toHaveLength(0);
    expect(r('yarn build')).toHaveLength(0);
  });
  it('skips pnpm 10+ (packageManager or action-setup) and flags older pnpm', () => {
    expect(r('pnpm install', { packageManager: 'pnpm@10.13.1' })).toHaveLength(
      0
    );
    expect(r('pnpm install')).toHaveLength(0); // version unknown: not reported
    expect(r('pnpm install', { packageManager: 'pnpm@9.15.0' })).toHaveLength(
      1
    );
    const withSetup = (v: string) =>
      only(
        run(
          wf(
            'push',
            `steps:\n  - uses: pnpm/action-setup@${SHA}\n    with:\n      version: ${v}\n  - run: pnpm install --frozen-lockfile`
          )
        ),
        'install-scripts'
      );
    expect(withSetup('9')).toHaveLength(1);
    expect(withSetup('10')).toHaveLength(0);
    expect(withSetup('latest')).toHaveLength(0);
  });
});

describe('npmrc-token', () => {
  const tokenValue = ['npm', 'tok', 'en', 'value', '123'].join('_'); // built at run time: not a credential
  it('finds plain tokens by line, never keeping the value', () => {
    const content = `registry=https://r.example/\n//r.example/:_authToken=${tokenValue}\n//x/:_authToken=\${NPM_TOKEN}\n; comment _authToken=abc\n_auth = ${tokenValue}\n`;
    expect(plainTokenLines(content, 'npmrc')).toEqual([2, 5]);
    expect(JSON.stringify(plainTokenLines(content, 'npmrc'))).not.toContain(
      tokenValue
    );
  });
  it('handles .yarnrc.yml', () => {
    const content = `npmAuthToken: "${tokenValue}"\nnpmAuthToken: "\${NPM_TOKEN}"\nnpmAuthIdent: ${tokenValue}\n`;
    expect(plainTokenLines(content, 'yarnrc')).toEqual([1, 3]);
  });
  it('reports file, line and rule, and the token is in no output format', () => {
    const dir = sandbox();
    writeFileSync(
      join(dir, '.github/workflows/a.yml'),
      'on: push\npermissions: {}\njobs:\n  a: {runs-on: x, steps: []}\n'
    );
    writeFileSync(
      join(dir, '.npmrc'),
      `//r.example/:_authToken=${tokenValue}\n`
    );
    const { findings, errors, files } = auditDirectory(
      join(dir, '.github/workflows')
    );
    expect(errors).toEqual([]);
    const f = findings.find((x: Finding) => x.rule === 'npmrc-token');
    expect(f).toMatchObject({ severity: 'high', line: 1 });
    const outputs = [
      JSON.stringify(toIssues(findings)),
      formatSarif(findings),
      formatText(findings, errors, files),
      JSON.stringify(findings),
    ];
    for (const o of outputs) expect(o).not.toContain(tokenValue);
    expect(outputs[0]).toContain('.npmrc');
  });
});

describe('YAML handling', () => {
  it('reads anchors, aliases, flow style and multi-line strings', () => {
    const src = `on: {pull_request_target: {types: [opened]}}
permissions: {}
x-steps: &co
  - uses: actions/checkout@v4
    with: {ref: "\${{ github.event.pull_request.head.sha }}"}
jobs:
  a:
    runs-on: ubuntu-latest
    steps: *co
  b: {runs-on: ubuntu-latest, steps: [{run: "echo hi"}]}
  c:
    runs-on: ubuntu-latest
    steps:
      - run: >-
          echo \${{ github.event.issue.title }}
          done
`;
    const f = run(src);
    expect(only(f, 'pwn-request').map(x => x.job)).toEqual(['a']); // through the alias
    expect(only(f, 'script-injection').map(x => x.job)).toEqual(['c']); // folded scalar
  });
  it('does not take `on:` as a boolean key (YAML 1.2)', () => {
    const f = run(
      wf('pull_request_target', `steps:\n  - uses: actions/checkout@${SHA}`)
    );
    expect(only(f, 'checkout-credentials')[0].severity).toBe('high');
  });
  it('rejects an alias expansion bomb', () => {
    expect(() => parseWorkflow(bomb())).toThrow(/alias/);
  });
  it('does not evaluate merge keys', () => {
    const { data } = parseWorkflow('b: &x {k: 1}\nc:\n  <<: *x\n');
    expect((data as { c: Record<string, unknown> }).c.k).toBeUndefined();
  });
  it('rejects a tag it does not know (exit code 2), instead of guessing', () => {
    expect(() => parseWorkflow('a: !!js/function "function(){}"\n')).toThrow(
      /TAG_RESOLVE_FAILED/
    );
    expect(() => parseWorkflow('a: !mytag value\n')).toThrow(
      /TAG_RESOLVE_FAILED/
    );
  });
  it('rejects duplicate keys, syntax errors and a non-mapping, without quoting the source', () => {
    const secretish = 'SECRET_IN_SOURCE_42';
    for (const src of [
      'a: 1\na: 2\n',
      `a: [${secretish}\n`,
      `- ${secretish}\n`,
      '',
    ]) {
      let message = '';
      try {
        parseWorkflow(src);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain(secretish);
    }
  });
  it('enforces the size limit', () => {
    expect(() => parseWorkflow(`a: ${'x'.repeat(LIMITS.fileBytes)}\n`)).toThrow(
      /larger/
    );
  });
  it('reports the line of a finding', () => {
    const src =
      'on: push\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: some/action@v1\n';
    expect(only(run(src), 'unpinned-action')[0].line).toBe(7);
  });
});

describe('pwn-request variants (privileged workflows)', () => {
  const sev = (f: Finding[]) => only(f, 'pwn-request').map(x => x.severity);

  it('(a) follows ${{ env.X }} from the workflow, job or step env to the pull request head', () => {
    const head = '${{ github.event.pull_request.head.sha }}';
    const src = (where: 'workflow' | 'job' | 'step') => {
      const envBlock = `env:\n  HEAD: ${head}\n`;
      return (
        `on: pull_request_target\npermissions: {}\n${where === 'workflow' ? envBlock : ''}jobs:\n  b:\n    runs-on: x\n` +
        (where === 'job' ? indent(envBlock, 4) + '\n' : '') +
        `    steps:\n      - uses: actions/checkout@${SHA}\n        with:\n          ref: \${{ env.HEAD }}\n          persist-credentials: false\n` +
        (where === 'step' ? indent(envBlock, 8) + '\n' : '') +
        '      - run: make\n'
      );
    };
    for (const where of ['workflow', 'job', 'step'] as const) {
      expect(sev(run(src(where)))).toEqual(['critical']);
    }
  });
  it('(a) is medium when the env cannot be found or a step output is used', () => {
    const co = (ref: string) =>
      `on: pull_request_target\npermissions: {}\njobs:\n  b:\n    runs-on: x\n    steps:\n      - uses: actions/checkout@${SHA}\n        with:\n          ref: ${ref}\n          persist-credentials: false\n`;
    expect(sev(run(co('${{ env.NOWHERE }}')))).toEqual(['medium']);
    expect(sev(run(co('${{ steps.p.outputs.ref }}')))).toEqual(['medium']);
    expect(sev(run(co('${{ needs.a.outputs.ref }}')))).toEqual(['medium']);
  });
  it('(a) knows an env that is not the head, and a step output written from the head', () => {
    const safe = `on: pull_request_target\npermissions: {}\nenv:\n  R: main\njobs:\n  b:\n    runs-on: x\n    steps:\n      - uses: actions/checkout@${SHA}\n        with:\n          ref: \${{ env.R }}\n          persist-credentials: false\n`;
    expect(sev(run(safe))).toEqual([]);
    const out = `on: pull_request_target\npermissions: {}\njobs:\n  b:\n    runs-on: x\n    steps:\n      - id: p\n        run: echo "ref=\${{ github.event.pull_request.head.sha }}" >> $GITHUB_OUTPUT\n      - uses: actions/checkout@${SHA}\n        with:\n          ref: \${{ steps.p.outputs.ref }}\n          persist-credentials: false\n`;
    expect(sev(run(out))).toEqual(['critical']);
  });
  it('(b) workflow_run: a script after download-artifact of the triggering run is high', () => {
    const src = `on:\n  workflow_run:\n    workflows: [CI]\npermissions: {}\njobs:\n  b:\n    runs-on: x\n    steps:\n      - uses: actions/download-artifact@${SHA}\n        with:\n          run-id: \${{ github.event.workflow_run.id }}\n          github-token: \${{ github.token }}\n      - run: bash ./pr/build.sh\n`;
    const f = only(run(src), 'pwn-request');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: 'high', step: 1 });
  });
  it('(b) does not flag the download alone, a download of this run, or other triggers', () => {
    const dl = (on: string, withBlock: string) =>
      `on: ${on}\npermissions: {}\njobs:\n  b:\n    runs-on: x\n    steps:\n      - uses: actions/download-artifact@${SHA}\n${withBlock}      - run: echo done\n`;
    const own = '        with: {name: x}\n';
    const other = '        with: {run-id: 1}\n';
    expect(sev(run(dl('workflow_run', own)))).toEqual([]);
    expect(sev(run(dl('push', other)))).toEqual([]);
    expect(sev(run(dl('workflow_run', other)))).toEqual(['high']);
    const only_dl = `on: workflow_run\npermissions: {}\njobs:\n  b:\n    runs-on: x\n    steps:\n      - uses: actions/download-artifact@${SHA}\n        with: {run-id: 1}\n`;
    expect(sev(run(only_dl))).toEqual([]);
  });
  it('(c) issue_comment: gh pr checkout and a refs/pull/<n>/head checkout are critical', () => {
    const gh = `on: issue_comment\npermissions:\n  contents: write\njobs:\n  b:\n    runs-on: x\n    steps:\n      - run: gh pr checkout \${{ github.event.issue.number }}\n`;
    expect(sev(run(gh))).toEqual(['critical']);
    const ref = `on: issue_comment\npermissions:\n  contents: write\njobs:\n  b:\n    runs-on: x\n    steps:\n      - uses: actions/checkout@${SHA}\n        with:\n          ref: refs/pull/\${{ github.event.issue.number }}/head\n          persist-credentials: false\n`;
    expect(sev(run(ref))).toEqual(['critical']);
    const review = ref.replace('issue_comment', 'pull_request_review_comment');
    expect(sev(run(review))).toEqual(['critical']);
  });
  it('(c) does not flag gh pr checkout in an unprivileged workflow', () => {
    const src = `on: pull_request\npermissions: {}\njobs:\n  b:\n    runs-on: x\n    steps:\n      - run: gh pr checkout 1\n`;
    expect(sev(run(src))).toEqual([]);
  });
  it('(d) git fetch of pull/<n>/head and git checkout of it are critical', () => {
    const src = `on: pull_request_target\npermissions: {}\njobs:\n  b:\n    runs-on: x\n    steps:\n      - run: |\n          git fetch origin pull/\${{ github.event.number }}/head:pr\n          git checkout pr\n`;
    expect(sev(run(src))).toEqual(['critical']);
  });
});

describe('composite actions', () => {
  const action = (steps: string) =>
    `name: x\nruns:\n  using: composite\n  steps:\n${indent(steps, 4)}\n`;
  const check = (src: string) => {
    const { doc, lineCounter, data } = parseWorkflow(src);
    const { loc, isLiteral } = locator(doc, lineCounter);
    return checkCompositeAction({
      file: 'action.yml',
      data,
      loc,
      locInfo: { isLiteral },
    }) as Finding[];
  };
  it('checks unpinned actions and script injection in runs.steps', () => {
    const f = check(
      action(
        '- uses: some/action@v1\n- run: echo "${{ github.event.issue.title }}"\n  shell: bash'
      )
    );
    expect(f.map(x => `${x.rule}:${x.step}`).sort()).toEqual([
      'script-injection:1',
      'unpinned-action:0',
    ]);
    expect(f[0].keyParts.slice(1, 3)).toEqual(['action.yml', '-']);
  });
  it('ignores pinned steps, and actions that are not composite', () => {
    expect(
      check(action(`- uses: some/action@${SHA}\n- run: echo hi\n  shell: bash`))
    ).toEqual([]);
    expect(
      check(
        'runs:\n  using: node20\n  main: index.js\n  steps:\n    - uses: a/b@v1\n'
      )
    ).toEqual([]);
  });
  it('are found in .github/actions and in the root by auditDirectory', () => {
    const dir = sandbox();
    writeFileSync(
      join(dir, '.github/workflows/a.yml'),
      'on: push\npermissions: {}\njobs:\n  a: {runs-on: x, steps: []}\n'
    );
    mkdirSync(join(dir, '.github/actions/setup'), { recursive: true });
    writeFileSync(
      join(dir, '.github/actions/setup/action.yml'),
      action('- uses: some/action@v1')
    );
    writeFileSync(join(dir, 'action.yaml'), action('- uses: other/action@v2'));
    const { findings, errors, files } = auditDirectory(
      join(dir, '.github/workflows')
    );
    expect(errors).toEqual([]);
    expect(files).toBe(3);
    expect(findings.map((f: { file: string }) => f.file).sort()).toEqual([
      expect.stringMatching(/\.github\/actions\/setup\/action\.yml$/),
      expect.stringMatching(/action\.yaml$/),
    ]);
  });
  it('a broken action.yml is an error (exit code 2)', () => {
    const dir = sandbox();
    writeFileSync(
      join(dir, '.github/workflows/a.yml'),
      'on: push\npermissions: {}\njobs:\n  a: {runs-on: x, steps: []}\n'
    );
    writeFileSync(join(dir, 'action.yml'), 'a: [x\n');
    expect(auditDirectory(join(dir, '.github/workflows')).errors).toHaveLength(
      1
    );
  });
});

describe('scan time on hostile input', () => {
  it('expressionsOf is linear on many unclosed ${{', () => {
    const t0 = process.threadCpuUsage();
    expect(expressionsOf('${{ '.repeat(1_000_000))).toEqual([]);
    expect(cpuMsSince(t0)).toBeLessThan(2000);
  });
  it('expressionsOf reads expressions with their line', () => {
    const e = expressionsOf('a ${{ x }}\n\n${{\n y }} ${{ z');
    expect(e).toEqual([
      { expr: 'x', line: 0 },
      { expr: 'y', line: 2 },
    ]);
  });
  it('a workflow of about 1 MB of unclosed ${{ is checked in under 2 seconds', () => {
    const head =
      'on: issues\npermissions: {}\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: |\n          ';
    const src = head + '${{ '.repeat(Math.floor((LIMITS.fileBytes - 400) / 4));
    expect(Buffer.byteLength(src)).toBeLessThan(LIMITS.fileBytes);
    const t0 = process.threadCpuUsage();
    run(src);
    expect(cpuMsSince(t0)).toBeLessThan(2000);
  });
  it('a long git fetch line and many expressions stay fast too', () => {
    const long = `on: pull_request_target\npermissions: {}\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: git fetch ${'x '.repeat(200_000)}\n`;
    const many = `on: issues\npermissions: {}\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: |\n          ${'${{ github.head_ref }} '.repeat(20_000)}\n`;
    const t0 = process.threadCpuUsage();
    run(long);
    expect(only(run(many), 'script-injection')).toHaveLength(1);
    expect(cpuMsSince(t0)).toBeLessThan(2000);
  });
});

describe('more detections', () => {
  const runStep = (expr: string, on = 'issues') =>
    wf(on, `steps:\n  - run: echo "\${{ ${expr} }}"`);
  it('untrusted: toJSON(github.event), workflow_run pull_requests head ref, committer', () => {
    for (const expr of [
      'toJSON(github.event)',
      'toJSON(github.event.issue)',
      'github.event.workflow_run.pull_requests[0].head.ref',
      'github.event.head_commit.committer.name',
      'github.event.commits[0].committer.email',
    ]) {
      expect(only(run(runStep(expr)), 'script-injection'), expr).toHaveLength(
        1
      );
    }
    expect(
      only(run(runStep('toJSON(github.run_id)')), 'script-injection')
    ).toHaveLength(0);
  });
  it('privileged workflows: secrets passed with: and secrets in env for every privileged trigger', () => {
    const withSecret = (on: string) =>
      wf(
        on,
        'steps:\n  - uses: some/action@' +
          SHA +
          '\n    with:\n      token: ${{ secrets.PAT }}'
      );
    expect(
      only(run(withSecret('workflow_run')), 'secrets-exposure')
    ).toHaveLength(1);
    expect(
      only(run(withSecret('issue_comment')), 'secrets-exposure')
    ).toHaveLength(1);
    expect(only(run(withSecret('push')), 'secrets-exposure')).toHaveLength(0);
    const envSecret = (on: string) =>
      wf(on, 'steps:\n  - run: echo\n    env:\n      S: ${{ secrets.S }}');
    for (const on of [
      'workflow_run',
      'issue_comment',
      'pull_request_review_comment',
    ]) {
      expect(only(run(envSecret(on)), 'secrets-exposure')).toHaveLength(1);
    }
    expect(
      only(run(envSecret('pull_request')), 'secrets-exposure')
    ).toHaveLength(0);
  });
  it('runs-on group is medium (also with --public); a hosted runner object is not', () => {
    const g =
      'on: push\npermissions: {}\njobs:\n  a:\n    runs-on:\n      group: big\n    steps: []\n';
    expect(
      only(run(g, { public: true }), 'self-hosted-runner')[0].severity
    ).toBe('medium');
    const hosted = g.replace('group: big', 'labels: ubuntu-latest');
    expect(only(run(hosted), 'self-hosted-runner')).toHaveLength(0);
  });
  it('setup-go caches unless cache: false', () => {
    const goStep = (w: string) =>
      wf(
        'pull_request_target',
        `steps:\n  - uses: actions/setup-go@${SHA}${w}`
      );
    expect(only(run(goStep('')), 'pr-target-cache')).toHaveLength(1);
    expect(
      only(run(goStep('\n    with: {cache: false}')), 'pr-target-cache')
    ).toHaveLength(0);
    expect(
      only(run(goStep('\n    with: {go-version: 1.24}')), 'pr-target-cache')
    ).toHaveLength(1);
  });
  it('the pnpm version is the one of the job that installs', () => {
    const setup = (v: string) =>
      `      - uses: pnpm/action-setup@${SHA}\n        with:\n          version: ${v}\n      - run: pnpm install\n`;
    const src = `on: push\npermissions: {}\njobs:\n  old:\n    runs-on: x\n    steps:\n${setup('9')}  new:\n    runs-on: x\n    steps:\n      - run: pnpm install\n`;
    expect(only(run(src), 'install-scripts').map(f => f.job)).toEqual(['old']);
  });
  it('the default severity of the permissions rule is medium, write-all stays high', () => {
    expect(RULES.permissions.severity).toBe('medium');
    const top = run(
      'on: push\npermissions: write-all\njobs:\n  a: {runs-on: x, steps: []}\n'
    );
    expect(only(top, 'permissions')[0].severity).toBe('high');
  });
});

describe('sarif location', () => {
  it('uses a repository relative, encoded uri with %SRCROOT%', () => {
    expect(sarifUri('.github/workflows/テスト 1.yml')).toBe(
      '.github/workflows/%E3%83%86%E3%82%B9%E3%83%88%201.yml'
    );
    const dir = sandbox();
    writeFileSync(
      join(dir, '.github/workflows/my flow.yml'),
      'on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: some/action@v1\n'
    );
    const { findings } = auditDirectory(join(dir, '.github/workflows'));
    const loc = JSON.parse(formatSarif(findings)).runs[0].results[0]
      .locations[0].physicalLocation.artifactLocation;
    expect(loc).toEqual({
      uri: '.github/workflows/my%20flow.yml',
      uriBaseId: '%SRCROOT%',
    });
  });
});

describe('markdown escaping', () => {
  it('escapes in one pass: no double escaping of the entities it writes', () => {
    expect(markdownSafe('a@b #1 <x> [y]')).toBe(
      'a&#64;b &#35;1 &lt;x&gt; &#91;y&#93;'
    );
    expect(markdownSafe('&')).toBe('&amp;');
    expect(markdownSafe('http://x')).toBe('http:&#47;&#47;x');
  });
});

describe('json output and the issue sync validation', () => {
  it('passes validateFindings(items, "workflows"), with hostile names, many findings and a .npmrc', async () => {
    const dir = sandbox();
    const tokenValue = ['npm', 'tok', 'en', 'value'].join('_');
    writeFileSync(
      join(dir, '.npmrc'),
      `//r.example/:_authToken=${tokenValue}\n`
    );
    const steps = Array.from(
      { length: 30 },
      (_, i) =>
        `      - name: "手順 <b>${i}</b> @octocat"\n        uses: some/a${i}@v1\n`
    ).join('');
    const src = `on: pull_request_target\njobs:\n  "build job #1 日本語":\n    runs-on: self-hosted\n    steps:\n${steps}  ${'j'.repeat(500)}:\n    runs-on: x\n    steps:\n      - run: echo "\${{ github.head_ref }}"\n`;
    writeFileSync(join(dir, '.github/workflows/テスト flow.yml'), src);
    writeFileSync(join(dir, '.github/workflows/b.yml'), src);
    let out = '';
    const code = await main(
      ['--dir', join(dir, '.github/workflows'), '--format', 'json'],
      { out: (s: string) => (out += s), err: () => undefined }
    );
    expect(code).toBe(1);
    const items = JSON.parse(out);
    expect(items.length).toBeGreaterThan(60);
    const checked = validateFindings(items, 'workflows');
    expect(checked).toHaveLength(items.length);
    expect(out).not.toContain(tokenValue);
  });
});

describe('finding keys', () => {
  const KEY_OK = /^[A-Za-z0-9._:@/+=~-]{1,200}$/;
  it('keeps a plain key as it is', () => {
    expect(
      findingKey(['pwn-request', '.github/workflows/a.yml', 'build', '0'])
    ).toBe('pwn-request:.github/workflows/a.yml:build:0');
  });
  it('makes valid, distinct keys from paths with spaces, Japanese and long names', () => {
    const files = [
      '.github/workflows/my flow.yml',
      '.github/workflows/テスト.yml',
      '.github/workflows/試験.yml',
      `.github/workflows/${'x'.repeat(400)}.yml`,
      `.github/workflows/${'x'.repeat(400)}.yaml`,
    ];
    const keys = files.map(f =>
      findingKey(['unpinned-action', f, 'job name', '3'])
    );
    for (const k of keys) expect(k).toMatch(KEY_OK);
    expect(new Set(keys).size).toBe(keys.length); // テスト / 試験 both become `_`: the hash tells them apart
    expect(keys[0]).toMatch(/~[0-9a-f]{16}$/);
    expect(keys[3].length).toBe(200);
  });
  it('findings of files with a Japanese name, a space and a long job id have valid unique keys', () => {
    const dir = sandbox();
    const steps = (names: string[]) =>
      names
        .map((n, i) => `      - name: "${n}"\n        uses: some/a${i}@v1\n`)
        .join('');
    const src =
      'on: push\npermissions: {}\njobs:\n  "build job":\n    runs-on: x\n    steps:\n' +
      steps(['手順 one', '手順 two']) +
      `  ${'j'.repeat(300)}:\n    runs-on: x\n    steps:\n` +
      steps(['x']);
    writeFileSync(join(dir, '.github/workflows/テスト 1.yml'), src);
    writeFileSync(join(dir, '.github/workflows/試験 2.yml'), src);
    const { findings, errors } = auditDirectory(join(dir, '.github/workflows'));
    expect(errors).toEqual([]);
    const keys = findings.map((f: Finding) => f.key);
    expect(keys.length).toBeGreaterThan(4);
    for (const k of keys) expect(k).toMatch(KEY_OK);
    expect(new Set(keys).size).toBe(keys.length);
    expect(toIssues(findings).map((i: { key: string }) => i.key)).toEqual(keys);
  });
});

describe('output', () => {
  const dirWith = (yaml: string) => {
    const dir = sandbox();
    writeFileSync(join(dir, '.github/workflows/a.yml'), yaml);
    return join(dir, '.github/workflows');
  };
  const evil = `on: pull_request_target
permissions: {}
jobs:
  "j<img src=x>@octocat #12 [x](http://e.example)":
    runs-on: ubuntu-latest
    steps:
      - uses: "evil/a<script>@octocat\\u001b[31m@v1"
`;
  it('turns YAML text into inert markdown and plain text', () => {
    const { findings } = auditDirectory(dirWith(evil));
    const issues = toIssues(findings);
    expect(issues.length).toBeGreaterThan(0);
    for (const i of issues) {
      expect(i.source).toBe('workflows');
      for (const text of [i.title, i.body]) {
        expect(text).not.toMatch(/<img|<script/);
        expect(text).not.toMatch(/@octocat/);
        expect(text).not.toMatch(/#12/);
        expect(text).not.toMatch(/\]\(http/);
        expect(text).not.toMatch(/\u001b/);
      }
      expect(i.key).toMatch(/^[A-Za-z0-9._:@/+=~-]{1,200}$/);
    }
    expect(formatText(findings, [], 1)).not.toMatch(/\u001b/);
  });
  it('limits the length of untrusted text', () => {
    expect(markdownSafe('x'.repeat(5000)).length).toBeLessThan(300);
    const long = `on: push\npermissions: {}\njobs:\n  ${'j'.repeat(600)}:\n    runs-on: x\n    steps:\n      - uses: ${'o'.repeat(600)}/a@v1\n`;
    const { findings } = auditDirectory(dirWith(long));
    expect(findings.length).toBeGreaterThan(0);
    for (const i of toIssues(findings)) {
      expect(i.title.length).toBeLessThan(300);
      expect(i.body.length).toBeLessThanOrEqual(LIMITS.bodyChars + 3);
    }
  });
  it('json: items match the issue sync input', () => {
    const src = `on: pull_request_target\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: actions/checkout@${SHA}\n        with: {ref: "\${{ github.event.pull_request.head.sha }}"}\n`;
    const { findings } = auditDirectory(dirWith(src));
    const issues = toIssues(findings);
    const crit = issues.find(
      (i: { severity: string }) => i.severity === 'critical'
    );
    expect(crit).toMatchObject({
      source: 'workflows',
      key: expect.stringMatching(
        /^pwn-request:.*\.github\/workflows\/a\.yml:a:0$/
      ),
      group: 'pwn-request',
    });
    expect(Object.keys(crit).sort()).toEqual([
      'body',
      'group',
      'key',
      'severity',
      'source',
      'title',
    ]);
    expect(new Set(issues.map((i: { key: string }) => i.key)).size).toBe(
      issues.length
    );
  });
  it('sarif: 2.1.0 shape', () => {
    const { findings } = auditDirectory(
      dirWith(
        'on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: some/action@v1\n'
      )
    );
    const sarif = JSON.parse(formatSarif(findings));
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.$schema).toContain('sarif-2.1.0');
    const run0 = sarif.runs[0];
    expect(run0.tool.driver.name).toBe('ceviora-workflows');
    const ids = run0.tool.driver.rules.map((r: { id: string }) => r.id);
    expect(ids).toContain('unpinned-action');
    for (const res of run0.results) {
      expect(ids[res.ruleIndex]).toBe(res.ruleId);
      expect(['error', 'warning', 'note']).toContain(res.level);
      expect(res.locations[0].physicalLocation.artifactLocation.uri).toMatch(
        /\.github\/workflows\/a\.yml$/
      );
      expect(
        res.locations[0].physicalLocation.region.startLine
      ).toBeGreaterThan(0);
    }
    expect(
      run0.results.find(
        (r: { ruleId: string }) => r.ruleId === 'unpinned-action'
      ).level
    ).toBe('error');
  });
});

describe('main (exit codes)', () => {
  const capture = () => {
    const io = { out: '', err: '' };
    return {
      io,
      sinks: {
        out: (s: string) => (io.out += s),
        err: (s: string) => (io.err += s),
      },
    };
  };
  const dirWith = (yaml: string) => {
    const dir = sandbox();
    writeFileSync(join(dir, '.github/workflows/a.yml'), yaml);
    return join(dir, '.github/workflows');
  };
  const clean = `on: push\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@${SHA}\n        with: {persist-credentials: false}\n`;
  const risky =
    'on: push\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: some/action@v1\n';

  it('0 when clean, 1 at the threshold, 0 below it', async () => {
    expect(await main(['--dir', dirWith(clean)], capture().sinks)).toBe(0);
    expect(await main(['--dir', dirWith(risky)], capture().sinks)).toBe(1);
    expect(
      await main(
        ['--dir', dirWith(risky), '--fail-on', 'critical'],
        capture().sinks
      )
    ).toBe(0);
    expect(
      await main(
        ['--dir', dirWith(risky), '--fail-on', 'none'],
        capture().sinks
      )
    ).toBe(0);
  });
  it('2 for broken YAML, an alias bomb, an oversized file, a missing or empty directory, bad options', async () => {
    expect(
      await main(['--dir', dirWith('a: [unclosed\n')], capture().sinks)
    ).toBe(2);
    expect(await main(['--dir', dirWith(bomb())], capture().sinks)).toBe(2);
    expect(
      await main(
        ['--dir', dirWith(`a: ${'x'.repeat(LIMITS.fileBytes)}\n`)],
        capture().sinks
      )
    ).toBe(2);
    expect(
      await main(['--dir', join(sandbox(), 'nope')], capture().sinks)
    ).toBe(2);
    expect(
      await main(
        ['--dir', join(sandbox(), '.github/workflows')],
        capture().sinks
      )
    ).toBe(2);
    expect(await main(['--format', 'xml'], capture().sinks)).toBe(2);
    expect(await main(['--fail-on', 'severe'], capture().sinks)).toBe(2);
    expect(await main(['--bogus'], capture().sinks)).toBe(2);
  });
  it('2 when one file is broken, even next to a finding; json stdout stays a clean document', async () => {
    const dir = sandbox();
    writeFileSync(join(dir, '.github/workflows/a.yml'), risky);
    writeFileSync(join(dir, '.github/workflows/b.yml'), 'a: [unclosed\n');
    const c = capture();
    expect(
      await main(
        ['--dir', join(dir, '.github/workflows'), '--format', 'json'],
        c.sinks
      )
    ).toBe(2);
    expect(Array.isArray(JSON.parse(c.io.out))).toBe(true);
    expect(JSON.parse(c.io.out)).toHaveLength(1);
    expect(c.io.err).toContain('b.yml');
  });
  it('--out writes the report to a file', async () => {
    const dir = dirWith(risky);
    const out = join(dir, '..', 'report.sarif');
    const c = capture();
    expect(
      await main(['--dir', dir, '--format', 'sarif', '--out', out], c.sinks)
    ).toBe(1);
    expect(c.io.out).toBe('');
    expect(JSON.parse(readFileSync(out, 'utf8')).version).toBe('2.1.0');
  });
  it('parseArgs defaults and errors', () => {
    expect(parseArgs([])).toMatchObject({
      dir: '.github/workflows',
      format: 'text',
      failOn: 'high',
      public: false,
      out: null,
    });
    expect(() => parseArgs(['--dir'])).toThrow(/needs a value/);
  });
  it('--public makes self-hosted high (and fails at the default threshold)', async () => {
    const dir = dirWith(
      'on: push\npermissions: {}\njobs:\n  a:\n    runs-on: self-hosted\n    steps: []\n'
    );
    expect(await main(['--dir', dir], capture().sinks)).toBe(0);
    expect(await main(['--dir', dir, '--public'], capture().sinks)).toBe(1);
  });
});

describe('bin and bundle', () => {
  it('the bundle runs from an empty directory with no node_modules, and carries the yaml license', async () => {
    const out = sandbox();
    const file = (await buildCli({ outdir: join(out, 'dist') }))[
      'ceviora-workflows'
    ];
    expect(readFileSync(join(out, 'dist', 'LICENSE.yaml'), 'utf8')).toContain(
      'Eemeli Aro'
    );
    const source = readFileSync(file, 'utf8');
    expect(source).toMatch(/yaml \d+\.\d+\.\d+ \(ISC/);
    expect(source).not.toMatch(/from ['"]yaml['"]/);
    writeFileSync(
      join(out, '.github/workflows/a.yml'),
      'on: push\npermissions: {}\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: some/action@v1\n'
    );
    const res = spawnSync(process.execPath, [file, '--format', 'json'], {
      cwd: out,
      encoding: 'utf8',
    });
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout)[0]).toMatchObject({
      source: 'workflows',
      severity: 'high',
    });
    writeFileSync(join(out, '.github/workflows/b.yml'), 'a: [x\n');
    expect(
      spawnSync(process.execPath, [file], { cwd: out, encoding: 'utf8' }).status
    ).toBe(2);
  });
  it('the bin entry sets the exit code', () => {
    const dir = sandbox();
    writeFileSync(
      join(dir, '.github/workflows/a.yml'),
      'on: push\npermissions: {}\njobs:\n  a: {runs-on: x, steps: []}\n'
    );
    expect(
      spawnSync(process.execPath, [BIN], { cwd: dir, encoding: 'utf8' }).status
    ).toBe(0);
    expect(
      spawnSync(process.execPath, [BIN, '--dir', 'missing'], {
        cwd: dir,
        encoding: 'utf8',
      }).status
    ).toBe(2);
  });
});

// @vitest-environment node
/** The App path judges a local reusable workflow with the privileged triggers of its callers, as the CLI does. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  auditDirectory,
  checkFiles,
  exitCodeFor,
} from '../../../cli/lib/workflow-audit.mjs';
import { findingKey } from '../../../cli/lib/findings.mjs';
import { scanWorkflowFiles } from '@/app/lib/github-app/workflow-scan-core.mjs';
import {
  scanWorkflowsIsolated,
  type PlannedFile,
} from '@/app/lib/github-app/workflow-scan';

const SHA = 'a'.repeat(40);
const callee = (
  ref = '${{ github.event.pull_request.head.sha }}'
) => `name: callee
on: workflow_call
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
const caller = (
  on: string,
  target = './.github/workflows/callee.yml',
  extra = ''
) => `name: caller
on: ${on}
permissions: {}
jobs:
  call:
    uses: ${target}
${extra}`;
const file = (
  name: string,
  text: string,
  kind: 'workflow' | 'action' = 'workflow'
) => ({
  path: kind === 'workflow' ? `.github/workflows/${name}` : name,
  kind,
  text,
});
type Files = ReturnType<typeof file>[];
const scan = (files: Files) =>
  scanWorkflowFiles({ files, isPrivate: true, hasYarnrcYml: false });
const find = (r: ReturnType<typeof scan>, rule: string, name: string) =>
  r.findings.filter(
    f => f.rule === rule && f.path === `.github/workflows/${name}`
  );
const pwn = (r: ReturnType<typeof scan>, name: string) =>
  find(r, 'pwn-request', name);

const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

describe('the scan of reusable workflows', () => {
  it('flags the callee of a pull_request_target caller, whatever the order of the files', () => {
    const files = [
      file('caller.yml', caller('pull_request_target')),
      file('callee.yml', callee()),
    ];
    for (const list of [files, [...files].reverse()]) {
      const r = scan(list);
      expect(pwn(r, 'callee.yml')).toHaveLength(1);
      expect(r.files.every(f => f.ok)).toBe(true);
    }
  });

  it('does not flag it for a push caller', () => {
    expect(
      pwn(
        scan([
          file('callee.yml', callee()),
          file('caller.yml', caller('push')),
        ]),
        'callee.yml'
      )
    ).toHaveLength(0);
  });

  it('flags a callee reached by two callers and through a cycle once', () => {
    const b = `name: b
on: workflow_call
permissions: {}
jobs:
  x:
    uses: ./.github/workflows/callee.yml
  y:
    uses: ./.github/workflows/a.yml
`;
    const r = scan([
      file('a.yml', caller('pull_request_target', './.github/workflows/b.yml')),
      file('b.yml', b),
      file('c.yml', caller('workflow_run', './.github/workflows/b.yml')),
      file('callee.yml', callee()),
    ]);
    expect(r.files.every(f => f.ok)).toBe(true);
    expect(pwn(r, 'callee.yml')).toHaveLength(1);
  });

  it('follows ten levels, and resolves ./ and .. in a reference', () => {
    const files: Files = [
      file(
        'f0.yml',
        caller('pull_request_target', './.github/workflows/f1.yml')
      ),
    ];
    for (let i = 1; i < 10; i++)
      files.push(
        file(
          `f${i}.yml`,
          caller(
            'workflow_call',
            `./.github/workflows/../workflows/./f${i + 1}.yml`
          )
        )
      );
    files.push(file('f10.yml', callee()));
    expect(pwn(scan(files), 'f10.yml')).toHaveLength(1);
  });

  it('reports a ./ reference to a workflow that was not read, in a privileged workflow', () => {
    const r = scan([
      file(
        'caller.yml',
        caller('pull_request_target', './.github/workflows/nope.yml')
      ),
    ]);
    expect(pwn(r, 'caller.yml')).toMatchObject([{ severity: 'medium' }]);
  });

  it('traces an input the caller sets to the pull request head, and fails closed on one it cannot trace', () => {
    const run = (value: string) =>
      scan([
        file(
          'caller.yml',
          caller(
            'pull_request_target',
            './.github/workflows/callee.yml',
            `    with:\n      ref: ${value}\n`
          )
        ),
        file('callee.yml', callee('${{ inputs.ref }}')),
      ]);
    expect(
      pwn(run('${{ github.event.pull_request.head.sha }}'), 'callee.yml')
    ).toMatchObject([{ severity: 'critical' }]);
    expect(pwn(run('${{ github.event.number }}'), 'callee.yml')).toMatchObject([
      { severity: 'medium' },
    ]);
    expect(pwn(run('main'), 'callee.yml')).toHaveLength(0);
  });

  it('does not run secrets-exposure on the server (it is skipped here, as before)', () => {
    const text = `name: c\non: workflow_call\npermissions: {}\nenv:\n  T: \${{ secrets.X }}\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n`;
    const r = scan([
      file(
        'caller.yml',
        caller('pull_request_target', undefined, '    secrets: inherit\n')
      ),
      file('callee.yml', text),
    ]);
    expect(find(r, 'secrets-exposure', 'callee.yml')).toHaveLength(0);
  });

  it('keeps going with a composite action and an unparsable caller among the files', () => {
    const r = scan([
      file('broken.yml', 'on: [unclosed'),
      file('caller.yml', caller('pull_request_target')),
      file('callee.yml', callee()),
      file(
        '.github/actions/x/action.yml',
        'name: x\nruns:\n  using: composite\n  steps:\n    - run: echo\n',
        'action'
      ),
    ]);
    expect(r.files.find(f => f.path.endsWith('broken.yml'))?.ok).toBe(false);
    expect(r.files.find(f => f.path.endsWith('action.yml'))?.ok).toBe(true);
    expect(pwn(r, 'callee.yml')).toHaveLength(1);
    // the callee is named as callable; the action and the broken file are not claimed to be checked callees
    expect(r.callable).toEqual(['.github/workflows/callee.yml']);
  });

  it('gives the same findings and keys as the CLI', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cvr-reuse-scan-'));
    sandboxes.push(dir);
    const files = [
      file('caller.yml', caller('pull_request_target')),
      file('callee.yml', callee()),
      file(
        'other.yml',
        caller('pull_request_target', './.github/workflows/nope.yml')
      ),
    ];
    for (const f of files) {
      mkdirSync(dirname(join(dir, f.path)), { recursive: true });
      writeFileSync(join(dir, f.path), f.text);
    }
    const cli = auditDirectory(join(dir, '.github', 'workflows'), {
      public: false,
    }).findings as Array<{
      rule: string;
      repoPath: string;
      job: string | null;
      step: number | null;
    }>;
    const wanted = cli
      .filter(f => f.rule !== 'secrets-exposure')
      .map(f =>
        findingKey([f.rule, f.repoPath, f.job ?? '-', String(f.step ?? '-')])
      )
      .sort();
    expect(wanted.length).toBe(2);
    expect(
      scan(files)
        .findings.map(f => f.key)
        .sort()
    ).toEqual(wanted);
  });
});

describe('a realistic repository through the thread', () => {
  it('reads 100 files of about 8 MiB in total and ends ok within the production limits', async () => {
    const step = (i: number) => `  test${i}:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA}
        with:
          persist-credentials: false
      - uses: actions/setup-node@${'c'.repeat(40)}
        with:
          node-version: 22
      - run: pnpm install --frozen-lockfile --ignore-scripts
      - run: pnpm test -- --shard ${i}
        env:
          CI: "true"
`;
    const body = (n: number) => {
      let t =
        'name: ci\non:\n  pull_request:\n  push:\n    branches: [main]\npermissions:\n  contents: read\njobs:\n';
      for (let i = 0; t.length < 80_000; i++) t += step(i + n);
      return t;
    };
    const files: Array<PlannedFile & { text: string }> = Array.from(
      { length: 100 },
      (_, i) => ({
        path: `.github/workflows/f${i}.yml`,
        sha: i.toString(16).padStart(40, '0'),
        kind: 'workflow' as const,
        text: body(i),
      })
    );
    const total = files.reduce((a, f) => a + f.text.length, 0);
    expect(total).toBeGreaterThan(7.5 * 1024 * 1024);
    expect(total).toBeLessThanOrEqual(8 * 1024 * 1024);
    // the production heap limit (192 MB); the time limit is wider than the production 10 s only so that a loaded test
    // machine does not fail it (the time is measured in the PR, not here)
    const result = await scanWorkflowsIsolated(
      files,
      { isPrivate: true, hasYarnrcYml: false },
      { timeoutMs: 60_000 }
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.failedFiles).toBe(false);
      expect(result.checked.size).toBe(100);
      expect(result.callable.size).toBe(0);
    }
  }, 90_000);
});

describe('the shared driver', () => {
  const entry = (path: string, text: () => string, kind = 'workflow') => ({
    path,
    file: path,
    kind,
    text,
  });
  const keep = ({ findings }: { findings: unknown[] }) => findings.length;

  it('judges a file once, with its inheritance, and makes a failed second read not ok (CLI: exit 2)', () => {
    let reads = 0;
    const flaky = () => {
      if (++reads > 1) throw new Error('the file is gone');
      return callee();
    };
    const out = checkFiles({
      entries: [
        entry('.github/workflows/caller.yml', () =>
          caller('pull_request_target')
        ),
        entry('.github/workflows/callee.yml', flaky),
      ],
      options: { public: false },
      repo: {},
      keep,
    });
    expect(out[1]).toMatchObject({ ok: false, error: 'the file is gone' });
    // the caller was judged at once (it cannot be called) and is fine
    expect(out[0].ok).toBe(true);
    expect(exitCodeFor([], [out[1].error as string], 'high')).toBe(2);
    expect(reads).toBe(2);
  });

  it('reads a file that cannot be called and calls nothing once', () => {
    let reads = 0;
    const out = checkFiles({
      entries: [
        entry('.github/workflows/ci.yml', () => {
          reads++;
          return 'name: ci\non: push\npermissions: {}\njobs: {}\n';
        }),
      ],
      options: { public: false },
      repo: {},
      keep,
    });
    expect(out[0].ok).toBe(true);
    expect(reads).toBe(1);
  });

  it('does not depend on the order of the files, and the App gives the CLI the same findings', () => {
    const viaInput = callee('${{ inputs.ref }}');
    const files = [
      file(
        'a-caller.yml',
        caller(
          'pull_request_target',
          './.github/workflows/z-callee.yml',
          '    with:\n      ref: ${{ github.event.pull_request.head.sha }}\n'
        )
      ),
      file('z-callee.yml', viaInput),
      file(
        'm-other.yml',
        caller('pull_request_target', './.github/workflows/nope.yml')
      ),
    ];
    const keys = (list: Files) =>
      scan(list)
        .findings.map(f => `${f.key}:${f.severity}`)
        .sort();
    const forward = keys(files);
    expect(keys([...files].reverse())).toEqual(forward);
    expect(keys([files[1], files[2], files[0]])).toEqual(forward);
    expect(forward.some(k => k.endsWith(':critical'))).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), 'cvr-driver-'));
    sandboxes.push(dir);
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    for (const f of files) writeFileSync(join(dir, f.path), f.text);
    const cli = (
      auditDirectory(join(dir, '.github', 'workflows'), { public: false })
        .findings as Array<{ keyParts: string[]; severity: string }>
    )
      .filter(f => f.keyParts[0] !== 'secrets-exposure')
      .map(f => `${f.keyParts.join(':')}:${f.severity}`)
      .sort();
    // the CLI shows paths relative to where it runs: compare rule, job, step and severity
    const shape = (k: string) =>
      k
        .split(':')
        .filter((_, i) => i !== 1)
        .join(':');
    expect(cli.map(shape)).toEqual(forward.map(shape));
  });
});

describe('every file waiting for the graph', () => {
  it('passes the thread with the production heap at 8 MiB over 100 files', async () => {
    const body = (i: number) => {
      let t = `name: w${i}\non: workflow_call\npermissions: {}\njobs:\n  next:\n    uses: ./.github/workflows/f${(i + 1) % 100}.yml\n`;
      for (let k = 0; t.length < 80_000; k++)
        t += `  t${k}:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@${SHA}\n        with:\n          persist-credentials: false\n      - run: pnpm test -- --shard ${k}\n        env:\n          CI: "true"\n`;
      return t;
    };
    const files: Array<PlannedFile & { text: string }> = Array.from(
      { length: 100 },
      (_, i) => ({
        path: `.github/workflows/f${i}.yml`,
        sha: i.toString(16).padStart(40, '0'),
        kind: 'workflow' as const,
        text: body(i),
      })
    );
    const total = files.reduce((a, f) => a + f.text.length, 0);
    expect(total).toBeGreaterThan(7.5 * 1024 * 1024);
    expect(total).toBeLessThanOrEqual(8 * 1024 * 1024);
    const result = await scanWorkflowsIsolated(
      files,
      { isPrivate: true, hasYarnrcYml: false },
      { timeoutMs: 60_000 }
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.failedFiles).toBe(false);
      expect(result.checked.size).toBe(100);
      expect(result.callable.size).toBe(100);
    }
  }, 90_000);
});

// The production thread stops at 10 s (workflow-scan.ts). The quadratic propagation went past it on each of these
// shapes; the linear one takes 0.2-1.6 s alone and about three times that in the loaded local gate (mostly the YAML
// parse of a large mapping, see TPA-17 in the tracked issues), so the bound is the production limit with a margin.
const UNDER_THREAD_LIMIT_MS = 9000;

describe('a value with very many references stays cheap (isolated thread)', () => {
  const TITLE = '${{ github.event.pull_request.title }}';
  const HEADV = '${{ github.event.pull_request.head.sha }}';
  const planned = (list: Files): Array<PlannedFile & { text: string }> =>
    list.map((f, i) => ({
      path: f.path,
      sha: i.toString(16).padStart(40, '0'),
      kind: f.kind,
      text: f.text,
    }));
  const scanThread = async (list: Files) => {
    const t0 = performance.now();
    const result = await scanWorkflowsIsolated(
      planned(list),
      { isPrivate: true, hasYarnrcYml: false },
      { timeoutMs: 30_000 }
    );
    return { result, ms: performance.now() - t0 };
  };
  const calleeRun = `name: c
on: workflow_call
permissions: {}
jobs:
  b:
    runs-on: ubuntu-latest
    steps:
      - run: echo "\${{ inputs.v }}"
`;
  const middle = (value: string, inputs = '') => `name: m
on:
  workflow_call:${inputs}
permissions: {}
jobs:
  go:
    uses: ./.github/workflows/callee.yml
    with:
      v: "${value}"
`;
  const callerWith = (entries: string) => `name: caller
on: pull_request_target
permissions: {}
jobs:
  call:
    uses: ./.github/workflows/middle.yml
    with:
${entries}`;

  it('reads the same name 60000 times in one value (the file limit is 1 MiB)', async () => {
    const value = Array.from({ length: 60_000 }, () => '${{ inputs.t }}').join(
      ''
    );
    const { result, ms } = await scanThread([
      file('caller.yml', callerWith(`      t: ${TITLE}\n`)),
      file('middle.yml', middle(value)),
      file('callee.yml', calleeRun),
    ]);
    expect(ms).toBeLessThan(UNDER_THREAD_LIMIT_MS);
    expect(
      result.ok &&
        result.findings
          .filter(
            f => f.rule === 'script-injection' && f.path.endsWith('callee.yml')
          )
          .map(f => f.severity)
    ).toEqual(['high']);
  });

  it('reads 10000 different names (each with a default) in one value', async () => {
    const names = Array.from({ length: 10_000 }, (_, i) => `n${i}`);
    const inputs = `\n    inputs:\n${names.map(n => `      ${n}:\n        default: x`).join('\n')}`;
    const value = names.map(n => `\${{ inputs.${n} }}`).join('');
    const { result, ms } = await scanThread([
      file('caller.yml', callerWith(`      n0: ${TITLE}\n`)),
      file('middle.yml', middle(value, inputs)),
      file('callee.yml', calleeRun),
    ]);
    expect(ms).toBeLessThan(UNDER_THREAD_LIMIT_MS);
    expect(
      result.ok &&
        result.findings
          .filter(
            f => f.rule === 'script-injection' && f.path.endsWith('callee.yml')
          )
          .map(f => f.severity)
    ).toEqual(['high']);
  });

  it('solves three files with 8000 inputs read by one value, and still finds the head', async () => {
    const D = 8000;
    const entries = Array.from(
      { length: D },
      (_, k) => `      a${k}: ${HEADV}`
    ).join('\n');
    const value = Array.from(
      { length: D },
      (_, k) => `\${{ inputs.a${k} }}`
    ).join('');
    const checkout = `name: c
on: workflow_call
permissions: {}
jobs:
  b:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA}
        with:
          ref: \${{ inputs.v }}
          persist-credentials: false
`;
    const { result, ms } = await scanThread([
      file('caller.yml', callerWith(`${entries}\n`)),
      file('middle.yml', middle(value)),
      file('callee.yml', checkout),
    ]);
    expect(ms).toBeLessThan(UNDER_THREAD_LIMIT_MS);
    expect(
      result.ok &&
        result.findings
          .filter(
            f => f.rule === 'pwn-request' && f.path.endsWith('callee.yml')
          )
          .map(f => f.severity)
    ).toEqual(['critical']);
  });

  it('treats a value with more expressions than are read as over: the callee inputs are at least unknown', () => {
    const many = `${'${{ github.event.number }}'.repeat(5000)}${TITLE}`;
    const r = scan([
      file(
        'caller.yml',
        callerWith(`      t: "${many}"\n`).replace('middle.yml', 'callee.yml')
      ),
      file('callee.yml', calleeRun.replace('inputs.v', 'inputs.other')),
    ]);
    // the 5001st expression (the title) is not read, but the call is over: every input is at least unknown (medium)
    expect(
      find(r, 'script-injection', 'callee.yml').map(f => f.severity)
    ).toEqual(['medium']);
  });
});

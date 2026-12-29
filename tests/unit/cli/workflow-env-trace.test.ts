// @vitest-environment node
/**
 * `jobTracer` of cli/lib/workflow-rules.mjs follows every `env.x` / `env['x']` an expression reads (and step outputs
 * anywhere in it), and what it cannot follow is unknown; an outsider's text after the 5000th expression of a value
 * still counts (ADR-0028 section 2).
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

function audit(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-envtrace-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(wf, name), text);
  return auditDirectory(wf, { public: false });
}
const found = (r: ReturnType<typeof audit>, rule: string) =>
  r.findings
    .filter((f: { rule: string }) => f.rule === rule)
    .map((f: { severity: string }) => f.severity);

const prt = (envValue: string, ref: string, steps = '') => `name: t
on: pull_request_target
permissions: {}
env:
  R: ${JSON.stringify(envValue)}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
${steps}      - uses: actions/checkout@${SHA}
        with:
          ref: ${JSON.stringify(ref)}
          persist-credentials: false
`;

describe('env in a checkout ref', () => {
  it.each([
    ['exactly env.R', '${{ env.R }}'],
    ['env.R in an or-expression', '${{ env.R || github.sha }}'],
    ['env bracket form', "${{ env['R'] }}"],
    ['the env keyword in capitals', '${{ ENV.R }}'],
    ['env inside a function', "${{ format('{0}', env.R) }}"],
  ])('%s reaches the head: critical', (_, ref) => {
    expect(found(audit({ 't.yml': prt(HEAD, ref) }), 'pwn-request')).toEqual([
      'critical',
    ]);
  });

  it('an env that holds a safe value is not a finding', () => {
    expect(
      found(
        audit({ 't.yml': prt('main', '${{ env.R || github.sha }}') }),
        'pwn-request'
      )
    ).toEqual([]);
  });

  it.each([
    ['computed name', "${{ env[format('R')] }}"],
    ['whole context', '${{ toJSON(env) }}'],
    ['name that is not defined', '${{ env.OTHER || github.sha }}'],
  ])('%s cannot be followed: medium', (_, ref) => {
    expect(found(audit({ 't.yml': prt('main', ref) }), 'pwn-request')).toEqual([
      'medium',
    ]);
  });

  it('a property that is only called env is not the env context', () => {
    expect(
      found(audit({ 't.yml': prt(HEAD, '${{ matrix.env }}') }), 'pwn-request')
    ).toEqual([]);
  });

  it('step outputs anywhere in an expression are not ok', () => {
    const steps =
      '      - id: x\n        run: echo "a=b" >> "$GITHUB_OUTPUT"\n';
    expect(
      found(
        audit({
          't.yml': prt('main', '${{ github.sha || steps.x.outputs.a }}', steps),
        }),
        'pwn-request'
      )
    ).toEqual(['medium']);
  });
});

describe('env read in a callee', () => {
  const callee = `name: callee
on:
  workflow_call:
    inputs:
      ref:
        type: string
permissions: {}
env:
  R: \${{ inputs.ref }}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA}
        with:
          ref: "\${{ format('{0}', env.R) }}"
          persist-credentials: false
`;
  const caller = (value: string) => `name: caller
on: pull_request_target
permissions: {}
jobs:
  call:
    uses: ./.github/workflows/callee.yml
    with:
      ref: ${JSON.stringify(value)}
`;

  it('a head passed by a privileged caller is not ok', () => {
    const levels = found(
      audit({ 'callee.yml': callee, 'caller.yml': caller(HEAD) }),
      'pwn-request'
    );
    expect(levels).toContain('critical');
  });

  it('a safe value passed by the caller is not a finding', () => {
    expect(
      found(
        audit({ 'callee.yml': callee, 'caller.yml': caller('main') }),
        'pwn-request'
      )
    ).toEqual([]);
  });
});

describe('an outsider text past the expressions that are read', () => {
  it('stays tainted after 5000 expressions in one value', () => {
    const value =
      '${{ github.sha }}'.repeat(5000) +
      '${{ github.event.pull_request.title }}';
    const caller = `name: caller
on: pull_request_target
permissions: {}
jobs:
  call:
    uses: ./.github/workflows/callee.yml
    with:
      t: ${JSON.stringify(value)}
`;
    const callee = `name: callee
on:
  workflow_call:
    inputs:
      t:
        type: string
permissions: {}
jobs:
  say:
    runs-on: ubuntu-latest
    steps:
      - run: echo "\${{ inputs.t }}"
`;
    expect(
      found(
        audit({ 'callee.yml': callee, 'caller.yml': caller }),
        'script-injection'
      )
    ).toEqual(['high']);
  });
});

// @vitest-environment node
/**
 * An `env:` that is defined but is not a mapping (`env: ${{ fromJSON(...) }}`) at the step, the job or the workflow
 * level may define any name: a name resolved through it is at least unknown, never the literal of an outer scope
 * (ADR-0028 section 2).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';

const SHA = 'a'.repeat(40);
const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

const EXPR = '${{ fromJSON(github.event.pull_request.body) }}';

function pwnRequests({
  workflowEnv = '',
  jobEnv = '',
  stepEnv = '',
  ref = '${{ env.R }}',
}) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-env-scope-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t
on: pull_request_target
permissions: {}
${workflowEnv}jobs:
  build:
    runs-on: ubuntu-latest
${jobEnv}    steps:
      - uses: actions/checkout@${SHA}
${stepEnv}        with:
          ref: ${JSON.stringify(ref)}
          persist-credentials: false
`
  );
  return auditDirectory(wf, { public: false })
    .findings.filter((f: { rule: string }) => f.rule === 'pwn-request')
    .map((f: { severity: string }) => f.severity);
}

describe('an env scope that is not a mapping', () => {
  it('stays ok when every scope is a mapping that names R', () => {
    expect(pwnRequests({ jobEnv: '    env:\n      R: main\n' })).toEqual([]);
  });

  it('makes the name of the job env unknown when the step env is an expression', () => {
    expect(
      pwnRequests({
        jobEnv: '    env:\n      R: main\n',
        stepEnv: `        env: ${EXPR}\n`,
      })
    ).toEqual(['medium']);
  });

  it('makes the name of the workflow env unknown when the job env is an expression', () => {
    expect(
      pwnRequests({
        workflowEnv: 'env:\n  R: main\n',
        jobEnv: `    env: ${EXPR}\n`,
      })
    ).toEqual(['medium']);
  });

  it('makes the name of the workflow env unknown when the step env is an expression', () => {
    expect(
      pwnRequests({
        workflowEnv: 'env:\n  R: main\n',
        stepEnv: `        env: ${EXPR}\n`,
      })
    ).toEqual(['medium']);
  });

  it('is medium when the workflow env is an expression', () => {
    expect(
      pwnRequests({
        workflowEnv: `env: ${EXPR}\n`,
        jobEnv: '    env:\n      OTHER: main\n',
      })
    ).toEqual(['medium']);
  });

  it('does not reach a name that an inner mapping defines first', () => {
    expect(
      pwnRequests({
        workflowEnv: `env: ${EXPR}\n`,
        jobEnv: '    env:\n      R: main\n',
      })
    ).toEqual([]);
    expect(
      pwnRequests({
        jobEnv: `    env: ${EXPR}\n`,
        stepEnv: '        env:\n          R: main\n',
      })
    ).toEqual([]);
  });

  it('treats an array or a string env as not a mapping, and an empty env as nothing', () => {
    expect(
      pwnRequests({
        jobEnv: '    env:\n      R: main\n',
        stepEnv: '        env: [a, b]\n',
      })
    ).toEqual(['medium']);
    expect(
      pwnRequests({
        jobEnv: '    env:\n      R: main\n',
        stepEnv: '        env:\n',
      })
    ).toEqual([]);
  });

  it('is still critical when the head is read through it', () => {
    expect(
      pwnRequests({
        jobEnv:
          '    env:\n      R: ${{ github.event.pull_request.head.sha }}\n',
        stepEnv: `        env: ${EXPR}\n`,
      })
    ).toEqual(['critical']);
  });
});

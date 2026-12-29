// @vitest-environment node
/**
 * Past the 5000th expression of a script the text is not read: a `${{` in it is medium (an expression that was not read
 * is unknown), whatever it holds. Up to that, the expressions are read one by one (ADR-0028 section 2).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';

const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

function scriptInjection(run: string, callee = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-unread-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  const body = `    runs-on: ubuntu-latest
    steps:
      - run: ${JSON.stringify(run)}
`;
  if (callee) {
    writeFileSync(
      join(wf, 't.yml'),
      `name: t
on:
  workflow_call:
    inputs:
      t: {type: string}
permissions: {}
jobs:
  b:
${body}`
    );
    writeFileSync(
      join(wf, 'p.yml'),
      `name: p
on: pull_request_target
permissions: {}
jobs:
  j:
    uses: ./.github/workflows/t.yml
    with: { t: x }
`
    );
  } else {
    writeFileSync(
      join(wf, 't.yml'),
      `name: t
on: issue_comment
permissions: {}
jobs:
  b:
${body}`
    );
  }
  return (
    auditDirectory(wf, { public: false }).findings as {
      rule: string;
      severity: string;
      file: string;
    }[]
  )
    .filter(f => f.rule === 'script-injection' && f.file.endsWith('t.yml'))
    .map(f => f.severity);
}

const many = (n: number) =>
  Array.from({ length: n }, () => '${{ github.sha }}').join(' ');

describe('the text after the 5000th expression of a script', () => {
  it.each([
    '${{ github.event.issue[env.K] }}',
    "${{ github.event.comment[format('{0}','body')] }}",
    '${{ matrix.x }}',
  ])('is medium when it holds %s', expr => {
    expect(scriptInjection(`${many(5000)} ${expr}`)).toEqual(['medium']);
  });

  it('is medium when it holds an input of a called workflow', () => {
    expect(scriptInjection(`${many(5000)} \${{ inputs.t }}`, true)).toEqual([
      'medium',
    ]);
  });

  it('is still high when it holds an outsider text', () => {
    expect(
      scriptInjection(`${many(5000)} \${{ github.event.issue.title }}`)
    ).toEqual(['high']);
  });

  it('is nothing when it holds no expression', () => {
    expect(scriptInjection(`${many(5000)} done. next`)).toEqual([]);
  });

  it('is read one expression at a time up to the 4999th', () => {
    expect(
      scriptInjection(`${many(4998)} \${{ github.event.issue[env.K] }}`)
    ).toEqual(['medium']);
    expect(scriptInjection(`${many(4999)} done. next`)).toEqual([]);
  });
});

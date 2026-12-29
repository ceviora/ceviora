// @vitest-environment node
/**
 * A subscript of `github` that is not a literal name or an integer (`github.event.pull_request[env.K].sha`) cannot be
 * read statically: the checkout ref that holds it is medium, never ok (ADR-0028 section 2).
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

function pwnRequests(ref: string, extra = '') {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-gh-index-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t
on: pull_request_target
permissions: {}
jobs:
  build:
    runs-on: ubuntu-latest
${extra}    steps:
      - uses: actions/checkout@${SHA}
        with:
          ref: ${JSON.stringify(ref)}
          persist-credentials: false
`
  );
  return auditDirectory(wf, { public: false })
    .findings.filter((f: { rule: string }) => f.rule === 'pwn-request')
    .map((f: { severity: string }) => f.severity);
}

describe('a subscript of github that is not a name or an integer', () => {
  it.each([
    '${{ github.event.pull_request[env.K].sha }}',
    '${{ github.event.pull_request[matrix.k].sha }}',
    "${{ github.event.pull_request[format('h{0}', 'ead')].sha }}",
    '${{ github.event.pull_request[inputs.k].sha }}',
  ])('is medium: %s', ref => {
    expect(pwnRequests(ref)).toEqual(['medium']);
  });

  it('is medium in the matrix form too', () => {
    expect(
      pwnRequests(
        '${{ github.event.pull_request[matrix.k].sha }}',
        '    strategy:\n      matrix:\n        k: [head]\n'
      )
    ).toEqual(['medium']);
  });

  it.each([
    '${{ github.event.pull_request.number }}',
    "${{ github['sha'] }}",
    "${{ github.event['pull_request'].number }}",
    '${{ github.event.commits[0].id }}',
    '${{ github.event.commits[ 12 ].id }}',
    '${{ github.sha }}',
  ])('stays ok for a name or an integer: %s', ref => {
    expect(pwnRequests(ref)).toEqual([]);
  });

  it('is still critical when the head is named', () => {
    expect(pwnRequests('${{ github.event.pull_request.head.sha }}')).toEqual([
      'critical',
    ]);
  });
});

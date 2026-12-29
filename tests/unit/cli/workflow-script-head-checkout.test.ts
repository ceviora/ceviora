// @vitest-environment node
/**
 * A script that fetches or switches to the pull request head is found when the head is written with a subscript
 * (`github.event.pull_request['head']['sha']`), as when it is written with dots (ADR-0028 section 2).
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

function pwnRequests(run: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-script-head-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t
on: pull_request_target
permissions: {}
jobs:
  b:
    runs-on: ubuntu-latest
    steps:
      - run: ${JSON.stringify(run)}
`
  );
  return auditDirectory(wf, { public: false })
    .findings.filter((f: { rule: string }) => f.rule === 'pwn-request')
    .map((f: { severity: string }) => f.severity);
}

describe('a script that fetches the pull request head', () => {
  it.each([
    'git fetch origin ${{ github.event.pull_request.head.sha }}',
    "git fetch origin ${{ github.event.pull_request['head']['sha'] }}",
    'git fetch origin ${{ github["head_ref"] }}',
    'git switch ${{ github.event.pull_request["head"].ref }}',
  ])('is critical: %s', run => {
    expect(pwnRequests(run)).toEqual(['critical']);
  });

  it('is nothing for a fetch of something else', () => {
    expect(pwnRequests("git fetch origin ${{ github['sha'] }}")).toEqual([]);
  });
});

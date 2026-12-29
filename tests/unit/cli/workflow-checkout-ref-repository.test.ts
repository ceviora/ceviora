// @vitest-environment node
/**
 * The `ref` and the `repository` of a checkout are read as two values: the worse result is taken, and the limits of one
 * value (50 expressions, 50 names) are counted per value, not for the two together (ADR-0028 section 2).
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

function pwnRequests(ref: string, repository: string, jobEnv = '') {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-ref-repo-'));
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
${jobEnv}    steps:
      - uses: actions/checkout@${SHA}
        with:
          ref: ${JSON.stringify(ref)}
          repository: ${JSON.stringify(repository)}
          persist-credentials: false
`
  );
  return auditDirectory(wf, { public: false })
    .findings.filter((f: { rule: string }) => f.rule === 'pwn-request')
    .map((f: { severity: string }) => f.severity);
}

const many = (n: number, expr: string) =>
  Array.from({ length: n }, () => `\${{ ${expr} }}`).join('-');

describe('checkout ref and repository', () => {
  it('reports nothing for a literal ref and a literal repository', () => {
    expect(pwnRequests('refs/pull/1', 'x/merge')).toEqual([]);
  });

  it('reports nothing when each value holds 30 harmless expressions', () => {
    expect(
      pwnRequests(many(30, 'github.sha'), many(30, 'github.repository'))
    ).toEqual([]);
  });

  it('stays critical when only the repository names the pull request head', () => {
    expect(
      pwnRequests(
        'main',
        '${{ github.event.pull_request.head.repo.full_name }}'
      )
    ).toEqual(['critical']);
  });

  it('stays critical when only the ref names the pull request head', () => {
    expect(
      pwnRequests('${{ github.event.pull_request.head.sha }}', 'x/merge')
    ).toEqual(['critical']);
  });

  it('counts the names of one value, not of the two together (40 env names each)', () => {
    const names = Array.from({ length: 40 }, (_, i) => `V${i}`);
    const jobEnv = `    env: ${JSON.stringify(Object.fromEntries(names.map(n => [n, 'x'])))}\n`;
    const read = () => names.map(n => `\${{ env.${n} }}`).join('-');
    expect(pwnRequests(read(), read(), jobEnv)).toEqual([]);
  });

  it('turns unknown at 50 expressions of one value, not at 49', () => {
    expect(pwnRequests(many(49, 'github.sha'), 'x/merge')).toEqual([]);
    expect(pwnRequests(many(50, 'github.sha'), 'x/merge')).toEqual(['medium']);
  });
});

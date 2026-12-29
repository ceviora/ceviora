// @vitest-environment node
/**
 * Whitespace around the `.` of an expression (`github . head_ref`, `github.event.pull_request .head.sha`) is read by
 * GitHub but not by the patterns of the rules: the expression is unknown (medium), not ok. It is not normalized, and
 * the text after the first 5000 expressions of a script gets the same check (ADR-0028 section 2).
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

function audit(ref: string, run: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-spaced-dot-'));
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
    steps:
      - uses: actions/checkout@${SHA}
        with:
          ref: ${JSON.stringify(ref)}
          persist-credentials: false
      - run: ${JSON.stringify(run)}
`
  );
  const found = auditDirectory(wf, { public: false }).findings as {
    rule: string;
    severity: string;
  }[];
  const pick = (rule: string) =>
    found.filter(f => f.rule === rule).map(f => f.severity);
  return { pwn: pick('pwn-request'), script: pick('script-injection') };
}

describe('whitespace around the dot of an expression', () => {
  it.each([
    '${{ github . head_ref }}',
    '${{ github.event.pull_request .head.sha }}',
    '${{ github.event.pull_request. head.sha }}',
    '${{ github.event.pull_request\n  .head.sha }}',
  ])('makes a checkout ref medium: %j', ref => {
    expect(audit(ref, 'true').pwn).toEqual(['medium']);
  });

  it.each([
    '${{ github.event.issue . title }}',
    '${{ github .event.issue.title }}',
  ])('makes a script expression medium: %s', expr => {
    expect(audit('main', `echo ${expr}`).script).toEqual(['medium']);
  });

  it('keeps the usual forms as they were', () => {
    expect(audit('${{ github.sha }}', 'echo ${{ github.run_id }}')).toEqual({
      pwn: [],
      script: [],
    });
    expect(
      audit(
        '${{ github.event.pull_request.head.sha }}',
        'echo ${{ github.event.issue.title }}'
      )
    ).toEqual({ pwn: ['critical'], script: ['high'] });
  });

  it('reads the text after the first 5000 expressions too', () => {
    const many = Array.from({ length: 5000 }, () => '${{ github.sha }}').join(
      ' '
    );
    expect(
      audit('main', `${many} \${{ github.event.issue . title }}`).script
    ).toEqual(['medium']);
    expect(audit('main', `${many} done. next`).script).toEqual([]);
  });
});

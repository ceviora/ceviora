// @vitest-environment node
/**
 * What a step wrote to `$GITHUB_ENV` once (the head: tainted) is not lowered by a later `actions/github-script` step that
 * does not name the head (that step only makes the level at least unknown) (ADR-0028 section 2).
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

const WRITES_HEAD =
  '      - run: echo "R=${{ github.event.pull_request.head.sha }}" >> "$GITHUB_ENV"\n';
const WRITES_OTHER = '      - run: echo "R=$(date)" >> "$GITHUB_ENV"\n';
const SCRIPT = `      - uses: actions/github-script@${SHA}\n        with:\n          script: "core.info('hi')"\n`;

function pwnRequests(before: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-script-tainted-'));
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
    env:
      R: main
    steps:
${before}      - uses: actions/checkout@${SHA}
        with:
          ref: \${{ env.R }}
          persist-credentials: false
`
  );
  return auditDirectory(wf, { public: false })
    .findings.filter((f: { rule: string }) => f.rule === 'pwn-request')
    .map((f: { severity: string }) => f.severity);
}

describe('a github-script step after a step that wrote the head to $GITHUB_ENV', () => {
  it('stays tainted (critical)', () => {
    expect(pwnRequests(WRITES_HEAD + SCRIPT)).toEqual(['critical']);
  });

  it('stays tainted when the github-script step comes first', () => {
    expect(pwnRequests(SCRIPT + WRITES_HEAD)).toEqual(['critical']);
  });

  it('is unknown (medium) after a step that wrote something else', () => {
    expect(pwnRequests(WRITES_OTHER + SCRIPT)).toEqual(['medium']);
  });
});

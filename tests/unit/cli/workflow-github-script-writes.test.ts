// @vitest-environment node
/**
 * The script of an `actions/github-script` step is not read: it may write `$GITHUB_ENV` and its outputs (through
 * `core.exportVariable` / `core.setOutput`), so what a later checkout reads from env or outputs is at least unknown, and
 * tainted when the script names the pull request head (ADR-0028 section 2).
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

const GH_SCRIPT = `actions/github-script@${SHA}`;

function pwnRequests(before: string, ref = '${{ env.R }}') {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-gh-script-'));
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
          ref: ${JSON.stringify(ref)}
          persist-credentials: false
`
  );
  return auditDirectory(wf, { public: false })
    .findings.filter((f: { rule: string }) => f.rule === 'pwn-request')
    .map((f: { severity: string }) => f.severity);
}

const script = (js: string, id = 'g') =>
  `      - id: ${id}\n        uses: ${GH_SCRIPT}\n        with:\n          script: ${JSON.stringify(js)}\n`;

describe('an actions/github-script step before a checkout', () => {
  it('is ok when the job has no such step', () => {
    expect(pwnRequests('')).toEqual([]);
    expect(pwnRequests('      - run: echo hi\n')).toEqual([]);
  });

  it('makes env unknown when its script may export a variable', () => {
    expect(
      pwnRequests(
        script(
          "core.exportVariable('R', context.payload.pull_request.head.ref)"
        )
      )
    ).toEqual(['medium']);
  });

  it('makes env unknown whatever the script says', () => {
    expect(pwnRequests(script('core.info("hi")'))).toEqual(['medium']);
  });

  it('is critical when the script names the head', () => {
    expect(
      pwnRequests(
        script(
          "core.exportVariable('R', '${{ github.event.pull_request.head.ref }}')"
        )
      )
    ).toEqual(['critical']);
  });

  it('makes an output of the step unknown, and tainted when the script names the head', () => {
    const ref = '${{ steps.g.outputs.r }}';
    expect(pwnRequests(script("core.setOutput('r', 'main')"), ref)).toEqual([
      'medium',
    ]);
    expect(
      pwnRequests(script("core.setOutput('r', '${{ github.head_ref }}')"), ref)
    ).toEqual(['critical']);
  });

  it('does not change a step that is not github-script or has no script', () => {
    expect(
      pwnRequests(
        `      - uses: actions/github-scripted@${SHA}\n        with:\n          script: "x"\n`
      )
    ).toEqual([]);
    expect(
      pwnRequests(`      - uses: ${GH_SCRIPT}\n        with:\n          x: y\n`)
    ).toEqual([]);
  });
});

// @vitest-environment node
/**
 * The expressions that are read to the real end of a string literal are added to the cuts at the first `}}`: they do not
 * use up the frame of the cuts, so what main read is still read after many of them (ADR-0028 section 2).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';
import { scanExpressions } from '../../../cli/lib/workflow-graph.mjs';

const SHA = 'a'.repeat(40);
const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

type Found = { rule: string; severity: string; file?: string };
function audit(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-litframe-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(wf, name), text);
  return auditDirectory(wf, { public: false }).findings as Found[];
}

const UNIT = "${{ format('}}', github.sha) }}";

describe('many expressions with a }} in a literal before the one that matters', () => {
  const checkout = (n: number) => `on: pull_request_target
permissions: {}
jobs:
  b:
    runs-on: ubuntu-latest
    env:
      R: \${{ github.event.pull_request.head.sha }}
    steps:
      - uses: actions/checkout@${SHA}
        with:
          persist-credentials: false
          ref: "${UNIT.repeat(n)}\${{ env.R }}"
`;
  const pwn = (n: number) =>
    audit({ 't.yml': checkout(n) })
      .filter(f => f.rule === 'pwn-request')
      .map(f => f.severity);

  it('a checkout ref that reads the head through env stays critical after 25 of them', () => {
    expect(pwn(24)).toEqual(['critical']);
    expect(pwn(25)).toEqual(['critical']);
  });

  const callee = (n: number) => `on:
  workflow_call:
    inputs:
      t:
        type: string
permissions: {}
jobs:
  b:
    runs-on: ubuntu-latest
    steps:
      - run: "echo ${UNIT.repeat(n)} \${{ inputs.t }}"
`;
  const caller = `on: pull_request_target
permissions: {}
jobs:
  c:
    uses: ./.github/workflows/callee.yml
    with:
      t: \${{ github.event.pull_request.title }}
`;
  const injection = (n: number) =>
    audit({ 'caller.yml': caller, 'callee.yml': callee(n) })
      .filter(f => f.rule === 'script-injection')
      .map(f => f.severity);

  it('an input that a privileged caller passes is still high after 2500 of them in a run', () => {
    expect(injection(2499)).toContain('high');
    expect(injection(2500)).toContain('high');
  });

  it('counts the cuts at the first }} for the frame, not the readings to the real end', () => {
    const text = UNIT.repeat(30) + '${{ env.R }}';
    const exprs = scanExpressions(text, 31).found.map(
      (f: { expr: string }) => f.expr
    );
    expect(exprs).toContain('env.R');
  });
});

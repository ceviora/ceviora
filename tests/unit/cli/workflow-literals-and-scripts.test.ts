// @vitest-environment node
/**
 * A string literal longer than the limit that is emptied does not make the rest of the expression read as ok (the
 * quotes are then looked at as written), and a github-script with two spellings of `script` reports the line of the
 * spelling that holds the expression (ADR-0028 section 2).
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

type Found = { rule: string; severity: string; line: number };
function audit(on: string, steps: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-lit-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t
on: ${on}
permissions: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
${steps}`
  );
  const found = auditDirectory(wf, { public: false }).findings as Found[];
  return (rule: string) => found.filter(f => f.rule === rule);
}

const LONG = 'x'.repeat(2001);
const run = (expr: string) =>
  audit(
    'issue_comment',
    `      - run: ${JSON.stringify(`echo \${{ ${expr} }}`)}\n`
  )('script-injection').map(f => f.severity);
const ref = (expr: string) =>
  audit(
    'pull_request_target',
    `      - uses: actions/checkout@${SHA}\n        with:\n          ref: ${JSON.stringify(`\${{ ${expr} }}`)}\n          persist-credentials: false\n`
  )('pwn-request').map(f => f.severity);

describe('a literal longer than the limit before the part that reads github', () => {
  it.each([
    ['toJSON(github)', `'${LONG}' == 'a' && toJSON(github)`],
    ['a .* filter', `'${LONG}' == 'a' && join(github.event.*.head.sha, '')`],
  ])('is medium in a script: %s', (_, expr) => {
    expect(run(expr)).toEqual(['medium']);
  });

  it.each([
    ['toJSON(github)', `'${LONG}' && toJSON(github)`],
    ['a .* filter', `'${LONG}' && join(github.event.*.head.sha, '')`],
  ])('is medium in the ref of a checkout: %s', (_, expr) => {
    expect(ref(expr)).toEqual(['medium']);
  });

  it('is still ok for a short literal with the safe form', () => {
    expect(run("github.repository == 'github/docs'")).toEqual([]);
    expect(
      ref("github.repository == 'github/docs' && 'main' || 'dev'")
    ).toEqual([]);
  });
});

describe('github-script with two spellings of script', () => {
  it('reports the line of the spelling that holds the expression', () => {
    const steps = `      - uses: actions/github-script@${SHA}
        with:
          script: "core.info('hi')"
          Script: |
            const a = 1;
            core.info("\${{ github.event.comment.body }}");
`;
    // 8 uses, 9 with, 10 script, 11 Script, 12 first line of its text, 13 the expression
    expect(
      audit('issue_comment', steps)('script-injection').map(f => f.line)
    ).toEqual([13]);
  });
});

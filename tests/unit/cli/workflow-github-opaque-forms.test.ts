// @vitest-environment node
/**
 * An expression that reads `github` in a form the patterns do not follow is unknown (medium, never ok): `.*` outside
 * commits / pages, `github` alone, a property or subscript of a function result, and an index that is not an integer
 * (`['0']` is one). The usual forms are unchanged (ADR-0028 section 2).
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
  const dir = mkdtempSync(join(tmpdir(), 'cvr-opaque-'));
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

describe('forms of github that are not followed', () => {
  it.each([
    'join(github.event.*.body)',
    'join(github.event.comment.*)',
    'github.event.pull_request.*',
    'toJSON(github)',
    'fromJSON(toJSON(github)).event.issue.title',
    "fromJSON(github.event_name)['title']",
  ])('is medium in a script: %s', expr => {
    expect(audit('main', `echo \${{ ${expr} }}`).script).toEqual(['medium']);
  });

  it.each([
    'fromJSON(toJSON(github)).event.pull_request.head.sha',
    'fromJSON(toJSON(github.event.pull_request)).head.sha',
    'toJSON(github)',
    'join(github.event.pull_request.*, "")',
  ])('is medium in the ref of a checkout: %s', expr => {
    expect(audit(`\${{ ${expr} }}`, 'true').pwn).toEqual(['medium']);
  });

  it.each([
    'github.sha',
    'github.event.commits[0].id',
    "github.event.commits['0'].id",
    "github['sha']",
    'github.event.commits.*.id',
    'format("{0}", github.run_id)',
  ])('does not change %s', expr => {
    expect(audit(`\${{ ${expr} }}`, `echo \${{ ${expr} }}`)).toEqual({
      pwn: [],
      script: [],
    });
  });

  it('is not misled by a word that starts with github', () => {
    expect(
      audit('main', "echo ${{ contains('actions/github-script', 'x') }}").script
    ).toEqual([]);
  });
});

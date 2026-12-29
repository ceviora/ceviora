// @vitest-environment node
/**
 * The names of the keys of `with:` are folded as the runner folds them (spaces as `_`, upper case), by one index shared
 * with `env:`: `"run id"` is `run_id`, `ſcript` is `script`, `repoſitory` is `repository`. The line of a finding is the
 * line of the key that was written, and the inputs that were set in more than one spelling are all read (ADR-0028
 * section 2).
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
  const dir = mkdtempSync(join(tmpdir(), 'cvr-fold-'));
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

const download = (key: string) =>
  `      - uses: actions/download-artifact@${SHA}\n        with:\n          "${key}": 1\n      - run: bash ./x.sh\n`;

describe('the fold of an input name', () => {
  it.each(['run id', 'RUN ID', 'Run_Id', 'RUN_ID'])(
    'reads "%s" as run_id (the run after the download is high)',
    key => {
      expect(
        audit('workflow_run', download(key))('pwn-request').map(f => f.severity)
      ).toEqual(['high']);
    }
  );

  it('reads ſcript (U+017F) as script', () => {
    expect(
      audit(
        'issue_comment',
        `      - uses: actions/github-script@${SHA}\n        with:\n          ſcript: 'console.log("\${{ github.event.comment.body }}")'\n`
      )('script-injection').map(f => f.severity)
    ).toEqual(['high']);
  });

  it('reads repoſitory (U+017F) as repository', () => {
    expect(
      audit(
        'pull_request_target',
        `      - uses: actions/checkout@${SHA}\n        with:\n          repoſitory: \${{ github.event.pull_request.head.repo.full_name }}\n          persist-credentials: false\n`
      )('pwn-request').map(f => f.severity)
    ).toEqual(['critical']);
  });

  it('does not read run-id (a hyphen is kept) as a different input than run_id', () => {
    expect(
      audit('workflow_run', download('run-id'))('pwn-request')
    ).toHaveLength(1);
  });
});

describe('the line of a finding in a github-script with a key that is not lower case', () => {
  it('is the line of the expression in a Script: | block', () => {
    const steps = `      - uses: actions/github-script@${SHA}
        with:
          Script: |
            const a = 1;
            core.info("\${{ github.event.comment.body }}");
`;
    // line 1 name, 2 on, 3 permissions, 4 jobs, 5 build, 6 runs-on, 7 steps, 8 uses, 9 with, 10 Script, 11 first line of the script
    expect(
      audit('issue_comment', steps)('script-injection').map(f => f.line)
    ).toEqual([12]);
  });
});

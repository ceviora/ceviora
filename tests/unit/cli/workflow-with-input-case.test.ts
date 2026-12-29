// @vitest-environment node
/**
 * The keys of `with:` are inputs whatever their case (the runner reads `INPUT_<UPPER CASE>`): `Ref:`, `REPOSITORY:` and
 * `Script:` are `ref`, `repository` and `script`. Two spellings of one input are read as both values (ADR-0028 section 2).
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

function audit(on: string, steps: string, jobEnv = '') {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-with-case-'));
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
${jobEnv}    steps:
${steps}`
  );
  const found = auditDirectory(wf, { public: false }).findings as {
    rule: string;
    severity: string;
  }[];
  const pick = (rule: string) =>
    found.filter(f => f.rule === rule).map(f => f.severity);
  return {
    pwn: pick('pwn-request'),
    script: pick('script-injection'),
    creds: pick('checkout-credentials'),
  };
}

const checkout = (withBlock: string) =>
  `      - uses: actions/checkout@${SHA}\n        with:\n${withBlock}`;
const script = (js: string, key = 'script') =>
  `      - uses: actions/github-script@${SHA}\n        with:\n          ${key}: ${JSON.stringify(js)}\n`;

describe('the case of the keys of with:', () => {
  it.each(['Ref', 'REF', 'rEf'])('reads %s as the ref of a checkout', key => {
    expect(
      audit(
        'pull_request_target',
        checkout(
          `          ${key}: \${{ github.head_ref }}\n          persist-credentials: false\n`
        )
      ).pwn
    ).toEqual(['critical']);
  });

  it('reads REPOSITORY as the repository of a checkout', () => {
    expect(
      audit(
        'pull_request_target',
        checkout(
          '          REPOSITORY: ${{ github.event.pull_request.head.repo.full_name }}\n          persist-credentials: false\n'
        )
      ).pwn
    ).toEqual(['critical']);
  });

  it('reads Script as the script of github-script (an outsider text is high)', () => {
    expect(
      audit(
        'issue_comment',
        script('console.log("${{ github.event.comment.body }}")', 'Script')
      ).script
    ).toEqual(['high']);
  });

  it('reads Script as a writer of $GITHUB_ENV before a checkout', () => {
    expect(
      audit(
        'pull_request_target',
        script(
          "core.exportVariable('R', context.payload.pull_request.head.ref)",
          'Script'
        ) +
          checkout(
            '          ref: ${{ env.R }}\n          persist-credentials: false\n'
          ),
        '    env:\n      R: main\n'
      ).pwn
    ).toEqual(['medium']);
  });

  it('reads Persist-Credentials as persist-credentials', () => {
    expect(
      audit('pull_request', checkout('          Persist-Credentials: false\n'))
        .creds
    ).toEqual([]);
  });

  it('is at least medium when two spellings set the same input', () => {
    expect(
      audit(
        'pull_request_target',
        checkout(
          '          ref: main\n          Ref: main\n          persist-credentials: false\n'
        )
      ).pwn
    ).toEqual(['medium']);
  });

  it('reads both values of two spellings (the worse is the verdict)', () => {
    expect(
      audit(
        'pull_request_target',
        checkout(
          '          ref: main\n          Ref: ${{ github.head_ref }}\n          persist-credentials: false\n'
        )
      ).pwn
    ).toEqual(['critical']);
  });

  it('leaves a lower case input as it was', () => {
    expect(
      audit(
        'pull_request_target',
        checkout('          ref: main\n          persist-credentials: false\n')
      ).pwn
    ).toEqual([]);
  });

  it('does not treat a github-script with an empty script as a writer', () => {
    expect(
      audit(
        'pull_request_target',
        script('') +
          checkout(
            '          ref: ${{ env.R }}\n          persist-credentials: false\n'
          ),
        '    env:\n      R: main\n'
      ).pwn
    ).toEqual([]);
  });
});

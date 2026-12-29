// @vitest-environment node
/**
 * Inputs written with a key that is not lower case count (`Cache: npm`, `Run-Id:`), two spellings of the pnpm version are
 * all read (the lowest major is the one), and a string literal is not a bare `github` or a `.*` (ADR-0028 section 2).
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

function audit(on: string, steps: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-spell-'));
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
  const found = auditDirectory(wf, { public: false }).findings as {
    rule: string;
    severity: string;
  }[];
  return (rule: string) =>
    found.filter(f => f.rule === rule).map(f => f.severity);
}

const setupPnpm = (withBlock: string) =>
  `      - uses: pnpm/action-setup@${SHA}\n        with:\n${withBlock}      - run: pnpm install\n`;

describe('the pnpm version in two spellings', () => {
  it('uses the lowest major: Version: 10 then version: 9 is reported', () => {
    expect(
      audit(
        'pull_request',
        setupPnpm('          Version: 10\n          version: 9\n')
      )('install-scripts')
    ).toEqual(['medium']);
  });

  it('uses the lowest major whatever the order', () => {
    expect(
      audit(
        'pull_request',
        setupPnpm('          version: 9\n          Version: 10\n')
      )('install-scripts')
    ).toEqual(['medium']);
  });

  it('skips an empty value: Version: (empty) and version: 9 is reported', () => {
    expect(
      audit(
        'pull_request',
        setupPnpm('          Version:\n          version: 9\n')
      )('install-scripts')
    ).toEqual(['medium']);
  });

  it('skips a setup step that sets no version and reads the next one', () => {
    expect(
      audit(
        'pull_request',
        `      - uses: pnpm/action-setup@${SHA}\n` +
          setupPnpm('          version: 9\n')
      )('install-scripts')
    ).toEqual(['medium']);
  });

  it('knows no major when no spelling can be read (nothing is reported)', () => {
    expect(
      audit(
        'pull_request',
        setupPnpm('          Version:\n          version: ""\n')
      )('install-scripts')
    ).toEqual([]);
  });

  it('is not reported for pnpm 10 in one spelling', () => {
    expect(
      audit(
        'pull_request',
        setupPnpm('          Version: 10\n')
      )('install-scripts')
    ).toEqual([]);
  });
});

describe('inputs with a key that is not lower case', () => {
  it('reads Cache: npm of setup-node (pr-target-cache is medium)', () => {
    expect(
      audit(
        'pull_request_target',
        `      - uses: actions/setup-node@${SHA}\n        with:\n          Cache: npm\n`
      )('pr-target-cache')
    ).toEqual(['medium']);
  });

  it('reads Cache: false of setup-go (nothing is reported)', () => {
    expect(
      audit(
        'pull_request_target',
        `      - uses: actions/setup-go@${SHA}\n        with:\n          Cache: false\n`
      )('pr-target-cache')
    ).toEqual([]);
  });

  it('reads setup-go without a cache input as caching', () => {
    expect(
      audit(
        'pull_request_target',
        `      - uses: actions/setup-go@${SHA}\n        with:\n          go-version: 1\n`
      )('pr-target-cache')
    ).toEqual(['medium']);
  });

  it('reads Run-Id: of download-artifact (the run after it is high)', () => {
    expect(
      audit(
        'workflow_run',
        `      - uses: actions/download-artifact@${SHA}\n        with:\n          Run-Id: 1\n      - run: bash ./x.sh\n`
      )('pwn-request')
    ).toEqual(['high']);
  });
});

describe('a string literal in an expression that reads github', () => {
  const run = (expr: string) =>
    audit(
      'issue_comment',
      `      - run: ${JSON.stringify(`echo \${{ ${expr} }}`)}\n`
    )('script-injection');
  const ref = (expr: string) =>
    audit(
      'pull_request_target',
      `      - uses: actions/checkout@${SHA}\n        with:\n          ref: ${JSON.stringify(`\${{ ${expr} }}`)}\n          persist-credentials: false\n`
    )('pwn-request');

  it("is not a bare github: github.repository_owner == 'github'", () => {
    expect(run("github.repository_owner == 'github'")).toEqual([]);
  });

  it("is not a bare github in a ref: github.repository == 'github/docs' && 'main' || 'dev'", () => {
    expect(
      ref("github.repository == 'github/docs' && 'main' || 'dev'")
    ).toEqual([]);
  });

  it("is not a .* : contains(github.event_name, '.*')", () => {
    expect(run("contains(github.event_name, '.*')")).toEqual([]);
  });

  it("reads a literal with an escaped quote: 'it''s github' == github.event_name", () => {
    expect(run("'it''s github' == github.event_name")).toEqual([]);
  });

  it('still reads toJSON(github) as medium', () => {
    expect(run('toJSON(github)')).toEqual(['medium']);
    expect(run("format('{0}', toJSON(github))")).toEqual(['medium']);
  });

  it('keeps the .* of a filter (labels.*.name) medium', () => {
    expect(run('join(github.event.issue.labels.*.name)')).toEqual(['medium']);
  });
});

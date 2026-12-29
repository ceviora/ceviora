// @vitest-environment node
/**
 * A reusable workflow of the same repository called by its full form (`owner/repo/.github/workflows/x.yml@ref`) is
 * not followed as a call (the repository name is not an input of the check). A privileged workflow that does it, with
 * a file of the same path read, gets a medium finding on the calling job (ADR-0028 section 2).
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

const callee = `name: callee
on: workflow_call
permissions: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA}
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          persist-credentials: false
`;
const caller = (on: string, uses: string) => `name: caller
on: ${on}
permissions: {}
jobs:
  call:
    uses: ${uses}
`;

function audit(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-same-repo-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(wf, name), text);
  return (
    auditDirectory(wf, { public: false }) as {
      findings: { rule: string; severity: string; file: string; job: string }[];
    }
  ).findings
    .filter(f => f.rule === 'pwn-request')
    .map(f => `${f.file.split('/').pop()}:${f.job}:${f.severity}`)
    .sort();
}

describe('a full-form call of a file of the same repository', () => {
  const full = 'acme/app/.github/workflows/c.yml@main';

  it('is medium on the calling job of a privileged workflow when the file was read', () => {
    expect(
      audit({
        'a.yml': caller('pull_request_target', full),
        'c.yml': callee,
      })
    ).toEqual(['a.yml:call:medium']);
  });

  it.each(['issue_comment', 'workflow_run', 'pull_request_review_comment'])(
    'also for %s',
    trigger => {
      expect(
        audit({ 'a.yml': caller(trigger, full), 'c.yml': callee })
      ).toEqual(['a.yml:call:medium']);
    }
  );

  it('reads a pinned reference and a .yaml file', () => {
    expect(
      audit({
        'a.yml': caller(
          'pull_request_target',
          `acme/app/.github/workflows/c.yaml@${SHA}`
        ),
        'c.yaml': callee,
      })
    ).toEqual(['a.yml:call:medium']);
  });

  it('is nothing when no file of that path was read', () => {
    expect(
      audit({
        'a.yml': caller('pull_request_target', full),
        'other.yml': callee,
      })
    ).toEqual([]);
  });

  it('is nothing in a workflow that is not privileged', () => {
    expect(
      audit({ 'a.yml': caller('pull_request', full), 'c.yml': callee })
    ).toEqual([]);
  });

  it('leaves a local call as it was', () => {
    expect(
      audit({
        'a.yml': caller('pull_request_target', './.github/workflows/c.yml'),
        'c.yml': callee,
      })
    ).toEqual(['c.yml:build:critical']);
  });

  it('is not a call of a path outside .github/workflows or of a nested path', () => {
    expect(
      audit({
        'a.yml': caller(
          'pull_request_target',
          'acme/app/.github/workflows/sub/c.yml@main'
        ),
        'c.yml': callee,
      })
    ).toEqual([]);
    expect(
      audit({
        'a.yml': caller('pull_request_target', 'acme/app/ci/c.yml@main'),
        'c.yml': callee,
      })
    ).toEqual([]);
  });
});

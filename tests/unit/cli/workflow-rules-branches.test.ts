// @vitest-environment node
/**
 * Three branches of cli/lib/workflow-rules.mjs that no other test reaches: the prefixes (`sudo`, `FOO=bar`) that
 * `commandsOf` drops, a finding that is raised to the heavier severity of the same key, and a `pnpm` command that is
 * not an install.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';
import { commandsOf } from '../../../cli/lib/workflow-rules.mjs';

const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

type Finding = { rule: string; severity: string; detail?: string };

function audit(text: string): Finding[] {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-rules-branches-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, 't.yml'), text);
  return auditDirectory(wf, { public: false }).findings;
}

const wrap = (run: string) => `name: t
on: push
permissions: {}
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: ${JSON.stringify(run)}
`;

describe('commandsOf', () => {
  it('drops wrappers and FOO=bar prefixes before the command', () => {
    expect(commandsOf('sudo FOO=1 npm install')).toEqual([['npm', 'install']]);
  });
});

describe('install-scripts', () => {
  it('reports `sudo FOO=1 npm install` as an npm install', () => {
    const found = audit(wrap('sudo FOO=1 npm install')).filter(
      f => f.rule === 'install-scripts'
    );
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('medium');
  });

  it('does not report a pnpm command that is not an install', () => {
    expect(
      audit(wrap('pnpm run build')).filter(f => f.rule === 'install-scripts')
    ).toEqual([]);
  });
});

describe('findings of the same key', () => {
  it('keep the heavier severity (unknown medium first, outsider text high after)', () => {
    const found = audit(
      wrap('echo ${{ github[env.K] }} ${{ github.event.issue.title }}')
    ).filter(f => f.rule === 'script-injection');
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('high');
  });
});

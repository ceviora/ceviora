// @vitest-environment node
/**
 * The names of the package managers (`INSTALL_MANAGERS`, workflow-shell.mjs) and the judges of their installs
 * (`INSTALL_JUDGES`, workflow-rules.mjs) are two lists since the lexical layer was split: every name must have a judge
 * (else the check throws) and be read as an install (else a judge added without its name drops the install silently).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';
import { INSTALL_MANAGERS } from '../../../cli/lib/workflow-shell.mjs';

const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

type Found = { rule: string };
/** The install-scripts findings of one `run` in a job that sets up pnpm 9 (pnpm 10 skips the scripts by default). */
function installFindings(run: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-managers-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t\non: push\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: pnpm/action-setup@v4\n        with:\n          version: 9\n      - run: ${JSON.stringify(run)}\n`
  );
  return (auditDirectory(wf, { public: false }).findings as Found[]).filter(
    f => f.rule === 'install-scripts'
  );
}

describe('every package manager name has a judge', () => {
  it('names at least npm, yarn and pnpm', () => {
    expect(INSTALL_MANAGERS).toEqual(
      expect.arrayContaining(['npm', 'yarn', 'pnpm'])
    );
  });
  it.each(INSTALL_MANAGERS.map((name: string) => [name]))(
    '`%s install` is read as an install that runs the scripts',
    name => {
      expect(() => installFindings(`${name} install`)).not.toThrow();
      expect(installFindings(`${name} install`)).toHaveLength(1);
    }
  );
});

describe('every judge has a package manager name', () => {
  it('the judges and the names are the same set (both ways)', async () => {
    const rules = await import('../../../cli/lib/workflow-rules.mjs');
    expect([...rules.INSTALL_JUDGE_NAMES].sort()).toEqual(
      [...INSTALL_MANAGERS].sort()
    );
  });
});

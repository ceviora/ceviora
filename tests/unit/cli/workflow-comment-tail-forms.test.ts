// @vitest-environment node
/**
 * ADR-0028 §2: the tail of a comment in the middle of a line is not cut before the installs are read. A reading that cut
 * it (2026-11-26, reverted) missed these installs, each of which a shell runs: the tail gave the word that the package
 * manager in front of it needs, bash reads a `#` inside a subscript or a `${ … }` that spans lines as part of the word, and the shell that reads an
 * unquoted heredoc's body reads a `\\` before the `#` once more.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';

const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});
function installFindings(run: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-tail-forms-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t\non: push\npermissions: {}\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${JSON.stringify(run)}\n`
  );
  return (
    auditDirectory(wf, { public: false }).findings as { rule: string }[]
  ).filter(f => f.rule === 'install-scripts');
}

describe('an install that a cut comment tail would hide is read', () => {
  it.each([
    ['launch yarn --frozen-lockfile # install deps'],
    ['a[x #y]=1 npm install'],
    ['declare -A labels\nlabels[bug #12]=high; yarn install'],
    [': ${a:-x\ny #}; npm ci'],
    ['/bin/sh <<EOF\necho x\\\\ # ; npm ci\nEOF'],
  ])('%j', run => {
    expect(installFindings(run)).toHaveLength(1);
  });
});

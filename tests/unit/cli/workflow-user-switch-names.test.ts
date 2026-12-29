// @vitest-environment node
/**
 * Each user switch of `USER_SWITCHES` is read (#267 CRO-1): a name taken off the list would make the rules trust the env
 * for a script that runs the install as another user, and no other test names `runuser`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';
import { USER_SWITCHES } from '../../../cli/lib/workflow-rules.mjs';

const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});
function installs(run: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-switch-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t\non: push\npermissions: {}\njobs:\n  b:\n    runs-on: ubuntu-latest\n    env:\n      npm_config_ignore_scripts: true\n    steps:\n      - run: ${JSON.stringify(run)}\n`
  );
  return (
    auditDirectory(wf, { public: false }).findings as {
      rule: string;
      severity: string;
    }[]
  )
    .filter(f => f.rule === 'install-scripts')
    .map(f => f.severity);
}

describe('the user switches', () => {
  it('are the four the rules read', () => {
    expect(Object.keys(USER_SWITCHES).sort()).toEqual(
      ['doas', 'runuser', 'su', 'sudo'].sort()
    );
  });
  it.each([
    ['runuser -u build -- bash -c id\nnpm ci'],
    ['su build -c id\nnpm ci'],
    ['sudo -u build bash -c id\nnpm ci'],
    ['doas -u build bash -c id\nnpm ci'],
  ])('%j does not trust the env', run => {
    expect(installs(run)).toEqual(['medium']);
  });
});

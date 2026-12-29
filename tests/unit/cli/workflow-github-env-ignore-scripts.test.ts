// @vitest-environment node
/**
 * `npm_config_ignore_scripts` in an env is not read after a step that may write `$GITHUB_ENV` (a `run` that names it, a
 * `github-script`): what it wrote wins over the env of the workflow and the job. The step that writes is included for
 * simplicity (what it wrote is not yet in effect in that step). The `env:` of a later step is not taken either: a
 * spelling that was written makes npm read the later spelling (ADR-0028 section 2). `npm config set ignore-scripts
 * true` in the same script is still read.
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

type Found = { rule: string; severity: string };
function installScripts(jobEnv: string, steps: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-ghenv-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t\non: push\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n${jobEnv}    steps:\n${steps}`
  );
  const found = auditDirectory(wf, { public: false }).findings as Found[];
  return found.filter(f => f.rule === 'install-scripts').map(f => f.severity);
}

const ENV = '    env:\n      _: true\n';
const IGNORE = '    env:\n      npm_config_ignore_scripts: true\n';

describe('an env that turns scripts off, and a step that may write $GITHUB_ENV', () => {
  it('is read when no step writes $GITHUB_ENV (nothing reported)', () => {
    expect(installScripts(IGNORE, '      - run: npm install\n')).toEqual([]);
  });

  it('is not read after a run that writes npm_config_ignore_scripts=false to it', () => {
    const steps = `      - run: echo npm_config_ignore_scripts=false >> "$GITHUB_ENV"
      - run: npm install
`;
    expect(installScripts(IGNORE, steps)).toEqual(['medium']);
    expect(installScripts(ENV, steps)).toEqual(['medium']);
  });

  it('is not read in the step that writes it, nor in its own env', () => {
    const steps = `      - run: |
          echo x >> "$GITHUB_ENV"
          npm install
        env:
          npm_config_ignore_scripts: true
`;
    expect(installScripts('', steps)).toEqual(['medium']);
  });

  it('is not read after a github-script step', () => {
    const steps = `      - uses: actions/github-script@${SHA}
        with:
          script: core.exportVariable('npm_config_ignore_scripts', 'false')
      - run: npm install
`;
    expect(installScripts(IGNORE, steps)).toEqual(['medium']);
  });

  it('is read in a step before the one that writes', () => {
    const steps = `      - run: npm install
      - run: echo a >> "$GITHUB_ENV"
`;
    expect(installScripts(IGNORE, steps)).toEqual([]);
  });

  it('is read after a step that does not write $GITHUB_ENV', () => {
    const steps = `      - run: echo hi
      - run: npm install
`;
    expect(installScripts(IGNORE, steps)).toEqual([]);
  });

  it('npm config set ignore-scripts true in the script is still read after a write', () => {
    const steps = `      - run: echo a >> "$GITHUB_ENV"
      - run: |
          npm config set ignore-scripts true
          npm install
`;
    expect(installScripts('', steps)).toEqual([]);
  });

  it('--ignore-scripts is still read after a write', () => {
    const steps = `      - run: echo a >> "$GITHUB_ENV"
      - run: npm install --ignore-scripts
`;
    expect(installScripts('', steps)).toEqual([]);
  });
});

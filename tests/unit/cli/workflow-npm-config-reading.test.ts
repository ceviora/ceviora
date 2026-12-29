// @vitest-environment node
/**
 * `npm config set ignore-scripts true` and `npm_config_ignore_scripts` are read as "scripts are off" only when nothing
 * in the script or the env can undo them: the command must come before the install, an env of `false` (also one written
 * to `$GITHUB_ENV`) beats it, and a script that names the setting in any other way is not trusted.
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

type Found = { rule: string; severity: string };
function installScripts(jobEnv: string, steps: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-npmcfg-'));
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

const FALSE_ENV = '    env:\n      npm_config_ignore_scripts: false\n';
const TRUE_ENV = '    env:\n      npm_config_ignore_scripts: true\n';
const script = (body: string) =>
  `      - run: |\n${body
    .split('\n')
    .map(l => `          ${l}`)
    .join('\n')}\n`;

describe('npm config set ignore-scripts true is not read as stopping scripts', () => {
  it.each([
    ['a commented-out line', '# npm config set ignore-scripts true\nnpm ci'],
    ['a line after the install', 'npm ci\nnpm config set ignore-scripts true'],
    [
      'an echo of the command',
      'echo "npm config set ignore-scripts true"\nnpm ci',
    ],
    [
      'an override in the same script',
      'npm config set ignore-scripts true\nnpm_config_ignore_scripts=false npm ci',
    ],
    [
      'an export of false',
      'npm config set ignore-scripts true\nexport npm_config_ignore_scripts=false\nnpm ci',
    ],
    [
      'an export of false in any case',
      'npm config set ignore-scripts true\nexport NPM_CONFIG_IGNORE-SCRIPTS=false\nnpm ci',
    ],
    [
      'a mixed-case mention',
      'npm config set ignore-scripts true\necho Ignore_Scripts\nnpm ci',
    ],
  ])('%s', (_name, body) => {
    expect(installScripts('', script(body))).toEqual(['medium']);
  });

  it('an env of false', () => {
    expect(
      installScripts(
        FALSE_ENV,
        script('npm config set ignore-scripts true\nnpm ci')
      )
    ).toEqual(['medium']);
  });

  it('a step env of false', () => {
    const steps = `      - run: |
          npm config set ignore-scripts true
          npm ci
        env:
          npm_config_ignore_scripts: false
`;
    expect(installScripts('', steps)).toEqual(['medium']);
  });

  it('a false that an earlier step wrote to $GITHUB_ENV', () => {
    const steps = `      - run: echo npm_config_ignore_scripts=false >> "$GITHUB_ENV"
${script('npm config set ignore-scripts true\nnpm ci')}`;
    expect(installScripts('', steps)).toEqual(['medium']);
  });

  it('an env of true is not trusted when the script undoes it', () => {
    expect(
      installScripts(
        TRUE_ENV,
        script('export npm_config_ignore_scripts=false\nnpm ci')
      )
    ).toEqual(['medium']);
  });
});

describe('forms that still stop scripts', () => {
  it('npm config set before the install, no env of false', () => {
    expect(
      installScripts('', script('npm config set ignore-scripts true\nnpm ci'))
    ).toEqual([]);
  });

  it('--ignore-scripts', () => {
    expect(installScripts('', script('npm ci --ignore-scripts'))).toEqual([]);
  });

  it('an env of true only', () => {
    expect(installScripts(TRUE_ENV, script('npm ci'))).toEqual([]);
  });

  it('an env of true with --ignore-scripts in the script', () => {
    expect(installScripts(TRUE_ENV, script('npm ci --ignore-scripts'))).toEqual(
      []
    );
  });
});

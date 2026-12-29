// @vitest-environment node
/**
 * npm expands a flag that is cut short to the one setting it starts (`--no-ig`, `--ignore=false`, `-ig=false`), so a script
 * that carries one is not trusted to have scripts off: neither `npm config set ignore-scripts true` nor an env of `true`
 * is read as stopping them. A cut that npm cannot tell from another setting (`--no-i`), and a flag in upper case, are not it.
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
function installScripts(jobEnv: string, body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-npmabbrev-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  const lines = body
    .split('\n')
    .map(l => `          ${l}`)
    .join('\n');
  writeFileSync(
    join(wf, 't.yml'),
    `name: t\non: push\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n${jobEnv}    steps:\n      - run: |\n${lines}\n`
  );
  const found = auditDirectory(wf, { public: false }).findings as Found[];
  return found.filter(f => f.rule === 'install-scripts').map(f => f.severity);
}
const TRUE_ENV = '    env:\n      npm_config_ignore_scripts: true\n';
const SET = 'npm config set ignore-scripts true\n';

const CUT = [
  '--no-ig',
  '--no-ignore',
  '--no-ignore-s',
  '--ig=false',
  '--ignore=false',
  '-ig=false',
  '--no-ignore_s',
];
describe('a flag cut short that npm expands to ignore-scripts', () => {
  it.each(CUT)('%s: the config set is not read as stopping', flag => {
    expect(installScripts('', `${SET}npm ci ${flag}`)).toEqual(['medium']);
  });
  it.each(CUT)('%s: an env of true is not read as stopping', flag => {
    expect(installScripts(TRUE_ENV, `npm ci ${flag}`)).toEqual(['medium']);
  });
  it('the flag may come before the subcommand', () => {
    expect(installScripts(TRUE_ENV, 'npm --no-ig ci')).toEqual(['medium']);
  });
});

describe('a flag that the shell takes quotes out of', () => {
  it.each([
    '"--no-ig"',
    "'--ig=false'",
    '\\--no-ig',
    '--no-i""g',
    "$'--no-ig'",
    '$"--ig=false"',
  ])('%s is read as the cut flag', flag => {
    expect(installScripts('', `${SET}npm ci ${flag}`)).toEqual(['medium']);
    expect(installScripts(TRUE_ENV, `npm ci ${flag}`)).toEqual(['medium']);
  });
});

describe('what is not the setting keeps the old reading', () => {
  it.each(['--no-i', '--IG=false', '--no-IGNORE', '--ignored=false'])(
    '%s: the config set still stops scripts',
    flag => {
      expect(installScripts('', `${SET}npm ci ${flag}`)).toEqual([]);
    }
  );
  it('--ign is a prefix of the setting, so the config set is not trusted', () => {
    expect(installScripts('', `${SET}npm ci --ign`)).toEqual(['medium']);
  });
  it('a flag of another command is not counted', () => {
    expect(installScripts(TRUE_ENV, 'node x.js --no-ig\nnpm ci')).toEqual([]);
  });
  it('--ignore-scripts itself still stops the install', () => {
    expect(installScripts('', 'npm ci --ignore-scripts')).toEqual([]);
  });
});

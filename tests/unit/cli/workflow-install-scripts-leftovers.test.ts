// @vitest-environment node
/**
 * The rest of the install-scripts reading (tracked L of 2026-11-25): a redirection between `--ignore-scripts` and its value,
 * a pwsh subexpression, `$'--'`, a package manager spelled as its script or a variable under `sudo`, the project `.npmrc`
 * that outranks a `npm config set` (read by the CLI only), and a detail that says why a flag did not count.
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

type Found = { rule: string; severity: string; details?: string[] };
function audit(
  body: string,
  { jobEnv = '', npmrc }: { jobEnv?: string; npmrc?: string | 'dir' } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-npmleft-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  if (npmrc === 'dir') mkdirSync(join(dir, '.npmrc'));
  else if (npmrc !== undefined) writeFileSync(join(dir, '.npmrc'), npmrc);
  const lines = body
    .split('\n')
    .map(l => `          ${l}`)
    .join('\n');
  writeFileSync(
    join(wf, 't.yml'),
    `name: t\non: push\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n${jobEnv}    steps:\n      - run: |\n${lines}\n`
  );
  return (auditDirectory(wf, { public: false }).findings as Found[]).filter(
    f => f.rule === 'install-scripts'
  );
}
const severities = (body: string, opts?: Parameters<typeof audit>[1]) =>
  audit(body, opts).map(f => f.severity);
const TRUE_ENV = '    env:\n      npm_config_ignore_scripts: true\n';
const SET = 'npm config set ignore-scripts true';

describe('a redirection between --ignore-scripts and its value', () => {
  it.each([
    ['npm ci --ignore-scripts 2>&1 false'],
    ['npm ci --ignore-scripts > log false'],
    ['npm ci --ignore-scripts >log false'],
    ['npm ci --ignore-scripts 2> err.log false'],
  ])('%s gives npm false', script => {
    expect(severities(script)).toEqual(['medium']);
  });

  it.each([
    ['npm ci --ignore-scripts > install.log'],
    ['npm ci --ignore-scripts 2>&1 | tee log'],
    ['npm ci --ignore-scripts >/dev/null 2>&1'],
  ])('%s stops the scripts', script => {
    expect(severities(script)).toEqual([]);
  });
});

describe('a pwsh subexpression after --ignore-scripts', () => {
  it.each([
    ['npm ci --ignore-scripts ("false")'],
    ['npm ci --ignore-scripts (false)'],
  ])('%s may be false', script => {
    expect(severities(script)).toEqual(['medium']);
  });
});

describe("$'--' ends the flags", () => {
  it("npm ci $'--' --ignore-scripts", () => {
    expect(severities("npm ci $'--' --ignore-scripts")).toEqual(['medium']);
  });
});

describe('a package manager spelled as its script or a variable under sudo', () => {
  it.each([
    ['sudo node /usr/lib/node_modules/npm/bin/npm-cli.js config list\nnpm ci'],
    ['sudo ${NPM:-npm} --version\nnpm ci'],
    ['sudo npm.cmd -v\nnpm ci'],
    ['sudo $PNPM_BIN --version\nnpm ci'],
  ])('%s does not keep the env', script => {
    expect(severities(script, { jobEnv: TRUE_ENV })).toEqual(['medium']);
  });

  it.each([
    ['sudo chown -R $USER $NPM_CONFIG_CACHE\nnpm ci'],
    ['sudo cp npm.cmdline /tmp\nnpm ci'],
  ])('%s keeps the env', script => {
    expect(severities(script, { jobEnv: TRUE_ENV })).toEqual([]);
  });
});

describe('the project .npmrc and a config set on the first line', () => {
  const script = `${SET}\nnpm ci`;

  it.each([
    ['ignore-scripts=false\n'],
    ['registry=https://r.example\nignore_scripts = "false"\n'],
    ['IGNORE-SCRIPTS=0\n'],
  ])('%j undoes the config set', npmrc => {
    expect(severities(script, { npmrc })).toEqual(['medium']);
  });

  it('a .npmrc that cannot be read undoes it', () => {
    expect(severities(script, { npmrc: 'dir' })).toEqual(['medium']);
  });

  it.each([
    ['ignore-scripts=true\n'],
    ['ignore-scripts = "true"\n'],
    ['registry=https://r.example\n'],
  ])('%j keeps the config set', npmrc => {
    expect(severities(script, { npmrc })).toEqual([]);
  });

  it('no .npmrc keeps the config set', () => {
    expect(severities(script)).toEqual([]);
  });

  it('the env outranks the project .npmrc', () => {
    expect(
      severities('npm ci', {
        jobEnv: TRUE_ENV,
        npmrc: 'ignore-scripts=false\n',
      })
    ).toEqual([]);
  });
});

describe('the detail says why a flag did not count', () => {
  it('a word that may be false after the flag', () => {
    expect(
      audit('npm ci --ignore-scripts $IGNORE').map(f => f.details)
    ).toEqual([
      ['npm ci with --ignore-scripts followed by a word that may be false'],
    ]);
  });

  it('no flag keeps the old wording', () => {
    expect(audit('npm ci').map(f => f.details)).toEqual([
      ['npm ci without --ignore-scripts'],
    ]);
  });

  it('yarn classic with a word that may be false', () => {
    expect(
      audit('yarn install --frozen-lockfile --ignore-scripts $X').map(
        f => f.details
      )
    ).toEqual([
      [
        'yarn (classic) install with --ignore-scripts followed by a word that may be false',
      ],
    ]);
  });
});

describe("$'--' only ends the flags where that counts fewer of them", () => {
  it.each([
    ["npm ci --ignore-scripts $'--'"],
    ['npm ci --ignore-scripts $"--"'],
    ["npm ci --ignore-scripts x $'--' --ignore-scripts false"],
  ])('%s is reported as on main', script => {
    expect(severities(script)).toEqual(['medium']);
  });
});

describe('a project .npmrc read as npm reads it', () => {
  const script = `${SET}\nnpm ci`;
  it.each([
    ['x=1\rignore-scripts=false\n'],
    ['"ignore-scripts"=false\n'],
    ["'ignore-scripts'=false\n"],
    ['ignore-scripts[]=false\n'],
    ['ignore-scripts[] = false\n'],
  ])('%j undoes the config set', npmrc => {
    expect(severities(script, { npmrc })).toEqual(['medium']);
  });
});

describe('more redirections and pwsh values after --ignore-scripts', () => {
  it.each([
    ['npm ci --ignore-scripts <<< x false'],
    ['npm ci --ignore-scripts > "a b" false'],
    ['npm ci --ignore-scripts > a\\ b false'],
    ['npm ci --ignore-scripts ( "false" )'],
    ['npm ci --ignore-scripts @("false")'],
    ['npm ci --ignore-scripts ("fal"+"se")'],
  ])('%s may give npm false', script => {
    expect(severities(script)).toEqual(['medium']);
  });
});

describe('a quoted one-word redirect target is not split', () => {
  it.each([
    ['npm ci --ignore-scripts > "$LOG" 2>&1'],
    ['npm ci --ignore-scripts >> "$GITHUB_STEP_SUMMARY"'],
    ['npm ci --ignore-scripts 2> "err.log"'],
    ["npm ci --ignore-scripts > 'log'"],
    ['npm ci --ignore-scripts >"log"'],
  ])('%s stops the scripts', script => {
    expect(severities(script)).toEqual([]);
  });
});

describe('a split target attached to its redirection', () => {
  it.each([
    ['npm ci --ignore-scripts >"a b" false'],
    ['npm ci --ignore-scripts 2>"a b" false'],
    ['npm ci --ignore-scripts <<<"a b" false'],
    ['npm ci --ignore-scripts >a\\ b false'],
  ])('%s may give npm false', script => {
    expect(severities(script)).toEqual(['medium']);
  });
});

describe('a .npmrc key that names the setting without spelling it', () => {
  const script = `${SET}\nnpm ci`;
  it.each([
    ['"ignore-\\u0073cripts"=false\n'],
    ['"\\u0069gnore-scripts"=false\n'],
    ['ignore-${S}=false\n'],
  ])('%j undoes the config set', npmrc => {
    expect(severities(script, { npmrc })).toEqual(['medium']);
  });

  it.each([
    ['//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n'],
    ['# see C:\\npm\\notes\n'],
  ])('%j keeps the config set', npmrc => {
    expect(severities(script, { npmrc })).toEqual([]);
  });
});

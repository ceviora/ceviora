// @vitest-environment node
/**
 * Common ways to write an install that the install-scripts rule did not read as one (tracked M of 2026-11-26, decision
 * 01a20dd1): a shell keyword or group in front, `env` / `sudo` with options, a flag that takes a value before the
 * subcommand, a quoted package manager, a flag value split by a line continuation; and the redirections of the tracked L
 * (`>|`, a lone `<`, a target with an escaped quote). What mid-line comments, a lone `&`, `$'…'` and strings that span lines hide is
 * missed as on main (a separate tracked L).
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

type Found = { rule: string; severity: string };
function severities(body: string, jobEnv = '') {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-npmforms-'));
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
  return (auditDirectory(wf, { public: false }).findings as Found[])
    .filter(f => f.rule === 'install-scripts')
    .map(f => f.severity);
}
const TRUE_ENV = '    env:\n      npm_config_ignore_scripts: true\n';
/** The install-scripts severities of a run in a job that sets up pnpm 9 (pnpm 10 skips the scripts by default). */
const pnpm9 = (run: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-npmforms-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t\non: push\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: pnpm/action-setup@v4\n        with:\n          version: 9\n      - run: ${JSON.stringify(run)}\n`
  );
  return (auditDirectory(wf, { public: false }).findings as Found[])
    .filter(f => f.rule === 'install-scripts')
    .map(f => f.severity);
};

describe('an install behind a shell keyword or group', () => {
  it.each([
    ['if [ -f package.json ]; then npm ci; fi'],
    ['if true; then echo; else npm ci; fi'],
    ['for d in a b; do npm ci; done'],
    ['if npm ci; then echo ok; fi'],
    ['(cd web && npm ci)'],
    ['{ npm ci; }'],
    ['! npm ci'],
    ['(npm ci)'],
  ])('%s is an install', script => {
    expect(severities(script)).toEqual(['medium']);
  });
});

describe('an install behind env or sudo with options', () => {
  it.each([
    ['env -u npm_config_ignore_scripts npm ci'],
    ['env -i PATH=/usr/bin npm ci'],
    ['sudo -E npm ci'],
    ['sudo -u builder npm ci'],
    ['sudo -u npm yarn install'],
    ['sudo --preserve-env npm ci'],
    ['doas -u builder npm ci'],
    ['nice -n 5 npm ci'],
    ['timeout -s KILL 10m npm ci'],
    ['time -p npm ci'],
    ['exec -a x npm ci'],
  ])('%s is an install', script => {
    expect(severities(script)).toEqual(['medium']);
  });

  it.each([['xargs npm ci'], ['stdbuf -oL npm ci'], ['ionice -c2 npm ci']])(
    '%s, a wrapper not on the list, may run an install',
    script => {
      expect(severities(script)).toEqual(['medium']);
    }
  );

  it('sudo with options does not keep the env', () => {
    expect(severities('sudo -E npm ci', TRUE_ENV)).toEqual(['medium']);
  });
});

describe('a flag that takes a value before the subcommand', () => {
  it.each([
    ['npm --prefix web ci'],
    ['npm -w pkg install'],
    ['npm --loglevel warn ci'],
    ['npm --ignore-scripts false ci'],
    ['npm --some-new-flag value ci'],
    ['yarn --cwd web'],
    ['yarn --cwd web install'],
  ])('%s is an install', script => {
    expect(severities(script)).toEqual(['medium']);
  });

  it.each([['pnpm -C web install'], ['pnpm --dir web i']])(
    '%s is an install of pnpm 9',
    script => {
      expect(pnpm9(script)).toEqual(['medium']);
    }
  );

  it.each([
    ['npm --prefix web ci --ignore-scripts'],
    ['npm --ignore-scripts true ci'],
    ['npm --loglevel warn run ci'],
    ['npm --silent test'],
    ['yarn --silent build'],
  ])('%s is not an install that runs scripts', script => {
    expect(severities(script)).toEqual([]);
  });
});

describe('a quoted package manager and a split flag value', () => {
  it.each([
    ['"npm" ci'],
    ["'npm' install"],
    ['npm ci --ignore-scripts f\\\nalse'],
  ])('%j runs the scripts', script => {
    expect(severities(script)).toEqual(['medium']);
  });

  it('a continuation between words still keeps the flag', () => {
    expect(severities('npm ci \\\n  --ignore-scripts')).toEqual([]);
  });
});

describe('what only names or prints a package manager', () => {
  it.each([
    ['echo npm ci'],
    ['command -v yarn'],
    ['which yarn'],
    ['git commit -m "bump yarn now"'],
    ['printf "%s\\n" "npm ci"'],
    ['brew install yarn'],
    ['corepack enable yarn'],
    ['sudo apt-get install -y yarn'],
  ])('%s is not an install', script => {
    expect(severities(script)).toEqual([]);
  });
});

describe('redirections left by the earlier PR', () => {
  it.each([
    ['npm ci --ignore-scripts >| log false'],
    ['npm ci --ignore-scripts >|"a b" false'],
    ['npm ci --ignore-scripts < in false'],
    ['npm ci --ignore-scripts 0< in false'],
    ['npm ci --ignore-scripts > "x\\" y" false'],
    ["npm ci --ignore-scripts > \"a'\"'b c' false"],
    ['npm ci --ignore-scripts > "x`" y" false'],
  ])('%s may give npm false', script => {
    expect(severities(script)).toEqual(['medium']);
  });

  it.each([
    ['npm ci --ignore-scripts >| install.log'],
    ['npm ci --ignore-scripts < /dev/null'],
    ['npm ci --ignore-scripts > "$LOG" 2>&1'],
  ])('%s stops the scripts', script => {
    expect(severities(script)).toEqual([]);
  });
});

describe('commandsOf', () => {
  it('takes off keywords, groups, wrappers and the closing parenthesis', () => {
    expect(
      commandsOf('if [ -f x ]; then (sudo -u b env -u X npm ci); fi')
    ).toEqual([['[', '-f', 'x', ']'], ['npm', 'ci'], ['fi']]);
  });

  it('keeps `>|` inside one command', () => {
    expect(commandsOf('npm ci >| log')).toEqual([['npm', 'ci', '>|', 'log']]);
  });
});

describe('commandsOf at the edges of a wrapper', () => {
  it.each([
    ['sudo -- npm ci', [['npm', 'ci']]],
    ['env - npm ci', [['npm', 'ci']]],
    ['env -i - npm ci', [['npm', 'ci']]],
    ['timeout --help', []],
    ['timeout', []],
    ['command npm ci', [['npm', 'ci']]],
    ['((i++))', [['((i++))']]],
    ['command', []],
  ])('%s', (run, expected) => {
    expect(commandsOf(run)).toEqual(expected);
  });
});

describe('the subcommand after flags, at the edges', () => {
  it.each([
    ['npm --foo bar build', []],
    ['yarn --ignore-scripts', []],
    ['yarn --verbose', ['medium']],
  ])('%s', (script, expected) => {
    expect(severities(script)).toEqual(expected);
  });
});

describe('more prefixes, flags, groups and redirections', () => {
  it.each([
    ['pnpm -w install'],
    ['pnpm -w add -D typescript'],
    ['pnpm -w i'],
    ['pnpm --workspace add foo'],
    ['pnpm -C install'],
  ])(
    '%s: -w of pnpm takes no value, and an install held only as a value is read',
    run => {
      expect(pnpm9(run)).toEqual(['medium']);
    }
  );

  it.each([
    ['choco install yarn -y'],
    ['sudo apt-get install yarn -y'],
    ['brew install yarn --force'],
    ['corepack prepare yarn --activate'],
    ['npm -s run ci'],
    ['npm --silent run install'],
    ['npm --if-present run ci'],
    ['yarn --silent run install'],
    ['npm ci --ignore-scripts > C:\\logs\\install.log'],
    ['npm ci --ignore-scripts 2> .\\npm.log'],
    ['x=$(cd a && npm ci --ignore-scripts)'],
  ])('%s is not an install that runs scripts', script => {
    expect(severities(script)).toEqual([]);
  });

  it.each([
    ['npm ci --ignore-scripts}'],
    ['npm install $(npm pack --ignore-scripts)'],
    ['npm i -g $(npm pack ../lib --ignore-scripts)'],
    ['yarn add $(npm pack --ignore-scripts)'],
    ['NODE_OPTIONS="--max-old-space-size=4096 --no-warnings" npm ci'],
    ["CFLAGS='-O2 -g' npm install"],
    ['env CFLAGS="-O2 -g" npm ci'],
    ['sudo -u "build user" npm ci'],
    ['sudo -uroot npm ci'],
    ['env -uNPM_CONFIG_IGNORE_SCRIPTS npm ci'],
    ['timeout -k5s 10m npm ci'],
    ['(cd web && yarn)'],
    ['for d in a; do (cd $d && yarn); done'],
    ['npm --install-strategy nested --fetch-retries 5 ci'],
  ])('%j runs the scripts', script => {
    expect(severities(script)).toEqual(['medium']);
  });

  it.each([
    [
      'npm ci --ignore-\\\nscripts\nexport npm_config_ignore_scripts=false\nnpm ci',
    ],
    ['npm ci --ignore-\\\nscripts\nnpm_config_ignore_scripts=false npm ci'],
    ['export npm_config_ignore_\\\nscripts=false\nnpm ci'],
    ['HO\\\nME=/tmp npm ci'],
    ['env -i npm ci'],
    ['env - npm ci'],
    ['env --ignore-environment npm ci'],
    ['env -i PATH=/usr/bin npm ci'],
    ['exec -c npm ci'],
  ])('%j does not keep the env', script => {
    expect(severities(script, TRUE_ENV).length).toBeGreaterThan(0);
  });

  it('env -u keeps the env of other names', () => {
    expect(severities('env -u FOO npm ci', TRUE_ENV)).toEqual([]);
  });

  it('a long run of closing parentheses is read in linear time', () => {
    const t0 = process.threadCpuUsage();
    expect(
      commandsOf(`npm ci ${')'.repeat(200_000)}a ${'}'.repeat(200_000)}a`)
    ).toHaveLength(1);
    const d = process.threadCpuUsage(t0);
    expect((d.user + d.system) / 1000).toBeLessThan(2000);
  });

  it.each([['(npm ci) && (yarn)'], ['npm ci --ignore-scripts (false)']])(
    'commandsOf keeps a pwsh subexpression whole: %s',
    run => {
      expect(commandsOf(run).flat()).not.toContain('(false');
    }
  );
});

describe('commandsOf at the edges of lines and groups', () => {
  it.each([
    ['npm ci \\# x', [['npm', 'ci', '\\#', 'x']]],
    ['npm ci a#b', [['npm', 'ci', 'a#b']]],
    ['npm ci "a # b"', [['npm', 'ci', '"a', '#', 'b"']]],
    ['npm ci )', [['npm', 'ci']]],
  ])('%j', (run, expected) => {
    expect(commandsOf(run)).toEqual(expected);
  });
});

describe('wrappers at the end, quoted values, env spellings and yarn printing', () => {
  it.each([
    ['npm ci\nsudo -u'],
    ['npm ci\nenv -u'],
    ['npm ci\nnice -n'],
    ['npm ci\nsudo -u # user'],
  ])('%j does not throw and still reads the install', script => {
    expect(severities(script)).toEqual(['medium']);
  });

  it.each([
    ['git commit -m "Bump deps\nRefs #12" && npm ci'],
    ['gh pr comment 1 --body "Build\nsee #12"; npm ci'],
    ["echo $'a\\'b # c' ; npm ci"],
    ['echo "start\nend" ; echo "a # b" ; npm ci'],
    ['echo ${x/ #/-} ; npm ci'],
    ["FOO='C:\\' npm ci"],
    ["X='\\' npm ci"],
    ["D='C:\\tmp\\' yarn install"],
    ["IFS='\\' npm ci"],
    [
      'DATABASE_URL="postgresql://u@h/db?schema=public&connection_limit=5" npm ci',
    ],
    ["DATABASE_URL='https://x/?a=1&b=2' npm install"],
    ['sudo FOO="a&b" npm ci'],
    ['case "$OS" in linux ) CI=true npm ci ;; esac'],
    ['npm --otp run ci'],
    ['npm --fetch-retries run install'],
    ['npm --foo test ci'],
    ['if ($x) { yarn }'],
    ['corepack yarn --frozen-lockfile'],
    ['corepack yarn install'],
  ])('%j runs the scripts', script => {
    expect(severities(script)).toEqual(['medium']);
  });

  it.each([
    ['pnpm --lockfile-dir test install'],
    ['pnpm --virtual-store-dir cache install'],
    ['pnpm --cache-dir cache install'],
  ])('%s: a directory flag of pnpm takes a value', run => {
    expect(pnpm9(run)).toEqual(['medium']);
  });

  it.each([
    ['env --ignore-env npm ci'],
    ['\\env -i npm ci'],
    ["'env' -i npm ci"],
  ])('%j does not keep the env', script => {
    expect(severities(script, TRUE_ENV)).toEqual(['medium']);
  });

  it.each([
    ['yarn --version'],
    ['yarn -v'],
    ['yarn --help'],
    ['echo ok & yarn --version'],
    ['corepack enable yarn'],
    ['corepack prepare yarn --activate'],
  ])('%s prints or names yarn and installs nothing', script => {
    expect(severities(script)).toEqual([]);
  });

  it.each([
    ['\\'.repeat(160_000) + 'x'],
    ['a \\\n'.repeat(250_000) + 'npm ci'],
    ['echo "' + '&'.repeat(200_000) + '"'],
    ['echo ' + '; '.repeat(200_000)],
  ])('a long script is read in linear time (%#)', run => {
    const t0 = process.threadCpuUsage();
    commandsOf(run);
    const d = process.threadCpuUsage(t0);
    expect((d.user + d.system) / 1000).toBeLessThan(2000);
  });
});

describe('commandsOf with escapes and quotes that do not close', () => {
  it.each([['FOO="abc npm ci', [['npm', 'ci']]]])('%j', (run, expected) => {
    expect(commandsOf(run)).toEqual(expected);
  });
});

describe('continued wrapper names, prototype names and boolean flags', () => {
  it.each([
    ['make # see \\\nyarn install'],
    ['X=${Y:- #} npm ci'],
    [
      'npm install --ignore-scripts left-pad "$(echo "x #y")" --ignore-scripts=false',
    ],
    ['npm install --ignore-scripts "$(echo "x #y")" --no-ignore-scripts'],
    ['docker exec app true\ngrep -rn "__proto__" --include=*.js .\nnpm ci'],
    ['git grep -n hasOwnProperty -- src\nnpm ci'],
  ])('%j runs the scripts', script => {
    expect(severities(script)).toEqual(['medium']);
  });

  it.each([
    ['e\\\nnv -i npm ci'],
    ['ex\\\nec -c npm ci'],
    ['s\\\nudo -u b npm ci'],
    ['/usr/bin/env -i npm ci'],
    ['"e"nv -i npm ci'],
    ['env -u X -i npm ci'],
  ])('%j does not keep the env', script => {
    expect(severities(script, TRUE_ENV)).toEqual(['medium']);
  });

  it.each([
    ['env | sort\nnpm ci'],
    ['echo constructor -x\nnpm ci'],
    ['toString -x\nnpm ci'],
  ])('%j keeps the env', script => {
    expect(severities(script, TRUE_ENV)).toEqual([]);
  });

  it.each([
    ['npm --force run ci'],
    ['npm --yes run ci'],
    ['npm --ws run ci'],
    ['yarn --non-interactive run add'],
  ])('%s runs a script, not an install', script => {
    expect(severities(script)).toEqual([]);
  });

  it('a comment that names the setting does not stop the scripts', () => {
    expect(
      severities('npm ci --ignore-scripts # keep --ignore-scripts=false off')
    ).toEqual(['medium']);
  });

  it.each([['FOO="a&b" npm ci --ignore-scripts']])(
    '%s is read with the quotes when they are sure',
    script => {
      expect(severities(script)).toEqual([]);
    }
  );
});

describe('a comment line that ends in a backslash, and env options', () => {
  it.each([['make\t# see \\\nyarn install']])(
    '%j: a line that may end in a comment does not take the next one',
    script => {
      expect(severities(script)).toEqual(['medium']);
    }
  );

  it('an option of env that neither clears nor takes a value is passed over', () => {
    expect(severities('env -0 -i npm ci', TRUE_ENV)).toEqual(['medium']);
  });
});

describe('env and exec read in linear time', () => {
  it.each([
    ['-/env '.repeat(20_000) + 'npm ci'],
    ['env -u '.repeat(40_000) + 'npm ci'],
    ['exec -a '.repeat(20_000) + 'npm ci'],
  ])('a long run of env options (%#)', run => {
    const t0 = process.threadCpuUsage();
    severities(run, TRUE_ENV);
    const d = process.threadCpuUsage(t0);
    expect((d.user + d.system) / 1000).toBeLessThan(2000);
  });

  it.each([
    ['npm --no-audit run ci'],
    ['npm --no-fund run install'],
    ['yarn --no-progress run install'],
  ])('%s: a --no- flag takes no value', script => {
    expect(severities(script)).toEqual([]);
  });
});

/** The install-scripts findings of a job with two `run` steps (each a literal block). */
function twoSteps(first: string, second: string, jobEnv = '') {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-npmforms-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  const block = (body: string) =>
    body
      .split('\n')
      .map(l => `          ${l}`)
      .join('\n');
  writeFileSync(
    join(wf, 't.yml'),
    `name: t\non: push\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n${jobEnv}    steps:\n      - run: |\n${block(first)}\n      - run: |\n${block(second)}\n`
  );
  return (auditDirectory(wf, { public: false }).findings as Found[]).filter(
    f => f.rule === 'install-scripts'
  );
}

describe('round 1: flags without a value, escaped redirections and quoted parentheses', () => {
  it.each([
    ['pnpm --config.auto-install-peers add react'],
    ['pnpm --config.strict-peer-dependencies i lodash'],
  ])('pnpm 9: %s is an install (a `--config.` flag takes no value)', run => {
    expect(pnpm9(run)).toEqual(['medium']);
  });
  it.each([
    [String.raw`echo \>|npm ci`],
    [String.raw`true \>|npm ci`],
    [String.raw`echo x\>|npm ci`],
    [String.raw`npm install $(npm pack ':)' --ignore-scripts)`],
    [String.raw`npm install $(npm pack foo\) --ignore-scripts)`],
    [String.raw`npm install $(npm pack "a b)" --ignore-scripts)`],
    ['echo a\\\\\nnpm ci'],
  ])('%j runs the scripts', run => {
    expect(severities(run)).toEqual(['medium']);
  });
  it.each([[String.raw`x \\>|npm ci`]])(
    '%j is the redirection `>|` after a backslash',
    run => {
      expect(severities(run)).toEqual([]);
    }
  );
  it.each([['(env -i npm ci)'], ['(exec -c npm ci)'], ['{env -i npm ci; }']])(
    '%j runs the install without the env',
    run => {
      expect(severities(run, TRUE_ENV)).toEqual(['medium']);
    }
  );
});

describe('round 1: a group opened by a word of its own', () => {
  it.each([
    ['( npm ci)'],
    ['( yarn )'],
    ['( yarn --frozen-lockfile )'],
    ['time ( npm ci)'],
    ['if ( npm ci); then echo; fi'],
  ])('%j is an install', run => {
    expect(severities(run)).toEqual(['medium']);
  });
  it('pnpm 9: ( pnpm install) is an install', () => {
    expect(pnpm9('( pnpm install)')).toEqual(['medium']);
  });
  it.each([['( npm ci --ignore-scripts)'], ['( npm ci --ignore-scripts )']])(
    '%j stops the scripts',
    run => {
      expect(severities(run)).toEqual([]);
    }
  );
  it('commandsOf keeps the words of a group opened by a word of its own', () => {
    expect(commandsOf('( npm ci)')).toEqual([['npm', 'ci']]);
    expect(commandsOf('( yarn )')).toEqual([['yarn']]);
  });
});

describe('round 1: pwsh blocks, Windows paths and redirections of yarn', () => {
  it.each([
    ['if ($IsMacOS) { brew install yarn }'],
    ['if ($IsWindows) { choco install yarn }'],
    ['if ($x) { echo npm ci }'],
  ])('%j is not an install', run => {
    expect(severities(run)).toEqual([]);
  });
  it.each([
    ['npm ci --ignore-scripts > "$env:RUNNER_TEMP\\npm.log"'],
    ["npm ci --ignore-scripts 2> 'C:\\logs\\npm.log'"],
  ])('%j stops the scripts', run => {
    expect(severities(run)).toEqual([]);
  });
  it.each([
    ['yarn > log'],
    ['yarn >/dev/null'],
    ['yarn 2>&1 | tee install.log'],
  ])('%j is an install', run => {
    expect(severities(run)).toEqual(['medium']);
  });
});

describe('round 1: $GITHUB_ENV split by a line continuation', () => {
  it('a step that names the setting across a continuation keeps `config set` from counting', () => {
    const found = twoSteps(
      'echo "npm_config_ignore_\\\nscripts=false" >> "$GITHUB_ENV"',
      'npm config set ignore-scripts true\nnpm ci'
    );
    expect(found).toHaveLength(1);
  });
  it('a step that writes $GITHUB_\\ENV across a continuation keeps the job env from counting', () => {
    const found = twoSteps(
      'echo npm_config_ignore_scripts=false >> $GITHUB_\\\nENV',
      'npm ci',
      TRUE_ENV
    );
    expect(found).toHaveLength(1);
  });
});

describe('round 2: blocks after a passed-over block, prefixes with a substitution, split redirection targets', () => {
  it.each([
    ['if ($x) { echo hi } else { npm ci }'],
    ['try { echo start } catch { npm ci }'],
    ['if (Test-Path node_modules) { echo cached } else { npm ci }'],
    ['if ($IsMacOS) { brew install jq } else { npm ci }'],
    ['PM=$(command -v pnpm) npm ci'],
    ['Y=$(which yarn) npm ci'],
    ['ENV=$(cat test) npm ci'],
    ['( (npm ci) )'],
    ['npm > "a b" ci'],
    ['yarn > "a b" install'],
    ['npm 2> "x y z" install'],
  ])('%j is an install', run => {
    expect(severities(run)).toEqual(['medium']);
  });
  it.each([
    ['if ($IsMacOS) { brew install yarn }'],
    ['if ($x) { echo npm ci }'],
    ['npm > "a b" run build'],
  ])('%j is not an install', run => {
    expect(severities(run)).toEqual([]);
  });
});

describe('round 2: nested blocks and a redirection without a target', () => {
  it('a block nested in a passed-over block closes with it', () => {
    expect(severities('if ($x) { echo { a } b } else { npm ci }')).toEqual([
      'medium',
    ]);
  });
  it('a redirection at the end with no target leaves yarn an install (fail-closed)', () => {
    expect(severities('yarn >')).toEqual(['medium']);
  });
});

describe('round 3: env opened behind two parentheses', () => {
  it.each([
    ['((env -i npm ci ) )'],
    ['((exec -c npm ci ) )'],
    ['((env -i npm ci ) && echo ok )'],
  ])('%j runs the install without the env', run => {
    expect(severities(run, TRUE_ENV)).toEqual(['medium']);
  });
});

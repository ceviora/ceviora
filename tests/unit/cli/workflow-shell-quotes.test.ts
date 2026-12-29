// @vitest-environment node
/**
 * The readings added to `commandsOf` (workflow-shell.mjs): with the quotes of a line where they can be read, and with
 * command substitutions opened. The rule takes the union, so these only add installs; a line whose quotes cannot be read
 * (`$'…'`, `${…}`, `$(…)`, a backquote, a string that spans lines) is read as `commandsOf` reads it.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';
import {
  commandsOf,
  quotedCommandsOf,
  substitutionCommandsOf,
} from '../../../cli/lib/workflow-shell.mjs';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

type Found = { rule: string; severity: string };
function severities(body: string, jobEnv = '') {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-quotes-'));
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
// the quoted reading, or `commandsOf` when it reads the script the same way (null)
const quoted = (run: string) => quotedCommandsOf(run) ?? commandsOf(run);

describe('a line whose quotes are read', () => {
  it.each([
    ['npm --foo "x > y" ci'], // CRO-8: a `>` inside quotes is no redirection
    ['npm "ci"'], // SEC-12: a quoted subcommand
    ["npm 'install'"],
    ['npm i""'],
    ['npm --prefix "my app" ci'], // CRO-5: a quoted value with a blank
    ['sudo -u "build user" npm --prefix "my app" ci'],
    ['A="b c" yarn'], // TPA-3: a quoted assignment in front
    ['FOO="a;b" npm ci'], // a `;` inside quotes does not split
    ['FOO="a|b" npm ci'],
    ['echo start & npm ci'], // a lone `&` ends a command
    ['sleep 5 & npm ci'],
    ['npm ci # --ignore-scripts'], // a comment after a command is no flag
    ['npm ci --foo # --ignore-scripts'],
  ])('%j runs the scripts', run => {
    expect(severities(run)).toEqual(['medium']);
  });
  it.each([
    ['npm ci --ignore-scripts # a note'],
    ['echo "npm ci" ; npm ci --ignore-scripts'],
    ['npm ci --ignore-scripts 2>&1 | tee log'],
    ['npm ci --ignore-scripts >| log'],
  ])('%j stops the scripts', run => {
    expect(severities(run)).toEqual([]);
  });
  it.each([['echo "npm ci"'], ["echo 'a; npm ci'"], ['echo a # npm ci']])(
    '%j runs no install in this reading',
    run => {
      expect(quoted(run).filter((c: string[]) => c[0] === 'npm')).toEqual([]);
    }
  );
  // a comment that names the setting is a touch of it, as a comment line already is: the env is then not trusted (noise on
  // the safe side; reading such comments as nothing is the later noise-reduction PR)
  it('a comment after the install that names the setting is read as a touch', () => {
    expect(severities('npm ci # --ignore-scripts', TRUE_ENV)).toEqual([
      'medium',
    ]);
  });
});

describe('a line whose quotes are not read is read as commandsOf reads it', () => {
  it.each([
    ["X=$'a;b' npm ci"],
    ['X=${Y:-"a;b"} npm ci'],
    ['echo `date` ; npm ci'],
    ['echo ^x ; npm ci'],
  ])('%j', run => {
    expect(quoted(run)).toEqual(commandsOf(run));
  });
  it('a string that spans lines makes its lines read as commandsOf reads them', () => {
    const run = 'echo "a\nnpm ci # b\nc" ; npm ci --ignore-scripts';
    expect(quoted(run)).toEqual(commandsOf(run));
  });
});

describe('command substitutions', () => {
  it.each([
    ['X=$( echo hi ) npm ci'], // SEC-11
    ['X=$(npm ci)'],
    ['echo "$(npm ci)"'],
    ['PM=$( command -v pnpm ) npm ci'],
    ['echo `npm ci`'],
  ])('%j runs the scripts', run => {
    expect(severities(run)).toEqual(['medium']);
  });
  it('a script without a substitution adds nothing', () => {
    expect(substitutionCommandsOf('npm ci ; echo (a)')).toEqual([]);
  });
});

describe('the readings are linear', () => {
  it.each([
    ['"a;b" '.repeat(40000)],
    ['x & '.repeat(40000)],
    ['$( '.repeat(40000)],
    ["'".repeat(100000)],
  ])('a long script of %#', run => {
    const t = process.threadCpuUsage();
    quotedCommandsOf(run);
    substitutionCommandsOf(run);
    expect(cpuMsSince(t)).toBeLessThan(2000);
  });
});

describe('the quoted reading at its edges', () => {
  it('reads nothing for `command -v` on a quoted line (the command after it is read)', () => {
    expect(quoted('command -v "npm" && echo ok')).toEqual([['echo', 'ok']]);
  });
  it('keeps an escaped blank inside a word', () => {
    expect(severities('npm --prefix my\\ app ci')).toEqual(['medium']);
  });
  it('keeps a backslash that ends the script', () => {
    expect(quoted('npm "ci" \\')).toEqual([['npm', 'ci', '\\']]);
  });
});

describe('round 1: the union keeps every install of commandsOf', () => {
  it('a line of very many commands does not overflow the stack (SEC-13)', () => {
    // in a node of the default stack size (the test worker's stack is larger and would not overflow)
    const shell = join(__dirname, '../../../cli/lib/workflow-shell.mjs');
    const code = `import(${JSON.stringify(shell)}).then(m => { const c = m.quotedCommandsOf('echo "a" # x\\n' + 'a;'.repeat(300000) + '\\nnpm ci'); console.log(c.at(-1).join(' ')); })`;
    const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('npm ci');
  });
  it('a word that holds a NUL does not hide another install (SEC-14, TPA-1)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cvr-quotes-nul-'));
    sandboxes.push(dir);
    const wf = join(dir, '.github/workflows');
    mkdirSync(wf, { recursive: true });
    writeFileSync(
      join(wf, 't.yml'),
      'name: t\non: push\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "echo start\\nnpm ci\\0x\\nnpm ci x"\n'
    );
    const found = (
      auditDirectory(wf, { public: false }).findings as Found[]
    ).filter(f => f.rule === 'install-scripts');
    expect(found).toHaveLength(1);
  });
});

describe('round 1: substitutions', () => {
  it.each([
    ["gh pr comment 1 --body 'Please run `npm install` locally'"], // SEC-15
    ['yarn --cwd $(pwd) install --ignore-scripts'], // CRO-1, TPA-2
    ['yarn --cwd "$(pwd)/web" --ignore-scripts'],
    ['npm ci --prefix "$(pwd)/web" --ignore-scripts'],
    ['npm install "$(npm pack ../lib)" --ignore-scripts'],
  ])('%j runs no install that this reading adds', run => {
    expect(severities(run)).toEqual([]);
  });
  it("a backquote after `$'…'` that escapes its quote opens a substitution", () => {
    expect(severities("echo $'a\\'b' & echo `npm ci`")).toEqual(['medium']);
  });
  it("nothing opens inside `'…'` or `$'…'`", () => {
    expect(severities("echo '$(npm ci)'")).toEqual([]);
    expect(severities("echo $'$(npm ci)'")).toEqual([]);
  });
  it('a cut-short flag inside a substitution is a touch of the setting (TPA-3)', () => {
    expect(severities('echo $(npm ci --no-ig)', TRUE_ENV)).toEqual(['medium']);
  });
});

describe('round 1: separators and quotes that a wrong reading would change (CRO-2)', () => {
  it.each([
    ['npm ci 2>&1 --ignore-scripts'],
    ['npm ci <&0 --ignore-scripts'],
    ['npm ci >| "log" --ignore-scripts'],
    ['npm ci --foo=a#b --ignore-scripts'],
    ['npm "c\\i"'],
  ])('%j stops the scripts or runs no install', run => {
    expect(severities(run)).toEqual([]);
  });
  it.each([['grep "^x" f ; npm "ci"'], ['echo `date` ; npm "ci"']])(
    '%j is read as commandsOf reads it',
    run => {
      expect(quoted(run)).toEqual(commandsOf(run));
    }
  );
});

describe('the substitution reading at the end of a line', () => {
  it.each([['echo $(npm ci) \\'], ["echo `npm ci` $'a\\"]])(
    '%j keeps a backslash that ends the line',
    run => {
      expect(
        substitutionCommandsOf(run).filter((c: string[]) => c[0] === 'npm')
      ).toEqual([['npm', 'ci']]);
    }
  );
});

describe('round 2: only a top-level cut of a package manager command is left to commandsOf', () => {
  it.each([
    ['X=`npm ci` Y=`date`'], // SEC-16, CRO-6, TPA-6: a substitution that has closed
    ['echo "$(npm ci)$(date)"'],
    ['echo "$(npm ci) $(true)"'],
    ['A=$(npm ci 2>&1); B=$(date)'],
    ['OUT=$(npm ci --prefix $(pwd))'], // nested: the cut is inside a substitution
    ['OUT=$(yarn install --cwd $(pwd))'],
    ['echo $(npm install $(echo deps))'],
    ["echo 'multi\nline' && X=$(npm ci)"], // SEC-18: a single quote that spans lines
    ["Don't forget: $(npm ci)"], // TPA-8, CRO-7: a quote that is no quote
    ['echo "$(echo "it\'s" $(npm ci))"'],
  ])('%j runs the scripts', run => {
    expect(severities(run)).toEqual(['medium']);
  });
  it('a character U+0001 in the script is no substitution (SEC-17, TDA-6, TPA-9)', () => {
    expect(
      substitutionCommandsOf('X=$(npm install \u0001 left-pad)').filter(
        (c: string[]) => c[0] === 'npm'
      )
    ).toEqual([['npm', 'install', '\u0001', 'left-pad']]);
  });
  it.each([['# Use `npm ci` here, not `npm install`'], ['  # X=$(npm ci)']])(
    'a comment line %j is not read (TPA-7)',
    run => {
      expect(severities(`${run}\nnpm ci --ignore-scripts`)).toEqual([]);
    }
  );
});

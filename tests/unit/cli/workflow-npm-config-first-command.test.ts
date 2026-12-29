// @vitest-environment node
/**
 * `npm config set ignore-scripts true` is read as stopping the scripts only when it is the first line of the script, in full.
 * Anywhere else it may not run (`false &&`, `if`, `&`, a heredoc, a string that spans lines) or may not take effect (`sudo`,
 * `HOME=`). A script that names `userconfig`, sets `HOME=` or runs a package manager with `sudo` is not trusted to have an env
 * of `true` in effect either. `--ignore-scripts` of an install counts only when nothing else in the command names the setting
 * and the next token is not `false`.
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
  const dir = mkdtempSync(join(tmpdir(), 'cvr-npmfirst-'));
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
const SET = 'npm config set ignore-scripts true';

describe('a config set that is not the first line does not stop the scripts', () => {
  const cases: Record<string, string> = {
    'false &&': `false && ${SET}\nnpm ci`,
    if: `if false; then\n${SET}\nfi\nnpm ci`,
    background: `${SET} &\nnpm ci`,
    heredoc: `cat <<EOF\n${SET}\nEOF\nnpm ci`,
    'multi-line string': `echo "\n${SET}\n"\nnpm ci`,
    sudo: `sudo ${SET}\nnpm ci`,
    'HOME=': `HOME=/tmp ${SET}\nnpm ci`,
    'second line': `echo hi\n${SET}\nnpm ci`,
    'with more on the line': `${SET} && echo hi\nnpm ci`,
  };
  for (const [name, script] of Object.entries(cases)) {
    it(name, () => {
      expect(installScripts('', script)).toEqual(['medium']);
    });
  }
});

describe('a script that may change the config npm reads', () => {
  it('--userconfig', () => {
    expect(installScripts(TRUE_ENV, 'npm ci --userconfig /tmp/rc')).toEqual([
      'medium',
    ]);
  });

  it('HOME= in front of the install', () => {
    expect(installScripts(TRUE_ENV, 'HOME=/tmp npm ci')).toEqual(['medium']);
  });

  it('sudo npm ci', () => {
    expect(installScripts(TRUE_ENV, 'sudo npm ci')).toEqual(['medium']);
  });

  it('the first-line config set with HOME= later', () => {
    expect(installScripts('', `${SET}\nexport HOME=/tmp\nnpm ci`)).toEqual([
      'medium',
    ]);
  });
});

describe('--ignore-scripts that is undone in the same command', () => {
  it('--ignore-scripts --no-ignore-script', () => {
    expect(
      installScripts('', 'npm ci --ignore-scripts --no-ignore-script')
    ).toEqual(['medium']);
  });

  it('--ignore-scripts false', () => {
    expect(installScripts('', 'npm ci --ignore-scripts false')).toEqual([
      'medium',
    ]);
  });

  it('--ignore-scripts with --ignore-scripts=false', () => {
    expect(
      installScripts('', 'npm ci --ignore-scripts --ignore-scripts=false')
    ).toEqual(['medium']);
  });

  it('--ignore-scripts with a cut-short negation', () => {
    expect(installScripts('', 'npm ci --ignore-scripts --no-ig')).toEqual([
      'medium',
    ]);
  });
});

describe('forms that still stop scripts', () => {
  it('the config set on the first line, with blank and comment lines before it', () => {
    expect(installScripts('', `\n# stop them\n${SET}\nnpm ci`)).toEqual([]);
  });

  it('the config set on the first line, with spaces around it', () => {
    expect(installScripts('', `  ${SET}  \nnpm ci`)).toEqual([]);
  });

  it('--ignore-scripts alone', () => {
    expect(installScripts('', 'npm ci --ignore-scripts')).toEqual([]);
  });

  it('--ignore-scripts true', () => {
    expect(installScripts('', 'npm ci --ignore-scripts true')).toEqual([]);
  });

  it('an env of true alone', () => {
    expect(installScripts(TRUE_ENV, 'npm ci')).toEqual([]);
  });
});

describe('a script that an anchor shares among steps is read for each step in its own state', () => {
  type Located = Found & { job: string; step: number };
  function audit(jobs: string) {
    const dir = mkdtempSync(join(tmpdir(), 'cvr-npmshared-'));
    sandboxes.push(dir);
    const wf = join(dir, '.github/workflows');
    mkdirSync(wf, { recursive: true });
    writeFileSync(
      join(wf, 't.yml'),
      `name: t\non: push\npermissions: {}\njobs:\n${jobs}`
    );
    return (auditDirectory(wf, { public: false }).findings as Located[])
      .filter(f => f.rule === 'install-scripts')
      .map(f => `${f.job}:${f.step}:${f.severity}`);
  }

  it('an install under the env of each step', () => {
    expect(
      audit(
        '  j:\n    runs-on: x\n    steps:\n      - run: &r npm ci\n      - run: *r\n        env:\n          npm_config_ignore_scripts: true\n      - run: *r\n        env:\n          npm_config_ignore_scripts: false\n'
      )
    ).toEqual(['j:0:medium', 'j:2:medium']);
  });

  it('a config set on the first line under the env of each step', () => {
    expect(
      audit(
        `  j:\n    runs-on: x\n    steps:\n      - run: &r |\n          ${SET}\n          npm ci\n      - run: *r\n        env:\n          npm_config_ignore_scripts: false\n`
      )
    ).toEqual(['j:1:medium']);
  });

  it('pnpm of a different major in each job', () => {
    expect(
      audit(
        '  a:\n    runs-on: x\n    steps:\n      - uses: pnpm/action-setup@v4\n        with:\n          version: 10\n      - &p\n        run: pnpm install\n  b:\n    runs-on: x\n    steps:\n      - uses: pnpm/action-setup@v4\n        with:\n          version: 9\n      - *p\n'
      )
    ).toEqual(['b:1:medium']);
  });

  it('before and after a step that writes the setting to $GITHUB_ENV', () => {
    expect(
      audit(
        '  j:\n    runs-on: x\n    env:\n      npm_config_ignore_scripts: true\n    steps:\n      - &s\n        run: npm ci\n      - run: echo "npm_config_ignore_scripts=false" >> "$GITHUB_ENV"\n      - *s\n'
      )
    ).toEqual(['j:2:medium']);
  });
});

describe('the word after --ignore-scripts, read as the shell and GitHub give it to npm', () => {
  it.each([
    ['npm ci --ignore-scripts "false"'],
    ["npm ci --ignore-scripts 'false'"],
    ['npm ci --ignore-scripts \\false'],
    ['npm ci --ignore-scripts $IGNORE'],
    ['npm ci --ignore-scripts ${{ inputs.ignore }}'],
    ['npm ci --ignore-scripts `echo false`'],
    ['npm ci --ignore-scripts --ignore-scripts false'],
    ['npm ci --ignore-scripts=true --ignore-scripts false'],
  ])('%s may run the scripts', script => {
    expect(installScripts('', script)).toEqual(['medium']);
  });

  it.each([
    ['npm ci --ignore-scripts false --ignore-scripts'],
    ['npm ci --ignore-scripts --no-audit'],
    ['npm ci --ignore-scripts'],
  ])('%s stops the scripts', script => {
    expect(installScripts('', script)).toEqual([]);
  });
});

describe('a script that may move HOME or switch the user after the config set', () => {
  it.each([
    ['HOME+=/x'],
    ['printf -v HOME /tmp'],
    ['read -r HOME <<< /tmp'],
    ['$env:HOME = "/tmp"'],
    ['su root -c "id"'],
    ['doas sh -c "id"'],
  ])('%s', line => {
    expect(installScripts('', `${SET}\n${line}\nnpm ci`)).toEqual(['medium']);
  });

  it('a read of $HOME or ${HOME} is not a move', () => {
    expect(
      installScripts('', `${SET}\necho "$HOME" "\${HOME}/x"\nnpm ci`)
    ).toEqual([]);
  });
});

describe('a config set whose words are not split by bash', () => {
  it('a no-break space between the words', () => {
    expect(
      installScripts('', 'npm config set ignore-scripts true\nnpm ci')
    ).toEqual(['medium']);
  });

  it('a line of only a no-break space is not blank', () => {
    expect(installScripts('', ` \n${SET}\nnpm ci`)).toEqual(['medium']);
  });

  it('spaces and tabs around the words still count', () => {
    expect(installScripts('', `\t${SET} \nnpm ci`)).toEqual([]);
  });
});

describe('a user switch that runs an install as another user, read per command', () => {
  const env = '    env:\n      npm_config_ignore_scripts: true\n';
  it.each([
    ['sudo apt-get install -y libvips\nnpm ci'],
    ['echo https://example.su/x\nnpm ci'],
    ['sudo apt-get update && sudo apt-get install -y x && npm ci'],
    ['sudo ln -s /a /b\nsudo sed -i s/a/b/ f\nnpm ci'],
    ['sudo -u postgres psql -c "select 1"\nnpm ci'],
    ['sudo ./scripts/setup.sh\nnpm ci'],
    ['echo x | sudo tee /etc/x\nnpm ci'],
    ['# run sudo bash setup.sh by hand once\nnpm ci'],
  ])('%s keeps the env', script => {
    expect(installScripts(env, script)).toEqual([]);
  });

  it.each([
    ['sudo npm ci'],
    ['sudo FOO=1 npm install'],
    ["sudo bash <<'EOF'\nnpm ci\nEOF"],
    ['sudo -s <<EOF\nnpm ci\nEOF'],
    ["cat > x.sh <<'EOF'\nnpm ci\nEOF\nsudo bash x.sh\nnpm ci"],
    ["su - u -c 'id'\nnpm ci"],
  ])('%s is not trusted to keep the env', script => {
    expect(installScripts(env, script)).toEqual(['medium']);
  });
});

describe('a .npmrc that the script writes or removes', () => {
  const env = '    env:\n      npm_config_ignore_scripts: true\n';
  it.each([
    ['echo "//npm.pkg.github.com/:_authToken=x" >> ~/.npmrc\nnpm ci'],
    ['echo "registry=x" > .npmrc\nnpm ci'],
    ['rm -f ~/.npmrc\nnpm ci'],
  ])('%s keeps the env, which outranks .npmrc', script => {
    expect(installScripts(env, script)).toEqual([]);
  });

  it.each([
    ['echo "//registry.npmjs.org/:_authToken=x" > ~/.npmrc'],
    ['rm -f ~/.npmrc'],
    ['cp ci/npmrc ~/.npmrc'],
  ])('%s after the config set may drop it', line => {
    expect(installScripts('', `${SET}\n${line}\nnpm ci`)).toEqual(['medium']);
  });
});

describe('HOME and USERPROFILE set in other ways', () => {
  it.each([[': ${HOME:=/tmp}'], ['$env:USERPROFILE = "C:\\tmp"']])(
    '%s after the config set',
    line => {
      expect(installScripts('', `${SET}\n${line}\nnpm ci`)).toEqual(['medium']);
    }
  );

  it('a read of USERPROFILE is not a move', () => {
    expect(
      installScripts('', `${SET}\necho "$env:USERPROFILE\\cache"\nnpm ci`)
    ).toEqual([]);
  });
});

describe('words after --ignore-scripts that cannot be false, and --', () => {
  it.each([
    ['npm i --ignore-scripts "typescript@${TS}"'],
    ['npm install --ignore-scripts foo@${{ inputs.v }}'],
  ])('%s stops the scripts', script => {
    expect(installScripts('', script)).toEqual([]);
  });

  it.each([
    ['npm ci --ignore-scripts {false,}'],
    ['npm ci --ignore-scripts fal{s,}e'],
    ['npm ci --ignore-scripts fals?'],
    ['npm ci --ignore-scripts false>log'],
    ['npm ci --ignore-scripts false&'],
    ['npm ci -- --ignore-scripts'],
  ])('%s may run the scripts', script => {
    expect(installScripts('', script)).toEqual(['medium']);
  });
});

describe('a redirection after --ignore-scripts is not the next word', () => {
  it.each([
    ['npm ci --ignore-scripts > install.log'],
    ['npm ci --ignore-scripts >/dev/null 2>&1'],
    ['npm ci --ignore-scripts &> log'],
    ['npm ci --ignore-scripts < /dev/null'],
    ['npm ci --ignore-scripts &'],
    ['yarn install --ignore-scripts > /dev/null'],
  ])('%s stops the scripts', script => {
    expect(installScripts('', script)).toEqual([]);
  });

  it.each([['npm ci --- --ignore-scripts'], ['npm ci "--" --ignore-scripts']])(
    '%s ends the flags before --ignore-scripts',
    script => {
      expect(installScripts('', script)).toEqual(['medium']);
    }
  );
});

describe('a package manager in a path under sudo is not an install', () => {
  const env = '    env:\n      npm_config_ignore_scripts: true\n';
  it.each([
    ['sudo chown -R $USER ~/.npm\nnpm ci'],
    ['sudo mkdir -p /opt/pnpm-store\nnpm ci'],
    ['echo deb x | sudo tee /etc/apt/sources.list.d/yarn.list\nnpm ci'],
  ])('%s keeps the env', script => {
    expect(installScripts(env, script)).toEqual([]);
  });

  it('sudo with the path of npm does not keep the env of a later install', () => {
    expect(
      installScripts(env, 'sudo /usr/local/bin/npm config list\nnpm ci')
    ).toEqual(['medium']);
  });
});

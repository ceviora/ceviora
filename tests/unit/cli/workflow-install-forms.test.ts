// @vitest-environment node
/**
 * The rules read more forms as touching `npm_config_ignore_scripts`, and only upwards.
 * A launcher runs its command elsewhere (TPA-4), a `--ignore-scripts` that does not stop the scripts is no safe naming
 * (TPA-5), and whether a step may write `$GITHUB_ENV` is decided in one place, with its line continuations (TDA-3, SEC-8).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';
import {
  commandsOf,
  prefixCommandsOf,
} from '../../../cli/lib/workflow-shell.mjs';

const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

type Found = { rule: string; severity: string; step: number };
function audit(text: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-forms-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, 't.yml'), text);
  return auditDirectory(wf, { public: false }).findings as Found[];
}
const y = (v: unknown) => JSON.stringify(v);
const TRUE_ENV = '    env:\n      npm_config_ignore_scripts: true\n';
const job = (steps: string, env = TRUE_ENV, on = 'push') =>
  `name: t\non: ${on}\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n${env}    steps:\n${steps}`;
const step = (run: string) => `      - run: ${y(run)}\n`;
const installs = (run: string, env = TRUE_ENV) =>
  audit(job(step(run), env))
    .filter(f => f.rule === 'install-scripts')
    .map(f => f.severity);

describe('a launcher runs its command without the env of the job (TPA-4)', () => {
  it.each([
    ['docker run --rm node:22 npm ci'],
    ['docker run -v "$PWD:/w" -w /w node:22 npm ci'],
    ['podman exec app yarn install'],
    ['docker compose run --rm web npm install'],
    ['docker-compose exec web npm install'],
    ['kubectl exec deploy/app -- npm ci'],
    ['ssh build@host npm ci'],
    ['ssh host <<EOF\nnpm ci\nEOF'],
    ['sudo chroot /srv/root npm ci'],
    ["'docker' run node npm ci"],
  ])('%j is read as touching the setting', run => {
    expect(installs(run)).toEqual(['medium']);
  });
  it.each([
    ['docker build .\nnpm ci'], // no `run` or `exec`: the install runs on the runner
    ['docker run --rm alpine true && npm ci'], // the install is another command
    ['ssh-keygen -t ed25519 -f k -N ""\nnpm ci'],
    ['echo docker\nnpm ci'],
    ['docker pull node:22\nnpm ci'],
  ])('%j is not', run => {
    expect(installs(run)).toEqual([]);
  });
});

describe('a --ignore-scripts that does not stop the scripts is no safe naming (TPA-5)', () => {
  it.each([
    ['npm --ignore-scripts false ci'],
    ['npm ci --ignore-scripts false'],
    ['npm ci --ignore-scripts=false'],
  ])('%j with the env true', run => {
    expect(installs(run)).toEqual(['medium']);
  });
  it('a flag that stops the scripts is still a safe naming', () => {
    expect(installs('npm ci --ignore-scripts')).toEqual([]);
    expect(installs('npm ci --ignore-scripts\nnpm run build')).toEqual([]);
  });
});

describe('$GITHUB_ENV split by a line continuation (TDA-3, SEC-8)', () => {
  const scripts = (text: string) =>
    audit(text)
      .filter(f => f.rule === 'script-injection')
      .map(f => [f.step, f.severity]);
  it('the trace of an env.NAME is unknown after a step that writes it so', () => {
    expect(
      scripts(
        job(
          step('echo "T=${{ github.sha }}" >> "$GITHUB_\\\nENV"') +
            step('echo ${{ env.T }}'),
          '    env:\n      T: safe\n',
          'pull_request'
        )
      )
    ).toEqual([[1, 'medium']]);
  });
  it('the guard of the setting reads it the same way', () => {
    expect(
      audit(
        job(
          step('echo "npm_config_ignore_scripts=false" >> $GITHUB_\\\nENV') +
            step('npm ci')
        )
      )
        .filter(f => f.rule === 'install-scripts')
        .map(f => [f.step, f.severity])
    ).toEqual([[1, 'medium']]);
  });
  it('a script without a continuation is read as it is', () => {
    expect(
      scripts(
        job(
          step('echo "A=1" >> "$GITHUB_OUTPUT"') + step('echo ${{ env.T }}'),
          '    env:\n      T: safe\n',
          'pull_request'
        )
      )
    ).toEqual([]);
  });
});

describe('a command behind a prefix that hides it is read (TPA-3, TPA-12, SEC-21)', () => {
  const plain = (run: string) => installs(run, '');
  it.each([
    ['case "$PM" in\n  npm) npm ci ;;\n  yarn) yarn install ;;\nesac'],
    ['case "$PM" in\n  npm)npm ci ;;\nesac'], // no blank after the label
    ['case "$PM" in npm) npm ci ;; esac'],
    ['case $x in a)npm ci --prefix $(pwd);; esac'],
    ['case "$PM" in\n  npm|pnpm) npm ci ;;\nesac'],
    ['case "$PM" in\n  (npm) npm ci ;;\nesac'],
    ['case "$PM" in\n  npm) echo hi && npm ci ;;\nesac'], // a second command after the label
    ['f() { yarn; }\nf'],
    ['f () { npm ci; }'],
    ['function f() { npm ci; }'],
    ['((npm ci) || exit 1)'],
    ['((npm ci) )'],
    ['$(true)npm ci $(pwd)'],
    ['case "$OS" in\n  Linux) npm ci ;;\nesac'], // read by commandsOf already
    ['command -p yarn install'],
    ['command -- npm ci'],
  ])('%j runs the scripts', run => {
    expect(plain(run)).toEqual(['medium']);
  });
  it.each([
    ['case "$PM" in\n  npm) npm ci --ignore-scripts ;;\nesac'],
    ['f() { npm ci --ignore-scripts; }'],
    ['((npm ci --ignore-scripts) || exit 1)'],
    ['case "$PM" in\n  npm) echo npm ci ;;\nesac'],
    ['case "$PM" in\n  npm) npm test ;;\nesac'],
    ['case "$PM" in\n  npm) # npm ci\nesac'], // a comment after the label
    ['case "$PM" in\n  npm)\nesac'],
  ])('%j does not', run => {
    expect(plain(run)).toEqual([]);
  });
  it('a cut-short flag behind a prefix touches the setting', () => {
    expect(installs('case "$PM" in\n  npm) npm ci --no-ig ;;\nesac')).toEqual([
      'medium',
    ]);
  });
});

describe('round 1: a package manager with no word after it behind a prefix (TPA-1, CRO-1)', () => {
  const plain = (run: string) => installs(run, '');
  it.each([
    ['command -p yarn'],
    ['command -- yarn'],
    ['command -p yarn --frozen-lockfile'],
    ['case "$OS" in\n  Linux) yarn --frozen-lockfile ;;\nesac'],
    ['case "$PM" in\n  npm) npm ci --ignore-scripts ;;\n  *) yarn ;;\nesac'],
    ['case $x in a) yarn ;; esac'],
    ['function f { yarn; }\nf'],
    ['function f() { yarn; }\nf'],
    ['case "$PM" in\n  "npm") npm ci ;;\nesac'],
    ['case "$PM" in\n  \'npm\') npm ci ;;\nesac'],
    ['case "$PM" in\n  npm ) npm ci ;;\nesac'],
  ])('%j runs the scripts', run => {
    expect(plain(run)).toEqual(['medium']);
  });
  it.each([
    ['case "$PM" in\n  a) echo yarn ;;\nesac'],
    ['command -p yarn --version'],
    ['case "$PM" in\n  *) echo hi ;;\nesac'],
  ])('%j does not', run => {
    expect(plain(run)).toEqual([]);
  });
});

describe('round 1: a comment after the command behind a prefix is no flag (CRO-2, TPA-3)', () => {
  it.each([
    ['case "$PM" in\n  npm) npm ci # --ignore-scripts\nesac'],
    ['case $x in a)npm ci # --ignore-scripts\nesac'],
    ['$(true)npm ci # --ignore-scripts'],
    ['((npm ci # --ignore-scripts'],
  ])('%j runs the scripts', run => {
    expect(installs(run, '')).toEqual(['medium']);
  });
});

describe('round 1: each launcher and verb is read on its own (CRO-3, SEC-1)', () => {
  it.each([
    ['chroot /srv/root npm ci'], // without sudo, which is read on its own
    ['docker exec app npm ci'],
    ['podman run img npm ci'],
    ['docker-compose run web npm ci'],
    ['OUT=$(ssh host npm ci)'], // a launcher behind `$(`, a backquote or a case label
    ['echo `ssh host npm ci`'],
    ['echo $(docker run node npm ci)'],
    ['case $x in a)ssh h npm ci;; esac'],
  ])('%j with the env true', run => {
    expect(installs(run)).toEqual(['medium']);
  });
  it('a launcher with a verb needs the verb', () => {
    expect(installs('docker build --build-arg PM=npm .\nnpm ci')).toEqual([]);
  });
  it('a cut-short flag behind a prefix touches the setting where commandsOf does not see it', () => {
    expect(installs('case $x in a)npm ci --no-ig;; esac')).toEqual(['medium']);
  });
  it('a $GITHUB_OUTPUT split by a line continuation carries the head', () => {
    const text =
      'name: t\non: pull_request_target\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n' +
      step(
        'echo "ref=${{ github.event.pull_request.head.sha }}" >> "$GITHUB_\\\nOUTPUT"'
      ).replace('      - run:', '      - id: s\n        run:') +
      '      - uses: actions/checkout@v4\n        with:\n          ref: ${{ steps.s.outputs.ref }}\n';
    expect(
      audit(text)
        .filter(f => f.rule === 'pwn-request')
        .map(f => f.severity)
    ).toContain('critical');
  });
});

describe('the prefix reading reads only the parts that name a package manager (TPA-2)', () => {
  // the CPU time of this thread (the other test files run in other threads of the same process), the least of three
  // rounds taken in turn, so that a busy moment does not count
  const cpuMs = (run: () => void) => {
    const t0 = process.threadCpuUsage();
    run();
    const used = process.threadCpuUsage(t0);
    return (used.user + used.system) / 1000;
  };
  it.each([['a)b;'], ['((a;'], [')a$(;']])(
    'a MiB of %j costs less than commandsOf does',
    unit => {
      const run = unit.repeat(Math.ceil((1 << 20) / unit.length));
      const base: number[] = [];
      const prefixed: number[] = [];
      for (let round = 0; round < 3; round++) {
        base.push(cpuMs(() => commandsOf(run)));
        prefixed.push(cpuMs(() => prefixCommandsOf(run)));
      }
      expect(Math.min(...prefixed)).toBeLessThan(Math.min(...base));
    }
  );
});

describe('round 2: what a launcher and a prefix read (SEC-6, SEC-7, CRO-4, CRO-5, CRO-6, TPA-6)', () => {
  it.each([
    ['docker --context $(kubectl config current-context) run node npm ci'], // SEC-6: each launcher keeps its verb
    ['docker --context `kubectl config current-context` run node npm ci'],
    ['OUT="$(ssh host npm ci)"'], // a launcher behind a quote and `$(`
  ])('%j with the env true', run => {
    expect(installs(run)).toEqual(['medium']);
  });
  it.each([
    ['GIT_SSH_COMMAND="ssh -i key" npm ci'], // CRO-4, TPA-6: an assignment whose value names a launcher
    ['RSYNC_RSH=ssh npm ci'],
    ['X=chroot npm ci'],
  ])('%j with the env true is no launcher', run => {
    expect(installs(run)).toEqual([]);
  });
  it.each([
    ['case "$PM" in\n  npm) npm ci "a #b" --ignore-scripts ;;\nesac'], // SEC-7, CRO-5: a `#` inside quotes is no comment
  ])('%j stops the scripts', run => {
    expect(installs(run, '')).toEqual([]);
  });
  it('a word after a quoted `#` is read: the flag after it counts', () => {
    expect(
      installs(
        'case $x in a)npm ci --ignore-scripts "x #y" --ignore-scripts=false;; esac',
        ''
      )
    ).toEqual(['medium']);
  });
  it.each([
    ['case "$PM" in\n  "npm") NODE_ENV=production npm ci ;;\nesac'], // CRO-6: only the quoted label reads these
    ['case "$PM" in\n  "npm") sudo npm ci ;;\nesac'],
  ])('%j runs the scripts', run => {
    expect(installs(run, '')).toEqual(['medium']);
  });
});

describe('the launchers of one command are read in linear time', () => {
  it('900 KB of launchers behind `$(` reads each word against a few verbs', () => {
    // (under the size limit of a workflow file, 1 MiB, so that the script is read; an install without the flag after it
    // shows that it was)
    const run = 'a=$(docker $(kubectl $(podman x '.repeat(
      Math.ceil(900_000 / 33)
    );
    const t0 = process.threadCpuUsage();
    expect(installs(`${run}\nnpm ci`, '')).toEqual(['medium']);
    const used = process.threadCpuUsage(t0);
    // (each word tested against every launcher seen before took minutes)
    expect((used.user + used.system) / 1000).toBeLessThan(10_000);
  });
});

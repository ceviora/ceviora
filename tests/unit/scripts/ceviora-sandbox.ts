/**
 * What the tests of ./ceviora share: a checkout in a temporary directory with a Docker that is only a script (it records
 * what it is asked and answers from environment variables), a runner, a runner with a terminal (a pty, through python3),
 * and the removal of every temporary directory at the end. Not a test file.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ROOT = join(__dirname, '..', '..', '..');
export const SCRIPT = join(ROOT, 'ceviora');

const made: string[] = [];

/** A temporary directory that `cleanupTemporary` removes. */
export function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

export function cleanupTemporary(): void {
  for (const dir of made.splice(0))
    rmSync(dir, { recursive: true, force: true });
}

/** A Docker that records its calls (DOCKER_CALLS) and answers from FAKE_* variables; see the cases below. */
const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" >> "\${DOCKER_CALLS:-/dev/null}"
[ -z "\${DOCKER_ENV_LOG:-}" ] || env | sort >> "$DOCKER_ENV_LOG"
[ -z "\${FAKE_FAIL:-}" ] || case "$*" in *"$FAKE_FAIL"*)
  # FAKE_FAIL_AFTER=N lets the first N calls that match through (the later ones fail)
  n=$(cat "\${DOCKER_CALLS}.n" 2>/dev/null || echo 0); echo $((n + 1)) > "\${DOCKER_CALLS}.n"
  [ "$n" -ge "\${FAKE_FAIL_AFTER:-0}" ] && { echo "failed on purpose" >&2; exit 1; };;
esac
case "$*" in
  "compose version"*) echo 2.35.1; exit 0;;
  "info") exit 0;;
  "volume ls"*)
    [ -f "\${DOCKER_CALLS}.gone" ] && exit 0
    [ -n "\${FAKE_VOLUME:-}" ] && printf '%s\\n' ceviora-demo_postgres_data ceviora-prod_postgres_data ceviora-prod_redis_data
    exit 0;;
  "volume inspect"*)
    [ -f "\${DOCKER_CALLS}.gone" ] && exit 1
    [ -n "\${FAKE_VOLUME:-}" ] || exit 1
    case "$*" in *" -f "*) echo "\${FAKE_VOLUME_LABEL-1}";; esac
    exit 0;;
  "volume rm"*) [ -n "\${FAKE_VOLUME_STICKY:-}" ] || touch "\${DOCKER_CALLS}.gone"; exit 0;;
  "network ls"*) [ -n "\${FAKE_NETWORK:-}" ] && echo ceviora-demo-network; exit 0;;
  "network inspect"*)
    [ -n "\${FAKE_NETWORK:-}" ] || exit 1
    case "$*" in *" -f "*) echo "\${FAKE_NETWORK_LABEL-1}";; esac
    exit 0;;
  "container inspect"*) exit 1;;
  "image ls"*)
    case "$*" in *"label=io.github.ceviora.demo=1"*) for i in \${FAKE_LABELLED:-}; do echo "$i"; done;; esac
    exit 0;;
  "ps -a --format"*) for n in \${FAKE_NAMES:-}; do echo "$n"; done; exit 0;;
  "ps -aq"*)
    case "$*" in
      *"label=io.github.ceviora.demo=1"*) [ -n "\${FAKE_CONTAINERS:-}" ] && echo "$FAKE_CONTAINERS";;
      *"label=com.docker.compose.project="*) [ -n "\${FAKE_CONTAINERS:-}\${FAKE_FOREIGN:-}" ] && echo "\${FAKE_CONTAINERS:-} \${FAKE_FOREIGN:-}" | tr ' ' '\\n' | grep .;;
    esac
    exit 0;;
  "image rm"*) [ -n "\${FAKE_IMAGE_RM_FAIL:-}" ] && exit 1; exit 0;;
  "rm -f"*|"stop"*|"network rm"*) exit 0;;
esac
case "$*" in
  *" ps "*) [ -n "\${FAKE_RUNNING:-}" ] && echo "$FAKE_RUNNING"; exit 0;;
  *" down"*)
    [ -n "\${FAKE_FAIL_DOWN:-}" ] && exit 1
    case "$*" in *" down -v"*) [ -n "\${FAKE_VOLUME_STICKY:-}" ] || touch "\${DOCKER_CALLS}.gone";; esac
    exit 0;;
  *" run "*" tools "*) cat > "\${DOCKER_STDIN:-/dev/null}"; exit 0;;
  *" run "*" seed"*) [ -n "\${FAKE_SEED_REFUSE:-}" ] && { echo "demo seed: refused: x"; exit 1; }; exit 0;;
  *" build"*) [ -n "\${FAKE_BUILD_FAIL:-}" ] && { echo boom >&2; exit 1; }; exit 0;;
esac
exit 0
`;

export interface Sandbox {
  dir: string;
  bin: string;
  checkout: string;
  home: string;
  calls: string;
  stdin: string;
  envLog: string;
}

/** A checkout with a Docker script: the recording one unless `dockerBody` is given. */
export function sandbox(dockerBody?: string): Sandbox {
  const dir = tmp('ceviora-sb-');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'docker'),
    dockerBody === undefined
      ? FAKE_DOCKER
      : `#!/usr/bin/env bash\n${dockerBody}\n`
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const checkout = join(dir, 'checkout');
  mkdirSync(checkout);
  for (const f of [
    'ceviora',
    'docker-compose.yml',
    'docker-compose.demo.yml',
    'Dockerfile',
  ])
    copyFileSync(join(ROOT, f), join(checkout, f));
  chmodSync(join(checkout, 'ceviora'), 0o755);
  return {
    dir,
    bin,
    checkout,
    home: join(dir, 'home'),
    calls: join(dir, 'calls'),
    stdin: join(dir, 'stdin'),
    envLog: join(dir, 'env'),
  };
}

function baseEnv(
  sb: Sandbox,
  extra: Record<string, string>
): Record<string, string> {
  return {
    PATH: `${sb.bin}:/usr/bin:/bin`,
    HOME: sb.dir,
    CEVIORA_DEMO_HOME: sb.home,
    DOCKER_CALLS: sb.calls,
    DOCKER_STDIN: sb.stdin,
    LANG: 'C',
    ...extra,
  };
}

export function run(
  sb: Sandbox,
  args: string[],
  env: Record<string, string> = {}
) {
  return spawnSync('bash', [join(sb.checkout, 'ceviora'), ...args], {
    cwd: sb.checkout,
    encoding: 'utf8',
    input: '',
    env: baseEnv(sb, env),
  });
}

/** Calls a function of the script (it is sourced, not run). */
export function bash(script: string, env: Record<string, string> = {}) {
  return spawnSync('bash', ['-c', `source "${SCRIPT}"; ${script}`], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: tmpdir(), LANG: 'C', ...env },
  });
}

/** A loopback port that is free now (taken from the system and given back), so that no test depends on a fixed number. */
export function freePort(): number {
  const r = spawnSync(
    process.execPath,
    [
      '-e',
      "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})",
    ],
    { encoding: 'utf8' }
  );
  return Number(r.stdout.trim());
}

/**
 * Puts a wrapper for each of `commands` first on the PATH of the run (in the sandbox's bin): it appends its arguments and its
 * environment to `record`, then runs the real command. Used to prove that a value never reaches an argument or an environment.
 */
export function recordCommands(sb: Sandbox, commands: string[]): string {
  const record = join(sb.dir, 'record');
  for (const name of commands) {
    const wrapper = join(sb.bin, name);
    writeFileSync(
      wrapper,
      `#!/bin/bash\n{ echo "ARGS: ${name} $*"; env; } >> "${record}"\nreal=$(PATH=/usr/bin:/bin command -v ${name})\nexec "$real" "$@"\n`
    );
    chmodSync(wrapper, 0o755);
  }
  return record;
}

export const hasPython =
  spawnSync('python3', ['-c', 'import pty'], { encoding: 'utf8' }).status === 0;

const PTY = `
import os, pty, select, sys, json, time, signal
cfg = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.chdir(cfg['cwd'])
    os.execvpe(cfg['argv'][0], cfg['argv'], cfg['env'])
buf = ''; out = ''; i = 0; start = time.time(); status = None
while time.time() - start < cfg['timeout']:
    r, _, _ = select.select([fd], [], [], 0.5)
    if r:
        try: data = os.read(fd, 4096).decode(errors='replace')
        except OSError: break
        if not data: break
        buf += data; out += data
        if i < len(cfg['answers']) and cfg['answers'][i][0] in buf:
            time.sleep(0.4)  # let the script turn the echo off before the answer is typed\n            os.write(fd, (cfg['answers'][i][1] + '\\n').encode()); i += 1; buf = ''
# a child that has not finished by now is killed (a zombie that already exited is not harmed), then reaped
try:
    os.kill(pid, signal.SIGKILL)
except ProcessLookupError:
    pass
try:
    _, st = os.waitpid(pid, 0); status = os.waitstatus_to_exitcode(st)
except ChildProcessError:
    pass
print(json.dumps({'status': status, 'out': out, 'answered': i}))
`;

/** Runs the script with a terminal: each answer is typed when its prompt (a substring of the output) appears. */
export function ptyRun(
  sb: Sandbox,
  args: string[],
  answers: [string, string][],
  env: Record<string, string> = {},
  timeout = 20
): { status: number | null; out: string; answered: number } {
  const cfg = {
    cwd: sb.checkout,
    argv: ['bash', join(sb.checkout, 'ceviora'), ...args],
    env: baseEnv(sb, env),
    answers,
    timeout,
  };
  // shorter than the 30 s limit of a test, so that a hang is reported here and not as a test timeout
  const r = spawnSync('python3', ['-I', '-c', PTY, JSON.stringify(cfg)], {
    encoding: 'utf8',
    timeout: (timeout + 5) * 1000,
    killSignal: 'SIGKILL',
  });
  if (!r.stdout)
    return {
      status: null,
      out: `no answer from the terminal run (${r.error?.message ?? 'killed'})`,
      answered: -1,
    };
  return JSON.parse(r.stdout) as {
    status: number | null;
    out: string;
    answered: number;
  };
}

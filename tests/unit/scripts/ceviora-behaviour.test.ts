// @vitest-environment node
/**
 * ./ceviora, the parts that break quietly: what it remembers, what it refuses, what it never prints or passes on. Docker is a
 * script (ceviora-sandbox.ts), so nothing here starts a container. Each test names what it guards; breaking that part of the
 * script makes the test fail.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  SCRIPT,
  bash,
  cleanupTemporary,
  hasPython,
  ptyRun,
  run,
  sandbox,
  tmp,
  freePort,
} from './ceviora-sandbox';
import type { Sandbox } from './ceviora-sandbox';

afterAll(cleanupTemporary);

// values that must never appear in what the script prints or passes on
const OUTSIDE = 'from-outside';
const LOUD = 'must-not-be-shown';

const SECRET_NAMES = [
  'CEVIORA_DEMO_POSTGRES_PASSWORD',
  'CEVIORA_DEMO_APP_DB_PASSWORD',
  'CEVIORA_DEMO_MIGRATE_DB_PASSWORD',
  'CEVIORA_DEMO_REDIS_PASSWORD',
  'CEVIORA_DEMO_JWT_SECRET',
  'CEVIORA_DEMO_JWT_REFRESH_SECRET',
  'CEVIORA_DEMO_PASSWORD',
];

function writeDemoHome(
  sb: Sandbox,
  opts: { port: number; lang?: 'en' | 'ja'; names?: string[] }
) {
  mkdirSync(sb.home, { recursive: true });
  const names = opts.names ?? SECRET_NAMES;
  writeFileSync(
    join(sb.home, 'demo.env'),
    names.map(n => `${n}=${'a'.repeat(32)}`).join('\n') + '\n',
    { mode: 0o600 }
  );
  writeFileSync(
    join(sb.home, 'ports.yml'),
    `services:\n  app:\n    ports: !override\n      - '127.0.0.1:${opts.port}:33000'\n`
  );
  if (opts.lang) writeFileSync(join(sb.home, 'lang'), `${opts.lang}\n`);
}

/** Something listening on a loopback port, for the duration of `body`. */
async function withListener<T>(body: (port: number) => Promise<T>): Promise<T> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    return await body((server.address() as AddressInfo).port);
  } finally {
    server.close();
  }
}

function runAsync(
  sb: Sandbox,
  args: string[],
  env: Record<string, string> = {}
) {
  return new Promise<{ status: number | null; out: string }>(resolve => {
    const child = spawn('bash', [join(sb.checkout, 'ceviora'), ...args], {
      cwd: sb.checkout,
      env: {
        PATH: `${sb.bin}:/usr/bin:/bin`,
        HOME: sb.dir,
        CEVIORA_DEMO_HOME: sb.home,
        DOCKER_CALLS: sb.calls,
        LANG: 'C',
        ...env,
      },
    });
    let out = '';
    child.stdout.on('data', d => (out += d));
    child.stderr.on('data', d => (out += d));
    child.on('close', status => resolve({ status, out }));
  });
}

const calls = (sb: Sandbox) =>
  existsSync(sb.calls) ? readFileSync(sb.calls, 'utf8') : '';

describe('the demo remembers its port and its language', () => {
  it('does not take its own running demo for a conflict, keeps the port, and speaks the saved language without asking', async () => {
    const sb = sandbox();
    await withListener(async port => {
      writeDemoHome(sb, { port, lang: 'ja' });
      // no flags, an English environment: the saved port and language are used
      const r = await runAsync(sb, ['demo'], {
        FAKE_RUNNING: 'abc123',
        LANG: 'en_US.UTF-8',
      });
      expect(r.status).toBe(0);
      expect(r.out).toContain(`http://localhost:${port}`);
      expect(r.out).toContain('Ceviora のデモの準備ができました');
      expect(readFileSync(join(sb.home, 'ports.yml'), 'utf8')).toContain(
        `127.0.0.1:${port}:33000`
      );
      expect(readFileSync(join(sb.home, 'lang'), 'utf8').trim()).toBe('ja');
    });
  });

  it('does stop when another program holds the port (the demo is not running)', async () => {
    const sb = sandbox();
    await withListener(async port => {
      writeDemoHome(sb, { port, lang: 'en' });
      const r = await runAsync(sb, ['demo']);
      expect(r.status).toBe(1);
      expect(r.out).toContain('already in use');
      expect(calls(sb)).not.toContain('build');
    });
  });

  it('keeps the last port when --port is not given, and the new one when it is', () => {
    const sb = sandbox();
    const first = freePort();
    const second = freePort();
    writeDemoHome(sb, { port: first, lang: 'en' });
    run(sb, ['demo'], { DOCKER_ENV_LOG: sb.envLog });
    expect(readFileSync(sb.envLog, 'utf8')).toContain(
      `CEVIORA_DEMO_APP_URL=http://localhost:${first}`
    );
    run(sb, ['demo', '--port', String(second)], { DOCKER_ENV_LOG: sb.envLog });
    expect(readFileSync(join(sb.home, 'ports.yml'), 'utf8')).toContain(
      String(second)
    );
  });

  it('writes the language after the sample data is in, and never asks for it again on a terminal', () => {
    const sb = sandbox();
    const first = run(sb, [
      'demo',
      '--lang',
      'ja',
      '--port',
      String(freePort()),
    ]);
    expect(first.status).toBe(0);
    expect(readFileSync(join(sb.home, 'lang'), 'utf8').trim()).toBe('ja');
    expect(readFileSync(join(sb.home, 'lang')).length).toBeLessThan(5);
    // stop and reset use it too, without --lang
    expect(
      run(sb, ['demo', '--stop'], { LANG: 'en_US.UTF-8' }).stdout
    ).toContain('デモを止めました');
  });

  it.skipIf(!hasPython)(
    'does not even offer the language menu once the demo has a language',
    () => {
      const sb = sandbox();
      writeDemoHome(sb, { port: freePort(), lang: 'ja' });
      const r = ptyRun(sb, ['demo', '--stop'], [], { FAKE_RUNNING: '' });
      expect(r.out).not.toContain('1) English');
      expect(r.out).toContain('デモを止めました');
    }
  );

  it('asks before changing the language (a terminal) and needs --yes without one; the change is saved', () => {
    const sb = sandbox();
    writeDemoHome(sb, { port: freePort(), lang: 'ja' });
    const refused = run(sb, ['demo', '--lang', 'en']);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('--yes');
    expect(readFileSync(join(sb.home, 'lang'), 'utf8').trim()).toBe('ja');
    const ok = run(sb, ['demo', '--lang', 'en', '--yes']);
    expect(ok.status).toBe(0);
    expect(readFileSync(join(sb.home, 'lang'), 'utf8').trim()).toBe('en');
    // the same language needs no question
    expect(run(sb, ['demo', '--lang', 'en']).status).toBe(0);
  });

  it.skipIf(!hasPython)(
    'the change of language is asked on a terminal, and no cancels it',
    () => {
      const sb = sandbox();
      writeDemoHome(sb, { port: freePort(), lang: 'ja' });
      const r = ptyRun(
        sb,
        ['demo', '--lang', 'en'],
        [['Continue? [y/N]', 'n']]
      );
      expect(r.out).toContain('what you changed inside the demo team');
      expect(r.out).toContain('Cancelled');
      expect(readFileSync(join(sb.home, 'lang'), 'utf8').trim()).toBe('ja');
      expect(calls(sb)).not.toContain('build');
    }
  );

  it('points to --reset, not to a rerun, when the loader refused what the database holds', () => {
    const sb = sandbox();
    const r = run(sb, ['demo', '--lang', 'en', '--port', String(freePort())], {
      FAKE_SEED_REFUSE: '1',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('./ceviora demo --reset');
    expect(r.stderr).not.toContain('run ./ceviora demo again to continue');
    // another failure of the same step still says to run it again
    const sb2 = sandbox();
    const r2 = run(
      sb2,
      ['demo', '--lang', 'en', '--port', String(freePort())],
      {
        FAKE_BUILD_FAIL: '1',
      }
    );
    expect(r2.stderr).toContain('run ./ceviora demo again to continue');
  });
});

describe('what the demo takes from the environment', () => {
  it('drops CEVIORA_DEMO_* and COMPOSE_* from the shell, and passes only its own', () => {
    const sb = sandbox();
    const port = freePort();
    run(sb, ['demo', '--lang', 'en', '--port', String(port)], {
      DOCKER_ENV_LOG: sb.envLog,
      ['CEVIORA_DEMO_JWT_SECRET']: OUTSIDE,
      ['CEVIORA_DEMO_POSTGRES_PASSWORD']: OUTSIDE,
      COMPOSE_PROJECT_NAME: OUTSIDE,
      COMPOSE_FILE: OUTSIDE,
      COMPOSE_PROFILES: OUTSIDE,
    });
    const log = readFileSync(sb.envLog, 'utf8');
    expect(log).not.toContain(OUTSIDE);
    expect(log).toContain('CEVIORA_DEMO_LOCALE=en');
    expect(log).toContain(`CEVIORA_DEMO_APP_URL=http://localhost:${port}`);
    // and the secrets it made are in the file it hands to compose, not in the environment
    expect(log).not.toMatch(/CEVIORA_DEMO_(JWT_SECRET|POSTGRES_PASSWORD)=/);
  });

  it('setup stops, naming the variables and not their values, when the shell would win over .env', () => {
    const r = bash('setup_check_environment', {
      COMPOSE_PROJECT_NAME: LOUD,
      ['POSTGRES_PASSWORD']: LOUD,
      APP_URL: LOUD,
      LANG: 'C',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('COMPOSE_PROJECT_NAME');
    expect(r.stderr).toContain('POSTGRES_PASSWORD');
    expect(r.stderr).toContain('APP_URL');
    expect(r.stderr).not.toContain(LOUD);
    // an empty variable counts too (compose takes an empty value as set); a clean environment passes
    expect(bash('setup_check_environment', { JWT_SECRET: '' }).status).toBe(1);
    expect(bash('setup_check_environment').status).toBe(0);
  });

  it('checks all three ports and names the ones in use', () => {
    const r = bash(
      'EXTRA_FILE=; port_in_use() { [ "$1" = 35432 ] || [ "$1" = 46379 ]; }; setup_check_ports'
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('35432');
    expect(r.stderr).toContain('46379');
    expect(r.stderr).toContain('in use: 35432, 46379.');
    expect(r.stderr).toContain('./ceviora demo --stop');
    expect(
      bash('EXTRA_FILE=; port_in_use() { return 1; }; setup_check_ports').status
    ).toBe(0);
    // with another stack's file the ports are the operator's own
    expect(
      bash('EXTRA_FILE=x; port_in_use() { return 0; }; setup_check_ports')
        .status
    ).toBe(0);
  });
});

describe('what is written, and how', () => {
  const stubOd = (): string => {
    const bin = tmp('ceviora-od-');
    writeFileSync(join(bin, 'od'), '#!/bin/sh\necho "0a"\n');
    chmodSync(join(bin, 'od'), 0o755);
    return `${bin}:/usr/bin:/bin`;
  };

  it('writes no secret when the system gives too few random bytes', () => {
    const path = stubOd();
    expect(bash('random_hex 8; echo "rc=$?"', { PATH: path }).stdout).toBe(
      'rc=1\n'
    );
    expect(bash('random_hex 8; echo "rc=$?"').stdout).toMatch(
      /^[0-9a-f]{16}rc=0\n$/
    );
    const sb = sandbox();
    const r = run(sb, ['demo', '--lang', 'en', '--port', String(freePort())], {
      PATH: `${path.split(':')[0]}:${sb.bin}:/usr/bin:/bin`,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('random bytes');
    expect(existsSync(join(sb.home, 'demo.env'))).toBe(false);
    const dir = tmp('ceviora-env-');
    const w = bash(
      `cd "${dir}"; PUBLIC_URL=http://localhost:33000; HOPS=0; LANG_CODE=en; CHECKS_ON=0; MAIL_ON=0; setup_write_env`,
      { PATH: path }
    );
    expect(w.status).toBe(1);
    expect(w.stderr).toContain('random bytes');
    expect(existsSync(join(dir, '.env'))).toBe(false);
  });

  it('writes demo.env through a temporary file, and replaces one that lacks a name when no volume holds the old secrets', () => {
    const sb = sandbox();
    writeDemoHome(sb, {
      port: freePort(),
      lang: 'en',
      names: SECRET_NAMES.slice(0, 3),
    });
    const r = run(sb, ['demo', '--lang', 'en', '--yes']);
    expect(r.status).toBe(0);
    const text = readFileSync(join(sb.home, 'demo.env'), 'utf8');
    for (const name of SECRET_NAMES)
      expect(text).toMatch(new RegExp(`^${name}=[^\\s]{16,}$`, 'm'));
    expect(readdirSync(sb.home).filter(f => f.includes('.tmp.'))).toEqual([]);
  });

  it('does not replace an incomplete demo.env while a volume may hold the old secrets, and says what to do', () => {
    const sb = sandbox();
    writeDemoHome(sb, {
      port: freePort(),
      lang: 'en',
      names: SECRET_NAMES.slice(0, 3),
    });
    const before = readFileSync(join(sb.home, 'demo.env'), 'utf8');
    const r = run(sb, ['demo', '--lang', 'en'], { FAKE_VOLUME: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--reset');
    expect(readFileSync(join(sb.home, 'demo.env'), 'utf8')).toBe(before);
  });
});

describe('what --reset removes', () => {
  it('falls back to removing the demo by name when compose cannot, and removes the labelled images and nothing else', () => {
    const sb = sandbox();
    writeDemoHome(sb, { port: freePort(), lang: 'en' });
    const r = run(sb, ['demo', '--reset', '--yes', '--lang', 'en'], {
      FAKE_FAIL_DOWN: '1',
      FAKE_VOLUME: '1',
      FAKE_NETWORK: '1',
      FAKE_CONTAINERS: 'c0ffee',
      FAKE_LABELLED: 'sha256:oldimage',
    });
    expect(r.status).toBe(0);
    const log = calls(sb);
    expect(log).toContain('rm -f c0ffee');
    expect(log).toContain('network rm ceviora-demo-network');
    expect(log).toContain('volume rm ceviora-demo_postgres_data');
    expect(log.match(/^image rm .*$/gm)).toEqual(['image rm sha256:oldimage']);
    expect(log).not.toMatch(/prune|system/);
    expect(existsSync(sb.home)).toBe(false);
  });

  it('finds the demo by its label when the secrets file is gone, in the same way', () => {
    const sb = sandbox();
    const r = run(sb, ['demo', '--reset', '--yes', '--lang', 'en'], {
      FAKE_VOLUME: '1',
      FAKE_CONTAINERS: 'beef',
      FAKE_LABELLED: 'sha256:aa sha256:bb',
    });
    expect(r.status).toBe(0);
    const log = calls(sb);
    expect(log).toContain('rm -f beef');
    expect(log.match(/^image rm .*$/gm)).toEqual([
      'image rm sha256:aa',
      'image rm sha256:bb',
    ]);
  });
});

describe('an .env that is already there', () => {
  it('tells to keep it and to continue by hand when the production volumes exist', () => {
    const sb = sandbox();
    writeFileSync(join(sb.checkout, '.env'), 'KEEP=me\n');
    const r = run(sb, ['setup', '--lang', 'en'], { FAKE_VOLUME: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Keep it');
    expect(r.stderr).toContain('docker compose -f docker-compose.yml up -d');
    expect(r.stderr).not.toContain('mv .env');
    expect(readFileSync(join(sb.checkout, '.env'), 'utf8')).toBe('KEEP=me\n');
  });

  it('tells how to start over when there is no volume', () => {
    const sb = sandbox();
    writeFileSync(join(sb.checkout, '.env'), 'KEEP=me\n');
    const r = run(sb, ['setup', '--lang', 'en']);
    expect(r.stderr).toContain('mv .env .env.old');
  });
});

describe.skipIf(!hasPython)('setup with a terminal', () => {
  const PASSWORD = ['Correct-Horse', '9!x'].join('-');
  const answers: [string, string][] = [
    ['The URL people open', 'http://localhost:18754'],
    ['Email of the first', 'owner@example.com'],
    ['Name of the first', "Pat O'Brien"],
    ['Password (12', PASSWORD],
    ['Password again', PASSWORD],
    ['Turn the dependency check on now', 'n'],
    ['Set up email sending now', 'n'],
  ];

  it('hands the password to docker on standard input only, and the name with its apostrophe as an argument', () => {
    const sb = sandbox();
    const extra = join(sb.dir, 'extra.yml');
    writeFileSync(extra, 'services: {}\n');
    const r = ptyRun(sb, ['setup', '--lang', 'en'], answers, {
      CEVIORA_COMPOSE_EXTRA: extra,
      DOCKER_ENV_LOG: sb.envLog,
    });
    expect(r.status).toBe(0);
    expect(r.out).toContain('Ceviora is running');
    // on stdin of the one-off container, nowhere else
    expect(readFileSync(sb.stdin, 'utf8')).toBe(`${PASSWORD}\n`);
    expect(calls(sb)).not.toContain(PASSWORD);
    expect(readFileSync(sb.envLog, 'utf8')).not.toContain(PASSWORD);
    expect(readFileSync(join(sb.checkout, '.env'), 'utf8')).not.toContain(
      PASSWORD
    );
    expect(calls(sb)).toContain("--name Pat O'Brien");
    // the next steps are there, mail first
    expect(r.out.indexOf('Email is not set up')).toBeGreaterThan(0);
    expect(r.out.indexOf('Email is not set up')).toBeLessThan(
      r.out.indexOf('vendors is off')
    );
    expect(r.out).toContain('docs/operator-privacy.md');
  });

  it('does not show what is typed at the password prompts, but shows the rest', () => {
    const sb = sandbox();
    const extra = join(sb.dir, 'extra.yml');
    writeFileSync(extra, 'services: {}\n');
    const r = ptyRun(sb, ['setup', '--lang', 'en'], answers, {
      CEVIORA_COMPOSE_EXTRA: extra,
    });
    expect(r.out).not.toContain(PASSWORD);
    expect(r.out).toContain('owner@example.com');
  });

  it('stops before it asks anything when a production stack is already on the computer', () => {
    const sb = sandbox();
    const r = ptyRun(sb, ['setup', '--lang', 'en'], [], { FAKE_VOLUME: '1' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('volumes of a Ceviora production stack');
    expect(r.out).not.toContain('The URL people open');
    expect(calls(sb)).not.toContain('build');
  });
});

describe('small rules of the script', () => {
  it('reads every answer with IFS= so that leading and trailing blanks are kept', () => {
    const text = readFileSync(SCRIPT, 'utf8');
    const reads = text
      .split('\n')
      .filter(l => /\bread -r/.test(l) && !l.trim().startsWith('#'));
    expect(reads.length).toBeGreaterThanOrEqual(5);
    for (const line of reads) expect(line, line).toMatch(/IFS= read -r/);
  });

  it('refuses a value that ends with a backslash, and lets one with a backslash inside through', () => {
    const t = (v: string) =>
      bash('env_value_ok "$V"; echo $?', { V: v }).stdout.trim();
    expect(t('abc\\')).toBe('1');
    expect(t('a\\b')).toBe('0');
    expect(t("a'b")).toBe('1');
    expect(
      bash('env_line SMTP_PASS "$V"; echo rc=$?', { V: 'x\\' }).stdout
    ).toBe('rc=1\n');
  });

  it('takes an apostrophe in a name and an address, and refuses what the tool would read as an option', () => {
    const ok = (fn: string, v: string) =>
      bash(`${fn} "$V"; echo $?`, { V: v }).stdout.trim();
    expect(ok('name_ok', "Pat O'Brien")).toBe('0');
    expect(ok('name_ok', '-x')).toBe('1');
    expect(ok('name_ok', 'a\tb')).toBe('1');
    expect(ok('email_ok', "o'brien@example.com")).toBe('0');
    expect(ok('email_ok', '-a@example.com')).toBe('1');
  });

  it('removes the one-off tools image at the end of setup, unless another stack file is in use', () => {
    const sb = sandbox();
    const r = bash(`EXTRA_FILE=; setup_remove_tools_image`, {
      PATH: `${sb.bin}:/usr/bin:/bin`,
      DOCKER_CALLS: sb.calls,
    });
    expect(r.status).toBe(0);
    expect(calls(sb)).toContain('image rm ceviora-prod-tools:local');
    const sb2 = sandbox();
    bash(`EXTRA_FILE=x; setup_remove_tools_image`, {
      PATH: `${sb2.bin}:/usr/bin:/bin`,
      DOCKER_CALLS: sb2.calls,
    });
    expect(calls(sb2)).toBe('');
    expect(readFileSync(SCRIPT, 'utf8')).toMatch(
      /\n {2}setup_remove_tools_image\n/
    );
  });

  it('says in the help and in the build line that building downloads, and that the running demo fetches nothing', () => {
    const en = bash('LANG_CODE=en; msg usage 33000; msg demo_build x').stdout;
    expect(en).toContain('downloads the base images and packages');
    expect(en).toContain('fetches and sends nothing');
    const ja = bash('LANG_CODE=ja; msg usage 33000; msg demo_build x').stdout;
    expect(ja).toContain('ベースイメージとパッケージをダウンロード');
    expect(ja).toContain('取得も送信もしません');
  });

  it('asks for the administrator saying where it is stored, and warns that notices go through the SMTP server', () => {
    const en = bash('LANG_CODE=en; msg ask_email; msg checks_explain').stdout;
    expect(en).toContain("stored in this server's database");
    expect(en).toContain('go through that SMTP server');
    const ja = bash(
      'LANG_CODE=ja; msg ask_email; msg checks_explain; msg next_more; msg next_checks_on'
    ).stdout;
    expect(ja).toContain('このサーバーのデータベースに保存');
    expect(ja).toContain('その SMTP サーバーを通ります');
    expect(ja).toContain('docs/docker.ja.md の「ベンダーの通知を有効にする」');
    expect(ja).toContain('「管理」の「OSV の同期の状態」');
    expect(ja).toContain('「トークン」タブ');
  });
});

it.each([
  ['en', 'already set up, run only this:'],
  ['ja', '起動するだけなら、次を実行します:'],
])(
  'setup, run again on a finished installation, first gives the one command that starts it (%s)',
  (lang, lead) => {
    const sb = sandbox();
    writeFileSync(join(sb.checkout, '.env'), 'KEEP=me\n');
    const { stderr } = run(sb, ['setup', '--lang', lang], { FAKE_VOLUME: '1' });
    const lines = stderr.split('\n').map(l => l.trim());
    const at = lines.findIndex(l => l.endsWith(lead));
    expect(at).toBeGreaterThan(-1);
    expect(lines[at + 1]).toBe('docker compose -f docker-compose.yml up -d');
    const build = lines.findIndex(l => l.includes('build --pull --no-cache'));
    expect(build).toBeGreaterThan(at + 1);
  }
);

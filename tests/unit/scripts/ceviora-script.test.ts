// @vitest-environment node
/**
 * ./ceviora (the one-command start): its arguments, its language, the protection of an existing .env, that no secret
 * reaches the output, and that a value cannot add a line to .env. Docker is a stub on the PATH: nothing here starts a
 * container.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  bash,
  cleanupTemporary,
  run,
  sandbox,
  tmp,
  freePort,
} from './ceviora-sandbox';

afterAll(cleanupTemporary);

const ROOT = join(__dirname, '..', '..', '..');
const SCRIPT = join(ROOT, 'ceviora');

// a Docker whose daemon answers, Compose is new enough, and every build fails
const GOOD_DOCKER = `
case "$1 $2" in
  "compose version") echo 2.35.1; exit 0;;
esac
[ "$1" = info ] && exit 0
[ "$1" = container ] && exit 1
case "$1" in volume|network|ps|image) exit 0;; esac
case "$*" in *" ps "*) exit 0;; esac
echo "boom" >&2
exit 1`;

// a demo.env that has every name the script needs (an incomplete one is not trusted, and goes the by-name way)
const DEMO_ENV_TEXT =
  [
    'POSTGRES_PASSWORD',
    'APP_DB_PASSWORD',
    'MIGRATE_DB_PASSWORD',
    'REDIS_PASSWORD',
    'JWT_SECRET',
    'JWT_REFRESH_SECRET',
  ]
    .map(n => `CEVIORA_DEMO_${n}=${'a'.repeat(32)}`)
    .concat(['CEVIORA_DEMO_PASSWORD=Demo.0123456789abcdef!'])
    .join('\n') + '\n';

describe('./ceviora arguments', () => {
  const sb = sandbox(GOOD_DOCKER);

  it('prints help in English and in Japanese, and exits 0', () => {
    const en = run(sb, ['--help', '--lang', 'en']);
    expect(en.status).toBe(0);
    expect(en.stdout).toContain('Try Ceviora with sample data');
    const ja = run(sb, ['--help', '--lang', 'ja']);
    expect(ja.status).toBe(0);
    expect(ja.stdout).toContain('サンプルデータで Ceviora を試す');
  });

  it('stops on an unknown option, a bad language and a bad port', () => {
    expect(run(sb, ['demo', '--nope']).status).toBe(1);
    expect(run(sb, ['demo', '--lang', 'fr'])).toMatchObject({ status: 1 });
    for (const port of ['80', '70000', 'abc', '']) {
      const r = run(sb, ['demo', '--port', port]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('1024');
    }
    expect(run(sb, ['setup', '--port', '18080']).status).toBe(1);
    expect(run(sb, ['demo', '--stop', '--reset']).status).toBe(1);
    expect(run(sb, []).status).toBe(1);
  });

  it('takes the language of the environment when there is no terminal, English when unknown', () => {
    expect(run(sb, ['bogus'], { LANG: 'ja_JP.UTF-8' }).stderr).toContain(
      '不明な'
    );
    expect(run(sb, ['bogus'], { LANG: 'C' }).stderr).toContain(
      'Unknown option'
    );
    expect(
      run(sb, ['bogus'], { LANG: 'de_DE.UTF-8', LC_ALL: 'ja_JP.UTF-8' }).stderr
    ).toContain('不明な');
    // --lang wins over the environment
    expect(
      run(sb, ['--lang', 'en', 'bogus'], { LANG: 'ja_JP.UTF-8' }).stderr
    ).toContain('Unknown option');
  });

  it('has the same messages in both languages', () => {
    const text = readFileSync(SCRIPT, 'utf8');
    const keys = (fn: string) => {
      const start = text.indexOf(`${fn}() {`);
      const end = text.indexOf('\n}\n', start);
      return [...text.slice(start, end).matchAll(/^ {4}([a-z_0-9]+)\)/gm)]
        .map(m => m[1])
        .sort();
    };
    const en = keys('fmt_en');
    expect(en.length).toBeGreaterThan(40);
    expect(keys('fmt_ja')).toEqual(en);
  });
});

describe('./ceviora environment checks', () => {
  it('says plainly when Docker is missing', () => {
    const sb = sandbox('exit 0');
    const r = spawnSync(
      '/bin/bash',
      [join(sb.checkout, 'ceviora'), 'demo', '--lang', 'en'],
      {
        cwd: sb.checkout,
        encoding: 'utf8',
        env: { PATH: '/nonexistent', HOME: sb.dir, CEVIORA_DEMO_HOME: sb.home },
      }
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Docker is not installed');
  });

  it('says plainly when Compose v2 is missing, too old, or the daemon is down', () => {
    const noCompose = run(sandbox('[ "$1" = compose ] && exit 1; exit 0'), [
      'demo',
      '--lang',
      'en',
    ]);
    expect(noCompose.stderr).toContain('Docker Compose v2 is missing');
    const old = run(
      sandbox('[ "$1" = compose ] && { echo v2.20.0; exit 0; }; exit 0'),
      ['demo', '--lang', 'en']
    );
    expect(old.stderr).toContain('too old');
    const down = run(
      sandbox('[ "$1" = compose ] && { echo 2.35.1; exit 0; }; exit 1'),
      ['demo', '--lang', 'en']
    );
    expect(down.stderr).toContain('Cannot reach the Docker daemon');
  });
});

describe('./ceviora demo', () => {
  it('keeps the secrets out of the output and in a mode 600 file, and does not read or create .env', () => {
    const sb = sandbox(GOOD_DOCKER);
    const r = run(sb, ['demo', '--lang', 'en', '--port', String(freePort())]);
    expect(r.status).toBe(1); // the stub's build fails
    const envFile = join(sb.home, 'demo.env');
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    const secrets = readFileSync(envFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(l => l.slice(l.indexOf('=') + 1));
    expect(secrets.length).toBeGreaterThanOrEqual(7);
    const shown = `${r.stdout}${r.stderr}`;
    for (const secret of secrets) expect(shown).not.toContain(secret);
    expect(shown).toContain('Failed at');
    expect(() => statSync(join(sb.checkout, '.env'))).toThrow();
    // a second run keeps the secrets
    const before = readFileSync(envFile, 'utf8');
    run(sb, ['demo', '--lang', 'ja', '--port', String(freePort())]);
    expect(readFileSync(envFile, 'utf8')).toBe(before);
  });

  it('stops with a clear sentence when the port is in use', async () => {
    const sb = sandbox(GOOD_DOCKER);
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const code = await new Promise<{ status: number | null; out: string }>(
        resolve => {
          const child = spawn(
            'bash',
            [
              join(sb.checkout, 'ceviora'),
              'demo',
              '--lang',
              'en',
              '--port',
              String(port),
            ],
            {
              cwd: sb.checkout,
              env: {
                PATH: `${sb.bin}:/usr/bin:/bin`,
                HOME: sb.dir,
                CEVIORA_DEMO_HOME: sb.home,
                LANG: 'C',
              },
            }
          );
          let out = '';
          child.stdout.on('data', d => (out += d));
          child.stderr.on('data', d => (out += d));
          child.on('close', status => resolve({ status, out }));
        }
      );
      expect(code.status).toBe(1);
      expect(code.out).toContain('already in use');
      expect(code.out).not.toContain('Building');
    } finally {
      server.close();
    }
  });

  it('stop and reset with nothing there do nothing, and a reset without a terminal needs --yes', () => {
    const sb = sandbox(GOOD_DOCKER);
    expect(run(sb, ['demo', '--stop', '--lang', 'en']).stdout).toContain(
      'no demo'
    );
    expect(run(sb, ['demo', '--reset', '--lang', 'en']).stdout).toContain(
      'no demo'
    );
    mkdirSync(sb.home);
    writeFileSync(join(sb.home, 'demo.env'), DEMO_ENV_TEXT);
    const r = run(sb, ['demo', '--reset', '--lang', 'en']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--yes');
  });
});

describe('./ceviora setup', () => {
  it('stops before any question when .env exists, and leaves it untouched', () => {
    const sb = sandbox(GOOD_DOCKER);
    const env = join(sb.checkout, '.env');
    writeFileSync(env, 'KEEP=me\n', { mode: 0o600 });
    const r = run(sb, ['setup', '--lang', 'en']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('never overwrites');
    expect(readFileSync(env, 'utf8')).toBe('KEEP=me\n');
  });

  it('needs a terminal', () => {
    const sb = sandbox(GOOD_DOCKER);
    const r = run(sb, ['setup', '--lang', 'en']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('needs a terminal');
  });

  it('writes .env with mode 600 and does not overwrite a file that appears meanwhile', () => {
    const dir = tmp('ceviora-env-');
    const r = bash(
      `cd "${dir}"; PUBLIC_URL=http://localhost:33000; HOPS=0; LANG_CODE=en; CHECKS_ON=0; MAIL_ON=0; setup_write_env; echo first=$?; (setup_write_env) 2>/dev/null; echo second=$?`
    );
    expect(r.stdout).toContain('first=0');
    expect(r.stdout).toContain('second=1');
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600);
    const text = readFileSync(join(dir, '.env'), 'utf8');
    expect(text).toContain('TRUSTED_PROXY_HOPS=0');
    expect(text).toContain('CEVIORA_DEFAULT_LOCALE=en');
    expect(text).not.toContain('OSV_SYNC_ENABLED');
    expect(text).not.toContain('SMTP_');
    for (const name of ['POSTGRES_PASSWORD', 'REDIS_PASSWORD', 'JWT_SECRET'])
      expect(text).toMatch(new RegExp(`^${name}=[0-9a-f]{64}$`, 'm'));
  });

  it('turns the checks on with the notice time, and writes the mail settings as one safe line each', () => {
    const dir = tmp('ceviora-env-');
    const pass = `p$a#ss "w" \\o\${HOME} \`x\``;
    const r = bash(
      `cd "${dir}"; PUBLIC_URL=https://c.example.com; HOPS=1; LANG_CODE=ja; CHECKS_ON=1; MAIL_ON=1; SMTP_HOST_V=smtp.example.com; SMTP_PORT_V=465; SMTP_USER_V=mailer; SMTP_PASS_V="$P"; SMTP_FROM_V='Ceviora <noreply@example.com>'; setup_write_env`,
      { P: pass }
    );
    expect(r.status).toBe(0);
    const text = readFileSync(join(dir, '.env'), 'utf8');
    expect(text).toContain('OSV_SYNC_ENABLED=true');
    expect(text).toMatch(
      /^SUPPLY_CHAIN_FINDING_NOTIFY_SINCE=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/m
    );
    expect(text).toContain('TRUSTED_PROXY_HOPS=1');
    expect(text).toContain("SMTP_SECURE='true'");
    expect(text).toContain(`SMTP_PASS='${pass}'`);
    expect(text).toContain("EMAIL_FROM='Ceviora <noreply@example.com>'");
    expect(r.stdout + r.stderr).not.toContain('p$a#ss');
  });

  it('uses STARTTLS (SMTP_SECURE false) for a port other than 465', () => {
    const r = bash(
      `SMTP_HOST_V=h.example.com SMTP_PORT_V=587 SMTP_USER_V= SMTP_PASS_V= SMTP_FROM_V=a@b.example; setup_mail_lines`
    );
    expect(r.stdout).toContain("SMTP_SECURE='false'");
    expect(r.stdout).not.toContain('SMTP_USER');
  });

  it('cannot be made to add a line to .env or to break out of the quotes', () => {
    for (const value of [
      'a\nINJECT=1',
      'a\rINJECT=1',
      "a'; INJECT=1 #",
      'a\tb',
    ]) {
      const r = bash('env_line SMTP_PASS "$V"; echo rc=$?', { V: value });
      expect(r.stdout).toBe('rc=1\n');
    }
    const dir = tmp('ceviora-env-');
    const r = bash(
      `cd "${dir}"; PUBLIC_URL=http://localhost:33000; HOPS=0; LANG_CODE=en; CHECKS_ON=0; MAIL_ON=1; SMTP_HOST_V=h.example.com; SMTP_PORT_V=587; SMTP_USER_V=u; SMTP_PASS_V="$V"; SMTP_FROM_V=a@b.example; setup_write_env`,
      { V: 'x\nINJECT=1' }
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('line break');
    expect(() => statSync(join(dir, '.env'))).toThrow();
  });

  it('reads the URL: localhost over http has no proxy, https has one, and plain http elsewhere is refused', () => {
    const ok = (url: string) =>
      bash(`parse_public_url "$U" >/dev/null && echo "$PUBLIC_URL $HOPS"`, {
        U: url,
      }).stdout.trim();
    expect(ok('http://localhost:33000')).toBe('http://localhost:33000 0');
    expect(ok('http://LOCALHOST:33000/')).toBe('http://localhost:33000 0');
    expect(ok('https://ceviora.example.com')).toBe(
      'https://ceviora.example.com 1'
    );
    expect(ok('https://ceviora.example.com:8443/')).toBe(
      'https://ceviora.example.com:8443 1'
    );
    for (const bad of [
      'http://ceviora.example.com',
      'http://localhost:8080',
      'ftp://x.example',
      'https://x.example/path',
      'https://u:p@x.example',
      'localhost',
      'https://x.example?a=1',
    ])
      expect(ok(bad)).toBe('');
  });

  it('checks the password policy of the app', () => {
    const ok = (p: string) =>
      bash('password_ok "$P"; echo $?', { P: p }).stdout.trim();
    expect(ok('Correct-Horse9!x')).toBe('0');
    for (const bad of [
      'short1A!',
      'alllowercase1!x',
      'ALLUPPERCASE1!X',
      'NoDigitsHere!!x',
      'NoSymbolsHere12x',
    ])
      expect(ok(bad)).toBe('1');
  });
});

// the system's `locale` tool (a variable, so that the dead-code scan does not take it for a dependency of ours)
const LOCALE_LIST_BIN = 'locale';

describe('./ceviora password rule in other locales', () => {
  const locales = ['en_US.UTF-8', 'ja_JP.UTF-8', 'C.UTF-8', 'C'];
  const have = new Set(
    spawnSync(LOCALE_LIST_BIN, ['-a'], { encoding: 'utf8' })
      .stdout.split('\n')
      .map(l => l.toLowerCase().replace('utf-8', 'utf8'))
  );
  for (const locale of locales) {
    const present = have.has(locale.toLowerCase().replace('utf-8', 'utf8'));
    // a locale this machine does not have cannot be tried: the C ones always exist
    (present ? it : it.skip)(
      `judges letters as the app does in ${locale}`,
      () => {
        const ok = (p: string) =>
          bash('password_ok "$P"; echo $?', {
            P: p,
            LC_ALL: locale,
          }).stdout.trim();
        expect(ok('Correct-Horse9!x')).toBe('0');
        for (const bad of [
          'alllowercase1!x',
          'ALLUPPERCASE1!X',
          'NoDigitsHere!!x',
          'NoSymbolsHere12x',
          // an accented capital is not [A-Z] for the app, so it is not an upper-case letter here either
          '\u00c9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e91!a',
        ])
          expect(ok(bad), bad).toBe('1');
      }
    );
  }

  it('counts the length in characters', () => {
    const r = bash('password_ok "$P"; echo $?', {
      P: 'Aa1!\u3042\u3042\u3042\u3042\u3042\u3042\u3042\u3042',
      LC_ALL: 'C.UTF-8',
    });
    expect(r.stdout.trim()).toBe('0');
  });
});

describe('./ceviora leftovers and ports', () => {
  it('stops with the reason and --reset when the volume is there but the secrets file is not', () => {
    const sb = sandbox();
    const r = run(sb, ['demo', '--lang', 'en'], { FAKE_VOLUME: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('secrets file');
    expect(r.stderr).toContain('--reset');
    expect(() => statSync(join(sb.home, 'demo.env'))).toThrow();
  });

  it('removes the demo by label with --reset --yes when its secrets file is gone, and nothing else', () => {
    const sb = sandbox();
    const r = run(sb, ['demo', '--reset', '--yes', '--lang', 'en'], {
      FAKE_VOLUME: '1',
      FAKE_NETWORK: '1',
      FAKE_CONTAINERS: 'abc123',
    });
    expect(r.status).toBe(0);
    const calls = readFileSync(sb.calls, 'utf8');
    expect(calls).toContain('rm -f abc123');
    expect(calls).toContain('network rm ceviora-demo-network');
    expect(calls).toContain('volume rm ceviora-demo_postgres_data');
    expect(calls).not.toMatch(/prune|system|compose down/);
  });

  it('says where the secrets could not be written', () => {
    const sb = sandbox(GOOD_DOCKER);
    writeFileSync(join(sb.dir, 'afile'), 'x');
    const r = run(sb, ['demo', '--lang', 'en'], {
      CEVIORA_DEMO_HOME: join(sb.dir, 'afile', 'sub'),
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Could not write the demo secrets');
    expect(r.stderr).not.toContain('no demo');
  });

  it('setup checks the app port before it asks anything, whatever the URL will be, and speaks of setup', async () => {
    const sb = sandbox(GOOD_DOCKER);
    const text = readFileSync(SCRIPT, 'utf8');
    // the check comes before the questions and does not depend on the proxy count
    const body = text.slice(text.indexOf('cmd_setup() {'));
    const check = body.indexOf('setup_check_ports\n');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(body.indexOf('setup_questions\n'));
    expect(body.slice(Math.max(0, check - 200), check)).not.toContain('HOPS');
    const r = bash('LANG_CODE=en; msg setup_port_busy 33000');
    expect(r.stdout).toContain('./ceviora demo --stop');
    expect(r.stdout).not.toContain('--port');
    void sb;
  });

  it('tells Safari users to use Chrome, Edge or Firefox for http://localhost, in both languages', () => {
    for (const [lang, word] of [
      ['en', 'Chrome, Edge or Firefox'],
      ['ja', 'Chrome・Edge・Firefox'],
    ] as const) {
      const r = bash(`LANG_CODE=${lang}; msg browser_note; msg next_browser`);
      expect(r.stdout.split(word).length - 1).toBe(2);
    }
    const text = readFileSync(SCRIPT, 'utf8');
    expect(text).toContain('msg browser_note');
    expect(text).toMatch(/else next="\$next\$\(msg next_browser\)"/);
  });
});

describe('./ceviora demo --reset leaves nothing of the demo', () => {
  const calls = (sb: ReturnType<typeof sandbox>) =>
    readFileSync(sb.calls, 'utf8').split('\n');

  it('deletes the images that carry the demo label, and its own files, but not a file it did not make', () => {
    const sb = sandbox();
    mkdirSync(sb.home);
    for (const f of ['ports.yml', 'demo.log', 'mine.txt'])
      writeFileSync(join(sb.home, f), 'X=1\n');
    writeFileSync(join(sb.home, 'demo.env'), DEMO_ENV_TEXT);
    const r = run(sb, ['demo', '--reset', '--yes', '--lang', 'en'], {
      FAKE_LABELLED: 'sha256:one sha256:two sha256:three',
    });
    expect(r.status).toBe(0);
    const removed = calls(sb).filter(c => /^image (rm|prune)|^rmi/.test(c));
    expect(removed).toEqual([
      'image rm sha256:one',
      'image rm sha256:three',
      'image rm sha256:two',
    ]);
    expect(calls(sb).some(c => c.includes('down -v'))).toBe(true);
    expect(readdirSync(sb.home)).toEqual(['mine.txt']);
  });

  it('deletes images that are left over when nothing else of the demo is there', () => {
    const sb = sandbox();
    const r = run(sb, ['demo', '--reset', '--yes', '--lang', 'en'], {
      FAKE_LABELLED: 'sha256:a sha256:b sha256:c',
    });
    expect(r.status).toBe(0);
    expect(calls(sb).filter(c => c.startsWith('image rm'))).toHaveLength(3);
  });

  it('names an image that could not be deleted instead of passing over it', () => {
    const sb = sandbox();
    const r = run(sb, ['demo', '--reset', '--yes', '--lang', 'en'], {
      FAKE_LABELLED: 'sha256:stuck',
      FAKE_IMAGE_RM_FAIL: '1',
    });
    expect(r.stdout).toContain('sha256:stuck');
  });

  it('keeps the secrets file when the volume could not be deleted, so that it can be run again', () => {
    const sb = sandbox();
    mkdirSync(sb.home);
    writeFileSync(join(sb.home, 'demo.env'), DEMO_ENV_TEXT);
    const r = run(sb, ['demo', '--reset', '--yes', '--lang', 'en'], {
      FAKE_FAIL_DOWN: '1',
      FAKE_VOLUME: '1',
      FAKE_VOLUME_STICKY: '1',
    });
    expect(r.status).toBe(1);
    expect(readdirSync(sb.home)).toContain('demo.env');
  });

  it('does not come back by itself after a restart of the computer', () => {
    const compose = readFileSync(join(ROOT, 'docker-compose.demo.yml'), 'utf8');
    const policies = [...compose.matchAll(/^ +restart: (\S+)/gm)].map(
      m => m[1]
    );
    expect(policies.length).toBeGreaterThanOrEqual(5);
    expect(new Set(policies)).toEqual(new Set(["'no'"]));
  });
});

// @vitest-environment node
/**
 * What ./ceviora must not do, and in which order it must do what it does. Docker is a script that records its arguments
 * (ceviora-sandbox.ts); each test reads those. Where a test names a part of the script, breaking that part makes it fail.
 */
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  ROOT,
  SCRIPT,
  bash,
  cleanupTemporary,
  hasPython,
  ptyRun,
  run,
  sandbox,
  freePort,
} from './ceviora-sandbox';
import type { Sandbox } from './ceviora-sandbox';

afterAll(cleanupTemporary);

const LABEL = 'label=io.github.ceviora.demo=1';
const NAMES = [
  'POSTGRES_PASSWORD',
  'APP_DB_PASSWORD',
  'MIGRATE_DB_PASSWORD',
  'REDIS_PASSWORD',
  'JWT_SECRET',
  'JWT_REFRESH_SECRET',
  'PASSWORD',
].map(n => `CEVIORA_DEMO_${n}`);

const calls = (sb: Sandbox): string[] =>
  existsSync(sb.calls)
    ? readFileSync(sb.calls, 'utf8').split('\n').filter(Boolean)
    : [];

function demoHome(sb: Sandbox, port = freePort()) {
  mkdirSync(sb.home, { recursive: true });
  writeFileSync(
    join(sb.home, 'demo.env'),
    NAMES.map(n => `${n}=${'a'.repeat(32)}`).join('\n') + '\n'
  );
  writeFileSync(
    join(sb.home, 'ports.yml'),
    `services:\n  app:\n    ports: !override\n      - '127.0.0.1:${port}:33000'\n`
  );
  writeFileSync(join(sb.home, 'lang'), 'en\n');
}

/** Calls that change something: they must not happen when the script refuses. */
const CHANGING =
  /^(compose .*\b(up|down|run|build|stop|rm)\b|rm |stop |network rm|volume rm|image rm)/;
const changes = (sb: Sandbox) =>
  calls(sb).filter(c => CHANGING.test(c) && !c.startsWith('compose version'));

describe('only what carries the demo label is touched', () => {
  it('asks Docker for containers and images only with a filter on a label', () => {
    const sb = sandbox();
    demoHome(sb);
    run(sb, ['demo', '--stop', '--lang', 'en']);
    // without the secrets file the demo is removed by its label
    const orphan = sandbox();
    run(orphan, ['demo', '--reset', '--yes', '--lang', 'en'], {
      FAKE_VOLUME: '1',
      FAKE_CONTAINERS: 'aaa',
      FAKE_LABELLED: 'sha256:x',
    });
    expect(calls(orphan).find(c => c.startsWith('rm -f'))).toBe('rm -f aaa');
    expect(
      calls(orphan)
        .filter(c => /^(ps -aq|image ls)/.test(c))
        .every(c => /--filter label=/.test(c))
    ).toBe(true);
    // the containers it stops are the ones with the demo's own label
    expect(calls(sb)).toContain(
      `ps -aq --filter ${LABEL} --filter label=com.docker.compose.project=ceviora-demo`
    );
    const listing = calls(sb).filter(c => /^(ps -aq|image ls)/.test(c));
    expect(listing.length).toBeGreaterThanOrEqual(2);
    for (const c of listing) expect(c, c).toMatch(/--filter label=/);
    // what is removed or stopped comes from the demo's own label, never from the project label
    expect(calls(sb).filter(c => c.startsWith('image ls'))).toSatisfy(
      (l: string[]) => l.every(c => c.includes(LABEL))
    );
  });

  const refuses = (sb: Sandbox, env: Record<string, string>) => {
    for (const args of [
      ['demo'],
      ['demo', '--reset', '--yes'],
      ['demo', '--stop'],
    ]) {
      const r = run(sb, [...args, '--lang', 'en'], env);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.stderr, args.join(' ')).toContain(
        'nothing was started, stopped or deleted'
      );
    }
    expect(changes(sb)).toEqual([]);
  };

  it('stops with the reason, and changes nothing, when a volume of the same name has no label', () => {
    const sb = sandbox();
    demoHome(sb);
    refuses(sb, { FAKE_VOLUME: '1', FAKE_VOLUME_LABEL: '' });
  });

  it('stops with the reason, and changes nothing, when a container of the same project has no label', () => {
    const sb = sandbox();
    demoHome(sb);
    refuses(sb, { FAKE_CONTAINERS: 'ours', FAKE_FOREIGN: 'theirs' });
  });

  it('stops with the reason, and changes nothing, when a network of the same name has no label', () => {
    const sb = sandbox();
    demoHome(sb);
    refuses(sb, { FAKE_NETWORK: '1', FAKE_NETWORK_LABEL: '' });
  });

  it("runs compose down -v only after the volume is known to be the demo's, and --stop never with -v", () => {
    const sb = sandbox();
    demoHome(sb);
    run(sb, ['demo', '--stop', '--lang', 'en'], { FAKE_VOLUME: '1' });
    const down = calls(sb).filter(c => / down\b/.test(c));
    expect(down.length).toBe(1);
    expect(down[0]).not.toMatch(/ -v\b/);
    const sb2 = sandbox();
    demoHome(sb2);
    run(sb2, ['demo', '--reset', '--yes', '--lang', 'en'], {
      FAKE_VOLUME: '1',
    });
    const order = calls(sb2);
    const inspect = order.findIndex(c => c.startsWith('volume inspect -f'));
    const downV = order.findIndex(c => / down -v\b/.test(c));
    expect(inspect).toBeGreaterThanOrEqual(0);
    expect(downV).toBeGreaterThan(inspect);
  });

  it.skipIf(!hasPython)(
    'does not delete when the answer on a terminal is anything but yes',
    () => {
      for (const answer of ['', 'y', 'no', 'yess', 'はい']) {
        const sb = sandbox();
        demoHome(sb);
        const r = ptyRun(
          sb,
          ['demo', '--reset', '--lang', 'en'],
          [['Type yes to continue', answer]],
          { FAKE_VOLUME: '1' }
        );
        expect(r.out, answer).toContain('Cancelled');
        expect(changes(sb), answer).toEqual([]);
      }
    }
  );

  it('deletes the files of the demo even when Docker has nothing left, and says so', () => {
    const sb = sandbox();
    demoHome(sb);
    writeFileSync(join(sb.home, 'demo.env.tmp.123'), 'x');
    writeFileSync(join(sb.home, 'demo.log'), 'x');
    const r = run(sb, ['demo', '--reset', '--yes', '--lang', 'en']);
    // the file set is complete, so this goes the normal way; with a broken env file it is the files-only way
    expect(r.status).toBe(0);
    const sb2 = sandbox();
    mkdirSync(sb2.home, { recursive: true });
    for (const f of [
      'demo.env',
      'demo.env.tmp.9',
      'ports.yml',
      'demo.log',
      'lang',
    ])
      writeFileSync(join(sb2.home, f), 'x');
    const r2 = run(sb2, ['demo', '--reset', '--lang', 'en']);
    expect(r2.status).toBe(0);
    expect(r2.stdout).toContain('Nothing of the demo was left in Docker');
    expect(existsSync(sb2.home)).toBe(false);
    expect(changes(sb2)).toEqual([]);
  });
});

describe('the demo runs its steps in order', () => {
  it('builds, starts the database, creates the tables, loads the data, then starts the app; the language is saved after the data', () => {
    const sb = sandbox();
    const r = run(sb, ['demo', '--lang', 'en', '--port', String(freePort())]);
    expect(r.status).toBe(0);
    const c = calls(sb).filter(
      x => /\b(build|up|run)\b/.test(x) && x.startsWith('compose')
    );
    const at = (re: RegExp) => c.findIndex(x => re.test(x));
    const [build, db, migrate, seed, app] = [
      at(/ build /),
      at(/ up -d --wait postgres redis/),
      at(/ run --rm -T migrate/),
      at(/ run --rm -T seed/),
      at(/ up -d --wait .*\bapp$/),
    ];
    for (const i of [build, db, migrate, seed, app])
      expect(i).toBeGreaterThanOrEqual(0);
    expect([build, db, migrate, seed, app]).toEqual(
      [...[build, db, migrate, seed, app]].sort((a, b) => a - b)
    );
    expect(readFileSync(join(sb.home, 'lang'), 'utf8').trim()).toBe('en');
  });

  it('does not save the language when the data was not loaded, and keeps it when only the app failed', () => {
    const a = sandbox();
    expect(
      run(a, ['demo', '--lang', 'ja', '--port', String(freePort())], {
        FAKE_FAIL: 'run --rm -T seed',
      }).status
    ).toBe(1);
    expect(existsSync(join(a.home, 'lang'))).toBe(false);
    const b = sandbox();
    expect(
      run(b, ['demo', '--lang', 'ja', '--port', String(freePort())], {
        FAKE_FAIL: 'up -d --wait --wait-timeout',
      }).status
    ).toBe(1);
    expect(readFileSync(join(b.home, 'lang'), 'utf8').trim()).toBe('ja');
  });
});

describe.skipIf(!hasPython)(
  'setup runs its steps in order and stops at the first that fails',
  () => {
    const PASSWORD = ['Correct-Horse', '9!x'].join('-');
    const base: [string, string][] = [
      ['The URL people open', 'http://localhost:18754'],
      ['Email of the first', 'owner@example.com'],
      ['Name of the first', '  Pat  '],
      ['Password (12', PASSWORD],
      ['Password again', PASSWORD],
    ];
    const extraFile = (sb: Sandbox) => {
      const f = join(sb.dir, 'extra.yml');
      writeFileSync(f, 'services: {}\n');
      return f;
    };
    const full = (checks = 'n'): [string, string][] => [
      ...base,
      ['Turn the dependency check on now', checks],
      ['Set up email sending now', 'n'],
    ];

    it('builds with --pull --no-cache, starts the database, migrates, starts everything, then makes the administrator', () => {
      const sb = sandbox();
      const r = ptyRun(sb, ['setup', '--lang', 'en'], full(), {
        CEVIORA_COMPOSE_EXTRA: extraFile(sb),
      });
      expect(r.status).toBe(0);
      const c = calls(sb).filter(x => x.startsWith('compose'));
      const idx = [
        c.findIndex(x => /build --pull --no-cache app migrate tools/.test(x)),
        c.findIndex(x => /up -d --wait postgres redis/.test(x)),
        c.findIndex(x => /run --rm -T migrate/.test(x)),
        c.findIndex(x => /up -d --wait --wait-timeout \d+$/.test(x)),
        c.findIndex(x => /run --rm -T tools scripts\/user-create\.ts/.test(x)),
      ];
      for (const i of idx) expect(i).toBeGreaterThanOrEqual(0);
      expect(idx).toEqual([...idx].sort((a, b) => a - b));
      // the name was trimmed before it was used
      expect(c.join('\n')).toContain('--name Pat --role');
    });

    for (const [step, fail, later] of [
      ['the build', ' build ', ['up -d', 'run --rm']],
      [
        'the database',
        'up -d --wait postgres redis',
        ['run --rm -T migrate', 'tools'],
      ],
      [
        'the migration',
        'run --rm -T migrate',
        ['up -d --wait --wait-timeout', 'tools'],
      ],
      [
        'starting everything',
        'up -d --wait --wait-timeout',
        ['tools scripts/user-create'],
      ],
      ['making the administrator', 'tools scripts/user-create', ['image rm']],
    ] as const)
      it(`ends with status 1 and calls nothing after it when ${step} fails`, () => {
        const sb = sandbox();
        const r = ptyRun(sb, ['setup', '--lang', 'en'], full(), {
          CEVIORA_COMPOSE_EXTRA: extraFile(sb),
          FAKE_FAIL: fail,
        });
        expect(r.status).toBe(1);
        expect(r.out).toContain('Setup stopped at');
        expect(r.out).not.toContain('Ceviora is running');
        const log = calls(sb);
        const failedAt = log.findIndex(x => x.includes(fail.trim()));
        expect(failedAt).toBeGreaterThanOrEqual(0);
        for (const l of later)
          expect(
            log.slice(failedAt + 1).some(x => x.includes(l)),
            l
          ).toBe(false);
      });

    it('stops before the first question when the shell holds a variable the compose file reads', () => {
      const sb = sandbox();
      const r = ptyRun(sb, ['setup', '--lang', 'en'], full(), {
        CEVIORA_COMPOSE_EXTRA: extraFile(sb),
        APP_URL: 'http://elsewhere.example',
      });
      expect(r.status).toBe(1);
      expect(r.out).toContain('APP_URL');
      expect(r.out).not.toContain('elsewhere.example');
      expect(r.out).not.toContain('The URL people open');
      expect(changes(sb)).toEqual([]);
    });

    it('leaves the switches out of .env when the answer is no, even typed with a blank or after a typo', () => {
      for (const answers of [
        full('n'),
        full('n '),
        [
          ...base,
          ['Turn the dependency check on now', 'nope'],
          ['Please answer y or n', '\uff4e'],
          ['Please answer y or n', 'n  '],
          ['Set up email sending now', 'n'],
        ] as [string, string][],
      ]) {
        const sb = sandbox();
        const r = ptyRun(sb, ['setup', '--lang', 'en'], answers, {
          CEVIORA_COMPOSE_EXTRA: extraFile(sb),
        });
        expect(r.status).toBe(0);
        const env = readFileSync(join(sb.checkout, '.env'), 'utf8');
        for (const name of [
          'OSV_SYNC_ENABLED',
          'SUPPLY_CHAIN_TOKEN_ISSUE_ENABLED',
          'SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED',
          'SUPPLY_CHAIN_REMATCH_ENABLED',
        ])
          expect(env, name).not.toContain(name);
      }
      const sb = sandbox();
      ptyRun(sb, ['setup', '--lang', 'en'], full('y'), {
        CEVIORA_COMPOSE_EXTRA: extraFile(sb),
      });
      expect(readFileSync(join(sb.checkout, '.env'), 'utf8')).toContain(
        'OSV_SYNC_ENABLED=true'
      );
    });

    it('keeps the demo when the question about deleting it is answered with Enter, and deletes it on yes', () => {
      const keep = sandbox();
      demoHome(keep);
      const r = ptyRun(
        keep,
        ['setup', '--lang', 'en'],
        [...full(), ['Delete it now', '']],
        { CEVIORA_COMPOSE_EXTRA: extraFile(keep), FAKE_VOLUME: '1' }
      );
      expect(r.out).toContain('Delete it now');
      expect(
        calls(keep).filter(c =>
          / down -v\b|^rm -f|^image rm|^volume rm/.test(c)
        )
      ).toEqual([]);
      const drop = sandbox();
      demoHome(drop);
      ptyRun(
        drop,
        ['setup', '--lang', 'en'],
        [...full(), ['Delete it now', 'y']],
        { CEVIORA_COMPOSE_EXTRA: extraFile(drop), FAKE_VOLUME: '1' }
      );
      expect(calls(drop).some(c => / down -v\b/.test(c))).toBe(true);
    });
  }
);

describe('the script and the files it copies from', () => {
  const compose = parse(
    readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8')
  ) as {
    services: Record<
      string,
      { ports?: string[]; container_name?: string; profiles?: string[] }
    >;
  };
  const demo = readFileSync(join(ROOT, 'docker-compose.demo.yml'), 'utf8');
  const script = readFileSync(SCRIPT, 'utf8');
  const shellValue = (name: string) => bash(`printf '%s' "$${name}"`).stdout;

  it('checks the ports that the compose file publishes', () => {
    const published = Object.values(compose.services)
      .flatMap(s => s.ports ?? [])
      .map(p => p.split(':').slice(-2)[0]!);
    expect(shellValue('SETUP_PORTS').split(' ').sort()).toEqual(
      [...published].sort()
    );
  });

  it('uses profiles and services that the compose file has', () => {
    const services = compose.services;
    for (const name of [
      'CMD_BUILD',
      'CMD_DB',
      'CMD_MIGRATE',
      'CMD_UP',
      'CMD_TOOLS_BUILD',
      'CMD_ADMIN',
    ]) {
      const cmd = shellValue(name);
      expect(cmd, name).toMatch(/^docker compose -f docker-compose\.yml /);
      for (const m of cmd.matchAll(/--profile (\w+)/g))
        expect(
          Object.values(services).some(s => s.profiles?.includes(m[1]!)),
          `${name} ${m[1]}`
        ).toBe(true);
    }
    for (const svc of ['postgres', 'redis', 'migrate', 'tools', 'app'])
      expect(services[svc], svc).toBeDefined();
    expect(shellValue('CMD_BUILD')).toContain('app migrate tools');
    expect(services['migrate']!.profiles).toEqual(['migrate']);
    expect(services['tools']!.profiles).toEqual(['tools']);
    expect(shellValue('CMD_MIGRATE')).toContain('--profile migrate');
    expect(shellValue('CMD_ADMIN')).toContain('--profile tools');
  });

  for (const doc of ['docs/docker.md', 'docs/docker.ja.md'])
    it(`prints commands that ${doc} also has, word for word`, () => {
      const text = readFileSync(join(ROOT, doc), 'utf8');
      for (const name of ['CMD_DB', 'CMD_MIGRATE', 'CMD_UP'])
        expect(text, `${name} in ${doc}`).toContain(shellValue(name));
    });

  it('checks the names that the compose file gives its containers and volumes', () => {
    const inScript = [
      ...script.matchAll(/for name in ((?:ceviora-[a-z-]+ ?)+); do/g),
    ]
      .flatMap(m => m[1]!.split(' '))
      .filter(n => n.endsWith('-prod'));
    const containers = Object.values(compose.services)
      .map(s => s.container_name)
      .filter((n): n is string => !!n);
    expect([...inScript].sort()).toEqual([...containers].sort());
    expect(script).toContain(
      'ceviora-prod_postgres_data ceviora-prod_redis_data'
    );
  });

  it('needs exactly the secrets that the demo compose file requires (and exports the rest itself)', () => {
    const required = [...demo.matchAll(/\$\{(CEVIORA_DEMO_[A-Z_]+):\?/g)].map(
      m => m[1]!
    );
    const exported = ['CEVIORA_DEMO_APP_URL'];
    expect(
      [...new Set(required)].filter(n => !exported.includes(n)).sort()
    ).toEqual(shellValue('DEMO_REQUIRED').split(' ').sort());
    for (const n of exported) expect(script, n).toContain(`export ${n}=`);
    // everything the compose file takes from the environment with a default, the script sets
    expect(script).toContain('export CEVIORA_DEMO_LOCALE=');
  });
});

describe('what the messages and the length check promise', () => {
  it('says the demo stays in its original language when the loader refused, and how to change it', () => {
    const sb = sandbox();
    mkdirSync(sb.home, { recursive: true });
    writeFileSync(join(sb.home, 'lang'), 'ja\n');
    const r = run(sb, ['demo', '--port', String(freePort())], {
      FAKE_FAIL: 'run --rm -T seed',
    });
    expect(r.status).toBe(1);
    const sb2 = sandbox();
    mkdirSync(sb2.home, { recursive: true });
    writeFileSync(join(sb2.home, 'lang'), 'ja\n');
    const refused = run(
      sb2,
      ['demo', '--lang', 'en', '--yes', '--port', String(freePort())],
      { FAKE_SEED_REFUSE: '1' }
    );
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('original language (ja)');
    expect(refused.stderr).toContain('./ceviora demo continues with it');
    expect(refused.stderr).toContain('./ceviora demo --reset first');
    expect(readFileSync(join(sb2.home, 'lang'), 'utf8').trim()).toBe('ja');
  });

  it('adds the tools build and the administrator command when it tells to continue by hand', () => {
    const sb = sandbox();
    writeFileSync(join(sb.checkout, '.env'), 'KEEP=me\n');
    const r = run(sb, ['setup', '--lang', 'en'], { FAKE_VOLUME: '1' });
    expect(r.stderr).toContain('also run:');
    expect(r.stderr).toContain('--profile tools build --pull --no-cache tools');
    expect(r.stderr).toContain('tools scripts/user-create.ts');
    const ja = run(sb, ['setup', '--lang', 'ja'], { FAKE_VOLUME: '1' });
    expect(ja.stderr).toContain('最初の管理者をまだ作っていないとき');
  });

  it('counts a password as the app does (UTF-16 units) in any locale, with no child process', () => {
    const count = (v: string, locale: string) =>
      bash('char_length "$V"', { V: v, LC_ALL: locale }).stdout;
    for (const locale of ['C', 'C.UTF-8', 'en_US.UTF-8', 'ja_JP.UTF-8'])
      for (const v of [
        '',
        'abc',
        'Aa1!\u3042\u3042\u3042\u3042',
        '\u00e9\u6f22\u{1F600}x',
        '\u{1F600}\u{1F600}',
      ])
        expect(count(v, locale), `${locale} ${JSON.stringify(v)}`).toBe(
          String(v.length)
        );
    // 4 + 4 characters is 8: too short, though it is 16 bytes
    expect(
      bash("password_ok 'Aa1!\u3042\u3042\u3042\u3042'; echo $?", {
        LC_ALL: 'C',
      }).stdout
    ).toBe('1\n');
    // a non-ASCII password long enough in characters is accepted without any locale of UTF-8 on the computer
    expect(
      bash(
        "password_ok 'Aa1!\u3042\u3042\u3042\u3042\u3042\u3042\u3042\u3042'; echo $?",
        { LC_ALL: 'C' }
      ).stdout
    ).toBe('0\n');
  });

  it('judges a name after taking the blanks off, and a blank-only name is empty', () => {
    const ok = (v: string) =>
      bash('name_ok "$V"; echo $?', { V: v }).stdout.trim();
    expect(ok('   ')).toBe('1');
    expect(ok('  Pat  ')).toBe('0');
    expect(ok('  -x')).toBe('1');
  });
});

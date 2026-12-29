// @vitest-environment node
/**
 * What ./ceviora does when Docker cannot answer, what it never hands to another program, and the questions that must not stop
 * a finished setup. Docker is a script that records its arguments (ceviora-sandbox.ts).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  ROOT,
  SCRIPT,
  bash,
  cleanupTemporary,
  freePort,
  hasPython,
  ptyRun,
  recordCommands,
  run,
  sandbox,
} from './ceviora-sandbox';
import type { Sandbox } from './ceviora-sandbox';

afterAll(cleanupTemporary);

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

function demoHome(sb: Sandbox) {
  mkdirSync(sb.home, { recursive: true });
  writeFileSync(
    join(sb.home, 'demo.env'),
    NAMES.map(n => `${n}=${'a'.repeat(32)}`).join('\n') + '\n'
  );
  writeFileSync(
    join(sb.home, 'ports.yml'),
    `services:\n  app:\n    ports: !override\n      - '127.0.0.1:${freePort()}:33000'\n`
  );
  writeFileSync(join(sb.home, 'lang'), 'en\n');
}

const CHANGING =
  /^(compose .*\b(up|down|run|build|stop|rm)\b|rm |stop |network rm|volume rm|image rm)/;
const changes = (sb: Sandbox) => calls(sb).filter(c => CHANGING.test(c));

describe('no secret becomes an argument or an environment variable of another program', () => {
  const ADMIN = 'Correct-Horse-9!\u3042\u3044';
  const SMTP = 'smtp-\u30d1\u30b9-1!';

  it.skipIf(!hasPython)(
    'keeps the administrator password and the SMTP password out of every command it runs, from the questions to the account',
    () => {
      const sb = sandbox();
      const extra = join(sb.dir, 'extra.yml');
      writeFileSync(extra, 'services: {}\n');
      const record = recordCommands(sb, [
        'bash',
        'sed',
        'tr',
        'od',
        'head',
        'grep',
        'sort',
        'date',
        'mkdir',
        'chmod',
        'rm',
        'rmdir',
        'mv',
        'stty',
        'tail',
        'cat',
        'dirname',
        'sleep',
      ]);
      const r = ptyRun(
        sb,
        ['setup', '--lang', 'en'],
        [
          ['The URL people open', 'http://localhost:18754'],
          ['Email of the first', 'owner@example.com'],
          ['Name of the first', "Pat O'Brien"],
          ['Password (12', ADMIN],
          ['Password again', ADMIN],
          ['Turn the dependency check on now', ''],
          ['Set up email sending now', 'y'],
          ['SMTP host', 'smtp.example.com'],
          ['SMTP port', ''],
          ['SMTP user', 'mailer'],
          ['SMTP password', SMTP],
          ['Sender address', 'Ceviora <noreply@example.com>'],
        ],
        { CEVIORA_COMPOSE_EXTRA: extra, DOCKER_ENV_LOG: sb.envLog }
      );
      expect(r.status).toBe(0);
      const seen = [
        readFileSync(record, 'utf8'),
        readFileSync(sb.calls, 'utf8'),
        readFileSync(sb.envLog, 'utf8'),
        r.out,
      ];
      expect(seen[0]!.length).toBeGreaterThan(1000);
      for (const text of seen) {
        expect(text).not.toContain(ADMIN);
        expect(text).not.toContain(SMTP);
        expect(text).not.toContain('Correct-Horse');
      }
      // the password reached the account tool on its standard input, and nowhere else
      expect(readFileSync(sb.stdin, 'utf8')).toBe(`${ADMIN}\n`);
      // an empty answer to the two questions: the check on, the mail on only because it was asked for
      const env = readFileSync(join(sb.checkout, '.env'), 'utf8');
      expect(env).toContain('OSV_SYNC_ENABLED=true');
      expect(env).toContain(`SMTP_PASS='${SMTP}'`);
    }
  );

  it.skipIf(!hasPython)(
    'with an empty answer to the mail question there is no SMTP_HOST, and the check is on',
    () => {
      const sb = sandbox();
      const extra = join(sb.dir, 'extra.yml');
      writeFileSync(extra, 'services: {}\n');
      const r = ptyRun(
        sb,
        ['setup', '--lang', 'en'],
        [
          ['The URL people open', 'http://localhost:18754'],
          ['Email of the first', 'owner@example.com'],
          ['Name of the first', 'Pat'],
          ['Password (12', ADMIN],
          ['Password again', ADMIN],
          ['Turn the dependency check on now', ''],
          ['Set up email sending now', ''],
        ],
        { CEVIORA_COMPOSE_EXTRA: extra }
      );
      expect(r.status).toBe(0);
      const env = readFileSync(join(sb.checkout, '.env'), 'utf8');
      expect(env).toContain('OSV_SYNC_ENABLED=true');
      expect(env).not.toContain('SMTP_HOST');
    }
  );
});

describe('a failure of Docker is never read as "nothing there"', () => {
  for (const [what, fail] of [
    ['the list of volumes', 'volume ls'],
    ['the list of networks', 'network ls'],
    ['the list of containers', 'ps -aq'],
    ["the list of the demo's own containers", 'ceviora.demo=1 --filter'],
    ['the list of images', 'image ls'],
    ['the label of the volume', 'volume inspect'],
  ] as const)
    it(`stops without a change, and keeps the secrets, when ${what} fails`, () => {
      for (const args of [
        ['demo'],
        ['demo', '--reset', '--yes'],
        ['demo', '--stop'],
      ]) {
        const sb = sandbox();
        demoHome(sb);
        const r = run(sb, [...args, '--lang', 'en'], {
          FAKE_VOLUME: '1',
          FAKE_NETWORK: '1',
          FAKE_FAIL: fail,
        });
        expect(r.status, `${args.join(' ')} / ${fail}`).not.toBe(0);
        expect(r.stderr).toContain('Docker did not answer');
        expect(changes(sb), args.join(' ')).toEqual([]);
        expect(existsSync(join(sb.home, 'demo.env'))).toBe(true);
      }
    });

  it('looks again right before it removes, and stops if Docker no longer answers then', () => {
    // the first listing of volumes passes, the second (after the yes) fails
    const sb = sandbox();
    demoHome(sb);
    const r = run(sb, ['demo', '--reset', '--yes', '--lang', 'en'], {
      FAKE_VOLUME: '1',
      FAKE_FAIL: 'volume ls',
      FAKE_FAIL_AFTER: '1',
    });
    expect(r.status).not.toBe(0);
    expect(changes(sb)).toEqual([]);
    expect(existsSync(join(sb.home, 'demo.env'))).toBe(true);
    expect(calls(sb).filter(c => c.startsWith('volume ls')).length).toBe(2);
  });

  it('keeps the secrets when the last look after the removal cannot be made', () => {
    const sb = sandbox();
    demoHome(sb);
    const r = run(sb, ['demo', '--reset', '--yes', '--lang', 'en'], {
      FAKE_VOLUME: '1',
      FAKE_FAIL: 'volume ls',
      FAKE_FAIL_AFTER: '2',
    });
    expect(r.status).not.toBe(0);
    expect(existsSync(join(sb.home, 'demo.env'))).toBe(true);
  });

  it.skipIf(!hasPython)(
    'setup stops before its first question when Docker cannot list the containers',
    () => {
      const sb = sandbox();
      const r = ptyRun(sb, ['setup', '--lang', 'en'], [], {
        FAKE_FAIL: 'ps -a --format',
      });
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('Docker did not answer');
      expect(r.out).not.toContain('The URL people open');
      expect(changes(sb)).toEqual([]);
    }
  );

  it("compares names exactly: a volume that only contains the name is not the demo's", () => {
    const r = bash(
      'docker() { echo not-ceviora-demo_postgres_data-too; }; docker_has volume ceviora-demo_postgres_data; echo $?'
    );
    expect(r.stdout.trim()).toBe('1');
  });
});

describe('the question about deleting the demo after a setup', () => {
  const extraFor = (sb: Sandbox) => {
    const f = join(sb.dir, 'extra.yml');
    writeFileSync(f, 'services: {}\n');
    return f;
  };
  const PASSWORD = ['Correct-Horse', '9!x'].join('-');
  const answers: [string, string][] = [
    ['The URL people open', 'http://localhost:18754'],
    ['Email of the first', 'owner@example.com'],
    ['Name of the first', 'Pat'],
    ['Password (12', PASSWORD],
    ['Password again', PASSWORD],
    ['Turn the dependency check on now', 'n'],
    ['Set up email sending now', 'n'],
  ];

  it.skipIf(!hasPython)(
    'ends with status 0 and deletes nothing after three wrong answers',
    () => {
      const sb = sandbox();
      demoHome(sb);
      const r = ptyRun(
        sb,
        ['setup', '--lang', 'en'],
        [
          ...answers,
          ['Delete it now', 'maybe'],
          ['Please answer y or n', 'perhaps'],
          ['Please answer y or n', 'eh'],
        ],
        {
          CEVIORA_COMPOSE_EXTRA: extraFor(sb),
          FAKE_VOLUME: '1',
        }
      );
      expect(r.status).toBe(0);
      expect(r.out).toContain('Ceviora is running');
      expect(
        calls(sb).filter(c => / down -v\b|^rm -f|^image rm|^volume rm/.test(c))
      ).toEqual([]);
    }
  );

  it.skipIf(!hasPython)(
    "is not asked when the volume of that name is not the demo's",
    () => {
      const sb = sandbox();
      const r = ptyRun(sb, ['setup', '--lang', 'en'], answers, {
        CEVIORA_COMPOSE_EXTRA: extraFor(sb),
        FAKE_VOLUME: '1',
        FAKE_VOLUME_LABEL: '',
      });
      expect(r.status).toBe(0);
      expect(r.out).not.toContain('Delete it now');
    }
  );

  it.skipIf(!hasPython)(
    'is not asked when only files of the demo are left and Docker has nothing of it',
    () => {
      const sb = sandbox();
      demoHome(sb);
      const r = ptyRun(sb, ['setup', '--lang', 'en'], answers, {
        CEVIORA_COMPOSE_EXTRA: extraFor(sb),
      });
      expect(r.status).toBe(0);
      expect(r.out).not.toContain('Delete it now');
    }
  );

  it.skipIf(!hasPython)(
    'is not asked, and the setup still succeeds, when Docker cannot be asked any more',
    () => {
      const sb = sandbox();
      demoHome(sb);
      const r = ptyRun(sb, ['setup', '--lang', 'en'], answers, {
        CEVIORA_COMPOSE_EXTRA: extraFor(sb),
        FAKE_VOLUME: '1',
        FAKE_FAIL: 'network ls',
      });
      expect(r.status).toBe(0);
      expect(r.out).not.toContain('Delete it now');
    }
  );
});

describe('the message after a refused load', () => {
  it('speaks of the original language only when the language of this run is another', () => {
    const run1 = (saved: string, lang: string) => {
      const sb = sandbox();
      mkdirSync(sb.home, { recursive: true });
      writeFileSync(join(sb.home, 'lang'), `${saved}\n`);
      return run(
        sb,
        ['demo', '--lang', lang, '--yes', '--port', String(freePort())],
        { FAKE_SEED_REFUSE: '1' }
      ).stderr;
    };
    expect(run1('ja', 'en')).toContain('original language (ja)');
    const same = run1('en', 'en');
    expect(same).not.toContain('original language');
    expect(same).toContain('Running this again will not change that');
    expect(same).toContain('./ceviora demo --reset');
  });
});

describe('the script and the files it copies from, again', () => {
  const script = readFileSync(SCRIPT, 'utf8');
  const shellValue = (name: string) => bash(`printf '%s' "$${name}"`).stdout;
  const demo = parse(
    readFileSync(join(ROOT, 'docker-compose.demo.yml'), 'utf8')
  ) as {
    volumes: { postgres_data: { name: string } };
    networks: { default: { name: string } };
  };

  it('builds with --pull --no-cache and all three images', () => {
    expect(shellValue('CMD_BUILD')).toContain(
      'build --pull --no-cache app migrate tools'
    );
    expect(script).toContain(
      '-- dc_prod --profile migrate --profile tools build --pull --no-cache app migrate tools'
    );
  });

  it('makes the administrator with --role SUPER_ADMIN --apply, in the command it prints and in the one it runs', () => {
    expect(shellValue('CMD_ADMIN')).toContain('--role SUPER_ADMIN --apply');
    const make = /setup_make_admin\(\) \{[\s\S]*?\n\}/.exec(script)![0];
    expect(make).toContain('--role SUPER_ADMIN --apply');
  });

  it('names the volume and the network as the demo compose file does', () => {
    expect(shellValue('DEMO_VOLUME')).toBe(demo.volumes.postgres_data.name);
    expect(script).toContain(`ceviora-demo-network`);
    expect(demo.networks.default.name).toBe('ceviora-demo-network');
    expect(script).toContain('DEMO_LABEL_KEY=io.github.ceviora.demo');
  });
});

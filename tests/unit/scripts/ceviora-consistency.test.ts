// @vitest-environment node
/**
 * Places that must say the same thing but live in different files: ./ceviora and the compose file, ./ceviora and the
 * documents, ./ceviora and the rules of the app, the documents among themselves. Each of these drifted or could drift without any
 * test failing; a failure here names the two places to put right.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createUserSchema } from '../../../scripts/lib/create-user';
import { PasswordService } from '@/app/lib/auth/password';
import { ROOT, SCRIPT, bash } from './ceviora-sandbox';

const read = (f: string) => readFileSync(join(ROOT, f), 'utf8');

/** What setup writes to .env, with every optional part on. */
function envContent(checks: 0 | 1, mail: 0 | 1): Map<string, string> {
  const r = bash(
    `PUBLIC_URL=https://c.example.com; HOPS=1; LANG_CODE=en; CHECKS_ON=${checks}; MAIL_ON=${mail}; SMTP_HOST_V=h.example.com; SMTP_PORT_V=587; SMTP_USER_V=u; SMTP_PASS_V=p; SMTP_FROM_V=a@b.example; setup_env_content`
  );
  expect(r.status).toBe(0);
  const map = new Map<string, string>();
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const i = line.indexOf('=');
    map.set(line.slice(0, i), line.slice(i + 1).replace(/^'(.*)'$/, '$1'));
  }
  return map;
}

describe('setup and docker-compose.yml', () => {
  it('writes every name the compose file needs and cannot do without', () => {
    const text = read('docker-compose.yml');
    const needed = new Set([
      ...[...text.matchAll(/\$\{([A-Z][A-Z0-9_]*):\?/g)].map(m => m[1]!),
      ...[...text.matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)].map(m => m[1]!),
    ]);
    expect(needed.size).toBeGreaterThanOrEqual(8);
    const written = envContent(1, 1);
    for (const name of needed) expect(written.has(name), name).toBe(true);
  });

  it('writes only names the compose file reads, or ones the app reads through it', () => {
    const doc = parse(read('docker-compose.yml')) as {
      services: Record<string, unknown>;
    };
    const text = JSON.stringify(doc.services) + read('docker-compose.yml');
    for (const name of envContent(1, 1).keys())
      expect(text, name).toContain(name);
  });

  it('keeps the default language and the volume names the compose file requires', () => {
    const w = envContent(0, 0);
    expect(w.get('CEVIORA_DEFAULT_LOCALE')).toBe('en');
    expect(w.get('CEVIORA_PROD_POSTGRES_VOLUME')).toBe(
      'ceviora-prod_postgres_data'
    );
    expect(w.get('CEVIORA_PROD_REDIS_VOLUME')).toBe('ceviora-prod_redis_data');
  });
});

describe('setup and the documents', () => {
  const docsSwitches = (file: string) => {
    const block = /```dotenv\n([\s\S]*?)```/.exec(read(file));
    expect(block, file).not.toBeNull();
    return new Map(
      [...block![1]!.matchAll(/^([A-Z][A-Z0-9_]*)=(\S+)/gm)].map(
        m => [m[1]!, m[2]!] as [string, string]
      )
    );
  };

  for (const file of ['docs/development.md', 'docs/development.ja.md']) {
    it(`turns on the switches that ${file} lists, and no other`, () => {
      const documented = docsSwitches(file);
      const written = envContent(1, 0);
      const wrote = new Map(
        [...written].filter(([k]) =>
          [
            'UNIFIED_RATE_LIMITING',
            'SUPPLY_CHAIN_TOKEN_ISSUE_ENABLED',
            'OSV_SYNC_ENABLED',
            'SUPPLY_CHAIN_REMATCH_ENABLED',
            'SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED',
          ].includes(k)
        )
      );
      expect(documented.size).toBe(5);
      expect(wrote).toEqual(documented);
      // and the time the notices start, which the document adds by hand
      expect(written.get('SUPPLY_CHAIN_FINDING_NOTIFY_SINCE')).toMatch(
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/
      );
      expect(read(file)).toContain('SUPPLY_CHAIN_FINDING_NOTIFY_SINCE');
      // nothing else is switched on by the question
      const off = envContent(0, 0);
      for (const name of documented.keys())
        expect(off.has(name), name).toBe(false);
    });
  }

  it('points to headings that exist', () => {
    expect(read('docs/docker.md')).toContain('### Turn on the vendor notices');
    expect(read('docs/docker.md')).toContain(
      '### Turn on the dependency check'
    );
    expect(read('docs/docker.md')).toContain('## Production Deployment');
    expect(read('docs/docker.ja.md')).toContain(
      '### ベンダーの通知を有効にする'
    );
    expect(read('docs/docker.ja.md')).toContain('### 依存の照合を有効にする');
    expect(read('docs/docker.ja.md')).toContain('## 本番の deploy');
    for (const f of ['docs/operator-privacy.md', 'docs/operator-privacy.ja.md'])
      expect(read(f).length).toBeGreaterThan(100);
    const script = read('ceviora');
    expect(script).toContain('docs/operator-privacy.md');
    expect(script).toContain('docs/operator-privacy.ja.md');
  });
});

describe('the answers setup checks are the rules of the app', () => {
  const PASSWORDS = [
    'Correct-Horse9!x',
    'Abcdefghij1!',
    'Abcdefghi1!',
    'abcdefghij1!',
    'ABCDEFGHIJ1!',
    'Abcdefghijk!',
    'Abcdefghijk1',
    'Aa1!Aa1!Aa1!',
    'aaaaaaaaaaaa',
    'AAAAAAAAAAAA',
    'Qwerty123456!',
    'P@ssw0rd.long1',
    'Zz9,Zz9,Zz9,',
    'Zz9-Zz9-Zz9-',
    'Zz9_Zz9_Zz9_',
    'Zz9 Zz9 Zz9 ',
    'Zz9?Zz9?Zz9?',
    'Zz9:Zz9:Zz9:',
    'Zz9(Zz9)Zz9{',
    'Zz9|Zz9<Zz9>',
    'Zz9"Zz9"Zz9"',
    'Zz9#Zz9#Zz9#',
    'Zz9$Zz9$Zz9$',
    'Zz9%Zz9%Zz9%',
    'Zz9^Zz9^Zz9^',
    'Zz9&Zz9&Zz9&',
    'Zz9*Zz9*Zz9*',
    'Zz9@Zz9@Zz9@',
    'Zz9=Zz9=Zz9=',
    'Zz9+Zz9+Zz9+',
    '\u00c9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e91!a',
    'Pa55word!\u3042\u3042\u3042',
    '\u3042\u3044\u3046\u3048\u304aAa1!\u3042\u3044\u3046',
    'Zz9[Zz9]Zz9[',
    'Aa1!\u3042\u3042\u3042\u3042',
    "Zz9'Zz9'Zz9'",
    'Zz9;Zz9;Zz9;',
    'Zz9~Zz9~Zz9~',
    'abcabcabcabc',
    '123456789012',
    'qwertyqwerty',
  ];

  it('judges a password as PasswordService does, in several locales', () => {
    for (const locale of ['C', 'C.UTF-8', 'en_US.UTF-8', 'ja_JP.UTF-8']) {
      const r = spawnSync(
        'bash',
        [
          '-c',
          `source "${SCRIPT}"; while IFS= read -r p; do password_ok "$p"; echo $?; done`,
        ],
        {
          input: PASSWORDS.join('\n') + '\n',
          encoding: 'utf8',
          env: { PATH: '/usr/bin:/bin', HOME: '/tmp', LC_ALL: locale },
        }
      );
      const got = r.stdout.trim().split('\n');
      const want = PASSWORDS.map(p =>
        PasswordService.validatePassword(p).valid ? '0' : '1'
      );
      expect(got, locale).toEqual(want);
    }
  });

  const EMAILS = [
    'a@example.com',
    "o'brien@example.com",
    'first.last@example.co.uk',
    'a+b@example.com',
    'a_b@sub.example.org',
    'a-b@example.com',
    'a..b@example.com',
    '.a@example.com',
    'a.@example.com',
    'a@example.c',
    'a@-example.com',
    'a@example-.com',
    'a@exa_mple.com',
    'a@example',
    'a@@example.com',
    'a b@example.com',
    '\u00e9@example.com',
    'a@\u00e9xample.com',
    'a@example.\u00e9u',
    '',
    '@example.com',
    'a@',
    'a@.com',
    'a@example..com',
    'a@1.2.3.4',
    'A@Example.COM',
    'a!b@example.com',
    'a#b@example.com',
    'a@exam-ple.com',
    'a@0example.com',
    'a@example.123',
    `${'a'.repeat(64)}@example.com`,
    `${'a'.repeat(250)}@e.com`,
    'a%b@example.com',
    'a/b@example.com',
  ];

  it('judges an address as the account tool does (apart from the leading blanks it trims and the dash it refuses)', () => {
    const r = spawnSync(
      'bash',
      [
        '-c',
        `source "${SCRIPT}"; while IFS= read -r p; do email_ok "$p"; echo $?; done`,
      ],
      {
        input: EMAILS.join('\n') + '\n',
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', HOME: '/tmp', LANG: 'C' },
      }
    );
    const got = r.stdout.trim().split('\n');
    const want = EMAILS.map(e =>
      createUserSchema.safeParse({ email: e }).success ? '0' : '1'
    );
    expect(got).toEqual(want);
  });

  it('judges a name as the account tool does (it also refuses control characters, which the tool lets through), and refuses what the tool would take for an option', () => {
    const names = [
      'Pat',
      "Pat O'Brien",
      '\u5c71\u7530\u592a\u90ce',
      'a'.repeat(100),
      'a'.repeat(101),
      '-x',
      '--x',
      '   ',
    ];
    const r = spawnSync(
      'bash',
      [
        '-c',
        `source "${SCRIPT}"; while IFS= read -r p; do name_ok "$p"; echo $?; done`,
      ],
      {
        input: names.join('\n') + '\n',
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', HOME: '/tmp', LANG: 'C.UTF-8' },
      }
    );
    const got = r.stdout.trim().split('\n');
    const want = names.map(n =>
      createUserSchema.safeParse({ email: 'a@example.com', name: n }).success &&
      !n.startsWith('-')
        ? '0'
        : '1'
    );
    expect(got).toEqual(want);
  });
});

describe('the messages of the script', () => {
  const formats = (fn: string) => {
    const text = readFileSync(SCRIPT, 'utf8');
    const a = text.indexOf(`${fn}() {`);
    const body = text.slice(a, text.indexOf('\n}\n', a));
    const out = new Map<string, string>();
    for (const m of body.matchAll(
      /^ {4}([a-z_0-9]+)\) printf '%s' '([\s\S]*?)' ;;$/gm
    ))
      out.set(m[1]!, m[2]!);
    return out;
  };
  const placeholders = (s: string) =>
    (s.replace(/%%/g, '').match(/%s/g) ?? []).length;

  it('has the same messages with the same number of %s in English and in Japanese', () => {
    const en = formats('fmt_en');
    const ja = formats('fmt_ja');
    expect(en.size).toBeGreaterThan(60);
    expect([...ja.keys()].sort()).toEqual([...en.keys()].sort());
    for (const [key, text] of en)
      expect(placeholders(ja.get(key)!), key).toBe(placeholders(text));
  });

  it('writes no stray percent sign that printf would take for a conversion', () => {
    for (const fn of ['fmt_en', 'fmt_ja'])
      for (const [key, text] of formats(fn))
        expect(text.replace(/%s|%%/g, ''), `${fn} ${key}`).not.toContain('%');
  });
});

describe('the files that keep secrets out', () => {
  it('has in .dockerignore every secret and dump extension of .gitignore', () => {
    const git = read('.gitignore')
      .split('\n')
      .map(l => l.trim());
    const docker = read('.dockerignore')
      .split('\n')
      .map(l => l.trim());
    const exts = [
      ...new Set(git.filter(l => /^\*\.(key|pem|p12|pfx|dump)$/.test(l))),
    ];
    expect(exts.sort()).toEqual(['*.dump', '*.key', '*.p12', '*.pem', '*.pfx']);
    // at any depth: a pattern without **/ matches only at the root of the build context
    for (const ext of exts) expect(docker, ext).toContain(`**/${ext}`);
    for (const name of [
      '**/.env',
      '**/.env.*',
      '!.env.example',
      '**/secrets.*',
    ])
      expect(docker, name).toContain(name);
  });

  it('keeps the script and the shell scripts on LF', () => {
    const text = read('.gitattributes');
    expect(text).toMatch(/^ceviora text eol=lf$/m);
    expect(text).toMatch(/^\*\.sh text eol=lf$/m);
  });
});

describe('the documents among themselves', () => {
  const stepsOf = (text: string) =>
    [
      ...text.matchAll(
        /- name: Install the CLI \(pinned, byte-checked, no install scripts\)\n([\s\S]*?)(?=\n {6}- (?:name|uses):|\n```)/g
      ),
    ].map(m => m[1]!.trim());

  it('has one install step in every workflow example of cli/README.md', () => {
    const steps = stepsOf(read('cli/README.md'));
    expect(steps.length).toBeGreaterThanOrEqual(2);
    for (const step of steps) expect(step).toBe(steps[0]);
  });

  it('shows the same card in the README and in After a breach, in both languages', () => {
    const card = (file: string) => {
      const m = /```text\n(Runs: 3 collected[\s\S]*?)```/.exec(read(file));
      expect(m, file).not.toBeNull();
      return m![1]!;
    };
    const en = card('README.md');
    for (const f of [
      'README.ja.md',
      'docs/after-a-breach.md',
      'docs/after-a-breach.ja.md',
    ])
      expect(card(f), f).toBe(en);
  });

  it('names one published version of the CLI everywhere', () => {
    const files = [
      'README.md',
      'README.ja.md',
      'cli/README.md',
      'docs/after-a-breach.md',
      'docs/after-a-breach.ja.md',
      'docs/limitations.md',
      'docs/limitations.ja.md',
      'docs/development.md',
      'docs/development.ja.md',
      'docs/docker.md',
      'docs/docker.ja.md',
    ];
    const versions = new Map<string, string[]>();
    for (const f of files) {
      const t = read(f);
      // The README of the package names its own version as well: usage-options-in-step.test.ts compares that one.
      const own = f === 'cli/README.md';
      const found = [
        /CEVIORA_CLI_VERSION: '(\d+\.\d+\.\d+)'/g,
        ...(own
          ? []
          : [/@ceviora\/cli@(\d+\.\d+\.\d+)/g, /\bV=(\d+\.\d+\.\d+)\b/g]),
      ].flatMap(pattern => [...t.matchAll(pattern)].map(m => m[1]!));
      for (const v of found) versions.set(v, [...(versions.get(v) ?? []), f]);
    }
    expect([...versions.keys()], JSON.stringify([...versions])).toHaveLength(1);
    expect(versions.size).toBe(1);
  });
});

describe('the backups in the documents', () => {
  for (const doc of ['docs/docker.md', 'docs/docker.ja.md'])
    it(`${doc} writes every pg_dump file under umask 077 and outside the repository`, () => {
      const lines = read(doc)
        .split('\n')
        .filter(l => /\.dump\b/.test(l) && /pg_dump|>\s*\S*\.dump/.test(l));
      expect(lines.length).toBeGreaterThan(0);
      for (const l of lines) {
        expect(l, l).toContain('umask 077');
        expect(l, l).toMatch(/\.\.\/\S*\.dump/);
      }
    });
});

describe('how to start, stop and start again the server that setup made', () => {
  // down, not stop: with `restart: always` Docker starts a stopped container again after a reboot
  const STOP = 'docker compose -f docker-compose.yml down';
  const AGAIN = 'docker compose -f docker-compose.yml up -d';

  it.each([
    [
      'README.md',
      ['Start it the first time', 'Stop it (the data stays)', 'Start it again'],
    ],
    ['README.ja.md', ['初回の起動', '停止（データは残る）', '再開']],
  ])('%s has all three, each with its own command', (doc, labels) => {
    const text = read(doc);
    const rows = text
      .split('\n')
      .filter(l => l.startsWith('|'))
      .map(l => l.split('|').map(c => c.trim()));
    const commandOf = (label: string) => rows.find(r => r[1] === label)?.[2];
    expect(labels.map(commandOf)).toEqual(
      ['./ceviora setup', STOP, AGAIN].map(c => `\`${c}\``)
    );
    for (const option of ['--stop', '--reset'])
      expect(text).toContain(`\`./ceviora demo ${option}\``);
  });

  it.each([
    ['en', `Stop (the data stays): "${STOP}". Start again: "${AGAIN}"`],
    [
      'ja',
      `止めるには "${STOP}"（データは残ります）、もう一度起動するには "${AGAIN}"`,
    ],
  ])('the last message of setup has both (%s)', (lang, text) => {
    const r = bash(`LANG_CODE=${lang}; msg setup_ready URL MAIL NEXT`);
    expect(r.stdout).toContain(text);
  });

  it.each(['docs/docker.md', 'docs/docker.ja.md'])(
    '%s stops it the same way',
    doc => {
      expect(read(doc)).toContain(`\`${STOP}\``);
    }
  );

  it('the server comes back after a reboot, as the README says', () => {
    const { services } = parse(read('docker-compose.yml')) as {
      services: Record<string, { restart?: string }>;
    };
    for (const name of ['app', 'worker', 'postgres', 'redis'])
      expect(services[name]?.restart, name).toBe('always');
  });
});

/**
 * `.env.example` and docker-compose.yml must name only settings that something reads, and the settings the server and
 * the worker read must reach them in docker-compose.yml (or be listed, with a reason, in scripts/env-example-exempt.txt).
 *
 *  1. Every name in `.env.example` (a commented-out one too) has a reader: code, a script, or a compose file that
 *     interpolates it.
 *  2. Every name docker-compose.yml passes to `app` / `worker` has a reader in the code.
 *  3. Every `.env.example` name the server or worker code reads is passed to `app` or `worker` by docker-compose.yml.
 *
 * A reader is a name in quotes (`process.env['X']`, `const SWITCH_ENV = 'X'`), `env.X`, or `$X` / `${X}` in a shell script, on a
 * line that is not a comment. A shell assignment (`X=value`) and a test do not read.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = resolve(__dirname, '../../..');

const SERVER_PATHS = [
  'app',
  'lib',
  'server.ts',
  'worker.ts',
  'worker-healthcheck.ts',
  'proxy.ts',
];
const OTHER_PATHS = [
  'hooks',
  'contexts',
  'types',
  'config',
  'prisma',
  'cli',
  'scripts',
  'next.config.mjs',
  'prisma.config.ts',
  'start-dev.sh',
  'reset-dev.sh',
];
const SKIP_DIRS = new Set([
  'node_modules',
  'generated',
  '__tests__',
  '.next',
  'dist',
]);
const CODE_EXT = /\.(ts|tsx|mjs|cjs|js)$/;

function sourceFiles(path: string): string[] {
  const abs = join(ROOT, path);
  if (!existsSync(abs)) return [];
  if (statSync(abs).isFile()) return [abs];
  const out: string[] = [];
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name))
        out.push(...sourceFiles(join(path, entry.name)));
    } else if (
      (CODE_EXT.test(entry.name) || entry.name.endsWith('.sh')) &&
      !/\.(test|spec)\.[a-z]+$/.test(entry.name) &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(join(abs, entry.name));
    }
  }
  return out;
}

const isComment = (line: string): boolean => /^\s*(\/\/|\/\*|\*|#)/.test(line);

/** The names a source file reads, per the definition in the header. */
function readNames(text: string, shell: boolean): Set<string> {
  const names = new Set<string>();
  for (const line of text.split('\n')) {
    if (isComment(line)) continue;
    const patterns = shell
      ? [/\$\{?([A-Z][A-Z0-9_]+)/g]
      : [/['"`]([A-Z][A-Z0-9_]{2,})['"`]/g, /\benv\.([A-Z][A-Z0-9_]+)/g];
    for (const re of patterns)
      for (const m of line.matchAll(re)) names.add(m[1]!);
  }
  return names;
}

function readersOf(paths: string[]): Set<string> {
  const names = new Set<string>();
  for (const path of paths)
    for (const file of sourceFiles(path))
      for (const n of readNames(
        readFileSync(file, 'utf8'),
        file.endsWith('.sh')
      ))
        names.add(n);
  return names;
}

const COMPOSE_FILES = [
  'docker-compose.yml',
  'docker-compose.dev.yml',
  'docker-compose.pilot.yml',
];

/** Names the compose files substitute (`${NAME}`, `${NAME:-x}`, `${NAME:?x}`). */
function composeInterpolated(): Set<string> {
  const names = new Set<string>();
  for (const f of COMPOSE_FILES) {
    const text = readFileSync(join(ROOT, f), 'utf8')
      .split('\n')
      .filter(l => !l.trim().startsWith('#'))
      .join('\n');
    for (const m of text.matchAll(/\$\{([A-Z][A-Z0-9_]+)/g)) names.add(m[1]!);
  }
  return names;
}

function envExampleNames(): string[] {
  const names = new Set<string>();
  for (const line of readFileSync(join(ROOT, '.env.example'), 'utf8').split(
    '\n'
  )) {
    const m = /^#?\s?([A-Z][A-Z0-9_]{2,})=/.exec(line);
    if (m) names.add(m[1]!);
  }
  return [...names].sort();
}

/** The names a compose file puts in the environment of one service. */
function composeKeys(file: string, service: string): Set<string> {
  const compose = parse(readFileSync(join(ROOT, file), 'utf8'), {
    merge: true,
  }) as { services: Record<string, { environment?: Record<string, unknown> }> };
  return new Set(Object.keys(compose.services[service]?.environment ?? {}));
}

/** The names docker-compose.yml puts in the environment of `app` and of `worker`. */
function composePassed(): { app: Set<string>; worker: Set<string> } {
  return {
    app: composeKeys('docker-compose.yml', 'app'),
    worker: composeKeys('docker-compose.yml', 'worker'),
  };
}

/** The app services of the dev and the pilot compose files: their names need a reader too. */
const OTHER_APPS: Array<[string, string]> = [
  ['docker-compose.dev.yml', 'app'],
  ['docker-compose.pilot.yml', 'app-pilot'],
];

function exemptions(): Map<string, string> {
  const out = new Map<string, string>();
  const text = readFileSync(
    join(ROOT, 'scripts/env-example-exempt.txt'),
    'utf8'
  );
  for (const line of text.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [name, ...reason] = line.split('\t');
    out.set(name!.trim(), reason.join('\t').trim());
  }
  return out;
}

const serverReaders = readersOf(SERVER_PATHS);
const codeReaders = new Set([...serverReaders, ...readersOf(OTHER_PATHS)]);
const interpolated = composeInterpolated();
const example = envExampleNames();
const passed = composePassed();
const passedAll = new Set([...passed.app, ...passed.worker]);

/** The violations of each check, before the exemptions. */
const unreadExample = example.filter(
  n => !codeReaders.has(n) && !interpolated.has(n)
);
const unreadPassed = [
  ...new Set([
    ...passedAll,
    ...OTHER_APPS.flatMap(([f, svc]) => [...composeKeys(f, svc)]),
  ]),
]
  .filter(n => !serverReaders.has(n))
  .sort();
const notPassed = example
  .filter(n => serverReaders.has(n) && !passedAll.has(n))
  .sort();

describe('the reader scan', () => {
  it('counts quoted names, env.X and shell expansions, and ignores comments, assignments and prose', () => {
    const ts = readNames(
      [
        "const a = process.env['AAA_ONE'];",
        'const b = process.env.BBB_TWO;',
        "const SWITCH_ENV = 'CCC_THREE';",
        "// process.env['DDD_FOUR']",
        ' * `EEE_FIVE` in a doc comment',
        "logger.warn('FFF_SIX is not set');",
      ].join('\n'),
      false
    );
    expect([...ts].sort()).toEqual(['AAA_ONE', 'BBB_TWO', 'CCC_THREE']);
    const sh = readNames(
      ['X_ONE="a"', 'echo "$Y_TWO ${Z_THREE:-d}"', '# $W_FOUR'].join('\n'),
      true
    );
    expect([...sh].sort()).toEqual(['Y_TWO', 'Z_THREE']);
  });
});

describe('.env.example and docker-compose.yml against the code', () => {
  const exempt = exemptions();

  it('every name in .env.example has a reader', () => {
    expect(unreadExample.filter(n => !exempt.has(n))).toEqual([]);
  });

  it('every name the compose files pass to app, worker, the dev app and the pilot app has a reader in the code', () => {
    expect(unreadPassed.filter(n => !exempt.has(n))).toEqual([]);
  });

  it('every .env.example name the server or worker reads is passed by docker-compose.yml or exempt', () => {
    expect(notPassed.filter(n => !exempt.has(n))).toEqual([]);
  });

  it('passes the web-side secrets to app only and the private key of the GitHub App to worker only', () => {
    expect(passed.worker.has('GITHUB_APP_PRIVATE_KEY_FILE')).toBe(true);
    expect(passed.app.has('GITHUB_APP_PRIVATE_KEY_FILE')).toBe(false);
    expect(passed.worker.has('GITHUB_APP_WEBHOOK_SECRET')).toBe(false);
    expect(passed.app.has('GITHUB_APP_WEBHOOK_SECRET')).toBe(true);
  });

  it('keeps the settings only app uses (and the web-side secrets) out of worker', () => {
    const appOnly = [
      'GITHUB_APP_SLUG',
      'GITHUB_APP_CLIENT_ID',
      'GITHUB_APP_CLIENT_SECRET',
      'GITHUB_APP_WEBHOOK_SECRET',
      'GITHUB_APP_WEBHOOK_SECRET_PREVIOUS',
      'GITHUB_APP_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT',
      'TRUSTED_PROXY_HOPS',
      'METRICS_SCRAPE_TOKEN',
      'METRICS_SCRAPE_TOKEN_PREVIOUS',
      'METRICS_SCRAPE_TOKEN_PREVIOUS_EXPIRES_AT',
      'WS_RATE_LIMIT_MAX_REQUESTS',
      'WS_RATE_LIMIT_WINDOW',
      'JWT_KEY_ID',
    ];
    expect(appOnly.filter(n => !passed.app.has(n))).toEqual([]);
    expect(appOnly.filter(n => passed.worker.has(n))).toEqual([]);
    expect([...passed.worker].filter(n => /^NEXTAUTH_/.test(n))).toEqual([]);
  });

  it('publishes the app port on APP_PUBLISH_ADDRESS, loopback by default', () => {
    const compose = parse(
      readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8'),
      { merge: true }
    ) as { services: Record<string, { ports?: string[] }> };
    expect(compose.services['app']!.ports).toEqual([
      '${APP_PUBLISH_ADDRESS:-127.0.0.1}:33000:33000',
    ]);
    expect(example).toContain('APP_PUBLISH_ADDRESS');
  });

  it('publishes no port of docker-compose.yml on an address that is not loopback by default', () => {
    const compose = parse(
      readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8'),
      { merge: true }
    ) as { services: Record<string, { ports?: string[] }> };
    const ports = Object.entries(compose.services).flatMap(([name, s]) =>
      (s.ports ?? []).map(p => ({ name, p }))
    );
    expect(ports.length).toBeGreaterThan(0);
    expect(
      ports.filter(
        ({ p }) =>
          !p.startsWith('127.0.0.1:') &&
          !p.startsWith('${APP_PUBLISH_ADDRESS:-127.0.0.1}:')
      )
    ).toEqual([]);
  });

  it('requires APP_URL for both services and turns the unified limiter on for app', () => {
    const text = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8');
    expect(text).toMatch(/APP_URL: \$\{APP_URL:\?/);
    expect(passed.app.has('APP_URL')).toBe(true);
    expect(passed.worker.has('APP_URL')).toBe(true);
    expect(text).toMatch(
      /UNIFIED_RATE_LIMITING: \$\{UNIFIED_RATE_LIMITING:-true\}/
    );
    expect(passed.worker.has('UNIFIED_RATE_LIMITING')).toBe(false);
  });

  it('keeps the exempt list short: six names at most', () => {
    expect(exempt.size).toBeLessThanOrEqual(6);
  });

  it('keeps the exempt list to names that still need an exemption, each with a reason', () => {
    const needed = new Set([...unreadExample, ...unreadPassed, ...notPassed]);
    const stale = [...exempt.keys()].filter(n => !needed.has(n));
    const noReason = [...exempt]
      .filter(([, r]) => r.length < 10)
      .map(([n]) => n);
    expect({ stale, noReason }).toEqual({ stale: [], noReason: [] });
  });
});

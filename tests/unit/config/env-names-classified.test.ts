/**
 * The fourth check on settings (the first three are tests/unit/config/env-example-readers.test.ts): every environment
 * variable the server, the worker or the rest of the app container reads is in `.env.example`, in a compose file, or
 * classified with a reason in scripts/env-undocumented.txt. A new setting then cannot appear with no word about it.
 *
 * A read is `process.env['X']`, `process.env.X`, `env['X']`, `env.X`, the `name: 'X'` of an `intEnv` / `readIntEnv`
 * spec (written in the call, in any order, or as a constant with `name` immediately followed by `min`), the first argument of a reading
 * helper (`readBooleanFlag('X')`, `msEnv('X')`, `apiTimeoutEnv('X')`, `readScrapeSecret('X')`), or a `..._ENV = 'X'`
 * constant. Not seen: a name built at run time, and a helper of another name that takes the name as an argument (add
 * it to READ_PATTERNS with its test line). The cli (a program of the user's CI, not the container) is not scanned.
 *
 * This file reads the source tree and the compose files as env-example-readers.test.ts does, on purpose with a narrower
 * idea of a read: that test checks that every name `.env.example` lists has a reader, so it reads widely and a false
 * reader only hides a stale entry; this one checks that every name the code reads is documented, so a false read
 * would demand an entry for a name nobody reads. The shared walk and parse are not one module yet because the other test
 * may not be changed without approval (a follow-up).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = resolve(__dirname, '../../..');

const CONTAINER_PATHS = [
  'app',
  'lib',
  'server.ts',
  'worker.ts',
  'worker-healthcheck.ts',
  'proxy.ts',
  'hooks',
  'contexts',
  'types',
  'config',
  'next.config.mjs',
  'prisma.config.ts',
];
const SKIP_DIRS = new Set([
  'node_modules',
  'generated',
  '__tests__',
  '.next',
  'dist',
]);
const CLASSES = new Set([
  'tuning',
  'platform',
  'local',
  'internal',
  'test',
  'alternative',
]);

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
      /\.(ts|tsx|mjs|cjs|js)$/.test(entry.name) &&
      !/\.(test|spec)\.[a-z]+$/.test(entry.name) &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(join(abs, entry.name));
    }
  }
  return out;
}

const READ_PATTERNS = [
  /\bprocess\.env\[\s*['"`]([A-Z][A-Z0-9_]+)['"`]\s*\]/g,
  /\bprocess\.env\.([A-Z][A-Z0-9_]+)/g,
  /\benv\[\s*['"`]([A-Z][A-Z0-9_]+)['"`]\s*\]/g,
  /\benv\.([A-Z][A-Z0-9_]+)/g,
  /\bname:\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*,\s*min:/g,
  /\b(?:intEnv|readIntEnv)\(\s*\{[^}]*?\bname:\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g,
  /\b(?:readBooleanFlag|msEnv|apiTimeoutEnv|readScrapeSecret)\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g,
  /_ENV\s*=\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g,
];

/** The variables a source text reads; a line comment is not a read. */
function envReads(text: string): Set<string> {
  const names = new Set<string>();
  const code = text
    .split('\n')
    .filter(line => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join('\n');
  for (const re of READ_PATTERNS)
    for (const m of code.matchAll(re)) names.add(m[1]!);
  return names;
}

function containerReads(): Set<string> {
  const names = new Set<string>();
  for (const path of CONTAINER_PATHS)
    for (const file of sourceFiles(path))
      for (const n of envReads(readFileSync(file, 'utf8'))) names.add(n);
  return names;
}

function exampleNames(): Set<string> {
  const names = new Set<string>();
  for (const line of readFileSync(join(ROOT, '.env.example'), 'utf8').split(
    '\n'
  )) {
    const m = /^#?\s?([A-Z][A-Z0-9_]{2,})=/.exec(line);
    if (m) names.add(m[1]!);
  }
  return names;
}

const COMPOSE: Array<[string, string[]]> = [
  ['docker-compose.yml', ['app', 'worker']],
  ['docker-compose.dev.yml', ['app']],
  ['docker-compose.pilot.yml', ['app-pilot']],
];

/** The names a compose file interpolates, and the ones it puts in the environment of the app and worker services. */
function composeNames(): Set<string> {
  const names = new Set<string>();
  for (const [file, services] of COMPOSE) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (const m of text
      .split('\n')
      .filter(l => !l.trim().startsWith('#'))
      .join('\n')
      .matchAll(/\$\{([A-Z][A-Z0-9_]+)/g))
      names.add(m[1]!);
    const doc = parse(text, { merge: true }) as {
      services: Record<string, { environment?: Record<string, unknown> }>;
    };
    for (const s of services)
      for (const n of Object.keys(doc.services[s]?.environment ?? {}))
        names.add(n);
  }
  return names;
}

interface Entry {
  readonly name: string;
  readonly cls: string;
  readonly reason: string;
}

function classified(): Entry[] {
  const out: Entry[] = [];
  const text = readFileSync(join(ROOT, 'scripts/env-undocumented.txt'), 'utf8');
  for (const line of text.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [name = '', cls = '', ...reason] = line.split('\t');
    out.push({
      name: name.trim(),
      cls: cls.trim(),
      reason: reason.join('\t').trim(),
    });
  }
  return out;
}

const reads = containerReads();
const documented = new Set([...exampleNames(), ...composeNames()]);
const entries = classified();
const listed = new Set(entries.map(e => e.name));

describe('the read scan', () => {
  it('counts the forms of an environment read and ignores comments and prose', () => {
    const found = envReads(
      [
        "const a = process.env['AAA_ONE'];",
        'const b = process.env.BBB_TWO;',
        "const c = env['CCC_THREE'];",
        'const d = env.DDD_FOUR;',
        "intEnv({ name: 'EEE_FIVE', min: 1, fallback: 2 });",
        "const SWITCH_ENV = 'FFF_SIX';",
        "intEnv({ fallback: 2,\n  min: 1,\n  name: 'JJJ_TEN' });",
        "readIntEnv({ name: 'KKK_ELEVEN', fallback: 3 });",
        "readBooleanFlag('LLL_TWELVE', env);",
        "msEnv('MMM_THIRTEEN', 5000);",
        "apiTimeoutEnv('NNN_FOURTEEN', 1000);",
        "readScrapeSecret('OOO_FIFTEEN');",
        // Not reads: an intEnv call without a name, then a `name:` in another object (the spec match stops at `}`)
        "intEnv({ fallback: 1 }); other({ name: 'PPP_NEG' });",
        "// process.env['GGG_SEVEN']",
        ' * `HHH_EIGHT` in a doc comment',
        "logger.warn('III_NINE is not set');",
      ].join('\n')
    );
    expect([...found].sort()).toEqual([
      'AAA_ONE',
      'BBB_TWO',
      'CCC_THREE',
      'DDD_FOUR',
      'EEE_FIVE',
      'FFF_SIX',
      'JJJ_TEN',
      'KKK_ELEVEN',
      'LLL_TWELVE',
      'MMM_THIRTEEN',
      'NNN_FOURTEEN',
      'OOO_FIFTEEN',
    ]);
  });
});

describe('every setting the container reads is documented or classified', () => {
  it('reads a useful number of names (the scan is not empty)', () => {
    expect(reads.size).toBeGreaterThan(40);
  });

  it('has a name in .env.example, in a compose file or in scripts/env-undocumented.txt', () => {
    expect(
      [...reads].filter(n => !documented.has(n) && !listed.has(n)).sort()
    ).toEqual([]);
  });

  it('lists only names the code still reads and that nothing documents', () => {
    const stale = entries
      .filter(e => !reads.has(e.name) || documented.has(e.name))
      .map(e => e.name);
    expect(stale).toEqual([]);
  });

  it('gives every entry a known class and a reason, and lists no name twice', () => {
    expect(entries.filter(e => !CLASSES.has(e.cls)).map(e => e.name)).toEqual(
      []
    );
    expect(entries.filter(e => e.reason.length < 10).map(e => e.name)).toEqual(
      []
    );
    expect(listed.size).toBe(entries.length);
  });
});

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PENDING,
  PERMANENT,
  type IntEnvException,
} from '@/lib/config/int-env-exceptions';
import { ROOT, applicationSources } from '../_shared/source-files';

/**
 * A whole-number setting is read with `intEnv` / `readIntEnv` (lib/config/int-env.ts): trimmed, digits only, a range,
 * the fallback for anything else, and no value in a log. A second reader in application code has its own rules
 * (`10s` read as 10, `1e3` as 1000, a NaN passed on), so none may be added. Two shapes are refused:
 *
 * - direct: `parseInt(process.env[...])`, `Number(opts.env[...])`, `parseFloat(...)`, a unary `+process.env.X`,
 *   counted per file;
 * - two-step: a file that holds a digits-only pattern (`^\d+$`, `^-?\d+$`, `^[0-9]+$`) and an environment read, which
 *   is how `const raw = env['X']?.trim(); /^\d+$/.test(raw); Number(raw)` is written.
 *
 * The scan looks at these representative shapes. A read that goes through no pattern of this kind (a value moved
 * through another variable and converted somewhere else) is not seen.
 *
 * The exceptions are in lib/config/int-env-exceptions.ts (a list of what is let through and why).
 */

/** The environment as an argument: `process.env`, `process?.env`, `globalThis.process.env`, `opts.env[`, `env.X`. */
const ENV_ARG = String.raw`(?:[\w$]+\??\.)*(?:process\??\.env\b|env\s*(?:\?\.)?\[|env\??\.[A-Za-z_])`;

/** A number parsed straight from the environment: the call (or the unary plus) and its first argument. */
const DIRECT_READ = new RegExp(
  String.raw`\b(?:Number\.parseInt|Number\.parseFloat|parseInt|parseFloat|Number)\(\s*${ENV_ARG}` +
    // a unary plus: after an opening bracket, an operator, a comma, `=>` or `return`; never after an operand (a + b is a sum)
    String.raw`|(?<=[(=,:?&|!\[{>\-*/%<^~]\s*|\breturn\s+)\+\s*${ENV_ARG}`,
  'g'
);

/** A digits-only pattern in the source. */
const DIGITS_PATTERN = /\^(?:-\?)?(?:\\d|\[0-9\])[+*]\$/g;
/** Something that reads the environment. */
const ENV_READ = /\bprocess\??\.env\b|\benv\s*(?:\?\.)?\[|\benv\??\.[A-Za-z_]/;

// Written apart: the lint rule against a damaged `?.` rewrite reads string text, and this is a sample of the code
const OPTIONAL = '?' + '.';

const INT_ENV_FILE = 'lib/config/int-env.ts';

type Source = Array<[string, string]>;
interface Reads {
  direct: number;
  twoStep: number;
}

/** What each file has, for the files that have any (the common reader is not scanned for the two-step shape). */
function scan(files: Source): Map<string, Reads> {
  const found = new Map<string, Reads>();
  for (const [rel, text] of files) {
    const direct = [...text.matchAll(DIRECT_READ)].length;
    const twoStep =
      rel !== INT_ENV_FILE && ENV_READ.test(text)
        ? [...text.matchAll(DIGITS_PATTERN)].length
        : 0;
    if (direct > 0 || twoStep > 0) found.set(rel, { direct, twoStep });
  }
  return found;
}

const expected = (entries: readonly IntEnvException[]): Map<string, Reads> =>
  new Map(
    entries
      .filter(e => e.direct > 0 || e.twoStep > 0)
      .map((e): [string, Reads] => [
        e.file,
        { direct: e.direct, twoStep: e.twoStep },
      ])
  );

const sorted = (map: Map<string, Reads>) =>
  [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

const EXCEPTIONS = [...PENDING, ...PERMANENT];

/** One entry as a piece of the pin below. */
const pinOf = (e: IntEnvException) =>
  `${e.file}:direct=${e.direct},two-step=${e.twoStep}`;

/**
 * The permanent exceptions, on one line. Adding to the list in lib/config/int-env-exceptions.ts needs a change of this
 * line, which is a change of an existing line of a test.
 */
const PERMANENT_PIN =
  'app/lib/supply-chain/notify-queue.ts:direct=1,two-step=0|lib/config/redis.config.ts:direct=0,two-step=0|app/lib/audit/retention.ts:direct=0,two-step=1|app/api/_lib/auth/session-store.ts:direct=0,two-step=0';

/**
 * The readers to be moved (PR-H), on one line: the pending list may only shrink, so it is checked against this as a
 * subset. Moving a reader and taking it off the list needs no change here; adding to the list edits this line.
 */
const PENDING_CEILING =
  'app/lib/supply-chain/osv-status.ts:direct=1,two-step=0|server.ts:direct=1,two-step=0';

/** The ceiling as file -> what that file may still have. */
function ceilingOf(pin: string): Map<string, Reads> {
  return new Map(
    pin.split('|').map((piece): [string, Reads] => {
      const match = /^(.+):direct=(\d+),two-step=(\d+)$/.exec(piece);
      if (!match) throw new Error(`bad pin: ${piece}`);
      return [
        match[1] as string,
        { direct: Number(match[2]), twoStep: Number(match[3]) },
      ];
    })
  );
}

describe('whole-number environment settings have one reader', () => {
  it('finds, file by file, exactly the reads that the exceptions name (a second read in an excepted file is refused too)', () => {
    const files = applicationSources();
    expect(files.length).toBeGreaterThan(100);
    expect(sorted(scan(files))).toEqual(sorted(expected(EXCEPTIONS)));
  });

  it('every exception is still real: the file exists, and the scan still finds what the entry names', () => {
    const found = scan(applicationSources());
    for (const entry of EXCEPTIONS) {
      expect(existsSync(join(ROOT, entry.file)), entry.file).toBe(true);
      expect(entry.reason.length, entry.file).toBeGreaterThan(10);
      if (entry.direct > 0 || entry.twoStep > 0)
        expect(found.get(entry.file), entry.file).toEqual({
          direct: entry.direct,
          twoStep: entry.twoStep,
        });
    }
  });

  it('pins the permanent exceptions: adding one edits this line', () => {
    expect(PERMANENT.map(pinOf).join('|')).toBe(PERMANENT_PIN);
  });

  it('lets the pending exceptions shrink (PR-H) but never grow', () => {
    const ceiling = ceilingOf(PENDING_CEILING);
    for (const entry of PENDING) {
      const allowed = ceiling.get(entry.file);
      expect(
        allowed,
        `${entry.file} is not a reader to be moved`
      ).toBeDefined();
      expect(entry.direct, entry.file).toBeLessThanOrEqual(
        allowed?.direct ?? 0
      );
      expect(entry.twoStep, entry.file).toBeLessThanOrEqual(
        allowed?.twoStep ?? 0
      );
    }
  });

  it('does not list a file twice, in one list or both, and the common reader is not an exception', () => {
    const names = EXCEPTIONS.map(e => e.file);
    expect(new Set(names).size).toBe(names.length);
    expect(names).not.toContain(INT_ENV_FILE);
  });

  it('the direct pattern sees the forms it is meant to refuse', () => {
    for (const code of [
      "parseInt(process.env['X'] || '1', 10)",
      "Number.parseInt(process.env.X ?? '', 10)",
      "parseFloat(process.env['X'])",
      "Number.parseFloat(env['X'])",
      "Number(env['X'])",
      'Number(\n  process.env.X)',
      "parseInt( env['X'], 10)",
      'Number(env.X)',
      'const n = +process.env.X;',
      "const n = (+env['X']);",
      "f(a, +env['X'])",
      "Number(opts.env['X'])",
      `Number(process${OPTIONAL}env${OPTIONAL}X)`,
      'return +process.env.X;',
      'const f = () => +process.env.X;',
      'const list = [+process.env.X];',
      'const d = 1 - +process.env.X;',
      'const c = b < +process.env.X;',
      'const e = a * +process.env.X;',
      'Number(globalThis.process.env.X)',
    ]) {
      expect(scan([['x.ts', code]]).get('x.ts')?.direct, code).toBe(1);
    }
  });

  it('counts each direct read of a file', () => {
    const code =
      "const a = parseInt(process.env['A'], 10);\nconst b = Number(process.env.B);";
    expect(scan([['x.ts', code]]).get('x.ts')?.direct).toBe(2);
  });

  it('the direct pattern leaves alone what is not a read of the environment', () => {
    for (const code of [
      "envNumber(env['X'])",
      'Number(value)',
      'parseInt(match[1], 10)',
      "intEnv({ name: 'X', min: 1, fallback: 2 }, env)",
      "const s = 'a' + process.env.X;",
      "const t = a + env['X'];",
      "const u = a +\n  process.env['X'];",
      "const v = f(a) + process.env['X'];",
      'x += 1;',
      "x += process.env['X'];",
    ]) {
      expect(scan([['x.ts', code]]).has('x.ts'), code).toBe(false);
    }
  });

  it('the two-step pattern sees the form that went unseen before', () => {
    for (const code of [
      "const raw = env['X']?.trim();\nif (!raw || !/^\\d+$/.test(raw)) return 1;\nreturn Number(raw);",
      "const raw = process.env.X;\nconst ok = /^-?\\d+$/.test(raw ?? '');",
      'const v = env.X;\nif (/^[0-9]+$/.test(v)) return v;',
      'const v = env.X;\nif (/^\\d*$/.test(v)) return v;',
      'const v = env.X;\nif (/^[0-9]*$/.test(v)) return v;',
      'const v = env.X;\nif (/^-?\\d*$/.test(v)) return v;',
    ]) {
      expect(scan([['x.ts', code]]).get('x.ts')?.twoStep, code).toBe(1);
    }
  });

  it('the two-step pattern does not take a bounded quantifier: validating the number of digits of an identifier is not a setting', () => {
    // a digits-only identifier with a length bound (an app id), read next to the environment
    const code = "const ok = /^[0-9]{1,20}$/.test(env['ID'] ?? '');";
    expect(scan([['x.ts', code]]).has('x.ts')).toBe(false);
  });

  it('the two-step pattern leaves alone a file with only one of the two, and the common reader', () => {
    const digitsOnly = 'export const ok = (s: string) => /^\\d+$/.test(s);';
    const envOnly = "export const raw = process.env['X'];";
    expect(scan([['a.ts', digitsOnly]]).size).toBe(0);
    expect(scan([['b.ts', envOnly]]).size).toBe(0);
    expect(scan([[INT_ENV_FILE, `${digitsOnly}\n${envOnly}`]]).size).toBe(0);
  });
});

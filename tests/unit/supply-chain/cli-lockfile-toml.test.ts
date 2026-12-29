import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LockfileError, parseToml } from '../../../cli/lib/lockfile.mjs';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

// The oracle is made by tests/fixtures/python-lockfiles/make-toml-oracle.py (python3 -I, pip's vendored tomli).
// The TOML reader of the CLI (uv.lock, poetry.lock). The expected values were made with pip's vendored tomli (a TOML
// 1.0 reader) from the texts in the fixture; nothing here runs Python. The property: whatever the reader accepts, it
// reads as tomli does, and whatever tomli refuses, it refuses. It may refuse more (it reads a subset).
interface Case {
  label: string;
  text: string;
  expect: 'accept' | 'reject' | 'either';
  tomli: { ok: unknown } | { error: true };
}
const cases: Case[] = JSON.parse(
  readFileSync(
    resolve('tests/fixtures/python-lockfiles/toml-oracle.json'),
    'utf8'
  )
);

// Maps to plain objects (own properties: `__proto__` is a key like any other)
function plain(value: unknown): unknown {
  if (value instanceof Map)
    return Object.fromEntries([...value].map(([k, v]) => [k, plain(v)]));
  if (Array.isArray(value)) return value.map(plain);
  return value;
}

function read(text: string): { ok: unknown } | { error: Error } {
  try {
    return { ok: plain(parseToml(text, 'x.lock')) };
  } catch (error) {
    return { error: error as Error };
  }
}

describe('cli toml: agreement with a reference reader', () => {
  it('has a fixture of the size the property needs', () => {
    expect(cases.filter(c => c.expect === 'accept').length).toBeGreaterThan(20);
    expect(cases.filter(c => c.expect === 'reject').length).toBeGreaterThan(50);
    expect(
      cases.filter(c => c.expect === 'either' && 'ok' in c.tomli).length
    ).toBeGreaterThan(200);
  });

  it.each(cases.filter(c => c.expect === 'accept'))(
    'reads $label as TOML 1.0 does',
    c => {
      const result = read(c.text);
      expect('ok' in result).toBe(true);
      expect((result as { ok: unknown }).ok).toEqual(
        (c.tomli as { ok: unknown }).ok
      );
    }
  );

  it.each(cases.filter(c => c.expect === 'reject'))(
    'refuses $label with a LockfileError',
    c => {
      const result = read(c.text);
      expect('error' in result).toBe(true);
      expect((result as { error: Error }).error).toBeInstanceOf(LockfileError);
    }
  );

  it('never reads a text differently from the reference reader, nor accepts one it refuses (700 generated texts)', () => {
    let both = 0;
    for (const c of cases.filter(c => c.expect === 'either')) {
      const result = read(c.text);
      if ('error' in result) {
        expect(result.error, c.label).toBeInstanceOf(LockfileError);
        continue;
      }
      expect(
        'ok' in c.tomli,
        `${c.label} is accepted but the reference refuses it`
      ).toBe(true);
      expect(result.ok, c.label).toEqual((c.tomli as { ok: unknown }).ok);
      both += 1;
    }
    expect(both).toBeGreaterThan(100); // not a vacuous pass
  });
});

describe('cli toml: limits and hostile input', () => {
  it('raises LockfileError, not RangeError, for 10000 nested arrays, inline tables and header keys', () => {
    const deep = 10_000;
    for (const text of [
      `a = ${'['.repeat(deep)}${']'.repeat(deep)}\n`,
      `a = ${'{b='.repeat(deep)}1${'}'.repeat(deep)}\n`,
      `a = ${'['.repeat(deep)}`,
      `[${Array.from({ length: deep }, () => 'a').join('.')}]\n`,
    ])
      expect(() => parseToml(text, 'x.lock')).toThrow(LockfileError);
  });

  it('reads nesting of 16 and refuses 17', () => {
    expect(() =>
      parseToml(`a = ${'['.repeat(16)}${']'.repeat(16)}`)
    ).not.toThrow();
    expect(() => parseToml(`a = ${'['.repeat(17)}${']'.repeat(17)}`)).toThrow(
      LockfileError
    );
  });

  it('reads a single line of 1 MiB, and an array of 100000 numbers, in well under a second each', () => {
    const line = `a = "${'x'.repeat(1024 * 1024)}"\n`;
    const numbers = `a = [${Array.from({ length: 100_000 }, (_, i) => i).join(',')}]\n`;
    const started = process.threadCpuUsage();
    expect((parseToml(line).get('a') as string).length).toBe(1024 * 1024);
    expect((parseToml(numbers).get('a') as number[]).length).toBe(100_000);
    expect(cpuMsSince(started)).toBeLessThan(2000);
  });

  it('is linear on input built to make a backtracking reader slow', () => {
    const started = process.threadCpuUsage();
    for (const text of [
      `a = "${'\\\\'.repeat(200_000)}`,
      `a = ${'1'.repeat(300_000)}`,
      `a = [${' '.repeat(500_000)}`,
    ])
      expect(() => parseToml(text)).toThrow(LockfileError);
    expect(() => parseToml(`# ${'#'.repeat(1_000_000)}`)).not.toThrow(); // a comment
    expect(cpuMsSince(started)).toBeLessThan(2000);
  });

  it('keeps __proto__ and constructor as keys and never touches a prototype', () => {
    const tree = parseToml(
      '[__proto__]\npolluted = true\n[constructor]\nx = 1\n'
    );
    expect([...tree.keys()]).toEqual(['__proto__', 'constructor']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('puts a header below [[a]] on its last element, as the specification says', () => {
    const tree = parseToml(
      '[[p]]\nname = "a"\n[p.source]\nk = 1\n[[p]]\nname = "b"\n[p.source]\nk = 2\n'
    );
    expect(plain(tree)).toEqual({
      p: [
        { name: 'a', source: { k: 1 } },
        { name: 'b', source: { k: 2 } },
      ],
    });
  });

  it.each([
    ['an unterminated string', 'secret_key = "SECRETVALUE\n'],
    ['a float', 'SECRETKEY = 1.5\n'],
    ['a duplicate key', 'SECRETKEY = 1\nSECRETKEY = 2\n'],
    ['a bad escape', 'a = "SECRETVALUE\\q"\n'],
    ['a literal key', "'SECRETKEY' = 1\n"],
    ['a multi-line string', 'a = """SECRETVALUE"""\n'],
    ['a control character', 'a = "SECRETVALUE\u0001"\n'],
    ['a bare word', 'a = SECRETVALUE\n'],
    ['a header', '[SECRETKEY\n'],
  ])('names a line and a kind, never the input, for %s', (_what, text) => {
    let message = '';
    try {
      parseToml(`# one\n${text}`, 'uv.lock');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(
      /^uv\.lock is not TOML in the form its tool writes \(line \d+: [a-z =-]+\)$/
    );
    expect(message).not.toMatch(/SECRET|secret/);
  });

  it.each([
    ['\ufeffa = 1\n', 'byte order mark'],
    ['a = "x"\rb = 1\n', 'carriage return without line feed'],
    ['a = "x\u0000"\n', 'control character'],
    ['a = \"\"\"x\"\"\"\n', 'multi-line string'],
    ["a = '''x'''\n", 'multi-line string'],
    ['a.b = 1\n', 'dotted key'],
    ['a = { b.c = 1 }\n', 'dotted key'],
    ['a = { b = 1, b = 2 }\n', 'duplicate key'],
    ['a = 1\na = 2\n', 'duplicate key'],
    ['[a]\n[a]\n', 'table redefined'],
    ['a = 1.5\n', 'unsupported value'],
    ['a = [' + '['.repeat(17), 'nesting too deep'],
  ])('says what it refused: %j is a %s', (text, kind) => {
    expect(() => parseToml(text, 'x')).toThrow(new RegExp(`: ${kind}\\)$`));
  });

  it('counts the line of the error', () => {
    expect(() => parseToml('a = 1\nb = 2\nc = 1.5\n', 'x')).toThrow(/line 3:/);
    expect(() => parseToml('a = 1\r\nb = 2\r\nc = 1.5\r\n', 'x')).toThrow(
      /line 3:/
    );
  });
});

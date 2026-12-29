import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MAX_VERSION_LENGTH,
  comparePep440,
  normalizePep440,
  parsePep440,
} from '@/app/lib/supply-chain/ecosystems/pep440';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

interface Oracle {
  valid: Record<string, string>;
  order: string[][];
  orderFull: string[][];
  invalid: string[];
}
const oracle = JSON.parse(
  readFileSync(
    join(process.cwd(), 'tests/fixtures/supply-chain/pep440-oracle.json'),
    'utf8'
  )
) as Oracle;

describe('PEP 440 against the packaging oracle', () => {
  it('normalizes every valid string to the same canonical form', () => {
    for (const [input, canonical] of Object.entries(oracle.valid)) {
      expect(normalizePep440(input), input).toBe(canonical);
    }
  });

  it('rejects what packaging rejects', () => {
    for (const input of oracle.invalid)
      expect(normalizePep440(input), input).toBeNull();
  });

  it('orders every pair like packaging (local ignored; equal public versions tie)', () => {
    const flat = oracle.order.flatMap((group, rank) =>
      group.map(v => ({ v, rank }))
    );
    for (const a of flat) {
      for (const b of flat) {
        expect(comparePep440(a.v, b.v), `${a.v} vs ${b.v}`).toBe(
          Math.sign(a.rank - b.rank)
        );
      }
    }
  });
});

describe('PEP 440 specification examples', () => {
  it('sorts the specification ordering list', () => {
    const list = [
      '1.0.dev456',
      '1.0a1',
      '1.0a2.dev456',
      '1.0a12.dev456',
      '1.0a12',
      '1.0b1.dev456',
      '1.0b2',
      '1.0b2.post345.dev456',
      '1.0b2.post345',
      '1.0rc1.dev456',
      '1.0rc1',
      '1.0',
      '1.0.post456.dev34',
      '1.0.post456',
    ];
    for (let i = 0; i + 1 < list.length; i += 1) {
      expect(
        comparePep440(list[i]!, list[i + 1]!),
        `${list[i]} < ${list[i + 1]}`
      ).toBe(-1);
    }
  });

  it('orders the phases and epochs', () => {
    expect(comparePep440('1.0.dev0', '1.0a1')).toBe(-1);
    expect(comparePep440('1.0a1', '1.0b1')).toBe(-1);
    expect(comparePep440('1.0b1', '1.0rc1')).toBe(-1);
    expect(comparePep440('1.0rc1', '1.0')).toBe(-1);
    expect(comparePep440('1.0', '1.0.post1')).toBe(-1);
    expect(comparePep440('1.0.post1', '1.1.dev1')).toBe(-1);
    expect(comparePep440('1!0.1', '2.0')).toBe(1);
    expect(comparePep440('0.9.9', '1.0.dev0')).toBe(-1);
    expect(comparePep440('1.9', '1.10')).toBe(-1);
  });

  it('treats 1.0 and 1.0.0 as equal but keeps the spelling', () => {
    expect(comparePep440('1.0', '1.0.0')).toBe(0);
    expect(comparePep440('1.0', '1.0.0.0.1')).toBe(-1);
    expect(normalizePep440('1.0.0')).toBe('1.0.0');
  });

  it('compares a local version as its public version but prints it', () => {
    expect(comparePep440('1.0+abc.5', '1.0')).toBe(0);
    expect(comparePep440('1.0+abc.5', '1.0+zzz')).toBe(0);
    expect(comparePep440('1.0+abc', '1.0.post1')).toBe(-1);
    expect(normalizePep440('1.0+Ubuntu_1-2')).toBe('1.0+ubuntu.1.2');
    expect(normalizePep440('1.0+007')).toBe('1.0+7');
  });
});

describe('PEP 440 normalization', () => {
  it.each([
    ['0.2.0-beta1', '0.2.0b1'],
    ['1.8c1', '1.8rc1'],
    ['1.0-1', '1.0.post1'],
    ['v1.0', '1.0'],
    ['V1.0', '1.0'],
    ['1.0RC1', '1.0rc1'],
    ['  1.0  ', '1.0'],
    ['1.0-ALPHA-2', '1.0a2'],
    ['1.0preview', '1.0rc0'],
    ['1.0.rev2', '1.0.post2'],
    ['1.0post', '1.0.post0'],
    ['1.0dev', '1.0.dev0'],
    ['001.0002', '1.2'],
    ['00!1.0', '1.0'],
    ['2!1.0', '2!1.0'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizePep440(input)).toBe(expected);
  });

  it('keeps a number larger than 2^53 exact', () => {
    const big = '12345678901234567890123456789';
    expect(normalizePep440(`${big}.1`)).toBe(`${big}.1`);
    expect(comparePep440(`${big}1`, big)).toBe(1);
  });

  it('exposes the parts', () => {
    expect(parsePep440('1!2.0.3a4.post5.dev6+x.7')).toEqual({
      epoch: '1',
      release: ['2', '0', '3'],
      pre: { letter: 'a', n: '4' },
      post: '5',
      dev: '6',
      local: ['x', '7'],
    });
  });
});

describe('PEP 440 refusals', () => {
  it.each([
    'diablo-1',
    '',
    '   ',
    '1.0.',
    '1..0',
    '1.0+',
    'abc',
    'a1.0',
    '1_0',
  ])('%j is null', input => {
    expect(parsePep440(input)).toBeNull();
    expect(normalizePep440(input)).toBeNull();
    expect(comparePep440(input, '1.0')).toBeNull();
    expect(comparePep440('1.0', input)).toBeNull();
  });

  it('refuses an over-long input and a non-string', () => {
    expect(
      normalizePep440('1.' + '1.'.repeat(MAX_VERSION_LENGTH) + '1')
    ).toBeNull();
    expect(normalizePep440('1'.repeat(MAX_VERSION_LENGTH + 1))).toBeNull();
    expect(normalizePep440('1'.repeat(MAX_VERSION_LENGTH))).not.toBeNull();
    expect(parsePep440(undefined as unknown as string)).toBeNull();
  });

  it('finishes quickly on 10 000-character hostile input', () => {
    const inputs = [
      '1'.repeat(10_000) + 'x',
      '1.'.repeat(5_000) + '!',
      'a'.repeat(10_000),
      '1+' + 'a.'.repeat(5_000),
      '0'.repeat(10_000),
    ];
    const start = process.threadCpuUsage();
    for (const input of inputs) expect(normalizePep440(input)).toBeNull();
    expect(cpuMsSince(start)).toBeLessThan(50);
  });

  it('stays fast for the longest accepted input', () => {
    const near = '1.' + '1'.repeat(MAX_VERSION_LENGTH - 4) + 'x';
    const start = process.threadCpuUsage();
    expect(normalizePep440(near)).toBeNull();
    expect(cpuMsSince(start)).toBeLessThan(50);
  });
});

describe('PEP 440 properties', () => {
  const sample = [
    ...Object.keys(oracle.valid),
    '1.0.0.post1.dev2',
    '1.0a1.dev1',
    '3!0',
    '1.0.post1+local',
    '0',
    '0.0',
    '0.0.0.dev1',
  ];
  const cmp = (a: string, b: string): number => comparePep440(a, b) as number;

  it('is idempotent', () => {
    for (const v of sample) {
      const once = normalizePep440(v)!;
      expect(normalizePep440(once), v).toBe(once);
    }
  });

  it('is reflexive and antisymmetric', () => {
    for (const a of sample) {
      expect(cmp(a, a)).toBe(0);
      for (const b of sample) expect(cmp(a, b)).toBe(-cmp(b, a) || 0);
    }
  });

  it('is transitive and agrees with the normalized form', () => {
    for (const a of sample) {
      expect(cmp(a, normalizePep440(a)!)).toBe(0);
      for (const b of sample) {
        for (const c of sample) {
          if (cmp(a, b) <= 0 && cmp(b, c) <= 0)
            expect(cmp(a, c), `${a} ${b} ${c}`).toBeLessThanOrEqual(0);
        }
      }
    }
  });

  it('is total: every pair compares', () => {
    for (const a of sample)
      for (const b of sample) expect([-1, 0, 1]).toContain(comparePep440(a, b));
  });
});

describe('PEP 440 public order against packaging full order', () => {
  const rankOf = (groups: string[][]): Map<string, number> =>
    new Map(
      groups.flatMap((group, rank) => group.map(v => [v, rank] as const))
    );
  const pub = rankOf(oracle.order);
  const full = rankOf(oracle.orderFull);

  it('differs from the full order only for a pair with a local segment', () => {
    const versions = [...pub.keys()];
    let differing = 0;
    for (const a of versions) {
      for (const b of versions) {
        const publicSign = Math.sign(pub.get(a)! - pub.get(b)!);
        const fullSign = Math.sign(full.get(a)! - full.get(b)!);
        if (publicSign === fullSign) continue;
        differing += 1;
        expect(a.includes('+') || b.includes('+'), `${a} vs ${b}`).toBe(true);
      }
    }
    expect(differing).toBeGreaterThan(0);
  });

  it('holds both orders over the same strings', () => {
    expect([...full.keys()].sort()).toEqual([...pub.keys()].sort());
  });
});

describe('PEP 440 non-ASCII and control characters', () => {
  it.each([
    ['a byte order mark', '\uFEFF1.0'],
    ['a no-break space', '\u00A01.0'],
    ['a Kelvin sign in a local part', '1.0+\u212A'],
    ['a Kelvin sign as a letter', '1.0\u212Aev1'],
    ['a full-width digit', '1.\uFF10'],
    ['a trailing ideographic space', '1.0\u3000'],
    ['a file separator (valid in packaging, refused here)', '1.0\x1c'],
    ['a leading NUL', '\x001.0'],
  ])('refuses %s', (_name, input) => {
    expect(parsePep440(input)).toBeNull();
    expect(normalizePep440(input)).toBeNull();
    expect(comparePep440(input, '1.0')).toBeNull();
  });

  it('still trims the six ASCII whitespace characters', () => {
    expect(normalizePep440(' \t\n\r\f\v1.0\v\f\r\n\t ')).toBe('1.0');
  });
});

describe('trimming a long run of whitespace (#372 CRO-5)', () => {
  it('rejects a version with a long inner run of spaces in linear time', () => {
    const inner = '1' + ' '.repeat(80_000) + '1';
    const outer = ' '.repeat(80_000) + '1.0' + '\t'.repeat(80_000);
    const started = process.threadCpuUsage();
    expect(normalizePep440(inner)).toBeNull();
    expect(normalizePep440(outer)).toBe('1.0');
    expect(cpuMsSince(started)).toBeLessThan(200);
  });
});

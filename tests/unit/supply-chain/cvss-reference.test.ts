// Every base vector of CVSS 2.0, 3.0, 3.1 and 4.0 is scored by Ceviora's functions and by an independent implementation
// (ae-cvss-calculator, devDependency only), and the two must agree. A mistake in copying the v4.0 tables or in a formula
// shows up here.
import * as calculator from 'ae-cvss-calculator';
import { describe, expect, it } from 'vitest';
import { rankOfScore, scoreOf } from '@/app/lib/supply-chain/cvss';
import { unroundedScoreV4 } from '@/app/lib/supply-chain/cvss/v4';

function product(
  metrics: ReadonlyArray<readonly [string, readonly string[]]>
): string[] {
  let out = [''];
  for (const [name, values] of metrics) {
    out = out.flatMap(prefix =>
      values.map(v => `${prefix}${prefix ? '/' : ''}${name}:${v}`)
    );
  }
  return out;
}

function mismatches(
  vectors: string[],
  ours: (v: string) => number | null,
  theirs: (v: string) => number
): string[] {
  const bad: string[] = [];
  for (const v of vectors) {
    const a = ours(v);
    const b = theirs(v);
    if (a !== b) bad.push(`${v}: ours ${a}, reference ${b}`);
  }
  return bad;
}

// The package's bundle exposes its classes under `CvssCalculator` (ESM) or directly (CJS), depending on the resolver
const lib = ((calculator as unknown as { CvssCalculator?: typeof calculator })
  .CvssCalculator ??
  (calculator as unknown as { default?: typeof calculator }).default
    ?.CvssCalculator ??
  calculator) as typeof calculator;
const CvssCalculator = lib;

const V4_BASE: Array<[string, string[]]> = [
  ['AV', ['N', 'A', 'L', 'P']],
  ['AC', ['L', 'H']],
  ['AT', ['N', 'P']],
  ['PR', ['N', 'L', 'H']],
  ['UI', ['N', 'P', 'A']],
  ['VC', ['H', 'L', 'N']],
  ['VI', ['H', 'L', 'N']],
  ['VA', ['H', 'L', 'N']],
  ['SC', ['H', 'L', 'N']],
  ['SI', ['H', 'L', 'N']],
  ['SA', ['H', 'L', 'N']],
];

const V3_BASE = [
  ['AV', ['N', 'A', 'L', 'P']],
  ['AC', ['L', 'H']],
  ['PR', ['N', 'L', 'H']],
  ['UI', ['N', 'R']],
  ['S', ['U', 'C']],
  ['C', ['H', 'L', 'N']],
  ['I', ['H', 'L', 'N']],
  ['A', ['H', 'L', 'N']],
] as const;

describe('CVSS base scores agree with an independent implementation for every base vector', () => {
  it('3.1 (2,592 vectors)', () => {
    const vectors = product(V3_BASE).map(v => `CVSS:3.1/${v}`);
    expect(vectors).toHaveLength(2592);
    expect(
      mismatches(
        vectors,
        v => scoreOf('3.1', v),
        v => new CvssCalculator.Cvss3P1(v).calculateScores().base
      )
    ).toEqual([]);
  });

  it('3.0 (2,592 vectors)', () => {
    const vectors = product(V3_BASE).map(v => `CVSS:3.0/${v}`);
    expect(
      mismatches(
        vectors,
        v => scoreOf('3.0', v),
        v => new CvssCalculator.Cvss3P0(v).calculateScores().base
      )
    ).toEqual([]);
  });

  it('2.0 (729 vectors)', () => {
    const vectors = product([
      ['AV', ['L', 'A', 'N']],
      ['AC', ['H', 'M', 'L']],
      ['Au', ['M', 'S', 'N']],
      ['C', ['N', 'P', 'C']],
      ['I', ['N', 'P', 'C']],
      ['A', ['N', 'P', 'C']],
    ]);
    expect(vectors).toHaveLength(729);
    expect(
      mismatches(
        vectors,
        v => scoreOf('2.0', v),
        v => new CvssCalculator.Cvss2(v).calculateScores().base
      )
    ).toEqual([]);
  });

  it('4.0 (104,976 vectors)', () => {
    const vectors = product(V4_BASE).map(v => `CVSS:4.0/${v}`);
    expect(vectors).toHaveLength(104976);
    expect(
      mismatches(
        vectors,
        v => scoreOf('4.0', v),
        v => new CvssCalculator.Cvss4P0(v).calculateScores().base
      )
    ).toEqual([]);
  }, 120_000);

  it('4.0: the epsilon of the rounding never changes a rank (TPA, 2026-12-12)', () => {
    const vectors = product(V4_BASE).map(v => `CVSS:4.0/${v}`);
    const changed = new Map<string, number>();
    for (const v of vectors) {
      const value = unroundedScoreV4(v);
      expect(value).not.toBeNull();
      const plain = Math.round((value as number) * 10) / 10;
      const ours = scoreOf('4.0', v) as number;
      expect(rankOfScore('4.0', ours)).toBe(rankOfScore('4.0', plain));
      if (ours !== plain) {
        const key = `${plain.toFixed(1)}->${ours.toFixed(1)}`;
        changed.set(key, (changed.get(key) ?? 0) + 1);
      }
    }
    // Updating the tables of v4-tables.ts may move these; a new pair across 4.0, 7.0 or 9.0 fails the rank check above
    expect(Object.fromEntries(changed)).toEqual({
      '4.9->5.0': 72,
      '5.6->5.7': 432,
      '8.5->8.6': 18,
    });
  }, 120_000);
});

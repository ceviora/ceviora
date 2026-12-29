// @vitest-environment node
/**
 * A PyPI package name whose stored (PEP 503) form is outside PEP 508, such as a non-ASCII one, is left out of an OSV
 * record and counted, so no row is stored that could never be matched (SEC, carried over from ADR-0032 PR-2). The name
 * is judged on its stored form (SEC-1): an OSV spelling that becomes a valid name when stored (U+212A) is kept.
 */
import { describe, expect, it } from 'vitest';
import { CheckRequestSchema } from '@/app/lib/supply-chain/contract';
import { ECOSYSTEMS } from '@/app/lib/supply-chain/ecosystems';
import { normalizeOsvRecord } from '@/app/lib/supply-chain/osv-record';

const record = (ecosystem: string, names: string[]) => ({
  id: 'PYSEC-2026-90',
  modified: '2026-12-01T00:00:00Z',
  affected: names.map(name => ({
    package: { ecosystem, name },
    versions: ['1.0'],
  })),
});

const normalize = (ecosystem: string, names: string[]) => {
  const result = normalizeOsvRecord(
    record(ecosystem, names),
    ecosystem === 'PyPI' ? ECOSYSTEMS.pypi : ECOSYSTEMS.npm
  );
  if (result.ok === false) throw new Error(result.reason);
  return result.value;
};

describe('the PyPI names of an OSV record', () => {
  it('keeps a PEP 508 name in its PEP 503 form', () => {
    const value = normalize('PyPI', ['Django_Rest.Framework']);
    expect(value.versions.map(v => v.name)).toEqual(['django-rest-framework']);
    expect(value.unmatchableNames).toBe(0);
  });

  it.each([
    ['a non-ASCII letter', 'naïve'],
    ['a full-width letter', 'ｒequests'],
    ['a leading separator', '-requests'],
    ['a trailing separator', 'requests.'],
    ['a space', 'requests 2'],
    ['a slash', 'a/b'],
  ])('leaves out and counts a name with %s', (_, name) => {
    const value = normalize('PyPI', ['requests', name]);
    expect(value.versions.map(v => v.name)).toEqual(['requests']);
    expect(value.unmatchableNames).toBe(1);
    expect(value.oversizedNames).toBe(0);
  });

  it('keeps a name whose stored (PEP 503) form is a PEP 508 name, though the OSV spelling is not ASCII (SEC-1)', () => {
    // U+212A KELVIN SIGN lower-cases to an ASCII k
    const value = normalize('PyPI', ['\u212Aeras']);
    expect(value.versions.map(v => v.name)).toEqual(['keras']);
    expect(value.unmatchableNames).toBe(0);
  });

  it('counts a name longer than the column as oversized, not as unmatchable', () => {
    const value = normalize('PyPI', ['İ'.repeat(300)]);
    expect(value.oversizedNames).toBe(1);
    expect(value.unmatchableNames).toBe(0);
    expect(value.versions).toEqual([]);
  });

  it('leaves out exactly the names the CI input refuses, among names whose stored form keeps their letters', () => {
    for (const name of ['requests', 'naïve', '-x', 'a.b_c-d', 'x y']) {
      const accepted = CheckRequestSchema.safeParse({
        ref: 'main',
        lockfileKind: 'uv-lock',
        failOnVulnerable: false,
        components: [
          { ecosystem: 'pypi', name, version: '1.0', direct: true, dev: false },
        ],
      }).success;
      expect(normalize('PyPI', [name]).unmatchableNames, name).toBe(
        accepted ? 0 : 1
      );
    }
  });
});

describe('the npm names of an OSV record', () => {
  it('are stored as they are, whatever their characters (npm has no such check)', () => {
    const value = normalize('npm', ['naïve']);
    expect(value.versions.map(v => v.name)).toEqual(['naïve']);
    expect(value.unmatchableNames).toBe(0);
  });
});

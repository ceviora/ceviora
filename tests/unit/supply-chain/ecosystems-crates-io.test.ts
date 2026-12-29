// @vitest-environment node
/**
 * The crates.io entry of the ecosystem registry (ADR-0032 section 7): the key is the lower-cased OSV name, names are
 * stored lower case with `_` as `-`, versions are semver, a name that is not a crate is left out, and a listed version
 * with build metadata is also named by its bare version.
 */
import { describe, expect, it } from 'vitest';
import {
  ECOSYSTEMS,
  LOCKFILE_ECOSYSTEM,
  ecosystemByKey,
  ecosystemByOsvName,
  lockfileEcosystem,
  osvSyncEcosystems,
  readsRangeType,
} from '@/app/lib/supply-chain/ecosystems';

const crates = ECOSYSTEMS['crates.io'];

describe('the registry keys', () => {
  it('every key is the lower-cased OSV name of its entry', () => {
    for (const [key, d] of Object.entries(ECOSYSTEMS)) {
      expect(d.key).toBe(key);
      expect(d.osvName.toLowerCase()).toBe(key);
    }
  });

  it('looks crates.io up by the key and the exact OSV spelling, and nothing else', () => {
    expect(ecosystemByKey('crates.io')).toBe(crates);
    expect(ecosystemByOsvName('crates.io')).toBe(crates);
    for (const other of ['Crates.io', 'cargo', 'crates', 'crates.io '])
      expect(ecosystemByKey(other), other).toBeUndefined();
    for (const other of ['Crates.io', 'cargo', 'crates'])
      expect(ecosystemByOsvName(other), other).toBeUndefined();
  });

  it('reads SEMVER ranges only', () => {
    expect(crates.rangeType).toBe('SEMVER');
    expect(readsRangeType('crates.io', 'SEMVER')).toBe(true);
    expect(readsRangeType('crates.io', 'ECOSYSTEM')).toBe(false);
  });
});

describe('the registry lookups', () => {
  it('every key and every OSV name finds its own descriptor', () => {
    for (const [key, d] of Object.entries(ECOSYSTEMS)) {
      expect(ecosystemByKey(key)).toBe(d);
      expect(ecosystemByOsvName(d.osvName)).toBe(d);
    }
  });

  it('finds nothing on the prototype chain', () => {
    for (const name of [
      '__proto__',
      'constructor',
      'toString',
      'hasOwnProperty',
    ]) {
      expect(ecosystemByKey(name), name).toBeUndefined();
      expect(ecosystemByOsvName(name), name).toBeUndefined();
    }
  });
});

describe('the OSV_SYNC_ECOSYSTEMS setting', () => {
  it('keeps npm by default and takes crates.io only when it is named', () => {
    expect(osvSyncEcosystems({})).toEqual(['npm']);
    expect(osvSyncEcosystems({ OSV_SYNC_ECOSYSTEMS: 'npm,crates.io' })).toEqual(
      ['npm', 'crates.io']
    );
    expect(osvSyncEcosystems({ OSV_SYNC_ECOSYSTEMS: 'cargo,crates' })).toEqual([
      'npm',
    ]);
  });
});

describe('crate names', () => {
  it.each([
    ['serde_json', 'serde-json'],
    ['Serde-JSON', 'serde-json'],
    ['serde-json', 'serde-json'],
    ['a_b-c_d', 'a-b-c-d'],
  ])('%s is stored as %s', (name, stored) => {
    expect(crates.storedName(name)).toBe(stored);
    expect(crates.normalizeName(name)).toBe(stored);
    expect(crates.storedName(stored)).toBe(stored);
  });

  it('serde_json and serde-json are one name', () => {
    expect(crates.storedName('serde_json')).toBe(
      crates.storedName('serde-json')
    );
  });

  it('lower-cases ASCII only: a Kelvin sign (U+212A) is not folded into k, so the name is left out', () => {
    expect(crates.storedName('\u212Aey')).toBe('\u212Aey');
    expect(crates.isName(crates.storedName('\u212Aey'))).toBe(false);
    expect(crates.isName(crates.storedName('serde\u212A'))).toBe(false);
    expect(crates.storedName('Serde_JSON')).toBe('serde-json');
  });

  it('leaves out what no crate is called', () => {
    for (const name of [
      'bottlerocket/update-operator',
      '..',
      'a/b',
      'a b',
      'a\nb',
      '',
      '-x',
      '1abc',
      'naïve',
      'x'.repeat(65),
    ])
      expect(crates.isName(crates.storedName(name)), name).toBe(false);
    expect(crates.isName('x'.repeat(64))).toBe(true);
  });
});

describe('crate versions', () => {
  it('are semver: prerelease order, build metadata ignored when comparing, an unparsable one is null', () => {
    expect(crates.compareVersions('1.0.0-alpha.1', '1.0.0')).toBe(-1);
    expect(crates.compareVersions('1.0.0-alpha.2', '1.0.0-alpha.10')).toBe(-1);
    expect(crates.compareVersions('1.0.0+a', '1.0.0+b')).toBe(0);
    expect(crates.compareVersions('0.0.0-0', '0.0.0')).toBe(-1);
    expect(crates.normalizeVersion('1.2')).toBeNull();
    expect(crates.normalizeVersion('x')).toBeNull();
    expect(crates.compareVersions('1.0.0', 'x')).toBeNull();
  });

  it('are stored as written', () => {
    expect(crates.storedVersion('1.0.0+meta')).toBe('1.0.0+meta');
    expect(crates.storedVersion('not a version')).toBe('not a version');
  });

  it('a listed version with build metadata is also named by its bare version', () => {
    expect(crates.listedNames('1.0.0')).toEqual(['1.0.0']);
    expect(crates.listedNames('1.0.0+meta')).toEqual(['1.0.0+meta', '1.0.0']);
    expect(crates.listedNames('+meta')).toEqual(['+meta']);
  });
});

describe('crates.io events of an ECOSYSTEM range', () => {
  const event = (
    kind: 'introduced' | 'fixed' | 'last_affected',
    bound: string
  ) => crates.semverEvent?.(kind, bound);

  it.each([
    ['introduced', '0', 'introduced', '0'],
    ['fixed', '0', 'fixed', '0.0.0'],
    ['introduced', '7', 'introduced', '7.0.0'],
    ['fixed', '0.65', 'fixed', '0.65.0'],
    ['introduced', '1.2.3', 'introduced', '1.2.3'],
    ['fixed', '1.2.3-rc.1+b', 'fixed', '1.2.3-rc.1+b'],
    // Cargo's <=X.Y covers all of X.Y.*: the fixed is the first version past it
    ['last_affected', '1.2', 'fixed', '1.3.0-0'],
    ['last_affected', '1', 'fixed', '2.0.0-0'],
    ['last_affected', '1.2.5', 'last_affected', '1.2.5'],
  ] as const)('%s %s -> %s %s', (key, bound, outKey, outBound) => {
    expect(event(key, bound)).toEqual({ kind: outKey, bound: outBound });
  });

  it.each([
    '',
    'x',
    '1.x',
    '01.2',
    '1.2.3.4',
    'v1.0',
    '1.0 ',
    ' 1.0',
    'v1.0.0',
    ' 1.0.0',
    '1.0.0 ',
    '>=1',
    '99999999999999999999',
    '99999999999999999999.1.0',
    '9'.repeat(253),
  ])('%j cannot be read as semver', bound => {
    for (const key of ['introduced', 'fixed', 'last_affected'] as const)
      expect(event(key, bound), key).toBeNull();
  });

  it('only crates.io converts, and only it leaves out unmaintained entries and open notice entries', () => {
    expect(ECOSYSTEMS.npm.semverEvent).toBeUndefined();
    expect(ECOSYSTEMS.pypi.semverEvent).toBeUndefined();
    expect(crates.ignoredInformational).toEqual(['unmaintained']);
    expect(crates.ignoredOpenInformational).toEqual(['notice']);
    expect(ECOSYSTEMS.npm.ignoredInformational).toBeUndefined();
    expect(ECOSYSTEMS.npm.ignoredOpenInformational).toBeUndefined();
  });
});

describe('the lockfile kind', () => {
  it('cargo-lock is a crates.io lockfile; the other kinds keep their ecosystem', () => {
    expect(LOCKFILE_ECOSYSTEM['cargo-lock']).toBe('crates.io');
    expect(lockfileEcosystem('cargo-lock')).toBe('crates.io');
    expect(lockfileEcosystem('uv-lock')).toBe('pypi');
    expect(lockfileEcosystem('pnpm-lock')).toBe('npm');
    expect(lockfileEcosystem('Cargo.lock')).toBeUndefined();
  });
});

import { describe, expect, it } from 'vitest';
import {
  ECOSYSTEMS,
  ecosystemByKey,
  ecosystemByOsvName,
} from '@/app/lib/supply-chain/ecosystems';
import { normalizePypiName } from '@/app/lib/supply-chain/ecosystems/pep503';

describe('PEP 503 names', () => {
  it.each([
    ['Django', 'django'],
    ['zope.interface', 'zope-interface'],
    ['Foo_Bar', 'foo-bar'],
    ['a--b__c..d-_.e', 'a-b-c-d-e'],
    ['friendly-bard', 'friendly-bard'],
    ['', ''],
  ])('%s -> %s', (input, expected) => {
    expect(normalizePypiName(input)).toBe(expected);
    expect(normalizePypiName(expected)).toBe(expected);
  });
});

describe('ecosystem registry', () => {
  it('describes npm and PyPI', () => {
    expect(ECOSYSTEMS.npm).toMatchObject({
      key: 'npm',
      osvName: 'npm',
      rangeType: 'SEMVER',
    });
    expect(ECOSYSTEMS.pypi).toMatchObject({
      key: 'pypi',
      osvName: 'PyPI',
      rangeType: 'ECOSYSTEM',
    });
  });

  it('looks up by key and by the exact OSV spelling', () => {
    expect(ecosystemByKey('pypi')).toBe(ECOSYSTEMS.pypi);
    expect(ecosystemByKey('PyPI')).toBeUndefined();
    expect(ecosystemByKey('__proto__')).toBeUndefined();
    expect(ecosystemByOsvName('PyPI')).toBe(ECOSYSTEMS.pypi);
    expect(ecosystemByOsvName('npm')).toBe(ECOSYSTEMS.npm);
    expect(ecosystemByOsvName('pypi')).toBeUndefined();
    expect(ecosystemByOsvName('Go')).toBeUndefined();
  });

  it('npm: names stay as they are; versions go through semver', () => {
    const npm = ECOSYSTEMS.npm;
    expect(npm.normalizeName('@Scope/Pkg')).toBe('@Scope/Pkg');
    expect(npm.normalizeVersion('v1.2.3')).toBe('1.2.3');
    expect(npm.normalizeVersion('1.2.3-beta.1')).toBe('1.2.3-beta.1');
    expect(npm.normalizeVersion('1.2')).toBeNull();
    expect(npm.normalizeVersion('')).toBeNull();
    expect(npm.compareVersions('1.2.3-beta.1', '1.2.3')).toBe(-1);
    expect(npm.compareVersions('1.10.0', '1.9.0')).toBe(1);
    expect(npm.compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(npm.compareVersions('1.0.0', 'x')).toBeNull();
  });

  it('pypi: PEP 503 names and PEP 440 versions', () => {
    const pypi = ECOSYSTEMS.pypi;
    expect(pypi.normalizeName('Zope.Interface')).toBe('zope-interface');
    expect(pypi.normalizeVersion('1.0-1')).toBe('1.0.post1');
    expect(pypi.normalizeVersion('diablo-1')).toBeNull();
    expect(pypi.compareVersions('1.0rc1', '1.0')).toBe(-1);
    expect(pypi.compareVersions('1.0', 'diablo-1')).toBeNull();
  });
});

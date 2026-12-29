// @vitest-environment node
/**
 * The key of a ref's head lock (SEC-12 of ADR-0032 PR-3): the first 64 bits of SHA-256('scrf:<project>:<ref>'), in the
 * one-key (bigint) space of advisory locks. That space is shared with a fixed key (the vendor-incident run) and with
 * other hashed keys, so a submitter must not be able to steer a ref onto one of them with a non-cryptographic hash.
 * This also corrects the header of advisory-lock-namespaces.test.ts: the ref lock does not have a key space of its own.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { refLockKey } from '@/app/lib/supply-chain/check-service';

describe('the key of a ref lock', () => {
  it('is the first 64 bits of SHA-256 of the project and the ref, as a signed bigint', () => {
    const digest = createHash('sha256').update('scrf:p1:main').digest();
    expect(refLockKey('p1', 'main')).toBe(digest.readBigInt64BE(0));
    expect(refLockKey('p1', 'main')).toBeGreaterThanOrEqual(-(2n ** 63n));
    expect(refLockKey('p1', 'main')).toBeLessThan(2n ** 63n);
  });

  it('differs per project and per ref', () => {
    const keys = new Set(
      ['main', 'release', 'feature/x'].flatMap(ref =>
        ['p1', 'p2'].map(project => refLockKey(project, ref))
      )
    );
    expect(keys.size).toBe(6);
  });
});

describe('the one-key (bigint) advisory locks of the app', () => {
  it('are taken in these places only, so a new one is checked against the ref lock (SEC-12)', () => {
    // A call whose first argument is not a `::int` namespace: the one-key form
    const lines = execFileSync(
      'git',
      ['grep', '-nE', 'pg_(try_)?advisory(_xact)?_lock\\(', '--', 'app', 'lib'],
      { encoding: 'utf8' }
    )
      .split('\n')
      .filter(l => /pg_(try_)?advisory(_xact)?_lock\(/.test(l))
      .filter(l => !/^\S+:\d+:\s*(\/\*\*|\*)/.test(l))
      .filter(l => !/_lock\(\$\{[^}]+\}::int,/.test(l));
    expect(lines.map(l => l.split(':')[0]).sort()).toEqual([
      'app/lib/database/advisory-lock.ts',
      'app/lib/news/feeds.ts',
      'app/lib/supply-chain/check-service.ts',
      'app/lib/supply-chain/finding-delivery.ts',
      'app/lib/supply-chain/suspicious.ts',
    ]);
  });
});

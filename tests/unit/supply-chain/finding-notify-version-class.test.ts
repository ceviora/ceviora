/**
 * A version with a malicious and a vulnerable advisory is one malicious version, as in the inbox: the notice counts it
 * once, in the malicious notification, and not in the vulnerable one (ADR-0023 section 5).
 */
import { describe, expect, it } from 'vitest';
import {
  describeFindings,
  splitByVersionClass,
  type FindingRow,
} from '@/app/lib/supply-chain/finding-delivery';

const row = (over: Partial<FindingRow>): FindingRow => ({
  id: 'r',
  advisoryId: 'GHSA-1',
  ecosystem: 'npm',
  name: 'tar',
  version: '1.0.0',
  isMalicious: false,
  openedAt: new Date('2026-11-22T00:00:00Z'),
  summary: null,
  ...over,
});

describe('splitByVersionClass', () => {
  const mixed = [
    row({ id: '1', advisoryId: 'MAL-1', isMalicious: true }),
    row({ id: '2', advisoryId: 'GHSA-2' }),
    row({ id: '3', advisoryId: 'GHSA-3', name: 'other' }),
  ];

  it('puts every row of a mixed version in malicious and none in vulnerable', () => {
    const { malicious, vulnerable } = splitByVersionClass(mixed);
    expect(malicious.map(r => r.id)).toEqual(['1', '2']);
    expect(vulnerable.map(r => r.id)).toEqual(['3']);
  });

  it('the malicious notice counts the mixed version once, the vulnerable notice does not list it', () => {
    const { malicious, vulnerable } = splitByVersionClass(mixed);
    const m = describeFindings('malicious', 'web', malicious, 'p1');
    const v = describeFindings('vulnerable', 'web', vulnerable, 'p1');
    expect(m.inApp).toContain('Found 1 compromised (malicious) version');
    expect(m.inApp).toContain('- tar@1.0.0 (MAL-1, GHSA-2)');
    expect(v.inApp).toContain('Found 1 vulnerable version');
    expect(v.inApp).not.toContain('tar@1.0.0');
  });

  it('keeps the same name and version of another ecosystem apart', () => {
    const { malicious, vulnerable } = splitByVersionClass([
      row({ id: '1', isMalicious: true, ecosystem: 'npm' }),
      row({ id: '2', ecosystem: 'pypi' }),
    ]);
    expect(malicious.map(r => r.id)).toEqual(['1']);
    expect(vulnerable.map(r => r.id)).toEqual(['2']);
  });

  it('keeps the order of the rows and handles an empty list', () => {
    expect(splitByVersionClass([])).toEqual({ malicious: [], vulnerable: [] });
    const { vulnerable } = splitByVersionClass([
      row({ id: 'b' }),
      row({ id: 'a', version: '2.0.0' }),
    ]);
    expect(vulnerable.map(r => r.id)).toEqual(['b', 'a']);
  });
});

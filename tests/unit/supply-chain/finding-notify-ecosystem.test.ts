/** A notice names a version once per ecosystem: the same name@version in npm and PyPI is two versions. */
import { describe, expect, it } from 'vitest';
import {
  describeFindings,
  type FindingRow,
} from '@/app/lib/supply-chain/finding-delivery';

const row = (over: Partial<FindingRow>): FindingRow => ({
  id: 'r',
  advisoryId: 'GHSA-1',
  ecosystem: 'npm',
  name: 'requests',
  version: '2.0.0',
  isMalicious: false,
  openedAt: new Date('2026-11-22T00:00:00Z'),
  summary: null,
  ...over,
});

describe('describeFindings and the ecosystem', () => {
  it('counts npm and PyPI with the same name@version as 2 versions', () => {
    const m = describeFindings(
      'vulnerable',
      'web',
      [
        row({ id: '1', ecosystem: 'npm', advisoryId: 'GHSA-1' }),
        row({ id: '2', ecosystem: 'PyPI', advisoryId: 'PYSEC-1' }),
      ],
      'p1'
    );
    expect(m.inApp).toContain('Found 2 vulnerable versions');
    expect(m.inApp.split('\n')).toHaveLength(3);
  });

  it('still folds the advisories of one ecosystem', () => {
    const m = describeFindings(
      'vulnerable',
      'web',
      [
        row({ id: '1', advisoryId: 'GHSA-1' }),
        row({ id: '2', advisoryId: 'GHSA-2' }),
      ],
      'p1'
    );
    expect(m.inApp).toMatch(/^Found 1 vulnerable version in/);
  });
});

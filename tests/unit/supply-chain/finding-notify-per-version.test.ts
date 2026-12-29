/** The finding notice counts and lists a version once, however many advisories it has (ADR-0023 section 5). */
import { describe, expect, it } from 'vitest';
import {
  describeFindings,
  type FindingRow,
} from '@/app/lib/supply-chain/finding-delivery';

const row = (over: Partial<FindingRow>): FindingRow => ({
  id: 'r',
  advisoryId: 'GHSA-1',
  ecosystem: 'npm',
  name: 'tar',
  version: '7.5.22',
  isMalicious: false,
  openedAt: new Date('2026-11-22T00:00:00Z'),
  summary: 'first summary',
  ...over,
});

describe('describeFindings per version', () => {
  it('3 advisories of one version are "Found 1" and one line with the ids', () => {
    const m = describeFindings(
      'vulnerable',
      'web',
      [
        row({ id: '1', advisoryId: 'GHSA-1' }),
        row({ id: '2', advisoryId: 'GHSA-2', summary: 'second' }),
        row({ id: '3', advisoryId: 'GHSA-3' }),
      ],
      'p1'
    );
    expect(m.inApp).toMatch(/^Found 1 vulnerable version in/);
    const lines = m.inApp.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(
      '- tar@7.5.22 (GHSA-1, GHSA-2, +1 more) first summary'
    );
  });

  it('two advisories list both ids, one lists one, and two versions are two lines', () => {
    const m = describeFindings(
      'vulnerable',
      'web',
      [
        row({ id: '1', advisoryId: 'GHSA-1' }),
        row({ id: '2', advisoryId: 'GHSA-2' }),
        row({ id: '3', advisoryId: 'GHSA-3', version: '7.5.23' }),
      ],
      'p1'
    );
    expect(m.inApp).toContain('Found 2 vulnerable versions');
    expect(m.inApp).toContain('- tar@7.5.22 (GHSA-1, GHSA-2) first summary');
    expect(m.inApp).toContain('- tar@7.5.23 (GHSA-3) first summary');
  });

  it('"and N more" counts versions, not advisories', () => {
    const rows = Array.from({ length: 12 }, (_, i) =>
      row({ id: String(i), version: `1.0.${i}` })
    );
    const m = describeFindings('vulnerable', 'web', [...rows, ...rows], 'p1');
    expect(m.inApp).toContain('Found 12 vulnerable versions');
    expect(m.inApp).toMatch(/and 2 more$/);
  });
});

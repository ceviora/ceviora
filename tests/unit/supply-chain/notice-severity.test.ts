/**
 * ADR-0023 section 5 (PR-3 of task 01a26586): a finding notice is CRITICAL for malicious; for vulnerable it is raised
 * to HIGH when a row of the batch is High or Critical (the advisory's rank at that time), never lowered.
 */
import { describe, expect, it } from 'vitest';
import { noticeSeverity } from '@/app/lib/supply-chain/finding-delivery';

const row = (severity: unknown, isMalicious = false) => ({
  isMalicious,
  severity: severity as number | null,
});

describe('noticeSeverity', () => {
  it('is CRITICAL for a malicious batch whatever the ranks', () => {
    expect(noticeSeverity('malicious', [row(null, true)])).toBe('CRITICAL');
    expect(noticeSeverity('malicious', [row(1, true), row(1)])).toBe(
      'CRITICAL'
    );
  });

  it.each([
    [[row(3)], 'HIGH'],
    [[row(4)], 'HIGH'],
    [[row(1), row(2), row(4)], 'HIGH'],
    [[row(2)], 'MEDIUM'],
    [[row(1)], 'MEDIUM'],
    [[row(null)], 'MEDIUM'],
    [[row(undefined)], 'MEDIUM'],
    [[], 'MEDIUM'],
  ])('vulnerable %j -> %s', (rows, want) => {
    expect(noticeSeverity('vulnerable', rows)).toBe(want);
  });

  it('does not raise on a value outside 1 to 4', () => {
    for (const bad of [5, 7, 3.5, '4', -3])
      expect(noticeSeverity('vulnerable', [row(bad)])).toBe('MEDIUM');
  });

  it('does not raise on a malicious row inside a vulnerable batch', () => {
    expect(noticeSeverity('vulnerable', [row(4, true), row(1)])).toBe('MEDIUM');
  });
});

/**
 * #385 LCC-3 (ADR-0032 Legal): the OSV advisory summaries are CC-BY 4.0, so where a summary leaves Ceviora (the e-mail
 * and the Slack / webhook text) the notification names the source. The in-app text is unchanged.
 */
import { describe, expect, it } from 'vitest';
import {
  ADVISORY_ATTRIBUTION,
  describeFindings,
  type FindingRow,
} from '@/app/lib/supply-chain/finding-delivery';

const row = (summary: string | null): FindingRow => ({
  id: 'f1',
  advisoryId: 'GHSA-xxxx-yyyy-zzzz',
  ecosystem: 'npm',
  name: 'left-pad',
  version: '1.3.0',
  isMalicious: false,
  openedAt: new Date('2026-12-01T00:00:00Z'),
  summary,
});

describe('advisory attribution', () => {
  it('names the sources, licences and their URIs in the e-mail and returns it for the external text when a summary is listed', () => {
    const m = describeFindings(
      'vulnerable',
      'web',
      [row('Prototype pollution in left-pad')],
      'p1'
    );
    expect(ADVISORY_ATTRIBUTION).toContain('OSV.dev');
    expect(ADVISORY_ATTRIBUTION).toContain('CC BY 4.0');
    expect(ADVISORY_ATTRIBUTION).toContain(
      'https://creativecommons.org/licenses/by/4.0/'
    );
    expect(ADVISORY_ATTRIBUTION).toContain('Apache-2.0');
    expect(ADVISORY_ATTRIBUTION).toContain('PyPI Advisory Database');
    expect(ADVISORY_ATTRIBUTION).toContain('may be shortened');
    expect(m.attribution).toBe(ADVISORY_ATTRIBUTION);
    expect(m.text.split('\n').at(-1)).toBe(ADVISORY_ATTRIBUTION);
    expect(m.inApp).not.toContain(ADVISORY_ATTRIBUTION);
  });

  it('adds nothing when no summary is shown', () => {
    const m = describeFindings('malicious', 'web', [row(null)], 'p1');
    expect(m.attribution).toBeNull();
    expect(m.text).not.toContain(ADVISORY_ATTRIBUTION);
  });
});

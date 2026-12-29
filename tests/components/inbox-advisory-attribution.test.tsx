/**
 * #386 LCC-3 (ADR-0032 Legal): when the inbox shows an OSV advisory summary, the list carries the attribution (the
 * sources, the licences with their URIs, and that summaries may be shortened). Without a summary there is none.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { InboxList } from '@/app/dashboard/inbox/InboxList';
import { buildInbox, type FindingItem } from '@/app/dashboard/inbox/model';
import { ADVISORY_ATTRIBUTION } from '@/app/lib/supply-chain/advisory-attribution';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const finding = (over: Partial<FindingItem> = {}): FindingItem => ({
  id: 'f1',
  ecosystem: 'npm',
  name: 'tar',
  version: '7.5.22',
  isMalicious: false,
  openedAt: '2026-11-16T05:48:00Z',
  firstSeenAt: '2026-11-16T05:48:00Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: 'p-1', name: 'Web App', slug: 'web-app' },
  advisory: { id: 'GHSA-aaaa-0000', summary: null, withdrawn: false },
  ...over,
});

const show = (f: FindingItem) =>
  render(
    <InboxList
      items={buildInbox([f], [])}
      teamId="team-1"
      onAcknowledgeFinding={vi.fn()}
    />,
    { wrapper: i18nWrapper() }
  );

describe('advisory attribution in the inbox', () => {
  it('is shown under the list when a single advisory has a summary', () => {
    show(
      finding({
        advisory: {
          id: 'GHSA-aaaa-0000',
          summary: 'Path traversal',
          withdrawn: false,
        },
      })
    );
    const note = screen.getByTestId('advisory-attribution');
    expect(note.textContent).toContain('OSV.dev');
    expect(note.textContent).toContain(
      'https://creativecommons.org/licenses/by/4.0/'
    );
  });

  it('is shown when a listed advisory has a summary', () => {
    const advisories = [
      { id: 'GHSA-aaaa-0000', summary: null, withdrawn: false },
      { id: 'GHSA-aaaa-0001', summary: 'two', withdrawn: false },
    ].map(a => ({ ...a, isMalicious: false }));
    show(finding({ advisoryCount: 2, advisories }));
    expect(screen.getByTestId('advisory-attribution')).toBeTruthy();
  });

  it('is not shown when no summary is shown', () => {
    show(finding());
    expect(screen.queryByTestId('advisory-attribution')).toBeNull();
  });

  it('carries the same sources and licences as the e-mail line', () => {
    expect(ADVISORY_ATTRIBUTION).toContain('Apache-2.0');
  });
});

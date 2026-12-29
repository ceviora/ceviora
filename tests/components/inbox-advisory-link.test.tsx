/**
 * The link to an advisory is only built for an id an OSV id can be (the id comes from mirrored data): a single advisory
 * with another id gets no link, and a list entry with another id is shown as plain text.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { InboxList } from '@/app/dashboard/inbox/InboxList';
import { buildInbox, type FindingItem } from '@/app/dashboard/inbox/model';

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

const osvLinks = (c: HTMLElement) => c.querySelectorAll('a[href*="osv.dev"]');

describe('advisory links', () => {
  it.each([
    ['a space', 'GHSA 1234'],
    ['65 characters', `G${'a'.repeat(64)}`],
    ['a slash', 'GHSA/../x'],
  ])('a single advisory whose id has %s gets no link', (_name, id) => {
    const { container } = show(
      finding({ advisory: { id, summary: null, withdrawn: false } })
    );
    expect(osvLinks(container)).toHaveLength(0);
  });

  it('a single advisory with an OSV id gets one link to osv.dev', () => {
    const { container } = show(finding());
    expect(osvLinks(container)).toHaveLength(1);
    expect(osvLinks(container)[0]!.getAttribute('rel')).toBe(
      'noopener noreferrer'
    );
  });

  it('a list entry with a bad id is plain text, the others stay links', () => {
    const advisories = [
      { id: 'GHSA-aaaa-0000', summary: 'one', withdrawn: false },
      { id: 'bad id', summary: 'two', withdrawn: false },
      { id: 'GHSA-aaaa-0002', summary: 'three', withdrawn: false },
    ].map(a => ({ ...a, isMalicious: false }));
    const { container } = show(finding({ advisoryCount: 3, advisories }));
    expect(osvLinks(container)).toHaveLength(2);
    expect(screen.getByText('bad id').tagName).toBe('SPAN');
    expect(screen.getByText('bad id').closest('a')).toBeNull();
  });
});

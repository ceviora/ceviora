/**
 * WCAG 2.2 AA 1.4.3 (PDA-12): an acknowledged row of the inbox and of the overview's urgent table keeps its text at full
 * contrast. The row is not dimmed with opacity (which took the severity and muted colours below 4.5:1); it says
 * "acknowledged" in words instead, in both places.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { InboxList } from '@/app/dashboard/inbox/InboxList';
import { buildInbox, type FindingItem } from '@/app/dashboard/inbox/model';
import { OverviewTable } from '@/app/dashboard/OverviewTable';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const finding = (id: string, acknowledgedAt: string | null): FindingItem => ({
  id,
  ecosystem: 'npm',
  name: `pkg-${id}`,
  version: '1.0.0',
  isMalicious: true,
  openedAt: '2026-11-16T05:48:00Z',
  firstSeenAt: '2026-11-16T05:48:00Z',
  resolvedAt: '2026-11-17T05:48:00Z',
  acknowledgedAt,
  project: { id: 'p-1', name: 'Web App', slug: 'web-app' },
  advisory: { id: `MAL-${id}`, summary: null, withdrawn: false },
  advisoryCount: 1,
  advisories: [
    { id: `MAL-${id}`, summary: null, withdrawn: false, isMalicious: true },
  ],
});

const items = () =>
  buildInbox([finding('a', '2026-11-18T05:48:00Z'), finding('b', null)], [], {
    includeDone: true,
  });

const dimmed = (el: HTMLElement) =>
  [el, ...el.querySelectorAll<HTMLElement>('*')].filter(e =>
    /(^|\s)opacity-/.test(e.getAttribute('class') ?? '')
  );

const row = (name: string) =>
  screen.getAllByTestId('inbox-item').find(e => e.textContent?.includes(name))!;

describe('an acknowledged row', () => {
  it.each(['ja', 'en'] as const)(
    'in the overview is not dimmed and says it is acknowledged (%s)',
    locale => {
      render(<OverviewTable items={items()} teamId="team-1" />, {
        wrapper: i18nWrapper(locale),
      });
      const label = locale === 'ja' ? '確認済み' : 'Acknowledged';
      expect(dimmed(row('pkg-a'))).toEqual([]);
      expect(within(row('pkg-a')).getByText(label)).toBeTruthy();
      expect(within(row('pkg-b')).queryByText(label)).toBeNull();
    }
  );

  it('in the inbox is not dimmed and still says it is acknowledged', () => {
    render(
      <InboxList
        items={items()}
        teamId="team-1"
        onAcknowledgeFinding={vi.fn()}
      />,
      { wrapper: i18nWrapper('ja') }
    );
    expect(dimmed(row('pkg-a'))).toEqual([]);
    expect(within(row('pkg-a')).getByText('確認済み')).toBeTruthy();
    expect(within(row('pkg-b')).queryByText('確認済み')).toBeNull();
  });
});

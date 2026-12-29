/**
 * The inbox shows a vulnerable version once, with its advisories (ADR-0023 section 5): "N advisories" under the title,
 * the first three listed, the rest behind a disclosure, and a version that comes twice across a page seam (its head
 * row changed between two reads) is shown once.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { InboxList } from '@/app/dashboard/inbox/InboxList';
import FindingsPanel from '@/app/dashboard/projects/FindingsPanel';
import type { FindingsApi } from '@/app/dashboard/projects/findings-api';
import { buildInbox, type FindingItem } from '@/app/dashboard/inbox/model';
import { getMessages } from '@/app/lib/i18n/messages';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const m = getMessages('ja');
const PROJECT = '11111111-1111-4111-8111-111111111111';

const advisories = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `GHSA-aaaa-${String(i).padStart(4, '0')}`,
    summary: `summary ${i}`,
    withdrawn: false,
    isMalicious: false,
  }));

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
  project: { id: PROJECT, name: 'Web App', slug: 'web-app' },
  advisory: { id: 'GHSA-aaaa-0000', summary: 'summary 0', withdrawn: false },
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

describe('a version with many advisories in the inbox list', () => {
  it('is one item that says "20 advisories", lists three and folds the rest', () => {
    const { container } = show(
      finding({ advisoryCount: 20, advisories: advisories(20) })
    );
    expect(screen.getAllByRole('article').length).toBe(1);
    expect(screen.getByText('アドバイザリ 20 件')).toBeTruthy();
    const open = container.querySelector('details')!;
    expect(open).toBeTruthy();
    expect(within(open).getAllByRole('listitem')).toHaveLength(17);
    expect(screen.getByText('残り 17 件を表示')).toBeTruthy();
    // 3 shown + 17 folded, each a link to the advisory
    expect(container.querySelectorAll('a[href*="osv.dev"]')).toHaveLength(20);
    fireEvent.click(screen.getByText('残り 17 件を表示'));
    expect(screen.queryByText(/件は省略しています/)).toBeNull();
  });

  it('says how many advisories are not listed when the list is cut (55 of 50)', () => {
    show(finding({ advisoryCount: 55, advisories: advisories(50) }));
    expect(screen.getByText('アドバイザリ 55 件')).toBeTruthy();
    expect(screen.getByText('5 件は省略しています。')).toBeTruthy();
  });

  it('shows nothing extra for one advisory, and for an answer of an older server', () => {
    const { container } = show(finding());
    expect(screen.queryByText(/^アドバイザリ \d+ 件$/)).toBeNull();
    expect(container.querySelector('details')).toBeNull();
    expect(
      screen.getByText(m.inbox.advisory.replace('{id}', 'GHSA-aaaa-0000'))
    ).toBeTruthy();
  });
});

describe('a version across a page seam', () => {
  it('is shown once when its head row changed between the two reads', async () => {
    const first = finding({ id: 'head-1', name: 'a' });
    const api = {
      listProjectFindings: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: {
            findings: [first],
            truncated: true,
            nextCursor: 'c1',
            limit: 1,
            counts: { malicious: 0, vulnerable: 2 },
          },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: {
            findings: [
              finding({ id: 'head-2', name: 'a' }), // the same version, another head row
              finding({ id: 'b-1', name: 'b' }),
            ],
            truncated: false,
            nextCursor: null,
            limit: 1,
            counts: { malicious: 0, vulnerable: 2 },
          },
        }),
      acknowledgeFinding: vi.fn(),
    } as unknown as FindingsApi;
    render(<FindingsPanel teamId="team-1" projectId={PROJECT} api={api} />, {
      wrapper: i18nWrapper(),
    });
    await screen.findByText('a@7.5.22');
    fireEvent.click(screen.getByText(m.inbox.loadMore));
    expect(await screen.findByText('b@7.5.22')).toBeTruthy();
    expect(screen.getAllByText('a@7.5.22')).toHaveLength(1);
  });
});

/**
 * Follow-ups of the focus work (WCAG 2.4.3, 4.1.3): the same result text twice, the inbox count that does not change
 * by itself, and the lock that covers every button while one feed is being changed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react';
import type { ReactElement } from 'react';
import { i18nWrapper } from '../helpers/i18n';
import IncidentForm from '@/app/dashboard/admin/IncidentForm';
import NewsFeedsAdmin from '@/app/dashboard/admin/NewsFeedsAdmin';
import InboxView from '@/app/dashboard/inbox/InboxView';
import type { InboxData } from '@/app/dashboard/inbox/useInbox';
import type { FindingItem } from '@/app/dashboard/inbox/model';
import type { AdminApi } from '@/app/dashboard/admin/api';
import type {
  NewsFeedView,
  NewsFeedsApi,
} from '@/app/dashboard/admin/news-feeds-api';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { role: 'SUPER_ADMIN' }, loading: false }),
}));

const render = (ui: ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper('ja') });
afterEach(cleanup);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => (resolve = res));
  return { promise, resolve };
}
const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });

describe('CRO-15: the same result text a second time is judged again', () => {
  it('first time the focus is moved out (the live region says it); second time it stays on the button (the live region stays empty)', async () => {
    const d1 = deferred<ReturnType<typeof ok>>();
    const d2 = deferred<ReturnType<typeof ok>>();
    const api = {
      listVendors: vi.fn().mockResolvedValue(
        ok([
          {
            id: 'v-1',
            slug: 'acme',
            displayName: 'Acme',
            aliases: [],
            domains: [],
            domainsValid: true,
            sources: [],
            revokePlaybook: [],
            updatedAt: '2026-11-01T00:00:00.000Z',
          },
        ])
      ),
      createIncident: vi
        .fn()
        .mockReturnValueOnce(d1.promise)
        .mockReturnValueOnce(d2.promise),
    } as unknown as AdminApi;
    render(
      <>
        <button type="button">outside</button>
        <IncidentForm api={api} />
      </>
    );
    await screen.findByLabelText('ベンダー');
    const live = () => screen.getByRole('status');
    const submit = () => screen.getByRole('button', { name: /登録/ });
    const fill = () => {
      fireEvent.change(screen.getByLabelText('ベンダー'), {
        target: { value: 'v-1' },
      });
      fireEvent.change(screen.getByLabelText('タイトル'), {
        target: { value: 'Key leak' },
      });
      fireEvent.change(screen.getByLabelText('出典の URL'), {
        target: { value: 'https://acme.example/post' },
      });
      fireEvent.change(screen.getByLabelText('公開日時'), {
        target: { value: '2026-11-01T09:30' },
      });
    };
    fill();
    submit().focus();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(submit()).toHaveAttribute('aria-disabled', 'true')
    );
    screen.getByRole('button', { name: 'outside' }).focus();
    d1.resolve(ok({ id: 'i-1', willNotify: true }));
    await waitFor(() => expect(live().textContent).toMatch(/登録しました/));

    fireEvent.click(screen.getByRole('button', { name: '続けて登録' }));
    expect(live().textContent).toBe('');
    fill();
    submit().focus();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(submit()).toHaveAttribute('aria-disabled', 'true')
    );
    d2.resolve(ok({ id: 'i-2', willNotify: true }));
    await waitFor(() =>
      expect(document.activeElement?.textContent).toMatch(/登録しました/)
    );
    // the first 400 ms are where the old judgement leaked in
    expect(live().textContent).toBe('');
    await new Promise(r => setTimeout(r, 600));
    expect(live().textContent).toBe('');
  });
});

describe('CRO-16: the inbox count is the count when the page came', () => {
  const finding = (id: string) =>
    ({
      id,
      name: `evil-${id}`,
      version: '1.0.0',
      isMalicious: true,
      resolvedAt: '2026-11-12T06:00:00Z',
      acknowledgedAt: null,
      detectedAt: '2026-11-10T00:00:00Z',
      project: { id: 'p1', name: 'web' },
      advisory: { id: 'GHSA-x', summary: 's' },
    }) as unknown as FindingItem;
  const data = (over: Partial<InboxData>): InboxData =>
    ({
      state: 'ready',
      teams: [{ id: 't-1', name: 'Platform' }],
      teamId: 't-1',
      selectTeam: vi.fn(),
      retry: vi.fn(),
      findings: [finding('a')],
      incidents: [],
      workflow: [],
      truncated: true,
      nextCursor: 'c1',
      limit: 200,
      findingCounts: { malicious: 1, vulnerable: 0 },
      byProject: null,
      projects: null,
      incidentsTruncated: false,
      incidentsIncludeDone: false,
      workflowStopped: false,
      workflowFailed: false,
      workflowTruncated: false,
      setup: null,
      loadMore: vi.fn(),
      loadingMore: false,
      loadMoreFailed: false,
      acknowledge: vi.fn(),
      acknowledgeFinding: vi.fn(),
      ...over,
    }) as InboxData;
  const view = (d: InboxData) => (
    <InboxView data={d} showDone={false} onShowDoneChange={vi.fn()} />
  );

  it('rows that go away later (an acknowledge, a reload) do not rewrite the text, and it is not said again', async () => {
    const base = data({});
    const { rerender } = render(view(base));
    const more = screen.getByTestId('inbox-load-more');
    more.focus();
    fireEvent.click(more);
    rerender(view({ ...base, loadingMore: true }));
    rerender(
      view({ ...base, findings: [finding('a'), finding('b'), finding('c')] })
    );
    const live = () => screen.getByText(/続きを読み込みました/);
    await waitFor(() => expect(live().textContent).toContain('現在 3 件'));
    expect(live().closest('[role="status"]')).not.toBeNull();
    // two rows are acknowledged and leave the list
    rerender(view({ ...base, findings: [finding('c')] }));
    // the text goes: it is not rewritten with another count, and it is not left saying 3
    expect(screen.queryByText(/続きを読み込みました/)).toBeNull();
  });

  it('after the last page, rows that go away later: the paragraph with the focus does not keep the old count', async () => {
    const base = data({});
    const { rerender } = render(view(base));
    const more = screen.getByTestId('inbox-load-more');
    more.focus();
    fireEvent.click(more);
    rerender(view({ ...base, loadingMore: true }));
    const three = [finding('a'), finding('b'), finding('c')];
    rerender(view({ ...base, findings: three, nextCursor: null }));
    const text = await screen.findByText(/現在 3 件/);
    expect(text.closest('[role="status"]')).toBeNull();
    // one row is acknowledged
    rerender(view({ ...base, findings: three.slice(1), nextCursor: null }));
    expect(screen.queryByText(/現在 3 件/)).toBeNull();
    expect(screen.queryByText(/続きを読み込みました/)).toBeNull();
  });
});

describe('CRO-20: the paragraph that has the focus goes away', () => {
  const finding = (id: string) =>
    ({
      id,
      name: `evil-${id}`,
      version: '1.0.0',
      isMalicious: true,
      resolvedAt: '2026-11-12T06:00:00Z',
      acknowledgedAt: null,
      detectedAt: '2026-11-10T00:00:00Z',
      project: { id: 'p1', name: 'web' },
      advisory: { id: 'GHSA-x', summary: 's' },
    }) as unknown as FindingItem;
  const base = {
    state: 'ready',
    teams: [{ id: 't-1', name: 'Platform' }],
    teamId: 't-1',
    selectTeam: vi.fn(),
    retry: vi.fn(),
    findings: [finding('a')],
    incidents: [],
    workflow: [],
    truncated: true,
    nextCursor: 'c1',
    limit: 200,
    findingCounts: { malicious: 1, vulnerable: 0 },
    byProject: null,
    projects: null,
    incidentsTruncated: false,
    incidentsIncludeDone: false,
    workflowStopped: false,
    workflowFailed: false,
    workflowTruncated: false,
    setup: null,
    loadMore: vi.fn(),
    loadingMore: false,
    loadMoreFailed: false,
    acknowledge: vi.fn(),
    acknowledgeFinding: vi.fn(),
  } as unknown as InboxData;
  const view = (over: Partial<InboxData>) => (
    <InboxView
      data={{ ...base, ...over } as InboxData}
      showDone={false}
      onShowDoneChange={vi.fn()}
    />
  );
  /** The last page came and the paragraph has the focus */
  async function lastPage() {
    const r = render(view({}));
    const more = screen.getByTestId('inbox-load-more');
    more.focus();
    fireEvent.click(more);
    r.rerender(view({ loadingMore: true }));
    const three = [finding('a'), finding('b'), finding('c')];
    r.rerender(view({ findings: three, nextCursor: null }));
    const text = await screen.findByText(/現在 3 件/);
    await waitFor(() => expect(document.activeElement).toBe(text));
    return r;
  }

  it('a reload that changes the count and fits on one page: the focus goes to the page heading, not the body', async () => {
    const r = await lastPage();
    r.rerender(
      view({ findings: [finding('a'), finding('b')], nextCursor: null })
    );
    expect(screen.queryByText(/現在 3 件/)).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { level: 1 })
      )
    );
  });

  it('a reload after which a next page exists again: the focus goes to the load more button', async () => {
    const r = await lastPage();
    r.rerender(
      view({
        findings: [finding('a'), finding('b'), finding('c'), finding('d')],
        nextCursor: 'c9',
      })
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('inbox-load-more'))
    );
  });

  it('the window lost the focus (the paragraph is still the active element): when it goes away, the focus still moves (CRO-21)', async () => {
    const r = await lastPage();
    const text = screen.getByText(/現在 3 件/);
    fireEvent.blur(text);
    expect(document.activeElement).toBe(text);
    r.rerender(
      view({ findings: [finding('a'), finding('b')], nextCursor: null })
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { level: 1 })
      )
    );
  });

  it('the window lost the focus, then other code focused something else: when the paragraph goes, that focus stays (CRO-22)', async () => {
    const r = await lastPage();
    const text = screen.getByText(/現在 3 件/);
    // the window blur leaves the paragraph active and its mark set
    fireEvent.blur(text);
    const other = document.createElement('button');
    document.body.append(other);
    // jsdom sends the paragraph a blur on focus(); a browser without the system focus does not: keep it from arriving
    const swallow = (e: Event) => {
      if (e.target === text) e.stopImmediatePropagation();
    };
    window.addEventListener('focusout', swallow, true);
    window.addEventListener('blur', swallow, true);
    other.focus();
    window.removeEventListener('focusout', swallow, true);
    window.removeEventListener('blur', swallow, true);
    r.rerender(
      view({ findings: [finding('a'), finding('b')], nextCursor: null })
    );
    await new Promise(res => setTimeout(res, 50));
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it('a paragraph that did not have the focus going away moves nothing', async () => {
    const r = await lastPage();
    const other = document.createElement('button');
    document.body.append(other);
    other.focus();
    r.rerender(view({ findings: [finding('a')], nextCursor: null }));
    await new Promise(res => setTimeout(res, 50));
    expect(document.activeElement).toBe(other);
    other.remove();
  });
});

describe('CRO-17: the lock covers the open question of another feed too', () => {
  const feed = (over: Partial<NewsFeedView> = {}): NewsFeedView => ({
    id: 'f-1',
    name: 'First feed',
    url: 'https://www.cisa.gov/a.xml',
    type: 'RSS',
    isActive: true,
    registeredAt: '2026-11-01T00:00:00.000Z',
    lastFetchedAt: null,
    lastSuccessAt: null,
    lastFetchStatus: null,
    lastFetchError: null,
    lastItemCount: null,
    ...over,
  });

  it('B is being stopped: the "Unregister" of A\'s open question is aria-disabled, and it does nothing', async () => {
    const d = deferred<{ ok: false; status: number }>();
    const api = {
      listNewsFeeds: vi.fn().mockResolvedValue(
        ok({
          allowedDomains: ['cisa.gov'],
          limit: 30,
          crawl: {
            userAgent: 'x',
            intervalMinutes: 30,
            contactConfigured: true,
          },
          feeds: [feed(), feed({ id: 'f-2', name: 'Second feed' })],
        })
      ),
      createNewsFeed: vi.fn(),
      updateNewsFeed: vi.fn().mockReturnValue(d.promise),
      deleteNewsFeed: vi.fn().mockResolvedValue(ok(true)),
    } as unknown as NewsFeedsApi;
    render(<NewsFeedsAdmin api={api} />);
    fireEvent.click(
      (await screen.findAllByRole('button', { name: /^登録を解除/ }))[0]!
    );
    const yes = await screen.findByRole('button', { name: '解除する' });
    expect(yes).not.toHaveAttribute('aria-disabled');
    fireEvent.click(screen.getByRole('button', { name: /^停止.*Second feed/ }));
    await waitFor(() => expect(yes).toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(yes);
    expect(api.deleteNewsFeed).not.toHaveBeenCalled();
    d.resolve({ ok: false, status: 500 });
    await screen.findByRole('alert');
  });

  it('while the list is being loaded again after a change, every row waits; when it is in, they work again', async () => {
    const payload = (feeds: NewsFeedView[]) =>
      ok({
        allowedDomains: ['cisa.gov'],
        limit: 30,
        crawl: { userAgent: 'x', intervalMinutes: 30, contactConfigured: true },
        feeds,
      });
    const two = [feed(), feed({ id: 'f-2', name: 'Second feed' })];
    const again = deferred<ReturnType<typeof payload>>();
    const api = {
      listNewsFeeds: vi
        .fn()
        .mockResolvedValueOnce(payload(two))
        .mockReturnValueOnce(again.promise),
      createNewsFeed: vi.fn(),
      updateNewsFeed: vi.fn().mockResolvedValue(ok(feed())),
      deleteNewsFeed: vi.fn().mockResolvedValue(ok(true)),
    } as unknown as NewsFeedsApi;
    render(<NewsFeedsAdmin api={api} />);
    fireEvent.click(
      await screen.findByRole('button', { name: /^停止.*Second feed/ })
    );
    // B's change is done (busy is over); its answer for the list is not in yet
    await waitFor(() => expect(api.listNewsFeeds).toHaveBeenCalledTimes(2));
    await screen.findByText(/停止しました/);
    const buttons = () => [
      ...screen.getAllByRole('button', { name: /^停止/ }),
      ...screen.getAllByRole('button', { name: /^登録を解除/ }),
    ];
    expect(buttons()).toHaveLength(4);
    for (const b of buttons())
      expect(b).toHaveAttribute('aria-disabled', 'true');
    for (const b of buttons()) fireEvent.click(b);
    expect(api.updateNewsFeed).toHaveBeenCalledTimes(1);
    expect(api.deleteNewsFeed).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '解除する' })).toBeNull();
    again.resolve(payload(two));
    await waitFor(() =>
      expect(buttons().every(b => !b.hasAttribute('aria-disabled'))).toBe(true)
    );
  });
});

/**
 * The bell of the dashboard top bar (PTL-8'): the badge counts unread, the panel lists what the API returns as plain
 * text, a link that fails the check never becomes an href, and the read actions call the API.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18nWrapper } from '../helpers/i18n';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';

let signal: () => void = () => {};
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

vi.mock('@/hooks/useNotificationSignal', () => ({
  useNotificationSignal: (onSignal: () => void) => {
    signal = onSignal;
  },
}));

import {
  NotificationBell,
  type BellNotification,
} from '@/app/components/notifications/NotificationBell';

const item = (over: Partial<BellNotification> = {}): BellNotification => ({
  id: 'n1',
  type: 'supply_chain.submission.suspicious',
  severity: 'HIGH',
  title: 'project web に不審な送信',
  body: 'ref main に、部品数が 40 → 0 の送信がありました。',
  link: '/dashboard/projects/p1',
  createdAt: '2026-11-12T01:00:00.000Z',
  readAt: null,
  ...over,
});

interface Server {
  unread: number;
  items: BellNotification[];
  nextCursor?: string | null;
  failList?: boolean;
}

function mockApi(server: Server) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({
        url,
        method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      const ok = (body: unknown) =>
        ({ ok: true, status: 200, json: async () => body }) as Response;
      if (url.startsWith('/api/notifications/unread-count'))
        return ok({ count: server.unread });
      if (url.endsWith('/read-all')) {
        server.items = server.items.map(i => ({ ...i, readAt: 'now' }));
        server.unread = 0;
        return ok({ updated: 1 });
      }
      if (url.endsWith('/read') && method === 'PATCH') {
        server.unread = Math.max(0, server.unread - 1);
        return ok({ ok: true });
      }
      if (url.startsWith('/api/notifications')) {
        if (server.failList)
          return { ok: false, status: 500, json: async () => ({}) } as Response;
        return ok({
          items: server.items,
          nextCursor: server.nextCursor ?? null,
        });
      }
      throw new Error(`unexpected ${url}`);
    })
  );
  return calls;
}

const open = async () => {
  fireEvent.click(screen.getByRole('button', { name: /^通知/ }));
  await screen.findByRole('heading', { name: '通知' });
};

beforeEach(() => {
  signal = () => {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('NotificationBell', () => {
  it('shows the unread count in the badge and in the name of the button', async () => {
    mockApi({ unread: 3, items: [] });
    render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    const button = await screen.findByRole('button', {
      name: '通知（未読 3 件）',
    });
    expect(within(button).getByTestId('bell-badge').textContent).toBe('3');
  });

  it('has no badge when nothing is unread, and caps a large count', async () => {
    mockApi({ unread: 0, items: [] });
    const first = render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    await screen.findByRole('button', { name: '通知' });
    expect(screen.queryByTestId('bell-badge')).toBeNull();
    first.unmount();

    mockApi({ unread: 250, items: [] });
    render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    expect((await screen.findByTestId('bell-badge')).textContent).toBe('99+');
  });

  it('renders a body containing <script> as text, never as markup', async () => {
    mockApi({
      unread: 1,
      items: [
        item({
          body: '<script>window.__pwned = 1</script><img src=x onerror="window.__pwned = 2">',
        }),
      ],
    });
    const { baseElement } = render(<NotificationBell />, {
      wrapper: i18nWrapper('ja'),
    });
    await open();

    expect(
      await screen.findByText(
        '<script>window.__pwned = 1</script><img src=x onerror="window.__pwned = 2">'
      )
    ).toBeTruthy();
    expect(baseElement.querySelector('script')).toBeNull();
    expect(baseElement.querySelector('img')).toBeNull();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it.each([
    ['javascript:', 'javascript:alert(1)'],
    ['protocol-relative', '//evil.example'],
    ['backslash', '/\\evil.example'],
    ['absolute https', 'https://evil.example'],
    ['control character', '/ok\u0001//evil'],
    ['dot-dot segment', '/dashboard/../admin'],
    ['encoded slash', '/dashboard%2F..%2Fadmin'],
    ['no link', null],
  ])('a %s link leads to /dashboard', async (_name, link) => {
    mockApi({ unread: 1, items: [item({ link })] });
    render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    await open();
    const anchor = await screen.findByRole('link', { name: /不審な送信/ });
    expect(anchor.getAttribute('href')).toBe('/dashboard');
  });

  it('keeps a safe link', async () => {
    mockApi({ unread: 1, items: [item()] });
    render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    await open();
    expect(
      (await screen.findByRole('link', { name: /不審な送信/ })).getAttribute(
        'href'
      )
    ).toBe('/dashboard/projects/p1');
  });

  it('marks one notification read through the API and refreshes the count', async () => {
    const calls = mockApi({ unread: 1, items: [item()] });
    render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    await open();

    fireEvent.click(
      await screen.findByRole('button', { name: /既読にする: / })
    );

    await waitFor(() =>
      expect(calls).toContainEqual({
        url: '/api/notifications/n1/read',
        method: 'PATCH',
      })
    );
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /既読にする: / })).toBeNull()
    );
    expect(await screen.findByRole('button', { name: '通知' })).toBeTruthy(); // the count went to 0
  });

  it('marks everything read up to the newest notification on the screen', async () => {
    const calls = mockApi({
      unread: 2,
      items: [
        item({ createdAt: '2026-11-12T02:00:00.000Z' }),
        item({ id: 'n2', createdAt: '2026-11-12T01:00:00.000Z' }),
      ],
    });
    render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    await open();

    fireEvent.click(screen.getByRole('button', { name: 'すべて既読にする' }));

    await waitFor(() =>
      expect(calls).toContainEqual({
        url: '/api/notifications/read-all',
        method: 'POST',
        body: { before: '2026-11-12T02:00:00.000Z' },
      })
    );
    await waitFor(() =>
      expect(
        screen.queryAllByRole('button', { name: /既読にする: / })
      ).toHaveLength(0)
    );
  });

  it('reads again when the server signals a stored notification', async () => {
    const server: Server = { unread: 0, items: [] };
    const calls = mockApi(server);
    render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    await screen.findByRole('button', { name: '通知' });
    const before = calls.filter(c => c.url.includes('unread-count')).length;

    server.unread = 1;
    await act(async () => signal());

    expect(
      await screen.findByRole('button', { name: '通知（未読 1 件）' })
    ).toBeTruthy();
    expect(calls.filter(c => c.url.includes('unread-count')).length).toBe(
      before + 1
    );
    // announced politely, once, because the count went up
    expect(screen.getByRole('status').textContent).toBe(
      '未読の通知が 1 件あります'
    );
  });

  it('a burst of signals is one read (debounced)', async () => {
    const server: Server = { unread: 0, items: [] };
    const calls = mockApi(server);
    render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    await screen.findByRole('button', { name: '通知' });
    const before = calls.filter(c => c.url.includes('unread-count')).length;

    await act(async () => {
      for (let i = 0; i < 5; i++) signal();
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 700));
    });

    expect(calls.filter(c => c.url.includes('unread-count')).length).toBe(
      before + 1
    );
  });

  it('shows an empty state and an error state with a retry', async () => {
    const server: Server = { unread: 0, items: [] };
    mockApi(server);
    const first = render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    await open();
    expect(await screen.findByText('通知はありません。')).toBeTruthy();
    first.unmount();

    const failing: Server = { unread: 0, items: [], failList: true };
    mockApi(failing);
    render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    await open();
    expect(
      await screen.findByText('通知を読み込めませんでした。')
    ).toBeTruthy();
    failing.failList = false;
    failing.items = [item()];
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(
      await screen.findByRole('link', { name: /不審な送信/ })
    ).toBeTruthy();
  });
});

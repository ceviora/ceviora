/**
 * The bell's "Show more" keeps the keyboard focus while the next page is out (aria-disabled, not disabled), says a
 * failure with an alert, and hands the focus to the panel heading when the last page removed the button (WCAG 2.4.3,
 * 3.3.1).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
let signal: () => void = () => {};
vi.mock('@/hooks/useNotificationSignal', () => ({
  useNotificationSignal: (onSignal: () => void) => {
    signal = onSignal;
  },
}));

import {
  NotificationBell,
  type BellNotification,
} from '@/app/components/notifications/NotificationBell';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const item = (id: string): BellNotification => ({
  id,
  type: 'supply_chain.submission.suspicious',
  severity: 'HIGH',
  title: `title ${id}`,
  body: 'body',
  link: null,
  createdAt: '2026-11-12T01:00:00.000Z',
  readAt: null,
});

const reply = (body: unknown, ok = true) =>
  ({ ok, status: ok ? 200 : 500, json: async () => body }) as Response;

/** The second page is answered by `page2`; the first has a next cursor */
function server(page2: () => Promise<Response>) {
  const fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/notifications/unread-count'))
      return reply({ count: 2 });
    if (url.includes('cursor=')) return page2();
    return reply({ items: [item('a')], nextCursor: 'c1' });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const open = async () => {
  render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
  fireEvent.click(await screen.findByRole('button', { name: /^通知/ }));
  await screen.findByRole('heading', { name: '通知' });
  await screen.findByText('title a');
};
const more = () => screen.getByRole('button', { name: 'さらに表示' });

describe('NotificationBell show more focus', () => {
  it('keeps the focus while the next page is out and ignores a second press', async () => {
    let finish!: (r: Response) => void;
    const fetchMock = server(() => new Promise<Response>(r => (finish = r)));
    await open();
    more().focus();
    fireEvent.click(more());
    await waitFor(() =>
      expect(more()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(more()).not.toBeDisabled();
    expect(document.activeElement).toBe(more());
    fireEvent.click(more());
    expect(
      fetchMock.mock.calls.filter(([u]) => String(u).includes('cursor='))
    ).toHaveLength(1);
    finish(reply({ items: [item('b')], nextCursor: 'c2' }));
    await screen.findByText('title b');
    await waitFor(() => expect(more()).not.toHaveAttribute('aria-disabled'));
    expect(document.activeElement).toBe(more());
  });

  it('a failure is an alert (not silent) and the focus is still on the button', async () => {
    server(async () => reply({}, false));
    await open();
    more().focus();
    fireEvent.click(more());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '通知を読み込めませんでした'
    );
    expect(document.activeElement).toBe(more());
    expect(more()).not.toHaveAttribute('aria-disabled');
  });

  it('when the last page removes the button the focus goes to the panel heading', async () => {
    server(async () => reply({ items: [item('b')], nextCursor: null }));
    await open();
    more().focus();
    fireEvent.click(more());
    await screen.findByText('title b');
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: '通知' })
      )
    );
  });

  it('a background reload that fails (a signal from the socket) does not interrupt with an alert', async () => {
    let fail = false;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/notifications/unread-count'))
        return reply({ count: 2 });
      if (fail) return reply({}, false);
      return reply({ items: [item('a')], nextCursor: null });
    });
    vi.stubGlobal('fetch', fetchMock);
    await open();
    fail = true;
    signal();
    // (the screen says it in words, quietly)
    await screen.findByText(
      '通知を読み込めませんでした。',
      {},
      { timeout: 3000 }
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

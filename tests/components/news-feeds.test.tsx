/**
 * The news feeds admin screen: the entry row, the role gate, the code-mode banner, what ADMIN sees (read only) and what
 * SUPER_ADMIN can do, the registration form (what is stored, User-Agent, interval, robots.txt link, allowed domains,
 * confirmation, validation, server errors), and the last-fetch result in words.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { ReactElement } from 'react';
import { i18nWrapper } from '../helpers/i18n';
import type { Locale } from '@/app/lib/i18n/locale';
import AdminPage from '@/app/dashboard/admin/page';
import NewsFeedsAdmin from '@/app/dashboard/admin/NewsFeedsAdmin';
import type {
  NewsFeedView,
  NewsFeedsApi,
  NewsFeedsPayload,
} from '@/app/dashboard/admin/news-feeds-api';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
const auth = {
  user: { role: 'SUPER_ADMIN' } as null | { role: string },
  loading: false,
};
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => auth }));

const JAPANESE = /[぀-ヿ一-鿿]/;

const render = (ui: ReactElement, locale: Locale = 'ja') =>
  rtlRender(ui, { wrapper: i18nWrapper(locale) });

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const fail = (status: number, code?: string) => ({
  ok: false as const,
  status,
  code,
});

const feed = (over: Partial<NewsFeedView> = {}): NewsFeedView => ({
  id: 'f-1',
  name: 'CISA Advisories',
  url: 'https://www.cisa.gov/cybersecurity-advisories/all.xml',
  type: 'RSS',
  isActive: true,
  registeredAt: '2026-11-01T00:00:00.000Z',
  lastFetchedAt: '2026-11-13T01:00:00.000Z',
  lastSuccessAt: '2026-11-13T01:00:00.000Z',
  lastFetchStatus: 'ok',
  lastFetchError: null,
  lastItemCount: 12,
  ...over,
});

const payload = (over: Partial<NewsFeedsPayload> = {}): NewsFeedsPayload => ({
  allowedDomains: ['cisa.gov', 'schneier.com'],
  limit: 30,
  crawl: {
    userAgent: 'Ceviora-RSS/0.1.0 (+https://ops.example/contact)',
    intervalMinutes: 30,
    contactConfigured: true,
  },
  feeds: [feed()],
  ...over,
});

function makeApi(over: Partial<NewsFeedsApi> = {}): NewsFeedsApi {
  return {
    listNewsFeeds: vi.fn().mockResolvedValue(ok(payload())),
    createNewsFeed: vi.fn().mockResolvedValue(ok(feed({ id: 'f-new' }))),
    updateNewsFeed: vi.fn().mockResolvedValue(ok(feed())),
    deleteNewsFeed: vi.fn().mockResolvedValue(ok(true as const)),
    ...over,
  };
}

beforeEach(() => {
  auth.user = { role: 'SUPER_ADMIN' };
  auth.loading = false;
});
afterEach(() => cleanup());

const openForm = async () => {
  fireEvent.click(
    await screen.findByRole('button', { name: 'フィードを登録' })
  );
  return screen.findByRole('form', { name: 'フィードを登録' });
};

describe('entry row and gate', () => {
  it.each(['ADMIN', 'SUPER_ADMIN'])('%s sees the news feeds row', role => {
    auth.user = { role };
    render(<AdminPage />);
    const link = screen.getByRole('link', { name: /ニュースのフィード/ });
    expect(link.getAttribute('href')).toBe('/dashboard/admin/news-feeds');
  });

  it('USER is refused and nothing is fetched', () => {
    auth.user = { role: 'USER' };
    const api = makeApi();
    render(<NewsFeedsAdmin api={api} />);
    expect(screen.getByRole('alert').textContent).toBe(
      'この画面を見る権限がありません'
    );
    expect(api.listNewsFeeds).not.toHaveBeenCalled();
  });
});

describe('the list', () => {
  it('shows the list from the database with no status or alert banner', async () => {
    render(<NewsFeedsAdmin api={makeApi()} />);
    await screen.findByText('CISA Advisories');
    expect(screen.getByTestId('news-feed-f-1')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('');
    expect(screen.getByRole('alert').textContent).toBe('');
  });

  it('shows the columns, the host in strong, the type, enabled, the times and the count', async () => {
    render(<NewsFeedsAdmin api={makeApi()} />);
    const row = await screen.findByTestId('news-feed-f-1');
    for (const col of [
      '名前',
      'URL',
      '種類',
      '有効',
      '最後の取得',
      '最後の成功',
      '件数',
    ])
      expect(screen.getByRole('columnheader', { name: col })).toBeTruthy();
    expect(row.querySelector('strong')?.textContent).toBe('www.cisa.gov');
    expect(within(row).getByText('RSS')).toBeTruthy();
    expect(within(row).getByText('有効')).toBeTruthy();
    expect(within(row).getByText('12')).toBeTruthy();
    expect(within(row).getByText('成功')).toBeTruthy();
    expect(screen.getByText('登録済み 1 件（上限 30 件）')).toBeTruthy();
  });

  it.each([
    [{ lastFetchStatus: 'ok' }, '成功'],
    [{ lastFetchStatus: 'not_modified' }, '変更なし'],
    [
      { lastFetchStatus: 'error', lastFetchError: 'http-status:404' },
      '失敗: HTTP 404',
    ],
    [
      {
        lastFetchStatus: 'error',
        lastFetchError: 'url-not-allowed:host-not-allowed',
      },
      '失敗: URL が許可されていません',
    ],
    [
      { lastFetchStatus: 'error', lastFetchError: 'timeout' },
      '失敗: タイムアウト',
    ],
    [
      { lastFetchStatus: 'error', lastFetchError: 'something-new' },
      '失敗: 原因不明',
    ],
  ] as Array<[Partial<NewsFeedView>, string]>)(
    'writes the last result as words: %j',
    async (over, text) => {
      const api = makeApi({
        listNewsFeeds: vi
          .fn()
          .mockResolvedValue(ok(payload({ feeds: [feed(over)] }))),
      });
      render(<NewsFeedsAdmin api={api} />);
      const row = await screen.findByTestId('news-feed-f-1');
      expect(within(row).getByText(text)).toBeTruthy();
      // the raw code is not what is shown
      expect(row.textContent).not.toMatch(
        /http-status|url-not-allowed|something-new/
      );
    }
  );

  it('says so for a feed that was never fetched, and for a stopped one', async () => {
    const api = makeApi({
      listNewsFeeds: vi.fn().mockResolvedValue(
        ok(
          payload({
            feeds: [
              feed({
                isActive: false,
                lastFetchedAt: null,
                lastSuccessAt: null,
                lastFetchStatus: null,
                lastItemCount: null,
              }),
            ],
          })
        )
      ),
    });
    render(<NewsFeedsAdmin api={api} />);
    const row = await screen.findByTestId('news-feed-f-1');
    expect(within(row).getByText('まだ取得していません')).toBeTruthy();
    expect(within(row).getByText('停止中')).toBeTruthy();
    expect(within(row).getByText('なし')).toBeTruthy();
  });

  it('says so when no feed is registered', async () => {
    const api = makeApi({
      listNewsFeeds: vi.fn().mockResolvedValue(ok(payload({ feeds: [] }))),
    });
    render(<NewsFeedsAdmin api={api} />);
    expect(
      await screen.findByText('まだ登録されたフィードがありません。')
    ).toBeTruthy();
  });

  it('offers a retry when the list cannot be loaded', async () => {
    const listNewsFeeds = vi
      .fn()
      .mockResolvedValueOnce(fail(500))
      .mockResolvedValue(ok(payload()));
    render(<NewsFeedsAdmin api={makeApi({ listNewsFeeds })} />);
    fireEvent.click(
      await screen.findByRole('button', { name: /再試行|もう一度/ })
    );
    expect(await screen.findByText('CISA Advisories')).toBeTruthy();
  });
});

describe('ADMIN reads only', () => {
  beforeEach(() => {
    auth.user = { role: 'ADMIN' };
  });

  it('shows the list with no register button and no actions', async () => {
    render(<NewsFeedsAdmin api={makeApi()} />);
    await screen.findByText('CISA Advisories');
    expect(screen.queryByRole('button', { name: 'フィードを登録' })).toBeNull();
    expect(screen.queryByRole('button', { name: /停止/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /登録を解除/ })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: '操作' })).toBeNull();
  });
});

describe('SUPER_ADMIN actions', () => {
  it('stops a feed, says so and reloads the list', async () => {
    const api = makeApi();
    render(<NewsFeedsAdmin api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /停止/ }));
    await waitFor(() =>
      expect(api.updateNewsFeed).toHaveBeenCalledWith('f-1', {
        isActive: false,
      })
    );
    expect(
      await screen.findByText('停止しました: CISA Advisories')
    ).toBeTruthy();
    await waitFor(() => expect(api.listNewsFeeds).toHaveBeenCalledTimes(2));
  });

  it('offers resume for a stopped feed', async () => {
    const api = makeApi({
      listNewsFeeds: vi
        .fn()
        .mockResolvedValue(ok(payload({ feeds: [feed({ isActive: false })] }))),
    });
    render(<NewsFeedsAdmin api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /再開/ }));
    await waitFor(() =>
      expect(api.updateNewsFeed).toHaveBeenCalledWith('f-1', { isActive: true })
    );
  });

  it('asks before unregistering, and does nothing on cancel', async () => {
    const api = makeApi();
    render(<NewsFeedsAdmin api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /登録を解除/ }));
    expect(
      screen.getByText(/保存済みの記事は 90 日で削除されます/)
    ).toBeTruthy();
    expect(api.deleteNewsFeed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'やめる' }));
    expect(api.deleteNewsFeed).not.toHaveBeenCalled();
    expect(
      screen.queryByText(/保存済みの記事は 90 日で削除されます/)
    ).toBeNull();
  });

  it('unregisters after the confirmation', async () => {
    const api = makeApi();
    render(<NewsFeedsAdmin api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /登録を解除/ }));
    fireEvent.click(screen.getByRole('button', { name: '解除する' }));
    await waitFor(() => expect(api.deleteNewsFeed).toHaveBeenCalledWith('f-1'));
    expect(
      await screen.findByText('登録を解除しました: CISA Advisories')
    ).toBeTruthy();
  });

  it.each([
    [403, '権限がありません'],
    [404, '見つかりません'],
    [429, '操作が多すぎます'],
    [500, '操作できませんでした'],
  ])('shows a %s from an action as a sentence', async (status, text) => {
    const api = makeApi({
      updateNewsFeed: vi.fn().mockResolvedValue(fail(status)),
    });
    render(<NewsFeedsAdmin api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /停止/ }));
    expect((await screen.findByRole('alert')).textContent).toContain(text);
  });
});

describe('the registration form', () => {
  const fill = (form: HTMLElement, name: string, url: string) => {
    fireEvent.change(within(form).getByLabelText('名前'), {
      target: { value: name },
    });
    fireEvent.change(within(form).getByLabelText('フィードの URL'), {
      target: { value: url },
    });
  };
  const tick = (form: HTMLElement) =>
    fireEvent.click(within(form).getByRole('checkbox'));
  const submit = (form: HTMLElement) =>
    fireEvent.click(within(form).getByRole('button', { name: '登録する' }));

  it('shows what is stored, the User-Agent with its contact, the interval and the allowed domains', async () => {
    render(<NewsFeedsAdmin api={makeApi()} />);
    const form = await openForm();
    expect(within(form).getByText(/題名とリンクだけを保存します/)).toBeTruthy();
    expect(within(form).getByText(/本文と抜粋は保存しません/)).toBeTruthy();
    expect(
      within(form).getByText(/利用者の画面と通知に表示します/)
    ).toBeTruthy();
    expect(
      within(form).getByText(/取得・保存と、題名とリンクの表示/)
    ).toBeTruthy();
    expect(within(form).getByText(/最大 3 回まで試します/)).toBeTruthy();
    expect(within(form).getByTestId('news-feed-ua').textContent).toBe(
      'Ceviora-RSS/0.1.0 (+https://ops.example/contact)'
    );
    expect(within(form).getByText(/30 分以上の間隔/)).toBeTruthy();
    const domains = within(form).getByTestId('news-feed-domains');
    expect(
      within(domains)
        .getAllByRole('listitem')
        .map(li => li.textContent)
    ).toEqual(['cisa.gov', 'schneier.com']);
    expect(within(form).getByRole('checkbox')).toBeTruthy();
  });

  it('links to the robots.txt of the host once the URL is one that can be registered', async () => {
    render(<NewsFeedsAdmin api={makeApi()} />);
    const form = await openForm();
    expect(within(form).queryByTestId('news-feed-robots')).toBeNull();
    fill(form, 'X', 'https://www.schneier.com/feed/atom/');
    const link = within(form).getByTestId('news-feed-robots');
    expect(link.getAttribute('href')).toBe(
      'https://www.schneier.com/robots.txt'
    );
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    // a host that is not on the list gets no link
    fill(form, 'X', 'https://evil.example/feed');
    expect(within(form).queryByTestId('news-feed-robots')).toBeNull();
  });

  it('does not send without the confirmation, and focuses the box', async () => {
    const api = makeApi();
    render(<NewsFeedsAdmin api={api} />);
    const form = await openForm();
    fill(form, 'Schneier', 'https://www.schneier.com/feed/atom/');
    submit(form);
    expect(
      within(form).getByText('確認のチェックを入れてください。')
    ).toBeTruthy();
    expect(api.createNewsFeed).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(within(form).getByRole('checkbox'));
  });

  it.each([
    ['', 'https://www.cisa.gov/f', '名前を入力してください。'],
    ['n', '', 'URL を入力してください。'],
    ['n', 'cisa.gov/feed', 'URL の形式が正しくありません。'],
    ['n', 'http://www.cisa.gov/f', 'https の URL にしてください。'],
    [
      'n',
      'https://u:p@www.cisa.gov/f',
      'ユーザー名やパスワードを含めないでください。',
    ],
    ['n', 'https://www.cisa.gov:8443/f', 'ポートは指定できません'],
    ['n', 'https://example.com/f', 'このドメインは登録できません'],
    ['n', 'https://evilcisa.gov/f', 'このドメインは登録できません'],
    ['n', 'https://www.cisa.gov./f', 'このドメインは登録できません'],
  ])('refuses name %j and url %j before sending', async (name, url, text) => {
    const api = makeApi();
    render(<NewsFeedsAdmin api={api} />);
    const form = await openForm();
    fill(form, name, url);
    tick(form);
    submit(form);
    expect(within(form).getByText(new RegExp(text))).toBeTruthy();
    expect(api.createNewsFeed).not.toHaveBeenCalled();
  });

  it('sends the trimmed name and URL, closes the form, says so and reloads', async () => {
    const api = makeApi();
    render(<NewsFeedsAdmin api={api} />);
    const form = await openForm();
    fill(form, '  Schneier  ', ' https://www.schneier.com/feed/atom/ ');
    tick(form);
    submit(form);
    await waitFor(() =>
      expect(api.createNewsFeed).toHaveBeenCalledWith({
        name: 'Schneier',
        url: 'https://www.schneier.com/feed/atom/',
      })
    );
    expect(await screen.findByText(/登録しました: Schneier/)).toBeTruthy();
    expect(screen.queryByRole('form', { name: 'フィードを登録' })).toBeNull();
    await waitFor(() => expect(api.listNewsFeeds).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['NAME_TAKEN', 409, 'この名前はすでに使われています。', '名前'],
    ['URL_TAKEN', 409, 'この URL はすでに登録されています。', 'フィードの URL'],
    ['URL_NOT_ALLOWED', 400, 'この URL は登録できません。', 'フィードの URL'],
  ])('shows %s on its field', async (code, status, text, label) => {
    const api = makeApi({
      createNewsFeed: vi.fn().mockResolvedValue(fail(status, code)),
    });
    render(<NewsFeedsAdmin api={api} />);
    const form = await openForm();
    fill(form, 'Schneier', 'https://www.schneier.com/feed/atom/');
    tick(form);
    submit(form);
    expect(await within(form).findByText(new RegExp(text))).toBeTruthy();
    expect(
      within(form).getByLabelText(label).getAttribute('aria-invalid')
    ).toBe('true');
    expect(form.isConnected).toBe(true);
  });

  it.each([
    [409, 'LIMIT_REACHED', '上限に達しています'],
    [409, 'CONTACT_URL_REQUIRED', 'CEVIORA_CONTACT_URL'],
    [403, undefined, '権限がありません'],
    [429, undefined, '操作が多すぎます'],
    [500, undefined, '登録できませんでした'],
  ])('shows a %s (%s) for the form', async (status, code, text) => {
    const api = makeApi({
      createNewsFeed: vi.fn().mockResolvedValue(fail(status, code)),
    });
    render(<NewsFeedsAdmin api={api} />);
    const form = await openForm();
    fill(form, 'Schneier', 'https://www.schneier.com/feed/atom/');
    tick(form);
    submit(form);
    await waitFor(() =>
      expect(within(form).getByRole('alert').textContent).toContain(text)
    );
  });

  it('says that robots.txt is checked automatically, and warns when no contact URL is set', async () => {
    const api = makeApi({
      listNewsFeeds: vi.fn().mockResolvedValue(
        ok(
          payload({
            crawl: {
              userAgent: 'Ceviora-RSS/0.1.0',
              intervalMinutes: 30,
              contactConfigured: false,
            },
          })
        )
      ),
    });
    render(<NewsFeedsAdmin api={api} />);
    const form = await openForm();
    expect(
      within(form).getByTestId('news-feed-robots-auto').textContent
    ).toMatch(/自動で確かめます/);
    expect(
      within(form).getByTestId('news-feed-contact-missing').textContent
    ).toContain('CEVIORA_CONTACT_URL');
  });

  it('shows no contact warning when the contact URL is set', async () => {
    render(<NewsFeedsAdmin api={makeApi()} />);
    const form = await openForm();
    expect(within(form).queryByTestId('news-feed-contact-missing')).toBeNull();
  });

  it('applies a host-and-path entry of the allowlist like the server (feedburner)', async () => {
    const api = makeApi({
      listNewsFeeds: vi.fn().mockResolvedValue(
        ok(
          payload({
            allowedDomains: ['cisa.gov', 'feeds.feedburner.com/TheHackersNews'],
          })
        )
      ),
    });
    render(<NewsFeedsAdmin api={api} />);
    const form = await openForm();
    fill(form, 'Hacker News', 'https://feeds.feedburner.com/Someone');
    tick(form);
    submit(form);
    expect(within(form).getByText(/このドメインは登録できません/)).toBeTruthy();
    expect(within(form).queryByTestId('news-feed-robots')).toBeNull();
    expect(api.createNewsFeed).not.toHaveBeenCalled();
    fill(form, 'Hacker News', 'https://feeds.feedburner.com/TheHackersNews');
    expect(
      within(form).getByTestId('news-feed-robots').getAttribute('href')
    ).toBe('https://feeds.feedburner.com/robots.txt');
    submit(form);
    await waitFor(() => expect(api.createNewsFeed).toHaveBeenCalledTimes(1));
  });

  it('closes on cancel without sending', async () => {
    const api = makeApi();
    render(<NewsFeedsAdmin api={api} />);
    const form = await openForm();
    fireEvent.click(within(form).getByRole('button', { name: 'やめる' }));
    expect(screen.queryByRole('form', { name: 'フィードを登録' })).toBeNull();
    expect(api.createNewsFeed).not.toHaveBeenCalled();
  });
});

describe('English', () => {
  it('has no Japanese text on the screen, the form or the results', async () => {
    const api = makeApi({
      listNewsFeeds: vi.fn().mockResolvedValue(
        ok(
          payload({
            feeds: [
              feed({
                lastFetchStatus: 'error',
                lastFetchError: 'http-status:404',
              }),
            ],
          })
        )
      ),
    });
    const { container } = render(<NewsFeedsAdmin api={api} />, 'en');
    await screen.findByText('CISA Advisories');
    fireEvent.click(screen.getByRole('button', { name: 'Register a feed' }));
    await screen.findByRole('form', { name: 'Register a feed' });
    expect(container.textContent).not.toMatch(JAPANESE);
    expect(container.textContent).toContain('Failed: HTTP 404');
  });
});

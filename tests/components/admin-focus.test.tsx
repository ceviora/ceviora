/**
 * The admin forms keep the keyboard focus while the request is out and give it back afterwards (WCAG 2.4.3, 3.3.1):
 * the submit buttons are aria-disabled (not disabled), a second submit is ignored, a failure is an alert.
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
import VendorsAdmin from '@/app/dashboard/admin/VendorsAdmin';
import IncidentForm from '@/app/dashboard/admin/IncidentForm';
import NewsFeedsAdmin from '@/app/dashboard/admin/NewsFeedsAdmin';
import type { AdminApi } from '@/app/dashboard/admin/api';
import type { AdminVendor } from '@/app/dashboard/admin/model';
import type {
  NewsFeedView,
  NewsFeedsApi,
  NewsFeedsPayload,
} from '@/app/dashboard/admin/news-feeds-api';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
const auth = { user: { role: 'SUPER_ADMIN' }, loading: false };
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => auth }));

const render = (ui: ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper('ja') });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => (resolve = res));
  return { promise, resolve };
}
const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const fail = (status: number, code?: string) => ({
  ok: false as const,
  status,
  code,
});

beforeEach(() => {
  auth.user = { role: 'SUPER_ADMIN' };
});
afterEach(cleanup);

const vendor: AdminVendor = {
  id: 'v-1',
  slug: 'acme',
  displayName: 'Acme',
  aliases: ['Acme Cloud'],
  domains: ['acme.example'],
  domainsValid: true,
  sources: [{ url: 'https://acme.example/feed.xml', kind: 'rss' }],
  revokePlaybook: [{ text: 'Rotate the keys' }],
  updatedAt: '2026-11-01T00:00:00.000Z',
};

function adminApi(over: Partial<AdminApi> = {}): AdminApi {
  return {
    listVendors: vi.fn().mockResolvedValue(ok([vendor])),
    createVendor: vi.fn().mockResolvedValue(ok({ id: 'v-new' })),
    updateVendor: vi.fn().mockResolvedValue(ok({ id: 'v-1' })),
    createIncident: vi
      .fn()
      .mockResolvedValue(ok({ id: 'i-1', willNotify: true })),
    osvStatus: vi.fn(),
    ...over,
  } as AdminApi;
}

describe('IncidentForm focus', () => {
  async function ready(api: AdminApi) {
    render(<IncidentForm api={api} />);
    await screen.findByLabelText('ベンダー');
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
  }
  const submit = () => screen.getByRole('button', { name: /登録/ });

  it('keeps the focus while sending, ignores a second submit, and an alert + the focus come back after a failure', async () => {
    const d = deferred<ReturnType<typeof fail>>();
    const api = adminApi({
      createIncident: vi.fn().mockReturnValue(d.promise),
    });
    await ready(api);
    submit().focus();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(submit()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(submit()).not.toBeDisabled();
    expect(document.activeElement).toBe(submit());
    fireEvent.click(submit());
    expect(api.createIncident).toHaveBeenCalledTimes(1);
    d.resolve(fail(500));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).not.toBe('')
    );
    await waitFor(() => expect(document.activeElement).toBe(submit()));
    expect(submit()).not.toHaveAttribute('aria-disabled');
  });

  it('when the form is replaced by the result, the result takes the focus', async () => {
    await ready(adminApi());
    submit().focus();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByText(/登録しました/))
    );
  });
});

describe('VendorForm focus', () => {
  it('Save keeps the focus while sending, and a failure is an alert with the focus on Save', async () => {
    const d = deferred<ReturnType<typeof fail>>();
    const api = adminApi({ updateVendor: vi.fn().mockReturnValue(d.promise) });
    render(<VendorsAdmin api={api} />);
    await screen.findByRole('list', { name: 'ベンダーの一覧' });
    fireEvent.click(screen.getByRole('button', { name: /編集/ }));
    const form = screen.getByRole('form', { name: 'ベンダーを編集: Acme' });
    fireEvent.change(within(form).getByLabelText('表示名'), {
      target: { value: 'Acme Inc' },
    });
    const save = () => within(form).getByRole('button', { name: /保存/ });
    save().focus();
    fireEvent.click(save());
    await waitFor(() =>
      expect(save()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(save()).not.toBeDisabled();
    expect(document.activeElement).toBe(save());
    fireEvent.click(save());
    expect(api.updateVendor).toHaveBeenCalledTimes(1);
    d.resolve(fail(404));
    await waitFor(() =>
      expect(within(form).getByRole('alert').textContent).not.toBe('')
    );
    await waitFor(() => expect(document.activeElement).toBe(save()));
  });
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
const payload = (n = 1): NewsFeedsPayload => ({
  allowedDomains: ['cisa.gov', 'schneier.com'],
  limit: 30,
  crawl: {
    userAgent: 'Ceviora-RSS/0.1.0 (+https://ops.example/contact)',
    intervalMinutes: 30,
    contactConfigured: true,
  },
  feeds: [feed(), ...(n > 1 ? [feed({ id: 'f-2', name: 'Second feed' })] : [])],
});
function feedsApi(over: Partial<NewsFeedsApi> = {}): NewsFeedsApi {
  return {
    listNewsFeeds: vi.fn().mockResolvedValue(ok(payload())),
    createNewsFeed: vi.fn().mockResolvedValue(ok(feed({ id: 'f-new' }))),
    updateNewsFeed: vi.fn().mockResolvedValue(ok(feed())),
    deleteNewsFeed: vi.fn().mockResolvedValue(ok(true as const)),
    ...over,
  } as NewsFeedsApi;
}

describe('NewsFeedForm focus', () => {
  it('the register button keeps the focus while sending; a failure is an alert and the focus is on the button', async () => {
    const d = deferred<ReturnType<typeof fail>>();
    const api = feedsApi({
      createNewsFeed: vi.fn().mockReturnValue(d.promise),
    });
    render(<NewsFeedsAdmin api={api} />);
    fireEvent.click(
      await screen.findByRole('button', { name: 'フィードを登録' })
    );
    const form = await screen.findByRole('form', { name: 'フィードを登録' });
    fireEvent.change(within(form).getByLabelText('名前'), {
      target: { value: 'Schneier' },
    });
    fireEvent.change(within(form).getByLabelText('フィードの URL'), {
      target: { value: 'https://www.schneier.com/feed/atom/' },
    });
    fireEvent.click(within(form).getByRole('checkbox'));
    const submit = () => within(form).getByRole('button', { name: /登録/ });
    submit().focus();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(submit()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(submit()).not.toBeDisabled();
    expect(document.activeElement).toBe(submit());
    fireEvent.click(submit());
    expect(api.createNewsFeed).toHaveBeenCalledTimes(1);
    d.resolve(fail(500));
    await waitFor(() =>
      expect(within(form).getByRole('alert').textContent).not.toBe('')
    );
    await waitFor(() => expect(document.activeElement).toBe(submit()));
  });
});

describe('NewsFeedRows focus', () => {
  it('Stop keeps the focus while the request is out; a failure is an alert and the focus is on the button', async () => {
    const d = deferred<ReturnType<typeof fail>>();
    const api = feedsApi({
      updateNewsFeed: vi.fn().mockReturnValue(d.promise),
    });
    render(<NewsFeedsAdmin api={api} />);
    const stop = async () => screen.findByRole('button', { name: /^停止/ });
    (await stop()).focus();
    fireEvent.click(await stop());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^停止/ })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
    );
    const button = screen.getByRole('button', { name: /^停止/ });
    expect(button).not.toBeDisabled();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(api.updateNewsFeed).toHaveBeenCalledTimes(1);
    d.resolve(fail(500));
    expect((await screen.findByRole('alert')).textContent).toContain(
      '操作できませんでした'
    );
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it("a failed unregister puts the focus on the feed's Unregister button (the confirmation is gone)", async () => {
    const api = feedsApi({
      deleteNewsFeed: vi.fn().mockResolvedValue(fail(500)),
    });
    render(<NewsFeedsAdmin api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /^登録を解除/ }));
    const yes = screen.getByRole('button', { name: '解除する' });
    yes.focus();
    fireEvent.click(yes);
    expect((await screen.findByRole('alert')).textContent).toContain(
      '操作できませんでした'
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: /^登録を解除/ })
      )
    );
  });
});

describe('status text focus comes after it is rendered', () => {
  it('a registered feed: the status takes the focus only once it has its text (it is display:none while empty)', async () => {
    const seen: string[] = [];
    const original = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (this: HTMLElement, ...a) {
      if (this.getAttribute('role') === 'status')
        seen.push(this.textContent ?? '');
      return original.apply(this, a);
    };
    try {
      render(<NewsFeedsAdmin api={feedsApi()} />);
      fireEvent.click(
        await screen.findByRole('button', { name: 'フィードを登録' })
      );
      const form = await screen.findByRole('form', { name: 'フィードを登録' });
      fireEvent.change(within(form).getByLabelText('名前'), {
        target: { value: 'Schneier' },
      });
      fireEvent.change(within(form).getByLabelText('フィードの URL'), {
        target: { value: 'https://www.schneier.com/feed/atom/' },
      });
      fireEvent.click(within(form).getByRole('checkbox'));
      fireEvent.click(within(form).getByRole('button', { name: /登録/ }));
      await screen.findByText(/登録しました: Schneier/);
      await waitFor(() =>
        expect(document.activeElement?.getAttribute('role')).toBe('status')
      );
      expect(seen.at(-1)).toContain('Schneier');
      expect(seen.every(text => text !== '')).toBe(true);
    } finally {
      HTMLElement.prototype.focus = original;
    }
  });

  it('a saved vendor: the status takes the focus with its text', async () => {
    const seen: string[] = [];
    const original = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (this: HTMLElement, ...a) {
      if (this.getAttribute('role') === 'status')
        seen.push(this.textContent ?? '');
      return original.apply(this, a);
    };
    try {
      render(<VendorsAdmin api={adminApi()} />);
      await screen.findByRole('list', { name: 'ベンダーの一覧' });
      fireEvent.click(screen.getByRole('button', { name: /編集/ }));
      const form = screen.getByRole('form', { name: 'ベンダーを編集: Acme' });
      fireEvent.change(within(form).getByLabelText('表示名'), {
        target: { value: 'Acme Inc' },
      });
      fireEvent.click(within(form).getByRole('button', { name: /保存/ }));
      await waitFor(() =>
        expect(document.activeElement?.getAttribute('role')).toBe('status')
      );
      expect(seen.at(-1)).not.toBe('');
    } finally {
      HTMLElement.prototype.focus = original;
    }
  });
});

describe('the unregister confirmation keeps the focus', () => {
  it('Unregister moves the focus into the confirmation (No), and No sends it back to Unregister', async () => {
    render(<NewsFeedsAdmin api={feedsApi()} />);
    const unregister = await screen.findByRole('button', {
      name: /^登録を解除/,
    });
    unregister.focus();
    fireEvent.click(unregister);
    const no = await screen.findByRole('button', { name: 'やめる' });
    await waitFor(() => expect(document.activeElement).toBe(no));
    fireEvent.click(no);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: /^登録を解除/ })
      )
    );
  });

  it('the confirmation stays open and keeps the focus on Yes while the request is out', async () => {
    const d = deferred<ReturnType<typeof fail>>();
    const api = feedsApi({
      deleteNewsFeed: vi.fn().mockReturnValue(d.promise),
    });
    render(<NewsFeedsAdmin api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /^登録を解除/ }));
    const yes = await screen.findByRole('button', { name: '解除する' });
    yes.focus();
    fireEvent.click(yes);
    await waitFor(() => expect(yes).toHaveAttribute('aria-disabled', 'true'));
    expect(yes.isConnected).toBe(true);
    expect(document.activeElement).toBe(yes);
    d.resolve(fail(500));
    await screen.findByRole('alert');
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: /^登録を解除/ })
      )
    );
  });

  it('"Cancel" does nothing while the request is out: the confirmation stays open', async () => {
    const d = deferred<ReturnType<typeof fail>>();
    const api = feedsApi({
      deleteNewsFeed: vi.fn().mockReturnValue(d.promise),
    });
    render(<NewsFeedsAdmin api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /^登録を解除/ }));
    const yes = await screen.findByRole('button', { name: '解除する' });
    fireEvent.click(yes);
    await waitFor(() => expect(yes).toHaveAttribute('aria-disabled', 'true'));
    const no = screen.getByRole('button', { name: 'やめる' });
    expect(no).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(no);
    expect(
      screen.getByRole('button', { name: '解除する' })
    ).toBeInTheDocument();
    d.resolve(fail(500));
    await screen.findByRole('alert');
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: '解除する' })
      ).not.toBeInTheDocument()
    );
  });

  it("while a request is out for one feed, another feed's Unregister does nothing and the first question stays open", async () => {
    const d = deferred<ReturnType<typeof fail>>();
    const api = feedsApi({
      listNewsFeeds: vi.fn().mockResolvedValue(ok(payload(2))),
      deleteNewsFeed: vi.fn().mockReturnValue(d.promise),
    });
    render(<NewsFeedsAdmin api={api} />);
    const unregisters = await screen.findAllByRole('button', {
      name: /^登録を解除/,
    });
    fireEvent.click(unregisters[0]!);
    const yes = await screen.findByRole('button', { name: '解除する' });
    fireEvent.click(yes);
    await waitFor(() => expect(yes).toHaveAttribute('aria-disabled', 'true'));
    const other = screen.getByRole('button', {
      name: /^登録を解除.*Second feed/,
    });
    expect(other).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(other);
    expect(screen.getAllByRole('button', { name: '解除する' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: '解除する' })).toBe(yes);
    d.resolve(fail(500));
    await screen.findByRole('alert');
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '解除する' })).toBeNull()
    );
  });
});

describe('the result is told by the live region only when the focus did not land on it', () => {
  async function fillIncident(api: AdminApi) {
    render(
      <>
        <button type="button">outside</button>
        <IncidentForm api={api} />
      </>
    );
    await screen.findByLabelText('ベンダー');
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
  }
  const live = () => screen.getByRole('status');
  const submit = () => screen.getByRole('button', { name: /登録/ });

  it('the focus was moved to something that stays: the live region says it', async () => {
    const d = deferred<ReturnType<typeof ok>>();
    await fillIncident(
      adminApi({ createIncident: vi.fn().mockReturnValue(d.promise) })
    );
    submit().focus();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(submit()).toHaveAttribute('aria-disabled', 'true')
    );
    screen.getByRole('button', { name: 'outside' }).focus();
    d.resolve(ok({ id: 'i-1', willNotify: true }));
    await waitFor(() => expect(live().textContent).toMatch(/登録しました/));
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'outside' })
    );
  });

  it('the focus was moved into the form, which the result replaces: the focus lands on the result and the live region stays empty', async () => {
    const d = deferred<ReturnType<typeof ok>>();
    await fillIncident(
      adminApi({ createIncident: vi.fn().mockReturnValue(d.promise) })
    );
    submit().focus();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(submit()).toHaveAttribute('aria-disabled', 'true')
    );
    screen.getByLabelText('タイトル').focus();
    d.resolve(ok({ id: 'i-1', willNotify: true }));
    await waitFor(() =>
      expect(document.activeElement?.textContent).toMatch(/登録しました/)
    );
    await new Promise(r => setTimeout(r, 600));
    expect(live().textContent).toBe('');
  });

  it('the focus stayed on the button: the focus tells it and the live region stays empty', async () => {
    await fillIncident(adminApi());
    submit().focus();
    fireEvent.click(submit());
    await screen.findAllByText(/登録しました/);
    await waitFor(() =>
      expect(document.activeElement?.textContent).toMatch(/登録しました/)
    );
    await new Promise(r => setTimeout(r, 600));
    expect(live().textContent).toBe('');
  });
});

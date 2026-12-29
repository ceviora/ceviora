/**
 * Admin screens: the entry rows by role, the role gate, the vendor catalog editor (validation, server errors by field
 * and for the form), the manual incident form (suspected only), and the OSV status.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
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
import VendorsAdmin from '@/app/dashboard/admin/VendorsAdmin';
import IncidentForm from '@/app/dashboard/admin/IncidentForm';
import OsvStatusView from '@/app/dashboard/admin/OsvStatusView';
import type { AdminApi } from '@/app/dashboard/admin/api';
import type { AdminVendor, OsvStatus } from '@/app/dashboard/admin/model';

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

/** An always-present live region is empty until something is said: wait for its text */
const filledAlert = async (scope: HTMLElement = document.body) => {
  await waitFor(() =>
    expect(within(scope).getByRole('alert').textContent).not.toBe('')
  );
  return within(scope).getByRole('alert');
};

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const fail = (status: number, code?: string) => ({
  ok: false as const,
  status,
  code,
});

const vendor = (over: Partial<AdminVendor> = {}): AdminVendor => ({
  id: 'v-1',
  slug: 'acme',
  displayName: 'Acme',
  aliases: ['Acme Cloud'],
  domains: ['acme.example'],
  domainsValid: true,
  sources: [{ url: 'https://acme.example/feed.xml', kind: 'rss' }],
  revokePlaybook: [
    { text: 'Rotate the keys', url: 'https://acme.example/keys' },
  ],
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...over,
});

function makeApi(over: Partial<AdminApi> = {}): AdminApi {
  return {
    listVendors: vi.fn().mockResolvedValue(ok([vendor()])),
    createVendor: vi.fn().mockResolvedValue(ok({ id: 'v-new' })),
    updateVendor: vi.fn().mockResolvedValue(ok({ id: 'v-1' })),
    createIncident: vi
      .fn()
      .mockResolvedValue(ok({ id: 'i-1', willNotify: true })),
    osvStatus: vi
      .fn()
      .mockResolvedValue(
        ok({ staleAfterMs: 7_200_000, ecosystems: [], runs: [] })
      ),
    ...over,
  };
}

beforeEach(() => {
  auth.user = { role: 'SUPER_ADMIN' };
  auth.loading = false;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('entry page', () => {
  it('SUPER_ADMIN: catalog, incident and OSV rows', () => {
    render(<AdminPage />);
    for (const name of ['ベンダーカタログ', '事案の登録', 'OSV の同期の状態'])
      expect(screen.getByRole('link', { name: new RegExp(name) })).toBeTruthy();
    expect(
      screen
        .getByRole('link', { name: /ベンダーカタログ/ })
        .getAttribute('href')
    ).toBe('/dashboard/admin/vendors');
    expect(
      screen.getByRole('link', { name: /事案の登録/ }).getAttribute('href')
    ).toBe('/dashboard/admin/vendor-incidents/new');
  });

  it('ADMIN: no catalog and no incident row, but OSV', () => {
    auth.user = { role: 'ADMIN' };
    render(<AdminPage />);
    expect(screen.queryByRole('link', { name: /ベンダーカタログ/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /事案の登録/ })).toBeNull();
    expect(screen.getByRole('link', { name: /OSV の同期の状態/ })).toBeTruthy();
  });

  it('a role below ADMIN sees the refusal', () => {
    auth.user = { role: 'USER' };
    render(<AdminPage />);
    expect(screen.getByRole('alert').textContent).toBe(
      'この画面を見る権限がありません'
    );
  });
});

describe('role gate', () => {
  it.each([
    ['catalog', (api: AdminApi) => <VendorsAdmin api={api} />],
    ['incident', (api: AdminApi) => <IncidentForm api={api} />],
  ])('%s: ADMIN is refused and nothing is fetched', (_name, ui) => {
    auth.user = { role: 'ADMIN' };
    const api = makeApi();
    render(ui(api));
    expect(screen.getByRole('alert').textContent).toBe(
      'この画面を見る権限がありません'
    );
    expect(api.listVendors).not.toHaveBeenCalled();
  });

  it('OSV: USER is refused, ADMIN is allowed', async () => {
    auth.user = { role: 'USER' };
    const api = makeApi();
    const first = render(<OsvStatusView api={api} />);
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(api.osvStatus).not.toHaveBeenCalled();
    first.unmount();

    auth.user = { role: 'ADMIN' };
    render(<OsvStatusView api={api} />);
    await waitFor(() => expect(api.osvStatus).toHaveBeenCalled());
  });

  it('shows loading while the session is read', () => {
    auth.loading = true;
    auth.user = null;
    render(<VendorsAdmin api={makeApi()} />);
    expect(screen.getByRole('status').textContent).toBe('読み込み中…');
  });
});

describe('vendor catalog editor', () => {
  it('lists the catalog and flags a row whose Json column did not pass', async () => {
    const api = makeApi({
      listVendors: vi
        .fn()
        .mockResolvedValue(
          ok([
            vendor(),
            vendor({ id: 'v-2', displayName: 'Bad', sources: null }),
          ])
        ),
    });
    render(<VendorsAdmin api={api} />);
    const list = await screen.findByRole('list', { name: 'ベンダーの一覧' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(
      within(list).getByText(
        /取得元 が検証を通りません|取得元.*検証を通りません/
      )
    ).toBeTruthy();
  });

  it('shows a retry when loading fails', async () => {
    const listVendors = vi
      .fn()
      .mockResolvedValueOnce(fail(500))
      .mockResolvedValueOnce(ok([]));
    render(<VendorsAdmin api={makeApi({ listVendors })} />);
    fireEvent.click(await screen.findByRole('button', { name: '再試行' }));
    expect(await screen.findByText('まだベンダーがありません。')).toBeTruthy();
  });

  async function openCreate(api: AdminApi) {
    render(<VendorsAdmin api={api} />);
    await screen.findByRole('list', { name: 'ベンダーの一覧' });
    fireEvent.click(screen.getByRole('button', { name: 'ベンダーを作成' }));
    return screen.getByRole('form', { name: 'ベンダーを作成' });
  }

  it('validates the required fields without calling the API, and focuses the first one', async () => {
    const api = makeApi();
    const form = await openCreate(api);
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    const slug = within(form).getByLabelText('スラッグ');
    expect(slug.getAttribute('aria-invalid')).toBe('true');
    expect(slug.getAttribute('aria-describedby')).toContain('slug-err');
    expect(within(form).getByText('スラッグを入力してください。')).toBeTruthy();
    expect(within(form).getByText('表示名を入力してください。')).toBeTruthy();
    expect(
      within(form).getByText('別名を 1 件以上入力してください。')
    ).toBeTruthy();
    expect(
      within(form).getByText('ドメインを 1 件以上入力してください。')
    ).toBeTruthy();
    expect(document.activeElement).toBe(slug);
    expect(api.createVendor).not.toHaveBeenCalled();
  });

  it('rejects a slug that is not lowercase-with-hyphens, and an empty source row', async () => {
    const api = makeApi();
    const form = await openCreate(api);
    fireEvent.change(within(form).getByLabelText('スラッグ'), {
      target: { value: 'Bad Slug' },
    });
    fireEvent.change(within(form).getByLabelText('表示名'), {
      target: { value: 'X' },
    });
    fireEvent.change(within(form).getByLabelText(/別名/), {
      target: { value: 'X' },
    });
    fireEvent.change(within(form).getByLabelText(/ドメイン/), {
      target: { value: 'x.example' },
    });
    fireEvent.click(within(form).getByRole('button', { name: '取得元を追加' }));
    fireEvent.click(within(form).getByRole('button', { name: '手順を追加' }));
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    expect(
      within(form).getByText(
        'スラッグは小文字の英数字とハイフンだけにしてください。'
      )
    ).toBeTruthy();
    expect(
      within(form).getByText('取得元 1 の URL を入力してください。')
    ).toBeTruthy();
    expect(
      within(form).getByText('手順 1 の文章を入力してください。')
    ).toBeTruthy();
    expect(api.createVendor).not.toHaveBeenCalled();
  });

  function fillValid(form: HTMLElement) {
    fireEvent.change(within(form).getByLabelText('スラッグ'), {
      target: { value: 'newco' },
    });
    fireEvent.change(within(form).getByLabelText('表示名'), {
      target: { value: ' NewCo ' },
    });
    fireEvent.change(within(form).getByLabelText(/別名/), {
      target: { value: 'NewCo\n\n  New Co  \n' },
    });
    fireEvent.change(within(form).getByLabelText(/ドメイン/), {
      target: { value: 'newco.example\r\nnewco.test' },
    });
    fireEvent.click(within(form).getByRole('button', { name: '取得元を追加' }));
    fireEvent.change(within(form).getByLabelText('URL 1'), {
      target: { value: ' https://newco.example/feed.xml ' },
    });
    fireEvent.change(within(form).getByLabelText('種類 1'), {
      target: { value: 'atom' },
    });
    fireEvent.click(within(form).getByRole('button', { name: '手順を追加' }));
    fireEvent.change(within(form).getByLabelText('手順 1'), {
      target: { value: 'Rotate' },
    });
  }

  it('creates with lines split into lists, then reloads and says it saved', async () => {
    const listVendors = vi
      .fn()
      .mockResolvedValueOnce(ok([]))
      .mockResolvedValueOnce(ok([vendor({ displayName: 'NewCo' })]));
    const api = makeApi({ listVendors });
    render(<VendorsAdmin api={api} />);
    await screen.findByText('まだベンダーがありません。');
    fireEvent.click(screen.getByRole('button', { name: 'ベンダーを作成' }));
    const form = screen.getByRole('form', { name: 'ベンダーを作成' });
    fillValid(form);
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await screen.findByText('「NewCo」を保存しました。');
    expect(api.createVendor).toHaveBeenCalledWith({
      slug: 'newco',
      displayName: 'NewCo',
      aliases: ['NewCo', 'New Co'],
      domains: ['newco.example', 'newco.test'],
      sources: [{ url: 'https://newco.example/feed.xml', kind: 'atom' }],
      revokePlaybook: [{ text: 'Rotate' }],
    });
    // The saved notice is shown before the list reloads, so wait for the reload.
    await waitFor(() => expect(listVendors).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
  });

  it('409 is an error on the slug field', async () => {
    const api = makeApi({
      createVendor: vi.fn().mockResolvedValue(fail(409, 'SLUG_TAKEN')),
    });
    const form = await openCreate(api);
    fillValid(form);
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    const message =
      await within(form).findByText('このスラッグは既に使われています。');
    expect(message.id).toBeTruthy();
    expect(
      within(form).getByLabelText('スラッグ').getAttribute('aria-invalid')
    ).toBe('true');
  });

  it.each([
    [400, '入力が受け付けられませんでした'],
    [403, 'この操作をする権限がありません。'],
    [429, '操作が多すぎます'],
    [500, '保存できませんでした'],
    [0, '保存できませんでした'],
  ])('status %i is a form-level alert', async (status, text) => {
    const api = makeApi({
      createVendor: vi.fn().mockResolvedValue(fail(status)),
    });
    const form = await openCreate(api);
    fillValid(form);
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    const alert = await filledAlert(form);
    expect(alert.textContent).toContain(text);
    // the form stays open with what was typed
    expect(
      (within(form).getByLabelText('スラッグ') as HTMLInputElement).value
    ).toBe('newco');
  });

  it('editing: no slug field, sends only the changed fields, and 404 is a form error', async () => {
    const api = makeApi({
      updateVendor: vi.fn().mockResolvedValue(fail(404)),
    });
    render(<VendorsAdmin api={api} />);
    await screen.findByRole('list', { name: 'ベンダーの一覧' });
    fireEvent.click(screen.getByRole('button', { name: /編集/ }));
    const form = screen.getByRole('form', { name: 'ベンダーを編集: Acme' });
    expect(within(form).queryByLabelText('スラッグ')).toBeNull();
    fireEvent.change(within(form).getByLabelText('表示名'), {
      target: { value: 'Acme Inc' },
    });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    expect((await filledAlert(form)).textContent).toContain(
      'このベンダーは見つかりません'
    );
    // only the field that changed is sent
    expect(api.updateVendor).toHaveBeenCalledWith('v-1', {
      displayName: 'Acme Inc',
    });
  });

  it('editing a fail-closed row starts those lists empty and says so', async () => {
    const api = makeApi({
      listVendors: vi
        .fn()
        .mockResolvedValue(
          ok([vendor({ sources: null, revokePlaybook: null })])
        ),
    });
    render(<VendorsAdmin api={api} />);
    await screen.findByRole('list', { name: 'ベンダーの一覧' });
    fireEvent.click(screen.getByRole('button', { name: /編集/ }));
    const form = screen.getByRole('form');
    expect(within(form).getByText(/取得元 \/ 無効化の手順/)).toBeTruthy();
    expect(within(form).queryByLabelText('URL 1')).toBeNull();
    // nothing else changed, but a null column is always sent (an empty list is its corrected value)
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(api.updateVendor).toHaveBeenCalledWith('v-1', {
        sources: [],
        revokePlaybook: [],
      })
    );
  });

  it('editing with no change sends nothing and says so', async () => {
    const api = makeApi();
    render(<VendorsAdmin api={api} />);
    await screen.findByRole('list', { name: 'ベンダーの一覧' });
    fireEvent.click(screen.getByRole('button', { name: /編集/ }));
    const form = screen.getByRole('form');
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await within(form).findByText('変更された欄がありません。');
    expect(api.updateVendor).not.toHaveBeenCalled();
  });

  it('a stored domain list that is not valid is warned about', async () => {
    const api = makeApi({
      listVendors: vi.fn().mockResolvedValue(
        ok([
          vendor({
            domainsValid: false,
            sources: null,
            revokePlaybook: null,
          }),
        ])
      ),
    });
    render(<VendorsAdmin api={api} />);
    const list = await screen.findByRole('list', { name: 'ベンダーの一覧' });
    expect(
      within(list).getByText(/ドメイン \/ 取得元 \/ 無効化の手順/)
    ).toBeTruthy();
  });

  it('checks the alias length and count', async () => {
    const api = makeApi();
    const form = await openCreate(api);
    fillValid(form);
    fireEvent.change(within(form).getByLabelText(/別名/), {
      target: { value: 'ok\nx' },
    });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    expect(
      within(form).getByText('別名は 2 文字以上にしてください（2 行目）。')
    ).toBeTruthy();
    fireEvent.change(within(form).getByLabelText(/別名/), {
      target: { value: 'a'.repeat(121) },
    });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    expect(
      within(form).getByText('別名は 120 文字までにしてください（1 行目）。')
    ).toBeTruthy();
    fireEvent.change(within(form).getByLabelText(/別名/), {
      target: {
        value: Array.from({ length: 21 }, (_, i) => `a${i}`).join('\n'),
      },
    });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    expect(within(form).getByText('別名は 20 件までです。')).toBeTruthy();
    fireEvent.change(within(form).getByLabelText(/ドメイン/), {
      target: {
        value: Array.from({ length: 21 }, (_, i) => `d${i}.example`).join('\n'),
      },
    });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    expect(within(form).getByText('ドメインは 20 件までです。')).toBeTruthy();
    expect(api.createVendor).not.toHaveBeenCalled();
  });

  it('rows: add stops at the limit, remove moves the focus to the add button, a step URL is sent', async () => {
    const api = makeApi();
    const form = await openCreate(api);
    fillValid(form);
    const addSource = within(form).getByRole('button', {
      name: '取得元を追加',
    }) as HTMLButtonElement;
    for (let i = 0; i < 4; i += 1) fireEvent.click(addSource);
    expect(within(form).getAllByLabelText(/^URL \d$/)).toHaveLength(5);
    expect(addSource.disabled).toBe(true);
    fireEvent.click(
      within(form).getByRole('button', { name: '取得元 5 を削除' })
    );
    await waitFor(() => expect(document.activeElement).toBe(addSource));
    expect(addSource.disabled).toBe(false);
    // the empty rows are refused and the first is focused through its group
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    expect(
      within(form).getByText('取得元 2 の URL を入力してください。')
    ).toBeTruthy();
    expect(
      within(form).getByLabelText('URL 2').getAttribute('aria-invalid')
    ).toBe('true');
    for (let i = 4; i >= 2; i -= 1)
      fireEvent.click(
        within(form).getByRole('button', { name: `取得元 ${i} を削除` })
      );

    // steps: the URL is sent, an empty one is not; the add button stops at 20
    const addStep = within(form).getByRole('button', {
      name: '手順を追加',
    }) as HTMLButtonElement;
    fireEvent.click(addStep);
    fireEvent.change(within(form).getByLabelText('URL（省略可） 2'), {
      target: { value: ' https://newco.example/keys ' },
    });
    fireEvent.change(within(form).getByLabelText('手順 2'), {
      target: { value: 'Revoke' },
    });
    fireEvent.click(
      within(form).getByRole('button', { name: '手順 2 を削除' })
    );
    fireEvent.click(addStep);
    fireEvent.change(within(form).getByLabelText('URL（省略可） 2'), {
      target: { value: ' https://newco.example/keys ' },
    });
    fireEvent.change(within(form).getByLabelText('手順 2'), {
      target: { value: 'Revoke' },
    });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.createVendor).toHaveBeenCalled());
    expect(
      (api.createVendor as ReturnType<typeof vi.fn>).mock.calls[0]![0]
        .revokePlaybook
    ).toEqual([
      { text: 'Rotate' },
      { text: 'Revoke', url: 'https://newco.example/keys' },
    ]);
  });

  it('steps stop at 20', async () => {
    const form = await openCreate(makeApi());
    const addStep = within(form).getByRole('button', {
      name: '手順を追加',
    }) as HTMLButtonElement;
    for (let i = 0; i < 20; i += 1) fireEvent.click(addStep);
    expect(addStep.disabled).toBe(true);
  });

  it('focuses the first invalid field of each kind', async () => {
    const form = await openCreate(makeApi());
    const submit = () =>
      fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    const set = (label: string | RegExp, value: string) =>
      fireEvent.change(within(form).getByLabelText(label), {
        target: { value },
      });
    submit();
    expect(document.activeElement).toBe(
      within(form).getByLabelText('スラッグ')
    );
    set('スラッグ', 'ok');
    submit();
    expect(document.activeElement).toBe(within(form).getByLabelText('表示名'));
    set('表示名', 'N');
    submit();
    expect(document.activeElement).toBe(within(form).getByLabelText(/別名/));
    set(/別名/, 'NN');
    submit();
    expect(document.activeElement).toBe(
      within(form).getByLabelText(/ドメイン/)
    );
    set(/ドメイン/, 'n.example');
    fireEvent.click(within(form).getByRole('button', { name: '取得元を追加' }));
    submit();
    expect(document.activeElement).toBe(
      within(form).getByRole('group', { name: '取得元' })
    );
    fireEvent.click(
      within(form).getByRole('button', { name: '取得元 1 を削除' })
    );
    fireEvent.click(within(form).getByRole('button', { name: '手順を追加' }));
    submit();
    expect(document.activeElement).toBe(
      within(form).getByRole('group', { name: '無効化の手順' })
    );
  });

  it('after a save the saved message takes the focus', async () => {
    const api = makeApi();
    render(<VendorsAdmin api={api} />);
    await screen.findByRole('list', { name: 'ベンダーの一覧' });
    fireEvent.click(screen.getByRole('button', { name: /編集/ }));
    const form = screen.getByRole('form');
    fireEvent.change(within(form).getByLabelText('表示名'), {
      target: { value: 'Acme 2' },
    });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    const status = await screen.findByText('「Acme 2」を保存しました。');
    await waitFor(() => expect(document.activeElement).toBe(status));
  });

  it('cancel closes the form without calling the API', async () => {
    const api = makeApi();
    const form = await openCreate(api);
    fireEvent.click(within(form).getByRole('button', { name: 'キャンセル' }));
    expect(screen.queryByRole('form')).toBeNull();
    expect(api.createVendor).not.toHaveBeenCalled();
  });
});

describe('manual incident form', () => {
  async function ready(api = makeApi()) {
    render(<IncidentForm api={api} />);
    await screen.findByLabelText('ベンダー');
    return api;
  }
  const fill = (
    over: Partial<Record<'vendor' | 'title' | 'url' | 'at', string>> = {}
  ) => {
    fireEvent.change(screen.getByLabelText('ベンダー'), {
      target: { value: over.vendor ?? 'v-1' },
    });
    fireEvent.change(screen.getByLabelText('タイトル'), {
      target: { value: over.title ?? ' Key leak ' },
    });
    fireEvent.change(screen.getByLabelText('出典の URL'), {
      target: { value: over.url ?? 'https://acme.example/post' },
    });
    fireEvent.change(screen.getByLabelText('公開日時'), {
      target: { value: over.at ?? '2026-11-01T09:30' },
    });
  };

  it('confirmed cannot be chosen: the field is disabled and the reason is shown', async () => {
    await ready();
    const confidence = screen.getByLabelText('確度') as HTMLSelectElement;
    expect(confidence.disabled).toBe(true);
    expect(confidence.value).toBe('suspected');
    expect(
      screen.getByText(
        '確認済みとしての手動登録は、2 人目の承認か遅延を決めるまで受け付けていません。'
      )
    ).toBeTruthy();
    expect(within(confidence).queryByText(/確認済み/)).toBeNull();
  });

  it('validates the fields', async () => {
    const api = await ready();
    fireEvent.click(screen.getByRole('button', { name: '疑いとして登録' }));
    for (const text of [
      'ベンダーを選んでください。',
      'タイトルを入力してください。',
      '出典の URL を入力してください。',
      '公開日時を入力してください。',
    ])
      expect(screen.getByText(text)).toBeTruthy();
    fill({ url: 'http://acme.example/post', title: 'あ'.repeat(301) });
    fireEvent.click(screen.getByRole('button', { name: '疑いとして登録' }));
    expect(
      screen.getByText(
        '出典は https の URL にしてください（ユーザー名やパスワードを含めないでください）。'
      )
    ).toBeTruthy();
    expect(
      screen.getByText('タイトルは 300 文字までにしてください。')
    ).toBeTruthy();
    expect(api.createIncident).not.toHaveBeenCalled();
  });

  it('registers a suspected incident with an ISO time and offers another', async () => {
    const api = await ready();
    fill();
    fireEvent.click(screen.getByRole('button', { name: '疑いとして登録' }));
    await screen.findByText(
      '「Key leak」を疑いとして登録しました。通知されます（ジョブは 30 分ごとに実行されます）。'
    );
    expect(api.createIncident).toHaveBeenCalledWith({
      vendorId: 'v-1',
      title: 'Key leak',
      sourceUrl: 'https://acme.example/post',
      publishedAt: new Date('2026-11-01T09:30').toISOString(),
      confidence: 'suspected',
    });
    fireEvent.click(screen.getByRole('button', { name: '続けて登録' }));
    expect((screen.getByLabelText('タイトル') as HTMLInputElement).value).toBe(
      ''
    );
  });

  it('refuses a source URL with credentials, and a future publication time', async () => {
    const api = await ready();
    fill({
      url: 'https://user:pass@acme.example/post',
      at: '2099-01-01T00:00',
    });
    fireEvent.click(screen.getByRole('button', { name: '疑いとして登録' }));
    expect(
      screen.getByText(
        '出典は https の URL にしてください（ユーザー名やパスワードを含めないでください）。'
      )
    ).toBeTruthy();
    expect(screen.getByText('公開日時を未来にはできません。')).toBeTruthy();
    expect(api.createIncident).not.toHaveBeenCalled();
    // the hint no longer claims a domain restriction the server does not have
    expect(
      screen.getByText(
        'https の URL。ユーザー名やパスワードを含まないものにしてください。'
      )
    ).toBeTruthy();
  });

  it('says whether teams will be notified, by what the server answered', async () => {
    const api = await ready(
      makeApi({
        createIncident: vi
          .fn()
          .mockResolvedValue(ok({ id: 'i-1', willNotify: false })),
      })
    );
    fill({ at: '2026-01-01T00:00' });
    fireEvent.click(screen.getByRole('button', { name: '疑いとして登録' }));
    await screen.findByText(
      '「Key leak」を疑いとして登録しました。保存のみで、通知されません（公開日が 14 日より前です）。'
    );
  });

  it.each([
    [422, 'CONFIRMED_NOT_ALLOWED', '確認済みとしての手動登録は'],
    [400, undefined, '入力が受け付けられませんでした'],
    [404, undefined, 'このベンダーは見つかりません'],
    [403, undefined, '権限がありません'],
    [429, undefined, '操作が多すぎます'],
    [500, undefined, '登録できませんでした'],
  ])('status %i is a form alert', async (status, code, text) => {
    const api = await ready(
      makeApi({ createIncident: vi.fn().mockResolvedValue(fail(status, code)) })
    );
    fill();
    fireEvent.click(screen.getByRole('button', { name: '疑いとして登録' }));
    expect((await filledAlert()).textContent).toContain(text);
    expect(api.createIncident).toHaveBeenCalledTimes(1);
  });

  it('says so when the catalog is empty', async () => {
    render(
      <IncidentForm
        api={makeApi({ listVendors: vi.fn().mockResolvedValue(ok([])) })}
      />
    );
    expect(
      await screen.findByText(/カタログにベンダーがありません/)
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: '疑いとして登録' })).toBeNull();
  });
});

describe('OSV status', () => {
  const status: OsvStatus = {
    staleAfterMs: 7_200_000,
    ecosystems: [
      {
        ecosystem: 'npm',
        dataSyncedAt: '2026-11-13T00:00:00.000Z',
        stale: true,
      },
      { ecosystem: 'PyPI', dataSyncedAt: null, stale: true },
    ],
    runs: [
      {
        id: 'r-1',
        ecosystem: 'npm',
        status: 'failed',
        startedAt: '2026-11-13T02:00:00.000Z',
        finishedAt: '2026-11-13T02:01:00.000Z',
        advisoryCount: 0,
        skippedCount: 0,
        error: 'HTTP 503',
        errorRedacted: false,
        rematchedAt: null,
      },
      {
        id: 'r-2',
        ecosystem: 'npm',
        status: 'succeeded',
        startedAt: '2026-11-13T00:00:00.000Z',
        finishedAt: '2026-11-13T00:05:00.000Z',
        advisoryCount: 42,
        skippedCount: 3,
        error: null,
        errorRedacted: false,
        rematchedAt: '2026-11-13T00:10:00.000Z',
      },
      {
        id: 'r-3',
        ecosystem: 'npm',
        status: 'weird',
        startedAt: '2026-11-12T00:00:00.000Z',
        finishedAt: null,
        advisoryCount: 0,
        skippedCount: 0,
        error: null,
        errorRedacted: true,
        rematchedAt: null,
      },
    ],
  };
  const now = () => new Date('2026-11-13T03:00:00.000Z').getTime();

  it('shows the freshness, the badges, the counts and the failure reason', async () => {
    auth.user = { role: 'ADMIN' };
    const api = makeApi({ osvStatus: vi.fn().mockResolvedValue(ok(status)) });
    render(<OsvStatusView api={api} now={now} />);
    expect(await screen.findByText(/3 時間前/)).toBeTruthy();
    expect(screen.getByText('成功した同期がまだありません')).toBeTruthy();
    const table = screen.getByRole('table');
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(4);
    expect(within(rows[1]!).getByText('失敗')).toBeTruthy();
    expect(within(rows[1]!).getByText('HTTP 503')).toBeTruthy();
    // re-match: pending for a failed run without it, done for one with it
    expect(within(rows[1]!).getByText('待ち')).toBeTruthy();
    expect(within(rows[2]!).getByText('済み')).toBeTruthy();
    // an error text that is not a known one is replaced by the fixed sentence
    expect(
      within(rows[3]!).getByText('同期に失敗しました（詳細はサーバーのログ）')
    ).toBeTruthy();
    // npm is 3 h old against a 2 h limit: a danger badge and the note; PyPI never succeeded
    expect(screen.getByText('古い')).toBeTruthy();
    expect(screen.getByText('未同期')).toBeTruthy();
    expect(screen.getByText(/2 時間を超えています/)).toBeTruthy();
    expect(within(rows[2]!).getByText('成功')).toBeTruthy();
    expect(within(rows[2]!).getByText('42')).toBeTruthy();
    expect(within(rows[2]!).getByText('3')).toBeTruthy();
    // an unknown status does not break the row, and a run that has not finished shows a dash
    expect(within(rows[3]!).getByText('不明')).toBeTruthy();
    expect(within(rows[3]!).getByText('—')).toBeTruthy();
  });

  it('empty and failed loads', async () => {
    const osvStatus = vi
      .fn()
      .mockResolvedValueOnce(fail(500))
      .mockResolvedValueOnce(ok({ ecosystems: [], runs: [] }));
    render(<OsvStatusView api={makeApi({ osvStatus })} now={now} />);
    fireEvent.click(await screen.findByRole('button', { name: '再試行' }));
    expect(
      await screen.findByText('まだ同期の記録がありません。')
    ).toBeTruthy();
    expect(screen.getByText('同期の実行の記録がありません。')).toBeTruthy();
  });
});

describe('English has no Japanese left', () => {
  it('entry page', () => {
    const { container } = render(<AdminPage />, 'en');
    expect(container.textContent).not.toMatch(JAPANESE);
    expect(screen.getByRole('link', { name: /Vendor catalog/ })).toBeTruthy();
  });

  it('catalog list and form (including errors)', async () => {
    const api = makeApi({
      createVendor: vi.fn().mockResolvedValue(fail(400)),
      listVendors: vi
        .fn()
        .mockResolvedValue(
          ok([vendor(), vendor({ id: 'v-2', sources: null })])
        ),
    });
    const { container } = render(<VendorsAdmin api={api} />, 'en');
    await screen.findByRole('list', { name: 'Vendors' });
    fireEvent.click(screen.getByRole('button', { name: 'Create a vendor' }));
    const form = screen.getByRole('form', { name: 'Create a vendor' });
    fireEvent.click(within(form).getByRole('button', { name: 'Add a source' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Add a step' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect(container.textContent).not.toMatch(JAPANESE);
    fireEvent.change(within(form).getByLabelText('Slug'), {
      target: { value: 'x' },
    });
    fireEvent.change(within(form).getByLabelText('Display name'), {
      target: { value: 'X' },
    });
    fireEvent.change(within(form).getByLabelText(/Aliases/), {
      target: { value: 'XX' },
    });
    fireEvent.change(within(form).getByLabelText(/Domains/), {
      target: { value: 'x.example' },
    });
    fireEvent.change(within(form).getByLabelText('URL 1'), {
      target: { value: 'https://x.example/f' },
    });
    fireEvent.change(within(form).getByLabelText('Step 1'), {
      target: { value: 'go' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await filledAlert(form);
    expect(container.textContent).not.toMatch(JAPANESE);
  });

  it('incident form (including the 422 reason)', async () => {
    const api = makeApi({
      createIncident: vi
        .fn()
        .mockResolvedValue(fail(422, 'CONFIRMED_NOT_ALLOWED')),
    });
    const { container } = render(<IncidentForm api={api} />, 'en');
    await screen.findByLabelText('Vendor');
    fireEvent.click(
      screen.getByRole('button', { name: 'Register as suspected' })
    );
    fireEvent.change(screen.getByLabelText('Vendor'), {
      target: { value: 'v-1' },
    });
    fireEvent.change(screen.getByLabelText('Title'), {
      target: { value: 'T' },
    });
    fireEvent.change(screen.getByLabelText('Source URL'), {
      target: { value: 'https://acme.example/p' },
    });
    fireEvent.change(screen.getByLabelText('Published at'), {
      target: { value: '2026-11-01T09:30' },
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'Register as suspected' })
    );
    await filledAlert();
    expect(container.textContent).not.toMatch(JAPANESE);
  });

  it('OSV status', async () => {
    auth.user = { role: 'ADMIN' };
    const api = makeApi({
      osvStatus: vi.fn().mockResolvedValue(
        ok({
          ecosystems: [
            { ecosystem: 'npm', dataSyncedAt: '2026-11-13T00:00:00.000Z' },
          ],
          runs: [
            {
              id: 'r',
              ecosystem: 'npm',
              status: 'partial',
              startedAt: '2026-11-13T00:00:00.000Z',
              finishedAt: null,
              advisoryCount: 1,
              skippedCount: 0,
              error: null,
              rematchedAt: null,
            },
          ],
        })
      ),
    });
    const { container } = render(
      <OsvStatusView
        api={api}
        now={() => Date.parse('2026-11-14T06:00:00Z')}
      />,
      'en'
    );
    await screen.findByRole('table');
    expect(container.textContent).not.toMatch(JAPANESE);
    expect(screen.getByText(/1 d ago/)).toBeTruthy();
  });
});

describe('OSV status clock', () => {
  const run = (dataSyncedAt: string | null) =>
    makeApi({
      osvStatus: vi.fn().mockResolvedValue(
        ok({
          staleAfterMs: 7_200_000,
          ecosystems: [{ ecosystem: 'npm', dataSyncedAt, stale: false }],
          runs: [],
        })
      ),
    });

  it('uses the real clock by default: a sync that just ran is fresh, no badge', async () => {
    auth.user = { role: 'ADMIN' };
    render(<OsvStatusView api={run(new Date().toISOString())} />);
    expect(await screen.findByText(/たった今/)).toBeTruthy();
    expect(screen.queryByText('古い')).toBeNull();
    expect(screen.queryByText('未同期')).toBeNull();
  });

  it('the elapsed time in minutes and in days; a limit that is not whole hours is in minutes', async () => {
    auth.user = { role: 'ADMIN' };
    const at = '2026-11-13T00:00:00.000Z';
    const first = render(
      <OsvStatusView api={run(at)} now={() => Date.parse(at) + 45 * 60_000} />
    );
    expect(await screen.findByText(/45 分前/)).toBeTruthy();
    first.unmount();
    render(
      <OsvStatusView
        api={makeApi({
          osvStatus: vi.fn().mockResolvedValue(
            ok({
              staleAfterMs: 90 * 60_000,
              ecosystems: [{ ecosystem: 'npm', dataSyncedAt: at, stale: true }],
              runs: [],
            })
          ),
        })}
        now={() => Date.parse(at) + 3 * 24 * 3_600_000}
      />
    );
    expect(await screen.findByText(/3 日前/)).toBeTruthy();
    expect(screen.getByText(/90 分を超えています/)).toBeTruthy();
  });
});

describe('entry page: the pilot feature is gone', () => {
  it.each([
    ['SUPER_ADMIN', 'ja'],
    ['ADMIN', 'ja'],
    ['SUPER_ADMIN', 'en'],
    ['ADMIN', 'en'],
  ] as const)('%s (%s) has no link to a pilot page', (role, locale) => {
    auth.user = { role };
    render(<AdminPage />, locale);
    const hrefs = screen
      .getAllByRole('link')
      .map(link => link.getAttribute('href') ?? '');
    expect(hrefs.length).toBeGreaterThan(0);
    expect(hrefs.filter(href => /pilot/i.test(href))).toEqual([]);
    expect(
      screen.queryByRole('link', { name: /パイロット|pilot/i })
    ).toBeNull();
  });
});

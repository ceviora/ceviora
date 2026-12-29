/** Adding several vendors in one step: from the catalog, and from what the repositories suggest. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import VendorPicker from '@/app/dashboard/vendors/VendorPicker';
import VendorsContent from '@/app/dashboard/vendors/VendorsContent';
import { vendorsApi, type VendorsApi } from '@/app/dashboard/vendors/api';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ok = (data: unknown) => Promise.resolve({ ok: true, status: 200, data });
const vendor = (id: string, displayName: string, aliases: string[] = []) => ({
  id,
  slug: id,
  displayName,
  aliases,
  domains: [],
  revokePlaybook: [],
});
const CATALOG = [
  vendor('aws', 'Amazon Web Services', ['AWS']),
  vendor('github', 'GitHub'),
  vendor('okta', 'Okta'),
  vendor('stripe', 'Stripe'),
];
const candidate = (id: string, weak: boolean) => ({
  vendor: { id, slug: id, displayName: id },
  weak,
  evidenceChangedAt: '2026-12-01T00:00:00.000Z',
  repositoryCount: 0,
  repositories: [],
});

function show(
  over: {
    role?: string;
    addVendors?: unknown;
    candidates?: unknown[];
    teams?: number;
    watchOff?: boolean;
  } = {},
  lang: 'ja' | 'en' = 'ja'
) {
  let used = ['github'];
  const addVendors =
    over.addVendors ??
    vi.fn(async (_team: string, ids: string[]) => {
      used = [...used, ...ids];
      return { ok: true, status: 201, data: ids.length };
    });
  const api = {
    listTeams: () =>
      ok(
        Array.from({ length: over.teams ?? 1 }, (_, i) => ({
          id: `t${i}`,
          name: `Team ${i}`,
          role: 'OWNER',
        }))
      ),
    listCatalog: () => ok(CATALOG),
    listInventory: () =>
      ok({
        role: over.role ?? 'OWNER',
        vendors: CATALOG.filter(v => used.includes(v.id)).map(v => ({
          vendor: v,
          addedAt: '2026-12-01T00:00:00.000Z',
        })),
      }),
    listIncidents: () =>
      ok({
        incidents: [],
        truncated: false,
        ...(over.watchOff ? { watchOff: true } : {}),
      }),
    listCandidates: () =>
      ok({
        enabled: true,
        role: 'OWNER',
        candidates: (over.candidates ?? []).filter(
          c => !used.includes((c as { vendor: { id: string } }).vendor.id)
        ),
      }),
    addVendors,
  } as unknown as VendorsApi;
  render(<VendorsContent api={api} />, { wrapper: i18nWrapper(lang) });
  return addVendors as ReturnType<typeof vi.fn>;
}
const openPicker = async () => {
  fireEvent.click(
    await screen.findByRole('button', { name: '一覧からまとめて選ぶ' })
  );
  return screen.findByTestId('vendor-picker');
};
const box = (name: string) => screen.getByRole('checkbox', { name });

describe('the list to choose from', () => {
  it('adds what was checked in one request, says how many, and gives the focus to the heading', async () => {
    const addVendors = show();
    const picker = await openPicker();
    expect(screen.queryByTestId('vendor-add-form')).toBeNull(); // one way to add at a time
    expect(document.activeElement).toBe(
      screen.getByLabelText('一覧を絞り込む')
    );
    const submit = within(picker).getByRole('button', { name: /選んだ/ });
    expect(submit).toBeDisabled();
    fireEvent.click(box('Okta'));
    // narrowing keeps what was checked, and finds an alias
    fireEvent.change(screen.getByLabelText('一覧を絞り込む'), {
      target: { value: 'aws' },
    });
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    fireEvent.click(box('Amazon Web Services'));
    expect(submit).toHaveTextContent('選んだ 2 件を追加');
    submit.focus();
    fireEvent.click(submit);
    await screen.findByText('2 件を追加しました。');
    expect(addVendors).toHaveBeenCalledExactlyOnceWith('t0', ['aws', 'okta']);
    expect(screen.queryByTestId('vendor-picker')).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: '利用中のベンダー' })
      )
    );
    await waitFor(() =>
      expect(screen.getByTestId('inventory-list')).toHaveTextContent('Okta')
    );
  });

  it('keeps the choice when it fails', async () => {
    show({
      addVendors: vi.fn(async () => ({ ok: false, status: 503, data: null })),
    });
    await openPicker();
    fireEvent.click(box('Okta'));
    const submit = screen.getByRole('button', { name: /選んだ/ });
    submit.focus();
    fireEvent.click(submit);
    // next to the button, not above a list that is many screens long
    expect(
      await within(screen.getByTestId('vendor-picker')).findByRole('alert')
    ).toBeInTheDocument();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(box('Okta')).toBeChecked();
    expect(document.activeElement).toBe(submit);
  });

  it('does not add on Enter in the field that narrows the list', async () => {
    show();
    await openPicker();
    expect(
      fireEvent.keyDown(screen.getByLabelText('一覧を絞り込む'), {
        key: 'Enter',
      })
    ).toBe(false); // the default (submit) is prevented
  });

  it('says that a vendor is in use already instead of leaving it out silently', async () => {
    show();
    await openPicker();
    expect(screen.queryByRole('checkbox', { name: 'GitHub' })).toBeNull();
    fireEvent.change(screen.getByLabelText('一覧を絞り込む'), {
      target: { value: 'git' },
    });
    expect(screen.getByTestId('picker-in-use')).toHaveTextContent(
      '利用中: GitHub'
    );
  });

  it('gives the focus back to its button when it is closed, and forgets the choice', async () => {
    show();
    await openPicker();
    fireEvent.click(box('Okta'));
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: '一覧からまとめて選ぶ' })
    );
    await openPicker();
    expect(box('Okta')).not.toBeChecked();
  });

  it('closes for another team, and forgets the choice', async () => {
    show({ teams: 2 });
    await openPicker();
    fireEvent.click(box('Okta'));
    fireEvent.change(screen.getByLabelText('チーム'), {
      target: { value: 't1' },
    });
    // the button is there again once the other team is loaded and nothing is open
    expect(await openPicker()).toBeInTheDocument();
    expect(box('Okta')).not.toBeChecked();
  });

  it.each([
    ['success', { ok: true, status: 201, data: 1 }],
    ['failure', { ok: false, status: 503, data: null }],
  ])(
    'leaves another team alone when the answer comes late (%s)',
    async (_n, answer) => {
      let done!: (v: unknown) => void;
      show({
        teams: 2,
        addVendors: vi.fn(() => new Promise(resolve => (done = resolve))),
      });
      await openPicker();
      fireEvent.click(box('Okta'));
      fireEvent.click(screen.getByRole('button', { name: /選んだ/ }));
      fireEvent.change(screen.getByLabelText('チーム'), {
        target: { value: 't1' },
      });
      await openPicker();
      fireEvent.click(box('Stripe'));
      await act(async () => done(answer));
      expect(await screen.findByTestId('vendor-picker')).toBeInTheDocument();
      expect(box('Stripe')).toBeChecked();
      expect(screen.queryByText(/件を追加しました/)).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    }
  );

  it('keeps what was sent as it is until the answer', async () => {
    let done!: (v: unknown) => void;
    const addVendors = show({
      addVendors: vi.fn(() => new Promise(resolve => (done = resolve))),
    });
    await openPicker();
    fireEvent.click(box('Okta'));
    const submit = screen.getByRole('button', { name: /選んだ/ });
    fireEvent.click(submit);
    fireEvent.click(box('Stripe'));
    fireEvent.click(submit);
    fireEvent.click(screen.getByRole('button', { name: '選択を解除' }));
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));
    expect(box('Stripe')).not.toBeChecked();
    expect(box('Okta')).toBeChecked();
    expect(addVendors).toHaveBeenCalledTimes(1);
    await act(async () => done({ ok: false, status: 503, data: null }));
    fireEvent.click(box('Stripe'));
    expect(box('Stripe')).toBeChecked();
  });

  it('clears the choice', async () => {
    show();
    await openPicker();
    fireEvent.click(box('Okta'));
    fireEvent.click(screen.getByRole('button', { name: '選択を解除' }));
    expect(box('Okta')).not.toBeChecked();
    expect(document.activeElement).toBe(
      screen.getByLabelText('一覧を絞り込む')
    );
  });

  it('refuses more than one request takes, and says so', () => {
    const many = Array.from({ length: 101 }, (_, i) =>
      vendor(`v${i}`, `V${i}`)
    );
    const onSubmit = vi.fn();
    render(
      <VendorPicker
        filterId="f"
        addable={many}
        inUse={[]}
        watchOff={false}
        buttonProps={{}}
        busy={false}
        error={null}
        onSubmit={onSubmit}
        onClose={vi.fn()}
      />,
      { wrapper: i18nWrapper('ja') }
    );
    const submit = screen.getByRole('button', { name: /選んだ/ });
    const boxes = screen.getAllByRole('checkbox');
    boxes.slice(0, 100).forEach(b => fireEvent.click(b));
    expect(submit).toBeEnabled();
    fireEvent.click(boxes[100]!);
    expect(submit).toBeDisabled();
    expect(screen.getByTestId('vendor-picker')).toHaveTextContent(
      '一度に追加できるのは 100 件までです'
    );
    fireEvent.submit(screen.getByTestId('vendor-picker'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('is for owners and admins only', async () => {
    show({ role: 'MEMBER' });
    await screen.findByTestId('inventory-list');
    expect(
      screen.queryByRole('button', { name: '一覧からまとめて選ぶ' })
    ).toBeNull();
  });

  it('promises a notice only while the check runs', async () => {
    show();
    expect(await openPicker()).toHaveTextContent('追加後に通知します');
    cleanup();
    show({ watchOff: true });
    expect(await openPicker()).not.toHaveTextContent('追加後に通知します');
  });
});

describe('what the repositories suggest', () => {
  it('adds all but the weak ones', async () => {
    const addVendors = show({
      candidates: [
        candidate('aws', false),
        candidate('okta', true),
        candidate('stripe', false),
      ],
    });
    const all = await screen.findByRole('button', { name: '2 件をすべて追加' });
    expect(screen.getByTestId('vendor-candidates')).toHaveTextContent(
      '弱い手がかりの 1 件は含みません'
    );
    fireEvent.click(all);
    await screen.findByText('2 件を追加しました。');
    expect(addVendors).toHaveBeenCalledExactlyOnceWith('t0', ['aws', 'stripe']);
  });

  it('leaves the open list and its choice alone', async () => {
    show({ candidates: [candidate('aws', false), candidate('stripe', false)] });
    await openPicker();
    fireEvent.click(box('Okta'));
    fireEvent.click(screen.getByRole('button', { name: '2 件をすべて追加' }));
    await screen.findByText('2 件を追加しました。');
    await waitFor(() =>
      expect(screen.getAllByRole('checkbox')).toHaveLength(1)
    );
    expect(box('Okta')).toBeChecked();
    // one is left to add: the button that opened the list is gone, the heading takes the focus
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: '利用中のベンダー' })
    );
  });

  it('sends at most what one request takes, and does not call that all', async () => {
    const addVendors = show({
      candidates: Array.from({ length: 101 }, (_, i) =>
        candidate(`c${i}`, false)
      ),
    });
    fireEvent.click(
      await screen.findByRole('button', { name: '先に 100 件を追加' })
    );
    await waitFor(() => expect(addVendors).toHaveBeenCalledTimes(1));
    expect(addVendors.mock.calls[0]![1]).toHaveLength(100);
  });

  it('offers no "all" for a single one', async () => {
    show({ candidates: [candidate('aws', false), candidate('okta', true)] });
    await screen.findByTestId('candidates-list');
    expect(screen.queryByRole('button', { name: /すべて追加/ })).toBeNull();
  });
});

it('sends the ids together and reads how many were added', async () => {
  const fetched = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ added: true, count: 2 }, { status: 201 })
  );
  vi.stubGlobal('fetch', fetched);
  expect(await vendorsApi.addVendors!('t', ['a', 'b'])).toMatchObject({
    ok: true,
    data: 2,
  });
  expect(JSON.parse(String(fetched.mock.calls[0]![1].body))).toEqual({
    vendorIds: ['a', 'b'],
  });
});

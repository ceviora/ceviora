/**
 * "Candidates found in your repositories" on the Vendors screen (ADR-0028 section 5): the clues are shown (which
 * repository, which dependency / file / action; a weak clue says weak), "Add" and "Dismiss" are for OWNER / ADMIN only,
 * a flag that is off reads "check stopped" with no candidate, and a failed read does not hide the rest of the screen.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import CandidatesPanel from '@/app/dashboard/vendors/CandidatesPanel';
import VendorsContent from '@/app/dashboard/vendors/VendorsContent';
import { vendorsApi, type VendorsApi } from '@/app/dashboard/vendors/api';
import {
  readCandidates,
  type CandidatesState,
} from '@/app/dashboard/vendors/candidates-model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const T = '2026-11-12T00:00:00.000Z';
const candidate = (over: Record<string, unknown> = {}) => ({
  vendor: { id: 'v-1', slug: 'stripe', displayName: 'Stripe' },
  weak: false,
  evidenceChangedAt: T,
  repositoryCount: 2,
  repositories: [
    {
      fullName: 'octo-org/web',
      evidence: [
        { kind: 'dependency', value: 'stripe' },
        { kind: 'action', value: 'stripe/stripe-cli' },
      ],
    },
    {
      fullName: 'octo-org/api',
      evidence: [{ kind: 'file', value: 'stripe.json', weak: true }],
    },
  ],
  ...over,
});
const ready = (
  candidates: unknown[],
  enabled = true,
  stopped = false
): CandidatesState => ({
  kind: 'ready',
  data: { enabled, stopped, role: 'OWNER', candidates } as never,
});

afterEach(cleanup);

const panel = (state: CandidatesState, canManage = true) => {
  const onAdd = vi.fn().mockResolvedValue(true);
  const onDismiss = vi.fn().mockResolvedValue(true);
  rtlRender(
    <CandidatesPanel
      state={state}
      canManage={canManage}
      onAdd={onAdd}
      onDismiss={onDismiss}
    />,
    { wrapper: i18nWrapper() }
  );
  return { onAdd, onDismiss };
};

describe('CandidatesPanel', () => {
  it('shows the vendor and every clue with its repository, kind and value', () => {
    panel(ready([candidate()]));
    const card = screen.getByTestId('candidate');
    const text = card.textContent ?? '';
    expect(text).toContain('Stripe');
    expect(text).toContain('octo-org/web');
    expect(text).toContain('依存: stripe');
    expect(text).toContain('action: stripe/stripe-cli');
    expect(text).toContain('octo-org/api');
    expect(text).toContain('ファイル: stripe.json');
    expect(text).toContain('（弱い手がかり）');
    expect(card).toHaveAttribute('data-weak', 'false');
  });

  it('says so when every clue is weak', () => {
    panel(ready([candidate({ weak: true })]));
    expect(screen.getByTestId('candidate')).toHaveAttribute(
      'data-weak',
      'true'
    );
    expect(
      within(screen.getByTestId('candidate')).getByText('弱い手がかり')
    ).toBeInTheDocument();
  });

  it('shows a clue value as text, never as markup', () => {
    panel(
      ready([
        candidate({
          repositories: [
            {
              fullName: 'o/r',
              evidence: [
                { kind: 'dependency', value: '<img src=x onerror=alert(1)>' },
              ],
            },
          ],
        }),
      ])
    );
    expect(screen.getByTestId('candidate').querySelector('img')).toBeNull();
    expect(screen.getByTestId('candidate').textContent).toContain(
      '<img src=x onerror=alert(1)>'
    );
  });

  it('"Add" and "Dismiss" call back with the vendor and the evidence time shown, for a manager', async () => {
    const { onAdd, onDismiss } = panel(ready([candidate()]));
    fireEvent.click(screen.getByRole('button', { name: /追加/ }));
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith('v-1'));
    fireEvent.click(screen.getByRole('button', { name: /見送る/ }));
    await waitFor(() => expect(onDismiss).toHaveBeenCalledWith('v-1', T));
  });

  it('offers neither button to a member, and says who can', () => {
    panel(ready([candidate()]), false);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText(/オーナーまたは管理者/)).toBeInTheDocument();
  });

  it('shows a refusal when adding or dismissing fails', async () => {
    const onAdd = vi.fn().mockResolvedValue(false);
    rtlRender(
      <CandidatesPanel
        state={ready([candidate()])}
        canManage
        onAdd={onAdd}
        onDismiss={vi.fn().mockResolvedValue(false)}
      />,
      { wrapper: i18nWrapper() }
    );
    fireEvent.click(screen.getByRole('button', { name: /追加/ }));
    expect(
      await screen.findByText('追加できませんでした。もう一度お試しください。')
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /見送る/ }));
    expect(
      await screen.findByText('見送れませんでした。もう一度お試しください。')
    ).toBeInTheDocument();
  });

  it('says the check is stopped while the flag is off and the team has the check on, with no candidate', () => {
    panel(ready([candidate()], false, true));
    expect(screen.getByTestId('candidates-stopped').textContent).toContain(
      '点検を停止中'
    );
    expect(screen.queryByTestId('candidate')).toBeNull();
  });

  it('says nothing at all while the flag is off for a team that never turned the check on', () => {
    panel(ready([], false, false));
    expect(screen.queryByTestId('vendor-candidates')).toBeNull();
    expect(screen.queryByTestId('candidates-stopped')).toBeNull();
  });

  it('says how many more repositories have clues when only the first ones are listed', () => {
    panel(ready([candidate({ repositoryCount: 27 })]));
    expect(screen.getByTestId('candidate').textContent).toContain(
      'ほかに 25 件の repo にも手がかりがあります'
    );
  });

  it('says there are none, and says a failed read failed', () => {
    panel(ready([]));
    expect(screen.getByTestId('candidates-empty')).toBeInTheDocument();
    cleanup();
    panel({ kind: 'failed' });
    expect(screen.getByRole('alert').textContent).toContain(
      '読み込めませんでした'
    );
  });
});

describe('readCandidates', () => {
  const body = (over: Record<string, unknown> = {}) => ({
    enabled: true,
    role: 'OWNER',
    candidates: [candidate()],
    ...over,
  });
  it('reads the answer', () => {
    expect(readCandidates(body())!.candidates[0]!.repositories).toHaveLength(2);
  });
  it.each([
    ['no list', { enabled: true, role: 'OWNER' }],
    ['no flag', { role: 'OWNER', candidates: [] }],
    [
      'a vendor without a name',
      body({ candidates: [candidate({ vendor: { id: 'v', slug: 's' } })] }),
    ],
    [
      'a time that is not a date',
      body({ candidates: [candidate({ evidenceChangedAt: 'x' })] }),
    ],
    [
      'a clue of a kind that is not ours',
      body({
        candidates: [
          candidate({
            repositories: [
              { fullName: 'o/r', evidence: [{ kind: 'secret', value: 'x' }] },
            ],
          }),
        ],
      }),
    ],
  ])('treats %s as an error, not as fewer candidates', (_n, input) => {
    expect(readCandidates(input)).toBeUndefined();
  });
});

describe('VendorsContent with candidates', () => {
  const api = (over: Partial<VendorsApi> = {}): VendorsApi => ({
    listTeams: vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      data: [{ id: 't-1', name: 'Platform' }],
    }),
    listCatalog: vi.fn().mockResolvedValue({ ok: true, status: 200, data: [] }),
    listInventory: vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      data: { role: 'OWNER', vendors: [] },
    }),
    listIncidents: vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      data: { incidents: [], truncated: false },
    }),
    addVendor: vi.fn().mockResolvedValue({ ok: true, status: 201, data: null }),
    removeVendor: vi.fn(),
    acknowledge: vi.fn(),
    listCandidates: vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      data: { enabled: true, role: 'OWNER', candidates: [candidate()] },
    }),
    dismissCandidate: vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, data: null }),
    ...over,
  });

  it('adds through the inventory API and dismisses through the candidates API, then reloads', async () => {
    const a = api();
    rtlRender(<VendorsContent api={a} />, { wrapper: i18nWrapper() });
    const card = within(await screen.findByTestId('candidate'));
    fireEvent.click(card.getByRole('button', { name: /^追加/ }));
    await waitFor(() => expect(a.addVendor).toHaveBeenCalledWith('t-1', 'v-1'));
    fireEvent.click(
      (await screen.findByTestId('candidate')).querySelectorAll('button')[1]!
    );
    await waitFor(() =>
      expect(a.dismissCandidate).toHaveBeenCalledWith('t-1', 'v-1', T)
    );
    await waitFor(() => expect(a.listCandidates).toHaveBeenCalledTimes(3));
  });

  it('keeps the rest of the screen when the candidates cannot be read', async () => {
    const a = api({
      listCandidates: vi.fn().mockResolvedValue({ ok: false, status: 500 }),
    });
    rtlRender(<VendorsContent api={a} />, { wrapper: i18nWrapper() });
    expect(
      await screen.findByText(
        '候補を読み込めませんでした。もう一度お試しください。'
      )
    ).toBeInTheDocument();
    expect(screen.getByTestId('inventory-empty')).toBeInTheDocument();
  });

  it('shows nothing about candidates when the flag is off and the team never turned the check on', async () => {
    const a = api({
      listCandidates: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        data: { enabled: false, stopped: false, role: 'OWNER', candidates: [] },
      }),
    });
    rtlRender(<VendorsContent api={a} />, { wrapper: i18nWrapper() });
    await screen.findByTestId('inventory-empty');
    expect(screen.queryByTestId('vendor-candidates')).toBeNull();
  });
});

describe('vendorsApi (the real calls)', () => {
  it('lists candidates and dismisses with { vendorId, seenEvidenceAt }', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), ...(init ? { init } : {}) });
        return new Response(
          JSON.stringify(
            init?.method === 'POST'
              ? { dismissed: true }
              : { enabled: true, role: 'OWNER', candidates: [] }
          ),
          { status: 200 }
        );
      })
    );
    try {
      expect((await vendorsApi.listCandidates!('t/1')).ok).toBe(true);
      expect((await vendorsApi.dismissCandidate!('t-1', 'v-1', T)).ok).toBe(
        true
      );
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls[0]!.url).toBe('/api/teams/t%2F1/vendor-candidates');
    expect(calls[1]!.url).toBe('/api/teams/t-1/vendor-candidates');
    expect(JSON.parse(String(calls[1]!.init!.body))).toEqual({
      vendorId: 'v-1',
      seenEvidenceAt: T,
    });
  });
});

import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import InboxContent from '@/app/dashboard/inbox/InboxContent';
import OverviewView from '@/app/dashboard/OverviewView';
import type { InboxApi } from '@/app/dashboard/inbox/api';
import type { FindingItem } from '@/app/dashboard/inbox/model';
import type { InboxData } from '@/app/dashboard/inbox/useInbox';
import type { IncidentItem } from '@/app/dashboard/vendors/model';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });

const evil: FindingItem = {
  id: 'f1',
  ecosystem: 'npm',
  name: 'evil-pkg',
  version: '6.6.6',
  isMalicious: true,
  openedAt: '2026-11-12T00:00:00Z',
  firstSeenAt: '2026-11-12T00:00:00Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: 'p1', name: 'Web App', slug: 'web' },
  advisory: {
    id: 'MAL-2026-1',
    summary: 'Steals tokens',
    aliases: [],
    withdrawn: false,
  },
};
const incident: IncidentItem = {
  id: 'i1',
  title: 'Acme confirms token theft',
  sourceUrl: null,
  publishedAt: '2026-11-11T00:00:00Z',
  confidence: 'confirmed',
  vendor: {
    id: 'v1',
    slug: 'acme',
    displayName: 'Acme',
    aliases: [],
    domains: [],
    revokePlaybook: [{ text: 'Rotate keys' }],
  },
  notice: { id: 'n1', notifiedAt: null, acknowledgedAt: null },
};

function fakeApi(over: Partial<InboxApi> = {}): InboxApi {
  return {
    listTeams: vi.fn(async () => ok([{ id: 't1', name: 'Platform' }])),
    listFindings: vi.fn(async () =>
      ok({
        findings: [evil],
        truncated: false,
        nextCursor: null,
        limit: 200,
        counts: { malicious: 1, vulnerable: 0 },
      })
    ),
    listIncidents: vi.fn(async () =>
      ok({ incidents: [incident], truncated: false })
    ),
    listOpenIncidents: vi.fn(async () =>
      ok({ incidents: [incident], truncated: false })
    ),
    acknowledge: vi.fn(async () => ok(null)),
    acknowledgeFinding: vi.fn(async () => 'ok' as const),
    countProjects: vi.fn(async () => ok(1)),
    countVendors: vi.fn(async () => ok(1)),
    listWorkflowFindings: vi.fn(async () =>
      ok({ enabled: false, stopped: false, findings: [], truncated: false })
    ),
    ...over,
  };
}

describe('受信箱', () => {
  it('侵害された版を先に、すべきことと一緒に出す', async () => {
    render(<InboxContent api={fakeApi()} />, { wrapper: i18nWrapper('ja') });
    const items = await screen.findAllByTestId('inbox-item');
    expect(items.map(i => i.getAttribute('data-kind'))).toEqual([
      'malicious',
      'vendorConfirmed',
    ]);
    expect(items[0]).toHaveTextContent('evil-pkg@6.6.6');
    expect(items[0]).toHaveTextContent('盗まれたと考えてください');
    // still installed: no acknowledge yet (remove the version first)
    expect(
      within(items[0]!).queryByRole('button', { name: /確認済みにする/ })
    ).toBeNull();
    expect(
      within(items[0]!).getByRole('link', { name: 'プロジェクトを開く' })
    ).toHaveAttribute('href', '/dashboard/projects/p1');
    expect(
      within(items[0]!).getByRole('link', { name: /MAL-2026-1/ })
    ).toHaveAttribute('href', 'https://osv.dev/vulnerability/MAL-2026-1');
  });

  it('事案を確認済みにすると、その知らせの id で呼んで読み直す', async () => {
    const api = fakeApi();
    render(<InboxContent api={api} />, { wrapper: i18nWrapper('ja') });
    fireEvent.click(
      await screen.findByRole('button', { name: /確認済みにする/ })
    );
    await waitFor(() =>
      expect(api.acknowledge).toHaveBeenCalledWith('t1', 'n1')
    );
    await waitFor(() => expect(api.listFindings).toHaveBeenCalledTimes(2));
  });

  it('確認済みにできなかったら、そう言う', async () => {
    const api = fakeApi({
      acknowledge: vi.fn(async () => ({ ok: false as const, status: 500 })),
    });
    render(<InboxContent api={api} />, { wrapper: i18nWrapper('ja') });
    fireEvent.click(
      await screen.findByRole('button', { name: /確認済みにする/ })
    );
    expect(
      await screen.findByText('更新できませんでした。もう一度お試しください。')
    ).toBeInTheDocument();
  });

  it('何も無ければ空の状態を出す', async () => {
    const api = fakeApi({
      listFindings: vi.fn(async () =>
        ok({
          findings: [],
          truncated: false,
          nextCursor: null,
          limit: 200,
          counts: { malicious: 0, vulnerable: 0 },
        })
      ),
      listOpenIncidents: vi.fn(async () =>
        ok({ incidents: [], truncated: false })
      ),
    });
    render(<InboxContent api={api} />, { wrapper: i18nWrapper('ja') });
    expect(await screen.findByTestId('inbox-empty')).toHaveTextContent(
      '対応が必要なものはありません。'
    );
  });

  describe('さらに読み込む', () => {
    const finding = (id: string, name: string): FindingItem => ({
      ...evil,
      id,
      name,
      isMalicious: false,
      advisory: { ...evil.advisory, id: `GHSA-${id}` },
    });
    const page = (findings: FindingItem[], nextCursor: string | null) =>
      ok({
        findings,
        truncated: nextCursor !== null,
        nextCursor,
        limit: 200,
        counts: { malicious: 0, vulnerable: 3 },
      });

    it('押すと次のページを足し、最後のページでボタンが消える', async () => {
      const listFindings = vi
        .fn()
        .mockResolvedValueOnce(page([finding('a', 'pkg-a')], 'c1'))
        .mockResolvedValueOnce(page([finding('b', 'pkg-b')], 'c2'))
        .mockResolvedValueOnce(page([finding('c', 'pkg-c')], null));
      const api = fakeApi({ listFindings });
      render(<InboxContent api={api} />, { wrapper: i18nWrapper('ja') });
      const more = await screen.findByRole('button', {
        name: 'さらに読み込む',
      });
      expect(screen.getAllByTestId('inbox-item')).toHaveLength(2); // pkg-a + the incident
      fireEvent.click(more);
      await screen.findByText(/pkg-b@/);
      expect(listFindings).toHaveBeenLastCalledWith('t1', undefined, 'c1');
      expect(screen.getAllByText(/pkg-a@/)).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: 'さらに読み込む' }));
      await screen.findByText(/pkg-c@/);
      expect(listFindings).toHaveBeenLastCalledWith('t1', undefined, 'c2');
      expect(screen.getAllByTestId('inbox-item')).toHaveLength(4);
      expect(
        screen.queryByRole('button', { name: 'さらに読み込む' })
      ).toBeNull();
    });

    it('最初から 1 ページで足りるときは、ボタンを出さない', async () => {
      render(<InboxContent api={fakeApi()} />, { wrapper: i18nWrapper('ja') });
      await screen.findAllByTestId('inbox-item');
      expect(screen.queryByTestId('inbox-load-more')).toBeNull();
    });

    it('同じ検知が次のページにも来ても、重ねて出さない', async () => {
      const listFindings = vi
        .fn()
        .mockResolvedValueOnce(page([finding('a', 'pkg-a')], 'c1'))
        .mockResolvedValueOnce(
          page([finding('a', 'pkg-a'), finding('b', 'pkg-b')], null)
        );
      render(<InboxContent api={fakeApi({ listFindings })} />, {
        wrapper: i18nWrapper('en'),
      });
      fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
      await screen.findByText(/pkg-b@/);
      expect(screen.getAllByText(/pkg-a@/)).toHaveLength(1);
    });

    it('失敗したら知らせ、もう一度押せる', async () => {
      const listFindings = vi
        .fn()
        .mockResolvedValueOnce(page([finding('a', 'pkg-a')], 'c1'))
        .mockResolvedValueOnce({ ok: false as const, status: 500 })
        .mockResolvedValueOnce(page([finding('b', 'pkg-b')], null));
      render(<InboxContent api={fakeApi({ listFindings })} />, {
        wrapper: i18nWrapper('ja'),
      });
      fireEvent.click(
        await screen.findByRole('button', { name: 'さらに読み込む' })
      );
      expect(
        await screen.findByText(/続きを読み込めませんでした/)
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'さらに読み込む' }));
      await screen.findByText(/pkg-b@/);
      expect(listFindings).toHaveBeenLastCalledWith('t1', undefined, 'c1');
      expect(screen.queryByText(/続きを読み込めませんでした/)).toBeNull();
    });

    const becomeVisible = () =>
      document.dispatchEvent(new Event('visibilitychange'));

    it('タブが見えるようになって読み直しても、開いたページは残る（CRO-2）', async () => {
      const listFindings = vi.fn(
        async (_team: string, _signal?: AbortSignal, cursor?: string) =>
          cursor === 'c2'
            ? page([finding('c', 'pkg-c')], null)
            : cursor === 'c1'
              ? page([finding('b', 'pkg-b')], 'c2')
              : page([finding('a', 'pkg-a')], 'c1')
      );
      render(<InboxContent api={fakeApi({ listFindings })} />, {
        wrapper: i18nWrapper('ja'),
      });
      fireEvent.click(
        await screen.findByRole('button', { name: 'さらに読み込む' })
      );
      await screen.findByText(/pkg-b@/);
      fireEvent.click(screen.getByRole('button', { name: 'さらに読み込む' }));
      await screen.findByText(/pkg-c@/);
      expect(listFindings).toHaveBeenCalledTimes(3);

      becomeVisible();
      // first page again, then c1 and c2 one after another (the same 2 extra findings), never in parallel
      await waitFor(() => expect(listFindings).toHaveBeenCalledTimes(6));
      expect(listFindings.mock.calls.slice(3).map(c => c[2])).toEqual([
        undefined,
        'c1',
        'c2',
      ]);
      expect(await screen.findByText(/pkg-c@/)).toBeInTheDocument();
      expect(screen.getByText(/pkg-b@/)).toBeInTheDocument();
      expect(screen.getAllByText(/pkg-a@/)).toHaveLength(1);
      expect(
        screen.queryByRole('button', { name: 'さらに読み込む' })
      ).toBeNull();
    });

    it('確認の後の読み直しでも、開いたページは残る（CRO-2）', async () => {
      const listFindings = vi.fn(
        async (_team: string, _signal?: AbortSignal, cursor?: string) =>
          cursor === 'c1'
            ? page([finding('b', 'pkg-b')], null)
            : page([{ ...evil, id: 'a', name: 'pkg-a' }], 'c1')
      );
      const api = fakeApi({ listFindings });
      render(<InboxContent api={api} />, { wrapper: i18nWrapper('ja') });
      fireEvent.click(
        await screen.findByRole('button', { name: 'さらに読み込む' })
      );
      await screen.findByText(/pkg-b@/);
      fireEvent.click(screen.getByRole('button', { name: /^確認済みにする/ }));
      await waitFor(() => expect(api.acknowledge).toHaveBeenCalled());
      await waitFor(() => expect(listFindings).toHaveBeenCalledTimes(4));
      expect(await screen.findByText(/pkg-b@/)).toBeInTheDocument();
    });

    it('読み込みの途中で読み直したら、その結果は捨てる（CRO-5）', async () => {
      let release: (v: ReturnType<typeof page>) => void = () => {};
      const pending = new Promise<ReturnType<typeof page>>(r => {
        release = r;
      });
      const listFindings = vi
        .fn()
        .mockResolvedValueOnce(page([finding('a', 'pkg-a')], 'c1'))
        .mockReturnValueOnce(pending) // "load more", still in flight
        .mockResolvedValue(page([finding('a', 'pkg-a')], 'c1')); // the reload
      render(<InboxContent api={fakeApi({ listFindings })} />, {
        wrapper: i18nWrapper('ja'),
      });
      fireEvent.click(
        await screen.findByRole('button', { name: 'さらに読み込む' })
      );
      becomeVisible();
      await waitFor(() => expect(listFindings).toHaveBeenCalledTimes(3));
      await screen.findByRole('button', { name: 'さらに読み込む' });
      release(page([finding('b', 'pkg-b')], null));
      await new Promise(r => setTimeout(r, 20));
      expect(screen.queryByText(/pkg-b@/)).toBeNull();
      expect(
        screen.getByRole('button', { name: 'さらに読み込む' })
      ).toBeEnabled();
      expect(listFindings).toHaveBeenCalledTimes(3);
    });

    it('確認済みの切り替えで読み直すと、cursor を捨てて先頭から読む', async () => {
      const listFindings = vi
        .fn()
        .mockResolvedValueOnce(page([finding('a', 'pkg-a')], 'c1'))
        .mockResolvedValueOnce(page([finding('b', 'pkg-b')], 'c2'))
        .mockResolvedValue(page([finding('a', 'pkg-a')], 'c1'));
      render(<InboxContent api={fakeApi({ listFindings })} />, {
        wrapper: i18nWrapper('ja'),
      });
      fireEvent.click(
        await screen.findByRole('button', { name: 'さらに読み込む' })
      );
      await screen.findByText(/pkg-b@/);
      fireEvent.click(screen.getByLabelText('確認済みも表示'));
      await waitFor(() => expect(listFindings).toHaveBeenCalledTimes(3));
      expect(listFindings).toHaveBeenLastCalledWith('t1', expect.anything());
      await waitFor(() => expect(screen.queryByText(/pkg-b@/)).toBeNull());
      expect(screen.getByText(/pkg-a@/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'さらに読み込む' }));
      await waitFor(() =>
        expect(listFindings).toHaveBeenLastCalledWith('t1', undefined, 'c1')
      );
    });
  });

  it('読み込みに失敗したら再試行できる', async () => {
    const api = fakeApi({
      listFindings: vi.fn(async () => ({ ok: false as const, status: 500 })),
    });
    render(<InboxContent api={api} />, { wrapper: i18nWrapper('ja') });
    expect(await screen.findByTestId('inbox-error')).toBeInTheDocument();
  });

  it('チームが無い人には、その旨を出す', async () => {
    const api = fakeApi({ listTeams: vi.fn(async () => ok([])) });
    render(<InboxContent api={api} />, { wrapper: i18nWrapper('ja') });
    expect(await screen.findByTestId('no-teams')).toBeInTheDocument();
    expect(api.listFindings).not.toHaveBeenCalled();
  });
});

const data = (over: Partial<InboxData> = {}): InboxData => ({
  state: 'ready',
  teams: [{ id: 't1', name: 'Platform' }],
  teamId: 't1',
  selectTeam: vi.fn(),
  findings: [evil],
  truncated: false,
  nextCursor: null,
  loadMore: vi.fn(),
  loadingMore: false,
  loadMoreFailed: false,
  limit: 200,
  findingCounts: { malicious: 1, vulnerable: 0 },
  incidents: [incident],
  setup: { projects: 1, vendors: 1 },
  retry: vi.fn(),
  acknowledge: vi.fn(async () => true),
  acknowledgeFinding: vi.fn(async () => 'ok' as const),
  ...over,
});

describe('受信箱: 検知の確認・事案の読み方・チーム', () => {
  it('版が外れた侵害版は確認できる。その間に版が戻っていたら（409）、先に外すよう案内する', async () => {
    const removed = { ...evil, resolvedAt: '2026-11-12T06:00:00Z' };
    const api = fakeApi({
      listFindings: vi.fn(async () =>
        ok({
          findings: [removed],
          truncated: false,
          nextCursor: null,
          limit: 200,
          counts: { malicious: 1, vulnerable: 0 },
        })
      ),
      acknowledgeFinding: vi.fn(async () => 'still-installed' as const),
    });
    render(<InboxContent api={api} />, { wrapper: i18nWrapper('ja') });
    const [first] = await screen.findAllByTestId('inbox-item');
    fireEvent.click(
      within(first!).getByRole('button', { name: /確認済みにする/ })
    );
    await waitFor(() =>
      expect(api.acknowledgeFinding).toHaveBeenCalledWith('t1', 'f1')
    );
    expect(
      await screen.findByText(/先にバージョンを外してから/)
    ).toBeInTheDocument();
    expect(api.listFindings).toHaveBeenCalledTimes(1);
  });

  it('版が外れた侵害版を確認すると、読み直す', async () => {
    const removed = { ...evil, resolvedAt: '2026-11-12T06:00:00Z' };
    const api = fakeApi({
      listFindings: vi.fn(async () =>
        ok({
          findings: [removed],
          truncated: false,
          nextCursor: null,
          limit: 200,
          counts: { malicious: 1, vulnerable: 0 },
        })
      ),
    });
    render(<InboxContent api={api} />, { wrapper: i18nWrapper('ja') });
    const [first] = await screen.findAllByTestId('inbox-item');
    expect(first).toHaveTextContent('lockfile から外れました');
    fireEvent.click(
      within(first!).getByRole('button', { name: /確認済みにする/ })
    );
    await waitFor(() => expect(api.listFindings).toHaveBeenCalledTimes(2));
  });

  it('既定は未確認の事案だけを読み、「確認済みも表示」で全件を読み直す', async () => {
    const api = fakeApi();
    render(<InboxContent api={api} />, { wrapper: i18nWrapper('ja') });
    await screen.findAllByTestId('inbox-item');
    expect(api.listOpenIncidents).toHaveBeenCalledTimes(1);
    expect(api.listIncidents).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox', { name: '確認済みも表示' }));
    await waitFor(() =>
      expect(api.listIncidents).toHaveBeenCalledWith('t1', expect.anything())
    );
  });

  it('見出しは h2（ページの h1 の直下）', async () => {
    render(<InboxContent api={fakeApi()} />, { wrapper: i18nWrapper('ja') });
    await screen.findAllByTestId('inbox-item');
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(2);
  });

  it('チームを切り替えると、そのチームを読み直す', async () => {
    const api = fakeApi({
      listTeams: vi.fn(async () =>
        ok([
          { id: 't1', name: 'Platform' },
          { id: 't2', name: 'Content' },
        ])
      ),
    });
    render(<InboxContent api={api} />, { wrapper: i18nWrapper('ja') });
    await screen.findAllByTestId('inbox-item');
    fireEvent.change(screen.getByLabelText('チーム'), {
      target: { value: 't2' },
    });
    await waitFor(() =>
      expect(api.listFindings).toHaveBeenCalledWith('t2', expect.anything())
    );
  });
});

describe('概要', () => {
  it('種類ごとの件数と、急ぐものを出す', () => {
    render(<OverviewView data={data()} />, { wrapper: i18nWrapper('ja') });
    expect(screen.getByTestId('kpi-malicious')).toHaveTextContent('1');
    expect(screen.getByTestId('kpi-vendorConfirmed')).toHaveTextContent('1');
    expect(screen.getByTestId('kpi-vulnerable')).toHaveTextContent('0');
    expect(screen.getAllByTestId('inbox-item')).toHaveLength(2);
    expect(
      screen.getByRole('link', { name: /受信箱をすべて見る/ })
    ).toHaveAttribute('href', '/dashboard/inbox?team=t1');
    expect(screen.queryByTestId('overview-setup')).toBeNull();
  });

  it('プロジェクトもベンダーも無いチームには、はじめの手順を出す', () => {
    render(
      <OverviewView
        data={data({
          findings: [],
          incidents: [],
          findingCounts: { malicious: 0, vulnerable: 0 },
          setup: { projects: 0, vendors: 0 },
        })}
      />,
      { wrapper: i18nWrapper('ja') }
    );
    const setup = screen.getByTestId('overview-setup');
    expect(
      within(setup).getByRole('link', { name: 'プロジェクトを作成する' })
    ).toBeInTheDocument();
    expect(
      within(setup).getByRole('link', { name: 'ベンダーを登録する' })
    ).toBeInTheDocument();
    expect(screen.getByTestId('overview-clear')).toBeInTheDocument();
  });

  it('件数のタイルは、切り詰めた一覧ではなくサーバーの件数を使う（CRO-1）', () => {
    render(
      <OverviewView
        data={data({
          truncated: true,
          nextCursor: null,
          findingCounts: { malicious: 30, vulnerable: 400 },
        })}
      />,
      { wrapper: i18nWrapper('ja') }
    );
    expect(screen.getByTestId('kpi-malicious')).toHaveTextContent('30');
    expect(screen.getByTestId('kpi-vulnerable')).toHaveTextContent('400');
  });

  it('英語で描くと日本語が残らない', () => {
    const { container } = render(<OverviewView data={data()} />, {
      wrapper: i18nWrapper('en'),
    });
    const visible = container.textContent ?? '';
    const labels = [...container.querySelectorAll('[aria-label]')]
      .map(e => e.getAttribute('aria-label'))
      .join(' ');
    expect(visible + labels).not.toMatch(/[ぁ-んァ-ン一-龥]/);
  });
});

describe('はじめの手順: GitHub の接続が第一、CLI が第二', () => {
  const empty = () =>
    data({
      findings: [],
      incidents: [],
      findingCounts: { malicious: 0, vulnerable: 0 },
      setup: { projects: 0, vendors: 1 },
    });

  it('GitHub の接続が設定されているときは、チーム付きの「GitHub を接続する」を先に出し、CLI は代わりの道として添える', () => {
    render(<OverviewView data={empty()} githubConfigured />, {
      wrapper: i18nWrapper('ja'),
    });
    const setup = screen.getByTestId('overview-setup');
    const links = within(setup).getAllByRole('link');
    expect(links[0]).toHaveTextContent('GitHub を接続する');
    expect(links[0]).toHaveAttribute(
      'href',
      '/dashboard/settings/github?team=t1'
    );
    expect(
      within(setup).getByRole('link', { name: 'プロジェクトを作成する' })
    ).toBeInTheDocument();
    expect(setup).toHaveTextContent('CLI で照合できます');
  });

  it('設定されていない環境では、GitHub の接続を出さない（今までの手順のまま）', () => {
    render(<OverviewView data={empty()} />, { wrapper: i18nWrapper('ja') });
    const setup = screen.getByTestId('overview-setup');
    expect(
      within(setup).queryByRole('link', { name: 'GitHub を接続する' })
    ).toBeNull();
    expect(setup).toHaveTextContent('CI に照合のステップを追加すると');
  });

  it('プロジェクトがあるチームには、GitHub の接続を出さない', () => {
    render(
      <OverviewView
        data={data({ setup: { projects: 1, vendors: 0 } })}
        githubConfigured
      />,
      { wrapper: i18nWrapper('ja') }
    );
    expect(screen.queryByTestId('setup-github')).toBeNull();
  });
});

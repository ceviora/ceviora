/**
 * The history section of the project screen: closed at first and silent until it is opened, then it reads the
 * project's history, says a failure as a failure, words the person who confirmed, and pages without repeating an item.
 */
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
import HistoryPanel from '@/app/dashboard/projects/HistoryPanel';
import ProjectDetailView from '@/app/dashboard/projects/ProjectDetailView';
import type { HistoryApi } from '@/app/dashboard/projects/history-api';
import {
  readHistoryPage,
  type HistoryItem,
  type HistoryPage,
} from '@/app/dashboard/projects/history-model';
import { getMessages } from '@/app/lib/i18n/messages';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

// The list of the findings has its own tests: here only the function it is given to confirm a response matters
const inboxProps = vi.hoisted(() => ({
  current: null as
    | ((p: { onAcknowledgeFinding: (id: string) => Promise<unknown> }) => void)
    | null,
}));
vi.mock('@/app/dashboard/inbox/InboxList', () => ({
  InboxList: (p: {
    onAcknowledgeFinding: (id: string) => Promise<unknown>;
  }) => {
    inboxProps.current?.(p);
    return null;
  },
}));

afterEach(cleanup);

const PROJECT = '11111111-1111-4111-8111-111111111111';

const item = (over: Partial<HistoryItem> = {}): HistoryItem => ({
  id: 'i1',
  ecosystem: 'npm',
  name: 'left-pad',
  version: '1.0.0',
  firstSeenAt: '2026-11-01T12:00:00.000Z',
  openedAt: '2026-11-01T12:00:00.000Z',
  resolvedAt: '2026-11-10T12:00:00.000Z',
  isMalicious: false,
  acknowledgedAt: null,
  acknowledgedBy: null,
  advisoryCount: 1,
  advisories: [
    {
      id: 'GHSA-aaaa',
      summary: 'a summary',
      withdrawn: false,
      isMalicious: false,
    },
  ],
  ...over,
});
const page = (
  items: HistoryItem[],
  nextCursor: string | null = null
): HistoryPage => ({ items, nextCursor });

function makeApi(first: HistoryPage = page([item()])) {
  return {
    listHistory: vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, data: first }),
  } as HistoryApi & { listHistory: ReturnType<typeof vi.fn> };
}

const show = (api: HistoryApi, locale: 'ja' | 'en' = 'ja') =>
  render(<HistoryPanel projectId={PROJECT} api={api} />, {
    wrapper: i18nWrapper(locale),
  });

const openIt = (locale: 'ja' | 'en' = 'ja') =>
  fireEvent.click(
    screen.getByRole('button', {
      name: getMessages(locale).projects.history.title,
    })
  );

describe('HistoryPanel', () => {
  it('is closed at first and asks the server for nothing', async () => {
    const api = makeApi();
    show(api);
    const toggle = screen.getByRole('button', {
      name: getMessages('ja').projects.history.title,
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await new Promise(r => setTimeout(r, 20));
    expect(api.listHistory).not.toHaveBeenCalled();
    expect(screen.queryByTestId('history-item')).toBeNull();
  });

  it('reads the history once when opened, and keeps it when closed and opened again', async () => {
    const api = makeApi();
    show(api);
    openIt();
    expect(
      screen.getByRole('button', { name: /依存の対応の履歴/ })
    ).toHaveAttribute('aria-expanded', 'true');
    await screen.findByText(/left-pad@1\.0\.0/);
    expect(api.listHistory).toHaveBeenCalledTimes(1);
    expect(api.listHistory.mock.calls[0]![0]).toBe(PROJECT);
    openIt();
    expect(
      screen.getByRole('button', { name: /依存の対応の履歴/ })
    ).toHaveAttribute('aria-expanded', 'false');
    openIt();
    expect(api.listHistory).toHaveBeenCalledTimes(1);
  });

  it('says what "resolved" means, in Japanese and English, without saying fixed', async () => {
    const ja = show(makeApi());
    expect(
      screen.getByText(
        '解決は、そのバージョンが読み取った lockfile から無くなったか、アドバイザリが当たらなくなったことを指します。'
      )
    ).toBeInTheDocument();
    expect(ja.container.textContent).not.toMatch(/修正した|直した/);
    cleanup();
    show(makeApi(), 'en');
    openIt('en');
    await screen.findByText(/left-pad@1\.0\.0/);
    expect(screen.getByText(/^Resolved means the version/)).toBeInTheDocument();
    expect(screen.getByText(/Resolved Nov 10, 2026/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /history/i })).toBeTruthy();
  });

  it('shows the resolution date and the advisories with the attribution', async () => {
    show(makeApi());
    openIt();
    const row = await screen.findByTestId('history-item');
    expect(row).toHaveTextContent('解決 2026/11/10');
    expect(row).toHaveTextContent('脆弱なバージョン · npm');
    expect(row).toHaveTextContent('自動で解消');
    expect(screen.getByText('a summary')).toBeInTheDocument();
    expect(screen.getByTestId('history-attribution')).toHaveTextContent(
      /osv\.dev/
    );
  });

  it.each([
    [
      { kind: 'named', name: 'Alice', former: false },
      'Aliceが確認（2026/11/09）',
    ],
    [{ kind: 'named', name: 'Bob', former: true }, 'Bob（元メンバー）が確認'],
    [{ kind: 'unnamed', former: false }, '名前未設定のメンバーが確認'],
    [
      { kind: 'unnamed', former: true },
      '名前未設定のメンバー（元メンバー）が確認',
    ],
    [{ kind: 'deleted' }, '削除された利用者が確認'],
  ] as const)('words the person who confirmed: %j', async (actor, text) => {
    show(
      makeApi(
        page([
          item({
            isMalicious: true,
            acknowledgedAt: '2026-11-09T12:00:00.000Z',
            acknowledgedBy: actor,
          }),
        ])
      )
    );
    openIt();
    expect(await screen.findByTestId('history-actor')).toHaveTextContent(text);
  });

  it('marks a withdrawn advisory and says when the list is cut', async () => {
    show(
      makeApi(
        page([
          item({
            advisoryCount: 60,
            advisories: [
              {
                id: 'GHSA-w',
                summary: null,
                withdrawn: true,
                isMalicious: false,
              },
            ],
          }),
        ])
      )
    );
    openIt();
    await screen.findByTestId('history-item');
    expect(
      screen.getByText(/アドバイザリ 60 件（先頭 1 件を表示）/)
    ).toBeTruthy();
    expect(screen.getByText('(取り下げ済み)')).toBeInTheDocument();
  });

  it('shows an empty history as empty', async () => {
    show(makeApi(page([])));
    openIt();
    expect(await screen.findByTestId('history-empty')).toBeInTheDocument();
  });

  it('shows a failure with a retry, not an empty history', async () => {
    const api = makeApi();
    api.listHistory.mockResolvedValueOnce({ ok: false, status: 500 });
    show(api);
    openIt();
    const error = await screen.findByTestId('history-error');
    expect(screen.queryByTestId('history-empty')).toBeNull();
    fireEvent.click(within(error).getByRole('button'));
    await screen.findByText(/left-pad@1\.0\.0/);
    expect(api.listHistory).toHaveBeenCalledTimes(2);
  });

  it('shows more without repeating an item, moves the focus to the first new one and says how many came', async () => {
    const api = makeApi(page([item({ id: 'a', name: 'a' })], 'CUR1'));
    api.listHistory
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: page([item({ id: 'a', name: 'a' })], 'CUR1'),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: page([
          item({ id: 'a', name: 'a' }),
          item({ id: 'b', name: 'b' }),
        ]),
      });
    show(api);
    openIt();
    await screen.findByText(/^a@1\.0\.0/);
    fireEvent.click(screen.getByRole('button', { name: 'もっと見る' }));
    await screen.findByText(/^b@1\.0\.0/);
    expect(api.listHistory.mock.calls[1]![2]).toBe('CUR1');
    expect(screen.getAllByTestId('history-item')).toHaveLength(2);
    await waitFor(() =>
      expect(screen.getAllByTestId('history-item')[1]).toHaveFocus()
    );
    expect(screen.getByRole('status', { hidden: true })).toBeTruthy();
    expect(screen.getByText('1 件を追加で読み込みました')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'もっと見る' })).toBeNull();
  });

  it('says when more could not be loaded and lets the person try again', async () => {
    const api = makeApi(page([item()], 'CUR1'));
    api.listHistory.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: page([item()], 'CUR1'),
    });
    api.listHistory.mockResolvedValueOnce({ ok: false, status: 500 });
    show(api);
    openIt();
    await screen.findByText(/left-pad@1\.0\.0/);
    fireEvent.click(screen.getByRole('button', { name: 'もっと見る' }));
    await screen.findByText(/続きを読み込めませんでした/);
    expect(screen.getByRole('button', { name: 'もっと見る' })).toBeTruthy();
    // said by a screen reader too, without moving the focus
    expect(
      screen.getByText(/続きを読み込めませんでした/).closest('[role="status"]')
    ).not.toBeNull();
  });

  it('hides the list when it is closed again', async () => {
    show(makeApi());
    openIt();
    const row = await screen.findByTestId('history-item');
    expect(row).toBeVisible();
    openIt();
    expect(row).not.toBeVisible();
  });

  it('shows the first detection only when it is another day than the current one', async () => {
    show(
      makeApi(
        page([
          item({
            id: 'a',
            name: 'again',
            openedAt: '2026-11-05T12:00:00.000Z',
          }),
          item({ id: 'b', name: 'once' }),
        ])
      )
    );
    openIt();
    const [again, once] = await screen.findAllByTestId('history-item');
    expect(again).toHaveTextContent('最初の検知 2026/11/01');
    expect(again).toHaveTextContent('検知 2026/11/05');
    expect(once).not.toHaveTextContent('最初の検知');
  });

  const ok = (data: HistoryPage) => ({ ok: true, status: 200, data });
  const more = () => screen.getByRole('button', { name: 'もっと見る' });

  it('asks once when "show more" is pressed twice', async () => {
    const api = makeApi(page([item({ id: 'a', name: 'a' })], 'CUR1'));
    show(api);
    openIt();
    await screen.findByText(/^a@1\.0\.0/);
    api.listHistory.mockResolvedValueOnce(
      ok(page([item({ id: 'b', name: 'b' })]))
    );
    const button = more();
    fireEvent.click(button);
    fireEvent.click(button);
    await screen.findByText(/^b@1\.0\.0/);
    expect(api.listHistory).toHaveBeenCalledTimes(2);
  });

  it('keeps the focus in the list when the next page is empty and the button goes away', async () => {
    const api = makeApi(page([item({ id: 'a' }), item({ id: 'b' })], 'CUR1'));
    show(api);
    openIt();
    await screen.findAllByTestId('history-item');
    api.listHistory.mockResolvedValueOnce(ok(page([])));
    more().focus();
    fireEvent.click(more());
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'もっと見る' })).toBeNull()
    );
    await waitFor(() =>
      expect(screen.getAllByTestId('history-item')[1]).toHaveFocus()
    );
  });

  it('drops a page that was asked for before the history was read again', async () => {
    const api = makeApi(page([item({ id: 'a', name: 'a' })], 'CUR1'));
    const view = show(api);
    openIt();
    await screen.findByText(/^a@1\.0\.0/);
    let late: (v: unknown) => void = () => {};
    api.listHistory
      .mockReturnValueOnce(new Promise(r => (late = r)))
      .mockResolvedValueOnce(ok(page([item({ id: 'n', name: 'newer' })])));
    fireEvent.click(more());
    view.rerender(<HistoryPanel projectId={PROJECT} api={api} changes={1} />);
    await screen.findByText(/^newer@1\.0\.0/);
    await act(async () => late(ok(page([item({ id: 'b', name: 'b' })]))));
    expect(screen.getAllByTestId('history-item')).toHaveLength(1);
    expect(screen.queryByText(/追加で読み込みました/)).toBeNull();
  });

  it('gives the focus to the heading when the item that had it goes away with a new reading', async () => {
    const api = makeApi(page([item({ id: 'a', name: 'a' })], 'CUR1'));
    const view = show(api);
    openIt();
    await screen.findByText(/^a@1\.0\.0/);
    api.listHistory.mockResolvedValueOnce(
      ok(page([item({ id: 'b', name: 'b' })]))
    );
    fireEvent.click(more());
    await waitFor(() =>
      expect(screen.getAllByTestId('history-item')[1]).toHaveFocus()
    );
    api.listHistory.mockResolvedValueOnce(
      ok(page([item({ id: 'a', name: 'a' })]))
    );
    view.rerender(<HistoryPanel projectId={PROJECT} api={api} changes={1} />);
    await waitFor(() =>
      expect(screen.getAllByTestId('history-item')).toHaveLength(1)
    );
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /依存の対応の履歴/ })
      ).toHaveFocus()
    );
  });

  it('does not take the focus from a person who had left the list', async () => {
    const api = makeApi(page([item({ id: 'a', name: 'a' })], 'CUR1'));
    const view = show(api);
    openIt();
    await screen.findByText(/^a@1\.0\.0/);
    api.listHistory.mockResolvedValueOnce(
      ok(page([item({ id: 'b', name: 'b' })]))
    );
    fireEvent.click(more());
    await waitFor(() =>
      expect(screen.getAllByTestId('history-item')[1]).toHaveFocus()
    );
    act(() => screen.getAllByTestId('history-item')[1]!.blur());
    api.listHistory.mockResolvedValueOnce(
      ok(page([item({ id: 'a', name: 'a' })]))
    );
    view.rerender(<HistoryPanel projectId={PROJECT} api={api} changes={1} />);
    await waitFor(() =>
      expect(screen.getAllByTestId('history-item')).toHaveLength(1)
    );
    expect(document.body).toHaveFocus();
  });

  it('gives the focus back also when the window had lost it before the item went away', async () => {
    const api = makeApi(page([item({ id: 'a', name: 'a' })], 'CUR1'));
    const view = show(api);
    openIt();
    await screen.findByText(/^a@1\.0\.0/);
    api.listHistory.mockResolvedValueOnce(
      ok(page([item({ id: 'b', name: 'b' })]))
    );
    fireEvent.click(more());
    await waitFor(() =>
      expect(screen.getAllByTestId('history-item')[1]).toHaveFocus()
    );
    // Another window: the element gets a blur and stays the active one
    fireEvent.focusOut(screen.getAllByTestId('history-item')[1]!);
    api.listHistory.mockResolvedValueOnce(
      ok(page([item({ id: 'a', name: 'a' })]))
    );
    view.rerender(<HistoryPanel projectId={PROJECT} api={api} changes={1} />);
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /依存の対応の履歴/ })
      ).toHaveFocus()
    );
  });

  it('gives the focus back when the next page and a new reading come at the same time', async () => {
    const api = makeApi(page([item({ id: 'a', name: 'a' })], 'CUR1'));
    const view = show(api);
    openIt();
    await screen.findByText(/^a@1\.0\.0/);
    let next: (v: unknown) => void = () => {};
    let again: (v: unknown) => void = () => {};
    api.listHistory
      .mockReturnValueOnce(new Promise(r => (next = r)))
      .mockReturnValueOnce(new Promise(r => (again = r)));
    act(() => more().focus());
    fireEvent.click(more());
    view.rerender(<HistoryPanel projectId={PROJECT} api={api} changes={1} />);
    await act(async () => {
      next(ok(page([item({ id: 'b', name: 'b' })])));
      again(ok(page([item({ id: 'a', name: 'a' })])));
    });
    expect(screen.queryByRole('button', { name: /もっと見る/ })).toBeNull();
    expect(
      screen.getByRole('button', { name: /依存の対応の履歴/ })
    ).toHaveFocus();
  });

  it('is not read by a change while it was never opened', async () => {
    const api = makeApi();
    const view = show(api);
    view.rerender(<HistoryPanel projectId={PROJECT} api={api} changes={1} />);
    await new Promise(r => setTimeout(r, 20));
    expect(api.listHistory).not.toHaveBeenCalled();
  });
});

describe('the history section in the project screen', () => {
  const project = {
    id: PROJECT,
    teamId: 'team-1',
    name: 'Web App',
    slug: 'web-app',
    createdAt: '2026-11-01T00:00:00Z',
    team: { id: 'team-1', name: 'Platform' },
  };

  it.each(['OWNER', 'VIEWER'] as const)(
    'is below the findings, closed, and asks nothing for a %s',
    async role => {
      const api = makeApi();
      const findings = {
        listProjectFindings: vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          data: {
            findings: [],
            truncated: false,
            nextCursor: null,
            limit: 200,
            counts: { malicious: 0, vulnerable: 0 },
          },
        }),
        acknowledgeFinding: vi.fn(),
      };
      render(
        <ProjectDetailView
          state="ready"
          project={project}
          role={role}
          onDeleted={vi.fn()}
          findingsApi={findings}
          historyApi={api}
        />,
        { wrapper: i18nWrapper() }
      );
      const findingsPanel = screen.getByTestId('findings-panel');
      const history = screen.getByTestId('history-panel');
      expect(
        findingsPanel.compareDocumentPosition(history) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      await screen.findByTestId('findings-empty');
      expect(api.listHistory).not.toHaveBeenCalled();
    }
  );
});

describe('confirming a response in the project screen', () => {
  it('moves the version to an opened history without a reload of the screen', async () => {
    const api = makeApi(page([]));
    const compromised = {
      id: '22222222-2222-4222-8222-222222222222',
      ecosystem: 'npm',
      name: 'evil',
      version: '1.0.0',
      isMalicious: true,
      openedAt: '2026-11-01T12:00:00.000Z',
      resolvedAt: '2026-11-02T12:00:00.000Z',
      acknowledgedAt: null,
      severity: null,
      withdrawn: false,
      project: { id: PROJECT, name: 'Web App' },
      advisories: [],
      advisoryCount: 1,
    };
    let acknowledge: ((id: string) => Promise<unknown>) | null = null;
    inboxProps.current = p => (acknowledge = p.onAcknowledgeFinding);
    const list = (findings: unknown[]) => ({
      ok: true,
      status: 200,
      data: {
        findings,
        truncated: false,
        nextCursor: null,
        limit: 200,
        counts: { malicious: findings.length, vulnerable: 0 },
      },
    });
    render(
      <ProjectDetailView
        state="ready"
        project={{
          id: PROJECT,
          teamId: 'team-1',
          name: 'Web App',
          slug: 'web-app',
          createdAt: '2026-11-01T00:00:00Z',
          team: { id: 'team-1', name: 'Platform' },
        }}
        role="MEMBER"
        onDeleted={vi.fn()}
        findingsApi={{
          listProjectFindings: vi
            .fn()
            .mockResolvedValueOnce(list([compromised]))
            .mockResolvedValue(list([])),
          acknowledgeFinding: vi.fn().mockResolvedValue('ok'),
        }}
        historyApi={api}
      />,
      { wrapper: i18nWrapper() }
    );
    await waitFor(() => expect(acknowledge).not.toBeNull());
    openIt();
    await screen.findByTestId('history-empty');
    api.listHistory.mockResolvedValue({
      ok: true,
      status: 200,
      data: page([item({ id: 'e', name: 'evil', isMalicious: true })]),
    });
    await act(async () => {
      await acknowledge!(compromised.id);
    });
    expect(await screen.findByTestId('history-item')).toHaveTextContent(
      'evil@1.0.0'
    );
    expect(api.listHistory).toHaveBeenCalledTimes(2);
  });
});

describe('readHistoryPage', () => {
  const good = {
    ...item(),
  };
  it('reads a page', () => {
    expect(readHistoryPage({ items: [good], nextCursor: null })).toEqual({
      items: [good],
      nextCursor: null,
    });
  });

  it.each([
    ['no items', { nextCursor: null }],
    ['a cursor that is not a string', { items: [], nextCursor: 3 }],
    [
      'an item without a name',
      { items: [{ ...good, name: undefined }], nextCursor: null },
    ],
    [
      'an actor of another kind',
      { items: [{ ...good, acknowledgedBy: { kind: 'x' } }], nextCursor: null },
    ],
    [
      'a named actor without the former flag',
      {
        items: [{ ...good, acknowledgedBy: { kind: 'named', name: 'A' } }],
        nextCursor: null,
      },
    ],
    [
      'an advisory of the wrong shape',
      { items: [{ ...good, advisories: [{ id: 1 }] }], nextCursor: null },
    ],
    ['a body that is not an object', 'x'],
  ])('refuses %s', (_name, body) => {
    expect(readHistoryPage(body)).toBeUndefined();
  });
});

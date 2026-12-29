/**
 * The inbox says when the open vendor incidents were cut at the server's limit (the newest are shown), instead of
 * dropping the `truncated` flag the API returns.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  render as rtlRender,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import InboxView from '@/app/dashboard/inbox/InboxView';
import { useInbox } from '@/app/dashboard/inbox/useInbox';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const api = (truncated: boolean, includeDone = false) => ({
  listTeams: vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    data: [{ id: 't-1', name: 'Platform' }],
  }),
  listFindings: vi.fn().mockResolvedValue({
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
  listOpenIncidents: vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    data: { incidents: [], truncated },
  }),
  listIncidents: vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    data: { incidents: [], truncated: false },
  }),
  acknowledge: vi.fn(),
  acknowledgeFinding: vi.fn(),
  countProjects: vi.fn(),
  countVendors: vi.fn(),
  listWorkflowFindings: vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    data: { enabled: true, stopped: false, findings: [], truncated: false },
  }),
  includeDone,
});

describe('useInbox incidentsTruncated', () => {
  it('carries the open list truncated flag', async () => {
    const { result } = renderHook(() => useInbox({ api: api(true) as never }));
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.incidentsTruncated).toBe(true);
  });

  it('is false when the server did not cut the list', async () => {
    const { result } = renderHook(() => useInbox({ api: api(false) as never }));
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.incidentsTruncated).toBe(false);
  });

  it('carries the truncated flag of the "show acknowledged" list too', async () => {
    const a = {
      ...api(false),
      listIncidents: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        data: { incidents: [], truncated: true },
      }),
    };
    const { result } = renderHook(() =>
      useInbox({ api: a as never, includeDone: true })
    );
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(a.listIncidents).toHaveBeenCalled();
    expect(result.current.incidentsTruncated).toBe(true);
  });

  it('is false for "show acknowledged" when that list was not cut, though the open list was', async () => {
    const { result } = renderHook(() =>
      useInbox({ api: api(true) as never, includeDone: true })
    );
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.incidentsTruncated).toBe(false);
  });
});

describe('useInbox incidentsIncludeDone', () => {
  it("keeps the loaded list's kind until the new list arrives", async () => {
    let finish!: (v: unknown) => void;
    const a = {
      ...api(true),
      listIncidents: vi.fn(
        () =>
          new Promise(resolve => {
            finish = resolve;
          })
      ),
    };
    const { result, rerender } = renderHook(
      ({ done }: { done: boolean }) =>
        useInbox({ api: a as never, includeDone: done }),
      { initialProps: { done: false } }
    );
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.incidentsIncludeDone).toBe(false);
    expect(result.current.incidentsTruncated).toBe(true);

    rerender({ done: true });
    await waitFor(() => expect(a.listIncidents).toHaveBeenCalled());
    // the toggle is on, the new list has not arrived: the data is still the open list's
    expect(result.current.incidentsIncludeDone).toBe(false);
    expect(result.current.incidentsTruncated).toBe(true);

    await act(async () =>
      finish({
        ok: true,
        status: 200,
        data: { incidents: [], truncated: true },
      })
    );
    await waitFor(() => expect(result.current.incidentsIncludeDone).toBe(true));
  });
});

describe('InboxView truncated incidents', () => {
  const data = (over: Record<string, unknown> = {}) => ({
    state: 'ready',
    teams: [{ id: 't-1', name: 'Platform' }],
    teamId: 't-1',
    selectTeam: vi.fn(),
    retry: vi.fn(),
    findings: [],
    incidents: [],
    incidentsTruncated: false,
    truncated: false,
    nextCursor: null,
    limit: 200,
    findingCounts: { malicious: 0, vulnerable: 0 },
    workflow: [],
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
  });
  const view = (d: object, locale: 'ja' | 'en' = 'ja', showDone = false) =>
    rtlRender(
      <InboxView
        data={d as never}
        showDone={showDone}
        onShowDoneChange={() => {}}
      />,
      { wrapper: i18nWrapper(locale) }
    );

  it('says the newest are shown, as a status', () => {
    view(data({ incidentsTruncated: true }));
    const note = screen.getByTestId('inbox-incidents-truncated');
    expect(note.getAttribute('role')).toBe('status');
    expect(note.textContent).toContain('新しいものから表示');
  });

  it('says it in English too', () => {
    view(data({ incidentsTruncated: true }), 'en');
    expect(
      screen.getByTestId('inbox-incidents-truncated').textContent
    ).toContain('newest are shown');
  });

  it('words the note for the "show acknowledged" list with the count and the way to see the open ones', () => {
    view(
      data({
        incidentsTruncated: true,
        incidentsIncludeDone: true,
        incidents: Array.from({ length: 100 }, (_, i) => ({ id: `i-${i}` })),
      }),
      'ja',
      true
    );
    const text = screen.getByTestId('inbox-incidents-truncated').textContent;
    expect(text).toContain('新しい 100 件');
    expect(text).toContain('確認済みも表示');
    expect(text).toContain('それより古いものは');
    expect(text).not.toContain('すべて');
    expect(text).not.toContain('未確認の事案が多いため');
  });

  it('says it in English for the "show acknowledged" list', () => {
    view(
      data({ incidentsTruncated: true, incidentsIncludeDone: true }),
      'en',
      true
    );
    const text = screen.getByTestId('inbox-incidents-truncated').textContent;
    expect(text).toContain('Show acknowledged');
    expect(text).not.toContain('every');
  });

  it('picks the note by the list that was loaded, not by the toggle (the toggle changes before the new list arrives)', () => {
    // toggle just switched on, but the list on screen is still the open one
    view(
      data({ incidentsTruncated: true, incidentsIncludeDone: false }),
      'ja',
      true
    );
    expect(
      screen.getByTestId('inbox-incidents-truncated').textContent
    ).toContain('未確認の事案が多いため');
  });

  it('says nothing when the list was not cut', () => {
    view(data());
    expect(screen.queryByTestId('inbox-incidents-truncated')).toBeNull();
  });
});

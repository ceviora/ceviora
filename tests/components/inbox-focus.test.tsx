/**
 * The inbox keeps the keyboard focus while a request is out and says a failure with an alert (WCAG 2.4.3, 3.3.1):
 * the acknowledge buttons and "load more" are aria-disabled (not disabled) and give the focus back afterwards.
 */
import { useState } from 'react';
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
import { InboxList } from '@/app/dashboard/inbox/InboxList';
import InboxView from '@/app/dashboard/inbox/InboxView';
import type { InboxData } from '@/app/dashboard/inbox/useInbox';
import {
  buildInbox,
  type FindingItem,
  type IncidentItem,
} from '@/app/dashboard/inbox/model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const render = (ui: React.ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper('ja') });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => (resolve = res));
  return { promise, resolve };
}

const finding = {
  id: 'f1',
  name: 'evil',
  version: '1.0.0',
  isMalicious: true,
  resolvedAt: '2026-11-12T06:00:00Z',
  acknowledgedAt: null,
  detectedAt: '2026-11-10T00:00:00Z',
  project: { id: 'p1', name: 'web' },
  advisory: { id: 'GHSA-x', summary: 's' },
} as unknown as FindingItem;

const incident = {
  id: 'i-1',
  title: 'Key leak',
  sourceUrl: 'https://acme.example/incident',
  publishedAt: '2026-11-01T00:00:00.000Z',
  confidence: 'confirmed',
  vendor: {
    id: 'v-1',
    slug: 'acme',
    displayName: 'Acme',
    aliases: [],
    domains: [],
    revokePlaybook: [],
  },
  notice: { id: 'n-1', notifiedAt: null, acknowledgedAt: null },
} as unknown as IncidentItem;

const ackButton = () => screen.getByRole('button', { name: /確認済みにする/ });

describe('InboxList acknowledge focus', () => {
  it('a finding: the button keeps the focus while the request is out, and a second press is ignored', async () => {
    const d = deferred<'failed'>();
    const onAcknowledgeFinding = vi.fn().mockReturnValue(d.promise);
    render(
      <InboxList
        items={buildInbox([finding], [], { includeDone: false })}
        teamId="t1"
        onAcknowledgeFinding={onAcknowledgeFinding}
        headingLevel="h2"
      />
    );
    ackButton().focus();
    fireEvent.click(ackButton());
    await waitFor(() =>
      expect(ackButton()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(ackButton()).not.toBeDisabled();
    expect(document.activeElement).toBe(ackButton());
    fireEvent.click(ackButton());
    expect(onAcknowledgeFinding).toHaveBeenCalledTimes(1);
    d.resolve('failed');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('もう一度お試しください');
    expect(document.activeElement).toBe(ackButton());
    expect(ackButton()).not.toHaveAttribute('aria-disabled');
  });

  it('a vendor incident: a failure leaves the focus on the button and an alert', async () => {
    const onAcknowledge = vi.fn().mockResolvedValue({ ok: false, status: 429 });
    render(
      <InboxList
        items={buildInbox([], [incident], { includeDone: false })}
        teamId="t1"
        onAcknowledge={onAcknowledge}
        headingLevel="h2"
      />
    );
    ackButton().focus();
    fireEvent.click(ackButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('時間を置いて');
    await waitFor(() => expect(document.activeElement).toBe(ackButton()));
  });

  it('when the acknowledged item leaves the list the focus goes to the list, not the page', async () => {
    function Host() {
      const [items, setItems] = useState(
        buildInbox([finding], [], { includeDone: false })
      );
      return (
        <InboxList
          items={items}
          teamId="t1"
          onAcknowledgeFinding={async () => {
            setItems([]);
            return 'ok';
          }}
          headingLevel="h2"
        />
      );
    }
    render(<Host />);
    ackButton().focus();
    fireEvent.click(ackButton());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('inbox-list'))
    );
  });
});

function data(over: Partial<InboxData> = {}): InboxData {
  return {
    state: 'ready',
    teams: [{ id: 't-1', name: 'Platform' }],
    teamId: 't-1',
    selectTeam: vi.fn(),
    retry: vi.fn(),
    findings: [finding],
    incidents: [],
    workflow: [],
    truncated: true,
    nextCursor: 'c1',
    limit: 200,
    findingCounts: { malicious: 1, vulnerable: 0 },
    byProject: null,
    projects: null,
    incidentsTruncated: false,
    incidentsIncludeDone: false,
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
  } as InboxData;
}

describe('InboxView load more focus', () => {
  const view = (d: InboxData) => (
    <InboxView data={d} showDone={false} onShowDoneChange={vi.fn()} />
  );
  const more = () => screen.getByTestId('inbox-load-more');

  it('the button is aria-disabled (not disabled) while the page loads, keeps the focus and does not load twice', () => {
    const loadMore = vi.fn();
    const { rerender } = render(view(data({ loadMore })));
    more().focus();
    fireEvent.click(more());
    expect(loadMore).toHaveBeenCalledTimes(1);
    rerender(view(data({ loadMore, loadingMore: true })));
    expect(more()).toHaveAttribute('aria-disabled', 'true');
    expect(more()).not.toBeDisabled();
    expect(document.activeElement).toBe(more());
    fireEvent.click(more());
    expect(loadMore).toHaveBeenCalledTimes(1);
  });

  it('a failure is an alert, and the focus is still on the button', () => {
    const { rerender } = render(view(data()));
    more().focus();
    rerender(view(data({ loadingMore: true })));
    rerender(view(data({ loadMoreFailed: true })));
    expect(screen.getByRole('alert')).toHaveTextContent('読み込めませんでした');
    expect(document.activeElement).toBe(more());
  });

  const second = {
    ...finding,
    id: 'f2',
    name: 'evil2',
  } as unknown as FindingItem;
  const grown = (d: InboxData, over: Partial<InboxData> = {}) =>
    ({ ...d, findings: [finding, second], ...over }) as InboxData;
  const askAndLoad = (d: InboxData) => {
    const r = render(view(d));
    more().focus();
    fireEvent.click(more());
    r.rerender(view({ ...d, loadingMore: true } as InboxData));
    return r;
  };

  it('last page: the count is in a plain paragraph (not a live region) and the focus goes to it', async () => {
    const d = data();
    const { rerender } = askAndLoad(d);
    rerender(view(grown(d, { nextCursor: null, truncated: false })));
    const text = await screen.findByText(/続きを読み込みました（現在 2 件）/);
    expect(text).not.toHaveAttribute('role');
    expect(text.closest('[role="status"]')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(text));
  });

  it('more pages left: the button stays, and the count is told by the live region (the focus does not move)', async () => {
    const d = data();
    const { rerender } = askAndLoad(d);
    rerender(view(grown(d)));
    const text = await screen.findByText(/続きを読み込みました（現在 2 件）/);
    expect(text.closest('[role="status"]')).not.toBeNull();
    expect(document.activeElement).toBe(more());
  });

  it('a request the screen dropped (nothing was added) says nothing', () => {
    const d = data();
    const { rerender } = askAndLoad(d);
    rerender(view(d));
    expect(screen.queryByText(/続きを読み込みました/)).toBeNull();
  });

  it('a reload the screen did by itself says nothing', () => {
    const d = data();
    const { rerender } = render(view(d));
    rerender(view({ ...d, loadingMore: true } as InboxData));
    rerender(view(grown(d)));
    expect(screen.queryByText(/続きを読み込みました/)).toBeNull();
  });

  it('the text goes away when the team or the "show acknowledged" switch changes', async () => {
    const d = data();
    const first = askAndLoad(d);
    first.rerender(view(grown(d)));
    await screen.findByText(/続きを読み込みました/);
    first.rerender(view(grown(d, { teamId: 't-2' })));
    expect(screen.queryByText(/続きを読み込みました/)).toBeNull();
    cleanup();
    const next = askAndLoad(d);
    next.rerender(view(grown(d)));
    await screen.findByText(/続きを読み込みました/);
    next.rerender(
      <InboxView data={grown(d)} showDone onShowDoneChange={vi.fn()} />
    );
    expect(screen.queryByText(/続きを読み込みました/)).toBeNull();
  });
});

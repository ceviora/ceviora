/**
 * The tools for a long inbox: one card with the affected projects, the filter, the warning on a project that is not
 * being checked, and what the empty inbox says when nothing is checked. And the field that narrows a long catalog.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import InboxView from '@/app/dashboard/inbox/InboxView';
import VendorsView from '@/app/dashboard/vendors/VendorsView';
import OverviewView from '@/app/dashboard/OverviewView';
import inbox from '@/app/lib/i18n/messages/inbox';
import projects from '@/app/lib/i18n/messages/projects';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
afterEach(cleanup);

const finding = (id: string, project: string, name = 'vite', severity = 4) => ({
  id,
  ecosystem: 'npm',
  name,
  version: '1.0.0',
  isMalicious: false,
  openedAt: '2026-12-20T00:00:00.000Z',
  firstSeenAt: '2026-12-20T00:00:00.000Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: project, name: `App ${project}`, slug: project },
  advisory: { id: `GHSA-${name}`, summary: null, withdrawn: false },
  advisories: [
    {
      id: `GHSA-${name}`,
      summary: null,
      withdrawn: false,
      isMalicious: false,
      severity,
    },
  ],
});
const base = {
  state: 'ready',
  teams: [{ id: 't1', name: 'Platform' }],
  teamId: 't1',
  selectTeam: vi.fn(),
  retry: vi.fn(),
  findings: [] as unknown[],
  incidents: [],
  findingCounts: { malicious: 0, vulnerable: 0 },
  byProject: [],
  projects: [] as unknown[] | null,
  projectsFailed: false,
  workflow: [],
  workflowStopped: false,
  workflowFailed: false,
  workflowTruncated: false,
  incidentsTruncated: false,
  nextCursor: null as string | null,
  loadingMore: false,
  loadMoreFailed: false,
  setup: null,
};
const project = (id: string, state: string) => ({
  id,
  name: `App ${id}`,
  coverage: { state, checkedAt: null, workflowChecked: true },
});
const showInbox = (
  over: Partial<typeof base>,
  props: Record<string, unknown> = {}
) =>
  render(
    <InboxView
      data={{ ...base, ...over } as never}
      showDone={false}
      onShowDoneChange={vi.fn()}
      {...props}
    />,
    { wrapper: i18nWrapper('ja') }
  );

describe('inbox', () => {
  it('shows one card for a version in two projects, with a link to each, and warns about the one that is not checked', () => {
    showInbox({
      findings: [finding('1', 'a'), finding('2', 'b')],
      projects: [project('a', 'checked'), project('b', 'stopped')],
    });
    const card = screen.getByTestId('inbox-item');
    const list = within(card).getByTestId('inbox-projects');
    expect(list).toHaveTextContent('影響するプロジェクト 2 件');
    const [a, b] = within(list).getAllByRole('listitem');
    expect(within(a!).getByRole('link', { name: 'App a' })).toHaveAttribute(
      'href',
      '/dashboard/projects/a'
    );
    expect(within(a!).queryByTestId('coverage-warning')).toBeNull();
    expect(b).toHaveTextContent(projects.ja.coverage.state.stopped);
    expect(
      within(card).queryByRole('link', { name: inbox.ja.openProject })
    ).toBeNull();
  });

  it('a single finding keeps its link to the project, and carries the warning too', () => {
    showInbox({
      findings: [finding('1', 'b')],
      projects: [project('b', 'unread')],
    });
    const card = screen.getByTestId('inbox-item');
    expect(
      within(card).getByRole('link', { name: inbox.ja.openProject })
    ).toBeInTheDocument();
    expect(card).toHaveTextContent(projects.ja.coverage.state.unread);
  });

  it('filters what is shown and says when nothing matches', () => {
    const onFilterChange = vi.fn();
    const findings = [finding('1', 'a'), finding('2', 'a', 'low', 1)];
    showInbox({ findings }, { filter: 'urgent', onFilterChange });
    expect(screen.getAllByTestId('inbox-item')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText(inbox.ja.filterLabel), {
      target: { value: 'vendor' },
    });
    expect(onFilterChange).toHaveBeenCalledWith('vendor');
    cleanup();
    showInbox({ findings }, { filter: 'vendor', onFilterChange });
    expect(screen.getByTestId('inbox-filter-empty')).toHaveTextContent(
      inbox.ja.filterEmpty
    );
    cleanup();
    showInbox(
      { findings, nextCursor: 'c' },
      { filter: 'malicious', onFilterChange }
    );
    expect(screen.getByTestId('inbox-filter-empty')).toHaveTextContent(
      inbox.ja.filterEmptyMore
    );
  });

  it('says only what the next pages can add, and that no workflow is checked', () => {
    const more = { findings: [finding('1', 'a')], nextCursor: 'c' };
    const text = (filter: string, over = {}) => {
      showInbox({ ...more, ...over }, { filter, onFilterChange: vi.fn() });
      const said = screen.getByTestId('inbox-filter-empty').textContent;
      cleanup();
      return said;
    };
    expect(text('vendor')).toBe(inbox.ja.filterEmpty);
    expect(text('workflow')).toBe(inbox.ja.filterEmpty);
    const p = project('a', 'checked');
    p.coverage.workflowChecked = false;
    expect(text('workflow', { projects: [p] })).toBe(
      inbox.ja.filterEmptyWorkflow
    );
  });

  it('says a group may have more projects while pages are left', () => {
    showInbox({
      findings: [finding('1', 'a'), finding('2', 'b')],
      nextCursor: 'c',
    });
    expect(screen.getByTestId('inbox-projects')).toHaveTextContent(
      '影響するプロジェクト 2 件以上'
    );
  });

  it('is no all-clear, here or on the overview, when the projects could not be read', () => {
    showInbox({ projects: null, projectsFailed: true });
    expect(screen.getByTestId('inbox-empty')).toHaveTextContent(
      inbox.ja.coverageFailed
    );
    cleanup();
    render(
      <OverviewView
        data={{ ...base, projects: null, projectsFailed: true } as never}
      />,
      { wrapper: i18nWrapper('ja') }
    );
    expect(screen.getByTestId('overview-clear')).toHaveTextContent(
      inbox.ja.coverageFailed
    );
  });

  it('an empty inbox is not an all-clear while nothing, or not everything, is checked', () => {
    showInbox({ projects: [] });
    expect(screen.getByTestId('inbox-empty')).toHaveTextContent(
      inbox.ja.nothingChecked
    );
    cleanup();
    showInbox({ projects: [project('a', 'checked'), project('b', 'never')] });
    expect(screen.getByTestId('inbox-empty')).toHaveTextContent(
      '照合できていないプロジェクトが 1 件'
    );
    cleanup();
    showInbox({ projects: [project('a', 'checked')] });
    expect(screen.getByTestId('inbox-empty')).toHaveTextContent(inbox.ja.empty);
  });
});

describe('overview counts', () => {
  it('open the inbox with the filter of their kind', () => {
    render(<OverviewView data={{ ...base } as never} />, {
      wrapper: i18nWrapper('ja'),
    });
    const href = (k: string) =>
      screen.getByTestId(`kpi-${k}`).getAttribute('href');
    expect(href('vulnerable')).toBe('/dashboard/inbox?team=t1&kind=vulnerable');
    expect(href('vendorSuspected')).toBe(
      '/dashboard/inbox?team=t1&kind=vendor'
    );
  });
});

describe('finding a vendor in a long catalog', () => {
  const vendor = (i: number, over = {}) => ({
    id: `v${i}`,
    slug: `vendor-${i}`,
    displayName: `Vendor ${i}`,
    aliases: [],
    domains: [],
    revokePlaybook: [],
    ...over,
  });
  const show = (count: number, onAdd = vi.fn().mockResolvedValue(true)) => {
    render(
      <VendorsView
        state="ready"
        teams={[{ id: 't1', name: 'Platform', role: 'OWNER' }] as never}
        teamId="t1"
        onTeamChange={vi.fn()}
        role="OWNER"
        inventory={[]}
        catalog={[
          vendor(0, { displayName: 'Amazon Web Services', aliases: ['AWS'] }),
          ...Array.from({ length: count - 1 }, (_, i) => vendor(i + 1)),
        ]}
        incidents={[]}
        onAdd={onAdd}
        onRemove={vi.fn()}
        onAcknowledge={vi.fn()}
        candidates={{
          kind: 'ready',
          data: { enabled: false, stopped: false, candidates: [] },
        }}
        onDismissCandidate={vi.fn()}
      />,
      { wrapper: i18nWrapper('ja') }
    );
    return onAdd;
  };

  it('finds by an alias, takes the only match, and adds it', () => {
    const onAdd = show(12);
    fireEvent.change(screen.getByLabelText('名前で探す'), {
      target: { value: 'aws' },
    });
    expect(screen.getByLabelText('ベンダーを追加')).toHaveValue('v0');
    fireEvent.click(screen.getByRole('button', { name: '追加' }));
    expect(onAdd).toHaveBeenCalledWith('v0');
  });

  it('forgets what was typed once the list is short and the field is gone', () => {
    const props = (count: number) => ({
      state: 'ready' as const,
      teams: [{ id: 't1', name: 'Platform', role: 'OWNER' }] as never,
      teamId: 't1',
      onTeamChange: vi.fn(),
      role: 'OWNER' as const,
      inventory: [],
      catalog: Array.from({ length: count }, (_, i) => vendor(i)),
      incidents: [],
      onAdd: vi.fn(),
      onRemove: vi.fn(),
      onAcknowledge: vi.fn(),
      candidates: {
        kind: 'ready',
        data: { enabled: false, stopped: false, candidates: [] },
      } as never,
      onDismissCandidate: vi.fn(),
    });
    const { rerender } = render(<VendorsView {...props(11)} />, {
      wrapper: i18nWrapper('ja'),
    });
    fireEvent.change(screen.getByLabelText('名前で探す'), {
      target: { value: 'Vendor 3' },
    });
    rerender(<VendorsView {...props(10)} />);
    expect(screen.queryByLabelText('名前で探す')).toBeNull();
    expect(
      within(screen.getByLabelText('ベンダーを追加')).getAllByRole('option')
    ).toHaveLength(11);
  });

  it('offers no field for a short list', () => {
    show(5);
    expect(screen.queryByLabelText('名前で探す')).toBeNull();
  });
});

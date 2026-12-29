/**
 * The inbox's workflow items (ADR-0028 section 5): a new kind, ranked after the dependency findings and before the
 * suspected vendor breaches, never done (they close themselves), read strictly, and a failed read is an error rather
 * than an all-clear. Nothing here is sent anywhere else: the inbox is the only place they appear.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  render as rtlRender,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import {
  RANK,
  buildInbox,
  category,
  countInbox,
  isDone,
  type FindingItem,
  type WorkflowItem,
} from '@/app/dashboard/inbox/model';
import { readWorkflowFindings } from '@/app/dashboard/inbox/workflow-read';
import { InboxList } from '@/app/dashboard/inbox/InboxList';
import InboxView from '@/app/dashboard/inbox/InboxView';
import { useInbox } from '@/app/dashboard/inbox/useInbox';
import type { IncidentItem } from '@/app/dashboard/vendors/model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const SHA = 'e'.repeat(40);
const wf = (over: Partial<WorkflowItem> = {}): WorkflowItem => ({
  id: 'w-1',
  rule: 'pwn-request',
  title: 'Pull request code is checked out in a privileged workflow',
  fix: 'Do not check out the pull request head in these workflows.',
  severity: 'critical',
  path: '.github/workflows/pr.yml',
  job: 'build',
  step: 1,
  line: 21,
  href: `https://github.com/octo-org/app/blob/${SHA}/.github/workflows/pr.yml#L21`,
  openedAt: '2026-11-12T00:00:00.000Z',
  project: { id: 'p-1', name: 'Web App', slug: 'web-app' },
  repository: 'octo-org/app',
  lineMayShift: false,
  ...over,
});
const finding = (over: Partial<FindingItem> = {}): FindingItem => ({
  id: 'f-1',
  ecosystem: 'npm',
  name: 'left-pad',
  version: '1.0.0',
  isMalicious: false,
  openedAt: '2026-11-10T00:00:00.000Z',
  firstSeenAt: '2026-11-10T00:00:00.000Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: 'p-1', name: 'Web App', slug: 'web-app' },
  advisory: { id: 'GHSA-xxxx-yyyy-zzzz', summary: null, withdrawn: false },
  ...over,
});
const incident = (over: Partial<IncidentItem> = {}): IncidentItem => ({
  id: 'i-1',
  title: 'Acme breach',
  sourceUrl: null,
  publishedAt: '2026-11-11T00:00:00.000Z',
  confidence: 'suspected',
  vendor: {
    id: 'v',
    slug: 'acme',
    displayName: 'Acme',
    aliases: [],
    domains: [],
    revokePlaybook: [],
  },
  notice: { id: 'n', notifiedAt: null, acknowledgedAt: null },
  ...over,
});

afterEach(cleanup);

describe('the model', () => {
  it('ranks workflow after the dependency findings and before a suspected vendor breach, leaving the other ranks', () => {
    expect(RANK.vulnerable).toBeLessThan(RANK.workflow);
    expect(RANK.workflow).toBeLessThan(RANK.vendorSuspected);
    expect(RANK).toMatchObject({
      malicious: 0,
      vendorConfirmed: 1,
      vulnerable: 2,
      vendorSuspected: 3,
      withdrawn: 4,
    });
  });

  it('puts the items in that order, newest first within the workflow kind', () => {
    const items = buildInbox(
      [finding({ id: 'vuln' }), finding({ id: 'mal', isMalicious: true })],
      [
        incident({ id: 'susp' }),
        incident({ id: 'conf', confidence: 'confirmed' }),
      ],
      {
        workflow: [
          wf({ id: 'old', openedAt: '2026-11-01T00:00:00.000Z' }),
          wf({ id: 'new' }),
        ],
      }
    );
    expect(items.map(i => i.key)).toEqual([
      'finding:mal',
      'incident:conf',
      'finding:vuln',
      'workflow:new',
      'workflow:old',
      'incident:susp',
    ]);
  });

  it('orders the workflow items critical first, then newest', () => {
    const items = buildInbox([], [], {
      workflow: [
        wf({
          id: 'h-new',
          severity: 'high',
          openedAt: '2026-11-14T00:00:00.000Z',
        }),
        wf({
          id: 'c-old',
          severity: 'critical',
          openedAt: '2026-11-01T00:00:00.000Z',
        }),
        wf({
          id: 'c-new',
          severity: 'critical',
          openedAt: '2026-11-10T00:00:00.000Z',
        }),
        wf({
          id: 'h-old',
          severity: 'high',
          openedAt: '2026-11-02T00:00:00.000Z',
        }),
      ],
    });
    expect(items.map(i => i.key)).toEqual([
      'workflow:c-new',
      'workflow:c-old',
      'workflow:h-new',
      'workflow:h-old',
    ]);
  });

  it('never marks a workflow item done (it closes itself at the next check) and gives it the workflow category', () => {
    const [item] = buildInbox([], [], { workflow: [wf()] });
    expect(item!.kind).toBe('workflow');
    expect(item!.key).toBe('workflow:w-1');
    expect(category(item!)).toBe('workflow');
    expect(isDone(item!)).toBe(false);
  });

  it('counts them in the total, and adds nothing when there are none (the existing counts keep their shape)', () => {
    expect(
      countInbox(buildInbox([], [], { workflow: [wf(), wf({ id: 'w-2' })] }))
        .total
    ).toBe(2);
    expect(
      countInbox(buildInbox([], [], { workflow: [wf(), wf({ id: 'w-2' })] }))
        .workflow
    ).toBe(2);
    const none = countInbox(buildInbox([finding()], []));
    expect(none).not.toHaveProperty('workflow');
    expect(none.total).toBe(1);
  });
});

describe('readWorkflowFindings', () => {
  const body = (over: Record<string, unknown> = {}) => ({
    enabled: true,
    findings: [wf()],
    truncated: false,
    ...over,
  });

  it('reads the answer', () => {
    const page = readWorkflowFindings(body())!;
    expect(page.enabled).toBe(true);
    expect(page.findings[0]).toMatchObject({
      repository: 'octo-org/app',
      project: { id: 'p-1' },
    });
  });

  it.each([
    ['no list', { enabled: true }],
    ['no enabled flag', { findings: [] }],
    [
      'a finding without a project',
      body({ findings: [{ ...wf(), project: undefined }] }),
    ],
    [
      'a finding without a repository',
      body({ findings: [{ ...wf(), repository: undefined }] }),
    ],
    [
      'a severity that is not ours',
      body({ findings: [{ ...wf(), severity: 'info' }] }),
    ],
  ])('treats %s as an error, not as a shorter list', (_n, input) => {
    expect(readWorkflowFindings(input)).toBeUndefined();
  });
});

describe('InboxList', () => {
  const show = (item: WorkflowItem) => {
    rtlRender(
      <InboxList
        items={buildInbox([], [], { workflow: [item] })}
        teamId="t-1"
      />,
      { wrapper: i18nWrapper() }
    );
    return screen.getByTestId('inbox-item');
  };

  it('shows kind, severity, rule title, project, repository, place, the fix, and the links', () => {
    const card = show(wf());
    expect(card).toHaveAttribute('data-kind', 'workflow');
    const text = card.textContent ?? '';
    expect(text).toContain('workflow の指摘');
    expect(text).toContain('重大');
    expect(text).toContain(
      'Pull request code is checked out in a privileged workflow'
    );
    expect(text).toContain('Web App');
    expect(text).toContain('octo-org/app');
    expect(text).toContain('.github/workflows/pr.yml:21');
    expect(text).toContain('Do not check out the pull request head');
    expect(
      within(card).getByRole('link', { name: /GitHub でその行を開く/ })
    ).toHaveAttribute(
      'href',
      expect.stringContaining('https://github.com/octo-org/app/blob/')
    );
    expect(
      within(card).getByRole('link', { name: 'プロジェクトを開く' })
    ).toHaveAttribute('href', '/dashboard/projects/p-1');
    // nothing to acknowledge: they close when a check no longer finds them
    expect(within(card).queryByRole('button')).toBeNull();
  });

  it('marks the English title and fix of a rule as English', () => {
    const card = show(wf());
    const english = [...card.querySelectorAll('[lang="en"]')].map(
      e => e.textContent
    );
    expect(english).toContain(
      'Pull request code is checked out in a privileged workflow'
    );
    expect(english).toContain(
      'Do not check out the pull request head in these workflows.'
    );
  });

  it('warns that line numbers may have moved only after a partial read', () => {
    expect(show(wf({ lineMayShift: true })).textContent).toContain(
      '行番号がずれうる'
    );
    cleanup();
    expect(show(wf({ lineMayShift: false })).textContent).not.toContain(
      '行番号がずれうる'
    );
  });

  it('follows only a github.com link', () => {
    const card = show(wf({ href: 'https://evil.example/x' }));
    expect(
      within(card).queryByRole('link', { name: /GitHub でその行を開く/ })
    ).toBeNull();
  });
});

describe('InboxView', () => {
  const data = (over: Record<string, unknown> = {}) => ({
    state: 'ready',
    teams: [{ id: 't-1', name: 'Platform' }],
    teamId: 't-1',
    selectTeam: vi.fn(),
    retry: vi.fn(),
    findings: [],
    incidents: [],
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
  const view = (d: object) =>
    rtlRender(
      <InboxView
        data={d as never}
        showDone={false}
        onShowDoneChange={() => {}}
      />,
      { wrapper: i18nWrapper() }
    );

  it('lists the workflow items, and shows no all-clear when only they are open', () => {
    view(data({ workflow: [wf()] }));
    expect(screen.getAllByTestId('inbox-item')).toHaveLength(1);
    expect(screen.queryByTestId('inbox-empty')).toBeNull();
  });

  it('shows the other items and the failure, and no all-clear, when the workflow findings failed to load', () => {
    view(data({ workflowFailed: true }));
    expect(screen.getByTestId('inbox-workflow-failed').textContent).toContain(
      '読み込めませんでした'
    );
    expect(screen.queryByTestId('inbox-empty')).toBeNull();
    cleanup();
    view(data({ workflowFailed: true, workflow: [wf()] }));
    expect(screen.getAllByTestId('inbox-item')).toHaveLength(1);
  });

  it('says the check is stopped while the flag is off', () => {
    view(data({ workflowStopped: true }));
    expect(screen.getByTestId('inbox-workflow-stopped').textContent).toContain(
      '点検を停止中'
    );
  });
});

describe('useInbox', () => {
  const api = (over: Record<string, unknown> = {}) => ({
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
      data: { incidents: [], truncated: false },
    }),
    listIncidents: vi.fn(),
    acknowledge: vi.fn(),
    acknowledgeFinding: vi.fn(),
    countProjects: vi.fn(),
    countVendors: vi.fn(),
    listWorkflowFindings: vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        enabled: true,
        stopped: false,
        findings: [wf()],
        truncated: false,
      },
    }),
    ...over,
  });

  it('loads the workflow findings with the rest', async () => {
    const a = api();
    const { result } = renderHook(() => useInbox({ api: a as never }));
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(a.listWorkflowFindings).toHaveBeenCalledWith(
      't-1',
      expect.anything()
    );
    expect(result.current.workflow).toHaveLength(1);
    expect(result.current.workflowStopped).toBe(false);
  });

  it('carries "stopped" when the server says the check is not enabled here', async () => {
    const a = api({
      listWorkflowFindings: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        data: { enabled: false, stopped: true, findings: [], truncated: false },
      }),
    });
    const { result } = renderHook(() => useInbox({ api: a as never }));
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.workflowStopped).toBe(true);
  });

  it('keeps the rest of the inbox when the workflow findings cannot be read, and says they failed', async () => {
    const a = api({
      listWorkflowFindings: vi
        .fn()
        .mockResolvedValue({ ok: false, status: 500 }),
    });
    const { result } = renderHook(() => useInbox({ api: a as never }));
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.workflowFailed).toBe(true);
    expect(result.current.workflow).toEqual([]);
    expect(result.current.workflowStopped).toBe(false);
  });

  it('does not take the inbox down when only the findings of the dependencies fail either: that stays an error', async () => {
    const a = api({
      listFindings: vi.fn().mockResolvedValue({ ok: false, status: 500 }),
    });
    const { result } = renderHook(() => useInbox({ api: a as never }));
    await waitFor(() => expect(result.current.state).toBe('error'));
  });
});

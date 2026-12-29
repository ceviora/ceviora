/**
 * The problems of the CI setup that were there when the check began are not in the inbox. The overview and the inbox must
 * not say "nothing to do" because of that (ADR-0028 section 5, "Overview").
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import OverviewView from '@/app/dashboard/OverviewView';
import InboxView from '@/app/dashboard/inbox/InboxView';
import { inboxApi } from '@/app/dashboard/inbox/api';
import { buildProjectRows } from '@/app/dashboard/inbox/project-rows';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
afterEach(cleanup);

const coverage = { state: 'checked', checkedAt: null, workflowChecked: true };
const data = (over: Record<string, unknown> = {}) => ({
  state: 'ready',
  teams: [{ id: 't1', name: 'Platform' }],
  teamId: 't1',
  selectTeam: vi.fn(),
  retry: vi.fn(),
  findings: [],
  incidents: [],
  findingCounts: { malicious: 0, vulnerable: 0 },
  byProject: [],
  projects: [{ id: 'p1', name: 'Ceviora', coverage, workflowExisting: 38 }],
  workflow: [],
  workflowStopped: false,
  workflowFailed: false,
  workflowTruncated: false,
  nextCursor: null,
  loadingMore: false,
  setup: null,
  ...over,
});
const newOne = {
  id: 'w1',
  project: { id: 'p1', name: 'Ceviora' },
  repository: 'acme/p',
  rule: 'unpinned-action',
  severity: 'high',
  path: '.github/workflows/ci.yml',
  job: null,
  step: null,
  line: 3,
  subject: null,
  title: 'Unpinned action',
  fix: 'Pin it',
  openedAt: '2026-12-24T00:00:00Z',
};
const overview = (over = {}, locale: 'ja' | 'en' = 'ja') => {
  render(<OverviewView data={data(over) as never} />, {
    wrapper: i18nWrapper(locale),
  });
  return within(screen.getByTestId('project-overview-row'));
};
const project = (workflowExisting: number | null | undefined, over = {}) => ({
  projects: [
    {
      id: 'p1',
      name: 'Ceviora',
      coverage,
      ...(workflowExisting === undefined ? {} : { workflowExisting }),
      ...over,
    },
  ],
});

describe('the overview with existing problems of the CI setup', () => {
  it('counts them in the table with a link, and does not say "nothing to do"', () => {
    const row = overview();
    expect(
      row.getByRole('link', { name: 'Ceviora: CI 設定の問題 38 件を開く' })
    ).toHaveAttribute('href', '/dashboard/projects/p1#workflow');
    expect(
      row.getByRole('link', { name: '既存の CI 設定の問題を見直す（38 件）' })
    ).toHaveAttribute('href', '/dashboard/projects/p1#workflow');
    expect(row.queryByText('対応不要')).toBeNull();
    const clear = screen.getByTestId('overview-clear');
    expect(clear.textContent).toBe(
      '新しく対応が必要なものはありません。 既存の CI 設定の問題（重大・高）が 38 件あります。'
    );
    expect(clear.querySelector('svg')).toBeNull();
    // the count at the top opens the inbox, where they are not
    expect(screen.getByTestId('kpi-workflow').textContent).toBe(
      '新しい workflow の指摘 0'
    );
  });

  it('adds the new ones, and names the existing ones as the rest', () => {
    const row = overview({ workflow: [newOne] });
    expect(
      row.getByRole('link', { name: 'Ceviora: CI 設定の問題 39 件を開く' })
    ).toBeTruthy();
    expect(row.getByRole('link', { name: 'CI 設定を直す' })).toBeTruthy();
    expect(row.getByText('他に 既存の CI 設定 38')).toBeTruthy();
  });

  it.each([{ workflowFailed: true }, { workflowTruncated: true }])(
    'is a lower bound when the new ones are not all known (%o)',
    over => {
      expect(
        overview(over).getByRole('link', {
          name: 'Ceviora: CI 設定の問題 38+ 件を開く',
        })
      ).toBeTruthy();
    }
  );

  it.each([0, null, undefined])(
    'says what it said before without any (%s)',
    n => {
      const row = overview(project(n));
      expect(row.getByText('対応不要')).toBeTruthy();
      expect(screen.getByTestId('overview-clear').textContent).toBe(
        '対応が必要なものはありません。'
      );
    }
  );

  it('is in English too', () => {
    const row = overview({}, 'en');
    expect(
      row.getByRole('link', {
        name: 'Review the existing CI setup issues (38)',
      })
    ).toBeTruthy();
    expect(screen.getByTestId('overview-clear').textContent).toContain(
      'Existing problems of the CI setup (critical or high): 38.'
    );
  });
});

it('they come after everything that is new and before nothing to do', () => {
  const names = buildProjectRows({
    projects: [
      { id: 'a', name: 'clear' },
      { id: 'b', name: 'few', workflowExisting: 1 },
      { id: 'c', name: 'many', workflowExisting: 9 },
      { id: 'p1', name: 'new' },
      { id: 'd', name: 'vulnerable', workflowExisting: 50 },
    ],
    byProject: [{ projectId: 'd', malicious: 0, vulnerable: 1 }],
    workflow: [newOne as never],
    workflowTruncated: false,
  }).map(r => r.name);
  expect(names).toEqual(['vulnerable', 'new', 'many', 'few', 'clear']);
});

describe('the inbox', () => {
  const inbox = (over = {}, filter: 'all' | 'workflow' = 'all') =>
    render(
      <InboxView
        data={data(over) as never}
        showDone={false}
        onShowDoneChange={vi.fn()}
        filter={filter}
      />,
      { wrapper: i18nWrapper('ja') }
    );

  it('lists none of them, but says that they are there and where', () => {
    inbox();
    const empty = screen.getByTestId('inbox-empty');
    expect(empty.textContent).toContain('新しく対応が必要なものはありません。');
    expect(empty.textContent).toContain(
      '既存の CI 設定の問題（重大・高）が 38 件あります。'
    );
    expect(
      within(empty).getByRole('link', { name: '概要でプロジェクトごとに見る' })
    ).toHaveAttribute('href', '/dashboard?team=t1');
  });

  it('says so for the filter of the workflow findings, not for another one', () => {
    const vulnerable = {
      incidents: [],
      workflow: [],
      findings: [
        {
          id: 'f',
          project: { id: 'p1', name: 'Ceviora' },
          ecosystem: 'npm',
          name: 'a',
          version: '1',
          isMalicious: false,
          firstSeenAt: '2026-12-01T00:00:00Z',
          openedAt: '2026-12-01T00:00:00Z',
          lastSeenAt: '2026-12-01T00:00:00Z',
          resolvedAt: null,
          acknowledgedAt: null,
          advisory: {
            id: 'GHSA-1',
            summary: null,
            severity: null,
            withdrawn: false,
          },
        },
      ],
    };
    inbox(vulnerable, 'workflow');
    expect(
      within(screen.getByTestId('inbox-filter-empty')).getByTestId(
        'inbox-existing-workflow'
      )
    ).toBeTruthy();
  });

  it('is empty as before without any', () => {
    inbox(project(0));
    expect(screen.getByTestId('inbox-empty').textContent).toContain(
      '対応が必要なものはありません。'
    );
    expect(screen.queryByTestId('inbox-existing-workflow')).toBeNull();
  });
});

describe('beside a project that is not fully checked', () => {
  const two = {
    projects: [
      { id: 'p1', name: 'Ceviora', coverage, workflowExisting: 38 },
      { id: 'p2', name: 'Old', coverage: { ...coverage, state: 'stale' } },
    ],
  };
  const words = [
    '新しく対応が必要なものは見つかっていません。ただし、十分に照合できていないプロジェクトが 1 件あります。',
    '既存の CI 設定の問題（重大・高）が 38 件あります。',
  ];

  it('neither screen says that no problem was found', () => {
    render(<OverviewView data={data(two) as never} />, {
      wrapper: i18nWrapper('ja'),
    });
    expect(screen.getByTestId('overview-clear').textContent).toBe(
      words.join(' ')
    );
    cleanup();
    render(
      <InboxView
        data={data(two) as never}
        showDone={false}
        onShowDoneChange={vi.fn()}
      />,
      { wrapper: i18nWrapper('ja') }
    );
    const empty = screen.getByTestId('inbox-empty').textContent;
    for (const w of words) expect(empty).toContain(w);
    expect(empty).not.toContain('見つかっている問題はありません');
  });
});

it('a narrow screen has the same number', () => {
  overview();
  expect(screen.getByTestId('project-overview-counts').textContent).toContain(
    'CI 設定 38'
  );
  cleanup();
  overview({ workflowTruncated: true });
  expect(screen.getByTestId('project-overview-counts').textContent).toContain(
    'CI 設定 38+'
  );
});

it('the filter does not say that nothing is checked when a partial check found some', () => {
  render(
    <InboxView
      data={
        data({
          projects: [
            {
              id: 'p1',
              name: 'Ceviora',
              coverage: { ...coverage, workflowChecked: false },
              workflowExisting: 38,
            },
          ],
          incidents: [],
          findings: [
            {
              id: 'f',
              project: { id: 'p1', name: 'Ceviora' },
              ecosystem: 'npm',
              name: 'a',
              version: '1',
              isMalicious: false,
              firstSeenAt: '2026-12-01T00:00:00Z',
              openedAt: '2026-12-01T00:00:00Z',
              lastSeenAt: '2026-12-01T00:00:00Z',
              resolvedAt: null,
              acknowledgedAt: null,
              advisory: {
                id: 'G',
                summary: null,
                severity: null,
                withdrawn: false,
              },
            },
          ],
        }) as never
      }
      showDone={false}
      onShowDoneChange={vi.fn()}
      filter="workflow"
    />,
    { wrapper: i18nWrapper('ja') }
  );
  const text = screen.getByTestId('inbox-filter-empty').textContent;
  expect(text).toContain('38 件');
  expect(text).not.toContain('点検していません');
});

describe('the number on its way from the server to the screen', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [38, { workflowExisting: 38 }],
    [null, { workflowExisting: null }],
    ['38', {}],
    [undefined, {}],
  ])('%s is read as %o', async (sent, read) => {
    const project = { id: 'p1', name: 'Ceviora', teamId: 't1' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ projects: [{ ...project, workflowExisting: sent }] })
      )
    );
    const result = await inboxApi.listProjects('t1');
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.data).toEqual([
      { id: 'p1', name: 'Ceviora', ...read },
    ]);
  });
});

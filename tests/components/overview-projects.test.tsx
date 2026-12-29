import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import OverviewView from '@/app/dashboard/OverviewView';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const data = (over: Record<string, unknown> = {}) => ({
  state: 'ready',
  teams: [{ id: 't1', name: 'Platform' }],
  teamId: 't1',
  selectTeam: vi.fn(),
  retry: vi.fn(),
  findings: [],
  incidents: [],
  findingCounts: { malicious: 1, vulnerable: 2 },
  byProject: [
    { projectId: 'p2', malicious: 1, vulnerable: 1 },
    { projectId: 'p3', malicious: 0, vulnerable: 1 },
  ],
  projects: [
    { id: 'p1', name: 'Calm' },
    { id: 'p2', name: 'Web App' },
    { id: 'p3', name: 'API' },
  ],
  workflow: [],
  workflowStopped: false,
  workflowFailed: false,
  workflowTruncated: false,
  setup: null,
  ...over,
});

const renderIt = (
  over: Record<string, unknown> = {},
  locale: 'ja' | 'en' = 'ja'
) =>
  render(<OverviewView data={data(over) as never} />, {
    wrapper: i18nWrapper(locale),
  });

describe('overview: per-project table', () => {
  it('lists projects most urgent first, with a caption, row headers and links to where the work is done', () => {
    renderIt();
    const table = screen.getByTestId('project-overview-table');
    expect(table.querySelector('caption')).toHaveTextContent(
      'プロジェクトごとの対応が必要な件数と次にやること'
    );
    const rows = screen.getAllByTestId('project-overview-row');
    expect(rows.map(r => r.getAttribute('data-urgency'))).toEqual([
      'malicious',
      'vulnerable',
      'clear',
    ]);
    const first = within(rows[0]!);
    expect(first.getByRole('rowheader')).toHaveTextContent('Web App');
    expect(first.getByRole('link', { name: 'Web App' })).toHaveAttribute(
      'href',
      '/dashboard/projects/p2'
    );
    expect(
      first.getByRole('link', {
        name: 'シークレットを失効させ、侵害されたバージョンを外す',
      })
    ).toHaveAttribute('href', '/dashboard/projects/p2#findings');
    expect(first.getByText(/他に 脆弱なバージョン 1/)).toBeInTheDocument();
  });

  it('shows a project with nothing to do as "対応不要" with muted zeros and no count links', () => {
    renderIt();
    const calm = screen.getAllByTestId('project-overview-row')[2]!;
    expect(within(calm).getByText('対応不要')).toBeInTheDocument();
    expect(within(calm).queryAllByRole('link')).toHaveLength(1); // only the project name
  });

  it('links a count to the project screen of its kind and colours it by danger', () => {
    renderIt();
    const row = screen.getAllByTestId('project-overview-row')[0]!;
    const count = within(row).getByRole('link', {
      name: /侵害されたバージョン 1 件を開く/,
    });
    expect(count).toHaveAttribute('href', '/dashboard/projects/p2#findings');
    expect(count.className).toContain('text-danger');
  });

  it('counts workflow findings per project, with "+" when the list was cut, and links to the workflow panel', () => {
    renderIt({
      byProject: [],
      workflowTruncated: true,
      workflow: [
        {
          id: 'w1',
          rule: 'x',
          title: 't',
          fix: null,
          severity: 'high',
          path: 'a.yml',
          job: null,
          step: null,
          line: 1,
          href: null,
          openedAt: '2026-11-12T00:00:00.000Z',
          project: { id: 'p1', name: 'Calm', slug: 'calm' },
          repository: 'a/b',
          lineMayShift: false,
        },
      ],
    });
    const row = screen.getAllByTestId('project-overview-row')[0]!;
    expect(row).toHaveAttribute('data-urgency', 'workflow');
    expect(
      within(row).getByRole('link', { name: 'CI 設定を直す' })
    ).toHaveAttribute('href', '/dashboard/projects/p1#workflow');
    expect(
      within(row).getByRole('link', { name: /CI 設定の問題 1\+ 件を開く/ })
    ).toBeInTheDocument();
  });

  it('shows the vendor breaches of the team in a row of their own', () => {
    renderIt({
      incidents: [
        {
          id: 'i1',
          title: 'x',
          confidence: 'confirmed',
          publishedAt: '2026-11-12T00:00:00Z',
          vendor: { id: 'v', displayName: 'Acme' },
          notice: { id: 'n', acknowledgedAt: null },
        },
      ],
    });
    const v = screen.getByTestId('overview-vendors');
    expect(v).toHaveTextContent('確定 1');
    expect(v).toHaveTextContent('疑い 0');
    expect(
      within(v).getByRole('link', {
        name: '該当サービスの鍵をローテーションする',
      })
    ).toHaveAttribute('href', '/dashboard/vendors?team=t1');
  });

  it('says nothing to do for vendors when there are no breaches', () => {
    renderIt();
    expect(
      within(screen.getByTestId('overview-vendors')).getByText('対応不要')
    ).toBeInTheDocument();
  });

  it('renders in English', () => {
    renderIt({}, 'en');
    expect(
      screen.getByRole('heading', { name: 'Status by project' })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Update to a fixed version' })
    ).toBeInTheDocument();
  });

  it('leaves the table out when no project data was read', () => {
    renderIt({ projects: null, byProject: [] });
    expect(screen.queryByTestId('project-overview-table')).toBeNull();
    expect(screen.queryByTestId('overview-vendors')).toBeNull();
  });

  it('does not link a zero CI count, and does not claim "nothing to do" when the workflow read was cut', () => {
    renderIt({ workflowTruncated: true });
    const calm = screen
      .getAllByTestId('project-overview-row')
      .find(r => r.textContent?.includes('Calm'))!;
    expect(
      within(calm).queryByRole('link', { name: /CI 設定の問題/ })
    ).toBeNull();
    expect(within(calm).queryByText('0+')).toBeNull();
    expect(within(calm).queryByText('対応不要')).toBeNull();
    expect(
      within(calm).getByText('依存に既知の問題なし。CI 設定は未確認')
    ).toBeInTheDocument();
  });

  it('shows the CI count as unknown when the workflow findings could not be read', () => {
    renderIt({ workflowFailed: true });
    const calm = screen
      .getAllByTestId('project-overview-row')
      .find(r => r.textContent?.includes('Calm'))!;
    expect(within(calm).getByText('—')).toBeInTheDocument();
    expect(within(calm).queryByText('対応不要')).toBeNull();
  });

  it('puts "+" on the CI count in "also" when the workflow list was cut', () => {
    renderIt({
      byProject: [{ projectId: 'p2', malicious: 1, vulnerable: 0 }],
      workflowTruncated: true,
      workflow: [
        {
          id: 'w1',
          rule: 'x',
          title: 't',
          fix: null,
          severity: 'high',
          path: 'a.yml',
          job: null,
          step: null,
          line: 1,
          href: null,
          openedAt: '2026-11-12T00:00:00.000Z',
          project: { id: 'p2', name: 'Web App', slug: 'web' },
          repository: 'a/b',
          lineMayShift: false,
        },
      ],
    });
    expect(screen.getByText(/他に CI 設定 1\+/)).toBeInTheDocument();
  });

  it('counts the findings that were read when an older server sends no per-project counts', () => {
    renderIt({
      byProject: null,
      findings: [
        {
          id: 'f1',
          ecosystem: 'npm',
          name: 'evil',
          version: '1',
          isMalicious: true,
          openedAt: '2026-11-12T00:00:00Z',
          firstSeenAt: '2026-11-12T00:00:00Z',
          resolvedAt: null,
          acknowledgedAt: null,
          project: { id: 'p3', name: 'API', slug: 'api' },
          advisory: { id: 'MAL-1', summary: null, withdrawn: false },
        },
      ],
    });
    const rows = screen.getAllByTestId('project-overview-row');
    expect(rows[0]).toHaveAttribute('data-urgency', 'malicious');
    expect(rows[0]).toHaveTextContent('API');
  });
});

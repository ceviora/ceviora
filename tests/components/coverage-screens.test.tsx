/**
 * A project nobody looks at is never shown as "nothing to do": the overview, the project list and the project screen
 * say that the check stopped, could not read the lockfile, is old or never ran.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import OverviewView from '@/app/dashboard/OverviewView';
import ProjectsView from '@/app/dashboard/projects/ProjectsView';
import ProjectDetailView from '@/app/dashboard/projects/ProjectDetailView';
import { inboxApi } from '@/app/dashboard/inbox/api';
import { buildProjectRows } from '@/app/dashboard/inbox/project-rows';
import type {
  CoverageState,
  ProjectCoverage,
} from '@/app/lib/supply-chain/coverage';
import overview from '@/app/lib/i18n/messages/overview';
import projects from '@/app/lib/i18n/messages/projects';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const AT = '2026-12-04T14:59:00.000Z';
const cov = (
  state: CoverageState,
  over: Partial<ProjectCoverage> = {}
): ProjectCoverage => ({
  state,
  checkedAt: AT,
  workflowChecked: true,
  ...over,
});
const NOT_CHECKED = ['never', 'stale', 'stopped', 'unread'] as const;

const showOverview = (over: Record<string, unknown>) =>
  render(
    <OverviewView
      data={
        {
          state: 'ready',
          teams: [{ id: 't1', name: 'Platform' }],
          teamId: 't1',
          selectTeam: vi.fn(),
          retry: vi.fn(),
          findings: [],
          incidents: [],
          findingCounts: { malicious: 0, vulnerable: 0 },
          byProject: [],
          projects: [],
          workflow: [],
          workflowStopped: false,
          workflowFailed: false,
          workflowTruncated: false,
          setup: null,
          ...over,
        } as never
      }
    />,
    { wrapper: i18nWrapper('ja') }
  );
const rowOf = (name: string) =>
  screen
    .getAllByTestId('project-overview-row')
    .find(r => within(r).queryByRole('link', { name }))!;

describe('overview', () => {
  it.each(NOT_CHECKED)(
    'a project whose coverage is %s says so instead of "nothing to do", and its zeros are not zeros',
    state => {
      showOverview({
        projects: [{ id: 'p1', name: 'App', coverage: cov(state) }],
      });
      const row = rowOf('App');
      expect(within(row).queryByText(overview.ja.next.clear)).toBeNull();
      expect(
        within(row).getByText(projects.ja.coverage.state[state])
      ).toBeInTheDocument();
      const [malicious, vulnerable] = within(row).getAllByRole('cell');
      expect(malicious).toHaveTextContent(overview.ja.notChecked);
      expect(vulnerable).toHaveTextContent(overview.ja.notChecked);
    }
  );

  it('the all-clear is not said while a project is not being checked', () => {
    showOverview({
      projects: [
        { id: 'p1', name: 'App', coverage: cov('checked') },
        { id: 'p2', name: 'Old', coverage: cov('stopped') },
      ],
    });
    const panel = screen.getByTestId('overview-clear');
    expect(panel).not.toHaveTextContent(overview.ja.allClear);
    expect(panel).toHaveTextContent('照合できていないプロジェクトが 1 件');
  });

  it('the all-clear is said when every project is checked', () => {
    showOverview({
      projects: [{ id: 'p1', name: 'App', coverage: cov('checked') }],
    });
    expect(screen.getByTestId('overview-clear')).toHaveTextContent(
      overview.ja.allClear
    );
    expect(
      within(rowOf('App')).getByText(overview.ja.next.clear)
    ).toBeInTheDocument();
  });

  it('a new environment is not told that nothing needs action: nothing is checked yet', () => {
    showOverview({ setup: { projects: 0, vendors: 0 } });
    const panel = screen.getByTestId('overview-clear');
    expect(panel).toHaveTextContent(overview.ja.nothingChecked);
    expect(panel).not.toHaveTextContent(overview.ja.allClear);
    expect(panel.querySelector('svg')).toBeNull();
    const vendors = screen.getByTestId('overview-vendors');
    expect(vendors).toHaveTextContent(overview.ja.vendorsNext.none);
    expect(vendors).not.toHaveTextContent(overview.ja.vendorsNext.clear);
  });

  it('keeps the next step of a project with findings and adds that its check stopped', () => {
    showOverview({
      findingCounts: { malicious: 0, vulnerable: 2 },
      byProject: [{ projectId: 'p1', malicious: 0, vulnerable: 2 }],
      projects: [{ id: 'p1', name: 'App', coverage: cov('stopped') }],
    });
    const row = rowOf('App');
    expect(
      within(row).getByRole('link', { name: overview.ja.next.vulnerable })
    ).toBeInTheDocument();
    expect(within(row).getByTestId('coverage-warning')).toBeInTheDocument();
  });

  it('CI settings nobody looks at are "not checked", in the row and in the counts', () => {
    showOverview({
      projects: [
        {
          id: 'p1',
          name: 'App',
          coverage: cov('checked', { workflowChecked: false }),
        },
      ],
    });
    expect(
      within(rowOf('App')).getByText(overview.ja.next.clearUnchecked)
    ).toBeInTheDocument();
    expect(screen.getByTestId('kpi-workflow')).toHaveTextContent(
      overview.ja.notChecked
    );
  });

  it('the count of workflow findings stays a number when one project is checked', () => {
    showOverview({
      projects: [
        { id: 'p1', name: 'A', coverage: cov('checked') },
        {
          id: 'p2',
          name: 'B',
          coverage: cov('checked', { workflowChecked: false }),
        },
      ],
    });
    expect(screen.getByTestId('kpi-workflow')).toHaveTextContent('0');
  });
});

describe('order of the rows', () => {
  it('puts a project that is not checked before the ones with nothing to do', () => {
    const rows = buildProjectRows({
      projects: [
        { id: 'a', name: 'A', coverage: cov('checked') },
        { id: 'z', name: 'Z', coverage: cov('never') },
        { id: 'v', name: 'V', coverage: cov('checked') },
      ],
      byProject: [{ projectId: 'v', malicious: 0, vulnerable: 1 }],
      workflow: [],
      workflowTruncated: false,
    });
    expect(rows.map(r => r.id)).toEqual(['v', 'z', 'a']);
  });
});

describe('inboxApi.listProjects', () => {
  it('passes the coverage on, and reads a malformed one as never', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          projects: [
            { id: 'p1', name: 'A', teamId: 't1', coverage: cov('stopped') },
            { id: 'p2', name: 'B', teamId: 't1', coverage: 'x' },
            { id: 'p3', name: 'C', teamId: 't1' },
          ],
        })
      )
    );
    const result = await inboxApi.listProjects!('t1');
    expect(result.ok && result.data.map(p => p.coverage?.state)).toEqual([
      'stopped',
      'never',
      undefined,
    ]);
  });
});

const project = (coverage?: ProjectCoverage) => ({
  id: 'p1',
  teamId: 't1',
  name: 'App',
  slug: 'app',
  createdAt: AT,
  team: { id: 't1', name: 'Platform' },
  githubRepository: { fullName: 'acme/app' },
  ...(coverage ? { coverage } : {}),
});

describe('project list and project screen', () => {
  it('the list says when each project was checked, and warns about one that is not', () => {
    render(
      <ProjectsView
        state="ready"
        projects={[
          { ...project(cov('checked')), role: 'OWNER' },
          { ...project(cov('unread')), id: 'p2', name: 'Two', role: 'OWNER' },
        ]}
        manageableTeams={[]}
        onCreated={vi.fn()}
      />,
      { wrapper: i18nWrapper('en') }
    );
    const [one, two] = screen.getAllByRole('link');
    expect(one).toHaveTextContent(/Last checked: /);
    expect(within(one!).queryByTestId('coverage-warning')).toBeNull();
    expect(two).toHaveTextContent(projects.en.coverage.state.unread);
  });

  const detail = (coverage?: ProjectCoverage) =>
    render(
      <ProjectDetailView
        state="ready"
        project={project(coverage)}
        role="VIEWER"
        onDeleted={vi.fn()}
        findingsApi={
          { listProjectFindings: () => new Promise(() => {}) } as never
        }
        workflowApi={{ status: () => new Promise(() => {}) } as never}
      />,
      { wrapper: i18nWrapper('ja') }
    );

  it.each(NOT_CHECKED)(
    'the project screen explains %s and links to the connection',
    state => {
      detail(cov(state));
      const box = screen.getByTestId('project-coverage');
      expect(box).toHaveTextContent(projects.ja.coverage.hint[state]);
      expect(
        within(box).getByRole('link', { name: projects.ja.coverage.githubLink })
      ).toHaveAttribute('href', '/dashboard/settings/github?team=t1');
    }
  );

  it.each([
    ['stopped', true],
    ['checked', false],
  ] as const)(
    'the findings of a project that is %s are, or are not, called those of the last lockfile',
    async (state, last) => {
      render(
        <ProjectDetailView
          state="ready"
          project={project(cov(state))}
          role="VIEWER"
          onDeleted={vi.fn()}
          findingsApi={
            {
              listProjectFindings: async () => ({
                ok: true,
                status: 200,
                data: {
                  findings: [],
                  truncated: false,
                  nextCursor: null,
                  limit: 100,
                  counts: { malicious: 0, vulnerable: 0 },
                },
              }),
            } as never
          }
          workflowApi={{ status: () => new Promise(() => {}) } as never}
        />,
        { wrapper: i18nWrapper('ja') }
      );
      expect(await screen.findByTestId('findings-empty')).toHaveTextContent(
        last ? projects.ja.findings.emptyLastRead : projects.ja.findings.empty
      );
    }
  );

  it('the project screen shows no warning for a checked project or an older server', () => {
    detail(cov('checked'));
    expect(screen.queryByTestId('project-coverage')).toBeNull();
    cleanup();
    detail();
    expect(screen.queryByTestId('project-coverage')).toBeNull();
  });
});

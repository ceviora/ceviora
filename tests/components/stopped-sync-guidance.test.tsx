/** What the screens say to do about a project whose GitHub sync stopped: why, the two choices, and the date it goes. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import OverviewView from '@/app/dashboard/OverviewView';
import ProjectDetailView from '@/app/dashboard/projects/ProjectDetailView';
import overview from '@/app/lib/i18n/messages/overview';
import projects from '@/app/lib/i18n/messages/projects';
import type { StopReason } from '@/app/lib/supply-chain/coverage';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
afterEach(cleanup);

const REASONS: Array<[StopReason, string | null]> = [
  ['removed', '2027-01-04T12:00:00.000Z'],
  ['dropped', '2027-01-04T12:00:00.000Z'],
  ['suspended', null],
  ['off', null],
];
const coverage = (reason: StopReason, deletesAfter: string | null) => ({
  state: 'stopped' as const,
  checkedAt: '2026-12-04T12:00:00.000Z',
  workflowChecked: false,
  stopped: { reason, deletesAfter },
});
const pending = () => new Promise(() => {});
const detail = (
  reason: StopReason,
  deletesAfter: string | null,
  role: 'OWNER' | 'VIEWER' = 'OWNER'
) =>
  render(
    <ProjectDetailView
      state="ready"
      project={
        {
          id: 'p1',
          name: 'acme/app',
          slug: 'acme-app',
          createdAt: '2026-12-01T00:00:00.000Z',
          team: { id: 't1', name: 'Platform' },
          githubRepository: { fullName: 'acme/app' },
          coverage: coverage(reason, deletesAfter),
        } as never
      }
      role={role}
      onDeleted={vi.fn()}
      api={{ listTokens: pending } as never}
      findingsApi={{ listProjectFindings: pending } as never}
      workflowApi={{ status: pending } as never}
    />,
    { wrapper: i18nWrapper('ja') }
  );

describe('project screen', () => {
  it.each(REASONS)(
    'says for %s what happened, both choices, and whether it goes by itself',
    (reason, date) => {
      detail(reason, date);
      const box = screen.getByTestId('project-coverage');
      const t = projects.ja.coverage.stopped[reason];
      expect(box).toHaveTextContent(t.state);
      expect(box).toHaveTextContent(t.body.replace('{account}', 'acme'));
      expect(box).toHaveTextContent(t.leave);
      expect(within(box).getAllByRole('listitem')).toHaveLength(2);
      expect(within(box).getByRole('link', { name: t.link })).toHaveAttribute(
        'href',
        '/dashboard/settings/github?team=t1'
      );
      // once: the line above the choices does not repeat it
      expect(box.textContent!.split('2027/01/04')).toHaveLength(date ? 2 : 1);
      expect(box).toHaveTextContent(/最後に読んだ lockfile（2026\/12\/04/);
      expect(box).not.toHaveTextContent('{');
      // letting it go is about the deletion only: leaked secrets stay leaked
      expect(box).toHaveTextContent(projects.ja.coverage.stoppedMalicious);
      expect(box).not.toHaveTextContent('何もしなくて');
      expect(box).not.toHaveTextContent(projects.ja.coverage.stoppedViewer);
    }
  );

  it('tells a viewer who can do it', () => {
    detail('removed', null, 'VIEWER');
    expect(screen.getByTestId('project-coverage')).toHaveTextContent(
      projects.ja.coverage.stoppedViewer
    );
  });
});

describe('overview', () => {
  const show = (counts: { malicious: number; vulnerable: number }) => {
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
            findingCounts: counts,
            byProject: [{ projectId: 'p1', name: 'acme/app', ...counts }],
            projects: [
              {
                id: 'p1',
                name: 'acme/app',
                coverage: coverage('removed', '2027-01-04T12:00:00.000Z'),
              },
            ],
            workflow: [],
            workflowStopped: false,
            workflowFailed: false,
            workflowTruncated: false,
            setup: null,
          } as never
        }
      />,
      { wrapper: i18nWrapper('ja') }
    );
    return screen
      .getAllByRole('row')
      .find(r => within(r).queryByText('acme/app'))!;
  };

  it('asks to decide, not to update a version that no sync would see', () => {
    const row = show({ malicious: 0, vulnerable: 7 });
    expect(
      within(row).getByRole('link', { name: overview.ja.next.stopped })
    ).toHaveAttribute('href', '/dashboard/projects/p1#project-coverage');
    expect(row).not.toHaveTextContent(overview.ja.next.vulnerable);
    expect(row).toHaveTextContent('2027/01/04');
  });

  it('still asks to revoke the secrets for a compromised version', () => {
    const row = show({ malicious: 1, vulnerable: 0 });
    expect(row).toHaveTextContent(overview.ja.next.malicious);
    expect(row).toHaveTextContent(projects.ja.coverage.stopped.removed.state);
  });
});

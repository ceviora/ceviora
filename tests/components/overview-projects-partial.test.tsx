/**
 * Follow-ups of the per-project table (#323 round 2): a cut workflow list shows "0+" on a row that has other work,
 * and an older server's cut findings page does not produce a table of partial counts.
 */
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

describe('overview: partial counts are not shown as final', () => {
  it('shows "0+" in the CI column of a row with other work when the workflow list was cut, without a link', () => {
    renderIt({ workflowTruncated: true });
    const web = screen
      .getAllByTestId('project-overview-row')
      .find(r => r.textContent?.includes('Web App'))!;
    expect(within(web).getByText('0+')).toBeInTheDocument();
    expect(
      within(web).queryByRole('link', { name: /CI 設定の問題/ })
    ).toBeNull();
  });

  it('shows a plain 0 when the workflow list was complete', () => {
    renderIt();
    const web = screen
      .getAllByTestId('project-overview-row')
      .find(r => r.textContent?.includes('Web App'))!;
    expect(within(web).queryByText('0+')).toBeNull();
  });

  it('leaves the table out for an older server whose findings page was cut', () => {
    renderIt({ byProject: undefined, truncated: true });
    expect(screen.queryByTestId('project-overview-table')).toBeNull();
  });

  it('counts the findings read for an older server whose findings page was complete', () => {
    renderIt({
      byProject: undefined,
      truncated: false,
      findings: [
        {
          id: 'f1',
          ecosystem: 'npm',
          name: 'evil',
          version: '1.0.0',
          isMalicious: true,
          openedAt: '2026-12-01T00:00:00.000Z',
          firstSeenAt: '2026-12-01T00:00:00.000Z',
          resolvedAt: null,
          acknowledgedAt: null,
          project: { id: 'p3', name: 'API', slug: 'api' },
          advisory: { id: 'MAL-1', summary: null, withdrawn: false },
        },
      ],
    });
    expect(screen.getByTestId('project-overview-table')).toBeInTheDocument();
    const api = screen
      .getAllByTestId('project-overview-row')
      .find(r => r.textContent?.includes('API'))!;
    expect(api).toHaveAttribute('data-urgency', 'malicious');
  });
});

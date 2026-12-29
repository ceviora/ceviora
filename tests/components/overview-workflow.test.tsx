/**
 * The overview with workflow findings (ADR-0028 section 5): a tile of its own, the items among the most urgent, and
 * a failed read of them is said, with no "all clear".
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render as rtlRender, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import OverviewView from '@/app/dashboard/OverviewView';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const wf = (id: string) => ({
  id,
  rule: 'pwn-request',
  title: 'Pull request code is checked out in a privileged workflow',
  fix: null,
  severity: 'critical',
  path: '.github/workflows/pr.yml',
  job: null,
  step: null,
  line: 3,
  href: null,
  openedAt: '2026-11-12T00:00:00.000Z',
  project: { id: 'p-1', name: 'Web', slug: 'web' },
  repository: 'acme/web',
  lineMayShift: false,
});

const data = (over: Record<string, unknown> = {}) => ({
  state: 'ready',
  teams: [{ id: 't-1', name: 'Platform' }],
  teamId: 't-1',
  selectTeam: vi.fn(),
  retry: vi.fn(),
  findings: [],
  incidents: [],
  findingCounts: { malicious: 0, vulnerable: 0 },
  workflow: [],
  workflowStopped: false,
  workflowFailed: false,
  setup: null,
  ...over,
});
const view = (d: object) =>
  rtlRender(<OverviewView data={d as never} />, { wrapper: i18nWrapper() });

describe('OverviewView with workflow findings', () => {
  it('counts them in a tile of their own and lists them', () => {
    view(data({ workflow: [wf('a'), wf('b')] }));
    expect(screen.getByTestId('kpi-workflow')).toHaveTextContent('2');
    expect(screen.queryByTestId('overview-clear')).toBeNull();
    expect(screen.getAllByTestId('inbox-item')).toHaveLength(2);
  });

  it('shows the tile with 0 and the all-clear when there are none', () => {
    view(data());
    expect(screen.getByTestId('kpi-workflow')).toHaveTextContent('0');
    expect(screen.getByTestId('overview-clear')).toBeInTheDocument();
  });

  it('says the workflow findings failed to load and does not say all clear', () => {
    view(data({ workflowFailed: true }));
    expect(
      screen.getByTestId('overview-workflow-failed').textContent
    ).toContain('読み込めませんでした');
    expect(screen.queryByTestId('overview-clear')).toBeNull();
  });
});

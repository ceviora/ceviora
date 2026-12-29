/** The overview's vendor counts get a "+" when the incident list was cut (the counts are only what was read). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render as rtlRender, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import OverviewView from '@/app/dashboard/OverviewView';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const incident = (id: string, confidence: 'confirmed' | 'suspected') => ({
  id,
  title: `Acme ${id}`,
  sourceUrl: null,
  publishedAt: '2026-11-11T00:00:00Z',
  confidence,
  vendor: {
    id: 'v1',
    slug: 'acme',
    displayName: 'Acme',
    aliases: [],
    domains: [],
    revokePlaybook: [],
  },
  notice: { id: `n-${id}`, notifiedAt: null, acknowledgedAt: null },
});

const data = (over: Record<string, unknown> = {}) => ({
  state: 'ready',
  teams: [{ id: 't-1', name: 'Platform' }],
  teamId: 't-1',
  selectTeam: vi.fn(),
  retry: vi.fn(),
  findings: [],
  incidents: [incident('a', 'confirmed'), incident('b', 'suspected')],
  incidentsTruncated: false,
  findingCounts: { malicious: 0, vulnerable: 0 },
  workflow: [],
  workflowStopped: false,
  workflowFailed: false,
  setup: null,
  ...over,
});
const view = (d: object) =>
  rtlRender(<OverviewView data={d as never} />, { wrapper: i18nWrapper() });

describe('OverviewView with a cut incident list', () => {
  it('adds "+" to both vendor tiles and the vendor row, and not to the other tiles', () => {
    view(data({ incidentsTruncated: true, projects: [] }));
    expect(screen.getByTestId('kpi-vendorConfirmed')).toHaveTextContent('1+');
    expect(screen.getByTestId('kpi-vendorSuspected')).toHaveTextContent('1+');
    expect(screen.getByTestId('kpi-malicious')).not.toHaveTextContent('+');
    expect(screen.getByTestId('overview-vendors').textContent).toContain('1+');
  });

  it('shows plain counts when the list was not cut', () => {
    view(data({ projects: [] }));
    expect(screen.getByTestId('kpi-vendorConfirmed')).not.toHaveTextContent(
      '+'
    );
    expect(screen.getByTestId('overview-vendors').textContent).not.toContain(
      '+'
    );
  });
});

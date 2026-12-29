import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import OverviewView from '@/app/dashboard/OverviewView';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const finding = {
  id: 'f1',
  ecosystem: 'npm',
  name: 'evil-pkg',
  version: '6.6.6',
  isMalicious: true,
  openedAt: '2026-11-12T00:00:00Z',
  firstSeenAt: '2026-11-12T00:00:00Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: 'p1', name: 'Web App', slug: 'web' },
  advisory: { id: 'MAL-1', summary: null, withdrawn: false },
};

const data = (over: Record<string, unknown> = {}) => ({
  state: 'ready',
  teams: [{ id: 't1', name: 'Platform' }],
  teamId: 't1',
  selectTeam: vi.fn(),
  retry: vi.fn(),
  findings: [finding],
  incidents: [],
  findingCounts: { malicious: 1, vulnerable: 0 },
  workflow: [],
  workflowStopped: false,
  workflowFailed: false,
  setup: null,
  ...over,
});

describe('overview: summary line and table', () => {
  it('shows the counts in one line, not as tiles', () => {
    render(<OverviewView data={data() as never} />, {
      wrapper: i18nWrapper('ja'),
    });
    expect(screen.getByTestId('kpi-malicious')).toHaveTextContent(
      '侵害されたバージョン 1'
    );
    expect(screen.getByTestId('kpi-vulnerable')).toHaveTextContent(
      '脆弱なバージョン 0'
    );
  });

  it('lists the urgent items in a table with kind, subject, project and time columns', () => {
    render(<OverviewView data={data() as never} />, {
      wrapper: i18nWrapper('ja'),
    });
    const table = screen.getByRole('table');
    const heads = within(table)
      .getAllByRole('columnheader')
      .map(h => h.textContent);
    expect(heads).toEqual(['種類', 'パッケージ・対象', 'プロジェクト', '日時']);
    const row = within(table).getByTestId('inbox-item');
    expect(row).toHaveAttribute('data-kind', 'malicious');
    expect(row).toHaveTextContent('evil-pkg@6.6.6');
    expect(row).toHaveTextContent('Web App');
    expect(within(row).getByRole('link')).toHaveAttribute(
      'href',
      '/dashboard/projects/p1'
    );
  });

  it('has no table when nothing needs action', () => {
    render(
      <OverviewView
        data={
          data({
            findings: [],
            findingCounts: { malicious: 0, vulnerable: 0 },
          }) as never
        }
      />,
      {
        wrapper: i18nWrapper('ja'),
      }
    );
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByTestId('overview-clear')).toBeInTheDocument();
  });
});

describe('overview table: rows of every kind', () => {
  const wf = (over: Record<string, unknown> = {}) => ({
    id: 'w1',
    rule: 'no-such-rule',
    title: 'Untranslated rule title',
    fix: null,
    severity: 'critical',
    path: '.github/workflows/pr.yml',
    job: null,
    step: null,
    line: 7,
    href: null,
    openedAt: '2026-11-12T00:00:00.000Z',
    project: { id: 'p9', name: 'Api', slug: 'api' },
    repository: 'acme/api',
    lineMayShift: false,
    ...over,
  });
  const incident = {
    id: 'i1',
    title: 'Acme confirms token theft',
    sourceUrl: null,
    publishedAt: '2026-11-11T00:00:00Z',
    confidence: 'confirmed',
    vendor: {
      id: 'v1',
      slug: 'acme',
      displayName: 'Acme',
      aliases: [],
      domains: [],
      revokePlaybook: [],
    },
    notice: { id: 'n1', notifiedAt: null, acknowledgedAt: null },
  };

  it('workflow row: lang="en" on an untranslated title, path:line, severity label, link', () => {
    render(
      <OverviewView
        data={
          data({
            findings: [],
            findingCounts: { malicious: 0, vulnerable: 0 },
            workflow: [wf()],
          }) as never
        }
      />,
      { wrapper: i18nWrapper('ja') }
    );
    const row = screen.getByTestId('inbox-item');
    expect(row).toHaveAttribute('data-kind', 'workflow');
    const title = within(row).getByText('Untranslated rule title');
    expect(title).toHaveAttribute('lang', 'en');
    expect(within(row).getByRole('link')).toHaveAttribute(
      'href',
      '/dashboard/projects/p9'
    );
    expect(row).toHaveTextContent('.github/workflows/pr.yml:7');
    expect(row.querySelector('[data-severity="critical"]')).toHaveTextContent(
      '重大'
    );
  });

  it('incident row: no project, a link to the vendor screen', () => {
    render(
      <OverviewView
        data={
          data({
            findings: [],
            findingCounts: { malicious: 0, vulnerable: 0 },
            incidents: [incident],
          }) as never
        }
      />,
      { wrapper: i18nWrapper('ja') }
    );
    const row = screen.getByTestId('inbox-item');
    expect(row).toHaveTextContent('Acme');
    expect(row.querySelectorAll('td')[2]).toHaveTextContent('—');
    expect(
      within(row).getByRole('link', { name: 'Acme confirms token theft' })
    ).toHaveAttribute('href', '/dashboard/vendors?team=t1&incident=i1');
  });

  it('incident row without a team is plain text', () => {
    render(
      <OverviewView
        data={
          data({
            teamId: null,
            findings: [],
            findingCounts: { malicious: 0, vulnerable: 0 },
            incidents: [incident],
          }) as never
        }
      />,
      { wrapper: i18nWrapper('ja') }
    );
    const row = screen.getByTestId('inbox-item');
    expect(within(row).queryByRole('link')).toBeNull();
    expect(row).toHaveTextContent('Acme confirms token theft');
  });

  it('English headings, and a focusable named scroll region', () => {
    render(<OverviewView data={data() as never} />, {
      wrapper: i18nWrapper('en'),
    });
    expect(
      within(screen.getByRole('table'))
        .getAllByRole('columnheader')
        .map(h => h.textContent)
    ).toEqual(['Kind', 'Package / subject', 'Project', 'Date']);
    const region = screen.getByRole('region', { name: 'Most urgent' });
    expect(region).toHaveAttribute('tabindex', '0');
  });

  it('describes each count with its hint for assistive tech', () => {
    render(<OverviewView data={data() as never} />, {
      wrapper: i18nWrapper('ja'),
    });
    expect(screen.getByTestId('kpi-malicious')).toHaveAccessibleDescription(
      'シークレットが盗まれた可能性があります'
    );
  });
});

describe('overview kpi hint description element', () => {
  it('points aria-describedby at an sr-only element holding the hint text', () => {
    render(<OverviewView data={data() as never} />, {
      wrapper: i18nWrapper('ja'),
    });
    const link = screen.getByTestId('kpi-malicious');
    const id = link.getAttribute('aria-describedby');
    expect(id).toBeTruthy();
    const hint = document.getElementById(id as string);
    expect(hint).not.toBeNull();
    expect(hint).toHaveClass('sr-only');
    expect(hint?.textContent).toBe('シークレットが盗まれた可能性があります');
    expect(link).toHaveAttribute('title', hint?.textContent ?? '');
  });
});

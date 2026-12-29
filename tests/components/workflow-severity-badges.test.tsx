/**
 * Follow-up of PR #484 (task 01a266ef): a workflow finding's severity looks like the advisory severity of the same rank
 * on every screen (inbox, overview, project), sits in the kind column of the overview, and is read after "Severity:";
 * the order of the project table is told on screen, not only to screen readers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import {
  InboxList,
  WorkflowSeverityBadge,
} from '@/app/dashboard/inbox/InboxList';
import { buildInbox } from '@/app/dashboard/inbox/model';
import { OverviewTable } from '@/app/dashboard/OverviewTable';
import { ProjectOverviewTable } from '@/app/dashboard/ProjectOverviewTable';
import { buildProjectRows } from '@/app/dashboard/inbox/project-rows';
import WorkflowPanel from '@/app/dashboard/projects/WorkflowPanel';
import type { WorkflowApi } from '@/app/dashboard/projects/workflow-api';
import { readProjectWorkflow } from '@/app/dashboard/projects/workflow-model';
import projects from '@/app/lib/i18n/messages/projects';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard',
}));

afterEach(cleanup);

const wf = (over: Record<string, unknown> = {}) =>
  ({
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
  }) as never;

describe('the workflow severity badge', () => {
  it('shows "Severity:" just before the badge, which holds the word only (PDA-14, PDA-17)', () => {
    const { container } = render(<WorkflowSeverityBadge severity="high" />, {
      wrapper: i18nWrapper('ja'),
    });
    expect(container.querySelector('[data-severity]')!.textContent).toBe('高');
    expect(container.textContent).toBe('深刻度: 高');
    expect(container.querySelector('.sr-only')).toBeNull();
  });

  it('is one badge like the advisory severity: the frame holds "Severity:" and the word (PDA-21)', () => {
    const { container } = render(
      <WorkflowSeverityBadge severity="critical" />,
      { wrapper: i18nWrapper('ja') }
    );
    const frame = container.firstElementChild!;
    expect(frame.className).toContain('border');
    expect(frame.className).toContain('bg-danger-solid');
    expect(frame.textContent).toBe('深刻度: 重大');
    // The space after the colon is the gap: a flex item drops a trailing space (PDA-22)
    expect(frame.className).toContain('gap-1');
    expect(
      frame.querySelector('[data-severity="critical"] svg')
    ).not.toBeNull();
  });

  it('uses the inbox words on every screen, in English too (PDA-20, CRO-1)', () => {
    const { container } = render(<WorkflowSeverityBadge severity="medium" />, {
      wrapper: i18nWrapper('en'),
    });
    expect(container.querySelector('[data-severity]')!.textContent).toBe(
      'Moderate'
    );
    expect(container.textContent).toBe('Severity: Moderate');
  });
});

describe('the inbox (PDA-18)', () => {
  it('puts a workflow severity in the card header, beside the kind', () => {
    render(
      <InboxList
        items={buildInbox([], [], { workflow: [wf({ severity: 'medium' })] })}
        teamId="team-1"
        onAcknowledgeFinding={vi.fn()}
      />,
      { wrapper: i18nWrapper('ja') }
    );
    const card = screen.getByTestId('inbox-item');
    const header = card.querySelector('header')!;
    expect(header.querySelector('[data-severity="medium"]')).not.toBeNull();
    expect(card.querySelectorAll('[data-severity]')).toHaveLength(1);
  });
});

describe('the overview (PDA-13)', () => {
  it('puts a workflow severity in the kind column, the note keeps the place only', () => {
    render(
      <OverviewTable
        items={buildInbox([], [], { workflow: [wf({ severity: 'high' })] })}
        teamId="team-1"
      />,
      { wrapper: i18nWrapper('ja') }
    );
    const row = screen.getByTestId('inbox-item');
    const [kind, subject] = Array.from(row.querySelectorAll('td'));
    expect(kind!.querySelector('[data-severity="high"]')).not.toBeNull();
    expect(subject!.querySelector('[data-severity]')).toBeNull();
    expect(subject!.textContent).toContain('.github/workflows/pr.yml:7');
  });
});

describe('the project screen (PDA-15)', () => {
  it('draws the workflow severity on the same scale as the inbox', async () => {
    const body = {
      state: 'ok',
      repository: { fullName: 'octo-org/app' },
      installation: 'active',
      lastScanAt: '2026-11-12T01:00:00.000Z',
      lineMayShift: false,
      findings: [
        {
          id: 'f-1',
          rule: 'pwn-request',
          title: 'Pull request code is checked out',
          fix: null,
          severity: 'critical',
          path: '.github/workflows/pr.yml',
          job: null,
          step: null,
          line: 3,
          href: null,
          openedAt: '2026-11-12T00:00:00.000Z',
        },
        {
          id: 'f-2',
          rule: 'unpinned-action',
          title: 'Action is not pinned',
          fix: null,
          severity: 'high',
          path: '.github/workflows/ci.yml',
          job: null,
          step: null,
          line: 14,
          href: null,
          openedAt: '2026-11-12T00:00:00.000Z',
        },
      ],
      truncated: false,
      cliOnly: [],
    };
    const getWorkflow = vi.fn().mockImplementation(async () => {
      const data = readProjectWorkflow({ workflow: body });
      return data
        ? { ok: true, status: 200, data }
        : { ok: false, status: 200 };
    });
    render(
      <WorkflowPanel projectId="p-1" api={{ getWorkflow } as WorkflowApi} />,
      { wrapper: i18nWrapper('ja') }
    );
    const rows = await screen.findAllByTestId('workflow-finding');
    const crit = rows[0]!.querySelector('[data-severity="critical"]')!;
    const high = rows[1]!.querySelector('[data-severity="high"]')!;
    expect(crit.className).toContain('bg-danger-solid');
    expect(crit.querySelector('svg')).not.toBeNull();
    expect(high.className).toContain('text-sev-high');
    expect(high.className).not.toContain('danger');
    expect(within(rows[1]!).getByText('高')).toBeInTheDocument();
  });

  it('has no dictionary of its own for the words (one scale, PDA-20)', () => {
    expect('severity' in projects.ja.workflow).toBe(false);
    expect('severity' in projects.en.workflow).toBe(false);
  });
});

describe('the order of the project table (PDA-9, PDA-16, CRO-2)', () => {
  it('is shown outside the scroll region, and the caption names the table for a screen reader', () => {
    render(
      <ProjectOverviewTable
        rows={buildProjectRows({
          projects: null,
          byProject: [{ projectId: 'p-a', malicious: 0, vulnerable: 1 }],
          workflow: [],
          workflowTruncated: false,
        })}
      />,
      { wrapper: i18nWrapper('ja') }
    );
    const order = screen.getByTestId('project-overview-order');
    expect(order.textContent).toContain('深刻度の高い順');
    expect(order.closest('[role="region"]')).toBeNull();
    expect(order).toHaveAttribute('aria-hidden', 'true');
    const caption = screen
      .getByTestId('project-overview-table')
      .querySelector('caption')!;
    expect(caption.className).toContain('sr-only');
    expect(caption.textContent).toContain('深刻度の高い順');
  });
});

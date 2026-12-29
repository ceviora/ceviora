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
  findingCounts: { malicious: 0, vulnerable: 40 },
  byProject: [
    { projectId: 'p1', malicious: 0, vulnerable: 34 },
    { projectId: 'p2', malicious: 0, vulnerable: 6 },
  ],
  projects: [
    { id: 'p1', name: 'Big' },
    { id: 'p2', name: 'Small' },
    { id: 'p3', name: 'Calm' },
  ],
  workflow: [],
  workflowStopped: false,
  workflowFailed: false,
  workflowTruncated: false,
  setup: null,
  ...over,
});

const renderIt = (over: Record<string, unknown> = {}) =>
  render(<OverviewView data={data(over) as never} />, {
    wrapper: i18nWrapper('ja'),
  });

/** The rules are drawn by the one wrapper of the blocks (the parent of the KPI row) */
const wrapper = () =>
  screen.getByTestId('kpi-malicious').closest('section')!.parentElement!;

const hasRule = (el: Element) =>
  /(^|\s)border-(y|t|b)(\s|$)/.test(el.getAttribute('class') ?? '');

describe('overview: count cells', () => {
  it('puts the link and the plain zero in the same right-aligned 24px box', () => {
    renderIt();
    const rows = screen.getAllByTestId('project-overview-row');
    const cells = rows.flatMap(r =>
      within(r)
        .getAllByRole('cell')
        .slice(0, 3)
        .map(td => td.firstElementChild as HTMLElement)
    );
    expect(cells.length).toBe(9);
    // a link (34) and a zero have the same box classes, apart from the colour and the underline
    const boxes = cells.map(c =>
      c.className
        .split(/\s+/)
        .filter(k => /^(-my|inline|min-|items|justify)/.test(k))
        .sort()
        .join(' ')
    );
    expect(new Set(boxes).size).toBe(1);
    expect(boxes[0]).toContain('min-h-6');
    expect(boxes[0]).toContain('min-w-6');
    expect(boxes[0]).toContain('justify-end');
    expect(cells.some(c => c.tagName === 'A')).toBe(true);
    expect(cells.some(c => c.tagName === 'SPAN')).toBe(true);
  });
});

describe('overview: one rule between the blocks', () => {
  const cases: [string, Record<string, unknown>, number][] = [
    [
      'setup and projects',
      { setup: { projects: 0, vendors: 0 } },
      3, // KPI, setup, projects
    ],
    ['no setup, projects', { setup: null }, 2],
    [
      'setup, no projects',
      {
        setup: { projects: 0, vendors: 1 },
        projects: null,
        byProject: [],
        findingCounts: { malicious: 0, vulnerable: 0 },
      },
      2, // KPI, setup
    ],
    [
      'no setup, no projects',
      {
        setup: null,
        projects: null,
        byProject: [],
        findingCounts: { malicious: 0, vulnerable: 0 },
      },
      1, // KPI only
    ],
  ];

  it.each(cases)(
    '%s: only the wrapper draws rules, the blocks draw none',
    (_name, over, blocks) => {
      renderIt(over);
      const w = wrapper();
      expect(w.className).toContain('divide-y');
      expect(w.className).toContain('border-y');
      expect(w.children).toHaveLength(blocks);
      for (const child of Array.from(w.children)) {
        expect(hasRule(child)).toBe(false);
      }
      // the project table does not draw a rule of its own either
      const region = screen.queryByRole('region', {
        name: /プロジェクトごと/,
      });
      if (region) expect(hasRule(region)).toBe(false);
    }
  );

  it('draws the rule between the project table and the vendor row, only when there is a table', () => {
    renderIt();
    expect(screen.getByTestId('overview-vendors').className).toContain(
      'border-t'
    );
    cleanup();
    renderIt({ projects: [], byProject: [] });
    expect(
      screen.queryByTestId('project-overview-table')
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('overview-vendors').className).not.toContain(
      'border-t'
    );
  });
});

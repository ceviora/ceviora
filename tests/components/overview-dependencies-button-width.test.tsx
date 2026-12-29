/** The button to the dependencies of a project has one width, whatever the number in it. */
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectOverviewTable } from '@/app/dashboard/ProjectOverviewTable';
import { buildProjectRows } from '@/app/dashboard/inbox/project-rows';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
afterEach(cleanup);

it.each(['ja', 'en'] as const)(
  'a project with 9 and one with 20,000 get the same fixed width (%s)',
  locale => {
    const rows = buildProjectRows({
      projects: [
        { id: 'p1', name: 'small', dependencyCount: 9 },
        { id: 'p2', name: 'large', dependencyCount: 20_000 },
      ],
      byProject: [],
      workflow: [],
      workflowTruncated: false,
    });
    const { container } = render(<ProjectOverviewTable rows={rows} />, {
      wrapper: i18nWrapper(locale),
    });
    const links = [...container.querySelectorAll('a[href$="#dependencies"]')];
    expect(links.length).toBeGreaterThanOrEqual(2);
    expect(new Set(links.map(l => l.className)).size).toBe(1);
    expect(links[0]!.classList).toContain('min-w-40');
    expect(links[0]!.classList).toContain('tabular-nums');
  }
);

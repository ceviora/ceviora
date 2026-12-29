/** The overview links to #project-coverage of a stopped project: the panel is there only after the read, so it is scrolled to. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import ProjectDetailView from '@/app/dashboard/projects/ProjectDetailView';
import projects from '@/app/lib/i18n/messages/projects';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
const original = Element.prototype.scrollIntoView;
afterEach(() => {
  cleanup();
  Element.prototype.scrollIntoView = original;
  window.location.hash = '';
});

const show = () => {
  const pending = () => new Promise(() => {});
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
          coverage: {
            state: 'stopped',
            checkedAt: null,
            workflowChecked: false,
            stopped: {
              reason: 'dropped',
              deletesAfter: '2027-01-04T12:00:00.000Z',
            },
          },
        } as never
      }
      role="OWNER"
      onDeleted={vi.fn()}
      api={{ listTokens: pending } as never}
      findingsApi={{ listProjectFindings: pending } as never}
      workflowApi={{ status: pending } as never}
    />,
    { wrapper: i18nWrapper('ja') }
  );
};

describe('the link of the overview to a stopped project', () => {
  it('brings the guidance into view, and nothing without the hash', () => {
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id);
    };
    show();
    expect(scrolled).toEqual([]);
    cleanup();
    window.location.hash = '#project-coverage';
    show();
    expect(scrolled).toEqual(['project-coverage']);
  });

  it('says that a suspended app has to be unsuspended too', () => {
    show();
    expect(screen.getByTestId('project-coverage')).toHaveTextContent(
      '停止の解除も必要です'
    );
    expect(projects.en.coverage.stopped.dropped.keep).toContain('unsuspended');
  });
});

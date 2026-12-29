/** A link to /dashboard/projects/<id>#findings scrolls to the panel once the project is shown (the panel does not exist before). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render as rtlRender } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import ProjectDetailView from '@/app/dashboard/projects/ProjectDetailView';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const project = {
  id: '11111111-1111-4111-8111-111111111111',
  teamId: 'team-1',
  name: 'Web App',
  slug: 'web-app',
  createdAt: '2026-11-01T00:00:00Z',
  team: { id: 'team-1', name: 'Platform' },
};
const findingsApi = {
  listFindings: vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    data: { findings: [], truncated: false, nextCursor: null },
  }),
  acknowledge: vi.fn(),
};

const show = (state: 'loading' | 'ready') =>
  rtlRender(
    <ProjectDetailView
      state={state}
      project={state === 'ready' ? (project as never) : null}
      role={state === 'ready' ? 'MEMBER' : null}
      onDeleted={vi.fn()}
      findingsApi={findingsApi as never}
    />,
    { wrapper: i18nWrapper('ja') }
  );

const scroll = vi.fn();

beforeEach(() => {
  scroll.mockClear();
  Element.prototype.scrollIntoView = scroll;
});
afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('project detail: anchor', () => {
  it('scrolls to the findings panel when the URL has #findings', () => {
    window.location.hash = '#findings';
    show('ready');
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.contexts[0]).toHaveProperty('id', 'findings');
  });

  it('does not scroll while loading, without a hash, or for an id it does not own', () => {
    window.location.hash = '#findings';
    show('loading');
    expect(scroll).not.toHaveBeenCalled();
    cleanup();
    window.location.hash = '';
    show('ready');
    cleanup();
    window.location.hash = '#setup-title';
    show('ready');
    expect(scroll).not.toHaveBeenCalled();
  });
});

/**
 * CRO-11: the findings list arrives after the project and grows the page above the panel a link points at. The view
 * scrolls to the linked panel once more when the findings settle, but only if the reader has not scrolled meanwhile.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render as rtlRender } from '@testing-library/react';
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
  githubRepository: { fullName: 'acme/web' },
};

const page = {
  findings: [],
  truncated: false,
  nextCursor: null,
  limit: 200,
  counts: { malicious: 0, vulnerable: 0 },
};

function show(result: Promise<unknown>) {
  const findingsApi = {
    listProjectFindings: vi.fn(() => result),
    acknowledgeFinding: vi.fn(),
  };
  const workflowApi = { getWorkflow: vi.fn(() => new Promise(() => {})) };
  return rtlRender(
    <ProjectDetailView
      state="ready"
      project={project as never}
      role="MEMBER"
      onDeleted={vi.fn()}
      findingsApi={findingsApi as never}
      workflowApi={workflowApi as never}
    />,
    { wrapper: i18nWrapper('ja') }
  );
}

const scroll = vi.fn();
let scrollY = 0;

beforeEach(() => {
  scroll.mockClear();
  scrollY = 0;
  Element.prototype.scrollIntoView = scroll;
  Object.defineProperty(window, 'scrollY', {
    configurable: true,
    get: () => scrollY,
  });
  window.location.hash = '#workflow';
});
afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('project detail: re-scroll when the findings settle', () => {
  it('scrolls again when the reader has not scrolled', async () => {
    let finish!: (v: unknown) => void;
    show(new Promise(resolve => (finish = resolve)));
    expect(scroll).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ok: true, status: 200, data: page }));
    expect(scroll).toHaveBeenCalledTimes(2);
    expect(scroll.mock.contexts[1]).toHaveProperty('id', 'workflow');
  });

  it('scrolls again when the findings failed to load (the panel changed height too)', async () => {
    let finish!: (v: unknown) => void;
    show(new Promise(resolve => (finish = resolve)));
    await act(async () => finish({ ok: false, status: 500 }));
    expect(scroll).toHaveBeenCalledTimes(2);
  });

  it('does not scroll again when the reader has scrolled meanwhile', async () => {
    let finish!: (v: unknown) => void;
    show(new Promise(resolve => (finish = resolve)));
    scrollY = 400;
    await act(async () => finish({ ok: true, status: 200, data: page }));
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it('does not scroll at all for a link without a hash', async () => {
    window.location.hash = '';
    let finish!: (v: unknown) => void;
    show(new Promise(resolve => (finish = resolve)));
    await act(async () => finish({ ok: true, status: 200, data: page }));
    expect(scroll).not.toHaveBeenCalled();
  });
});

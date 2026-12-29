/**
 * 320 px (WCAG 1.4.10): at the narrowest width a project name wraps instead of being cut with an ellipsis (it truncates
 * from `sm` up), and the label of a bottom-nav tab wraps instead of being cut (ja "プロジェクト" is wider than a sixth of 320 px).
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import ProjectsView from '@/app/dashboard/projects/ProjectsView';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
afterEach(cleanup);

describe('320 px reflow classes', () => {
  it('the project name and slug truncate only from sm up', () => {
    render(
      <ProjectsView
        state="ready"
        projects={[
          {
            id: '11111111-1111-4111-8111-111111111111',
            teamId: 't',
            name: 'example-org/long-project-name',
            slug: 'example-org-long-project-name',
            createdAt: '2026-11-01T00:00:00Z',
            team: { id: 't', name: 'Platform' },
            role: 'OWNER',
          },
        ]}
        manageableTeams={[]}
        onCreated={vi.fn()}
      />,
      { wrapper: i18nWrapper() }
    );
    const name = screen.getByText('example-org/long-project-name');
    const slug = screen.getByText('example-org-long-project-name');
    for (const el of [name, slug]) {
      expect(el.classList.contains('truncate')).toBe(false);
      expect(el.classList.contains('sm:truncate')).toBe(true);
    }
    expect(name.classList.contains('break-words')).toBe(true);
    expect(slug.classList.contains('break-all')).toBe(true);
  });

  it('the bottom-nav label wraps and is not truncated', () => {
    const src = readFileSync('app/dashboard/layout.tsx', 'utf8');
    const m = src.match(/<span className="([^"]*text-\[10px\][^"]*)">/);
    expect(m).not.toBeNull();
    const classes = m![1]!.split(/\s+/);
    expect(classes).not.toContain('truncate');
    expect(classes).toContain('break-words');
    expect(classes).toContain('text-balance');
  });
});

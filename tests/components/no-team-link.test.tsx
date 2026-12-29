/** Who has no team is led to the screen where one is made: the first user of a deployment starts there. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, within, screen } from '@testing-library/react';
import ProjectsView from '@/app/dashboard/projects/ProjectsView';
import VendorsView from '@/app/dashboard/vendors/VendorsView';
import { TeamScreenFrame } from '@/app/dashboard/TeamScreenFrame';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const show = (locale: 'ja' | 'en', teams: { id: string; name: string }[]) =>
  render(
    <TeamScreenFrame
      title="Inbox"
      loadingLabel="loading"
      noTeamsText="no teams"
      testId="frame"
      state="ready"
      teams={teams as never}
      teamId={null}
      onTeamChange={vi.fn()}
      onRetry={vi.fn()}
    >
      <p>rows</p>
    </TeamScreenFrame>,
    { wrapper: i18nWrapper(locale) }
  );

describe('a screen without a team', () => {
  it.each([
    ['ja', 'チーム管理を開く'],
    ['en', 'Open team management'],
  ] as const)('%s: links to the team screen', (locale, name) => {
    show(locale, []);
    expect(
      within(screen.getByTestId('no-teams')).getByRole('link', { name })
    ).toHaveAttribute('href', '/dashboard/settings/team');
  });

  it('has no such link with a team', () => {
    show('en', [{ id: 't1', name: 'Platform' }]);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('rows')).toBeInTheDocument();
  });

  const toTeams = { name: 'Open team management' };

  it('the vendors screen has it too', () => {
    render(
      <VendorsView
        {...({
          state: 'ready',
          teams: [],
          inventory: [],
          catalog: [],
          incidents: [],
        } as never)}
      />,
      {
        wrapper: i18nWrapper('en'),
      }
    );
    expect(screen.getByRole('link', toTeams)).toBeInTheDocument();
  });

  it('the empty project list has it for who cannot create a project, and only then', () => {
    const list = (manageableTeams: object[]) =>
      render(
        <ProjectsView
          {...({ state: 'ready', projects: [], manageableTeams } as never)}
        />,
        { wrapper: i18nWrapper('en') }
      );
    list([]);
    expect(screen.getByRole('link', toTeams)).toBeInTheDocument();
    cleanup();
    list([{ id: 't1', name: 'Platform' }]);
    expect(screen.queryByRole('link', toTeams)).toBeNull();
  });
});

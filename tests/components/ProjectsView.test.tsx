/**
 * Projects list: one state at a time (loading / error / empty / list), "作成" only for managers, and the create form
 * puts a taken slug under the slug field.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import ProjectsView, {
  type ProjectsViewProps,
} from '@/app/dashboard/projects/ProjectsView';
import type { ProjectListItem } from '@/app/dashboard/projects/model';

const project = (over: Partial<ProjectListItem> = {}): ProjectListItem => ({
  id: '11111111-1111-4111-8111-111111111111',
  teamId: 'team-1',
  name: 'Web App',
  slug: 'web-app',
  createdAt: '2026-11-01T00:00:00Z',
  team: { id: 'team-1', name: 'Platform' },
  role: 'OWNER',
  ...over,
});

function view(over: Partial<ProjectsViewProps> = {}) {
  const props: ProjectsViewProps = {
    state: 'ready',
    projects: [project()],
    manageableTeams: [{ id: 'team-1', name: 'Platform' }],
    onCreated: vi.fn(),
    ...over,
  };
  return { props, ...render(<ProjectsView {...props} />) };
}

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const render = (ui: React.ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper() });

afterEach(cleanup);

describe('ProjectsView', () => {
  it('has exactly one h1', () => {
    view();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('empty state explains the screen and offers 作成 to a manager', () => {
    view({ projects: [] });
    const empty = screen.getByTestId('projects-empty');
    expect(empty).toHaveTextContent(/侵害されたパッケージのバージョン/);
    expect(empty).toHaveTextContent(/ビルドを止めます/);
    expect(screen.getByRole('button', { name: '作成' })).toBeInTheDocument();
  });

  it('empty state does not offer 作成 to someone who cannot manage a チーム', () => {
    view({ projects: [], manageableTeams: [] });
    expect(screen.queryByRole('button', { name: '作成' })).toBeNull();
    expect(screen.getByTestId('projects-empty')).toHaveTextContent(
      /オーナーまたは管理者/
    );
  });

  it('list shows team, name, slug and the own role, linking to the detail', () => {
    view({
      projects: [
        project(),
        project({
          id: '22222222-2222-4222-8222-222222222222',
          name: 'Docs',
          slug: 'docs',
          role: 'MEMBER',
          team: { id: 'team-2', name: 'Content' },
        }),
      ],
    });
    const items = within(screen.getByTestId('projects-list')).getAllByRole(
      'listitem'
    );
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Web App');
    expect(items[0]).toHaveTextContent('web-app');
    expect(items[0]).toHaveTextContent('Platform');
    expect(items[0]).toHaveTextContent('オーナー');
    expect(items[1]).toHaveTextContent('メンバー');
    expect(within(items[0]!).getByRole('link')).toHaveAttribute(
      'href',
      '/dashboard/projects/11111111-1111-4111-8111-111111111111'
    );
    // no ARIA grid attributes on a plain list
    expect(screen.getByTestId('projects-list')).not.toHaveAttribute(
      'aria-rowcount'
    );
  });

  it('loading shows a busy skeleton and neither the empty text nor 作成', () => {
    view({ state: 'loading', projects: [] });
    expect(screen.getByTestId('projects-loading')).toHaveAttribute(
      'aria-busy',
      'true'
    );
    expect(screen.queryByTestId('projects-empty')).toBeNull();
    expect(screen.queryByRole('button', { name: '作成' })).toBeNull();
  });

  it('error says it could not load and retries', () => {
    const onRetry = vi.fn();
    view({ state: 'error', projects: [], onRetry });
    expect(screen.getByRole('alert')).toHaveTextContent('読み込めませんでした');
    expect(screen.queryByTestId('projects-empty')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe('create form', () => {
  function open(createProject = vi.fn()) {
    const result = view({ api: { createProject } });
    fireEvent.click(screen.getByRole('button', { name: '作成' }));
    return { ...result, createProject };
  }

  it('labels every field and focuses the first one', () => {
    open();
    const form = screen.getByTestId('create-project-form');
    expect(within(form).getByLabelText('プロジェクト名')).toHaveFocus();
    expect(within(form).getByLabelText('slug')).toBeInTheDocument();
    expect(within(form).getByLabelText('チーム')).toBeInTheDocument();
  });

  it('a taken slug (409 SLUG_TAKEN) is shown under the slug field and linked with aria-describedby', async () => {
    const { createProject } = open(
      vi.fn().mockResolvedValue({ ok: false, status: 409, code: 'SLUG_TAKEN' })
    );
    fireEvent.change(screen.getByLabelText('プロジェクト名'), {
      target: { value: 'Web App' },
    });
    fireEvent.change(screen.getByLabelText('slug'), {
      target: { value: 'web-app' },
    });
    fireEvent.click(screen.getByRole('button', { name: '作成' }));
    // the page-level 作成 is replaced by the form's submit
    await waitFor(() => expect(createProject).toHaveBeenCalledTimes(1));
    expect(createProject).toHaveBeenCalledWith({
      teamId: 'team-1',
      name: 'Web App',
      slug: 'web-app',
    });
    const slug = screen.getByLabelText('slug');
    await waitFor(() => expect(slug).toHaveAttribute('aria-invalid', 'true'));
    const message = screen.getByText(
      /この slug は、このチームの別のプロジェクト/
    );
    expect(slug.getAttribute('aria-describedby')).toContain(message.id);
    expect(slug).toHaveFocus();
  });

  it('rejects a malformed slug before calling the API', () => {
    const { createProject } = open();
    fireEvent.change(screen.getByLabelText('プロジェクト名'), {
      target: { value: 'X' },
    });
    fireEvent.change(screen.getByLabelText('slug'), {
      target: { value: 'Not A Slug' },
    });
    fireEvent.click(screen.getByRole('button', { name: '作成' }));
    expect(createProject).not.toHaveBeenCalled();
    expect(screen.getByLabelText('slug')).toHaveAttribute(
      'aria-invalid',
      'true'
    );
  });

  it.each([
    [404, 'このチームではプロジェクトを作成できません'],
    [500, '作成できませんでした'],
  ])(
    'create failing with %s shows a form-level alert and keeps the input',
    async (status, text) => {
      open(vi.fn().mockResolvedValue({ ok: false, status }));
      fireEvent.change(screen.getByLabelText('プロジェクト名'), {
        target: { value: 'Web App' },
      });
      fireEvent.change(screen.getByLabelText('slug'), {
        target: { value: 'web-app' },
      });
      fireEvent.click(screen.getByRole('button', { name: '作成' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(text);
      expect(screen.getByLabelText('プロジェクト名')).toHaveValue('Web App');
    }
  );

  it('hands the created project to onCreated', async () => {
    const created = project();
    const { props } = open(
      vi.fn().mockResolvedValue({ ok: true, data: created })
    );
    fireEvent.change(screen.getByLabelText('プロジェクト名'), {
      target: { value: 'Web App' },
    });
    fireEvent.change(screen.getByLabelText('slug'), {
      target: { value: 'web-app' },
    });
    fireEvent.click(screen.getByRole('button', { name: '作成' }));
    await waitFor(() => expect(props.onCreated).toHaveBeenCalledWith(created));
  });
});

describe('ProjectsView in English', () => {
  it('shows the English strings when the locale is en', () => {
    rtlRender(
      <ProjectsView
        state="ready"
        projects={[]}
        manageableTeams={[]}
        onCreated={vi.fn()}
      />,
      {
        wrapper: i18nWrapper('en'),
      }
    );
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      'Projects'
    );
    expect(screen.getByText('No projects yet')).toBeTruthy();
    expect(
      screen.getByText('Only a team Owner or Admin can create a project.')
    ).toBeTruthy();
  });
});

describe('empty list: GitHub first, the CLI second', () => {
  it('offers "GitHub を接続する" with the team when the App is set up here', () => {
    view({ projects: [], githubConfigured: true });
    const empty = screen.getByTestId('projects-empty');
    expect(
      within(empty).getByRole('link', { name: 'GitHub を接続する' })
    ).toHaveAttribute('href', '/dashboard/settings/github?team=team-1');
    expect(empty).toHaveTextContent('CLI で照合できます');
    // the project-by-hand route is still there for those who want the CLI
    expect(screen.getByRole('button', { name: /作成/ })).toBeInTheDocument();
  });

  it('does not offer it when the App is not set up here', () => {
    view({ projects: [] });
    expect(screen.queryByTestId('empty-github')).toBeNull();
  });

  it('does not offer it when there are projects', () => {
    view({ githubConfigured: true });
    expect(screen.queryByTestId('empty-github')).toBeNull();
  });
});

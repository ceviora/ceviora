/**
 * The project screens keep the keyboard focus while a request is out and give it back afterwards (WCAG 2.4.3, 3.3.1):
 * issue / revoke a token, create a project, delete a project.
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
import TokensPanel from '@/app/dashboard/projects/TokensPanel';
import CreateProjectForm from '@/app/dashboard/projects/CreateProjectForm';
import SettingsPanel from '@/app/dashboard/projects/SettingsPanel';
import type { ProjectSummary, TokenItem } from '@/app/dashboard/projects/model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const render = (ui: React.ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper('ja') });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => (resolve = res));
  return { promise, resolve };
}

const token = (over: Partial<TokenItem> = {}): TokenItem => ({
  id: 't1',
  prefix: 'cvr_abc123',
  name: 'github-actions',
  expiresAt: '2027-01-01T00:00:00Z',
  revokedAt: null,
  lastUsedAt: null,
  createdAt: '2026-10-01T00:00:00Z',
  issuerLeft: false,
  ...over,
});

const tokensApi = (over: Record<string, unknown> = {}) => ({
  listTokens: vi.fn().mockResolvedValue({ ok: true, data: [token()] }),
  issueToken: vi.fn().mockResolvedValue({
    ok: true,
    data: { token: token({ id: 't2', name: 'new-token' }), secret: 'SECRET' },
  }),
  revokeToken: vi.fn().mockResolvedValue({ ok: true, data: null }),
  ...over,
});

describe('TokensPanel focus', () => {
  const panel = (api: ReturnType<typeof tokensApi>) =>
    render(
      <TokensPanel
        projectId="p-1"
        api={api as never}
        now={new Date('2026-11-12T12:00:00Z')}
      />
    );
  const issueButton = () =>
    screen.getByRole('button', { name: /^(発行|発行しています)/ });

  it('issue keeps the focus while sending, ignores a second submit, and a failure is an alert with the focus back', async () => {
    const d = deferred<{ ok: false; status: number }>();
    const api = tokensApi({ issueToken: vi.fn().mockReturnValue(d.promise) });
    panel(api);
    await screen.findByTestId('tokens-list');
    fireEvent.change(screen.getByLabelText('名前'), {
      target: { value: 'new-token' },
    });
    issueButton().focus();
    fireEvent.click(issueButton());
    await waitFor(() =>
      expect(issueButton()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(issueButton()).not.toBeDisabled();
    expect(document.activeElement).toBe(issueButton());
    fireEvent.click(issueButton());
    expect(api.issueToken).toHaveBeenCalledTimes(1);
    d.resolve({ ok: false, status: 500 });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '発行できませんでした'
    );
    await waitFor(() => expect(document.activeElement).toBe(issueButton()));
    expect(issueButton()).not.toHaveAttribute('aria-disabled');
  });

  it('when issuing turns out to be switched off the button is disabled for good and the name field takes the focus', async () => {
    const api = tokensApi({
      issueToken: vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        code: 'ISSUANCE_DISABLED',
      }),
    });
    panel(api);
    await screen.findByTestId('tokens-list');
    fireEvent.change(screen.getByLabelText('名前'), {
      target: { value: 'new-token' },
    });
    issueButton().focus();
    fireEvent.click(issueButton());
    await screen.findByTestId('issuance-disabled');
    expect(issueButton()).toBeDisabled();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText('名前'))
    );
  });

  it('the revoke dialog keeps the focus on its button while sending; a failure is an alert and the focus stays', async () => {
    const d = deferred<{ ok: false; status: number }>();
    const api = tokensApi({ revokeToken: vi.fn().mockReturnValue(d.promise) });
    panel(api);
    await screen.findByTestId('tokens-list');
    fireEvent.click(
      screen.getByRole('button', { name: 'github-actions を失効' })
    );
    const dialog = await screen.findByRole('dialog');
    const now = () => within(dialog).getByRole('button', { name: /^失効/ });
    now().focus();
    fireEvent.click(now());
    await waitFor(() => expect(now()).toHaveAttribute('aria-disabled', 'true'));
    expect(now()).not.toBeDisabled();
    expect(document.activeElement).toBe(now());
    fireEvent.click(now());
    expect(api.revokeToken).toHaveBeenCalledTimes(1);
    d.resolve({ ok: false, status: 500 });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      '失効できませんでした'
    );
    await waitFor(() => expect(document.activeElement).toBe(now()));
  });

  it("after a revoke the row's button is gone and the list heading takes the focus (not the page)", async () => {
    panel(tokensApi());
    await screen.findByTestId('tokens-list');
    fireEvent.click(
      screen.getByRole('button', { name: 'github-actions を失効' })
    );
    const dialog = await screen.findByRole('dialog');
    const go = within(dialog).getByRole('button', { name: '失効させる' });
    go.focus();
    fireEvent.click(go);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: '発行済みのトークン' })
      )
    );
  });
});

describe('CreateProjectForm focus', () => {
  it('keeps the focus while creating; a failure is an alert and the focus is on the button', async () => {
    const d = deferred<{ ok: false; status: number }>();
    const createProject = vi.fn().mockReturnValue(d.promise);
    render(
      <CreateProjectForm
        teams={[{ id: 'team-1', name: 'Platform' }]}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
        api={{ createProject }}
      />
    );
    fireEvent.change(screen.getByLabelText('プロジェクト名'), {
      target: { value: 'Web App' },
    });
    fireEvent.change(screen.getByLabelText(/^slug/i), {
      target: { value: 'web-app' },
    });
    const create = () => screen.getByRole('button', { name: /^作成/ });
    create().focus();
    fireEvent.click(create());
    await waitFor(() =>
      expect(create()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(create()).not.toBeDisabled();
    expect(document.activeElement).toBe(create());
    fireEvent.click(create());
    expect(createProject).toHaveBeenCalledTimes(1);
    d.resolve({ ok: false, status: 500 });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(create()));
  });
});

describe('SettingsPanel focus', () => {
  const project: ProjectSummary = {
    id: 'p-1',
    teamId: 'team-1',
    name: 'Web App',
    slug: 'web-app',
    createdAt: '2026-11-01T00:00:00Z',
    team: { id: 'team-1', name: 'Platform' },
  };

  it('delete keeps the focus while sending; a failure is an alert and the focus is on the button', async () => {
    const d = deferred<{ ok: false; status: number }>();
    const deleteProject = vi.fn().mockReturnValue(d.promise);
    render(
      <SettingsPanel
        project={project}
        onDeleted={vi.fn()}
        api={{ deleteProject }}
      />
    );
    fireEvent.change(screen.getByLabelText(/プロジェクト名/), {
      target: { value: 'Web App' },
    });
    const del = () =>
      screen.getByRole('button', {
        name: /^このプロジェクトを削除|削除しています/,
      });
    del().focus();
    fireEvent.click(del());
    await waitFor(() => expect(del()).toHaveAttribute('aria-disabled', 'true'));
    expect(del()).not.toBeDisabled();
    expect(document.activeElement).toBe(del());
    fireEvent.click(del());
    expect(deleteProject).toHaveBeenCalledTimes(1);
    d.resolve({ ok: false, status: 500 });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(del()));
  });

  it('stays disabled (not just aria-disabled) until the name matches', () => {
    render(
      <SettingsPanel
        project={project}
        onDeleted={vi.fn()}
        api={{ deleteProject: vi.fn() }}
      />
    );
    expect(
      screen.getByRole('button', { name: 'このプロジェクトを削除' })
    ).toBeDisabled();
  });
});

/** Every test that moves the clock starts a minute after the one before: a heading request of an earlier test is out of its window */
let skew = 0;
const laterClock = () => Date.now() + (skew += 60_000);

describe('429 says to wait, not the generic failure', () => {
  const WAIT = '短い時間に操作が多すぎます';
  it('create', async () => {
    render(
      <CreateProjectForm
        teams={[{ id: 'team-1', name: 'Platform' }]}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
        api={{
          createProject: vi.fn().mockResolvedValue({ ok: false, status: 429 }),
        }}
      />
    );
    fireEvent.change(screen.getByLabelText('プロジェクト名'), {
      target: { value: 'Web App' },
    });
    fireEvent.change(screen.getByLabelText(/^slug/i), {
      target: { value: 'web-app' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^作成/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(WAIT);
  });

  it('issue and revoke', async () => {
    const api = tokensApi({
      issueToken: vi.fn().mockResolvedValue({ ok: false, status: 429 }),
      revokeToken: vi.fn().mockResolvedValue({ ok: false, status: 429 }),
    });
    render(
      <TokensPanel
        projectId="p-1"
        api={api as never}
        now={new Date('2026-11-12T12:00:00Z')}
      />
    );
    await screen.findByTestId('tokens-list');
    fireEvent.change(screen.getByLabelText('名前'), {
      target: { value: 'new-token' },
    });
    fireEvent.click(screen.getByRole('button', { name: '発行' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(WAIT);
    fireEvent.click(
      screen.getByRole('button', { name: 'github-actions を失効' })
    );
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '失効させる' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(WAIT);
  });

  it('delete', async () => {
    render(
      <SettingsPanel
        project={{
          id: 'p-1',
          teamId: 'team-1',
          name: 'Web App',
          slug: 'web-app',
          createdAt: '2026-11-01T00:00:00Z',
          team: { id: 'team-1', name: 'Platform' },
        }}
        onDeleted={vi.fn()}
        api={{
          deleteProject: vi.fn().mockResolvedValue({ ok: false, status: 429 }),
        }}
      />
    );
    fireEvent.change(screen.getByLabelText(/プロジェクト名/), {
      target: { value: 'Web App' },
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'このプロジェクトを削除' })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(WAIT);
  });

  it('a created project asks the next page for the heading focus', async () => {
    // (a request from an earlier test is out of its window: only this one can move the focus)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(laterClock());
    const { arrivalFocusRef } = await import('@/app/lib/a11y/busy-action');
    render(
      <CreateProjectForm
        teams={[{ id: 'team-1', name: 'Platform' }]}
        onCreated={() => {
          rtlRender(<h1 ref={arrivalFocusRef}>Web App</h1>);
        }}
        onCancel={vi.fn()}
        api={{
          createProject: vi.fn().mockResolvedValue({
            ok: true,
            status: 201,
            data: { id: 'p-1' },
          }),
        }}
      />
    );
    fireEvent.change(screen.getByLabelText('プロジェクト名'), {
      target: { value: 'Web App' },
    });
    fireEvent.change(screen.getByLabelText(/^slug/i), {
      target: { value: 'web-app' },
    });
    const create = screen.getByRole('button', { name: /^作成/ });
    create.focus();
    fireEvent.click(create);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Web App' })
      )
    );
    clock.mockRestore();
  });

  it('a deleted project asks the next page for the heading focus', async () => {
    // (a request from an earlier test is out of its window: only this one can move the focus)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(laterClock());
    const { arrivalFocusRef } = await import('@/app/lib/a11y/busy-action');
    render(
      <SettingsPanel
        project={{
          id: 'p-1',
          teamId: 'team-1',
          name: 'Web App',
          slug: 'web-app',
          createdAt: '2026-11-01T00:00:00Z',
          team: { id: 'team-1', name: 'Platform' },
        }}
        onDeleted={() => {
          rtlRender(<h1 ref={arrivalFocusRef}>Projects</h1>);
        }}
        api={{
          deleteProject: vi.fn().mockResolvedValue({ ok: true, data: null }),
        }}
      />
    );
    fireEvent.change(screen.getByLabelText(/プロジェクト名/), {
      target: { value: 'Web App' },
    });
    // (the focus is on the button, as for a person who pressed it: only the request for the heading can move it)
    const del = screen.getByRole('button', { name: 'このプロジェクトを削除' });
    del.focus();
    fireEvent.click(del);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Projects' })
      )
    );
    clock.mockRestore();
  });
});

/**
 * Project detail: Tokens and Settings only for OWNER / ADMIN, the plaintext token appears once and leaves the DOM when
 * the dialog is closed, issuance errors are told honestly, and deleting needs the project's name.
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
import ProjectDetailView, {
  type ProjectDetailViewProps,
} from '@/app/dashboard/projects/ProjectDetailView';
import {
  CLI_PATH,
  WORKFLOW_SNIPPET,
  type ProjectSummary,
  type TokenItem,
} from '@/app/dashboard/projects/model';

const now = new Date('2026-11-12T12:00:00Z');
const project: ProjectSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  teamId: 'team-1',
  name: 'Web App',
  slug: 'web-app',
  createdAt: '2026-11-01T00:00:00Z',
  team: { id: 'team-1', name: 'Platform' },
};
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
const SECRET = 'cvr_abc123_SECRETSECRETSECRET';

function makeApi(over: Record<string, unknown> = {}) {
  return {
    listTokens: vi.fn().mockResolvedValue({ ok: true, data: [token()] }),
    issueToken: vi.fn().mockResolvedValue({
      ok: true,
      data: { token: token({ id: 't2', name: 'new-token' }), secret: SECRET },
    }),
    revokeToken: vi.fn().mockResolvedValue({ ok: true, data: null }),
    deleteProject: vi.fn().mockResolvedValue({ ok: true, data: null }),
    ...over,
  };
}

function view(over: Partial<ProjectDetailViewProps> = {}) {
  const api = makeApi();
  const props: ProjectDetailViewProps = {
    state: 'ready',
    project,
    role: 'OWNER',
    onDeleted: vi.fn(),
    api,
    now,
    ...over,
  };
  return {
    props,
    api: props.api as ReturnType<typeof makeApi>,
    ...render(<ProjectDetailView {...props} />),
  };
}

async function openTab(name: string) {
  fireEvent.click(screen.getByRole('tab', { name }));
}

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const render = (ui: React.ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper() });

afterEach(cleanup);

describe('states', () => {
  it('loading shows a skeleton, not content', () => {
    view({ state: 'loading', project: null, role: null });
    expect(screen.getByTestId('project-loading')).toHaveAttribute(
      'aria-busy',
      'true'
    );
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('error says it could not load and retries (also for a 500 from a missing table)', () => {
    const onRetry = vi.fn();
    view({ state: 'error', project: null, role: null, onRetry });
    expect(screen.getByRole('alert')).toHaveTextContent('読み込めませんでした');
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('not found reads the same for every reason', () => {
    view({ state: 'notfound', project: null, role: null });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      '見つかりません'
    );
    expect(screen.getByTestId('project-notfound')).not.toHaveTextContent(
      /権限/
    );
  });

  it('has exactly one h1, the project name', () => {
    view();
    const h1 = screen.getAllByRole('heading', { level: 1 });
    expect(h1).toHaveLength(1);
    expect(h1[0]).toHaveTextContent('Web App');
  });
});

describe('roles', () => {
  it('MEMBER sees Setup only: no Tokens, no Settings, and no token request is made', () => {
    const { api } = view({ role: 'MEMBER' });
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByText('トークン')).toBeNull();
    expect(screen.queryByText('設定')).toBeNull();
    expect(screen.getByTestId('setup-panel')).toBeInTheDocument();
    expect(api.listTokens).not.toHaveBeenCalled();
  });

  it('VIEWER sees Setup only, like MEMBER', () => {
    const { api } = view({ role: 'VIEWER' });
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByText('トークン')).toBeNull();
    expect(screen.queryByText('設定')).toBeNull();
    expect(screen.getByTestId('setup-panel')).toBeInTheDocument();
    expect(api.listTokens).not.toHaveBeenCalled();
  });

  it.each(['OWNER', 'ADMIN'] as const)(
    '%s sees Setup, Tokens and Settings',
    role => {
      view({ role });
      expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual([
        'セットアップ',
        'トークン',
        '設定',
      ]);
    }
  );
});

describe('Setup', () => {
  it('shows the step with the variables the CLI reads, the token as a secret, and a copy button', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    view();
    const panel = screen.getByTestId('setup-panel');
    expect(panel).toHaveTextContent('CEVIORA_URL');
    expect(panel).toHaveTextContent('secrets.CEVIORA_TOKEN');
    expect(panel).not.toHaveTextContent('npx');
    fireEvent.click(screen.getByRole('button', { name: 'workflow をコピー' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(WORKFLOW_SNIPPET)
    );
    expect(await screen.findByText('コピーしました')).toBeInTheDocument();
  });
});

describe('Setup workflow', () => {
  const lines = WORKFLOW_SNIPPET.split('\n');

  it('pins every action to a 40-character commit SHA (or the placeholder) and nothing else', () => {
    const uses = lines.filter(l => /\buses:/.test(l));
    expect(uses.length).toBeGreaterThanOrEqual(2);
    for (const line of uses) {
      expect(line).toMatch(
        /uses: [\w./-]+@([0-9a-f]{40}|<40-char-sha>)( #.*)?$/
      );
    }
  });

  it('runs the CLI from the pinned checkout, never from this repository, and persists no credentials', () => {
    const run = lines.find(l => /\brun:/.test(l))!;
    expect(run).toContain('.ceviora-cli/');
    expect(CLI_PATH.startsWith('.ceviora-cli/')).toBe(true);
    expect(WORKFLOW_SNIPPET).toContain('path: .ceviora-cli');
    expect(WORKFLOW_SNIPPET).toMatch(/ref: (<40-char-sha>|[0-9a-f]{40})/);
    expect(WORKFLOW_SNIPPET).not.toContain('pull_request_target');
    expect(
      lines.filter(l => l.includes('persist-credentials: false'))
    ).toHaveLength(2);
  });

  it('says not to use pull_request_target and not to keep the CLI in the own repository', () => {
    view({ role: 'MEMBER' });
    const panel = screen.getByTestId('setup-panel');
    expect(panel).toHaveTextContent(
      /pull_request_target.*動かさないでください/
    );
    expect(panel).toHaveTextContent(
      'CLI は、自分のリポジトリに置かないでください'
    );
    expect(panel).toHaveTextContent('仮の値');
  });
});

describe('Tokens', () => {
  it('lists name, prefix, expiry, last use and status, and warns when the issuer left', async () => {
    // The Tokens panel stays mounted, so it loads with the page: the answer is set before rendering
    view({
      api: makeApi({
        listTokens: vi.fn().mockResolvedValue({
          ok: true,
          data: [
            token({ issuerLeft: true, lastUsedAt: '2026-11-11T00:00:00Z' }),
            token({ id: 't2', name: 'old', revokedAt: '2026-10-02T00:00:00Z' }),
            token({
              id: 't3',
              name: 'stale',
              expiresAt: '2026-11-01T00:00:00Z',
            }),
          ],
        }),
      }),
    });
    await openTab('トークン');
    const list = await screen.findByTestId('tokens-list');
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('github-actions');
    expect(rows[0]).toHaveTextContent('cvr_abc123');
    expect(rows[0]).toHaveTextContent('有効');
    expect(rows[0]).toHaveTextContent('チームを抜けています');
    expect(rows[1]).toHaveTextContent('失効');
    expect(rows[2]).toHaveTextContent('期限切れ');
    // only an active token can be revoked
    expect(within(rows[1]!).queryByRole('button')).toBeNull();
    expect(within(rows[2]!).queryByRole('button')).toBeNull();
  });

  async function issue() {
    await openTab('トークン');
    await screen.findByTestId('tokens-list');
    fireEvent.change(screen.getByLabelText('名前'), {
      target: { value: 'new-token' },
    });
    fireEvent.click(screen.getByRole('button', { name: '発行' }));
  }

  it('shows the plaintext once, and it is gone from the DOM after closing', async () => {
    const { api } = view();
    await issue();
    const dialog = await screen.findByRole('dialog');
    expect(api.issueToken).toHaveBeenCalledWith(project.id, {
      name: 'new-token',
      expiresInDays: 90,
    });
    expect(within(dialog).getByDisplayValue(SECRET)).toBeInTheDocument();
    expect(dialog).toHaveTextContent('この画面を閉じると二度と表示できません');
    // exactly one place in the document carries the secret: the read-only field
    expect(
      [...document.querySelectorAll('input')].filter(i => i.value === SECRET)
    ).toHaveLength(1);
    expect(document.body.textContent).not.toContain(SECRET);

    fireEvent.click(within(dialog).getByRole('button', { name: '閉じる' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByDisplayValue(SECRET)).toBeNull();
    expect(document.body.textContent).not.toContain(SECRET);
    // the new token is in the list, without its secret
    expect(screen.getByTestId('tokens-list')).toHaveTextContent('new-token');
  });

  it('never writes the plaintext to localStorage or sessionStorage', async () => {
    view();
    await issue();
    await screen.findByRole('dialog');
    for (const store of [localStorage, sessionStorage]) {
      for (let i = 0; i < store.length; i++) {
        expect(store.getItem(store.key(i)!) ?? '').not.toContain(SECRET);
      }
    }
  });

  it('Escape does not close the one-time dialog', async () => {
    view();
    await issue();
    const dialog = await screen.findByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByDisplayValue(SECRET)).toBeInTheDocument();
  });

  it('503 ISSUANCE_DISABLED disables the button and says so', async () => {
    const { api } = view();
    api.issueToken.mockResolvedValue({
      ok: false,
      status: 503,
      code: 'ISSUANCE_DISABLED',
    });
    await issue();
    const note = await screen.findByTestId('issuance-disabled');
    expect(note).toHaveTextContent(
      'この環境ではトークンの発行が無効です（管理者が有効化するまで）'
    );
    const button = screen.getByRole('button', { name: '発行' });
    expect(button).toBeDisabled();
    expect(button.getAttribute('aria-describedby')).toBe(note.id);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('409 TOO_MANY_ACTIVE_TOKENS tells to revoke an old one', async () => {
    const { api } = view();
    api.issueToken.mockResolvedValue({
      ok: false,
      status: 409,
      code: 'TOO_MANY_ACTIVE_TOKENS',
    });
    await issue();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '有効なトークンは 2 本までです。古いものを失効させてください'
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    [404, '見つかりません'],
    [500, '発行できませんでした'],
  ])(
    'issue failing with %s says so and reloads the list',
    async (status, text) => {
      const { api } = view();
      api.issueToken.mockResolvedValue({ ok: false, status });
      await issue();
      expect(await screen.findByRole('alert')).toHaveTextContent(text);
      await waitFor(() => expect(api.listTokens).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole('dialog')).toBeNull();
    }
  );

  it('validates the lifetime (1 to 365 days) before calling the API', async () => {
    const { api } = view();
    await openTab('トークン');
    await screen.findByTestId('tokens-list');
    fireEvent.change(screen.getByLabelText('名前'), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText('有効期間（日）'), {
      target: { value: '366' },
    });
    fireEvent.click(screen.getByRole('button', { name: '発行' }));
    expect(api.issueToken).not.toHaveBeenCalled();
    expect(screen.getByLabelText('有効期間（日）')).toHaveAttribute(
      'aria-invalid',
      'true'
    );
  });

  it('revoking asks for confirmation in a dialog first', async () => {
    const { api } = view();
    await openTab('トークン');
    await screen.findByTestId('tokens-list');
    fireEvent.click(
      screen.getByRole('button', { name: 'github-actions を失効' })
    );
    const dialog = await screen.findByRole('dialog');
    expect(api.revokeToken).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '失効させる' }));
    await waitFor(() =>
      expect(api.revokeToken).toHaveBeenCalledWith(project.id, 't1')
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const row = screen.getByText('github-actions').closest('li')!;
    expect(row.querySelector('[data-status]')).toHaveAttribute(
      'data-status',
      'revoked'
    );
    expect(
      within(row).queryByRole('button', { name: 'github-actions を失効' })
    ).toBeNull();
  });

  it('switching tabs while a token is being issued does not lose the plaintext', async () => {
    const { api } = view();
    let resolve!: (value: unknown) => void;
    api.issueToken.mockReturnValue(new Promise(r => (resolve = r)));
    await issue();
    await waitFor(() => expect(api.issueToken).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('tab', { name: '設定' }));
    fireEvent.click(screen.getByRole('tab', { name: 'トークン' }));
    resolve({
      ok: true,
      status: 201,
      data: { token: token({ id: 't2', name: 'new-token' }), secret: SECRET },
    });
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByDisplayValue(SECRET)).toBeInTheDocument();
  });

  it('a failed revoke says so and reloads the list', async () => {
    const { api } = view();
    api.revokeToken.mockResolvedValue({ ok: false, status: 500 });
    await openTab('トークン');
    await screen.findByTestId('tokens-list');
    fireEvent.click(
      screen.getByRole('button', { name: 'github-actions を失効' })
    );
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '失効させる' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      '失効できませんでした'
    );
    await waitFor(() => expect(api.listTokens).toHaveBeenCalledTimes(2));
  });

  it('disables the tabs and the back link while a token is being issued', async () => {
    const { api } = view();
    api.issueToken.mockReturnValue(new Promise(() => {}));
    await issue();
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: '設定' })).toBeDisabled()
    );
    expect(screen.queryByRole('link', { name: 'プロジェクト' })).toBeNull();
  });

  it('a failed token list shows an error and retries', async () => {
    view({
      api: makeApi({
        listTokens: vi
          .fn()
          .mockResolvedValueOnce({ ok: false, status: 500 })
          .mockResolvedValue({ ok: true, data: [token()] }),
      }),
    });
    await openTab('トークン');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '読み込めませんでした'
    );
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(await screen.findByTestId('tokens-list')).toBeInTheDocument();
  });
});

describe('Settings', () => {
  it('delete needs the exact project name, and says tokens are revoked too', async () => {
    const { api, props } = view();
    await openTab('設定');
    const panel = screen.getByTestId('settings-panel');
    expect(panel).toHaveTextContent('トークンはすべて失効');
    const submit = within(panel).getByRole('button', {
      name: 'このプロジェクトを削除',
    });
    expect(submit).toBeDisabled();
    const input = within(panel).getByLabelText(/プロジェクト名/);
    fireEvent.change(input, { target: { value: 'web app' } });
    expect(submit).toBeDisabled();
    fireEvent.change(input, { target: { value: 'Web App' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() =>
      expect(api.deleteProject).toHaveBeenCalledWith(project.id)
    );
    await waitFor(() => expect(props.onDeleted).toHaveBeenCalled());
  });

  it('delete answering 404 says the project is not found', async () => {
    const { api, props } = view();
    api.deleteProject.mockResolvedValue({ ok: false, status: 404 });
    await openTab('設定');
    fireEvent.change(screen.getByLabelText(/プロジェクト名/), {
      target: { value: 'Web App' },
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'このプロジェクトを削除' })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '見つかりません'
    );
    expect(props.onDeleted).not.toHaveBeenCalled();
  });

  it('a failed delete stays on the page and says so', async () => {
    const { api, props } = view();
    api.deleteProject.mockResolvedValue({ ok: false, status: 500 });
    await openTab('設定');
    fireEvent.change(screen.getByLabelText(/プロジェクト名/), {
      target: { value: 'Web App' },
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'このプロジェクトを削除' })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '削除できませんでした'
    );
    expect(props.onDeleted).not.toHaveBeenCalled();
  });
});

describe('a project made from a GitHub repository', () => {
  const bound: ProjectSummary = {
    ...project,
    githubRepository: { fullName: 'acme/web' },
  };

  it('says it is synced from the connection, instead of the CI steps', () => {
    view({ project: bound });
    const setup = screen.getByTestId('setup-github');
    expect(setup).toHaveTextContent(
      'GitHub の接続（acme/web）から同期しています'
    );
    expect(screen.queryByTestId('setup-panel')).toBeNull();
    expect(
      within(setup).getByRole('link', { name: 'GitHub 連携を開く' })
    ).toHaveAttribute('href', '/dashboard/settings/github');
  });

  it('says so to a member who is not a manager too', () => {
    view({ project: bound, role: 'MEMBER' });
    expect(screen.getByTestId('setup-github')).toBeInTheDocument();
  });

  it('keeps the CI steps for a project made by hand', () => {
    view();
    expect(screen.getByTestId('setup-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('setup-github')).toBeNull();
  });

  it('explains a refused token (409 PROJECT_BOUND_TO_GITHUB)', async () => {
    const { api } = view({ project: bound });
    api.issueToken.mockResolvedValue({
      ok: false,
      status: 409,
      code: 'PROJECT_BOUND_TO_GITHUB',
    });
    await openTab('トークン');
    await screen.findByTestId('tokens-list');
    fireEvent.change(screen.getByLabelText('名前'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: '発行' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'GitHub の接続に結び付いているため、CI のトークンは発行できません'
    );
  });
});

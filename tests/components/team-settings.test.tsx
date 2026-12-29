/**
 * Team management screen (/dashboard/settings/team): the members table, what each role may do (controls that are
 * not allowed are not rendered, with the reason), the refusals of the API (400 / 403 / 404 / 409 / 500, the last
 * owner), the confirmation dialogs, creating and deleting a team.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import TeamContent from '@/app/dashboard/settings/team/TeamContent';
import type { TeamApi, TeamResult } from '@/app/dashboard/settings/team/api';
import type { TeamDetail, TeamRole } from '@/app/dashboard/settings/team/model';

const auth = vi.hoisted(() => ({
  user: { id: 'u-me', role: 'USER' } as { id: string; role: string } | null,
}));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: auth.user }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const ok = <T,>(data: T): TeamResult<T> => ({ ok: true, status: 200, data });
const fail = (status: number, message?: string): TeamResult<never> => ({
  ok: false,
  status,
  ...(message ? { message } : {}),
});

const member = (
  id: string,
  userId: string,
  role: TeamRole,
  name: string | null,
  email: string
) => ({ id, userId, role, name, email, joinedAt: '2026-11-01T00:00:00.000Z' });

/** The viewer (u-me) is `role`; the others are an owner, an admin and a member */
function detail(role: TeamRole, over: Partial<TeamDetail> = {}): TeamDetail {
  return {
    id: 't-1',
    name: 'Platform',
    role,
    members: [
      member('m-me', 'u-me', role, 'Me Myself', 'me@example.com'),
      member('m-o', 'u-o', 'OWNER', 'Olive Owner', 'olive@example.com'),
      member('m-a', 'u-a', 'ADMIN', null, 'adam@example.com'),
      member('m-m', 'u-m', 'MEMBER', 'Mia Member', 'mia@example.com'),
    ],
    invitations: [
      {
        id: 'i-1',
        email: 'new@example.com',
        role: 'VIEWER',
        expiresAt: '2026-12-31T00:00:00.000Z',
      },
    ],
    ...over,
  };
}

function makeApi(
  role: TeamRole = 'OWNER',
  over: Partial<TeamApi> = {}
): TeamApi {
  return {
    listTeams: vi.fn().mockResolvedValue(
      ok([
        { id: 't-1', name: 'Platform', role },
        { id: 't-2', name: 'Data', role: 'VIEWER' },
      ])
    ),
    getTeam: vi.fn().mockResolvedValue(ok(detail(role))),
    rename: vi.fn().mockResolvedValue(ok(null)),
    invite: vi.fn().mockResolvedValue(ok(null)),
    changeRole: vi.fn().mockResolvedValue(ok(null)),
    removeMember: vi.fn().mockResolvedValue(ok(null)),
    createTeam: vi.fn().mockResolvedValue(ok({ id: 't-9', name: 'Fresh' })),
    deleteTeam: vi.fn().mockResolvedValue(ok(null)),
    ...over,
  };
}

const render = (ui: React.ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper() });

async function ready(api: TeamApi) {
  render(<TeamContent api={api} />);
  await screen.findByRole('table', { name: /Platform のメンバー/ });
}

beforeEach(() => {
  auth.user = { id: 'u-me', role: 'USER' };
});
afterEach(cleanup);

describe('states', () => {
  it('shows the loading state, then the members', async () => {
    const api = makeApi();
    render(<TeamContent api={api} />);
    expect(screen.getByTestId('team-settings-loading')).toBeTruthy();
    // The same render: ready() would mount a second screen and leave this one loading
    await screen.findByRole('table', { name: /Platform のメンバー/ });
    await waitFor(() =>
      expect(screen.queryByTestId('team-settings-loading')).toBeNull()
    );
  });

  it('shows a retryable error when the teams cannot be loaded', async () => {
    const listTeams = vi
      .fn()
      .mockResolvedValueOnce(fail(500))
      .mockResolvedValue(ok([{ id: 't-1', name: 'Platform', role: 'OWNER' }]));
    const api = makeApi('OWNER', { listTeams });
    render(<TeamContent api={api} />);
    expect(await screen.findByTestId('team-settings-error')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    await screen.findByRole('table', { name: /Platform のメンバー/ });
  });

  it('shows the error state when the team cannot be loaded (500)', async () => {
    const api = makeApi('OWNER', {
      getTeam: vi.fn().mockResolvedValue(fail(500)),
    });
    render(<TeamContent api={api} />);
    expect(await screen.findByTestId('team-settings-error')).toBeTruthy();
  });

  it('says there is no team, and who can create one', async () => {
    const api = makeApi('OWNER', {
      listTeams: vi.fn().mockResolvedValue(ok([])),
    });
    render(<TeamContent api={api} />);
    const text = (await screen.findByTestId('no-teams')).textContent;
    expect(text).toContain('所属しているチームがありません');
    expect(text).toContain('チームを作成できるのは管理者です');
    expect(screen.queryByRole('button', { name: 'チームを作成' })).toBeNull();
  });

  it('offers creating a team to an administrator who has none', async () => {
    auth.user = { id: 'u-me', role: 'ADMIN' };
    const api = makeApi('OWNER', {
      listTeams: vi.fn().mockResolvedValue(ok([])),
    });
    render(<TeamContent api={api} />);
    expect(
      await screen.findByRole('button', { name: 'チームを作成' })
    ).toBeTruthy();
  });

  it('drops a team that answers 404 and selects the next one', async () => {
    const getTeam = vi
      .fn()
      .mockResolvedValueOnce(fail(404))
      .mockResolvedValue(ok(detail('OWNER', { id: 't-2', name: 'Data' })));
    const api = makeApi('OWNER', { getTeam });
    render(<TeamContent api={api} />);
    await screen.findByRole('table', { name: /Data のメンバー/ });
    expect(getTeam).toHaveBeenNthCalledWith(2, 't-2', expect.anything());
  });

  it('switches the team with the picker', async () => {
    const api = makeApi();
    await ready(api);
    (api.getTeam as ReturnType<typeof vi.fn>).mockResolvedValue(
      ok(detail('VIEWER', { id: 't-2', name: 'Data' }))
    );
    fireEvent.change(screen.getByLabelText('チーム'), {
      target: { value: 't-2' },
    });
    await screen.findByRole('table', { name: /Data のメンバー/ });
  });
});

describe('members table', () => {
  it('has a caption, column headers with scope and one row per member', async () => {
    await ready(makeApi());
    const table = screen.getByRole('table', {
      name: /Platform のメンバー（4 人）/,
    });
    const headers = within(table).getAllByRole('columnheader');
    expect(headers.map(h => h.textContent)).toEqual([
      '名前',
      'メール',
      '役割',
      '追加日',
      '操作',
    ]);
    expect(headers.every(h => h.getAttribute('scope') === 'col')).toBe(true);
    expect(
      within(table).getByRole('rowheader', { name: /Olive Owner/ })
    ).toBeTruthy();
    expect(within(table).getByText('adam@example.com')).toBeTruthy();
    expect(within(table).getByText('名前未設定')).toBeTruthy();
    expect(within(table).getByText('(あなた)')).toBeTruthy();
  });

  it('lists the pending invitations', async () => {
    await ready(makeApi());
    const table = screen.getByRole('table', { name: /承認待ちの招待（1 件）/ });
    expect(within(table).getByText('new@example.com')).toBeTruthy();
  });
});

describe('what each role may do', () => {
  it('an OWNER sees every control', async () => {
    await ready(makeApi('OWNER'));
    expect(screen.getByRole('textbox', { name: 'チーム名' })).toBeTruthy();
    expect(screen.getByLabelText('Mia Member の役割')).toBeTruthy();
    expect(screen.getByLabelText('Olive Owner の役割')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Mia Member をチームから外す' })
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Olive Owner をチームから外す' })
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'チームを削除' })).toBeTruthy();
    const roles = within(screen.getByLabelText('役割', { selector: 'select' }))
      .getAllByRole('option')
      .map(o => o.textContent);
    expect(roles).toEqual(['オーナー', '管理者', 'メンバー', '閲覧者']);
  });

  it('an ADMIN cannot touch an owner, hand out owner, or delete the team', async () => {
    await ready(makeApi('ADMIN'));
    expect(screen.getByLabelText('Mia Member の役割')).toBeTruthy();
    expect(screen.queryByLabelText('Olive Owner の役割')).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Olive Owner をチームから外す' })
    ).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Mia Member をチームから外す' })
    ).toBeTruthy();
    const roles = within(screen.getByLabelText('役割', { selector: 'select' }))
      .getAllByRole('option')
      .map(o => o.textContent);
    expect(roles).not.toContain('オーナー');
    expect(screen.queryByRole('button', { name: 'チームを削除' })).toBeNull();
    expect(
      screen.getByText(/オーナーの役割の変更とオーナーの削除は/)
    ).toBeTruthy();
    expect(
      screen.getByText('チームを削除できるのは、チームのオーナーだけです。')
    ).toBeTruthy();
  });

  it.each(['MEMBER', 'VIEWER'] as const)(
    'a %s can only read and leave',
    async role => {
      await ready(makeApi(role));
      expect(screen.queryByRole('textbox', { name: 'チーム名' })).toBeNull();
      expect(screen.queryByRole('button', { name: '名前を保存' })).toBeNull();
      expect(screen.queryByRole('button', { name: '招待を送る' })).toBeNull();
      expect(screen.queryByRole('combobox', { name: /の役割/ })).toBeNull();
      expect(
        screen.queryByRole('button', { name: /をチームから外す/ })
      ).toBeNull();
      expect(screen.queryByRole('button', { name: 'チームを削除' })).toBeNull();
      expect(
        screen.getByRole('button', { name: 'チーム Platform を抜ける' })
      ).toBeTruthy();
      expect(screen.getByText(/チーム名を変えられるのは/)).toBeTruthy();
      expect(screen.getByText(/メンバーを招待できるのは/)).toBeTruthy();
      expect(
        screen.getByText(/メンバーの役割の変更と削除ができるのは/)
      ).toBeTruthy();
    }
  );

  it('offers creating a team only to an administrator', async () => {
    await ready(makeApi('OWNER'));
    expect(screen.queryByRole('button', { name: 'チームを作成' })).toBeNull();
    expect(screen.getByText('チームを作成できるのは管理者です。')).toBeTruthy();
    cleanup();
    auth.user = { id: 'u-me', role: 'SUPER_ADMIN' };
    await ready(makeApi('OWNER'));
    expect(screen.getByRole('button', { name: 'チームを作成' })).toBeTruthy();
  });
});

describe('rename', () => {
  it('saves the trimmed name and announces it', async () => {
    const api = makeApi();
    await ready(api);
    const input = screen.getByRole('textbox', { name: 'チーム名' });
    const save = screen.getByRole('button', {
      name: '名前を保存',
    }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(input, { target: { value: '  Core  ' } });
    fireEvent.click(save);
    await waitFor(() => expect(api.rename).toHaveBeenCalledWith('t-1', 'Core'));
    expect(await screen.findByText('チーム名を保存しました。')).toBeTruthy();
  });

  it('does not call the API for a name that is too short', async () => {
    const api = makeApi();
    await ready(api);
    fireEvent.change(screen.getByRole('textbox', { name: 'チーム名' }), {
      target: { value: 'x' },
    });
    fireEvent.click(screen.getByRole('button', { name: '名前を保存' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('2 文字以上 100 文字以下');
    expect(api.rename).not.toHaveBeenCalled();
    expect(
      screen
        .getByRole('textbox', { name: 'チーム名' })
        .getAttribute('aria-invalid')
    ).toBe('true');
    expect(
      screen
        .getByRole('textbox', { name: 'チーム名' })
        .getAttribute('aria-describedby')
    ).toContain(alert.id);
  });

  it('shows the refusal (403)', async () => {
    const api = makeApi('OWNER', {
      rename: vi.fn().mockResolvedValue(fail(403)),
    });
    await ready(api);
    fireEvent.change(screen.getByRole('textbox', { name: 'チーム名' }), {
      target: { value: 'Core' },
    });
    fireEvent.click(screen.getByRole('button', { name: '名前を保存' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'この操作をする権限がありません。'
    );
  });
});

describe('invite', () => {
  it('sends an invitation with the chosen role', async () => {
    const api = makeApi();
    await ready(api);
    fireEvent.change(screen.getByLabelText('メールアドレス'), {
      target: { value: ' bob@example.com ' },
    });
    fireEvent.change(screen.getByLabelText('役割', { selector: 'select' }), {
      target: { value: 'ADMIN' },
    });
    fireEvent.click(screen.getByRole('button', { name: '招待を送る' }));
    await waitFor(() =>
      expect(api.invite).toHaveBeenCalledWith('t-1', 'bob@example.com', 'ADMIN')
    );
    expect(
      await screen.findByText('bob@example.com に招待を送りました。')
    ).toBeTruthy();
    expect(
      (screen.getByLabelText('メールアドレス') as HTMLInputElement).value
    ).toBe('');
  });

  it('does not call the API for a malformed address', async () => {
    const api = makeApi();
    await ready(api);
    fireEvent.change(screen.getByLabelText('メールアドレス'), {
      target: { value: 'nope' },
    });
    fireEvent.click(screen.getByRole('button', { name: '招待を送る' }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      '形式が正しくありません'
    );
    expect(api.invite).not.toHaveBeenCalled();
  });

  it.each([
    [400, 'User is already a team member', 'すでにチームのメンバーです'],
    [
      400,
      'An invitation is already pending for this email',
      'すでに招待を送っています',
    ],
    [403, 'Only an owner can invite an owner', 'オーナーだけです'],
    [403, undefined, '権限がありません'],
    [500, undefined, '操作に失敗しました'],
  ])('explains the refusal %s %s', async (status, message, text) => {
    const api = makeApi('OWNER', {
      invite: vi.fn().mockResolvedValue(fail(status, message)),
    });
    await ready(api);
    fireEvent.change(screen.getByLabelText('メールアドレス'), {
      target: { value: 'bob@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: '招待を送る' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(text);
    expect(
      screen.getByLabelText('メールアドレス').getAttribute('aria-describedby')
    ).toContain(alert.id);
  });
});

describe('role change', () => {
  it('changes the role, announces it and reloads the team', async () => {
    const api = makeApi();
    await ready(api);
    fireEvent.change(screen.getByLabelText('Mia Member の役割'), {
      target: { value: 'ADMIN' },
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'Mia Member の役割を変更' })
    );
    await waitFor(() =>
      expect(api.changeRole).toHaveBeenCalledWith('t-1', 'm-m', 'ADMIN')
    );
    expect(
      await screen.findByText('Mia Member の役割を 管理者 に変更しました。')
    ).toBeTruthy();
    await waitFor(() => expect(api.getTeam).toHaveBeenCalledTimes(2));
  });

  it('shows the answer of the API for the last owner (400)', async () => {
    const changeRole = vi
      .fn()
      .mockResolvedValue(fail(400, 'Cannot demote the last owner'));
    const api = makeApi('OWNER', { changeRole });
    await ready(api);
    fireEvent.change(screen.getByLabelText('Olive Owner の役割'), {
      target: { value: 'MEMBER' },
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'Olive Owner の役割を変更' })
    );
    expect((await screen.findByRole('alert')).textContent).toContain(
      '最後のオーナーの役割は下げられません'
    );
  });

  it.each([
    [400, undefined, '入力の内容が正しくありません'],
    [403, 'Only owners can manage owner roles', 'オーナーだけです'],
    [404, 'Member not found', '対象が見つかりません'],
    [409, undefined, '衝突しました'],
    [500, undefined, '操作に失敗しました'],
  ])('shows the text for %s %s', async (status, message, text) => {
    const api = makeApi('OWNER', {
      changeRole: vi.fn().mockResolvedValue(fail(status, message)),
    });
    await ready(api);
    fireEvent.change(screen.getByLabelText('Mia Member の役割'), {
      target: { value: 'VIEWER' },
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'Mia Member の役割を変更' })
    );
    expect((await screen.findByRole('alert')).textContent).toContain(text);
    // the stored role is read again, so the select does not keep the refused value
    await waitFor(() => expect(api.getTeam).toHaveBeenCalledTimes(2));
    expect(
      (screen.getByLabelText('Mia Member の役割') as HTMLSelectElement).value
    ).toBe('MEMBER');
  });
});

describe('remove and leave (confirmation dialog)', () => {
  it('removes only after the confirmation, and cancel does nothing', async () => {
    const api = makeApi();
    await ready(api);
    fireEvent.click(
      screen.getByRole('button', { name: 'Mia Member をチームから外す' })
    );
    let dialog = await screen.findByRole('dialog', {
      name: 'メンバーを外しますか',
    });
    expect(dialog.textContent).toContain('Mia Member（mia@example.com）');
    fireEvent.click(within(dialog).getByRole('button', { name: 'キャンセル' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.removeMember).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole('button', { name: 'Mia Member をチームから外す' })
    );
    dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '外す' }));
    await waitFor(() =>
      expect(api.removeMember).toHaveBeenCalledWith('t-1', 'm-m')
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(
      await screen.findByText('Mia Member をチームから外しました。')
    ).toBeTruthy();
  });

  it.each([
    [400, 'Cannot remove the last owner', '最後のオーナーは外せません'],
    [403, 'Not authorized to remove this member', '権限がありません'],
    [404, 'Member not found', '対象が見つかりません'],
    [409, undefined, '衝突しました'],
    [500, undefined, '操作に失敗しました'],
  ])('keeps the dialog open and explains %s', async (status, message, text) => {
    const api = makeApi('OWNER', {
      removeMember: vi.fn().mockResolvedValue(fail(status, message)),
    });
    await ready(api);
    fireEvent.click(
      screen.getByRole('button', { name: 'Olive Owner をチームから外す' })
    );
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '外す' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      text
    );
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('lets a member leave, then lists the teams again without it', async () => {
    const api = makeApi('MEMBER');
    await ready(api);
    (api.listTeams as ReturnType<typeof vi.fn>).mockResolvedValue(
      ok([{ id: 't-1', name: 'Platform', role: 'MEMBER' }])
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'チーム Platform を抜ける' })
    );
    const dialog = await screen.findByRole('dialog', {
      name: 'チームを抜けますか',
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '抜ける' }));
    await waitFor(() =>
      expect(api.removeMember).toHaveBeenCalledWith('t-1', 'm-me')
    );
    expect(
      await screen.findByText('チーム Platform を抜けました。')
    ).toBeTruthy();
    expect(await screen.findByTestId('no-teams')).toBeTruthy();
  });
});

describe('create a team', () => {
  beforeEach(() => {
    auth.user = { id: 'u-me', role: 'ADMIN' };
  });

  it('creates the team and selects it', async () => {
    const api = makeApi();
    await ready(api);
    (api.listTeams as ReturnType<typeof vi.fn>).mockResolvedValue(
      ok([{ id: 't-9', name: 'Fresh', role: 'OWNER' }])
    );
    (api.getTeam as ReturnType<typeof vi.fn>).mockResolvedValue(
      ok(detail('OWNER', { id: 't-9', name: 'Fresh' }))
    );
    fireEvent.change(screen.getByLabelText('新しいチームの名前'), {
      target: { value: ' Fresh ' },
    });
    fireEvent.change(screen.getByLabelText('スラッグ'), {
      target: { value: 'fresh-1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'チームを作成' }));
    await waitFor(() =>
      expect(api.createTeam).toHaveBeenCalledWith('Fresh', 'fresh-1')
    );
    await screen.findByRole('table', { name: /Fresh のメンバー/ });
    expect(
      screen.getByText('チーム Fresh を作成しました。あなたがオーナーです。')
    ).toBeTruthy();
  });

  it('rejects a slug the API would refuse without calling it', async () => {
    const api = makeApi();
    await ready(api);
    const nameInput = screen.getByLabelText('新しいチームの名前');
    fireEvent.change(nameInput, { target: { value: 'Fresh' } });
    fireEvent.change(screen.getByLabelText('スラッグ'), {
      target: { value: 'Bad Slug' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'チームを作成' }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'スラッグは英小文字'
    );
    expect(api.createTeam).not.toHaveBeenCalled();
  });

  it.each([
    [400, 'Team slug already exists', 'すでに使われています'],
    [403, 'Insufficient permissions', '権限がありません'],
    [500, undefined, '操作に失敗しました'],
  ])('explains the refusal %s', async (status, message, text) => {
    const api = makeApi('OWNER', {
      createTeam: vi.fn().mockResolvedValue(fail(status, message)),
    });
    await ready(api);
    const nameInput = screen.getByLabelText('新しいチームの名前');
    fireEvent.change(nameInput, { target: { value: 'Fresh' } });
    fireEvent.change(screen.getByLabelText('スラッグ'), {
      target: { value: 'fresh' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'チームを作成' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(text);
    expect(
      screen.getByLabelText('スラッグ').getAttribute('aria-describedby')
    ).toContain(alert.id);
  });
});

describe('delete the team (confirmation dialog)', () => {
  it('needs the team name typed before it deletes', async () => {
    const api = makeApi();
    await ready(api);
    (api.listTeams as ReturnType<typeof vi.fn>).mockResolvedValue(
      ok([{ id: 't-2', name: 'Data', role: 'VIEWER' }])
    );
    (api.getTeam as ReturnType<typeof vi.fn>).mockResolvedValue(
      ok(detail('VIEWER', { id: 't-2', name: 'Data' }))
    );
    fireEvent.click(screen.getByRole('button', { name: 'チームを削除' }));
    const dialog = await screen.findByRole('dialog', {
      name: 'チームを削除しますか',
    });
    const confirm = within(dialog).getByRole('button', {
      name: '削除する',
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    const input = within(dialog).getByLabelText(/Platform」をそのまま入力/);
    fireEvent.change(input, { target: { value: 'platform' } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'Platform' } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(api.deleteTeam).toHaveBeenCalledWith('t-1'));
    expect(
      await screen.findByText('チーム Platform を削除しました。')
    ).toBeTruthy();
    await screen.findByRole('table', { name: /Data のメンバー/ });
  });

  it('forgets the typed name when the dialog is closed', async () => {
    await ready(makeApi());
    fireEvent.click(screen.getByRole('button', { name: 'チームを削除' }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/そのまま入力/), {
      target: { value: 'Platform' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'キャンセル' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'チームを削除' }));
    dialog = await screen.findByRole('dialog');
    expect(
      (within(dialog).getByLabelText(/そのまま入力/) as HTMLInputElement).value
    ).toBe('');
  });

  it.each([
    [403, 'Only team owner can delete the team', 'オーナーだけです'],
    [404, 'Team not found', '対象が見つかりません'],
    [500, undefined, '操作に失敗しました'],
  ])('keeps the dialog open and explains %s', async (status, message, text) => {
    const api = makeApi('OWNER', {
      deleteTeam: vi.fn().mockResolvedValue(fail(status, message)),
    });
    await ready(api);
    fireEvent.click(screen.getByRole('button', { name: 'チームを削除' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/そのまま入力/), {
      target: { value: 'Platform' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '削除する' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      text
    );
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

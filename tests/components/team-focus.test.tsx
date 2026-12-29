/**
 * The team screen keeps the keyboard focus around its changes and gives it back (WCAG 2.4.3, 3.3.1): the save, invite and
 * create buttons and the dialogs' buttons wait with `aria-disabled` (not `disabled`) and ignore a second press; the role
 * select is never `disabled`, and its row's button waits with `aria-disabled` and keeps the focus; the pending
 * invitation's buttons stay `disabled` (their tests pin it) and get the focus back; where what had
 * the focus goes away, the heading takes it.
 *
 * jsdom keeps a disabled element as the active element; a browser drops the focus to the page. Where a test is about
 * that, it takes the focus off by hand (`blur()`) when the control is disabled, as the browser does.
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
const fail = (status: number): TeamResult<never> => ({ ok: false, status });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => (resolve = res));
  return { promise, resolve };
}

const member = (
  id: string,
  userId: string,
  role: TeamRole,
  name: string | null,
  email: string
) => ({ id, userId, role, name, email, joinedAt: '2026-11-01T00:00:00.000Z' });

function detail(over: Partial<TeamDetail> = {}): TeamDetail {
  return {
    id: 't-1',
    name: 'Platform',
    role: 'OWNER',
    members: [
      member('m-me', 'u-me', 'OWNER', 'Me Myself', 'me@example.com'),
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

function makeApi(over: Partial<TeamApi> = {}): TeamApi {
  return {
    listTeams: vi
      .fn()
      .mockResolvedValue(ok([{ id: 't-1', name: 'Platform', role: 'OWNER' }])),
    getTeam: vi.fn().mockResolvedValue(ok(detail())),
    rename: vi.fn().mockResolvedValue(ok(null)),
    invite: vi.fn().mockResolvedValue(ok(null)),
    resendInvitation: vi.fn().mockResolvedValue(ok(null)),
    cancelInvitation: vi.fn().mockResolvedValue(ok(null)),
    changeRole: vi.fn().mockResolvedValue(ok(null)),
    removeMember: vi.fn().mockResolvedValue(ok(null)),
    createTeam: vi.fn().mockResolvedValue(ok({ id: 't-9', name: 'Fresh' })),
    deleteTeam: vi.fn().mockResolvedValue(ok(null)),
    ...over,
  } as TeamApi;
}

async function ready(api: TeamApi) {
  rtlRender(<TeamContent api={api} />, { wrapper: i18nWrapper() });
  await screen.findByRole('table', { name: /Platform のメンバー/ });
}

beforeEach(() => {
  auth.user = { id: 'u-me', role: 'USER' };
});
afterEach(cleanup);

describe('rename', () => {
  const save = () =>
    screen.getByRole('button', { name: /^名前を保存|保存して/ });
  const field = () => screen.getByRole('textbox', { name: 'チーム名' });

  it('keeps the focus on Save while it is saved, ignores a second press, and a failure is an alert with the focus on Save', async () => {
    const d = deferred<TeamResult<null>>();
    const api = makeApi({ rename: vi.fn().mockReturnValue(d.promise) });
    await ready(api);
    fireEvent.change(field(), { target: { value: 'Core' } });
    save().focus();
    fireEvent.click(save());
    await waitFor(() =>
      expect(save()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(save()).not.toBeDisabled();
    expect(document.activeElement).toBe(save());
    fireEvent.click(save());
    fireEvent.submit(field().closest('form')!);
    expect(api.rename).toHaveBeenCalledTimes(1);
    d.resolve(fail(500));
    expect(
      (await screen.findAllByRole('alert')).some(a => a.textContent !== '')
    ).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(save()));
    expect(save()).not.toHaveAttribute('aria-disabled');
  });

  it('after it worked the button turns off (the name is the stored one): the focus goes to the field', async () => {
    const d = deferred<TeamResult<null>>();
    const getTeam = vi
      .fn()
      .mockResolvedValueOnce(ok(detail()))
      .mockResolvedValue(ok(detail({ name: 'Core' })));
    const api = makeApi({
      rename: vi.fn().mockReturnValue(d.promise),
      getTeam,
    });
    await ready(api);
    fireEvent.change(field(), { target: { value: 'Core' } });
    save().focus();
    fireEvent.click(save());
    await waitFor(() =>
      expect(save()).toHaveAttribute('aria-disabled', 'true')
    );
    d.resolve(ok(null));
    await waitFor(() => expect(getTeam).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(document.activeElement).toBe(field()));
  });
});

describe('role select', () => {
  it('is not disabled while the change is out: the button is aria-disabled and keeps the focus', async () => {
    const d = deferred<TeamResult<null>>();
    const changeRole = vi.fn().mockReturnValue(d.promise);
    const api = makeApi({ changeRole });
    await ready(api);
    const select = screen.getByRole('combobox', { name: 'Mia Member の役割' });
    fireEvent.change(select, { target: { value: 'ADMIN' } });
    const button = screen.getByRole('button', {
      name: /^Mia Member の役割を変更/,
    });
    button.focus();
    fireEvent.click(button);
    await waitFor(() =>
      expect(button).toHaveAttribute('aria-disabled', 'true')
    );
    expect(select).not.toBeDisabled();
    expect(document.activeElement).toBe(button);
    d.resolve(ok(null));
    await waitFor(() => expect(api.getTeam).toHaveBeenCalledTimes(2));
    expect(changeRole).toHaveBeenCalledTimes(1);
    expect(select).not.toBeDisabled();
    expect(document.activeElement).toBe(button);
  });
});

describe('invite', () => {
  const send = () =>
    screen.getByRole('button', { name: /^招待を送る|送っています/ });
  const email = () => screen.getByLabelText('メールアドレス');

  it('keeps the focus on the button, ignores a second submit, and a refusal is an alert with the focus on the button', async () => {
    const d = deferred<TeamResult<null>>();
    const api = makeApi({ invite: vi.fn().mockReturnValue(d.promise) });
    await ready(api);
    fireEvent.change(email(), { target: { value: 'x@example.com' } });
    send().focus();
    fireEvent.click(send());
    await waitFor(() =>
      expect(send()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(send()).not.toBeDisabled();
    expect(document.activeElement).toBe(send());
    fireEvent.submit(email().closest('form')!);
    expect(api.invite).toHaveBeenCalledTimes(1);
    d.resolve(fail(409));
    await waitFor(() =>
      expect(screen.getAllByRole('alert').some(a => a.textContent !== '')).toBe(
        true
      )
    );
    await waitFor(() => expect(document.activeElement).toBe(send()));
    expect((email() as HTMLInputElement).value).toBe('x@example.com');
  });
});

describe('pending invitations', () => {
  const resend = () =>
    screen.getByRole('button', { name: 'new@example.com への招待を再送' });
  const cancel = () =>
    screen.getByRole('button', { name: 'new@example.com への招待を取り消し' });

  it('the buttons stay disabled while one runs, and the pressed one has the focus back after', async () => {
    const d = deferred<TeamResult<null>>();
    const api = makeApi({
      resendInvitation: vi.fn().mockReturnValue(d.promise),
    });
    await ready(api);
    const button = resend();
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    expect(cancel()).toBeDisabled();
    button.blur();
    d.resolve(ok(null));
    await waitFor(() => expect(button).not.toBeDisabled());
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it('a cancelled invitation leaves the list: the section heading takes the focus', async () => {
    const d = deferred<TeamResult<null>>();
    const getTeam = vi
      .fn()
      .mockResolvedValueOnce(ok(detail()))
      .mockResolvedValue(ok(detail({ invitations: [] })));
    const api = makeApi({
      cancelInvitation: vi.fn().mockReturnValue(d.promise),
      getTeam,
    });
    await ready(api);
    const button = cancel();
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    button.blur();
    d.resolve(ok(null));
    await waitFor(() => expect(button.isConnected).toBe(false));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: '承認待ちの招待' })
      )
    );
  });
});

describe('pending invitations, the list comes later than the answer', () => {
  it('the pressed button gets the focus first, and when the reload then removes its row the heading takes it', async () => {
    const d = deferred<TeamResult<null>>();
    const reload = deferred<TeamResult<TeamDetail>>();
    const getTeam = vi
      .fn()
      .mockResolvedValueOnce(ok(detail()))
      .mockReturnValueOnce(reload.promise);
    const api = makeApi({
      cancelInvitation: vi.fn().mockReturnValue(d.promise),
      getTeam,
    });
    await ready(api);
    const button = screen.getByRole('button', {
      name: 'new@example.com への招待を取り消し',
    });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    button.blur();
    d.resolve(ok(null));
    // the answer is in and the list is not: the button is enabled again and takes the focus back
    await waitFor(() => expect(button).not.toBeDisabled());
    await waitFor(() => expect(document.activeElement).toBe(button));
    // now the list comes, without the invitation
    reload.resolve(ok(detail({ invitations: [] })));
    await waitFor(() => expect(button.isConnected).toBe(false));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: '承認待ちの招待' })
      )
    );
  });
});

describe('sent from a field with Enter', () => {
  it('the name: the focus was in the field, and after it worked (the section is made again) it is in the new field', async () => {
    const d = deferred<TeamResult<null>>();
    const getTeam = vi
      .fn()
      .mockResolvedValueOnce(ok(detail()))
      .mockResolvedValue(ok(detail({ name: 'Core' })));
    const api = makeApi({
      rename: vi.fn().mockReturnValue(d.promise),
      getTeam,
    });
    await ready(api);
    const field = () => screen.getByRole('textbox', { name: 'チーム名' });
    fireEvent.change(field(), { target: { value: 'Core' } });
    field().focus();
    fireEvent.submit(field().closest('form')!);
    await waitFor(() => expect(api.rename).toHaveBeenCalledTimes(1));
    const old = field();
    expect(document.activeElement).toBe(old);
    d.resolve(ok(null));
    await waitFor(() => expect(old.isConnected).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(field()));
  });

  it('the new team: the focus was in the slug field, and when the screen is read again the page heading takes it', async () => {
    auth.user = { id: 'u-me', role: 'ADMIN' };
    const api = makeApi();
    await ready(api);
    const form = screen
      .getByRole('button', { name: /^チームを作成/ })
      .closest('form')!;
    const fields = within(form).getAllByRole('textbox');
    fireEvent.change(fields[0]!, { target: { value: 'Fresh' } });
    fireEvent.change(fields[1]!, { target: { value: 'fresh' } });
    fields[1]!.focus();
    fireEvent.submit(form);
    await waitFor(() => expect(api.createTeam).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fields[1]!.isConnected).toBe(false));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { level: 1 })
      )
    );
  });

  it('the invitation: the focus stays in the email field', async () => {
    const d = deferred<TeamResult<null>>();
    const api = makeApi({ invite: vi.fn().mockReturnValue(d.promise) });
    await ready(api);
    const email = screen.getByLabelText('メールアドレス');
    fireEvent.change(email, { target: { value: 'x@example.com' } });
    email.focus();
    fireEvent.submit(email.closest('form')!);
    await waitFor(() => expect(api.invite).toHaveBeenCalledTimes(1));
    d.resolve(ok(null));
    await waitFor(() => expect((email as HTMLInputElement).value).toBe(''));
    expect(document.activeElement).toBe(email);
  });
});

describe('two pending invitations at once', () => {
  it('a resend is out for one row and a cancel for another: the focus ends on the last pressed, not on the first', async () => {
    const a = deferred<TeamResult<null>>();
    const b = deferred<TeamResult<null>>();
    const base = detail({
      invitations: [
        { id: 'i-1', email: 'a@example.com', role: 'VIEWER', expiresAt: null },
        { id: 'i-2', email: 'b@example.com', role: 'VIEWER', expiresAt: null },
      ],
    });
    const getTeam = vi
      .fn()
      .mockResolvedValueOnce(ok(base))
      .mockResolvedValue(ok({ ...base, invitations: [base.invitations[0]!] }));
    const api = makeApi({
      resendInvitation: vi.fn().mockReturnValue(a.promise),
      cancelInvitation: vi.fn().mockReturnValue(b.promise),
      getTeam,
    });
    await ready(api);
    const resendA = screen.getByRole('button', {
      name: 'a@example.com への招待を再送',
    });
    const cancelB = screen.getByRole('button', {
      name: 'b@example.com への招待を取り消し',
    });
    resendA.focus();
    fireEvent.click(resendA);
    await waitFor(() => expect(resendA).toBeDisabled());
    // the person goes on to the next row while the first request is out
    resendA.blur();
    cancelB.focus();
    fireEvent.click(cancelB);
    await waitFor(() => expect(cancelB).toBeDisabled());
    cancelB.blur();
    a.resolve(ok(null));
    b.resolve(ok(null));
    // B's row is gone: its button is not where the focus ends, and A's resend (not pressed last) does not take it either
    await waitFor(() => expect(cancelB.isConnected).toBe(false));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: '承認待ちの招待' })
      )
    );
  });

  it('a resend is out for one row and a cancel for another: A answers first and the screen draws while B is still out: what was held is kept (CRO-5)', async () => {
    const a = deferred<TeamResult<null>>();
    const b = deferred<TeamResult<null>>();
    const base = detail({
      invitations: [
        { id: 'i-1', email: 'a@example.com', role: 'VIEWER', expiresAt: null },
        { id: 'i-2', email: 'b@example.com', role: 'VIEWER', expiresAt: null },
      ],
    });
    const getTeam = vi
      .fn()
      .mockResolvedValueOnce(ok(base))
      .mockResolvedValue(ok({ ...base, invitations: [base.invitations[0]!] }));
    const api = makeApi({
      resendInvitation: vi.fn().mockReturnValue(a.promise),
      cancelInvitation: vi.fn().mockReturnValue(b.promise),
      getTeam,
    });
    await ready(api);
    const resendA = screen.getByRole('button', {
      name: 'a@example.com への招待を再送',
    });
    const cancelB = screen.getByRole('button', {
      name: 'b@example.com への招待を取り消し',
    });
    resendA.focus();
    fireEvent.click(resendA);
    await waitFor(() => expect(resendA).toBeDisabled());
    // the person goes on to the next row while the first request is out
    resendA.blur();
    cancelB.focus();
    fireEvent.click(cancelB);
    await waitFor(() => expect(cancelB).toBeDisabled());
    cancelB.blur();
    // A answers first; the screen draws once with B still out and the focus on the body
    a.resolve(ok(null));
    await waitFor(() => expect(resendA).not.toBeDisabled());
    expect(document.activeElement).toBe(document.body);
    b.resolve(ok(null));
    // B's row is gone: its button is not where the focus ends, and A's resend (not pressed last) does not take it either
    await waitFor(() => expect(cancelB.isConnected).toBe(false));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: '承認待ちの招待' })
      )
    );
  });
});

describe('create a team', () => {
  const create = () =>
    screen.getByRole('button', { name: /^チームを作成|作成しています/ });
  function fillCreate() {
    const form = create().closest('form')!;
    const name = within(form).getAllByRole('textbox')[0]!;
    const slug = within(form).getAllByRole('textbox')[1]!;
    fireEvent.change(name, { target: { value: 'Fresh' } });
    fireEvent.change(slug, { target: { value: 'fresh' } });
  }

  it('keeps the focus while it is created and ignores a second submit; a refusal is an alert with the focus on the button', async () => {
    auth.user = { id: 'u-me', role: 'ADMIN' };
    const d = deferred<TeamResult<{ id: string; name: string }>>();
    const api = makeApi({ createTeam: vi.fn().mockReturnValue(d.promise) });
    await ready(api);
    fillCreate();
    create().focus();
    fireEvent.click(create());
    await waitFor(() =>
      expect(create()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(create()).not.toBeDisabled();
    expect(document.activeElement).toBe(create());
    fireEvent.submit(create().closest('form')!);
    expect(api.createTeam).toHaveBeenCalledTimes(1);
    d.resolve(fail(409));
    await waitFor(() =>
      expect(screen.getAllByRole('alert').some(a => a.textContent !== '')).toBe(
        true
      )
    );
    await waitFor(() => expect(document.activeElement).toBe(create()));
  });

  it('when it worked the screen is read again and the form goes: the page heading takes the focus', async () => {
    auth.user = { id: 'u-me', role: 'ADMIN' };
    const api = makeApi();
    await ready(api);
    fillCreate();
    const button = create();
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button.isConnected).toBe(false));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { level: 1 })
      )
    );
  });
});

describe('the dialogs', () => {
  const open = async () => {
    fireEvent.click(
      screen.getByRole('button', { name: /Mia Member をチームから外す/ })
    );
    return screen.findByRole('dialog');
  };

  it('remove: the confirm button keeps the focus (aria-disabled) while it runs, Cancel does nothing, and a refusal is an alert in the dialog', async () => {
    const d = deferred<TeamResult<null>>();
    const api = makeApi({ removeMember: vi.fn().mockReturnValue(d.promise) });
    await ready(api);
    const dialog = await open();
    const confirm = within(dialog).getByRole('button', { name: '外す' });
    confirm.focus();
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(confirm).toHaveAttribute('aria-disabled', 'true')
    );
    expect(confirm).not.toBeDisabled();
    expect(document.activeElement).toBe(confirm);
    fireEvent.click(confirm);
    expect(api.removeMember).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'キャンセル' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    d.resolve(fail(500));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(confirm));
  });

  it('remove, it worked: the member leaves the list and the focus does not stay on the page', async () => {
    const getTeam = vi
      .fn()
      .mockResolvedValueOnce(ok(detail()))
      .mockResolvedValue(ok(detail({ members: [detail().members[0]!] })));
    const api = makeApi({ getTeam });
    await ready(api);
    const dialog = await open();
    const confirm = within(dialog).getByRole('button', { name: '外す' });
    confirm.focus();
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /Mia Member をチームから外す/ })
      ).toBeNull()
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'メンバー' })
      )
    );
  });

  it('delete the team: the confirm button waits with aria-disabled (and stays disabled until the name is typed); it worked: the heading', async () => {
    const d = deferred<TeamResult<null>>();
    const api = makeApi({ deleteTeam: vi.fn().mockReturnValue(d.promise) });
    await ready(api);
    fireEvent.click(screen.getByRole('button', { name: 'チームを削除' }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: '削除する' });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByRole('textbox'), {
      target: { value: 'Platform' },
    });
    expect(confirm).not.toBeDisabled();
    confirm.focus();
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(
        within(screen.getByRole('dialog')).getByRole('button', {
          name: /削除しています/,
        })
      ).toHaveAttribute('aria-disabled', 'true')
    );
    expect(document.activeElement?.textContent).toMatch(/削除しています/);
    fireEvent.click(document.activeElement as HTMLElement);
    expect(api.deleteTeam).toHaveBeenCalledTimes(1);
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'キャンセル',
      })
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    d.resolve(ok(null));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { level: 1 })
      )
    );
  });
});

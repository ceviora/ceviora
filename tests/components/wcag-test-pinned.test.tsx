/**
 * The fixes that waited for an approval to change pinned tests (2026-12-06, decision 01a24b60):
 * - L-2 (WCAG 3.2.2): the role select of a team member only changes a draft of the row; the row's "Change role" button
 *   sends it. Browsing the options with the arrow keys sends nothing.
 * - CRO-7 (2.4.3): on the sessions card, Retry that fails again leaves the focus on the new Retry, not on the heading.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { getMessages } from '@/app/lib/i18n/messages';
import TeamContent from '@/app/dashboard/settings/team/TeamContent';
import { SessionsCard } from '@/app/dashboard/settings/SessionsCard';
import type { TeamApi, TeamResult } from '@/app/dashboard/settings/team/api';
import type { TeamDetail, TeamRole } from '@/app/dashboard/settings/team/model';

const auth = vi.hoisted(() => ({
  user: { id: 'u-me', role: 'USER' } as { id: string; role: string } | null,
}));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: auth.user }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const ja = getMessages('ja');
const ok = <T,>(data: T): TeamResult<T> => ({ ok: true, status: 200, data });
const fail = (status: number): TeamResult<never> => ({ ok: false, status });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => (resolve = res));
  return { promise, resolve };
}
const settle = () => act(() => new Promise(r => setTimeout(r, 50)));

const member = (
  id: string,
  userId: string,
  role: TeamRole,
  name: string | null,
  email: string
) => ({ id, userId, role, name, email, joinedAt: '2026-11-01T00:00:00.000Z' });

function detail(): TeamDetail {
  return {
    id: 't-1',
    name: 'Platform',
    role: 'OWNER',
    members: [
      member('m-me', 'u-me', 'OWNER', 'Me Myself', 'me@example.com'),
      member('m-m', 'u-m', 'MEMBER', 'Mia Member', 'mia@example.com'),
    ],
    invitations: [],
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
const select = () =>
  screen.getByRole('combobox', { name: 'Mia Member の役割' });
const changeButton = () =>
  screen.getByRole('button', { name: /^Mia Member の役割を変更/ });

beforeEach(() => {
  auth.user = { id: 'u-me', role: 'USER' };
  // a focus watch that an earlier test started lives up to 5 s; a press on the page ends it
  fireEvent.pointerDown(document);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('L-2: the role select changes a draft; the button sends it', () => {
  it('three changes of the select send nothing', async () => {
    const api = makeApi();
    await ready(api);
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    fireEvent.change(select(), { target: { value: 'VIEWER' } });
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    await settle();
    expect(api.changeRole).toHaveBeenCalledTimes(0);
    expect((select() as HTMLSelectElement).value).toBe('ADMIN');
    expect(select()).not.toBeDisabled();
  });

  it('the button sends the last value, once', async () => {
    const api = makeApi();
    await ready(api);
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    fireEvent.change(select(), { target: { value: 'VIEWER' } });
    fireEvent.click(changeButton());
    await waitFor(() => expect(api.getTeam).toHaveBeenCalledTimes(2));
    await settle();
    expect(api.changeRole).toHaveBeenCalledTimes(1);
    expect(api.changeRole).toHaveBeenCalledWith('t-1', 'm-m', 'VIEWER');
  });

  it('a second press while the change is out sends nothing more', async () => {
    const d = deferred<TeamResult<null>>();
    const changeRole = vi.fn().mockReturnValue(d.promise);
    const api = makeApi({ changeRole });
    await ready(api);
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    const button = changeButton();
    fireEvent.click(button);
    await waitFor(() =>
      expect(button).toHaveAttribute('aria-disabled', 'true')
    );
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.click(button);
    await act(async () => d.resolve(ok(null)));
    await waitFor(() => expect(api.getTeam).toHaveBeenCalledTimes(2));
    await settle();
    expect(changeRole).toHaveBeenCalledTimes(1);
  });

  it('with no change the button is aria-disabled (not disabled) and a press sends nothing', async () => {
    const api = makeApi();
    await ready(api);
    const button = changeButton();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    // back to the stored role after a change: nothing to send again
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    expect(button).not.toHaveAttribute('aria-disabled');
    fireEvent.change(select(), { target: { value: 'MEMBER' } });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button);
    await settle();
    expect(api.changeRole).toHaveBeenCalledTimes(0);
  });

  it('after a refusal the draft is the stored role again, and the focus stays on the button', async () => {
    const api = makeApi({ changeRole: vi.fn().mockResolvedValue(fail(409)) });
    await ready(api);
    fireEvent.change(select(), { target: { value: 'VIEWER' } });
    const button = changeButton();
    button.focus();
    fireEvent.click(button);
    expect((await screen.findByRole('alert')).textContent).toContain(
      '衝突しました'
    );
    await waitFor(() =>
      expect((select() as HTMLSelectElement).value).toBe('MEMBER')
    );
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(document.activeElement).toBe(button);
  });

  it('the button is named for the member, in English too', async () => {
    const api = makeApi();
    rtlRender(<TeamContent api={api} />, { wrapper: i18nWrapper('en') });
    await screen.findByRole('table', { name: /Platform/ });
    const button = screen.getByRole('button', {
      name: 'Change role of Mia Member',
    });
    expect(button).toHaveTextContent('Change role');
  });
});

// ---------------------------------------------------------------- CRO-1, CRO-2, CRO-3 (L-2)
/** The team with Mia's stored role */
const withMia = (role: TeamRole) => {
  const d = detail();
  return {
    ...d,
    members: d.members.map(x => (x.id === 'm-m' ? { ...x, role } : x)),
  };
};
const selectValue = () => (select() as HTMLSelectElement).value;
/** Another change on the screen (the team name) that reads the team again */
async function renameToReload() {
  fireEvent.change(screen.getByRole('textbox', { name: 'チーム名' }), {
    target: { value: 'Core' },
  });
  fireEvent.click(screen.getByRole('button', { name: /^名前を保存/ }));
}

describe('CRO-1: a new stored role replaces the draft', () => {
  it('another admin changed the role: the unsent draft goes, and the button has nothing to send', async () => {
    const getTeam = vi
      .fn()
      .mockResolvedValueOnce(ok(withMia('MEMBER')))
      .mockResolvedValue(ok(withMia('VIEWER')));
    const api = makeApi({ getTeam });
    await ready(api);
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    expect(changeButton()).not.toHaveAttribute('aria-disabled');
    await renameToReload();
    await waitFor(() => expect(getTeam).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(selectValue()).toBe('VIEWER'));
    expect(changeButton()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(changeButton());
    await settle();
    expect(api.changeRole).toHaveBeenCalledTimes(0);
  });

  it('after a change that worked, a later stored role replaces a new draft too', async () => {
    const getTeam = vi
      .fn()
      .mockResolvedValueOnce(ok(withMia('MEMBER')))
      .mockResolvedValueOnce(ok(withMia('ADMIN')))
      .mockResolvedValue(ok(withMia('VIEWER')));
    const api = makeApi({ getTeam });
    await ready(api);
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    fireEvent.click(changeButton());
    await waitFor(() => expect(getTeam).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(selectValue()).toBe('ADMIN'));
    expect(changeButton()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.change(select(), { target: { value: 'OWNER' } });
    expect(changeButton()).not.toHaveAttribute('aria-disabled');
    await renameToReload();
    await waitFor(() => expect(getTeam).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(selectValue()).toBe('VIEWER'));
    expect(changeButton()).toHaveAttribute('aria-disabled', 'true');
    await settle();
    expect(api.changeRole).toHaveBeenCalledTimes(1);
  });
});

describe('CRO-2: between a change that worked and the reload, the same value is not sent again', () => {
  it('the button waits until the stored role is the sent one; another value can still be sent', async () => {
    const reload = deferred<TeamResult<TeamDetail>>();
    const getTeam = vi
      .fn()
      .mockResolvedValueOnce(ok(withMia('MEMBER')))
      .mockReturnValueOnce(reload.promise)
      .mockResolvedValue(ok(withMia('ADMIN')));
    const api = makeApi({ getTeam });
    await ready(api);
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    const button = changeButton();
    button.focus();
    fireEvent.click(button);
    expect(
      await screen.findByText('Mia Member の役割を 管理者 に変更しました。')
    ).toBeTruthy();
    await waitFor(() => expect(getTeam).toHaveBeenCalledTimes(2));
    // the answer is in, the reload is not: the sent value cannot be sent again
    await waitFor(() =>
      expect(button).toHaveAccessibleName('Mia Member の役割を変更')
    );
    expect(button).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.click(button);
    await settle();
    expect(api.changeRole).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(button);
    // another value is a new change: offered, and back on the sent value it waits again
    fireEvent.change(select(), { target: { value: 'VIEWER' } });
    expect(button).not.toHaveAttribute('aria-disabled');
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await act(async () => reload.resolve(ok(withMia('ADMIN'))));
    await waitFor(() => expect(selectValue()).toBe('ADMIN'));
    expect(button).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button);
    await settle();
    expect(api.changeRole).toHaveBeenCalledTimes(1);
  });
});

describe('CRO-3: a value chosen while the change was out stays after a refusal', () => {
  it('only the refused value is put back; a newer choice is kept and can be sent', async () => {
    const d = deferred<TeamResult<null>>();
    const changeRole = vi
      .fn()
      .mockReturnValueOnce(d.promise)
      .mockResolvedValue(ok(null));
    const api = makeApi({ changeRole });
    await ready(api);
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    fireEvent.click(changeButton());
    await waitFor(() =>
      expect(changeButton()).toHaveAttribute('aria-disabled', 'true')
    );
    fireEvent.change(select(), { target: { value: 'VIEWER' } });
    await act(async () => d.resolve(fail(409)));
    expect((await screen.findByRole('alert')).textContent).toContain(
      '衝突しました'
    );
    await waitFor(() => expect(api.getTeam).toHaveBeenCalledTimes(2));
    await settle();
    expect(selectValue()).toBe('VIEWER');
    expect(changeButton()).not.toHaveAttribute('aria-disabled');
    fireEvent.click(changeButton());
    await waitFor(() => expect(changeRole).toHaveBeenCalledTimes(2));
    expect(changeRole).toHaveBeenLastCalledWith('t-1', 'm-m', 'VIEWER');
  });

  it('a refusal of the value that is still the draft puts the stored role back', async () => {
    const d = deferred<TeamResult<null>>();
    const api = makeApi({ changeRole: vi.fn().mockReturnValue(d.promise) });
    await ready(api);
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    fireEvent.click(changeButton());
    await act(async () => d.resolve(fail(409)));
    await screen.findByRole('alert');
    await waitFor(() => expect(selectValue()).toBe('MEMBER'));
    expect(changeButton()).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('CRO-4: a reload that keeps the old role does not leave the button waiting', () => {
  it('the change worked, but the reload still says MEMBER: the select shows MEMBER, and ADMIN can be sent again', async () => {
    // (a new object for each read, as the API's reader makes one per answer)
    const getTeam = vi.fn(async () => ok(withMia('MEMBER')));
    const api = makeApi({ getTeam });
    await ready(api);
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    fireEvent.click(changeButton());
    await waitFor(() => expect(api.changeRole).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getTeam).toHaveBeenCalledTimes(2));
    await settle();
    expect(selectValue()).toBe('MEMBER');
    expect(changeButton()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    expect(changeButton()).not.toHaveAttribute('aria-disabled');
    fireEvent.click(changeButton());
    await waitFor(() => expect(api.changeRole).toHaveBeenCalledTimes(2));
    expect(api.changeRole).toHaveBeenLastCalledWith('t-1', 'm-m', 'ADMIN');
  });

  it('a reload that is not about this row keeps a draft that was not sent', async () => {
    const api = makeApi({ getTeam: vi.fn(async () => ok(withMia('MEMBER'))) });
    await ready(api);
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    await renameToReload();
    await waitFor(() => expect(api.getTeam).toHaveBeenCalledTimes(2));
    await settle();
    expect(selectValue()).toBe('ADMIN');
    expect(changeButton()).not.toHaveAttribute('aria-disabled');
  });
});

describe('CRO-5: the sent value is forgotten when the stored role changes', () => {
  it('MEMBER -> ADMIN (sent) -> MEMBER (someone else): ADMIN can be sent again', async () => {
    const getTeam = vi
      .fn()
      .mockResolvedValueOnce(ok(withMia('MEMBER')))
      .mockResolvedValueOnce(ok(withMia('ADMIN')))
      .mockResolvedValue(ok(withMia('MEMBER')));
    const api = makeApi({ getTeam });
    await ready(api);
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    fireEvent.click(changeButton());
    await waitFor(() => expect(getTeam).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(selectValue()).toBe('ADMIN'));
    await renameToReload();
    await waitFor(() => expect(getTeam).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(selectValue()).toBe('MEMBER'));
    fireEvent.change(select(), { target: { value: 'ADMIN' } });
    expect(changeButton()).not.toHaveAttribute('aria-disabled');
    fireEvent.click(changeButton());
    await waitFor(() => expect(api.changeRole).toHaveBeenCalledTimes(2));
    expect(api.changeRole).toHaveBeenNthCalledWith(2, 't-1', 'm-m', 'ADMIN');
  });
});

// ---------------------------------------------------------------- CRO-7
const json = (status: number, payload: unknown) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
function answers(...list: (Response | Promise<Response>)[]) {
  const queue = [...list];
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      const next = queue.shift();
      return next instanceof Promise
        ? next
        : Promise.resolve(next ?? json(500, {}));
    })
  );
}

describe('CRO-7: Retry on the sessions card that fails again', () => {
  it('the focus goes from Retry to "End all sessions" while loading, then to the new Retry', async () => {
    const second = deferred<Response>();
    answers(json(500, {}), second.promise);
    rtlRender(<SessionsCard />, { wrapper: i18nWrapper('ja') });
    const retry = within(
      await screen.findByTestId('sessions-load-error')
    ).getByRole('button', { name: ja.common.retry });
    retry.focus();
    fireEvent.click(retry);
    const endAll = await screen.findByRole('button', {
      name: ja.settings.sessions.endAll,
    });
    await waitFor(() => expect(document.activeElement).toBe(endAll));
    await act(async () => second.resolve(json(500, {})));
    const again = within(
      await screen.findByTestId('sessions-load-error')
    ).getByRole('button', { name: ja.common.retry });
    await waitFor(() => expect(document.activeElement).toBe(again));
    await settle();
    expect(document.activeElement).toBe(again);
    expect(document.activeElement).not.toBe(
      document.getElementById('sessions-title')
    );
  });
});

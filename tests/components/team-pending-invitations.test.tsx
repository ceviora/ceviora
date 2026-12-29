/** Pending invitations: resend and cancel buttons by role, the calls, the notices, and the refusal texts. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import TeamContent from '@/app/dashboard/settings/team/TeamContent';
import type { TeamApi } from '@/app/dashboard/settings/team/api';
import { describeError } from '@/app/dashboard/settings/team/model';
import messages from '@/app/lib/i18n/messages/teamSettings';

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'u-me', role: 'USER' } }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const INVITATIONS = [
  { id: 'i1', email: 'bob@x.io', role: 'MEMBER', expiresAt: null },
  { id: 'i2', email: 'carol@x.io', role: 'OWNER', expiresAt: null },
];
function api(role: 'OWNER' | 'ADMIN', over: Partial<TeamApi> = {}): TeamApi {
  return {
    listTeams: vi
      .fn()
      .mockResolvedValue(ok([{ id: 't', name: 'Platform', role }])),
    getTeam: vi.fn().mockResolvedValue(
      ok({
        id: 't',
        name: 'Platform',
        role,
        invitations: INVITATIONS,
        members: [],
      })
    ),
    resendInvitation: vi.fn().mockResolvedValue(ok(null)),
    cancelInvitation: vi.fn().mockResolvedValue(ok(null)),
    ...over,
  } as unknown as TeamApi;
}

afterEach(cleanup);

describe('pending invitations', () => {
  it('an OWNER can resend and cancel both rows', async () => {
    const a = api('OWNER');
    rtlRender(<TeamContent api={a} />, { wrapper: i18nWrapper() });
    fireEvent.click(
      await screen.findByRole('button', { name: 'bob@x.io への招待を再送' })
    );
    await waitFor(() =>
      expect(a.resendInvitation).toHaveBeenCalledWith('t', 'i1')
    );
    expect(
      await screen.findByText(/bob@x.io に招待を再送しました/)
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'carol@x.io への招待を取り消し' })
    );
    await waitFor(() =>
      expect(a.cancelInvitation).toHaveBeenCalledWith('t', 'i2')
    );
    expect(
      await screen.findByText(/carol@x.io への招待を取り消しました/)
    ).toBeTruthy();
  });

  it('an ADMIN is not offered the buttons of an invitation to the owner role', async () => {
    rtlRender(<TeamContent api={api('ADMIN')} />, { wrapper: i18nWrapper() });
    await screen.findByRole('button', { name: 'bob@x.io への招待を再送' });
    expect(
      screen.queryByRole('button', { name: 'carol@x.io への招待を再送' })
    ).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'carol@x.io への招待を取り消し' })
    ).toBeNull();
  });

  it('a refusal is shown as text and the list is read again', async () => {
    const a = api('OWNER', {
      cancelInvitation: vi
        .fn()
        .mockResolvedValue({ ok: false, status: 409 }) as never,
    });
    rtlRender(<TeamContent api={a} />, { wrapper: i18nWrapper() });
    fireEvent.click(
      await screen.findByRole('button', { name: 'bob@x.io への招待を取り消し' })
    );
    expect((await screen.findByRole('alert')).textContent).toBe(
      messages.ja.errors.conflict
    );
    await waitFor(() => expect(a.getTeam).toHaveBeenCalledTimes(2));
  });
});

describe('resend and cancel while one is running', () => {
  it('both buttons of the row wait for either, and the other rows stay usable', async () => {
    let finish: (v: unknown) => void = () => undefined;
    const a = api('OWNER', {
      resendInvitation: vi.fn(
        () => new Promise(resolve => (finish = resolve))
      ) as never,
    });
    rtlRender(<TeamContent api={a} />, { wrapper: i18nWrapper() });
    fireEvent.click(
      await screen.findByRole('button', { name: 'bob@x.io への招待を再送' })
    );
    await waitFor(() =>
      expect(
        screen
          .getByRole('button', { name: 'bob@x.io への招待を取り消し' })
          .hasAttribute('disabled')
      ).toBe(true)
    );
    expect(
      screen
        .getByRole('button', { name: 'bob@x.io への招待を再送' })
        .hasAttribute('disabled')
    ).toBe(true);
    expect(
      screen
        .getByRole('button', { name: 'carol@x.io への招待を再送' })
        .hasAttribute('disabled')
    ).toBe(false);
    fireEvent.click(
      screen.getByRole('button', { name: 'bob@x.io への招待を取り消し' })
    );
    expect(a.cancelInvitation).not.toHaveBeenCalled();
    finish(ok(null));
    await waitFor(() =>
      expect(
        screen
          .getByRole('button', { name: 'bob@x.io への招待を取り消し' })
          .hasAttribute('disabled')
      ).toBe(false)
    );
  });

  it('while a cancel is running the resend button is disabled and keeps its own text', async () => {
    let finish: (v: unknown) => void = () => undefined;
    const a = api('OWNER', {
      cancelInvitation: vi.fn(
        () => new Promise(resolve => (finish = resolve))
      ) as never,
    });
    rtlRender(<TeamContent api={a} />, { wrapper: i18nWrapper() });
    fireEvent.click(
      await screen.findByRole('button', { name: 'bob@x.io への招待を取り消し' })
    );
    const resendButton = await screen.findByRole('button', {
      name: 'bob@x.io への招待を再送',
    });
    await waitFor(() =>
      expect(resendButton.hasAttribute('disabled')).toBe(true)
    );
    expect(resendButton.textContent).toBe(messages.ja.pendingResend);
    finish(ok(null));
    await waitFor(() =>
      expect(resendButton.hasAttribute('disabled')).toBe(false)
    );
  });

  it('a refused resend shows the text, and the team is read again', async () => {
    const a = api('OWNER', {
      resendInvitation: vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        message: 'Invitation was sent a moment ago',
      }) as never,
    });
    rtlRender(<TeamContent api={a} />, { wrapper: i18nWrapper() });
    fireEvent.click(
      await screen.findByRole('button', { name: 'bob@x.io への招待を再送' })
    );
    expect((await screen.findByRole('alert')).textContent).toBe(
      messages.ja.errors.resendTooSoon
    );
    await waitFor(() => expect(a.getTeam).toHaveBeenCalledTimes(2));
  });
});

describe('the team name refusal', () => {
  it.each(['ja', 'en'] as const)('has a text in %s', locale => {
    const t = messages[locale].errors;
    expect(
      describeError({ status: 409, message: 'Team name is unavailable' }, t)
    ).toBe(t.nameUnavailable);
    expect(t.nameUnavailable).not.toBe(t.conflict);
  });
});

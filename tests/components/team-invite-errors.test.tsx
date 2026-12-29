/** The invitation form: the refusals about the mail and about an address with no account have texts of their own. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import TeamContent from '@/app/dashboard/settings/team/TeamContent';
import { describeError } from '@/app/dashboard/settings/team/model';
import type { TeamApi, TeamResult } from '@/app/dashboard/settings/team/api';
import { NAMESPACES } from '@/app/lib/i18n/messages';

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'u-me', role: 'USER' } }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const ok = <T,>(data: T): TeamResult<T> => ({ ok: true, status: 200, data });
const fail = (status: number, message: string): TeamResult<never> => ({
  ok: false,
  status,
  message,
});

const CASES = [
  [
    503,
    'Invitation e-mail could not be sent',
    '招待のメールを送れませんでした',
  ],
  [
    503,
    'Invitation e-mail is not configured',
    '招待のメールを送る設定になっていません',
  ],
  [400, 'No account exists for this email address', 'アカウントがありません'],
] as const;

afterEach(cleanup);

function makeApi(invite: TeamApi['invite']): TeamApi {
  return {
    listTeams: vi
      .fn()
      .mockResolvedValue(ok([{ id: 't-1', name: 'Platform', role: 'OWNER' }])),
    getTeam: vi.fn().mockResolvedValue(
      ok({
        id: 't-1',
        name: 'Platform',
        role: 'OWNER',
        members: [
          {
            id: 'm-me',
            userId: 'u-me',
            role: 'OWNER',
            name: 'Me',
            email: 'me@example.com',
            joinedAt: '2026-11-01T00:00:00.000Z',
          },
        ],
        invitations: [],
      })
    ),
    rename: vi.fn(),
    invite,
    changeRole: vi.fn(),
    removeMember: vi.fn(),
    createTeam: vi.fn(),
    deleteTeam: vi.fn(),
  } as unknown as TeamApi;
}

describe('describeError', () => {
  it.each(CASES)(
    '%s %s has a text of its own, not the generic one',
    (status, message, text) => {
      const messages = NAMESPACES.teamSettings.ja.errors;
      const out = describeError({ status, message }, messages);
      expect(out).toContain(text);
      expect(out).not.toBe(messages.failed);
    }
  );

  it('the English texts exist and differ from the generic one', () => {
    const messages = NAMESPACES.teamSettings.en.errors;
    for (const [status, message] of CASES) {
      const out = describeError({ status, message }, messages);
      expect(out).not.toBe(messages.failed);
      expect(out.length).toBeGreaterThan(20);
    }
  });
});

describe('the invitation form', () => {
  it.each(CASES)(
    'shows the text for %s %s and never says it was sent',
    async (status, message, text) => {
      const api = makeApi(vi.fn().mockResolvedValue(fail(status, message)));
      rtlRender(<TeamContent api={api} />, { wrapper: i18nWrapper() });
      await screen.findByRole('table', { name: /Platform のメンバー/ });
      fireEvent.change(screen.getByLabelText('メールアドレス'), {
        target: { value: 'bob@example.com' },
      });
      fireEvent.click(screen.getByRole('button', { name: '招待を送る' }));
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain(text);
      expect(screen.queryByText(/に招待を送りました/)).toBeNull();
    }
  );

  it('the hint says that only people with an account here can be invited', async () => {
    const api = makeApi(vi.fn());
    rtlRender(<TeamContent api={api} />, { wrapper: i18nWrapper() });
    await screen.findByRole('table', { name: /Platform のメンバー/ });
    expect(
      screen.getByText(/このインスタンスにアカウントのある人だけ/)
    ).toBeTruthy();
  });
});

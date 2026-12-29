/** Team management screen: texts from outside are data (no markup, no raw server text), ids are encoded, the pending list is for managers. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import TeamContent from '@/app/dashboard/settings/team/TeamContent';
import { teamApi, type TeamApi } from '@/app/dashboard/settings/team/api';
import { describeError } from '@/app/dashboard/settings/team/model';
import { NAMESPACES } from '@/app/lib/i18n/messages';

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'u-me', role: 'USER' } }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const XSS = '<img src=x onerror=alert(1)>';
const t = NAMESPACES.teamSettings.ja.errors;
const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });

function api(role: 'OWNER' | 'MEMBER', over: Partial<TeamApi> = {}): TeamApi {
  return {
    listTeams: vi.fn().mockResolvedValue(ok([{ id: 't', name: XSS, role }])),
    getTeam: vi.fn().mockResolvedValue(
      ok({
        id: 't',
        name: XSS,
        role,
        invitations: [
          { id: 'i', email: 'pending@x.io', role: 'VIEWER', expiresAt: null },
        ],
        members: [
          {
            id: 'm1',
            userId: 'u-me',
            role,
            joinedAt: null,
            name: 'Me',
            email: 'me@x.io',
          },
          {
            id: 'm2',
            userId: 'u-2',
            role: 'MEMBER',
            joinedAt: null,
            name: XSS,
            email: 'two@x.io',
          },
        ],
      })
    ),
    ...over,
  } as unknown as TeamApi;
}
const render = (a: TeamApi) =>
  rtlRender(<TeamContent api={a} />, { wrapper: i18nWrapper() });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('describeError', () => {
  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'does not look %s up on the prototype',
    message => {
      expect(describeError({ status: 400, message }, t)).toBe(t.invalid);
    }
  );

  it('answers an unknown internal text with the status text, never the original', () => {
    const message =
      'PrismaClientKnownRequestError P2002 Unique constraint failed';
    expect(describeError({ status: 500, message }, t)).toBe(t.failed);
    expect(describeError({ status: 403, message }, t)).toBe(t.forbidden);
  });
});

describe('texts from outside', () => {
  it('does not show the raw text of an unknown refusal', async () => {
    const message = 'PrismaClientKnownRequestError P2002 secret detail';
    render(
      api('OWNER', {
        changeRole: vi
          .fn()
          .mockResolvedValue({ ok: false, status: 500, message }),
      })
    );
    await screen.findByRole('table', { name: /のメンバー/ });
    fireEvent.change(screen.getAllByRole('combobox')[0]!, {
      target: { value: 'VIEWER' },
    });
    fireEvent.click(screen.getByRole('button', { name: /の役割を変更$/ }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(t.failed);
    expect(document.body.textContent).not.toContain('P2002');
  });

  it('renders a team name and a member name as text', async () => {
    const { container } = render(api('OWNER'));
    await screen.findByRole('table', { name: /のメンバー/ });
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain(XSS);
  });
});

describe('ids in the URL', () => {
  it.each([
    ['../x', 'a/b'],
    ['a b', '?x=1#y'],
  ])('encodes team %s and member %s', async (teamId, memberId) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await teamApi.removeMember(teamId, memberId);
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toBe(
      `/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}`
    );
    expect(url).not.toContain('../');
    expect(url.split('/')).toHaveLength(6);
  });
});

describe('pending invitations', () => {
  it('are shown to an owner or admin', async () => {
    render(api('OWNER'));
    await screen.findByRole('table', { name: /承認待ちの招待/ });
    expect(screen.getByText('pending@x.io')).toBeTruthy();
  });

  it('are not shown to a member', async () => {
    render(api('MEMBER'));
    await screen.findByRole('table');
    expect(screen.queryByText('pending@x.io')).toBeNull();
    expect(screen.queryByRole('table', { name: /承認待ちの招待/ })).toBeNull();
  });
});

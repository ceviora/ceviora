/** Team management screen: breadcrumb, own role as text, left-aligned row headers, the danger zone. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  render as rtlRender,
  screen,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import TeamContent from '@/app/dashboard/settings/team/TeamContent';
import type { TeamApi } from '@/app/dashboard/settings/team/api';

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'u-me', role: 'USER' } }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const api = (role: 'OWNER' | 'MEMBER'): TeamApi =>
  ({
    listTeams: vi
      .fn()
      .mockResolvedValue(ok([{ id: 't', name: 'Platform', role }])),
    getTeam: vi.fn().mockResolvedValue(
      ok({
        id: 't',
        name: 'Platform',
        role,
        invitations: [],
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
            name: 'Two',
            email: 'two@x.io',
          },
        ],
      })
    ),
  }) as unknown as TeamApi;

afterEach(cleanup);

describe('layout', () => {
  it('has a breadcrumb to settings, left-aligned row headers and the danger zone', async () => {
    rtlRender(<TeamContent api={api('OWNER')} />, { wrapper: i18nWrapper() });
    const table = await screen.findByRole('table', {
      name: /Platform のメンバー/,
    });
    const nav = screen.getByRole('navigation', { name: 'パンくず' });
    expect(
      within(nav).getByRole('link', { name: '設定' }).getAttribute('href')
    ).toBe('/dashboard/settings');
    expect(
      within(nav).getByText('チームの管理').getAttribute('aria-current')
    ).toBe('page');
    for (const th of within(table).getAllByRole('rowheader'))
      expect(th.className).toContain('text-left');
    const danger = screen.getByRole('region', { name: 'チームの削除' });
    expect(danger.className).toContain('border-danger');
    expect(
      within(danger).getByRole('button', { name: 'チームを削除' })
    ).toBeTruthy();
  });

  it('shows the own role as text, not a select, and explains why', async () => {
    rtlRender(<TeamContent api={api('OWNER')} />, { wrapper: i18nWrapper() });
    await screen.findByRole('table', { name: /Platform のメンバー/ });
    expect(screen.queryByLabelText('Me の役割')).toBeNull();
    expect(screen.getByLabelText('Two の役割')).toBeTruthy();
    expect(
      screen.getAllByText(/別のオーナーが行います/).length
    ).toBeGreaterThan(0);
  });

  it('does not give the role selects w-full (it would win over w-auto)', async () => {
    rtlRender(<TeamContent api={api('OWNER')} />, { wrapper: i18nWrapper() });
    await screen.findByRole('table', { name: /Platform のメンバー/ });
    const selects = screen.getAllByRole('combobox');
    expect(selects.length).toBeGreaterThan(0);
    for (const select of selects)
      expect(select.className.split(/\s+/)).not.toContain('w-full');
  });
});

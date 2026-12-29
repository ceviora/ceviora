/**
 * fix/wcag-sweep-3 CRO-5: the scroll region around a table on the team screen is named by the table's caption, not by
 * the section's heading, so a screen reader does not meet two regions under the same name, one inside the other.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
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
const api = (): TeamApi =>
  ({
    listTeams: vi
      .fn()
      .mockResolvedValue(ok([{ id: 't', name: 'Platform', role: 'OWNER' }])),
    getTeam: vi.fn().mockResolvedValue(
      ok({
        id: 't',
        name: 'Platform',
        role: 'OWNER',
        invitations: [
          {
            id: 'i1',
            email: 'new@x.io',
            role: 'MEMBER',
            expiresAt: '2030-01-01T00:00:00.000Z',
            createdAt: '2029-12-25T00:00:00.000Z',
          },
        ],
        members: [
          {
            id: 'm1',
            userId: 'u-me',
            role: 'OWNER',
            joinedAt: null,
            name: 'Me',
            email: 'me@x.io',
          },
        ],
      })
    ),
  }) as unknown as TeamApi;

afterEach(cleanup);

describe('team screen: scroll regions have names of their own', () => {
  it('each table region is named by its caption, and no two regions share a name', async () => {
    render(<TeamContent api={api()} />, { wrapper: i18nWrapper() });
    const members = await screen.findByRole('table', {
      name: /Platform のメンバー/,
    });
    const tables = [members, ...screen.getAllByRole('table')].filter(
      (t, i, all) => all.indexOf(t) === i
    );
    expect(tables.length).toBeGreaterThanOrEqual(2);
    for (const table of tables) {
      const box = table.parentElement!;
      expect(box.getAttribute('role')).toBe('region');
      const caption = table.querySelector('caption')!;
      expect(box.getAttribute('aria-labelledby')).toBe(caption.id);
    }
    const names = screen
      .getAllByRole('region')
      .map(r => r.getAttribute('aria-labelledby'))
      .map(id => (id ? document.getElementById(id)?.textContent : null))
      .filter((n): n is string => !!n);
    expect(new Set(names).size).toBe(names.length);
  });
});

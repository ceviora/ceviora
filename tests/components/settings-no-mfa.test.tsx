/**
 * The settings screen no longer shows two-factor authentication (2026-11-18): the login does not check it, so "on"
 * would be a false promise. The screen does not call /api/user/mfa.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '@/app/dashboard/settings/page';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { name: 'a', email: 'a@example.com', role: 'USER' },
  }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('settings without two-factor authentication', () => {
  it.each(['ja', 'en'] as const)(
    'shows no MFA row and calls no MFA API (%s)',
    locale => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      render(<SettingsPage />, { wrapper: i18nWrapper(locale) });
      expect(screen.queryByText(/2 要素認証|Two-factor/)).toBeNull();
      expect(
        fetch.mock.calls.some(c => String(c[0]).includes('/api/user/mfa'))
      ).toBe(false);
    }
  );
});

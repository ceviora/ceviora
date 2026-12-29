/** The notification settings do not let "on" be read as "it will come" while the server sends no notice of a finding. */
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { readPreferenceList } from '@/app/dashboard/settings/model';
import SettingsPage from '@/app/dashboard/settings/notifications/page';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { name: '山田 太郎', email: 'taro@example.com', role: 'ADMIN' },
    refreshAuth: vi.fn(async () => {}),
  }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const open = async (body: unknown, lang: 'ja' | 'en') => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input) === '/api/notifications/preferences'
        ? Response.json(body)
        : Response.json({}, { status: 404 })
    )
  );
  render(<SettingsPage />, { wrapper: i18nWrapper(lang) });
  await screen.findByTestId('notify-slack');
};

it.each([
  ['ja', '送られません'],
  ['en', 'no notice is sent'],
] as const)('says that nothing is sent (%s)', async (lang, text) => {
  await open({ preferences: [], noticesOff: true }, lang);
  expect(screen.getByTestId('stopped-notice')).toHaveTextContent(text);
});

it('is silent while notices are sent, and for an older server', async () => {
  await open({ preferences: [] }, 'ja');
  expect(screen.queryByTestId('stopped-notice')).toBeNull();
  expect(
    readPreferenceList({ preferences: [], noticesOff: 'yes' })
  ).not.toHaveProperty('noticesOff');
});

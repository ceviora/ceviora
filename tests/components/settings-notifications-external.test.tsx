/**
 * ADR-0031 section 4: the notification settings screen says what really happens. While the server's switch is off,
 * the description says that only the test reaches Slack and webhooks; while it is on (GET
 * /api/notifications/preferences answers `externalNotify: true`), it says that incidents reach them.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { getMessages } from '@/app/lib/i18n/messages';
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

const json = (status: number, b: unknown) =>
  new Response(JSON.stringify(b), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function installFetch(body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url === '/api/notifications/preferences')
        return json(200, body);
      if (method === 'POST' && url === '/api/notifications/preferences')
        return json(200, {
          preferences: [
            {
              channel: 'EMAIL',
              isEnabled: false,
              settings: {},
              severityFilter: [],
            },
          ],
        });
      if (url.startsWith('/api/auth/')) return json(503, {});
      return json(404, {});
    })
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const open = async (lang: 'ja' | 'en') => {
  rtlRender(<SettingsPage />, { wrapper: i18nWrapper(lang) });
  await screen.findByTestId('notify-slack');
};

describe.each(['ja', 'en'] as const)('description (%s)', lang => {
  const t = getMessages(lang).settings.notify;

  it('says that only the test reaches Slack and webhooks while the switch is off', async () => {
    installFetch({ preferences: [], externalNotify: false });
    await open(lang);
    expect(screen.getByText(t.description)).toBeTruthy();
    expect(screen.queryByText(t.descriptionExternal)).toBeNull();
  });

  it('says that incidents reach them while the switch is on', async () => {
    installFetch({ preferences: [], externalNotify: true });
    await open(lang);
    expect(screen.getByText(t.descriptionExternal)).toBeTruthy();
    expect(screen.queryByText(t.description)).toBeNull();
  });

  it('an answer without the field (an older server) is the off text', async () => {
    installFetch({ preferences: [] });
    await open(lang);
    expect(screen.getByText(t.description)).toBeTruthy();
  });

  it('keeps the on text after a save (the saved row replaces its own, the switch is not lost)', async () => {
    installFetch({ preferences: [], externalNotify: true });
    await open(lang);
    const email = screen.getByTestId('notify-email');
    fireEvent.click(within(email).getByLabelText(t.enabled));
    fireEvent.click(within(email).getByRole('button', { name: t.save }));
    await waitFor(() =>
      expect(
        (within(email).getByLabelText(t.enabled) as HTMLInputElement).checked
      ).toBe(false)
    );
    expect(screen.getByText(t.descriptionExternal)).toBeTruthy();
  });
});

describe('the sentences', () => {
  it('the on sentence does not say "not available" and the off sentence still does', () => {
    for (const lang of ['ja', 'en'] as const) {
      const t = getMessages(lang).settings.notify;
      expect(t.descriptionExternal).not.toMatch(/準備中|not available yet/);
    }
    expect(getMessages('ja').settings.notify.description).toContain('準備中');
    expect(getMessages('en').settings.notify.description).toContain(
      'not available yet'
    );
  });
});

describe('readPreferenceList', () => {
  it('is on only for the value true', () => {
    expect(
      readPreferenceList({ preferences: [], externalNotify: true })
    ).toEqual({
      items: [],
      externalNotify: true,
    });
    for (const v of [false, 'true', 1, null, undefined])
      expect(
        readPreferenceList({ preferences: [], externalNotify: v })
      ).toMatchObject({ externalNotify: false });
  });
  it('is undefined for a body that is not a preference list', () => {
    expect(readPreferenceList({})).toBeUndefined();
    expect(readPreferenceList(null)).toBeUndefined();
  });
});

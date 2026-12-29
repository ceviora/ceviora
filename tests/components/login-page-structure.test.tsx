/**
 * The sign-in page has one main landmark and one h1, "Sign in" (WCAG 1.3.1, 2.4.1). The brand is a logo, not a heading;
 * the same shape as /teams/accept-invitation.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import LoginPage from '@/app/login/page';
import { getMessages } from '@/app/lib/i18n/messages';

let cookieValue: string | undefined;
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'ceviora_locale' && cookieValue
        ? { name, value: cookieValue }
        : undefined,
  }),
}));
vi.mock('next/navigation', () => ({
  redirect: vi.fn(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));

afterEach(() => {
  cleanup();
  cookieValue = undefined;
});

async function renderPage(locale: 'ja' | 'en') {
  cookieValue = locale;
  const ui = await LoginPage({ searchParams: Promise.resolve({}) });
  return render(ui, { wrapper: i18nWrapper(locale) });
}

describe.each(['ja', 'en'] as const)('/login (%s)', locale => {
  it('has one main and one h1 that says what the page is for', async () => {
    await renderPage(locale);
    const mains = screen.getAllByRole('main');
    expect(mains).toHaveLength(1);
    const h1 = screen.getAllByRole('heading', { level: 1 });
    expect(h1).toHaveLength(1);
    expect(h1[0]).toHaveTextContent(getMessages(locale).auth.heading);
    expect(within(mains[0]!).getByRole('heading', { level: 1 })).toBe(h1[0]);
  });

  it('keeps the brand out of the heading outline, and the form inside main', async () => {
    await renderPage(locale);
    expect(screen.queryAllByRole('heading', { level: 2 })).toHaveLength(0);
    for (const heading of screen.getAllByRole('heading'))
      expect(heading).not.toHaveTextContent('Ceviora');
    expect(
      within(screen.getByRole('main')).getByRole('button', {
        name: getMessages(locale).auth.submit,
      })
    ).toBeTruthy();
  });
});

// @vitest-environment node
/**
 * The language of the first screen: the person's cookie always wins; without one, the operator's
 * CEVIORA_DEFAULT_LOCALE (./ceviora setup and demo write it); an unknown value, or none, is English as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveLocale } from '@/app/lib/i18n/locale';

let cookieValue: string | undefined;
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'ceviora_locale' && cookieValue !== undefined
        ? { value: cookieValue }
        : undefined,
  }),
}));

describe('resolveLocale', () => {
  it('prefers the cookie over the server default, in both directions', () => {
    expect(resolveLocale('en', 'ja')).toBe('en');
    expect(resolveLocale('ja', 'en')).toBe('ja');
  });

  it('uses the server default without a usable cookie', () => {
    expect(resolveLocale(undefined, 'ja')).toBe('ja');
    expect(resolveLocale('fr', 'ja')).toBe('ja');
    expect(resolveLocale('', 'ja')).toBe('ja');
  });

  it('falls back to English for an unknown, empty or missing default, as it did before', () => {
    expect(resolveLocale(undefined, undefined)).toBe('en');
    expect(resolveLocale(undefined, '')).toBe('en');
    expect(resolveLocale(undefined, 'fr')).toBe('en');
    expect(resolveLocale(undefined, 'JA')).toBe('en');
    expect(resolveLocale(null, 42)).toBe('en');
  });
});

describe('getLocale (server)', () => {
  beforeEach(() => {
    cookieValue = undefined;
    vi.unstubAllEnvs();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is English when nothing is set (the unchanged behaviour)', async () => {
    const { getLocale } = await import('@/app/lib/i18n/server');
    expect(await getLocale()).toBe('en');
  });

  it('follows CEVIORA_DEFAULT_LOCALE until the person chooses, and reads it at each call', async () => {
    const { getLocale } = await import('@/app/lib/i18n/server');
    vi.stubEnv('CEVIORA_DEFAULT_LOCALE', 'ja');
    expect(await getLocale()).toBe('ja');
    cookieValue = 'en';
    expect(await getLocale()).toBe('en');
    cookieValue = 'nonsense';
    expect(await getLocale()).toBe('ja');
    vi.stubEnv('CEVIORA_DEFAULT_LOCALE', 'xx');
    cookieValue = undefined;
    expect(await getLocale()).toBe('en');
  });
});

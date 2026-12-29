/**
 * Regression test for the proxy (formerly middleware) matcher.
 *
 * The previous matcher '/((?!_next|.*\.).*)' lost its backslash inside the string literal and,
 * as compiled by Next.js, matched only '/'. The dashboard auth gate and every security header
 * (CSP / HSTS / X-Frame-Options) silently never ran on other paths. This test compiles the
 * matcher with Next.js' own function so the check reflects what Next.js actually does.
 */
import { describe, it, expect, vi } from 'vitest';
import { getMiddlewareMatchers } from 'next/dist/build/analysis/get-page-static-info';

vi.mock('@/app/api/_lib/auth', () => ({ verifyAccessToken: vi.fn(() => null) }));

const { config } = await import('@/proxy');

const matchers = getMiddlewareMatchers(config.matcher, {} as never).map(
  (m: { regexp: string }) => new RegExp(m.regexp),
);
const matches = (path: string) => matchers.some((re: RegExp) => re.test(path));

describe('proxy matcher', () => {
  it.each(['/', '/login', '/dashboard', '/dashboard/discovery', '/dashboard/a.b', '/settings'])(
    'runs the proxy on page path %s',
    (path) => {
      expect(matches(path)).toBe(true);
    },
  );

  it.each(['/api/targets', '/api/auth/login', '/api/commands/execute'])(
    'runs the proxy on API path %s (CSRF check only)',
    (path) => {
      expect(matches(path)).toBe(true);
    },
  );

  it.each(['/_next/static/chunks/main.js', '/_next/image', '/favicon.ico'])(
    'skips static asset %s',
    (path) => {
      expect(matches(path)).toBe(false);
    },
  );
});

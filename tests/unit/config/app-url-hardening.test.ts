/** invitationBaseUrl: values that parsers read differently are refused, and production takes https only */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invitationBaseUrl } from '@/lib/config/app-url';

const withUrl = (value: string) => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', value);
  vi.stubEnv('APP_URL', '');
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('invitationBaseUrl hardening', () => {
  it.each([
    ' https://a.example.test',
    'https://a.example.test\n',
    'https://a.example.test/x y',
    'https://evil.test\\@a.example.test',
    'https://evil.test@a.example.test',
  ])('refuses %j', value => {
    withUrl(value);
    expect(invitationBaseUrl()).toBeNull();
  });

  it('returns the parsed origin and path, not the raw value', () => {
    withUrl('HTTPS://A.Example.Test:443/app/');
    expect(invitationBaseUrl()).toBe('https://a.example.test/app');
  });

  it('turns an origin without a slash into a link base', () => {
    withUrl('https://a.example.test');
    expect(invitationBaseUrl()).toBe('https://a.example.test');
  });

  it('takes only https in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    withUrl('http://app.example.test');
    expect(invitationBaseUrl()).toBeNull();
    withUrl('https://app.example.test');
    expect(invitationBaseUrl()).toBe('https://app.example.test');
  });

  it('takes http outside production (a LAN dev server)', () => {
    vi.stubEnv('NODE_ENV', 'development');
    withUrl('http://192.0.2.10:33000');
    expect(invitationBaseUrl()).toBe('http://192.0.2.10:33000');
  });
});

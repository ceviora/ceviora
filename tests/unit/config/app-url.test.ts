import { afterEach, describe, expect, it, vi } from 'vitest';
import { invitationBaseUrl } from '@/lib/config/app-url';

afterEach(() => vi.unstubAllEnvs());
const env = (pub: string, app: string) => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', pub);
  vi.stubEnv('APP_URL', app);
};

describe('invitationBaseUrl', () => {
  it('is null when neither is set', () => {
    env('', '');
    expect(invitationBaseUrl()).toBeNull();
  });

  it('order: NEXT_PUBLIC_APP_URL, then APP_URL; an invalid first value is not skipped', () => {
    env('https://a.example.test', 'https://b.example.test');
    expect(invitationBaseUrl()).toBe('https://a.example.test');
    env('', 'https://b.example.test');
    expect(invitationBaseUrl()).toBe('https://b.example.test');
    env('localhost:33000', 'https://b.example.test');
    expect(invitationBaseUrl()).toBeNull();
  });

  it('accepts http and https origins, with a port, and drops trailing slashes', () => {
    env('http://192.0.2.10:33000/', '');
    expect(invitationBaseUrl()).toBe('http://192.0.2.10:33000');
    env('https://app.example.test///', '');
    expect(invitationBaseUrl()).toBe('https://app.example.test');
  });

  it.each([
    'localhost:33000',
    'javascript:alert(1)',
    'ftp://app.example.test',
    'https://user:pw@app.example.test',
    'https://user@app.example.test',
    'https://app.example.test?x=1',
    'https://app.example.test/?',
    'https://app.example.test#frag',
    'https://app.example.test/#',
    'not a url',
  ])('refuses %s', value => {
    env(value, '');
    expect(invitationBaseUrl()).toBeNull();
  });
});

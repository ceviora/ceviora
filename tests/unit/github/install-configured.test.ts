import { describe, expect, it } from 'vitest';
import { installConfigured } from '@/app/lib/github/config';

const full = {
  GITHUB_APP_SLUG: 'ceviora-dev',
  GITHUB_APP_CLIENT_ID: 'Iv1.testclientid',
  GITHUB_APP_CLIENT_SECRET: 'a-client-secret-of-16+',
} as NodeJS.ProcessEnv;

describe('installConfigured (the start route and the connection screen share it)', () => {
  it('is true when the App name and the OAuth client are both set', () => {
    expect(installConfigured(full)).toBe(true);
  });

  it.each([
    ['no slug', { ...full, GITHUB_APP_SLUG: '' }],
    ['a slug that is not a slug', { ...full, GITHUB_APP_SLUG: 'a b/c' }],
    ['no client id', { ...full, GITHUB_APP_CLIENT_ID: undefined }],
    ['no client secret', { ...full, GITHUB_APP_CLIENT_SECRET: undefined }],
    [
      'a client secret that is too short',
      { ...full, GITHUB_APP_CLIENT_SECRET: 'short' },
    ],
    ['nothing', {} as NodeJS.ProcessEnv],
  ])('is false with %s (fail-closed)', (_name, env) => {
    expect(installConfigured(env as NodeJS.ProcessEnv)).toBe(false);
  });
});

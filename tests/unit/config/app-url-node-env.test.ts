/** invitationBaseUrl takes http only where the project treats the environment as development (fail closed) */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invitationBaseUrl } from '@/lib/config/app-url';

afterEach(() => {
  vi.unstubAllEnvs();
});

const httpUrlUnder = (nodeEnv: string) => {
  vi.stubEnv('NODE_ENV', nodeEnv);
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://app.example.test');
  vi.stubEnv('APP_URL', '');
  return invitationBaseUrl();
};

describe('invitationBaseUrl and NODE_ENV', () => {
  it.each(['staging', 'pilot', 'Production', 'production'])(
    'refuses http under %s',
    nodeEnv => {
      expect(httpUrlUnder(nodeEnv)).toBeNull();
    }
  );

  it.each(['', 'development', 'test'])('takes http under %j', nodeEnv => {
    expect(httpUrlUnder(nodeEnv)).toBe('http://app.example.test');
  });
});

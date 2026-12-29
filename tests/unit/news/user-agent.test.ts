/**
 * isContactUrlConfigured: the same rule as the User-Agent's contact (a valid https URL), without logging.
 * @vitest-environment node
 */
import { describe, it, expect, vi } from 'vitest';

const warn = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
}));

import {
  ROBOTS_PRODUCT_NAME,
  buildUserAgent,
  isContactUrlConfigured,
} from '@/app/lib/news/user-agent';

describe('isContactUrlConfigured', () => {
  it.each([
    ['https://ops.example/contact', true],
    ['  https://ops.example/contact  ', true],
    ['https://ops.example', true],
    [undefined, false],
    ['', false],
    ['   ', false],
    ['http://ops.example/contact', false],
    ['mailto:ops@example.com', false],
    ['ops.example', false],
    ['https://user:pw@ops.example/', false],
    ['https://ops.example/a b', false],
    ['https://ops.example/(x)', false],
    [`https://ops.example/${'a'.repeat(200)}`, false],
  ])('%j -> %s', (value, expected) => {
    expect(isContactUrlConfigured(value)).toBe(expected);
  });

  it('agrees with the User-Agent: a configured contact is in it, anything else is not', () => {
    for (const value of ['https://ops.example/c', 'http://ops.example/c', '']) {
      expect(buildUserAgent(value).includes(' (+')).toBe(
        isContactUrlConfigured(value)
      );
    }
  });

  it('does not log (a registration check must not fill the log)', () => {
    warn.mockClear();
    isContactUrlConfigured('http://nope');
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads the environment by default, and the robots.txt token is the product name of the User-Agent', () => {
    vi.stubEnv('CEVIORA_CONTACT_URL', 'https://ops.example/c');
    expect(isContactUrlConfigured()).toBe(true);
    vi.stubEnv('CEVIORA_CONTACT_URL', '');
    expect(isContactUrlConfigured()).toBe(false);
    vi.unstubAllEnvs();
    expect(buildUserAgent('').startsWith(`${ROBOTS_PRODUCT_NAME}/`)).toBe(true);
  });
});

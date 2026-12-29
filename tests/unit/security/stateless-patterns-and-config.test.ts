/**
 * Follow-ups of the host-list fix:
 * - validateSecurityConfig rejects a malformed host entry (the broken entries passed the startup check for 14 months)
 * - every RSS feed in the seed list passes the production allowlist
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  SECURITY_CONFIG,
  validateSecurityConfig,
} from '@/app/api/_lib/config/security';
import { SEED_NEWS_FEEDS } from '@/prisma/seed-news-feeds';
import { checkNewsFeedUrl } from '@/app/lib/news/feed-url';

afterEach(() => vi.unstubAllEnvs());

describe('validateSecurityConfig', () => {
  it('accepts the shipped config', () => {
    expect(validateSecurityConfig()).toEqual({ valid: true, errors: [] });
  });

  it('rejects a malformed host entry', () => {
    const domains = SECURITY_CONFIG.ssrfProtection
      .allowedDomains as unknown as string[];
    domains.push('cisa?.gov');
    try {
      const result = validateSecurityConfig();
      expect(result.valid).toBe(false);
      expect(result.errors.join(' ')).toContain('cisa?.gov');
    } finally {
      domains.pop();
    }
  });
});

// Replaces the seed case of the removed URLValidator describe: the write-time check of a news feed is checkNewsFeedUrl.
describe('the seed news feeds', () => {
  it('pass the news feed check in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(SEED_NEWS_FEEDS.length).toBeGreaterThan(0);
    for (const f of SEED_NEWS_FEEDS)
      expect(() => checkNewsFeedUrl(f.url), f.url).not.toThrow();
  });
});

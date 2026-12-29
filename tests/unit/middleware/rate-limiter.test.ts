/**
 * Rate Limiter Unit Tests
 * Tests individual components of the rate limiter system
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { rateLimitConfigs } from '@/app/api/_lib/middleware/rateLimiter';

describe('Rate Limit Configuration', () => {
  it('should have a per-address limit for the default endpoint', () => {
    const config = rateLimitConfigs.default;

    expect(config.maxRequests).toEqual({ anonymous: 30 });
    expect(config.windowMs).toBe(60 * 1000); // 1 minute
  });

  it('should have appropriate limits for auth endpoints', () => {
    const loginConfig = rateLimitConfigs['/api/auth/login'];

    expect(loginConfig.windowMs).toBe(15 * 60 * 1000); // 15 minutes
    expect(loginConfig.maxRequests.anonymous).toBe(5);
    expect(loginConfig.message).toContain('login attempts');
  });
});

describe('Rate Limit Utility Functions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Rate Limit Configuration Lookup', () => {
    it('should return endpoint-specific config when available', () => {
      const pathname = '/api/auth/login';
      const config =
        rateLimitConfigs[pathname as keyof typeof rateLimitConfigs] ||
        rateLimitConfigs.default;

      expect(config).toBe(rateLimitConfigs['/api/auth/login']);
      expect(config.message).toContain('login attempts');
    });

    it('should fall back to default config for unknown endpoints', () => {
      const pathname = '/api/unknown/endpoint';
      const config =
        rateLimitConfigs[pathname as keyof typeof rateLimitConfigs] ||
        rateLimitConfigs.default;

      expect(config).toBe(rateLimitConfigs.default);
      expect(config.maxRequests.anonymous).toBe(30);
    });
  });
});

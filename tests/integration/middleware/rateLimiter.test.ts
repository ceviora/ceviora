/**
 * Rate Limiter Integration Tests
 * Tests the enhanced rate limiter by client address (the user is not looked up)
 */

import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { CLIENT_IP_HEADER } from '@/lib/client-ip';
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  afterAll,
} from 'vitest';
import { NextRequest } from 'next/server';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

// Mock the request resolver: it is the witness that the limiter does not look the user up (it is never called)
vi.mock('@/app/api/_lib/auth/request-auth', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/api/_lib/auth/request-auth')
  >()),
  resolveRequestUser: vi.fn(),
}));

// Mock Redis
vi.mock('ioredis', () => {
  return {
    Redis: vi.fn(() => ({
      on: vi.fn(),
      pipeline: vi.fn(() => ({
        zremrangebyscore: vi.fn(),
        zadd: vi.fn(),
        zcard: vi.fn(),
        expire: vi.fn(),
        exec: vi.fn(async () => [
          [null, 0],
          [null, null],
          [null, 1],
          [null, 1],
        ]),
      })),
      zrem: vi.fn(),
    })),
  };
});

// Modules another file already loaded (with the real resolver) can stay cached in this worker. Drop them before the
// dynamic imports so the limiter under test binds to this file's mock of request-auth.
vi.resetModules();
const { rateLimiter } = await import('@/app/api/_lib/middleware/rateLimiter');
const { resolveRequestUser } = await import('@/app/api/_lib/auth/request-auth');

afterAll(() => {
  vi.resetModules(); // do not leave modules bound to this file's mocks cached for the next file
});

const mockResolve = resolveRequestUser as any;
describe('Rate Limiter counting by client address', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const createMockRequest = (
    authHeader?: string,
    path = '/api/test',
    clientIp = '127.0.0.1'
  ) => {
    const headers = new Headers();
    if (authHeader) {
      headers.set('authorization', authHeader);
    }
    // The limiter keys on the address that server.ts resolves into this header (x-forwarded-for is not trusted)
    headers.set(CLIENT_IP_HEADER, clientIp);

    return new NextRequest(`http://localhost:33000${path}`, {
      method: 'GET',
      headers,
    });
  };

  describe('Address-based Rate Limiting', () => {
    it('should apply the address limit for admin users', async () => {
      const req = createMockRequest('Bearer valid-admin-token');
      const result = await rateLimiter(req);

      expect(result).toBeNull(); // Should allow request
      expect(mockResolve).not.toHaveBeenCalled();
    });

    it('should apply the address limit for regular users', async () => {
      const req = createMockRequest('Bearer valid-user-token');
      const result = await rateLimiter(req);

      expect(result).toBeNull(); // Should allow request
      expect(req.headers.get('X-RateLimit-Limit')).toBe('30');
      expect(mockResolve).not.toHaveBeenCalled();
    });

    it('should apply anonymous limits for unauthenticated requests', async () => {
      const req = createMockRequest();
      const result = await rateLimiter(req);

      expect(result).toBeNull(); // Should allow request
    });

    it('should reject requests when rate limit exceeded', async () => {
      // The counters live in the limiter's own store, keyed by client: a client of its own keeps the count isolated
      const clientIp = '203.0.113.30';

      // The anonymous limit is 30 requests per window
      for (let i = 0; i < 30; i++) {
        expect(
          await rateLimiter(createMockRequest(undefined, '/api/test', clientIp))
        ).toBeNull();
      }

      const result = await rateLimiter(
        createMockRequest(undefined, '/api/test', clientIp)
      );

      expect(result).not.toBeNull();
      expect(result!.status).toBe(429);
      const body = await result!.json();
      expect(body.error).toContain('Too many requests');

      // Another client is not affected
      expect(
        await rateLimiter(
          createMockRequest(undefined, '/api/test', '203.0.113.31')
        )
      ).toBeNull();
    });

    it('should count a request with an invalid token by the address and not look the user up', async () => {
      const req = createMockRequest('Bearer invalid-token');
      const result = await rateLimiter(req);

      expect(result).toBeNull(); // Should allow request as anonymous
      expect(req.headers.get('X-RateLimit-Policy')).toBe('anonymous');
      expect(mockResolve).not.toHaveBeenCalled();
    });
  });

  describe('Default endpoint limits', () => {
    it('should apply the default limits to an endpoint without its own config', async () => {
      const req = createMockRequest(undefined, '/api/example/scan');
      const result = await rateLimiter(req);

      expect(result).toBeNull();
      // The default config applies
      expect(req.headers.get('X-RateLimit-Limit')).toBe('30'); // Anonymous limit
    });

    it('should count an admin by the address like anyone else', async () => {
      const req = createMockRequest(
        'Bearer valid-admin-token',
        '/api/example/scan'
      );
      const result = await rateLimiter(req);

      expect(result).toBeNull();
      expect(req.headers.get('X-RateLimit-Limit')).toBe('30'); // Anonymous limit
    });
  });

  describe('Headers and Response Format', () => {
    it('should set appropriate rate limit headers', async () => {
      const req = createMockRequest('Bearer valid-token');
      await rateLimiter(req);

      expect(req.headers.get('X-RateLimit-Limit')).not.toBeNull();
      expect(req.headers.get('X-RateLimit-Remaining')).not.toBeNull();
      expect(req.headers.get('X-RateLimit-Reset')).not.toBeNull();
      expect(req.headers.get('X-RateLimit-Policy')).toBe('anonymous');
    });

    it('should include policy information in error responses', async () => {
      // A client of its own keeps the count isolated from the other tests
      const clientIp = '203.0.113.32';
      for (let i = 0; i < 30; i++) {
        expect(
          await rateLimiter(createMockRequest(undefined, '/api/test', clientIp))
        ).toBeNull();
      }

      const result = await rateLimiter(
        createMockRequest(undefined, '/api/test', clientIp)
      );

      expect(result).not.toBeNull();
      expect(result!.status).toBe(429);
      const body = await result!.json();
      expect(body.policy).toBe('anonymous');
      expect(body.limit).toBe(30);
      expect(body.retryAfter).toBeGreaterThan(0);
      expect(body.retryAfter).toBeLessThanOrEqual(60);
    });
  });

  describe('Error Handling', () => {
    it('should handle malformed authorization headers', async () => {
      const req = createMockRequest('Malformed header');
      const result = await rateLimiter(req);

      expect(result).toBeNull(); // Should treat as anonymous
    });
  });
});

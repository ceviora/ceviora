/**
 * JWT Standardization Tests
 * Tests for user.id -> user.sub authentication standardization
 */

import { describe, test, expect, beforeEach, afterAll, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Mock Prisma
vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      // verifyAuth calls prisma.user.update(...).catch(...) to record the login; it must return a promise
      update: vi.fn(async () => ({})),
    },
    session: {
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    auditLog: {
      create: vi.fn(),
    },
  },
}));

// Mock auth logger
vi.mock('@/app/lib/monitoring/logger', () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  // modules under test import both `logger` and `authLogger`
  return { authLogger: log, logger: log };
});

// Mock account lockout
vi.mock('@/app/lib/auth/accountLockout', () => ({
  getAccountLockout: () => ({
    isLocked: vi.fn().mockResolvedValue({ isLocked: false }),
    recordFailedAttempt: vi.fn(),
    clearLockout: vi.fn(),
  }),
}));

// vitest runs with isolate: false: modules another file already loaded (with its own @/app/lib/prisma mock) stay cached in this worker.
// Drop them before the dynamic imports below so this file's mocks are the ones the code under test binds to.
vi.resetModules();
const { verifyAuthWithBearer } = await import('@/app/api/_lib/auth');
const { AuthError, hasRequiredRole } =
  await import('@/app/api/_lib/auth/request-auth');
const { prisma } = await import('@/app/lib/prisma');

// The user of the request, or null when it is not authenticated / lacks a role (an AuthError of the wrapper)
async function verifyAuth(
  requiredRoles: string[] | undefined,
  request: NextRequest
) {
  try {
    const user = await verifyAuthWithBearer(request);
    return !requiredRoles || hasRequiredRole(user.role, requiredRoles)
      ? user
      : null;
  } catch (error) {
    if (error instanceof AuthError) return null;
    throw error;
  }
}

describe('JWT Standardization', () => {
  const mockUser = {
    id: 'user-123',
    email: 'test@example.com',
    role: 'USER',
    name: 'Test User',
    lockedUntil: null,
    lastLoginAt: new Date(),
    deletedAt: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Mock environment variable
    process.env.JWT_SECRET = 'test-secret-key-with-sufficient-length';
  });

  describe('AuthUser Interface Standardization', () => {
    test('should return AuthUser with both id (legacy) and sub (standard) fields', async () => {
      // Mock user lookup
      vi.mocked(prisma.user.findUnique).mockResolvedValue(mockUser);

      // Create token with sub claim
      const jwt = require('jsonwebtoken');
      const token = jwt.sign(
        {
          sub: mockUser.id,
          email: mockUser.email,
          role: mockUser.role,
        },
        process.env.JWT_SECRET,
        // access-token claims (app/api/_lib/auth/token-claims.ts)
        { issuer: 'ceviora', audience: 'ceviora-users', expiresIn: '5m' }
      );

      // Mock request with Bearer token
      const mockRequest = {
        headers: {
          get: vi.fn().mockImplementation(header => {
            if (header === 'authorization') return `Bearer ${token}`;
            if (header === 'x-forwarded-for') return '127.0.0.1';
            if (header === 'user-agent') return 'test-agent';
            return null;
          }),
        },
      } as unknown as NextRequest;

      const authUser = await verifyAuth(undefined, mockRequest);

      expect(authUser).toBeTruthy();
      expect(authUser).toHaveProperty('id', mockUser.id); // Legacy support
      expect(authUser).toHaveProperty('sub', mockUser.id); // JWT Standard
      expect(authUser).toHaveProperty('email', mockUser.email);
      expect(authUser).toHaveProperty('role', mockUser.role);
    });

    test('should prefer sub over userId when both are present', async () => {
      // Mock user lookup
      vi.mocked(prisma.user.findUnique).mockResolvedValue(mockUser);

      // Create token with both sub and userId (sub should win)
      const jwt = require('jsonwebtoken');
      const token = jwt.sign(
        {
          sub: mockUser.id,
          userId: 'legacy-id-should-be-ignored',
          email: mockUser.email,
          role: mockUser.role,
        },
        process.env.JWT_SECRET,
        // access-token claims (app/api/_lib/auth/token-claims.ts)
        { issuer: 'ceviora', audience: 'ceviora-users', expiresIn: '5m' }
      );

      // Mock request with Bearer token
      const mockRequest = {
        headers: {
          get: vi.fn().mockImplementation(header => {
            if (header === 'authorization') return `Bearer ${token}`;
            if (header === 'x-forwarded-for') return '127.0.0.1';
            return null;
          }),
        },
      } as unknown as NextRequest;

      const authUser = await verifyAuth(undefined, mockRequest);

      expect(authUser).toBeTruthy();
      expect(authUser?.sub).toBe(mockUser.id); // Should use sub, not legacy userId
    });

    test('rejects a token that carries only the legacy userId claim (sub is the one identifier)', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValue(mockUser);

      const jwt = require('jsonwebtoken');
      const token = jwt.sign(
        {
          userId: mockUser.id, // Legacy only
          email: mockUser.email,
          role: mockUser.role,
        },
        process.env.JWT_SECRET,
        // access-token claims (app/api/_lib/auth/token-claims.ts)
        { issuer: 'ceviora', audience: 'ceviora-users', expiresIn: '5m' }
      );

      const mockRequest = {
        headers: {
          get: vi.fn().mockImplementation(header => {
            if (header === 'authorization') return `Bearer ${token}`;
            if (header === 'x-forwarded-for') return '127.0.0.1';
            return null;
          }),
        },
      } as unknown as NextRequest;

      expect(await verifyAuth(undefined, mockRequest)).toBeNull();
    });
  });

  describe('Security Validation', () => {
    test('should reject tokens without both sub and userId claims', async () => {
      // Create invalid token without user identifier
      const jwt = require('jsonwebtoken');
      const invalidToken = jwt.sign(
        {
          email: mockUser.email,
          role: mockUser.role,
          // Missing both sub and userId
        },
        process.env.JWT_SECRET,
        // access-token claims (app/api/_lib/auth/token-claims.ts)
        { issuer: 'ceviora', audience: 'ceviora-users', expiresIn: '5m' }
      );

      // Mock request with invalid token
      const mockRequest = {
        headers: {
          get: vi.fn().mockImplementation(header => {
            if (header === 'authorization') return `Bearer ${invalidToken}`;
            if (header === 'x-forwarded-for') return '127.0.0.1';
            return null;
          }),
        },
      } as unknown as NextRequest;

      const authUser = await verifyAuth(undefined, mockRequest);
      expect(authUser).toBeNull();
    });

    test('should maintain consistent user identification across API calls', async () => {
      // Mock user lookup
      vi.mocked(prisma.user.findUnique).mockResolvedValue(mockUser);

      // Create token with sub claim
      const jwt = require('jsonwebtoken');
      const token = jwt.sign(
        {
          sub: mockUser.id,
          email: mockUser.email,
          role: mockUser.role,
        },
        process.env.JWT_SECRET,
        // access-token claims (app/api/_lib/auth/token-claims.ts)
        { issuer: 'ceviora', audience: 'ceviora-users', expiresIn: '5m' }
      );

      // Mock request
      const mockRequest = {
        headers: {
          get: vi.fn().mockImplementation(header => {
            if (header === 'authorization') return `Bearer ${token}`;
            if (header === 'x-forwarded-for') return '127.0.0.1';
            return null;
          }),
        },
      } as unknown as NextRequest;

      // Call verifyAuth multiple times
      const authUser1 = await verifyAuth(undefined, mockRequest);
      const authUser2 = await verifyAuth(undefined, mockRequest);

      expect(authUser1?.sub).toBe(authUser2?.sub);
      expect(authUser1?.id).toBe(authUser2?.id);
    });
  });
});

// do not leave this file's mocked modules cached for the next file in the worker
afterAll(() => {
  vi.resetModules();
});

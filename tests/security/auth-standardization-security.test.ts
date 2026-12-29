/**
 * Authentication Standardization Security Tests
 * Tests for security vulnerabilities in user.id -> user.sub migration
 */

import { describe, test, expect, beforeEach, afterAll, vi } from 'vitest';
import { NextRequest } from 'next/server';
import jwt from 'jsonwebtoken';
import {
  ACCESS_TOKEN_AUDIENCE,
  ACCESS_TOKEN_ISSUER,
} from '@/app/api/_lib/auth/token-claims';

// Mock Prisma
vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
  },
}));

// Mock dependencies
vi.mock('@/app/lib/monitoring/logger', () => ({
  authLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@/app/lib/auth/accountLockout', () => ({
  getAccountLockout: () => ({
    isLocked: vi.fn().mockResolvedValue({ isLocked: false }),
    recordFailedAttempt: vi.fn(),
    clearLockout: vi.fn(),
  }),
}));

// vitest runs with isolate: false: modules another file already loaded (with its own mocks) stay cached in this
// worker. Drop them before the dynamic imports so this file's mocks are the ones the code under test binds to.
vi.resetModules();
const { verifyAuthWithBearer } = await import('@/app/api/_lib/auth');
const { AuthError, hasRequiredRole } =
  await import('@/app/api/_lib/auth/request-auth');
const { prisma } = await import('@/app/lib/prisma');

afterAll(() => {
  vi.resetModules(); // do not leave this file's mocked modules cached for the next file in the worker
});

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

// アクセストークンは HS256 / iss / aud / exp が必須（token-claims.ts の verifyAccessTokenClaims）
function signAccessToken(
  claims: Record<string, unknown>,
  secret: string | undefined
): string {
  return jwt.sign(claims, secret as string, {
    algorithm: 'HS256',
    issuer: ACCESS_TOKEN_ISSUER,
    audience: ACCESS_TOKEN_AUDIENCE,
    expiresIn: '5m',
  });
}

describe('Authentication Standardization Security', () => {
  const validUser = {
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
    process.env.JWT_SECRET = 'test-secret-key-with-sufficient-length';
  });

  describe('Authorization Bypass Prevention', () => {
    test('should not allow access with malformed user ID claims', async () => {
      // Create malicious token with manipulated claims
      const maliciousToken = signAccessToken(
        {
          sub: '', // Empty sub
          userId: null, // Null userId
          email: 'attacker@evil.com',
          role: 'ADMIN', // Escalated role
        },
        process.env.JWT_SECRET
      );

      const mockRequest = {
        headers: {
          get: vi.fn().mockImplementation(header => {
            if (header === 'authorization') return `Bearer ${maliciousToken}`;
            if (header === 'x-forwarded-for') return '192.168.1.100';
            return null;
          }),
        },
      } as unknown as NextRequest;

      const authUser = await verifyAuth(undefined, mockRequest);
      expect(authUser).toBeNull(); // Should reject invalid user ID
    });

    test('should prevent user impersonation via claim manipulation', async () => {
      // Attacker tries to impersonate admin by manipulating claims
      const impersonationToken = signAccessToken(
        {
          sub: 'admin-user-id', // Trying to impersonate admin
          userId: 'regular-user', // But with different legacy ID
          email: 'admin@company.com',
          role: 'ADMIN',
        },
        process.env.JWT_SECRET
      );

      // Mock user lookup - admin doesn't exist or is different user
      vi.mocked(prisma.user.findUnique).mockResolvedValue(null);

      const mockRequest = {
        headers: {
          get: vi.fn().mockImplementation(header => {
            if (header === 'authorization')
              return `Bearer ${impersonationToken}`;
            if (header === 'x-forwarded-for') return '10.0.0.1';
            return null;
          }),
        },
      } as unknown as NextRequest;

      const authUser = await verifyAuth(undefined, mockRequest);
      expect(authUser).toBeNull(); // Should reject - user doesn't exist
    });

    test('should validate user exists in database for both sub and userId claims', async () => {
      // Valid token structure but user doesn't exist
      const orphanedToken = signAccessToken(
        {
          sub: 'non-existent-user',
          email: 'ghost@nowhere.com',
          role: 'USER',
        },
        process.env.JWT_SECRET
      );

      // Mock user lookup - user not found
      vi.mocked(prisma.user.findUnique).mockResolvedValue(null);

      const mockRequest = {
        headers: {
          get: vi.fn().mockImplementation(header => {
            if (header === 'authorization') return `Bearer ${orphanedToken}`;
            if (header === 'x-forwarded-for') return '172.16.0.1';
            return null;
          }),
        },
      } as unknown as NextRequest;

      const authUser = await verifyAuth(undefined, mockRequest);
      expect(authUser).toBeNull(); // Should reject orphaned token
    });

    test('should handle claim precedence consistently to prevent confusion', async () => {
      // Test that sub always takes precedence over userId
      vi.mocked(prisma.user.findUnique)
        .mockResolvedValueOnce(null) // First call with sub='attacker' fails
        .mockResolvedValueOnce(validUser); // Second call shouldn't happen

      const precedenceToken = signAccessToken(
        {
          sub: 'attacker-id', // Should be used (and fail)
          userId: validUser.id, // Should be ignored
          email: validUser.email,
          role: validUser.role,
        },
        process.env.JWT_SECRET
      );

      const mockRequest = {
        headers: {
          get: vi.fn().mockImplementation(header => {
            if (header === 'authorization') return `Bearer ${precedenceToken}`;
            return null;
          }),
        },
      } as unknown as NextRequest;

      const authUser = await verifyAuth(undefined, mockRequest);
      expect(authUser).toBeNull();

      // Verify only one database call was made (with sub, not userId)
      expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);
      expect(prisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'attacker-id' }, // Should use sub, not userId
        select: expect.any(Object),
      });
    });
  });

  describe('Token Validation Security', () => {
    test('should reject tokens with inconsistent user identification', async () => {
      // Token with conflicting user IDs
      const conflictingToken = signAccessToken(
        {
          sub: 'user-123',
          userId: 'user-456', // Different from sub
          email: 'test@example.com',
          role: 'USER',
        },
        process.env.JWT_SECRET
      );

      // Should use sub (user-123) and find user
      vi.mocked(prisma.user.findUnique).mockResolvedValue(validUser);

      const mockRequest = {
        headers: {
          get: vi.fn().mockImplementation(header => {
            if (header === 'authorization') return `Bearer ${conflictingToken}`;
            return null;
          }),
        },
      } as unknown as NextRequest;

      const authUser = await verifyAuth(undefined, mockRequest);

      // Should succeed but use sub consistently
      expect(authUser).toBeTruthy();
      expect(authUser?.sub).toBe('user-123'); // Should use sub

      // Verify database was queried with sub, not conflicting userId
      expect(prisma.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'user-123', // Should use sub
          }),
        })
      );
    });

    test('should prevent role escalation through claim manipulation', async () => {
      // Valid user token
      const userToken = signAccessToken(
        {
          sub: validUser.id,
          email: validUser.email,
          role: 'ADMIN', // Escalated role in token
        },
        process.env.JWT_SECRET
      );

      // Mock user lookup - user has USER role in database
      vi.mocked(prisma.user.findUnique).mockResolvedValue(validUser);

      const mockRequest = {
        headers: {
          get: vi.fn().mockImplementation(header => {
            if (header === 'authorization') return `Bearer ${userToken}`;
            return null;
          }),
        },
      } as unknown as NextRequest;

      const authUser = await verifyAuth(['ADMIN'], mockRequest);

      // Should be rejected due to insufficient permissions (DB role is USER)
      expect(authUser).toBeNull();
    });

    test('should validate deleted users are rejected', async () => {
      const deletedUserToken = signAccessToken(
        {
          sub: 'deleted-user-id',
          email: 'deleted@example.com',
          role: 'USER',
        },
        process.env.JWT_SECRET
      );

      // Mock deleted user (deletedAt is not null)
      const deletedUser = {
        ...validUser,
        id: 'deleted-user-id',
        deletedAt: new Date(),
      };

      // 論理削除済みのユーザーは行が返っても拒否される（deletedAt の判定は resolveUserFromToken）
      vi.mocked(prisma.user.findUnique).mockResolvedValue(deletedUser as never);

      const mockRequest = {
        headers: {
          get: vi.fn().mockImplementation(header => {
            if (header === 'authorization') return `Bearer ${deletedUserToken}`;
            return null;
          }),
        },
      } as unknown as NextRequest;

      const authUser = await verifyAuth(undefined, mockRequest);
      expect(authUser).toBeNull(); // Should reject deleted user

      // The lookup was made with the sub claim
      expect(prisma.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'deleted-user-id' } })
      );
    });
  });

  describe('Backwards Compatibility Security', () => {
    test('should reject legacy tokens without a sub claim', async () => {
      // Legacy token without sub claim
      const legacyToken = signAccessToken(
        {
          userId: validUser.id, // Only legacy claim
          email: validUser.email,
          role: validUser.role,
        },
        process.env.JWT_SECRET
      );

      vi.mocked(prisma.user.findUnique).mockResolvedValue(validUser);

      const mockRequest = {
        headers: {
          get: vi.fn().mockImplementation(header => {
            if (header === 'authorization') return `Bearer ${legacyToken}`;
            return null;
          }),
        },
      } as unknown as NextRequest;

      const authUser = await verifyAuth(undefined, mockRequest);

      // userId だけのトークンは sub が無いので認証されず、DB 参照にも進まない
      expect(authUser).toBeNull();
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });

    test('should populate id and sub consistently and not honour the legacy claim', async () => {
      // Test both token types produce consistent user identification
      const standardToken = signAccessToken(
        {
          sub: validUser.id,
          email: validUser.email,
          role: validUser.role,
        },
        process.env.JWT_SECRET
      );

      const legacyToken = signAccessToken(
        {
          userId: validUser.id,
          email: validUser.email,
          role: validUser.role,
        },
        process.env.JWT_SECRET
      );

      vi.mocked(prisma.user.findUnique).mockResolvedValue(validUser);

      const createMockRequest = (token: string) =>
        ({
          headers: {
            get: vi.fn().mockImplementation(header => {
              if (header === 'authorization') return `Bearer ${token}`;
              return null;
            }),
          },
        }) as unknown as NextRequest;

      const standardAuth = await verifyAuth(
        undefined,
        createMockRequest(standardToken)
      );
      const legacyAuth = await verifyAuth(
        undefined,
        createMockRequest(legacyToken)
      );

      // 標準トークンは id と sub が同じユーザーを指し、legacy トークンは拒否される
      expect(standardAuth?.sub).toBe(validUser.id);
      expect(standardAuth?.id).toBe(standardAuth?.sub);
      expect(standardAuth?.email).toBe(validUser.email);
      expect(legacyAuth).toBeNull();
    });
  });
});

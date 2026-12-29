/**
 * `next build` imports route modules to collect page data. The JWT modules used to throw at import time when
 * JWT_SECRET was missing, which made the production build depend on runtime secrets (the Docker build failed).
 * The check now runs when a key is first needed. These tests pin both halves: importing is side-effect free,
 * and using a key without JWT_SECRET still fails closed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// the user lookup of the resolver (not reached by these tests: they verify claims only)
vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: async () => null } },
}));

const SECRET = 'lazy-secret-test-0123456789abcdef0123456789abcdef';

describe('JWT secrets are resolved on first use', () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('access-token verification (app/api/_lib/auth)', () => {
    const sign = async (secret: string) => {
      const jwt = (await import('jsonwebtoken')).default;
      return jwt.sign(
        { sub: 'u1', email: 'u1@example.invalid', role: 'ADMIN' },
        secret,
        {
          algorithm: 'HS256',
          issuer: 'ceviora',
          audience: 'ceviora-users',
          expiresIn: '5m',
        }
      );
    };

    it('imports without JWT_SECRET', async () => {
      vi.stubEnv('JWT_SECRET', '');
      await expect(import('@/app/api/_lib/auth')).resolves.toBeDefined();
    });

    it('verifies nothing without JWT_SECRET, not even a token signed with a known fallback (fail closed)', async () => {
      vi.stubEnv('JWT_SECRET', '');
      const { verifyAccessToken } = await import('@/app/api/_lib/auth');
      // the fixed key the code used to fall back to, and the placeholder of the example env
      for (const fallback of [
        'dev-jwt-secret-not-for-production-ceviora-emergency-fix',
        'dev-secret',
        '',
      ]) {
        expect(verifyAccessToken(await sign(fallback || 'x'))).toBeNull();
      }
    });

    // The strength policy (jwt-key-policy.ts) is applied by the startup check of server.ts (a weak JWT_SECRET refuses
    // to start in production) and by signing / verification (app/api/_lib/auth/jwt-keys.ts)
    it.each([
      ['a known placeholder', 'dev-secret'],
      [
        'a value with a change-me marker',
        'pilot-jwt-secret-change-me-0123456789abcdef',
      ],
      ['a 31-character value', 'x'.repeat(31)],
      ['no value', ''],
    ])('the key policy flags %s as a JWT_SECRET', async (_label, weak) => {
      const { jwtSecretProblem } =
        await import('@/app/lib/auth/jwt-key-policy');
      expect(jwtSecretProblem(weak)).toEqual(expect.any(String));
    });

    it('the key policy accepts a strong JWT_SECRET', async () => {
      const { jwtSecretProblem } =
        await import('@/app/lib/auth/jwt-key-policy');
      expect(jwtSecretProblem(SECRET)).toBeNull();
    });

    it('rejects a token signed with a fallback key when JWT_SECRET is a strong value', async () => {
      vi.stubEnv('JWT_SECRET', SECRET);
      const { verifyAccessToken } = await import('@/app/api/_lib/auth');
      expect(
        verifyAccessToken(
          await sign('dev-jwt-secret-not-for-production-ceviora-emergency-fix')
        )
      ).toBeNull();
    });

    it('rejects a token signed with a weak JWT_SECRET even when the server runs with it', async () => {
      vi.stubEnv('JWT_SECRET', 'dev-secret');
      const { verifyAccessToken } = await import('@/app/api/_lib/auth');
      expect(verifyAccessToken(await sign('dev-secret'))).toBeNull();
    });

    it('verifies a token signed with JWT_SECRET', async () => {
      vi.stubEnv('JWT_SECRET', SECRET);
      const { verifyAccessToken } = await import('@/app/api/_lib/auth');
      expect(verifyAccessToken(await sign(SECRET))?.sub).toBe('u1');
    });
  });
});

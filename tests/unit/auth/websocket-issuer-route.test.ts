/**
 * POST /api/auth/websocket-token signs through signWebSocketToken (app/api/_lib/auth/jwt-keys.ts): the token keeps
 * its claims (type / purpose / role), audience and one-hour lifetime under HS256 and RS256.
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const user = { sub: 'user-1', email: 'u1@example.invalid', role: 'ADMIN' };
vi.mock('@/app/api/_lib/auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@/app/api/_lib/auth')>()),
  verifyAuth: vi.fn(async () => user),
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: { user: { findUnique: async () => null } } }));

vi.resetModules();
const { POST } = await import('@/app/api/auth/websocket-token/route');
const { resetJwtKeyCache } = await import('@/app/api/_lib/auth/jwt-keys');
const { verifyWebSocketTokenClaims } = await import('@/app/api/_lib/auth/token-claims');

const SECRET = 'websocket-route-test-secret-0123456789abcdef';
const dir = mkdtempSync(path.join(tmpdir(), 'ceviora-ws-route-'));
const keyFile = path.join(dir, 'k.pem');
writeFileSync(
  keyFile,
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey,
  { mode: 0o600 }
);

beforeEach(() => {
  resetJwtKeyCache();
  vi.stubEnv('JWT_SECRET', SECRET);
  vi.stubEnv('JWT_PRIVATE_KEY_FILE', '');
  vi.stubEnv('JWT_PRIVATE_KEY', '');
  vi.stubEnv('JWT_PREVIOUS_JWKS_FILE', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetJwtKeyCache();
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.resetModules();
});

async function issue() {
  const res = await POST(new Request('http://localhost/api/auth/websocket-token', { method: 'POST' }) as never);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string; expiresIn: number; type: string };
  expect(body).toMatchObject({ expiresIn: 3600, type: 'websocket' });
  return body.token;
}

describe('POST /api/auth/websocket-token', () => {
  for (const mode of ['HS256', 'RS256'] as const) {
    it(`issues a one-hour websocket token with its claims (${mode})`, async () => {
      if (mode === 'RS256') vi.stubEnv('JWT_PRIVATE_KEY_FILE', keyFile);
      const token = await issue();
      const decoded = jwt.decode(token, { complete: true }) as {
        header: { alg: string };
        payload: Record<string, unknown> & { iat: number; exp: number };
      };
      expect(decoded.header.alg).toBe(mode);
      expect(decoded.payload).toMatchObject({
        ...user,
        type: 'websocket',
        purpose: 'dashboard-metrics',
        aud: 'ceviora-websocket',
        iss: 'ceviora',
      });
      expect(decoded.payload.exp - decoded.payload.iat).toBe(3600);
      expect(verifyWebSocketTokenClaims(token)).toMatchObject(user);
    });
  }

  it('answers 500 when no signing key is usable', async () => {
    vi.stubEnv('JWT_SECRET', '');
    const res = await POST(new Request('http://localhost/api/auth/websocket-token', { method: 'POST' }) as never);
    expect(res.status).toBe(500);
  });
});

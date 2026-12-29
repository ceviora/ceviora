/**
 * RS256 signing with key rotation and the HS256 migration window (app/api/_lib/auth/jwt-keys.ts,
 * docs/adr/0022-jwt-rs256-signing.md), including the attacker inputs: alg none, HS256 signed with the public key
 * (algorithm confusion), an unknown kid, weak keys and placeholder secrets.
 */
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { signLegacyRefreshToken } from '../../helpers/legacy-refresh-jwt';

vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: async () => null } },
}));

const {
  jwtKeyConfigProblem,
  jwtMigrationWarnings,
  publicJwks,
  resetJwtKeyCache,
  rsaThumbprint,
  signJwt,
  signingAlgorithm,
  verifyJwt,
} = await import('@/app/api/_lib/auth/jwt-keys');
const {
  verifyAccessTokenClaims,
  verifyWebSocketTokenClaims,
  verifyRefreshTokenClaims,
} = await import('@/app/api/_lib/auth/token-claims');
const { signAccessToken, signWebSocketToken } =
  await import('@/app/api/_lib/auth');

const ISS = 'ceviora';
const AUD = 'ceviora-users';
const SECRET = 'jwt-keys-test-secret-0123456789abcdef0123456789';
const dir = mkdtempSync(path.join(tmpdir(), 'ceviora-jwt-keys-'));

function rsaPair(bits = 2048) {
  return generateKeyPairSync('rsa', {
    modulusLength: bits,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}
const current = rsaPair();
const previous = rsaPair();
const stranger = rsaPair();

function writeFile(name: string, content: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, content, { mode: 0o600 });
  return file;
}
const currentKeyFile = writeFile('current.pem', current.privateKey);
const previousKid = rsaThumbprint(createPublicKey(previous.publicKey));
const previousJwk = createPublicKey(previous.publicKey).export({
  format: 'jwk',
});
const previousJwksFile = writeFile(
  'previous.json',
  JSON.stringify({ keys: [{ ...previousJwk, kid: previousKid }] })
);

const payload = { sub: 'user-1', email: 'u1@example.invalid', role: 'USER' };

function useRsa(extra: Record<string, string> = {}) {
  vi.stubEnv('JWT_PRIVATE_KEY_FILE', currentKeyFile);
  for (const [k, v] of Object.entries(extra)) vi.stubEnv(k, v);
}

beforeEach(() => {
  resetJwtKeyCache();
  vi.stubEnv('JWT_PRIVATE_KEY_FILE', '');
  vi.stubEnv('JWT_PRIVATE_KEY', '');
  vi.stubEnv('JWT_KEY_ID', '');
  vi.stubEnv('JWT_PREVIOUS_JWKS_FILE', '');
  vi.stubEnv('JWT_SECRET', SECRET);
  vi.stubEnv('JWT_REFRESH_SECRET', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetJwtKeyCache();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('signing', () => {
  it('signs RS256 with the thumbprint as kid when a private key is configured', () => {
    useRsa();
    const token = signJwt(payload, {
      expiresIn: '5m',
      issuer: ISS,
      audience: AUD,
      hmacSecret: SECRET,
    });
    const { header } = jwt.decode(token, { complete: true }) as {
      header: { alg?: string; kid?: string };
    };
    expect(header.alg).toBe('RS256');
    expect(header.kid).toBe(rsaThumbprint(createPublicKey(current.publicKey)));
    expect(signingAlgorithm()).toBe('RS256');
    expect(
      verifyJwt(token, { issuer: ISS, audience: AUD, hmacSecret: undefined })
    ).toMatchObject(payload);
  });

  it('uses JWT_KEY_ID when it is set', () => {
    useRsa({ JWT_KEY_ID: 'key-2026-11' });
    const token = signJwt(payload, {
      expiresIn: '5m',
      issuer: ISS,
      audience: AUD,
      hmacSecret: undefined,
    });
    expect(
      (
        jwt.decode(token, { complete: true }) as {
          header: { alg?: string; kid?: string };
        }
      ).header.kid
    ).toBe('key-2026-11');
  });

  it('accepts the private key inline with escaped newlines (JWT_PRIVATE_KEY)', () => {
    vi.stubEnv('JWT_PRIVATE_KEY', current.privateKey.replace(/\n/g, '\\n'));
    expect(signingAlgorithm()).toBe('RS256');
  });

  it('signs HS256 with the secret when no private key is configured', () => {
    const token = signJwt(payload, {
      expiresIn: '5m',
      issuer: ISS,
      audience: AUD,
      hmacSecret: SECRET,
    });
    expect(
      (
        jwt.decode(token, { complete: true }) as {
          header: { alg?: string; kid?: string };
        }
      ).header.alg
    ).toBe('HS256');
  });

  it('refuses to sign with a placeholder or short secret', () => {
    for (const weak of [
      '',
      'short',
      'your-jwt-secret-here-change-in-production',
    ]) {
      expect(() =>
        signJwt(payload, {
          expiresIn: '5m',
          issuer: ISS,
          audience: AUD,
          hmacSecret: weak,
        })
      ).toThrow();
    }
  });

  it('fails closed when the configured key file cannot be read (no fallback to HS256)', () => {
    vi.stubEnv('JWT_PRIVATE_KEY_FILE', path.join(dir, 'missing.pem'));
    expect(() =>
      signJwt(payload, {
        expiresIn: '5m',
        issuer: ISS,
        audience: AUD,
        hmacSecret: SECRET,
      })
    ).toThrow(/cannot be read/);
    expect(jwtKeyConfigProblem()).toMatch(/cannot be read/);
  });

  it('rejects an RSA key shorter than 2048 bits and a non-RSA key', () => {
    vi.stubEnv(
      'JWT_PRIVATE_KEY_FILE',
      writeFile('short.pem', rsaPair(1024).privateKey)
    );
    expect(jwtKeyConfigProblem()).toMatch(/2048/);
    resetJwtKeyCache();
    const ec = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    vi.stubEnv('JWT_PRIVATE_KEY_FILE', writeFile('ec.pem', ec.privateKey));
    expect(jwtKeyConfigProblem()).toMatch(/not an RSA key/);
  });
});

describe('verification', () => {
  const rsToken = (privateKey: string, kid: string | undefined, aud = AUD) =>
    jwt.sign(payload, privateKey, {
      algorithm: 'RS256',
      expiresIn: '5m',
      issuer: ISS,
      audience: aud,
      ...(kid ? { keyid: kid } : {}),
    });

  it('accepts a token of a retired key listed in JWT_PREVIOUS_JWKS_FILE (rotation)', () => {
    useRsa({ JWT_PREVIOUS_JWKS_FILE: previousJwksFile });
    const token = rsToken(previous.privateKey, previousKid);
    expect(
      verifyJwt(token, { issuer: ISS, audience: AUD, hmacSecret: undefined })
    ).toMatchObject(payload);
  });

  it('rejects an RS256 token with an unknown kid, without a kid, or signed by another key under a known kid', () => {
    useRsa();
    const currentKid = rsaThumbprint(createPublicKey(current.publicKey));
    const opts = { issuer: ISS, audience: AUD, hmacSecret: SECRET };
    expect(() =>
      verifyJwt(rsToken(stranger.privateKey, 'unknown'), opts)
    ).toThrow(/unknown signing key/);
    expect(() =>
      verifyJwt(rsToken(current.privateKey, undefined), opts)
    ).toThrow(/unknown signing key/);
    expect(() =>
      verifyJwt(rsToken(stranger.privateKey, currentKid), opts)
    ).toThrow(/invalid signature/);
  });

  it('rejects HS256 signed with the RSA public key as the secret (algorithm confusion)', () => {
    useRsa();
    const forged = jwt.sign(payload, current.publicKey, {
      algorithm: 'HS256',
      expiresIn: '5m',
      issuer: ISS,
      audience: AUD,
      keyid: rsaThumbprint(createPublicKey(current.publicKey)),
    });
    expect(() =>
      verifyJwt(forged, { issuer: ISS, audience: AUD, hmacSecret: SECRET })
    ).toThrow();
    expect(() =>
      verifyJwt(forged, { issuer: ISS, audience: AUD, hmacSecret: undefined })
    ).toThrow(/HS256 is not accepted/);
  });

  it('rejects alg none and other algorithms', () => {
    useRsa();
    const none = jwt.sign(payload, '', {
      algorithm: 'none',
      issuer: ISS,
      audience: AUD,
      expiresIn: '5m',
    });
    expect(() =>
      verifyJwt(none, { issuer: ISS, audience: AUD, hmacSecret: SECRET })
    ).toThrow(/unsupported/);
    const hs512 = jwt.sign(payload, SECRET, {
      algorithm: 'HS512',
      issuer: ISS,
      audience: AUD,
      expiresIn: '5m',
    });
    expect(() =>
      verifyJwt(hs512, { issuer: ISS, audience: AUD, hmacSecret: SECRET })
    ).toThrow(/unsupported/);
  });

  it('accepts HS256 during the migration and stops when JWT_SECRET is unset', () => {
    useRsa();
    const legacy = jwt.sign(payload, SECRET, {
      algorithm: 'HS256',
      issuer: ISS,
      audience: AUD,
      expiresIn: '5m',
    });
    expect(verifyAccessTokenClaims(legacy)).toMatchObject(payload);
    vi.stubEnv('JWT_SECRET', '');
    expect(verifyAccessTokenClaims(legacy)).toBeNull();
  });

  it('rejects HS256 tokens signed with a placeholder secret even when the server runs with it', () => {
    const placeholder = 'your-jwt-secret-here-change-in-production';
    vi.stubEnv('JWT_SECRET', placeholder);
    const token = jwt.sign(payload, placeholder, {
      algorithm: 'HS256',
      issuer: ISS,
      audience: AUD,
      expiresIn: '5m',
    });
    expect(verifyAccessTokenClaims(token)).toBeNull();
  });

  it('keeps the token kinds apart under RS256 (access / refresh / websocket audiences)', () => {
    useRsa();
    const access = signAccessToken(payload);
    const refresh = signLegacyRefreshToken(payload);
    const ws = signWebSocketToken(payload);
    expect(verifyAccessTokenClaims(access)).toMatchObject(payload);
    expect(verifyAccessTokenClaims(refresh)).toBeNull();
    expect(verifyAccessTokenClaims(ws)).toBeNull();
    expect(verifyWebSocketTokenClaims(ws)).toMatchObject(payload);
    expect(verifyWebSocketTokenClaims(access)).toBeNull();
    expect(verifyRefreshTokenClaims(refresh, undefined)).toMatchObject(payload);
    expect(verifyRefreshTokenClaims(access, undefined)).toBeNull();
  });

  it('signs under RS256 with JWT_SECRET unset (the end of the migration)', () => {
    useRsa();
    vi.stubEnv('JWT_SECRET', '');
    expect(verifyAccessTokenClaims(signAccessToken(payload))).toMatchObject(
      payload
    );
    expect(jwtKeyConfigProblem()).toBeNull();
  });
});

describe('publicJwks', () => {
  it('publishes the current and retired public keys, and no private member', () => {
    useRsa({ JWT_PREVIOUS_JWKS_FILE: previousJwksFile });
    const { keys } = publicJwks();
    expect(keys.map(k => k.kid)).toEqual([
      rsaThumbprint(createPublicKey(current.publicKey)),
      previousKid,
    ]);
    for (const key of keys) {
      expect(Object.keys(key).sort()).toEqual([
        'alg',
        'e',
        'kid',
        'kty',
        'n',
        'use',
      ]);
      expect(key).toMatchObject({ kty: 'RSA', alg: 'RS256', use: 'sig' });
    }
  });

  it('is empty under HS256 (a shared secret is never published)', () => {
    expect(publicJwks()).toEqual({ keys: [] });
  });

  it('ignores private members of a JWK in the previous-keys file', () => {
    const privateJwk = createPublicKey(previous.publicKey).export({
      format: 'jwk',
    });
    const withD = writeFile(
      'with-d.json',
      JSON.stringify({ keys: [{ ...privateJwk, d: 'AAAA', kid: 'p' }] })
    );
    useRsa({ JWT_PREVIOUS_JWKS_FILE: withD });
    const published = publicJwks().keys.find(k => k.kid === 'p');
    expect(published).toBeDefined();
    expect(published).not.toHaveProperty('d');
  });
});

describe('configuration checks', () => {
  it('refuses one kid naming two different keys (a fixed JWT_KEY_ID kept across a rotation)', () => {
    const sameKid = writeFile(
      'same-kid.json',
      JSON.stringify({ keys: [{ ...previousJwk, kid: 'prod' }] })
    );
    useRsa({ JWT_KEY_ID: 'prod', JWT_PREVIOUS_JWKS_FILE: sameKid });
    expect(jwtKeyConfigProblem()).toMatch(/names two different keys/);
    expect(() =>
      signJwt(payload, {
        expiresIn: '5m',
        issuer: ISS,
        audience: AUD,
        hmacSecret: SECRET,
      })
    ).toThrow();
  });

  it('accepts the current key listed again in the previous-keys file (same kid, same key)', () => {
    const currentJwk = createPublicKey(current.publicKey).export({
      format: 'jwk',
    });
    const dup = writeFile(
      'dup.json',
      JSON.stringify({ keys: [{ ...currentJwk, kid: 'prod' }] })
    );
    useRsa({ JWT_KEY_ID: 'prod', JWT_PREVIOUS_JWKS_FILE: dup });
    expect(jwtKeyConfigProblem()).toBeNull();
    expect(publicJwks().keys).toHaveLength(1);
  });

  it('under HS256, refuses a weak JWT_REFRESH_SECRET at startup (refresh tokens are signed with it)', () => {
    vi.stubEnv('JWT_REFRESH_SECRET', 'short');
    expect(jwtKeyConfigProblem()).toMatch(/JWT_REFRESH_SECRET/);
    vi.stubEnv('JWT_REFRESH_SECRET', `${SECRET}-refresh`);
    expect(jwtKeyConfigProblem()).toBeNull();
  });

  it('warns while HS256 secrets are left under RS256, and not under HS256', () => {
    vi.stubEnv('JWT_REFRESH_SECRET', `${SECRET}-refresh`);
    expect(jwtMigrationWarnings()).toEqual([]);
    useRsa();
    expect(jwtMigrationWarnings()).toHaveLength(2);
    vi.stubEnv('JWT_SECRET', '');
    vi.stubEnv('JWT_REFRESH_SECRET', '');
    expect(jwtMigrationWarnings()).toEqual([]);
  });
});

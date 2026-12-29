/**
 * The start-up warning for an access token lifetime that cannot carry the GitHub install round trip
 * (app/api/_lib/auth/jwt-keys.ts, docs/adr/0027-session-refresh.md section 4), and that the checked value is the one
 * signing really uses.
 */
import { randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: async () => null } },
}));

const {
  accessTokenLifetimeProblem,
  accessTokenLifetimeWarnings,
  resetJwtKeyCache,
} = await import('@/app/api/_lib/auth/jwt-keys');
const { signAccessToken } = await import('@/app/api/_lib/auth');
const { INSTALL_STATE_TTL_MS, installRequiredLifetimeMs } =
  await import('@/app/lib/github/config');

const SECRET = randomBytes(32).toString('hex');
const INSTALL = INSTALL_STATE_TTL_MS;

beforeEach(() => {
  resetJwtKeyCache();
  vi.stubEnv('JWT_PRIVATE_KEY_FILE', '');
  vi.stubEnv('JWT_PRIVATE_KEY', '');
  vi.stubEnv('JWT_SECRET', SECRET);
  vi.stubEnv('JWT_REFRESH_SECRET', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetJwtKeyCache();
});

function warnings(value: string | undefined, required: number | null) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (value === undefined) delete env['JWT_EXPIRES_IN'];
  else env['JWT_EXPIRES_IN'] = value;
  return accessTokenLifetimeWarnings(required, env);
}

describe('accessTokenLifetimeWarnings', () => {
  it('does not warn for the default (15m)', () => {
    expect(warnings(undefined, INSTALL)).toEqual([]);
    expect(warnings(undefined, null)).toEqual([]);
  });

  it('does not warn when the lifetime equals the install state (10m)', () => {
    expect(warnings('10m', INSTALL)).toEqual([]);
  });

  it('warns once when the lifetime is shorter than the install state', () => {
    const w = warnings('9m', INSTALL);
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('JWT_EXPIRES_IN');
    expect(w[0]).toContain('540 s');
  });

  it('does not compare with the install state when the App is not configured', () => {
    expect(warnings('9m', null)).toEqual([]);
  });

  it('always warns for "900" (milliseconds to jsonwebtoken: under a second)', () => {
    expect(warnings('900', INSTALL)).toHaveLength(1);
    expect(warnings('900', null)).toHaveLength(1);
  });

  it.each(['', 'abc', '-5m', '0s'])('warns without throwing for %j', value => {
    expect(() => warnings(value, null)).not.toThrow();
    expect(warnings(value, null)).toHaveLength(1);
    expect(warnings(value, INSTALL)).toHaveLength(1);
  });

  it('does not echo the configured value', () => {
    const [w] = warnings('abc', null);
    expect(w).not.toContain('abc');
  });
});

describe('unit-less numbers and long lifetimes', () => {
  it('warns for a unit-less number whatever the install state needs', () => {
    expect(warnings('3600', null)).toHaveLength(1);
    expect(warnings('3600', INSTALL)).toHaveLength(1);
    expect(warnings('3600', null)[0]).toContain('milliseconds');
    expect(warnings('86400000', null)[0]).toContain('milliseconds');
  });

  it('warns for a lifetime over one hour, not for one hour', () => {
    expect(warnings('30d', null)).toHaveLength(1);
    expect(warnings('30d', INSTALL)[0]).toContain('longer');
    expect(warnings('1h', null)).toEqual([]);
    expect(warnings('3601s', null)).toHaveLength(1);
  });
});

describe('accessTokenLifetimeProblem (refused in production)', () => {
  it.each([undefined, '15m', '5m', '30d', '3600'])('is null for %j', value => {
    const env: NodeJS.ProcessEnv = {};
    if (value !== undefined) env['JWT_EXPIRES_IN'] = value;
    expect(accessTokenLifetimeProblem(env)).toBeNull();
  });

  it.each(['', 'abc', '-5m', '0s', '900'])('is a message for %j', value => {
    expect(accessTokenLifetimeProblem({ JWT_EXPIRES_IN: value })).toMatch(
      /JWT_EXPIRES_IN/
    );
  });
});

describe('installRequiredLifetimeMs', () => {
  const configured = {
    GITHUB_APP_SLUG: 'ceviora-test',
    GITHUB_APP_CLIENT_ID: 'Iv1.test0000',
    GITHUB_APP_CLIENT_SECRET: 'x'.repeat(24),
  };
  it('is the install state lifetime when the App is configured', () => {
    expect(installRequiredLifetimeMs(configured)).toBe(INSTALL_STATE_TTL_MS);
  });
  it('is null when it is not', () => {
    expect(installRequiredLifetimeMs({})).toBeNull();
  });
});

describe('the checked lifetime is the signed lifetime', () => {
  it.each([
    ['15m', 900],
    ['5m', 300],
  ])('JWT_EXPIRES_IN=%s signs exp - iat = %i s', (value, seconds) => {
    vi.stubEnv('JWT_EXPIRES_IN', value);
    const claims = jwt.decode(
      signAccessToken({ sub: 'u1', email: 'u1@example.invalid' })
    ) as { iat: number; exp: number };
    expect(claims.exp - claims.iat).toBe(seconds);
    // 5m is under the install state, 15m is not: the check agrees with what was signed
    expect(accessTokenLifetimeWarnings(INSTALL)).toHaveLength(
      seconds * 1000 < INSTALL ? 1 : 0
    );
  });
});

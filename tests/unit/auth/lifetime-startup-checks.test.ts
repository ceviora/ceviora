/**
 * accessTokenLifetimeWarnings / startupLifetimeChecks (app/api/_lib/auth/jwt-keys.ts): the measured lifetime decides,
 * every applicable warning is returned, and server.ts only routes problems and warnings.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: async () => null } },
}));

const { accessTokenLifetimeWarnings, startupLifetimeChecks } =
  await import('@/app/api/_lib/auth/jwt-keys');

const INSTALL = 10 * 60 * 1000;
const env = (v: string): NodeJS.ProcessEnv => ({ JWT_EXPIRES_IN: v });

describe('values under 60 s warn by their measured lifetime', () => {
  it.each(['3600 ', '3600.5', '3s'])('warns for %j', value => {
    const w = accessTokenLifetimeWarnings(null, env(value));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('under 60 s');
  });

  it('explains milliseconds only for a value without a unit', () => {
    expect(accessTokenLifetimeWarnings(null, env('3600'))[0]).toContain(
      'milliseconds'
    );
    expect(accessTokenLifetimeWarnings(null, env('30s'))[0]).not.toContain(
      'milliseconds'
    );
  });

  it('says the value has no unit only for a bare number', () => {
    expect(accessTokenLifetimeWarnings(null, env('3600 '))[0]).toContain(
      'has no unit'
    );
    expect(accessTokenLifetimeWarnings(null, env('3600.5'))[0]).toContain(
      'has no unit'
    );
    expect(accessTokenLifetimeWarnings(null, env('3s'))[0]).not.toContain(
      'has no unit'
    );
  });

  it('does not warn at 60 s or more', () => {
    expect(accessTokenLifetimeWarnings(null, env('60s'))).toEqual([]);
  });
});

describe('every applicable warning is returned', () => {
  it('a huge unit-less number with the App configured: no unit and too long', () => {
    const w = accessTokenLifetimeWarnings(INSTALL, env('86400000'));
    expect(w).toHaveLength(2);
    expect(w[0]).toContain('no unit');
    expect(w[1]).toContain('longer');
  });

  it('a bare 3600 with the App configured is not reported twice', () => {
    expect(accessTokenLifetimeWarnings(INSTALL, env('3600'))).toHaveLength(1);
  });
});

describe('startupLifetimeChecks', () => {
  it.each(['', '0s', '900'])('%j is a problem and nothing else', value => {
    const r = startupLifetimeChecks(env(value), INSTALL);
    expect(r.problems).toHaveLength(1);
    expect(r.warnings).toEqual([]);
  });

  it('3600 is a warning, not a problem', () => {
    const r = startupLifetimeChecks(env('3600'), INSTALL);
    expect(r.problems).toEqual([]);
    expect(r.warnings.length).toBeGreaterThan(0);
  });

  it('the default has neither', () => {
    expect(startupLifetimeChecks({}, INSTALL)).toEqual({
      problems: [],
      warnings: [],
    });
  });
});

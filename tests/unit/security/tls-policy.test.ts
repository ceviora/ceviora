import { describe, expect, it } from 'vitest';
import {
  assertTlsVerificationEnabled,
  InsecureTlsConfigError,
  tlsVerificationDisabled,
} from '@/lib/security/tls-policy';

describe('assertTlsVerificationEnabled()', () => {
  it.each(['production', 'pilot', 'staging', 'Production'])(
    'refuses NODE_TLS_REJECT_UNAUTHORIZED=0 when NODE_ENV=%s',
    nodeEnv => {
      expect(() =>
        assertTlsVerificationEnabled({
          NODE_ENV: nodeEnv,
          NODE_TLS_REJECT_UNAUTHORIZED: '0',
        })
      ).toThrow(InsecureTlsConfigError);
    }
  );

  it('refuses a padded value, and the error names the variable', () => {
    expect(() =>
      assertTlsVerificationEnabled({
        NODE_ENV: 'production',
        NODE_TLS_REJECT_UNAUTHORIZED: ' 0 ',
      })
    ).toThrow(/NODE_TLS_REJECT_UNAUTHORIZED=0/);
  });

  it.each([undefined, '', 'development', 'test'])(
    'allows it in development-like environments (NODE_ENV=%j)',
    nodeEnv => {
      expect(() =>
        assertTlsVerificationEnabled({
          NODE_ENV: nodeEnv,
          NODE_TLS_REJECT_UNAUTHORIZED: '0',
        })
      ).not.toThrow();
    }
  );

  it.each([undefined, '', '1', 'false'])(
    'allows production when verification is not turned off (value %j)',
    value => {
      expect(() =>
        assertTlsVerificationEnabled({
          NODE_ENV: 'production',
          NODE_TLS_REJECT_UNAUTHORIZED: value,
        })
      ).not.toThrow();
    }
  );

  it('reads process.env by default', () => {
    const before = { ...process.env };
    try {
      process.env['NODE_ENV'] = 'production';
      process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
      expect(() => assertTlsVerificationEnabled()).toThrow(
        InsecureTlsConfigError
      );
    } finally {
      for (const key of ['NODE_ENV', 'NODE_TLS_REJECT_UNAUTHORIZED']) {
        if (before[key] === undefined) delete process.env[key];
        else process.env[key] = before[key];
      }
    }
  });
});

describe('tlsVerificationDisabled()', () => {
  it('is true only for the value 0', () => {
    expect(tlsVerificationDisabled({ NODE_TLS_REJECT_UNAUTHORIZED: '0' })).toBe(
      true
    );
    expect(tlsVerificationDisabled({ NODE_TLS_REJECT_UNAUTHORIZED: '1' })).toBe(
      false
    );
    expect(tlsVerificationDisabled({})).toBe(false);
  });
});

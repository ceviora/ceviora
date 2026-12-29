/**
 * The whole-number settings that go through lib/config/int-env.ts, name by name: what each one returns for the inputs
 * that matter, which of them stay as they were, and which now differ for an unusable value. The two pool timeouts and
 * the three DB limits of the shared client are in tests/unit/db/prisma-pool-env.test.ts (they need the pg adapter mock).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The logger prints a warning through console.warn. (tests/setup.ts loads lib/prisma-client first, so the logger
// module cannot be mocked from here: the console is the seam.)
const warn = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/prisma', () => ({ prisma: {} }));
vi.mock('nodemailer', () => {
  const api = { createTransport: vi.fn(), getTestMessageUrl: vi.fn() };
  return { default: api, ...api };
});

import {
  passwordCheckConcurrency,
  passwordCheckConcurrencyProblem,
} from '@/app/lib/auth/password-check-budget';
import { webhookMaxConcurrency } from '@/app/lib/github/webhook-capacity';
import { ciCheckMaxConcurrency } from '@/app/lib/supply-chain/ci-check-capacity';
import { ciCheckStatementTimeoutMs } from '@/app/lib/supply-chain/check-service';
import { smtpTransportOptions } from '@/app/lib/services/email';
import { trustedProxyHops, trustedProxyHopsProblem } from '@/lib/client-ip';
import { socketLimits } from '@/lib/config/socket-limits';
import { msEnv } from '@/lib/prisma-client';

const SECRET = 'secret-looking-value';

/** Values that no reader takes: the first group is refused by the old readers too, the second only by the new one. */
const NOT_DIGITS = ['abc', '-1', '1.5', '1e3', '0x10', '10s', SECRET];

beforeEach(() => {
  // The once-per-name marker lives on globalThis: each case starts without it
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for('ceviora.intEnvProblems')
  ];
  warn.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(warn);
});
afterEach(() => vi.restoreAllMocks());

describe('unchanged: LOGIN_PASSWORD_CHECK_CONCURRENCY (1 to 64, default 8)', () => {
  const read = (value: string) =>
    passwordCheckConcurrency({ LOGIN_PASSWORD_CHECK_CONCURRENCY: value });

  it.each([
    ['1', 1],
    ['64', 64],
    [' 4 ', 4],
  ])('%j -> %i', (value, expected) => expect(read(value)).toBe(expected));

  it.each([...NOT_DIGITS, '0', '65', '+5', '9'.repeat(20)])(
    '%j -> 8 with a problem that names the variable',
    value => {
      expect(read(value)).toBe(8);
      expect(passwordCheckConcurrencyProblem(value)).toBe(
        'LOGIN_PASSWORD_CHECK_CONCURRENCY must be a whole number from 1 to 64 (got an invalid value; 8 is used)'
      );
    }
  );

  it('unset and empty are 8 without a problem', () => {
    expect(passwordCheckConcurrency({})).toBe(8);
    expect(passwordCheckConcurrencyProblem(undefined)).toBeNull();
    expect(passwordCheckConcurrencyProblem('  ')).toBeNull();
  });
});

describe('unchanged: TRUSTED_PROXY_HOPS (0 to 10, default 0)', () => {
  const read = (value: string) =>
    trustedProxyHops({ TRUSTED_PROXY_HOPS: value });

  it.each([
    ['0', 0],
    ['1', 1],
    ['10', 10],
    [' 2 ', 2],
  ])('%j -> %i', (value, expected) => expect(read(value)).toBe(expected));

  it.each(['11', '-1', '1.5', '1e1', '+1', '2 hops', SECRET])(
    '%j -> 0 (trust no proxy) with a problem',
    value => {
      expect(read(value)).toBe(0);
      expect(trustedProxyHopsProblem(value)).toBe(
        'TRUSTED_PROXY_HOPS must be a whole number from 0 to 10 (got an invalid value; 0 is used)'
      );
    }
  );

  it('unset and empty are 0 without a problem', () => {
    expect(trustedProxyHops({})).toBe(0);
    expect(trustedProxyHopsProblem('')).toBeNull();
    expect(trustedProxyHopsProblem(undefined)).toBeNull();
  });
});

describe('unchanged: the Socket.IO limits', () => {
  it('defaults', () => {
    expect(socketLimits({})).toEqual({
      windowMs: 60_000,
      maxRequests: 100,
      maxConnectionsPerUser: 5,
      problems: [],
    });
  });

  it('takes the ends of each range and refuses the values next to them with one problem each', () => {
    expect(
      socketLimits({
        WS_RATE_LIMIT_WINDOW: '1000',
        WS_RATE_LIMIT_MAX_REQUESTS: '100000',
        MAX_WS_CONNECTIONS_PER_USER: '1000',
      })
    ).toMatchObject({
      windowMs: 1000,
      maxRequests: 100_000,
      maxConnectionsPerUser: 1000,
      problems: [],
    });
    const refused = socketLimits({
      WS_RATE_LIMIT_WINDOW: '999',
      WS_RATE_LIMIT_MAX_REQUESTS: '100001',
      MAX_WS_CONNECTIONS_PER_USER: SECRET,
    });
    expect(refused).toMatchObject({
      windowMs: 60_000,
      maxRequests: 100,
      maxConnectionsPerUser: 5,
    });
    expect(refused.problems).toEqual([
      'WS_RATE_LIMIT_WINDOW must be a whole number from 1000 to 3600000 (got an invalid value; 60000 is used)',
      'WS_RATE_LIMIT_MAX_REQUESTS must be a whole number from 1 to 100000 (got an invalid value; 100 is used)',
      'MAX_WS_CONNECTIONS_PER_USER must be a whole number from 1 to 1000 (got an invalid value; 5 is used)',
    ]);
  });
});

describe('the two concurrency limits (1 or more, no maximum)', () => {
  it.each([
    [
      'CI_CHECK_MAX_CONCURRENCY',
      4,
      (v: string) => ciCheckMaxConcurrency({ CI_CHECK_MAX_CONCURRENCY: v }),
    ],
    [
      'GITHUB_WEBHOOK_MAX_CONCURRENCY',
      8,
      (v: string) =>
        webhookMaxConcurrency({ GITHUB_WEBHOOK_MAX_CONCURRENCY: v }),
    ],
  ] as const)(
    '%s keeps its values and its default (%i)',
    (_name, fallback, read) => {
      expect(read('2')).toBe(2);
      expect(read(' 300 ')).toBe(300);
      expect(read('700')).toBe(700);
      for (const bad of ['0', '-1', '1.5', '1e3', '2s', '9'.repeat(20)])
        expect(read(bad)).toBe(fallback);
    }
  );

  it.each([
    [
      'CI_CHECK_MAX_CONCURRENCY',
      (v: string) => ciCheckMaxConcurrency({ CI_CHECK_MAX_CONCURRENCY: v }),
    ],
    [
      'GITHUB_WEBHOOK_MAX_CONCURRENCY',
      (v: string) =>
        webhookMaxConcurrency({ GITHUB_WEBHOOK_MAX_CONCURRENCY: v }),
    ],
  ] as const)(
    '%s: an unusable value is no longer silent (one warning, without the value)',
    (name, read) => {
      read(SECRET);
      read(SECRET);
      read('0');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(name);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
    }
  );

  it('a valid or empty value does not warn', () => {
    ciCheckMaxConcurrency({ CI_CHECK_MAX_CONCURRENCY: '' });
    webhookMaxConcurrency({ GITHUB_WEBHOOK_MAX_CONCURRENCY: '3' });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('CI_CHECK_STATEMENT_TIMEOUT_MS (1 to 2147483647 ms, default 10 s, never above the API limit)', () => {
  const API_LIMIT = 15_000;
  const read = (value?: string) => {
    if (value === undefined) vi.stubEnv('CI_CHECK_STATEMENT_TIMEOUT_MS', '');
    else vi.stubEnv('CI_CHECK_STATEMENT_TIMEOUT_MS', value);
    try {
      return ciCheckStatementTimeoutMs(API_LIMIT);
    } finally {
      vi.unstubAllEnvs();
    }
  };

  it('is 10 s when unset or empty', () => {
    expect(read()).toBe(10_000);
    expect(read('')).toBe(10_000);
  });

  it.each([
    ['1', 1],
    ['99', 99],
    ['5000', 5000],
    ['15000', 15_000],
    ['60000', 15_000],
    ['2147483647', 15_000],
  ])('%s -> %i', (value, expected) => expect(read(value)).toBe(expected));

  it('0 is not accepted: it would become a 1 ms limit for every check, so the default is used', () => {
    expect(read('0')).toBe(10_000);
  });

  it.each(['10s', '1e3', '-1', '2147483648', '9'.repeat(20)])(
    '%j -> the default',
    value => expect(read(value)).toBe(10_000)
  );

  it('warns once per process for an unusable value, without the value', () => {
    read(SECRET);
    read(SECRET);
    read('0');
    expect(
      warn.mock.calls.filter(c => /CI_CHECK_STATEMENT/.test(String(c[0])))
    ).toHaveLength(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
  });
});

describe('CI_CHECK_STATEMENT_TIMEOUT_MS is capped by the limit that is passed in', () => {
  it('stays under the given limit, whatever the default of the API client is', () => {
    expect(ciCheckStatementTimeoutMs(5000, {})).toBe(5000);
    expect(
      ciCheckStatementTimeoutMs(5000, { CI_CHECK_STATEMENT_TIMEOUT_MS: '3000' })
    ).toBe(3000);
    expect(
      ciCheckStatementTimeoutMs(5000, { CI_CHECK_STATEMENT_TIMEOUT_MS: '9000' })
    ).toBe(5000);
  });
});

describe('SMTP_PORT (1 to 65535, default 587)', () => {
  const port = (value: string | undefined, nodeEnv = 'test') =>
    smtpTransportOptions({
      NODE_ENV: nodeEnv,
      SMTP_HOST: 'smtp.example.invalid',
      ...(value === undefined ? {} : { SMTP_PORT: value }),
    });

  it.each([
    ['25', 25],
    ['465', 465],
    ['587', 587],
    ['2525', 2525],
    ['65535', 65_535],
    ['1', 1],
    [' 2525 ', 2525],
  ])('%j -> %i', (value, expected) => expect(port(value).port).toBe(expected));

  it('unset and empty are 587', () => {
    expect(port(undefined).port).toBe(587);
    expect(port('').port).toBe(587);
  });

  it.each([
    '2525x',
    '465x',
    '25.5',
    '1e3',
    '-25',
    '99999',
    '65536',
    '0',
    'abc',
    ' 25 25 ',
    '9'.repeat(20),
  ])('%j -> 587, and in production STARTTLS is still required', value => {
    const production = port(value, 'production');
    expect(production.port).toBe(587);
    expect(production.secure).toBe(false);
    expect(production.requireTLS).toBe(true);
  });

  it('465 stays implicit TLS and 465x does not become it', () => {
    expect(port('465', 'production')).toMatchObject({
      port: 465,
      secure: true,
      requireTLS: false,
    });
    expect(port('465x', 'production')).toMatchObject({
      port: 587,
      secure: false,
    });
  });

  it('whitespace only is 587 without a warning; an unusable value warns once without the value', () => {
    port('   ');
    expect(warn).not.toHaveBeenCalled();
    port(SECRET);
    port(SECRET);
    expect(
      warn.mock.calls.filter(c => /SMTP_PORT/.test(String(c[0])))
    ).toHaveLength(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
  });
});

describe('msEnv (0 to 2147483647 ms, the fallback of the caller)', () => {
  const read = (name: string, value: string | undefined, fallback = 4321) => {
    if (value !== undefined) vi.stubEnv(name, value);
    try {
      return msEnv(name, fallback);
    } finally {
      vi.unstubAllEnvs();
    }
  };

  it('keeps 0 and the maximum and the values between', () => {
    expect(read('TEST_MS_A', '0')).toBe(0);
    expect(read('TEST_MS_A', '2147483647')).toBe(2_147_483_647);
    expect(read('TEST_MS_A', ' 30000 ')).toBe(30_000);
  });

  it('unset and empty are the fallback without a warning', () => {
    expect(read('TEST_MS_B', undefined)).toBe(4321);
    expect(read('TEST_MS_B', '')).toBe(4321);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['30s', '1e5', '-1', '1.5', '2147483648', SECRET])(
    '%j -> the fallback',
    value => expect(read('TEST_MS_C', value)).toBe(4321)
  );

  it('warns once per name (it was every call), and the warning does not hold the value that was given', () => {
    read('TEST_MS_D', SECRET);
    read('TEST_MS_D', SECRET);
    read('TEST_MS_D', '2147483648');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('TEST_MS_D');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
  });
});

describe('GITHUB_APP_POLL_INTERVAL_MS (60000 to 86400000, default 0)', () => {
  const read = async (value: string | undefined) => {
    const { githubAppPollIntervalMs } =
      await import('@/app/workers/github-app-sync-worker');
    return githubAppPollIntervalMs(
      value === undefined ? {} : { GITHUB_APP_POLL_INTERVAL_MS: value }
    );
  };

  it.each([
    ['60000', 60_000],
    ['86400000', 86_400_000],
    [' 120000 ', 120_000],
  ])('%j is %i, without a warning', async (value, expected) => {
    expect(await read(value)).toBe(expected);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([undefined, '', '  '])(
    'unset or blank (%j) is off, without a warning',
    async value => {
      expect(await read(value)).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    }
  );

  it.each(['59999', '86400001', '60s', '1e5', '-1'])(
    '%j is off, with one warning',
    async value => {
      expect(await read(value)).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        'GITHUB_APP_POLL_INTERVAL_MS'
      );
    }
  );

  it('0 is off too, and is warned about (stop it by leaving it unset)', async () => {
    expect(await read('0')).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('warns once per process and does not hold the value that was given', async () => {
    await read(SECRET);
    await read(SECRET);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
  });
});

describe('GITHUB_APP_POLL_INTERVAL_MS from the process environment (how the worker calls it)', () => {
  const name = 'GITHUB_APP_POLL_INTERVAL_MS';
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env[name];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  });

  it('reads process.env when no environment is passed', async () => {
    const { githubAppPollIntervalMs } =
      await import('@/app/workers/github-app-sync-worker');
    process.env[name] = '120000';
    expect(githubAppPollIntervalMs()).toBe(120_000);
    delete process.env[name];
    expect(githubAppPollIntervalMs()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });
});

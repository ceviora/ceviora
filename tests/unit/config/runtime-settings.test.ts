/** The Socket.IO CORS origin follows the app URL, and a production start says (by name only) what is missing */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  productionSettingsProblem,
  socketCorsOrigin,
} from '@/lib/config/app-url';
import { msEnv } from '@/lib/prisma-client';
import { socketLimits } from '@/lib/config/socket-limits';

afterEach(() => {
  vi.unstubAllEnvs();
});

const env = (values: Record<string, string>) => {
  for (const [k, v] of Object.entries(values)) vi.stubEnv(k, v);
};

describe('socketCorsOrigin', () => {
  it('is the origin of APP_URL, without a path', () => {
    env({
      NODE_ENV: 'production',
      NEXT_PUBLIC_APP_URL: '',
      APP_URL: 'https://app.example.test/base/',
    });
    expect(socketCorsOrigin(33000)).toBe('https://app.example.test');
  });

  it('reads NEXT_PUBLIC_APP_URL before APP_URL, like the links in mails', () => {
    env({
      NODE_ENV: 'production',
      NEXT_PUBLIC_APP_URL: 'https://a.example.test',
      APP_URL: 'https://b.example.test',
    });
    expect(socketCorsOrigin(33000)).toBe('https://a.example.test');
  });

  it.each(['', 'localhost:33000', 'javascript:alert(1)', 'https://u:p@x.test'])(
    'falls back to the local address for %j',
    value => {
      env({
        NODE_ENV: 'production',
        NEXT_PUBLIC_APP_URL: '',
        APP_URL: value,
      });
      expect(socketCorsOrigin(33000)).toBe('http://localhost:33000');
    }
  );

  it('does not take http in production (the same rule as the links)', () => {
    env({
      NODE_ENV: 'production',
      NEXT_PUBLIC_APP_URL: '',
      APP_URL: 'http://app.example.test',
    });
    expect(socketCorsOrigin(33000)).toBe('http://localhost:33000');
  });
});

describe('productionSettingsProblem', () => {
  it('is null outside production', () => {
    env({ NODE_ENV: 'development', NEXT_PUBLIC_APP_URL: '', APP_URL: '' });
    expect(productionSettingsProblem('worker')).toBeNull();
  });

  it('is null in production when the app URL and SMTP_HOST are set', () => {
    env({
      NODE_ENV: 'production',
      NEXT_PUBLIC_APP_URL: '',
      APP_URL: 'https://app.example.test',
      SMTP_HOST: 'smtp.example.test',
    });
    expect(productionSettingsProblem('worker')).toBeNull();
  });

  it('names both when both are missing', () => {
    env({
      NODE_ENV: 'production',
      NEXT_PUBLIC_APP_URL: '',
      APP_URL: '',
      SMTP_HOST: '',
    });
    const line = productionSettingsProblem('worker');
    expect(line).toContain('APP_URL');
    expect(line).toContain('SMTP_HOST');
    expect(line).not.toContain('\n');
  });

  it('names only SMTP_HOST when the URL is fine, and only APP_URL when SMTP_HOST is fine', () => {
    env({
      NODE_ENV: 'production',
      NEXT_PUBLIC_APP_URL: '',
      APP_URL: 'https://app.example.test',
      SMTP_HOST: '',
    });
    expect(productionSettingsProblem('worker')).not.toContain('APP_URL');
    expect(productionSettingsProblem('worker')).toContain('SMTP_HOST');
    env({ APP_URL: 'http://app.example.test', SMTP_HOST: 'smtp.example.test' });
    expect(productionSettingsProblem('worker')).toContain('APP_URL');
    expect(productionSettingsProblem('worker')).not.toContain('SMTP_HOST');
  });

  it('never prints a value', () => {
    env({
      NODE_ENV: 'production',
      NEXT_PUBLIC_APP_URL: '',
      APP_URL: 'http://secret-host.example.test',
      SMTP_HOST: '',
    });
    expect(productionSettingsProblem('worker')).not.toContain('secret-host');
  });
});

/**
 * docker-compose.yml passes the numeric settings as an empty string when .env has none, so an empty value must mean
 * "not set" to every reader of them. (TRUSTED_PROXY_HOPS and the audit log periods have their own tests.)
 */
describe('numeric settings that compose passes empty', () => {
  it.each([
    'DATABASE_STATEMENT_TIMEOUT_MS',
    'DATABASE_IDLE_TX_TIMEOUT_MS',
    'DATABASE_API_STATEMENT_TIMEOUT_MS',
    'DATABASE_LOCK_TIMEOUT_MS',
  ])('%s empty is the fallback', name => {
    vi.stubEnv(name, '');
    expect(msEnv(name, 4321)).toBe(4321);
  });
});

describe('productionSettingsProblem and the unified limiter', () => {
  const production = (value: string | undefined) => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
    vi.stubEnv('APP_URL', 'https://app.example.test');
    vi.stubEnv('SMTP_HOST', 'smtp.example.test');
    if (value === undefined) delete process.env['UNIFIED_RATE_LIMITING'];
    else vi.stubEnv('UNIFIED_RATE_LIMITING', value);
  };

  it.each([undefined, '', 'false', 'TRUE', '1'])(
    'the web process names UNIFIED_RATE_LIMITING when it is %j',
    value => {
      production(value);
      const line = productionSettingsProblem('web');
      expect(line).toContain('UNIFIED_RATE_LIMITING');
      expect(line).toContain('GitHub webhook limit');
    }
  );

  it('the web process says nothing when it is exactly true', () => {
    production('true');
    expect(productionSettingsProblem('web')).toBeNull();
  });

  it.each([undefined, '', 'false', 'true'])(
    'the worker never names it (%j)',
    value => {
      production(value);
      expect(productionSettingsProblem('worker')).toBeNull();
    }
  );

  it('says nothing outside production', () => {
    production(undefined);
    vi.stubEnv('NODE_ENV', 'development');
    expect(productionSettingsProblem('web')).toBeNull();
  });

  it('is called with its role by server.ts and worker.ts', () => {
    const read = (f: string) =>
      readFileSync(resolve(__dirname, '../../..', f), 'utf8');
    expect(read('server.ts')).toContain("productionSettingsProblem('web')");
    expect(read('server.ts')).toContain('socketCorsOrigin(port)');
    expect(read('worker.ts')).toContain("productionSettingsProblem('worker')");
  });
});

describe('socketLimits', () => {
  const names = [
    ['WS_RATE_LIMIT_WINDOW', 'windowMs', 60_000, 1000, 3_600_000],
    ['WS_RATE_LIMIT_MAX_REQUESTS', 'maxRequests', 100, 1, 100_000],
    ['MAX_WS_CONNECTIONS_PER_USER', 'maxConnectionsPerUser', 5, 1, 1000],
  ] as const;

  it('uses the defaults when nothing is set', () => {
    expect(socketLimits({})).toEqual({
      windowMs: 60_000,
      maxRequests: 100,
      maxConnectionsPerUser: 5,
      problems: [],
    });
  });

  describe.each(names)('%s', (name, key, fallback, min, max) => {
    it.each([undefined, '', '  '])('%j is the default, no problem', value => {
      const limits = socketLimits({ [name]: value });
      expect(limits[key]).toBe(fallback);
      expect(limits.problems).toEqual([]);
    });

    it.each(['abc', '0', '-1', '1OO', '60s', '1e3', '1.5', `${max + 1}`])(
      '%j falls back to the default and is reported by name only',
      value => {
        const limits = socketLimits({ [name]: value });
        expect(limits[key]).toBe(fallback);
        expect(limits.problems).toHaveLength(1);
        expect(limits.problems[0]).toContain(name);
        expect(limits.problems[0]).not.toContain(`"${value}"`);
        expect(limits.problems[0]).not.toContain(`'${value}'`);
      }
    );

    it('takes a value inside its range, trimmed, with no problem', () => {
      const limits = socketLimits({ [name]: ` ${max} ` });
      expect(limits[key]).toBe(max);
      expect(limits.problems).toEqual([]);
      expect(socketLimits({ [name]: String(min) })[key]).toBe(min);
    });
  });

  it('does not repeat the input in the problem text', () => {
    const limits = socketLimits({
      WS_RATE_LIMIT_WINDOW: 'secret-looking-value',
    });
    expect(limits.problems.join(' ')).not.toContain('secret-looking-value');
  });

  it('server.ts reads the three limits through socketLimits, not parseInt of the environment', () => {
    const source = readFileSync(
      resolve(__dirname, '../../../server.ts'),
      'utf8'
    );
    expect(source).not.toMatch(
      /parseInt\(\s*process\.env\[\s*'(WS_RATE_LIMIT_[A-Z_]+|MAX_WS_CONNECTIONS_PER_USER)'/
    );
    expect(source).toContain('socketLimits()');
  });
});

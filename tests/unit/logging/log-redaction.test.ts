import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import winston from 'winston';
import {
  REDACTED,
  isSensitiveKey,
  redact,
  redactString,
} from '@/app/lib/monitoring/log-redaction';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';
import { Logger as ApiLogger } from '@/app/api/_lib/logger';
import appLogger, { logError, logInfo } from '@/app/lib/logger';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

// Fake values only. Each must be absent from every log line below.
const fake = (label: string) => `${label}-not-real-0123`;
const PASSWORD = fake('hunter2');
const HASH = '$argon2id$v=19$m=65536,t=3,p=4$fakesalt$fakehash';
const API_KEY = fake('sk_live_abcdef');
const COOKIE = 'access_token=fakecookievalue123';
const JWT =
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlLXVzZXIifQ.ZmFrZS1zaWduYXR1cmUtbm90LXJlYWw'; // ceviora-credentials-ignore (fixture)
const DB_PASSWORD = fake('dbpass');
const SECRETS = [
  PASSWORD,
  HASH,
  API_KEY,
  'fakecookievalue123',
  JWT,
  DB_PASSWORD,
];

function expectNoSecret(text: string) {
  for (const secret of SECRETS) expect(text).not.toContain(secret);
}

const sensitivePayload = () => ({
  userId: 'user-1',
  password: PASSWORD,
  passwordHash: HASH,
  apiKey: API_KEY,
  headers: {
    authorization: `Bearer ${JWT}`,
    cookie: COOKIE,
    'x-api-key': API_KEY,
  },
  nested: [{ refreshToken: JWT }],
});

describe('isSensitiveKey', () => {
  it.each([
    'password',
    'passwordHash',
    'password_hash',
    'apiKey',
    'api_key',
    'X-API-Key',
    'authorization',
    'Proxy-Authorization',
    'cookie',
    'set-cookie',
    'accessToken',
    'refresh_token',
    'jwtSecret',
    'privateKey',
    'credentials',
    'databaseUrl',
    'mfaCode',
    'sessionId',
    'secretKey',
    'secretAccessKey',
    'encryptionKey',
    'signingKey',
    'privateKeyPem',
    'tokens',
  ])('masks %s', key => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each(['tokenType', 'maxTokens', 'passwordPolicy', 'userId', 'status'])(
    'keeps %s',
    key => {
      expect(isSensitiveKey(key)).toBe(false);
    }
  );
});

describe('redact', () => {
  it('masks secrets at any depth, including the keys the old list missed (passwordHash, apiKey, authorization, cookie)', () => {
    const out = redact(sensitivePayload()) as any;
    expect(out.userId).toBe('user-1');
    expect(out.password).toBe(REDACTED);
    expect(out.passwordHash).toBe(REDACTED);
    expect(out.apiKey).toBe(REDACTED);
    expect(out.headers).toEqual({
      authorization: REDACTED,
      cookie: REDACTED,
      'x-api-key': REDACTED,
    });
    expect(out.nested[0].refreshToken).toBe(REDACTED);
    expectNoSecret(JSON.stringify(out));
  });

  it('keeps flags under a sensitive key but masks numbers', () => {
    expect(redact({ hasPassword: true, password: null, otp: 123456 })).toEqual({
      hasPassword: true,
      password: null,
      otp: REDACTED,
    });
  });

  it('masks the message and stack of an Error nested in the context', () => {
    const error = new Error(
      `connect failed: postgresql://ceviora:${DB_PASSWORD}@db:5432/app`
    );
    const out = redact({ error }) as any;
    expect(out.error.name).toBe('Error');
    expect(out.error.message).toContain(
      'postgresql://ceviora:[REDACTED]@db:5432/app'
    );
    expectNoSecret(JSON.stringify(out));
  });

  it('masks Headers objects', () => {
    const headers = new Headers({
      Authorization: `Bearer ${JWT}`,
      Cookie: COOKIE,
      Accept: 'application/json',
    });
    expect(redact({ headers })).toEqual({
      headers: {
        accept: 'application/json',
        authorization: REDACTED,
        cookie: REDACTED,
      },
    });
  });

  it('marks cycles, but writes an object that is only referenced twice both times', () => {
    const shared = { a: 1 };
    const cyclic: any = { shared, again: shared };
    cyclic.self = cyclic;
    expect(redact(cyclic)).toEqual({
      shared: { a: 1 },
      again: { a: 1 },
      self: '[Circular]',
    });
  });

  it('keeps dates and stops at a depth limit', () => {
    let deep: any = { leaf: true };
    for (let i = 0; i < 20; i++) deep = { child: deep };
    expect(JSON.stringify(redact(deep))).toContain('[Truncated]');
    expect(redact({ at: new Date('2026-11-12T00:00:00Z') })).toEqual({
      at: '2026-11-12T00:00:00.000Z',
    });
  });
});

describe('redact: values that are not plain objects', () => {
  it('keeps the own fields and the cause of an error (Prisma code / meta)', () => {
    const error = Object.assign(new Error('Unique constraint failed'), {
      code: 'P2002',
      meta: { target: ['email'] },
      cause: new Error(`dial redis://:${DB_PASSWORD}@cache:6379`),
    });
    const out = redact({ error }) as any;
    expect(out.error.code).toBe('P2002');
    expect(out.error.meta).toEqual({ target: ['email'] });
    expect(out.error.cause.message).toContain('redis://:[REDACTED]@cache:6379');
    expectNoSecret(JSON.stringify(out));
  });

  it('writes URL, Map, Set, binary and toJSON values in a readable form', () => {
    const out = redact({
      url: new URL(
        `https://user:${DB_PASSWORD}@example.org/a?api_key=${API_KEY}`
      ),
      map: new Map<string, unknown>([
        ['region', 'eu'],
        ['apiKey', API_KEY],
      ]),
      set: new Set(['a', 'b']),
      buffer: Buffer.alloc(1024 * 1024),
      decimal: { toJSON: () => '12.50' },
    }) as any;
    expect(out.url).toBe(
      'https://user:[REDACTED]@example.org/a?api_key=[REDACTED]'
    );
    expect(out.map).toEqual({ region: 'eu', apiKey: REDACTED });
    expect(out.set).toEqual(['a', 'b']);
    expect(out.buffer).toBe('[Binary 1048576 bytes]');
    expect(out.decimal).toBe('12.50');
  });

  it('caps large arrays', () => {
    const out = redact({
      list: Array.from({ length: 1000 }, (_, i) => i),
    }) as any;
    expect(out.list).toHaveLength(101);
    expect(out.list[100]).toBe('[+900 more]');
  });

  it('never throws, even when a getter does', () => {
    const hostile = {
      get boom(): string {
        throw new Error('getter');
      },
    };
    expect(redact(hostile)).toBe('[Unloggable]');
  });
});

describe('redactString: run time stays linear', () => {
  it.each([
    ['a long run of word characters', 'a'.repeat(200_000)],
    [
      'an @ between two long runs',
      `${'a'.repeat(100_000)}@${'a'.repeat(100_000)}`,
    ],
    ['a repeated key name', 'token'.repeat(40_000)],
    ['long digits', '1'.repeat(200_000)],
    [
      'a long URL-like text',
      `x://${'a'.repeat(100_000)}:${'b'.repeat(100_000)}`,
    ],
  ])('%s', (_label, input) => {
    const started = process.threadCpuUsage();
    const out = redactString(input);
    expect(cpuMsSince(started)).toBeLessThan(100);
    expect(out).toContain('[TRUNCATED');
  });

  it.each([
    ['word characters', 'a'.repeat(16_000)],
    ['an @ in the middle', `${'a'.repeat(8_000)}@${'a'.repeat(8_000)}`],
    ['key names', 'token'.repeat(3_200)],
  ])('checks a 16 KB string of %s quickly', (_label, input) => {
    const started = process.threadCpuUsage();
    redactString(input);
    expect(cpuMsSince(started)).toBeLessThan(50);
  });
});

describe('redactString', () => {
  it.each([
    [`Authorization: Bearer ${JWT}`, 'Authorization: [REDACTED]'],
    [`sent Bearer ${JWT}`, 'sent Bearer [REDACTED]'],
    [`token ${JWT} rejected`, '[JWT_REDACTED]'],
    [
      `redis://default:${DB_PASSWORD}@cache:6379`,
      'redis://default:[REDACTED]@cache:6379',
    ],
    [
      `GET /reset?email_token=abc123def&next=/`,
      'email_token=[REDACTED]&next=/',
    ],
    [
      `{"password":"${PASSWORD}","user":"a"}`,
      '"password":[REDACTED],"user":"a"',
    ],
    [`api_key=${API_KEY}`, 'api_key=[REDACTED]'],
    [`redis://:${DB_PASSWORD}@cache:6379`, 'redis://:[REDACTED]@cache:6379'],
    [`postgres://u:${DB_PASSWORD}@x@db/app`, 'postgres://u:[REDACTED]@db/app'],
    [
      `AWS_SECRET_ACCESS_KEY=${API_KEY} secretKey: ${API_KEY}`,
      'AWS_SECRET_ACCESS_KEY=[REDACTED] secretKey: [REDACTED]',
    ],
    [
      `{"privateKey":"${API_KEY}","credentials":"${API_KEY}"}`,
      '"privateKey":[REDACTED],"credentials":[REDACTED]',
    ],
    [
      JSON.stringify({ body: JSON.stringify({ password: PASSWORD }) }),
      '[REDACTED]',
    ],
    [`Authorization: Token ${API_KEY}`, 'Authorization: [REDACTED]'],
    [`Cookie: sid=${API_KEY}; theme=dark`, 'Cookie: [REDACTED]'],
    [
      `-----BEGIN RSA PRIVATE KEY-----\n${API_KEY}\n-----END RSA PRIVATE KEY-----`,
      '[PEM_REDACTED]',
    ],
    [
      `https://bucket.s3/x?X-Amz-Credential=${API_KEY}&X-Amz-Signature=${API_KEY}`,
      'X-Amz-Signature=[REDACTED]',
    ],
    ['card 4111 1111 1111 1111 used', 'card [PII_REDACTED] used'],
    ['ssn 123-45-6789', 'ssn [PII_REDACTED]'],
    ['login failed for alice@example.com', '[EMAIL_REDACTED]'],
  ])('masks %s', (input, expected) => {
    const out = redactString(input);
    expect(out).toContain(expected);
    expectNoSecret(out);
  });

  it.each([
    'processed 42 items in 120ms (tokenType=access)',
    'job 1731400000000 done, fetched 123456789 bytes',
    'Using basic configuration file',
    'CVE-2024-12345 matches cpe:2.3:a:vendor:product:1.0',
  ])('leaves ordinary text alone: %s', text => {
    expect(redactString(text)).toBe(text);
  });
});

describe('loggers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const captureConsole = () => {
    const lines: string[] = [];
    for (const method of ['debug', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    }
    return lines;
  };

  it('IsomorphicLogger masks the context, the message and the error', () => {
    const lines = captureConsole();
    const logger = new IsomorphicLogger({ component: 'test' });
    logger.error(
      `login with Bearer ${JWT}`,
      sensitivePayload(),
      new Error(`bad credentials: password=${PASSWORD}`)
    );
    logger.info('payload', { metadata: sensitivePayload() });
    logger.info({
      privateKey: API_KEY,
      otp: PASSWORD,
      dsn: `postgres://a:${DB_PASSWORD}@db/x`,
    });
    const cyclic: any = { password: PASSWORD };
    cyclic.self = cyclic;
    expect(() => logger.warn(cyclic)).not.toThrow();
    expect(lines.length).toBe(4);
    expectNoSecret(lines.join('\n'));
  });

  it.each(['development', 'production'])(
    'the API logger masks the context and the error (%s)',
    env => {
      vi.stubEnv('NODE_ENV', env);
      const lines = captureConsole();
      const logger = new ApiLogger();
      logger.error(
        'request failed',
        sensitivePayload(),
        new Error(`upstream said api_key=${API_KEY}`)
      );
      logger.warn(`retry with ${COOKIE}`, sensitivePayload());
      expect(lines.length).toBe(2);
      expectNoSecret(lines.join('\n'));
    }
  );

  it('the API logger keeps the error message in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const lines = captureConsole();
    new ApiLogger().error('request failed', new Error('database unavailable'));
    expect(JSON.parse(lines[0]).error).toEqual({
      name: 'Error',
      message: 'database unavailable',
    });
  });

  it('the winston logger masks records, including those written through the default export', () => {
    const chunks: string[] = [];
    const transport = new winston.transports.Stream({
      stream: new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk.toString());
          callback();
        },
      }),
    });
    appLogger.add(transport);
    try {
      appLogger.error('direct', sensitivePayload());
      appLogger.warn(
        `connect to postgresql://app:${DB_PASSWORD}@db/app failed`
      );
      logInfo('wrapped', { metadata: sensitivePayload() });
      logError('wrapped error', new Error(`token ${JWT} expired`));
    } finally {
      appLogger.remove(transport);
    }
    expect(chunks.length).toBe(4);
    expectNoSecret(chunks.join('\n'));
    expect(chunks.join('\n')).toContain('user-1');
  });
});

describe('OAuth callback query', () => {
  it('masks code and state in a logged URL', () => {
    const out = redactString(
      '/api/github/install/callback?code=abc&state=xyz&installation_id=5'
    );
    expect(out).not.toContain('abc');
    expect(out).not.toContain('xyz');
    expect(out).toContain('installation_id=5');
    expect(redactString('/x?a=1&state=zzz#frag')).toBe(
      `/x?a=1&state=${REDACTED}#frag`
    );
  });
});

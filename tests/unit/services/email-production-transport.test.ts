/**
 * What EmailService really hands to nodemailer in production: STARTTLS is required on a port other than 465, so the
 * production branch cannot lose `requireTLS` without this failing (smtpTransportOptions has its own tests).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sendMail = vi.fn(async () => ({ messageId: 'msg-1' }));
const createTransport = vi.fn((_options: unknown) => ({ sendMail }));

vi.mock('nodemailer', () => {
  const api = {
    createTransport,
    createTestAccount: vi.fn(),
    getTestMessageUrl: vi.fn(() => false),
  };
  return { default: api, ...api };
});
vi.mock('@/app/lib/prisma', () => ({ prisma: {} }));

const SMTP_KEYS = [
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_PASS',
  'EMAIL_DEV_TRANSPORT',
];

async function send() {
  const { EmailService } = await import('@/app/lib/services/email');
  return EmailService.sendEmail({
    to: 'a@example.invalid',
    subject: 'S',
    html: '<p>Hi</p>',
  });
}

describe('EmailService in production', () => {
  beforeEach(() => {
    vi.resetModules();
    createTransport.mockClear();
    for (const key of SMTP_KEYS) delete process.env[key];
    (globalThis as { logger?: unknown }).logger ??= {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const key of SMTP_KEYS) delete process.env[key];
  });

  it('requires STARTTLS on port 587', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SMTP_HOST', 'smtp.example.invalid');
    vi.stubEnv('SMTP_PORT', '587');

    expect((await send()).success).toBe(true);

    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ port: 587, secure: false, requireTLS: true })
    );
  });

  it('requires STARTTLS on the default port', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SMTP_HOST', 'smtp.example.invalid');

    await send();

    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ port: 587, requireTLS: true })
    );
  });

  it('uses implicit TLS on 465 and so needs no STARTTLS', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SMTP_HOST', 'smtp.example.invalid');
    vi.stubEnv('SMTP_PORT', '465');

    await send();

    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ port: 465, secure: true, requireTLS: false })
    );
  });
});

describe('EmailService in production never opts out of TLS', () => {
  beforeEach(() => {
    vi.resetModules();
    createTransport.mockClear();
    for (const key of SMTP_KEYS) delete process.env[key];
    (globalThis as { logger?: unknown }).logger ??= {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const key of SMTP_KEYS) delete process.env[key];
  });

  // In production either requireTLS or secure is always on, so with nodemailer 10.4 these options have no effect. The
  // key set is pinned as defence in depth: if requireTLS were dropped or the dependency changed, a TLS opt-out
  // (ignoreTLS, opportunisticTLS, a tls block that weakens verification) must not get in unnoticed.
  it.each([
    ['port 587', { SMTP_PORT: '587' }],
    ['the default port', {}],
    ['port 465', { SMTP_PORT: '465' }],
    ['SMTP_SECURE=true', { SMTP_SECURE: 'true' }],
    ['credentials', { SMTP_USER: 'user', SMTP_PASS: 'a-throwaway-value' }],
  ] as const)(
    'passes no ignoreTLS, no opportunisticTLS and no disabled certificate check with %s',
    async (_label, extra) => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('SMTP_HOST', 'smtp.example.invalid');
      for (const [key, value] of Object.entries(extra)) vi.stubEnv(key, value);

      expect((await send()).success).toBe(true);

      expect(createTransport).toHaveBeenCalledTimes(1);
      const options = createTransport.mock.calls[0]![0] as Record<
        string,
        unknown
      >;
      expect(Object.keys(options).sort()).toEqual([
        'auth',
        'connectionTimeout',
        'greetingTimeout',
        'host',
        'port',
        'requireTLS',
        'secure',
        'socketTimeout',
      ]);
      expect(options).not.toHaveProperty('ignoreTLS');
      expect(options).not.toHaveProperty('opportunisticTLS');
      const tls = options['tls'] as
        { rejectUnauthorized?: unknown } | undefined;
      expect(tls?.rejectUnauthorized).not.toBe(false);
    }
  );
});

describe('the env names the mail transport options read', () => {
  // The key allow-list above pins only the keys that the tested env combinations produce. An option added behind an
  // env name that no case sets (a spread such as `...(env['X'] === 'true' ? { tls: ... } : {})`) would pass it. So
  // this describe fixes which env names are read at all, with a recording env, for both a production and a
  // development-like env.
  const ALLOWED_ENV_NAMES = [
    'NODE_ENV',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_SECURE',
    'SMTP_USER',
    'SMTP_PASS',
  ];

  /** An env that records every name asked of it: read, tested for, described or enumerated. */
  function recordingEnv(values: Record<string, string | undefined>) {
    const read = new Set<string>();
    const note = (key: string | symbol) => read.add(String(key));
    const env = new Proxy(values, {
      get(target, key) {
        note(key);
        return Reflect.get(target, key) as unknown;
      },
      has(target, key) {
        note(key);
        return Reflect.has(target, key);
      },
      getOwnPropertyDescriptor(target, key) {
        note(key);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      ownKeys(target) {
        read.add('<enumerated>');
        return Reflect.ownKeys(target);
      },
    }) as NodeJS.ProcessEnv;
    return { env, read };
  }

  async function readNames(values: Record<string, string>) {
    const { smtpTransportOptions } = await import('@/app/lib/services/email');
    const { env, read } = recordingEnv(values);
    smtpTransportOptions(env);
    return [...read].sort();
  }

  it.each([
    ['production, port 587', { NODE_ENV: 'production', SMTP_PORT: '587' }],
    ['production, port 465', { NODE_ENV: 'production', SMTP_PORT: '465' }],
    [
      'production, SMTP_SECURE',
      { NODE_ENV: 'production', SMTP_SECURE: 'true' },
    ],
    [
      'production, credentials',
      { NODE_ENV: 'production', SMTP_USER: 'user', SMTP_PASS: 'a-throwaway' },
    ],
    ['development, nothing else', { NODE_ENV: 'development' }],
    [
      'development, credentials and port',
      {
        NODE_ENV: 'development',
        SMTP_PORT: '1025',
        SMTP_USER: 'user',
        SMTP_PASS: 'a-throwaway',
      },
    ],
    ['test', { NODE_ENV: 'test', SMTP_HOST: 'smtp.example.invalid' }],
  ] as const)('reads only the allowed names: %s', async (_label, values) => {
    const names = await readNames({
      SMTP_HOST: 'smtp.example.invalid',
      ...values,
    });
    const outside = names.filter(n => !ALLOWED_ENV_NAMES.includes(n));
    expect(outside).toEqual([]);
  });

  it('reads only the allowed names on the production send path (EmailService.sendEmail)', async () => {
    // The send path also reads EMAIL_FROM; everything else it asks process.env for is outside the allow-list.
    const allowed = [...ALLOWED_ENV_NAMES, 'EMAIL_FROM'];
    vi.resetModules();
    createTransport.mockClear();
    const { EmailService } = await import('@/app/lib/services/email');
    const { env, read } = recordingEnv({
      ...process.env,
      NODE_ENV: 'production',
      SMTP_HOST: 'smtp.example.invalid',
      SMTP_USER: 'user',
      SMTP_PASS: 'a-throwaway',
    });
    const original = process.env;
    let result;
    process.env = env;
    try {
      result = await EmailService.sendEmail({
        to: 'a@example.invalid',
        subject: 'S',
        html: '<p>Hi</p>',
      });
    } finally {
      process.env = original;
    }
    expect(result.success).toBe(true);
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect([...read].filter(n => !allowed.includes(n)).sort()).toEqual([]);
  });
});

describe('the process.env reads in the mail service source', () => {
  // A read at module load (`const X = process.env['SMTP_TLS_INSECURE'] === 'true'` above the class) happens before
  // any case here swaps process.env, so the recording cases cannot see it. The source is read for the names instead.
  const ALLOWED = [
    'NODE_ENV',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_SECURE',
    'SMTP_USER',
    'SMTP_PASS',
    'EMAIL_FROM',
    // read only on the non-production branch (the Ethereal opt-in)
    'EMAIL_DEV_TRANSPORT',
  ];
  // The one reference without a name is the default of the `env` parameter of smtpTransportOptions, whose reads are
  // recorded by the cases above.
  const DEFAULT_PARAMETER = 'env: NodeJS.ProcessEnv = process.env';

  async function references() {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const source = readFileSync(
      resolve(__dirname, '../../../app/lib/services/email.ts'),
      'utf8'
    ).replace(DEFAULT_PARAMETER, '');
    const names: string[] = [];
    let unnamed = 0;
    const re =
      /process\.env(?![\w$])(?:\s*\.\s*([A-Za-z_$][\w$]*)|\s*\[\s*(['"])([^'"]+)\2\s*\])?/g;
    for (const m of source.matchAll(re)) {
      const name = m[1] ?? m[3];
      if (name === undefined) unnamed += 1;
      else names.push(name);
    }
    return { names, unnamed };
  }

  it('reads only the allowed names', async () => {
    const { names } = await references();
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter(n => !ALLOWED.includes(n))).toEqual([]);
  });

  it('has no reference to process.env without a name', async () => {
    expect((await references()).unnamed).toBe(0);
  });
});

describe('the mail settings read while the mail service loads', () => {
  const realEnv = process.env;
  // Every name read from process.env while the service (and what it imports) loads, measured on this commit. A new
  // name here means a module reads a setting at import time: look at it before adding it to this list.
  const ALLOWED_ON_IMPORT: string[] = ['WATCH_REPORT_DEPENDENCIES'];
  const ENUMERATED = '<enumerated>';

  /** A process.env stand-in that records every way of reading it: get, has, descriptor and key listing. */
  function recorder(target: NodeJS.ProcessEnv) {
    const names: string[] = [];
    const note = (key: string | symbol) => {
      if (typeof key === 'string') names.push(key);
    };
    const proxy = new Proxy(target, {
      get(t, key, receiver) {
        note(key);
        return Reflect.get(t, key, receiver);
      },
      has(t, key) {
        note(key);
        return Reflect.has(t, key);
      },
      getOwnPropertyDescriptor(t, key) {
        note(key);
        return Reflect.getOwnPropertyDescriptor(t, key);
      },
      ownKeys(t) {
        names.push(ENUMERATED);
        return Reflect.ownKeys(t);
      },
    });
    return { proxy, names };
  }

  async function namesReadOnImport(): Promise<string[]> {
    const { proxy, names } = recorder(realEnv);
    process.env = proxy;
    try {
      vi.resetModules();
      await import('@/app/lib/services/email');
    } finally {
      process.env = realEnv;
    }
    return names;
  }

  it('reads only the allowed names from process.env on import, and never lists it', async () => {
    const names = await namesReadOnImport();
    expect(names.filter(n => !ALLOWED_ON_IMPORT.includes(n))).toEqual([]);
  });

  it('puts process.env back after the import', async () => {
    await namesReadOnImport();
    expect(process.env).toBe(realEnv);
  });

  describe('the recorder sees every way of reading process.env', () => {
    it('a property read', () => {
      const { proxy, names } = recorder({});
      void proxy['SMTP_TLS_INSECURE'];
      expect(names).toEqual(['SMTP_TLS_INSECURE']);
    });
    it('an in check', () => {
      const { proxy, names } = recorder({});
      void ('ALLOW_INSECURE_SMTP' in proxy);
      expect(names).toEqual(['ALLOW_INSECURE_SMTP']);
    });
    it('Object.hasOwn', () => {
      const { proxy, names } = recorder({});
      void Object.hasOwn(proxy, 'SMTP_TLS_INSECURE');
      expect(names).toEqual(['SMTP_TLS_INSECURE']);
    });
    it('a spread', () => {
      const { proxy, names } = recorder({ A: '1' });
      void { ...proxy };
      expect(names).toContain(ENUMERATED);
    });
  });

  // An import of `env` from node:process holds the original object, so the recorder cannot see it. The source of the
  // service and of everything in the repository it imports is read for that instead: only `import process from` is
  // accepted, because `process.env` is then the property the recorder sees.
  const PROCESS_IMPORT =
    /\b(?:import|export)\s+([^;'"]*?)\s*from\s*['"](?:node:)?process['"]/g;
  const PROCESS_REQUIRE =
    /\b(?:require|import)\s*\(\s*['"](?:node:)?process['"]\s*\)/;

  function processImportFindings(source: string): string[] {
    const found: string[] = [];
    for (const m of source.matchAll(PROCESS_IMPORT)) {
      const clause = (m[1] ?? '').trim();
      if (clause !== 'process') found.push(clause);
    }
    if (PROCESS_REQUIRE.test(source)) found.push('require or dynamic import');
    return found;
  }

  /** Every module specifier a source loads: import / export ... from, a side-effect import, a dynamic import. */
  function specifiers(source: string): string[] {
    return [
      ...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g),
      ...source.matchAll(/\bimport\s*['"]([^'"]+)['"]/g),
      ...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
    ].map(m => m[1] as string);
  }

  /** The files a resolved path may stand for: as written, with an extension, a .js written for a .ts, an index. */
  function candidates(base: string): string[] {
    const withoutJs = base.replace(/\.[cm]?jsx?$/, '');
    return [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.mjs`,
      `${withoutJs}.ts`,
      `${withoutJs}.tsx`,
      `${base}/index.ts`,
      `${base}/index.tsx`,
    ];
  }

  describe('the scan of an import from process', () => {
    it.each([
      ['named', `import { env } from 'node:process';`],
      ['named with an alias', `import { env as e } from "process";`],
      ['namespace', `import * as nodeProcess from 'node:process';`],
      ['default and named', `import proc, { env } from 'node:process';`],
      ['default and namespace', `import proc, * as ns from 'node:process';`],
      ['a type-only named import', `import type { env } from 'node:process';`],
      ['a require', `const { env } = require('node:process');`],
      ['a dynamic import', `const m = await import('process');`],
      ['a named re-export', `export { env } from 'node:process';`],
      ['a star re-export', `export * from 'process';`],
    ])('flags %s', (_label, source) => {
      expect(processImportFindings(source)).not.toEqual([]);
    });

    it.each([
      ['the default import', `import process from 'node:process';`],
      ['an import from another module', `import { env } from './env';`],
      ['a use of process.env', `const a = process.env['A'];`],
    ])('accepts %s', (_label, source) => {
      expect(processImportFindings(source)).toEqual([]);
    });
  });

  describe('the walk over the imports', () => {
    it.each([
      ['an import from', `import { a } from './a';`, './a'],
      [
        'a side-effect import',
        `import '@/lib/config/mail.config';`,
        '@/lib/config/mail.config',
      ],
      ['a re-export', `export { a } from './a';`, './a'],
      ['a star re-export', `export * from './a';`, './a'],
      ['a dynamic import', `const m = await import('./a');`, './a'],
    ])('follows %s', (_label, source, spec) => {
      expect(specifiers(source)).toContain(spec);
    });

    it('tries a .ts or .tsx file for a spec written with .js, and an index.tsx', () => {
      const list = candidates('/r/lib/config/envx.js');
      expect(list).toContain('/r/lib/config/envx.ts');
      expect(list).toContain('/r/lib/config/envx.tsx');
      expect(candidates('/r/lib/x')).toContain('/r/lib/x/index.tsx');
    });
  });

  it('imports process only as a default in every repository module the mail service reaches', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    const { dirname, relative, resolve } = await import('node:path');
    const root = resolve(__dirname, '../../..');
    const entry = resolve(root, 'app/lib/services/email.ts');
    const seen = new Set<string>();
    const queue = [entry];
    const offenders: string[] = [];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(file, 'utf8');
      for (const finding of processImportFindings(source)) {
        offenders.push(`${relative(root, file)}: ${finding}`);
      }
      for (const spec of specifiers(source)) {
        const base = spec.startsWith('@/')
          ? resolve(root, spec.slice(2))
          : spec.startsWith('.')
            ? resolve(dirname(file), spec)
            : null;
        if (base === null || base.includes('node_modules')) continue;
        const next = candidates(base).find(
          p => existsSync(p) && /\.(?:[cm]?[jt]sx?)$/.test(p)
        );
        if (next !== undefined && !next.includes('/lib/generated/'))
          queue.push(next);
      }
    }
    expect(seen.has(entry)).toBe(true);
    expect(seen.size).toBeGreaterThan(3);
    expect(offenders).toEqual([]);
  });
});

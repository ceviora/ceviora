import { ESLint } from 'eslint';
import type { Span } from '@opentelemetry/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applicationSources } from '../_shared/source-files';

/**
 * The log paths that do not go through the three standard loggers must still mask secrets and PII
 * (SEC-5): the logger shim, the span error recorder, and the no-console lint rule that keeps new paths out.
 */
const TOKEN = `ghp_${'a1B2c3D4e5'.repeat(3)}`;
const EMAIL = 'alice.smith@example.com';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe.each(['production', 'development'] as const)(
  'loggerShim (%s)',
  env => {
    async function load() {
      vi.stubEnv('NODE_ENV', env);
      vi.resetModules();
      const out = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { logger } = await import('@/app/lib/monitoring/loggerShim');
      return { logger, out };
    }

    it('masks a token and an e-mail address in the message', async () => {
      const { logger, out } = await load();
      logger.error(`push failed for ${EMAIL} with ${TOKEN}`);
      const printed = JSON.stringify(out.mock.calls);
      expect(printed).not.toContain(TOKEN);
      expect(printed).not.toContain(EMAIL);
      expect(printed).toContain('[EMAIL_REDACTED]');
    });

    it('masks secret-looking arguments', async () => {
      const { logger, out } = await load();
      logger.warn('request', {
        password: `pw-${'z9'.repeat(6)}`,
        note: `Bearer ${'x'.repeat(24)}`,
        contact: EMAIL,
      });
      const printed = JSON.stringify(out.mock.calls);
      expect(printed).not.toContain('z9z9z9');
      expect(printed).not.toContain('x'.repeat(24));
      expect(printed).not.toContain(EMAIL);
    });

    it('keeps a harmless message readable', async () => {
      const { logger, out } = await load();
      logger.info('queue drained', { count: 3 });
      expect(JSON.stringify(out.mock.calls)).toContain('queue drained');
    });
  }
);

describe('recordSpanError', () => {
  function fakeSpan() {
    const setStatus = vi.fn();
    const recordException = vi.fn();
    return {
      span: { setStatus, recordException } as unknown as Span,
      setStatus,
      recordException,
    };
  }

  it('sends a redacted status message, exception message and stack', async () => {
    const { recordSpanError } = await import('@/app/lib/monitoring/tracing');
    const { span, setStatus, recordException } = fakeSpan();
    const error = new Error(`upstream rejected ${TOKEN} for ${EMAIL}`);
    error.stack = `Error: upstream rejected ${TOKEN}\n    at run (file.ts:1:1)`;

    recordSpanError(span, error, 'fallback');

    const sent = JSON.stringify([
      setStatus.mock.calls,
      recordException.mock.calls,
    ]);
    expect(sent).not.toContain(TOKEN);
    expect(sent).not.toContain(EMAIL);
    expect(setStatus.mock.calls[0]?.[0]).toMatchObject({ code: 2 });
    expect(recordException).toHaveBeenCalledTimes(1);
  });

  it('masks a thrown string and uses the fallback status for a non-Error', async () => {
    const { recordSpanError } = await import('@/app/lib/monitoring/tracing');
    const { span, setStatus, recordException } = fakeSpan();

    recordSpanError(span, `failed: ${TOKEN}`, 'Database error');

    expect(setStatus.mock.calls[0]?.[0]).toMatchObject({
      message: 'Database error',
    });
    expect(JSON.stringify(recordException.mock.calls)).not.toContain(TOKEN);
  });

  it('keeps the error name and a harmless message', async () => {
    const { recordSpanError } = await import('@/app/lib/monitoring/tracing');
    const { span, recordException } = fakeSpan();
    recordSpanError(span, new TypeError('connection reset'), 'fallback');
    expect(recordException.mock.calls[0]?.[0]).toMatchObject({
      name: 'TypeError',
      message: 'connection reset',
    });
  });
});

describe('recordSpanError details', () => {
  function fakeSpan() {
    const recordException = vi.fn();
    return {
      span: { setStatus: vi.fn(), recordException } as unknown as Span,
      recordException,
    };
  }

  it.each([
    ['P2002', 'P2002'],
    ['ECONNREFUSED', 'ECONNREFUSED'],
    [42, 42],
  ])('keeps the error code %s', async (code, expected) => {
    const { recordSpanError } = await import('@/app/lib/monitoring/tracing');
    const { span, recordException } = fakeSpan();
    const error = Object.assign(new Error('failed'), { code });
    recordSpanError(span, error, 'fallback');
    expect(recordException.mock.calls[0]?.[0]).toMatchObject({
      code: expected,
    });
  });

  it('does not throw for a value String() cannot convert', async () => {
    const { recordSpanError } = await import('@/app/lib/monitoring/tracing');
    for (const bad of [
      Object.create(null),
      {
        toString() {
          throw new Error('no');
        },
      },
    ]) {
      const { span, recordException } = fakeSpan();
      expect(() => recordSpanError(span, bad, 'fallback')).not.toThrow();
      expect(recordException).toHaveBeenCalledWith('[Unloggable]');
    }
  });
});

describe('no-console lint rule', () => {
  const eslint = new ESLint();

  async function ruleIds(code: string, filePath: string) {
    const [result] = await eslint.lintText(code, { filePath });
    return (result?.messages ?? []).map(m => m.ruleId);
  }

  it.each([
    'app/lib/x.ts',
    'app/api/x/route.ts',
    'lib/x.ts',
    'app/components/X.tsx',
    'contexts/x.ts',
    'contexts/X.tsx',
    'hooks/useX.ts',
    'proxy.ts',
    'server.ts',
    'worker.ts',
    'worker-healthcheck.ts',
  ])('is an error in %s', async file => {
    expect(await ruleIds('console.log(1);\n', file)).toContain('no-console');
  });

  it('allows a justified per-line disable and does not apply to tests', async () => {
    expect(
      await ruleIds(
        '// eslint-disable-next-line no-console -- logger implementation\nconsole.log(1);\n',
        'app/lib/x.ts'
      )
    ).not.toContain('no-console');
    expect(
      await ruleIds('console.log(1);\n', 'app/lib/__tests__/x.test.ts')
    ).not.toContain('no-console');
  });
});

describe('no-console disables are pinned', () => {
  // A rule name starts with a letter or "@"; "-- reason" alone is not a rule name and disables every rule.
  // The scan and its self-test below share this one pattern.
  const BARE_DISABLE =
    /eslint-disable(?:-next-line|-line)?(?![\w-])(?!\s+[@a-z][\w-]*(?:\/[\w-]+)?)/i;

  // The logger implementations, plus lines pinned by an existing test (the reason names the test). Ratchet: a count
  // may go down, never up, and a file that is not listed must have none.
  const EXPECTED: Record<string, number> = {
    'app/api/_lib/logger.ts': 4,
    'app/lib/monitoring/isomorphic-logger.ts': 8,
    'app/lib/monitoring/loggerShim.ts': 2,
    // known init-order issue with the standard logger
    'contexts/AuthContext.tsx': 3,
  };

  const sources = applicationSources();

  it('only these files carry a no-console disable, and not more than listed', () => {
    for (const [rel, text] of sources) {
      const n = (text.match(/eslint-disable[^\n]*no-console/g) ?? []).length;
      expect(n, rel).toBeLessThanOrEqual(EXPECTED[rel] ?? 0);
    }
  });

  it('no disable comment omits the rule name', () => {
    const offenders = sources
      // generated code is ignored by eslint.config.mjs and carries a file-wide disable
      .filter(([rel]) => !rel.startsWith('lib/generated/'))
      .filter(([, text]) =>
        text
          .split('\n')
          .some(
            line =>
              /eslint-disable/.test(line) &&
              (BARE_DISABLE.test(line) ||
                /\/\*\s*eslint-disable\s*\*\//.test(line))
          )
      )
      .map(([rel]) => rel);
    expect(offenders).toEqual([]);
  });

  it('the rule-name check catches a disable that carries only a reason', () => {
    for (const line of [
      '// eslint-disable-next-line -- debug',
      'console.log(x); // eslint-disable-line -- tmp',
      '/* eslint-disable -- whole */',
      '// eslint-disable-next-line',
    ])
      expect(BARE_DISABLE.test(line), line).toBe(true);
    for (const line of [
      '// eslint-disable-next-line no-console -- logger',
      '// eslint-disable-next-line @typescript-eslint/no-explicit-any',
    ])
      expect(BARE_DISABLE.test(line), line).toBe(false);
  });
});

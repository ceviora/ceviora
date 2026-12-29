// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';

/** What the logger writes for one call (the console is captured, not printed). */
function lineOf(call: (logger: IsomorphicLogger) => void): string {
  const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
  call(new IsomorphicLogger());
  return String(spy.mock.calls[0]?.[0]);
}

afterEach(() => vi.restoreAllMocks());

describe('IsomorphicLogger context values', () => {
  it('writes an object value as redacted JSON, not [object Object]', () => {
    const line = lineOf(l =>
      l.info('m', {
        payload: { nested: { n: 1, token: 'ghp_' + 'x'.repeat(36) } },
      } as never)
    );
    expect(line).not.toContain('[object Object]');
    expect(line).toContain('payload={"nested":{"n":1,"token":"[REDACTED]"}}');
    expect(line).not.toContain('ghp_');
  });

  it('writes a circular value and a BigInt without throwing', () => {
    const circular: Record<string, unknown> = { id: 1n };
    circular['self'] = circular;
    const line = lineOf(l => l.info('m', { payload: circular } as never));
    expect(line).toContain('[Circular]');
    expect(line).not.toContain('[object Object]');
  });
});

describe('IsomorphicLogger line breaks (CWE-117)', () => {
  it('escapes CR and LF in the message', () => {
    const line = lineOf(l => l.info('a\nfake line\r\nmore'));
    expect(line).toContain('a\\nfake line\\r\\nmore');
    expect(line).not.toMatch(/[\r\n]/);
  });

  it('escapes CR and LF in a string context value', () => {
    const line = lineOf(l => l.info('m', { path: '/x\nINJECTED' } as never));
    expect(line).toContain('path=/x\\nINJECTED');
    expect(line).not.toMatch(/[\r\n]/);
  });
});

describe('IsomorphicLogger line breaks, the rest of the line (CWE-117)', () => {
  const separators = /[\r\n\u2028\u2029\u0085]/;

  it('escapes a line break in a context key', () => {
    const line = lineOf(l => l.info('m', { 'a\nFORGED': 'v' } as never));
    expect(line).toContain('a\\nFORGED=v');
    expect(line).not.toMatch(separators);
  });

  it('escapes a line break in an Error message (the stack stays multi-line)', () => {
    const line = lineOf(l => l.info('m', undefined, new Error('a\nFORGED')));
    const beforeStack = line.split('\nStack: ')[0]!;
    expect(beforeStack).toContain('Error: a\\nFORGED');
    expect(beforeStack.split('\n')).toHaveLength(2);
  });

  it('escapes U+2028, U+2029 and U+0085', () => {
    const line = lineOf(l => l.info('a\u2028b\u2029c\u0085d'));
    expect(line).toContain('a\\u2028b\\u2029c\\u0085d');
    expect(line).not.toMatch(separators);
  });

  it('does not throw for a function value whose toJSON returns a BigInt', () => {
    const value = Object.assign(() => 1, { toJSON: () => 1n });
    expect(() =>
      lineOf(l => l.info('m', { payload: value } as never))
    ).not.toThrow();
  });
});

describe('IsomorphicLogger, the hostile cases of the last round', () => {
  const separators = /[\r\n\u2028\u2029\u0085]/;
  const throwingJson = () => Object.assign(() => 1, { toJSON: () => 1n });

  function outputOf(
    method: 'info' | 'debug' | 'warn' | 'error',
    call: (logger: IsomorphicLogger) => void
  ): string {
    const spy = vi.spyOn(console, method).mockImplementation(() => {});
    call(new IsomorphicLogger());
    return String(spy.mock.calls[0]?.[0]);
  }

  it('no continuation line of the Error stack can look like a log line', () => {
    const line = lineOf(l =>
      l.info(
        'm',
        undefined,
        new Error('a\n2026-01-01T00:00:00.000Z info [x]: FORGED')
      )
    );
    const lines = line.split('\n');
    expect(lines.length).toBeGreaterThan(2);
    const stamped = lines.filter(x => /^\d{4}-\d\d-\d\dT/.test(x));
    expect(stamped).toEqual([lines[0]]);
    for (const rest of lines.slice(1))
      expect(rest).toMatch(/^(Error: |Stack: |\s)/);
  });

  it('a nested function with a throwing toJSON is written as [Unloggable]', () => {
    const line = lineOf(l =>
      l.info('m', { payload: { inner: throwingJson() } } as never)
    );
    expect(line).toContain('payload=[Unloggable]');
  });

  it('no raw line separator survives an object value, its keys or a string value', () => {
    const line = lineOf(l =>
      l.info('m', {
        o: { s: 'a\u2028b', ['k\u2029']: 1 },
        t: 'x\u0085y',
      } as never)
    );
    expect(line).not.toMatch(separators);
    expect(line).toContain('t=x\\u0085y');
  });

  it('the object form of every level does not throw on that value', () => {
    for (const method of ['debug', 'info', 'warn', 'error'] as const)
      expect(() =>
        outputOf(method, l => l[method]({ inner: throwingJson() }))
      ).not.toThrow();
  });

  it('a non-string Error message does not make the logger throw', () => {
    const error = Object.assign(new Error('x'), { message: 123 });
    expect(() => lineOf(l => l.info('m', undefined, error))).not.toThrow();
    expect(lineOf(l => l.info('m', undefined, error))).toContain('Error: 123');
  });

  it('a context that redact() cannot read is written as one value', () => {
    const unreadable = {
      inner: {
        get boom(): string {
          throw new Error('boom');
        },
      },
    };
    const line = lineOf(l => l.info('m', unreadable as never));
    expect(line).toContain(' [[Unloggable]]: m');
  });
});

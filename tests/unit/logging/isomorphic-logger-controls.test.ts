// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';

type Level = 'debug' | 'info' | 'warn' | 'error';
const LEVELS: Level[] = ['debug', 'info', 'warn', 'error'];

/** Every Cc code point except TAB, plus U+2028 / U+2029. */
const CONTROLS: number[] = [
  ...Array.from({ length: 0x20 }, (_, i) => i).filter(c => c !== 0x09),
  0x7f,
  ...Array.from({ length: 0x20 }, (_, i) => 0x80 + i),
  0x2028,
  0x2029,
];

const RAW_CONTROL = new RegExp(
  '[\\u0000-\\u0008\\u000A-\\u001F\\u007F-\\u009F\\u2028\\u2029]'
);
/** The same without LF: the stack keeps its own line breaks. */
const RAW_CONTROL_EXCEPT_LF = new RegExp(
  '[\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\u2028\\u2029]'
);

function lineOf(call: (logger: IsomorphicLogger) => void): string {
  const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
  call(new IsomorphicLogger());
  return String(spy.mock.calls[0]?.[0]);
}

/** The part of the line before the stack (the stack is multi-line on purpose). */
const beforeStack = (line: string) => line.split('\nStack: ')[0]!;

const hex = (c: number) => '\\u' + c.toString(16).padStart(4, '0');

afterEach(() => vi.restoreAllMocks());

describe('IsomorphicLogger control characters, by class (CWE-117 / CWE-150)', () => {
  it.each(CONTROLS)('code point %i never appears raw', code => {
    const c = String.fromCharCode(code);
    const messageLine = lineOf(l => l.info(`a${c}b`));
    expect(messageLine).not.toMatch(RAW_CONTROL);

    const keyLine = lineOf(l => l.info('m', { [`k${c}x`]: 'v' } as never));
    expect(keyLine).not.toMatch(RAW_CONTROL);

    const valueLine = lineOf(l => l.info('m', { k: `v${c}x` } as never));
    expect(valueLine).not.toMatch(RAW_CONTROL);

    const nestedLine = lineOf(l =>
      l.info('m', { k: { deep: { s: `v${c}x` } } } as never)
    );
    expect(nestedLine).not.toMatch(RAW_CONTROL);

    const errorLine = lineOf(l => l.info('m', undefined, new Error(`e${c}x`)));
    expect(beforeStack(errorLine)).not.toMatch(RAW_CONTROL);
  });

  it.each(
    CONTROLS.filter(
      c => c !== 0x0a && c !== 0x0d && c !== 0x2028 && c !== 0x2029
    )
  )('writes code point %i as \\uXXXX in the message and the context', code => {
    const c = String.fromCharCode(code);
    const line = lineOf(l => l.info(`a${c}b`, { k: `v${c}` } as never));
    expect(line).toContain(`a${hex(code)}b`);
    expect(line).toContain(`k=v${hex(code)}`);
  });

  it('keeps the existing forms for CR and LF and keeps TAB', () => {
    const line = lineOf(l => l.info('a\r\nb\tc'));
    expect(line).toContain('a\\r\\nb\tc');
  });

  it('escapes the other control characters in the stack and keeps it multi-line', () => {
    const error = new Error('x');
    error.stack = 'Error: x\n    at a\u001b[31m (f.ts:1) FORGED\n    at b';
    const line = lineOf(l => l.info('m', undefined, error));
    const stack = line.split('\nStack: ')[1]!;
    expect(stack).not.toMatch(RAW_CONTROL_EXCEPT_LF);
    expect(stack).toContain('\\u001b[31m');
    expect(stack.split('\n')).toHaveLength(4);
  });
});

describe('IsomorphicLogger never throws on hostile input', () => {
  /** A Proxy whose every trap throws. */
  function hostileProxy(): never {
    const boom = () => {
      throw new Error('trap');
    };
    return new Proxy(
      {},
      {
        get: boom,
        has: boom,
        ownKeys: boom,
        getOwnPropertyDescriptor: boom,
        getPrototypeOf: boom,
        set: boom,
        defineProperty: boom,
        deleteProperty: boom,
        isExtensible: boom,
        preventExtensions: boom,
        setPrototypeOf: boom,
      }
    ) as never;
  }

  it.each(LEVELS)('%s: a throwing Proxy as the context', level => {
    const spy = vi.spyOn(console, level).mockImplementation(() => {});
    expect(() =>
      new IsomorphicLogger()[level]('m', hostileProxy())
    ).not.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it.each(LEVELS)('%s: a throwing Proxy as the error', level => {
    const spy = vi.spyOn(console, level).mockImplementation(() => {});
    expect(() =>
      new IsomorphicLogger()[level]('m', { a: 1 } as never, hostileProxy())
    ).not.toThrow();
    expect(String(spy.mock.calls[0]?.[0])).toMatch(
      /^\S+ \w+ \[logger\]: \[Unloggable log entry\]$/
    );
  });

  it.each(LEVELS)('%s: a throwing Proxy as the log object', level => {
    vi.spyOn(console, level).mockImplementation(() => {});
    expect(() => new IsomorphicLogger()[level](hostileProxy())).not.toThrow();
  });

  it('a throwing top-level getter in the context', () => {
    const context = {
      get boom(): string {
        throw new Error('getter');
      },
    };
    const line = lineOf(l => l.info('m', context as never));
    expect(line).toMatch(/\[logger\]: \[Unloggable log entry\]$/);
    expect(line).not.toContain('getter');
  });

  it('a throwing error.message toString', () => {
    const error = new Error('x');
    Object.defineProperty(error, 'message', {
      get: () => ({
        toString: () => {
          throw new Error('secret-in-toString');
        },
      }),
    });
    const line = lineOf(l => l.info('m', undefined, error));
    expect(line).toMatch(/\[logger\]: \[Unloggable log entry\]$/);
    expect(line).not.toContain('secret-in-toString');
  });

  it('a throwing stack', () => {
    const error = new Error('x');
    Object.defineProperty(error, 'stack', {
      get: () => {
        throw new Error('stack getter');
      },
    });
    expect(() => lineOf(l => l.info('m', undefined, error))).not.toThrow();
  });

  it('the fallback line is one line and carries nothing of the input', () => {
    const context = {
      get boom(): string {
        throw new Error('x');
      },
      other: 'SECRET-VALUE',
    };
    const line = lineOf(l => l.info('SECRET-MESSAGE', context as never));
    expect(line).not.toMatch(/[\r\n]/);
    expect(line).not.toContain('SECRET');
  });
});

describe('IsomorphicLogger safeJson', () => {
  it('prints [Unloggable] for an object whose toJSON returns undefined, without throwing', () => {
    const line = lineOf(l => l.info({ toJSON: () => undefined }));
    expect(line).toContain('[Unloggable]');
  });
});

describe('IsomorphicLogger with a revoked Proxy as the context', () => {
  it.each(LEVELS)('%s does not throw', level => {
    const spy = vi.spyOn(console, level).mockImplementation(() => {});
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() =>
      new IsomorphicLogger()[level]('m', proxy as never)
    ).not.toThrow();
    expect(String(spy.mock.calls[0]?.[0])).toMatch(
      /\[logger\]: \[Unloggable log entry\]$/
    );
  });
});

describe('IsomorphicLogger field boundary and backslashes (CWE-117)', () => {
  /** What follows the first `]: ` of the line (the message), and what precedes it. */
  const split = (line: string) => {
    const i = line.indexOf(']: ');
    return [line.slice(0, i), line.slice(i + 3)] as const;
  };

  it('a value `x]: forged` leaves the real message boundary unambiguous', () => {
    const line = lineOf(l =>
      l.info('REAL MESSAGE', { k: 'x]: forged' } as never)
    );
    const [fields, message] = split(line);
    expect(message).toBe('REAL MESSAGE');
    expect(fields).toContain('k=x\\u005d: forged');
  });

  it('a key `a=b]: x` leaves the real message boundary unambiguous', () => {
    const line = lineOf(l =>
      l.info('REAL MESSAGE', { 'a=b]: x': 'v' } as never)
    );
    const [fields, message] = split(line);
    expect(message).toBe('REAL MESSAGE');
    expect(fields).toContain('a\\u003db\\u005d:\\u0020x=v');
  });

  it('a value inside an object (JSON) cannot forge the boundary either', () => {
    const line = lineOf(l =>
      l.info('REAL MESSAGE', { o: { s: 'x]: forged' } } as never)
    );
    expect(split(line)[1]).toBe('REAL MESSAGE');
  });

  it('a literal \\u001b in the input differs from the escape of an ESC', () => {
    const literal = lineOf(l => l.info('m', { k: '\\u001b' } as never));
    vi.restoreAllMocks(); // lineOf reads the first call of the console spy
    const real = lineOf(l => l.info('m', { k: '\u001b' } as never));
    expect(literal).toContain('k=\\\\u001b');
    expect(real).toContain('k=\\u001b');
    expect(literal.slice(literal.indexOf('[k='))).not.toBe(
      real.slice(real.indexOf('[k='))
    );
  });

  it('doubles a backslash in the message too, and a `]` alone stays', () => {
    const line = lineOf(l => l.info('a\\nb', { k: '[x]' } as never));
    expect(line).toContain(']: a\\\\nb');
    expect(line).toContain('k=[x]');
  });
});

describe('IsomorphicLogger.log (the compat entry)', () => {
  it.each(['constructor', 'time', 'getRequestContext', '__proto__', 'log', ''])(
    'level %j does not throw and is written as info',
    name => {
      const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
      expect(() => new IsomorphicLogger().log(name, 'm')).not.toThrow();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0]?.[0])).toContain(']: m');
    }
  );

  it.each([undefined, null, 5, {}, Symbol('x')])(
    'a non-string level %s does not throw',
    level => {
      const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
      expect(() =>
        new IsomorphicLogger().log(level as never, 'm')
      ).not.toThrow();
      expect(spy).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['debug', 'INFO', 'Warn', 'ERROR'] as const)(
    'level %s goes to its own method',
    name => {
      const method = name.toLowerCase() as Level;
      const spy = vi.spyOn(console, method).mockImplementation(() => {});
      new IsomorphicLogger().log(name, 'm');
      expect(spy).toHaveBeenCalledTimes(1);
    }
  );
});

describe('IsomorphicLogger fields cannot be forged by a value or a key (CWE-117)', () => {
  /** The `[k=v ...]` block of the line (the last bracket before the first `]: `), split on spaces. */
  const tokensOf = (line: string) => {
    const head = line.slice(0, line.indexOf(']: '));
    return head
      .slice(head.indexOf('[', head.indexOf('] [') + 1) + 1)
      .split(' ');
  };
  /** Keys of the tokens that contain `=`, i.e. of the fields. */
  const fieldKeys = (line: string) =>
    tokensOf(line)
      .filter(t => t.includes('='))
      .map(t => t.slice(0, t.indexOf('=')))
      .sort();

  const withDefault = (context: object) => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    new IsomorphicLogger({ component: 'auth' }).info('m', context as never);
    const line = String(spy.mock.calls[0]?.[0]);
    spy.mockRestore();
    return line;
  };

  it('a value with spaces and `role=admin` adds no field', () => {
    const line = withDefault({ userId: 'u1 role=admin ip=1.2.3.4' });
    expect(fieldKeys(line)).toEqual(['component', 'userId']);
  });

  it('a value `x] [b=c` does not look like a second block or a field', () => {
    const line = withDefault({ a: 'x] [b=c' });
    expect(fieldKeys(line)).toEqual(['a', 'component']);
  });

  it('a value that repeats a key adds no second field', () => {
    const line = withDefault({ userId: 'u1 userId=victim' });
    expect(fieldKeys(line)).toEqual(['component', 'userId']);
  });

  it('a key with a space and `=` adds no field', () => {
    const line = withDefault({ 'a x=y': 'v' });
    expect(fieldKeys(line)).toEqual(['a\\u0020x\\u003dy', 'component']);
  });

  it('a JSON object value containing `=` still parses after the field is extracted', () => {
    const line = withDefault({ o: { q: 'a=b c=d' } });
    const full = line.slice(line.indexOf(' o=') + 3, line.indexOf(']: '));
    expect(JSON.parse(full)).toEqual({ q: 'a=b c=d' });
  });
});

describe('IsomorphicLogger, a TAB in a key (CWE-117)', () => {
  it('does not start a second field for a whitespace-splitting parser', () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    new IsomorphicLogger({ component: 'auth' }).info('m', {
      'x\tuserId': 'victim',
    } as never);
    const line = String(spy.mock.calls[0]?.[0]);
    const block = line.slice(line.indexOf('] [') + 3, line.indexOf(']: '));
    const keys = block
      .split(/[ \t]+/)
      .filter(t => t.includes('='))
      .map(t => t.slice(0, t.indexOf('=')))
      .sort();
    expect(keys).toEqual(['component', 'x\\u0009userId']);
  });
});

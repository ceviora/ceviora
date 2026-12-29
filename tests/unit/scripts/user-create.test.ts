// @vitest-environment node
/**
 * `pnpm user:create` (scripts/user-create.ts, scripts/lib/create-user.ts, scripts/lib/read-password.ts) without a
 * database: the command line, the password rules, dry-run writing and asking for nothing, and nothing secret in the
 * output or the audit row. The real rows are in tests/integration/auth/user-create.db.test.ts.
 */
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, parseArgs } from '@/scripts/user-create';
import { readNewPassword } from '@/scripts/lib/read-password';

const EMAIL = 'First.Admin@Example.test';
const GOOD = 'Correct-Horse-Battery-9!';
const DB_URL = 'postgresql://u:pw@db.example.test:5432/ceviora';

const fakeDb = (taken: Array<{ id: string }> = []) => {
  const tx = {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) =>
      strings.join('').includes('current_user')
        ? [{ current_user: 'ceviora_app' }]
        : taken
    ),
    user: { create: vi.fn(async () => ({ id: 'u-new' })) },
    auditLog: { create: vi.fn(async () => ({})) },
  };
  return {
    tx,
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    $disconnect: vi.fn(async () => undefined),
  };
};

const piped = (text: string) => {
  const stream = new PassThrough();
  stream.end(text);
  return stream;
};

/** A terminal that types the given lines (each ends with Enter) and records what was written to it. */
const terminal = (lines: string[]) => {
  const stream = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: vi.fn(),
  });
  const shown: string[] = [];
  const out = new PassThrough();
  out.on('data', c => shown.push(String(c)));
  const queue = [...lines];
  const origResume = stream.resume.bind(stream);
  stream.resume = () => {
    const next = queue.shift();
    if (next !== undefined) setImmediate(() => stream.write(`${next}\r`));
    return origResume();
  };
  return { stream, out, shown };
};

describe('parseArgs', () => {
  it('reads the address, the options and --apply', () => {
    expect(
      parseArgs(['a@b.test', '--name', 'Ann', '--role', 'ADMIN', '--apply'])
    ).toEqual({ email: 'a@b.test', name: 'Ann', role: 'ADMIN', apply: true });
    expect(parseArgs(['a@b.test'])).toEqual({
      email: 'a@b.test',
      apply: false,
    });
  });

  it.each([
    [[]],
    [['--apply']],
    [['a@b.test', 'c@d.test']],
    [['a@b.test', '--name']],
    [['a@b.test', '--name', '--apply']],
    [['a@b.test', '--role', 'ADMIN', '--role', 'USER']],
    [['a@b.test', '--password', 'x']],
    [['a@b.test', '--team', 'acme']],
  ])('refuses %j', argv => {
    expect(parseArgs(argv)).toBeNull();
  });
});

describe('readNewPassword', () => {
  it('takes the first line of a pipe', async () => {
    expect(
      await readNewPassword(piped(`${GOOD}\r\nrest\n`), new PassThrough())
    ).toEqual({ ok: true, password: GOOD });
  });

  it('refuses an empty pipe', async () => {
    expect(await readNewPassword(piped(''), new PassThrough())).toEqual({
      ok: false,
      reason: 'empty',
    });
  });

  it('asks twice at a terminal without echoing it', async () => {
    const t = terminal([GOOD, GOOD]);
    expect(await readNewPassword(t.stream, t.out)).toEqual({
      ok: true,
      password: GOOD,
    });
    expect(t.shown.join('')).not.toContain(GOOD);
    expect(t.stream.setRawMode).toHaveBeenCalledWith(true);
    expect(t.stream.setRawMode).toHaveBeenLastCalledWith(false);
  });

  it('refuses two different entries', async () => {
    const t = terminal([GOOD, `${GOOD}x`]);
    expect(await readNewPassword(t.stream, t.out)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });

  it.each([
    ['an arrow key', '\u001b[D'],
    ['a tab', '\t'],
    ['a bracketed paste', '\u001b[200~'],
  ])('stops on %s instead of taking a part of it', async (_, key) => {
    const t = terminal([`${GOOD}${key}`, `${GOOD}${key}`]);
    expect(await readNewPassword(t.stream, t.out)).toEqual({
      ok: false,
      reason: 'unusable-key',
    });
  });

  it('reads a spoiled line to its end, so that the rest does not go to the shell', async () => {
    const t = terminal([]);
    let done = false;
    const read = readNewPassword(t.stream, t.out).finally(() => {
      done = true;
    });
    const settle = () => new Promise(r => setTimeout(r, 20));
    t.stream.write('Head\t');
    await settle();
    t.stream.write('Tail');
    await settle();
    expect(done).toBe(false);
    t.stream.write('\r');
    expect(await read).toEqual({ ok: false, reason: 'unusable-key' });
  });

  it('turns the echo off before each prompt is out', async () => {
    const t = terminal([GOOD, GOOD]);
    const order: string[] = [];
    t.stream.setRawMode.mockImplementation((on: boolean) => {
      order.push(on ? 'echo off' : 'echo on');
    });
    const out = new PassThrough();
    const write = out.write.bind(out);
    out.write = ((text: string) => {
      if (text.startsWith('Password')) order.push('prompt');
      return write(text);
    }) as never;
    await readNewPassword(t.stream, out);
    expect(order).toEqual([
      'echo off',
      'prompt',
      'echo on',
      'echo off',
      'prompt',
      'echo on',
    ]);
  });

  it('takes a whole character away on backspace', async () => {
    const t = terminal([`${GOOD}\u{1F511}\u007f`, `${GOOD}x\b`]);
    expect(await readNewPassword(t.stream, t.out)).toEqual({
      ok: true,
      password: GOOD,
    });
  });

  it('is cancelled when the terminal goes away', async () => {
    const t = terminal([]);
    const read = readNewPassword(t.stream, t.out);
    t.stream.end();
    expect(await read).toEqual({ ok: false, reason: 'cancelled' });
  });

  it('does not read a pipe without a line break to its end', async () => {
    const stream = new PassThrough();
    stream.write('x'.repeat(9000));
    expect(await readNewPassword(stream, new PassThrough())).toMatchObject({
      ok: true,
    });
  });

  it('cancels on Ctrl-C', async () => {
    const t = terminal(['\u0003']);
    expect(await readNewPassword(t.stream, t.out)).toEqual({
      ok: false,
      reason: 'cancelled',
    });
  });
});

describe('main', () => {
  let logs: string[];
  beforeEach(() => {
    logs = [];
    const keep = (...a: unknown[]) => void logs.push(a.join(' '));
    vi.spyOn(console, 'log').mockImplementation(keep);
    vi.spyOn(console, 'error').mockImplementation(keep);
  });
  afterEach(() => vi.restoreAllMocks());

  const run = (
    argv: string[],
    db: ReturnType<typeof fakeDb>,
    stdin: ReturnType<typeof piped> = piped(''),
    over: Record<string, unknown> = {}
  ) =>
    main(argv, {
      explicitUrl: DB_URL,
      createDb: (() => db) as never,
      stdin,
      stderr: new PassThrough(),
      env: { DATABASE_URL: DB_URL },
      ...over,
    });
  const everything = () => logs.join('\n');

  it('is a usage error without an address, and echoes nothing', async () => {
    const db = fakeDb();
    expect(await run(['--role', 'ADMIN'], db)).toBe(1);
    expect(everything()).toContain('usage: user:create');
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('dry-run writes nothing, never asks for the password and prints no address', async () => {
    const db = fakeDb();
    const stdin = piped(GOOD);
    const setEncoding = vi.spyOn(stdin, 'setEncoding');
    expect(await run([EMAIL, '--role', 'SUPER_ADMIN'], db, stdin)).toBe(0);
    expect(setEncoding).not.toHaveBeenCalled();
    expect(db.tx.user.create).not.toHaveBeenCalled();
    expect(db.tx.auditLog.create).not.toHaveBeenCalled();
    expect(everything()).toContain('db.example.test:5432/ceviora');
    expect(everything()).toContain('dry-run');
    expect(everything()).not.toContain(EMAIL);
    expect(everything()).not.toContain('pw@');
  });

  it('dry-run fails for an address that is already an account', async () => {
    const db = fakeDb([{ id: 'u-old' }]);
    expect(await run([EMAIL], db)).toBe(1);
    expect(everything()).toContain('already exists');
    expect(everything()).not.toContain(EMAIL);
  });

  it('names the database before it asks for the password', async () => {
    const stdin = piped(GOOD);
    let before = '';
    const real = stdin.setEncoding.bind(stdin);
    vi.spyOn(stdin, 'setEncoding').mockImplementation(e => {
      before = everything();
      return real(e);
    });
    expect(await run([EMAIL, '--apply'], fakeDb(), stdin)).toBe(0);
    expect(before).toContain('db.example.test:5432/ceviora');
  });

  it.each([
    ['no DATABASE_URL in the environment', undefined],
    ['one whose target cannot be told', `${DB_URL}?host=127.0.0.1&port=1`],
  ])('--apply is refused with %s, before the password', async (_, url) => {
    const createDb = vi.fn();
    const stdin = piped(GOOD);
    const setEncoding = vi.spyOn(stdin, 'setEncoding');
    expect(
      await run([EMAIL, '--apply'], fakeDb(), stdin, {
        explicitUrl: url,
        createDb,
      })
    ).toBe(1);
    expect(createDb).not.toHaveBeenCalled();
    expect(setEncoding).not.toHaveBeenCalled();
    expect(everything()).toContain('nothing changed');
  });

  it('works where NODE_ENV is production, as on the host of a deployment', async () => {
    const was = process.env['NODE_ENV'];
    const env = process.env as Record<string, string | undefined>;
    env['NODE_ENV'] = 'production';
    try {
      const db = fakeDb();
      expect(await run([EMAIL, '--apply'], db, piped(GOOD))).toBe(0);
      const { data } = (
        db.tx.user.create.mock.calls as unknown as Array<
          [{ data: { passwordHash: string } }]
        >
      )[0]![0];
      expect(data.passwordHash).toMatch(/^\$2[aby]\$12\$/);
    } finally {
      env['NODE_ENV'] = was;
    }
  });

  it('says that an upper-case address has to be typed the same, without printing it', async () => {
    expect(await run([EMAIL], fakeDb())).toBe(0);
    expect(everything()).toContain('exactly the same letters');
    expect(everything()).not.toContain(EMAIL);
    logs.length = 0;
    expect(await run([EMAIL.toLowerCase()], fakeDb())).toBe(0);
    expect(everything()).not.toContain('exactly the same letters');
  });

  it('refuses a password longer than the app takes', async () => {
    const db = fakeDb();
    expect(
      await run([EMAIL, '--apply'], db, piped(`${GOOD}${'a'.repeat(1024)}`))
    ).toBe(1);
    expect(everything()).toContain('too long');
    expect(db.tx.user.create).not.toHaveBeenCalled();
  });

  it('a disconnect that fails does not turn a success into a failure', async () => {
    const db = fakeDb();
    db.$disconnect.mockRejectedValueOnce(new Error('gone'));
    expect(await run([EMAIL, '--apply'], db, piped(GOOD))).toBe(0);
  });

  it.each([
    ['at COMMIT', { cause: { originalCode: '40001' } }],
    ['in a raw query', { code: 'P2010', message: 'Code: `40001`' }],
  ])('runs again when another run won %s', async (_, shape) => {
    const db = fakeDb();
    db.$transaction.mockRejectedValueOnce(
      Object.assign(new Error('conflict'), shape)
    );
    expect(await run([EMAIL, '--apply'], db, piped(GOOD))).toBe(0);
    expect(db.$transaction).toHaveBeenCalledTimes(2);
  });

  it('runs again when another run won, and gives up on an error that is not one', async () => {
    const lost = Object.assign(new Error('write conflict'), { code: 'P2034' });
    const db = fakeDb();
    db.$transaction.mockRejectedValueOnce(lost);
    expect(await run([EMAIL, '--apply'], db, piped(GOOD))).toBe(0);
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
      isolationLevel: 'Serializable',
    });

    const down = fakeDb();
    down.$transaction.mockRejectedValue(new Error('no connection'));
    expect(await run([EMAIL, '--apply'], down, piped(GOOD))).toBe(1);
    expect(down.$transaction).toHaveBeenCalledTimes(1);
  });

  it('refuses a weak password and writes nothing', async () => {
    const db = fakeDb();
    expect(await run([EMAIL, '--apply'], db, piped('short1!A'))).toBe(1);
    expect(db.tx.user.create).not.toHaveBeenCalled();
    expect(everything()).toContain('at least 12 characters');
    expect(everything()).not.toContain('short1!A');
    expect(everything()).not.toContain(EMAIL);
  });

  it('refuses an invalid address before asking for the password', async () => {
    const db = fakeDb();
    const stdin = piped(GOOD);
    const setEncoding = vi.spyOn(stdin, 'setEncoding');
    expect(await run(['not-an-address', '--apply'], db, stdin)).toBe(1);
    expect(setEncoding).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('refuses an unknown role', async () => {
    const db = fakeDb();
    expect(await run([EMAIL, '--role', 'OWNER'], db)).toBe(1);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('creates the user with a hash, a verified address and an audit row without the address or the password', async () => {
    const db = fakeDb();
    expect(
      await run(
        [EMAIL, '--name', 'Ann', '--role', 'ADMIN', '--apply'],
        db,
        piped(GOOD)
      )
    ).toBe(0);
    const created = (
      db.tx.user.create.mock.calls[0] as unknown as [
        { data: Record<string, unknown> },
      ]
    )[0].data;
    expect(created['email']).toBe(EMAIL);
    expect(created['role']).toBe('ADMIN');
    expect(created['emailVerified']).toBe(true);
    expect(created['passwordHash']).toMatch(/^\$2[aby]\$12\$/);
    expect(created['passwordHash']).not.toContain(GOOD);
    const audit = JSON.stringify(db.tx.auditLog.create.mock.calls[0]);
    expect(audit).toContain('user.create');
    expect(audit).toContain('u-new');
    expect(audit).not.toContain(GOOD);
    expect(audit).not.toContain(EMAIL);
    expect(audit).not.toContain('Ann');
    expect(everything()).toContain('user u-new created with role ADMIN');
    expect(everything()).not.toContain(EMAIL);
    expect(everything()).not.toContain(GOOD);
  });

  it('turns a unique constraint violation into the same refusal', async () => {
    const db = fakeDb();
    db.tx.user.create.mockRejectedValueOnce(
      Object.assign(new Error('x'), { code: 'P2002' })
    );
    expect(await run([EMAIL, '--apply'], db, piped(GOOD))).toBe(1);
    expect(everything()).toContain('already exists');
  });

  it('reports a database error without the address', async () => {
    const db = fakeDb();
    db.$transaction.mockRejectedValueOnce(
      Object.assign(new Error(`connection refused for ${EMAIL}`), {
        code: 'P1001',
      })
    );
    expect(await run([EMAIL], db)).toBe(1);
    expect(everything()).toContain('Error (P1001)');
    expect(everything()).not.toContain('refused');
    expect(everything()).not.toContain(EMAIL);
    expect(db.$disconnect).toHaveBeenCalled();
  });

  it('stops when the two typed passwords differ', async () => {
    const db = fakeDb();
    const t = terminal([GOOD, 'Other-Horse-Battery-9!']);
    expect(
      await main([EMAIL, '--apply'], {
        createDb: (() => db) as never,
        stdin: t.stream,
        stderr: t.out,
        env: {},
      })
    ).toBe(1);
    expect(everything()).toContain('differ');
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

// @vitest-environment node
/**
 * What `pnpm user:create` and `pnpm user:role` share (scripts/lib/operator.ts), and what is left of a typed password when
 * the terminal misbehaves (scripts/lib/read-password.ts). No database: every case ends before one is opened.
 */
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordOperatorAction } from '@/app/lib/auth/role-admin';
import { failureOf, targetRefusal } from '@/scripts/lib/operator';
import { readNewPassword } from '@/scripts/lib/read-password';
import { main as userRole } from '@/scripts/user-role';

const createPrismaClient = vi.hoisted(() => vi.fn());
vi.mock('@/lib/prisma-client', () => ({ createPrismaClient }));

const URL_OK = 'postgresql://u:pw@db.example.test:5432/ceviora';

describe('targetRefusal', () => {
  it('refuses no URL and one whose target cannot be told, and nothing else', () => {
    expect(targetRefusal(undefined)).toContain('DATABASE_URL must be set');
    expect(targetRefusal(`${URL_OK}?host=127.0.0.1`)).toContain('for certain');
    expect(targetRefusal(URL_OK)).toBeNull();
  });

  it('refuses a URL without a port when PGPORT would fill it in', () => {
    const noPort = URL_OK.replace(':5432', '');
    vi.stubEnv('PGPORT', '');
    expect(targetRefusal(noPort)).toBeNull();
    vi.stubEnv('PGPORT', '45991');
    expect(targetRefusal(noPort)).toContain('PGPORT');
    expect(targetRefusal(URL_OK)).toBeNull();
    vi.unstubAllEnvs();
  });
});

describe('recordOperatorAction', () => {
  it('names the operator and the database role, which the details cannot replace', async () => {
    const create = vi.fn();
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ current_user: 'db_role' }]),
      auditLog: { create },
    };
    await recordOperatorAction(tx as never, {
      action: 'user.test',
      userId: 'u1',
      operator: { user: 'ops', host: 'box' },
      details: { to: 'USER', dbRole: 'forged', by: 'forged' },
    });
    expect(create).toHaveBeenCalledWith({
      data: {
        userId: null,
        action: 'user.test',
        resource: 'user',
        resourceId: 'u1',
        details: {
          to: 'USER',
          by: 'operator-cli',
          operatorUser: 'ops',
          operatorHost: 'box',
          dbRole: 'db_role',
        },
      },
    });
  });
});

describe('failureOf', () => {
  it('names the kind and the code, never the message', () => {
    const error = Object.assign(new TypeError('a@b.test $2b$12$hash'), {
      code: 'P2010',
    });
    expect(failureOf(error)).toMatch(/^TypeError \(P2010\);/);
    expect(failureOf(error)).not.toMatch(/a@b|hash/);
    expect(failureOf('a@b.test')).toMatch(/^string;/);
  });
});

describe('user:role', () => {
  let said: string[];
  beforeEach(() => {
    said = [];
    const keep = (...a: unknown[]) => void said.push(a.join(' '));
    vi.spyOn(console, 'log').mockImplementation(keep);
    vi.spyOn(console, 'error').mockImplementation(keep);
    createPrismaClient.mockReset();
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['without DATABASE_URL in the environment', ''],
    ['with a target that cannot be told', `${URL_OK}?port=1`],
  ])('--apply is refused %s, before a connection', async (_, url) => {
    expect(await userRole(['a@b.test', 'USER', '--apply'], url)).toBe(1);
    expect(createPrismaClient).not.toHaveBeenCalled();
    expect(said.join('\n')).toContain('nothing changed');
  });

  it('a dry run is not refused: it only reads', async () => {
    createPrismaClient.mockReturnValue({
      $transaction: vi
        .fn()
        .mockResolvedValue({ ok: false, reason: 'not-found' }),
      $disconnect: vi.fn().mockResolvedValue(undefined),
    });
    expect(await userRole(['a@b.test', 'USER'], '')).toBe(1);
    expect(createPrismaClient).toHaveBeenCalledOnce();
    expect(said.join('\n')).toContain('no user with that e-mail');
  });

  it('a failure shows neither the message nor a failing disconnect', async () => {
    createPrismaClient.mockReturnValue({
      $transaction: vi.fn().mockRejectedValue(new Error('for a@b.test')),
      $disconnect: vi.fn().mockRejectedValue(new Error('gone')),
    });
    expect(await userRole(['a@b.test', 'USER', '--apply'], URL_OK)).toBe(1);
    expect(said.join('\n')).toContain('user:role failed: Error;');
    expect(said.join('\n')).not.toContain('a@b.test');
  });
});

describe('a password typed at a terminal', () => {
  const terminal = () =>
    Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const settle = () => new Promise(r => setTimeout(r, 20));

  it('swallows a second line typed after a spoiled first one, so that it does not go to the shell', async () => {
    const input = terminal();
    let done = false;
    const read = readNewPassword(input, new PassThrough()).finally(() => {
      done = true;
    });
    input.write('Head\tTail\r');
    for (const part of ['Sec', 'ond\r']) {
      await new Promise(r => setTimeout(r, 600));
      expect(done).toBe(false);
      input.write(part);
    }
    expect(await read).toEqual({ ok: false, reason: 'unusable-key' });
    // all of it was taken, with the echo off, and the echo is on again
    expect(input.readableLength).toBe(0);
    expect(input.setRawMode.mock.calls).toEqual([
      [true],
      [false],
      [true],
      [false],
    ]);
  });

  it.each(['\r', '\u0003', '\u0004'])(
    'ends at once with %j after a spoiled line',
    async key => {
      const input = terminal();
      const read = readNewPassword(input, new PassThrough());
      input.write('Head\t\r');
      await settle();
      const since = Date.now();
      input.write(key);
      expect(await read).toEqual({ ok: false, reason: 'unusable-key' });
      expect(Date.now() - since).toBeLessThan(500);
    }
  );

  it('does not wait when the terminal goes away after a spoiled line', async () => {
    const input = terminal();
    const read = readNewPassword(input, new PassThrough());
    input.write('Head\t\r');
    await settle();
    const since = Date.now();
    input.emit('close');
    expect(await read).toEqual({ ok: false, reason: 'unusable-key' });
    expect(Date.now() - since).toBeLessThan(500);
    expect(() => input.emit('error', new Error('EIO'))).not.toThrow();
  });

  it('ends at once on Ctrl-C at the first line', async () => {
    const input = terminal();
    const read = readNewPassword(input, new PassThrough());
    input.write('\u0003');
    expect(await read).toEqual({ ok: false, reason: 'cancelled' });
  });

  it('survives an error that comes after the terminal went away', async () => {
    const input = terminal();
    const read = readNewPassword(input, new PassThrough());
    input.emit('close');
    expect(() => input.emit('error', new Error('EIO'))).not.toThrow();
    expect(await read).toEqual({ ok: false, reason: 'cancelled' });
  });
});

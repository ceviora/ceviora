import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  canActAsUser,
  personalRoom,
  resolveAnonymousSocketIdentity,
} from '@/app/lib/auth/socket-identity';

afterEach(() => vi.unstubAllEnvs());

describe('anonymous Socket.IO identity', () => {
  it.each([
    ['development without DEV_AUTH_BYPASS', { NODE_ENV: 'development' }],
    [
      'development with DEV_AUTH_BYPASS=false',
      { NODE_ENV: 'development', DEV_AUTH_BYPASS: 'false' },
    ],
    [
      'production with DEV_AUTH_BYPASS=true',
      { NODE_ENV: 'production', DEV_AUTH_BYPASS: 'true' },
    ],
    ['test', { NODE_ENV: 'test', DEV_AUTH_BYPASS: 'true' }],
  ])('ignores the client-supplied userId: %s', (_label, env) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const identity = resolveAnonymousSocketIdentity({
      userId: 'victim-user-id',
    });
    expect(identity).toEqual({
      isAuthenticated: false,
      userId: null,
      user: null,
    });
    // and so the connection does not join anybody's room
    expect(personalRoom(identity.userId)).toBeNull();
  });

  it('honours the userId only with the explicit development opt-in', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('DEV_AUTH_BYPASS', 'true');
    vi.stubEnv('CEVIORA_BIND_LOOPBACK', 'true');
    const identity = resolveAnonymousSocketIdentity(
      { userId: 'test-user' },
      '127.0.0.1'
    );
    expect(identity.userId).toBe('test-user');
    expect(identity.isAuthenticated).toBe(false);
    expect(personalRoom(identity.userId)).toBe('user:test-user');
  });

  it('rejects non-string and oversized ids even with the opt-in', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('DEV_AUTH_BYPASS', 'true');
    vi.stubEnv('CEVIORA_BIND_LOOPBACK', 'true');
    expect(
      resolveAnonymousSocketIdentity({ userId: { $ne: null } }).userId
    ).toBeNull();
    expect(
      resolveAnonymousSocketIdentity({ userId: 'x'.repeat(129) }).userId
    ).toBeNull();
    expect(resolveAnonymousSocketIdentity(undefined).userId).toBeNull();
  });

  it('never builds a "user:null" room', () => {
    expect(personalRoom(null)).toBeNull();
    expect(personalRoom(undefined)).toBeNull();
    expect(personalRoom('')).toBeNull();
  });
});

afterAll(() => {
  vi.resetModules();
});

describe('canActAsUser (Socket.IO event handlers, SEC-R1)', () => {
  it('admits an authenticated connection with a user id', () => {
    expect(canActAsUser({ isAuthenticated: true, userId: 'u1' })).toBe(true);
  });

  it.each([
    ['anonymous, no user id', { isAuthenticated: false, userId: null }],
    [
      'anonymous with a claimed user id (no opt-in)',
      { isAuthenticated: false, userId: 'victim' },
    ],
    [
      'authenticated flag as a truthy string',
      { isAuthenticated: 'true', userId: 'u1' },
    ],
    [
      'authenticated without a user id',
      { isAuthenticated: true, userId: null },
    ],
    ['empty user id', { isAuthenticated: true, userId: '' }],
    ['no data', undefined],
  ])('rejects %s', (_label, data) => {
    expect(canActAsUser(data)).toBe(false);
  });

  it('rejects an anonymous connection with production + DEV_AUTH_BYPASS=true', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DEV_AUTH_BYPASS', 'true');
    expect(canActAsUser({ isAuthenticated: false, userId: 'victim' })).toBe(
      false
    );
  });

  it('admits an anonymous connection with a user id only under the explicit development opt-in', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('DEV_AUTH_BYPASS', 'true');
    vi.stubEnv('CEVIORA_BIND_LOOPBACK', 'true');
    expect(
      canActAsUser({
        isAuthenticated: false,
        userId: 'dev-tester',
        remoteAddress: '127.0.0.1',
      })
    ).toBe(true);
    expect(canActAsUser({ isAuthenticated: false, userId: null })).toBe(false);
  });

  it('server.ts guards every event that reads or writes as the user, before touching the database', () => {
    const source = readFileSync(
      resolve(__dirname, '../../../server.ts'),
      'utf8'
    );
    for (const event of ['notifications:update-preferences']) {
      const start = source.indexOf(`socket.on('${event}', async `);
      expect(start, event).toBeGreaterThan(-1);
      const body = source.slice(start, start + 400);
      expect(body, event).toContain('canActAsUser(socket.data)');
      expect(body.indexOf('canActAsUser'), event).toBeLessThan(
        body.includes('prisma.') ? body.indexOf('prisma.') : Infinity
      );
    }
  });
});

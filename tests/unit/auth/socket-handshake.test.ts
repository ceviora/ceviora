/**
 * PTL-5 / SEC-10 / SEC-8: the Socket.IO handshake resolves the user through resolveUserFromToken (same rule as the
 * HTTP routes), the per-event rate limit wraps the handlers that are registered after it, notification preferences
 * are validated, and refresh / access / websocket tokens are not interchangeable. Real tokens; only the database is mocked.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { signLegacyRefreshToken } from '../../helpers/legacy-refresh-jwt';
import {
  verifyRefreshTokenClaims,
  verifyWebSocketTokenClaims,
} from '@/app/api/_lib/auth/token-claims';
const verifyLegacyRefreshToken = (token: string) =>
  verifyRefreshTokenClaims(
    token,
    process.env['JWT_REFRESH_SECRET'] || process.env['JWT_SECRET']
  );

const SECRET = 'socket-handshake-test-key-0123456789abcdef0123';
vi.stubEnv('JWT_SECRET', SECRET);
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

const PAST = new Date(Date.now() - 60 * 60 * 1000);
const FUTURE = new Date(Date.now() + 60 * 60 * 1000);
// passwordChangedAt one minute ago: tokens signed "now" are newer than this (iat > it), tokens with an old iat are not
const CHANGED = new Date(Date.now() - 60 * 1000);
const base = {
  name: null,
  deletedAt: null,
  lockedUntil: null,
  passwordChangedAt: null,
};
const USERS: Record<string, Record<string, unknown>> = {
  admin: {
    ...base,
    id: 'admin',
    email: 'admin@example.invalid',
    role: 'ADMIN',
  },
  deleted: {
    ...base,
    id: 'deleted',
    email: 'd@example.invalid',
    role: 'USER',
    deletedAt: PAST,
  },
  locked: {
    ...base,
    id: 'locked',
    email: 'l@example.invalid',
    role: 'USER',
    lockedUntil: FUTURE,
  },
  changed: {
    ...base,
    id: 'changed',
    email: 'c@example.invalid',
    role: 'USER',
    passwordChangedAt: CHANGED,
  },
  // the token claims say ADMIN; the database says USER
  demoted: { ...base, id: 'demoted', email: 'm@example.invalid', role: 'USER' },
};
vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) => USERS[where.id] ?? null
      ),
    },
  },
}));
type Auth = typeof import('@/app/api/_lib/auth');
type Handshake = typeof import('@/app/lib/auth/socket-handshake');
let auth: Auth;
let handshake: Handshake;
let jwt: typeof import('jsonwebtoken').default;
beforeAll(async () => {
  vi.resetModules();
  auth = await import('@/app/api/_lib/auth');
  handshake = await import('@/app/lib/auth/socket-handshake');
  jwt = (await import('jsonwebtoken')).default;
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

const payload = (who: string) => ({
  sub: who,
  email: `${who}@example.invalid`,
  role: 'ADMIN',
});
const sign = (claims: object, opts: object = {}, secret = SECRET) =>
  jwt.sign(claims, secret, {
    algorithm: 'HS256',
    expiresIn: '5m',
    issuer: 'ceviora',
    ...opts,
  });

describe('handshake: tokens accepted', () => {
  it('accepts an access token and returns the database user (role from the database, not the claim)', async () => {
    const result = await handshake.authenticateSocketToken(
      auth.signAccessToken(payload('demoted'))
    );
    expect(result).toMatchObject({
      ok: true,
      user: { id: 'demoted', role: 'USER' },
    });
  });

  it('accepts a websocket token (POST /api/auth/websocket-token, signWebSocketToken)', async () => {
    expect(
      await handshake.authenticateSocketToken(
        auth.signWebSocketToken(payload('admin'))
      )
    ).toMatchObject({
      ok: true,
      user: { id: 'admin' },
    });
    const routeStyle = sign(
      { ...payload('admin'), type: 'websocket', purpose: 'dashboard-metrics' },
      { audience: 'ceviora-websocket', expiresIn: '1h' }
    );
    expect((await handshake.authenticateSocketToken(routeStyle)).ok).toBe(true);
  });

  it('does not return the password hash or other columns of the user row', async () => {
    const result = await handshake.authenticateSocketToken(
      auth.signAccessToken(payload('admin'))
    );
    expect(result.ok && Object.keys(result.user).sort()).toEqual([
      'email',
      'id',
      'name',
      'role',
    ]);
  });
});

describe('handshake: tokens refused', () => {
  const reason = async (token: unknown) => {
    const r = await handshake.authenticateSocketToken(token);
    return r.ok ? 'accepted' : r.reason;
  };

  it('a soft-deleted user', async () => {
    expect(await reason(auth.signAccessToken(payload('deleted')))).toBe(
      'user-not-found'
    );
  });
  it('an unknown user', async () => {
    expect(await reason(auth.signAccessToken(payload('nobody')))).toBe(
      'user-not-found'
    );
  });
  it('a locked user', async () => {
    expect(await reason(auth.signAccessToken(payload('locked')))).toBe(
      'user-locked'
    );
  });
  it('a token issued before the password change (iat <= passwordChangedAt)', async () => {
    const old = sign(payload('changed'), { audience: 'ceviora-users' }); // iat now: newer than CHANGED
    expect(await reason(old)).toBe('accepted');
    const iat = Math.floor(CHANGED.getTime() / 1000) - 30;
    expect(
      await reason(
        jwt.sign({ ...payload('changed'), iat }, SECRET, {
          algorithm: 'HS256',
          expiresIn: '5m',
          issuer: 'ceviora',
          audience: 'ceviora-users',
        })
      )
    ).toBe('token-revoked');
    // the same applies to a websocket token
    expect(
      await reason(
        jwt.sign({ ...payload('changed'), type: 'websocket', iat }, SECRET, {
          algorithm: 'HS256',
          expiresIn: '5m',
          issuer: 'ceviora',
          audience: 'ceviora-websocket',
        })
      )
    ).toBe('token-revoked');
  });
  it('a token signed with another key', async () => {
    const foreign = sign(
      payload('admin'),
      { audience: 'ceviora-users' },
      'another-key-0123456789abcdef0123456789'
    );
    expect(await reason(foreign)).toBe('invalid-token');
  });
  it('a refresh token', async () => {
    expect(await reason(signLegacyRefreshToken(payload('admin')))).toBe(
      'invalid-token'
    );
  });
  it('a refresh token signed before `type` / `aud` existed (access issuer / audience missing)', async () => {
    expect(await reason(sign(payload('admin')))).toBe('invalid-token');
  });
  it('an expired token, a token without exp, a token with a future iat', async () => {
    expect(
      await reason(
        sign(payload('admin'), { audience: 'ceviora-users', expiresIn: -10 })
      )
    ).toBe('invalid-token');
    expect(
      await reason(
        jwt.sign(payload('admin'), SECRET, {
          algorithm: 'HS256',
          issuer: 'ceviora',
          audience: 'ceviora-users',
        })
      )
    ).toBe('invalid-token');
    const iat = Math.floor(Date.now() / 1000) + 3600;
    expect(
      await reason(
        jwt.sign({ ...payload('admin'), iat }, SECRET, {
          algorithm: 'HS256',
          expiresIn: '2h',
          issuer: 'ceviora',
          audience: 'ceviora-users',
        })
      )
    ).toBe('invalid-token');
  });
  it('alg none and garbage', async () => {
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: 'admin', exp: 9999999999 })).toString('base64url')}.`;
    expect(await reason(none)).toBe('invalid-token');
    expect(await reason('not-a-jwt')).toBe('invalid-token');
  });
  it('a non-string, empty or oversized token', async () => {
    expect(await reason({ token: 'x' })).toBe('invalid-token');
    expect(await reason('')).toBe('invalid-token');
    expect(
      await reason('a'.repeat(handshake.MAX_SOCKET_TOKEN_LENGTH + 1))
    ).toBe('invalid-token');
  });
  it('a websocket token is not an access token, and an access token is not a websocket token', async () => {
    const { resolveUserFromToken } =
      await import('@/app/api/_lib/auth/request-auth');
    expect(
      (await resolveUserFromToken(auth.signWebSocketToken(payload('admin')))).ok
    ).toBe(false);
    expect(
      (
        await resolveUserFromToken(auth.signAccessToken(payload('admin')), {
          accept: ['websocket'],
        })
      ).ok
    ).toBe(false);
  });
  it('does not tell the client why (same message for deleted / locked; generic for the rest)', () => {
    expect(handshake.handshakeFailureMessage('user-not-found')).toBe(
      handshake.handshakeFailureMessage('user-locked')
    );
    expect(handshake.handshakeFailureMessage('token-revoked')).toBe(
      'Invalid token'
    );
    expect(handshake.handshakeFailureMessage('unavailable')).toBe(
      'Authentication failed'
    );
  });
});

describe('refresh / access / websocket tokens are not interchangeable (SEC-8)', () => {
  it('a refresh token sets type and audience and verifies as one', () => {
    const token = signLegacyRefreshToken(payload('admin'));
    const claims = jwt.decode(token) as Record<string, unknown>;
    expect(claims['type']).toBe('refresh');
    expect(claims['aud']).toBe('ceviora-refresh');
    expect(verifyLegacyRefreshToken(token)?.sub).toBe('admin');
  });
  it('the refresh verifier refuses an access token, a websocket token, a typeless token and one with the wrong audience', () => {
    expect(
      verifyLegacyRefreshToken(auth.signAccessToken(payload('admin')))
    ).toBeNull();
    expect(
      verifyLegacyRefreshToken(auth.signWebSocketToken(payload('admin')))
    ).toBeNull();
    expect(verifyLegacyRefreshToken(sign(payload('admin')))).toBeNull(); // the old shape: no type, no aud
    expect(
      verifyLegacyRefreshToken(sign({ ...payload('admin'), type: 'refresh' }))
    ).toBeNull(); // type, but no aud
    expect(
      verifyLegacyRefreshToken(
        sign(payload('admin'), { audience: 'ceviora-refresh' })
      )
    ).toBeNull(); // aud, but no type
    expect(
      verifyLegacyRefreshToken(
        sign(
          { ...payload('admin'), type: 'refresh' },
          { audience: 'ceviora-users' }
        )
      )
    ).toBeNull();
  });
  it('verifyAccessToken and verifyWebSocketTokenClaims refuse a refresh token', () => {
    const refresh = signLegacyRefreshToken(payload('admin'));
    expect(auth.verifyAccessToken(refresh)).toBeNull();
    expect(verifyWebSocketTokenClaims(refresh)).toBeNull();
  });
  it('verifyWebSocketTokenClaims refuses an access token and requires the websocket audience', () => {
    expect(
      verifyWebSocketTokenClaims(auth.signAccessToken(payload('admin')))
    ).toBeNull();
    expect(
      verifyWebSocketTokenClaims(
        sign({ ...payload('admin'), type: 'websocket' })
      )
    ).toBeNull();
    expect(
      verifyWebSocketTokenClaims(auth.signWebSocketToken(payload('admin')))?.sub
    ).toBe('admin');
  });
  it('an access token carrying type: refresh is still refused as an access token', () => {
    const forged = sign(
      { ...payload('admin'), type: 'refresh' },
      { audience: 'ceviora-users' }
    );
    expect(auth.verifyAccessToken(forged)).toBeNull();
  });
});

describe('applySocketEventRateLimit (SEC-10)', () => {
  const makeSocket = () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const socket = {
      on(event: string, listener: (...args: unknown[]) => unknown) {
        handlers.set(event, listener);
        return socket;
      },
    };
    return { socket, handlers };
  };

  it('limits a handler registered AFTER it is installed, under the real event name', async () => {
    const { RATE_LIMITED_SOCKET_EVENTS, applySocketEventRateLimit } =
      await import('@/app/lib/auth/socket-rate-limit');
    expect(RATE_LIMITED_SOCKET_EVENTS).toContain(
      'notifications:update-preferences'
    );
    const { socket, handlers } = makeSocket();
    let allowed = true;
    const limited = vi.fn();
    applySocketEventRateLimit(socket, () => allowed, limited);
    const run = vi.fn();
    socket.on('notifications:update-preferences', run);
    handlers.get('notifications:update-preferences')!([{ channel: 'EMAIL' }]);
    expect(run).toHaveBeenCalledWith([{ channel: 'EMAIL' }]);
    allowed = false;
    handlers.get('notifications:update-preferences')!([{ channel: 'EMAIL' }]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(limited).toHaveBeenCalledWith('notifications:update-preferences');
  });

  it('does not wrap other events, and does not cover a handler registered before it (why order matters)', async () => {
    const { applySocketEventRateLimit } =
      await import('@/app/lib/auth/socket-rate-limit');
    const { socket, handlers } = makeSocket();
    const early = vi.fn();
    socket.on('notifications:update-preferences', early); // registered before the wrapper
    applySocketEventRateLimit(socket, () => false, vi.fn());
    const other = vi.fn();
    socket.on('disconnect', other);
    handlers.get('disconnect')!();
    handlers.get('notifications:update-preferences')!();
    expect(other).toHaveBeenCalledTimes(1);
    expect(early).toHaveBeenCalledTimes(1); // not limited: the wrapper came too late
  });

  it('server.ts installs it before it registers any handler, and the limited names are real events', () => {
    const src = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');
    const install = src.indexOf('applySocketEventRateLimit(\n');
    expect(install).toBeGreaterThan(0);
    for (const first of ["socket.on('notifications:update-preferences'"]) {
      expect(src.indexOf(first), first).toBeGreaterThan(install);
    }
  });

  it('every limited name is registered by server.ts as socket.on(<name>)', async () => {
    const { RATE_LIMITED_SOCKET_EVENTS } =
      await import('@/app/lib/auth/socket-rate-limit');
    const src = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');
    for (const name of RATE_LIMITED_SOCKET_EVENTS) {
      expect(src, name).toContain(`socket.on('${name}'`);
    }
  });
});

describe('handshake order in server.ts (CRO-3)', () => {
  it('refuses with the handshake message after resolving the token and before counting the connection', () => {
    const src = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');
    const resolved = src.indexOf('authenticateSocketToken(token)');
    const refused = src.indexOf('return next(new Error(handshake.message))');
    const counted = src.indexOf('incrementConnection(user.id)');
    expect(resolved).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(resolved);
    expect(counted).toBeGreaterThan(refused);
  });
  it('the anonymous path records clientIP, which keys its rate limit', () => {
    const src = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');
    const anon = src.indexOf('resolveAnonymousSocketIdentity(');
    const set = src.indexOf('socket.data.clientIP = clientIP;', anon);
    expect(set).toBeGreaterThan(anon);
    expect(set).toBeLessThan(src.indexOf('authenticateSocketToken(token)'));
  });
});

describe('buildPreferenceUpsert (CRO-1): partial updates keep stored values', () => {
  const build = async (input: unknown) => {
    const { notificationPreferencesSchema, buildPreferenceUpsert } =
      await import('@/app/lib/socket-handlers/notification-preferences');
    const parsed = notificationPreferencesSchema.safeParse([input]);
    if (!parsed.success) throw new Error('schema rejected');
    return buildPreferenceUpsert('u1', parsed.data[0]!);
  };

  it('omitted settings and severityFilter are not keys of update; create defaults to {} and []', async () => {
    const args = await build({ channel: 'EMAIL', isEnabled: false });
    expect(args.where).toEqual({
      userId_channel: { userId: 'u1', channel: 'EMAIL' },
    });
    expect(args.update).toEqual({ isEnabled: false });
    expect('settings' in args.update).toBe(false);
    expect('severityFilter' in args.update).toBe(false);
    expect(args.create).toEqual({
      userId: 'u1',
      channel: 'EMAIL',
      isEnabled: false,
      settings: {},
      severityFilter: [],
    });
  });

  it('provided fields are written on both update and create', async () => {
    const args = await build({
      channel: 'WEBHOOK',
      isEnabled: true,
      settings: { url: 'https://hooks.example.com/x' },
      severityFilter: ['HIGH'],
    });
    expect(args.update).toEqual({
      isEnabled: true,
      settings: { url: 'https://hooks.example.com/x' },
      severityFilter: ['HIGH'],
    });
    expect(args.create).toMatchObject({
      settings: { url: 'https://hooks.example.com/x' },
      severityFilter: ['HIGH'],
    });
  });

  it('an explicit empty severityFilter is written (it clears the filter), unlike an omitted one', async () => {
    const args = await build({
      channel: 'SLACK',
      isEnabled: true,
      severityFilter: [],
    });
    expect(args.update).toEqual({ isEnabled: true, severityFilter: [] });
  });

  it('the user id comes from the argument, never from the payload (strict schema refuses a userId)', async () => {
    await expect(
      build({ channel: 'EMAIL', isEnabled: true, userId: 'victim' })
    ).rejects.toThrow('schema rejected');
  });

  it('server.ts saves every preference through savePreference', () => {
    const src = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');
    expect(src).toContain('savePreference(prisma, socket.data.userId, pref)');
  });
});

describe('rate-limit keys (SEC-5)', () => {
  const root = resolve(__dirname, '../../..');
  const server = readFileSync(resolve(root, 'server.ts'), 'utf8');

  it('one handshake middleware guards the default namespace', () => {
    expect(server).toContain('io.use(socketAuthMiddleware)');
  });
  it('the key of an unauthenticated connection is the address, never an id the client named', () => {
    expect(server).toContain('`user:${socket.data.userId}`');
    expect(server).toContain(
      '`ip:${socket.data.clientIP ?? socket.handshake.address}`'
    );
    expect(server).not.toContain(
      '${socket.data.userId ?? socket.data.remoteAddress'
    );
  });
});

describe('notifications:update-preferences payload (SEC-10)', () => {
  it('accepts a valid payload', async () => {
    const { notificationPreferencesSchema } =
      await import('@/app/lib/socket-handlers/notification-preferences');
    expect(
      notificationPreferencesSchema.safeParse([
        {
          channel: 'EMAIL',
          isEnabled: true,
          settings: {},
          severityFilter: ['HIGH', 'CRITICAL'],
        },
        { channel: 'SLACK', isEnabled: false },
      ]).success
    ).toBe(true);
    expect(notificationPreferencesSchema.safeParse([]).success).toBe(true);
  });

  it.each([
    ['not an array', { channel: 'EMAIL', isEnabled: true }],
    ['null', null],
    ['a string', 'EMAIL'],
    ['an unknown channel', [{ channel: 'FAX', isEnabled: true }]],
    ['isEnabled as a string', [{ channel: 'EMAIL', isEnabled: 'yes' }]],
    ['no isEnabled', [{ channel: 'EMAIL' }]],
    [
      'an unknown severity',
      [{ channel: 'EMAIL', isEnabled: true, severityFilter: ['SEVERE'] }],
    ],
    [
      'settings as an array',
      [{ channel: 'EMAIL', isEnabled: true, settings: [1] }],
    ],
    [
      'settings with an unknown key',
      [
        {
          channel: 'EMAIL',
          isEnabled: true,
          settings: { blob: 'x'.repeat(20_000) },
        },
      ],
    ],
    [
      'a webhook to the metadata address',
      [
        {
          channel: 'WEBHOOK',
          isEnabled: true,
          settings: { url: 'http://169.254.169.254/' },
        },
      ],
    ],
    [
      'a Slack webhook that is not hooks.slack.com',
      [
        {
          channel: 'SLACK',
          isEnabled: true,
          settings: { webhookUrl: 'https://internal.example.com/services/x' },
        },
      ],
    ],
    [
      'an unknown key (mass assignment)',
      [{ channel: 'EMAIL', isEnabled: true, userId: 'someone-else' }],
    ],
    [
      'a duplicate channel',
      [
        { channel: 'EMAIL', isEnabled: true },
        { channel: 'EMAIL', isEnabled: false },
      ],
    ],
    [
      'too many entries',
      Array.from({ length: 6 }, () => ({ channel: 'EMAIL', isEnabled: true })),
    ],
  ])('rejects %s', async (_label, input) => {
    const { notificationPreferencesSchema } =
      await import('@/app/lib/socket-handlers/notification-preferences');
    expect(notificationPreferencesSchema.safeParse(input).success).toBe(false);
  });

  it('server.ts validates before it touches the database', () => {
    const src = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');
    const start = src.indexOf("socket.on('notifications:update-preferences'");
    const body = src.slice(start, start + 1200);
    expect(body.indexOf('canActAsUser(socket.data)')).toBeGreaterThan(-1);
    expect(
      body.indexOf('notificationPreferencesSchema.safeParse')
    ).toBeGreaterThan(body.indexOf('canActAsUser'));
    expect(
      body.indexOf('notificationPreferencesSchema.safeParse')
    ).toBeLessThan(body.indexOf('savePreference('));
  });

  it('is the schema of POST /api/notifications/preferences too (one schema for both entry points)', async () => {
    const socketSide =
      await import('@/app/lib/socket-handlers/notification-preferences');
    const shared = await import('@/app/lib/notifications/preference-schema');
    expect(socketSide.notificationPreferencesSchema).toBe(
      shared.notificationPreferencesSchema
    );
  });
});

describe('the server bundle needs no Next.js request context', () => {
  it('the handshake, the resolution and the rate limit import nothing from next/*', () => {
    for (const file of [
      'app/api/_lib/auth/user-resolution.ts',
      'app/lib/auth/socket-handshake.ts',
      'app/lib/auth/socket-rate-limit.ts',
      'app/lib/socket-handlers/notification-preferences.ts',
      'lib/client-ip.ts',
    ]) {
      expect(
        readFileSync(resolve(__dirname, '../../..', file), 'utf8'),
        file
      ).not.toMatch(/from 'next\//);
    }
  });
  it('server.ts no longer verifies tokens itself or reads the user row', () => {
    const src = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');
    expect(src).not.toMatch(/jwt\.verify|from 'jsonwebtoken'/);
    expect(src).toContain('authenticateSocketToken(token)');
  });
});

/**
 * The login route: same-origin only (403, before the rate limiter and the database), JSON only (415), and a body of
 * the right shape (400). A cross-site form cannot send application/json without a preflight.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

const findUnique = vi.fn();
const rateLimiter = vi.fn(async () => null);
vi.mock('@/app/lib/prisma', () => ({ prisma: { user: { findUnique } } }));
vi.mock('@/app/api/_lib/middleware/rateLimiter', () => ({ rateLimiter }));
vi.mock('@/app/api/_lib/auth', () => ({
  setAuthCookies: vi.fn(),
  signWebSocketToken: vi.fn(),
}));

const { POST } = await import('@/app/api/auth/login/route');

beforeEach(() => {
  findUnique.mockReset();
  rateLimiter.mockClear();
});

const SAME = { 'sec-fetch-site': 'same-origin' };
const post = (
  contentType: string | null,
  body: string,
  extra: Record<string, string> = SAME
) =>
  POST(
    new NextRequest('http://localhost:33000/api/auth/login', {
      method: 'POST',
      headers: {
        host: 'localhost:33000',
        ...(contentType ? { 'content-type': contentType } : {}),
        ...extra,
      },
      body,
    })
  );

const json = JSON.stringify({ email: 'a@example.com', password: 'x' });

describe('POST /api/auth/login origin', () => {
  it.each([
    ['Sec-Fetch-Site: cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['a cross-origin Origin', { origin: 'https://evil.example' }],
    ['Origin: null', { origin: 'null' }],
    ['neither header', {}],
  ])(
    'rejects %s (403) before the rate limiter and the database',
    async (_label, extra) => {
      const res = await post('application/json', json, extra);
      expect(res.status).toBe(403);
      expect(rateLimiter).not.toHaveBeenCalled();
      expect(findUnique).not.toHaveBeenCalled();
    }
  );

  it('rejects a cross-origin request before it checks the Content-Type (403, not 415)', async () => {
    const res = await post('text/plain', json, {
      'sec-fetch-site': 'cross-site',
    });
    expect(res.status).toBe(403);
  });
});

describe('POST /api/auth/login Content-Type', () => {
  it.each([
    'text/plain',
    'text/plain;charset=UTF-8',
    'application/x-www-form-urlencoded',
    'multipart/form-data; boundary=x',
    'application/json-patch+json',
    'application/jsonx',
    'text/plain; x=application/json',
    'text/plain, application/json',
  ])('rejects %s (415) before touching the database', async type => {
    const res = await post(type, json);
    expect(res.status).toBe(415);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('rejects a missing Content-Type', async () => {
    // a string body makes the Request default to text/plain
    expect((await post(null, json)).status).toBe(415);
  });

  it.each([
    'application/json',
    'application/json; charset=utf-8',
    'APPLICATION/JSON',
  ])('accepts %s', async type => {
    findUnique.mockResolvedValue(null);
    expect((await post(type, json)).status).toBe(401);
  });
});

describe('POST /api/auth/login body', () => {
  it.each([
    ['an array', '[]'],
    ['null', 'null'],
    ['a number email', JSON.stringify({ email: 1, password: 'x' })],
    ['an object password', JSON.stringify({ email: 'a@b.c', password: {} })],
    ['an empty email', JSON.stringify({ email: '', password: 'x' })],
    ['a missing password', JSON.stringify({ email: 'a@b.c' })],
    [
      'an oversized email',
      JSON.stringify({ email: 'a'.repeat(300), password: 'x' }),
    ],
    [
      'an oversized password',
      JSON.stringify({ email: 'a@b.c', password: 'x'.repeat(2000) }),
    ],
    [
      'an operator object as email',
      JSON.stringify({ email: { contains: '' }, password: 'x' }),
    ],
  ])('answers 400, not 500, for %s', async (_label, body) => {
    const res = await post('application/json', body);
    expect(res.status).toBe(400);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('answers 400 for invalid JSON', async () => {
    expect((await post('application/json', '{')).status).toBe(400);
  });
});

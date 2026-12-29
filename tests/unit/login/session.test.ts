// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { isSignedIn } from '@/app/login/session';

describe('isSignedIn (SEC-1)', () => {
  it('cookie が無ければ確かめずに false', async () => {
    const resolve = vi.fn();
    expect(await isSignedIn(undefined, resolve)).toBe(false);
    expect(await isSignedIn('', resolve)).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('API と同じ解決で利用者が取れたときだけ true', async () => {
    const ok = vi.fn(async () => ({
      ok: true as const,
      user: { id: 'u', email: 'a@example.test', role: 'USER', name: null },
    }));
    expect(await isSignedIn('t', ok)).toBe(true);
    expect(ok).toHaveBeenCalledWith('t');
  });

  it.each([
    'invalid-token',
    'user-not-found',
    'user-locked',
    'token-revoked',
    'unavailable',
  ] as const)(
    '%s なら false（失効した token で /dashboard に送らない）',
    async reason => {
      expect(
        await isSignedIn('t', async () => ({ ok: false as const, reason }))
      ).toBe(false);
    }
  );
});

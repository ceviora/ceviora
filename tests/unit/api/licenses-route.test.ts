// @vitest-environment node
import { NextRequest, NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const requireRequestUser = vi.fn();
const readLicenses = vi.fn();

vi.mock('@/app/api/_lib/auth/request-auth', () => ({ requireRequestUser }));
vi.mock('@/app/lib/licenses/file', () => ({
  LICENSES_FILENAME: 'third-party-licenses.txt',
  readLicenses,
}));
vi.mock('@/app/lib/supply-chain/management-http', () => ({
  readRateLimited: (handler: unknown) => handler,
}));

const call = async () => {
  const { GET } = await import('@/app/api/licenses/route');
  return GET(new NextRequest('http://localhost/api/licenses'), undefined);
};

beforeEach(() => {
  requireRequestUser.mockReset();
  readLicenses.mockReset();
});

describe('GET /api/licenses', () => {
  it('認証が無ければ 401 を返し、ファイルを読まない', async () => {
    requireRequestUser.mockResolvedValue({
      response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    });
    const response = await call();
    expect(response.status).toBe(401);
    expect(readLicenses).not.toHaveBeenCalled();
  });

  it('ログインしていれば本文をダウンロードの形で返す', async () => {
    requireRequestUser.mockResolvedValue({ user: { id: 'u1', role: 'USER' } });
    readLicenses.mockResolvedValue('license text');
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('license text');
    expect(response.headers.get('content-type')).toContain('text/plain');
    expect(response.headers.get('content-disposition')).toContain(
      'attachment; filename="third-party-licenses.txt"'
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('未生成なら 404（内部の事情は出さない）', async () => {
    requireRequestUser.mockResolvedValue({ user: { id: 'u1', role: 'USER' } });
    readLicenses.mockResolvedValue(null);
    const response = await call();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Not found' });
  });
});

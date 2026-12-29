/**
 * GET /api/metrics: the previous scrape token accepted during rotation (METRICS_SCRAPE_TOKEN_PREVIOUS[_FILE]).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { signAccessToken } from '@/app/api/_lib/auth';

vi.stubEnv('JWT_SECRET', 'metrics-health-test-key-0123456789abcdef');

// Per-test env changes restored one by one: vi.unstubAllEnvs() would also drop the stubs other test files of the
// same worker made at their top level (vitest runs with isolate: false).
const savedEnv = new Map<string, string | undefined>();
function setEnv(key: string, value: string) {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  process.env[key] = value;
}
function restoreEnv() {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
}

const mocks = vi.hoisted(() => ({
  users: {
    admin: { id: 'admin', email: 'admin@example.invalid', role: 'ADMIN' },
    user: { id: 'user', email: 'user@example.invalid', role: 'USER' },
  } as Record<string, { id: string; email: string; role: string }>,
  userFind: vi.fn(),
  metrics: vi.fn(async () => '# HELP up\nup 1\n'),
}));

mocks.userFind.mockImplementation(
  async ({ where }: { where: { id: string } }) => {
    const u = mocks.users[where.id];
    return u
      ? {
          ...u,
          name: null,
          deletedAt: null,
          lockedUntil: null,
          passwordChangedAt: null,
        }
      : null;
  }
);

vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: mocks.userFind } },
}));
vi.mock('@/app/lib/monitoring/metrics', () => ({
  default: { metrics: mocks.metrics, contentType: 'text/plain; version=0.0.4' },
}));
const CURRENT = 'a'.repeat(64);
const PREVIOUS = 'b'.repeat(64);
const inDays = (d: number) =>
  new Date(Date.now() + d * 86_400_000).toISOString();

function req(authorization?: string) {
  const headers: Record<string, string> = { host: 'localhost:33000' };
  if (authorization) headers.authorization = authorization;
  return new NextRequest('http://localhost:33000/api/metrics', { headers });
}

describe('GET /api/metrics: previous scrape token', () => {
  let GET: (r: NextRequest) => Promise<Response>;
  let dir: string;
  const scrape = async (t: string) => (await GET(req(`Bearer ${t}`))).status;
  const load = async () => {
    vi.resetModules();
    ({ GET } = await import('@/app/api/metrics/route'));
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    restoreEnv();
    dir = mkdtempSync(path.join(tmpdir(), 'metrics-prev-'));
    for (const k of [
      'METRICS_SCRAPE_TOKEN',
      'METRICS_SCRAPE_TOKEN_FILE',
      'METRICS_SCRAPE_TOKEN_PREVIOUS',
      'METRICS_SCRAPE_TOKEN_PREVIOUS_FILE',
    ])
      setEnv(k, '');
    setEnv('METRICS_SCRAPE_TOKEN', CURRENT);
    setEnv('METRICS_SCRAPE_TOKEN_PREVIOUS', PREVIOUS);
    setEnv('METRICS_SCRAPE_TOKEN_PREVIOUS_EXPIRES_AT', inDays(2));
    await load();
  });
  afterEach(() => {
    restoreEnv();
    rmSync(dir, { recursive: true, force: true });
  });

  it('200 with the current token and with the previous token', async () => {
    expect(await scrape(CURRENT)).toBe(200);
    expect(await scrape(PREVIOUS)).toBe(200);
  });

  it('401 for a token that is neither (same length, shorter, longer, empty)', async () => {
    for (const t of ['c'.repeat(64), 'b'.repeat(63), 'b'.repeat(65), '']) {
      expect(await scrape(t)).toBe(401);
    }
    expect(mocks.metrics).not.toHaveBeenCalled();
  });

  it('an empty previous token is ignored (an empty bearer does not match)', async () => {
    setEnv('METRICS_SCRAPE_TOKEN_PREVIOUS', '');
    await load();
    expect(await scrape(CURRENT)).toBe(200);
    expect(await scrape(PREVIOUS)).toBe(401);
    expect(await scrape('')).toBe(401);
  });

  it('a previous token shorter than 32 characters is ignored', async () => {
    const short = 'p'.repeat(31);
    setEnv('METRICS_SCRAPE_TOKEN_PREVIOUS', short);
    await load();
    expect(await scrape(short)).toBe(401);
    expect(await scrape(CURRENT)).toBe(200);
  });

  it('a previous token equal to the current one works', async () => {
    setEnv('METRICS_SCRAPE_TOKEN_PREVIOUS', CURRENT);
    await load();
    expect(await scrape(CURRENT)).toBe(200);
    expect(await scrape(PREVIOUS)).toBe(401);
  });

  it('METRICS_SCRAPE_TOKEN_PREVIOUS_FILE wins over the env value', async () => {
    const f = path.join(dir, 'prev');
    writeFileSync(f, `${'d'.repeat(64)}\n`);
    setEnv('METRICS_SCRAPE_TOKEN_PREVIOUS_FILE', f);
    await load();
    expect(await scrape('d'.repeat(64))).toBe(200);
    expect(await scrape(PREVIOUS)).toBe(401);
  });

  it('an unreadable previous file disables the previous token (not the env value), the current token still works', async () => {
    setEnv('METRICS_SCRAPE_TOKEN_PREVIOUS_FILE', path.join(dir, 'missing'));
    await load();
    expect(await scrape(PREVIOUS)).toBe(401);
    expect(await scrape(CURRENT)).toBe(200);
  });

  it('a previous token alone (no current token) opens nothing', async () => {
    setEnv('METRICS_SCRAPE_TOKEN', '');
    await load();
    expect(await scrape(PREVIOUS)).toBe(401);
    expect(await scrape(CURRENT)).toBe(401);
  });

  it('the previous token is dropped without, with an invalid, a past or a too distant expiry date', async () => {
    for (const at of ['', 'not a date', inDays(-1), inDays(8)]) {
      setEnv('METRICS_SCRAPE_TOKEN_PREVIOUS_EXPIRES_AT', at);
      await load();
      expect(await scrape(PREVIOUS)).toBe(401);
      expect(await scrape(CURRENT)).toBe(200);
    }
  });

  it('the expiry date is judged against the injected now', async () => {
    const { getMetricsScrapePreviousToken } =
      await import('@/app/api/_lib/auth/metrics-auth');
    const expiry = Date.parse(
      process.env.METRICS_SCRAPE_TOKEN_PREVIOUS_EXPIRES_AT!
    );
    expect(getMetricsScrapePreviousToken(new Date(expiry - 1000))).toBe(
      PREVIOUS
    );
    expect(getMetricsScrapePreviousToken(new Date(expiry))).toBe('');
    expect(
      getMetricsScrapePreviousToken(new Date(expiry - 8 * 86_400_000))
    ).toBe('');
  });

  it('an unreadable file is cached as empty and warned about once per path', async () => {
    setEnv('METRICS_SCRAPE_TOKEN_PREVIOUS_FILE', path.join(dir, 'missing'));
    await load();
    const { logger } = await import('@/app/lib/monitoring/logger');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    expect(await scrape(PREVIOUS)).toBe(401);
    expect(await scrape(PREVIOUS)).toBe(401);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

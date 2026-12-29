/**
 * GET /api/metrics: the Prometheus scrape token (METRICS_SCRAPE_TOKEN as Bearer) or an ADMIN session.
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
const SCRAPE = 'a'.repeat(64);

function req(url: string, who?: 'admin' | 'user', authorization?: string) {
  const headers: Record<string, string> = { host: 'localhost:33000' };
  if (authorization) headers.authorization = authorization;
  else if (who) {
    const u = mocks.users[who]!;
    headers.authorization = `Bearer ${signAccessToken({ sub: u.id, email: u.email, role: u.role })}`;
  }
  return new NextRequest(`http://localhost:33000${url}`, { headers });
}

describe('GET /api/metrics', () => {
  let GET: (r: NextRequest) => Promise<Response>;
  beforeEach(async () => {
    vi.clearAllMocks();
    setEnv('METRICS_SCRAPE_TOKEN', SCRAPE);
    vi.resetModules();
    ({ GET } = await import('@/app/api/metrics/route'));
  });
  afterEach(() => restoreEnv());

  it('401 without a token', async () => {
    expect((await GET(req('/api/metrics'))).status).toBe(401);
    expect(mocks.metrics).not.toHaveBeenCalled();
  });

  it('401 for a wrong token (same length, shorter, longer)', async () => {
    for (const t of ['b'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'x']) {
      expect(
        (await GET(req('/api/metrics', undefined, `Bearer ${t}`))).status
      ).toBe(401);
    }
    expect(mocks.metrics).not.toHaveBeenCalled();
  });

  it('200 with the scrape token, and the body is the Prometheus text', async () => {
    const res = await GET(req('/api/metrics', undefined, `Bearer ${SCRAPE}`));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('up 1');
  });

  it('with METRICS_SCRAPE_TOKEN unset the token path is closed, even for an empty or any bearer', async () => {
    setEnv('METRICS_SCRAPE_TOKEN', '');
    for (const h of [
      `Bearer ${SCRAPE}`,
      'Bearer ',
      'Bearer undefined',
      'Bearer ',
    ]) {
      expect((await GET(req('/api/metrics', undefined, h))).status).toBe(401);
    }
    expect(mocks.metrics).not.toHaveBeenCalled();
  });

  it('200 for an ADMIN session', async () => {
    expect((await GET(req('/api/metrics', 'admin'))).status).toBe(200);
  });

  it('403 for a USER session', async () => {
    expect((await GET(req('/api/metrics', 'user'))).status).toBe(403);
    expect(mocks.metrics).not.toHaveBeenCalled();
  });
});

describe('GET /api/metrics: the scrape token itself', () => {
  let GET: (r: NextRequest) => Promise<Response>;
  let dir: string;
  const write = (name: string, content: string) => {
    const f = path.join(dir, name);
    writeFileSync(f, content);
    return f;
  };
  const scrape = (t: string) =>
    GET(req('/api/metrics', undefined, `Bearer ${t}`));

  beforeEach(async () => {
    vi.clearAllMocks();
    restoreEnv();
    dir = mkdtempSync(path.join(tmpdir(), 'metrics-token-'));
    vi.resetModules();
    ({ GET } = await import('@/app/api/metrics/route'));
  });
  afterEach(() => {
    restoreEnv();
    rmSync(dir, { recursive: true, force: true });
  });

  it('the env value is trimmed (a trailing newline from a file or a .env line does not break the match)', async () => {
    setEnv('METRICS_SCRAPE_TOKEN', `  ${SCRAPE}\n`);
    expect((await scrape(SCRAPE)).status).toBe(200);
  });

  it.each(['', 'short', 'a'.repeat(31), ' '.repeat(40)])(
    'METRICS_SCRAPE_TOKEN=%j counts as unset: the same bearer is refused',
    async value => {
      setEnv('METRICS_SCRAPE_TOKEN', value);
      for (const t of [value, value.trim(), 'a'.repeat(31)]) {
        if (t) expect((await scrape(t)).status).toBe(401);
      }
      expect(mocks.metrics).not.toHaveBeenCalled();
    }
  );

  it('32 characters is the minimum', async () => {
    setEnv('METRICS_SCRAPE_TOKEN', 'z'.repeat(32));
    expect((await scrape('z'.repeat(32))).status).toBe(200);
  });

  it('METRICS_SCRAPE_TOKEN_FILE: the file content (trimmed) is the token, and it wins over METRICS_SCRAPE_TOKEN', async () => {
    const file = write('t', `${'f'.repeat(40)}\n`);
    setEnv('METRICS_SCRAPE_TOKEN_FILE', file);
    setEnv('METRICS_SCRAPE_TOKEN', SCRAPE);
    expect((await scrape('f'.repeat(40))).status).toBe(200);
    expect((await scrape(SCRAPE)).status).toBe(401);
  });

  it('the file is read on first use, not at import', async () => {
    const file = path.join(dir, 'late');
    setEnv('METRICS_SCRAPE_TOKEN_FILE', file);
    // the file does not exist when the route is imported (beforeEach) and is created afterwards
    writeFileSync(file, 'l'.repeat(40));
    expect((await scrape('l'.repeat(40))).status).toBe(200);
  });

  it('a file that cannot be read closes the token path, even with METRICS_SCRAPE_TOKEN set (fail-closed)', async () => {
    setEnv('METRICS_SCRAPE_TOKEN_FILE', path.join(dir, 'missing'));
    setEnv('METRICS_SCRAPE_TOKEN', SCRAPE);
    expect((await scrape(SCRAPE)).status).toBe(401);
    expect(mocks.metrics).not.toHaveBeenCalled();
  });

  it('a file with a short content counts as unset', async () => {
    const file = write('short', 'tiny');
    setEnv('METRICS_SCRAPE_TOKEN_FILE', file);
    expect((await scrape('tiny')).status).toBe(401);
  });

  it('an ADMIN session still works when the token path is closed', async () => {
    setEnv('METRICS_SCRAPE_TOKEN_FILE', path.join(dir, 'missing'));
    expect((await GET(req('/api/metrics', 'admin'))).status).toBe(200);
  });
});

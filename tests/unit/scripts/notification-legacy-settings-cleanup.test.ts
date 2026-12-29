// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  disconnect: vi.fn(async () => undefined),
  createPrismaClient: vi.fn(),
  cleanup: vi.fn(),
}));
vi.mock('@/lib/load-env', () => ({}));
vi.mock('@/lib/prisma-client', () => ({
  createPrismaClient: mocks.createPrismaClient,
}));
vi.mock(
  '@/app/lib/notifications/legacy-settings-cleanup',
  async importOriginal => ({
    ...(await importOriginal<
      typeof import('@/app/lib/notifications/legacy-settings-cleanup')
    >()),
    cleanupLegacyNotificationSettings: mocks.cleanup,
  })
);

import { LegacySettingsLeftError } from '@/app/lib/notifications/legacy-settings-cleanup';
import { main, planRun } from '@/scripts/notification-legacy-settings-cleanup';

describe('planRun', () => {
  it('--apply needs DATABASE_URL from the environment; a dry-run does not', () => {
    expect(planRun(['--apply'], undefined).refusal).toMatch(/DATABASE_URL/);
    expect(planRun(['--apply'], '').refusal).not.toBeNull();
    expect(planRun(['--apply'], 'postgresql://h/db').refusal).toBeNull();
    expect(planRun([], undefined)).toEqual({ apply: false, refusal: null });
  });

  it('exit 1 and no connection for --apply without DATABASE_URL (a real run)', () => {
    const env = { ...process.env };
    delete env['DATABASE_URL'];
    const run = spawnSync(
      'pnpm',
      [
        'exec',
        'tsx',
        'scripts/notification-legacy-settings-cleanup.ts',
        '--apply',
      ],
      { env, encoding: 'utf8', timeout: 60_000 }
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/DATABASE_URL must be set/);
    expect(run.stdout).not.toContain('Target:');
  });
});

describe('main', () => {
  const run = async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(
      (...a) => void out.push(a.join(' '))
    );
    vi.spyOn(console, 'error').mockImplementation(
      (...a) => void err.push(a.join(' '))
    );
    const code = await main(argv);
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const connect = () =>
    mocks.createPrismaClient.mockReturnValue({ $disconnect: mocks.disconnect });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('a dry-run counts, does not apply, and disconnects', async () => {
    connect();
    mocks.cleanup.mockResolvedValue({ rows: 2 });
    const result = await run([]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      '2 e-mail setting row(s) would change (dry-run; pass --apply)'
    );
    expect(mocks.cleanup).toHaveBeenCalledWith(expect.anything(), false);
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });

  it('rows left after --apply: the message, exit 1, disconnected', async () => {
    connect();
    mocks.cleanup.mockRejectedValue(new LegacySettingsLeftError());
    const result = await run([]);
    expect(result.code).toBe(1);
    expect(result.err).toContain('Rows that should have been cleaned are left');
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });

  it('any other failure shows the code only, never the message', async () => {
    connect();
    mocks.cleanup.mockRejectedValue(
      Object.assign(new Error('statement text with a value'), { code: 'P2010' })
    );
    const result = await run([]);
    expect(result.code).toBe(1);
    expect(result.err).toContain('(P2010)');
    expect(result.err).not.toContain('statement text');
  });
});

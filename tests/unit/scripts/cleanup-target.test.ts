// @vitest-environment node
/** What belongs to the cleanup script itself: main (a failing disconnect, the refusal of --apply) and the re-export. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  cleanup: vi.fn(),
  createPrismaClient: vi.fn(),
}));
vi.mock('@/lib/load-env', () => ({}));
vi.mock('@/lib/prisma-client', () => ({
  createPrismaClient: mocks.createPrismaClient,
}));
vi.mock('@/app/lib/notifications/credentials-cleanup', () => ({
  cleanupNotificationCredentials: mocks.cleanup,
}));

type Script = typeof import('@/scripts/notification-credentials-cleanup');
const load = async (): Promise<Script> => {
  vi.resetModules();
  return import('@/scripts/notification-credentials-cleanup');
};

describe('describeTarget', () => {
  it('is the shared rule of scripts/lib/db-target.ts (re-exported, not a copy)', async () => {
    const { describeTarget } = await load();
    const shared = await import('@/scripts/lib/db-target');
    expect(describeTarget).toBe(shared.describeTarget);
  });
});

describe('main', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('--apply with an empty DATABASE_URL at start exits 1 and creates no client', async () => {
    vi.stubEnv('DATABASE_URL', '');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { main } = await load();
    expect(await main(['--apply'])).toBe(1);
    expect(mocks.createPrismaClient).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('DATABASE_URL must be set')
    );
  });

  it('a disconnect that fails (with a message) does not change the result or print the message', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://user@db.example:5432/x');
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(
      (...a) => void out.push(a.join(' '))
    );
    vi.spyOn(console, 'error').mockImplementation(
      (...a) => void out.push(a.join(' '))
    );
    mocks.createPrismaClient.mockReturnValue({
      $disconnect: vi
        .fn()
        .mockRejectedValue(new Error('disconnect text with a value')),
    });
    mocks.cleanup.mockResolvedValue({
      recipients: 0,
      headers: 0,
      auditEmails: 0,
    });
    const { main } = await load();
    await expect(main([])).resolves.toBe(0);
    expect(out.join('\n')).not.toContain('disconnect text');
  });
});

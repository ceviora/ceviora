// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ createPrismaClient: vi.fn() }));
vi.mock('@/lib/load-env', () => ({}));
vi.mock('@/lib/prisma-client', () => ({
  createPrismaClient: mocks.createPrismaClient,
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.resetModules();
  vi.unstubAllEnvs();
});

describe('db-preflight-open-key: an implicit target is refused', () => {
  it('without DATABASE_URL in the startup environment, main returns 1 and never connects', async () => {
    vi.resetModules();
    vi.stubEnv('DATABASE_URL', '');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { main } = await import('@/scripts/db-preflight-open-key');
    await expect(main([])).resolves.toBe(1);
    expect(mocks.createPrismaClient).not.toHaveBeenCalled();
    expect(String(error.mock.calls[0]?.[0])).toMatch(
      /DATABASE_URL must be set in the environment/
    );
  });
});

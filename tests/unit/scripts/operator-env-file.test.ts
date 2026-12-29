// @vitest-environment node
/**
 * A .env file must not decide where an --apply goes. The commands read DATABASE_URL before they load the file, which
 * depends on the order of their imports: here the module that loads .env sets one, as the file would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createPrismaClient = vi.hoisted(() => vi.fn());
vi.mock('@/lib/prisma-client', async original => ({
  ...(await original<object>()),
  createPrismaClient,
}));

describe('DATABASE_URL of a .env file only', () => {
  const saved = process.env['DATABASE_URL'];
  let said: string[];
  beforeEach(() => {
    said = [];
    const keep = (...a: unknown[]) => void said.push(a.join(' '));
    vi.spyOn(console, 'log').mockImplementation(keep);
    vi.spyOn(console, 'error').mockImplementation(keep);
    vi.resetModules();
    // (registered for every test: a factory runs once)
    vi.doMock('@/lib/load-env', () => {
      process.env['DATABASE_URL'] =
        'postgresql://u:pw@from-env-file.example.test:5432/ceviora';
      return {};
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.env['DATABASE_URL'] = saved;
  });

  it.each([
    [
      'user:role',
      async () => (await import('@/scripts/user-role')).main,
      ['a@b.test', 'USER', '--apply'],
    ],
    [
      'user:create',
      async () => (await import('@/scripts/user-create')).main,
      ['a@b.test', '--apply'],
    ],
  ] as const)('%s --apply is refused', async (_, load, argv) => {
    // (here, not in a hook: the shared setup sets it for every test)
    delete process.env['DATABASE_URL'];
    const main = (await load()) as (argv: string[]) => Promise<number>;
    // the file was read (this is what a dry run would use)
    expect(process.env['DATABASE_URL']).toContain('from-env-file');
    // (the shared client of the app is made, not connected, by an import)
    createPrismaClient.mockClear();
    expect(await main([...argv])).toBe(1);
    expect(said.join('\n')).toContain('DATABASE_URL must be set');
    expect(createPrismaClient).not.toHaveBeenCalled();
  });
});

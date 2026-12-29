// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  disconnect: vi.fn(async () => undefined),
  createPrismaClient: vi.fn(),
}));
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

const load = async (url: string | undefined) => {
  vi.resetModules();
  if (url === undefined) vi.stubEnv('DATABASE_URL', '');
  else vi.stubEnv('DATABASE_URL', url);
  return import('@/scripts/lib/cleanup-runner');
};
const spec = (argv: string[], run = vi.fn(async () => 'done')) => ({
  argv,
  run,
  failureMessage: 'Cleaning failed',
  ownErrorName: 'OwnError',
});

describe('runCleanup', () => {
  it('--apply without an explicit DATABASE_URL returns 1 and creates no client', async () => {
    const { runCleanup } = await load(undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const run = vi.fn(async () => 'done');
    expect(await runCleanup(spec(['--apply'], run))).toBe(1);
    expect(err.mock.calls.join(' ')).toMatch(/DATABASE_URL must be set/);
    expect(mocks.createPrismaClient).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('--apply with an explicit DATABASE_URL passes apply=true and disconnects', async () => {
    const { runCleanup } = await load('postgresql://u:pw@db.example:5432/app');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mocks.createPrismaClient.mockReturnValue({ $disconnect: mocks.disconnect });
    const run = vi.fn(async () => 'done');
    expect(await runCleanup(spec(['--apply'], run))).toBe(0);
    expect(run).toHaveBeenCalledWith(expect.anything(), true);
    expect(log.mock.calls.flat().join('\n')).not.toContain('pw');
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });

  it('a dry-run needs no explicit DATABASE_URL and passes apply=false', async () => {
    const { runCleanup } = await load(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mocks.createPrismaClient.mockReturnValue({ $disconnect: mocks.disconnect });
    const run = vi.fn(async () => 'done');
    expect(await runCleanup(spec([], run))).toBe(0);
    expect(run).toHaveBeenCalledWith(expect.anything(), false);
  });

  it('prints the cleanup own error message, and only the code for any other', async () => {
    const { runCleanup } = await load('postgresql://h/db');
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mocks.createPrismaClient.mockReturnValue({ $disconnect: mocks.disconnect });
    const own = Object.assign(new Error('rows are left'), { name: 'OwnError' });
    expect(await runCleanup(spec([], vi.fn().mockRejectedValue(own)))).toBe(1);
    expect(err.mock.calls.flat().join(' ')).toContain('rows are left');
    err.mockClear();
    const other = Object.assign(new Error('statement with a value'), {
      code: 'P2010',
    });
    expect(await runCleanup(spec([], vi.fn().mockRejectedValue(other)))).toBe(
      1
    );
    const shown = err.mock.calls.flat().join(' ');
    expect(shown).toContain('Cleaning failed (P2010)');
    expect(shown).not.toContain('statement with a value');
  });
});

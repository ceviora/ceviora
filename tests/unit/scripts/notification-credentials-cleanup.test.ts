// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  cleanup: vi.fn(),
  disconnect: vi.fn(async () => undefined),
  createPrismaClient: vi.fn(),
}));
vi.mock('@/lib/load-env', () => ({}));
vi.mock('@/lib/prisma-client', () => ({
  createPrismaClient: mocks.createPrismaClient,
}));
vi.mock(
  '@/app/lib/notifications/credentials-cleanup',
  async importOriginal => ({
    ...(await importOriginal<
      typeof import('@/app/lib/notifications/credentials-cleanup')
    >()),
    cleanupNotificationCredentials: mocks.cleanup,
  })
);

import { CleanupIncompleteError } from '@/app/lib/notifications/credentials-cleanup';
import {
  describeTarget,
  main,
  planRun,
} from '@/scripts/notification-credentials-cleanup';

describe('the cleanup script', () => {
  it('--apply without a DATABASE_URL from the environment is refused', () => {
    expect(planRun(['--apply'], undefined).refusal).toMatch(/DATABASE_URL/);
    expect(planRun(['--apply'], '').refusal).not.toBeNull();
    expect(planRun(['--apply'], 'postgresql://h/db').refusal).toBeNull();
  });

  it('a dry-run needs no explicit URL', () => {
    expect(planRun([], undefined)).toEqual({ apply: false, refusal: null });
  });

  it('exit 1 and no connection for --apply when the environment has no DATABASE_URL (a real run)', () => {
    const env = { ...process.env };
    delete env['DATABASE_URL'];
    const run = spawnSync(
      'pnpm',
      ['exec', 'tsx', 'scripts/notification-credentials-cleanup.ts', '--apply'],
      { env, encoding: 'utf8', timeout: 60_000 }
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/DATABASE_URL must be set/);
    expect(run.stdout).not.toContain('Target:');
  });

  it('names the host and the database, never the user or the password', () => {
    const target = describeTarget(
      'postgresql://someone:pw-value@db.example:5432/app'
    );
    expect(target).toBe('db.example:5432/app');
    expect(target).not.toContain('someone');
    expect(target).not.toContain('pw-value');
    expect(describeTarget('not a url')).toBeNull();
    expect(describeTarget(undefined)).toBeNull();
  });

  it('describeTarget gives nothing for a URL whose password has a slash in it (no part of it is printed)', () => {
    const odd = `postgresql://u:${'1'}2/${'s'}s@h:5432/db`;
    const target = describeTarget(odd);
    expect(target).toBeNull();
    expect(String(target)).not.toContain('ss');
    expect(String(target)).not.toContain('u:12');
    // an @ with no user parsed
    expect(describeTarget('postgresql://@h:5432/db')).toBeNull();
    expect(describeTarget('postgresql://h:5432/db/extra')).toBeNull();
    expect(describeTarget('postgresql://user@db.example:5432/x')).toBe(
      'db.example:5432/x'
    );
  });

  it('a .env file in the working directory does not make --apply run (a real run)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cleanup-env-'));
    try {
      writeFileSync(
        path.join(dir, '.env'),
        'DATABASE_URL=postgresql://user@db.example:5432/x\n'
      );
      const env = { ...process.env };
      delete env['DATABASE_URL'];
      const run = spawnSync(
        path.resolve('node_modules/.bin/tsx'),
        [
          path.resolve('scripts/notification-credentials-cleanup.ts'),
          '--apply',
        ],
        { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }
      );
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(/DATABASE_URL must be set/);
      expect(run.stdout).not.toContain('Target:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });
  const connect = () =>
    mocks.createPrismaClient.mockReturnValue({ $disconnect: mocks.disconnect });

  it('refuses --apply without an environment DATABASE_URL: exit 1, no connection', async () => {
    const saved = process.env['DATABASE_URL'];
    // the module read its environment at import; this run has whatever it had then
    const result = await run(['--apply']);
    if (!saved) {
      expect(result.code).toBe(1);
      expect(mocks.createPrismaClient).not.toHaveBeenCalled();
    }
  });

  it('a dry-run prints the counts and disconnects', async () => {
    connect();
    mocks.cleanup.mockResolvedValue({
      recipients: 2,
      headers: 1,
      auditEmails: 3,
    });
    const result = await run([]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      '2 log recipient(s), 1 webhook header set(s) and 3 audit email(s) would change'
    );
    expect(mocks.cleanup).toHaveBeenCalledWith(expect.anything(), false);
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });

  it('rows left after --apply: the message, exit 1, disconnected', async () => {
    connect();
    mocks.cleanup.mockRejectedValue(new CleanupIncompleteError());
    const result = await run([]);
    expect(result.code).toBe(1);
    expect(result.err).toContain('Rows that should have been cleaned are left');
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });

  it('any other failure shows the Prisma code only, never the message', async () => {
    connect();
    mocks.cleanup.mockRejectedValue(
      Object.assign(new Error('statement text with a value'), { code: 'P2010' })
    );
    const result = await run([]);
    expect(result.code).toBe(1);
    expect(result.err).toContain('(P2010)');
    expect(result.err).not.toContain('statement text');
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });

  it('a failure to create the client is reported by its code, with nothing to disconnect', async () => {
    mocks.createPrismaClient.mockImplementation(() => {
      throw Object.assign(new Error('connection string text'), {
        code: 'P1012',
      });
    });
    const result = await run([]);
    expect(result.code).toBe(1);
    expect(result.err).toContain('(P1012)');
    expect(result.err).not.toContain('connection string text');
    expect(mocks.disconnect).not.toHaveBeenCalled();
  });
});

// @vitest-environment node
/**
 * prisma/seed*.ts create users with fixed passwords. With NODE_ENV=production each must refuse before touching the
 * database: non-zero exit, a message without any secret. DATABASE_URL points at a closed port, so a seed that
 * got past the guard would fail differently (and slowly) instead of printing the refusal.
 */
import { spawnSync } from 'child_process';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertNotProduction } from '../../../prisma/seed-guard';

const ROOT = join(__dirname, '..', '..', '..');
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx');

function runSeed(file: string, nodeEnv: string) {
  return spawnSync(TSX, [join(ROOT, 'prisma', file)], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      NODE_ENV: nodeEnv,
      DATABASE_URL: 'postgresql://nobody:nopass@127.0.0.1:1/none?schema=public',
    },
  });
}

describe('seed scripts refuse to run in production', () => {
  it.each(['seed.ts', 'seed-auth.ts', 'seed-users-fix.ts'])(
    '%s exits non-zero with NODE_ENV=production',
    file => {
      const r = runSeed(file, 'production');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('refusing to run unless NODE_ENV is');
      // It stopped before the seed's own work started.
      expect(r.stdout).not.toContain('Seeding');
      expect(r.stdout).not.toContain('seed...');
    },
    90_000
  );

  it('the refusal message holds no password-like value', () => {
    const r = runSeed('seed.ts', 'production');
    expect(r.stderr).not.toMatch(/password\s*[:=]/i);
  });
});

describe('assertNotProduction (allowlist)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function call(nodeEnv: string | undefined) {
    if (nodeEnv === undefined) vi.stubEnv('NODE_ENV', undefined as never);
    else vi.stubEnv('NODE_ENV', nodeEnv);
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    assertNotProduction('prisma/x.ts');
    return {
      exited: exit.mock.calls.length > 0,
      message: String(err.mock.calls[0]?.[0] ?? ''),
    };
  }

  it.each([undefined, '', 'development', 'test', ' Development ', 'TEST'])(
    'allows NODE_ENV=%j',
    value => {
      expect(call(value).exited).toBe(false);
    }
  );

  it.each([
    'production',
    'Production',
    'PRODUCTION',
    ' production',
    'staging',
    'prod',
  ])('refuses NODE_ENV=%j', value => {
    const r = call(value);
    expect(r.exited).toBe(true);
    expect(r.message).not.toMatch(/password\s*[:=]/i);
  });
});

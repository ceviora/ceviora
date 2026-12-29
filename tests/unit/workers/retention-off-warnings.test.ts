// @vitest-environment node
/**
 * The startup warning of the retention jobs (SDL-WARN-1): the user_notifications job now warns like the others when it
 * is off in production (docs/operator-privacy.md promises its retention), and every job that has a warning in
 * `scheduleDailyJob` is wired into worker.ts, so a new job cannot be added with its warning left uncalled.
 */
import { describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { logger } from '@/app/lib/monitoring/logger';
import { scheduleDailyJob } from '@/app/workers/_lib/daily-job';
import { warnIfUserNotificationRetentionOff } from '@/app/workers/user-notification-retention-worker';

const ROOT = join(__dirname, '../../..');

describe('warnIfUserNotificationRetentionOff', () => {
  it('warns in production when it is off, and only then', () => {
    vi.mocked(logger.warn).mockClear();
    warnIfUserNotificationRetentionOff({ NODE_ENV: 'production' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warn).mock.calls[0]![0]).toBe(
      'USER_NOTIFICATION_RETENTION_ENABLED is not true: user_notifications is not being pruned'
    );
    warnIfUserNotificationRetentionOff({
      NODE_ENV: 'production',
      USER_NOTIFICATION_RETENTION_ENABLED: 'true',
    });
    warnIfUserNotificationRetentionOff({ NODE_ENV: 'development' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('scheduleDailyJob: warnIfOff', () => {
  const job = (warning: string | null, on: boolean) =>
    scheduleDailyJob({
      queue: 'q',
      schedulerId: 'q-daily',
      cron: '1 2 * * *',
      enabled: () => on,
      run: async () => null,
      scheduledMessage: 'scheduled q',
      offInProductionWarning: warning,
    });

  it('a job without a warning stays silent when it is off', () => {
    vi.mocked(logger.warn).mockClear();
    job(null, false).warnIfOff({ NODE_ENV: 'production' });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('a job with a warning logs it only when it is off in production', () => {
    vi.mocked(logger.warn).mockClear();
    job('off!', true).warnIfOff({ NODE_ENV: 'production' });
    job('off!', false).warnIfOff({ NODE_ENV: 'test' });
    expect(logger.warn).not.toHaveBeenCalled();
    job('off!', false).warnIfOff({ NODE_ENV: 'production' });
    expect(logger.warn).toHaveBeenCalledWith('off!');
  });

  it('reads the switch from the env it is given', () => {
    vi.mocked(logger.warn).mockClear();
    const fromEnv = scheduleDailyJob({
      queue: 'q',
      schedulerId: 'q-daily',
      cron: '1 2 * * *',
      enabled: (env = process.env) => env['Q_ENABLED'] === 'true',
      run: async () => null,
      scheduledMessage: 'scheduled q',
      offInProductionWarning: 'Q off',
    });
    fromEnv.warnIfOff({ NODE_ENV: 'production', Q_ENABLED: 'true' });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('warnIfOff without an argument reads process.env (as worker.ts calls it)', () => {
  it('warns when the process runs in production with the job off', () => {
    vi.mocked(logger.warn).mockClear();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('USER_NOTIFICATION_RETENTION_ENABLED', '');
    try {
      warnIfUserNotificationRetentionOff();
      expect(logger.warn).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

/** The names of the warnings a worker file exports from its job (`export const warnIfX = job.warnIfOff`) */
export function exportedWarnings(source: string): string[] {
  return [...source.matchAll(/export const (\w+) = job\.warnIfOff\b/g)].map(
    m => m[1] as string
  );
}

/** Whether a worker file gives its job a warning (any value but null: a literal or a constant) */
export function hasWarning(source: string): boolean {
  return /offInProductionWarning:\s*(?!null\b)\S/.test(source);
}

describe('every job with a warning is wired into worker.ts', () => {
  const dir = join(ROOT, 'app/workers');
  const files = readdirSync(dir).filter(name => name.endsWith('.ts'));
  const workerTs = readFileSync(join(ROOT, 'worker.ts'), 'utf8');

  it('finds the retention jobs that warn', () => {
    const warning = files.filter(name =>
      hasWarning(readFileSync(join(dir, name), 'utf8'))
    );
    expect(warning.sort()).toEqual([
      'audit-log-retention-worker.ts',
      'contact-data-retention-worker.ts',
      'session-retention-worker.ts',
      'user-notification-retention-worker.ts',
    ]);
  });

  for (const name of files) {
    const source = readFileSync(join(dir, name), 'utf8');
    if (!hasWarning(source)) continue;
    it(`${name} exports its warning and worker.ts passes it as warnIfOff`, () => {
      const names = exportedWarnings(source);
      expect(names).toHaveLength(1);
      expect(workerTs).toMatch(new RegExp(`warnIfOff:\\s*${names[0]}\\b`));
    });
  }

  it('worker.ts calls warnIfOff of every job at startup', () => {
    expect(workerTs).toMatch(
      /for \(const job of JOBS\) job\.warnIfOff\?\.\(\);/
    );
  });

  it('self-test: a warning that is not exported, or not passed, is found', () => {
    expect(hasWarning("offInProductionWarning: 'x',")).toBe(true);
    expect(hasWarning('offInProductionWarning: null,')).toBe(false);
    expect(hasWarning('offInProductionWarning: WARNING,')).toBe(true);
    expect(hasWarning('offInProductionWarning:\n    `x`,')).toBe(true);
    expect(
      exportedWarnings('export const warnIfQOff = job.warnIfOff;')
    ).toEqual(['warnIfQOff']);
    expect(exportedWarnings('const w = job.warnIfOff;')).toEqual([]);
    expect('warnIfOff: warnIfOtherOff').not.toMatch(
      new RegExp('warnIfOff:\\s*warnIfQOff\\b')
    );
  });
});

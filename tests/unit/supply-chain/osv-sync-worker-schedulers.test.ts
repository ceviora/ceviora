// @vitest-environment node
/**
 * The OSV sync worker's schedulers with OSV_SYNC_ECOSYSTEMS (ADR-0032 section 5): one scheduler per listed ecosystem,
 * the scheduler of a registry ecosystem that is not listed removed (and said so when there was one), a warning when npm
 * is not listed (the list replaces npm, it does not add to it), and the count of unknown entries without their text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const upserted: string[] = [];
const removed: string[] = [];
const warnings: string[] = [];
let existing = new Set<string>();

vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueueManager: () => ({
    createWorker: () => ({ close: async () => undefined }),
    getQueue: () => ({
      upsertJobScheduler: async (id: string) => {
        upserted.push(id);
      },
      removeJobScheduler: async (id: string) => {
        removed.push(id);
        return existing.has(id);
      },
    }),
  }),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: {
    info: () => undefined,
    warn: (message: string) => {
      warnings.push(message);
    },
  },
}));

const start = async (value: string | undefined) => {
  if (value === undefined) vi.stubEnv('OSV_SYNC_ECOSYSTEMS', '');
  else vi.stubEnv('OSV_SYNC_ECOSYSTEMS', value);
  vi.resetModules();
  const worker = await import('@/app/workers/osv-sync-worker');
  await worker.startOsvSync();
  await worker.stopOsvSync();
};

beforeEach(() => {
  upserted.length = 0;
  removed.length = 0;
  warnings.length = 0;
  existing = new Set();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the OSV sync schedulers', () => {
  it.each([
    [undefined, ['osv-sync-npm'], ['osv-sync-pypi', 'osv-sync-crates.io']],
    ['npm', ['osv-sync-npm'], ['osv-sync-pypi', 'osv-sync-crates.io']],
    ['npm,pypi', ['osv-sync-npm', 'osv-sync-pypi'], ['osv-sync-crates.io']],
    ['pypi', ['osv-sync-pypi'], ['osv-sync-npm', 'osv-sync-crates.io']],
    ['rubygems', ['osv-sync-npm'], ['osv-sync-pypi', 'osv-sync-crates.io']],
  ] as const)('%j schedules %j and removes %j', async (value, up, rm) => {
    await start(value);
    expect(upserted).toEqual(up);
    expect(removed).toEqual(rm);
  });

  it('warns when npm is not listed, and when a removal really removed a schedule', async () => {
    existing = new Set(['osv-sync-npm']);
    await start('pypi');
    expect(warnings).toEqual([
      expect.stringContaining('does not list npm'),
      expect.stringContaining('OSV sync for npm was switched off'),
    ]);
  });

  it('says nothing when the removed schedule did not exist and npm is listed', async () => {
    await start('npm');
    expect(warnings).toEqual([]);
  });

  it('counts the unknown entries without logging them', async () => {
    await start('npm,secret-looking-value,other');
    expect(warnings).toEqual([
      expect.stringContaining(
        'has 2 entry(ies) that are not a known ecosystem key'
      ),
    ]);
    expect(warnings.join(' ')).not.toContain('secret-looking-value');
  });
});

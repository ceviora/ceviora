// @vitest-environment node
// The end of a process on a signal (app/lib/shutdown.ts): the work first, then the database, then the exit, with a limit.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SERVER_STOP_LIMIT_MS,
  shutDown,
  WORKER_STOP_LIMIT_MS,
} from '@/app/lib/shutdown';
import { logger } from '@/app/lib/monitoring/logger';

const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

describe('shutDown', () => {
  const calls: string[] = [];
  const exit = (code: number) => void calls.push(`exit ${code}`);
  const last = async () => void calls.push('last');
  beforeEach(() => {
    calls.length = 0;
    vi.restoreAllMocks();
  });

  it('waits for the work before it closes the database and exits', async () => {
    await shutDown({
      limitMs: 1000,
      stop: async () => {
        await wait(50);
        calls.push('work ended');
      },
      last,
      exit,
    });
    expect(calls).toEqual(['work ended', 'last', 'exit 0']);
  });

  it('does not wait longer than the limit, and says so', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const started = performance.now();
    await shutDown({
      limitMs: 50,
      stop: () => new Promise(() => undefined),
      last,
      exit,
    });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(calls).toEqual(['last', 'exit 0']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('an error of the work or of the database is logged, and the process still ends', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    await shutDown({
      limitMs: 1000,
      stop: () => {
        throw new Error('no');
      },
      last: () => Promise.reject(new Error('no')),
      exit,
    });
    expect(calls).toEqual(['exit 0']);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('a database that does not close is not waited for', async () => {
    await shutDown({
      limitMs: 1000,
      stop: async () => undefined,
      last: () => new Promise(() => undefined),
      exit,
    });
    expect(calls).toEqual(['exit 0']);
  });
});

it('the limits are below what Docker gives the containers', () => {
  const { services } = parse(readFileSync('docker-compose.yml', 'utf8')) as {
    services: Record<string, { stop_grace_period?: string }>;
  };
  const grace = (name: string) =>
    Number(/^(\d+)s$/.exec(services[name]!.stop_grace_period ?? '10s')![1]) *
    1000;
  expect(WORKER_STOP_LIMIT_MS).toBeLessThanOrEqual(grace('worker') - 5000);
  expect(SERVER_STOP_LIMIT_MS).toBeLessThanOrEqual(grace('app') - 1500);
});

it('no module but shutdown.ts listens to the signals', () => {
  // (a listener alone is enough to harm: it stops Node from ending the process, and then nobody does)
  const files = ['app', 'lib'].flatMap(root =>
    readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter(f => /\.tsx?$/.test(f) && !f.includes('generated'))
      .map(f => join(root, f))
  );
  expect(files.length).toBeGreaterThan(300);
  expect(
    [...files, 'server.ts', 'worker.ts'].filter(
      file =>
        file !== join('app', 'lib', 'shutdown.ts') &&
        /process\s*\.(?:on|once|addListener)\(\s*['"`]SIG(?:TERM|INT)\b/.test(
          readFileSync(file, 'utf8')
        )
    )
  ).toEqual([]);
});

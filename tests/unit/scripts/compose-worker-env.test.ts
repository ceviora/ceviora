/**
 * docker-compose.yml: the worker service must not receive the web-only secrets (JWT_* / NEXTAUTH_*), and the web
 * service must not crawl (the crawler runs in the worker, off the API / Socket.IO event loop).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Service = {
  environment?: Record<string, unknown>;
  depends_on?: Record<string, { condition?: string }>;
  build?: unknown;
  stop_grace_period?: string;
  healthcheck?: { test?: string[] };
};
const compose = parse(
  readFileSync(resolve(__dirname, '../../../docker-compose.yml'), 'utf8'),
  { merge: true }
) as { services: Record<string, Service> };

describe('docker-compose.yml worker service', () => {
  const worker = compose.services['worker']!;
  const app = compose.services['app']!;

  it('the worker gets no JWT_* / NEXTAUTH_* value, the app still does', () => {
    const workerKeys = Object.keys(worker.environment ?? {});
    expect(workerKeys.length).toBeGreaterThan(0);
    expect(workerKeys.filter(k => /^(JWT_|NEXTAUTH_)/.test(k))).toEqual([]);
    expect(Object.keys(app.environment ?? {})).toEqual(
      expect.arrayContaining(['JWT_SECRET', 'JWT_REFRESH_SECRET'])
    );
    for (const key of ['DATABASE_URL', 'REDIS_URL']) {
      expect(workerKeys).toContain(key);
    }
  });

  it('the app does not crawl and waits for the worker to start; the worker crawls (no flags)', () => {
    expect(app.environment?.['ENABLE_CRAWLER_WORKER']).toBe('false');
    expect(app.environment?.['ENABLE_SCHEDULER']).toBe('false');
    expect(app.depends_on?.['worker']?.condition).toBe('service_started');
    expect(worker.environment).not.toHaveProperty('ENABLE_CRAWLER_WORKER');
    expect(worker.environment).not.toHaveProperty('ENABLE_SCHEDULER');
  });

  it('the worker reuses the app image, has a stop grace period and a heartbeat healthcheck', () => {
    expect(worker.build).toBeUndefined();
    expect(worker.stop_grace_period).toBe('60s');
    expect(worker.healthcheck?.test).toContain('dist/worker-healthcheck.js');
  });
});

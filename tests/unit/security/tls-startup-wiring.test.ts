/**
 * server.ts and worker.ts only route the TLS policy: the check runs at startup, before anything is started, and a
 * failure ends the process. (Same style as tests/unit/auth/server-lifetime-wiring.test.ts.)
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string) =>
  readFileSync(resolve(__dirname, '../../../', file), 'utf8');

/** The source of `function <name>` up to the next top-level declaration. */
function bodyOf(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, `${signature} not found`).toBeGreaterThanOrEqual(0);
  const next = src
    .slice(start + signature.length)
    .search(/\n(?:async )?function |\nprocess\.on\(/);
  return next < 0
    ? src.slice(start)
    : src.slice(start, start + signature.length + next);
}

describe('server.ts', () => {
  const src = read('server.ts');

  it('calls assertTlsVerificationEnabled inside validateEnvironment, which runs at startup', () => {
    const body = bodyOf(src, 'function validateEnvironment()');
    expect(body).toContain('assertTlsVerificationEnabled(process.env)');
    expect(src).toMatch(/\nvalidateEnvironment\(\);/);
  });

  it('uses the same development rule as the policy', () => {
    expect(src).toContain('const dev = isDevelopmentLike(nodeEnv);');
  });
});

describe('worker.ts', () => {
  const src = read('worker.ts');
  const body = bodyOf(src, 'async function startWorker()');

  it('calls assertTlsVerificationEnabled in startWorker before crawlerWorker.start()', () => {
    const check = body.indexOf('assertTlsVerificationEnabled(process.env)');
    const start = body.indexOf('crawlerWorker.start()');
    expect(check).toBeGreaterThanOrEqual(0);
    expect(start).toBeGreaterThan(check);
  });

  it('exits with code 1 when the check fails', () => {
    const check = body.indexOf('assertTlsVerificationEnabled(process.env)');
    const exit = body.indexOf('process.exit(1)', check);
    expect(exit).toBeGreaterThan(check);
    expect(exit).toBeLessThan(body.indexOf('crawlerWorker.start()'));
  });
});

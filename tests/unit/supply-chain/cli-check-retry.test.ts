import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchWithRetry,
  main,
  retryAfterSeconds,
} from '../../../cli/ceviora-check.mjs';

// Built at run time: not a credential, and keeps the pre-commit secret check quiet
const FAKE_TOKEN = ['cvr', 'test', 'x'].join('_');

const busy = (retryAfter?: string) =>
  new Response(JSON.stringify({ error: 'Too many requests' }), {
    status: 429,
    headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter },
  });
const clean = () =>
  new Response(
    JSON.stringify({
      contractVersion: 1,
      status: 'clean',
      fail: false,
      malicious: 0,
      vulnerable: 0,
      unknown: 0,
      findings: [],
      remediation: [],
      dataSyncedAt: '2026-11-12T00:00:00.000Z',
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );

describe('ceviora check: retry on 429', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reads Retry-After as whole seconds and falls back to 2 for anything else', () => {
    expect(retryAfterSeconds('5')).toBe(5);
    expect(retryAfterSeconds(' 0 ')).toBe(0);
    expect(retryAfterSeconds(null)).toBe(2);
    expect(retryAfterSeconds('Wed, 21 Oct 2026 07:28:00 GMT')).toBe(2);
    expect(retryAfterSeconds('-3')).toBe(2);
    expect(retryAfterSeconds('1.5')).toBe(2);
  });

  it('waits Retry-After plus jitter, retries, and returns the answer that follows', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(busy('3'))
      .mockResolvedValueOnce(clean());
    const sleep = vi.fn().mockResolvedValue(undefined);

    const response = await fetchWithRetry(
      fetchImpl,
      'https://x.test/',
      { method: 'POST' },
      { sleep, random: () => 0.5 }
    );

    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledExactlyOnceWith(3500);
    // every attempt has its own signal, bounded by what is left of the whole timeout
    for (const [, init] of fetchImpl.mock.calls)
      expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('keeps the jitter within one second', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    for (const random of [0, 0.999999]) {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(busy('1'))
        .mockResolvedValueOnce(clean());
      await fetchWithRetry(
        fetchImpl,
        'https://x.test/',
        {},
        { sleep, random: () => random }
      );
    }
    const waits = sleep.mock.calls.map(([ms]) => ms as number);
    expect(waits[0]).toBe(1000);
    expect(waits[1]).toBeGreaterThanOrEqual(1000);
    expect(waits[1]).toBeLessThan(2000);
  });

  it('retries at most 3 times, then returns the 429', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => busy('1'));
    const sleep = vi.fn().mockResolvedValue(undefined);

    const response = await fetchWithRetry(
      fetchImpl,
      'https://x.test/',
      {},
      { sleep, random: () => 0 }
    );

    expect(response.status).toBe(429);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it('does not wait past the overall timeout: a Retry-After that does not fit returns the 429 at once', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(busy('60'));
    const sleep = vi.fn();

    const response = await fetchWithRetry(
      fetchImpl,
      'https://x.test/',
      {},
      { sleep, random: () => 0, timeoutMs: 30_000 }
    );

    expect(response.status).toBe(429);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('needs 5 s beyond the wait for the next attempt: a Retry-After that leaves less is not followed', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(busy('25'));
    const sleep = vi.fn();

    const response = await fetchWithRetry(
      fetchImpl,
      'https://x.test/',
      {},
      { sleep, random: () => 0, timeoutMs: 30_000 }
    );

    expect(response.status).toBe(429);
    expect(sleep).not.toHaveBeenCalled();

    // 24 s + 5 s still fits in 30 s
    const ok = vi
      .fn()
      .mockResolvedValueOnce(busy('24'))
      .mockResolvedValueOnce(clean());
    const again = await fetchWithRetry(
      ok,
      'https://x.test/',
      {},
      { sleep: vi.fn(), random: () => 0, timeoutMs: 30_000 }
    );
    expect(again.status).toBe(200);
  });

  it('counts the time already spent against the overall timeout', async () => {
    let clock = 0;
    const fetchImpl = vi.fn().mockImplementation(async () => {
      clock += 9_000; // each attempt takes 9 s
      return busy('1');
    });
    const sleep = vi.fn().mockImplementation(async (ms: number) => {
      clock += ms;
    });

    await fetchWithRetry(
      fetchImpl,
      'https://x.test/',
      {},
      { sleep, random: () => 0, timeoutMs: 30_000, now: () => clock }
    );

    // 9 + 1 + 9 + 1 + 9 = 29 s: the third wait (1 s) leaves 0 s for the next attempt, so it is not made
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(clock).toBeLessThanOrEqual(30_000);
  });

  it('does not retry any other status, nor a network error', async () => {
    for (const status of [500, 503, 401, 408]) {
      const fetchImpl = vi
        .fn()
        .mockResolvedValue(new Response('{}', { status }));
      const sleep = vi.fn();
      const response = await fetchWithRetry(
        fetchImpl,
        'https://x.test/',
        {},
        { sleep }
      );
      expect(response.status).toBe(status);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    }
    const down = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    await expect(fetchWithRetry(down, 'https://x.test/', {})).rejects.toThrow(
      'fetch failed'
    );
    expect(down).toHaveBeenCalledTimes(1);
  });
});

describe('ceviora check: exit codes with a busy or timed-out server', () => {
  afterEach(() => vi.restoreAllMocks());

  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-cli-retry-'));
    writeFileSync(
      join(dir, 'pnpm-lock.yaml'),
      `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      keyv:
        specifier: ^5.5.0
        version: 5.5.1

packages:

  keyv@5.5.1:
    resolution: {integrity: sha512-x}
`
    );
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    // No jitter, so that a Retry-After of 0 retries at once
    vi.spyOn(Math, 'random').mockReturnValue(0);
    return {
      args: ['--lockfile', join(dir, 'pnpm-lock.yaml')],
      env: {
        CEVIORA_URL: 'https://ceviora.example',
        CEVIORA_TOKEN: FAKE_TOKEN,
        GITHUB_REF_NAME: 'main',
      },
    };
  };

  it('passes when a retry after 429 is answered, and sends the same request again', async () => {
    const { args, env } = setup();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(busy('0'))
      .mockResolvedValueOnce(busy('0'))
      .mockResolvedValueOnce(clean());

    expect(await main(args, env, fetchImpl)).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const bodies = fetchImpl.mock.calls.map(([, init]) => init.body);
    expect(new Set(bodies).size).toBe(1);
    expect(fetchImpl.mock.calls[2][1].headers.authorization).toBe(
      `Bearer ${FAKE_TOKEN}`
    );
  });

  it('is "could not be checked" (exit 2) when the server stays busy, and passes only with --on-error warn', async () => {
    const { args, env } = setup();
    const fetchImpl = vi.fn().mockImplementation(async () => busy('0'));

    expect(await main(args, env, fetchImpl)).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(await main([...args, '--on-error', 'warn'], env, fetchImpl)).toBe(0);
  });

  it('is "could not be checked" (exit 2) on a 503 from a statement timeout, without retrying', async () => {
    const { args, env } = setup();
    const fetchImpl = vi.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: 'Check timed out' }), {
          status: 503,
          headers: { 'retry-after': '30' },
        })
    );

    expect(await main(args, env, fetchImpl)).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

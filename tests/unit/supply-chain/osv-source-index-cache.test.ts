// @vitest-environment node
/** The index is read past the bucket's one-hour cache: an old copy would hide a new malicious version for that long. */
import { describe, expect, it, vi } from 'vitest';
import { OSV_BUCKET, createOsvSource } from '@/app/lib/supply-chain/osv-source';

const INDEX = '2026-12-24T02:45:14Z,MAL-2026-17400\n';

/** A server that caches by URL, as the bucket does: the same URL gets the first answer again. */
function cachingServer(answers: string[]) {
  const cache = new Map<string, string>();
  let next = 0;
  return vi.fn(async (url: string) => {
    if (!cache.has(url)) cache.set(url, answers[next++] ?? answers.at(-1)!);
    return new Response(cache.get(url));
  });
}

describe('the OSV index and the cache of the bucket', () => {
  it('sees an entry that was added since the last read', async () => {
    const server = cachingServer([
      INDEX,
      `${INDEX}2026-12-24T03:00:00Z,MAL-2026-18529\n`,
    ]);
    let time = Date.parse('2026-12-24T03:01:00Z');
    const source = createOsvSource(server, () => time);
    expect((await source.listIndex('npm')).map(e => e.id)).toEqual([
      'MAL-2026-17400',
    ]);
    time += 15 * 60_000;
    expect((await source.listIndex('npm')).map(e => e.id)).toEqual([
      'MAL-2026-17400',
      'MAL-2026-18529',
    ]);
  });

  it('adds only the time, to the index of the ecosystem on the one host', async () => {
    const server = cachingServer([INDEX]);
    await createOsvSource(server, () => 1766545260000).listIndex('crates.io');
    expect(server.mock.calls[0]![0]).toBe(
      `${OSV_BUCKET}/crates.io/modified_id.csv?t=1766545260000`
    );
  });

  it('uses the clock when none is given', async () => {
    const server = cachingServer([INDEX]);
    const before = Date.now();
    await createOsvSource(server).listIndex('npm');
    const t = Number(new URL(server.mock.calls[0]![0]).searchParams.get('t'));
    expect(t).toBeGreaterThanOrEqual(before);
    expect(t).toBeLessThanOrEqual(Date.now());
  });

  it('reads a record that changed past the cache, and the same state from the same URL', async () => {
    const server = cachingServer(['{"v":1}', '{"v":2}']);
    const source = createOsvSource(server);
    const read = (time: string) =>
      source.fetchRecord('npm', 'MAL-2026-17400', new Date(time));
    expect(await read('2026-12-24T02:45:14Z')).toEqual({ v: 1 });
    expect(await read('2026-12-24T02:45:14Z')).toEqual({ v: 1 });
    expect(await read('2026-12-24T03:05:00Z')).toEqual({ v: 2 });
    expect(server.mock.calls[2]![0]).toBe(
      `${OSV_BUCKET}/npm/MAL-2026-17400.json?m=${Date.parse('2026-12-24T03:05:00Z')}`
    );
  });
});

describe('an index that did not change', () => {
  type Init = { headers: Record<string, string> };
  const answer = (etag: string | null, body = INDEX) =>
    new Response(body, etag ? { headers: { etag } } : {});
  const asked = (server: { mock: { calls: unknown[][] } }, n: number) =>
    (server.mock.calls[n]![1] as Init).headers['if-none-match'];

  it('is not sent again, and still lists every entry', async () => {
    const server = vi
      .fn()
      .mockResolvedValueOnce(answer('"a"'))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(
        answer('"b"', `${INDEX}2026-12-24T03:00:00Z,MAL-2026-18529\n`)
      );
    const source = createOsvSource(server);
    expect(await source.listIndex('npm')).toHaveLength(1);
    expect(await source.listIndex('npm')).toHaveLength(1);
    expect(await source.listIndex('npm')).toHaveLength(2);
    expect([0, 1, 2].map(n => asked(server, n))).toEqual([
      undefined,
      '"a"',
      '"a"',
    ]);
  });

  it('is kept per ecosystem, and only when it parsed', async () => {
    const server = vi
      .fn()
      .mockResolvedValueOnce(answer('"a"'))
      .mockResolvedValueOnce(answer('"p"', 'not the index'))
      .mockResolvedValueOnce(answer('"p2"'));
    const source = createOsvSource(server);
    await source.listIndex('npm');
    await expect(source.listIndex('PyPI')).rejects.toThrow();
    await source.listIndex('PyPI');
    expect([1, 2].map(n => asked(server, n))).toEqual([undefined, undefined]);
  });

  it('fails on a 304 that was not asked for', async () => {
    const server = vi.fn(async () => new Response(null, { status: 304 }));
    await expect(createOsvSource(server).listIndex('npm')).rejects.toThrow(
      'HTTP 304'
    );
  });

  it('names the software, and nothing about who runs it', async () => {
    const server = vi.fn(async (_url: string, _init: unknown) => answer(null));
    await createOsvSource(server).listIndex('npm');
    expect((server.mock.calls[0]![1] as Init).headers['user-agent']).toBe(
      'Ceviora-OSV-Sync'
    );
  });
});

// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  TIMED_OUT,
  readLimitedBody,
  readLimitedBodyBytes,
} from '@/app/lib/http/read-limited-body';

const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request('http://localhost/x', {
    method: 'POST',
    headers,
    body,
    duplex: 'half',
  } as RequestInit);

/** A chunked stream (no Content-Length) of `chunks` chunks of `size` bytes; `endless` never closes. */
function stream(size: number, chunks: number, endless = false) {
  const state = { pulled: 0, cancelled: false };
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulled += 1;
      if (sent >= chunks && !endless) return controller.close();
      if (sent >= chunks) return new Promise(() => undefined);
      sent += 1;
      controller.enqueue(new Uint8Array(size).fill(65));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { state, body };
}

describe('readLimitedBody', () => {
  it('returns the text of a body within the limit, and an empty string without a body', async () => {
    expect(await readLimitedBody(post('{"a":1}'), 100)).toBe('{"a":1}');
    expect(await readLimitedBody(new Request('http://localhost/x'), 100)).toBe(
      ''
    );
  });

  it('accepts a body of exactly the limit and refuses one byte more', async () => {
    expect(await readLimitedBody(post('a'.repeat(100)), 100)).toBe(
      'a'.repeat(100)
    );
    expect(await readLimitedBody(post('a'.repeat(101)), 100)).toBeNull();
  });

  it('refuses a declared Content-Length over the limit without reading', async () => {
    const { state, body } = stream(10, 5);
    const request = post(body, { 'content-length': '5000' });
    expect(await readLimitedBody(request, 100)).toBeNull();
    // at most the one chunk a stream prefetches on its own: the route did not read it
    expect(state.pulled).toBeLessThanOrEqual(1);
  });

  it('cuts off a chunked body at the limit and cancels the stream', async () => {
    const { state, body } = stream(64, 1000);
    expect(await readLimitedBody(post(body), 200)).toBeNull();
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(10);
  });

  it('stops reading a body that never ends', async () => {
    const { state, body } = stream(1024, Number.MAX_SAFE_INTEGER);
    expect(await readLimitedBody(post(body), 4096)).toBeNull();
    expect(state.cancelled).toBe(true);
  });

  it('gives up on a body that stalls past the deadline', async () => {
    const { state, body } = stream(1, 1, true);
    expect(await readLimitedBody(post(body), 4096, 50)).toBe(TIMED_OUT);
    expect(state.cancelled).toBe(true);
  });

  it('passes on an error of the stream itself', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('boom'));
      },
    });
    await expect(readLimitedBody(post(body), 100)).rejects.toThrow('boom');
  });
});

describe('readLimitedBodyBytes', () => {
  it('returns the raw bytes unchanged (no decoding), null over the cap', async () => {
    const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, 0xff, 0x41]);
    const got = await readLimitedBodyBytes(post(bytes), 100);
    expect(Buffer.isBuffer(got) && [...got]).toEqual([...bytes]);
    expect(await readLimitedBodyBytes(post(bytes), 2)).toBeNull();
  });
});

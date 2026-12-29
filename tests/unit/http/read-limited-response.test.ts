/**
 * @vitest-environment node
 */
import { describe, it, expect, vi } from 'vitest';
import {
  charsetOf,
  decodeBody,
  hasXmlDtd,
  readLimitedResponse,
  readLimitedStream,
} from '@/lib/http/read-limited-response';

class TooBig extends Error {}
const tooBig = () => new TooBig('too big');

describe('readLimitedResponse', () => {
  it('returns a body at exactly the limit', async () => {
    const bytes = await readLimitedResponse(
      new Response('x'.repeat(10)),
      10,
      tooBig
    );
    expect(bytes.byteLength).toBe(10);
  });

  it('refuses a body one byte over, and cancels the stream', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(6));
        c.enqueue(new Uint8Array(6));
      },
      cancel,
    });
    await expect(
      readLimitedResponse(new Response(stream), 11, tooBig)
    ).rejects.toBeInstanceOf(TooBig);
    expect(cancel).toHaveBeenCalled();
  });

  it('refuses on a declared Content-Length over the limit without reading', async () => {
    const response = new Response('x', {
      headers: { 'content-length': '999' },
    });
    await expect(
      readLimitedResponse(response, 10, tooBig)
    ).rejects.toBeInstanceOf(TooBig);
  });

  it('returns an empty buffer for a response without a body', async () => {
    const bytes = await readLimitedResponse(
      new Response(null, { status: 204 }),
      10,
      tooBig
    );
    expect(bytes.byteLength).toBe(0);
  });

  it('checks the size of a body that has no stream', async () => {
    const response = {
      headers: new Headers(),
      body: null,
      arrayBuffer: async () => new ArrayBuffer(20),
    } as unknown as Response;
    await expect(
      readLimitedResponse(response, 10, tooBig)
    ).rejects.toBeInstanceOf(TooBig);
    const small = {
      headers: new Headers(),
      body: null,
      arrayBuffer: async () => new ArrayBuffer(5),
    } as unknown as Response;
    expect((await readLimitedResponse(small, 10, tooBig)).byteLength).toBe(5);
  });
});

describe('charset and DTD', () => {
  it('reads the charset parameter', () => {
    expect(charsetOf('text/xml; charset=ISO-8859-1')).toBe('ISO-8859-1');
    expect(charsetOf('text/xml; charset="utf-8"')).toBe('utf-8');
    expect(charsetOf('text/xml')).toBeUndefined();
    expect(charsetOf(null)).toBeUndefined();
  });

  it('decodes with the charset, and as UTF-8 when it is missing or unknown', () => {
    const latin1 = Buffer.from([0x63, 0xe9]);
    expect(decodeBody(latin1, 'text/xml; charset=iso-8859-1')).toBe('cé');
    const utf8 = Buffer.from('cé');
    expect(decodeBody(utf8, null)).toBe('cé');
    expect(decodeBody(utf8, 'text/xml; charset=nonsense')).toBe('cé');
  });

  it.each([
    ['<!DOCTYPE rss>', true],
    ['<!doctype rss>', true],
    ['<!ENTITY a "b">', true],
    ['<! ENTITY a "b">', true],
    ['<rss><item><title>doctype</title></item></rss>', false],
    ['<![CDATA[ DOCTYPE ]]>', false],
  ])('hasXmlDtd(%s) is %s', (xml, expected) => {
    expect(hasXmlDtd(xml)).toBe(expected);
  });
});

describe('readLimitedStream', () => {
  const streamOf = (sizes: number[], onCancel = vi.fn()) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const n of sizes) c.enqueue(new Uint8Array(n).fill(65));
        c.close();
      },
      cancel: onCancel,
    });

  it('returns a body of exactly the limit and refuses limit + 1', async () => {
    const ok = await readLimitedStream(streamOf([5, 5]), null, 10, tooBig);
    expect(ok.byteLength).toBe(10);
    await expect(
      readLimitedStream(streamOf([5, 6]), null, 10, tooBig)
    ).rejects.toBeInstanceOf(TooBig);
  });

  it('returns an empty buffer for an empty body and for no body', async () => {
    expect(
      (await readLimitedStream(streamOf([]), null, 10, tooBig)).length
    ).toBe(0);
    expect((await readLimitedStream(null, null, 10, tooBig)).length).toBe(0);
  });

  it('refuses a declared length over the limit without reading, and cancels', async () => {
    const cancel = vi.fn();
    await expect(
      readLimitedStream(streamOf([1], cancel), '11', 10, tooBig)
    ).rejects.toBeInstanceOf(TooBig);
    expect(cancel).toHaveBeenCalled();
    await expect(
      readLimitedStream(null, '11', 10, tooBig)
    ).rejects.toBeInstanceOf(TooBig);
  });

  it('accepts a declared length at the limit, and ignores an unreadable one', async () => {
    expect(
      (await readLimitedStream(streamOf([10]), '10', 10, tooBig)).length
    ).toBe(10);
    expect(
      (await readLimitedStream(streamOf([3]), 'abc', 10, tooBig)).length
    ).toBe(3);
  });

  it('cancels a stream that passes the limit part way and reads no further', async () => {
    const cancel = vi.fn();
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          pulled += 1;
          c.enqueue(new Uint8Array(4));
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    await expect(
      readLimitedStream(body, null, 10, tooBig)
    ).rejects.toBeInstanceOf(TooBig);
    expect(cancel).toHaveBeenCalled();
    expect(pulled).toBe(3);
  });

  it('cancels the stream and rejects with the reason when the signal aborts', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull: () => new Promise<void>(() => undefined),
      cancel,
    });
    const controller = new AbortController();
    const pending = readLimitedStream(
      body,
      null,
      10,
      tooBig,
      controller.signal
    );
    controller.abort('deadline');
    await expect(pending).rejects.toBe('deadline');
    expect(cancel).toHaveBeenCalled();
  });

  it('rejects at once with the reason for an already aborted signal, and cancels', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull: () => new Promise<void>(() => undefined),
      cancel,
    });
    const reason = new Error('late');
    await expect(
      readLimitedStream(body, null, 10, tooBig, AbortSignal.abort(reason))
    ).rejects.toBe(reason);
    expect(cancel).toHaveBeenCalled();
  });
});

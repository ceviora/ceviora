/**
 * pinnedFetch over REAL sockets: a local server answers hand-written bytes, and the only thing replaced is the socket
 * target (node:https.request is wrapped so the connection goes to the local server over plain http; everything else,
 * including node's HTTP parser and the response handling of pinnedFetch, is real). A fake request would call the
 * response callback synchronously inside the executor, which hides a throw there as a rejection.
 */
import { createServer, type Server, type Socket } from 'node:net';
import { request as httpRequest } from 'node:http';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const target = vi.hoisted(() => ({ port: 0 }));

// no real DNS: a slow answer, so that an abort can land while the name is being resolved
vi.mock('node:dns/promises', () => ({
  lookup: async () => {
    await new Promise(resolve => setTimeout(resolve, 60));
    return [{ address: '93.184.216.34', family: 4 }];
  },
}));

vi.mock('node:https', () => ({
  request: (
    options: Record<string, unknown>,
    onResponse: (res: unknown) => void
  ) =>
    httpRequest(
      {
        ...options,
        port: target.port,
        // the pinned lookup is replaced: the address was validated by pinnedFetch, the socket goes to the local server
        lookup: (
          _n: string,
          o: { all?: boolean },
          cb: (...a: unknown[]) => void
        ) =>
          o.all
            ? cb(null, [{ address: '127.0.0.1', family: 4 }])
            : cb(null, '127.0.0.1', 4),
        servername: undefined,
      } as never,
      onResponse as never
    ),
}));

import { classifyFetchError } from '@/app/lib/news/fetch-result';
import { readLimitedResponse } from '@/lib/http/read-limited-response';
import {
  PINNED_ADDRESSES,
  pinnedFetch,
  safeOutboundFetch,
  UnsafeOutboundUrlError,
  type PinnedRequestInit,
} from '@/lib/security/outbound-url';

const PUBLIC = '93.184.216.34';
const URL_ = 'https://hooks.example.com/path?q=1';
const pinned = (init: RequestInit = {}): PinnedRequestInit => ({
  ...init,
  [PINNED_ADDRESSES]: [PUBLIC],
});

let server: Server;
let sockets: Socket[];
let connections: number;
let received: Buffer[];
let handler: (socket: Socket) => void;

beforeEach(async () => {
  sockets = [];
  connections = 0;
  received = [];
  handler = socket =>
    socket.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok');
  server = createServer(socket => {
    connections++;
    sockets.push(socket);
    socket.on('data', d => received.push(d));
    socket.on('error', () => undefined);
    handler(socket);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  target.port = (server.address() as { port: number }).port;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of sockets) s.destroy();
  await new Promise<void>(r => server.close(() => r()));
});

const respond = (raw: string | Buffer) => {
  handler = socket => {
    // answer after the request arrived; keep the socket open unless the raw bytes end it
    socket.once('data', () => socket.write(raw));
  };
};
const gzipHeaders = (coding: string, body: Buffer) =>
  Buffer.concat([
    Buffer.from(
      `HTTP/1.1 200 OK\r\ncontent-encoding: ${coding}\r\ncontent-length: ${body.length}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n`
    ),
    body,
  ]);

describe('a response the transport must refuse without crashing the process', () => {
  it('status outside 200-599 rejects (no uncaught exception)', async () => {
    respond(
      'HTTP/1.1 600 Weird\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'
    );
    const error = await pinnedFetch(URL_, pinned()).catch(e => e);
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe('fetch failed');
    expect(error.cause).toBeInstanceOf(RangeError);
  });

  it('a control character in the status text is dropped or refused, never thrown from the callback', async () => {
    respond(
      'HTTP/1.1 200 O\x01K\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok'
    );
    const outcome = await pinnedFetch(URL_, pinned()).then(
      r => ({ statusText: r.statusText }),
      e => ({ error: e })
    );
    if ('error' in outcome) expect(outcome.error).toBeInstanceOf(TypeError);
    else expect(outcome.statusText).toBe('');
  });

  it('101 Switching Protocols rejects instead of staying pending', async () => {
    respond(
      'HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n'
    );
    const error = await pinnedFetch(URL_, pinned()).catch(e => e);
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe('fetch failed');
  });

  it('a peer that closes without answering rejects', async () => {
    handler = socket => socket.once('data', () => socket.end());
    const error = await pinnedFetch(URL_, pinned()).catch(e => e);
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe('fetch failed');
  });

  it('a reset connection rejects with fetch failed and the socket error as the cause', async () => {
    handler = socket => socket.once('data', () => socket.resetAndDestroy());
    const error = await pinnedFetch(URL_, pinned()).catch(e => e);
    expect(error).toBeInstanceOf(TypeError);
    expect(error.cause).toBeInstanceOf(Error);
    expect(classifyFetchError(error)).toBe('network');
  });

  it('a refused connection is classified as a network error', async () => {
    // port 1 is privileged and outside the ephemeral range: nothing can take it, so the connect is always refused
    target.port = 1;
    const error = await pinnedFetch(URL_, pinned()).catch(e => e);
    expect(error).toBeInstanceOf(TypeError);
    expect((error.cause as { code?: string }).code).toBe('ECONNREFUSED');
    expect(classifyFetchError(error)).toBe('network');
  });

  it('refuses several or unknown content-encodings (fail closed)', async () => {
    for (const coding of ['gzip, br', 'compress', 'zstd']) {
      respond(
        `HTTP/1.1 200 OK\r\ncontent-encoding: ${coding}\r\ncontent-length: 2\r\nconnection: close\r\n\r\nxx`
      );
      const error = await pinnedFetch(URL_, pinned()).catch(e => e);
      expect(error, coding).toBeInstanceOf(TypeError);
      expect(error.message).toBe('fetch failed');
    }
  });

  it('redirect: error rejects on a 3xx', async () => {
    respond(
      'HTTP/1.1 302 Found\r\nlocation: /x\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'
    );
    const error = await pinnedFetch(URL_, pinned({ redirect: 'error' })).catch(
      e => e
    );
    expect(error).toBeInstanceOf(TypeError);
    expect((error.cause as Error).message).toMatch(/redirect/);
  });
});

describe('a normal exchange', () => {
  it('sends the request line, host and a POST body with content-length; response.url is the request URL', async () => {
    respond(
      'HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok'
    );
    const response = await pinnedFetch(
      new URL(URL_),
      pinned({
        method: 'POST',
        body: '{"a":1}',
        headers: { 'content-type': 'application/json' },
      })
    );
    expect(await response.text()).toBe('ok');
    expect(response.url).toBe(URL_);
    const head = Buffer.concat(received).toString();
    expect(head).toMatch(/^POST \/path\?q=1 HTTP\/1\.1\r\n/);
    expect(head).toMatch(/host: hooks\.example\.com/i);
    expect(head).toMatch(/content-length: 7/i);
    expect(head).toMatch(/accept-encoding: gzip, deflate, br/i);
    expect(head.endsWith('{"a":1}')).toBe(true);
  });

  it('accepts a Uint8Array body and keeps a caller-supplied accept-encoding', async () => {
    respond(
      'HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'
    );
    await pinnedFetch(
      URL_,
      pinned({
        method: 'PUT',
        body: new Uint8Array([1, 2, 3]),
        headers: { 'accept-encoding': 'identity' },
      })
    );
    const head = Buffer.concat(received).toString('latin1');
    expect(head).toMatch(/content-length: 3/i);
    expect(head).toMatch(/accept-encoding: identity/i);
  });

  it('refuses a body type it cannot send, and a Request input, before connecting', async () => {
    await expect(
      pinnedFetch(
        URL_,
        pinned({ method: 'POST', body: new URLSearchParams('a=1') })
      )
    ).rejects.toThrow(/unsupported body/);
    await expect(
      pinnedFetch(new Request(URL_) as never, pinned())
    ).rejects.toThrow(/Request input/);
    expect(connections).toBe(0);
  });

  it('decodes gzip, deflate and br and drops content-encoding / content-length', async () => {
    const text = 'hello '.repeat(200);
    const cases: Array<[string, Buffer]> = [
      ['gzip', gzipSync(text)],
      ['x-gzip', gzipSync(text)],
      ['deflate', deflateSync(text)],
      ['br', brotliCompressSync(text)],
    ];
    for (const [coding, body] of cases) {
      respond(gzipHeaders(coding, body));
      const response = await pinnedFetch(URL_, pinned());
      expect(response.headers.get('content-encoding'), coding).toBeNull();
      expect(response.headers.get('content-length'), coding).toBeNull();
      expect(response.headers.get('content-type')).toBe('text/plain');
      expect(await response.text(), coding).toBe(text);
    }
  });

  it('keeps identity as is, and does not decode a HEAD answer', async () => {
    respond(gzipHeaders('identity', Buffer.from('plain')));
    expect(await (await pinnedFetch(URL_, pinned())).text()).toBe('plain');
    respond(
      'HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: 40\r\nconnection: close\r\n\r\n'
    );
    const head = await pinnedFetch(URL_, pinned({ method: 'HEAD' }));
    expect(head.headers.get('content-encoding')).toBe('gzip');
  });

  it('204 and 304 have no body; a 3xx with a Location is returned as is', async () => {
    for (const status of [204, 304]) {
      respond(`HTTP/1.1 ${status} X\r\nconnection: close\r\n\r\n`);
      const response = await pinnedFetch(URL_, pinned());
      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
    }
    respond(
      'HTTP/1.1 301 Moved\r\nlocation: https://x.example.org/\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'
    );
    const moved = await pinnedFetch(URL_, pinned());
    expect(moved.status).toBe(301);
    expect(moved.headers.get('location')).toBe('https://x.example.org/');
  });

  it('keeps repeated headers (set-cookie)', async () => {
    respond(
      'HTTP/1.1 200 OK\r\nset-cookie: a=1\r\nset-cookie: b=2\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'
    );
    const response = await pinnedFetch(URL_, pinned());
    expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
  });
});

describe('deadline and abort', () => {
  const shortTimeout = () => {
    const original = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => original(80));
  };

  it('a peer that never answers ends at the default deadline (TimeoutError, classified as timeout)', async () => {
    shortTimeout();
    handler = () => undefined;
    const error = await pinnedFetch(URL_, pinned()).catch(e => e);
    expect(error.name).toBe('TimeoutError');
    expect(classifyFetchError(error)).toBe('timeout');
  });

  it('the caller signal aborts a pending connection with its own reason', async () => {
    handler = () => undefined;
    const controller = new AbortController();
    const pending = pinnedFetch(URL_, pinned({ signal: controller.signal }));
    setTimeout(() => controller.abort(new Error('stop now')), 30);
    await expect(pending).rejects.toThrow('stop now');
  });

  it('an already aborted signal rejects with its reason and never connects', async () => {
    const error = await pinnedFetch(
      URL_,
      pinned({ signal: AbortSignal.abort() })
    ).catch(e => e);
    expect(error.name).toBe('AbortError');
    expect(connections).toBe(0);
  });

  it('an abort while the name is being resolved stops before connecting', async () => {
    const controller = new AbortController();
    const pending = pinnedFetch(URL_, { signal: controller.signal });
    controller.abort(new Error('during dns'));
    await expect(pending).rejects.toThrow();
    expect(connections).toBe(0);
  });

  it('an abort after the headers makes the body read reject with the reason', async () => {
    shortTimeout();
    handler = socket =>
      socket.once('data', () =>
        socket.write('HTTP/1.1 200 OK\r\ncontent-length: 1000\r\n\r\npartial')
      );
    const response = await pinnedFetch(URL_, pinned());
    const error = await response.text().catch(e => e);
    expect(error.name).toBe('TimeoutError');
  });

  it('an abort after the headers of a decoded body rejects the read too', async () => {
    const controller = new AbortController();
    handler = socket =>
      socket.once('data', () =>
        socket.write(
          'HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: 1000\r\n\r\n'
        )
      );
    const response = await pinnedFetch(
      URL_,
      pinned({ signal: controller.signal })
    );
    const read = response.text().catch(e => e);
    controller.abort(new Error('cut'));
    expect((await read).message).toBe('cut');
  });
});

describe('addresses that must never be connected to', () => {
  const bad = [
    '0.0.0.0',
    '::',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    '2001:0::1',
    'fe80::1%eth0',
    '::ffff:127.0.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '10.0.0.1',
    '::1',
  ];

  it('a pinned list that holds any of them is refused and nothing connects', async () => {
    for (const address of bad) {
      await expect(
        pinnedFetch(URL_, {
          [PINNED_ADDRESSES]: [PUBLIC, address],
        } as PinnedRequestInit),
        address
      ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    }
    expect(connections).toBe(0);
  });

  it('safeOutboundFetch refuses them when the DNS answer holds one, without a request', async () => {
    for (const address of bad) {
      await expect(
        safeOutboundFetch(
          'https://hooks.example.com/x',
          {},
          { lookup: async () => [{ address: PUBLIC }, { address }] }
        ),
        address
      ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    }
    expect(connections).toBe(0);
  });

  it('an empty pinned list, and a non-https URL, are refused', async () => {
    await expect(
      pinnedFetch(URL_, { [PINNED_ADDRESSES]: [] } as PinnedRequestInit)
    ).rejects.toMatchObject({ code: 'dns-failure' });
    await expect(
      pinnedFetch('http://hooks.example.com/', pinned())
    ).rejects.toMatchObject({ code: 'scheme' });
    expect(connections).toBe(0);
  });

  it('called on its own it resolves and validates once (an internal name is refused)', async () => {
    await expect(pinnedFetch('https://localhost/x')).rejects.toBeInstanceOf(
      UnsafeOutboundUrlError
    );
    await expect(pinnedFetch('https://127.0.0.1/x')).rejects.toBeInstanceOf(
      UnsafeOutboundUrlError
    );
    expect(connections).toBe(0);
  });
});

describe('a body that is cut or hostile', () => {
  const cutAfterHeaders = (headers: string, partial: Buffer | string) => {
    handler = socket =>
      socket.once('data', () => {
        socket.write(
          Buffer.concat([Buffer.from(headers), Buffer.from(partial)])
        );
        // the peer resets the connection in the middle of the body
        setTimeout(() => socket.resetAndDestroy(), 30);
      });
  };

  it('a reset in the middle of a plain body rejects the read as a network error, not as node`s "aborted"', async () => {
    cutAfterHeaders(
      'HTTP/1.1 200 OK\r\ncontent-length: 1000\r\n\r\n',
      'partial'
    );
    const response = await pinnedFetch(URL_, pinned());
    const error = await response.text().catch(e => e);
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe('terminated');
    expect(error.cause).toBeInstanceOf(Error);
    expect(classifyFetchError(error)).toBe('network');
  });

  it('a reset in the middle of a gzip body is the same', async () => {
    cutAfterHeaders(
      'HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: 1000\r\n\r\n',
      gzipSync('x'.repeat(5000)).subarray(0, 10)
    );
    const response = await pinnedFetch(URL_, pinned());
    const error = await response.text().catch(e => e);
    expect(error).toBeInstanceOf(TypeError);
    expect(classifyFetchError(error)).toBe('network');
  });

  it('a corrupt gzip body rejects the read as a network error', async () => {
    respond(gzipHeaders('gzip', Buffer.from('this is not gzip at all')));
    const response = await pinnedFetch(URL_, pinned());
    const error = await response.text().catch(e => e);
    expect(classifyFetchError(error)).toBe('network');
  });

  it('a gzip bomb (1 GiB of zeros in ~1 MB) is stopped by a capped read, and the connection is dropped', async () => {
    const member = gzipSync(Buffer.alloc(64 * 1024 * 1024));
    const bomb = Buffer.concat(Array.from({ length: 16 }, () => member));
    expect(bomb.length).toBeLessThan(8 * 1024 * 1024);
    let closed = false;
    handler = socket => {
      socket.on('close', () => {
        closed = true;
      });
      socket.once('data', () => socket.write(gzipHeaders('gzip', bomb)));
    };
    const before = process.memoryUsage().arrayBuffers;
    const response = await pinnedFetch(URL_, pinned());
    await expect(
      readLimitedResponse(response, 1024 * 1024, () => new Error('too-large'))
    ).rejects.toThrow('too-large');
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 5000 });
    // 1 GiB was never materialised (the read stops at the cap; the decoder is destroyed with the connection)
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(
      256 * 1024 * 1024
    );
  }, 30_000);
});

/**
 * DNS rebinding: the name is resolved once per hop and the connection is pinned to the validated addresses.
 * node:https and node:dns are replaced (no real network): the fake https.request records the options it was given
 * (host, servername, lookup) and answers from a queue.
 */
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const PUBLIC = '93.184.216.34';

const state = vi.hoisted(() => ({
  dnsAnswers: [] as Array<Array<{ address: string; family: number }>>,
  dnsCalls: [] as string[],
  requests: [] as Array<Record<string, unknown>>,
  responses: [] as Array<{
    status: number;
    headers?: Record<string, string[]>;
    body?: string;
  }>,
}));

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    state.dnsCalls.push(host);
    // the first answer is consumed by the validation; any later one is the rebinding answer
    const answer = state.dnsAnswers.shift();
    if (!answer) throw new Error('no answer');
    return answer;
  }),
}));

vi.mock('node:https', () => ({
  request: vi.fn(
    (
      options: Record<string, unknown>,
      onResponse: (res: unknown) => void
    ): unknown => {
      state.requests.push(options);
      const req = new EventEmitter() as EventEmitter & {
        end: (body?: Buffer) => void;
        destroy: (error?: Error) => void;
      };
      req.destroy = error => {
        if (error) req.emit('error', error);
        req.emit('close');
      };
      req.end = () => {
        const next = state.responses.shift() ?? { status: 200, body: 'ok' };
        const res = Readable.from([
          Buffer.from(next.body ?? ''),
        ]) as Readable & {
          statusCode: number;
          statusMessage: string;
          headers: Record<string, string>;
          headersDistinct: Record<string, string[]>;
        };
        res.statusCode = next.status;
        res.statusMessage = 'X';
        res.headersDistinct = next.headers ?? {};
        res.headers = Object.fromEntries(
          Object.entries(res.headersDistinct).map(([k, v]) => [k, v.join(', ')])
        );
        onResponse(res);
      };
      return req;
    }
  ),
}));

import {
  PINNED_ADDRESSES,
  pinnedFetch,
  safeOutboundFetch,
  UnsafeOutboundUrlError,
} from '@/lib/security/outbound-url';

type LookupCb = (
  error: Error | null,
  address: unknown,
  family?: number
) => void;
function callLookup(options: Record<string, unknown>, all: boolean) {
  return new Promise<unknown>((resolve, reject) => {
    const cb: LookupCb = (error, address, family) =>
      error ? reject(error) : resolve(all ? address : { address, family });
    (options.lookup as (n: string, o: object, cb: LookupCb) => void)(
      String(options.host),
      { all },
      cb
    );
  });
}

const answer = (...addresses: string[]) =>
  addresses.map(address => ({
    address,
    family: address.includes(':') ? 6 : 4,
  }));

beforeEach(() => {
  state.dnsAnswers.length = 0;
  state.dnsCalls.length = 0;
  state.requests.length = 0;
  state.responses.length = 0;
});

describe('safeOutboundFetch pins the connection to the validated addresses', () => {
  it('resolves once: a rebinding second answer (127.0.0.1) never reaches the connection', async () => {
    state.dnsAnswers.push(answer(PUBLIC), answer('127.0.0.1'));
    const response = await safeOutboundFetch('https://hooks.example.com/x', {
      method: 'POST',
      body: '{}',
    });
    expect(response.status).toBe(200);
    expect(state.dnsCalls).toEqual(['hooks.example.com']);
    const options = state.requests[0]!;
    expect(options.host).toBe('hooks.example.com');
    // the lookup that the socket calls is answered from the pinned list only
    expect(await callLookup(options, true)).toEqual(answer(PUBLIC));
    expect(await callLookup(options, false)).toEqual({
      address: PUBLIC,
      family: 4,
    });
  });

  it('TLS servername is the original host name (certificate check on the name, not the IP)', async () => {
    state.dnsAnswers.push(answer(PUBLIC));
    await safeOutboundFetch('https://hooks.example.com:8443/p?q=1');
    expect(state.requests[0]).toMatchObject({
      host: 'hooks.example.com',
      servername: 'hooks.example.com',
      port: 8443,
      path: '/p?q=1',
      agent: false,
    });
  });

  it('an IP literal connects to that IP with no servername and no DNS query', async () => {
    await safeOutboundFetch('https://93.184.216.34/x');
    expect(state.dnsCalls).toEqual([]);
    expect(state.requests[0]).toMatchObject({ host: PUBLIC });
    expect(state.requests[0]!.servername).toBeUndefined();
  });

  it('refuses when ANY of several records is internal, and connects to nothing', async () => {
    for (const bad of [
      '10.0.0.5',
      '127.0.0.1',
      '169.254.169.254',
      '100.64.0.1',
      '::1',
    ]) {
      state.dnsAnswers.push(answer(PUBLIC, bad));
      await expect(
        safeOutboundFetch('https://hooks.example.com/x'),
        bad
      ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    }
    expect(state.requests).toHaveLength(0);
  });

  it('refuses IPv4-mapped IPv6 answers and literals', async () => {
    state.dnsAnswers.push(answer('::ffff:127.0.0.1'));
    await expect(
      safeOutboundFetch('https://hooks.example.com/x')
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    await expect(
      safeOutboundFetch('https://[::ffff:127.0.0.1]/x')
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    expect(state.requests).toHaveLength(0);
  });

  it('pins several public records (IPv4 and IPv6) and passes all of them to the socket', async () => {
    state.dnsAnswers.push(answer(PUBLIC, '2606:2800:220:1:248:1893:25c8:1946'));
    await safeOutboundFetch('https://hooks.example.com/x');
    expect(await callLookup(state.requests[0]!, true)).toEqual(
      answer(PUBLIC, '2606:2800:220:1:248:1893:25c8:1946')
    );
  });

  it('each redirect hop is resolved, validated and pinned on its own', async () => {
    state.dnsAnswers.push(answer(PUBLIC), answer('8.8.8.8'));
    state.responses.push({
      status: 302,
      headers: { location: ['https://other.example.org/next'] },
    });
    const response = await safeOutboundFetch('https://hooks.example.com/x');
    expect(response.status).toBe(200);
    expect(state.dnsCalls).toEqual(['hooks.example.com', 'other.example.org']);
    expect(state.requests.map(r => r.host)).toEqual([
      'hooks.example.com',
      'other.example.org',
    ]);
    expect(state.requests.map(r => r.servername)).toEqual([
      'hooks.example.com',
      'other.example.org',
    ]);
  });

  it('refuses a redirect whose target resolves to an internal address; no second connection', async () => {
    state.dnsAnswers.push(answer(PUBLIC), answer('192.168.0.9'));
    state.responses.push({
      status: 302,
      headers: { location: ['https://rebind.example.net/'] },
    });
    await expect(
      safeOutboundFetch('https://hooks.example.com/x')
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    expect(state.requests).toHaveLength(1);
  });

  it('keeps the body, the status and decodes nothing it should not', async () => {
    state.dnsAnswers.push(answer(PUBLIC));
    state.responses.push({ status: 200, body: 'hello' });
    const response = await safeOutboundFetch('https://hooks.example.com/x');
    expect(await response.text()).toBe('hello');
  });
});

describe('pinnedFetch on its own', () => {
  it('validates the addresses it resolves itself (one lookup) and refuses an internal one', async () => {
    state.dnsAnswers.push(answer('127.0.0.1'));
    await expect(
      pinnedFetch('https://hooks.example.com/x')
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    expect(state.requests).toHaveLength(0);
  });

  it('refuses a non-https URL and a pinned list that holds an internal address', async () => {
    await expect(
      pinnedFetch('http://hooks.example.com/')
    ).rejects.toMatchObject({ code: 'scheme' });
    await expect(
      pinnedFetch('https://hooks.example.com/', {
        [PINNED_ADDRESSES]: [PUBLIC, '::ffff:10.0.0.1'],
      } as RequestInit)
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    expect(state.requests).toHaveLength(0);
  });

  it('returns a 3xx as is and rejects redirect: error', async () => {
    state.dnsAnswers.push(answer(PUBLIC), answer(PUBLIC));
    state.responses.push({
      status: 301,
      headers: { location: ['https://x.example.org/'] },
    });
    const response = await pinnedFetch('https://hooks.example.com/');
    expect(response.status).toBe(301);
    expect(response.headers.get('location')).toBe('https://x.example.org/');
    state.responses.push({ status: 301 });
    await expect(
      pinnedFetch('https://hooks.example.com/', { redirect: 'error' })
    ).rejects.toBeInstanceOf(TypeError);
  });

  it('an aborted signal rejects before any connection', async () => {
    await expect(
      pinnedFetch('https://hooks.example.com/', {
        signal: AbortSignal.abort(),
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(state.requests).toHaveLength(0);
  });
});

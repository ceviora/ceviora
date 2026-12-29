/**
 * SlackChannel sends through IncomingWebhook with the pinned fetch: one name resolution, only public addresses, the
 * connection pinned to them, the TLS servername is hooks.slack.com, a 10 s timeout, and a capped answer.
 * node:dns and node:https are replaced (no real network).
 */
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  dnsAnswer: [] as Array<{ address: string; family: number }>,
  dnsCalls: 0,
  requests: [] as Array<Record<string, unknown>>,
  respond: (
    _options: Record<string, unknown>
  ): { status: number; body: Buffer | null } | 'hang' => ({
    status: 200,
    body: Buffer.from('ok'),
  }),
}));

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => {
    state.dnsCalls++;
    return state.dnsAnswer;
  }),
}));

vi.mock('node:https', () => ({
  request: vi.fn(
    (options: Record<string, unknown>, onResponse: (res: unknown) => void) => {
      state.requests.push(options);
      const req = new EventEmitter() as EventEmitter & {
        end: () => void;
        destroy: (e?: Error) => void;
      };
      req.destroy = error => {
        if (error) req.emit('error', error);
        req.emit('close');
      };
      req.end = () => {
        const answer = state.respond(options);
        if (answer === 'hang') return;
        const res = Readable.from(
          answer.body ? [answer.body] : []
        ) as Readable & {
          statusCode: number;
          statusMessage: string;
          headers: Record<string, string>;
          headersDistinct: Record<string, string[]>;
        };
        res.statusCode = answer.status;
        res.statusMessage = 'OK';
        res.headers = {};
        res.headersDistinct = {};
        // like node: the answer is delivered after the request was written, not inside req.end()
        setImmediate(() => onResponse(res));
      };
      return req;
    }
  ),
}));

import { SlackChannel } from '@/app/api/_lib/notifications/channels/slack';
import { UnsafeOutboundUrlError } from '@/lib/security/outbound-url';

const PUBLIC = '93.184.216.34';
const SLACK_URL = 'https://hooks.slack.com/services/T000/B000/XXXX';
const payload = {
  alertId: 'a',
  userId: 'u',
  channel: 'SLACK',
  recipient: SLACK_URL,
  subject: 's',
  content: 'c',
} as never;

type LookupCb = (e: Error | null, a: unknown, f?: number) => void;
const callLookup = (options: Record<string, unknown>, all: boolean) =>
  new Promise<unknown>((resolve, reject) => {
    const cb: LookupCb = (e, address, family) =>
      e ? reject(e) : resolve(all ? address : { address, family });
    (options.lookup as (n: string, o: object, cb: LookupCb) => void)(
      'hooks.slack.com',
      { all },
      cb
    );
  });

beforeEach(() => {
  state.dnsAnswer = [{ address: PUBLIC, family: 4 }];
  state.dnsCalls = 0;
  state.requests.length = 0;
  state.respond = () => ({ status: 200, body: Buffer.from('ok') });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SlackChannel with the pinned fetch', () => {
  it('refuses a name that resolves to an internal address; no request is made', async () => {
    for (const address of ['10.0.0.1', '127.0.0.1', '::ffff:10.0.0.1']) {
      state.dnsAnswer = [
        { address: PUBLIC, family: 4 },
        { address, family: address.includes(':') ? 6 : 4 },
      ];
      const error = await new SlackChannel().send(payload).catch(e => e);
      // IncomingWebhook may wrap the refusal; the refusal is the cause or the error itself
      const refused =
        error instanceof UnsafeOutboundUrlError ||
        error?.original instanceof UnsafeOutboundUrlError ||
        error?.cause instanceof UnsafeOutboundUrlError ||
        /Destination not allowed/.test(String(error?.message));
      expect(refused, address).toBe(true);
    }
    expect(state.requests).toHaveLength(0);
  });

  it('a public answer: one DNS query, the socket lookup returns only the validated address, servername hooks.slack.com', async () => {
    const result = await new SlackChannel().send(payload);
    expect(result.success).toBe(true);
    expect(state.dnsCalls).toBe(1);
    expect(state.requests).toHaveLength(1);
    const options = state.requests[0]!;
    expect(options).toMatchObject({
      host: 'hooks.slack.com',
      servername: 'hooks.slack.com',
      port: 443,
      path: '/services/T000/B000/XXXX',
      method: 'POST',
    });
    // a rebinding second answer cannot reach the socket: the lookup is answered from the pinned list
    state.dnsAnswer = [{ address: '127.0.0.1', family: 4 }];
    expect(await callLookup(options, true)).toEqual([
      { address: PUBLIC, family: 4 },
    ]);
    expect(state.dnsCalls).toBe(1);
  });

  it('IncomingWebhook gets a 10 s timeout', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    await new SlackChannel().send(payload);
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
  });

  it('a peer that never answers ends at the timeout', async () => {
    const original = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => original(80));
    state.respond = () => 'hang';
    await expect(new SlackChannel().send(payload)).rejects.toMatchObject({
      code: 'slack_webhook_request_error',
    });
    expect(state.requests).toHaveLength(1);
  });

  it('an answer larger than 64 KiB fails instead of being buffered', async () => {
    state.respond = () => ({
      status: 200,
      body: Buffer.alloc(70 * 1024, 0x61),
    });
    await expect(new SlackChannel().send(payload)).rejects.toMatchObject({
      code: 'slack_webhook_request_error',
    });
  });

  it('an error status from Slack fails the send', async () => {
    state.respond = () => ({ status: 404, body: Buffer.from('no_service') });
    await expect(new SlackChannel().send(payload)).rejects.toMatchObject({
      code: 'slack_webhook_http_error',
    });
  });
});

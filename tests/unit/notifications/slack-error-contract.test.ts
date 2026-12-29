/**
 * ADR-0031: classifySendFailure reads the status of a Slack failure from the error that the real @slack/webhook
 * IncomingWebhook throws (through SlackChannel and the pinned fetch, with node:dns and node:https stubbed like in
 * slack-pinned.test.ts). A hand-made error object would keep passing if the library renamed its fields; this does not.
 */
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SlackChannel } from '@/app/api/_lib/notifications/channels/slack';
import { classifySendFailure } from '@/app/lib/notifications/send-failure';

const payload = {
  alertId: 'a',
  userId: 'u',
  channel: 'SLACK',
  recipient: 'https://hooks.slack.com/services/T000/B000/XXXX',
  subject: 's',
  content: 'c',
} as never;

beforeEach(() => {
  state.dnsAnswer = [{ address: '93.184.216.34', family: 4 }];
  state.requests.length = 0;
  state.respond = () => ({ status: 200, body: Buffer.from('ok') });
});
afterEach(() => undefined);

const failure = async (status: number, body = 'no_service') => {
  state.respond = () => ({ status, body: Buffer.from(body) });
  const error = await new SlackChannel().send(payload).catch(e => e);
  return { error, result: classifySendFailure(error) };
};

describe('the Slack library error, classified', () => {
  it('404 is DESTINATION_REJECTED (and the error is the library one, with the status where we read it)', async () => {
    const { error, result } = await failure(404);
    expect(error).toMatchObject({
      code: 'slack_webhook_http_error',
      statusCode: 404,
    });
    expect(result).toMatchObject({ status: 422, code: 'DESTINATION_REJECTED' });
  });

  it('503 is DESTINATION_UNAVAILABLE', async () => {
    const { error, result } = await failure(503);
    expect(error).toMatchObject({
      code: 'slack_webhook_http_error',
      statusCode: 503,
    });
    expect(result).toMatchObject({
      status: 422,
      code: 'DESTINATION_UNAVAILABLE',
    });
  });

  it('429 is DESTINATION_RATE_LIMITED', async () => {
    expect((await failure(429)).result.code).toBe('DESTINATION_RATE_LIMITED');
  });

  it('what Slack answered is not in the classification', async () => {
    const { result } = await failure(404, 'invalid_token workspace acme');
    expect(JSON.stringify(result)).not.toMatch(/acme|invalid_token/);
  });

  it('a request that gets no usable answer (an oversized body) is DESTINATION_UNAVAILABLE', async () => {
    state.respond = () => ({
      status: 200,
      body: Buffer.alloc(70 * 1024, 0x61),
    });
    const error = await new SlackChannel().send(payload).catch(e => e);
    expect(error).toMatchObject({ code: 'slack_webhook_request_error' });
    expect(classifySendFailure(error).code).toBe('DESTINATION_UNAVAILABLE');
  });

  it('a name that resolves to an internal address is DESTINATION_NOT_ALLOWED', async () => {
    state.dnsAnswer = [{ address: '10.0.0.1', family: 4 }];
    const error = await new SlackChannel().send(payload).catch(e => e);
    expect(classifySendFailure(error).code).toBe('DESTINATION_NOT_ALLOWED');
    expect(state.requests).toHaveLength(0);
  });
});

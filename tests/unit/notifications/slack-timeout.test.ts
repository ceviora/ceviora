/**
 * The 10 s timeout of IncomingWebhook (SLACK_TIMEOUT_MS) reaches the pinned connection. Only the 10_000 ms timer is
 * shortened; the 30 s deadline of pinnedFetch stays as it is, so a peer that hangs must end because of the Slack timer.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ requests: 0 }));

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
}));

vi.mock('node:https', () => ({
  request: vi.fn(() => {
    state.requests++;
    const req = new EventEmitter() as EventEmitter & {
      end: () => void;
      destroy: (e?: Error) => void;
    };
    req.destroy = error => {
      if (error) req.emit('error', error);
      req.emit('close');
    };
    req.end = () => undefined; // never answers
    return req;
  }),
}));

import {
  SlackChannel,
  SLACK_TIMEOUT_MS,
} from '@/app/api/_lib/notifications/channels/slack';

const payload = {
  alertId: 'a',
  userId: 'u',
  channel: 'SLACK',
  recipient: 'https://hooks.slack.com/services/T000/B000/XXXX',
  subject: 's',
  content: 'c',
} as never;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Slack timeout on the pinned connection', () => {
  it('SLACK_TIMEOUT_MS is 10 s', () => {
    expect(SLACK_TIMEOUT_MS).toBe(10_000);
  });

  it('a peer that never answers is cut by the 10_000 ms timer (other timers are not shortened)', async () => {
    const original = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms: number) =>
        original(ms === SLACK_TIMEOUT_MS ? 80 : ms)
      );
    const started = Date.now();
    await expect(new SlackChannel().send(payload)).rejects.toMatchObject({
      code: 'slack_webhook_request_error',
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(state.requests).toBe(1);
    expect(spy.mock.calls.map(c => c[0])).toContain(SLACK_TIMEOUT_MS);
  });
});

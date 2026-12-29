// @vitest-environment node
/**
 * ADR-0031 section 4 (PR-B): sending one outbox row, the retry classification, the 24 hour limit, and the SSRF refusals,
 * through the real channels with node:dns and node:https replaced (no network), as slack-error-contract.test.ts does.
 */
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

const state = vi.hoisted(() => ({
  dnsAnswer: [] as Array<{ address: string; family: number }>,
  requests: [] as Array<Record<string, unknown>>,
  bodies: [] as string[],
  respond: ((): { status: number; body: Buffer | null } | 'error' => ({
    status: 200,
    body: Buffer.from('ok'),
  })) as () => { status: number; body: Buffer | null } | 'error',
}));

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => state.dnsAnswer),
}));

vi.mock('node:https', () => ({
  request: vi.fn(
    (options: Record<string, unknown>, onResponse: (res: unknown) => void) => {
      state.requests.push(options);
      const req = new EventEmitter() as EventEmitter & {
        end: (body?: unknown) => void;
        write: (chunk: unknown) => void;
        destroy: (e?: Error) => void;
      };
      const chunks: string[] = [];
      req.write = chunk => void chunks.push(String(chunk));
      req.destroy = error => {
        if (error) req.emit('error', error);
        req.emit('close');
      };
      req.end = chunk => {
        if (chunk !== undefined) chunks.push(String(chunk));
        state.bodies.push(chunks.join(''));
        const answer = state.respond();
        if (answer === 'error') {
          setImmediate(() => req.emit('error', new Error('ECONNRESET')));
          return;
        }
        // a webhook's answer is never read (the channel cancels it): give it no body, as the stream would be torn down
        const body = options['host'] === 'hooks.slack.com' ? answer.body : null;
        const res = Readable.from(body ? [body] : []) as Readable & {
          statusCode: number;
          statusMessage: string;
          headers: Record<string, string>;
          headersDistinct: Record<string, string[]>;
        };
        res.statusCode = answer.status;
        res.statusMessage = 'X';
        res.headers = {};
        res.headersDistinct = {};
        setImmediate(() => onResponse(res));
      };
      return req;
    }
  ),
}));

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyExternalFailure,
  deliverExternal,
  preflight,
  sweepExternal,
} from '@/app/lib/notifications/external-delivery';
import {
  normalizeDestinationUrl,
  outboxRowId,
} from '@/app/lib/notifications/external-outbox';
import {
  QueueAddTimeout,
  addExternalJobs,
} from '@/app/lib/notifications/external-queue';
import { UnsafeOutboundUrlError } from '@/lib/security/outbound-url';
import {
  DestinationError,
  SendConfigError,
} from '@/app/lib/notifications/send-failure';
import { FINDING_NOTIFICATION_TYPE } from '@/app/lib/notifications/user-notifications';
import { externalNotifyTotal } from '@/app/lib/notifications/external-metrics';
import { logger } from '@/app/lib/monitoring/logger';

const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXXsecret';
const HOOK = 'https://hooks.example.com/ceviora?token=wh-secret-1234';
const T0 = new Date('2026-12-01T00:00:00.000Z');
const HOUR = 3_600_000;

const content = JSON.stringify({
  v: 1,
  type: FINDING_NOTIFICATION_TYPE,
  severity: 'HIGH',
  title: 'Compromised dependency (web)',
  text: 'Found 1 compromised version.',
  path: '/dashboard/projects/p1',
  data: { projectId: 'p1' },
});

interface FakeRow {
  id: string;
  alertId: string;
  channel: string;
  subject: string;
  content: string;
  status: string;
  attempts: number;
  errorMessage: string | null;
  sentAt: Date | null;
  createdAt: Date;
  settingId: string;
}
interface FakeSetting {
  userId: string;
  isEnabled: boolean;
  settings: unknown;
  user: { deletedAt: Date | null };
}

function world(opts: {
  channel?: 'SLACK' | 'WEBHOOK';
  url?: string;
  rowUrl?: string;
  settingOn?: boolean;
  userDeleted?: boolean;
  age?: number;
  content?: string;
}) {
  const channel = opts.channel ?? 'SLACK';
  const url = opts.url ?? (channel === 'SLACK' ? SLACK : HOOK);
  const id = outboxRowId(
    'k1',
    channel,
    normalizeDestinationUrl(opts.rowUrl ?? url)
  );
  const row: FakeRow = {
    id,
    alertId: 'k1',
    channel,
    subject: 'Compromised dependency (web)',
    content: opts.content ?? content,
    status: 'PENDING',
    attempts: 0,
    errorMessage: null,
    sentAt: null,
    createdAt: new Date(T0.getTime() - (opts.age ?? 0)),
    settingId: 's1',
  };
  const setting: FakeSetting = {
    userId: 'u1',
    isEnabled: opts.settingOn ?? true,
    settings: { [channel === 'SLACK' ? 'webhookUrl' : 'url']: url },
    user: { deletedAt: opts.userDeleted ? T0 : null },
  };
  const rows = new Map([[id, row]]);
  const db = {
    notificationLog: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const r = rows.get(where.id);
        return r ? { ...r, setting } : null;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: any; data: any }) => {
        let count = 0;
        for (const r of rows.values()) {
          if (
            where.id?.startsWith !== undefined &&
            typeof where.id !== 'string' &&
            !r.id.startsWith(where.id.startsWith)
          )
            continue;
          if (typeof where.id === 'string' && r.id !== where.id) continue;
          if (where.status && r.status !== where.status) continue;
          if (where.createdAt?.lt && !(r.createdAt < where.createdAt.lt))
            continue;
          const { attempts, ...rest } = data;
          Object.assign(r, rest);
          if (attempts?.increment) r.attempts += attempts.increment;
          count++;
        }
        return { count };
      }),
      findMany: vi.fn(async ({ where }: { where: any }) =>
        [...rows.values()]
          .filter(
            r =>
              r.id.startsWith(where.id.startsWith) &&
              r.status === where.status &&
              r.createdAt < where.createdAt.lt
          )
          .map(r => ({ id: r.id }))
      ),
      aggregate: vi.fn(async () => ({
        _count: { _all: 0 },
        _min: { createdAt: null },
      })),
    },
  };
  return { db: db as never, row, id };
}

const counter = (channel: string, outcome: string) =>
  externalNotifyTotal
    .get()
    .then(
      m =>
        m.values.find(
          v =>
            v.labels['channel'] === channel && v.labels['outcome'] === outcome
        )?.value ?? 0
    );

beforeEach(() => {
  state.dnsAnswer = [{ address: '93.184.216.34', family: 4 }];
  state.requests.length = 0;
  state.bodies.length = 0;
  state.respond = () => ({ status: 200, body: Buffer.from('ok') });
});

const attempt = (n = 1) => ({ attempt: n, now: T0 });

describe('a delivery', () => {
  it('sends a Slack row, marks it DELIVERED, and puts the body of the row in the message', async () => {
    const { db, row, id } = world({});
    const before = await counter('slack', 'delivered');
    expect(await deliverExternal(db, id, attempt())).toEqual({
      outcome: 'delivered',
    });
    expect(row).toMatchObject({
      status: 'DELIVERED',
      errorMessage: null,
      attempts: 1,
      sentAt: T0,
    });
    expect(state.requests).toHaveLength(1);
    expect(state.requests[0]).toMatchObject({ host: 'hooks.slack.com' });
    expect(state.bodies[0]).toContain('Compromised dependency (web)');
    expect(await counter('slack', 'delivered')).toBe(before + 1);
  });

  it('sends a webhook row as ceviora.notification.v1 with the row id as the delivery id', async () => {
    const { db, row, id } = world({ channel: 'WEBHOOK' });
    expect((await deliverExternal(db, id, attempt())).outcome).toBe(
      'delivered'
    );
    expect(row.status).toBe('DELIVERED');
    const body = JSON.parse(state.bodies[0]!);
    expect(body).toMatchObject({
      schema: 'ceviora.notification.v1',
      id,
      type: FINDING_NOTIFICATION_TYPE,
      severity: 'HIGH',
      data: { projectId: 'p1' },
    });
    expect(state.requests[0]!['headers']).toMatchObject({
      'x-ceviora-delivery': id,
      'user-agent': 'Ceviora-Notify/1',
    });
  });

  it('does not send a row that is not PENDING, that is missing, or that is not an outbox row', async () => {
    const { db, row, id } = world({});
    row.status = 'DELIVERED';
    expect(await deliverExternal(db, id, attempt())).toEqual({
      outcome: 'skipped',
      reason: 'not-pending',
    });
    expect(await deliverExternal(db, 'ext-nothing', attempt())).toEqual({
      outcome: 'skipped',
      reason: 'missing',
    });
    expect(await deliverExternal(db, 'a-test-send-row', attempt())).toEqual({
      outcome: 'skipped',
      reason: 'not-outbox',
    });
    expect(state.requests).toHaveLength(0);
  });
});

describe('temporary failures are retried', () => {
  it.each([429, 408, 500, 502, 503, 504])(
    'Slack answering %i leaves the row PENDING and asks for a retry',
    async status => {
      const { db, row, id } = world({});
      state.respond = () => ({ status, body: Buffer.from('slack says no') });
      const result = await deliverExternal(db, id, attempt());
      expect(result.outcome).toBe('retry');
      expect(row.status).toBe('PENDING');
      expect(row.attempts).toBe(1);
      expect(row.errorMessage).toBe(
        status === 429 ? 'DESTINATION_RATE_LIMITED' : 'DESTINATION_UNAVAILABLE'
      );
    }
  );

  it.each([429, 408, 500, 503])(
    'a webhook answering %i is retried',
    async status => {
      const { db, row, id } = world({ channel: 'WEBHOOK' });
      state.respond = () => ({ status, body: null });
      expect((await deliverExternal(db, id, attempt())).outcome).toBe('retry');
      expect(row.status).toBe('PENDING');
    }
  );

  it('a network failure (no answer) is retried, for Slack and for a webhook', async () => {
    for (const channel of ['SLACK', 'WEBHOOK'] as const) {
      const { db, row, id } = world({ channel });
      state.respond = () => 'error';
      expect((await deliverExternal(db, id, attempt())).outcome).toBe('retry');
      expect(row.status).toBe('PENDING');
    }
  });

  it('counts the temporary failure', async () => {
    const { db, id } = world({});
    const before = await counter('slack', 'retry');
    state.respond = () => ({ status: 503, body: null });
    await deliverExternal(db, id, attempt());
    expect(await counter('slack', 'retry')).toBe(before + 1);
  });

  it('the sixth attempt that fails temporarily makes the row FAILED', async () => {
    const { db, row, id } = world({});
    state.respond = () => ({ status: 503, body: null });
    expect(await deliverExternal(db, id, attempt(5))).toMatchObject({
      outcome: 'retry',
    });
    expect(await deliverExternal(db, id, attempt(6))).toEqual({
      outcome: 'failed',
      code: 'DESTINATION_UNAVAILABLE',
    });
    expect(row.status).toBe('FAILED');
  });
});

describe('permanent failures fail at once', () => {
  it.each([400, 401, 403, 404, 410, 422])(
    'Slack answering %i is FAILED with no retry',
    async status => {
      const { db, row, id } = world({});
      state.respond = () => ({ status, body: Buffer.from('no_service') });
      expect(await deliverExternal(db, id, attempt())).toEqual({
        outcome: 'failed',
        code: 'DESTINATION_REJECTED',
      });
      expect(row).toMatchObject({
        status: 'FAILED',
        errorMessage: 'DESTINATION_REJECTED',
      });
    }
  );

  it.each([400, 401, 404, 410])(
    'a webhook answering %i is FAILED',
    async status => {
      const { db, row, id } = world({ channel: 'WEBHOOK' });
      state.respond = () => ({ status, body: null });
      expect((await deliverExternal(db, id, attempt())).outcome).toBe('failed');
      expect(row.status).toBe('FAILED');
    }
  );

  it('a redirect is not followed and is not retried', async () => {
    const { db, row, id } = world({ channel: 'WEBHOOK' });
    state.respond = () => ({ status: 302, body: null });
    expect((await deliverExternal(db, id, attempt())).outcome).toBe('failed');
    expect(row.status).toBe('FAILED');
    expect(state.requests).toHaveLength(1);
  });

  it('keeps what the other side answered out of the row', async () => {
    const { db, row, id } = world({});
    state.respond = () => ({
      status: 404,
      body: Buffer.from('invalid_token acme'),
    });
    await deliverExternal(db, id, attempt());
    expect(JSON.stringify(row)).not.toMatch(/acme|invalid_token|secret/);
  });

  it('counts the permanent failure', async () => {
    const { db, id } = world({});
    const before = await counter('slack', 'failed');
    state.respond = () => ({ status: 404, body: null });
    await deliverExternal(db, id, attempt());
    expect(await counter('slack', 'failed')).toBe(before + 1);
  });
});

describe('SSRF: nothing is sent to a refused address', () => {
  it.each([
    ['a private IP literal', 'https://10.0.0.1/hook'],
    ['loopback', 'https://127.0.0.1/hook'],
    ['the metadata address', 'https://169.254.169.254/latest/meta-data'],
    ['localhost', 'https://localhost/hook'],
    ['plain http', 'http://hooks.example.com/hook'],
    ['Slack’s host as a webhook', SLACK],
    [
      'Slack’s host with a trailing dot',
      'https://hooks.slack.com./services/T/B/X',
    ],
  ])(
    'a webhook to %s is FAILED, not retried, and sends nothing',
    async (_n, url) => {
      // the setting holds the URL now; the row was made for it (so the id matches) as an older save could have allowed it
      const { db, row, id } = world({ channel: 'WEBHOOK', url });
      const result = await deliverExternal(db, id, attempt());
      expect(result).toMatchObject({
        outcome: 'failed',
        code: 'DESTINATION_NOT_ALLOWED',
      });
      expect(row.status).toBe('FAILED');
      expect(state.requests).toHaveLength(0);
    }
  );

  it('a Slack row whose URL is not a Slack Incoming Webhook is FAILED', async () => {
    const { db, row, id } = world({ channel: 'SLACK', url: HOOK });
    expect((await deliverExternal(db, id, attempt())).outcome).toBe('failed');
    expect(row.status).toBe('FAILED');
    expect(state.requests).toHaveLength(0);
  });

  it('a name that resolves to an internal address is refused after DNS, for a webhook and for Slack', async () => {
    for (const channel of ['WEBHOOK', 'SLACK'] as const) {
      const { db, row, id } = world({ channel });
      state.dnsAnswer = [{ address: '10.1.2.3', family: 4 }];
      const result = await deliverExternal(db, id, attempt());
      expect(result).toMatchObject({
        outcome: 'failed',
        code: 'DESTINATION_NOT_ALLOWED',
      });
      expect(row.status).toBe('FAILED');
      expect(state.requests).toHaveLength(0);
    }
  });

  it('a name with one internal address among public ones is refused', async () => {
    const { db, row, id } = world({ channel: 'WEBHOOK' });
    state.dnsAnswer = [
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.1.1', family: 4 },
    ];
    expect((await deliverExternal(db, id, attempt())).outcome).toBe('failed');
    expect(row.status).toBe('FAILED');
    expect(state.requests).toHaveLength(0);
  });
});

describe('the setting is read again at send time', () => {
  it('a switched-off setting is FAILED, nothing is sent', async () => {
    const { db, row, id } = world({ settingOn: false });
    expect(await deliverExternal(db, id, attempt())).toMatchObject({
      outcome: 'failed',
      code: 'CHANNEL_NOT_ENABLED',
    });
    expect(row.status).toBe('FAILED');
    expect(state.requests).toHaveLength(0);
  });

  it('a URL that changed since the row was made is FAILED (the row was made for another address)', async () => {
    const { db, row, id } = world({
      rowUrl: 'https://hooks.slack.com/services/T000/B000/OLDOLD',
    });
    expect(await deliverExternal(db, id, attempt())).toMatchObject({
      outcome: 'failed',
      code: 'DESTINATION_CHANGED',
    });
    expect(row.status).toBe('FAILED');
    expect(state.requests).toHaveLength(0);
  });

  it('a body that is not the strict version 1 is FAILED', async () => {
    for (const bad of [
      'not json',
      JSON.stringify({ v: 2 }),
      JSON.stringify({ ...JSON.parse(content), extra: 1 }),
    ]) {
      const { db, row, id } = world({ content: bad });
      expect(await deliverExternal(db, id, attempt())).toMatchObject({
        outcome: 'failed',
        code: 'INVALID_CONTENT',
      });
      expect(row.status).toBe('FAILED');
    }
    expect(state.requests).toHaveLength(0);
  });
});

describe('24 hours', () => {
  it('a row older than 24 hours is FAILED (EXPIRED) and not sent', async () => {
    const { db, row, id } = world({ age: 24 * HOUR + 1 });
    expect(await deliverExternal(db, id, attempt())).toEqual({
      outcome: 'failed',
      code: 'EXPIRED',
    });
    expect(row).toMatchObject({ status: 'FAILED', errorMessage: 'EXPIRED' });
    expect(state.requests).toHaveLength(0);
  });

  it('a row of exactly 24 hours is still sent', async () => {
    const { db, id } = world({ age: 24 * HOUR });
    expect((await deliverExternal(db, id, attempt())).outcome).toBe(
      'delivered'
    );
  });

  it('the sweep fails the old rows and queues the waiting ones, and only touches outbox rows', async () => {
    const old = world({ age: 25 * HOUR });
    const waiting = world({ age: 5 * 60_000 });
    const fresh = world({ age: 1000 });
    // one database with the three rows
    const rows = [old.row, waiting.row, fresh.row];
    const db = {
      notificationLog: {
        updateMany: vi.fn(
          async ({ where, data }: { where: any; data: any }) => {
            const hit = rows.filter(
              r =>
                r.id.startsWith(where.id.startsWith) &&
                r.status === where.status &&
                r.createdAt < where.createdAt.lt
            );
            hit.forEach(r => Object.assign(r, data));
            return { count: hit.length };
          }
        ),
        findMany: vi.fn(async ({ where }: { where: any }) =>
          rows
            .filter(
              r =>
                r.id.startsWith(where.id.startsWith) &&
                r.status === where.status &&
                r.createdAt < where.createdAt.lt
            )
            .map(r => ({ id: r.id }))
        ),
        aggregate: vi.fn(async () => ({
          _count: { _all: 1 },
          _min: { createdAt: T0 },
        })),
      },
    };
    const q = { addBulk: vi.fn(async () => []) };
    const result = await sweepExternal(db as never, q as never, T0);
    expect(result).toEqual({ expired: 1, queued: 1 });
    expect(old.row).toMatchObject({
      status: 'FAILED',
      errorMessage: 'EXPIRED',
    });
    expect(waiting.row.status).toBe('PENDING');
    const jobs = (
      q.addBulk.mock.calls[0] as unknown as [Array<{ data: { logId: string } }>]
    )[0];
    expect(jobs.map(j => j.data.logId)).toEqual([waiting.row.id]);
    const where = db.notificationLog.updateMany.mock.calls[0]![0].where;
    expect(where.id).toEqual({ startsWith: 'ext-' });
  });

  it('a queue that is down does not stop the sweep', async () => {
    const w = world({ age: 5 * 60_000 });
    const db = {
      notificationLog: {
        updateMany: async () => ({ count: 0 }),
        findMany: async () => [{ id: w.id }],
        aggregate: async () => ({
          _count: { _all: 1 },
          _min: { createdAt: T0 },
        }),
      },
    };
    const q = {
      addBulk: vi.fn(async () => {
        throw new Error('down');
      }),
    };
    await expect(sweepExternal(db as never, q as never, T0)).resolves.toEqual({
      expired: 0,
      queued: 0,
    });
  });
});

describe('classifyExternalFailure', () => {
  it('reads the status of a Slack response that was seen, not the shape of the library error', () => {
    // an error that says nothing useful, as a library that renamed its fields would throw
    const opaque = Object.assign(new Error('boom'), {
      code: 'renamed',
      statusCode: 200,
    });
    expect(classifyExternalFailure(opaque, 503)).toEqual({
      retry: true,
      code: 'DESTINATION_UNAVAILABLE',
    });
    expect(classifyExternalFailure(opaque, 429)).toEqual({
      retry: true,
      code: 'DESTINATION_RATE_LIMITED',
    });
    expect(classifyExternalFailure(opaque, 408).retry).toBe(true);
    expect(classifyExternalFailure(opaque, 404)).toEqual({
      retry: false,
      code: 'DESTINATION_REJECTED',
    });
    expect(classifyExternalFailure(opaque, 400).retry).toBe(false);
  });

  it('with no response seen, a network error is retried and a refused address is not', () => {
    expect(classifyExternalFailure(new Error('x'), null).retry).toBe(true);
    expect(classifyExternalFailure(new DestinationError(null)).retry).toBe(
      true
    );
    expect(classifyExternalFailure(new DestinationError(500)).retry).toBe(true);
    expect(classifyExternalFailure(new DestinationError(404)).retry).toBe(
      false
    );
    expect(
      classifyExternalFailure(new UnsafeOutboundUrlError('private')).retry
    ).toBe(false);
    expect(
      classifyExternalFailure(new SendConfigError('WEBHOOK_URL_IS_SLACK')).retry
    ).toBe(false);
  });

  it('a 2xx response that was seen does not decide (the error does)', () => {
    expect(
      classifyExternalFailure(new UnsafeOutboundUrlError('x'), 200).retry
    ).toBe(false);
  });
});

describe('a name that did not resolve is temporary', () => {
  const lookups: Array<
    [string, () => Array<{ address: string; family: number }> | never]
  > = [
    [
      'rejects',
      () => {
        throw new Error('ENOTFOUND');
      },
    ],
    ['answers nothing', () => []],
  ];
  it.each(['WEBHOOK', 'SLACK'] as const)(
    '%s: a lookup that fails or is empty is retried',
    async channel => {
      for (const [, answer] of lookups) {
        const { db, row, id } = world({ channel });
        const dns = await import('node:dns/promises');
        vi.mocked(dns.lookup).mockImplementationOnce((async () =>
          answer()) as never);
        const result = await deliverExternal(db, id, attempt());
        expect(result).toEqual({
          outcome: 'retry',
          code: 'DESTINATION_UNAVAILABLE',
        });
        expect(row.status).toBe('PENDING');
        expect(state.requests).toHaveLength(0);
      }
    }
  );

  it('a refused address is still permanent, and the classification reads the code of the error', () => {
    expect(
      classifyExternalFailure(new UnsafeOutboundUrlError('dns-failure'))
    ).toEqual({
      retry: true,
      code: 'DESTINATION_UNAVAILABLE',
    });
    // the Slack library wraps what its fetch threw
    const wrapped = Object.assign(new Error('wrapped'), {
      code: 'slack_webhook_request_error',
      original: new UnsafeOutboundUrlError('dns-failure'),
    });
    expect(classifyExternalFailure(wrapped, null).retry).toBe(true);
    for (const code of ['blocked-address', 'invalid-url', 'host-not-allowed'])
      expect(
        classifyExternalFailure(new UnsafeOutboundUrlError(code))
      ).toMatchObject({ retry: false });
  });
});

describe('a row that is no longer PENDING when it is written', () => {
  it('a delivery that finds the row closed meanwhile is skipped and not counted', async () => {
    const { db, row, id } = world({});
    state.respond = () => {
      row.status = 'FAILED'; // closed by another process during the send
      row.errorMessage = 'EXPIRED';
      return { status: 200, body: Buffer.from('ok') };
    };
    const before = await counter('slack', 'delivered');
    expect(await deliverExternal(db, id, attempt())).toEqual({
      outcome: 'skipped',
      reason: 'not-pending',
    });
    expect(row).toMatchObject({
      status: 'FAILED',
      errorMessage: 'EXPIRED',
      attempts: 0,
    });
    expect(await counter('slack', 'delivered')).toBe(before);
  });

  it('a temporary failure on a row closed meanwhile is skipped and not counted', async () => {
    const { db, row, id } = world({});
    state.respond = () => {
      row.status = 'DELIVERED';
      return { status: 503, body: null };
    };
    const before = await counter('slack', 'retry');
    expect(await deliverExternal(db, id, attempt())).toEqual({
      outcome: 'skipped',
      reason: 'not-pending',
    });
    expect(row.status).toBe('DELIVERED');
    expect(await counter('slack', 'retry')).toBe(before);
  });

  it('a permanent failure on a row closed meanwhile is skipped and not counted', async () => {
    const { db, row, id } = world({});
    state.respond = () => {
      row.status = 'DELIVERED';
      return { status: 404, body: null };
    };
    const before = await counter('slack', 'failed');
    expect((await deliverExternal(db, id, attempt())).outcome).toBe('skipped');
    expect(await counter('slack', 'failed')).toBe(before);
  });

  it('every write asks for a PENDING row', async () => {
    const { db, id } = world({});
    await deliverExternal(db, id, attempt());
    const calls = (
      db as never as {
        notificationLog: { updateMany: ReturnType<typeof vi.fn> };
      }
    ).notificationLog.updateMany.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const [arg] of calls)
      expect(arg.where).toMatchObject({ status: 'PENDING' });
  });
});

describe('what is checked at send time', () => {
  it('a person who was deleted since the row was made is not sent to (FAILED)', async () => {
    const { db, row, id } = world({ userDeleted: true });
    expect(await deliverExternal(db, id, attempt())).toMatchObject({
      outcome: 'failed',
      code: 'CHANNEL_NOT_ENABLED',
    });
    expect(row.status).toBe('FAILED');
    expect(state.requests).toHaveLength(0);
  });

  it('a row whose setting is gone is skipped, warned about and counted as failed', async () => {
    const { db } = world({});
    const warn = vi.mocked(logger.warn);
    warn.mockClear();
    const before = await counter('other', 'failed');
    expect(await deliverExternal(db, 'ext-gone', attempt())).toEqual({
      outcome: 'skipped',
      reason: 'missing',
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/https?:/);
    expect(await counter('other', 'failed')).toBe(before + 1);
  });

  it('the webhook body carries the createdAt of the row, not the time of the send', async () => {
    const { db, id } = world({ channel: 'WEBHOOK', age: 2 * HOUR });
    await deliverExternal(db, id, attempt());
    expect(JSON.parse(state.bodies[0]!).createdAt).toBe(
      new Date(T0.getTime() - 2 * HOUR).toISOString()
    );
  });
});

/** A database of many rows that answers the sweep's queries (keyset, take, where) like Postgres would */
function manyRows(count: number, ageMs: number, now = T0) {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `ext-${String(i).padStart(5, '0')}`,
    status: 'PENDING',
    errorMessage: null as string | null,
    // the same createdAt for some rows: the keyset must break the tie by id
    createdAt: new Date(now.getTime() - ageMs - Math.floor(i / 3) * 1000),
  }));
  const matches = (r: (typeof rows)[number], where: any) => {
    if (where.id?.startsWith && !r.id.startsWith(where.id.startsWith))
      return false;
    if (where.status && r.status !== where.status) return false;
    if (where.createdAt?.lt && !(r.createdAt < where.createdAt.lt))
      return false;
    if (where.OR)
      return where.OR.some((c: any) =>
        c.createdAt?.gt
          ? r.createdAt > c.createdAt.gt
          : r.createdAt.getTime() === c.createdAt.getTime() && r.id > c.id.gt
      );
    return true;
  };
  const db = {
    notificationLog: {
      updateMany: vi.fn(async ({ where, data }: any) => {
        const hit = rows.filter(r => matches(r, where));
        hit.forEach(r => Object.assign(r, data));
        return { count: hit.length };
      }),
      findMany: vi.fn(async ({ where, orderBy, take }: any) => {
        expect(orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
        return rows
          .filter(r => matches(r, where))
          .sort(
            (a, b) =>
              a.createdAt.getTime() - b.createdAt.getTime() ||
              (a.id < b.id ? -1 : 1)
          )
          .slice(0, take)
          .map(({ id, createdAt }) => ({ id, createdAt }));
      }),
      aggregate: vi.fn(async () => ({
        _count: { _all: 0 },
        _min: { createdAt: null },
      })),
    },
  };
  return { db: db as never, rows };
}

/** A queue that ignores an id that already has a job, as BullMQ does for a `jobId` that exists */
function jobQueue() {
  const jobs = new Set<string>();
  const added: string[] = [];
  const queue = {
    addBulk: vi.fn(async (list: Array<{ opts: { jobId: string } }>) => {
      for (const { opts } of list)
        if (!jobs.has(opts.jobId)) {
          jobs.add(opts.jobId);
          added.push(opts.jobId);
        }
      return [];
    }),
  };
  return { queue: queue as never, jobs, added };
}

describe('the sweep', () => {
  it('pages through every waiting row, with no cut at 200, and adds each job once', async () => {
    const { db } = manyRows(450, 5 * 60_000);
    const { queue, added } = jobQueue();
    const result = await sweepExternal(db, queue, T0, {});
    expect(result.queued).toBe(450);
    expect(new Set(added).size).toBe(450);
  });

  it('adds the job again for a row whose job failed out of its attempts and was removed', async () => {
    const { db, rows } = manyRows(2, 5 * 60_000);
    const { queue, jobs, added } = jobQueue();
    await sweepExternal(db, queue, T0, {});
    expect(added).toHaveLength(2);
    // a second sweep while the jobs exist: nothing new
    await sweepExternal(db, queue, T0, {});
    expect(added).toHaveLength(2);
    // the job of the first row used its attempts and failed: removeOnFail takes it out of the queue
    jobs.delete(rows[0]!.id);
    await sweepExternal(db, queue, T0, {});
    expect(added).toEqual([rows[0]!.id, rows[1]!.id, rows[0]!.id]);
  });

  it('stops at EXTERNAL_NOTIFY_SWEEP_MAX', async () => {
    const { db } = manyRows(10, 5 * 60_000);
    const { queue, added } = jobQueue();
    const result = await sweepExternal(db, queue, T0, {
      EXTERNAL_NOTIFY_SWEEP_MAX: '4',
    } as never);
    expect(result.queued).toBe(4);
    expect(added).toHaveLength(4);
  });

  it('leaves a row inside the grace alone', async () => {
    const { db } = manyRows(3, 10_000);
    const { queue, added } = jobQueue();
    expect((await sweepExternal(db, queue, T0, {})).queued).toBe(0);
    expect(added).toHaveLength(0);
  });

  it('counts the rows it expired once, as expired, not as failed on another channel', async () => {
    const { db } = manyRows(5, 25 * HOUR);
    const { queue } = jobQueue();
    const expired = await counter('other', 'expired');
    const failed = await counter('other', 'failed');
    const result = await sweepExternal(db, queue, T0, {});
    expect(result).toEqual({ expired: 5, queued: 0 });
    expect(await counter('other', 'expired')).toBe(expired + 5);
    expect(await counter('other', 'failed')).toBe(failed);
  });

  it('counts nothing when no row expired', async () => {
    const { db } = manyRows(2, 5 * 60_000);
    const before = await counter('other', 'expired');
    await sweepExternal(db, jobQueue().queue, T0, {});
    expect(await counter('other', 'expired')).toBe(before);
  });

  it('a delivery that finds a row past 24 hours counts it as expired on its own channel', async () => {
    const { db, id } = world({ age: 25 * HOUR });
    const before = await counter('slack', 'expired');
    await deliverExternal(db, id, attempt());
    expect(await counter('slack', 'expired')).toBe(before + 1);
  });
});

describe('preflight', () => {
  const base = () => {
    const { db: _db, row } = world({});
    void _db;
    return {
      ...row,
      setting: {
        isEnabled: true,
        settings: { webhookUrl: SLACK },
        user: { deletedAt: null },
      },
    };
  };
  it('says what a send would be, without any I/O', () => {
    const checked = preflight(base(), T0);
    expect(checked).toMatchObject({ ok: true, url: SLACK, channel: 'SLACK' });
  });
  it('refuses a channel that is not sent through', () => {
    expect(preflight({ ...base(), channel: 'EMAIL' }, T0)).toEqual({
      ok: false,
      code: 'CHANNEL_NOT_SUPPORTED',
    });
  });
});

describe('the sweep: the page, the pause and the attempts', () => {
  it('reads at most 200 rows a page, whatever the cap', async () => {
    const { db } = manyRows(450, 5 * 60_000);
    await sweepExternal(db, jobQueue().queue, T0, {
      EXTERNAL_NOTIFY_SWEEP_MAX: '100000',
    } as never);
    const takes = (
      db as never as { notificationLog: { findMany: ReturnType<typeof vi.fn> } }
    ).notificationLog.findMany.mock.calls.map(([arg]) => arg.take);
    expect(takes.length).toBeGreaterThanOrEqual(3);
    for (const take of takes) expect(take).toBeLessThanOrEqual(200);
  });

  it('still queues the rows while the producer is paused in this process (force)', async () => {
    // a queue that hung just now: the producer of this process leaves the work to the sweep
    const hung = { addBulk: () => new Promise<never>(() => undefined) };
    await expect(
      addExternalJobs(['ext-x'], hung as never, 5)
    ).rejects.toBeInstanceOf(QueueAddTimeout);
    expect(await addExternalJobs(['ext-x'], jobQueue().queue)).toBe(false);

    const { db } = manyRows(3, 5 * 60_000);
    const { queue, added } = jobQueue();
    const result = await sweepExternal(db, queue, T0, {});
    expect(result.queued).toBe(3);
    expect(added).toHaveLength(3);
  });

  it('counts an attempt on the rows it expires, as deliverExternal does for the ones it closes', async () => {
    const { db } = manyRows(2, 25 * HOUR);
    await sweepExternal(db, jobQueue().queue, T0, {});
    const [arg] = (
      db as never as {
        notificationLog: { updateMany: ReturnType<typeof vi.fn> };
      }
    ).notificationLog.updateMany.mock.calls[0]!;
    expect(arg.data).toMatchObject({
      status: 'FAILED',
      errorMessage: 'EXPIRED',
      attempts: { increment: 1 },
    });
  });

  it('a row that deliverExternal closes as expired has an attempt counted too', async () => {
    const { db, row, id } = world({ age: 25 * HOUR });
    await deliverExternal(db, id, attempt());
    expect(row).toMatchObject({
      status: 'FAILED',
      errorMessage: 'EXPIRED',
      attempts: 1,
    });
  });
});

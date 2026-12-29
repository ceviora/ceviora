// @vitest-environment node
/**
 * ADR-0031 section 4 (PR-B): the producer of the external notification outbox. A fake database that answers the way
 * Postgres would for the one query shape the producer uses (owners and admins only, enabled settings only).
 */
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildOutboxContent,
  destinationOf,
  enqueueExternalNotifications,
  normalizeDestinationUrl,
  outboxContentSchema,
  outboxRowId,
  planRows,
  type ExternalNotification,
} from '@/app/lib/notifications/external-outbox';
import { externalNotifyTotal } from '@/app/lib/notifications/external-metrics';
import { logger } from '@/app/lib/monitoring/logger';
import { FINDING_NOTIFICATION_TYPE } from '@/app/lib/notifications/user-notifications';

const ON = { EXTERNAL_NOTIFY_ENABLED: 'true' } as NodeJS.ProcessEnv;
const SLACK_A = 'https://hooks.slack.com/services/T000/B000/AAAAsecretAAAA';
const SLACK_B = 'https://hooks.slack.com/services/T000/B000/BBBBsecretBBBB';
const HOOK = 'https://hooks.example.com/ceviora?token=wh-secret-1234';

interface Member {
  teamId: string;
  role: string;
  leftAt: Date | null;
}
interface FakeSetting {
  id: string;
  channel: string;
  isEnabled: boolean;
  settings: unknown;
  user: { deletedAt: Date | null; members: Member[] };
}

const member = (role: string, teamId = 't1', leftAt: Date | null = null) => ({
  teamId,
  role,
  leftAt,
});
const setting = (
  id: string,
  channel: string,
  url: string | null,
  role = 'ADMIN',
  extra: Partial<FakeSetting> = {}
): FakeSetting => ({
  id,
  channel,
  isEnabled: true,
  settings: { [channel === 'SLACK' ? 'webhookUrl' : 'url']: url },
  user: { deletedAt: null, members: [member(role)] },
  ...extra,
});

function fakeDb(settings: FakeSetting[]) {
  const logs = new Map<string, Record<string, unknown>>();
  const findMany = vi.fn(async ({ where }: { where: Record<string, any> }) => {
    const some = where.user.teamMembers.some;
    return settings
      .filter(
        s =>
          where.channel.in.includes(s.channel) &&
          s.isEnabled === where.isEnabled &&
          s.user.deletedAt === where.user.deletedAt &&
          s.user.members.some(
            m =>
              m.teamId === some.teamId &&
              some.role.in.includes(m.role) &&
              m.leftAt === some.leftAt
          )
      )
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map(({ id, channel, settings: st }) => ({
        id,
        channel,
        settings: st,
      }));
  });
  const db = {
    notificationSetting: { findMany },
    notificationLog: {
      findMany: vi.fn(async ({ where }: { where: any }) =>
        [...logs.keys()]
          .filter(id => where.id.in.includes(id))
          .map(id => ({ id }))
      ),
      createMany: vi.fn(async ({ data }: { data: any[] }) => {
        let count = 0;
        for (const row of data)
          if (!logs.has(row.id)) {
            logs.set(row.id, row);
            count++;
          }
        return { count };
      }),
    },
  };
  return { db: db as never, logs, findMany };
}

const notification: ExternalNotification = {
  teamId: 't1',
  incidentKey: 'vendor-notice-n1',
  type: FINDING_NOTIFICATION_TYPE,
  severity: 'HIGH',
  title: 'Compromised dependency (web)',
  text: 'Found 1 compromised version.\n- left-pad@1.0.0 (MAL-1)',
  path: '/dashboard/projects/p1',
  data: { projectId: 'p1' },
};

const queue = () => ({ addBulk: vi.fn(async () => []) });

beforeEach(() => vi.restoreAllMocks());

describe('the row id', () => {
  it('is deterministic: the same incident, channel and URL give the same id', () => {
    const a = outboxRowId('k', 'SLACK', normalizeDestinationUrl(SLACK_A));
    expect(a).toBe(outboxRowId('k', 'SLACK', normalizeDestinationUrl(SLACK_A)));
    expect(a).toMatch(/^ext-[0-9a-f]{64}$/);
  });
  it('differs by incident, by channel and by URL', () => {
    const u = normalizeDestinationUrl(HOOK);
    const base = outboxRowId('k', 'WEBHOOK', u);
    expect(outboxRowId('k2', 'WEBHOOK', u)).not.toBe(base);
    expect(outboxRowId('k', 'SLACK', u)).not.toBe(base);
    expect(
      outboxRowId('k', 'WEBHOOK', normalizeDestinationUrl(`${HOOK}x`))
    ).not.toBe(base);
  });
  it('does not mix up fields that concatenate to the same text', () => {
    expect(outboxRowId('a', 'bc', 'u')).not.toBe(outboxRowId('ab', 'c', 'u'));
  });
  it('normalises spellings of one address (case of the host, trailing dot, default port, fragment)', () => {
    const plain = normalizeDestinationUrl('https://hooks.example.com/a?x=1');
    for (const spelling of [
      'https://HOOKS.Example.COM/a?x=1',
      'https://hooks.example.com./a?x=1',
      'https://hooks.example.com:443/a?x=1',
      'https://hooks.example.com/a?x=1#frag',
    ])
      expect(normalizeDestinationUrl(spelling)).toBe(plain);
  });
});

describe('destinationOf: the checks of a save, again', () => {
  it('accepts a Slack Incoming Webhook and a public https webhook', () => {
    expect(destinationOf('SLACK', { webhookUrl: SLACK_A })).toBe(SLACK_A);
    expect(destinationOf('WEBHOOK', { url: HOOK })).toBe(HOOK);
  });
  it.each([
    ['a private address', 'WEBHOOK', { url: 'https://10.0.0.1/x' }],
    [
      'the metadata address',
      'WEBHOOK',
      { url: 'https://169.254.169.254/latest' },
    ],
    ['localhost', 'WEBHOOK', { url: 'https://localhost/x' }],
    ['plain http', 'WEBHOOK', { url: 'http://hooks.example.com/x' }],
    [
      'credentials in the URL',
      'WEBHOOK',
      { url: 'https://u:p@hooks.example.com/x' },
    ],
    ['a webhook on Slack host', 'WEBHOOK', { url: SLACK_A }],
    [
      'a webhook on Slack host (trailing dot)',
      'WEBHOOK',
      { url: 'https://hooks.slack.com./services/T/B/X' },
    ],
    ['a Slack URL on another host', 'SLACK', { webhookUrl: HOOK }],
    [
      'a Slack URL outside /services/',
      'SLACK',
      { webhookUrl: 'https://hooks.slack.com/other' },
    ],
    ['no URL', 'SLACK', {}],
    ['a URL that is not a string', 'WEBHOOK', { url: 42 }],
    ['settings that are not an object', 'WEBHOOK', 'x'],
    ['a channel without a destination', 'EMAIL', { email: 'a@b.c' }],
  ])('refuses %s', (_name, channel, settings) => {
    expect(destinationOf(channel, settings)).toBeNull();
  });
});

describe('who is written to', () => {
  it('takes the active owners and admins of the team and not a member (the query and the rows)', async () => {
    const { db, logs, findMany } = fakeDb([
      setting('s-owner', 'SLACK', SLACK_A, 'OWNER'),
      setting('s-admin', 'WEBHOOK', HOOK, 'ADMIN'),
      setting('s-member', 'SLACK', SLACK_B, 'MEMBER'),
      setting('s-viewer', 'WEBHOOK', `${HOOK}2`, 'VIEWER'),
      setting('s-other-team', 'SLACK', `${SLACK_B}2`, 'ADMIN', {
        user: { deletedAt: null, members: [member('ADMIN', 't2')] },
      }),
      setting('s-left', 'SLACK', `${SLACK_B}3`, 'ADMIN', {
        user: { deletedAt: null, members: [member('ADMIN', 't1', new Date())] },
      }),
      setting('s-deleted-user', 'SLACK', `${SLACK_B}4`, 'ADMIN', {
        user: { deletedAt: new Date(), members: [member('ADMIN')] },
      }),
      setting('s-off', 'SLACK', `${SLACK_B}5`, 'ADMIN', { isEnabled: false }),
    ]);
    const result = await enqueueExternalNotifications(db, notification, {
      queue: queue(),
      env: ON,
    });
    expect(result).toEqual({ added: 2, existing: 0 });
    expect([...logs.values()].map(r => r['settingId']).sort()).toEqual([
      's-admin',
      's-owner',
    ]);
    expect(
      findMany.mock.calls[0]![0].where.user.teamMembers.some.role.in
    ).toEqual(['OWNER', 'ADMIN']);
  });

  it('is one row for two admins who saved the same URL (the first setting by id), and one per channel', async () => {
    const { db, logs } = fakeDb([
      setting('s-2', 'SLACK', SLACK_A),
      setting(
        's-1',
        'SLACK',
        SLACK_A.replace('hooks.slack.com', 'HOOKS.slack.com')
      ),
      setting('s-3', 'WEBHOOK', HOOK),
      setting('s-4', 'WEBHOOK', HOOK),
    ]);
    await enqueueExternalNotifications(db, notification, {
      queue: queue(),
      env: ON,
    });
    expect(logs.size).toBe(2);
    expect(
      [...logs.values()].map(r => [r['channel'], r['settingId']]).sort()
    ).toEqual([
      ['SLACK', 's-1'],
      ['WEBHOOK', 's-3'],
    ]);
  });

  it('skips a setting whose URL is refused and still writes the others', async () => {
    const { db, logs } = fakeDb([
      setting('s-1', 'WEBHOOK', 'https://10.0.0.1/x'),
      setting('s-2', 'WEBHOOK', SLACK_A),
      setting('s-3', 'SLACK', SLACK_A),
    ]);
    await enqueueExternalNotifications(db, notification, {
      queue: queue(),
      env: ON,
    });
    expect([...logs.values()].map(r => r['settingId'])).toEqual(['s-3']);
  });
});

describe('what is written', () => {
  it('a second run adds no row and no job', async () => {
    const { db, logs } = fakeDb([setting('s-1', 'SLACK', SLACK_A)]);
    const q = queue();
    const first = await enqueueExternalNotifications(db, notification, {
      queue: q,
      env: ON,
    });
    const second = await enqueueExternalNotifications(db, notification, {
      queue: q,
      env: ON,
    });
    expect(first).toEqual({ added: 1, existing: 0 });
    expect(second).toEqual({ added: 0, existing: 1 });
    expect(logs.size).toBe(1);
    expect(q.addBulk).toHaveBeenCalledTimes(1);
  });

  it('a different incident to the same URL is a new row', async () => {
    const { db, logs } = fakeDb([setting('s-1', 'SLACK', SLACK_A)]);
    await enqueueExternalNotifications(db, notification, {
      queue: queue(),
      env: ON,
    });
    await enqueueExternalNotifications(
      db,
      { ...notification, incidentKey: 'vendor-notice-n2' },
      { queue: queue(), env: ON }
    );
    expect(logs.size).toBe(2);
  });

  it('keeps the URL out of the row and out of the job; the recipient is masked', async () => {
    const { db, logs } = fakeDb([
      setting('s-1', 'SLACK', SLACK_A),
      setting('s-2', 'WEBHOOK', HOOK),
    ]);
    const q = queue();
    await enqueueExternalNotifications(db, notification, { queue: q, env: ON });
    const rows = JSON.stringify([...logs.values()]);
    const jobs = JSON.stringify(q.addBulk.mock.calls);
    for (const secret of [
      'AAAAsecretAAAA',
      'wh-secret-1234',
      'hooks.example.com/ceviora',
    ]) {
      expect(rows).not.toContain(secret);
      expect(jobs).not.toContain(secret);
    }
    const slack = [...logs.values()].find(r => r['channel'] === 'SLACK')!;
    expect(slack['recipient']).toBe('https://hooks.slack.com/services/…AAAA');
    // a job holds the row id and nothing else
    for (const [jobs_] of q.addBulk.mock.calls as unknown as Array<
      [Array<{ data: unknown; opts: { jobId: string } }>]
    >)
      for (const job of jobs_) {
        expect(Object.keys(job.data as object)).toEqual(['logId']);
        expect(job.opts.jobId).toBe((job.data as { logId: string }).logId);
      }
  });

  it('the row is PENDING with the strict version-1 body and the incident key', async () => {
    const { db, logs } = fakeDb([setting('s-1', 'SLACK', SLACK_A)]);
    await enqueueExternalNotifications(db, notification, {
      queue: queue(),
      env: ON,
    });
    const row = [...logs.values()][0]!;
    expect(row).toMatchObject({
      status: 'PENDING',
      attempts: 0,
      alertId: 'vendor-notice-n1',
      subject: notification.title,
    });
    expect(
      outboxContentSchema.parse(JSON.parse(row['content'] as string))
    ).toEqual({
      v: 1,
      type: FINDING_NOTIFICATION_TYPE,
      severity: 'HIGH',
      title: notification.title,
      text: notification.text,
      path: '/dashboard/projects/p1',
      data: { projectId: 'p1' },
    });
  });

  it('the body is strict: an extra key, another version or an unsafe link is not accepted', () => {
    const ok = buildOutboxContent(notification);
    expect(
      outboxContentSchema.safeParse({ ...ok, url: 'https://x' }).success
    ).toBe(false);
    expect(outboxContentSchema.safeParse({ ...ok, v: 2 }).success).toBe(false);
    expect(
      buildOutboxContent({ ...notification, path: '//evil.example' }).path
    ).toBeNull();
    expect(buildOutboxContent({ ...notification, path: null }).path).toBeNull();
  });

  it('cuts the title and the text to the in-app columns', () => {
    const content = buildOutboxContent({
      ...notification,
      title: 'x'.repeat(500),
      text: 'y'.repeat(5000),
    });
    expect(Array.from(content.title)).toHaveLength(300);
    expect(Array.from(content.text)).toHaveLength(2000);
  });
});

describe('the flag and failures', () => {
  it('does nothing, and asks the database nothing, unless the flag is exactly true', async () => {
    for (const env of [
      {},
      { EXTERNAL_NOTIFY_ENABLED: 'false' },
      { EXTERNAL_NOTIFY_ENABLED: '1' },
      { EXTERNAL_NOTIFY_ENABLED: '' },
    ]) {
      const { db, logs, findMany } = fakeDb([setting('s-1', 'SLACK', SLACK_A)]);
      const q = queue();
      const result = await enqueueExternalNotifications(db, notification, {
        queue: q,
        env: env as NodeJS.ProcessEnv,
      });
      expect(result).toEqual({ added: 0, existing: 0 });
      expect(findMany).not.toHaveBeenCalled();
      expect(logs.size).toBe(0);
      expect(q.addBulk).not.toHaveBeenCalled();
    }
  });

  it('is off by default (no env passed)', async () => {
    vi.stubEnv('EXTERNAL_NOTIFY_ENABLED', '');
    const { db, findMany } = fakeDb([setting('s-1', 'SLACK', SLACK_A)]);
    await enqueueExternalNotifications(db, notification, { queue: queue() });
    expect(findMany).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('keeps the rows and does not throw when the queue is down (the sweep queues them)', async () => {
    const { db, logs } = fakeDb([setting('s-1', 'SLACK', SLACK_A)]);
    const down = {
      addBulk: vi.fn(async () => {
        throw new Error('ECONNREFUSED redis');
      }),
    };
    const result = await enqueueExternalNotifications(db, notification, {
      queue: down as never,
      env: ON,
    });
    expect(result.added).toBe(1);
    expect(logs.size).toBe(1);
  });

  it('does not throw when the database fails', async () => {
    const db = {
      notificationSetting: {
        findMany: vi.fn(async () => {
          throw new Error('db down');
        }),
      },
      notificationLog: {},
    };
    await expect(
      enqueueExternalNotifications(db as never, notification, {
        queue: queue(),
        env: ON,
      })
    ).resolves.toEqual({ added: 0, existing: 0 });
  });
});

describe('planRows', () => {
  it('is the same plan whatever the order the settings are read in', () => {
    const a = setting('s-1', 'SLACK', SLACK_A);
    const b = setting('s-2', 'SLACK', SLACK_A);
    expect(planRows('k', [a, b])).toEqual(planRows('k', [b, a]));
    expect(planRows('k', [b, a])[0]!.settingId).toBe('s-1');
  });
});

describe('two producers at once, and a failure of the producer', () => {
  it('writes with skipDuplicates, and two producers that both saw no row end with one row each', async () => {
    const { db, logs } = fakeDb([setting('s-1', 'SLACK', SLACK_A)]);
    // both read "no such row" before either writes: the database's skipDuplicates keeps one
    (
      db as never as { notificationLog: { findMany: unknown } }
    ).notificationLog.findMany = vi.fn(async () => []);
    const [a, b] = await Promise.all([
      enqueueExternalNotifications(db, notification, {
        queue: queue(),
        env: ON,
      }),
      enqueueExternalNotifications(db, notification, {
        queue: queue(),
        env: ON,
      }),
    ]);
    expect(a.added).toBe(1);
    expect(b.added).toBe(1);
    expect(logs.size).toBe(1);
    const calls = (
      db as never as {
        notificationLog: { createMany: ReturnType<typeof vi.fn> };
      }
    ).notificationLog.createMany.mock.calls;
    for (const [arg] of calls) expect(arg.skipDuplicates).toBe(true);
  });

  it('a failure is logged with the ids of the incident and counted as producer_failed', async () => {
    const db = {
      notificationSetting: {
        findMany: vi.fn(async () => {
          throw new Error('db down');
        }),
      },
      notificationLog: {},
    };
    const count = async () =>
      (await externalNotifyTotal.get()).values.find(
        v =>
          v.labels['channel'] === 'other' &&
          v.labels['outcome'] === 'producer_failed'
      )?.value ?? 0;
    const before = await count();
    vi.mocked(logger.error).mockClear();
    await enqueueExternalNotifications(db as never, notification, {
      queue: queue(),
      env: ON,
    });
    expect(await count()).toBe(before + 1);
    const [message, context] = vi.mocked(logger.error).mock
      .calls[0]! as unknown as [string, { metadata: Record<string, unknown> }];
    expect(message).toMatch(/could not be added/);
    expect(context.metadata).toMatchObject({
      incidentKey: 'vendor-notice-n1',
      teamId: 't1',
    });
    expect(JSON.stringify(context)).not.toMatch(/https?:/);
  });
});

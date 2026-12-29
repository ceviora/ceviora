// @vitest-environment node
/**
 * Binding an installation through handleCallback: who may bind an organization's installation (an active admin whose
 * membership names the same organization; the installation's permissions play no part), and that the
 * personal-account rule is unchanged. A fake database stands in for the state row, the role and the binding write.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  handleCallback,
  knownPermissions,
  type WebClient,
} from '@/app/lib/github/install';
import { GithubWebError } from '@/app/lib/github/web-client';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const log = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: log,
  authLogger: log,
}));
vi.mock('@/app/lib/supply-chain/management', () => ({
  activeRole: vi.fn(async () => 'OWNER'),
  isManagerRole: () => true,
  isUniqueViolation: () => false,
  recordAudit: vi.fn(async () => undefined),
}));

const STATE = 's'.repeat(43);
const ORG_ID = 500;
const USER_ID = 7;
const NOW = new Date('2026-12-04T00:00:00Z');

function fakeDb() {
  const create = vi.fn(async (_args: { data: { permissions: unknown } }) => ({
    id: 'row-1',
  }));
  const tx = {
    githubInstallation: {
      findUnique: vi.fn(async () => null),
      create,
      update: vi.fn(),
    },
    githubRepository: { count: vi.fn(async () => 0) },
  };
  const db = {
    githubInstallState: {
      updateManyAndReturn: vi.fn(async () => [{ teamId: 'team-1' }]),
      findFirst: vi.fn(async () => ({ teamId: 'team-1' })),
    },
    $transaction: vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
  };
  return { db: db as unknown as PrismaClient, create };
}

type Membership = Awaited<ReturnType<WebClient['getOrgMembership']>>;

function clientWith(opts: {
  account: { id: number; login: string; type: string };
  permissions?: Record<string, string>;
  membership?: Membership;
}) {
  const getOrgMembership = vi.fn(async () => opts.membership ?? null);
  const client: WebClient = {
    exchangeCode: vi.fn(async () => 'user-token'),
    getAuthenticatedUserId: vi.fn(async () => USER_ID),
    listUserInstallations: vi.fn(async () => [
      {
        id: 42,
        account: opts.account,
        repository_selection: 'all' as const,
        permissions: opts.permissions ?? {},
        suspended_at: null,
      },
    ]),
    getOrgMembership,
    revokeUserGrant: vi.fn(async () => undefined),
  };
  return { client, getOrgMembership };
}

const org = { id: ORG_ID, login: 'acme', type: 'Organization' };
const MEMBERS_READ = { members: 'read', metadata: 'read' };
const membership = (over: Record<string, unknown> = {}) => ({
  state: 'active',
  role: 'admin',
  organization: { id: ORG_ID },
  ...over,
});

async function run(client: WebClient, db: PrismaClient) {
  return handleCallback(
    db,
    client,
    {
      userId: 'u-1',
      state: STATE,
      code: 'code',
      target: { flow: 'install', installationId: '42' },
      cookieState: STATE,
    },
    { userId: 'u-1' } as never,
    NOW
  );
}

describe('an organization installation', () => {
  it('binds for an active admin of the same organization when Members is read', async () => {
    const { db, create } = fakeDb();
    const { client, getOrgMembership } = clientWith({
      account: org,
      permissions: MEMBERS_READ,
      membership: membership(),
    });
    await expect(run(client, db)).resolves.toMatchObject({
      code: 'connected',
      teamId: 'team-1',
    });
    expect(getOrgMembership).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0].data.permissions).toEqual({
      members: 'read',
      metadata: 'read',
    });
  });

  it.each([
    ['a member', membership({ role: 'member' })],
    ['a billing manager', membership({ role: 'billing_manager' })],
    ['a pending membership', membership({ state: 'pending' })],
    [
      'another organization id',
      membership({ organization: { id: ORG_ID + 1 } }),
    ],
    ['a refused membership (null)', null],
  ])('does not bind for %s', async (_name, m) => {
    const { db, create } = fakeDb();
    const { client } = clientWith({
      account: org,
      permissions: MEMBERS_READ,
      membership: m as Membership,
    });
    await expect(run(client, db)).resolves.toMatchObject({
      code: 'not-authorized',
    });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ['no permissions', {}],
    ['members write only', { members: 'write' }],
    ['members read', MEMBERS_READ],
  ])(
    'does not read installation permissions: a refused membership is not-authorized (%j)',
    async (_name, permissions) => {
      const { db, create } = fakeDb();
      const { client, getOrgMembership } = clientWith({
        account: org,
        permissions,
        membership: null,
      });
      await expect(run(client, db)).resolves.toMatchObject({
        code: 'not-authorized',
        teamId: 'team-1',
      });
      expect(getOrgMembership).toHaveBeenCalledTimes(1);
      expect(create).not.toHaveBeenCalled();
    }
  );

  it('binds an active admin whatever the installation permissions say: the membership alone authorizes', async () => {
    const { db, create } = fakeDb();
    const { client } = clientWith({
      account: org,
      permissions: {},
      membership: membership(),
    });
    await expect(run(client, db)).resolves.toMatchObject({
      code: 'connected',
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('keeps a GitHub failure as github-unavailable', async () => {
    const { db, create } = fakeDb();
    const { client, getOrgMembership } = clientWith({ account: org });
    getOrgMembership.mockRejectedValueOnce(new GithubWebError('http', 500));
    await expect(run(client, db)).resolves.toMatchObject({
      code: 'github-unavailable',
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps members among the stored permission keys', () => {
    expect(
      knownPermissions({ members: 'read', secrets: 'read', metadata: 'read' })
    ).toEqual({ members: 'read', metadata: 'read' });
  });
});

describe('a personal account', () => {
  it.each([[{}], [MEMBERS_READ]])(
    'binds when the account id is the user id, whatever Members is (%j)',
    async permissions => {
      const { db } = fakeDb();
      const { client, getOrgMembership } = clientWith({
        account: { id: USER_ID, login: 'me', type: 'User' },
        permissions,
      });
      await expect(run(client, db)).resolves.toMatchObject({
        code: 'connected',
      });
      expect(getOrgMembership).not.toHaveBeenCalled();
    }
  );

  it.each([[{}], [MEMBERS_READ]])(
    'does not bind when the account id differs (%j)',
    async permissions => {
      const { db, create } = fakeDb();
      const { client } = clientWith({
        account: { id: USER_ID + 1, login: 'other', type: 'User' },
        permissions,
      });
      await expect(run(client, db)).resolves.toMatchObject({
        code: 'not-authorized',
      });
      expect(create).not.toHaveBeenCalled();
    }
  );
});

describe('the server log of a refusal', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['none', null, {}],
    ['role', membership({ role: 'member' }), MEMBERS_READ],
    ['state', membership({ state: 'pending' }), MEMBERS_READ],
    [
      'org-mismatch',
      membership({ organization: { id: ORG_ID + 1 } }),
      MEMBERS_READ,
    ],
  ])('logs one info line for %s, without names', async (reason, m, perms) => {
    const { db } = fakeDb();
    const { client } = clientWith({
      account: org,
      permissions: perms,
      membership: m as Membership,
    });
    await run(client, db);
    expect(log.info).toHaveBeenCalledTimes(1);
    const [, fields] = log.info.mock.calls[0]!;
    expect(fields).toEqual({
      userId: 'u-1',
      accountType: 'Organization',
      reason,
      membersPermission: perms === MEMBERS_READ,
    });
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('acme');
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('user-token');
  });

  it('logs reason account for a personal account that is somebody else, with no membership asked', async () => {
    const { db } = fakeDb();
    const { client, getOrgMembership } = clientWith({
      account: { id: USER_ID + 1, login: 'other', type: 'User' },
      permissions: {},
    });
    await run(client, db);
    expect(getOrgMembership).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0]![1]).toEqual({
      userId: 'u-1',
      accountType: 'User',
      reason: 'account',
      membersPermission: false,
    });
  });

  it('logs nothing when the installation is bound', async () => {
    const { db } = fakeDb();
    const { client } = clientWith({
      account: org,
      permissions: MEMBERS_READ,
      membership: membership(),
    });
    await run(client, db);
    expect(log.info).not.toHaveBeenCalled();
  });
});

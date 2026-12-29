// @vitest-environment node
/**
 * GitHub App web side (ADR-0026 §2 / §3 / §4, PR-2B) against a real PostgreSQL: starting an install, the callback's
 * binding rules, the webhook, and the connection / repository API. GitHub is a mocked `fetch` (nothing leaves the
 * machine); the routes, the authorization and the database are the real ones.
 *
 *   createdb on a throwaway server, then
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-install.db.test.ts
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';
import { webhookInFlight } from '@/app/lib/github/webhook-capacity';

// No Redis here: the webhook's duplicate check then uses its in-process cache, and nothing touches a shared Redis
vi.mock('@/lib/config/redis.config', async importOriginal => ({
  ...(await importOriginal<object>()),
  createRedisClient: () => {
    throw new Error('no redis in this test');
  },
}));

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

const WEBHOOK_SECRET = 'whsec-current-0123456789abcdef0123456789';
const WEBHOOK_PREVIOUS = 'whsec-previous-0123456789abcdef012345678';
const CLIENT_ID = 'Iv1.testclientid';
const COOKIE = 'ceviora_gh_install_state';

describe.skipIf(!url)('GitHub App web side against PostgreSQL', () => {
  let db: PrismaClient;
  let start: { POST: Handler };
  let callback: { GET: Handler };
  let webhook: { POST: Handler };
  let installations: { GET: Handler };
  let repository: { PATCH: Handler };
  let project: { DELETE: Handler };

  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  let teamA: string;
  let teamB: string;
  // far from real GitHub ids and distinct per run
  const base = BigInt(8_000_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
  let seq = 0;
  const nextId = () => base + BigInt(++seq);

  // --- GitHub (mocked fetch) ------------------------------------------------------------------------------------
  interface GithubWorld {
    ghUserId: number;
    installations: {
      id: number;
      account: { id: number; login: string; type: string };
    }[];
    membership: { status: number; body?: unknown };
    exchange?: { status: number; body: unknown };
  }
  let world: GithubWorld;
  let fetched: { method: string; url: string }[];
  let revoked: number;

  const installFixture = (i: GithubWorld['installations'][number]) => ({
    ...i,
    repository_selection: 'selected',
    permissions: { contents: 'read', metadata: 'read', actions: 'write' },
    suspended_at: null,
  });

  const mockFetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const target = String(input);
      const method = init?.method ?? 'GET';
      fetched.push({ method, url: target });
      if (init?.signal?.aborted)
        throw new DOMException('aborted', 'AbortError');
      const reply = (status: number, body?: unknown) =>
        new Response(body === undefined ? null : JSON.stringify(body), {
          status,
        });
      if (target === 'https://github.com/login/oauth/access_token')
        return world.exchange
          ? reply(world.exchange.status, world.exchange.body)
          : reply(200, { access_token: 'ghu_testtoken' });
      if (target === 'https://api.github.com/user')
        return reply(200, { id: world.ghUserId });
      if (target.startsWith('https://api.github.com/user/installations'))
        return reply(200, {
          total_count: world.installations.length,
          installations: world.installations.map(installFixture),
        });
      if (target.startsWith('https://api.github.com/user/memberships/orgs/'))
        return reply(world.membership.status, world.membership.body);
      if (
        method === 'DELETE' &&
        target === `https://api.github.com/applications/${CLIENT_ID}/grant`
      ) {
        revoked++;
        return reply(204);
      }
      throw new Error(`unexpected fetch ${method} ${target}`);
    }
  );

  // --- request helpers ------------------------------------------------------------------------------------------
  // the install start / callback and the webhook answer with redirects and 204s
  const call = callerFor(users, { allowEmptyBody: true });

  const startInstall = async (as: string, teamId: string) => {
    const r = await call(start.POST, 'POST', '/api/github/install/start', {
      as,
      body: { teamId },
    });
    const state =
      r.status === 200 ? new URL(r.body.url).searchParams.get('state')! : '';
    return { ...r, state };
  };

  const doCallback = (
    as: string | null,
    state: string,
    opts: {
      cookie?: string | null;
      installationId?: bigint | string;
      code?: string | null;
      queryState?: string;
    } = {}
  ) => {
    const q = new URLSearchParams();
    q.set('state', opts.queryState ?? state);
    if (opts.code !== null) q.set('code', opts.code ?? 'abcd1234');
    q.set('installation_id', String(opts.installationId ?? '1'));
    q.set('setup_action', 'install');
    const cookie = opts.cookie === undefined ? state : opts.cookie;
    return call(callback.GET, 'GET', `/api/github/install/callback?${q}`, {
      as,
      headers: cookie ? { cookie: `${COOKIE}=${cookie}` } : {},
    });
  };

  const codeOf = (r: { status: number; headers: Headers }) =>
    new URL(
      r.headers.get('location') ?? 'http://x/',
      'http://localhost'
    ).searchParams.get('github_install');

  const paramsOf = (r: { headers: Headers }) =>
    new URL(r.headers.get('location') ?? 'http://x/', 'http://localhost')
      .searchParams;

  /** A GitHub world where the user `ghUserId` owns / administers the installation `id`. */
  const worldFor = (
    id: bigint,
    kind: 'User' | 'Organization',
    over: Partial<GithubWorld> = {}
  ) => {
    const account = {
      id: 4242,
      login: kind === 'User' ? 'octocat' : 'octo-org',
      type: kind,
    };
    world = {
      ghUserId: 4242,
      installations: [{ id: Number(id), account }],
      membership: {
        status: 200,
        body: { state: 'active', role: 'admin', organization: { id: 4242 } },
      },
      ...over,
    };
  };

  const sign = (body: string, secret = WEBHOOK_SECRET) =>
    `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

  const deliver = (
    event: string,
    payload: unknown,
    options: {
      delivery?: string;
      signature?: string | null;
      secret?: string;
      headers?: Record<string, string>;
      raw?: string;
    } = {}
  ) => {
    const raw = options.raw ?? JSON.stringify(payload);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': options.delivery ?? randomBytes(16).toString('hex'),
      'x-ceviora-client-ip': '198.51.100.31',
      ...options.headers,
    };
    if (options.signature !== null)
      headers['x-hub-signature-256'] =
        options.signature ?? sign(raw, options.secret);
    return webhook.POST(
      new NextRequest('http://localhost:33000/api/github/webhook', {
        method: 'POST',
        headers,
        body: raw,
      }),
      {}
    );
  };

  const seedInstallation = async (
    teamId: string,
    extra: Record<string, unknown> = {}
  ) => {
    const id = nextId();
    const row = await db.githubInstallation.create({
      data: {
        githubInstallationId: id,
        teamId,
        githubAccountId: 4242n,
        accountLogin: 'octo-org',
        accountType: 'Organization',
        repositorySelection: 'selected',
        permissions: { contents: 'read' },
        ...extra,
      },
    });
    return { id, row };
  };
  const seedRepo = (
    installationId: string,
    ghId: bigint,
    extra: Record<string, unknown> = {}
  ) =>
    db.githubRepository.create({
      data: {
        installationId,
        githubRepositoryId: ghId,
        fullName: 'octo-org/app',
        private: true,
        defaultBranch: 'main',
        ...extra,
      },
    });

  const auditActions = async (userId: string) =>
    (
      await db.auditLog.findMany({
        where: { userId, action: { startsWith: 'github.' } },
        orderBy: { createdAt: 'asc' },
      })
    ).map(a => a.action);

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    process.env['GITHUB_APP_SLUG'] = 'ceviora-dev';
    process.env['GITHUB_APP_CLIENT_ID'] = CLIENT_ID;
    process.env['GITHUB_APP_CLIENT_SECRET'] = 'client-secret-0123456789';
    process.env['GITHUB_APP_WEBHOOK_SECRET'] = WEBHOOK_SECRET;
    process.env['GITHUB_APP_WEBHOOK_SECRET_PREVIOUS'] = WEBHOOK_PREVIOUS;
    vi.stubGlobal('fetch', mockFetch);
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });

    teamA = (
      await db.team.create({
        data: { name: `gh-a-${stamp}`, slug: `gh-a-${stamp}` },
      })
    ).id;
    teamB = (
      await db.team.create({
        data: { name: `gh-b-${stamp}`, slug: `gh-b-${stamp}` },
      })
    ).id;
    const member = async (
      name: string,
      team: string | null,
      role: 'OWNER' | 'ADMIN' | 'MEMBER'
    ) => {
      const user = await db.user.create({
        data: {
          email: `${name}-gh-${stamp}@example.test`,
          passwordHash: 'x',
          name,
        },
      });
      if (team)
        await db.teamMember.create({
          data: { userId: user.id, teamId: team, role },
        });
      users[name] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email: user.email, role: 'USER' }),
      };
    };
    await member('owner', teamA, 'OWNER');
    await member('admin', teamA, 'ADMIN');
    await member('member', teamA, 'MEMBER');
    await member('outsider', teamB, 'OWNER');
    await member('nobody', null, 'MEMBER');

    start = await import('@/app/api/github/install/start/route');
    callback = await import('@/app/api/github/install/callback/route');
    webhook = await import('@/app/api/github/webhook/route');
    installations = await import('@/app/api/github/installations/route');
    repository = await import('@/app/api/github/repositories/[id]/route');
    project = await import('@/app/api/supply-chain/projects/[id]/route');
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    if (!db) return;
    await db.auditLog.deleteMany({
      where: { userId: { in: Object.values(users).map(u => u.id) } },
    });
    await db.team.deleteMany({ where: { id: { in: [teamA, teamB] } } });
    await db.user.deleteMany({
      where: { email: { endsWith: `-gh-${stamp}@example.test` } },
    });
    await db.$disconnect();
  });

  beforeEach(() => {
    fetched = [];
    revoked = 0;
    mockFetch.mockClear();
    worldFor(1n, 'User');
  });
  afterEach(async () => {
    await db.githubRepository.deleteMany({
      where: { installation: { teamId: { in: [teamA, teamB] } } },
    });
    await db.githubInstallation.deleteMany({
      where: { teamId: { in: [teamA, teamB] } },
    });
    await db.githubInstallState.deleteMany({
      where: { teamId: { in: [teamA, teamB] } },
    });
    await db.auditLog.deleteMany({
      where: {
        userId: { in: Object.values(users).map(u => u.id) },
        action: { startsWith: 'github.' },
      },
    });
    await db.teamMember.updateMany({
      where: { userId: users['admin']!.id },
      data: { role: 'ADMIN', leftAt: null },
    });
  });

  // ==============================================================================================================
  describe('POST /api/github/install/start', () => {
    it('401 without a session', async () => {
      const r = await call(start.POST, 'POST', '/api/github/install/start', {
        body: { teamId: teamA },
      });
      expect(r.status).toBe(401);
    });

    it('403 for a MEMBER, 404 for another team and a non-member, 400 for a bad body', async () => {
      expect((await startInstall('member', teamA)).status).toBe(403);
      expect((await startInstall('outsider', teamA)).status).toBe(404);
      expect((await startInstall('nobody', teamA)).status).toBe(404);
      const bad = await call(start.POST, 'POST', '/api/github/install/start', {
        as: 'owner',
        body: { teamId: 'nope' },
      });
      expect(bad.status).toBe(400);
      const extra = await call(
        start.POST,
        'POST',
        '/api/github/install/start',
        { as: 'owner', body: { teamId: teamA, x: 1 } }
      );
      expect(extra.status).toBe(400);
      expect(
        await db.githubInstallState.count({ where: { teamId: teamA } })
      ).toBe(0);
    });

    it('refuses a cookie session from another origin (CSRF)', async () => {
      const r = await call(start.POST, 'POST', '/api/github/install/start', {
        body: { teamId: teamA },
        headers: {
          cookie: `access_token=${users['owner']!.jwt}`,
          'sec-fetch-site': 'cross-site',
        },
      });
      expect(r.status).toBe(403);
      expect(
        await db.githubInstallState.count({ where: { teamId: teamA } })
      ).toBe(0);
    });

    it('accepts the cookie session from the same origin', async () => {
      const r = await call(start.POST, 'POST', '/api/github/install/start', {
        body: { teamId: teamA },
        headers: {
          cookie: `access_token=${users['owner']!.jwt}`,
          'sec-fetch-site': 'same-origin',
        },
      });
      expect(r.status).toBe(200);
    });

    it('stores only the hash, sets an HttpOnly Lax cookie and returns the GitHub URL', async () => {
      const r = await startInstall('admin', teamA);
      expect(r.status).toBe(200);
      const target = new URL(r.body.url);
      expect(`${target.origin}${target.pathname}`).toBe(
        'https://github.com/apps/ceviora-dev/installations/new'
      );
      expect(r.state.length).toBeGreaterThanOrEqual(43); // 256 bits in base64url
      const rows = await db.githubInstallState.findMany({
        where: { teamId: teamA },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.stateHash).toBe(
        createHash('sha256').update(r.state).digest('hex')
      );
      expect(rows[0]!.stateHash).not.toContain(r.state);
      expect(rows[0]!.userId).toBe(users['admin']!.id);
      const ttl = rows[0]!.expiresAt.getTime() - Date.now();
      expect(ttl).toBeGreaterThan(9 * 60_000);
      expect(ttl).toBeLessThanOrEqual(10 * 60_000);
      const cookie = r.headers.get('set-cookie')!;
      expect(cookie).toContain(`${COOKIE}=${r.state}`);
      expect(cookie.toLowerCase()).toContain('httponly');
      expect(cookie.toLowerCase()).toContain('samesite=lax');
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(await auditActions(users['admin']!.id)).toEqual([
        'github.install.start',
      ]);
    });

    it('uses a __Host- cookie in production, and clears it with the same attributes', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      try {
        const r = await startInstall('owner', teamA);
        const set = r.headers.get('set-cookie')!;
        expect(set).toContain('__Host-ceviora_gh_install_state=');
        expect(set).toContain('Path=/;');
        expect(set).toMatch(/;\s*Secure/i);
        expect(set).toMatch(/HttpOnly/i);
        expect(set).toMatch(/SameSite=lax/i);
        expect(set).not.toMatch(/Domain=/i);
        const cleared = await doCallback(null, r.state);
        const clear = cleared.headers.get('set-cookie')!;
        expect(clear).toContain('__Host-ceviora_gh_install_state=;');
        expect(clear).toContain('Path=/;');
        expect(clear).toMatch(/;\s*Secure/i);
        expect(clear).toMatch(/Max-Age=0/i);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('503 when the OAuth client is missing', async () => {
      const saved = process.env['GITHUB_APP_CLIENT_SECRET'];
      delete process.env['GITHUB_APP_CLIENT_SECRET'];
      try {
        const r = await startInstall('owner', teamA);
        expect(r.status).toBe(503);
        expect(r.body.code).toBe('NOT_CONFIGURED');
        expect(
          await db.githubInstallState.count({ where: { teamId: teamA } })
        ).toBe(0);
      } finally {
        process.env['GITHUB_APP_CLIENT_SECRET'] = saved;
      }
    });

    it('503 when the App is not configured', async () => {
      const saved = process.env['GITHUB_APP_SLUG'];
      delete process.env['GITHUB_APP_SLUG'];
      try {
        expect((await startInstall('owner', teamA)).status).toBe(503);
      } finally {
        process.env['GITHUB_APP_SLUG'] = saved;
      }
    });
  });

  // ==============================================================================================================
  describe('GET /api/github/install/callback', () => {
    const bindable = async (
      as = 'owner',
      team = teamA,
      kind: 'User' | 'Organization' = 'User',
      over: Partial<GithubWorld> = {}
    ) => {
      const id = nextId();
      worldFor(id, kind, over);
      const s = await startInstall(as, team);
      return { id, state: s.state };
    };

    it('binds a User account whose GitHub id matches, revokes the user token, redirects without secrets', async () => {
      const { id, state } = await bindable();
      const r = await doCallback('owner', state, { installationId: id });
      expect(r.status).toBe(303);
      expect(codeOf(r)).toBe('connected');
      const location = r.headers.get('location')!;
      expect(
        location.startsWith('/dashboard/settings/github?github_install=')
      ).toBe(true);
      expect(location).not.toContain(state);
      expect(location).not.toContain('abcd1234');
      expect(r.headers.get('referrer-policy')).toBe('no-referrer');
      expect(r.headers.get('set-cookie')).toContain(`${COOKIE}=;`);
      const row = await db.githubInstallation.findUniqueOrThrow({
        where: { githubInstallationId: id },
      });
      expect(row.teamId).toBe(teamA);
      expect(row.boundById).toBe(users['owner']!.id);
      expect(row.boundGithubUserId).toBe(4242n);
      expect(row.repositoriesSyncRequestedAt).not.toBeNull();
      expect(row.permissions).toEqual({ contents: 'read', metadata: 'read' }); // unknown keys are dropped
      expect(revoked).toBe(1);
      const used = await db.githubInstallState.findFirstOrThrow({
        where: { teamId: teamA },
      });
      expect(used.usedAt).not.toBeNull();
      const actions = await auditActions(users['owner']!.id);
      expect(actions).toEqual([
        'github.install.start',
        'github.install.callback',
        'github.install.bind',
      ]);
      const audits = await db.auditLog.findMany({
        where: {
          userId: users['owner']!.id,
          action: { startsWith: 'github.' },
        },
      });
      const serialized = JSON.stringify(audits.map(a => a.details));
      expect(serialized).not.toContain('octocat');
      expect(serialized).not.toContain('octo-org');
      // GitHub was called only on the two fixed origins
      for (const f of fetched)
        expect(
          ['https://github.com/', 'https://api.github.com/'].some(o =>
            f.url.startsWith(o)
          )
        ).toBe(true);
    });

    it('binds an Organization when the user is an active admin', async () => {
      const { id, state } = await bindable('owner', teamA, 'Organization');
      const r = await doCallback('owner', state, { installationId: id });
      expect(codeOf(r)).toBe('connected');
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { githubInstallationId: id },
          })
        ).accountType
      ).toBe('Organization');
    });

    it('does not bind an Organization for a plain member, a pending admin, or a membership GitHub refuses', async () => {
      const cases: GithubWorld['membership'][] = [
        {
          status: 200,
          body: { state: 'active', role: 'member', organization: { id: 4242 } },
        },
        {
          status: 200,
          body: { state: 'pending', role: 'admin', organization: { id: 4242 } },
        },
        {
          status: 200,
          body: { state: 'active', role: 'admin', organization: { id: 999 } },
        },
        { status: 403 },
        { status: 404 },
      ];
      for (const membership of cases) {
        const { id, state } = await bindable('owner', teamA, 'Organization', {
          membership,
        });
        const r = await doCallback('owner', state, { installationId: id });
        expect(codeOf(r)).toBe('not-authorized');
        expect(
          await db.githubInstallation.count({
            where: { githubInstallationId: id },
          })
        ).toBe(0);
      }
      expect(revoked).toBe(cases.length);
    });

    it('does not bind a User account when the GitHub user is somebody else', async () => {
      const { id, state } = await bindable('owner', teamA, 'User', {
        ghUserId: 7,
      });
      const r = await doCallback('owner', state, { installationId: id });
      expect(codeOf(r)).toBe('not-authorized');
      expect(
        await db.githubInstallation.count({
          where: { githubInstallationId: id },
        })
      ).toBe(0);
    });

    it('does not trust installation_id: one that the user token does not list is refused', async () => {
      const { state } = await bindable();
      const victim = nextId(); // an installation of someone else
      const r = await doCallback('owner', state, { installationId: victim });
      expect(codeOf(r)).toBe('installation-not-found');
      expect(
        await db.githubInstallation.count({
          where: { githubInstallationId: victim },
        })
      ).toBe(0);
      expect(revoked).toBe(1);
    });

    it('303 to the login page without a session, and does not spend the state', async () => {
      const { id, state } = await bindable();
      const r = await doCallback(null, state, { installationId: id });
      expect(r.status).toBe(303);
      expect(r.headers.get('location')).toBe(
        '/login?next=%2Fdashboard%2Fsettings%2Fgithub%3Fgithub_install%3Dsession-expired'
      );
      expect(fetched).toHaveLength(0);
      expect(
        (
          await db.githubInstallState.findFirstOrThrow({
            where: { teamId: teamA },
          })
        ).usedAt
      ).toBeNull();
    });

    it("refuses another user's state and does not spend it", async () => {
      const { id, state } = await bindable('owner');
      const r = await doCallback('admin', state, { installationId: id });
      expect(codeOf(r)).toBe('state-invalid');
      expect(fetched).toHaveLength(0);
      // the owner can still use it
      expect(
        codeOf(await doCallback('owner', state, { installationId: id }))
      ).toBe('connected');
    });

    it('refuses when the cookie is missing or differs from the query', async () => {
      const { id, state } = await bindable();
      expect(
        codeOf(
          await doCallback('owner', state, { installationId: id, cookie: null })
        )
      ).toBe('state-invalid');
      const other = randomBytes(32).toString('base64url');
      expect(
        codeOf(
          await doCallback('owner', state, {
            installationId: id,
            cookie: other,
          })
        )
      ).toBe('state-invalid');
      expect(fetched).toHaveLength(0);
      expect(
        (
          await db.githubInstallState.findFirstOrThrow({
            where: { teamId: teamA },
          })
        ).usedAt
      ).toBeNull();
    });

    it('refuses an unknown, an expired and an already used state', async () => {
      const { id, state } = await bindable();
      const unknown = randomBytes(32).toString('base64url');
      expect(
        codeOf(await doCallback('owner', unknown, { installationId: id }))
      ).toBe('state-invalid');

      await db.githubInstallState.updateMany({
        where: { teamId: teamA },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      expect(
        codeOf(await doCallback('owner', state, { installationId: id }))
      ).toBe('state-invalid');

      const fresh = await bindable();
      expect(
        codeOf(
          await doCallback('owner', fresh.state, { installationId: fresh.id })
        )
      ).toBe('connected');
      expect(
        codeOf(
          await doCallback('owner', fresh.state, { installationId: fresh.id })
        )
      ).toBe('state-invalid'); // replay
    });

    it('lets exactly one of two concurrent callbacks with the same state through', async () => {
      const { id, state } = await bindable();
      const results = await Promise.all([
        doCallback('owner', state, { installationId: id }),
        doCallback('owner', state, { installationId: id }),
        doCallback('owner', state, { installationId: id }),
      ]);
      const codes = results.map(codeOf).sort();
      expect(codes).toEqual(['connected', 'state-invalid', 'state-invalid']);
      expect(
        await db.githubInstallation.count({
          where: { githubInstallationId: id },
        })
      ).toBe(1);
      expect(revoked).toBe(1);
    });

    it('sends back the team and the id of the installation row that was made, and nothing else', async () => {
      const { id, state } = await bindable();
      const r = await doCallback('owner', state, { installationId: id });
      const params = paramsOf(r);
      expect([...params.keys()].sort()).toEqual([
        'github_install',
        'installation',
        'team',
      ]);
      expect(params.get('team')).toBe(teamA);
      const row = await db.githubInstallation.findUniqueOrThrow({
        where: { githubInstallationId: id },
      });
      expect(params.get('installation')).toBe(row.id);
    });

    it('names the same installation row on a rebind in the same team', async () => {
      const first = await bindable();
      const a = paramsOf(
        await doCallback('owner', first.state, { installationId: first.id })
      );
      worldFor(first.id, 'User');
      const again = await startInstall('owner', teamA);
      const b = paramsOf(
        await doCallback('owner', again.state, { installationId: first.id })
      );
      expect(b.get('installation')).toBe(a.get('installation'));
    });

    it("returns the team of a state that is this user's even when it is spent or expired (and no installation)", async () => {
      const { id, state } = await bindable();
      await doCallback('owner', state, { installationId: id });
      const replay = paramsOf(
        await doCallback('owner', state, { installationId: id })
      );
      expect(replay.get('github_install')).toBe('state-invalid');
      expect(replay.get('team')).toBe(teamA);
      expect(replay.has('installation')).toBe(false);

      const late = await bindable();
      await db.githubInstallState.updateMany({
        where: {
          stateHash: createHash('sha256').update(late.state).digest('hex'),
        },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const expired = paramsOf(
        await doCallback('owner', late.state, { installationId: late.id })
      );
      expect(expired.get('github_install')).toBe('state-invalid');
      expect(expired.get('team')).toBe(teamA);
    });

    it("does not tell another user's team: a state that is not this user's returns no team", async () => {
      const { id, state } = await bindable('owner');
      const other = paramsOf(
        await doCallback('admin', state, { installationId: id })
      );
      expect(other.get('github_install')).toBe('state-invalid');
      expect(other.has('team')).toBe(false);
      const unknown = paramsOf(
        await doCallback('owner', randomBytes(32).toString('base64url'), {
          installationId: id,
        })
      );
      expect(unknown.has('team')).toBe(false);
    });

    it('returns the team with a refusal (forbidden, not-authorized, already-connected) but no installation', async () => {
      const m = await bindable('owner', teamA, 'User', { ghUserId: 999 });
      const refused = paramsOf(
        await doCallback('owner', m.state, { installationId: m.id })
      );
      expect(refused.get('github_install')).toBe('not-authorized');
      expect(refused.get('team')).toBe(teamA);
      expect(refused.has('installation')).toBe(false);
    });

    it('refuses with a malformed query', async () => {
      const { id, state } = await bindable();
      expect(
        codeOf(
          await doCallback('owner', state, { installationId: id, code: null })
        )
      ).toBe('invalid-request');
      expect(
        codeOf(await doCallback('owner', state, { installationId: 'abc' }))
      ).toBe('invalid-request');
      expect(
        codeOf(
          await doCallback('owner', state, {
            installationId: id,
            code: 'bad code!',
          })
        )
      ).toBe('invalid-request');
      expect(
        codeOf(
          await doCallback('owner', 'short', {
            installationId: id,
            cookie: 'short',
          })
        )
      ).toBe('invalid-request');
    });

    it('already-connected and no overwrite when the installation belongs to another team', async () => {
      const id = nextId();
      await db.githubInstallation.create({
        data: {
          githubInstallationId: id,
          teamId: teamB,
          githubAccountId: 1n,
          accountLogin: 'someone',
          accountType: 'User',
          repositorySelection: 'all',
          permissions: {},
        },
      });
      worldFor(id, 'User');
      const s = await startInstall('owner', teamA);
      const r = await doCallback('owner', s.state, { installationId: id });
      expect(r.status).toBe(303);
      expect(codeOf(r)).toBe('already-connected');
      expect(r.body).toBeNull();
      const row = await db.githubInstallation.findUniqueOrThrow({
        where: { githubInstallationId: id },
      });
      expect(row.teamId).toBe(teamB);
      expect(row.accountLogin).toBe('someone');
      expect(revoked).toBe(1);
    });

    it('rebinding inside the same team refreshes the row and clears a removal', async () => {
      const id = nextId();
      await db.githubInstallation.create({
        data: {
          githubInstallationId: id,
          teamId: teamA,
          githubAccountId: 4242n,
          accountLogin: 'old',
          accountType: 'User',
          repositorySelection: 'all',
          permissions: {},
          removedAt: new Date(),
        },
      });
      worldFor(id, 'User');
      const s = await startInstall('owner', teamA);
      expect(
        codeOf(await doCallback('owner', s.state, { installationId: id }))
      ).toBe('connected');
      const row = await db.githubInstallation.findUniqueOrThrow({
        where: { githubInstallationId: id },
      });
      expect(row.removedAt).toBeNull();
      expect(row.accountLogin).toBe('octocat');
      expect(row.repositoriesSyncRequestedAt).not.toBeNull();
    });

    it('refuses a user who dropped to MEMBER between the start and the callback, before asking GitHub', async () => {
      const { id, state } = await bindable('admin');
      await db.teamMember.updateMany({
        where: { userId: users['admin']!.id, teamId: teamA },
        data: { role: 'MEMBER' },
      });
      const r = await doCallback('admin', state, { installationId: id });
      expect(codeOf(r)).toBe('forbidden');
      expect(fetched).toHaveLength(0);
      expect(
        await db.githubInstallation.count({
          where: { githubInstallationId: id },
        })
      ).toBe(0);
    });

    it('refuses a user who left the team', async () => {
      const { id, state } = await bindable('admin');
      await db.teamMember.updateMany({
        where: { userId: users['admin']!.id, teamId: teamA },
        data: { leftAt: new Date() },
      });
      expect(
        codeOf(await doCallback('admin', state, { installationId: id }))
      ).toBe('forbidden');
    });

    it('is fail-closed when GitHub fails, and still revokes the token', async () => {
      const { id, state } = await bindable('owner', teamA, 'User');
      mockFetch.mockImplementationOnce(
        async () =>
          new Response(JSON.stringify({ error: 'bad_verification_code' }), {
            status: 200,
          })
      );
      const r = await doCallback('owner', state, { installationId: id });
      expect(codeOf(r)).toBe('github-unavailable');
      expect(
        await db.githubInstallation.count({
          where: { githubInstallationId: id },
        })
      ).toBe(0);
    });

    it('does not follow a redirect from GitHub', async () => {
      const { id, state } = await bindable();
      mockFetch.mockImplementationOnce(
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example/' },
          })
      );
      expect(
        codeOf(await doCallback('owner', state, { installationId: id }))
      ).toBe('github-unavailable');
      expect(fetched.every(f => !f.url.includes('evil.example'))).toBe(true);
    });
    it('does not bind an account of another type (Enterprise) or an installation without an account', async () => {
      const id = nextId();
      worldFor(id, 'User');
      world.installations[0]!.account.type = 'Enterprise';
      const s1 = await startInstall('owner', teamA);
      expect(
        codeOf(await doCallback('owner', s1.state, { installationId: id }))
      ).toBe('not-authorized');
      world.installations[0]!.account = null as never;
      const s2 = await startInstall('owner', teamA);
      expect(
        codeOf(await doCallback('owner', s2.state, { installationId: id }))
      ).toBe('installation-not-found');
      expect(
        await db.githubInstallation.count({
          where: { githubInstallationId: id },
        })
      ).toBe(0);
    });

    it('keeps the code, the state and tokens out of every log line, on the failure path too', async () => {
      const { id, state } = await bindable();
      const spies = (['debug', 'info', 'warn', 'error'] as const).map(level =>
        vi.spyOn(IsomorphicLogger.prototype, level)
      );
      mockFetch.mockImplementationOnce(
        async () =>
          new Response(JSON.stringify({ error: 'bad_verification_code' }), {
            status: 200,
          })
      );
      await doCallback('owner', state, {
        installationId: id,
        code: 'supersecretcode1',
      });
      // and a run that gets as far as a token
      const second = await bindable();
      mockFetch.mockImplementationOnce(
        async () =>
          new Response(JSON.stringify({ access_token: 'ghu_leakcheck' }), {
            status: 200,
          })
      );
      mockFetch.mockImplementationOnce(
        async () => new Response(null, { status: 500 })
      );
      await doCallback('owner', second.state, {
        installationId: second.id,
        code: 'supersecretcode2',
      });
      const logged = JSON.stringify(
        spies.flatMap(spy => spy.mock.calls),
        (_k, v) => (v instanceof Error ? `${v.message}${v.stack}` : v)
      );
      spies.forEach(spy => spy.mockRestore());
      for (const secret of [
        state,
        second.state,
        'supersecretcode1',
        'supersecretcode2',
        'ghu_leakcheck',
        'client-secret-0123456789',
      ])
        expect(logged).not.toContain(secret);
    });

    it('lets one of two teams win when both bind the same installation at once', async () => {
      const id = nextId();
      worldFor(id, 'User');
      const a = await startInstall('owner', teamA);
      const b = await startInstall('outsider', teamB);
      const results = await Promise.all([
        doCallback('owner', a.state, { installationId: id }),
        doCallback('outsider', b.state, { installationId: id }),
      ]);
      expect(results.map(codeOf).sort()).toEqual([
        'already-connected',
        'connected',
      ]);
      expect(
        await db.githubInstallation.count({
          where: { githubInstallationId: id },
        })
      ).toBe(1);
    });

    it('a request for approval (no installation id) is its own result and spends nothing', async () => {
      const s = await startInstall('owner', teamA);
      const r = await call(
        callback.GET,
        'GET',
        '/api/github/install/callback?setup_action=request',
        { as: 'owner' }
      );
      expect(codeOf(r)).toBe('approval-requested');
      expect(
        (
          await db.githubInstallState.findFirstOrThrow({
            where: { teamId: teamA },
          })
        ).usedAt
      ).toBeNull();
      const arrival = await db.auditLog.findFirstOrThrow({
        where: {
          userId: users['owner']!.id,
          action: 'github.install.callback',
        },
      });
      expect(arrival.details).toMatchObject({ setupAction: 'request' });
      expect(s.status).toBe(200);
    });

    it('stops calling GitHub once the callback deadline has passed', async () => {
      const { id, state } = await bindable();
      const { handleCallback } = await import('@/app/lib/github/install');
      const webClient = await import('@/app/lib/github/web-client');
      const result = await handleCallback(
        db,
        webClient,
        {
          userId: users['owner']!.id,
          state,
          code: 'abcd1234',
          target: { flow: 'install', installationId: id.toString() },
          cookieState: state,
          signal: AbortSignal.abort(),
        },
        {
          userId: users['owner']!.id,
          ipAddress: '198.51.100.30',
          userAgent: null,
        },
        new Date()
      );
      expect(result.code).toBe('github-unavailable');
      expect(
        await db.githubInstallation.count({
          where: { githubInstallationId: id },
        })
      ).toBe(0);
    });
  });

  // ==============================================================================================================
  describe('the user authorization alone (an account that already has the App)', () => {
    const user = (id: bigint) => ({
      id: Number(id),
      account: { id: 4242, login: 'octocat', type: 'User' },
    });
    const org = (id: bigint, accountId = 4242) => ({
      id: Number(id),
      account: { id: accountId, login: 'octo-org', type: 'Organization' },
    });
    const hashOf = (state: string, flow: 'install' | 'authorize') =>
      createHash('sha256')
        .update(flow === 'install' ? state : `${flow}:${state}`)
        .digest('hex');
    const startAuthorize = async (as = 'owner', teamId = teamA) => {
      const r = await call(start.POST, 'POST', '/api/github/install/start', {
        as,
        body: { teamId, flow: 'authorize' },
      });
      const state =
        r.status === 200 ? new URL(r.body.url).searchParams.get('state')! : '';
      return { ...r, state };
    };
    /** What GitHub sends back after the user authorization alone: code and state, nothing else */
    const authorizeCallback = (
      as: string,
      state: string,
      extra: Record<string, string> = {},
      code: string | null = 'abcd1234'
    ) => {
      const q = new URLSearchParams({ state, ...extra });
      if (code) q.set('code', code);
      return call(callback.GET, 'GET', `/api/github/install/callback?${q}`, {
        as,
        headers: { cookie: `${COOKIE}=${state}` },
      });
    };
    const usedAt = async (state: string, flow: 'install' | 'authorize') =>
      (
        await db.githubInstallState.findFirstOrThrow({
          where: { stateHash: hashOf(state, flow) },
        })
      ).usedAt;
    const membershipCalls = () =>
      fetched.filter(f => f.url.includes('/user/memberships/orgs/')).length;
    const boundCount = (ids: bigint[]) =>
      db.githubInstallation.count({
        where: { githubInstallationId: { in: ids } },
      });

    it('starts at GitHub user authorization page with the App client id, the same cookie, and a hash of its own', async () => {
      const r = await startAuthorize();
      expect(r.status).toBe(200);
      const target = new URL(r.body.url);
      expect(`${target.origin}${target.pathname}`).toBe(
        'https://github.com/login/oauth/authorize'
      );
      expect([...target.searchParams.keys()].sort()).toEqual([
        'client_id',
        'state',
      ]);
      expect(target.searchParams.get('client_id')).toBe(CLIENT_ID);
      expect(r.headers.get('set-cookie')).toContain(`${COOKIE}=${r.state}`);
      // the flow is part of the hash: the plain hash of an install is not stored
      expect(
        await db.githubInstallState.count({
          where: { stateHash: hashOf(r.state, 'authorize') },
        })
      ).toBe(1);
      expect(
        await db.githubInstallState.count({
          where: { stateHash: hashOf(r.state, 'install') },
        })
      ).toBe(0);
      const audit = await db.auditLog.findFirstOrThrow({
        where: { userId: users['owner']!.id, action: 'github.install.start' },
      });
      expect(audit.details).toMatchObject({ flow: 'authorize' });
    });

    it('400 for an unknown flow, 403 for a MEMBER', async () => {
      const bad = await call(start.POST, 'POST', '/api/github/install/start', {
        as: 'owner',
        body: { teamId: teamA, flow: 'other' },
      });
      expect(bad.status).toBe(400);
      expect((await startAuthorize('member')).status).toBe(403);
    });

    it('binds the one installation the token lists, records the flow, and revokes the user token', async () => {
      const id = nextId();
      worldFor(id, 'User');
      const s = await startAuthorize();
      const r = await authorizeCallback('owner', s.state);
      expect(codeOf(r)).toBe('connected');
      const row = await db.githubInstallation.findUniqueOrThrow({
        where: { githubInstallationId: id },
      });
      expect(row.teamId).toBe(teamA);
      expect(row.boundGithubUserId).toBe(4242n);
      expect(paramsOf(r).get('installation')).toBe(row.id);
      expect(revoked).toBe(1);
      const bind = await db.auditLog.findFirstOrThrow({
        where: { userId: users['owner']!.id, action: 'github.install.bind' },
      });
      expect(bind.details).toMatchObject({ flow: 'authorize' });
      const arrival = await db.auditLog.findFirstOrThrow({
        where: {
          userId: users['owner']!.id,
          action: 'github.install.callback',
        },
      });
      expect(arrival.details).toMatchObject({ setupAction: 'none' });
    });

    it('binds an Organization only for an active admin, and never somebody else’s account', async () => {
      const orgId = nextId();
      worldFor(orgId, 'Organization', { installations: [org(orgId)] });
      const s1 = await startAuthorize();
      expect(codeOf(await authorizeCallback('owner', s1.state))).toBe(
        'connected'
      );
      for (const over of [
        {
          membership: {
            status: 200,
            body: {
              state: 'active',
              role: 'member',
              organization: { id: 4242 },
            },
          },
        },
        {
          membership: {
            status: 200,
            body: { state: 'active', role: 'admin', organization: { id: 1 } },
          },
        },
        {
          installations: [
            {
              id: Number(nextId()),
              account: { id: 9999, login: 'x', type: 'User' },
            },
          ],
        },
      ]) {
        const other = nextId();
        worldFor(other, 'Organization', {
          installations: [org(other)],
          ...over,
        });
        const s = await startAuthorize();
        expect(codeOf(await authorizeCallback('owner', s.state))).toBe(
          'not-authorized'
        );
        expect(await boundCount([other])).toBe(0);
      }
    });

    it('binds nothing when the token lists more than one installation, even if only one is free', async () => {
      // the account the user meant (X) is another team's; the other (an organization) is not bound anywhere
      const x = nextId();
      const acme = nextId();
      await db.githubInstallation.create({
        data: {
          githubInstallationId: x,
          teamId: teamB,
          githubAccountId: 4242n,
          accountLogin: 'octocat',
          accountType: 'User',
          repositorySelection: 'all',
          permissions: {},
        },
      });
      worldFor(x, 'User', { installations: [user(x), org(acme)] });
      const s = await startAuthorize();
      const r = await authorizeCallback('owner', s.state);
      expect(codeOf(r)).toBe('multiple-installations');
      expect(paramsOf(r).get('team')).toBe(teamA);
      expect(await boundCount([acme])).toBe(0);
      expect(membershipCalls()).toBe(0);
      expect(revoked).toBe(1);
      expect(await auditActions(users['owner']!.id)).not.toContain(
        'github.install.bind'
      );
    });

    it('counts an installation listed twice once, and drops one without an account', async () => {
      const id = nextId();
      worldFor(id, 'User', {
        installations: [
          user(id),
          user(id),
          {
            id: Number(nextId()),
            account: null as unknown as {
              id: number;
              login: string;
              type: string;
            },
          },
        ],
      });
      const s = await startAuthorize();
      expect(codeOf(await authorizeCallback('owner', s.state))).toBe(
        'connected'
      );
      expect(await boundCount([id])).toBe(1);
    });

    it("refreshes this team's live connection and reconnects its removed one", async () => {
      for (const removedAt of [null, new Date()]) {
        const id = nextId();
        await db.githubInstallation.create({
          data: {
            githubInstallationId: id,
            teamId: teamA,
            githubAccountId: 4242n,
            accountLogin: 'old',
            accountType: 'User',
            repositorySelection: 'all',
            permissions: {},
            removedAt,
          },
        });
        worldFor(id, 'User');
        const s = await startAuthorize();
        expect(codeOf(await authorizeCallback('owner', s.state))).toBe(
          'connected'
        );
        const row = await db.githubInstallation.findUniqueOrThrow({
          where: { githubInstallationId: id },
        });
        expect(row.removedAt).toBeNull();
        expect(row.accountLogin).toBe('octocat');
        expect(row.repositoriesSyncRequestedAt).not.toBeNull();
      }
    });

    it("already-connected for another team's installation, and overwrites nothing", async () => {
      for (const removedAt of [null, new Date()]) {
        const id = nextId();
        await db.githubInstallation.create({
          data: {
            githubInstallationId: id,
            teamId: teamB,
            githubAccountId: 1n,
            accountLogin: 'someone',
            accountType: 'User',
            repositorySelection: 'all',
            permissions: {},
            removedAt,
          },
        });
        worldFor(id, 'User');
        const s = await startAuthorize();
        expect(codeOf(await authorizeCallback('owner', s.state))).toBe(
          'already-connected'
        );
        const row = await db.githubInstallation.findUniqueOrThrow({
          where: { githubInstallationId: id },
        });
        expect([row.teamId, row.accountLogin]).toEqual([teamB, 'someone']);
      }
    });

    it('installation-not-found when nothing is listed; github-unavailable (and revoked) when GitHub fails', async () => {
      worldFor(nextId(), 'User', { installations: [] });
      const s1 = await startAuthorize();
      expect(codeOf(await authorizeCallback('owner', s1.state))).toBe(
        'installation-not-found'
      );
      const orgId = nextId();
      worldFor(orgId, 'Organization', {
        installations: [org(orgId)],
        membership: { status: 500 },
      });
      const s2 = await startAuthorize();
      expect(codeOf(await authorizeCallback('owner', s2.state))).toBe(
        'github-unavailable'
      );
      expect(await boundCount([orgId])).toBe(0);
      expect(revoked).toBe(2);
    });

    it('a missing installation_id with a setup_action is refused before the state is spent', async () => {
      for (const action of ['install', 'update', 'bogus']) {
        const s = await startAuthorize();
        const r = await authorizeCallback('owner', s.state, {
          setup_action: action,
        });
        expect(codeOf(r)).toBe('invalid-request');
        expect(await usedAt(s.state, 'authorize')).toBeNull();
      }
      expect(fetched).toEqual([]);
    });

    it('a state is spent only by an arrival of its own flow', async () => {
      worldFor(nextId(), 'User');
      // an install state, back without installation_id: not the authorize hash
      const install = await startInstall('owner', teamA);
      expect(codeOf(await authorizeCallback('owner', install.state))).toBe(
        'state-invalid'
      );
      expect(await usedAt(install.state, 'install')).toBeNull();
      // an authorize state, back with an installation_id: not the install hash
      const authorize = await startAuthorize();
      expect(
        codeOf(
          await doCallback('owner', authorize.state, {
            installationId: nextId(),
          })
        )
      ).toBe('state-invalid');
      expect(await usedAt(authorize.state, 'authorize')).toBeNull();
      expect(fetched).toEqual([]);
    });

    it('cancelled when the user declines on GitHub: nothing is spent or asked', async () => {
      const s = await startAuthorize();
      const r = await authorizeCallback(
        'owner',
        s.state,
        { error: 'access_denied', error_description: 'x' },
        null
      );
      expect(codeOf(r)).toBe('cancelled');
      expect(r.headers.get('set-cookie')).toContain(`${COOKIE}=;`);
      expect(await usedAt(s.state, 'authorize')).toBeNull();
      expect(fetched).toEqual([]);
    });

    it('keeps the cookie, the user and the role checks of the install', async () => {
      worldFor(nextId(), 'User');
      const s = await startAuthorize('admin');
      // another browser (no cookie)
      const noCookie = await call(
        callback.GET,
        'GET',
        `/api/github/install/callback?${new URLSearchParams({ code: 'abcd1234', state: s.state })}`,
        { as: 'admin' }
      );
      expect(codeOf(noCookie)).toBe('state-invalid');
      // another Ceviora user with this browser's state and cookie
      expect(codeOf(await authorizeCallback('owner', s.state))).toBe(
        'state-invalid'
      );
      expect(await usedAt(s.state, 'authorize')).toBeNull();
      // dropped to MEMBER before coming back
      await db.teamMember.updateMany({
        where: { userId: users['admin']!.id },
        data: { role: 'MEMBER' },
      });
      expect(codeOf(await authorizeCallback('admin', s.state))).toBe(
        'forbidden'
      );
      expect(fetched).toEqual([]);
      // spent: the same state cannot come back again
      await db.teamMember.updateMany({
        where: { userId: users['admin']!.id },
        data: { role: 'ADMIN' },
      });
      expect(codeOf(await authorizeCallback('admin', s.state))).toBe(
        'state-invalid'
      );
    });
  });

  // ==============================================================================================================
  describe('POST /api/github/webhook', () => {
    let installation: { id: bigint; row: { id: string } };
    let repo: { id: string };
    const repoGhId = 777_001n;
    const SHA = 'a'.repeat(40);

    beforeEach(async () => {
      installation = await seedInstallation(teamA);
      repo = await seedRepo(installation.row.id, repoGhId);
    });

    const push = (
      over: Record<string, unknown> = {},
      installationId = installation.id
    ) => ({
      ref: 'refs/heads/main',
      after: SHA,
      repository: { id: Number(repoGhId) },
      installation: { id: Number(installationId) },
      pusher: { name: 'someone', email: 'x@example.test' },
      ...over,
    });
    const repoRow = () =>
      db.githubRepository.findUniqueOrThrow({ where: { id: repo.id } });
    const installRow = () =>
      db.githubInstallation.findUniqueOrThrow({
        where: { id: installation.row.id },
      });

    it('marks the repository for a push to the default branch', async () => {
      const r = await deliver('push', push());
      expect(r.status).toBe(202);
      const row = await repoRow();
      expect(row.syncRequestedAt).not.toBeNull();
      expect(row.requestedSha).toBe(SHA);
    });

    it('accepts a 64-digit sha too', async () => {
      const sha = 'b'.repeat(64);
      await deliver('push', push({ after: sha }));
      expect((await repoRow()).requestedSha).toBe(sha);
    });

    it('401 without a signature, with only the sha1 header, with a wrong one, and for a tampered body', async () => {
      const raw = JSON.stringify(push());
      expect(
        (await deliver('push', null, { raw, signature: null })).status
      ).toBe(401);
      const sha1 = `sha1=${createHmac('sha1', WEBHOOK_SECRET).update(raw).digest('hex')}`;
      expect(
        (
          await deliver('push', null, {
            raw,
            signature: null,
            headers: { 'x-hub-signature': sha1 },
          })
        ).status
      ).toBe(401);
      expect(
        (await deliver('push', null, { raw, signature: sha1 })).status
      ).toBe(401);
      expect(
        (await deliver('push', null, { raw, secret: 'x'.repeat(40) })).status
      ).toBe(401);
      expect(
        (await deliver('push', null, { raw, signature: 'sha256=zz' })).status
      ).toBe(401);
      const signed = sign(raw);
      expect(
        (
          await deliver('push', null, {
            raw: raw.replace(SHA, 'c'.repeat(40)),
            signature: signed,
          })
        ).status
      ).toBe(401);
      expect((await repoRow()).syncRequestedAt).toBeNull();
    });

    it('does not parse before the signature: unsigned garbage is 401, not 400', async () => {
      const r = await deliver('push', null, {
        raw: '{not json',
        signature: sha256Of('{not json', 'wrong'),
      });
      expect(r.status).toBe(401);
      const signedGarbage = await deliver('push', null, { raw: '{not json' });
      expect(signedGarbage.status).toBe(400);
    });

    it('accepts the previous secret only inside a rotation window of at most 7 days', async () => {
      const key = 'GITHUB_APP_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT';
      const at = (ms: number) => new Date(Date.now() + ms).toISOString();
      const DAY = 24 * 60 * 60 * 1000;
      const status = async () =>
        (await deliver('push', push(), { secret: WEBHOOK_PREVIOUS })).status;
      try {
        delete process.env[key];
        expect(await status()).toBe(401); // no expiry: not accepted
        process.env[key] = at(DAY);
        expect(await status()).toBe(202);
        process.env[key] = at(-60_000);
        expect(await status()).toBe(401); // expired
        process.env[key] = at(8 * DAY);
        expect(await status()).toBe(401); // window too long
        process.env[key] = 'garbage';
        expect(await status()).toBe(401);
        // the current secret keeps working throughout
        expect((await deliver('push', push())).status).toBe(202);
      } finally {
        delete process.env[key];
      }
    });

    it('answers 500 when handling throws, and handles the redelivery of the same id', async () => {
      const { prisma } = await import('@/app/lib/prisma');
      const spy = vi
        .spyOn(prisma.githubRepository, 'findFirst')
        .mockRejectedValueOnce(new Error('db down'));
      const delivery = `retry-${randomBytes(8).toString('hex')}`;
      try {
        const failed = await deliver('push', push(), { delivery });
        expect(failed.status).toBe(500);
        expect(JSON.stringify(await failed.json())).not.toContain('db down');
      } finally {
        spy.mockRestore();
      }
      expect((await repoRow()).syncRequestedAt).toBeNull();
      const again = await deliver('push', push(), { delivery });
      expect(again.status).toBe(202); // released, not dropped as a duplicate
      expect((await repoRow()).requestedSha).toBe(SHA);
    });

    it('refuses with 503 and Retry-After, before reading the body, when every slot is taken', async () => {
      process.env['GITHUB_WEBHOOK_MAX_CONCURRENCY'] = '2';
      const held: ReadableStreamDefaultController<Uint8Array>[] = [];
      const request = (pulled: { n: number }, hold: boolean) => {
        const body = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              if (hold) held.push(controller);
            },
            pull() {
              pulled.n++;
            },
          },
          { highWaterMark: 0 }
        );
        return new NextRequest('http://localhost:33000/api/github/webhook', {
          method: 'POST',
          headers: {
            'x-github-event': 'push',
            'x-github-delivery': randomBytes(16).toString('hex'),
            'x-hub-signature-256': sign('x'),
            'x-ceviora-client-ip': '198.51.100.32',
          },
          body,
          duplex: 'half',
        } as RequestInit);
      };
      try {
        const counters = [{ n: 0 }, { n: 0 }];
        const pending = counters.map(c => webhook.POST(request(c, true), {}));
        for (let i = 0; i < 100 && webhookInFlight() < 2; i++)
          await new Promise(r => setTimeout(r, 10));
        expect(webhookInFlight()).toBe(2);
        const third = { n: 0 };
        const refused = await webhook.POST(request(third, false), {});
        expect(refused.status).toBe(503);
        expect(refused.headers.get('retry-after')).toBe('5');
        expect(third.n).toBe(0); // the body was never read
        held.forEach(c => c.close());
        expect((await Promise.all(pending)).map(r => r.status)).toEqual([
          401, 401,
        ]);
        expect(webhookInFlight()).toBe(0); // the slots come back
      } finally {
        delete process.env['GITHUB_WEBHOOK_MAX_CONCURRENCY'];
      }
    });

    it('checks the headers before reading the body', async () => {
      const pulled = { n: 0 };
      const body = new ReadableStream<Uint8Array>(
        {
          pull() {
            pulled.n++;
          },
        },
        { highWaterMark: 0 }
      );
      const r = await webhook.POST(
        new NextRequest('http://localhost:33000/api/github/webhook', {
          method: 'POST',
          headers: {
            'x-github-event': 'Push!',
            'x-github-delivery': 'short',
            'x-hub-signature-256': sign('x'),
          },
          body,
          duplex: 'half',
        } as RequestInit),
        {}
      );
      expect(r.status).toBe(400);
      expect(pulled.n).toBe(0);
    });

    it('503 when no secret is configured', async () => {
      const saved = process.env['GITHUB_APP_WEBHOOK_SECRET'];
      const savedPrev = process.env['GITHUB_APP_WEBHOOK_SECRET_PREVIOUS'];
      delete process.env['GITHUB_APP_WEBHOOK_SECRET'];
      delete process.env['GITHUB_APP_WEBHOOK_SECRET_PREVIOUS'];
      try {
        expect((await deliver('push', push())).status).toBe(503);
      } finally {
        process.env['GITHUB_APP_WEBHOOK_SECRET'] = saved;
        process.env['GITHUB_APP_WEBHOOK_SECRET_PREVIOUS'] = savedPrev;
      }
    });

    it('413 over 5 MiB, by the declared length and by the bytes actually sent', async () => {
      const declared = await deliver('push', push(), {
        headers: { 'content-length': String(6 * 1024 * 1024) },
      });
      expect(declared.status).toBe(413);
      const big = JSON.stringify({ filler: 'x'.repeat(5 * 1024 * 1024 + 1) });
      expect((await deliver('push', null, { raw: big })).status).toBe(413);
      expect((await repoRow()).syncRequestedAt).toBeNull();
    });

    it('drops a duplicate delivery', async () => {
      const delivery = `dup-${randomBytes(8).toString('hex')}`;
      expect((await deliver('push', push(), { delivery })).status).toBe(202);
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { syncRequestedAt: null, requestedSha: null },
      });
      const again = await deliver('push', push(), { delivery });
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ duplicate: true });
      expect((await repoRow()).syncRequestedAt).toBeNull();
    });

    it('ignores a push to a branch that is not the default, a deleted branch and a bad sha', async () => {
      await deliver('push', push({ ref: 'refs/heads/feature' }));
      await deliver('push', push({ ref: 'refs/tags/main' }));
      await deliver('push', push({ ref: 'refs/heads/mainx' }));
      await deliver('push', push({ after: '0'.repeat(40) }));
      await deliver('push', push({ after: 'a'.repeat(39) }));
      await deliver('push', push({ after: 'A'.repeat(40) }));
      await deliver('push', push({ after: 'g'.repeat(40) }));
      await deliver('push', push({ after: `${SHA}0` }));
      await deliver('push', push({ after: 5 }));
      const row = await repoRow();
      expect(row.syncRequestedAt).toBeNull();
      expect(row.requestedSha).toBeNull();
    });

    it("ignores a repository that is not a row of the payload's installation", async () => {
      const other = await seedInstallation(teamB);
      const otherRepo = await seedRepo(other.row.id, 777_002n);
      // the repository of team B's installation, announced under team A's installation
      const r = await deliver('push', push({ repository: { id: 777_002 } }));
      expect(r.status).toBe(202);
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: otherRepo.id },
          })
        ).syncRequestedAt
      ).toBeNull();
      // and a repository id that no installation has
      await deliver('push', push({ repository: { id: 1 } }));
      expect((await repoRow()).syncRequestedAt).toBeNull();
    });

    it('ignores pushes for a disabled repository, a suspended or removed installation, an inactive team', async () => {
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { enabled: false },
      });
      await deliver('push', push());
      expect((await repoRow()).syncRequestedAt).toBeNull();
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { enabled: true },
      });
      await db.githubInstallation.update({
        where: { id: installation.row.id },
        data: { suspendedAt: new Date() },
      });
      await deliver('push', push());
      await db.githubInstallation.update({
        where: { id: installation.row.id },
        data: { suspendedAt: null, removedAt: new Date() },
      });
      await deliver('push', push());
      await db.githubInstallation.update({
        where: { id: installation.row.id },
        data: { removedAt: null },
      });
      await db.team.update({ where: { id: teamA }, data: { isActive: false } });
      try {
        await deliver('push', push());
      } finally {
        await db.team.update({
          where: { id: teamA },
          data: { isActive: true },
        });
      }
      expect((await repoRow()).syncRequestedAt).toBeNull();
    });

    it('marks the installation for installation_repositories and unsuspend, and for the deleted / suspend hints', async () => {
      const body = (action: string) => ({
        action,
        installation: { id: Number(installation.id) },
        repositories_added: [{ full_name: 'x/y' }],
      });
      for (const [event, action] of [
        ['installation_repositories', 'added'],
        ['installation_repositories', 'removed'],
        ['installation', 'unsuspend'],
        ['installation', 'suspend'],
        ['installation', 'deleted'],
      ] as const) {
        await db.githubInstallation.update({
          where: { id: installation.row.id },
          data: { repositoriesSyncRequestedAt: null },
        });
        expect((await deliver(event, body(action))).status).toBe(202);
        const row = await installRow();
        expect(
          row.repositoriesSyncRequestedAt,
          `${event}.${action}`
        ).not.toBeNull();
        // the web side never decides the state itself
        expect(row.removedAt).toBeNull();
        expect(row.suspendedAt).toBeNull();
      }
    });

    it('ignores other events and installations it does not know', async () => {
      await db.githubInstallation.update({
        where: { id: installation.row.id },
        data: { repositoriesSyncRequestedAt: null },
      });
      expect((await deliver('ping', { zen: 'x' })).status).toBe(202);
      expect(
        (
          await deliver('installation', {
            action: 'created',
            installation: { id: Number(installation.id) },
          })
        ).status
      ).toBe(202);
      expect(
        (
          await deliver('installation_repositories', {
            action: 'added',
            installation: { id: 3 },
          })
        ).status
      ).toBe(202);
      expect((await installRow()).repositoriesSyncRequestedAt).toBeNull();
    });

    it('rejects a missing delivery id / event header after a valid signature', async () => {
      expect((await deliver('push', push(), { delivery: 'x' })).status).toBe(
        400
      );
      expect((await deliver('Push!', push())).status).toBe(400);
    });

    it('stores nothing of the payload', async () => {
      await deliver('push', push());
      const row = JSON.stringify(await repoRow(), (_k, v) =>
        typeof v === 'bigint' ? v.toString() : v
      );
      expect(row).not.toContain('someone');
      expect(row).not.toContain('x@example.test');
    });
  });

  // ==============================================================================================================
  describe('connections API and repository switch', () => {
    let installation: { id: bigint; row: { id: string } };
    let repo: { id: string };

    beforeEach(async () => {
      installation = await seedInstallation(teamA);
      const p = await db.supplyChainProject.create({
        data: {
          teamId: teamA,
          name: `gh-q-${stamp}-${++seq}`,
          slug: `gh-q-${stamp}-${seq}`,
        },
      });
      repo = await seedRepo(installation.row.id, 888_001n, {
        projectId: p.id,
      });
    });

    const list = (as: string | null, query = '') =>
      call(installations.GET, 'GET', `/api/github/installations${query}`, {
        as,
      });
    const toggle = (
      as: string | null,
      enabled: unknown,
      id = repo.id,
      headers: Record<string, string> = {}
    ) =>
      call(repository.PATCH, 'PATCH', `/api/github/repositories/${id}`, {
        as,
        body: { enabled },
        params: { id },
        headers,
      });

    it('lists for any member, with GitHub ids as strings, and never for another team', async () => {
      expect((await list(null)).status).toBe(401);
      const asMember = await list('member');
      expect(asMember.status).toBe(200);
      const found = asMember.body.installations.find(
        (i: any) => i.id === installation.row.id
      );
      expect(found.githubInstallationId).toBe(installation.id.toString());
      expect(found.role).toBe('MEMBER');
      expect(found.state).toBe('active');
      expect(found.repositories[0].githubRepositoryId).toBe('888001');
      expect(
        asMember.body.installations.every((i: any) => i.teamId === teamA)
      ).toBe(true);
      expect((await list('outsider')).body.installations).toEqual([]);
      expect((await list('nobody')).body.installations).toEqual([]);
      expect((await list('owner', '?teamId=not-a-uuid')).status).toBe(400);
      expect(
        (await list('owner', `?teamId=${teamB}`)).body.installations
      ).toEqual([]);
    });

    it('lets OWNER / ADMIN switch a repository, and audits it without names', async () => {
      const off = await toggle('admin', false);
      expect(off.status).toBe(200);
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: repo.id },
          })
        ).enabled
      ).toBe(false);
      const on = await toggle('owner', true);
      expect(on.status).toBe(200);
      const row = await db.githubRepository.findUniqueOrThrow({
        where: { id: repo.id },
      });
      expect(row.enabled).toBe(true);
      expect(row.syncRequestedAt).not.toBeNull();
      const audit = await db.auditLog.findMany({
        where: { resourceId: repo.id },
      });
      expect(audit.map(a => a.action).sort()).toEqual([
        'github.repository.disable',
        'github.repository.enable',
      ]);
      expect(JSON.stringify(audit.map(a => a.details))).not.toContain(
        'octo-org'
      );
    });

    it('401 / 403 / 404 / 400 / cross-origin', async () => {
      expect((await toggle(null, false)).status).toBe(401);
      expect((await toggle('member', false)).status).toBe(403);
      expect((await toggle('outsider', false)).status).toBe(404);
      expect((await toggle('nobody', false)).status).toBe(404);
      expect((await toggle('owner', 'yes')).status).toBe(400);
      expect((await toggle('owner', false, 'not-a-uuid')).status).toBe(404);
      expect(
        (await toggle('owner', false, '00000000-0000-4000-8000-000000000000'))
          .status
      ).toBe(404);
      const cross = await call(
        repository.PATCH,
        'PATCH',
        `/api/github/repositories/${repo.id}`,
        {
          body: { enabled: false },
          params: { id: repo.id },
          headers: {
            cookie: `access_token=${users['owner']!.jwt}`,
            'sec-fetch-site': 'cross-site',
          },
        }
      );
      expect(cross.status).toBe(403);
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: repo.id },
          })
        ).enabled
      ).toBe(true);
    });

    it('cannot switch a repository on once its installation was removed', async () => {
      await db.githubInstallation.update({
        where: { id: installation.row.id },
        data: { removedAt: new Date() },
      });
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { enabled: false },
      });
      const r = await toggle('owner', true);
      expect(r.status).toBe(409);
      expect((await toggle('owner', false)).status).toBe(200);
    });

    it('shows what is waiting for the worker, and refuses to switch on a repository with no project', async () => {
      await db.githubInstallation.update({
        where: { id: installation.row.id },
        data: { repositoriesSyncRequestedAt: new Date() },
      });
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { syncRequestedAt: new Date() },
      });
      const found = (await list('member')).body.installations.find(
        (i: any) => i.id === installation.row.id
      );
      // when it was asked, as an ISO time (the screen says so when the wait is long)
      expect(typeof found.repositoriesSyncRequestedAt).toBe('string');
      expect(
        new Date(found.repositoriesSyncRequestedAt).getTime()
      ).toBeGreaterThan(Date.now() - 60_000);
      expect(found.repositoriesSyncPending).toBe(true);
      expect(found.repositories[0].syncPending).toBe(true);
      expect(found.repositories[0].projectDeleted).toBe(false);
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { projectId: null, enabled: false },
      });
      const r = await toggle('owner', true);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('PROJECT_DELETED');
    });

    it('a project read through the API names its GitHub repository, and one made by hand names none', async () => {
      const { authorizeProject, listProjects } =
        await import('@/app/lib/supply-chain/management');
      const ownerId = users['owner']!.id;
      const bound = await authorizeProject(db, ownerId, repo.projectId!, false);
      expect(bound?.project.githubRepository).toEqual({
        fullName: 'octo-org/app',
      });
      const byHand = await db.supplyChainProject.create({
        data: { teamId: teamA, name: `gh-h-${stamp}`, slug: `gh-h-${stamp}` },
      });
      const plain = await authorizeProject(db, ownerId, byHand.id, false);
      expect(plain?.project.githubRepository).toBeNull();
      const listed = await listProjects(db, ownerId);
      expect(
        listed.find(x => x.id === repo.projectId)?.githubRepository
      ).toEqual({ fullName: 'octo-org/app' });
      expect(listed.find(x => x.id === byHand.id)?.githubRepository).toBeNull();
      await db.supplyChainProject.deleteMany({ where: { id: byHand.id } });
    });

    it('deleting a project turns its repository off', async () => {
      const p = await db.supplyChainProject.create({
        data: { teamId: teamA, name: `gh-p-${stamp}`, slug: `gh-p-${stamp}` },
      });
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { projectId: p.id },
      });
      const r = await call(
        project.DELETE,
        'DELETE',
        `/api/supply-chain/projects/${p.id}`,
        { as: 'owner', params: { id: p.id } }
      );
      expect(r.status).toBeLessThan(300);
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: repo.id },
          })
        ).enabled
      ).toBe(false);
      // switching it on again is refused: the project is gone
      const again = await toggle('owner', true);
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('PROJECT_DELETED');
      const listed = await list('owner');
      const mine = listed.body.installations.find(
        (i: any) => i.id === installation.row.id
      );
      expect(mine.repositories[0].projectDeleted).toBe(true);
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { projectId: null },
      });
      await db.supplyChainProject.deleteMany({ where: { id: p.id } });
    });
  });
});

function sha256Of(raw: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
}

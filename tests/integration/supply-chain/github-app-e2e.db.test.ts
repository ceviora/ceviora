// @vitest-environment node
/**
 * GitHub App stage 1, end to end inside Ceviora (ADR-0026): install start -> callback -> one tick of the sync worker
 * (repository list, project, lockfile, match) -> push webhook -> next tick -> inbox API -> installation.deleted. Only
 * GitHub's answers are fake (two `fetch` functions: the web side's global one and the worker's injected one); the
 * routes, the database, `runTick`, the isolated lockfile parse, the match and the inbox are the real ones.
 *
 * The steps run in order inside one describe and share state.
 *
 *   createdb on a throwaway server, `prisma db push`, then
 *   SUPPLY_CHAIN_IT_DATABASE_URL=<url> DATABASE_URL=<url> REDIS_URL=redis://127.0.0.1:1 \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-e2e.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';
import { GithubClient } from '@/app/lib/github-app/client';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { runTick } from '@/app/lib/github-app/sync-runner';
import { SYNC_STATUS } from '@/app/lib/github-app/sync-status';
import { GITHUB_AUDIT_ACTIONS } from '@/app/lib/github/audit-actions';
import { stateCookieName } from '@/app/lib/github/state-cookie';

// No Redis: the webhook's duplicate check uses its in-process cache
vi.mock('@/lib/config/redis.config', async importOriginal => ({
  ...(await importOriginal<object>()),
  createRedisClient: () => {
    throw new Error('no redis in this test');
  },
}));

// The real isolated parse (worker_threads), observed: the results it returned are kept
const parsed = vi.hoisted(() => ({ results: [] as Array<{ ok: boolean }> }));
vi.mock('@/app/lib/github-app/lockfile', async importOriginal => {
  const original =
    await importOriginal<typeof import('@/app/lib/github-app/lockfile')>();
  return {
    ...original,
    parseLockfileIsolated: async (
      ...args: Parameters<typeof original.parseLockfileIsolated>
    ) => {
      const result = await original.parseLockfileIsolated(...args);
      parsed.results.push({ ok: result.ok });
      return result;
    },
  };
});

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

const WEBHOOK_SECRET = 'whsec-e2e-0123456789abcdef0123456789abcd';
const CLIENT_ID = 'Iv1.e2eclientid';
// Values that must never appear in a log line or a stored column
const OAUTH_CODE = 'e2ecodeSECRET0123';
const USER_TOKEN = 'ghu_e2eUSERTOKENsecret';
const INSTALL_TOKEN = 'ghs_e2eINSTALLTOKENsecret';
const LOGIN = 'octocat-e2e-login';
const REPO_NAME = 'e2e-repo-name';
const FULL_NAME = `${LOGIN}/${REPO_NAME}`;
// Fragments of the lockfile's text (the package names and versions themselves are the match's input and are stored)
const INTEGRITY_MARKER = 'sha512-E2EINTEGRITYMARKERxyz';
const LOCK_FRAGMENTS = [INTEGRITY_MARKER, 'lockfileVersion', 'resolution:'];
// Parts of a push payload that ADR-0026 §3 says are discarded (author, e-mail, pusher, commit messages)
const PAYLOAD_MARKERS = [
  'pusher-e2e-MARKER@example.test',
  'author-e2e-MARKER@example.test',
  'commit-message-e2e-MARKER',
];
const pushPayload = (
  after: string,
  repositoryId: bigint,
  installationId: bigint
) => ({
  ref: 'refs/heads/main',
  after,
  repository: { id: Number(repositoryId), full_name: 'ignored/by-ceviora' },
  installation: { id: Number(installationId) },
  pusher: { name: 'pusher-e2e', email: PAYLOAD_MARKERS[0] },
  head_commit: {
    id: after,
    message: PAYLOAD_MARKERS[2],
    author: { name: 'author-e2e', email: PAYLOAD_MARKERS[1] },
  },
  commits: [
    {
      id: after,
      message: PAYLOAD_MARKERS[2],
      author: { name: 'author-e2e', email: PAYLOAD_MARKERS[1] },
    },
  ],
});

const hex40 = (seed: string) =>
  createHash('sha1').update(seed).digest('hex').padStart(40, '0');

const pnpmLock = (packages: Array<[string, string]>) =>
  `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n${packages
    .map(
      ([n, v]) =>
        `      ${n}:\n        specifier: ^${v}\n        version: ${v}\n`
    )
    .join('')}\npackages:\n\n${packages
    .map(
      ([n, v]) =>
        `  ${n}@${v}:\n    resolution: {integrity: ${INTEGRITY_MARKER}}\n`
    )
    .join(
      '\n'
    )}\nsnapshots:\n\n${packages.map(([n, v]) => `  ${n}@${v}: {}\n`).join('')}`;

describe.skipIf(!url)('GitHub App stage 1, end to end', () => {
  let db: PrismaClient;
  let start: { POST: Handler };
  let callback: { GET: Handler };
  let webhook: { POST: Handler };
  let findings: { GET: Handler };

  const stamp = `${Date.now()}`;
  const evilName = `e2e-evil-${stamp}`;
  const advisoryId = `MAL-2026-E2E-${stamp}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  let teamId = '';
  // far from real GitHub ids and distinct per run
  const installationGhId =
    BigInt(9_000_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
  const repositoryGhId = installationGhId + 77n;
  const call = callerFor(users, {
    clientIp: '198.51.100.71',
    allowEmptyBody: true,
  });

  // --- GitHub's side (fake) ---------------------------------------------------------------------------------------
  interface RepoWorld {
    headSha: string;
    blobSha: string;
    lockfile: string;
  }
  const github = {
    /** `GET /app/installations/{id}` answers 404 when true. */
    installationGone: false,
    repo: null as RepoWorld | null,
  };
  /** Every request GitHub got: [side, method, path-or-url (query kept, never a body)]. */
  const asked: Array<{ side: 'web' | 'worker'; method: string; path: string }> =
    [];
  /** Broken expectations inside the fake (an `expect` there would be swallowed by the client's error handling). */
  const violations: string[] = [];
  const isAppJwt = (auth: string) =>
    auth.startsWith('Bearer ') && auth.slice(7).split('.').length === 3;
  let revoked = 0;

  const reply = (status: number, body?: unknown, raw?: string) =>
    new Response(raw ?? (body === undefined ? null : JSON.stringify(body)), {
      status,
    });

  /** The web side's global fetch: OAuth exchange, /user, /user/installations, the grant revocation. */
  const webFetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const target = String(input);
      const method = init?.method ?? 'GET';
      asked.push({ side: 'web', method, path: target });
      if (target === 'https://github.com/login/oauth/access_token')
        return reply(200, { access_token: USER_TOKEN });
      if (target === 'https://api.github.com/user')
        return reply(200, { id: 4242 });
      if (target.startsWith('https://api.github.com/user/installations'))
        return reply(200, {
          total_count: 1,
          installations: [
            {
              id: Number(installationGhId),
              account: { id: 4242, login: LOGIN, type: 'User' },
              repository_selection: 'all',
              permissions: { contents: 'read', metadata: 'read' },
              suspended_at: null,
            },
          ],
        });
      if (
        method === 'DELETE' &&
        target === `https://api.github.com/applications/${CLIENT_ID}/grant`
      ) {
        revoked++;
        return reply(204);
      }
      throw new Error(`unexpected web fetch ${method} ${target}`);
    }
  );

  /** The worker's injected fetch (the real GithubClient builds the requests and validates the answers). */
  const workerFetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      const method = init?.method ?? 'GET';
      const path = `${u.pathname}${u.search}`;
      asked.push({ side: 'worker', method, path });
      if (u.origin !== 'https://api.github.com')
        throw new Error(`unexpected worker origin ${u.origin}`);
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const id = installationGhId.toString();
      if (path === `/app/installations/${id}/access_tokens`) {
        if (method !== 'POST') violations.push(`token request with ${method}`);
        // the App's JWT, never an installation token, asks for an installation token
        if (!isAppJwt(auth))
          violations.push('token request without the App JWT');
        return reply(201, {
          token: INSTALL_TOKEN,
          expires_at: '2099-01-01T00:00:00Z',
        });
      }
      if (path === `/app/installations/${id}`) {
        if (!isAppJwt(auth))
          violations.push('installation probe without the App JWT');
        if (github.installationGone)
          return reply(404, { message: 'Not Found' });
        return reply(200, {
          id: Number(installationGhId),
          account: { id: 4242 },
        });
      }
      // everything below needs the installation token
      if (auth !== `Bearer ${INSTALL_TOKEN}`)
        violations.push(`${method} ${path} without the installation token`);
      if (path.startsWith('/installation/repositories'))
        return reply(200, {
          total_count: 1,
          repositories: [
            {
              id: Number(repositoryGhId),
              full_name: FULL_NAME,
              private: true,
              default_branch: 'main',
            },
          ],
        });
      const repoBase = `/repositories/${repositoryGhId}`;
      const repo = github.repo!;
      if (path === repoBase)
        return reply(200, {
          full_name: FULL_NAME,
          private: true,
          default_branch: 'main',
        });
      if (path === `${repoBase}/git/ref/heads/main`)
        return reply(200, { object: { sha: repo.headSha } });
      if (path === `${repoBase}/git/trees/${repo.headSha}`)
        return reply(200, {
          truncated: false,
          tree: [
            {
              path: 'pnpm-lock.yaml',
              type: 'blob',
              sha: repo.blobSha,
              size: Buffer.byteLength(repo.lockfile),
            },
            { path: 'src', type: 'tree', sha: hex40('src-tree') },
          ],
        });
      if (path === `${repoBase}/git/blobs/${repo.blobSha}`)
        return reply(200, undefined, repo.lockfile);
      throw new Error(`unexpected worker fetch ${method} ${path}`);
    }
  );

  // --- the worker (real functions, one process-wide gate as in the worker) ----------------------------------------
  let deps: SyncDeps;
  const tickAsked = async () => {
    const before = asked.length;
    const result = await runTick(deps);
    expect(violations).toEqual([]);
    return {
      result,
      asked: asked.slice(before).map(a => `${a.method} ${a.path}`),
    };
  };

  // --- helpers ----------------------------------------------------------------------------------------------------
  const sign = (body: string) =>
    `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}`;
  const deliver = (event: string, payload: unknown) => {
    const raw = JSON.stringify(payload);
    return webhook.POST(
      new NextRequest('http://localhost:33000/api/github/webhook', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-github-delivery': randomBytes(16).toString('hex'),
          'x-hub-signature-256': sign(raw),
          'x-ceviora-client-ip': '198.51.100.72',
        },
        body: raw,
      }),
      {}
    );
  };
  const repoRow = () =>
    db.githubRepository.findFirstOrThrow({
      where: { githubRepositoryId: repositoryGhId },
    });
  const installationRow = () =>
    db.githubInstallation.findUniqueOrThrow({
      where: { githubInstallationId: installationGhId },
    });
  // The audit rows of this flow only (the database may hold rows of other files: the worker's rows have no user)
  let repositoryRowId = '';
  const githubAudits = () =>
    db.auditLog.findMany({
      where: {
        action: { startsWith: 'github.' },
        OR: [
          { userId: users['owner']?.id ?? '-' },
          { resourceId: { in: [teamId, repositoryRowId || '-'] } },
        ],
      },
      orderBy: { createdAt: 'asc' },
    });

  /** Every text / json column of every table: nothing of the lockfile's text may be in any of them. */
  const columnsContaining = async (needle: string) => {
    const columns = await db.$queryRaw<
      Array<{ table_name: string; column_name: string }>
    >`SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public'
        AND data_type IN ('text', 'character varying', 'json', 'jsonb', 'ARRAY')`;
    const hits: string[] = [];
    for (const { table_name, column_name } of columns) {
      const rows = await db.$queryRawUnsafe<Array<{ n: bigint }>>(
        `SELECT count(*)::bigint AS n FROM "${table_name}" WHERE "${column_name}"::text LIKE $1`,
        `%${needle}%`
      );
      if (Number(rows[0]!.n) > 0) hits.push(`${table_name}.${column_name}`);
    }
    return hits;
  };

  // Everything logged (arguments before redaction) is collected and searched for secrets
  const logged: string[] = [];
  const spies: Array<{ mockRestore: () => void }> = [];

  const assertNoSecretsInLogs = () => {
    const text = logged.join('\n');
    for (const secret of [OAUTH_CODE, USER_TOKEN, INSTALL_TOKEN])
      expect(text).not.toContain(secret);
    expect(text).not.toContain('Bearer ');
    for (const fragment of [...LOCK_FRAGMENTS, ...PAYLOAD_MARKERS])
      expect(text).not.toContain(fragment);
  };
  const assertDetailsAreIdsOnly = async () => {
    const rows = await githubAudits();
    const text = JSON.stringify(rows.map(r => r.details));
    expect(text).not.toContain(LOGIN);
    expect(text).not.toContain(REPO_NAME);
    expect(text).not.toContain(FULL_NAME);
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    process.env['GITHUB_APP_SLUG'] = 'ceviora-e2e';
    process.env['GITHUB_APP_CLIENT_ID'] = CLIENT_ID;
    process.env['GITHUB_APP_CLIENT_SECRET'] = 'client-secret-e2e-0123456789';
    process.env['GITHUB_APP_WEBHOOK_SECRET'] = WEBHOOK_SECRET;
    delete process.env['GITHUB_APP_WEBHOOK_SECRET_PREVIOUS'];
    vi.stubGlobal('fetch', webFetch);
    for (const level of ['debug', 'info', 'warn', 'error'] as const)
      spies.push(
        vi
          .spyOn(IsomorphicLogger.prototype, level)
          .mockImplementation((...args: unknown[]) => {
            logged.push(
              args
                .map(a =>
                  typeof a === 'string'
                    ? a
                    : a instanceof Error
                      ? `${a.message}\n${a.stack ?? ''}`
                      : JSON.stringify(a)
                )
                .join(' ')
            );
          })
      );

    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    const queue = await import('@/app/lib/supply-chain/notify-queue');
    queue.setNotifyQueueForTesting({ add: (async () => undefined) as never });
    const { runCheck } = await import('@/app/lib/supply-chain/check-service');

    start = await import('@/app/api/github/install/start/route');
    callback = await import('@/app/api/github/install/callback/route');
    webhook = await import('@/app/api/github/webhook/route');
    findings = await import('@/app/api/teams/[teamId]/findings/route');

    // 1. a team with an OWNER, and a known malicious version (a mirrored OSV record)
    teamId = (
      await db.team.create({
        data: { name: `e2e-${stamp}`, slug: `e2e-${stamp}` },
      })
    ).id;
    const user = await db.user.create({
      data: {
        email: `owner-e2e-${stamp}@example.test`,
        passwordHash: 'x',
        name: 'owner',
      },
    });
    await db.teamMember.create({
      data: { userId: user.id, teamId, role: 'OWNER' },
    });
    users['owner'] = {
      id: user.id,
      jwt: signAccessToken({ sub: user.id, email: user.email, role: 'USER' }),
    };
    await db.osvAdvisory.create({
      data: {
        id: advisoryId,
        modified: new Date(),
        isMalicious: true,
        aliases: [],
        summary: `Malicious code in ${evilName} (npm)`,
        raw: {},
        versions: {
          create: [{ ecosystem: 'npm', name: evilName, version: '1.0.1' }],
        },
      },
    });

    // runTick picks up every mark in the database: another file's leftovers would break the exact call lists below
    const strayInstallations = await db.githubInstallation.count({
      where: { repositoriesSyncRequestedAt: { not: null } },
    });
    const strayRepositories = await db.githubRepository.count({
      where: { syncRequestedAt: { not: null } },
    });
    expect(
      { strayInstallations, strayRepositories },
      'another test left GitHub sync marks behind; this file needs a database without them'
    ).toEqual({ strayInstallations: 0, strayRepositories: 0 });

    deps = {
      db,
      client: new GithubClient({ fetchImpl: workerFetch as typeof fetch }),
      signer: { sign: async () => 'c2lnbmF0dXJl' },
      appId: '12345',
      now: () => new Date(),
      gate: new RateLimitGate(() => new Date()),
      check: runCheck,
    };
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    for (const spy of spies) spy.mockRestore();
    if (!db) return;
    const installations = await db.githubInstallation.findMany({
      where: { teamId },
      select: { id: true },
    });
    await db.githubRepository.deleteMany({
      where: { installationId: { in: installations.map(i => i.id) } },
    });
    await db.githubInstallation.deleteMany({ where: { teamId } });
    await db.githubInstallState.deleteMany({ where: { teamId } });
    await db.auditLog.deleteMany({
      where: {
        OR: [
          { userId: users['owner']?.id },
          { resourceId: repositoryRowId || '-' },
          { resourceId: teamId },
        ],
      },
    });
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.osvAdvisory.deleteMany({ where: { id: advisoryId } });
    await db.team.deleteMany({ where: { id: teamId } });
    await db.user.deleteMany({
      where: { email: { endsWith: `-e2e-${stamp}@example.test` } },
    });
    await db.$disconnect();
  });

  // --- shared between the steps -----------------------------------------------------------------------------------
  let projectId = '';
  let state = '';
  const badLock = pnpmLock([
    [evilName, '1.0.1'],
    ['left-pad-e2e', '1.0.0'],
  ]);
  const cleanLock = pnpmLock([
    [evilName, '1.0.2'],
    ['left-pad-e2e', '1.0.0'],
  ]);
  const blobOf = (content: string) => hex40(`blob:${content}`);

  // ================================================================================================================
  it('2. POST /api/github/install/start returns the GitHub URL with a state and sets the state cookie', async () => {
    const r = await call(start.POST, 'POST', '/api/github/install/start', {
      as: 'owner',
      body: { teamId },
    });
    expect(r.status).toBe(200);
    const target = new URL(r.body.url);
    expect(`${target.origin}${target.pathname}`).toBe(
      'https://github.com/apps/ceviora-e2e/installations/new'
    );
    state = target.searchParams.get('state')!;
    expect(state.length).toBeGreaterThanOrEqual(43);
    expect(r.headers.get('set-cookie')).toContain(
      `${stateCookieName()}=${state}`
    );
    const row = await db.githubInstallState.findFirstOrThrow({
      where: { teamId },
    });
    expect(row.stateHash).toBe(
      createHash('sha256').update(state).digest('hex')
    );
    expect(row.stateHash).not.toContain(state);
  });

  // ================================================================================================================
  it('3. GET /api/github/install/callback binds the installation and marks the repository list for sync', async () => {
    const q = new URLSearchParams({
      code: OAUTH_CODE,
      state,
      installation_id: installationGhId.toString(),
      setup_action: 'install',
    });
    const r = await call(
      callback.GET,
      'GET',
      `/api/github/install/callback?${q}`,
      { as: 'owner', headers: { cookie: `${stateCookieName()}=${state}` } }
    );
    expect(r.status).toBe(303);
    const location = new URL(r.headers.get('location')!, 'http://localhost');
    expect(location.pathname).toBe('/dashboard/settings/github');
    expect(location.searchParams.get('github_install')).toBe('connected');
    expect(location.searchParams.get('team')).toBe(teamId);
    const row = await installationRow();
    expect(location.searchParams.get('installation')).toBe(row.id);
    expect(r.headers.get('location')).not.toContain(state);
    expect(r.headers.get('location')).not.toContain(OAUTH_CODE);

    expect(row.teamId).toBe(teamId);
    expect(row.boundById).toBe(users['owner']!.id);
    expect(row.accountLogin).toBe(LOGIN);
    expect(row.repositoriesSyncRequestedAt).not.toBeNull();
    expect(row.removedAt).toBeNull();
    expect(revoked).toBe(1);
    // the order of the calls GitHub got from the web side
    const web = asked.filter(a => a.side === 'web').map(a => a.path);
    expect(web[0]).toBe('https://github.com/login/oauth/access_token');
    expect(web).toContain('https://api.github.com/user');
    expect(web.at(-1)).toBe(
      `https://api.github.com/applications/${CLIENT_ID}/grant`
    );
    expect(
      (await db.githubInstallState.findFirstOrThrow({ where: { teamId } }))
        .usedAt
    ).not.toBeNull();

    expect((await githubAudits()).map(a => a.action)).toEqual(
      expect.arrayContaining([
        'github.install.start',
        'github.install.callback',
      ])
    );
    await assertDetailsAreIdsOnly();
    assertNoSecretsInLogs();
  });

  // ================================================================================================================
  it('4. one tick lists the repository, makes the project, parses the lockfile, matches and records the first sync', async () => {
    github.repo = {
      headSha: hex40('head-1'),
      blobSha: blobOf(badLock),
      lockfile: badLock,
    };
    const { result, asked: calls } = await tickAsked();
    expect(result.installations).toBe(1);
    expect(result.repositories).toEqual(['synced']);

    // the order of GitHub's calls: probe, token (no repo scope), list, token (one repo), repo, ref, tree, blob
    expect(
      calls.map(c => c.replace(/\/(installations|repositories)\/\d+/, '/$1/N'))
    ).toEqual([
      'GET /app/installations/N',
      'POST /app/installations/N/access_tokens',
      'GET /installation/repositories?per_page=50&page=1',
      'POST /app/installations/N/access_tokens',
      'GET /repositories/N',
      'GET /repositories/N/git/ref/heads/main',
      'GET /repositories/N/git/trees/' + hex40('head-1'),
      'GET /repositories/N/git/blobs/' + blobOf(badLock),
    ]);
    // the lockfile went through the real worker_threads parse and it produced a result
    expect(parsed.results).toEqual([{ ok: true }]);

    const inst = await installationRow();
    expect(inst.repositoriesSyncRequestedAt).toBeNull();
    const repo = await repoRow();
    expect(repo).toMatchObject({
      fullName: FULL_NAME,
      defaultBranch: 'main',
      private: true,
      enabled: true,
      syncStatus: SYNC_STATUS.ok,
      lastSyncedSha: hex40('head-1'),
      lastLockfileSha: blobOf(badLock),
      syncRequestedAt: null,
      requestedSha: null,
    });
    expect(repo.lastSyncedAt).not.toBeNull();
    projectId = repo.projectId!;
    repositoryRowId = repo.id;
    const project = await db.supplyChainProject.findUniqueOrThrow({
      where: { id: projectId },
    });
    expect(project).toMatchObject({ teamId, name: FULL_NAME });

    const found = await db.projectFinding.findMany({ where: { projectId } });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      advisoryId,
      ecosystem: 'npm',
      name: evilName,
      version: '1.0.1',
      isMalicious: true,
      resolvedAt: null,
    });
    expect(
      await db.projectRefHead.count({ where: { projectId, ref: 'main' } })
    ).toBe(1);

    const first = (await githubAudits()).filter(
      a => a.action === GITHUB_AUDIT_ACTIONS.firstSyncSuccess
    );
    expect(first).toHaveLength(1);
    expect(first[0]!.resourceId).toBe(repo.id);
    expect(first[0]!.details).toEqual({
      installationId: installationGhId.toString(),
      repositoryId: repositoryGhId.toString(),
      components: 2,
    });

    await assertDetailsAreIdsOnly();
    assertNoSecretsInLogs();
  });

  // ================================================================================================================
  it('ADR: no column of any table holds a fragment of the lockfile, and no token or code is stored', async () => {
    // positive control: the scan does find what is stored (the package name the match needs)
    expect(await columnsContaining(evilName)).not.toEqual([]);
    for (const fragment of [
      ...LOCK_FRAGMENTS,
      INSTALL_TOKEN,
      USER_TOKEN,
      OAUTH_CODE,
    ])
      expect(await columnsContaining(fragment), fragment).toEqual([]);
  });

  // ================================================================================================================
  it('5a. a push with a new sha but the same lockfile blob skips the match and only touches lastSeenAt', async () => {
    const newHead = hex40('head-2');
    const before = await db.projectRefHead.findUniqueOrThrow({
      where: { projectId_ref: { projectId, ref: 'main' } },
    });
    const findingsBefore = await db.projectFinding.findMany({
      where: { projectId },
    });
    github.repo = {
      headSha: newHead,
      blobSha: blobOf(badLock),
      lockfile: badLock,
    };
    await new Promise(r => setTimeout(r, 15));
    const res = await deliver(
      'push',
      pushPayload(newHead, repositoryGhId, installationGhId)
    );
    expect(res.status).toBe(202);
    expect(await repoRow()).toMatchObject({ requestedSha: newHead });
    expect((await repoRow()).syncRequestedAt).not.toBeNull();

    parsed.results.length = 0;
    const { result, asked: calls } = await tickAsked();
    expect(result.repositories).toEqual(['unchanged']);
    // a push does not list the installation's repositories again
    expect(result.installations).toBe(0);
    // the tree was read to compare the blob, the blob itself and the parse were skipped (ADR §7: 4 calls)
    expect(
      calls.map(c => c.replace(/\/(installations|repositories)\/\d+/, '/$1/N'))
    ).toEqual([
      'POST /app/installations/N/access_tokens',
      'GET /repositories/N',
      'GET /repositories/N/git/ref/heads/main',
      'GET /repositories/N/git/trees/' + newHead,
    ]);
    expect(parsed.results).toEqual([]);

    const after = await db.projectRefHead.findUniqueOrThrow({
      where: { projectId_ref: { projectId, ref: 'main' } },
    });
    expect(after.snapshotId).toBe(before.snapshotId);
    expect(after.lastSeenAt.getTime()).toBeGreaterThan(
      before.lastSeenAt.getTime()
    );
    expect(await db.projectFinding.findMany({ where: { projectId } })).toEqual(
      findingsBefore
    );
    const repo = await repoRow();
    expect(repo).toMatchObject({
      syncStatus: SYNC_STATUS.ok,
      lastSyncedSha: newHead,
      lastLockfileSha: blobOf(badLock),
      syncRequestedAt: null,
      requestedSha: null,
    });
    // the first-sync row is written once only
    expect(
      (await githubAudits()).filter(
        a => a.action === GITHUB_AUDIT_ACTIONS.firstSyncSuccess
      )
    ).toHaveLength(1);
    assertNoSecretsInLogs();
  });

  // ================================================================================================================
  it('5b. a push whose lockfile no longer has the malicious version is matched again and the finding resolves', async () => {
    const newHead = hex40('head-3');
    github.repo = {
      headSha: newHead,
      blobSha: blobOf(cleanLock),
      lockfile: cleanLock,
    };
    const res = await deliver(
      'push',
      pushPayload(newHead, repositoryGhId, installationGhId)
    );
    expect(res.status).toBe(202);

    parsed.results.length = 0;
    const { result, asked: calls } = await tickAsked();
    expect(result.repositories).toEqual(['synced']);
    expect(result.installations).toBe(0);
    // ADR §7: 5 calls when the lockfile changed
    expect(
      calls.map(c => c.replace(/\/(installations|repositories)\/\d+/, '/$1/N'))
    ).toEqual([
      'POST /app/installations/N/access_tokens',
      'GET /repositories/N',
      'GET /repositories/N/git/ref/heads/main',
      'GET /repositories/N/git/trees/' + newHead,
      'GET /repositories/N/git/blobs/' + blobOf(cleanLock),
    ]);
    expect(parsed.results).toEqual([{ ok: true }]);

    expect(await repoRow()).toMatchObject({
      syncStatus: SYNC_STATUS.ok,
      lastSyncedSha: newHead,
      lastLockfileSha: blobOf(cleanLock),
      syncRequestedAt: null,
    });
    const found = await db.projectFinding.findMany({ where: { projectId } });
    expect(found).toHaveLength(1);
    expect(found[0]!.version).toBe('1.0.1');
    expect(found[0]!.resolvedAt).not.toBeNull();
    expect(await db.projectRefHead.count({ where: { projectId } })).toBe(1);
    for (const fragment of [...LOCK_FRAGMENTS, ...PAYLOAD_MARKERS])
      expect(await columnsContaining(fragment), fragment).toEqual([]);
    assertNoSecretsInLogs();
  });

  // ================================================================================================================
  it('6. the inbox API lists the finding (malicious, resolved but not acknowledged) and records the first view once', async () => {
    const view = () =>
      call(findings.GET, 'GET', `/api/teams/${teamId}/findings`, {
        as: 'owner',
        params: { teamId },
      });
    const r = await view();
    expect(r.status).toBe(200);
    const rows = r.body.findings as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: evilName,
      version: '1.0.1',
      isMalicious: true,
    });
    expect(rows[0]!['resolvedAt']).not.toBeNull();
    for (let i = 0; i < 2; i++) expect((await view()).status).toBe(200);

    const seen = await db.auditLog.findMany({
      where: {
        action: GITHUB_AUDIT_ACTIONS.inboxFirstView,
        resourceId: teamId,
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.userId).toBe(users['owner']!.id);
    expect(seen[0]!.details).toEqual({
      teamId,
      githubInstallationId: installationGhId.toString(),
      findingsMalicious: 1,
      findingsVulnerable: 0,
    });
    await assertDetailsAreIdsOnly();
    assertNoSecretsInLogs();
  });

  // ================================================================================================================
  it('7. installation.deleted marks the installation; the next tick asks GitHub (404) and removes it, repositories disabled', async () => {
    github.installationGone = true;
    const res = await deliver('installation', {
      action: 'deleted',
      installation: { id: Number(installationGhId) },
    });
    expect(res.status).toBe(202);
    expect(
      (await installationRow()).repositoriesSyncRequestedAt
    ).not.toBeNull();
    expect((await installationRow()).removedAt).toBeNull();

    const { result, asked: calls } = await tickAsked();
    expect(result.installations).toBe(1);
    // only the probe: nothing is read from a repository of a removed installation
    expect(
      calls.map(c => c.replace(/\/(installations|repositories)\/\d+/, '/$1/N'))
    ).toEqual(['GET /app/installations/N']);
    const inst = await installationRow();
    expect(inst.removedAt).not.toBeNull();
    expect(inst.repositoriesSyncRequestedAt).toBeNull();
    const repo = await repoRow();
    expect(repo.enabled).toBe(false);
    expect(repo.projectId).toBe(projectId);

    // a later push for the removed installation is ignored
    // a later push for the removed installation is ignored because of removedAt alone: turn the repository back on
    // first, so the `enabled` condition does not hide it
    await db.githubRepository.update({
      where: { id: repo.id },
      data: { enabled: true },
    });
    const loggedBefore = logged.length;
    const push = await deliver(
      'push',
      pushPayload(hex40('head-4'), repositoryGhId, installationGhId)
    );
    expect(push.status).toBe(202);
    expect((await repoRow()).syncRequestedAt).toBeNull();
    expect(logged.slice(loggedBefore).join('\n')).toContain('push-ignored');

    await assertDetailsAreIdsOnly();
    // the log capture is live (otherwise the secret checks above would pass for nothing)
    expect(logged.join('\n')).toContain('GitHub webhook handled');
    assertNoSecretsInLogs();
    for (const fragment of [
      ...LOCK_FRAGMENTS,
      ...PAYLOAD_MARKERS,
      INSTALL_TOKEN,
      USER_TOKEN,
      OAUTH_CODE,
    ])
      expect(await columnsContaining(fragment), fragment).toEqual([]);
  });
});

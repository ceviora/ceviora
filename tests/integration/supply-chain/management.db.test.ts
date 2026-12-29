// @vitest-environment node
/**
 * Supply-chain project and token management API against a real PostgreSQL (ADR-0023 §4 / §5). Only the user JWT is
 * minted here (signAccessToken); the routes, the authorization and the database are the real ones.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/management.db.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { ciRateLimit } from '@/app/lib/supply-chain/ci-rate-limit';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('supply-chain management API against PostgreSQL', () => {
  let db: PrismaClient;
  let projects: { GET: Handler; POST: Handler };
  let project: { GET: Handler; DELETE: Handler };
  let tokens: { GET: Handler; POST: Handler };
  let tokenOne: { DELETE: Handler };
  let ciCheck: Handler;

  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  let teamA: string;
  let teamB: string;
  let projectA: string;
  let projectB: string;

  const call = callerFor(users, { clientIp: '198.51.100.20' });

  const issue = (as: string, project = projectA, expiresInDays = 30) =>
    call(tokens.POST, 'POST', `/api/supply-chain/projects/${project}/tokens`, {
      as,
      params: { id: project },
      body: { name: 'ci', expiresInDays },
    });
  const list = (as: string, project = projectA) =>
    call(tokens.GET, 'GET', `/api/supply-chain/projects/${project}/tokens`, {
      as,
      params: { id: project },
    });
  const check = async (token: string) => {
    const response = await ciCheck(
      new NextRequest('http://localhost:33000/api/ci/check', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ceviora-client-ip': '198.51.100.21',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          ref: 'main',
          lockfileKind: 'pnpm-lock',
          components: [
            {
              ecosystem: 'npm',
              name: 'react',
              version: '19.3.1',
              direct: true,
              dev: false,
            },
          ],
        }),
      }),
      {}
    );
    return response.status;
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    process.env['SUPPLY_CHAIN_TOKEN_ISSUE_ENABLED'] = 'true';
    // the rate limiter is its own test (management-rate-limit.db.test.ts); the flag must not leak in from there
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });

    const teamARow = await db.team.create({
      data: { name: `mgmt-a-${stamp}`, slug: `mgmt-a-${stamp}` },
    });
    const teamBRow = await db.team.create({
      data: { name: `mgmt-b-${stamp}`, slug: `mgmt-b-${stamp}` },
    });
    teamA = teamARow.id;
    teamB = teamBRow.id;

    const member = async (
      name: string,
      team: string | null,
      role: 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER',
      leftAt: Date | null = null
    ) => {
      const user = await db.user.create({
        data: {
          email: `${name}-${stamp}@example.test`,
          passwordHash: 'x',
          name,
        },
      });
      if (team)
        await db.teamMember.create({
          data: { userId: user.id, teamId: team, role, leftAt },
        });
      users[name] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email: user.email, role: 'USER' }),
      };
    };
    await member('owner', teamA, 'OWNER');
    await member('admin', teamA, 'ADMIN');
    await member('member', teamA, 'MEMBER');
    await member('viewer', teamA, 'VIEWER');
    await member('left', teamA, 'OWNER', new Date(Date.now() - 1000));
    await member('outsider', teamB, 'OWNER');
    await member('nobody', null, 'MEMBER');

    projectA = (
      await db.supplyChainProject.create({
        data: { teamId: teamA, name: 'web', slug: 'web' },
      })
    ).id;
    projectB = (
      await db.supplyChainProject.create({
        data: { teamId: teamB, name: 'other', slug: 'other' },
      })
    ).id;

    projects = await import('@/app/api/supply-chain/projects/route');
    project = await import('@/app/api/supply-chain/projects/[id]/route');
    tokens = await import('@/app/api/supply-chain/projects/[id]/tokens/route');
    tokenOne =
      await import('@/app/api/supply-chain/projects/[id]/tokens/[tokenId]/route');
    ({ POST: ciCheck } = await import('@/app/api/ci/check/route'));
  });

  beforeEach(async () => {
    ciRateLimit.reset();
    await db.supplyChainProject.deleteMany({
      where: {
        teamId: { in: [teamA, teamB] },
        id: { notIn: [projectA, projectB] },
      },
    });
    await db.team.updateMany({
      where: { id: { in: [teamA, teamB] } },
      data: { deletedAt: null, isActive: true },
    });
    await db.supplyChainProject.update({
      where: { id: projectA },
      data: { slug: 'web' },
    });
    await db.projectToken.deleteMany({
      where: { projectId: { in: [projectA, projectB] } },
    });
    await db.supplyChainProject.updateMany({
      where: { id: { in: [projectA, projectB] } },
      data: { deletedAt: null },
    });
    await db.osvSyncRun.deleteMany({});
    await db.osvSyncRun.create({
      data: { ecosystem: 'npm', status: 'succeeded', finishedAt: new Date() },
    });
  });

  afterAll(async () => {
    if (!db) return;
    const ids = Object.values(users).map(u => u.id);
    await db.auditLog.deleteMany({ where: { userId: { in: ids } } });
    await db.team.deleteMany({ where: { id: { in: [teamA, teamB] } } });
    await db.user.deleteMany({ where: { id: { in: ids } } });
    await db.$disconnect();
  });

  describe('authentication', () => {
    it('answers 401 to every route without a user session', async () => {
      const id = projectA;
      const attempts = [
        call(projects.GET, 'GET', '/api/supply-chain/projects'),
        call(projects.POST, 'POST', '/api/supply-chain/projects', {
          body: { teamId: teamA, name: 'x', slug: 'x' },
        }),
        call(project.GET, 'GET', `/p/${id}`, { params: { id } }),
        call(project.DELETE, 'DELETE', `/p/${id}`, { params: { id } }),
        call(tokens.GET, 'GET', `/p/${id}/tokens`, { params: { id } }),
        call(tokens.POST, 'POST', `/p/${id}/tokens`, {
          params: { id },
          body: { name: 'ci', expiresInDays: 1 },
        }),
        call(tokenOne.DELETE, 'DELETE', `/p/${id}/tokens/x`, {
          params: { id, tokenId: 'x' },
        }),
      ];
      for (const result of await Promise.all(attempts))
        expect(result.status).toBe(401);
    });

    it('does not accept a project token as a credential', async () => {
      const issued = await issue('owner');
      const response = await call(
        projects.GET,
        'GET',
        '/api/supply-chain/projects',
        { bearer: issued.body.secret }
      );
      expect(response.status).toBe(401);
    });

    it('refuses a state change authenticated by the cookie from another origin', async () => {
      const response = await call(
        projects.POST,
        'POST',
        '/api/supply-chain/projects',
        {
          headers: {
            cookie: `access_token=${users['owner']!.jwt}`,
            origin: 'http://evil.example',
          },
          body: { teamId: teamA, name: 'csrf', slug: 'csrf' },
        }
      );
      expect(response.status).toBe(403);
      expect(
        await db.supplyChainProject.count({
          where: { teamId: teamA, slug: 'csrf' },
        })
      ).toBe(0);
    });
  });

  describe('projects', () => {
    it('lists only the projects of teams the user belongs to, without deleted ones', async () => {
      const mine = await call(
        projects.GET,
        'GET',
        '/api/supply-chain/projects',
        { as: 'member' }
      );
      expect(mine.status).toBe(200);
      expect(mine.headers.get('cache-control')).toBe('no-store');
      expect(mine.body.projects.map((p: { id: string }) => p.id)).toEqual([
        projectA,
      ]);
      expect(mine.body.projects[0]).toMatchObject({
        role: 'MEMBER',
        team: { id: teamA, name: `mgmt-a-${stamp}` },
      });

      await db.supplyChainProject.update({
        where: { id: projectA },
        data: { deletedAt: new Date() },
      });
      const after = await call(
        projects.GET,
        'GET',
        '/api/supply-chain/projects',
        { as: 'member' }
      );
      expect(after.body.projects).toEqual([]);

      for (const who of ['left', 'nobody']) {
        const r = await call(
          projects.GET,
          'GET',
          '/api/supply-chain/projects',
          {
            as: who,
          }
        );
        expect(r.body.projects).toEqual([]);
      }
    });

    it('lets OWNER and ADMIN create a project and records it', async () => {
      const created = await call(
        projects.POST,
        'POST',
        '/api/supply-chain/projects',
        {
          as: 'admin',
          body: { teamId: teamA, name: ' API ', slug: `api-${stamp}` },
        }
      );
      expect(created.status).toBe(201);
      expect(created.body.project).toMatchObject({
        teamId: teamA,
        name: 'API',
        slug: `api-${stamp}`,
      });
      const log = await db.auditLog.findFirst({
        where: {
          action: 'supply_chain.project.create',
          resourceId: created.body.project.id,
        },
      });
      expect(log).toMatchObject({
        userId: users['admin']!.id,
        ipAddress: '198.51.100.20',
      });
    });

    it('answers 404 when MEMBER, VIEWER, a former member or an outsider tries to create', async () => {
      for (const who of ['member', 'viewer', 'left', 'outsider', 'nobody']) {
        const r = await call(
          projects.POST,
          'POST',
          '/api/supply-chain/projects',
          {
            as: who,
            body: { teamId: teamA, name: 'n', slug: `no-${who}` },
          }
        );
        expect(r.status).toBe(404);
      }
      // the team that does not exist answers the same
      const missing = await call(
        projects.POST,
        'POST',
        '/api/supply-chain/projects',
        {
          as: 'owner',
          body: { teamId: crypto.randomUUID(), name: 'n', slug: 'no-team' },
        }
      );
      expect(missing.status).toBe(404);
      expect(
        await db.supplyChainProject.count({
          where: { slug: { startsWith: 'no-' } },
        })
      ).toBe(0);
    });

    it('rejects a taken slug with 409, including a slug raced by two requests', async () => {
      const taken = await call(
        projects.POST,
        'POST',
        '/api/supply-chain/projects',
        { as: 'owner', body: { teamId: teamA, name: 'again', slug: 'web' } }
      );
      expect(taken.status).toBe(409);
      expect(taken.body).toEqual({
        error: 'Slug already in use',
        code: 'SLUG_TAKEN',
      });
      // the unique index alone refused it: no second row
      expect(
        await db.supplyChainProject.count({
          where: { teamId: teamA, slug: 'web' },
        })
      ).toBe(1);

      const slug = `race-${stamp}`;
      const results = await Promise.all(
        [1, 2, 3].map(() =>
          call(projects.POST, 'POST', '/api/supply-chain/projects', {
            as: 'owner',
            body: { teamId: teamA, name: 'race', slug },
          })
        )
      );
      expect(results.map(r => r.status).sort()).toEqual([201, 409, 409]);
    });

    it.each([
      ['uppercase slug', { slug: 'Web' }],
      ['underscore slug', { slug: 'a_b' }],
      ['leading hyphen', { slug: '-a' }],
      ['double hyphen', { slug: 'a--b' }],
      ['empty name', { name: '   ' }],
      ['long name', { name: 'n'.repeat(256) }],
      ['non-uuid team', { teamId: 'not-a-uuid' }],
      ['unknown field', { role: 'OWNER' }],
    ])('rejects %s with 400', async (_label, override) => {
      const r = await call(
        projects.POST,
        'POST',
        '/api/supply-chain/projects',
        {
          as: 'owner',
          body: { teamId: teamA, name: 'ok', slug: 'ok-slug', ...override },
        }
      );
      expect(r.status).toBe(400);
    });

    it('rejects a body that is not JSON and an oversized body with 400', async () => {
      const bad = await projects.POST(
        new NextRequest('http://localhost:33000/api/supply-chain/projects', {
          method: 'POST',
          headers: { authorization: `Bearer ${users['owner']!.jwt}` },
          body: '{not json',
        }),
        {}
      );
      expect(bad.status).toBe(400);
      const big = await call(
        projects.POST,
        'POST',
        '/api/supply-chain/projects',
        {
          as: 'owner',
          body: { teamId: teamA, name: 'x'.repeat(10_000), slug: 'big' },
        }
      );
      expect(big.status).toBe(400);
    });

    it('lets any active member read a project, and answers the same 404 for others and for a missing one', async () => {
      for (const who of ['owner', 'admin', 'member', 'viewer']) {
        const r = await call(project.GET, 'GET', `/p/${projectA}`, {
          as: who,
          params: { id: projectA },
        });
        expect(r.status).toBe(200);
        expect(r.body.project.id).toBe(projectA);
        expect(r.body.role).toBe(who.toUpperCase());
        expect(r.body.project.team).toEqual({
          id: teamA,
          name: `mgmt-a-${stamp}`,
        });
      }
      const results = await Promise.all(
        [
          ['outsider', projectA],
          ['left', projectA],
          ['nobody', projectA],
          ['owner', crypto.randomUUID()],
          ['owner', 'not-a-uuid'],
        ].map(([who, id]) =>
          call(project.GET, 'GET', `/p/${id}`, { as: who, params: { id } })
        )
      );
      for (const r of results) {
        expect(r.status).toBe(404);
        expect(r.body).toEqual({ error: 'Not found' });
      }
    });

    it('deletes softly, revokes every token, and records it', async () => {
      const one = await issue('owner');
      const two = await issue('owner');
      expect([one.status, two.status]).toEqual([201, 201]);
      await db.projectToken.update({
        where: { id: two.body.token.id },
        data: { revokedAt: new Date(Date.now() - 60_000) },
      });
      const alreadyRevoked = await db.projectToken.findUniqueOrThrow({
        where: { id: two.body.token.id },
      });

      const r = await call(project.DELETE, 'DELETE', `/p/${projectA}`, {
        as: 'admin',
        params: { id: projectA },
      });
      expect(r.status).toBe(200);

      const row = await db.supplyChainProject.findUniqueOrThrow({
        where: { id: projectA },
      });
      expect(row.deletedAt).not.toBeNull();
      const rows = await db.projectToken.findMany({
        where: { projectId: projectA },
      });
      expect(rows.every(t => t.revokedAt !== null)).toBe(true);
      // a token revoked earlier keeps its own revocation time
      expect(
        rows.find(t => t.id === alreadyRevoked.id)!.revokedAt!.getTime()
      ).toBe(alreadyRevoked.revokedAt!.getTime());
      // the deleted token can no longer be used by CI
      expect(await check(one.body.secret)).toBe(401);

      const gone = await call(project.GET, 'GET', `/p/${projectA}`, {
        as: 'owner',
        params: { id: projectA },
      });
      expect(gone.status).toBe(404);
      const again = await call(project.DELETE, 'DELETE', `/p/${projectA}`, {
        as: 'owner',
        params: { id: projectA },
      });
      expect(again.status).toBe(404);

      const log = await db.auditLog.findFirst({
        where: { action: 'supply_chain.project.delete', resourceId: projectA },
      });
      expect(log?.details).toMatchObject({
        projectId: projectA,
        slug: 'web',
        revokedTokenIds: [one.body.token.id],
      });
      // the slug is released: the same one can be used again
      expect(row.slug).toBe(`deleted-${projectA}`);
      const reused = await call(
        projects.POST,
        'POST',
        '/api/supply-chain/projects',
        { as: 'owner', body: { teamId: teamA, name: 'web again', slug: 'web' } }
      );
      expect(reused.status).toBe(201);
    });

    it('does not let MEMBER or an outsider delete', async () => {
      for (const who of ['member', 'viewer', 'outsider', 'left']) {
        const r = await call(project.DELETE, 'DELETE', `/p/${projectA}`, {
          as: who,
          params: { id: projectA },
        });
        expect(r.status).toBe(404);
      }
      expect(
        (
          await db.supplyChainProject.findUniqueOrThrow({
            where: { id: projectA },
          })
        ).deletedAt
      ).toBeNull();
    });
  });

  describe('tokens', () => {
    it('issues a token whose plaintext is in the response only, and the list never shows it or the hash', async () => {
      const issued = await issue('owner', projectA, 90);
      expect(issued.status).toBe(201);
      expect(issued.headers.get('cache-control')).toBe('no-store');
      const plaintext: string = issued.body.secret;
      expect(plaintext).toMatch(/^cvr_[0-9a-f]{16}_/);
      expect(issued.body.token).toMatchObject({
        name: 'ci',
        scopes: ['check:submit'],
        prefix: plaintext.split('_')[1],
      });
      const days =
        (new Date(issued.body.token.expiresAt).getTime() - Date.now()) /
        86_400_000;
      expect(days).toBeGreaterThan(89.9);
      expect(days).toBeLessThan(90.1);

      const listed = await list('admin');
      expect(listed.status).toBe(200);
      expect(listed.headers.get('cache-control')).toBe('no-store');
      const text = JSON.stringify(listed.body);
      const stored = await db.projectToken.findFirstOrThrow({
        where: { projectId: projectA },
      });
      expect(text).not.toContain(plaintext);
      expect(text).not.toContain(stored.tokenHash);
      expect(text).not.toContain('tokenHash');
      expect(listed.body.tokens[0]).toMatchObject({
        id: stored.id,
        prefix: stored.prefix,
        name: 'ci',
        scopes: ['check:submit'],
        revokedAt: null,
        lastUsedAt: null,
        createdBy: { id: users['owner']!.id },
        issuerLeft: false,
      });
      expect(Object.keys(listed.body.tokens[0]).sort()).toEqual(
        [
          'createdAt',
          'createdBy',
          'expiresAt',
          'id',
          'issuerLeft',
          'lastUsedAt',
          'name',
          'prefix',
          'revokedAt',
          'scopes',
        ].sort()
      );
    });

    it('answers 404 to MEMBER, VIEWER, a former member and an outsider, for list, issue and revoke', async () => {
      const issued = await issue('owner');
      const tokenId = issued.body.token.id;
      for (const who of ['member', 'viewer', 'left', 'outsider', 'nobody']) {
        expect((await list(who)).status).toBe(404);
        expect((await issue(who)).status).toBe(404);
        const revoke = await call(
          tokenOne.DELETE,
          'DELETE',
          `/p/${projectA}/tokens/${tokenId}`,
          { as: who, params: { id: projectA, tokenId } }
        );
        expect(revoke.status).toBe(404);
      }
      expect(
        await db.projectToken.count({
          where: { projectId: projectA, revokedAt: null },
        })
      ).toBe(1);
    });

    it('answers the same 404 for another team project and for one that does not exist', async () => {
      const other = await list('owner', projectB);
      const missing = await list('owner', crypto.randomUUID());
      const otherIssue = await issue('owner', projectB);
      const missingIssue = await issue('owner', crypto.randomUUID());
      for (const r of [other, missing, otherIssue, missingIssue]) {
        expect(r.status).toBe(404);
        expect(r.body).toEqual({ error: 'Not found' });
      }
      expect(
        await db.projectToken.count({ where: { projectId: projectB } })
      ).toBe(0);
    });

    it('refuses the third active token with 409, and counts revoked and expired tokens as inactive', async () => {
      expect((await issue('owner')).status).toBe(201);
      const second = await issue('admin');
      expect(second.status).toBe(201);
      const third = await issue('owner');
      expect(third.status).toBe(409);
      expect(third.body).toEqual({
        error: 'Too many active tokens',
        code: 'TOO_MANY_ACTIVE_TOKENS',
      });

      // revoking one frees a slot
      await call(
        tokenOne.DELETE,
        'DELETE',
        `/p/${projectA}/tokens/${second.body.token.id}`,
        {
          as: 'owner',
          params: { id: projectA, tokenId: second.body.token.id },
        }
      );
      expect((await issue('owner')).status).toBe(201);
      expect((await issue('owner')).status).toBe(409);

      // an expired token is not active either
      await db.projectToken.updateMany({
        where: { projectId: projectA, revokedAt: null },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      expect((await issue('owner')).status).toBe(201);
    });

    it('refuses a token for a project fed by a GitHub repository with 409 PROJECT_BOUND_TO_GITHUB, and writes nothing', async () => {
      const inst = await db.githubInstallation.create({
        data: {
          githubInstallationId:
            BigInt(7_000_000_000) + BigInt(Date.now() % 1_000_000),
          teamId: teamA,
          githubAccountId: 1n,
          accountLogin: 'octo',
          accountType: 'Organization',
          repositorySelection: 'selected',
          permissions: {},
        },
      });
      const bound = await db.supplyChainProject.create({
        data: { teamId: teamA, name: 'fed', slug: `fed-${stamp}` },
      });
      await db.githubRepository.create({
        data: {
          installationId: inst.id,
          githubRepositoryId: BigInt(Date.now()),
          fullName: 'octo/fed',
          private: true,
          defaultBranch: 'main',
          projectId: bound.id,
        },
      });
      try {
        const response = await issue('owner', bound.id);
        expect(response.status).toBe(409);
        expect(response.body).toEqual({
          error: 'This project is fed by a GitHub repository',
          code: 'PROJECT_BOUND_TO_GITHUB',
        });
        expect(
          await db.projectToken.count({ where: { projectId: bound.id } })
        ).toBe(0);
        // and a project that is not bound still gets one
        expect((await issue('owner')).status).toBe(201);
      } finally {
        await db.githubInstallation.delete({ where: { id: inst.id } });
        await db.supplyChainProject.delete({ where: { id: bound.id } });
      }
    });

    it('never lets concurrent issues pass the limit', async () => {
      const auditCount = () =>
        db.auditLog.count({
          where: {
            action: 'supply_chain.token.issue',
            details: { path: ['projectId'], equals: projectA },
          },
        });
      const auditBefore = await auditCount();
      const results = await Promise.all(
        Array.from({ length: 5 }, () => issue('owner'))
      );
      const statuses = results.map(r => r.status).sort();
      expect(statuses).toEqual([201, 201, 409, 409, 409]);
      expect(
        await db.projectToken.count({
          where: { projectId: projectA, revokedAt: null },
        })
      ).toBe(2);
      expect((await auditCount()) - auditBefore).toBe(2);
    });

    it.each([
      ['zero days', { expiresInDays: 0 }],
      ['366 days', { expiresInDays: 366 }],
      ['fractional days', { expiresInDays: 1.5 }],
      ['string days', { expiresInDays: '30' }],
      ['missing days', { expiresInDays: undefined }],
      ['empty name', { name: '' }],
      ['long name', { name: 'n'.repeat(101) }],
      ['a chosen scope', { scopes: ['admin'] }],
    ])('rejects %s with 400 and issues nothing', async (_label, override) => {
      const r = await call(tokens.POST, 'POST', `/p/${projectA}/tokens`, {
        as: 'owner',
        params: { id: projectA },
        body: { name: 'ci', expiresInDays: 30, ...override },
      });
      expect(r.status).toBe(400);
      expect(
        await db.projectToken.count({ where: { projectId: projectA } })
      ).toBe(0);
    });

    it('accepts the bounds 1 and 365 days', async () => {
      expect((await issue('owner', projectA, 1)).status).toBe(201);
      expect((await issue('owner', projectA, 365)).status).toBe(201);
    });

    it('lets an issued token submit to /api/ci/check, and a revoked one gets 401', async () => {
      const issued = await issue('owner');
      expect(await check(issued.body.secret)).not.toBe(401);
      expect(await check(issued.body.secret)).toBe(200);

      const tokenId = issued.body.token.id;
      const revoke = () =>
        call(tokenOne.DELETE, 'DELETE', `/p/${projectA}/tokens/${tokenId}`, {
          as: 'admin',
          params: { id: projectA, tokenId },
        });
      const first = await revoke();
      expect(first.status).toBe(200);
      expect(await check(issued.body.secret)).toBe(401);

      // idempotent: the same revocation time, and no second audit record
      const second = await revoke();
      expect(second.status).toBe(200);
      expect(second.body.revokedAt).toBe(first.body.revokedAt);
      expect(
        await db.auditLog.count({
          where: { action: 'supply_chain.token.revoke', resourceId: tokenId },
        })
      ).toBe(1);
    });

    it('answers 404 when the token belongs to another project, or does not exist', async () => {
      const mine = await issue('owner');
      const foreign = await db.projectToken.create({
        data: {
          projectId: projectB,
          name: 'b',
          prefix: `b${stamp}`.slice(0, 16),
          tokenHash: 'h'.repeat(64),
          scopes: ['check:submit'],
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      for (const tokenId of [foreign.id, crypto.randomUUID(), 'nope']) {
        const r = await call(
          tokenOne.DELETE,
          'DELETE',
          `/p/${projectA}/tokens/${tokenId}`,
          { as: 'owner', params: { id: projectA, tokenId } }
        );
        expect(r.status).toBe(404);
      }
      expect(
        (await db.projectToken.findUniqueOrThrow({ where: { id: foreign.id } }))
          .revokedAt
      ).toBeNull();
      expect(
        (
          await db.projectToken.findUniqueOrThrow({
            where: { id: mine.body.token.id },
          })
        ).revokedAt
      ).toBeNull();
    });

    it('flags a token whose issuer left the team, and keeps the others unflagged', async () => {
      const byOwner = await issue('owner');
      const byAdmin = await issue('admin');
      await db.teamMember.update({
        where: {
          userId_teamId: { userId: users['admin']!.id, teamId: teamA },
        },
        data: { leftAt: new Date() },
      });
      try {
        const listed = await list('owner');
        const flag = (id: string) =>
          listed.body.tokens.find((t: { id: string }) => t.id === id)
            .issuerLeft;
        expect(flag(byAdmin.body.token.id)).toBe(true);
        expect(flag(byOwner.body.token.id)).toBe(false);
        // and the one who left can no longer reach the project at all
        expect((await list('admin')).status).toBe(404);
      } finally {
        await db.teamMember.update({
          where: {
            userId_teamId: { userId: users['admin']!.id, teamId: teamA },
          },
          data: { leftAt: null },
        });
      }
    });

    it('flags a token whose issuer account no longer exists', async () => {
      const issued = await issue('owner');
      await db.projectToken.update({
        where: { id: issued.body.token.id },
        data: { createdById: null },
      });
      const listed = await list('owner');
      expect(listed.body.tokens[0]).toMatchObject({
        createdBy: null,
        issuerLeft: true,
      });
    });
  });

  describe('audit log', () => {
    it('records issue and revoke with the token id and prefix, and never the plaintext or the hash', async () => {
      const issued = await issue('owner');
      const { id: tokenId, prefix } = issued.body.token;
      await call(
        tokenOne.DELETE,
        'DELETE',
        `/p/${projectA}/tokens/${tokenId}`,
        {
          as: 'owner',
          params: { id: projectA, tokenId },
        }
      );
      const stored = await db.projectToken.findUniqueOrThrow({
        where: { id: tokenId },
      });

      const logs = await db.auditLog.findMany({
        where: { resourceId: tokenId },
        orderBy: { createdAt: 'asc' },
      });
      expect(logs.map(l => l.action)).toEqual([
        'supply_chain.token.issue',
        'supply_chain.token.revoke',
      ]);
      for (const log of logs) {
        expect(log).toMatchObject({
          userId: users['owner']!.id,
          resource: 'project_token',
          ipAddress: '198.51.100.20',
        });
        expect(log.details).toMatchObject({
          tokenId,
          prefix,
          projectId: projectA,
        });
        const text = JSON.stringify(log);
        expect(text).not.toContain(issued.body.secret);
        expect(text).not.toContain(stored.tokenHash);
        // not even the secret part of the token
        expect(text).not.toContain(
          issued.body.secret.slice(`cvr_${prefix}_`.length)
        );
      }
    });

    it('writes nothing when the request is refused', async () => {
      const before = await db.auditLog.count({
        where: { userId: users['member']!.id },
      });
      await issue('member');
      await call(project.DELETE, 'DELETE', `/p/${projectA}`, {
        as: 'member',
        params: { id: projectA },
      });
      expect(
        await db.auditLog.count({ where: { userId: users['member']!.id } })
      ).toBe(before);
    });
  });

  describe('issuance switch', () => {
    const withFlag = async (
      value: string | undefined,
      run: () => Promise<void>
    ) => {
      const before = process.env['SUPPLY_CHAIN_TOKEN_ISSUE_ENABLED'];
      if (value === undefined)
        delete process.env['SUPPLY_CHAIN_TOKEN_ISSUE_ENABLED'];
      else process.env['SUPPLY_CHAIN_TOKEN_ISSUE_ENABLED'] = value;
      try {
        await run();
      } finally {
        process.env['SUPPLY_CHAIN_TOKEN_ISSUE_ENABLED'] = before;
      }
    };

    it.each([undefined, 'false', '', 'TRUE', '1'])(
      'answers 503 ISSUANCE_DISABLED and issues nothing when the switch is %j',
      async value => {
        await withFlag(value, async () => {
          const r = await issue('owner');
          expect(r.status).toBe(503);
          expect(r.body).toEqual({
            error: 'Token issuance is disabled',
            code: 'ISSUANCE_DISABLED',
          });
          expect(r.headers.get('cache-control')).toBe('no-store');
          expect(
            await db.projectToken.count({ where: { projectId: projectA } })
          ).toBe(0);
        });
      }
    );

    it('keeps listing, revoking and the project CRUD working while issuance is off', async () => {
      const issued = await issue('owner');
      expect(issued.status).toBe(201);
      await withFlag(undefined, async () => {
        expect((await list('owner')).status).toBe(200);
        const tokenId = issued.body.token.id;
        const revoked = await call(
          tokenOne.DELETE,
          'DELETE',
          `/p/${projectA}/tokens/${tokenId}`,
          { as: 'owner', params: { id: projectA, tokenId } }
        );
        expect(revoked.status).toBe(200);
        const all = await call(
          projects.GET,
          'GET',
          '/api/supply-chain/projects',
          { as: 'owner' }
        );
        expect(all.status).toBe(200);
        const created = await call(
          projects.POST,
          'POST',
          '/api/supply-chain/projects',
          {
            as: 'owner',
            body: { teamId: teamA, name: 'off', slug: 'switch-off' },
          }
        );
        expect(created.status).toBe(201);
        const id = created.body.project.id;
        const read = await call(project.GET, 'GET', `/p/${id}`, {
          as: 'owner',
          params: { id },
        });
        expect(read.status).toBe(200);
        const removed = await call(project.DELETE, 'DELETE', `/p/${id}`, {
          as: 'owner',
          params: { id },
        });
        expect(removed.status).toBe(200);
      });
    });

    it('answers 401 before 503 to a caller that is not authenticated', async () => {
      await withFlag(undefined, async () => {
        const r = await call(tokens.POST, 'POST', `/p/${projectA}/tokens`, {
          params: { id: projectA },
          body: { name: 'ci', expiresInDays: 1 },
        });
        expect(r.status).toBe(401);
      });
    });
  });

  describe('a team that is deleted or inactive', () => {
    it.each([
      ['deleted', { deletedAt: new Date() }],
      ['inactive', { isActive: false }],
    ])(
      'answers the same 404 to list, read, issue and revoke when the team is %s',
      async (_label, change) => {
        const issued = await issue('owner');
        const tokenId = issued.body.token.id;
        await db.team.update({ where: { id: teamA }, data: change });

        const listed = await call(
          projects.GET,
          'GET',
          '/api/supply-chain/projects',
          { as: 'owner' }
        );
        expect(listed.status).toBe(200);
        expect(listed.body.projects).toEqual([]);

        const read = await call(project.GET, 'GET', `/p/${projectA}`, {
          as: 'owner',
          params: { id: projectA },
        });
        const issueAgain = await issue('owner');
        const revoke = await call(
          tokenOne.DELETE,
          'DELETE',
          `/p/${projectA}/tokens/${tokenId}`,
          { as: 'owner', params: { id: projectA, tokenId } }
        );
        const missingId = crypto.randomUUID();
        const missing = await call(project.GET, 'GET', `/p/${missingId}`, {
          as: 'owner',
          params: { id: missingId },
        });
        for (const r of [read, issueAgain, revoke, missing]) {
          expect(r.status).toBe(404);
          expect(r.body).toEqual({ error: 'Not found' });
        }
        expect(
          (await db.projectToken.findUniqueOrThrow({ where: { id: tokenId } }))
            .revokedAt
        ).toBeNull();
        const created = await call(
          projects.POST,
          'POST',
          '/api/supply-chain/projects',
          { as: 'owner', body: { teamId: teamA, name: 'n', slug: 'in-gone' } }
        );
        expect(created.status).toBe(404);
      }
    );
  });

  describe('an audit write that fails', () => {
    const auditFor = () => ({
      userId: users['owner']!.id,
      ipAddress: '198.51.100.20',
      userAgent: null,
    });
    /** A transaction client whose auditLog.create throws; everything else is the real client. */
    const failingAudit = (tx: any) =>
      new Proxy(tx, {
        get(target, prop) {
          if (prop === 'auditLog')
            return {
              create: () => {
                throw new Error('audit write failed');
              },
            };
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

    it('rolls the whole token issue back', async () => {
      const { issueToken } = await import('@/app/lib/supply-chain/management');
      await expect(
        db.$transaction(tx =>
          issueToken(
            failingAudit(tx),
            users['owner']!.id,
            projectA,
            { name: 'ci', expiresInDays: 5 },
            auditFor(),
            new Date()
          )
        )
      ).rejects.toThrow('audit write failed');
      expect(
        await db.projectToken.count({ where: { projectId: projectA } })
      ).toBe(0);
    });

    it('rolls the whole revocation back', async () => {
      const { revokeToken } = await import('@/app/lib/supply-chain/management');
      const issued = await issue('owner');
      const tokenId = issued.body.token.id;
      await expect(
        db.$transaction(tx =>
          revokeToken(
            failingAudit(tx),
            users['owner']!.id,
            projectA,
            tokenId,
            auditFor(),
            new Date()
          )
        )
      ).rejects.toThrow('audit write failed');
      expect(
        (await db.projectToken.findUniqueOrThrow({ where: { id: tokenId } }))
          .revokedAt
      ).toBeNull();
    });

    it('rolls the whole project deletion back', async () => {
      const { deleteProject } =
        await import('@/app/lib/supply-chain/management');
      const issued = await issue('owner');
      await expect(
        db.$transaction(tx =>
          deleteProject(
            failingAudit(tx),
            users['owner']!.id,
            projectA,
            auditFor(),
            new Date()
          )
        )
      ).rejects.toThrow('audit write failed');
      const row = await db.supplyChainProject.findUniqueOrThrow({
        where: { id: projectA },
      });
      expect(row).toMatchObject({ deletedAt: null, slug: 'web' });
      const token = await db.projectToken.findUniqueOrThrow({
        where: { id: issued.body.token.id },
      });
      expect(token.revokedAt).toBeNull();
    });
  });

  describe('request body limit', () => {
    it('cuts off a chunked body (no Content-Length) at the limit instead of reading it all', async () => {
      const state = { pulled: 0, cancelled: false };
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          state.pulled += 1;
          controller.enqueue(new TextEncoder().encode(' '.repeat(1024)));
        },
        cancel() {
          state.cancelled = true;
        },
      });
      const response = await tokens.POST(
        new NextRequest(
          `http://localhost:33000/api/supply-chain/projects/${projectA}/tokens`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${users['owner']!.jwt}`,
              'content-type': 'application/json',
            },
            body: stream,
            duplex: 'half',
          } as RequestInit
        ),
        { params: Promise.resolve({ id: projectA }) }
      );
      expect(response.status).toBe(400);
      expect(state.cancelled).toBe(true);
      expect(state.pulled).toBeLessThan(64);
      expect(
        await db.projectToken.count({ where: { projectId: projectA } })
      ).toBe(0);
    });
  });
});

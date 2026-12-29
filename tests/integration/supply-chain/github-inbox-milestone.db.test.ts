/**
 * The last H2 milestone (ADR-0026 section 8): one `github.inbox.first_view` audit row per team with a GitHub App
 * installation, written by the inbox's findings API on the first view only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { GITHUB_AUDIT_ACTIONS } from '@/app/lib/github/audit-actions';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const ACTION = GITHUB_AUDIT_ACTIONS.inboxFirstView;

describe('audit action names', () => {
  it('all milestones are under github.*', () => {
    for (const action of Object.values(GITHUB_AUDIT_ACTIONS))
      expect(action).toMatch(/^github\.[a-z_]+\.[a-z_]+$/);
    expect(ACTION).toBe('github.inbox.first_view');
    expect(GITHUB_AUDIT_ACTIONS.firstSyncSuccess).toBe(
      'github.sync.first_success'
    );
  });
});

describe.skipIf(!url)('github.inbox.first_view against PostgreSQL', () => {
  let db: PrismaClient;
  let findings: { GET: Handler };
  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  const teams: Record<string, string> = {};
  const call = callerFor(users, { clientIp: '198.51.100.61' });
  const view = (team: string, as = 'owner') =>
    call(findings.GET, 'GET', `/api/teams/${team}/findings`, {
      as,
      params: { teamId: team },
    });
  const rows = (team: string) =>
    db.auditLog.findMany({
      where: { action: ACTION, resourceId: team },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    findings = await import('@/app/api/teams/[teamId]/findings/route');

    for (const name of ['app', 'plain', 'race', 'removed', 'broken', 'big']) {
      teams[name] = (
        await db.team.create({
          data: { name: `im-${name}-${stamp}`, slug: `im-${name}-${stamp}` },
        })
      ).id;
      const email = `im-${name}-${stamp}@example.test`;
      const user = await db.user.create({
        data: { email, passwordHash: 'x', name },
      });
      await db.teamMember.create({
        data: { userId: user.id, teamId: teams[name]!, role: 'OWNER' },
      });
      users[name] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email, role: 'USER' }),
      };
    }
    users['owner'] = users['app']!;
    const base = BigInt(Date.now()) * 1000n;
    let n = 0n;
    const installation = (team: string, removed = false) =>
      db.githubInstallation.create({
        data: {
          githubInstallationId: base + ++n,
          teamId: team,
          githubAccountId: 424242n,
          accountLogin: 'acme-secret-login',
          accountType: 'Organization',
          repositorySelection: 'all',
          permissions: {},
          removedAt: removed ? new Date() : null,
        },
      });
    await installation(teams['app']!);
    await installation(teams['race']!);
    await installation(teams['removed']!, true);
    await installation(teams['broken']!);
    await installation(teams['big']!);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    const teamIds = Object.values(teams);
    await db.auditLog.deleteMany({ where: { resourceId: { in: teamIds } } });
    await db.team.deleteMany({ where: { id: { in: teamIds } } });
    await db.user.deleteMany({
      where: { id: { in: Object.values(users).map(u => u.id) } },
    });
    await db.$disconnect();
  });

  it('writes one row on the first view and none after, with ids and a count only', async () => {
    const team = teams['app']!;
    expect((await view(team)).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await view(team)).status).toBe(200);
    const found = await rows(team);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      userId: users['app']!.id,
      resource: 'team',
    });
    const details = found[0]!.details as Record<string, unknown>;
    expect(Object.keys(details).sort()).toEqual([
      'findingsMalicious',
      'findingsVulnerable',
      'githubInstallationId',
      'teamId',
    ]);
    expect(details['findingsMalicious']).toBe(0);
    expect(details['findingsVulnerable']).toBe(0);
    expect(JSON.stringify(found[0])).not.toContain('acme-secret-login');
  });

  it('records the inbox totals, not the rows of the page (over the page limit, narrowed by projectId)', async () => {
    const team = teams['big']!;
    const [{ FINDING_LIMIT }, advisoryId] = [
      await import('@/app/lib/supply-chain/team-findings'),
      `GHSA-im-${stamp}-big1`,
    ];
    await db.osvAdvisory.create({
      data: {
        id: advisoryId,
        modified: new Date('2026-11-01T00:00:00Z'),
        isMalicious: false,
        aliases: [],
        summary: 'x',
        raw: {},
      },
    });
    const project = await db.supplyChainProject.create({
      data: { teamId: team, name: 'big', slug: `im-big-${stamp}` },
    });
    const total = FINDING_LIMIT + 5;
    await db.projectFinding.createMany({
      data: Array.from({ length: total }, (_, i) => ({
        projectId: project.id,
        advisoryId,
        ecosystem: 'npm',
        name: `big-${i}`,
        version: '1.0.0',
      })),
    });
    try {
      // the first view is narrowed to one page of rows: the totals are still the whole inbox
      const res = await call(
        findings.GET,
        'GET',
        `/api/teams/${team}/findings?limit=3&projectId=${project.id}`,
        { as: 'big', params: { teamId: team } }
      );
      expect(res.status).toBe(200);
      expect(res.body.findings).toHaveLength(3);
      const [row] = await rows(team);
      const details = row!.details as Record<string, unknown>;
      expect(details['findingsVulnerable']).toBe(total);
      expect(details['findingsMalicious']).toBe(0);
      expect(total).toBeGreaterThan(FINDING_LIMIT);
    } finally {
      await db.projectFinding.deleteMany({ where: { projectId: project.id } });
      await db.supplyChainProject.delete({ where: { id: project.id } });
      await db.osvAdvisory.delete({ where: { id: advisoryId } });
    }
  });

  it('two concurrent first views leave one row', async () => {
    const team = teams['race']!;
    const results = await Promise.all(
      Array.from({ length: 6 }, () => view(team, 'race'))
    );
    expect(results.map(r => r.status)).toEqual(Array(6).fill(200));
    expect(await rows(team)).toHaveLength(1);
  });

  it('a team without a GitHub App installation records nothing', async () => {
    expect((await view(teams['plain']!, 'plain')).status).toBe(200);
    expect(await rows(teams['plain']!)).toHaveLength(0);
  });

  it('a removed installation does not count', async () => {
    expect((await view(teams['removed']!, 'removed')).status).toBe(200);
    expect(await rows(teams['removed']!)).toHaveLength(0);
  });

  it('a non-member gets 404 and nothing is recorded', async () => {
    expect((await view(teams['broken']!, 'plain')).status).toBe(404);
    expect(await rows(teams['broken']!)).toHaveLength(0);
  });

  it('a failure while recording leaves the inbox at 200 and no row', async () => {
    const { prisma } = await import('@/app/lib/prisma');
    const spy = vi
      .spyOn(prisma.githubInstallation, 'findFirst')
      .mockRejectedValue(new Error('db down'));
    try {
      const res = await view(teams['broken']!, 'broken');
      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(await rows(teams['broken']!)).toHaveLength(0);
    // after the failure the next view records it
    expect((await view(teams['broken']!, 'broken')).status).toBe(200);
    expect(await rows(teams['broken']!)).toHaveLength(1);
  });
});

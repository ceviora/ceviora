/**
 * The inbox milestone when the first view is the project screen (findings narrowed by `projectId`): the row keeps the
 * whole team's totals, while the response's counts stay narrowed to the project.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { GITHUB_AUDIT_ACTIONS } from '@/app/lib/github/audit-actions';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)(
  'github.inbox.first_view from the project screen against PostgreSQL',
  () => {
    let db: PrismaClient;
    let findings: { GET: Handler };
    const stamp = `${Date.now()}`;
    const users: Record<string, { id: string; jwt: string }> = {};
    let team = '';
    const projects: string[] = [];
    const advisoryId = `GHSA-imp-${stamp}`;
    const call = callerFor(users, { clientIp: '198.51.100.62' });

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      delete process.env['UNIFIED_RATE_LIMITING'];
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 5 });
      findings = await import('@/app/api/teams/[teamId]/findings/route');
      team = (
        await db.team.create({
          data: { name: `imp-${stamp}`, slug: `imp-${stamp}` },
        })
      ).id;
      const email = `imp-${stamp}@example.test`;
      const user = await db.user.create({
        data: { email, passwordHash: 'x', name: 'imp' },
      });
      await db.teamMember.create({
        data: { userId: user.id, teamId: team, role: 'MEMBER' },
      });
      users['member'] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email, role: 'USER' }),
      };
      await db.githubInstallation.create({
        data: {
          githubInstallationId: BigInt(Date.now()) * 1000n + 7n,
          teamId: team,
          githubAccountId: 434343n,
          accountLogin: 'imp-login',
          accountType: 'Organization',
          repositorySelection: 'all',
          permissions: {},
        },
      });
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
      // project A: 2 vulnerable; project B: 3 vulnerable and 1 malicious
      for (const [name, vulnerable, malicious] of [
        ['a', 2, 0],
        ['b', 3, 1],
      ] as const) {
        const project = await db.supplyChainProject.create({
          data: { teamId: team, name, slug: `imp-${name}-${stamp}` },
        });
        projects.push(project.id);
        await db.projectFinding.createMany({
          data: [
            ...Array.from({ length: vulnerable }, (_, i) => ({
              projectId: project.id,
              advisoryId,
              ecosystem: 'npm',
              name: `${name}-v${i}`,
              version: '1.0.0',
            })),
            ...Array.from({ length: malicious }, (_, i) => ({
              projectId: project.id,
              advisoryId,
              ecosystem: 'npm',
              name: `${name}-m${i}`,
              version: '1.0.0',
              isMalicious: true,
            })),
          ],
        });
      }
    });

    afterAll(async () => {
      await db.auditLog.deleteMany({ where: { resourceId: team } });
      await db.projectFinding.deleteMany({
        where: { projectId: { in: projects } },
      });
      await db.supplyChainProject.deleteMany({
        where: { id: { in: projects } },
      });
      await db.osvAdvisory.delete({ where: { id: advisoryId } });
      await db.team.delete({ where: { id: team } });
      await db.user.delete({ where: { id: users['member']!.id } });
      await db.$disconnect();
    });

    it('records the team totals while answering the project counts', async () => {
      const res = await call(
        findings.GET,
        'GET',
        `/api/teams/${team}/findings?projectId=${projects[0]}`,
        { as: 'member', params: { teamId: team } }
      );
      expect(res.status).toBe(200);
      expect(res.body.counts).toEqual({ malicious: 0, vulnerable: 2 });
      const rows = await db.auditLog.findMany({
        where: {
          action: GITHUB_AUDIT_ACTIONS.inboxFirstView,
          resourceId: team,
        },
      });
      expect(rows).toHaveLength(1);
      const details = rows[0]!.details as Record<string, unknown>;
      expect(Object.keys(details).sort()).toEqual([
        'findingsMalicious',
        'findingsVulnerable',
        'githubInstallationId',
        'teamId',
      ]);
      expect(details['findingsVulnerable']).toBe(5);
      expect(details['findingsMalicious']).toBe(1);
    });
  }
);

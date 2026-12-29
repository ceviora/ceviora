// @vitest-environment node
/**
 * The number of workflow findings that are not in the inbox (ADR-0028 section 5, "Overview") against a real PostgreSQL:
 * what is counted, and which projects have a number at all.
 */
import { randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { listProjects } from '@/app/lib/supply-chain/management';
import { countExistingWorkflowFindings } from '@/app/lib/github/workflow-existing';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const ON = {
  GITHUB_APP_WORKFLOW_SCAN_ENABLED: 'true',
} as unknown as NodeJS.ProcessEnv;

describe.skipIf(!url)('existing workflow findings against PostgreSQL', () => {
  let db: PrismaClient;
  const stamp = `${Date.now()}`;
  const teams: string[] = [];
  let seq = 0;

  const team = async () => {
    const t = await db.team.create({
      data: { name: `we-${stamp}-${++seq}`, slug: `we-${stamp}-${seq}` },
    });
    teams.push(t.id);
    return t.id;
  };
  /** A project fed by a repository of an installation of `installationTeam` (its own team by default). */
  const project = async (
    over: {
      installation?: object;
      repository?: object;
      otherTeam?: boolean;
    } = {}
  ) => {
    const teamId = await team();
    const installation = await db.githubInstallation.create({
      data: {
        teamId: over.otherTeam ? await team() : teamId,
        githubInstallationId: BigInt(randomInt(1, 2 ** 47)),
        githubAccountId: BigInt(randomInt(1, 2 ** 47)),
        accountLogin: 'acme',
        permissions: {},
        accountType: 'Organization',
        repositorySelection: 'all',
        workflowScanEnabledAt: new Date(),
        ...over.installation,
      } as never,
    });
    const p = await db.supplyChainProject.create({
      data: { teamId, name: 'p', slug: `we-${stamp}-${++seq}` },
    });
    await db.githubRepository.create({
      data: {
        installationId: installation.id,
        githubRepositoryId: BigInt(randomInt(1, 2 ** 47)),
        fullName: 'acme/p',
        private: true,
        defaultBranch: 'main',
        projectId: p.id,
        ...over.repository,
      } as never,
    });
    return p.id;
  };
  const finding = (
    projectId: string,
    severity: string,
    baseline: boolean,
    resolvedAt: Date | null = null
  ) =>
    db.workflowFinding.create({
      data: {
        projectId,
        key: `k-${++seq}`,
        rule: 'unpinned-action',
        severity,
        path: '.github/workflows/ci.yml',
        baseline,
        resolvedAt,
      },
    });

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url!, max: 5 });
  });
  afterAll(async () => {
    if (!db) return;
    await db.team.deleteMany({ where: { id: { in: teams } } });
    await db.$disconnect();
  });

  it('counts the open high and critical ones that the inbox leaves out, and nothing else', async () => {
    const id = await project();
    const none = await project();
    await finding(id, 'high', true);
    await finding(id, 'critical', true);
    await finding(id, 'medium', true);
    await finding(id, 'low', true);
    await finding(id, 'high', true, new Date());
    await finding(id, 'high', false);
    await finding(none, 'medium', true);
    expect(await countExistingWorkflowFindings(db, [id, none], ON)).toEqual(
      new Map([
        [id, 2],
        [none, 0],
      ])
    );
    // only what was asked for
    expect([
      ...(await countExistingWorkflowFindings(db, [none], ON)).keys(),
    ]).toEqual([none]);
  });

  it.each([
    [
      'the check is not on for the installation',
      { installation: { workflowScanEnabledAt: null } },
    ],
    [
      'the installation is suspended',
      { installation: { suspendedAt: new Date() } },
    ],
    [
      'the installation was removed',
      { installation: { removedAt: new Date() } },
    ],
    ['the repository is switched off', { repository: { enabled: false } }],
    ['the installation is of another team', { otherTeam: true }],
  ])('has no number when %s', async (_name, over) => {
    const id = await project(over);
    await finding(id, 'high', true);
    expect((await countExistingWorkflowFindings(db, [id], ON)).size).toBe(0);
  });

  it('has no number while the flag of the environment is off, or for a project without a repository', async () => {
    const id = await project();
    await finding(id, 'high', true);
    expect(
      (await countExistingWorkflowFindings(db, [id], {} as NodeJS.ProcessEnv))
        .size
    ).toBe(0);
    const byHand = await db.supplyChainProject.create({
      data: { teamId: await team(), name: 'h', slug: `we-${stamp}-${++seq}` },
    });
    expect(
      (await countExistingWorkflowFindings(db, [byHand.id], ON)).size
    ).toBe(0);
  });

  it('is what the project list says, for the projects of the caller', async () => {
    const id = await project();
    await finding(id, 'high', true);
    const { teamId } = await db.supplyChainProject.findUniqueOrThrow({
      where: { id },
      select: { teamId: true },
    });
    const byHand = await db.supplyChainProject.create({
      data: { teamId, name: 'h', slug: `we-${stamp}-${++seq}` },
    });
    const user = await db.user.create({
      data: { email: `we-${stamp}@example.test`, passwordHash: 'x' },
    });
    await db.teamMember.create({
      data: { userId: user.id, teamId, role: 'VIEWER' },
    });
    const name = 'GITHUB_APP_WORKFLOW_SCAN_ENABLED';
    const before = process.env[name];
    process.env[name] = 'true';
    try {
      const list = await listProjects(db, user.id);
      expect(new Map(list.map(p => [p.id, p.workflowExisting]))).toEqual(
        new Map([
          [id, 1],
          [byHand.id, null],
        ])
      );
    } finally {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
      await db.user.delete({ where: { id: user.id } });
    }
  });
});

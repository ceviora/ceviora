// @vitest-environment node
/**
 * The stage 2 tables of the GitHub App (ADR-0028) against a real PostgreSQL: one finding per (project, key), the
 * defaults the worker and the screens rely on, the length limits of the external values, and the cascades that keep
 * findings and vendor hints from outliving their project or repository.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=<throwaway> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/schema-github-app-stage2.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `gh2-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const base = BigInt(9_100_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;

describe.skipIf(!url)('GitHub App stage 2 tables against PostgreSQL', () => {
  let db: PrismaClient;
  let seq = 0;
  const teamIds: string[] = [];
  const vendorIds: string[] = [];

  const team = async () => {
    const t = await db.team.create({
      data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}` },
    });
    teamIds.push(t.id);
    return t;
  };
  const vendor = async () => {
    const v = await db.saasVendor.create({
      data: { slug: `${tag}-v${++seq}`, displayName: `Vendor ${seq}` },
    });
    vendorIds.push(v.id);
    return v;
  };
  const repository = async (teamId: string) => {
    const installation = await db.githubInstallation.create({
      data: githubInstallationData(teamId, base + BigInt(++seq)),
    });
    const project = await db.supplyChainProject.create({
      data: { teamId, name: `${tag}-p${++seq}`, slug: `${tag}-p${seq}` },
    });
    const repo = await db.githubRepository.create({
      data: githubRepositoryData(installation.id, base + 900n + BigInt(++seq), {
        projectId: project.id,
      }),
    });
    return { installation, project, repo };
  };
  const finding = (
    projectId: string,
    key: string,
    extra: Record<string, unknown> = {}
  ) =>
    db.workflowFinding.create({
      data: {
        projectId,
        key,
        rule: 'unpinned-action',
        severity: 'high',
        path: '.github/workflows/ci.yml',
        job: 'build',
        step: 0,
        line: 12,
        subject: 'actions/checkout@v4',
        ...extra,
      },
    });

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
  });
  afterAll(async () => {
    if (!db) return;
    await db.team.deleteMany({ where: { id: { in: teamIds } } });
    await db.saasVendor.deleteMany({ where: { id: { in: vendorIds } } });
    await db.$disconnect();
  });

  it('starts an installation with the workflow check off, and a repository pending with no input or version', async () => {
    const t = await team();
    const { installation, repo } = await repository(t.id);
    expect(installation.workflowScanEnabledAt).toBeNull();
    expect(repo).toMatchObject({
      workflowScanStatus: 'pending',
      workflowInputSha: null,
      workflowScanVersion: null,
      lastWorkflowScanSha: null,
      lastWorkflowScanAt: null,
    });
  });

  it('keeps one finding per (project, key), opens it unresolved and not baseline', async () => {
    const t = await team();
    const { project } = await repository(t.id);
    const row = await finding(project.id, 'unpinned-action:ci.yml:build:0');
    expect(row).toMatchObject({ resolvedAt: null, baseline: false });
    expect(row.openedAt.getTime()).toBe(row.firstSeenAt.getTime());
    expect(row.lastSeenAt.getTime()).toBe(row.firstSeenAt.getTime());
    await expect(
      finding(project.id, 'unpinned-action:ci.yml:build:0')
    ).rejects.toMatchObject({ code: 'P2002' });
    // The same key in another project is another finding
    const other = await repository(t.id);
    await expect(
      finding(other.project.id, 'unpinned-action:ci.yml:build:0')
    ).resolves.toBeTruthy();
  });

  it.each([
    ['key', 200],
    ['job', 100],
    ['path', 512],
    ['subject', 512],
  ])(
    'takes %s up to %i characters and rejects one more (P2000)',
    async (column, max) => {
      const t = await team();
      const { project } = await repository(t.id);
      const value = (n: number) => 'k'.repeat(n);
      const key = (n: number) => (column === 'key' ? value(n) : `k-${++seq}`);
      await expect(
        finding(project.id, key(max), { [column]: value(max) })
      ).resolves.toBeTruthy();
      await expect(
        finding(project.id, key(max + 1), { [column]: value(max + 1) })
      ).rejects.toMatchObject({ code: 'P2000' });
    }
  );

  it('deletes the findings with their project', async () => {
    const t = await team();
    const { project } = await repository(t.id);
    await finding(project.id, 'permissions:ci.yml:-:-');
    await db.supplyChainProject.delete({ where: { id: project.id } });
    expect(
      await db.workflowFinding.count({ where: { projectId: project.id } })
    ).toBe(0);
  });

  it('keeps one hint per (repository, vendor) with an empty default, and deletes it with the repository', async () => {
    const t = await team();
    const v = await vendor();
    const { repo, installation } = await repository(t.id);
    const row = await db.githubRepositoryVendorHint.create({
      data: { repositoryId: repo.id, vendorId: v.id },
    });
    expect(row.evidence).toEqual([]);
    expect(row.evidenceChangedAt).toBeInstanceOf(Date);
    await expect(
      db.githubRepositoryVendorHint.create({
        data: { repositoryId: repo.id, vendorId: v.id },
      })
    ).rejects.toMatchObject({ code: 'P2002' });
    // A repository removed (with its installation after the 30 days) takes its hints with it
    await db.githubInstallation.delete({ where: { id: installation.id } });
    expect(
      await db.githubRepositoryVendorHint.count({
        where: { repositoryId: repo.id },
      })
    ).toBe(0);
  });

  it('keeps one dismissal per (team, vendor) with no user column, and goes with the team', async () => {
    const t = await team();
    const v = await vendor();
    const row = await db.teamVendorDismissal.create({
      data: { teamId: t.id, vendorId: v.id },
    });
    expect(row.seenEvidenceAt).toBeNull();
    expect(row.dismissedAt).toBeInstanceOf(Date);
    expect(Object.keys(row)).not.toContain('dismissedById');
    await expect(
      db.teamVendorDismissal.create({ data: { teamId: t.id, vendorId: v.id } })
    ).rejects.toMatchObject({ code: 'P2002' });
    await db.team.delete({ where: { id: t.id } });
    expect(await db.teamVendorDismissal.count({ where: { id: row.id } })).toBe(
      0
    );
  });

  it('removes the hints and dismissals of a vendor deleted from the catalog', async () => {
    const t = await team();
    const v = await vendor();
    const { repo } = await repository(t.id);
    await db.githubRepositoryVendorHint.create({
      data: { repositoryId: repo.id, vendorId: v.id },
    });
    await db.teamVendorDismissal.create({
      data: { teamId: t.id, vendorId: v.id },
    });
    await db.saasVendor.delete({ where: { id: v.id } });
    expect(
      await db.githubRepositoryVendorHint.count({ where: { vendorId: v.id } })
    ).toBe(0);
    expect(
      await db.teamVendorDismissal.count({ where: { vendorId: v.id } })
    ).toBe(0);
  });
});

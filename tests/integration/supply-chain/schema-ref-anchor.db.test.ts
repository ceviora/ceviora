// @vitest-environment node
/**
 * SEC-1b (schema part): the anchor columns of `project_ref_heads` against a real PostgreSQL. `anchorSetId` is a
 * foreign key to `component_sets` with ON DELETE SET NULL (retention must never be blocked by an anchor), `anchorAt`
 * is a plain timestamp, and the head upsert of a submission does not touch either column.
 *
 *   docker run -d --name sc-it-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=t -p 127.0.0.1:39778:5432 pgvector/pgvector:pg16
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/schema-ref-anchor.db.test.ts
 */
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `anc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const ANCHOR_AT = new Date('2026-11-01T00:00:00Z');

describe.skipIf(!url)('ref head anchor columns against PostgreSQL', () => {
  let db: PrismaClient;
  let teamId: string;
  let seq = 0;
  let runCheck: typeof import('@/app/lib/supply-chain/check-service').runCheck;

  const newProject = async () => {
    seq += 1;
    const project = await db.supplyChainProject.create({
      data: { teamId, name: `a${seq}`, slug: `${tag}-${seq}` },
    });
    return project.id;
  };
  const newSet = (projectId: string) =>
    db.componentSet.create({
      data: {
        projectId,
        digest: createHash('sha256').update(randomUUID()).digest('hex'),
        componentCount: 0,
      },
    });
  /** A head of `ref` whose anchor is `anchorSetId` (taken at ANCHOR_AT). */
  const newHead = async (
    projectId: string,
    ref: string,
    anchorSetId: string
  ) => {
    const set = await newSet(projectId);
    const snapshot = await db.dependencySnapshot.create({
      data: {
        projectId,
        componentSetId: set.id,
        ref,
        lockfileKind: 'pnpm-lock',
      },
    });
    await db.projectRefHead.create({
      data: {
        projectId,
        ref,
        snapshotId: snapshot.id,
        anchorSetId,
        anchorAt: ANCHOR_AT,
      },
    });
  };
  const head = (projectId: string, ref: string) =>
    db.projectRefHead.findUniqueOrThrow({
      where: { projectId_ref: { projectId, ref } },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    teamId = (await db.team.create({ data: { name: tag, slug: tag } })).id;
    ({ runCheck } = await import('@/app/lib/supply-chain/check-service'));
  });
  afterAll(async () => {
    if (!db) return;
    await db.team.delete({ where: { id: teamId } });
    await db.$disconnect();
  });

  it('nulls only anchorSetId when the anchor set is deleted: the head and anchorAt stay', async () => {
    const projectId = await newProject();
    const anchor = await newSet(projectId);
    await newHead(projectId, 'main', anchor.id);

    await db.componentSet.delete({ where: { id: anchor.id } });

    const row = await head(projectId, 'main');
    expect(row.anchorSetId).toBeNull();
    expect(row.anchorAt).toEqual(ANCHOR_AT);
    expect(row.snapshotId).toBeTruthy();
  });

  it('rejects an anchor that is not a component set', async () => {
    const projectId = await newProject();
    const set = await newSet(projectId);
    const snapshot = await db.dependencySnapshot.create({
      data: {
        projectId,
        componentSetId: set.id,
        ref: 'main',
        lockfileKind: 'pnpm-lock',
      },
    });
    await expect(
      db.projectRefHead.create({
        data: {
          projectId,
          ref: 'main',
          snapshotId: snapshot.id,
          anchorSetId: randomUUID(),
        },
      })
    ).rejects.toMatchObject({ code: 'P2003' });
  });

  it('cascades the head (and its anchor) when the project is deleted', async () => {
    const projectId = await newProject();
    const anchor = await newSet(projectId);
    await newHead(projectId, 'main', anchor.id);

    await db.supplyChainProject.delete({ where: { id: projectId } });

    expect(await db.projectRefHead.count({ where: { projectId } })).toBe(0);
  });

  it('leaves anchorSetId and anchorAt unchanged when a submission moves the head (the upsert of check-service)', async () => {
    const projectId = await newProject();
    const anchor = await newSet(projectId);
    await newHead(projectId, 'main', anchor.id);
    const before = await head(projectId, 'main');
    // The GitHub App's submitter: no token and no suspicious-submission detection. Its write checks that the project
    // is of the installation's own team
    const installationId = BigInt(Date.now()) * 1000n + BigInt(++seq);
    await db.githubInstallation.create({
      data: {
        githubInstallationId: installationId,
        teamId,
        githubAccountId: installationId,
        accountLogin: 'anchor-test',
        accountType: 'Organization',
        repositorySelection: 'selected',
        permissions: { contents: 'read', metadata: 'read' },
      },
    });

    await runCheck(
      db,
      {
        projectId,
        now: new Date(Date.now() + 1000),
        githubApp: {
          installationId: String(installationId),
          repositoryId: '1',
        },
      },
      {
        ref: 'main',
        lockfileKind: 'pnpm-lock',
        failOnVulnerable: false,
        components: [
          {
            ecosystem: 'npm',
            name: 'left-pad',
            version: '1.0.0',
            direct: true,
            dev: false,
          },
        ],
      }
    );

    const after = await head(projectId, 'main');
    expect(after.snapshotId).not.toBe(before.snapshotId); // the head did move
    expect(after.anchorSetId).toBe(anchor.id);
    expect(after.anchorAt).toEqual(ANCHOR_AT);
  });
});

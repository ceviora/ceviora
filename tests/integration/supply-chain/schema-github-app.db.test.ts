// @vitest-environment node
/**
 * The GitHub App tables (ADR-0026) against a real PostgreSQL: uniqueness that keeps a repository from crossing teams,
 * one entry per project, the cascades, and the one-time state consumed by a single conditional update.
 *
 *   docker run -d --name sc-it-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=t -p 127.0.0.1:39778:5432 pgvector/pgvector:pg16
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/schema-github-app.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `gha-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
// GitHub ids of this run, far from real ones and distinct per run.
const base = BigInt(9_000_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;

describe.skipIf(!url)('GitHub App tables against PostgreSQL', () => {
  let db: PrismaClient;
  let seq = 0;
  let userId: string;
  const teamIds: string[] = [];

  const team = async () => {
    const t = await db.team.create({
      data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}` },
    });
    teamIds.push(t.id);
    return t;
  };
  const installation = (teamId: string, extra: Record<string, unknown> = {}) =>
    db.githubInstallation.create({
      data: githubInstallationData(teamId, base + BigInt(++seq), {
        githubAccountId: base + 500n,
        ...extra,
      }),
    });
  const repository = (
    installationId: string,
    githubRepositoryId: bigint,
    extra: Record<string, unknown> = {}
  ) =>
    db.githubRepository.create({
      data: githubRepositoryData(installationId, githubRepositoryId, extra),
    });
  const project = (teamId: string) =>
    db.supplyChainProject.create({
      data: { teamId, name: `${tag}-p${++seq}`, slug: `${tag}-p${seq}` },
    });

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    userId = (
      await db.user.create({
        data: { email: `${tag}@example.test`, passwordHash: 'x' },
      })
    ).id;
  });
  afterAll(async () => {
    if (!db) return;
    await db.team.deleteMany({ where: { id: { in: teamIds } } });
    await db.user.deleteMany({ where: { email: { startsWith: tag } } });
    await db.$disconnect();
  });

  it('starts an installation active (no suspendedAt / removedAt) with no sync requested', async () => {
    const t = await team();
    const row = await installation(t.id);
    expect(row).toMatchObject({
      suspendedAt: null,
      removedAt: null,
      boundById: null,
      boundGithubUserId: null,
      repositoriesSyncRequestedAt: null,
    });
    expect(row.permissions).toEqual({ contents: 'read', metadata: 'read' });
  });

  it('binds a GitHub installation to one team only', async () => {
    const t1 = await team();
    const t2 = await team();
    const row = await installation(t1.id);
    await expect(
      installation(t2.id, { githubInstallationId: row.githubInstallationId })
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('keeps a repository unique per installation, not globally (reinstall / transfer)', async () => {
    const t1 = await team();
    const t2 = await team();
    const i1 = await installation(t1.id);
    const i2 = await installation(t2.id);
    const repoId = base + 900n + BigInt(++seq);
    await repository(i1.id, repoId);
    await expect(repository(i1.id, repoId)).rejects.toMatchObject({
      code: 'P2002',
    });
    // The same GitHub repository under another installation is a new row; the first row is untouched.
    const other = await repository(i2.id, repoId);
    expect(other.installationId).toBe(i2.id);
    expect(
      await db.githubRepository.count({
        where: { githubRepositoryId: repoId },
      })
    ).toBe(2);
  });

  it('gives a project at most one repository (one entry per project)', async () => {
    const t = await team();
    const i = await installation(t.id);
    const p = await project(t.id);
    await repository(i.id, base + 1000n + BigInt(++seq), { projectId: p.id });
    await expect(
      repository(i.id, base + 1000n + BigInt(++seq), { projectId: p.id })
    ).rejects.toMatchObject({ code: 'P2002' });
    const found = await db.supplyChainProject.findUniqueOrThrow({
      where: { id: p.id },
      include: { githubRepository: true },
    });
    expect(found.githubRepository).not.toBeNull();
  });

  it('accepts a 64-character (SHA-256) commit sha and rejects a longer one', async () => {
    const t = await team();
    const i = await installation(t.id);
    const sha = 'a'.repeat(64);
    const row = await repository(i.id, base + 1100n + BigInt(++seq), {
      requestedSha: sha,
      lastSyncedSha: sha,
      lastLockfileSha: sha,
    });
    expect(row.requestedSha).toBe(sha);
    await expect(
      repository(i.id, base + 1100n + BigInt(++seq), {
        requestedSha: 'a'.repeat(65),
      })
    ).rejects.toMatchObject({ code: 'P2000' });
  });

  it('unlinks a repository when its project is deleted, and removes repositories with the installation', async () => {
    const t = await team();
    const i = await installation(t.id);
    const p = await project(t.id);
    const r = await repository(i.id, base + 1200n + BigInt(++seq), {
      projectId: p.id,
    });
    await db.supplyChainProject.delete({ where: { id: p.id } });
    const after = await db.githubRepository.findUniqueOrThrow({
      where: { id: r.id },
    });
    expect(after.projectId).toBeNull();

    await db.githubInstallation.delete({ where: { id: i.id } });
    expect(await db.githubRepository.count({ where: { id: r.id } })).toBe(0);
  });

  it('removes installations and states with the team, and unlinks the binding user on user deletion', async () => {
    const t = await team();
    const u = await db.user.create({
      data: { email: `${tag}-b${++seq}@example.test`, passwordHash: 'x' },
    });
    const i = await installation(t.id, {
      boundById: u.id,
      boundGithubUserId: base + 7n,
    });
    await db.githubInstallState.create({
      data: {
        stateHash: createHash('sha256').update(`${tag}-${++seq}`).digest('hex'),
        teamId: t.id,
        userId,
        expiresAt: new Date(Date.now() + 600_000),
      },
    });

    await db.user.delete({ where: { id: u.id } });
    const unbound = await db.githubInstallation.findUniqueOrThrow({
      where: { id: i.id },
    });
    expect(unbound.boundById).toBeNull();

    await db.team.delete({ where: { id: t.id } });
    expect(await db.githubInstallation.count({ where: { id: i.id } })).toBe(0);
    expect(await db.githubInstallState.count({ where: { teamId: t.id } })).toBe(
      0
    );
  });

  it('consumes a state once with a single conditional update, even when two run at the same time', async () => {
    const t = await team();
    const stateHash = createHash('sha256')
      .update(randomBytes(32))
      .digest('hex');
    await db.githubInstallState.create({
      data: {
        stateHash,
        teamId: t.id,
        userId,
        expiresAt: new Date(Date.now() + 600_000),
      },
    });
    const consume = () =>
      db.githubInstallState.updateMany({
        where: { stateHash, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
      });
    const [a, b] = await Promise.all([consume(), consume()]);
    expect(a.count + b.count).toBe(1);
    expect((await consume()).count).toBe(0);

    await expect(
      db.githubInstallState.create({
        data: {
          stateHash,
          teamId: t.id,
          userId,
          expiresAt: new Date(Date.now() + 600_000),
        },
      })
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('does not consume an expired state', async () => {
    const t = await team();
    const stateHash = createHash('sha256')
      .update(randomBytes(32))
      .digest('hex');
    await db.githubInstallState.create({
      data: {
        stateHash,
        teamId: t.id,
        userId,
        expiresAt: new Date(Date.now() - 1000),
      },
    });
    const r = await db.githubInstallState.updateMany({
      where: { stateHash, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });
    expect(r.count).toBe(0);
  });
});

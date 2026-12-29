// @vitest-environment node
/**
 * The date from which a stopped project is said to be deleted is the one the purge acts on: just before it the project
 * stays, just after it the project goes; and a stop that says no date is never purged. Against a real PostgreSQL.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/coverage-stopped.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  purgeDroppedRepositories,
  purgeRemovedInstallations,
} from '@/app/lib/github-app/maintenance';
import { readProjectCoverage } from '@/app/lib/supply-chain/coverage-read';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('why the sync of a project stopped', () => {
  let db: PrismaClient;
  let teamId: string;
  const stamp = `${Date.now()}`;
  const ids: Record<string, string> = {};
  let n = 0;

  const project = async (
    key: string,
    installation: { removedAt?: Date; suspendedAt?: Date },
    repository: { enabled: boolean; syncStatus?: string }
  ) => {
    n += 1;
    const p = await db.supplyChainProject.create({
      data: { teamId, name: key, slug: `stop-${key}-${stamp}` },
    });
    ids[key] = p.id;
    const connection = await db.githubInstallation.create({
      data: {
        githubInstallationId: BigInt(stamp) * 100n + BigInt(n),
        teamId,
        githubAccountId: BigInt(n),
        accountLogin: 'acme',
        accountType: 'Organization',
        repositorySelection: 'all',
        permissions: {},
        ...installation,
      },
    });
    await db.githubRepository.create({
      data: {
        installationId: connection.id,
        githubRepositoryId: BigInt(n),
        fullName: `acme/${key}`,
        private: true,
        defaultBranch: 'main',
        projectId: p.id,
        syncStatus: 'ok',
        ...repository,
      },
    });
  };
  const stopped = async (key: string) =>
    (await readProjectCoverage(db, [ids[key]!])).get(ids[key]!)!.stopped;
  const there = async (key: string) =>
    (await db.supplyChainProject.count({ where: { id: ids[key]! } })) === 1;
  const purgeAt = async (at: Date) => {
    await purgeRemovedInstallations(db, () => at);
    await purgeDroppedRepositories(db, () => at);
  };

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    teamId = (
      await db.team.create({
        data: { name: `stop-${stamp}`, slug: `stop-${stamp}` },
      })
    ).id;
    const at = new Date();
    await project('removed', { removedAt: at }, { enabled: false });
    await project('suspended', { suspendedAt: at }, { enabled: true });
    await project('dropped', {}, { enabled: false, syncStatus: 'not-found' });
    await project('off', {}, { enabled: false });
    // Two at once: what deletes the project is what is said
    await project(
      'dropped-suspended',
      { suspendedAt: at },
      { enabled: false, syncStatus: 'not-found' }
    );
    await project('off-suspended', { suspendedAt: at }, { enabled: false });
    await project('on', {}, { enabled: true });
  });

  afterAll(async () => {
    await db.team.deleteMany({ where: { id: teamId } });
    await db.$disconnect();
  });

  it('is told apart, with a date only when the project goes by itself', async () => {
    for (const key of ['removed', 'dropped'])
      expect(await stopped(key)).toEqual({
        reason: key,
        deletesAfter: expect.any(String),
      });
    for (const key of ['suspended', 'off'])
      expect(await stopped(key)).toEqual({ reason: key, deletesAfter: null });
    expect(await stopped('dropped-suspended')).toEqual({
      reason: 'dropped',
      deletesAfter: expect.any(String),
    });
    expect(await stopped('off-suspended')).toEqual({
      reason: 'suspended',
      deletesAfter: null,
    });
    expect(await stopped('on')).toBeUndefined();
  });

  it('gives the date the purge acts on, for every combination, and no date to what stays', async () => {
    const said = new Map<string, number | null>();
    for (const key of Object.keys(ids)) {
      const at = (await stopped(key))?.deletesAfter;
      said.set(key, at ? new Date(at).getTime() : null);
    }
    const dates = [...said.values()].filter(d => d !== null);
    expect(dates).toHaveLength(3);
    await purgeAt(new Date(Math.min(...dates) - 1000));
    for (const key of said.keys()) expect(await there(key), key).toBe(true);
    await purgeAt(new Date(Math.max(...dates) + 1000));
    for (const [key, date] of said)
      expect(await there(key), key).toBe(date === null);
  });
});

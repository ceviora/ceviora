// @vitest-environment node
/**
 * The three additive lockfile-detail columns of github_repositories (ADR-0026 section 11) against a real PostgreSQL: a
 * row created without them reads as null / [] / [], and the length limits hold per array element.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=<throwaway> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/schema-github-repo-lockfile-columns.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const base = BigInt(9_300_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;

describe.skipIf(!url)(
  'github_repositories lockfile columns against PostgreSQL',
  () => {
    let db: PrismaClient;
    let seq = 0;
    let teamId = '';
    let installationId = '';

    const repo = (extra: Record<string, unknown> = {}) =>
      db.githubRepository.create({
        data: githubRepositoryData(installationId, base + BigInt(++seq), extra),
      });

    beforeAll(async () => {
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 5 });
      const team = await db.team.create({ data: { name: tag, slug: tag } });
      teamId = team.id;
      const installation = await db.githubInstallation.create({
        data: githubInstallationData(teamId, base),
      });
      installationId = installation.id;
    });
    afterAll(async () => {
      if (!db) return;
      await db.team.deleteMany({ where: { id: teamId } });
      await db.$disconnect();
    });

    it('reads a row created without the new columns as null / [] / []', async () => {
      const row = await repo();
      expect(row).toMatchObject({
        checkedLockfile: null,
        uncheckedLockfiles: [],
        syncDetails: [],
      });
    });

    it('stores values within the limits', async () => {
      const row = await repo({
        checkedLockfile: 'c'.repeat(64),
        uncheckedLockfiles: ['Cargo.lock', 'u'.repeat(64)],
        syncDetails: ['ecosystem-off', 'r'.repeat(32)],
      });
      expect(row.checkedLockfile).toHaveLength(64);
      expect(row.uncheckedLockfiles).toHaveLength(2);
      expect(row.syncDetails).toHaveLength(2);
    });

    it('refuses a 65-character checked lockfile and a 65-character unchecked element (P2000)', async () => {
      await expect(
        repo({ checkedLockfile: 'c'.repeat(65) })
      ).rejects.toMatchObject({
        code: 'P2000',
      });
      await expect(
        repo({ uncheckedLockfiles: ['Cargo.lock', 'u'.repeat(65)] })
      ).rejects.toMatchObject({ code: 'P2000' });
    });

    it('refuses a 33-character reason (P2000)', async () => {
      await expect(
        repo({ syncDetails: ['ecosystem-off', 'r'.repeat(33)] })
      ).rejects.toMatchObject({ code: 'P2000' });
    });
  }
);

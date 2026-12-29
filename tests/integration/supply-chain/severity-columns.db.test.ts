// @vitest-environment node
/**
 * The severity columns of ADR-0023 section 5 (decision 01a265da): `osv_advisories.severity` / `severitySource` / `cvss`
 * and `project_findings.severity`. They are added nullable with no default, so a writer that does not know them yet
 * (the app code before the severity PR) keeps working, and a row written without them reads as "unknown" (NULL).
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run tests/integration/supply-chain/severity-columns.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

interface ColumnRow {
  table_name: string;
  column_name: string;
  data_type: string;
  character_maximum_length: number | null;
  is_nullable: string;
  column_default: string | null;
}

describe.skipIf(!url)('severity columns of advisories and findings', () => {
  let db: PrismaClient;
  let teamId: string | undefined;
  const stamp = Date.now();
  const advisoryId = `GHSA-sevcol-${stamp}`;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 2 });
    teamId = (
      await db.team.create({
        data: { name: `sevcol-${stamp}`, slug: `sevcol-${stamp}` },
      })
    ).id;
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    if (teamId) {
      await db.projectFinding.deleteMany({ where: { advisoryId } });
      await db.osvAdvisory.deleteMany({ where: { id: advisoryId } });
      await db.supplyChainProject.deleteMany({ where: { teamId } });
      await db.team.delete({ where: { id: teamId } });
    }
    await db.$disconnect();
  }, 60_000);

  it('the four columns exist, are nullable and have no default', async () => {
    const rows = await db.$queryRawUnsafe<ColumnRow[]>(
      `SELECT table_name, column_name, data_type, character_maximum_length, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND ((table_name = 'osv_advisories' AND column_name IN ('severity', 'severitySource', 'cvss'))
            OR (table_name = 'project_findings' AND column_name = 'severity'))
        ORDER BY table_name, column_name`
    );
    expect(
      rows.map(r => ({
        table: r.table_name,
        column: r.column_name,
        type: r.data_type,
        length: r.character_maximum_length,
        nullable: r.is_nullable,
        default: r.column_default,
      }))
    ).toEqual([
      {
        table: 'osv_advisories',
        column: 'cvss',
        type: 'jsonb',
        length: null,
        nullable: 'YES',
        default: null,
      },
      {
        table: 'osv_advisories',
        column: 'severity',
        type: 'smallint',
        length: null,
        nullable: 'YES',
        default: null,
      },
      {
        table: 'osv_advisories',
        column: 'severitySource',
        type: 'character varying',
        length: 8,
        nullable: 'YES',
        default: null,
      },
      {
        table: 'project_findings',
        column: 'severity',
        type: 'smallint',
        length: null,
        nullable: 'YES',
        default: null,
      },
    ]);
  });

  it('a row written without the columns reads as unknown, and the columns hold what is written', async () => {
    const project = await db.supplyChainProject.create({
      data: {
        teamId: teamId!,
        name: `sevcol-${stamp}`,
        slug: `sevcol-${stamp}`,
      },
    });
    await db.osvAdvisory.create({
      data: {
        id: advisoryId,
        modified: new Date(),
        isMalicious: false,
        aliases: [],
        raw: {},
      },
    });
    const finding = await db.projectFinding.create({
      data: {
        projectId: project.id,
        advisoryId,
        ecosystem: 'npm',
        name: 'sevcol',
        version: '1.0.0',
      },
    });
    const before = await db.osvAdvisory.findUniqueOrThrow({
      where: { id: advisoryId },
      select: { severity: true, severitySource: true, cvss: true },
    });
    expect(before).toEqual({
      severity: null,
      severitySource: null,
      cvss: null,
    });
    expect(
      (await db.projectFinding.findUniqueOrThrow({ where: { id: finding.id } }))
        .severity
    ).toBeNull();

    const cvss = [
      {
        version: '3.1',
        vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:H/A:N',
        baseScore: 7.5,
      },
    ];
    await db.osvAdvisory.update({
      where: { id: advisoryId },
      data: { severity: 3, severitySource: 'ghsa', cvss },
    });
    await db.projectFinding.update({
      where: { id: finding.id },
      data: { severity: 3 },
    });
    expect(
      await db.osvAdvisory.findUniqueOrThrow({
        where: { id: advisoryId },
        select: { severity: true, severitySource: true, cvss: true },
      })
    ).toEqual({ severity: 3, severitySource: 'ghsa', cvss });
    expect(
      (await db.projectFinding.findUniqueOrThrow({ where: { id: finding.id } }))
        .severity
    ).toBe(3);
  });
});

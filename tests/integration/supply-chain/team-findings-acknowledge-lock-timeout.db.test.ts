// @vitest-environment node
/**
 * An acknowledgement that waits for the project's finding lock longer than the API's lock_timeout answers 503 with
 * Retry-After and changes nothing (see team-findings-per-version.db.test.ts for the rest of the per-version inbox).
 * The shared client reads DATABASE_LOCK_TIMEOUT_MS when it is created, so this test has a file of its own.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/team-findings-acknowledge-lock-timeout.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { call, type Handler } from '../../helpers/route-call';

// Before any import reads it (the shared client is created when first imported): a short wait for the lock, not 10 s
vi.hoisted(() => {
  process.env['DATABASE_LOCK_TIMEOUT_MS'] = '1000';
});

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('acknowledge: lock_timeout', () => {
  let db: PrismaClient;
  let findings: typeof import('@/app/lib/supply-chain/findings');
  let ackRoute: { PATCH: Handler };
  const stamp = `${Date.now()}`;

  const world = async (tag: string) => {
    const team = await db.team.create({
      data: { name: `r2${tag}-${stamp}`, slug: `r2${tag}-${stamp}` },
    });
    const email = `r2${tag}-${stamp}@example.test`;
    const user = await db.user.create({
      data: { email, passwordHash: 'x', name: 'owner' },
    });
    await db.teamMember.create({
      data: { userId: user.id, teamId: team.id, role: 'OWNER' },
    });
    const project = await db.supplyChainProject.create({
      data: { teamId: team.id, name: 'P', slug: `r2${tag}-p-${stamp}` },
    });
    return {
      teamId: team.id,
      userId: user.id,
      projectId: project.id,
      jwt: signAccessToken({ sub: user.id, email, role: 'USER' }),
    };
  };
  const advisory = async (id: string, summary: string, isMalicious = false) => {
    await db.osvAdvisory.create({
      data: {
        id,
        modified: new Date('2026-11-01T00:00:00Z'),
        isMalicious,
        aliases: [],
        summary,
        raw: {},
      },
    });
    return id;
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    findings = await import('@/app/lib/supply-chain/findings');
    ackRoute =
      await import('@/app/api/teams/[teamId]/findings/[findingId]/acknowledge/route');
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it('answers 503 with Retry-After when the project lock is held longer than the API lock_timeout, and changes nothing', async () => {
    const w = await world('b');
    const project = { id: w.projectId };
    const team = { id: w.teamId };
    const user = { id: w.userId };
    const finding = await db.projectFinding.create({
      data: {
        projectId: project.id,
        advisoryId: await advisory(`MAL-r2-${stamp}-lock`, 's', true),
        ecosystem: 'npm',
        name: 'tar',
        version: '7.5.22',
        isMalicious: true,
        resolvedAt: new Date(),
      },
    });
    const jwt = w.jwt;
    let result!: Awaited<ReturnType<typeof call>>;
    await db.$transaction(async tx => {
      await findings.lockProject(tx, project.id);
      result = await call(
        ackRoute.PATCH,
        'PATCH',
        `/api/teams/${team.id}/findings/${finding.id}/acknowledge`,
        { bearer: jwt, params: { teamId: team.id, findingId: finding.id } }
      );
    });
    expect(result.status).toBe(503);
    expect(result.headers.get('retry-after')).toBe('5');
    expect(result.body).toMatchObject({ code: 'DB_TIMEOUT' });
    expect(
      (await db.projectFinding.findUnique({ where: { id: finding.id } }))!
        .acknowledgedAt
    ).toBeNull();
    expect(
      await db.auditLog.count({
        where: { action: 'supply_chain.finding.acknowledge', userId: user.id },
      })
    ).toBe(0);
  });
});

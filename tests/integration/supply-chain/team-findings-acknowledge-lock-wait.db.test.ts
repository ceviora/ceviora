// @vitest-environment node
/**
 * An acknowledgement that waits for the project's finding lock longer than Prisma's default transaction timeout (5 s)
 * but within the API's lock_timeout (10 s) succeeds, because the route gives its transaction the project timeout (see
 * team-findings-per-version.db.test.ts for the rest of the per-version inbox). It is not in the file of the 503 test:
 * that one sets DATABASE_LOCK_TIMEOUT_MS for the shared client, which is read when the client is created.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/team-findings-acknowledge-lock-wait.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { call, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
/** Longer than Prisma's default interactive transaction timeout (5 s), shorter than the API lock_timeout (10 s). */
const HOLD_MS = 6_500;

describe.skipIf(!url)('acknowledge: lock wait', () => {
  let db: PrismaClient;
  let findings: typeof import('@/app/lib/supply-chain/findings');
  let ackRoute: { PATCH: Handler };
  const stamp = `${Date.now()}`;

  const world = async (tag: string) => {
    const team = await db.team.create({
      data: { name: `lw${tag}-${stamp}`, slug: `lw${tag}-${stamp}` },
    });
    const email = `lw${tag}-${stamp}@example.test`;
    const user = await db.user.create({
      data: { email, passwordHash: 'x', name: 'owner' },
    });
    await db.teamMember.create({
      data: { userId: user.id, teamId: team.id, role: 'OWNER' },
    });
    const project = await db.supplyChainProject.create({
      data: { teamId: team.id, name: 'P', slug: `lw${tag}-p-${stamp}` },
    });
    return {
      teamId: team.id,
      userId: user.id,
      projectId: project.id,
      jwt: signAccessToken({ sub: user.id, email, role: 'USER' }),
    };
  };
  const advisory = async (
    id: string,
    summary: string,
    opts: { isMalicious?: boolean } = {}
  ) => {
    await db.osvAdvisory.create({
      data: {
        id,
        modified: new Date('2026-11-01T00:00:00Z'),
        isMalicious: opts.isMalicious ?? false,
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

  it(
    'acknowledges after waiting for the project lock longer than 5 s (the route gives its transaction the project timeout)',
    async () => {
      const w = await world('b');
      const finding = await db.projectFinding.create({
        data: {
          projectId: w.projectId,
          advisoryId: await advisory(`MAL-r3-${stamp}-wait`, 's', {
            isMalicious: true,
          }),
          ecosystem: 'npm',
          name: 'tar',
          version: '7.5.22',
          isMalicious: true,
          resolvedAt: new Date(),
        },
      });
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      let locked!: () => void;
      const lockTaken = new Promise<void>(resolve => (locked = resolve));
      // Another writer holds the project's finding lock for HOLD_MS, then commits
      const holder = db.$transaction(
        async tx => {
          await findings.lockProject(tx, w.projectId);
          locked();
          await released;
        },
        { timeout: HOLD_MS + 10_000 }
      );
      await lockTaken;
      const started = Date.now();
      const request = call(
        ackRoute.PATCH,
        'PATCH',
        `/api/teams/${w.teamId}/findings/${finding.id}/acknowledge`,
        { bearer: w.jwt, params: { teamId: w.teamId, findingId: finding.id } }
      );
      setTimeout(release, HOLD_MS);
      const [result] = await Promise.all([request, holder]);
      expect(Date.now() - started).toBeGreaterThanOrEqual(HOLD_MS - 100);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ acknowledged: true });
      expect(
        (await db.projectFinding.findUnique({ where: { id: finding.id } }))!
          .acknowledgedAt
      ).not.toBeNull();
    },
    HOLD_MS + 20_000
  );
});

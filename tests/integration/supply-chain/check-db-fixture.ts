/**
 * The shared set-up of the CI check database tests (PR-4a's TDA-3): a client on the test database, a team, the
 * check service with a notify queue that sends nothing, a project with a `check:submit` token, and the clean-up.
 *
 * No vitest hooks and no mocks: each test file calls these from its own `beforeAll` / `afterEach` / `afterAll`. Nothing
 * runs on import; the client is imported after `DATABASE_URL` is set, inside `openCheckDb`.
 */
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';

type CheckService = typeof import('@/app/lib/supply-chain/check-service');
type SetNotifyQueue =
  typeof import('@/app/lib/supply-chain/notify-queue').setNotifyQueueForTesting;

export interface CheckDb {
  db: PrismaClient;
  teamId: string;
  service: CheckService;
  setNotifyQueueForTesting: SetNotifyQueue;
}

/** Connects to `url`, creates a team named `<label>-<stamp>`, and replaces the notify queue with one that sends nothing. */
export async function openCheckDb(
  url: string,
  label: string,
  stamp: number
): Promise<CheckDb> {
  process.env['DATABASE_URL'] = url;
  const { createPrismaClient } = await import('@/lib/prisma-client');
  const db = createPrismaClient({}, { connectionString: url, max: 10 });
  const teamId = (
    await db.team.create({
      data: { name: `${label}-${stamp}`, slug: `${label}-${stamp}` },
    })
  ).id;
  const service = await import('@/app/lib/supply-chain/check-service');
  const { setNotifyQueueForTesting } =
    await import('@/app/lib/supply-chain/notify-queue');
  setNotifyQueueForTesting({ add: (async () => undefined) as never });
  return { db, teamId, service, setNotifyQueueForTesting };
}

/** A project of the team, named `name`, with a `check:submit` token that expires in a day. */
export async function newCheckProject(
  db: PrismaClient,
  teamId: string,
  name: string
): Promise<{ projectId: string; tokenId: string }> {
  const project = await db.supplyChainProject.create({
    data: { teamId, name, slug: name },
  });
  const t = generateProjectToken();
  const token = await db.projectToken.create({
    data: {
      projectId: project.id,
      name: 'ci',
      prefix: t.prefix,
      tokenHash: t.tokenHash,
      scopes: ['check:submit'],
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  return { projectId: project.id, tokenId: token.id };
}

/** After each test: the pending notifications, the advisories it listed (with their findings), and the team's projects. */
export async function clearCheckDb(
  { db, teamId, service }: CheckDb,
  advisoryIds: string[]
): Promise<void> {
  await service.flushSuspiciousNotifications();
  await db.projectFinding.deleteMany({
    where: { advisoryId: { in: advisoryIds } },
  });
  await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
  advisoryIds.length = 0;
  await db.supplyChainProject.deleteMany({ where: { teamId } });
}

/** After all tests: the real notify queue back, the team removed, the client closed. */
export async function closeCheckDb(fx: CheckDb | undefined): Promise<void> {
  if (!fx) return;
  fx.setNotifyQueueForTesting(null);
  await fx.db.team.delete({ where: { id: fx.teamId } });
  await fx.db.$disconnect();
}

// @vitest-environment node
/**
 * ADR-0023 section 5: the class of a version in a finding notification is decided among the rows of the run (as the
 * inbox does for the state of the version). Real PostgreSQL; SMTP is a spy and Socket.IO a recorder.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39881/postgres DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/finding-notify-version-class.db.test.ts
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { EmailService } from '@/app/lib/services/email';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const TYPE = 'supply_chain.finding.detected';

describe.skipIf(!url)('finding notification: class of a version', () => {
  let db: PrismaClient;
  let deliver: typeof import('@/app/lib/supply-chain/finding-delivery').deliverFindings;
  let teamId: string;
  let owner: { id: string; email: string };
  const stamp = Date.now();
  let counter = 0;
  const advisoryIds: string[] = [];
  const saved = {
    enabled: process.env['SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED'],
    since: process.env['SUPPLY_CHAIN_FINDING_NOTIFY_SINCE'],
  };

  const newProject = async () => {
    counter += 1;
    return (
      await db.supplyChainProject.create({
        data: { teamId, name: `vc${counter}`, slug: `vc${counter}-${stamp}` },
      })
    ).id;
  };

  /** A finding of tar@1.0.0 with its own advisory. */
  const addFinding = async (
    projectId: string,
    o: { malicious: boolean; notifiedAt?: Date | null }
  ) => {
    counter += 1;
    const advisoryId = `${o.malicious ? 'MAL' : 'GHSA'}-VC-${stamp}-${counter}`;
    advisoryIds.push(advisoryId);
    await db.osvAdvisory.create({
      data: {
        id: advisoryId,
        modified: new Date(),
        isMalicious: o.malicious,
        aliases: [],
        summary: `summary of ${advisoryId}`,
        raw: {},
      },
    });
    const finding = await db.projectFinding.create({
      data: {
        projectId,
        advisoryId,
        ecosystem: 'npm',
        name: 'tar',
        version: '1.0.0',
        isMalicious: o.malicious,
        openedAt: new Date(Date.now() - 1000),
        notifiedAt: o.notifiedAt ?? null,
      },
    });
    return { id: finding.id, advisoryId };
  };

  const notifications = (projectId: string) =>
    db.userNotification.findMany({
      where: {
        userId: owner.id,
        type: TYPE,
        dedupeKey: { startsWith: `finding-${projectId}-` },
      },
      orderBy: { createdAt: 'asc' },
    });
  const notifiedAt = async (id: string) =>
    (await db.projectFinding.findUniqueOrThrow({ where: { id } })).notifiedAt;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    teamId = (
      await db.team.create({
        data: { name: `vc-${stamp}`, slug: `vc-${stamp}` },
      })
    ).id;
    owner = await db.user.create({
      data: {
        email: `owner-${stamp}@example.test`,
        passwordHash: 'x',
        name: 'owner',
        emailVerified: true,
      },
      select: { id: true, email: true },
    });
    await db.teamMember.create({
      data: { teamId, userId: owner.id, role: 'OWNER' },
    });
    ({ deliverFindings: deliver } =
      await import('@/app/lib/supply-chain/finding-delivery'));
  });

  beforeEach(() => {
    process.env['SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED'] = 'true';
    process.env['SUPPLY_CHAIN_FINDING_NOTIFY_SINCE'] =
      '2026-01-01T00:00:00.000Z';
    vi.spyOn(EmailService, 'sendEmail').mockResolvedValue({ success: true });
    (globalThis as { io?: unknown }).io = {
      to: () => ({ emit: () => undefined }),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as { io?: unknown }).io;
    for (const [key, value] of [
      ['SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED', saved.enabled],
      ['SUPPLY_CHAIN_FINDING_NOTIFY_SINCE', saved.since],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  afterAll(async () => {
    if (db) {
      await db.team.delete({ where: { id: teamId } });
      await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
      await db.user.deleteMany({
        where: { email: { endsWith: `-${stamp}@example.test` } },
      });
      await db.$disconnect();
    }
  });

  it('a malicious and a vulnerable advisory of one version that are candidates together are one malicious notification', async () => {
    const p = await newProject();
    const mal = await addFinding(p, { malicious: true });
    const vuln = await addFinding(p, { malicious: false });

    await deliver(db, p, { finalAttempt: false });

    const rows = await notifications(p);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dedupeKey).toContain(`finding-${p}-m-`);
    expect(rows[0]!.dedupeKey).not.toContain('-v-');
    expect(rows[0]!.body).toMatch(/^Found 1 compromised/);
    expect(rows[0]!.body).toContain(mal.advisoryId);
    expect(rows[0]!.body).toContain(vuln.advisoryId);
    expect(await notifiedAt(mal.id)).not.toBeNull();
    expect(await notifiedAt(vuln.id)).not.toBeNull();
  });

  it('a vulnerable advisory attached after the malicious row was notified is a vulnerable notification, and nothing is sent again as malicious', async () => {
    const p = await newProject();
    const mal = await addFinding(p, {
      malicious: true,
      notifiedAt: new Date(Date.now() - 500),
    });
    const vuln = await addFinding(p, { malicious: false });

    await deliver(db, p, { finalAttempt: false });

    const rows = await notifications(p);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dedupeKey).toContain(`finding-${p}-v-`);
    expect(rows[0]!.body).toMatch(/^Found 1 vulnerable version/);
    expect(rows[0]!.body).toContain(vuln.advisoryId);
    expect(rows[0]!.body).not.toContain(mal.advisoryId);
    expect(EmailService.sendEmail).not.toHaveBeenCalled();
    expect(await notifiedAt(vuln.id)).not.toBeNull();
  });
});

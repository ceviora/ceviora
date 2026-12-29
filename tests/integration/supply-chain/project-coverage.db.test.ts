// @vitest-environment node
/**
 * The coverage of a project in GET /api/supply-chain/projects and /projects/[id], against a real PostgreSQL: what the
 * GitHub sync and the last check left in the database, read as one state.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/project-coverage.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { readProjectCoverage } from '@/app/lib/supply-chain/coverage-read';
import { staleAfterMs } from '@/app/lib/supply-chain/osv-status';
import { REMATCH_HEAD_WINDOW_MS } from '@/app/lib/supply-chain/rematch-window';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('coverage of a project', () => {
  let db: PrismaClient;
  let list: { GET: Handler };
  let one: { GET: Handler };
  let teamId: string;
  let userId: string;
  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  const call = callerFor(users, { clientIp: '198.51.100.62' });
  const ids: Record<string, string> = {};
  const now = new Date();
  let n = 0;
  const runs: string[] = [];

  const project = async (
    key: string,
    heads: Array<Date | [ref: string, at: Date, kind?: string]>,
    repository?: {
      enabled?: boolean;
      syncStatus?: string;
      removedAt?: Date;
      suspendedAt?: Date;
      workflowScanEnabledAt?: Date;
      workflowScanStatus?: string;
      checkedLockfile?: string | null;
      uncheckedLockfiles?: string[];
      syncDetails?: string[];
    },
    lockfileKind = 'pnpm-lock'
  ) => {
    const p = await db.supplyChainProject.create({
      data: { teamId, name: key, slug: `cov-${key}-${stamp}` },
    });
    ids[key] = p.id;
    if (heads.length > 0) {
      const set = await db.componentSet.create({
        data: { projectId: p.id, digest: `${key}-${stamp}`, componentCount: 0 },
      });
      for (const [i, head] of heads.entries()) {
        const [ref, lastSeenAt, kind = lockfileKind] = Array.isArray(head)
          ? head
          : [`ref-${i}`, head];
        const snapshot = await db.dependencySnapshot.create({
          data: {
            projectId: p.id,
            componentSetId: set.id,
            ref,
            lockfileKind: kind,
          },
        });
        await db.projectRefHead.create({
          data: {
            projectId: p.id,
            ref,
            snapshotId: snapshot.id,
            lastSeenAt,
          },
        });
      }
    }
    if (!repository) return;
    n += 1;
    const connection = await db.githubInstallation.create({
      data: {
        githubInstallationId: BigInt(stamp) * 100n + BigInt(n),
        teamId,
        githubAccountId: BigInt(n),
        accountLogin: 'acme',
        accountType: 'Organization',
        repositorySelection: 'all',
        permissions: {},
        removedAt: repository.removedAt ?? null,
        suspendedAt: repository.suspendedAt ?? null,
        workflowScanEnabledAt: repository.workflowScanEnabledAt ?? null,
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
        enabled: repository.enabled ?? true,
        syncStatus: repository.syncStatus ?? 'ok',
        workflowScanStatus: repository.workflowScanStatus ?? 'pending',
        checkedLockfile:
          repository.checkedLockfile === undefined
            ? 'pnpm-lock.yaml'
            : repository.checkedLockfile,
        uncheckedLockfiles: repository.uncheckedLockfiles ?? [],
        syncDetails: repository.syncDetails ?? [],
      },
    });
  };

  const sync = async (ecosystem: string, startedAt: Date, ok = true) => {
    const run = await db.osvSyncRun.create({
      data: {
        ecosystem,
        status: ok ? 'succeeded' : 'failed',
        startedAt,
        finishedAt: startedAt,
      },
    });
    runs.push(run.id);
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    process.env['SUPPLY_CHAIN_REMATCH_ENABLED'] = 'true';
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    list = await import('@/app/api/supply-chain/projects/route');
    one = await import('@/app/api/supply-chain/projects/[id]/route');
    teamId = (
      await db.team.create({
        data: { name: `cov-${stamp}`, slug: `cov-${stamp}` },
      })
    ).id;
    const user = await db.user.create({
      data: {
        email: `cov-${stamp}@example.test`,
        passwordHash: 'x',
        name: 'member',
      },
    });
    userId = user.id;
    await db.teamMember.create({ data: { userId, teamId, role: 'VIEWER' } });
    users['member'] = {
      id: userId,
      jwt: signAccessToken({ sub: userId, email: user.email, role: 'USER' }),
    };
    await sync('npm', now);
    const old = new Date(now.getTime() - REMATCH_HEAD_WINDOW_MS - 60_000);
    await project('ci-fresh', [old, now]);
    await project('ci-old', [old]);
    await project('ci-never', []);
    await project('gh-ok', [now], {
      workflowScanEnabledAt: now,
      workflowScanStatus: 'ok',
    });
    await project('gh-partial', [now], {
      workflowScanEnabledAt: now,
      workflowScanStatus: 'partial',
    });
    await project('gh-off', [now], { enabled: false });
    await project('gh-removed', [now], { removedAt: now });
    await project('gh-suspended', [now], { suspendedAt: now });
    await project('gh-unread', [now], { syncStatus: 'unsupported-lockfile' });
    await project('gh-other-lockfile', [now], {
      uncheckedLockfiles: ['Cargo.lock'],
    });
    await project('gh-limited', [now], { syncDetails: ['match-limited'] });
    await project('gh-newer-detail', [now], { syncDetails: ['of-a-newer'] });
    await project('gh-before-columns', [now], { checkedLockfile: null });
    await project('gh-again', [now], { syncStatus: 'pending' });
    await project('ci-main-old', [
      ['main', old],
      ['refs/pull/1/merge', now],
      ['2/merge', now],
    ]);
    await project('ci-pr-only', [['refs/pull/1/merge', now]]);
    // crates.io was never synced successfully in this database
    await project('ci-cargo', [now], undefined, 'cargo-lock');
    // A ref per ecosystem: the one that is not synced shows, whichever ref comes first
    await project('ci-two-a', [
      ['main', now],
      ['main-rust', now, 'cargo-lock'],
    ]);
    await project('ci-two-b', [
      ['main', now, 'cargo-lock'],
      ['web', now],
    ]);
    await project('ci-two-pr', [
      ['main', now],
      ['refs/pull/2/merge', now, 'cargo-lock'],
    ]);
    // ... but not one that is no longer used
    await project('ci-two-left', [
      ['main', now],
      ['rust-trial', old, 'cargo-lock'],
    ]);
    await project('ci-newer-kind', [now], undefined, 'of-a-newer');
  });

  afterAll(async () => {
    await db.osvSyncRun.deleteMany({ where: { id: { in: runs } } });
    await db.team.deleteMany({ where: { id: teamId } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  });

  it('lists the state of every project, from the newest of its refs', async () => {
    const res = await call(list.GET, 'GET', '/api/supply-chain/projects', {
      as: 'member',
    });
    const states = Object.fromEntries(
      res.body.projects.map(
        (p: { name: string; coverage: { state: string } }) => [
          p.name,
          p.coverage.state,
        ]
      )
    );
    expect(states).toEqual({
      'ci-fresh': 'checked',
      'ci-old': 'stale',
      'ci-never': 'never',
      'gh-ok': 'checked',
      'gh-partial': 'checked',
      'gh-off': 'stopped',
      'gh-removed': 'stopped',
      'gh-suspended': 'stopped',
      'gh-unread': 'unread',
      'gh-other-lockfile': 'partial',
      'gh-limited': 'partial',
      'gh-newer-detail': 'partial',
      'gh-before-columns': 'partial',
      'gh-again': 'waiting',
      'ci-main-old': 'stale',
      'ci-pr-only': 'checked',
      'ci-cargo': 'outdated',
      'ci-two-a': 'outdated',
      'ci-two-b': 'outdated',
      'ci-two-pr': 'outdated',
      'ci-two-left': 'checked',
      'ci-newer-kind': 'outdated',
    });
    // The state only: nothing of the connection itself is added to the answer
    expect(res.body.projects[0]).not.toHaveProperty(
      'githubRepository.syncStatus'
    );
  });

  it('the project itself answers the same coverage', async () => {
    const res = await call(
      one.GET,
      'GET',
      `/api/supply-chain/projects/${ids['ci-fresh']}`,
      { as: 'member', params: { id: ids['ci-fresh']! } }
    );
    expect(res.body.project.coverage).toEqual({
      state: 'checked',
      checkedAt: now.toISOString(),
      workflowChecked: false,
    });
  });

  it('follows the last successful sync of the ecosystem, by the limit of the CI check', async () => {
    const state = async (at: Date) =>
      (await readProjectCoverage(db, [ids['ci-fresh']!], at)).get(
        ids['ci-fresh']!
      )!.state;
    const limit = staleAfterMs();
    expect(await state(new Date(now.getTime() + limit))).toBe('checked');
    const later = new Date(now.getTime() + limit + 1);
    expect(await state(later)).toBe('outdated');
    // A failed run is no data
    await sync('npm', later, false);
    expect(await state(later)).toBe('outdated');
    await sync('npm', later);
    expect(await state(later)).toBe('checked');
  });

  it('is checked again once every ecosystem of the project is synced', async () => {
    await sync('crates.io', now);
    const read = await readProjectCoverage(db, Object.values(ids), now);
    for (const key of ['ci-two-a', 'ci-two-b', 'ci-two-pr', 'ci-cargo'])
      expect(read.get(ids[key]!)!.state, key).toBe('checked');
    expect(read.get(ids['ci-newer-kind']!)!.state).toBe('outdated');
  });

  it('nothing is checked while the re-match is off', async () => {
    const read = await readProjectCoverage(db, Object.values(ids), now, {
      ...process.env,
      SUPPLY_CHAIN_REMATCH_ENABLED: 'false',
    });
    expect(read.get(ids['ci-fresh']!)!.state).toBe('unmatched');
    expect([...read.values()].map(c => c.state)).not.toContain('checked');
  });

  it('the CI settings count as checked only with the flag on, the check on and a complete check', async () => {
    const all = Object.values(ids);
    const checked = async (flag: string) => {
      const read = await readProjectCoverage(db, all, now, {
        ...process.env,
        GITHUB_APP_WORKFLOW_SCAN_ENABLED: flag,
      });
      return Object.keys(ids).filter(k => read.get(ids[k]!)!.workflowChecked);
    };
    expect(await checked('true')).toEqual(['gh-ok']);
    expect(await checked('false')).toEqual([]);
  });
});

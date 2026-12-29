// @vitest-environment node
/**
 * The gauge of repositories whose workflow check waits after an error or a partial run (tracked TPA-R3 of ADR-0028
 * stage 2): the oldest-mark gauge leaves them out, so this one measures them from the time they are due again.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { ERROR_RETRY_AFTER_MS } from '@/app/lib/github-app/repo-sync';
import { ERROR_RETRY_AFTER_MS as SHARED_WAIT } from '@/app/lib/github-app/sync-status';
import {
  githubWorkflowWaitOldestDueAge,
  refreshGithubWorkflowWaitMetrics,
} from '@/app/lib/supply-chain/metrics';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(9_500_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const MIN = 60_000;

const gaugeValue = async () =>
  (await githubWorkflowWaitOldestDueAge.get()).values[0]?.value;

describe('the workflow wait gauge, without a database', () => {
  it('waits as long as the pickup does, and the sync alert reads it', () => {
    expect(ERROR_RETRY_AFTER_MS).toBe(10 * MIN);
    // the pickup and the gauge read one constant
    expect(SHARED_WAIT).toBe(ERROR_RETRY_AFTER_MS);
    expect(
      readFileSync('config/prometheus-supply-chain-alerts.yml', 'utf8')
    ).toContain(
      'ceviora_github_app_workflow_wait_oldest_due_age_seconds > 900'
    );
  });
});

describe.skipIf(!url)('the workflow wait gauge against PostgreSQL', () => {
  let db: PrismaClient;
  let seq = 0;
  const teamIds: string[] = [];
  const mine: string[] = [];

  /**
   * Refreshes the gauge as if this test's repositories were the only marked ones: the marks of all others are taken
   * off inside a transaction that is then rolled back (the database is shared with the other db tests).
   */
  const measure = async (now: Date, flagOn = true) => {
    const rollback = new Error('rollback');
    await db
      .$transaction(async tx => {
        await tx.$executeRaw`
          UPDATE github_repositories SET "syncRequestedAt" = NULL WHERE NOT (id = ANY(${mine}::text[]))`;
        await refreshGithubWorkflowWaitMetrics(tx as never, now, flagOn);
        throw rollback;
      })
      .catch(error => {
        if (error !== rollback) throw error;
      });
    return gaugeValue();
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 4 });
  });
  afterAll(async () => {
    if (!db) return;
    await db.supplyChainProject.deleteMany({
      where: { teamId: { in: teamIds } },
    });
    await db.team.deleteMany({ where: { id: { in: teamIds } } });
    await db.$disconnect();
  });

  /** One repository of its own team (other tests' rows are of other teams and are not in the way of the assertions). */
  const repository = async (
    on: boolean,
    extra: Record<string, unknown>
  ): Promise<string> => {
    const team = await db.team.create({
      data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}` },
    });
    teamIds.push(team.id);
    const inst = await db.githubInstallation.create({
      data: githubInstallationData(team.id, base + BigInt(++seq), {
        workflowScanEnabledAt: on ? new Date() : null,
      }),
    });
    const project = await db.supplyChainProject.create({
      data: {
        teamId: team.id,
        name: `${tag}-p${++seq}`,
        slug: `${tag}-p${seq}`,
      },
    });
    const repo = await db.githubRepository.create({
      data: githubRepositoryData(inst.id, base + 50_000n + BigInt(++seq), {
        projectId: project.id,
        ...extra,
      }),
    });
    mine.push(repo.id);
    return repo.id;
  };

  it('counts a waiting repository from the end of its wait, a newer push from the push, and nothing else', async () => {
    const t0 = new Date(Date.UTC(2099, 0, 1));
    const at = (min: number) => new Date(t0.getTime() + min * MIN);
    // partial, last attempt at t0, marked before it: due at t0 + 10 min
    const waiting = await repository(true, {
      workflowScanStatus: 'partial',
      lastSyncedAt: at(0),
      syncRequestedAt: at(-5),
    });
    expect(await measure(at(25))).toBe(15 * 60);

    // a push after the last attempt is due at once: counted from the push
    await db.githubRepository.update({
      where: { id: waiting },
      data: { syncRequestedAt: at(2) },
    });
    expect(await measure(at(25))).toBe(23 * 60);

    // still inside its wait: 0
    expect(await measure(at(1))).toBe(0);
    // with the flag off the pickup does not wait: counted from the mark even inside the wait
    await db.githubRepository.update({
      where: { id: waiting },
      data: { syncRequestedAt: at(-5) },
    });
    expect(await measure(at(1), false)).toBe(6 * 60);
  });

  it('leaves out an ok check, a sync error, and an installation with the check off', async () => {
    // the rows of the test above are due in 2099, later than `now` here: they count as 0
    const t0 = new Date(Date.UTC(2098, 0, 1));
    const old = {
      lastSyncedAt: t0,
      syncRequestedAt: new Date(t0.getTime() - MIN),
    };
    await repository(true, { workflowScanStatus: 'ok', ...old });
    await repository(true, {
      workflowScanStatus: 'error',
      syncStatus: 'error',
      ...old,
    });
    await repository(false, { workflowScanStatus: 'partial', ...old });
    expect(await measure(new Date(t0.getTime() + 60 * MIN))).toBe(0);
  });
});

// @vitest-environment node
/**
 * Two small guarantees of the audit follow-up: a closed finding that the daily purge deleted between the read and the
 * reopening is created as a new row (not lost), and one failing step of the daily job does not stop the others or the
 * finishing log.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const logs = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({ logger: logs }));
const maintenance = vi.hoisted(() => ({
  deleteExpiredInstallStates: vi.fn(async () => 2),
  markDailyReconcile: vi.fn(async () => ({
    repositories: 1,
    installations: 1,
  })),
  purgeClosedWorkflowFindings: vi.fn(async () => 3),
  purgeDeletedProjectFindings: vi.fn(async () => {
    throw new Error('boom');
  }),
  purgeDroppedRepositories: vi.fn(async () => ({
    repositories: 0,
    projects: 0,
    failed: 0,
  })),
  purgeRemovedInstallations: vi.fn(async () => ({
    installations: 0,
    projects: 0,
    failed: 0,
  })),
  removeInstallationsOfDeletedTeams: vi.fn(async () => 0),
}));
vi.mock('@/app/lib/github-app/maintenance', () => maintenance);
vi.mock('@/app/lib/github-app/installation-sync', () => ({
  reconcileInstallations: vi.fn(async () => ({ installations: 0 })),
  syncInstallationRepositories: vi.fn(),
}));

import { runDaily } from '@/app/lib/github-app/sync-runner';
import { writeWorkflowOutcome } from '@/app/lib/github-app/workflow-store';

beforeEach(() => vi.clearAllMocks());

describe('runDaily', () => {
  it('logs a failed step and still runs the later ones and the finishing log', async () => {
    const deps = { db: {}, now: () => new Date('2026-11-16T03:17:00Z') };
    const result = await runDaily(deps as never);
    expect(maintenance.purgeDeletedProjectFindings).toHaveBeenCalledTimes(1);
    // the step after the failing one ran
    expect(maintenance.purgeClosedWorkflowFindings).toHaveBeenCalledTimes(1);
    expect(result.closedFindings).toBe(3);
    expect(result.deletedProjects).toBeNull();
    expect(logs.error).toHaveBeenCalledWith(
      'GitHub App daily step failed',
      expect.objectContaining({
        metadata: expect.objectContaining({ step: 'purge-deleted-projects' }),
      })
    );
    expect(logs.info).toHaveBeenCalledWith(
      'GitHub App daily job finished',
      expect.anything()
    );
  });
});

describe('writeWorkflowOutcome: reopening a closed finding', () => {
  const closed = {
    id: 'f-1',
    key: 'k1',
    resolvedAt: new Date('2026-08-01T00:00:00Z'),
    rule: 'permissions',
    severity: 'medium',
    path: '.github/workflows/ci.yml',
    job: null,
    step: null,
    line: 1,
    subject: null,
  };
  const finding = {
    key: 'k1',
    rule: 'permissions',
    severity: 'medium',
    path: '.github/workflows/ci.yml',
    job: null,
    step: null,
    line: 1,
    subject: null,
  };
  const outcome = {
    status: 'ok' as const,
    keepMark: false,
    inputSha: 'c'.repeat(64),
    headSha: 'a'.repeat(40),
    scan: {
      checked: new Set(['.github/workflows/ci.yml']),
      listed: new Set(['.github/workflows/ci.yml']),
      findings: [finding],
    },
  };
  const tx = (reopenedCount: number) => {
    const createMany = vi.fn(async () => ({ count: 1 }));
    const updateMany = vi.fn(
      async (args: { where: { resolvedAt?: unknown } }) =>
        args.where.resolvedAt ? { count: reopenedCount } : { count: 0 }
    );
    const repo = {
      id: 'r-1',
      projectId: 'p-1',
      enabled: true,
      workflowScanVersion: 'v',
    };
    return {
      createMany,
      updateMany,
      repo,
      client: {
        // the repository's row, read FOR UPDATE
        $queryRaw: async () => [repo],
        githubRepository: {
          update: async () => ({}),
        },
        workflowFinding: {
          findMany: async () => [closed],
          updateMany,
          createMany,
        },
      },
    };
  };

  it('reopens by a conditional update (only while it is still closed)', async () => {
    const t = tx(1);
    await writeWorkflowOutcome(
      t.client as never,
      'r-1',
      outcome as never,
      new Date()
    );
    expect(t.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'f-1', resolvedAt: { not: null } },
        data: expect.objectContaining({ resolvedAt: null, baseline: false }),
      })
    );
    expect(t.createMany).not.toHaveBeenCalled();
  });

  it('creates a new row, reported as new, when the closed row is gone (the purge ran meanwhile)', async () => {
    const t = tx(0);
    await writeWorkflowOutcome(
      t.client as never,
      'r-1',
      outcome as never,
      new Date()
    );
    expect(t.createMany).toHaveBeenCalledTimes(1);
    const data = (
      t.createMany.mock.calls[0] as unknown as [
        { data: Array<Record<string, unknown>> },
      ]
    )[0].data;
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      projectId: 'p-1',
      key: 'k1',
      baseline: false,
    });
  });

  it('writes nothing for a repository that is switched off', async () => {
    const t = tx(1);
    t.repo.enabled = false;
    expect(
      await writeWorkflowOutcome(
        t.client as never,
        'r-1',
        outcome as never,
        new Date()
      )
    ).toBe(false);
    expect(t.updateMany).not.toHaveBeenCalled();
    expect(t.createMany).not.toHaveBeenCalled();
  });
});

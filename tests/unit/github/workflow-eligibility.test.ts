// @vitest-environment node
/**
 * The repositories a team's workflow findings and vendor candidates come from, in one helper (ADR-0028 section 3):
 * both ids are the team, the installation is live and has the check on, the repository is on, the project is not deleted.
 */
import { describe, expect, it } from 'vitest';
import {
  teamEligibleRepositoryWhere,
  teamHasWorkflowInstallation,
} from '@/app/lib/github-app/eligibility';

describe('teamEligibleRepositoryWhere', () => {
  it('names the team on the project and on the installation, and every live condition', () => {
    expect(teamEligibleRepositoryWhere('t-1')).toEqual({
      enabled: true,
      project: { is: { teamId: 't-1', deletedAt: null } },
      installation: {
        removedAt: null,
        suspendedAt: null,
        team: { isActive: true, deletedAt: null },
        teamId: 't-1',
        workflowScanEnabledAt: { not: null },
      },
    });
  });
});

describe('teamHasWorkflowInstallation', () => {
  it('counts only installations of the team that are not removed and have the check on', async () => {
    const seen: unknown[] = [];
    const db = {
      githubInstallation: {
        count: async (args: unknown) => {
          seen.push(args);
          return 1;
        },
      },
    };
    expect(await teamHasWorkflowInstallation(db as never, 't-1')).toBe(true);
    expect(seen[0]).toEqual({
      where: {
        teamId: 't-1',
        removedAt: null,
        workflowScanEnabledAt: { not: null },
      },
    });
    expect(
      await teamHasWorkflowInstallation(
        { githubInstallation: { count: async () => 0 } } as never,
        't-1'
      )
    ).toBe(false);
  });
});

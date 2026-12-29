/**
 * Reading the workflow findings (ADR-0028 sections 3 to 5): all of them for one project screen, and the high / critical
 * ones that are new since the install for the inbox. Reading needs an active membership of the project's team; "no
 * such project / team" and "not a member" are one outcome (null).
 *
 * While the flag is off nothing is read: the answer says the check is stopped. A state that is not a complete check
 * (`pending`, `partial`, `unsupported`, `error`) is returned as it is, so the screen cannot show it as "no problem".
 * The answer carries no file content, expression or secret name: the database has none.
 */
import type { Prisma, PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import {
  teamEligibleRepositoryWhere,
  teamHasWorkflowInstallation,
} from '@/app/lib/github-app/eligibility';
import {
  activeRole,
  authorizeProject,
} from '@/app/lib/supply-chain/management';
import { installationState, type InstallationState } from './connections';
import { workflowScanEnabled } from './config';
import {
  INBOX_SEVERITIES,
  WorkflowSeveritySchema,
  cliOnlyRules,
  lineMayShift,
  readWorkflowScanStatus,
  ruleText,
  workflowBlobUrl,
  type WorkflowScreenState,
  type WorkflowSeverity,
} from './workflow-view';

/** At most this many findings in one answer (a repository with more is cut, and the answer says so). */
export const WORKFLOW_FINDING_LIMIT = 500;
export const WORKFLOW_INBOX_LIMIT = 200;

export interface WorkflowFindingView {
  id: string;
  rule: string;
  title: string;
  fix: string | null;
  severity: WorkflowSeverity;
  path: string;
  job: string | null;
  step: number | null;
  line: number | null;
  /** The line on GitHub at the commit the line numbers come from (null when it cannot be built). */
  href: string | null;
  openedAt: Date;
}

export interface ProjectWorkflowView {
  /** `stopped`: the flag is off, so no finding or status is given. */
  state: WorkflowScreenState;
  repository: { fullName: string } | null;
  installation: InstallationState | null;
  lastScanAt: Date | null;
  /** The last read was partial: the line numbers may have moved since the commit they were made from. */
  lineMayShift: boolean;
  findings: WorkflowFindingView[];
  truncated: boolean;
  /** Rules that only the CLI checks (named so that "no finding" is not read as "checked"). */
  cliOnly: { id: string; title: string }[];
}

const EMPTY: Omit<ProjectWorkflowView, 'state'> = {
  repository: null,
  installation: null,
  lastScanAt: null,
  lineMayShift: false,
  findings: [],
  truncated: false,
  cliOnly: [],
};

/** A finding row of the database to its view; a severity this version does not know drops the row (and is logged). */
function toView(
  row: {
    id: string;
    rule: string;
    severity: string;
    path: string;
    job: string | null;
    step: number | null;
    line: number | null;
    openedAt: Date;
  },
  repo: { fullName: string; lastWorkflowScanSha: string | null }
): WorkflowFindingView | null {
  const severity = WorkflowSeveritySchema.safeParse(row.severity);
  if (!severity.success) {
    logger.warn('Workflow finding with an unknown severity was left out', {
      findingId: row.id,
    });
    return null;
  }
  const text = ruleText(row.rule);
  return {
    id: row.id,
    rule: row.rule,
    title: text.title,
    fix: text.fix,
    severity: severity.data,
    path: row.path,
    job: row.job,
    step: row.step,
    line: row.line,
    href: workflowBlobUrl(
      repo.fullName,
      repo.lastWorkflowScanSha,
      row.path,
      row.line
    ),
    openedAt: row.openedAt,
  };
}

const SEVERITY_ORDER: readonly WorkflowSeverity[] = [
  'critical',
  'high',
  'medium',
  'low',
];

const FINDING_SELECT = {
  id: true,
  rule: true,
  severity: true,
  path: true,
  job: true,
  step: true,
  line: true,
  openedAt: true,
} as const;
type FindingRow = Prisma.WorkflowFindingGetPayload<{
  select: typeof FINDING_SELECT;
}>;

export async function listProjectWorkflow(
  db: PrismaClient,
  userId: string,
  projectId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ProjectWorkflowView | null> {
  const found = await authorizeProject(db, userId, projectId, false);
  if (!found) return null;
  if (!workflowScanEnabled(env)) return { ...EMPTY, state: 'stopped' };

  const repo = await db.githubRepository.findUnique({
    where: { projectId },
    select: {
      fullName: true,
      enabled: true,
      workflowScanStatus: true,
      lastWorkflowScanSha: true,
      lastWorkflowScanAt: true,
      installation: {
        select: {
          teamId: true,
          removedAt: true,
          suspendedAt: true,
          workflowScanEnabledAt: true,
        },
      },
    },
  });
  // A repository whose installation belongs to another team than the project is not this project's (the team boundary)
  if (!repo || repo.installation.teamId !== found.project.teamId)
    return { ...EMPTY, state: 'no-repository' };

  const installation = installationState(repo.installation);
  const base = {
    repository: { fullName: repo.fullName },
    installation,
    cliOnly: cliOnlyRules(),
  };
  // Not checked at all: say why, and show no finding (turning the check off deleted them)
  if (!repo.installation.workflowScanEnabledAt)
    return { ...EMPTY, ...base, state: 'not-enabled' };
  if (!repo.enabled) return { ...EMPTY, ...base, state: 'repository-off' };

  const status = readWorkflowScanStatus(repo.workflowScanStatus);
  // Most serious first, read severity by severity: the cut at the limit can only drop the least serious findings
  const rows: FindingRow[] = [];
  for (const severity of SEVERITY_ORDER) {
    const room = WORKFLOW_FINDING_LIMIT + 1 - rows.length;
    if (room <= 0) break;
    rows.push(
      ...(await db.workflowFinding.findMany({
        where: { projectId, resolvedAt: null, severity },
        select: FINDING_SELECT,
        orderBy: [{ path: 'asc' }, { line: 'asc' }, { id: 'asc' }],
        take: room,
      }))
    );
  }
  const findings = rows
    .slice(0, WORKFLOW_FINDING_LIMIT)
    .map(row => toView(row, repo))
    .filter((v): v is WorkflowFindingView => v !== null);
  return {
    ...base,
    state: status,
    lastScanAt: repo.lastWorkflowScanAt,
    lineMayShift: lineMayShift(status),
    findings,
    truncated: rows.length > WORKFLOW_FINDING_LIMIT,
  };
}

export interface InboxWorkflowFinding extends WorkflowFindingView {
  project: { id: string; name: string; slug: string };
  repository: string;
  lineMayShift: boolean;
}

export interface TeamWorkflowFindings {
  /** False while the flag is off: the inbox then has none. */
  enabled: boolean;
  /**
   * The flag is off AND the team has an installation with the check on: only then does the inbox say "the check is
   * stopped" (a team that never turned the check on has nothing stopped).
   */
  stopped: boolean;
  findings: InboxWorkflowFinding[];
  truncated: boolean;
}

/**
 * The inbox's workflow items of a team: high and critical, open, found after the baseline (`baseline = false`), of a
 * project of this team whose repository is switched on and whose installation is live and has the check on.
 * Critical first (`severity` ascending is alphabetical: critical < high), then the newest.
 */
export async function listTeamWorkflowFindings(
  db: PrismaClient,
  userId: string,
  teamId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<TeamWorkflowFindings | null> {
  if (!(await activeRole(db, userId, teamId))) return null;
  if (!workflowScanEnabled(env))
    return {
      enabled: false,
      stopped: await teamHasWorkflowInstallation(db, teamId),
      findings: [],
      truncated: false,
    };
  const rows = await db.workflowFinding.findMany({
    where: {
      resolvedAt: null,
      baseline: false,
      severity: { in: [...INBOX_SEVERITIES] },
      project: {
        githubRepository: { is: teamEligibleRepositoryWhere(teamId) },
      },
    },
    select: {
      id: true,
      rule: true,
      severity: true,
      path: true,
      job: true,
      step: true,
      line: true,
      openedAt: true,
      project: {
        select: {
          id: true,
          name: true,
          slug: true,
          githubRepository: {
            select: {
              fullName: true,
              workflowScanStatus: true,
              lastWorkflowScanSha: true,
            },
          },
        },
      },
    },
    orderBy: [{ severity: 'asc' }, { openedAt: 'desc' }, { id: 'asc' }],
    take: WORKFLOW_INBOX_LIMIT + 1,
  });
  const findings: InboxWorkflowFinding[] = [];
  for (const row of rows.slice(0, WORKFLOW_INBOX_LIMIT)) {
    const repo = row.project.githubRepository;
    if (!repo) continue;
    const view = toView(row, repo);
    if (!view) continue;
    findings.push({
      ...view,
      project: {
        id: row.project.id,
        name: row.project.name,
        slug: row.project.slug,
      },
      repository: repo.fullName,
      lineMayShift: lineMayShift(
        readWorkflowScanStatus(repo.workflowScanStatus)
      ),
    });
  }
  return {
    enabled: true,
    stopped: false,
    findings,
    truncated: rows.length > WORKFLOW_INBOX_LIMIT,
  };
}

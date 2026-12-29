/**
 * Supply-chain project and project-token management (ADR-0023 §4 / §5).
 *
 * Authorization is team based: reading needs an active membership (`leftAt IS NULL`) in an active team, managing needs
 * OWNER / ADMIN. "No such project" and "not allowed" are one outcome (`null`), so a caller cannot tell another team's
 * project from a missing one. Every function takes the database client so that the checks run inside the caller's
 * transaction.
 */
import { z } from 'zod';
import { Prisma } from '@/lib/generated/prisma/client';
import type { TeamMemberRole } from '@/lib/generated/prisma/client';
import {
  PROJECT_TOKEN_MAX_ACTIVE,
  PROJECT_TOKEN_MAX_LIFETIME_MS,
  PROJECT_TOKEN_SCOPE_CHECK,
  generateProjectToken,
} from '@/app/api/_lib/auth/project-token';
import { readProjectCoverage } from './coverage-read';
import type { ProjectCoverage } from './coverage';
import { countExistingWorkflowFindings } from '@/app/lib/github/workflow-existing';
import { countProjectDependencies } from './dependency-heads';

export type Db = Prisma.TransactionClient;

export const MANAGER_ROLES: readonly TeamMemberRole[] = ['OWNER', 'ADMIN'];
export const isManagerRole = (role: TeamMemberRole): boolean =>
  MANAGER_ROLES.includes(role);

const DAY_MS = 24 * 60 * 60 * 1000;
/** The longest lifetime a token may be issued for, in days (derived from the one limit the CI check also uses). */
export const MAX_EXPIRES_IN_DAYS = Math.floor(
  PROJECT_TOKEN_MAX_LIFETIME_MS / DAY_MS
);

/** Environment switch of token issuance (off unless exactly `true`). Read on every call. */
export const issuanceEnabled = (
  env: NodeJS.ProcessEnv = process.env
): boolean => env['SUPPLY_CHAIN_TOKEN_ISSUE_ENABLED'] === 'true';

export const IdSchema = z.uuid();

export const CreateProjectSchema = z
  .object({
    teamId: z.uuid(),
    name: z.string().trim().min(1).max(255),
    slug: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  })
  .strict();

export const IssueTokenSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    expiresInDays: z.number().int().min(1).max(MAX_EXPIRES_IN_DAYS),
  })
  .strict();

export interface AuditContext {
  userId: string;
  ipAddress: string;
  userAgent: string | null;
}

/** A unique index was violated (a concurrent or repeated insert of the same key). */
export function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

/** The role of a user in a team, or null when the user is not an active member (or the team is gone or inactive). */
export async function activeRole(
  db: Db,
  userId: string,
  teamId: string
): Promise<TeamMemberRole | null> {
  const member = await db.teamMember.findFirst({
    where: {
      userId,
      teamId,
      leftAt: null,
      team: { deletedAt: null, isActive: true },
    },
    select: { role: true },
  });
  return member?.role ?? null;
}

const PROJECT_SELECT = {
  id: true,
  teamId: true,
  name: true,
  slug: true,
  createdAt: true,
  team: { select: { id: true, name: true } },
  // The repository this project was made from by the GitHub App (null for a project made by hand)
  githubRepository: { select: { fullName: true } },
} as const;

export interface ProjectView {
  id: string;
  teamId: string;
  name: string;
  slug: string;
  createdAt: Date;
  team: { id: string; name: string };
  githubRepository: { fullName: string } | null;
}

export interface ProjectListItem extends ProjectView {
  role: TeamMemberRole;
  /** Whether the project is really being checked: no finding is not "no problem" without it */
  coverage: ProjectCoverage;
  /** How many packages are checked (dependency-heads.ts); null: no lockfile was read yet */
  dependencyCount: number | null;
  /** High and critical workflow findings that are not in the inbox (workflow-existing.ts); null: not being checked */
  workflowExisting: number | null;
}

/**
 * The project and the caller's role in its team, or null when the project does not exist, is deleted, or the caller
 * is not an active member. `manage` additionally requires OWNER / ADMIN.
 */
export async function authorizeProject(
  db: Db,
  userId: string,
  projectId: string,
  manage: boolean
): Promise<{ project: ProjectView; role: TeamMemberRole } | null> {
  if (!IdSchema.safeParse(projectId).success) return null;
  const project = await db.supplyChainProject.findFirst({
    where: { id: projectId, deletedAt: null },
    select: PROJECT_SELECT,
  });
  if (!project) return null;
  const role = await activeRole(db, userId, project.teamId);
  if (!role || (manage && !isManagerRole(role))) return null;
  return { project, role };
}

export async function listProjects(
  db: Db,
  userId: string
): Promise<ProjectListItem[]> {
  const rows = await db.supplyChainProject.findMany({
    where: {
      deletedAt: null,
      team: {
        deletedAt: null,
        isActive: true,
        members: { some: { userId, leftAt: null } },
      },
    },
    select: {
      ...PROJECT_SELECT,
      team: {
        select: {
          id: true,
          name: true,
          members: { where: { userId, leftAt: null }, select: { role: true } },
        },
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  });
  const ids = rows.map(r => r.id);
  const [coverage, dependencies, workflowExisting] = await Promise.all([
    readProjectCoverage(db, ids),
    countProjectDependencies(db, ids),
    countExistingWorkflowFindings(db, ids),
  ]);
  return rows.map(({ team, ...project }) => ({
    ...project,
    team: { id: team.id, name: team.name },
    role: team.members[0]!.role,
    coverage: coverage.get(project.id)!,
    dependencyCount: dependencies.get(project.id) ?? null,
    workflowExisting: workflowExisting.get(project.id) ?? null,
  }));
}

const auditRow = (
  context: AuditContext,
  action: string,
  resource: string,
  resourceId: string,
  details: Prisma.InputJsonObject
) => ({
  userId: context.userId,
  action,
  resource,
  resourceId,
  details,
  ipAddress: context.ipAddress,
  userAgent: context.userAgent?.slice(0, 512) ?? null,
});

/** Written in the same transaction as the change, so a change without its record cannot be committed. */
export async function recordAudit(
  db: Db,
  context: AuditContext,
  action: string,
  resource: string,
  resourceId: string,
  details: Prisma.InputJsonObject
): Promise<void> {
  await db.auditLog.create({
    data: auditRow(context, action, resource, resourceId, details),
  });
}

/** One audit row for each entry, in one statement. */
export async function recordAudits(
  db: Db,
  context: AuditContext,
  action: string,
  resource: string,
  entries: { resourceId: string; details: Prisma.InputJsonObject }[]
): Promise<void> {
  if (entries.length === 0) return;
  await db.auditLog.createMany({
    data: entries.map(e =>
      auditRow(context, action, resource, e.resourceId, e.details)
    ),
  });
}

/**
 * Authorizes as a manager, takes the row lock that serializes every change of one project, and authorizes again under
 * the lock. The first check runs without a lock so that someone who may not manage the project cannot queue on (and
 * stall) its row; the second one sees any membership change that committed while waiting.
 */
async function lockAndAuthorize(
  db: Db,
  userId: string,
  projectId: string
): Promise<{ project: ProjectView; role: TeamMemberRole } | null> {
  if (!(await authorizeProject(db, userId, projectId, true))) return null;
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM supply_chain_projects
    WHERE id = ${projectId} AND "deletedAt" IS NULL
    FOR UPDATE`;
  if (rows.length !== 1) return null;
  return authorizeProject(db, userId, projectId, true);
}

export type CreateProjectResult =
  { ok: true; project: ProjectView } | { ok: false; reason: 'not-found' };

/**
 * Caller must run this in a transaction. A taken slug is not checked beforehand: the unique index of (teamId, slug) is
 * the one check, so a concurrent create cannot slip through. The violation is thrown (see isUniqueViolation) and the
 * transaction rolls back.
 */
export async function createProject(
  db: Db,
  userId: string,
  input: z.infer<typeof CreateProjectSchema>,
  audit: AuditContext
): Promise<CreateProjectResult> {
  const role = await activeRole(db, userId, input.teamId);
  if (!role || !isManagerRole(role)) return { ok: false, reason: 'not-found' };
  const project = await db.supplyChainProject.create({
    data: {
      teamId: input.teamId,
      name: input.name,
      slug: input.slug,
      createdById: userId,
    },
    select: PROJECT_SELECT,
  });
  await recordAudit(
    db,
    audit,
    'supply_chain.project.create',
    'supply_chain_project',
    project.id,
    { projectId: project.id, teamId: project.teamId, slug: project.slug }
  );
  return { ok: true, project };
}

/** The slug a deleted project keeps, so that its original slug can be used again. */
export const deletedSlug = (projectId: string): string =>
  `deleted-${projectId}`;

/**
 * Soft delete; every token of the project is revoked in the same transaction, and the slug is replaced (the original
 * stays in the audit record). False when not found / not allowed.
 */
export async function deleteProject(
  db: Db,
  userId: string,
  projectId: string,
  audit: AuditContext,
  now: Date
): Promise<boolean> {
  const found = await lockAndAuthorize(db, userId, projectId);
  if (!found) return false;
  const live = await db.projectToken.findMany({
    where: { projectId, revokedAt: null },
    select: { id: true },
  });
  await db.projectToken.updateMany({
    where: { projectId, revokedAt: null },
    data: { revokedAt: now },
  });
  await db.supplyChainProject.update({
    where: { id: projectId },
    data: { deletedAt: now, slug: deletedSlug(projectId) },
  });
  // A repository synced into this project stops syncing (ADR-0026 §4); the row stays so the team can see it
  await db.githubRepository.updateMany({
    where: { projectId },
    data: { enabled: false },
  });
  await recordAudit(
    db,
    audit,
    'supply_chain.project.delete',
    'supply_chain_project',
    projectId,
    {
      projectId,
      teamId: found.project.teamId,
      slug: found.project.slug,
      revokedTokenIds: live.map(t => t.id),
    }
  );
  return true;
}

export interface TokenView {
  id: string;
  prefix: string;
  name: string;
  scopes: string[];
  expiresAt: Date;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  createdBy: { id: string; name: string | null } | null;
  /** The issuer is no longer an active member of the team (or no longer exists): review the token. */
  issuerLeft: boolean;
}

/** Never selects `tokenHash`: the hash cannot leak through a response that is built from this query. */
export async function listTokens(
  db: Db,
  project: ProjectView
): Promise<TokenView[]> {
  const tokens = await db.projectToken.findMany({
    where: { projectId: project.id },
    select: {
      id: true,
      prefix: true,
      name: true,
      scopes: true,
      expiresAt: true,
      revokedAt: true,
      lastUsedAt: true,
      createdAt: true,
      createdBy: { select: { id: true, name: true } },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  });
  const issuerIds = [
    ...new Set(tokens.flatMap(t => (t.createdBy ? [t.createdBy.id] : []))),
  ];
  const members = issuerIds.length
    ? await db.teamMember.findMany({
        where: {
          teamId: project.teamId,
          userId: { in: issuerIds },
          leftAt: null,
        },
        select: { userId: true },
      })
    : [];
  const active = new Set(members.map(m => m.userId));
  return tokens.map(t => ({
    ...t,
    issuerLeft: !t.createdBy || !active.has(t.createdBy.id),
  }));
}

export type IssueResult =
  | { ok: true; secret: string; token: TokenView }
  | { ok: false; reason: 'not-found' | 'limit' | 'repo-bound' };

/**
 * Issues a token. The project row is locked first, so concurrent issues of one project run one after another and each
 * sees the tokens the earlier ones created: the active count cannot pass the limit. Run in a transaction.
 */
export async function issueToken(
  db: Db,
  userId: string,
  projectId: string,
  input: z.infer<typeof IssueTokenSchema>,
  audit: AuditContext,
  now: Date
): Promise<IssueResult> {
  if (!(await lockAndAuthorize(db, userId, projectId)))
    return { ok: false, reason: 'not-found' };

  // One project has one entry (ADR-0026 section 6): a project fed by a GitHub repository gets no CI token. The project
  // row is locked above, so a repository cannot be bound between this check and the insert by another issue.
  const bound = await db.githubRepository.findUnique({
    where: { projectId },
    select: { id: true },
  });
  if (bound) return { ok: false, reason: 'repo-bound' };

  const active = await db.projectToken.count({
    where: { projectId, revokedAt: null, expiresAt: { gt: now } },
  });
  if (active >= PROJECT_TOKEN_MAX_ACTIVE) return { ok: false, reason: 'limit' };

  const generated = generateProjectToken();
  const created = await db.projectToken.create({
    data: {
      projectId,
      name: input.name,
      prefix: generated.prefix,
      tokenHash: generated.tokenHash,
      scopes: [PROJECT_TOKEN_SCOPE_CHECK],
      expiresAt: new Date(now.getTime() + input.expiresInDays * DAY_MS),
      createdById: userId,
    },
    select: {
      id: true,
      prefix: true,
      name: true,
      scopes: true,
      expiresAt: true,
      revokedAt: true,
      lastUsedAt: true,
      createdAt: true,
      createdBy: { select: { id: true, name: true } },
    },
  });
  await recordAudit(
    db,
    audit,
    'supply_chain.token.issue',
    'project_token',
    created.id,
    {
      tokenId: created.id,
      prefix: created.prefix,
      projectId,
      name: created.name,
      expiresAt: created.expiresAt.toISOString(),
    }
  );
  // The issuer was just authorized as an active OWNER / ADMIN of the team
  return {
    ok: true,
    secret: generated.token,
    token: { ...created, issuerLeft: false },
  };
}

/** Revokes one token of the project; revoking a revoked token changes nothing and is not recorded again. */
export async function revokeToken(
  db: Db,
  userId: string,
  projectId: string,
  tokenId: string,
  audit: AuditContext,
  now: Date
): Promise<{ revokedAt: Date } | null> {
  if (!IdSchema.safeParse(tokenId).success) return null;
  if (!(await lockAndAuthorize(db, userId, projectId))) return null;
  const token = await db.projectToken.findFirst({
    where: { id: tokenId, projectId },
    select: { id: true, prefix: true, revokedAt: true },
  });
  if (!token) return null;
  if (token.revokedAt) return { revokedAt: token.revokedAt };
  await db.projectToken.update({
    where: { id: token.id },
    data: { revokedAt: now },
  });
  await recordAudit(
    db,
    audit,
    'supply_chain.token.revoke',
    'project_token',
    token.id,
    { tokenId: token.id, prefix: token.prefix, projectId }
  );
  return { revokedAt: now };
}

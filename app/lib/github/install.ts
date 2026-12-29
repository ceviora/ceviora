/**
 * Starting an install and binding the installation to a team (ADR-0026 §2). This is the authorization boundary:
 * `installation_id` in a query is never trusted. An installation is bound only when all of these hold:
 *   1. a state that Ceviora issued, bound to this user and team, consumed exactly once within 10 minutes, and the same
 *      value is in this browser's cookie;
 *   2. the GitHub user who came back may bind it (the account itself, or an active admin of the organization), seen
 *      through a user token that is revoked afterwards;
 *   3. the Ceviora user is a team OWNER / ADMIN, at the start and again at the callback.
 * Any doubt is a refusal (fail-closed). No GitHub login, repository name or token is written to the audit record or
 * the log: ids and counts only.
 *
 * Two ways in (ADR-0026 §2): the install (`flow: 'install'`, GitHub sends `installation_id` back) and, for an account
 * that already has the App (GitHub then shows the installation's settings and never comes back), the user
 * authorization only (`flow: 'authorize'`, no `installation_id`). In the second the user's own token must list
 * exactly one installation, which then goes through the same checks; Ceviora never picks one of several. The flow is
 * part of the state's hash, so a state is spent only by an arrival of the flow it was issued for.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import {
  activeRole,
  isManagerRole,
  isUniqueViolation,
  recordAudit,
  type AuditContext,
} from '@/app/lib/supply-chain/management';
import { safeEqual } from '@/app/api/_lib/auth/safe-equal';
import { GITHUB_AUDIT_ACTIONS } from './audit-actions';
import { INSTALL_STATE_TTL_MS } from './config';
import * as defaultClient from './web-client';
import { GithubWebError, type UserInstallation } from './web-client';

/** What the callback sends the browser back to; PR-3 builds the page. The result is only a code in the query. */
export const CONNECT_PAGE = '/dashboard/settings/github';

/** A state is 32 random bytes in base64url (43 characters). The bounds only cut off junk before hashing. */
export const STATE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

/** `install`: GitHub's install screen. `authorize`: the user authorization only (the App is already installed). */
export const INSTALL_FLOWS = ['install', 'authorize'] as const;
export type InstallFlow = (typeof INSTALL_FLOWS)[number];

/**
 * The hash kept for a state. The flow is mixed in for `authorize` (the install keeps the plain hash, so states issued
 * before the flow existed stay valid): an `install` state cannot be spent by an arrival without `installation_id`.
 */
export const hashState = (
  state: string,
  flow: InstallFlow = 'install'
): string =>
  createHash('sha256')
    .update(flow === 'install' ? state : `${flow}:${state}`)
    .digest('hex');

export const INSTALLATION_ID_PATTERN = /^\d{1,18}$/;

export type InstallResultCode =
  | 'connected'
  | 'already-connected'
  | 'approval-requested'
  | 'invalid-request'
  | 'state-invalid'
  | 'forbidden'
  | 'not-authorized'
  | 'installation-not-found'
  /** The user authorization alone: the user's token lists more than one installation, and Ceviora does not pick one. */
  | 'multiple-installations'
  /** The user declined on GitHub's authorization page: nothing was asked of GitHub, nothing was bound. */
  | 'cancelled'
  | 'github-unavailable'
  /** The Ceviora session ended on the way back: nothing was bound, the GitHub side is done. */
  | 'session-expired';

/**
 * What the callback sends the browser back with. `teamId` is the team of the state row when that row is this user's
 * (also when it was spent or expired), so the screen can open the right team; `installationId` is Ceviora's id of the
 * installation, only for `connected`.
 */
export interface CallbackResult {
  code: InstallResultCode;
  teamId?: string;
  installationId?: string;
}

/** Known keys only, values read / write only; for display and diagnosis, never for authorization. */
const KNOWN_PERMISSIONS = ['contents', 'members', 'metadata'] as const;
export function knownPermissions(
  raw: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of KNOWN_PERMISSIONS) {
    const value = raw[key];
    if (value === 'read' || value === 'write') out[key] = value;
  }
  return out;
}

/** The state is generated here; the caller puts the raw value in the URL and the cookie, the database keeps the hash. */
export async function startInstall(
  db: PrismaClient,
  userId: string,
  teamId: string,
  audit: AuditContext,
  now: Date,
  flow: InstallFlow = 'install'
): Promise<{ state: string } | 'not-found' | 'forbidden'> {
  const role = await activeRole(db, userId, teamId);
  // Not a member (or no such team) reads as "not found"; a member without the right reads as "forbidden"
  if (!role) return 'not-found';
  if (!isManagerRole(role)) return 'forbidden';
  const state = randomBytes(32).toString('base64url');
  await db.$transaction(async tx => {
    await tx.githubInstallState.create({
      data: {
        stateHash: hashState(state, flow),
        teamId,
        userId,
        expiresAt: new Date(now.getTime() + INSTALL_STATE_TTL_MS),
      },
    });
    await recordAudit(
      tx,
      audit,
      GITHUB_AUDIT_ACTIONS.installStart,
      'github_install',
      teamId,
      { teamId, flow }
    );
  });
  return { state };
}

/** What came back: the install names its installation (a decimal string); the user authorization alone names none. */
export type CallbackTarget =
  { flow: 'install'; installationId: string } | { flow: 'authorize' };

export interface CallbackInput {
  userId: string;
  /** The state and the code as they were in the query. */
  state: string;
  code: string;
  target: CallbackTarget;
  /** The state cookie of this browser, or null. */
  cookieState: string | null;
  /** The callback's overall deadline; aborting it stops the calls to GitHub. */
  signal?: AbortSignal;
}

export type WebClient = Pick<
  typeof defaultClient,
  | 'exchangeCode'
  | 'getAuthenticatedUserId'
  | 'listUserInstallations'
  | 'getOrgMembership'
  | 'revokeUserGrant'
>;

type VerifiedInstallation = UserInstallation & {
  account: NonNullable<UserInstallation['account']>;
};
type Verified =
  | { ok: true; githubUserId: bigint; installation: VerifiedInstallation }
  | { ok: false; code: InstallResultCode };

/** Why a bind was refused, for the server log only (never shown, never part of the result code). */
type BindRefusal = 'account' | 'none' | 'role' | 'state' | 'org-mismatch';

/**
 * May this GitHub user bind this installation: the account itself, or an active admin of the organization. The
 * authorization is the membership alone. GitHub refuses the membership call (403) when the App lacks Members:
 * read-only, and that is a refusal like any other (fail-closed); the wording of `not-authorized` names that cause.
 * Returns null when allowed, else the reason (for the log).
 */
async function mayBind(
  client: WebClient,
  token: string,
  user: number,
  account: VerifiedInstallation['account'],
  signal?: AbortSignal
): Promise<BindRefusal | null> {
  if (account.type === 'User') return account.id === user ? null : 'account';
  if (account.type !== 'Organization') return 'account';
  const membership = await client.getOrgMembership(token, account.login, {
    signal,
  });
  if (!membership) return 'none';
  if (membership.role !== 'admin') return 'role';
  if (membership.state !== 'active') return 'state';
  return membership.organization.id === account.id ? null : 'org-mismatch';
}

/** The installations the user's token lists that have an account, once each (a repeated page does not count twice). */
function listed(installations: UserInstallation[]): VerifiedInstallation[] {
  const byId = new Map<number, VerifiedInstallation>();
  for (const i of installations)
    if (i.account) byId.set(i.id, { ...i, account: i.account });
  return [...byId.values()];
}

/**
 * Step 2 of the boundary: which installation, and may this GitHub user bind it. The install names it (and the id
 * counts only if the user's own token lists it); the user authorization alone takes it only when the token lists
 * exactly one.
 */
async function verifyGithubSide(
  client: WebClient,
  token: string,
  target: CallbackTarget,
  userId: string,
  signal?: AbortSignal
): Promise<Verified> {
  const user = await client.getAuthenticatedUserId(token, { signal });
  const visible = listed(await client.listUserInstallations(token, { signal }));
  if (target.flow === 'authorize' && visible.length > 1)
    return { ok: false, code: 'multiple-installations' };
  const found =
    target.flow === 'install'
      ? visible.find(i => BigInt(i.id) === BigInt(target.installationId))
      : visible[0];
  if (!found) return { ok: false, code: 'installation-not-found' };
  const refusal = await mayBind(client, token, user, found.account, signal);
  if (refusal) {
    // `permissions.members` is read for this diagnosis only; it never takes part in the authorization. No login,
    // token or organization name is logged.
    logger.info('GitHub install refused', {
      userId,
      accountType: found.account.type,
      reason: refusal,
      membersPermission: Boolean(found.permissions?.['members']),
    });
    return { ok: false, code: 'not-authorized' };
  }
  return { ok: true, githubUserId: BigInt(user), installation: found };
}

/**
 * Consumes the state in one conditional statement: 1 row or nothing. The user is part of the condition, so another
 * user's state is not spent by a stray callback and fails for them like any bad state. Returns the team, or null.
 */
async function consumeState(
  db: PrismaClient,
  input: CallbackInput,
  now: Date
): Promise<{ teamId: string } | null> {
  const rows = await db.githubInstallState.updateManyAndReturn({
    where: {
      stateHash: hashState(input.state, input.target.flow),
      userId: input.userId,
      usedAt: null,
      expiresAt: { gt: now },
    },
    data: { usedAt: now },
    select: { teamId: true },
  });
  return rows.length === 1 ? rows[0]! : null;
}

/** The team of a state row that belongs to this user, spent or expired or not (the screen opens that team). */
async function teamOfState(
  db: PrismaClient,
  input: CallbackInput
): Promise<string | undefined> {
  if (!STATE_PATTERN.test(input.state)) return undefined;
  const row = await db.githubInstallState.findFirst({
    where: {
      stateHash: hashState(input.state, input.target.flow),
      userId: input.userId,
    },
    select: { teamId: true },
  });
  return row?.teamId;
}

/** The code -> token -> GitHub-side checks; the user's grant is revoked whatever the outcome. */
async function exchangeAndVerify(
  client: WebClient,
  input: CallbackInput
): Promise<Verified> {
  let token: string | null = null;
  try {
    token = await client.exchangeCode(input.code, { signal: input.signal });
    return await verifyGithubSide(
      client,
      token,
      input.target,
      input.userId,
      input.signal
    );
  } catch (error) {
    logger.warn('GitHub install verification failed', {
      userId: input.userId,
      reason: error instanceof GithubWebError ? error.message : 'unexpected',
    });
    return { ok: false, code: 'github-unavailable' };
  } finally {
    if (token) {
      try {
        // Not tied to the callback's deadline: the revoke must still go out when the deadline is what stopped us
        await client.revokeUserGrant(token);
      } catch {
        logger.warn('GitHub user grant revoke failed', {
          userId: input.userId,
        });
      }
    }
  }
}

type BindResult =
  | { kind: 'bound'; installationId: string }
  | { kind: 'forbidden' }
  | { kind: 'conflict' };

/** Writes the binding in one transaction (role checked again inside); a unique collision is retried once. */
async function bindInstallation(
  db: PrismaClient,
  input: {
    userId: string;
    teamId: string;
    installation: VerifiedInstallation;
    githubUserId: bigint;
    flow: InstallFlow;
  },
  audit: AuditContext,
  now: Date
): Promise<BindResult> {
  const { installation, githubUserId } = input;
  const installationId = BigInt(installation.id);
  const data = {
    githubAccountId: BigInt(installation.account.id),
    accountLogin: installation.account.login,
    accountType: installation.account.type,
    repositorySelection: installation.repository_selection,
    permissions: knownPermissions(installation.permissions),
    boundById: input.userId,
    boundGithubUserId: githubUserId,
    suspendedAt: installation.suspended_at
      ? new Date(installation.suspended_at)
      : null,
    removedAt: null,
    // also on a rebind: the worker lists the repositories again (repositories' own `enabled` is left as it is)
    repositoriesSyncRequestedAt: now,
  };
  const attempt = () =>
    db.$transaction(async (tx): Promise<BindResult> => {
      const role = await activeRole(tx, input.userId, input.teamId);
      if (!role || !isManagerRole(role)) return { kind: 'forbidden' };
      const existing = await tx.githubInstallation.findUnique({
        where: { githubInstallationId: installationId },
        select: { id: true, teamId: true },
      });
      if (existing && existing.teamId !== input.teamId)
        return { kind: 'conflict' };
      let rowId: string;
      if (existing) {
        await tx.githubInstallation.update({
          where: { id: existing.id },
          // A rebind of an installation Ceviora already has keeps `workflowScanEnabledAt` as it was, also after GitHub
          // removed it and it is connected again with the same id: only an installation that is new (the `create`
          // below) starts with the check on (ADR-0028 User decision 4)
          data,
        });
        rowId = existing.id;
      } else {
        const created = await tx.githubInstallation.create({
          data: {
            githubInstallationId: installationId,
            teamId: input.teamId,
            ...data,
            // Introduced under the stage 2 wording (what is read and kept is shown before GitHub's own page):
            // on from the start. Only an installation bound before it is opt-in (ADR-0028 User decision 4).
            workflowScanEnabledAt: now,
          },
          select: { id: true },
        });
        rowId = created.id;
      }
      const knownRepositoryCount = await tx.githubRepository.count({
        where: { installation: { githubInstallationId: installationId } },
      });
      await recordAudit(
        tx,
        audit,
        GITHUB_AUDIT_ACTIONS.installBind,
        'github_installation',
        installationId.toString(),
        {
          teamId: input.teamId,
          githubInstallationId: installationId.toString(),
          repositorySelection: installation.repository_selection,
          accountType: installation.account.type,
          knownRepositoryCount,
          flow: input.flow,
          // The check starts at the binding only for an installation that is new (the wording it was introduced under
          // names what is fetched and kept)
          workflowScanEnabled: !existing,
        }
      );
      return { kind: 'bound', installationId: rowId };
    });
  try {
    return await attempt();
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // Two callbacks created the same installation at once: the second looks again and decides by team
    return attempt();
  }
}

export async function handleCallback(
  db: PrismaClient,
  client: WebClient,
  input: CallbackInput,
  audit: AuditContext,
  now: Date
): Promise<CallbackResult> {
  // Browser binding: the value in the query must be the one this browser holds
  if (!input.cookieState || !safeEqual(input.cookieState, input.state))
    return withTeam('state-invalid', await teamOfState(db, input));
  const { target } = input;
  if (
    target.flow === 'install' &&
    !INSTALLATION_ID_PATTERN.test(target.installationId)
  )
    return withTeam('invalid-request', await teamOfState(db, input));

  // Consume before any check against GitHub (only a state issued for this flow)
  const state = await consumeState(db, input, now);
  if (!state) return withTeam('state-invalid', await teamOfState(db, input));

  // Step 3, first time at the callback
  const role = await activeRole(db, input.userId, state.teamId);
  if (!role || !isManagerRole(role)) return withTeam('forbidden', state.teamId);

  const verified = await exchangeAndVerify(client, input);
  if (verified.ok === false) return withTeam(verified.code, state.teamId);

  const result = await bindInstallation(
    db,
    {
      userId: input.userId,
      teamId: state.teamId,
      installation: verified.installation,
      githubUserId: verified.githubUserId,
      flow: target.flow,
    },
    audit,
    now
  );
  if (result.kind === 'conflict')
    return withTeam('already-connected', state.teamId);
  if (result.kind === 'forbidden') return withTeam('forbidden', state.teamId);
  return {
    code: 'connected',
    teamId: state.teamId,
    installationId: result.installationId,
  };
}

const withTeam = (
  code: InstallResultCode,
  teamId: string | undefined
): CallbackResult => (teamId ? { code, teamId } : { code });

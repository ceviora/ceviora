/**
 * Vendor candidates found in the team's repositories (ADR-0028 sections 3 and 5). The worker writes the hints
 * (`github_repository_vendor_hints`); this module shows them to the team and records what the team decides. Nothing here
 * adds a vendor by itself: "add" is the inventory API (`addTeamVendor`, OWNER / ADMIN) and "dismiss" is here.
 *
 * A hint counts only when its repository is eligible for the team: an installation of this team that is not removed,
 * not suspended, has the workflow check on, a repository that is switched on, and a project of this team that is not
 * deleted (`SYNCABLE_INSTALLATION` of eligibility.ts plus the two team ids). A vendor is not a candidate when the team
 * already uses it (a `team_vendors` row that is not deleted) or dismissed it and no hint was added since:
 * `max(evidenceChangedAt) <= seenEvidenceAt` of the dismissal.
 */
import { z } from 'zod';
import type { Prisma } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import {
  teamEligibleRepositoryWhere,
  teamHasWorkflowInstallation,
} from '@/app/lib/github-app/eligibility';
import {
  EvidenceSchema,
  type Evidence,
} from '@/app/lib/github-app/sync-status';
import {
  IdSchema,
  activeRole,
  isManagerRole,
  recordAudit,
  type AuditContext,
  type Db,
} from '@/app/lib/supply-chain/management';
import { workflowScanEnabled } from './config';

export type { Evidence };

export const DismissCandidateSchema = z.strictObject({
  vendorId: z.uuid(),
  /** `max(evidenceChangedAt)` the screen showed (ISO 8601); the server checks it is not later than the current one. */
  seenEvidenceAt: z.iso.datetime(),
});

export const VENDOR_CANDIDATE_AUDIT = {
  dismiss: 'vendor.candidate.dismiss',
} as const;

/** The hints of the repositories that count for this team (`teamEligibleRepositoryWhere` of eligibility.ts). */
export const eligibleHintsWhere = (
  teamId: string
): Prisma.GithubRepositoryVendorHintWhereInput => ({
  repository: teamEligibleRepositoryWhere(teamId),
});

export interface CandidateRepositoryView {
  fullName: string;
  evidence: Evidence[];
}

export interface VendorCandidateView {
  vendor: { id: string; slug: string; displayName: string };
  /** Every piece of evidence is weak (a name of a directory, not a dependency or an action). */
  weak: boolean;
  /** `max(evidenceChangedAt)` over ALL the hints of the vendor: send it back as `seenEvidenceAt` to dismiss. */
  evidenceChangedAt: Date;
  /** How many repositories of the team suggest the vendor (`repositories` shows at most REPOSITORIES_PER_VENDOR). */
  repositoryCount: number;
  repositories: CandidateRepositoryView[];
}

export interface VendorCandidates {
  /** False while the flag is off: no candidate is given. */
  enabled: boolean;
  /**
   * The flag is off AND the team has an installation with the check on: only then does the screen say "the check is
   * stopped". A team that never turned the check on sees nothing about it.
   */
  stopped: boolean;
  role: string;
  candidates: VendorCandidateView[];
}

/** The repositories shown per vendor (the count is exact); a vendor's evidence is read only after the filters. */
export const REPOSITORIES_PER_VENDOR = 20;

export async function listVendorCandidates(
  db: Db,
  userId: string,
  teamId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<VendorCandidates | null> {
  const role = await activeRole(db, userId, teamId);
  if (!role) return null;
  if (!workflowScanEnabled(env))
    return {
      enabled: false,
      stopped: await teamHasWorkflowInstallation(db, teamId),
      role,
      candidates: [],
    };

  // 1. Per vendor, over ALL the hints that count (nothing is cut before the decision): the newest change and the count.
  //    The vendors the team already uses are not in it.
  const groups = await db.githubRepositoryVendorHint.groupBy({
    by: ['vendorId'],
    where: {
      ...eligibleHintsWhere(teamId),
      vendor: { teams: { none: { teamId, deletedAt: null } } },
    },
    _max: { evidenceChangedAt: true },
    _count: { _all: true },
  });
  if (groups.length === 0)
    return { enabled: true, stopped: false, role, candidates: [] };

  // 2. A dismissal hides the vendor while nothing newer than what the team saw has been found.
  const dismissals = await db.teamVendorDismissal.findMany({
    where: { teamId, vendorId: { in: groups.map(g => g.vendorId) } },
    select: { vendorId: true, seenEvidenceAt: true },
  });
  const seen = new Map(dismissals.map(d => [d.vendorId, d.seenEvidenceAt]));
  const shown = groups.filter(g => {
    const seenAt = seen.get(g.vendorId);
    const newest = g._max.evidenceChangedAt;
    return !(seenAt && newest && newest.getTime() <= seenAt.getTime());
  });

  // 3. Only now the evidence, of the vendors that remain and with a limit per vendor.
  const candidates: VendorCandidateView[] = [];
  for (const group of shown) {
    const hints = await db.githubRepositoryVendorHint.findMany({
      where: { ...eligibleHintsWhere(teamId), vendorId: group.vendorId },
      select: {
        evidence: true,
        vendor: { select: { id: true, slug: true, displayName: true } },
        repository: { select: { fullName: true } },
      },
      orderBy: [{ repository: { fullName: 'asc' } }, { repositoryId: 'asc' }],
      take: REPOSITORIES_PER_VENDOR,
    });
    const repositories: CandidateRepositoryView[] = [];
    let weak = true;
    for (const hint of hints) {
      const evidence = EvidenceSchema.safeParse(hint.evidence);
      if (!evidence.success) {
        logger.warn(
          'Vendor hint with evidence of an unexpected form was left out',
          { vendorId: group.vendorId }
        );
        continue;
      }
      if (evidence.data.length === 0) continue;
      if (evidence.data.some(e => !e.weak)) weak = false;
      repositories.push({
        fullName: hint.repository.fullName,
        evidence: evidence.data,
      });
    }
    const vendor = hints[0]?.vendor;
    if (!vendor || repositories.length === 0) continue;
    candidates.push({
      vendor,
      weak,
      evidenceChangedAt: group._max.evidenceChangedAt!,
      repositoryCount: group._count._all,
      repositories,
    });
  }
  candidates.sort(
    (a, b) =>
      Number(a.weak) - Number(b.weak) ||
      a.vendor.displayName.localeCompare(b.vendor.displayName) ||
      (a.vendor.id < b.vendor.id ? -1 : 1)
  );
  return { enabled: true, stopped: false, role, candidates };
}

/** The newest `evidenceChangedAt` of the hints that count for the team, or null when there is none. */
async function currentEvidenceChangedAt(
  db: Db,
  teamId: string,
  vendorId: string
): Promise<Date | null> {
  const { _max } = await db.githubRepositoryVendorHint.aggregate({
    where: { ...eligibleHintsWhere(teamId), vendorId },
    _max: { evidenceChangedAt: true },
  });
  return _max.evidenceChangedAt;
}

/**
 * One statement: a dismissal never moves backwards (a later one, or a stale screen, must not make a hidden candidate
 * reappear), and two admins dismissing at once cannot lose the later time.
 */
async function upsertDismissal(
  db: Db,
  teamId: string,
  vendorId: string,
  seenEvidenceAt: Date | null,
  now: Date
): Promise<void> {
  await db.$executeRaw`
    INSERT INTO team_vendor_dismissals (id, "teamId", "vendorId", "dismissedAt", "seenEvidenceAt")
    VALUES (gen_random_uuid()::text, ${teamId}, ${vendorId}, ${now}, ${seenEvidenceAt})
    ON CONFLICT ("teamId", "vendorId") DO UPDATE SET
      "dismissedAt" = EXCLUDED."dismissedAt",
      "seenEvidenceAt" = GREATEST(team_vendor_dismissals."seenEvidenceAt", EXCLUDED."seenEvidenceAt")`;
}

export type DismissResult =
  'ok' | 'not-found' | 'forbidden' | 'invalid' | 'flag-off';

/**
 * Dismisses a candidate (OWNER / ADMIN). `seenEvidenceAt` is what the screen showed: later than the current newest
 * hint it is refused (`invalid`), because that would hide hints nobody has seen. A vendor with no hint that counts is
 * `not-found` (there is no candidate to dismiss). Audited in the same transaction as the change.
 */
export async function dismissVendorCandidate(
  db: Db,
  userId: string,
  teamId: string,
  input: z.infer<typeof DismissCandidateSchema>,
  audit: AuditContext,
  now: Date,
  env: NodeJS.ProcessEnv = process.env
): Promise<DismissResult> {
  if (!IdSchema.safeParse(teamId).success) return 'not-found';
  const role = await activeRole(db, userId, teamId);
  if (!role) return 'not-found';
  if (!isManagerRole(role)) return 'forbidden';
  if (!workflowScanEnabled(env)) return 'flag-off';
  const current = await currentEvidenceChangedAt(db, teamId, input.vendorId);
  if (!current) return 'not-found';
  const seen = new Date(input.seenEvidenceAt);
  if (seen.getTime() > current.getTime()) return 'invalid';
  await upsertDismissal(db, teamId, input.vendorId, seen, now);
  await recordAudit(
    db,
    audit,
    VENDOR_CANDIDATE_AUDIT.dismiss,
    'team_vendor_dismissal',
    `${teamId}:${input.vendorId}`,
    { teamId, vendorId: input.vendorId }
  );
  return 'ok';
}

/**
 * Called in the same transaction that takes a vendor out of `team_vendors`: the vendor must not come back as a
 * candidate right away. Hides what is known now; a hint added later shows it again.
 */
export async function dismissOnRemoval(
  db: Db,
  teamId: string,
  vendorId: string,
  now: Date
): Promise<void> {
  const current = await currentEvidenceChangedAt(db, teamId, vendorId);
  await upsertDismissal(db, teamId, vendorId, current, now);
}

/**
 * How long a "suspected" vendor incident made from a third party's news item (its title and link) is kept and shown
 * (ADR-0024, runbooks/rss-crawler.md). No Prisma client import: the filters are plain objects, used by the cleanup job
 * and by the team's incident list, so what is deleted and what is shown stay one rule.
 *
 * - After SUSPECTED_INCIDENT_RETENTION_DAYS from creation the incident is no longer shown, except to a team that
 *   acknowledged it (User decision U-6, 2026-11-14).
 * - It is deleted when that age is passed AND no team acknowledged it in the last SUSPECTED_INCIDENT_RETENTION_DAYS
 *   (the notice is ON DELETE CASCADE, so deleting would delete the team's record of its response). Confirmed incidents,
 *   the vendor's own feed items and manual rows are never touched.
 */
export const SUSPECTED_INCIDENT_RETENTION_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

export const suspectedIncidentCutoff = (now: Date): Date =>
  new Date(now.getTime() - SUSPECTED_INCIDENT_RETENTION_DAYS * DAY_MS);

/** The incidents the retention is about: suspected, from news, created before the cutoff. */
export const pastRetentionWhere = (cutoff: Date) =>
  ({
    confidence: 'suspected',
    sourceKind: 'news',
    createdAt: { lt: cutoff },
  }) as const;

/** What the job may delete: past retention, and no team acknowledged it within the last retention period. */
export const deletableIncidentWhere = (cutoff: Date) =>
  ({
    ...pastRetentionWhere(cutoff),
    notices: { none: { acknowledgedAt: { gte: cutoff } } },
  }) as const;

/** What a team must not see: past retention, unless that team acknowledged it. */
export const hiddenFromTeamWhere = (teamId: string, cutoff: Date) =>
  ({
    ...pastRetentionWhere(cutoff),
    notices: { none: { teamId, acknowledgedAt: { not: null } } },
  }) as const;

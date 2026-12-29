/**
 * The cleanup stage for what the news fetch stored: suspected incidents (ADR-0024, runbooks/rss-crawler.md). It takes
 * the job's chunked deleter, so the stage wrapper of the cleanup job (independent failure) stays in one place.
 */
import { batchPrisma } from '@/app/lib/prisma-batch';
import { logger } from '@/app/api/_lib/logger';
import {
  SUSPECTED_INCIDENT_RETENTION_DAYS,
  deletableIncidentWhere,
  suspectedIncidentCutoff,
} from '@/app/lib/vendors/retention';

/** Chunked delete of the cleanup job: select up to `take` ids, delete them, repeat. */
export type DeleteInBatches = (
  selectIds: (take: number) => Promise<{ id: string }[]>,
  deleteByIds: (ids: string[]) => Promise<{ count: number }>,
  batchSize?: number
) => Promise<number>;

/**
 * Delete the suspected news incidents past the retention that no team acknowledged within the last retention period
 * (retention.ts). The select and the delete repeat one condition, so a row acknowledged or confirmed in between is kept.
 */
export async function purgeSuspectedIncidents(
  deleteOld: DeleteInBatches,
  now: Date = new Date()
): Promise<number> {
  const cutoff = suspectedIncidentCutoff(now);
  const where = deletableIncidentWhere(cutoff);
  const deleted = await deleteOld(
    take =>
      batchPrisma.vendorIncident.findMany({
        where,
        select: { id: true },
        orderBy: { id: 'asc' },
        take,
      }),
    ids =>
      batchPrisma.vendorIncident.deleteMany({
        where: { id: { in: ids }, ...where },
      })
  );
  // counts and the cutoff only: no title, no link
  logger.info('suspected incident retention', {
    stage: 'vendor_incidents',
    deleted,
    cutoff: cutoff.toISOString(),
    retentionDays: SUSPECTED_INCIDENT_RETENTION_DAYS,
  });
  return deleted;
}

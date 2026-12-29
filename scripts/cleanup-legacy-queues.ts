/**
 * Remove the Redis state left by the removed legacy CVE monitoring feature (see app/lib/legacy-queue-cleanup.ts and
 * docs/runbooks/legacy-queue-cleanup.md). Dry-run is the default.
 *
 *   pnpm exec tsx scripts/cleanup-legacy-queues.ts            # count only
 *   pnpm exec tsx scripts/cleanup-legacy-queues.ts --apply    # remove (not reversible)
 *
 * Do not run it while a rollback to the old code is still possible: the removed jobs do not come back.
 * Exit code: 0 on success, 1 on an error.
 */
import '../lib/load-env';
import { Queue } from 'bullmq';
import { getBullMQConnection } from '../lib/config/redis.config';
import {
  cleanupLegacyQueues,
  type QueueLike,
} from '../app/lib/legacy-queue-cleanup';

const apply = process.argv.slice(2).includes('--apply');

async function main(): Promise<number> {
  const queues = new Map<string, Queue>();
  const open = (name: string): QueueLike => {
    let q = queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: getBullMQConnection() });
      queues.set(name, q);
    }
    return q as unknown as QueueLike;
  };
  try {
    const report = await cleanupLegacyQueues(open, apply);
    const verb = apply ? 'removed' : 'would remove';
    for (const s of report.schedulers)
      console.log(`${verb} job scheduler ${s.queue}/${s.id}`);
    for (const j of report.legacyJobs)
      console.log(`${verb} ${j.count} job(s) "${j.name}" from ${j.queue}`);
    for (const o of report.orphanQueues)
      console.log(`${verb} queue ${o.queue} (${o.jobs} job(s))`);
    if (
      !report.schedulers.length &&
      !report.legacyJobs.length &&
      !report.orphanQueues.length
    ) {
      console.log('nothing to clean up');
    } else if (!apply) {
      console.log('dry run: nothing changed (add --apply to remove)');
    }
    return 0;
  } catch (error) {
    console.error(
      'cleanup failed:',
      error instanceof Error ? error.message : error
    );
    return 1;
  } finally {
    await Promise.all([...queues.values()].map(q => q.close()));
  }
}

main().then(code => process.exit(code));

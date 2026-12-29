/**
 * Lists the failed jobs of the `supply-chain-notify` queue (the DLQ) and, with --apply, replays the ones whose audit
 * row still needs the notification. Dry-run is the default. See docs/runbooks/supply-chain-notify-dlq.md.
 *
 *   pnpm supply-chain:notify-replay                 # list + verdict per job, changes nothing
 *   pnpm supply-chain:notify-replay --apply         # replay the `replay` ones (writes one audit row per job)
 *   pnpm supply-chain:notify-replay --job <auditId> # only that job (it must be in the failed state)
 *
 * Exit code: 0 on success; 1 when a replay failed or the queue / database could not be read.
 */
import '../lib/load-env';
import { notifyQueue } from '../app/lib/supply-chain/notify-queue';
import {
  runReplay,
  type ReplayQueue,
} from '../app/lib/supply-chain/notify-replay';
import { createPrismaClient } from '../lib/prisma-client';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const jobFlag = args.indexOf('--job');
const onlyJob = jobFlag >= 0 ? args[jobFlag + 1] : undefined;
if (jobFlag >= 0 && (!onlyJob || onlyJob.startsWith('--'))) {
  console.error('--job needs an audit id');
  process.exit(1);
}

/** An unreachable Redis makes BullMQ retry for ever: give up after 10 s instead of hanging. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Redis did not answer within ${ms} ms`)),
          ms
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function main(): Promise<number> {
  const db = createPrismaClient();
  let code = 0;
  try {
    const queue = notifyQueue as unknown as ReplayQueue;
    const guarded: ReplayQueue = {
      getFailed: (s, e) => within(queue.getFailed(s, e), 10_000),
      getJob: id => within(queue.getJob(id), 10_000),
    };
    const results = await runReplay(guarded, db, { apply, onlyJob });
    console.log(
      `${results.length} job(s) in supply-chain-notify (${apply ? 'APPLY' : 'dry-run'})`
    );
    for (const r of results) {
      if (r.outcome === 'replay-failed') code = 1;
      const tail =
        r.outcome === 'replayed'
          ? ' -> replayed'
          : r.outcome === 'replay-failed'
            ? ` -> REPLAY FAILED: ${r.error}`
            : '';
      console.log(
        `${r.jobId}\tattemptsMade=${r.attemptsMade}\t${r.verdict}\t${r.reason}\tfailedReason="${r.failedReason}"${tail}`
      );
    }
    if (!apply && results.some(r => r.outcome === 'listed'))
      console.log('dry-run: nothing changed. Re-run with --apply to replay.');
  } catch (error) {
    console.error('Could not read the queue or the database:', error);
    code = 1;
  } finally {
    await Promise.race([
      notifyQueue.close().catch(() => undefined),
      new Promise(resolve => setTimeout(resolve, 2000)),
    ]);
    await db.$disconnect().catch(() => undefined);
  }
  return code;
}

void main().then(code => process.exit(code));

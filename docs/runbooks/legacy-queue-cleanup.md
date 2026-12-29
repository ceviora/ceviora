English | [日本語](./legacy-queue-cleanup.ja.md)

# Cleaning up state the legacy feature left in Redis

On 2026-11-13 the code of the legacy feature (CVE monitoring of the technology stack) was deleted. Redis (BullMQ) can still hold what that feature queued. Clean it up with `scripts/cleanup-legacy-queues.ts`.

## What remains

| What remains                                                                                                                                                                                              | Effect                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Job Schedulers of the `crawler` queue (`nvd-sync` / `rss-sync` / `full-aggregation` / `cleanup` / `source-*`). They were registered by `start` of the old `POST /api/security-news/aggregation/status`    | A job is queued on every tick and keeps failing with `Unknown job type` (there is no API left to stop them)                              |
| Jobs of deleted kinds in the `crawler` / `analytics` queues (`fetch-nvd`, `fetch-cisa-kev`, `fetch-github-advisories`, `npm-audit-scan`, `deduplicate-vulnerabilities`, `process-news`, `update-metrics`) | Same as above (waiting, delayed, and failed jobs remain)                                                                                 |
| Queues that no longer have a consumer (`correlation` / `reports` / `report-generation` / `report-scheduler` / `alert-processing` / `dashboard-metrics` / `data-retention` / `notification`)               | Waiting jobs remain with their payload (it can contain destination email addresses and the like; how to retain it is a question for LCC) |

Nothing removes these at startup.

## Procedure

1. **Run it only after there is no prospect of a rollback.** Jobs that are removed do not come back. Do not run it while there is a chance of returning to the old code. Run it on 2026-12-13, the same day the backup file of the old tables is deleted (so that the point of no return falls on a single day).
2. Check the counts with a dry run (the default). It removes none of the items above (BullMQ itself drops entries of the scheduler list that have no data when it reads the list). It stops with exit code 1 and `Legacy repeatable job metadata is not supported` when Redis still has a repeatable job of an old BullMQ that is only a key: remove that one first.

   ```bash
   pnpm legacy-queues:cleanup
   ```

3. Check that the output is what you expect (only the items in the table above). Anything that is not on the allowlist (`app/lib/legacy-queue-cleanup.ts`) is not touched, even with `--apply`.
4. Run it.

   ```bash
   pnpm legacy-queues:cleanup --apply
   ```

5. Run the dry run again and check that it prints `nothing to clean up` (idempotent). Also check that `Unknown job type` no longer appears in the web and worker logs.

The connection target follows the resolution in `lib/config/redis.config.ts` (`REDIS_URL` > `REDIS_HOST` / `REDIS_PORT`). When you run it against production, check the connection target before adding `--apply`.

After you upgrade to the version that removed the notification job side, run the dry-run and then `--apply` again; an environment that already ran this once needs to run it again, for the `notification` queue.

English | [日本語](./supply-chain-notify-dlq.ja.md)

# Supply-chain notify DLQ Runbook

**System:** Supply-chain dependency check (ADR-0023 §5, PTL-2')  
**Queue:** BullMQ `supply-chain-notify` (job name `suspicious-deliver`, `jobId` = the id of the audit row)  
**Last Updated:** 2026-11-12

The procedure for when the notification of a suspicious submission (`supply_chain.submission.suspicious`) did not reach the team. The DLQ is the jobs in the `failed` state of this queue (they remain because of `removeOnFail: false`). A notification that did not arrive means a state in which nobody knows about tampering with a stolen token, so look at it first when an alert fires.

---

On macOS or with zsh: the blocks below have comments, which an interactive zsh does not take. Run `setopt interactive_comments` once in the terminal first.

## 1. Prerequisites

- **The source of truth is the audit row** (`audit_logs`, `action = 'supply_chain.submission.suspicious'`). The job holds only the id of the row, and the state and the destinations are in the `details` of the row. Whether to re-enqueue is also decided from the row.
- State of the row (keys of `details`):

| Key                                      | Meaning                                                                                                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delivered: true`                        | Reached everyone at the destination (or there are no destinations). Do nothing                                                                                      |
| `deliveredTargets`                       | A record of arrival for each `userId:channel`. A retry sends only to the rest                                                                                       |
| `deliveryFailed: true` / `failedTargets` | The attempts (5) were used up. `*:internal` means "everyone". The next detection (the same project, kind, scope, within 1 hour) re-sends only to those destinations |
| `superseded: true`                       | A later notification with the same key arrived, so the failure of this row is no longer needed                                                                      |
| `expired: true`                          | It did not arrive for 24 hours and was closed. A person judges an old alert (it is not re-enqueued)                                                                 |
| `enqueueFailed: true`                    | The job could not be queued at detection. The sweep of the worker (at startup and every 2 minutes) queues it again                                                  |

- Delivery is at-least-once. A re-enqueue can deliver to the same destination twice, but nothing is lost.
- In-app notifications are stored per destination in `user_notifications`, and people who were offline can read them later from the bell (`GET /api/notifications`) (PTL-8'). The destinations that could be stored go into `<userId>:in_app` of `deliveredTargets`. The Socket.IO event is a signal to "read again", and it is not treated as a failure even if it does not arrive. Detection on a PR ref, and destinations with an unverified email, have only the in-app route. For a person who left the team or was demoted, it becomes invisible even if it was stored (the filter is by membership at read time).

---

## 2. Finding the jobs in the DLQ

Required environment variables: `REDIS_URL` (or `REDIS_HOST` / `REDIS_PORT`) and `DATABASE_URL`.

**Where to run it (important).** The production image (the `runner` stage of the Dockerfile) has only the prod dependencies and `dist/`, and does not contain `scripts/`, `app/`, or `tsx`. The script does not run inside a production container. Start a disposable container from the **`builder` stage** of the same commit as the release being deployed and run it there (`builder` has all the sources, the devDependencies (`tsx`), and the generated Prisma client).

```bash
# check out the same commit as the release being deployed first (do not change the Dockerfile)
docker build --pull --no-cache --target builder -t ceviora-ops:notify-replay .
# pass the production environment variables in an env file (do not print the values to the terminal or leave them in history); run in a network that reaches Redis and the DB
docker run --rm --env-file /path/to/prod.env ceviora-ops:notify-replay pnpm supply-chain:notify-replay
```

- The `--env-file` needs to contain only `REDIS_URL` (or `REDIS_HOST` / `REDIS_PORT`) and `DATABASE_URL`. Delete the file after the work.
- When you connect directly from a work machine to the production Redis / DB, you can also run `pnpm supply-chain:notify-replay` from a checkout of the same commit.
- `--apply` rewrites the production DB (§5). Run it after checking the result of the dry run.

### 2.1 The script (recommended; it changes nothing)

```bash
pnpm supply-chain:notify-replay
```

It prints up to 200 failed jobs, one per line, as `jobId  attemptsMade  verdict  reason  failedReason`. `verdict` is the decision of §3. `--job <auditId>` narrows it to one (if that job is not in the failed state, it does nothing with `not-failed`). If Redis does not respond for 10 seconds, it ends with RC=1.

### 2.2 Looking directly with BullMQ / redis-cli

```bash
# the list of failed jobIds (the default prefix of BullMQ is bull)
REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli -u "$REDIS_URL" ZRANGE bull:supply-chain-notify:failed 0 -1
# the content of one job (data = {"auditId": ...}, failedReason, attemptsMade)
REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli -u "$REDIS_URL" HGETALL bull:supply-chain-notify:<jobId>
```

### 2.3 Looking from the audit rows (you can tell what is undelivered even without a job)

```sql
SELECT id, "resourceId" AS project_id, "createdAt",
       details->>'kind' AS kind, details->>'scope' AS scope,
       details->>'delivered' AS delivered, details->>'deliveryFailed' AS failed,
       details->'failedTargets' AS failed_targets,
       details->>'superseded' AS superseded, details->>'expired' AS expired,
       details->>'enqueueFailed' AS enqueue_failed
FROM audit_logs
WHERE action = 'supply_chain.submission.suspicious'
  AND details->>'notify' = 'true'
  AND COALESCE(details->>'delivered', 'false') <> 'true'
  AND "createdAt" > now() - interval '7 days'
ORDER BY "createdAt" DESC;
```

---

## 3. Check the audit row before re-enqueuing

For each job, look at `delivered` / `deliveryFailed` / `superseded` / `expired` of the row, and the age of the row (the `verdict` of the script follows the same rules). When there are multiple failed rows for the same (project, kind, scope), **only the latest row** becomes `replay`, and the older rows become `newer-detection` (the delivery of the latest row overrides them).

| verdict           | State of the row                                                                 | Handling                                                                                                                                                                                                                                                                                                                  |
| ----------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delivered`       | `delivered: true`                                                                | Do not re-enqueue. The job is not needed (you may `job.remove()`)                                                                                                                                                                                                                                                         |
| `superseded`      | `superseded: true`                                                               | Do not re-enqueue (a later notification has arrived)                                                                                                                                                                                                                                                                      |
| `expired`         | `expired: true`                                                                  | Do not re-enqueue. Whether to send a 24-hour-old alert is decided by a person (the manual contact in §6)                                                                                                                                                                                                                  |
| `newer-detection` | A later detection of the same (project, kind, scope) was not closed as a failure | Do not re-enqueue (§4)                                                                                                                                                                                                                                                                                                    |
| `not-notify`      | `notify` is not true (a suppressed detection)                                    | Do not re-enqueue. There is nothing to send. The job is not needed                                                                                                                                                                                                                                                        |
| `stale`           | The row is older than 24 hours (even if it is not yet closed as `expired`)       | Do not re-enqueue. **A person judges anything older than 24 hours** (the manual contact in §6)                                                                                                                                                                                                                            |
| `no-row`          | There is no row, it is of another action, or it cannot be read                   | Do not re-enqueue. A `finding-deliver` job (a notice about a dependency) is always shown here ("the job has no audit id") and is not broken: fix the cause, the sweep queues the project again, and the failed job can be removed. Any other job is broken: investigate `failedReason`, and remove it if it is not needed |
| `replay`          | The row is undelivered or `deliveryFailed`, and no later detection overrides it  | May be re-enqueued                                                                                                                                                                                                                                                                                                        |

First **fix the cause of the failure** (SMTP, Redis, DB, the Socket.IO adapter, the environment variables of the worker). If you re-enqueue with the cause left, it fails 5 times again and the same job returns to the DLQ. Confirm the cause with `failedReason` and the worker log (such as `Suspicious submission email notification failed`; search by `auditId` / `userId` / `projectId`).

---

## 4. Checking that it does not overlap with the retry of the next detection

When there is a next detection for the same (project, kind, scope) within 1 hour, that detection re-sends **only to the destinations that failed**, with a new row and a new job (at most 3 times per hour). If you re-enqueue the old job at the same time, the same destination receives it twice.

1. If `newer-detection` of §3 does not appear, there is no later detection, or it was closed as a failure (the retry is not running).
2. To be sure, check the later rows of the same key:

```sql
SELECT id, "createdAt", details->>'delivered' AS delivered, details->>'deliveryFailed' AS failed,
       details->'retryTargets' AS retry_targets
FROM audit_logs
WHERE action = 'supply_chain.submission.suspicious'
  AND "resourceId" = '<project_id>' AND details->>'kind' = '<kind>' AND details->>'scope' = '<scope>'
  AND "createdAt" > '<createdAt of this row>'
ORDER BY "createdAt";
```

3. If a later row is being processed (both `delivered` and `failed` are `false`), wait until it finishes. When it arrives, the old row becomes `superseded` and the re-enqueue is no longer needed.

---

## 5. Re-enqueuing

### 5.1 The script (dry-run by default)

Run it in the container of "Where to run it" in §2 (or a checkout of the same commit).

```bash
pnpm supply-chain:notify-replay                  # 1. check what becomes replay (no changes)
pnpm supply-chain:notify-replay --apply          # 2. re-enqueue only those whose verdict is replay
pnpm supply-chain:notify-replay --job <auditId> --apply   # one job only
```

**`--apply` rewrites the audit row in the DB in one place.** For each job to be re-enqueued, before `job.retry('failed', { resetAttemptsMade: true })`, the `details` of that row are set to `deliveryFailed: false` and `failedTargets: []` (the row is returned to "in delivery"). If it is not returned, the row stays `deliveryFailed`, so the next detection re-sends the same destinations with its own job, and it overlaps with the re-enqueue. The rows that are rewritten are only those where `deliveryFailed` is true and that are none of `superseded`, `expired`, or `delivered`.

- If `job.retry` fails after the row was returned, the script prints `REPLAY FAILED` and ends with RC=1. The row stays as "undelivered, no failure", and the sweep of the worker sees the failed job and closes the row again as `deliveryFailed` (`*:internal`) (at most 2 minutes). You may run `--apply` again for the same job.
- The original `failedTargets` (who it did not reach) is lost when the row is returned. If needed, note it first with the SQL of §2.3.

### 5.2 Manual (when the script cannot be used)

Run it with `tsx` inside the container of "Where to run it" in §2. Rewrite the row in the same way as the script.

```ts
import { notifyQueue } from '@/app/lib/supply-chain/notify-queue';
import { prisma } from '@/app/lib/prisma';
import { reopenForReplay } from '@/app/lib/supply-chain/notify-replay';

const job = await notifyQueue.getJob('<auditId>');
if (job && (await job.isFailed())) {
  // false = delivered / superseded / expired: do not re-enqueue
  if (await reopenForReplay(prisma, '<auditId>')) {
    await job.retry('failed', { resetAttemptsMade: true });
  }
}
```

### 5.3 Why `resetAttemptsMade: true` is needed

A failed job stays with `attemptsMade = 5`. If it is not reset, the first attempt after the re-enqueue becomes the "last attempt" (`attemptsMade + 1 >= attempts`), and a single failure writes `deliveryFailed` and ends, with no backoff. If it is reset, the re-enqueue can also use 5 attempts and the exponential backoff (30 seconds and up).

### 5.4 Checking after the re-enqueue (within a few minutes)

- With `SELECT ... WHERE id = '<auditId>'`, `delivered: true` and `deliveryFailed: false`.
- The old failed row of the same key becomes `superseded: true`.
- The gauge `ceviora_supply_chain_notifications_undelivered{state="failed"}` decreases (updated on each scrape of `/api/metrics`).
- If it becomes failed again, return to the investigation of the cause in §3. Do not re-enqueue the same job repeatedly.

---

## 6. When an alert fires

The alert rules are in `config/prometheus-supply-chain-alerts.yml` (the pilot Prometheus reads them with `rule_files`. The notification destination and production are not yet reached). The gauge is read from `audit_logs`, so it appears even if the worker is stopped.

### CevioraSuspiciousNotificationUndelivered (critical, 10 minutes)

The worker is not scraped, so the alerts for `failed` and `expired` fire as the `state` of this alert, not as `CevioraSuspiciousNotificationExpired` (a counter inside the worker). `CevioraSuspiciousNotificationExpired` fires only when it is collected at a place where the counter moves.

Look at each `state` (`ceviora_supply_chain_notifications_undelivered`):

| state                  | Meaning                                                                                                                | What to check first                                                                                                                                                                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pending`              | Still undelivered 5 minutes after the detection                                                                        | Whether the worker process is alive (the startup log of `worker.ts`, `supply-chain-notify worker started`). Whether `SUPPLY_CHAIN_NOTIFY_QUEUE` is not `off`. Whether Redis is reachable. The numbers of `wait` / `delayed` / `active` in the queue    |
| `failed`               | The attempts were used up (it is in the DLQ)                                                                           | §2 → §3 → §5. Fix the cause (SMTP, Redis, DB) and then re-enqueue                                                                                                                                                                                      |
| `expired`              | It did not arrive for 24 hours and was closed                                                                          | Do not re-enqueue. The manual contact below                                                                                                                                                                                                            |
| `finding_email_failed` | The e-mail about a compromised dependency failed on the last attempt (the in-app notification is attempted separately) | The rows of `audit_logs` with `action = 'supply_chain.finding.email_failed'` (`details` has `projectId` and `recipientId`). Fix SMTP and tell the person directly. It is not in the DLQ, so there is nothing to re-enqueue. The alert stays for 7 days |

Steps:

1. Identify the row in question with the SQL of §2.3 (project, kind, scope, time).
2. For `pending`, fix the worker / queue. Once fixed, the sweep at worker startup and every 2 minutes queues the job again (rows within 24 hours). There is no need to queue it by hand.
3. For `failed`, §3 → §5.
4. **Decide whether people need to be contacted.** For a notification that has only the in-app route (`scope = 'pull-request'`, a destination with an unverified email), the in-app notification is stored (§1), but a person who has not opened the bell has not read it. Tell the OWNER / ADMIN of the team directly through another route (email, chat) the `kind`, the `ref`, and the `tokenPrefix` (in the `details` of the row; there is no plaintext token), and urge them to revoke the project's token (the management API `DELETE /api/supply-chain/projects/<id>/tokens/<tokenId>`, or the team's screen).

### CevioraSuspiciousNotificationExpired (critical)

(In practice it often fires as `Undelivered{state="expired"}` above.) A row that was undelivered for 24 hours was closed. It is not re-sent automatically. Identify the row with the SQL of §2.3 (`expired` = true) and make the manual contact of step 4 above. Even after the cause is fixed, nothing is sent until the next detection of the same key comes.

### Silence after confirming

Rows that are `expired`, and rows that were not re-enqueued as `newer-detection` / `stale`, do not change their delivery state even if re-enqueued, so they remain in the gauge for **up to 7 days** and `Undelivered` keeps firing. Once people have been contacted (step 4), or you have confirmed that no re-enqueue is needed:

1. Record the row id, the person who confirmed, the person contacted (`userId`), and the time in the incident record (§7).
2. Silence it in Alertmanager. The expression of this alert is `sum(...)` and has no `state` label, so **you can narrow it only by alertname**:

```bash
amtool silence add alertname=CevioraSuspiciousNotificationUndelivered \
  --duration=<until this row is older than 7 days> --comment "<row id>: contacted, see <record>" --author "$USER"
```

3. During the silence, **it does not fire even for a new undelivered notification**. Run the SQL of §2.3 every few hours to check that there are no new rows, and expire the silence once that row has passed 7 days.
4. If it is needed repeatedly, move forward with the proposal (tracked) to split the alert expression per `state`.

### CevioraSuspiciousNotificationGaugeMissing (warning, 15 minutes)

The series of the gauge is missing. The scrape of `/api/metrics` is failing, or the web process is not being scraped. During this time the `Undelivered` alert is not raised, so fix this first.

---

## 7. Records

- Record the id of the re-enqueued job, the state of the row, the cause, and the result in the incident record (a PR or an operations record). Do not write secrets (plaintext tokens, email addresses). Write users by `userId`.
- If the cause repeats, record it as an issue with a deadline.

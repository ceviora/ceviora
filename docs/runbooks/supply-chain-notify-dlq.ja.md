[English](./supply-chain-notify-dlq.md) | 日本語

# Supply-chain notify DLQ Runbook

**System:** Supply-chain dependency check（ADR-0023 §5、PTL-2'）  
**Queue:** BullMQ `supply-chain-notify`（job 名 `suspicious-deliver`、`jobId` = audit の行の id）  
**Last Updated:** 2026-11-12

不審な送信（`supply_chain.submission.suspicious`）の通知が team に届かなかったときの手順。DLQ はこの queue の `failed` 状態の job（`removeOnFail: false` で残る）。届いていない通知は、盗まれた token による改ざんを誰も知らない状態を意味するので、alert が出たら優先して見る。

---

macOS や zsh を使うとき: 下のブロックにはコメントがあり、対話中の zsh はそのままでは受け付けません。先に、その端末で `setopt interactive_comments` を 1 回実行してください。

## 1. 前提

- **真実の源泉は audit の行**（`audit_logs`、`action = 'supply_chain.submission.suspicious'`）。job が持つのは行の id だけで、状態・宛先は行の `details` にある。再投入の可否も行で決める。
- 行の状態（`details` のキー）:

| キー                                     | 意味                                                                                                                             |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `delivered: true`                        | 宛先の全員に届いた（または宛先がいない）。何もしない                                                                             |
| `deliveredTargets`                       | `userId:channel` ごとの到達の記録。再試行は残りだけに送る                                                                        |
| `deliveryFailed: true` / `failedTargets` | attempts（5 回）を使い切った。`*:internal` は「全員」。次の検知（同じ project・kind・scope、1 時間以内）がその宛先だけを送り直す |
| `superseded: true`                       | 同じ key の後の通知が届いたので、この行の失敗はもう要らない                                                                      |
| `expired: true`                          | 24 時間届かず閉じた。古い alert は人が判断する（再投入しない）                                                                   |
| `enqueueFailed: true`                    | 検知時に job を積めなかった。worker の sweep（起動時と 2 分ごと）が積み直す                                                      |

- 配送は at-least-once。再投入で同じ宛先に 2 回届くことはあるが、失われることはない。
- アプリ内の通知は `user_notifications` に宛先ごとに保存され、ベル（`GET /api/notifications`）でオフラインだった人も後から読める（PTL-8'）。保存できた宛先が `deliveredTargets` の `<userId>:in_app` に入る。Socket.IO の event は「読み直す」合図で、届かなくても失敗にしない。PR の ref の検知と、メール未確認の宛先は、アプリ内しか経路が無い。team を抜けた・降格された人には、保存済みでも見えなくなる（読むときに在籍で絞る）。

---

## 2. DLQ の job を見つける

必要な環境変数: `REDIS_URL`（または `REDIS_HOST` / `REDIS_PORT`）と `DATABASE_URL`。

**実行する場所（重要）。** 本番の image（Dockerfile の `runner` stage）は prod の依存と `dist/` だけを持ち、`scripts/`・`app/`・`tsx` が入っていない。スクリプトは本番のコンテナの中では動かない。デプロイ中のリリースと同じ commit の **`builder` stage** から、使い捨てのコンテナを立てて実行する（`builder` は全ソース、devDependencies（`tsx`）、生成済みの Prisma client を持つ）。

```bash
# デプロイ中のリリースと同じ commit を checkout してから（Dockerfile は変更しない）
docker build --pull --no-cache --target builder -t ceviora-ops:notify-replay .
# 本番の環境変数は env ファイルで渡す（値を端末に表示しない・履歴に残さない）。Redis と DB に届く network で実行する
docker run --rm --env-file /path/to/prod.env ceviora-ops:notify-replay pnpm supply-chain:notify-replay
```

- `--env-file` に入れるのは `REDIS_URL`（または `REDIS_HOST` / `REDIS_PORT`）と `DATABASE_URL` だけでよい。ファイルは作業後に消す。
- 作業端末から本番の Redis / DB に直接つなぐ場合も、同じ commit の checkout で `pnpm supply-chain:notify-replay` を実行できる。
- `--apply` は本番の DB を書き換える（§5）。dry-run の結果を確認してから実行する。

### 2.1 スクリプト（推奨。何も変更しない）

```bash
pnpm supply-chain:notify-replay
```

failed の job を最大 200 件、1 行ずつ `jobId  attemptsMade  verdict  理由  failedReason` で出す。`verdict` は §3 の判定。`--job <auditId>` で 1 件に絞る（その job が failed の状態でなければ `not-failed` で何もしない）。Redis が 10 秒応答しなければ RC=1 で終わる。

### 2.2 BullMQ / redis-cli で直接見る

```bash
# failed の jobId の一覧（BullMQ の既定の prefix は bull）
REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli -u "$REDIS_URL" ZRANGE bull:supply-chain-notify:failed 0 -1
# 1 件の中身（data = {"auditId": ...}、failedReason、attemptsMade）
REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli -u "$REDIS_URL" HGETALL bull:supply-chain-notify:<jobId>
```

### 2.3 audit の行から見る（job が無くても未配送が分かる）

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

## 3. 再投入の前に audit の行を確かめる

job 1 件ごとに、行の `delivered` / `deliveryFailed` / `superseded` / `expired` と、行の年齢を見る（スクリプトの `verdict` は同じ規則）。同じ (project, kind, scope) の失敗した行が複数あるときは、**最新の行だけ**が `replay` になり、古い行は `newer-detection` になる（最新の行の配送がそれを覆う）。

| verdict           | 行の状態                                                     | 扱い                                                                                                                                                                                                                                                                             |
| ----------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delivered`       | `delivered: true`                                            | 再投入しない。job は不要（`job.remove()` してよい）                                                                                                                                                                                                                              |
| `superseded`      | `superseded: true`                                           | 再投入しない（後の通知が届いている）                                                                                                                                                                                                                                             |
| `expired`         | `expired: true`                                              | 再投入しない。24 時間前の alert を送るかは人が決める（§6 の手動の連絡）                                                                                                                                                                                                          |
| `newer-detection` | 同じ (project, kind, scope) の後の検知が、失敗で閉じていない | 再投入しない（§4）                                                                                                                                                                                                                                                               |
| `not-notify`      | `notify` が true でない（抑制された検知）                    | 再投入しない。送るものが無い。job は不要                                                                                                                                                                                                                                         |
| `stale`           | 行が 24 時間より古い（まだ `expired` で閉じていなくても）    | 再投入しない。**24 時間より古いものは人が判断する**（§6 の手動の連絡）                                                                                                                                                                                                           |
| `no-row`          | 行が無い・別の action・読めない                              | 再投入しない。`finding-deliver` の job（依存の検出の通知）は必ずここに入る（理由は the job has no audit id）が、壊れてはいない。原因を直せば sweep がその project を積み直すので、失敗した job は消してよい。それ以外の job は壊れている。`failedReason` を調べ、不要なら remove |
| `replay`          | 行が未配送または `deliveryFailed` で、後の検知が覆っていない | 再投入してよい                                                                                                                                                                                                                                                                   |

先に **失敗の原因を直す**（SMTP、Redis、DB、Socket.IO の adapter、worker の環境変数）。原因が残ったまま再投入すると、また 5 回失敗して同じ job が DLQ に戻る。`failedReason` と worker のログ（`Suspicious submission email notification failed` など。`auditId` / `userId` / `projectId` で検索する）で原因を確認する。

---

## 4. 次の検知の retry と重ならないことの確認

同じ (project, kind, scope) で 1 時間以内に次の検知があると、その検知が **失敗した宛先だけ**を新しい行と新しい job で送り直す（1 時間に最大 3 回）。古い job を同時に再投入すると、同じ宛先に 2 回届く。

1. §3 の `newer-detection` が出ていなければ、後の検知は無いか、失敗で閉じている（retry は動いていない）。
2. 念のため、同じ key の後の行を確認する:

```sql
SELECT id, "createdAt", details->>'delivered' AS delivered, details->>'deliveryFailed' AS failed,
       details->'retryTargets' AS retry_targets
FROM audit_logs
WHERE action = 'supply_chain.submission.suspicious'
  AND "resourceId" = '<project_id>' AND details->>'kind' = '<kind>' AND details->>'scope' = '<scope>'
  AND "createdAt" > '<この行の createdAt>'
ORDER BY "createdAt";
```

3. 後の行が処理中（`delivered` も `failed` も `false`）なら、それが終わるまで待つ。届けば古い行は `superseded` になり、再投入は不要になる。

---

## 5. 再投入する

### 5.1 スクリプト（dry-run が既定）

§2 の「実行する場所」のコンテナ（または同じ commit の checkout）で実行する。

```bash
pnpm supply-chain:notify-replay                  # 1. 何が replay になるか確認（変更なし）
pnpm supply-chain:notify-replay --apply          # 2. verdict が replay のものだけ再投入
pnpm supply-chain:notify-replay --job <auditId> --apply   # 1 件だけ
```

**`--apply` は DB の audit 行を 1 か所書き換える。** 再投入する job ごとに、`job.retry('failed', { resetAttemptsMade: true })` の前に、その行の `details` を `deliveryFailed: false`、`failedTargets: []` にする（行を「配送中」に戻す）。戻さないと、行が `deliveryFailed` のままなので、次の検知が同じ宛先を自分の job で送り直し、再投入と二重になる。書き換えるのは、`deliveryFailed` が true で `superseded` でも `expired` でも `delivered` でもない行だけ。

- 行を戻した後に `job.retry` が失敗したら、スクリプトは `REPLAY FAILED` を出して RC=1 で終わる。行は「未配送・失敗なし」で残り、worker の sweep が、failed の job を見て行を `deliveryFailed`（`*:internal`）に閉じ直す（最大 2 分）。同じ job をもう一度 `--apply` してよい。
- 元の `failedTargets`（誰に届かなかったか）は、行を戻すと消える。必要なら先に §2.3 の SQL で控える。

### 5.2 手動（スクリプトが使えないとき）

§2 の「実行する場所」のコンテナの中の `tsx` で実行する。行の書き換えもスクリプトと同じにする。

```ts
import { notifyQueue } from '@/app/lib/supply-chain/notify-queue';
import { prisma } from '@/app/lib/prisma';
import { reopenForReplay } from '@/app/lib/supply-chain/notify-replay';

const job = await notifyQueue.getJob('<auditId>');
if (job && (await job.isFailed())) {
  // false は delivered / superseded / expired なので再投入しない
  if (await reopenForReplay(prisma, '<auditId>')) {
    await job.retry('failed', { resetAttemptsMade: true });
  }
}
```

### 5.3 `resetAttemptsMade: true` が必要な理由

失敗した job は `attemptsMade = 5` のまま残る。reset しないと、再投入後の最初の attempt が「最後の attempt」（`attemptsMade + 1 >= attempts`）になり、1 回の失敗で backoff 無しに `deliveryFailed` を書いて終わる。reset すると、再投入も 5 回の attempt と指数 backoff（30 秒〜）を使える。

### 5.4 再投入後の確認（数分以内）

- `SELECT ... WHERE id = '<auditId>'` で `delivered: true`、`deliveryFailed: false`。
- 同じ key の古い失敗の行が `superseded: true` になる。
- gauge `ceviora_supply_chain_notifications_undelivered{state="failed"}` が減る（`/api/metrics` の scrape ごとに更新）。
- 再び failed になったら §3 の原因の調査に戻る。同じ job を繰り返し再投入しない。

---

## 6. alert が出たとき

alert の rule は `config/prometheus-supply-chain-alerts.yml`（pilot の Prometheus は `rule_files` で読む。通知先と本番は未達）。gauge は `audit_logs` から読むので、worker が止まっていても出る。

### CevioraSuspiciousNotificationUndelivered（critical、10 分）

worker は scrape されないので、`failed` と `expired` の alert は `CevioraSuspiciousNotificationExpired`（worker の中の counter）ではなく、この alert の `state` として鳴る。`CevioraSuspiciousNotificationExpired` は counter が動く場所で collect しているときだけ鳴る。

`state` ごとに見る（`ceviora_supply_chain_notifications_undelivered`）:

| state                  | 意味                                                                       | まず確認すること                                                                                                                                                                                           |
| ---------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`              | 検知の 5 分後も未配送                                                      | worker のプロセスが生きているか（`worker.ts` の起動ログ `supply-chain-notify worker started`）。`SUPPLY_CHAIN_NOTIFY_QUEUE` が `off` でないか。Redis に届くか。queue の `wait` / `delayed` / `active` の数 |
| `failed`               | attempts を使い切った（DLQ にある）                                        | §2 → §3 → §5。原因（SMTP、Redis、DB）を直してから再投入                                                                                                                                                    |
| `expired`              | 24 時間届かず閉じた                                                        | 再投入しない。下の手動の連絡                                                                                                                                                                               |
| `finding_email_failed` | 侵害された依存のメールが最後の試行で失敗した（アプリ内の通知は別に試みる） | `audit_logs` の `action = 'supply_chain.finding.email_failed'` の行（`details` に `projectId` と `recipientId`）。SMTP を直し、本人に直接伝える。DLQ には無いので再投入はしない。alert は 7 日間残る       |

手順:

1. §2.3 の SQL で該当の行を特定する（project、kind、scope、時刻）。
2. `pending` なら worker / queue を直す。直れば worker の起動時と 2 分ごとの sweep が job を積み直す（24 時間以内の行）。手で積む必要は無い。
3. `failed` なら §3 → §5。
4. **人に連絡が要るか判断する。** アプリ内しか経路が無い通知（`scope = 'pull-request'`、メール未確認の宛先）は、アプリ内は保存されている（§1）が、ベルを開いていない人は読んでいない。`kind` と `ref`、`tokenPrefix`（行の `details`。平文の token は無い）を team の OWNER / ADMIN に別の経路（メール、チャット）で直接伝え、project の token の失効を促す（管理 API の `DELETE /api/supply-chain/projects/<id>/tokens/<tokenId>`、または team の画面）。

### CevioraSuspiciousNotificationExpired（critical）

（実際には上の `Undelivered{state="expired"}` として鳴ることが多い。）24 時間未配送の行が閉じられた。自動では送り直されない。§2.3 の SQL（`expired` = true）で行を特定し、上の手順 4 の手動の連絡をする。原因を直した後も、同じ key の次の検知が来るまでは何も送られない。

### 確認した後の silence

`expired` の行と、`newer-detection` / `stale` で再投入しなかった行は、再投入しても配送の状態が変わらないので、gauge に **最大 7 日間**残り、`Undelivered` が鳴り続ける。人に連絡した（手順 4）か、再投入が不要と確認したら:

1. 行 id、確認した人、連絡した相手（`userId`）と時刻を、インシデントの記録（§7）に残す。
2. Alertmanager で silence する。この alert の式は `sum(...)` で `state` の label を持たないので、**alertname でしか絞れない**:

```bash
amtool silence add alertname=CevioraSuspiciousNotificationUndelivered \
  --duration=<その行が 7 日を過ぎるまで> --comment "<行 id>: contacted, see <記録>" --author "$USER"
```

3. silence の間は、**新しい未配送でも鳴らない**。§2.3 の SQL を数時間ごとに実行して新しい行が無いことを確認し、その行が 7 日を過ぎたら silence を expire する。
4. 繰り返し必要になるなら、alert の式を `state` ごとに分ける案（tracked）を進める。

### CevioraSuspiciousNotificationGaugeMissing（warning、15 分）

gauge の系列が無い。`/api/metrics` の scrape が失敗しているか、web プロセスが scrape されていない。この間は `Undelivered` の alert が出ないので、先に直す。

---

## 7. 記録

- 再投入した job の id、行の状態、原因、結果を、インシデントの記録（PR や運用の記録）に残す。秘匿情報（token の平文、メールアドレス）は書かない。利用者は `userId` で書く。
- 原因が繰り返す場合は 期限付きで課題として記録する。

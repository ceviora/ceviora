[English](./legacy-queue-cleanup.md) | 日本語

# 旧機能が Redis に残した状態の片付け

2026-11-13 に旧機能（技術スタックの CVE 監視）のコードを削除した。Redis（BullMQ）には、その機能が積んだものが残りうる。`scripts/cleanup-legacy-queues.ts` で片付ける。

## 何が残るか

| 残るもの                                                                                                                                                                                            | 影響                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `crawler` queue の Job Scheduler（`nvd-sync` / `rss-sync` / `full-aggregation` / `cleanup` / `source-*`）。旧 `POST /api/security-news/aggregation/status` の `start` で登録された                  | tick ごとに job が積まれ、`Unknown job type` で失敗し続ける（止める API はもう無い）            |
| `crawler` / `analytics` queue の、削除した種類の job（`fetch-nvd`、`fetch-cisa-kev`、`fetch-github-advisories`、`npm-audit-scan`、`deduplicate-vulnerabilities`、`process-news`、`update-metrics`） | 同上（待機・遅延・失敗の job が残る）                                                           |
| 消費者がいなくなった queue（`correlation` / `reports` / `report-generation` / `report-scheduler` / `alert-processing` / `dashboard-metrics` / `data-retention` / `notification`）                   | 待機 job が payload ごと残る（宛先のメールアドレスなどを含みうる。保持の扱いは LCC の確認事項） |

起動時には、これらを消すものは無い。

## 手順

1. **rollback の見込みが無くなってから実行する。** 実行すると、消した job は戻らない。旧コードへ戻す可能性がある間は実行しない。実行日は、旧表の退避ファイルを削除する日と同じ 2026-12-13 にする（戻れなくなる日を 1 日にそろえる）。
2. dry-run（既定）で件数を見る。上の表のものは消さない（中身の無い scheduler の項目は、一覧を読むときに BullMQ 自身が消す）。古い BullMQ の、key だけの繰り返しジョブが Redis に残っていると、`Legacy repeatable job metadata is not supported` を出して終了コード 1 で止まる。先にそれを消す。

   ```bash
   pnpm legacy-queues:cleanup
   ```

3. 出力が想定どおり（上の表のものだけ）か確かめる。許可リスト（`app/lib/legacy-queue-cleanup.ts`）にあるもの以外は、`--apply` でも触らない。
4. 実行する。

   ```bash
   pnpm legacy-queues:cleanup --apply
   ```

5. もう一度 dry-run を流し、`nothing to clean up` になることを確かめる（冪等）。web と worker のログに `Unknown job type` が出ていないことも見る。

接続先は `lib/config/redis.config.ts` の解決（`REDIS_URL` > `REDIS_HOST` / `REDIS_PORT`）に従う。本番に向けて流すときは、接続先を確かめてから `--apply` を付ける。

通知の job 側を消した版に上げたあとは、dry-run、`--apply` の順にもう一度流す。以前に 1 回流した環境も、`notification` queue のために流し直す必要がある。

[English](./rss-crawler.md) | 日本語

# RSS crawler

> 新しい環境にはフィードが登録されていない（`SUPER_ADMIN` が登録するか、`SEED_NEWS_FEEDS=true` のときに開発用の seed が登録する）。保存するのは見出し・リンク・日付・識別子だけで、フィードの本文は保存しない。各フィードの利用規約の確認は、環境を運用する人の責任で行う（管理の画面で登録するフィードも同じ）。

## 連絡先の URL（`CEVIORA_CONTACT_URL`）

- フィードの運営者が連絡できる URL。設定すると User-Agent は `Ceviora-RSS/<version> (+<url>)` になる。未設定なら `Ceviora-RSS/<version>`。
- `https:` の URL だけを受け付ける（認証情報・空白・括弧を含むもの、200 字超は不可）。不正な値は無視し、warn を出す（値はログに出さない）。
- 最初の取得のときに、連絡先が設定されているかどうか（`configured: true / false`）を info で 1 回だけ出す。値は出さない。**未設定のときは、続けて warn を 1 回出す**（`CEVIORA_CONTACT_URL is not set`）。
- **未設定のときは、新しいフィードの登録を断る**（`POST /api/admin/news-feeds` が 409 `CONTACT_URL_REQUIRED`。User 判断 2026-11-14）。フィードの運営者が連絡できない状態で、任意の host を取得し始めないため。登録の画面にも設定を促す文言が出る。登録済みのフィードの取得と、その停止・解除は止めない。開発用の seed も同じ規則で、`SEED_NEWS_FEEDS=true` でも有効な `CEVIORA_CONTACT_URL` が無ければフィードを登録せず、warn を出す。
- 反映には、crawler の worker を動かすすべてのプロセス（`server.ts` と `worker.ts`）の再起動が要る。
- compose（`docker-compose.yml` / `docker-compose.pilot.yml`）では `app`（`docker-compose.yml` では `worker` にも）の環境変数として `${CEVIORA_CONTACT_URL:-}` を渡す。値は compose を起動するシェルか、compose と同じ場所の `.env` に書く。pilot の `.env.pilot`（`/app/.env.local` に mount）に書いても、compose 側の空の値が先に効くので届かない。

## robots.txt の自動確認（RFC 9309。User 判断 2026-11-14）

フィードを取得する前に、その host の `https://<host>/robots.txt` を確かめる（`app/lib/news/robots-gate.ts`、規則の解釈は `app/lib/news/robots.ts`。外部のパーサは使わない）。確認はフィードの最初の request と、リダイレクトの各 hop の前に行う（hop の先の host の規則で判定する）。

- User-agent のトークンは `Ceviora-RSS`。値の先頭の `[A-Za-z_-]+` だけを取り出して小文字で比べる（`Ceviora-RSS/1.0` も自分のグループ。`Ceviora-RSS-extra` は別の名前）。そのグループがあれば `*` は見ない。なければ `*` のグループ。同じ agent のグループは合わせる。
- 最長一致で、Allow と Disallow が同じ長さなら Allow。`*`（任意の文字列）と末尾の `$` に対応。パス + query で照合する。読めない行（コロンが無い・未知の項目・`/` か `*` で始まらない・空の値・percent-encode した後で 2048 字超）は無視する。pattern と path は、URL が path で `%XX` にする文字（空白・`"`・`<`・`>`・バッククォート・`{`・`}`）と非 ASCII を同じ形にそろえてから比べる。自分のグループ（なければ `*`）の rule が 5000 を超えたら、読み切れていないので「読めない」にする。
- 応答の扱い: 2xx は規則を読む（512 KiB まで。超えたら読めない扱い）。**429 を除く 4xx（404 など）は制限なし。5xx・通信の失敗・時間切れ・許可リスト外へのリダイレクト・private アドレスへの解決は「読めない」で、取得しない**（fail-closed）。429 も「読めない」にしている（RFC は 4xx を制限なしとするが、429 は取得先の「待ってほしい」なので、守る側に倒した）。
- 取得は `safeOutboundFetch`（https・port 443・ニュース専用の許可リストの host・公開アドレスだけ、リダイレクトは手動で最大 3 回、各 hop を検査）。許可リストのエントリが path を含む host（`feeds.feedburner.com`）は、robots.txt のためにその host に限って許す（subdomain は許さない。許可リストの domain の entry は、feed と同じく subdomain も許す）。timeout は 5 秒（フィードの 40 秒の予算の内側）。
- 結果は Redis（`rss:robots:<sha256(host)>`）に持つ。**2xx と 4xx の結果は 24 時間。「読めない」は 30 分**（RSS の tick。取得先が `Retry-After` を返したときは、それに従う。最大 24 時間）。持っている間は request せずに取得を見送る。Redis が使えないときは毎回確かめる（fail-open）。すぐ確かめ直したいときは、この key を削除する。
- フィードの結果（`lastFetchStatus` / `lastFetchError`）: Disallow は `error` / `robots-disallowed`、読めないときは `error` / `robots-unavailable`。再試行しない（次の tick で確かめ直す）。画面の一覧に「robots.txt で禁止されています」「robots.txt を読めないため取得しません」と出る。
- `robots-disallowed` が出たフィードは、運営者が許可を得るか、停止・解除する。許可リストや規則を迂回しない。
- **`robots-*` は登録したすべてのフィードに同じに効く。** robots のせいで取得できないときは、何かを元に戻しても直らない。
- 「読めない」の原因は worker のログ（`[RSSCrawler] robots.txt could not be read`、`reason`。host は出ない）に出る。reason ごとの対処:
  - `status-5xx`: 取得先の障害。30 分後の tick で確かめ直す。続くときは取得先に連絡する（`CEVIORA_CONTACT_URL` の宛先）。
  - `status-429`: 取得先が待ってほしいと言っている。`Retry-After` の間は見送る。続くときは取得先に連絡する。
  - `status-other`: 3xx（Location 無し）など robots.txt ではない応答。取得先の設定の問題。続くときは取得先に連絡する。
  - `timeout`: 5 秒で応答がない。取得先が遅い。続くときは取得先に連絡する。
  - `too-large`: 512 KiB を超える。取得先に連絡する。
  - `too-many-rules`: 自分のグループの rule が 5000 を超える。取得先に連絡する。
  - `redirect-refused`: robots.txt の redirect が許可リストの外・private アドレス・http・別 port へ向いた、または 3 回を超えた。**許可リストを広げて直さない**（監査のあるコードの変更）。取得先が正しい host に直すのを待つ。
  - `dns`: 名前を解決できない。DNS（worker の resolver）と取得先の設定を確かめる。
  - `network`: 接続できない。worker から外へ出られるか、取得先が落ちていないかを確かめる。

## 条件付き取得

- フィードごとに直前の `ETag` / `Last-Modified` を Redis（`rss:validators:<sha256(url)>`、TTL 7 日）に持ち、`If-None-Match` / `If-Modified-Since` を送る。304 のときは parse も保存もしない。
- **304 では TTL を延ばさない。** 7 日に 1 回は条件なしで全量を取り直す（値の破損や、フィード側の ETag の取り違えが自己修復する）。
- 保存は、すべての item を保存し終えた後だけ行う。item が 1 件でも失敗したら保存しない（次回の 304 で取りこぼすため）。200 の応答に validator が無いときは、Redis の値を消す。
- Redis が使えないとき（接続できない、2 秒を超える）は条件なしで取得する（fail-open）。接続が切れたままのクライアントは、次の呼び出しで作り直す。再取得したいときは、この key を削除する。
- `RSS_CRON`（既定は 30 分ごと）を 30 分より短くしない。取得先に負荷をかけない約束で、429 / 503 のときはそのフィードをその回は打ち切る（`Retry-After` はログに出る）。
- The Hacker News（feedburner）は条件付き取得に応じない。毎回 200 で全量が返る（正常）。
- 取得は 1 回 30 秒の timeout、1 フィードのネットワーク段階（DNS・再試行・待ち）は合計 40 秒まで、本文 5 MiB まで（例外は `FEED_BYTE_LIMIT_OVERRIDES`（`app/lib/news/rss-crawler.ts`）の URL だけで、今は CISA の全アドバイザリのフィードが 8 MiB。redirect の後の URL が違えば 5 MiB。上限の 80% を超えると warn。上げるのは監査付きのコード変更で、全体の上限は上げない）、リダイレクトは手動で最大 3 回。最初の URL と各リダイレクト先は、https・port 443・ニュース専用の allowlist（`app/lib/news/host-allowlist.ts`）の host で、解決後のアドレスが公開アドレスであること（`checkNewsFeedUrl()`、`lib/security/outbound-url.ts`）。
- `<!DOCTYPE` / `<!ENTITY` を含むフィードは、parse の前に拒否する（XXE / entity の展開の予防）。
- 4xx（408 と 429 を除く）は再試行しない。408 と 5xx（503 を除く）、DNS の失敗は、同じ回の中で合計 3 回まで試す。timeout は再試行しない（同じ時間をもう一度使うため）。1 フィードの最悪は 50.5 秒（ネットワーク 40 + 保存 10 + 間隔 0.5）で、30 件でも 25.25 分 < 30 分の tick に収まる。
- 本文は Content-Type の charset で decode する。charset が無い、または未知のときは UTF-8 として読む。XML 宣言の `encoding` は見ない。

## ニュース由来の事案の保持と、削除の申し入れ（User 判断 2026-11-14）

### 保持

| 対象                                                                                                                  | 保持                                                                                                                                                             | 備考                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vendor_incidents`（`confidence = suspected` かつ `sourceKind = news`。第三者の記事の題名とリンクから作った「疑い」） | 作成から 365 日（`SUSPECTED_INCIDENT_RETENTION_DAYS`、`app/lib/vendors/retention.ts`）。**365 日を過ぎたら、確認（acknowledge）したチームにだけ表示する**（U-6） | 削除するのは「作成から 365 日を過ぎ、かつ最後の対応（`acknowledgedAt`）から 365 日を過ぎた（対応が無い）」事案。**確定（`confirmed`）・ベンダー自身の feed・手入力の事案は消さない。** 対応の無い notice は事案と一緒に消える（Cascade）。確認済みの事案が消えるのは、最後の対応から 365 日たったときか、チームを削除したとき（Cascade）だけ |
| `security_news`（記事の題名とリンク）                                                                                 | cleanup の `daysToKeep`（既定 90 日、`createdAt`）                                                                                                               | 記事の削除で `vendor_incidents.newsId` は `SetNull`（事案は残る）                                                                                                                                                                                                                                                                            |
| `security_news.description` / `content` / `metadata.author`（以前に保存した抜粋・本文・著者名）                       | 保存しない。それより前の行は cleanup の一度きりの段が空にし、該当の行が無くなったので 2026-11-27 にその段を消した                                                | 新しい記事は題名・リンク・日時・識別子だけを保存する（テストで確認。列そのものも 2026 年 12 月に消した）。2026-11-14 より前のバックアップから復元したら、下を見る                                                                                                                                                                            |

- cleanup の段 `vendor_incidents` は、ほかの段と同じく独立（失敗しても残りは実行し、最後に job が失敗で終わる）。ID チャンクで削除し、select と delete に同じ条件を入れる（select と delete の間に確定した・対応された行は消さない）。
- ログ: `logger.info('suspected incident retention', { stage, deleted, cutoff, retentionDays })`。題名・リンクは出さない。
- 365 日を過ぎた事案の表示は、チームの一覧（`listTeamIncidents`）と未対応の受信箱（`listTeamOpenIncidents`）の両方で、確認したチーム以外には出さない。通知（新しい事案の配信）は、公開から 14 日以内の事案だけが対象（`NOTICE_MAX_AGE_MS`、`app/lib/vendors/notify.ts`）なので、古い事案は通知されない。なお 7 日（`NEWS_LOOKBACK_MS`、`app/lib/vendors/incidents.ts`）は別の期間で、事案を作るために記事（`security_news`、作成時刻）を照合する対象期間である。
- 事案が消えた後、同じ記事がまだ `security_news` に残っていて照合の対象期間（90 日）に入ることはない（どちらも `createdAt` から 90 日で、事案の 365 日より短い）。
- バックアップには、そのバックアップを保つ期間だけ残る。バックアップから復元した後は、cleanup を一度手で流す。
- 抜粋・本文・著者名を持っていた列（`description`・`content`・`metadata`）は、schema から消した（2026-12-23 と 2026-12-24）。2026-11-14 より前に取ったバックアップを復元すると、その本文が列ごと戻りうる。復元した後は、`prisma db push` で schema を今の形にする。表の owner の role で流す（本番寄りの構成では compose の `migrate` service）。列を消す前に確認を求められる。端末が無いときは確認の代わりにエラーで止まり、本文は残る。許可するのは、警告に出る列がこの 3 つ（と、その版で消すと決めた列）だけのときに限り、終わったら 3 列が無いことを確かめる。**2026-12-11 より前の dump は、`security_news` に `vector` 型の列を持つ**。復元の前に、管理の role で拡張を作る（`CREATE EXTENSION vector`。pgvector 入りの image が要る）。作らないと、復元の後に表が丸ごと無く、次の `prisma db push` が空の表を作る。作っておけば、拡張の owner についてのエラーが 1 件残るだけで、行は入る。このために `ceviora_migrate` の権限を上げない。終わったら、`security_news` の行数を元と比べる。

### 削除の申し入れ（takedown）

フィードの運営者や記事の著者から「題名やリンクを載せないでほしい」と連絡があったとき（連絡先は `CEVIORA_CONTACT_URL`）。

1. 連絡を受けた日時、相手、対象の URL を、運用の記録に残す（相手の個人情報は書かない）。
2. 対象のフィードを止める: `/dashboard/admin/news-feeds` で「停止」。続けないと決めたら「登録を解除」（以後は取得しない・一覧に出さない）。許可リスト（`host-allowlist.ts`）からの削除はコードの変更（監査あり）。
3. すでに保存した行を消す。**順序を守る**（`vendor_incidents.newsId` は `SetNull` なので、記事を先に消すと、事案から記事への手がかりが消える）。1 つの transaction で行う。
   1. 対象の事案を確定する: `SELECT ... FROM vendor_incidents WHERE "newsId" IN (SELECT id FROM security_news WHERE "sourceId" = <対象のフィード>)`。記事単位の申し入れなら、`"sourceUrl" = <対象の記事の URL>` でも確かめる。
   2. 確認済みの notice（`team_incident_notices.acknowledgedAt` がある）への影響を確かめる。事案を消すと notice も Cascade で消え、チームの対応の記録が失われる。影響があるときは、そのチームに伝えるかを決める。
   3. 対象の事案の notice の id（`team_incident_notices.id`。事案と一緒に Cascade で消える）を控え、その Slack・webhook の outbox の行を消す: `DELETE FROM notification_logs WHERE "alertId" IN ('vendor-notice-<notice の id>', …)`。まだ PENDING の行は、これで送られなくなる（ADR-0031 §4）。
   4. 事案（`vendor_incidents`）を消す。
   5. `security_news` を対象のフィード（`sourceId`）、または記事で絞って消す。
      削除は SUPER_ADMIN の操作で、DB の直接の更新は User の承認を得る。記事単位の申し入れは、その記事がフィードから落ちるまで、そのフィードの停止を続ける（フィードに残っている間は、次の tick で同じ記事から事案がまた作られるため）。
4. 返答する: 取得を止めたこと、保存したものを消したことを連絡先に伝える。**すでにチームに届いた通知（メール・アプリ内・Slack・webhook）は取り消せないこと、バックアップに残る期間（自分のバックアップの保持期間）も、返答に含める。** 本人からの請求（個人情報の開示・削除など）には、1 か月以内に回答する。
5. Redis の validators（`rss:validators:<sha256(url)>`）と robots の結果（`rss:robots:<sha256(host)>`）を消す。
6. 結果を運用の記録に残す。

## フィードの一覧

RSS の job が取得するのは、`security_news_sources` の登録済み（`registeredAt` あり）・有効・RSS の行だけ（30 件まで。超えると warn）。コードに固定した一覧も flag も無い。0 件なら取得しない（warn と gauge `ceviora_news_feeds_configured` が 0）。DB が読めないときは job を失敗にし、ほかのものを取得しない。停止中の行は取得せず、登録したフィードは名前を変えても、停止しても、解除してもよい。

新しい DB にはフィードが無い。以前の版で動かしたインスタンスでは、組み込みだった 4 件が登録済みのまま残り、取得が続く。不要なら画面で解除する。登録は次のどちらか。

- 画面 `/dashboard/admin/news-feeds` から（SUPER_ADMIN。`CEVIORA_CONTACT_URL` が要る）。
- 開発用の seed: `SEED_NEWS_FEEDS=true pnpm db:seed` が `prisma/seed-news-feeds.ts` の 4 件（CISA・Schneier・Krebs・The Hacker News）を登録する。既定は off で、有効な `CEVIORA_CONTACT_URL` も要る（無ければ何も登録せず warn を出す）。同じ名前の行があれば触らず、seed は本番では動かない。**`SEED_NEWS_FEEDS=true` にすることは、この 4 件の利用規約と robots.txt を運営者が確かめたことを意味する**（画面の `termsAcknowledged` に当たる）。同じ URL（状態を問わない）か同じ名前の行があるフィードは飛ばすので、改名や解除は元に戻らない。

### deploy の後の確認

1. 全 process（`server.ts` と `worker.ts`）のログで、`[RSSCrawler] contact URL in User-Agent` が `configured: true` であることを確かめる（`false` なら `CEVIORA_CONTACT_URL` を設定して再起動する）。
2. 次の tick の後に確かめる: gauge `ceviora_news_feeds_configured`（登録・有効・RSS の行の数。`/api/metrics` の scrape で DB から数えるので、crawler が worker のプロセスで動いていても web の `/api/metrics` に出る）が `GET /api/admin/news-feeds` の登録・有効の件数と同じ、各フィードの `lastSuccessAt` が進んでいる（`lastFetchedAt` は失敗した試行でも進む）、`lastFetchStatus` が `ok` か `not_modified`。

### rollback

- コードを revert する。DB の行はそのままでよい。旧い schema で `db push` はしない（値が入った列が消える）。
- **revert した版は `NEWS_FEEDS_FROM_DB` を再び読む。再起動の前に、server と worker の両方に `NEWS_FEEDS_FROM_DB=true` を設定する。** 未設定は off で、解除・改名した旧組み込みのフィードが adopt で再び登録されて取得され、画面で登録したフィードは取得されない。compose で動かすときは、旧い compose が既定の `false` を渡すので、shell か `.env` に `true` を書く。

### 未使用の列（`apiKey`・`fetchInterval`・`settings`）の削除の反映

この版は、上の「旧い schema で `db push` はしない」の例外で、`security_news_sources` の未使用の 3 列を意図して消す。コードを先に、列を後にする。

- checkout を更新し、`pnpm db:generate` を流し、`.next` を消し、web と worker を再起動し、`/api/health` が 200 であることを確かめる。
- `pnpm exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script` が、`security_news_sources` の DROP COLUMN 3 本だけを出すことを確かめる。
- 失う値を確かめる: `apiKey` が非 null の行が無く、`settings` が非 null の行と `fetchInterval` が 3600 以外の行は `registeredAt IS NULL` の行だけ。
- User のこの操作への明示の許可を得て、`pnpm exec prisma db push` に data loss の許可を付けて流し、health と次の `fetch_rss` の成功を確かめる。
- rollback: 最初に `db:generate` と再起動を行う（P2022 は旧い client が原因）。コードを revert するときは、先に素の `db push`（3 列を足し直す。DDL が先）を流し、`db:generate` と再起動を行う。消えた値は戻らない。
- dev 以外（pilot・compose）は app が先、`migrate` が後。拒否されたら、同じ確認と User の許可の後に流す。

### 登録したフィードの確認

- 画面は `/dashboard/admin/news-feeds`。最後の取得の結果は文字で出る（失敗は `HTTP 404` のように閉じた語彙の理由）。
- `RSS_CRON` が既定（30 分ごと）と違うと、起動時に warn が出る。30 分より短くしない。

## 取得が止まったフィードの検知

- gauge: `ceviora_news_feeds_stale` = `lastSuccessAt` が 24 時間以上進んでいない、登録済み・有効・RSS のフィードの数（`lastSuccessAt` が null のものは `registeredAt` から数える）。`ceviora_news_feeds_configured` = 登録済み・有効・RSS の行の数。`ceviora_news_rss_last_completed_timestamp_seconds` = `job_queue` の `fetch_rss`（定期の job。`feedId` 付きの job は除く）の最後の `COMPLETED` の `completedAt`（完了した job が無ければ 0。`time() - 0` が 2 時間を超えるので `CevioraNewsRssStopped` が出る）。worker は scrape されないので、どちらも `/api/metrics` が scrape されたときに DB から数える（数えるのに失敗したら前の値のまま。ログに `News feed metrics refresh failed`）。
- alert（`config/prometheus-news-alerts.yml`。pilot の Prometheus は `rule_files` で読む。Alertmanager は無いので `/alerts` で見る）: `CevioraNewsFeedsStale`（`ceviora_news_feeds_stale > 0` が 1 時間）、`CevioraNewsFeedsMetricAbsent`（gauge が 30 分出ていない。`/api/metrics` の scrape が止まっている。DB から数えられないときは前の値のままで、ログに警告が出る）、`CevioraNewsRssStopped`（最後の完了から 2 時間以上、10 分続いたら。crawler 全体か worker が止まっている。まず worker のプロセスとログを見る）。完了の記録が無いときは値 0 になり `CevioraNewsRssStopped` が出る。annotations は件数とこの文書の path だけ（URL やエラーの文は入れない）。
- 出たら: `GET /api/admin/news-feeds` か画面で、止まったフィードの `lastFetchError` を見る。
  - `too-large`: 応答が上限を超えた。フィード側が肥大したか URL が違う。上限（フィードごとの body limit）か URL を見直し、直らなければ停止する。
  - `robots-disallowed` / `robots-unavailable`: robots.txt が禁止、または読めない。再試行しない。取得しない判断を保ち、先方の robots.txt が直るのを待つか、フィードを停止・解除する。
  - `http-status:*`: 404 / 410 は URL が変わったか廃止（登録し直すか解除）、429 / 5xx は先方の一時的な問題（間隔を空けて様子を見る）、401 / 403 は先方が拒否している（取得を止める）。

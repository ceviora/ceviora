[English](./0024-saas-vendor-ci-config-repo-scan.md) | 日本語

# ADR-0024: SaaS ベンダーの侵害通知、CI 設定の検査、秘密の走査（と GitHub Issue の作成）

- 状態: 採用（2026-11-12）。User の確認（2026-11-12）で、下の「User の確認」の 1・3・5 は確定、2 は候補の調査を始める、4 は未確定（confirmed は受け付けない）
- 関連: ADR-0023（侵害版の依存の検知）、4 本の柱を仕上げる設計（内部の判断記録）

## 背景

ADR-0023 は柱 1（侵害版の依存を CI で検知する）を決めた。残りの柱 2〜4 は、同じ「開発者の持つ秘密を守る」目的の別の入口である。この ADR は柱 2〜4 の決定と、CLI の結果を GitHub Issue にする条件を決める。この PR では schema（追加だけ）と文書だけを入れ、アプリのコードは次の PR で入れる。

## 決定

### 柱 2: SaaS ベンダーの侵害通知

- team が使う SaaS（例: GitHub、npm、Vercel）の侵害の知らせを集め、該当する team に知らせる。知らせるときは、渡している credential の無効化の手順（`revokePlaybook`）も見せる。
- 表は 4 つ（`prisma/schema.prisma`）。
  - `saas_vendors`: 全 team で共有する目録。slug、別名、domain、取得先、無効化の手順。
  - `team_vendors`: team がどの vendor を使うか。soft delete（履歴を読めるように）。外した vendor をもう一度足すときは、`deletedAt` を null に戻す upsert にする（一意制約は削除済みの行も含む）。
  - `vendor_incidents`: 事案。`(vendorId, sourceKey)` で一意。vendor の削除は Restrict（手で登録した事案と、その配送の履歴を消さない）。
  - `team_incident_notices`: team ごとの配送（`notifiedAt`）と対応（`acknowledgedAt`）。`(teamId, incidentId)` で一意。宛先ごとの配送済みの記録（at-least-once の再送で重複させない）は、列を足さず `audit_logs`（action `vendor.incident.notice`、id `vin-<noticeId>`）の `deliveredTargets`（`<userId>:<channel>`）に、1 宛先を送るたびに書く。
- **目録と手での登録の認可**: 全 team に影響する書き込み（`saas_vendors`、手で登録する `confirmed` の事案）は、global の `SUPER_ADMIN` だけ。team の OWNER / ADMIN と global の `ADMIN` は書けない（403 のテストを付ける）。すべて `audit_logs` に記録する。手での `confirmed` の登録には、2 人目の承認か通知の前の遅延のどちらかを付ける（どちらにするかは User の確認待ち）。
- **team の境界**: `team_vendors` と `team_incident_notices` は、必ず要求者が在籍する team の `teamId` で絞って読み書きする（`updateMany({ where: { id, teamId } })`）。`acknowledgedById` は、その team に在籍中の member に限る。`saas_vendors` と `vendor_incidents` は全 team で共有する公開情報として扱う。
- **Json の列の規則**（共通の module の strict な Zod で、書くときと読むときの両方で parse する。読むときに失敗したら fail-closed: その vendor は取得しない、手順は表示しない）。
  - `sources`: `[{ url, kind: 'rss' | 'atom' }]`。未知のキーは拒否。url は https だけで、userinfo と query は不可。host は `domains` の中。件数に上限。秘密（認証付きのフィード、header）と PII は入れない。
  - `revokePlaybook`: `[{ text, url? }]`。text は長さの上限付き。url は https で `domains` の中。HTML / Markdown として解釈しない。
- **外部の文字列の扱い**（title、URL、手順はすべて信用しない入力）。
  - 書き込み時: C0 / C1 の制御文字と bidi / zero-width の文字を除き、NFC にする。title は列の上限で切り詰めて保存し、sourceKey は上限を超えたら sha256 にする（上限を超えた事案を落とさない。落とすと検知の fail-open になる）。
  - 出力先ごと: Email の header は CR と LF を拒否する。Slack は `&`、`<`、`>` を escape し、外から来た文字列は `plain_text` にだけ入れる（mrkdwn は Ceviora が作るリンクだけ。ADR-0031 §3）。画面はテキストノードとしてだけ出す。`sourceUrl` は書くときと、リンクにする直前の両方で https かを確かめる。
  - 別名は正規表現として評価しない（文字列として、単語境界で照合する）。
- **情報源と確度**。

| 情報源                                      | 確度        | 通知先                                             |
| ------------------------------------------- | ----------- | -------------------------------------------------- |
| vendor 公式の RSS / Atom（固定 URL）        | `confirmed` | Email とアプリ内（と Slack・webhook。ADR-0031 §4） |
| `SecurityNews`（記事の title と別名の一致） | `suspected` | アプリ内（と Slack・webhook。ADR-0031 §4）         |
| 運営による手での登録                        | `confirmed` | Email とアプリ内（と Slack・webhook。ADR-0031 §4） |

- status ページは使わない（障害と侵害を分けられず、誤報が増える）。suspected の後に同じ事案の confirmed が来ると 2 件になる。決定: 2 件とも届ける（confirmed を抑止しない。Email が出ない fail-open を避ける）。画面でのまとめは V-B。
- **取得**: `lib/security/outbound-url.ts` の `safeOutboundFetch` を使う（https だけ、解決した全アドレスの範囲の検査、`redirect: 'manual'` で 1 回ごとに検証、`allowedHosts` は vendor の `domains`、サイズと時間の上限）。ニュースの crawler の古い guard は名前解決の後のアドレスと redirect 先を見ないので、ここでは使わなかった（2026-12-01 に削除）。DNS rebinding の固定は済み（2026-11-21。名前は hop ごとに 1 回だけ解決し、検証した全アドレスに `pinnedFetch` が接続を固定する。TLS の `servername` と証明書の検証は元の host 名）。vendor ごとの利用規約の確認が済むまで、外部フィードの取得は無効にする。スイッチは 2 つで、どちらも既定は off（値が `true` のときだけ on）。`VENDOR_INCIDENT_JOB_ENABLED` は job（news の照合、notice の作成、配送）を動かし、`VENDOR_INCIDENT_FETCH_ENABLED` は job の中での外部フィードの取得だけを許す（job が off のときは効かない）。手での `suspected` の登録（2026-11-18 追加）は、commit の後に同じ queue へ notice の作成と配送だけの job（data `{ stages: 'notify' }`、feeds と news を読まない）を入れ、チームの受信箱と通知に 1 分ほどで出す。job が off のときは入れない（API も `VENDOR_INCIDENT_JOB_ENABLED` を読むので、web と worker に同じ値を渡す）。入れられなければ 30 分の定期実行が拾う。登録の応答の `notify`（`queued` / `scheduled` / `disabled` / `too-old`）で画面が伝え方を変える。`confirmed` の手での登録を解禁するときも、この即時の経路は `suspected` に限る。notify だけの job は lock を取れなければ失敗にし、BullMQ が少しおいて 3 回まで試し直す（worker が複数のとき、定期実行と重なっても 30 分に戻らないように）。テスト: 内部の IP に解決される名前、`169.254.169.254` への redirect、`[::ffff:127.0.0.1]`、`domains` の外への redirect をすべて拒否する。
- **通知の対象と日付**: notice を作るのは、publishedAt が 14 日以内（未来を除く）の事案だけ。古い事案は保存するが知らせない。日付が無い、解釈できない、未来の日付の feed の item は、`publishedAt = 1970-01-01`（UNDATED）で保存し、知らせない（件数は job の summary の `undated`）。これはベンダーの公式フィードの規則。ニュースのフィードでは、日付が無い・解釈できない item に、そのフィードの前回の成功の時刻を付け（そのときは無かった item なので）、登録後の最初の取得では UNDATED で保存する。読めない英字の時差（JST・CEST など）は UTC として読み、照合の時点でまだ未来の日付は、記事を保存した時刻として扱う。14 日を過ぎても未配送の notice は、error として 1 度ログに出す（メトリクスと alert は tracked）。
- **job の排他**: 1 回の実行全体を `pg_try_advisory_lock` 系の lock で 1 本に限る（取れなければ何もしない）。
- XML は DTD と entity の展開を無効にし、サイズに上限を付けて parse する。
- CLI は、手元の依存と設定から vendor の候補を表示するだけ（登録は画面で行う）。

### 柱 3: CI の設定ファイルの検査 / 柱 4: 秘密の走査

- どちらも CLI が手元（CI の runner）で行う。**サーバーには何も送らない**（件数も送らない。送った値を使う画面も判断も無く、送ると token の scope と攻撃面が増えるため）。
- 例外（2026-11-16、ADR-0028）: GitHub App の経路では、柱 3 をサーバーで行う。サーバーが workflow を一時的に読み、指摘（規則・ファイル・行）を保存する。上の「何も送らない」は CLI の経路の約束として残す。柱 4 は CLI のまま。
- 柱 3 の YAML の解析は自作しない。`yaml`（ISC）を版を固定して CLI に bundle し、CLI の実行時の依存は 0 のままにする。alias の展開とサイズに上限を付ける。
- 柱 4 の走査の対象は、git で追跡されているファイル（`git ls-files`）だけ。前の step が作った追跡外のファイル（`.env` など）は読まない。
- 柱 4 の指紋は `sha256(JSON.stringify([rule, path, 秘密を伏せた行, unverified]))`（`unverified` は、token の checksum を確かめられなかったかどうか）。秘密の値そのものや、その値の hash（salt 付きを含む）は作らない（秘密を照合できる値を作らない）。伏せ方は、一致した部分の全体を固定の文字列に置き換える。
- **出力**: 出すのは rule、path、行番号、指紋だけ。行の内容は出さない。公開リポジトリ（下の C1 と同じ判定）では、柱 3・4 の詳細を既定で出さない（件数と rule id だけ）。CI の log は誰でも読めるため。

### GitHub Issue を CLI が作る条件

CLI が `GITHUB_TOKEN` で Issue を作る。柱 1・3・4 で共通。次の C1〜C6 をすべて満たすときだけ。

- **C1**: 作るのは、visibility が `private` と確かめられたリポジトリだけ。`public`、`internal`（enterprise の全員が読める）、取得の失敗、不明は作らない（fail-closed）。明示的に有効にしたときだけ公開リポジトリでも作る。後から公開に変えると、既存の Issue も公開されることに注意。
- **C2**: 許可するのは `GITHUB_EVENT_NAME` が `push` か `schedule` で、ref が event の `repository.default_branch` と一致する run だけ。`pull_request`、`pull_request_target`、`workflow_run`、`issue_comment`、`workflow_dispatch` は作らない。workflow の権限は最小（`contents: read`、`issues: write`）。
- **C3**: Issue 本文のマーカーは信用しない入力。対象は、作成者が `github-actions[bot]` で label が `ceviora` の Issue だけ。ただし同じリポジトリの別の workflow も同じ作成者で Issue を作れるので、更新するときは本文の全体を CLI が作り直す（既存の本文を残さない）。label を付けられるのは triage 以上の人だけ、を前提とする。
- **C4**: 開閉はその run の判定で決める。閉じるのは、その run が全対象を最後まで検査し、エラーが 0 件のときだけ（検査できなかった、途中で止まった、応答の形が違う run では閉じない。開く操作だけを行う）。
- **C5**: 洪水を防ぐ。malicious は advisory ごとに 1 件、vulnerable は 1 件にまとめ、1 回の run で 20 件まで。柱 3・4 も同じ上限に従う。
- **C6**: token は `GITHUB_API_URL` 宛てにだけ送る。https 必須で、redirect は追わない。ログと error に出さない。

### ニュースのフィードの管理（2026-11-13）

ニュースの取得元（RSS）は DB（`security_news_sources`）で管理し、SUPER_ADMIN が画面と API（`/api/admin/news-feeds`）で登録・停止・解除する。

- **host の allowlist はコードに残す**（以前の判断を継続）。ニュース専用の一覧（`app/lib/news/host-allowlist.ts`。seed の一覧の 4 つの host と、cisa.gov・schneier.com・krebsonsecurity.com・thehackernews.com・securityweek.com・bleepingcomputer.com・darkreading.com。feedburner は host ではなく `feeds.feedburner.com/TheHackersNews` の URL だけ）の domain とその subdomain だけを登録できる。汎用の SSRF の一覧（`SECURITY_CONFIG.ssrfProtection.allowedDomains`。github.com・package registry・nvd を含む）はニュースの取得元ではないので使わない。全環境で強制する。DB で host を増やす道は作らない。
- URL の検査は `checkNewsFeedUrl()`（`app/lib/news/feed-url.ts`）の 1 つ。`checkOutboundUrl`（https・userinfo なし・遮断 host と IP リテラルの拒否）に、port 443 だけ、末尾の dot なし、host が allowlist に入ること、を足す。**書くとき**（API）と、**取得の直前**（redirect の 1 hop ごと）の両方で通す。拒否の理由は閉じた語彙のコードだけで返し、host・IP・URL は含めない。
- 登録は `registeredAt` を立てる。`registeredAt` が null の行は旧い行（取得せず、一覧に出さない）。同名の旧い行は、URL を検査し直し、取得状態を空にして引き取る。DELETE は登録の解除（`registeredAt = null`、`isActive = false`）で、行は消さない（`security_news.source` が Cascade で、行を消すと記事が消えるため）。登録の件数は 30 まで。audit は同じ tx で書く。
- 取得するのは登録済み・有効・RSS の行だけで、0 件なら取得しない。**停止は効く**（停止中の行は取得しない）。DB が読めないときは job を失敗にし、コードの一覧には戻さない。コードに固定した一覧は無い。移行用の flag `NEWS_FEEDS_FROM_DB`（既定 off。固定の `DEFAULT_FEEDS` を毎回登録簿に adopt し、組み込みのフィードの解除・改名は 409 `DEFAULT_FEED_LOCKED`）は 2026-12 に消した。新しい DB にはフィードが無く、画面から登録するか、開発用の seed が `SEED_NEWS_FEEDS=true` かつ `CEVIORA_CONTACT_URL` が有効なときだけ登録する（`prisma/seed-news-feeds.ts`。順序は `docs/runbooks/rss-crawler.md`）。
- 保存するのは記事の題名とリンク（と日付・識別子。severity・tags・フィードのカテゴリは 2026-12-11 から書かない）だけで、本文も抜粋も保存しない。題名とリンクは、ベンダーの侵害の疑いとして利用者の画面と通知に表示する。解除済みのフィードの記事から事案は作らない（停止中のものは作る）。
- 取得の結果はフィードごとに `lastFetchedAt` / `lastSuccessAt` / `lastFetchStatus` / `lastFetchError`（閉じた語彙のコード）/ `lastItemCount` に書く。1 フィードの最悪時間（ネットワーク 40 秒 + 保存 10 秒 + 間隔 0.5 秒）× 30 件 < 30 分（RSS の tick）を不変条件にする。
- **robots.txt の確認（2026-11-14）**: フィードを取得する前と、redirect の各 hop の前に、その host の robots.txt を RFC 9309 に沿って確かめる（`app/lib/news/robots.ts` / `robots-gate.ts`。自前のパーサ、UA は `Ceviora-RSS` と `*`）。**fail-closed の線**: Disallow、および読めないとき（5xx・429・通信の失敗・時間切れ・512 KiB 超・許可リストの外への redirect・規則が多すぎる）は取得しない。429 を除く 4xx は制限なし。結果は Redis に 2xx / 4xx を 24 時間、読めないを 30 分（`Retry-After` があれば最大 24 時間）。`robots-disallowed` / `robots-unavailable` をフィードの結果に残す。
- **保持（2026-11-14）**: ニュース由来の「疑い」の事案（題名とリンク）は作成から 365 日で削除する。例外は、最後の対応（`acknowledgedAt`）から 365 日以内のもの（notice が Cascade で、対応の記録を守る）。365 日を過ぎた事案は、確認したチームにだけ表示する。確定の事案・ベンダー自身の feed・手入力は対象外。以前に保存した抜粋・本文・著者名は一度きりの cleanup で消す。削除の申し入れの手順は runbook。
- **連絡先 URL（2026-11-14）**: `CEVIORA_CONTACT_URL` が無い（または https の URL でない）と、新しいフィードの登録は 409 `CONTACT_URL_REQUIRED`。登録済みのフィードの取得と、その停止・解除は止めない。開発用の seed も同じ規則（有効な連絡先 URL が無いと `SEED_NEWS_FEEDS=true` でも何も登録しない）。
- **ベンダー自身の feed には robots.txt の確認を広げない（U-8）**: ベンダーが自分の侵害の通知を配信するために公開した feed で、取得先はそのベンダーの domain に限る。広げるときは別の PR。
- **任意の host を開ける条件**: vendor ごとの利用規約の確認（DNS rebinding の固定は 2026-11-21 に済み）。揃うまで allowlist を外さない。

### CI チェックの SLO（User 承認 2026-11-12）

`/api/ci/check` は 2 MB までの body を受けるバッチの endpoint なので、API の P95 120 ms の対象から外し、別の SLO（P95: 2 千部品まで 500 ms、2 万部品で 2 s、エラー率 0.1% 以下）を置く。同時処理数と `statement_timeout` で共有の接続プールを守る（ADR-0023）。User が承認し、品質の目標（DoD）に反映した。

## User の確認（2026-11-12）

1. 公開リポジトリでの既定（C1。作らない側）: **確定**。
2. vendor の情報源の利用規約: **候補の調査を進めてよい**。vendor ごとに利用規約を確かめてから目録に入れる。
3. npm への publish: **公開してよい**。publish の準備（`cli/` の package、provenance）を進め、publish そのものの前にもう一度確認する。
4. 手での `confirmed` の登録に、2 人目の承認と遅延のどちらを付けるか: **未確定**。それまでは confirmed を受け付けない（422）。
5. CI チェックの SLO: **承認**（品質の目標（DoD）に反映）。

## 影響と rollback

- schema は追加だけ（表 4 つと列 2 つ、索引）。戻すときは新しいコードを戻すだけでよく、追加した表と列は残しても害は無い。
- 反映の手順（`openedAt` の埋め直し、`rematchedAt` の印）は ADR-0023 §5 と PR 本文に書く。
- 柱 2 の取得と通知は、既定で動かない（`VENDOR_INCIDENT_JOB_ENABLED` と `VENDOR_INCIDENT_FETCH_ENABLED`）。本番で有効にする前に満たす条件: (1) 通知の link の行き先（`/dashboard/vendors`）の画面と、目録・team_vendors の管理 API が入っていること。(2) vendor ごとの利用規約（RSS の自動取得と再掲）を確認すること。(3) 目録の初期データを SUPER_ADMIN が入れること（audit 付き）。(4) 配送のメトリクスと alert（未配送の滞留、期限切れの notice、`dtd-not-allowed` が続く feed）を入れること。(5) 運営者が env を on にすることを承認すること。

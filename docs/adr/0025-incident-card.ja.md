[English](./0025-incident-card.md) | 日本語

# ADR-0025: 事案のカード（侵害された依存・action の影響範囲を、利用者の側で一覧にする）

- 状態: 採用（2026-11-14）。H1 の判定は User 承認 2026-11-14
- 関連: ADR-0023（柱 1）、ADR-0024（柱 2〜4、C1・C6）

## 背景

公開の助言は「影響を受けたか」までで、「どの run で走ったか → その job がどの秘密を使えたか → どの順で失効するか → 済んだか」は被害者が手でやっていた。この ADR は、その鎖を 1 枚の「事案のカード」にする最初の形（MVP）を決める。サーバー・schema・`/api/ci/check` の契約は変えない。

## 決定

### 1. 取得は利用者の側（GitHub App は採らない）

- 利用者の側で動く CLI（`ceviora-replay`、`@ceviora/cli`）が、利用者の token（`GITHUB_TOKEN`）で GitHub の REST API を読む。token は読み取りだけの fine-grained PAT（Actions / Contents / Metadata の read）を勧める。`gh auth token` の値は書き込みの権限を持ちうる。Ceviora のサーバーは GitHub の資格情報を持たず、何も受け取らない（既存の方針を継続）。
- 再評価の条件: H1 が通り、パイロットの半数以上が「repo ごとの設定」を壁と答えたとき。
- 追記（2026-11-15）: 導入の手間を理由に、柱 1 の入口については ADR-0026 で GitHub App を採った（User 承認）。事案のカードの取得は CLI のまま。サーバーで作るのは、ADR-0026 の段階 3（H1 の後、別の opt-in の App）。

### 2. 実行の一覧の正は GitHub の run の履歴

`dependency_snapshots` は正にしない（30 日の保持は変えない）。事案は 30 日より前のこともあり、snapshot は run を覚えていない。GitHub が run の記録を持つ期間には限りがあるので、期間の開始より前の run が 1 件も見つからない repo（repo の作成が期間より後のときを除く）は、履歴が期間の開始まで届いていない可能性があるとして、カードを未完了にする。

### 3. 名前とメタデータだけ

- secret の値も、値の hash も作らない（ADR-0024）。log の endpoint（`/actions/jobs/{id}/logs`、`/actions/runs/{id}/logs`）は呼ばない。actor の login は集めない（「Dependabot か」「fork か」の真偽値だけを持つ）。collection に入れる同じ内容のファイルは 1 回だけ持つ（内容の表と、(commit, path) からの参照。値の hash は使わず連番で指す）。
- 呼ぶ API は許可リスト（`cli/lib/replay-collect.mjs` の `ALLOWED_PATHS`。6 つの形。テストで固定）: repository、run の一覧、run ごとの jobs、`contents` の 1 ファイル（`.github/workflows/<name>.yml`、root または directory の lockfile 3 種、root または directory の `action.yml` / `action.yaml`）。他の repo には、その repo の metadata（public かどうか）と `action.yml` の形だけを許す。secrets の一覧は呼ばない（`--inventory` は管理者が別に作る）。
- 送り先は `GITHUB_API_URL`（https、`api.github.com` か `GITHUB_SERVER_URL` の host）だけで、redirect は追わない（ADR-0024 C6 と同じ）。この送信は `cli/lib/github-http.mjs` の 1 か所にまとめ、`ceviora-issues` と共有する。応答は上限付きで読む。
- run の一覧は `created` で日単位に分け、期間の開始の 30 日前から集める（再実行の run は最初の `created_at` を持つため）。絞り込み付きの一覧は 1 回の検索で 1,000 件までしか返さないので、`total_count` が 1,000 を超える区間は半分に割り、1 秒でも超えれば未完了にする。集めた件数が `total_count` に届かなければ未完了。jobs は `filter=all`（全 attempt）で run ごとに 1 回、ファイルは (commit, path) ごとに 1 回。`retry-after` / `x-ratelimit-reset` に従い、10 分を超える待ちは未完了にする。期間は 400 日までとする。

### 4. 事案は定義ファイル（JSON）

- 種類（`npm-campaign` / `action` / `vendor`）、期間、照合の条件（npm の `package@version`、action の `owner/repo` と悪意ある SHA・動く ref、vendor の secret 名）、変種の印（`readsRunnerMemory` / `wiper` / `selfPropagating`）、順序付きの手順（text と link）、出典（URL と取得日）、advisory の id（任意）、確かめられなかった値（`unverified`）。実際の事案と「予行」（実際に使っている action や package を仮の侵害対象にしたもの）は同じ形。
- CLI は依存を増やさない方針なので、検証は手書き（未知の key・https 以外の link・不正な日時・制御文字と見えない書式の文字（bidi・zero-width・tag などの default-ignorable の文字。CLI のほかと同じ集合）は拒否し、最初の 1 文字を `U+XXXX` で示す）。定義は `cli/incidents/` に置き、配布物に含め、`--incident <id>` で引ける。版・SHA・期間は公開の資料から取り、確かめられない値は入れずに `unverified` に書き、カードの判定にも使わない。
- **`match.partial: true`（package の一覧が部分的）の定義は、カードを未完了にする**（終了コード 2、`incident.partial: true`、text の先頭に警告）。「0 件」を「影響なし」と読ませないため。当たった run はそのまま出す。その定義も CLI に入れて publish する（2026-12-29 に User の承認で変更。それまでは npm の package に入れなかった）。当たりはすぐに役立ち、カードが「影響なし」と言うことはないため。
- 進行中の事案と npm 以外のエコシステム（PyPI など）は、この ADR の範囲外で、`/2`（定義の schema の次の版）で扱う。

### 5. カードの中身と規則

- 収集（API → ファイル。`replay-collect.mjs`）と照合（純粋関数。入力は収集の結果・定義・注入した時刻。`replay-card.mjs`）を分ける。同じ入力から同じ出力。共有の定数は I/O の無い `replay-shared.mjs`。
- 範囲は 2 段。「参照していた（確実）」は job が `secrets.X` と書いていた名前（`secrets: inherit` と明示の受け渡しを含め、同じ commit の reusable workflow を解決する。展開は 1 run あたり 500 job まで）。「読めた可能性（上限）」は、変種が `readsRunnerMemory` で、管理者が `--inventory` で repo / environment / org（と Dependabot）の secret の名前を渡したときだけ出す。
- 対象の run は、job の attempt（`started_at` / `completed_at`。終わりが無い job は run の最後の更新まで続いたとみなす）のどれかが期間と重なるもの。`updated_at` だけでは入らない（期間の前に走った run の metadata が後で更新されても期間に入らない）。job の時刻が無いときだけ、run の `created_at`（最初の attempt）から `updated_at` までで判定する（fail-closed。`run_started_at` は再実行で最新の attempt の時刻に変わるので使わない）。collect は広く集める（期間の 30 日前から）。job が「動かなかった」と言えるのは、期間の中のすべての attempt が skipped のときだけ。
- 外す規則（理由を数えて残す）: 窓の外、public repo の fork の `pull_request` の run、悪意の無い SHA に固定された参照、動かなかった job、secret の無い job、`GITHUB_TOKEN`。ただし `GITHUB_TOKEN` に write か `id-token: write` があれば確認の項目に入れ、`permissions` が未指定なら「既定の権限を確認」の項目を出す。
- **Dependabot の run は外さない。** Dependabot の run は Actions の secret ではなく Dependabot secret（同じ名前）を使うので、普通に判定し、secret に「Dependabot secrets」の印を付ける（理由 `dependabot-secrets`。これだけでは要確認に数えない）。fork からの `pull_request` の run は、visibility が public のときだけ外し、それ以外は理由 `fork-pull-request` を付ける。
- lockfile の照合はレジストリを問わない（社内の mirror や proxy から入った package も `name@version` で照合する）。git や tarball で版が読めない entry があれば `lockfile-entries-not-judged`。yarn.lock（classic / berry）は `lockfile.mjs` の `parseYarnLock`。
- **判定できない run は落とさず「要確認」に入れる**（理由つき）: 解決できない reusable workflow、動的な `uses`、lockfile 外の install（`npx` / `dlx` / `npm exec` / `npm update` / `add`）、読めない・解釈できない workflow や lockfile、`toJSON(secrets)`、読めない local の action（`local-action-not-opened`）と他社の action（`external-action-not-opened`）、読めない sub-directory の lockfile（`subdir-lockfile-unread`）、pull request の base commit が分からない（`pull-request-base-unknown`。head と base の lockfile の和集合で判定する）、`pull_request_target` と `workflow_run`（`workflow-ref-uncertain`）、展開が上限を超える workflow（`workflow-too-complex`）。
- `collect --until` を付けると期間の後の run も集める。npm の campaign では、期間の後に lockfile が当たった run を `lockfile-hit-after-period` で要確認にする。失効の確認は、影響を受けた run と要確認の run のうち最後の時刻と比べる。同じ名前の secret が複数の保管場所にあるときは、最も古い `updated_at` を採る。
- **終了コード**: 0 = 完全で要確認が 0 件、2 = 未完了（収集が止まった、窓が期間を覆わない、履歴が届かない、定義が部分的）または usage の誤り、3 = 完全だが要確認が 1 件以上（status は `needs-review`）。未完了のカードは fail-closed で、信頼しない。
- 順序付きの失効の手順（定義の手順）と、済んだことの確認の項目（secret ごとの `updated_at` が期間より後か、期間中の push / release / publish / workflow の変更）を出す。自動の失効はしない。
- 公開 repo のとき、visibility が分からないとき、`CI` が true のときは、既定で secret の名前を出さず件数だけにする（`--show-names` で明示したときだけ出す。ADR-0024 C1 と同じ線）。出力の文字は 1 行ずつ CLI のほかと同じ規則を通し（制御文字と見えない書式の文字は空白にし、CI の runner の command（`##[` と行頭の `::`）を崩す。workflow から来た値（job の key・environment）で行も command も足せない）、残った改行以外の文字を除き、ファイルは owner だけが読める権限で、symbolic link を通さずに書く。ただし collection と inventory のファイルは名前を伏せていない原文を含むので、repo の外に置き共有しない。
- 計測（H1 の材料）: 生成の所要時間、API の回数、run の件数、範囲の件数（確実・上限）、外した件数（理由別）、要確認の件数を JSON に入れる。

### 5b. 続きの実装（2026-11-14）

- **読むファイル**: 収集は、workflow の解析が求めるファイルを読む（解析を回し、まだ無いファイルを取り、もう一度回す）。求めるのは、reusable workflow、node の tool を使う directory（`working-directory`・`defaults.run`・`cd <dir> &&`・`--prefix` から取り出す）の lockfile 3 種、local action の `action.yml`（無ければ `action.yaml`）、他社の action の `action.yml`（`owner/repo` の `/contents/` を `ref` で）。許可リストには、同じ repo の `/contents/` の 2 つの形（directory の lockfile、`action.yml`）を足し、他の repo には `action.yml` の形だけを許す。path は `..`・`.git`・文字の種類・深さ（6）を、owner / repo / ref は `OWNER` / `REPO_NAME` / `isSafeRef` を、`replay-paths.mjs` で 1 回だけ検査する。検査を通らない `uses` は動的として要確認にする。他の repo の `action.yml` は、その repo の owner が調べている repo の owner と同じとき（Actions が実行できる private の action は同じ owner のものだけ）、または public のときだけ読む。それ以外と、403 / 451 などの rate limit でない 4xx・1 MB を超える action file は「読めない」（`external-action-not-opened`）として続ける。自分の repo の失敗と、rate limit・5xx・network は止める。
- **directory の解決**: 続けて書いた `cd` は `working-directory`（step と `defaults.run`）を基準に順に結合し、結合できない形（変数・`..`・`pushd`・サブシェルの後・4 KB を超える行）は unknown（`subdir-lockfile-unread`）にする。1 run あたり 20 directory、collection で 300 lockfile までで、超えたら unknown（collection では `coverage.lockfileDirs = false`）。lockfile の無い directory は、root の lockfile がその workspace member（npm の `packages["<dir>"]`、pnpm の `importers`、berry の `@workspace:<dir>`）を列挙しているときだけ root で判定し、それ以外は `no-lockfile`。ファイルの探索が round の上限（reusable workflow の深さ + composite の深さ + 3）で終わらなかった run は `files-not-all-read`。
- **composite の解決**: `runs.using` が `composite` の action の中の `uses` と `run` を、job の中身として同じ規則で判定する（深さ 3、1 run あたり 30 の action、循環は止める）。JavaScript / Docker の action は開かない（恒久的な限界。カードの text と JSON に固定の 1 行で出す。要確認には数えない）。ただし local のそれは自分の directory の lockfile を読む。他社の action を tag や branch で展開したときは `external-action-ref-mutable`（読んだのは collect の時点のファイルで、その中の pin は安全の根拠にしない）。collection は、読んだことを `coverage` に記す（それが無い collection の local action と directory は、これまでどおり要確認）。
- **`collect --resume`**: 止まった collection の取得済みの (commit, path) と内容の表を使う（jobs は取り直す。安く、半端な一覧を残さないため）。事案・repo・期間・schema・表の形（内容の id は内容の表の own property であること）が合わない collection は、何も取らず何も書かずに拒否する。`--out` を付けずに既定の出力が resume のファイルと同じ path になるときも拒否する。
- **OSV から一覧を作る script**（`pnpm replay:osv`。リポジトリの script で、package には入らない）: 取得先は、サーバーの OSV の同期と同じ GCS の bucket（`app/lib/supply-chain/osv-source.ts` の `https://osv-vulnerabilities.storage.googleapis.com` の `npm/<id>.json`）だけで、新しい取得元は増やさない。id は `MAL-` / `GHSA-` / `OSV-`、応答は 2 MB まで、redirect は追わない。列挙された npm の版だけを取り、package ごとに数える（range だけの package は `rangesOnly`、`complete: false`、終了コード 3）。withdrawn の advisory は除く。出力に各 advisory の出典（`https://osv.dev/vulnerability/<id>`）を付ける。OSV の結果は下限であり、同梱の定義の一覧の更新と `partial` を外すことは、一覧を出した側が網羅したと明言しているものと User が突き合わせた後に行う。

### 6. 判定できないこと（MVP の限界）

- JavaScript / Docker の action が bundle や image の中に入れた依存は読めない。**恒久的な限界**で、要確認にも入れない（どの action にもあり、見分けられない）。
- composite の action は読む（local と他社。深さ 3、1 run あたり 30 まで）。ただし collect の時点の `action.yml` で、run のときのものではない（tag は後で動きうる）。上限を超えた・読めないものは要確認。
- run の一覧の保持期間は GitHub の設定による。履歴が期間の開始に届かない repo のカードは未完了になる。

## H1 の判定（User 承認 2026-11-14）

手作業と比べて所要時間の中央値が 50% 以上減る。手作業の正解に対して漏れ 0 件。参加者の過半数が「この一覧だけで終わりにできる」と答える。手作業は先に行い、60 分で打ち切る。範囲の比と要確認の件数も記録する。結果は方向を示すだけで、統計的な証明ではない。

## 却下した案

- **GitHub App**: 組織の管理者の承認と repo ごとの設定が要り、サーバーが GitHub の資格情報を持つ。H1 が通る前に持つ攻撃面ではない。上の再評価の条件で見直す。
- **併用（App と CLI）**: 2 経路を保守する費用が、H1 の前には見合わない。
- **`/api/ci/check` に run の文脈を足す**: 柱 1 の SLO を持つ契約を、検証前の用途のために変える。
- **log を読む**: 秘密が log にある（tj-actions の実例）ので、読むこと自体が秘密を扱う。後始末で消えることもある。
- **値の hash の照合**: 値を扱うことになり、ADR-0024 の線を越える。

## ADR-0024 との関係

柱 3（CI の設定）は「何も送らない」という ADR-0024 の決定を、この ADR は覆さない。`ceviora-replay` は Ceviora に何も送らず、送り先は利用者が指定する GitHub の API だけである。

## H1 が通った後の最小の追加

どれも追加だけ・null 可で、それぞれ重要分類の単独の PR にする。

1. 要求の契約に任意の `run` と workflow の一覧
2. `dependency_snapshots` に null 可の列（run id・attempt・workflow の path・job・event）
3. action の参照の逆引きの表
4. カードと秘密ごとの確認の表

## 影響と rollback

- サーバー・schema・契約は変えない。変更は `cli/` と `scripts/build-cli.mjs`（`ceviora-replay` の bundle を足す）だけ。戻すときは新しい版を出さない、または `git revert`（公開済みの版は npm の deprecate）。
- 配布物の変更: 新しい bin（`dist/ceviora-replay.mjs`、`yaml` を同梱）と `incidents/`。runtime の依存は増えない。`lockfile.mjs` に yarn.lock の parser と `anyRegistry` の option を足した（`ceviora-check` の既定の挙動は変えない）。

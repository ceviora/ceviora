[English](./github-app.md) | 日本語

# GitHub App（ADR-0026 段階 1）の運用

対象は柱 1 の入口（読み取りだけの GitHub App）。設計と認可の境界は `docs/adr/0026-github-app.md`。接続の画面は `/dashboard/settings/github`。段階 2（workflow の点検とベンダーの候補）の運用は「10. 段階 2」と `docs/adr/0028-github-app-stage2-workflows.md`。

## 1. 構成と環境変数

web（`server.ts`）と worker（`worker.ts`）で持つものが違う。**App の秘密鍵は worker だけが持つ。web に渡さない**（web の侵害が全 installation のコードの読み取りに直結するため）。

| 変数                                                             | 持つ側      | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GITHUB_APP_SLUG`                                                | web         | App の URL の名前（`github.com/apps/<slug>`。英数字とハイフン）。導入の URL の組み立てに使う                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GITHUB_APP_CLIENT_ID` / `GITHUB_APP_CLIENT_SECRET`              | web         | 導入の後の user 認可（OAuth）の `code` の交換に使う。secret は 16 文字以上                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `GITHUB_APP_WEBHOOK_SECRET`                                      | web         | webhook の署名（HMAC-SHA256）の検証。32 文字以上                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `GITHUB_APP_WEBHOOK_SECRET_PREVIOUS` / `..._PREVIOUS_EXPIRES_AT` | web         | 入れ替えの間だけ。旧い secret と、それが効かなくなる日時（ISO 8601、7 日以内の未来）。日時が無い・過去・遠すぎる旧 secret は無効になる。7 日より先の日時は 7 日以内に入るまで無視されるだけで、旧い secret を恒久的には無効にしない。無効にするには 2 つの `PREVIOUS` 変数を消して再起動する                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GITHUB_APP_ID`                                                  | worker      | App の数値の id。App の JWT の `iss`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `GITHUB_APP_PRIVATE_KEY_FILE`                                    | worker      | 秘密鍵（PEM）のファイルの path。repo の外に置き、`chmod 600`、worker のプロセスの利用者だけが読める                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GITHUB_APP_PRIVATE_KEY_HOST_FILE`                               | worker      | Docker Compose だけ: host の鍵のファイルの絶対 path（所有者 1001、mode 400、root だけが開けるディレクトリの中）。Compose が worker に mount し、worker の `GITHUB_APP_PRIVATE_KEY_FILE` を設定する。そちらは優先されるので空のままにする                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GITHUB_APP_SYNC_ENABLED`                                        | worker, web | 同期の flag。既定は off（`true` で on）。worker は on のときだけ同期を動かし、web は off のとき repo の一覧の手動の取り直しを断る（409 `SYNC_STOPPED`）ので、両方に同じ値を入れる                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `GITHUB_APP_POLL_INTERVAL_MS`                                    | worker      | webhook が届かない環境のための間隔（ミリ秒、60000〜86400000）。未設定が off（既定。範囲の外や整数でない値は警告を 1 回出して off）。webhook が届く環境では設定しない。止めるときは未設定にして worker を再起動（`0` でも止まるが警告が出る）。間隔は 60 秒の tick の単位で効く（60 秒の倍数でない値は次の tick まで延びる）。GitHub は poll より webhook を勧めている（REST API best practices）。App 全体で最大でおよそ token 300 回 / 時と GET 600〜900 回 / 時（head が変わらないとき。head が変わると通常の同期の読み取りが加わる）。1 tick で読む候補は 1 本のクエリで最大 5 行（1 round の件数）で、primary の上限で止まっている installation はそのクエリから除くので、他の poll を待たせない。App を所有するアカウント（個人または組織）が、GitHub との規約（多くは Terms of Service §H と Acceptable Use Policies）の当事者として、この利用に責任を負う。用に足りる最も長い間隔を選ぶ。他の組織が App を入れているなら、poll を入れることをその OWNER / ADMIN に伝えるのが望ましい |

- **`GITHUB_APP_PRIVATE_KEY_FILE` は `.env` に書かない**（Docker Compose では `GITHUB_APP_PRIVATE_KEY_HOST_FILE` を `.env` に書く。[GitHub を接続する](../github-app.ja.md)）。worker を起動する shell か unit の環境（systemd の `Environment=` / `EnvironmentFile=` など）で渡す。dev の web と worker は同じ `.env` を読むので、`.env` に書くと web も読んでしまい、次の理由で起動しない。
- **web（`server.ts`）は `GITHUB_APP_PRIVATE_KEY_FILE` が設定されていると起動しない。** web の環境（`.env` を web と worker で共有している場合も含む）に鍵の path を入れない。worker だけの環境に置く。
- **鍵のファイルは group・other が読めると worker が拒否する。** `chmod 600` にし、置き場所のディレクトリも他の利用者が読めない権限にする。
- **worker は `GITHUB_APP_ID` が必須**。無いと App の JWT を作れず、同期は動かない。
- 値を画面・ログ・PR・Issue に出さない。確認は「定義されているか」と形式だけ（`grep -c` など）。
- **web の設定（`GITHUB_APP_SLUG` / `CLIENT_ID` / `CLIENT_SECRET` / `WEBHOOK_SECRET`）と同期の flag（`GITHUB_APP_SYNC_ENABLED`。worker と web に同じ値）は一緒に入れる。** web だけ入れると導入はできるが同期されず、worker だけ入れると webhook を受けられない。worker で on でも web で off なら、repo の一覧の手動の取り直しは断られる（409 `SYNC_STOPPED`）。
- slug か OAuth の client（`GITHUB_APP_SLUG`・`CLIENT_ID`・`CLIENT_SECRET`）が欠けていると、`POST /api/github/install/start` は 503 `NOT_CONFIGURED` を返す。画面は「この環境では GitHub の接続が設定されていません」と出して、接続のボタンを無効にする。webhook secret だけが無い場合はここに出ず、`/api/github/webhook` だけが 503 を返す。

## 2. dev の App の登録（個人アカウントの非公開の App）

開発と確認用の App は、自分のアカウントの非公開の App として登録する。GitHub の Settings → Developer settings → GitHub Apps → New GitHub App。以下は ADR-0026 の設計に基づく値で、GitHub の画面の項目名と callback に付く値は、spike で dev の App を使って確かめた（ADR §9）。違いが見つかったらこの表を直す。

| 項目                                                   | 値                                                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| GitHub App name                                        | GitHub 全体で一意。slug がここから決まる（`GITHUB_APP_SLUG` に入れる）                                        |
| Homepage URL                                           | dev の web の URL                                                                                             |
| Callback URL                                           | `<web の origin>/api/github/install/callback`                                                                 |
| Request user authorization (OAuth) during installation | **on**（callback に `code` と `state` が付く）                                                                |
| Expire user authorization tokens                       | on                                                                                                            |
| Setup URL                                              | 空（上の OAuth を on にすると使われない）                                                                     |
| Webhook → Active                                       | on                                                                                                            |
| Webhook URL                                            | `<web の origin>/api/github/webhook`（GitHub から届く URL にする。dev の LAN の外なら tunnel）                |
| Webhook secret                                         | `openssl rand -hex 32` の値。`GITHUB_APP_WEBHOOK_SECRET` に同じ値を入れる                                     |
| Repository permissions                                 | **Metadata: Read-only、Contents: Read-only。ほかは足さない**（Workflows・Actions・Secrets も取らない）        |
| Organization permissions                               | **Members: Read-only だけ**（接続する本人の role の確認のため。Ceviora は member の一覧を取得も保存もしない） |
| Subscribe to events                                    | **Push** だけ（installation 系は権限を足さずに届く）                                                          |
| Where can this GitHub App be installed?                | Only on this account                                                                                          |

登録の後:

1. App の id（`GITHUB_APP_ID`）、Client ID、Client secret を控える。Client secret は「Generate a new client secret」で作る。
2. 「Generate a private key」で PEM をダウンロードし、repo の外のディレクトリに置く（例: `~/.config/ceviora/github-app.pem`）。`chmod 600`。**worker の環境だけ**に `GITHUB_APP_PRIVATE_KEY_FILE` を設定する。ダウンロードしたファイルを repo や `.env` に入れない。
3. web の設定と worker の flag を一緒に入れ、web と worker を再起動する。
4. 確認: `/dashboard/settings/github` を開く（`NOT_CONFIGURED` の表示が出ない）→「GitHub を接続」→ GitHub で repo を選ぶ → 接続の画面に戻り、account の login が出る → 数分後に repo の同期の状態が「照合済み」などに変わる。

### 確認用の組織が所有する非公開の App（spike の Organization の項目。済み 2026-12-04、記録は ADR-0026 §2 / §9）

ADR-0026 §9 の spike は、組織の admin かどうかの確認（`GET /user/memberships/orgs/{org}` を App の user token で呼ぶ）を含んでいた。Members: Read-only を足せば呼べる（2026-12-04）。個人の App だけでは確かめられないので、**確認用の組織が所有する非公開の App** をもう 1 つ登録する。

1. 確認用の組織を GitHub に作る（本番の組織や顧客の組織を使わない）。組織の Settings → Developer settings → GitHub Apps → New GitHub App。
2. 上の表と同じ権限・event・Callback URL・Webhook で登録する。Where can this GitHub App be installed? は Only on this account。名前は個人の App と別にする（GitHub 全体で一意）。
3. この App の id・Client ID・Client secret・秘密鍵・Webhook secret は、**個人の App の値と取り違えない**。dev の環境には 1 度に 1 つの App の値だけを入れる（上の「App を作り直すとき」と同じ理由で、混ぜると動かない）。切り替えるときは web と worker を一緒に再起動する。
4. 確かめる: 組織の admin で導入できる、組織の member だけの user では結び付かない（`not-authorized`）、`approval-requested` の戻り先。

### App を公開し、組織に導入する

1. App の所有者以外の account に入れてもらうときは、App を公開にする（App の設定 → Advanced →「Make public」。名前と公開の要件は先に LCC が確かめる。ADR-0026 §1）。非公開の App は、所有者の account にしか入れられない。公開の前に ADR-0026 §9 の条件を満たす: ユーザー認可だけの経路で、開始に account を名指しする（未実装。今は、導入が複数あると `multiple-installations` で止まる）、App の JWT の署名を鍵のファイルから KMS / Vault に移す（これも未実装。ADR-0026 §5）、ADR-0026（「影響と rollback」）の法的な前提を整える。**このうち 2 つは未実装なので、今の版では App を公開にしない。**
2. 組織の Owner（member ではなく）が導入する: Ceviora に team の OWNER / ADMIN で入り、「GitHub を接続」を押し、GitHub の画面で組織を選ぶ。member が依頼しただけのときは `approval-requested` になり、承認の後に Owner が「GitHub に導入済みの account を接続」で接続する。
3. **App に権限を足したとき**（例: Members: Read-only）、先に既存の顧客へ、何を足すか・なぜか・member の一覧は読まないことを知らせる。GitHub は、既存の installation の Owner が新しい権限を承認するまで、旧い権限のままにする（メールと、installation の設定の画面の通知）。承認までは、その組織の接続は `not-authorized`（GitHub が membership の確認を拒否する）になり、文言が Members の権限の不足を伝える。組織の Owner に、GitHub で installation の設定を開き新しい権限を承認してもらい（dev の App では「Accept new permissions」と表示された）、「GitHub に導入済みの account を接続」を押してもらう。結び付け済みの接続は、承認しなくても同期が続く（worker の installation token は metadata と contents だけ）。
4. 組織の `not-authorized` は、本人がその組織の有効な Owner でない、または GitHub が membership を拒否した（組織が SAML SSO を求め、本人に SSO の認可が無い、組織が App を block した）ことを示す。先に SSO の認証を済ませてもらう。原因は、web の log の `GitHub install refused` を `userId` で探す。`reason` は none / role / state / org-mismatch / account のどれかで、`membersPermission=false` は、Owner が新しい権限を承認していないことを示す。

## 3. 結果の見方（接続の画面）

- 接続の直後は「repo の一覧を取得しています」。worker が 1 分ごとに印を拾うので、数分かかる。画面は 15 秒ごとに最大 20 回だけ再読み込みする（その後は「更新」）。
- 同期の状態（`github_repositories.syncStatus`）: `pending`（未検査）/ `ok`（照合済み）/ `no-lockfile` / `unsupported-lockfile` / `too-large` / `not-found` / `forbidden` / `error`。`ok` 以外と未知の値を「問題なし」と表示しない。`ok` も「事案が無い」ではなく「照合できた」という意味。
- `not-found` が続く: repo の削除・改名・移管、または App の権限の変更。`forbidden` が続く: GitHub の画面で App に repo を渡し直す。
- GitHub で repo を足したのに出ないとき（webhook が届かない環境、配送の失敗）: OWNER / ADMIN が接続の画面の「GitHub から repo の一覧を取り直す」を押す。1 分ほどで worker が一覧を取る。同じ接続への依頼は 10 分に 1 回まで。押されることが多いなら（metric `ceviora_github_app_list_requests_total{outcome}` が増える）、GitHub の App の画面（Advanced → Recent Deliveries）で webhook の配送を確かめる。一覧の取得を待っている installation の最も古い印の経過は `ceviora_github_app_installation_list_oldest_mark_age_seconds` で、15 分を超えた状態が 10 分続くと `CevioraGithubAppSyncBehind` が出る。push の取りこぼしはこのボタンでは直らない（日次で読み直す。`GITHUB_APP_POLL_INTERVAL_MS` を設定していればもっと早い）。
- 一覧の取得が 10 分を超えて終わらないと、画面は「時間がかかっています。運用者に連絡してください」と出す。worker が動いているか（`GITHUB_APP_SYNC_ENABLED`、`GITHUB_APP_ID`、鍵のファイルの権限）と worker のログを確かめる。
- 有効な repo が 50 件に達すると、画面が「上限の 50 件に達しています」と出す。これより多く選んでいる場合、残りは project にならず照合していない。GitHub の画面で選ぶ repo を絞るよう利用者に案内する。
- 導入の後の戻り先は `?github_install=<結果>&team=<team の id>&installation=<Ceviora の installation の id>`。画面は `team` でその team を開き、`installation` の行があるときだけ account の login を出す。ログインの有効期限が切れたときは `session-expired` で戻る（GitHub 側の導入は済んでいる。「GitHub に導入済みの account を接続」を押す。App が入った account で「GitHub を接続」を押しても、GitHub は installation の設定の画面に移るだけで Ceviora に戻らない）。
- 「GitHub に導入済みの account を接続」は GitHub のユーザー認可だけを通り、user の token が列挙する installation が**ちょうど 1 つ**のときだけ結び付ける。複数の account（個人と組織など）に App が入っている利用者は `multiple-installations` になり、この方法では接続できない（開始で account を名指しする対応は、公開 App にする前の条件）。GitHub の認可の画面で取りやめると `cancelled`。
- App の callback URL は、App ごとに 1 つ（その環境の `/api/github/install/callback`）だけを登録する。ユーザー認可の URL は `redirect_uri` を付けず、GitHub は登録された最初の callback URL に `code` を返すため、別の環境の URL を並べると、その環境に `code` が届く。環境ごとに別の App を作る。
- project を削除した repo は有効に戻せない（画面で切り替えが無効になる）。戻す道は再導入だけ。

## 4. 鍵の入れ替え

### 秘密鍵（予定した入れ替え）

GitHub の App は複数の鍵を同時に持てる。無停止で入れ替える。

1. App の設定で新しい秘密鍵を生成して PEM を受け取り、repo の外に `chmod 600` で置く。
2. worker の `GITHUB_APP_PRIVATE_KEY_FILE` を新しいファイルに向けて再起動する。Docker Compose では、古いファイルと同じ場所に新しい鍵を置き（所有者 1001、mode 400）、`GITHUB_APP_PRIVATE_KEY_FILE` は空のまま `docker compose -f docker-compose.yml up -d --force-recreate worker` を実行する（再起動だけでは古いファイルのまま）。
3. 同期が通ることを確かめる（接続の画面の repo の「最後の試行」が進み、`error` が増えない）。
4. App の設定で旧い鍵を削除する。旧いファイルを安全に消す（`shred -u` など）。

### webhook secret

1. 新しい値を作る（`openssl rand -hex 32`）。
2. web に `GITHUB_APP_WEBHOOK_SECRET_PREVIOUS`（今の値）、`GITHUB_APP_WEBHOOK_SECRET`（新しい値）、`GITHUB_APP_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT`（今から 7 日以内の日時）を入れて再起動する。
3. App の設定の Webhook secret を新しい値に変える。
4. GitHub の「Recent Deliveries」で署名の失敗が無いことを確かめる。期限が来ると旧い secret は効かなくなるので、その前に `PREVIOUS` の 2 つを消して再起動する。

### Client secret

App の設定で新しい Client secret を作り、web の `GITHUB_APP_CLIENT_SECRET` を差し替えて再起動し、導入の流れを 1 回通してから旧い secret を削除する。

## 5. 鍵が漏れたとき

秘密鍵が漏れると、**その App のすべての installation のコードを読める**（Contents: read の範囲）。**導入した組織の member と team の一覧も、App の鍵で読める**（Members: Read-only。鍵で作れる installation token は、App が持つ権限の範囲まで）。疑いの段階で次を行う。

1. すぐに GitHub の App の設定で新しい鍵を生成し、続けて漏れた鍵を**削除**する（失効）。この順にするのは、鍵が 1 つだけのとき GitHub が削除させないため。サーバーの作業を待たない。その後で新しい鍵を worker に入れる（上の「秘密鍵」の 2〜3）。同期はその間止まる（`error`）。
2. `GITHUB_APP_SYNC_ENABLED` を worker と web の両方で `false` にして、両方を再起動してもよい（compose は app と worker を作り直す）。鍵を差し替えるまでの間、失敗の再試行を止める。worker だけ止めると、web は repo の一覧の手動の取り直しに 202 を返し続ける。
3. 漏れた期間に、その鍵で発行された installation token が使われたかを、GitHub の audit log（App の installation を持つ組織・account 側）と worker のログで調べる。installation token は 1 時間で切れ、保存していない。鍵があれば App の webhook の設定も変えられるので、App の設定で webhook の URL が自分のものかを確かめ、webhook secret も入れ替える。
4. 通知の要否を判断する（下の表）。判断は User と LCC。記録は判断の記録と PR / Issue（秘密の値は書かない）。

判断は 2 段に分ける。Ceviora が**管理者として持つデータ**（利用者のアカウント、team、audit log、GitHub の account の名前と id、接続を確かめた GitHub の利用者の id）と、**顧客のために処理するデータ**（鍵で読めた範囲。repo のコードと commit の作者の情報を含む。Ceviora が保存するのは repo の名前・private かどうか・既定の branch・正規化した依存の一覧）。**「コード本体は保存していない」では判断を終えない。鍵で読めた範囲も判断の対象にする。**

| 観点                                   | Ceviora が管理者として持つデータ                                                                                                                                   | 顧客のために処理するデータ（鍵で読める範囲）                                                                                                                                                                                                    |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| APPI（個人情報保護法）                 | 漏えい等に当たるか。第 26 条の報告（速報・確報）と本人への通知の要否。規則第 7 条第 3 号（不正の目的）に当たる漏えいは、人数を問わず報告の対象で、確報は 60 日以内 | 顧客から委託を受けて扱う場合は、**委託元（顧客）への通知**で、委託先としての報告義務は免除される（法第 26 条第 1 項ただし書）。委託元に、何が読まれうるか（repo の範囲・期間）を知らせる                                                        |
| GDPR                                   | 管理者として、監督機関へ 72 時間以内に通知（Art. 33(1)）。高いリスクがあるときは本人へ（Art. 34）                                                                  | **処理者として、顧客（管理者）へ遅滞なく通知**（Art. 33(2)）。期限は契約（データの取扱いの条項）で決める。監督機関への通知は顧客の判断                                                                                                          |
| 米国の州法                             | 利用者が米国の州にいるか。州ごとの通知の義務と期限                                                                                                                 | 顧客がデータの所有者として通知の義務を負う州が多い。Ceviora が「owns or licenses」（本人へ直接通知する）と「maintains」（owner か licensee へ通知する）のどちらに当たるかを確かめ（Cal. Civ. Code 1798.82(a)・(b)）、**外部の弁護士に確認する** |
| 契約（利用規約・データの取扱いの条項） | 通知の義務と期限                                                                                                                                                   | 通知の義務と期限                                                                                                                                                                                                                                |
| GitHub への連絡                        | 鍵の失効で足りるか、GitHub Support に連絡が要るか                                                                                                                  | 同左                                                                                                                                                                                                                                            |

- 判断は User と LCC。**実際の事案では、外部の弁護士の確認を入れる**（この表は判断の観点の一覧で、法的な助言ではない）。

- 自分の account の非公開 App なら、鍵はファイルでよい。鍵が漏れたときに届くのは、自分の account の中に限られる。ただし、App を入れたすべての repo のコード（「All repositories」を選んだときは全部）、組織なら member と team の一覧、App の webhook の設定に届く。App は必要な repo にだけ入れ、漏れたときは上の手順に従う。App を公開にする、所有者以外の account に入れる、Ceviora をほかの人にサービスとして提供する、のどれかの前には、先に署名を KMS / Vault に移す。今の版には、その実装が無い（ADR-0026 §5）。

## 6. App を作り直すとき

- **別の App の鍵では、全 installation が 404 になる。** installation の id は App ごとに付く。App を作り直す（別の App id・別の鍵にする）と、DB にある既存の `github_installations` は新しい App では存在しないので、worker の `GET /app/installations/{id}` が 404 を返す。
- worker は、**10 分の窓の中で 404 が 3 件以上あり、見つかった installation が 0 件のとき**だけ、削除を見送る（`app/lib/github-app/rate-limit.ts` の `removalAllowed`。GitHub や鍵の不具合を、uninstall と取り違えないため）。見送ったときは何も書かない。
- **installation が 1〜2 件の環境（dev や pilot の初期）では、3 件の閾値に届かず見送られない。** その状態で App を作り直すと、404 になった installation に `removedAt` が付く。同期は止まり、**30 日後に installation と、そこから作った project（snapshot・finding を含む）が消える**。3 件以上でも、書き込みの前に全件を調べるのは日次の確認だけ。手動の取り直しや、再起動の前から残っている印は 1 件ずつ処理するので、最初の 2 件の 404 には `removedAt` が付く。
- 30 日以内に、**同じ team で再導入**すれば、project を引き継げる。再導入しないと消える。作り直す前に、既存の installation と project があるかを確かめ、消えてよくないものは、先に利用者に再導入の予定を伝える。
- 作り直したら、`GITHUB_APP_ID` / `SLUG` / `CLIENT_ID` / `CLIENT_SECRET` / `WEBHOOK_SECRET` / 秘密鍵の全部を新しい App の値に揃え、web と worker を一緒に再起動する。一部だけ旧い App の値が残ると、導入の URL は新しい App、同期は旧い App、となって動かない。
- 利用者は、新しい App で接続し直す（接続の画面の「GitHub を接続」）。

## 7. 監視と alert

- `CevioraGithubAppSyncBehind`（`error` を除く最古の印が 15 分を超える）: worker が止まっているか、同期が登録されていない。worker の起動時の log（`GITHUB_APP_ID` と鍵のファイルの確認、flag）と `ceviora-worker` の状態を見る。
- log `GitHub App poll found a new head`（`GITHUB_APP_POLL_INTERVAL_MS` を設定したときだけ）: 前回の確認から head が変わっていることを poll が見つけた（lockfile を変えない push も数える）。push が知らせるはずのもの。webhook のある環境でこれが出続けるなら、webhook が届いていない。GitHub の App の画面（Advanced → Recent Deliveries）を確かめる。`GitHub App poll could not read the heads` は、同期の後の読み直しに失敗した。同期そのものは済んでいて、新しい head の log が出ないだけ。`GitHub App poll mark failed` は印を付ける段の DB のエラーで、すでにある印の同期には影響しない。
- log `GitHub App secondary rate limit keeps coming back`（error。続きが 1 回途切れるまでに 1 回）: secondary の上限が 5 回続いた（どれも前の secondary の停止が明けて 15 分以内。`app` の停止は数えない。ただし使える `retry-after` が付いた `app` は secondary にも数える）。出すのは回数と待ち（ミリ秒）だけ。worker は止まらず、最大 60 分まで伸ばした間隔で試し続ける。GitHub に要求を出しすぎているもの（poll の間隔、同時の多数の push）を探す。回数は worker のメモリにあり、再起動で戻る。`retry-after` が無く予算が空でない 403 は、先頭 4 KiB の JSON 本文の `message`（文字列）が secondary rate limit を指すときだけ secondary とみなす（本文は保存も log もしない）。それ以外は `forbidden`。予算が空（`x-ratelimit-remaining: 0`）の応答は reset まで（最大 60 分）待つ。installation token への応答ならその installation だけが待ち、ほかは止まらない（使える `retry-after` も付いていれば、App 全体はその秒数、その installation は `retry-after` と reset の長い方まで待つ）。App の JWT への応答（installation の確認・token の発行）なら App 全体が待つ。
- log `GitHub App budget is empty, every request is paused`（error。停止 1 回につき 1 回）: App 自身の予算（JWT の予算。installation の確認と token の発行）が空で、GitHub の reset（最大 60 分。使える `retry-after` が付いていれば reset と `retry-after` の長い方（60 秒以上）で、secondary が続いているときは同じ倍率で伸びる）まですべての要求が待つ。出すのは種別（`app`）と待ち（ミリ秒）だけ。worker は止まらない。App の JWT で GitHub に頻繁に問い合わせているもの（一度に多数の installation の確認、webhook の集中）と、同じ App（ID と鍵）を別の環境・別の worker が使っていないかを探す。
- `CevioraGithubAppRepositoriesFailing`（`error` / `forbidden` の repo が続く）: 接続の画面の状態と worker の log（repo の id と `reason`）。`lockfile-parse:timeout` が続く repo は lockfile が極端に大きいか遅い入力（timeout は印を消すので、次の push か日次まで読み直さない。原因を直した後に早く読み直させるなら、その repo の `syncRequestedAt` を立てる）。`forbidden` は利用者が GitHub 側で権限か repo の選択を変えた。
- `CevioraAuditLogRetentionOverdue`: audit_logs の保持の job が動いていない（flag が off、または失敗）。
- 結果の counter（`ceviora_github_app_sync_results_total`）は worker のプロセスにあり scrape されない。件数は worker の log で見る。

## 8. audit_logs の保持を on にするとき

- 初回の前に DB の backup を取る（消えた行は戻らない）。H2 の集計を取るなら、先に件数を decision に記録する。
- worker に `AUDIT_LOG_RETENTION_ENABLED=true`（通常の日数 `AUDIT_LOG_RETENTION_DAYS` 既定 90、それ以外の上限 `AUDIT_LOG_SECURITY_RETENTION_DAYS` 既定 365。範囲外は端に丸めて warn）。本番で off のままなら worker が起動時に warn を出す。
- 同じ switch で、検知やベンダーの通知を確認した人との結び付け（`acknowledgedById`）も、`AUDIT_LOG_SECURITY_RETENTION_DAYS` を過ぎると外れる。これも元に戻らない。
- 1 回の上限に当たると `truncated` の warn が出る。翌日の実行で続きを消すので、初回の数日は件数が減っていくことを確かめる。

## 9. 止めたいとき

- 同期だけ止める: `GITHUB_APP_SYNC_ENABLED=false` を worker と web の両方に入れて、両方を再起動する（compose は app と worker を作り直す）。web の導入と webhook の受信は動く。印は DB に溜まり、on に戻すと拾う。repo の一覧の手動の取り直しは 409 `SYNC_STOPPED` で断られる。worker だけ止めると、web は 202 を返し続ける。
- 導入を止める: web の `GITHUB_APP_SLUG` を外して再起動（`POST /api/github/install/start` が 503 になり、画面は「設定されていません」になる）。
- repo 単位: 接続の画面の切り替えで `enabled` を off にする（team の OWNER / ADMIN）。

## 10. 段階 2: workflow の点検とベンダーの候補（ADR-0028）

### flag

- `GITHUB_APP_WORKFLOW_SCAN_ENABLED`（既定 off。`true` だけが on）。**web と worker の両方に同じ値を入れ、一緒に再起動する。** worker は取得と点検を、web は指摘・状態・候補の表示と「有効にする」操作を、この flag で切り替える。
- off のあいだ: web は workflow の指摘・状態・候補を出さず、「点検を停止中」と出す（project の画面、接続の画面。受信箱とベンダーの画面は、team に削除されておらず点検が有効な installation があるときだけ）。`PATCH /api/github/installations/:id` で有効にする操作は 409 `WORKFLOW_SCAN_STOPPED` になる（**無効にする操作は off でも通り、接続の画面は OWNER / ADMIN に「無効にする」と、保存した指摘と手がかりが残っていることを出す**）。worker は段階 1 と同じ動きに戻る。表と列、すでにある指摘と手がかりは消えない。

### on にするとき（rollout）

順序を変えない。

1. **文言**: 接続の画面と `app/lib/i18n/messages/github.ts` の文言が ADR-0028 §7 の形になっている（GitHub のアカウント名・branch 名を含みうることも書いてある）。
2. **プライバシーポリシーと処理項目の一覧（DPA）**: 段階 2 で増える保存の項目（指摘の規則・path・job・step・行、固定されていない action の名前と参照、候補の手がかり、見送りの記録）を足した。ポリシーの置き場所と用意は ADR-0026 の「影響と rollback」を引き継ぐ。
3. **OWNER / ADMIN への案内**: すでに接続している installation の team の OWNER / ADMIN に、「有効にする」操作ができることと、取得と保存の範囲を知らせた。
4. **取り直しの費用の解消**: 段階 2 の不完全な点検の取り直し（毎回不完全な repo が push のたびに `.github` を取り直し、installation の rate limit を使い切ると段階 1 の同期まで止まる）が解消している。解消していなければ on にしない（TPA の判断 2026-11-16）。解消は不完全な点検の省略（ADR-0028 §4）による: 入力で決まる失敗と、同じ失敗が 2 回続いたものは、同じ入力・同じ版なら 20 時間は取り直さない。入力で決まらない失敗は次の起動で取り直すので、遅れは最大 44 時間弱。
5. **flag を on**: web と worker の両方に flag を入れて起動する。

- 段階 2 を on にするとき、off から on に戻すときに、SQL は要らない。lockfile の parse を省くのは、`github_repositories."lastHintLockfileSha"`（保存してある dependency の hint を作った lockfile の blob sha）が今の lockfile の sha と等しいときだけ。off の間に変わった lockfile と、旧コードが書いた行（この列が NULL）は、on にした後の最初の同期で parse し直し、そのとき hint を作る。同じ head の省略は、`lastWorkflowSeenSha`（workflow の部が最後に動いた head）が `lastSyncedSha` と等しいことも要るので、off の間に変わった `.github` は、on にした後の最初の同期で点検する。

- `WORKFLOW_SCAN_VERSION` を上げる deploy では、web を worker より先（または同時）に deploy する。ベンダーを catalog に足したときのリセットが、web の版でどの行に絞られるかが決まるため。

- on にした直後に点検させたいときは、対象の repo の `syncRequestedAt` を立てる（有効にした installation は、画面の操作が立てる）。印を立てなければ、日次の突き合わせ（03:17）が拾うまで待つ。
- 確かめる: 有効にした repo の `workflowScanStatus` が `pending` から変わる、project の画面に状態が出る、worker の log に `error` が増えない。

### rollback

1. **flag を off にして**（web と worker を再起動）点検を止める。画面は「点検を停止中」になり、段階 1 の動きに戻る。表と列、保存した指摘・手がかりは残る。
2. その後で、必要なら PR を revert する（表と列は追加だけなので、残したまま revert できる）。先に revert すると、flag を読むコードが無くなり、止める手段が画面の「無効にする」だけになる。
3. 保存した値も消すなら、下の「段階 2 を中止するとき」。
4. この PR を revert して再び適用したときは、worker を起動する前に `UPDATE github_repositories SET "lastHintLockfileSha" = NULL, "lastWorkflowSeenSha" = NULL;` を流す（revert した後のコードはこの 2 列を書かないので、値が保存してある hint と head について何も言わなくなる）。

### installation ごとの有効と無効

- 画面: 接続の画面の installation の欄の「workflow の点検」（OWNER / ADMIN だけ）。有効にする前に、取得と保存の範囲（ADR-0028 §7 の文言）を示し、確認の後に有効にする。誰が有効・無効にしたかは audit_logs（`github.workflow_scan.enable` / `github.workflow_scan.disable`、resource は `github_installation`）。
- **新しく導入した installation は、結び付けの時（`bindInstallation`）から有効**（`workflowScanEnabledAt` を入れる）。それ以前から接続している installation は、OWNER / ADMIN が有効にしたときだけ始まる（既存の接続を自動では有効にしない）。**「新しく導入」は `create` の分岐（Ceviora が知らない `githubInstallationId`）だけ。** GitHub が削除した installation を同じ `githubInstallationId` で結び付け直したときは、`workflowScanEnabledAt` の前の値を保つ（無効だったら無効のまま）。結び付けで有効にしたことは audit_logs の `github.install.bind` の `workflowScanEnabled` に残る。
- 有効にする: `workflowScanEnabledAt = now`、その installation の有効な repo に `syncRequestedAt` を立てる（worker が 1 分ごとに拾う）。
- 無効にする: 1 つの transaction で、**最初に** installation の行を UPDATE して `workflowScanEnabledAt = NULL` にし（worker はその行を `FOR SHARE` で読んでから書くので、順序が大事）、続けて repo の project の `workflow_findings` と repo の `github_repository_vendor_hints` を消し、repo を `pending`・`workflowInputSha`・`workflowScanVersion`・`lastWorkflowScanSha`・`lastWorkflowScanAt`・`lastHintLockfileSha`・`lastWorkflowSeenSha`・`workflowIncompleteInputSha`・`workflowIncompleteVersion`・`workflowIncompleteAt` を NULL に戻す（transaction は `timeout: 15_000, maxWait: 10_000`）。元に戻せない（有効にし直すと、最初の完全な点検の指摘は `baseline = true` として出る）。

### 状態の意味（`github_repositories.workflowScanStatus`。値の正は `app/lib/github-app/sync-status.ts` の `WORKFLOW_SCAN_STATUS`）

| 値             | 画面           | 意味と見方                                                                                                                                                                                                                                        |
| -------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`      | 未点検         | まだ点検していない、または点検が無効。「問題なし」ではない。有効にした直後は worker が拾うまで数分                                                                                                                                                |
| `ok`           | 点検済み       | 全ファイルを読んで点検した（指摘が無い、という保証ではない）                                                                                                                                                                                      |
| `no-workflows` | workflow なし  | `.github` が無い、または workflow と action が 1 つも無い                                                                                                                                                                                         |
| `partial`      | 一部だけ点検   | 上限・`truncated`・path の形・締め切り・parse の失敗で一部を読めなかった。指摘が無くても問題なしではない。画面は「行番号がずれうる」と書く                                                                                                        |
| `unsupported`  | 点検できません | `.github` の一覧の応答の形が不正                                                                                                                                                                                                                  |
| `error`        | 取得に失敗     | 一時的な失敗（timeout・network・5xx・rate limit・DB・スレッドの起動失敗）。印を残す失敗は 10 分後に自動でやり直す。印を残さない `error` は 10 分後には再試行されず、同じ入力・同じ版で 2 回続けば 20 時間は取り直さない。続くときは worker の log |

- DB の値が上の 6 つに無いときは、web は `error` として扱う（完全な点検として見せない）。
- `secrets-exposure` と `npmrc-token` はサーバーで動かさない規則（CLI の `ceviora-workflows` でだけ検査する）。画面に書いてある。

### 見せ方

- project の画面（GitHub App の project）: 点検の状態・すべての指摘（重さ、規則、path:line、GitHub のその行へのリンク、直し方）。リンクは `https://github.com/<fullName>/blob/<lastWorkflowScanSha>/<path>#L<line>`。
- 受信箱: `kind: 'workflow'`。high と critical、開いている、`baseline = false` だけ。Email・Slack・Socket.IO には送らない。
- ベンダーの画面の「repo から見つかった候補」: 条件は ADR-0028 §3（認可された team の installation で、削除・停止されておらず、有効にしてあり、repo が enabled で project が削除されていない）。`team_vendors`（削除されていない行）にある vendor と、見送った vendor（`max(evidenceChangedAt) <= seenEvidenceAt`）は出ない。「追加」は `POST /api/teams/:teamId/vendors`、「見送る」は `POST /api/teams/:teamId/vendor-candidates`（どちらも OWNER / ADMIN、audit_logs）。vendor を `team_vendors` から外すと、同じ transaction で見送りも記録する。

### 困ったとき

- 指摘が出ない: flag（web と worker）、installation の `workflowScanEnabledAt`、repo の `workflowScanStatus` の順に見る。`pending` のままなら worker の log。
- 「点検を停止中」と出る: web の flag が off。
- 省略中（push で取り直さない）の repo の見分け方: `SELECT id, "workflowScanStatus", "workflowIncompleteAt" FROM github_repositories WHERE "workflowIncompleteAt" IS NOT NULL;`。省略は `workflowIncompleteAt` の 20 時間後、または入力・版・visibility が変わったときに終わる。
- その repo を今すぐ取り直す: `UPDATE github_repositories SET "workflowIncompleteInputSha" = NULL, "workflowIncompleteVersion" = NULL, "workflowIncompleteAt" = NULL, "syncRequestedAt" = now() WHERE id = '<repo の id>';`
- 点検だけ止めたい: flag を off にして web と worker を再起動する。installation ごとに止めるなら、接続の画面で無効にする（指摘と手がかりが消える）。

### 保持（消えるもの）

- team が repo の同期を止めたとき（接続の画面の repo の切り替え）: その repo の project の `workflow_findings` と repo の `github_repository_vendor_hints` を同じ transaction で消し、repo の workflow の列を `pending` / NULL に戻す。
- 閉じた指摘（`resolvedAt`）: 90 日後に日次の job が消す（`purgeClosedWorkflowFindings`）。
- soft delete した project: 30 日後に日次の job が、指摘・手がかり・lockfile の指摘に加えて、照合の記録（`dependency_snapshots`・`project_ref_heads`・`component_sets`・`set_components`）を消す（`purgeDeletedProjectFindings`）。
- uninstall と GitHub で外された repo は、これまでどおり 30 日後。

### 段階 2 を中止するとき（保存した値を消す）

flag を off にしても、保存した値は残る（`subject` に社内の action の名前や個人のアカウント名・branch 名が入りうる）。中止して値も消すときは、次の順で行う。**消した行は戻らない。先に DB の backup を取るかどうかを判断し、決定を判断の記録に残す。**

1. flag を off にして、web と worker を再起動する（worker が新しく書かないようにする）。
2. **installation ごとの点検を無効にする**（接続の画面の「無効にする」、または `PATCH /api/github/installations/:id` `{"workflowScan": false}`）。これが installation の行を最初に UPDATE し、その installation の `workflow_findings`・`github_repository_vendor_hints` を消し、repo の列を戻す。画面で足りない（利用者が応答しない）ときは、運用で次の順に SQL を実行する。
   - `UPDATE github_installations SET "workflowScanEnabledAt" = NULL WHERE "workflowScanEnabledAt" IS NOT NULL;`（**最初**）
   - `DELETE FROM workflow_findings;`
   - `DELETE FROM github_repository_vendor_hints;`
   - `DELETE FROM team_vendor_dismissals;`（見送りの記録。team が見送った vendor の id と時刻）
   - `UPDATE github_repositories SET "workflowScanStatus" = 'pending', "workflowInputSha" = NULL, "workflowScanVersion" = NULL, "lastWorkflowScanSha" = NULL, "lastWorkflowScanAt" = NULL, "lastHintLockfileSha" = NULL, "lastWorkflowSeenSha" = NULL, "workflowIncompleteInputSha" = NULL, "workflowIncompleteVersion" = NULL, "workflowIncompleteAt" = NULL;`
3. **audit_logs**: `github.workflow_scan.enable` / `.disable`、`vendor.candidate.dismiss`、`github.install.bind`（`workflowScanEnabled`）の行は、誰がいつ操作したかの記録で、値（path・action の名前）は持たない。保持は audit_logs の規則（`AUDIT_LOG_RETENTION_*`。§8）に従い、中止のために消さない。消す必要があるときは LCC に確認する。
4. **backup**: 消した値は、backup の保持の期間が過ぎるまで backup に残る。期間は backup の運用の記録で確かめ、利用者に聞かれたときはその期間を答える（backup から復元したときは、手順 2 をもう一度行う）。
5. 確かめる: `SELECT count(*) FROM workflow_findings`、`github_repository_vendor_hints`、`team_vendor_dismissals` が 0。画面は「点検を停止中」で、受信箱に workflow の項目が無い。

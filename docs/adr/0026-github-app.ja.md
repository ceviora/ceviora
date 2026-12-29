[English](./0026-github-app.md) | 日本語

# ADR-0026: GitHub App を主な入口にする（段階 1: 読み取りだけで柱 1 の照合）

- 状態: 採用（2026-11-15）。方向は User 承認 2026-11-14、段階 1 の条件は User 承認 2026-11-15
- 関連: ADR-0023（柱 1）、ADR-0024（柱 2〜4）、ADR-0025（事案のカード）、以前の「GitHub App を採らない」判断（この ADR が改める）と関連する判断

## 背景

今の導入は、プロジェクトの作成 → CI のトークンの発行 → GitHub の secret と variable の登録 → 版と integrity を固定した CLI → workflow の step、と画面・GitHub・CI の 3 か所にまたがる。ベンダーは 1 つずつ登録し、柱 3・4 と事案のカードは別の CLI で動かす。User は「導入と利用のハードルが高く、利用者が簡単に使えるイメージが持てない」と判断した（2026-11-14）。

この種の製品では、「GitHub App を入れて repo を選ぶ」を入口にし、既定は読み取りだけ、書き込みは別の App に分ける形がよく使われる。

以前の判断は GitHub App を採らなかった。理由は (a) 全顧客をまたぐ鍵を Ceviora が持つこと、(b) Actions: read は log も読めること、の 2 つ。この ADR は、柱 1 の入口についてだけ、その判断を改める。(b) は段階 1 に持ち込まず、(a) は露出を最小にする。事案のカードは CLI のまま（ADR-0025 を継続）。今の CLI は「Ceviora に何も渡したくない人」の道として残す。

## 決定

### 1. App の構成と権限

| 段階          | App                        | 権限                                                                           | 購読する event | 使い道                                    |
| ------------- | -------------------------- | ------------------------------------------------------------------------------ | -------------- | ----------------------------------------- |
| 1（この ADR） | Ceviora（本体）            | Metadata: read、Contents: read、組織の権限: Members: Read-only                 | push           | 柱 1（既定の branch の root の lockfile） |
| 2（ADR-0028） | 同じ App（権限は足さない） | 同上                                                                           | 同上           | ベンダーの候補、柱 3（workflow の点検）   |
| 3（H1 の後）  | 別の opt-in の App         | Actions / Secrets / Environments / Dependabot secrets / 組織の Secrets の read | workflow_run   | 事案のカード                              |
| なし          | 書き込みの App             | —                                                                              | —              | 今は作らない。作るときは別の App          |

- 段階 3 を別の App にするのは、GitHub App の権限に「任意」が無く、本体に足すと全員の承認の画面が重くなり、既存の installation に再承認を求めるため（権限を足すと、承認まで旧い権限のまま動く）。
- **本体の App に Members: Read-only（Organization permissions）を取る。使い道は、結び付ける本人の role の確認だけ**（2026-12-04、User の決定。以前の決定の「本体は Metadata と Contents だけ」を一部改める）。理由: App の user token での `GET /user/memberships/orgs/{org}` は、この権限が無いと 403 になり、Organization を結び付けられなかった（§2、spike の結果）。範囲: 接続する本人の user token で、その 1 つの組織での本人の role と state を読むだけ。member と team の一覧は取得も保存もしない。installation token には入れない（worker の token は `metadata` / `contents` のまま）。pilot の後は本体の App に権限を足さない方針は維持する。これが最後で、これ以上は別の App にする。
- Secret scanning alerts の権限は取らない。Workflows（書き込みだけの権限）も取らない。workflow のファイルは Contents で読める。
- installation token は job ごとに作り、その repo 1 つと contents / metadata の read に絞る。members は入れない。保存しない。
- 開発と確認用の App は、非公開の App として登録する。外部の利用者が入れられるようにする前に、organization で作り直し、名前と商標、公開 App の要件をそのときに確かめる。

### 2. 導入と結び付け（認可の境界）

installation と Ceviora の team の結び付けは、最大の認可の境界になる。`installation_id` だけを信じると、他人の installation を自分の team に結び付けられる。`GET /user/installations` も根拠にしない。これが返すのは「その user が read 以上を持つ repo を 1 つでも含む installation」で、導入した本人か管理者かは分からない（組織の read だけの member が、自分の team に組織の installation を結び付けられる）。次の 3 つすべてを満たすときだけ結び付ける。

1. **Ceviora が発行した、1 回だけ使える 10 分の state**: 128 bit 以上の乱数。team と user に束縛し、DB には sha256 だけを置く（`github_install_states`）。同じ値を HttpOnly・SameSite=Lax の cookie にも置き、callback で query と一致させる（browser への束縛）。本番の cookie は `__Host-` の名前・`Path=/`・`Secure` にし、兄弟の subdomain から上書きさせない。
2. **結び付ける権限を持つ GitHub user**: 導入の後の user 認可（user-to-server の OAuth。`code` の交換は同じ state に束縛する）で得た token で確かめる。
   - account が User: `GET /user` の id が installation の account の id と一致する。
   - account が Organization: `GET /user/memberships/orgs/{org}` で role が admin、state が active。この endpoint は、App が Organization permissions の Members: Read-only を持つときだけ App の user token で呼べる（spike の結果、2026-12-04: dev の App に権限を足し、組織で installation を承認し直すと、組織が結び付いた）。認可は membership だけで決め（role が admin、state が active、組織の id の一致）、拒否（403・404、admin でない role）はすべて `not-authorized`（fail-closed）。一時的な制限の 403（`retry-after`、空の rate limit、本文が secondary limit を名指しするもの）は拒否ではなく `github-unavailable`。installation の `permissions.members` は、認可にも結果コードにも使わない（権限の不足だけの結果コードは試して取りやめた: membership の隣に 2 つ目の判定ができ、権限は 403 の原因の 1 つにすぎない）。拒否の log の診断にだけ読む。403 は、組織が SAML SSO を求めて token に SSO の認可が無いとき、組織が App を block したときにも起きる。
   - 確認の後、`DELETE /applications/{client_id}/grant` でこの App への user の認可ごと失効させる（捨てるだけでは user token が最大 8 時間、refresh token が最大 6 か月有効。Ceviora は user の認可を後で使わない）。
3. **その user が team の OWNER / ADMIN である**: 発行の時と callback の時の両方で確かめる。

callback はさらに次を守る。

- Ceviora の session を必須にし、`session.userId === state.userId` を確かめる。これは「browser の session が操作者本人のもの」が前提で、session の cookie は本番では `__Host-`（`app/api/_lib/auth/session-cookie.ts`。兄弟の subdomain から置けない）。この前提は、login CSRF の対策（`app/api/_lib/auth/same-origin.ts` の session の発行の確認）に依存する（他人の state で戻された browser を拒否する。同意の CSRF の対策）。
- state の消費は `UPDATE … SET usedAt = now() WHERE stateHash = $1 AND usedAt IS NULL AND expiresAt > now()` の 1 文で、更新が 1 件のときだけ進む。確認より先に消費し、失敗しても再利用させない。
- 既に別の team に結び付いた installation は上書きせず、結果コード（`already-connected`）で接続の画面に戻す。callback は GitHub からの画面遷移なので、JSON を返さない（session が無ければ login の画面へ 303）。
- 結び付けの前の確認の画面は置かない。検証済みの結果を request をまたいで持つと、守る範囲が広がるため。account は GitHub の画面で、team は開始の画面で利用者が選んでいる。代わりに、開始の画面に team の名前を、結果の画面に account の login を出す。誤って結び付けたときの解除は、pilot の前に画面と API を足す（「影響」の削除の手段と同じ項目）。
- callback 全体に 15 秒の期限を付ける（GitHub を直列で数回呼ぶため）。
- 組織の member による導入の申請（`setup_action=request`、`installation_id` なし）は、結果コード `approval-requested` で戻し、節目の数に区別して残す。
- **導入済みの account の接続（ユーザー認可だけ）**: `installations/new` は、App が既に入った account では installation の設定の画面に転送し、設定を変えなければ Save できず callback に戻らない（2026-11-16 に dev App で確認。state は捨てられる）。導入を GitHub で終えたのに結び付けが完了しなかった場合（帰りに session が切れた、10 分を過ぎた、組織の承認の後に owner が接続する）のため、開始に `flow: 'authorize'` を足し、`https://github.com/login/oauth/authorize?client_id=…&state=…` へ送る（`redirect_uri` は付けず、App の callback URL を使う。そのため App ごとに callback URL は 1 つ、環境ごとに別の App にする）。GitHub は `code` と `state` だけを返し、`installation_id` と `setup_action` は付けない。callback は、この 2 つが無い到着だけをこの経路として扱う（`installation_id` が無くて `setup_action` がある到着は `invalid-request`、`error=access_denied` は `cancelled`、どちらも state は消費しない）。state の hash に経路を混ぜる（authorize は `sha256('authorize:' + state)`、install は従来どおり）ので、install で発行した state はこの経路では消費できない。state・cookie・role の確認は導入と同じ。**account は、user token が列挙する installation がちょうど 1 つであることで決まる**: 1 つならそれに上の 2 の確認（User は本人、Organization は active な admin）を当て、2 つ以上なら `multiple-installations`、0 なら `installation-not-found` で、どれも結び付けない。消去法（結び付き済みを除いて残った 1 つ）では選ばない。利用者に見えない条件で account が決まり、上の「account は GitHub の画面で選んでいる」の前提が成り立たないため。複数の account から選ぶには、開始で account を名指しし state の行に持つ（schema の単独 PR）。これは公開 App にする前の条件（§9）。別の team に結び付いた installation は導入と同じく `already-connected`。開始と結び付けの audit に `flow` を残す。
- **`not-authorized` の文言**: 組織は組織の Owner が接続すること、SSO の組織は SSO の認証の後に接続することを伝える。組織では、組織の Owner が App の求める権限（Members: Read-only）を承認していないと GitHub が Owner かどうかを確かめられないので、組織の Owner が GitHub の installation の設定で新しい権限を承認してから「GitHub に導入済みの account を接続」を押すことも伝える（App の設定を変える操作は App の所有者にしかできず、入れ直しは導入済みの account では GitHub の設定の画面で止まるので、文言には書かない）。解決しないときは Ceviora の管理者に連絡するよう伝える。
- **却下した、組織の role の確かめ方**: webhook の `sender`（team ができる前に sender を持つ場所が要り、到着順にも依存する）、`GET /app/installations/{id}`（account は分かるが、誰が結び付けてよいかは分からない）、`GET /user/memberships/orgs`（App の user token で使えるか未文書・未確認で、利用者のすべての組織の membership を読むので採らない）、repo の admin 権限・GraphQL（repo の admin は組織の Owner ではなく、GraphQL も同じ scope が要る）、Organization を結び付けない（team が App を使う主な場面は組織）。
- callback の query（`code`・`state`）を log と span に残さない。処理の後に query の無い URL へ 303 で移し、`Referrer-Policy: no-referrer` を付ける。

どれかが欠けたら結び付けない（fail-closed）。組織の管理者の承認待ち（install の request）は、段階 1 では「組織の管理者が Ceviora から導入する」案内にとどめる。

GitHub の画面で選んだ repo は、worker が自動で project にする（段階 1 は 50 件まで。超えるときは、GitHub の画面で選ぶ repo を絞るよう案内する）。repo を二度選ばせない。project の名前は `owner/repo`、slug は `owner-repo` を 100 文字に詰めたもので、team の中で重なれば短い接尾辞を足す（`(teamId, slug)` の一意に当たって作成が止まらないように）。

### 3. 取得（webhook は合図、突き合わせが正）

- **web は印を書くだけ**: web は鍵を持たず、queue も呼ばない。
  - 結び付け・`installation_repositories`・unsuspend: installation の `repositoriesSyncRequestedAt` を書く。worker が installation token で repo の一覧を取り、repo の行と project を作り、repo の印を立てる。web は repo の行を作らない（payload に `default_branch` が無いため）。
  - deleted・suspend・unsuspend: これも installation の `repositoriesSyncRequestedAt` を書くだけで、web は `removedAt` / `suspendedAt` を決めない。webhook secret が漏れても、偽の deleted で 30 日後の削除（不可逆）の時計を動かせないようにするため。
  - 利用者の依頼（2026-11-18 追加）: team の OWNER / ADMIN が接続の画面の「GitHub から repo の一覧を取り直す」で `POST /api/github/installations/:id/sync` を呼ぶと、installation の `repositoriesSyncRequestedAt` を **null のときだけ** 書く（立っている印は上書きしない。取得中の印の消去と一致しなくなり、列の後ろへ回り、遅延の表示が消えるため）。回復できるのは installation の合図（`installation_repositories`・suspend・unsuspend）の欠落だけで、push の欠落は日次のまま（一覧に変化の無い repo には repo の印を立てない）。取得中の依頼はその回の一覧に吸収される。同じ installation の前回の依頼（audit）から 10 分は受け付けない（`requested: false`。script で毎分の一覧を取らせないため）。GitHub は呼ばない。suspended も受け付け（画面は依頼した接続の待ちを suspended でも追う）、removed は 409。印を立てたときだけ audit `github.repository_list.request` を残す。web の process で `GITHUB_APP_SYNC_ENABLED` が `true` でないあいだは、installation の確認（404 / 403 / removed）の後、何も書く前に 409 `SYNC_STOPPED` で断る（印も audit も無い。立っている印はそのまま）。web は自分の flag で断り、worker の状態は見ない。
  - push: 既定の branch のものだけを見る。repo の行の `syncRequestedAt` と sha を書いて 2xx を返す。sha は診断用で、worker は head を自分で読み直す。
- **installation の印の契約**: 印は種類を問わない合図。worker は印を `suspendedAt` で絞らずに拾い、まず App の JWT で `GET /app/installations/{id}` を呼んで `removedAt` / `suspendedAt` を反映し、有効なときだけ repo の一覧を取る。確かめられなければ印を残し、順番を後ろに回す（失敗し続ける installation が先頭を塞がない）。
- **webhook の検証**:
  - `X-Hub-Signature-256` だけを受け付ける（sha1 は拒否）。
  - `X-GitHub-Delivery` で重複を除く。
  - push は、結び付いて有効な installation のもので、`repository.id` がその installation の行にあり、`ref === refs/heads/<defaultBranch>`、`after` が 40 桁または 64 桁の 16 進のときだけ印を書く。
  - `installation.deleted` / `suspend` は合図として扱い、worker が App の JWT で `GET /app/installations/{id}` を呼んで確かめてから反映する。
  - payload は保存しない（commit の作者・メール・pusher は捨てる）。
- **worker**: 1 分ごとに印を拾い、日次で全 repo の既定の branch の head を突き合わせる。webhook の欠落や GitHub の障害は、日次の突き合わせが補う。統合レート制限（`UNIFIED_RATE_LIMITING` が on）自体が想定外の例外で失敗したときは、webhook は通さずに 503 + `Retry-After` を返す（fail closed）。GitHub は自動では再送しないので、その間の push や installation の削除は日次の突き合わせが最大 1 日遅れて反映する。印は repo・installation ごとの advisory lock（`pg_try_advisory_xact_lock(namespace, hashtext(id))`、`app/lib/database/advisory-lock.ts`）で拾う。並列の worker が同じ行を二重に同期しないため。行ロックを同期のあいだ持つと web の push の書き込みが待たされるので、行ロックは使わない。lock を持つ transaction は keepalive だけを流し、GitHub の取得と照合の間に idle な transaction を持たない（`idle_in_transaction_session_timeout` で切られないため）。書き込みは短い transaction に分ける。worker は専用の DB の pool を使う。印は、拾った値と今の値が一致するときだけ消す（同期中に来た push を失わない）。`lastSyncedAt` は最後の試行で、成否は `syncStatus` に書く。
- **webhook が届かない環境のための任意の poll（2026-12-04 追加）**: `GITHUB_APP_POLL_INTERVAL_MS`（60000〜86400000。未設定は off、受け付けない値は警告を 1 回出して off）を設定すると、tick ごとに、待っている印（push・日次）の後で、状態が `ok` / `no-lockfile`（または、root のファイル名だけで判定し lockfile の sha が無い `unsupported-lockfile`。tree を足して同じ 4 回。読んだうえで理解できなかったものは sha が残り、印を付けない）で印が無く、前回の確認が間隔（tick が 1 分ごとなので 30 秒を引く）より古い repo に、古い順に最大 5 件、1 tick の 20 件の空きにだけ印を付ける。書くのは `syncRequestedAt` だけ（`requestedSha` は書かない）で、GitHub も token も呼ばない。続く同期が head を問い合わせ、head が同じなら `ok` は 3 回、`no-lockfile` と workflow の点検が最新でない `ok` は tree を足して 4 回（blob は読まない）で終わる。ほかの状態の repo と limit で止まった installation は印を付けない（失敗を毎分やり直さない）。push の印の場所を奪わない。repo が R 個なら、各 repo は約 `ceil(R/5)` 分ごと（間隔のほうが長ければその間隔）に確認される。webhook が届く環境では要求が増えるだけなので既定は off。読むのは worker で、web は読まない。
- **拾う順と再試行**:
  - push の印（`requestedSha` あり）を先に拾い、installation ごとに 5 件を先に配ってから、1 tick 20 件まで埋める。
  - 印を残すのは一時的な失敗（timeout・network・GitHub の 5xx・rate limit・DB の timeout・照合の記録の失敗・鍵の読み込み・90 秒の締め切りの超過。lockfile の parse の timeout は除く（§7））だけ。その repo は 10 分拾わない（新しい push は待たない）。それ以外の失敗は印を消し、日次に任せる。installation の確認の失敗は 5 分待たせる。
  - 照合の記録に失敗したら `ok` にせず、前回の lockfile の blob sha を残す（次の同期で照合し直す）。
  - rate limit を受けたら primary はその installation を `retry-after`（無ければ `x-ratelimit-reset`）まで、secondary は全体を `retry-after` まで止め（`x-ratelimit-reset` は待ちに使わない）、日次の突き合わせも打ち切る。予算が残る secondary で `retry-after` が使えない（無い・空・0・数でない）ときは 60 秒待つ。予算が空（`x-ratelimit-remaining: 0`）なら reset まで（上限 60 分）待ち、止める範囲は予算の持ち主による。installation token の予算はその installation のものなので、その installation だけを止めてほかは止めない。App の JWT（installation の確認と token の発行）の予算は App のものなので、App 全体を止める。`retry-after` が送られたが使えないときは、待ちは 60 秒以上になる。使える `retry-after` と空の予算が同時に来たときは GitHub の 2 つの規則の両方に従い、App 全体は `retry-after` の秒数、その installation は `retry-after` と reset の長い方まで待つ（予算が App のものである App の JWT では、App 全体が 2 つの長い方（60 秒以上）まで待ち、その停止は下の secondary の連続にも数える）。`retry-after` も空の予算も無い 403 は、本文の message（その応答だけ先頭 4 KiB を読み、保存も log もしない）が secondary rate limit を指すときに secondary とする。secondary が続くときは待ちを伸ばす（前の secondary の停止が明けて 15 分以内に来た 2 回目から（`app` の停止は数えない。ただし使える `retry-after` が付いた `app` は secondary にも数える）。印を付けた repo の 10 分後の再試行を数えるため。GitHub の指定より長ければ 60 秒 × 2^(n−1)、上限 60 分）。worker は永久には止まらず、上限の間隔で試し続ける。要求ごとの再試行の loop は無く、試行は毎回、改めて予定された同期（印・1 分の拾い上げ・日次）で、並列は 2 なので、上限では 1 時間に 1 round までになる。5 回続いたら alert の代わりに error の log を 1 回出す。
  - 1 回の run で、installation の確認が 3 件以上 404 になり、見つかった installation が 0 件なら、削除と判定しない（別の App の鍵や id で動かしたときに全件を削除扱いにしないため）。
- **日次の順序**: team が削除された installation の削除扱い → installation の確認 → repo の印付け → 期限切れの state の削除 → 30 日後の削除 → 一覧から外れた repo の削除。
- **取得の境界**（段階 2 で `.github` の下の一覧と workflow・action のファイルが加わる。ADR-0028 §1）:
  - 取得するのは repo の情報（既定の branch の名前）、既定の branch の ref（commit の sha）、root の tree、root の lockfile 1 つ（10 節の 6 つのファイルのどれか）だけ。commit の作者・メールアドレスを返す API（`commits` など）は使わない。path は許可リストで固定し、テストで固める。
  - 取得先は `https://api.github.com` の固定で、redirect は追わない。path は名前ではなく id で組む（`/repositories/{id}/…`。rename と transfer で 301 にならない）。branch の名前は ref の取得の 1 回だけ path に入れ、検査（契約の ref の形に合わなければ GitHub を呼ばずに失敗）してから encode する。tree 以降は commit の sha で呼ぶ。
  - 応答に含まれる URL（`download_url`・`git_url` など）は取得しない。lockfile は大きさにかかわらず tree の blob sha で `git/blobs/{sha}`（raw）から取る（tree と必ず一致し、経路が 1 本になる）。上限は 10 MiB、`pnpm-lock.yaml` と `yarn.lock` の 1 行は 16 KiB まで（CLI には 1 行の上限が無い）。
  - 取得の byte に上限を付け、`readLimitedResponse` を使う。web の取得（`github.com/login/oauth/access_token` と user token の確認）も同じ固定の取得先に含める。
- lockfile の blob sha が前回と同じなら照合をしない。ただし `project_ref_heads.lastSeenAt` は更新する。再照合（`app/lib/supply-chain/rematch.ts`）は `lastSeenAt` が 30 日以内の head しか見ないので、lockfile が変わらない静かな repo でも、後から出た advisory を見逃さないため。
- 段階 1 の範囲は、既定の branch・root の pnpm-lock / package-lock だけ。サブディレクトリ・PR の ref は後（`yarn.lock` は ADR-0033）。
- flag `GITHUB_APP_SYNC_ENABLED` は既定 off。

### 4. データ

| 扱い                                                                  | もの                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 捨てる（メモリだけ。DB・Redis・job の data・log・エラー文に入れない） | lockfile の原文、tree の一覧、installation token、user token、webhook の payload                                                                                                                                                                                                                                                                                                                                                                              |
| 保存する                                                              | installation（GitHub の id、account の id / login / 種別、repo の選び方、権限、停止・削除の時刻、結び付けた user）、repo（GitHub の id、full name、private、既定の branch、有効か、最後の sha、lockfile の blob sha、root にある既知の lockfile の名前（固定の表の値だけ）、同期の状態コード）、既存の正規化した表（`dependency_snapshots.submitterSubject = github-app:<githubInstallationId>:<githubRepositoryId>`。GitHub の数値の id で、名前は入れない） |
| 読まない                                                              | `.npmrc`（token を含みうる）、lockfile 以外のファイル（段階 2 の例外は ADR-0028 §1。保存するものは ADR-0028 §3）、log、secret                                                                                                                                                                                                                                                                                                                                 |

- `.npmrc` と `.yarnrc.yml` を読まないので、pnpm の lockfile と、同じく registry を記録しない yarn 3・4 の `yarn.lock`（ADR-0033）では、社内の package の名前（private registry のもの）が照合の記録に保存されうる。pnpm の分は、User が明示のうえで受け入れた（2026-11-15）。yarn 3・4 の `yarn.lock` の分も、同じく受け入れた（2026-12-26）。接続の画面とこの ADR に書く。除外する scope の設定は続きの PR にする。
- **team をまたがない**: repo の行は installation ごとに一意（`@@unique([installationId, githubRepositoryId])`）。reinstall では新しい行を作り、project の引き継ぎは同じ team の中だけにする。worker は同期の前と、照合の書き込みの transaction の先頭で、project が削除されていないことと `project.teamId === installation.teamId` を確かめ、外れたら書かない。
- **状態**: installation の状態は時刻の列から導く（`removedAt` があれば削除、`suspendedAt` があれば停止、どちらも無ければ有効）。GitHub から来る値（account の種別、repo の選び方、同期の状態コード）は、書き込みの時に Zod の閉じた値で検証する。`permissions` は既知の key だけを保存し、表示と診断にだけ使う（認可の判定には使わない）。
- **GitHub で外された repo**: 一覧を全件読めたとき（50 件以下）、一覧に無い repo を `enabled=false`・`not-found` にし、uninstall と同じく 30 日後に project ごと消す（外した時刻は専用の列が無いので、行の `updatedAt` で代用する）。上限の 50 件は有効な行だけで数える。
- **uninstall（`installation.deleted`）**: 同期をすぐ止め、repo の行の `projectId` を外さずに `enabled=false` にする。30 日後に次を消す。
  - installation と repo の行。
  - その installation から作った project（snapshot・component set・head・finding も cascade で消える）。repo の名前を元にした project の名前と、社内の package の名前を残さないため。
  - 残したい利用者は、30 日以内に再導入すれば同じ team の project を引き継げる。どこまで残すかを変えるときは User に確認する。
- **suspend**: 同期を止め、行は残す。
- **削除と停止の連動**: project を削除（soft delete）したら、その repo を `enabled=false` にする。project を消した repo は有効に戻せない（409）。戻す道は、段階 1 では再導入だけ。team が削除・無効なら同期せず、team の削除も uninstall と同じく 30 日の削除の起点にする。Ceviora の利用者を削除する経路を作るときに、`boundGithubUserId` も null にする（今は削除の経路が無い）。team の削除の画面では、GitHub 側の uninstall を案内する。30 日後に repo の行が消えた project は入口なしになり、CI のトークンを発行できる。
- 使い終わった state は、worker の日次の job が期限の後に削除する。
- ADR-0023 §2（生の lockfile を受け取らない）の例外: App の経路では、サーバーが lockfile を一時的に読む。原文は保存しない。

### 5. 秘密と境界

- **置き場所**: 鍵を持たない web の部品は `app/lib/github/`、鍵に触れる worker の部品（App の JWT・installation token・同期）は `app/lib/github-app/` に分ける。`app/api/**`・`app/lib/github/**`・`server.ts` から `app/lib/github-app/**` を import しないことを境界のテストで固める（例外は、web と worker の両方が使う純粋な module（同期の状態コード、有効な installation の条件）だけ）。
- `GITHUB_APP_ID` は worker の必須の設定（JWT の `iss`）。worker は起動時に App の id と鍵のファイルを確かめ、無ければ error を 1 回出して同期を登録しない。web（`server.ts`）は `GITHUB_APP_PRIVATE_KEY_FILE` が設定されていれば起動しない。鍵のファイルは group・other が読めると拒否する。
- **App の秘密鍵は worker のプロセスだけが持つ**（`GITHUB_APP_PRIVATE_KEY_FILE`）。web（`server.ts`）が持つのは webhook secret と OAuth の client secret だけ。App の JWT の署名は 1 つの module に閉じ、KMS に差し替えられる形にする。
- 鍵はファイルで始め、入れ替えの手順を runbook に書く。KMS / Vault での署名には日付を置かず、条件にする。次のどれかの前に、先に済ませる: App を公開にする、所有者以外の account に入れる、Ceviora を外部の利用者にサービスとして提供する（User 承認 2026-11-15。危険は時間ではなくこれらの出来事で生じるので、2026-12-24 に日付をやめた）。同じ出来事の前には、ユーザー認可だけの経路で、開始に account を名指しすることも要る（今は、導入が複数あると `multiple-installations` で止まり、何も結び付けない）。
- 鍵が漏れると全 installation のコードが読める。runbook に、漏えいの時の手順（GitHub の画面で App の鍵を失効して再発行する）と、APPI 第26条・GDPR Art.33/34・契約上の通知の要否を判断する表を書く。
- webhook は raw body の HMAC-SHA256 を定数時間で比較し、検証の前に JSON を parse しない。body は 5 MiB までで、`Content-Length` で先に判定し、レート制限をかける。secret は新旧 2 本を受け付け（入れ替えのため）、旧い方には失効日を付ける。認証の無い route として、`route-auth-inventory` の許可リストに理由付きで足す。
- GitHub の id は `BigInt` で持つ（2^31 を超える）。job の data・API の応答・audit の `details` に渡すときは境界で文字列にする（`JSON.stringify` は `bigint` で例外を投げる）。
- log のマスクに GitHub の token の形（`gh[pousr]_…`、`github_pat_…`）と PEM を足す。

### 6. 既存との関係

- `/api/ci/check`・CI のトークン・契約 v1・CLI は変えない。**build を止められるのは CLI の経路だけ**。App の経路は、push の後の検知と、後から出た advisory の通知を受け持つ。
- App の照合は、既存の `runCheck`（`app/lib/supply-chain/check-service.ts`）を worker から呼ぶ。照合（`match.ts`）は 1 本のまま。`CheckContext` の送信者を「CI のトークン」と「github-app」の union にし、github-app では「不審な送信」の検知を外す（盗まれた token の対策なので）。
- **1 project は 1 つの入口**。repo に結び付いた project には CI のトークンを発行しない（409。`issueToken` が project の行を lock する transaction の中で確かめる）。両方を使う人は project が 2 つになる（同じ finding が 2 行出る。段階 1 では受け入れ、統合は後）。
- lockfile の parser は `cli/lib/lockfile.mjs` を動かさず、薄い wrapper 経由で共有する。CLI とサーバーで同じ結果になることをテストで固める。
- 柱 4（秘密の検査）は CLI のまま。サーバーで走らせると秘密の値を受け取ることになる。GitHub の secret scanning と push protection を案内する。
- 事案のカードはサーバーで作らない（ADR-0025 §1 を継続）。段階 3 で作るときは `buildCard` と `replay-workflow` を共有し、収集だけをサーバー用に書く。

### 7. 容量と SLO

- 1 回の同期は API 5 回（token・repo・ref・tree・blob）。head が同じなら 3 回、lockfile の blob sha が同じなら 4 回。installation の一覧は 3 回（確認・token・一覧）、日次の確認は installation ごとに 1 回。worker の並列は 2、installation ごとに上限を置き、初回の大量導入は絞る。API の pool とは別のプロセスなので、API の P95 120 ms に影響しない。最小権限のため、token は同期ごとに 1 repo に絞って発行し、cache しない（GitHub App の best practices の cache の勧めとの差は意図的）。
- 目標: 結び付けや push から受信箱に出るまで 5 分以内（webhook が届く環境）。届かない環境では日次（`GITHUB_APP_POLL_INTERVAL_MS` を設定したときは、`ok` / `no-lockfile` の repo と、名前だけで判定した `unsupported-lockfile` の repo は約間隔ごと、repo が R 個で `ceil(R/5)` 分のほうが長ければその分ごと）。
- 同期の失敗は repo ごとの状態コード（`github_repositories.syncStatus`）で見せ、「未検査」を「問題なし」と表示しない。
- **lockfile の parse の隔離**: parse は `node:worker_threads` の別スレッドで行う（10 秒の timeout、heap 192 MB、env を渡さない、結果の形を Zod で検証）。並列 2 ×（192 + 32）MB + 本体がコンテナの上限（1G）に収まる。スレッドの起動失敗は `error`（印を残し 10 分後に再試行）。timeout は `error` にして印を消し、次の push か日次の突き合わせで読み直す（10 分ごとには再試行しない。表示は「取得に失敗」、alert `CevioraGithubAppRepositoriesFailing` の対象。log は `lockfile-parse:timeout`）。入力が原因の失敗（形が不正・heap の超過・不正な応答）は `unsupported-lockfile`（表示は「lockfile を読めません」）。build の後は `dist/lockfile-parse-thread.js` が `dist/worker.js` と同じ場所に要る。
- **観測**: gauge（待ちの件数、`error` を除く最古の印の経過、`syncStatus` ごとの件数、audit_logs の期限を過ぎた行のうち、自分の期限から最も日数の経った行の、期限からの日数）は web の `/api/metrics`（scrape token か ADMIN）が scrape のたびに DB から算出する。worker は App の鍵を持つので listener を足さない。結果の counter は worker のプロセスに残り、scrape されない。alert は `CevioraGithubAppSyncBehind`・`CevioraGithubAppRepositoriesFailing`・`CevioraAuditLogRetentionOverdue`。

### 8. H2 の計測（権限の画面で離脱しないか）

- 外部の解析は使わず、`audit_logs` に 5 つの節目を残す: 接続の開始、callback の到着、結び付け、初回の同期の成功、受信箱の初回表示（受信箱の API（team の findings）を、installation のある team が結び付けの後に初めて開いたとき、team ごとに 1 回）。概要とプロジェクトの画面も同じ API を読むので、どの画面からの初回でも記録する。`details` の件数は、`?projectId=` で絞った要求でも team 全体の件数にする（2026-11-18）。action の名前は `github.*` にそろえ、`app/lib/github/audit-actions.ts` に置く。受信箱の初回表示は、installation の作成が audit_logs の通常の保持の日数より新しいときだけ記録する（保持で行が消えた後に「初回」を再記録しないため）。節目の `details` には GitHub の login や repo の名前を入れない（id と件数だけ）。
- 見る値: 完了率（結び付け ÷ 開始）、開始から callback までの時間、全 repo か選択か、7 日以内の uninstall、承認待ちの件数。比べる基準は CLI の導入（project の作成から初回の check まで）。 H2 は `details.flow = 'install'` の行だけで数える（`authorize` は権限の画面を通らない再接続なので、完了率に混ぜない）。
- 反証の線: n ≥ 10 で完了率が 50% 未満（既定。変えるときは User に確認）。節目の行は audit_logs の保持（通常 90 日）で消えるので、集計は保持の窓の中で行う。n が線に届かないまま窓を外れそうなら、件数だけを decision に記録する。
- 限界: GitHub の画面の中のどこで離脱したかは取れない。段階 1 で測れるのは Contents: read の受容だけで、H2 の本文（Actions と secret の名前）は段階 3 の前に「事案のカードを自動で作る（準備中）」の意向で下見する。

### 9. 段階 1 の PR

| PR               | 分類                                    | 範囲                                                                                                                                                    |
| ---------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PR-1（この ADR） | 重要（schema、単独）+ LCC               | `github_installations` / `github_repositories` / `github_install_states` の追加（追加だけ）、ADR-0026、関連文書の追記                                   |
| PR-2A            | 重要（秘密・SSRF）+ LCC（第三者の API） | App の JWT、GitHub の client と許可リスト、同期の worker、`CheckContext` の union、マスク、parser の wrapper、同期の状態コードの正（`as const` と Zod） |
| PR-2B            | 重要（認証・認可）+ LCC                 | webhook の受信、導入の開始と callback、結び付け、repo の有効・無効の API、節目の audit                                                                  |
| PR-3             | 通常 + LCC（表示の文言）                | 接続の画面、同期の状態、受信箱の入口、E2E、runbook                                                                                                      |

- 2A と 2B は並行で進められる（受け渡しは DB の印だけ。2B は queue を呼ばない）。
- 段階 1 は H1（事案のカードの計測）を待たずに pilot に出してよい（User 承認 2026-11-15）。外部に開ける条件（KMS、下の法的な前提）は別に満たす。
- spike は PR-2 の merge の後に行う（App の登録を待たずに実装を進めるため、順序を改めた）。PR-2 は GitHub App の設定（`GITHUB_APP_*`）を入れないまま merge し、spike の結果を記録するまで、dev 以外の環境に設定を入れない。web の設定と同期の flag（`GITHUB_APP_SYNC_ENABLED`。worker と web）は一緒に入れる。公開の repo への認証なしの要求で確かめた点（2026-11-15。worker と同じ id の path、API の版 2022-11-28）: `GET /repositories/{id}` は 200。`GET /repositories/{id}/git/ref/heads/{branch}` は 200 で `object.type = commit` を返し、作者の情報を含まない。`GET /repositories/{id}/git/trees/{commit_sha}` は commit の sha を受け付けて root の tree を返す（`git/commits` を許可リストに足す必要は無い）。`GET /repositories/{id}/git/blobs/{sha}` に `Accept: application/vnd.github.raw+json` を付けると、1 MB を超える lockfile（1.38 MB の `pnpm-lock.yaml`）も `text/plain` で全バイト返り、redirect は無い。端から端までの統合テスト（`tests/integration/supply-chain/github-app-e2e.db.test.ts`）の fake は、この挙動に一致している。dev の App（非公開の App、1 つの repo だけを選んで導入）で確かめた点（2026-11-16）: 権限の画面の文言は「Read access to code and metadata」（Contents: read は「コードの読み取り」と表示される。§10 のとおり）。「Request user authorization (OAuth) during installation」を ON にすると、導入の後に callback に `code`・`state`・`installation_id` がそろって戻り、state の往復・code の交換・`GET /user`・`GET /user/installations`（個人の account の id の一致）・grant の失効が通って結び付いた。worker は App の JWT で installation を確かめ、`repository_ids` と `permissions` で絞った installation token で repo の一覧・repo・ref・commit の sha の tree・raw の blob を取り、隔離した parse と照合まで通した（`syncStatus = ok`、H2 の 5 つの節目がすべて audit に残った）。GitHub の新しい画面では、秘密鍵と client secret は「General」ではなく「Credentials」の項（Key pairs・Client secrets）にある。App の JWT で作った installation token で確かめた点（2026-11-16、token は確認の後に失効させた）: `permissions: { metadata: 'read' }` に絞った token は `contents` の読み取りが 403（"Resource not accessible by integration"）、repo の情報は 200。`repository_ids` で 1 つに絞った token は、ほかの repo が 404（存在を明かさない）。導入していない repo の id を指定した token の作成は 422、App に付与されていない権限（`contents: write`）を求めた作成も 422。worker では 422 は `bad-response` → 同期の状態 `error` で、一時的な失敗として扱わない（10 分ごとの再試行は繰り返さない）。導入済みの account では `installations/new` が callback に戻らないこと（§2 の「導入済みの account の接続」）。残り（User の判断 2026-11-16）: (1) installation の webhook と redirect の到着順と、失敗した配送の再送。外部の中継を使わず、GitHub から届く環境に初めて deploy したとき、外部の利用者に開ける前に確かめる。(2) grant を失効させた後に refresh token が使えないこと。2026-12-25 に dev の App で確かめた: 失効の 204 の後、access token の `GET /user` は 401、`grant_type=refresh_token` は 200 で `error: bad_refresh_token` を返し、token は出ない。結果で §2・§3・§5 を直す。`GET /user/memberships/orgs/{org}` の項目は閉じた（2026-12-04）: App に Members: Read-only を足せば、App の user token で呼べる（§1、§2）。公開 App にする前の条件: ユーザー認可だけの経路で、開始に account を名指しする（§2。複数の account に App が入った利用者は今は `multiple-installations` になる）、App の JWT の署名を KMS / Vault に移す（§5）。
- 段階 1 の後: 除外する scope の設定、組織の管理者の承認待ち（install の request）の扱い、サブディレクトリの lockfile、同じ repo を CLI と App の両方で使うときの finding の統合。

### 10. 表示の文言

段階 2（ADR-0028 §7）で、取得するものに `.github` の下の workflow と action のファイルが加わる。下の文言は段階 2 を有効にする前に改める（LCC）。

接続の画面とプライバシーポリシーでは、次の形を使う: 「読み取りだけ（書き込みの権限なし）。選んだ repo のコードを読む権限（Contents: read）を持つが、取得するのは既定の branch の名前と最新の commit の sha、root の tree と lockfile 1 つだけ。lockfile の原文は保存しない。保存するのは repo の名前・公開か非公開か・既定の branch・正規化した依存の一覧（直接の依存かどうかと、どの直接の依存から来たかを含む。社内の package の名前を含みうる）。root にある既知の lockfile の名前（決まった一覧にある名前だけ）と、照合しなかった理由も保存する。組織では member を読む権限（Members: Read-only）も持つが、読むのは接続した本人の role と状態（active か）だけで、member の一覧は取得も保存もしない」。「コードは読まない」「何も保存しない」とは書かない（承認の画面ではコードの読み取りと表示され、権限としては選んだ repo の全ファイルを読める）。

ADR-0032 §7 と ADR-0033 から、lockfile 1 つは root の 6 つのファイル（`pnpm-lock.yaml`・`package-lock.json`・`uv.lock`・`poetry.lock`・`Cargo.lock`・`yarn.lock`）のどれかで、その ecosystem が同期されているとき（worker の `OSV_SYNC_ECOSYSTEMS`）だけ読む。開示には 6 つを書く。6 つに足す前からつながっている repository も、次の同期からそのファイルを読む。App は `.yarnrc.yml`・`.cargo/config` と `.cargo/config.toml` を読まないので、Cargo が source を置き換えている場合、`Cargo.lock` が crates.io の crate として記録した置き換え先の crate（社内の crate を含む）の名前が、crates.io の名前として照合されうる。これは上の文（「社内の package の名前を含みうる」）の範囲に入り、開示にもそう書く。

### 11. 追記: 同期が読めたはずのものを読まなかった理由（3 つの列）

段階 1 が読んだのは `pnpm-lock.yaml` と `package-lock.json` だけで、ADR-0032 §7 が `uv.lock`・`poetry.lock`・`Cargo.lock` を、ADR-0033 が `yarn.lock`（優先する順の最後）を足す。照合した lockfile の隣に別の ecosystem の lockfile がある repository（たとえば `pnpm-lock.yaml` と `Cargo.lock`）は `ok` のままでよいが、2 つ目を照合しなかったことは伝える必要がある。`github_repositories` に追加だけの列を 3 つ足し、**`syncStatus` の値は増やさない**（`tests/unit/github-app/sync-metrics.test.ts` の閉じた集合は変わらない）。

- `checkedLockfile`（null 可、64 文字まで）: 読んだ root の lockfile の名前。古いコードが書いた行や、何も読まなかったときは null。
- `uncheckedLockfiles`（文字列の配列、既定は空、要素は 64 文字まで）: root にあって照合しなかった、既知の lockfile の名前。
- `syncDetails`（文字列の配列、既定は空、要素は 32 文字まで、閉じた一覧の集合）。理由は同時に成り立つので、1 つの値ではなく集合にする。
  - `ecosystem-off`: 照合しなかった lockfile の ecosystem が同期されていないときに成り立つ。別の lockfile を照合できたときは `ok`、1 つも照合できなかったときは `unsupported-lockfile` と組む。root を読む次の同期が空にする（その書き込みは配列全体を置き換える）。
  - `ecosystem-mismatch`: lockfile が project の作られた ecosystem と違うときに成り立つ。組む `syncStatus` と空になる条件は上と同じ。
  - `match-limited`: 照合が上限で止まったときに成り立つ。`ok` と組む。もう一度照合する次の同期が消す。
  - データの古さは保存しない。読むときに ecosystem ごとの鮮度（`app/lib/supply-chain/osv-status.ts`）から導くので、保存した値が古くなることがない。

列は `app/lib/github/lockfile-detail.ts`（worker 側は同じ module を `app/lib/github-app/sync-detail.ts` の 1 行の再 export 経由で読む。web 側は `app/lib/github/**` を import でき、github-app のそれ以外は import できない） を通してだけ読み、読み手はすべて fail-closed にする。`syncDetails` の未知の要素は 1 つの `unknown` として読み、「問題なし」とは読まない。`uncheckedLockfiles` の要素で既知の名前の表に無いものは見せず、数える（`unknownCount`）。配列でない値も同じ。`checkedLockfile` は App が読める名前（`CHECKED_LOCKFILE_NAMES`）とだけ照らし、それ以外（たとえば `bun.lock`）は `unknown` として読む。照合していない lockfile を照合済みと見せないため。読み手は種類の付いた値（`none` / `known` / `unknown`）を返すので、呼び出し元は `unknown` をファイル名として出せない。照合しなかった lockfile を言えるかどうかは許可リストで決める: `checkedLockfile` のある `ok`、`no-lockfile`、`uncheckedLockfiles` の要素が 1 つ以上ある `unsupported-lockfile`（この状態では何も照合していないので、書き手は必ず 1 つ以上書く。読んだが解釈できなかった lockfile の名前も含む）。`checkedLockfile` が照合済みを意味するのは `ok` の行だけで、ほかの行では列に何があっても読み手は `none` を返す（`error` の行は前の結果の列を残す）。ほかの行は何も言わない（「無し」ではなく不明）: この列より前のコードが書いた行（列が空の `ok` と `unsupported-lockfile`）、tree を読んでいない失敗、後で足す状態。#504 より前に書かれた `no-lockfile` の行は、ほかのエコシステムの lockfile を隠していることがある。次の同期（日次か poll）で書き直される。同じ理由で、後で入る書き手の同 head・同 lockfile の skip は、null の `checkedLockfile` と一致してはならない（`lastHintLockfileSha` と同じく null は一致しない）。そのため、そうした行は 1 度だけ読み直される。

保存するものは限る。書き手は、見つけたものと既知の名前の表の積集合だけを書く（件数は表の大きさ以下）。repository にあったファイル名はそのまま書かない。書き手（P5a、ADR-0032 §7 と同時）は、読み手と共有する 1 つの既知の名前の表を使う。`app/lib/github-app/lockfile-names.ts` の `KNOWN_LOCKFILE_NAMES`（App が読む名前と、知っているが読まない名前。画面からも import できるデータの module）。App が読む名前は表 `READABLE_LOCKFILES`（名前・kind・ecosystem を、優先する順に持つ。3 つを持つ表はほかに無い）。`CHECKED_LOCKFILE_NAMES` はこれらの名前なので、読み手は表を渡す必要がなく、照合した `uv.lock` は `known` と読まれる。`LOCKFILE_NAMES`・`UNREAD_LOCKFILES`・`KNOWN_LOCKFILE_NAMES` は値を変えない（`uv.lock`・`poetry.lock`・`Cargo.lock`・`yarn.lock` は `UNREAD_LOCKFILES` にも残る。`LOCKFILE_NAMES` との重なりは意図したもので、テストが両側を固定している）。列の削除は 2 リリースの後に別の PR で行う。

書き手が書くもの。3 つの列は一緒に、3 つとも置き換えて書く。書くのは結果が `ok`・`no-lockfile`・`unsupported-lockfile` のときだけ（`sync-detail.ts` の `known` の規則）。`too-large`・`error`・throw する失敗・同 head の skip は、列を触らない。

| 結果                            | `checkedLockfile` | `uncheckedLockfiles`                                                         | `syncDetails`                                                    |
| ------------------------------- | ----------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `no-lockfile`                   | null              | 空                                                                           | 空                                                               |
| `unsupported-lockfile`          | null              | 既知の root の名前すべて。空にはしない（読んだが解釈できなかった名前も含む） | 当てはまる理由                                                   |
| `ok`                            | その名前          | ほかの既知の root の名前（表の順）                                           | 当てはまる理由。照合の応答に `limit` があれば `match-limited` も |
| 同 lockfile の skip による `ok` | その名前          | 計算し直す                                                                   | 計算し直す。`match-limited` は行から引き継ぐ                     |

理由は App が読める名前にだけ付く。`ecosystem-off`: 読める lockfile で、その ecosystem が同期されていない。`ecosystem-mismatch`: 同期されているが、project の ecosystem（head のもの。無ければ今回選んだもの）と違う。読めない形式（`bun.lock`・`go.sum`）と、同じ ecosystem の 2 つ目の lockfile は、理由なしで列に載せる。`checkedLockfile` が null の行は skip と一致しない: 同 head の skip は `checkedLockfile` が null でなく、その ecosystem が今も同期されていることを要し、同 lockfile の skip は `checkedLockfile` が今回読んだ名前と等しいことを要する。古いコードが書いた行は 1 度読み直される。同 head の skip は、行の `ecosystem-off` と `ecosystem-mismatch` が、`uncheckedLockfiles` を今の同期の対象の ecosystem と head に照らして計算した理由と等しいことも要する（ecosystem を足したときも外したときも）。違えば tree を読み、同 lockfile の skip が、blob の取得も照合もせずに列を書き直す。読み手が行の理由を返すのは `ok` と `unsupported-lockfile` だけで、ほかの状態の列は前の結果のもの。

ロールバック。(1) `OSV_SYNC_ECOSYSTEMS` を `npm` に戻し、worker を再起動する。(2) コードを戻すときは、画面の PR（P5b）を先に、次に書き手（P5a）を戻す。戻した後で `UPDATE github_repositories SET "checkedLockfile" = NULL, "uncheckedLockfiles" = '{}', "syncDetails" = '{}', "lastSyncedSha" = NULL` を実行し、再 deploy で各行が古い行として 1 度読み直されるようにする。(3) head が PyPI や crates.io の project は、古いコードでは `unsupported-lockfile` になり（隣に npm の lockfile があれば `error`）、開いた finding は残る。`lastSyncedSha` を空にすると、古いコードは次の同期で tree を読み直すので、PyPI と crates.io の行は push を待たずに `unsupported-lockfile` になる（行ごとに workflow の点検が 1 回だけ再び動く）。UPDATE は worker を止めて実行し、その後で worker を起動する。動いている同期が `lastSyncedSha` を書き戻すことがあるため。polling が有効なとき、`lastSyncedSha` を空にすると、行ごとに 1 回「GitHub App poll found a new head」の log が出る。webhook の取りこぼしではない。空にしないと、同じ head の行は次の push まで `ok` のままである（古い同 head の skip は `checkedLockfile` も同期の対象も見ないため）。

## 却下した案

- **Single file 権限で lockfile だけを読む**: push を購読できず polling になり、monorepo と workflow を読めず、後で権限を上げる再承認が要る。
- **段階 1 から Actions / Secrets を入れる**: H1 が未計測で、以前の却下理由（log が読める）をそのまま持ち込む。
- **本体の App に後から権限を足す**: 全員の承認の画面が重くなり、再承認が要る。（唯一の例外が、組織の結び付けのための Members: Read-only。§1）
- **lockfile の原文を保存する**: private registry の URL と integrity を持ち続ける。
- **App 用の照合を別に作る**: 判定が 2 本になり、決定性の保証が割れる。
- **柱 4 をサーバーで行う**: 秘密の値を受け取ることになる。
- **web が鍵を持ち、同期で照合する**: 公開側の侵害が鍵の漏えいに直結し、API の pool を使う。

## 影響と rollback

- schema は追加だけで、既存の表と契約は変えない。flag を off にすれば同期は止まる。表は残したまま revert できる。
- 捨てるもの: install の前に止める力（App の経路では止められない）、「生の lockfile を受け取らない」線（一時的に読む）、コードを読める権限を持たないという立場、monorepo と yarn の初期対応。
- User の確認が要るもの: 公開 App にするとき、外部の利用者に開けるとき（KMS の後）、H2 の反証の線を変えるとき、uninstall の後に残すデータを変えるとき、段階 3 に進むとき。
- 削除の約束は「Ceviora のデータベースから消す」の範囲で書く。in-app の通知は project と一緒に消すが、送ったメールは取り戻せない。
- 外部に開ける前の運用の条件: worker の `AUDIT_LOG_RETENTION_ENABLED=true`（audit_logs の保持。短く消してよい action は allowlist で通常 90 日、それ以外はすべて上限 365 日、無期限の行は作らない）。プライバシーポリシーの保存期間と一致させる。
- 外部に開ける（公開 App・pilot）前の法的な前提: 利用規約・プライバシーポリシー（利用目的に計測を含める）・データの取扱いの条項（処理者としての立場、秘密保持、メールの配信事業者などの委託先の開示。App の経路では project の名前が非公開の repo の名前になり、通知のメールの件名に載る）と、画面からの削除の手段を用意し、LCC が確かめる。App と GitHub の組織の名前は GitHub 全体で一意なので、取る時期を User と決める。

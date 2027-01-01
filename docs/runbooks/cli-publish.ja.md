[English](./cli-publish.md) | 日本語

# Runbook: `@ceviora/cli` を provenance 付きで npm に公開する

対象: `cli/`（bin は `ceviora-check` / `ceviora-issues` / `ceviora-workflows` / `ceviora-credentials` / `ceviora-vendors` / `ceviora-replay`）。

公開は、公開 repo の GitHub Release から、workflow `.github/workflows/publish.yml`（正典。private の repo では `oss/overlay/.github/workflows/publish.yml` が、snapshot でこの場所に入る）が行う。手元から `npm publish` しない（例外は初回の版だけ。§0 の 5。provenance は GitHub Actions の OIDC でしか付かず、長寿命の token が手元に残るため）。環境の承認は、GitHub の画面で人（release owner）が行う。

macOS や zsh を使うとき: 下のブロックにはコメントがあり、対話中の zsh はそのままでは受け付けません。先に、その端末で `setopt interactive_comments` を 1 回実行してください。

## 0. publish の前に（すべて満たすまで publish しない）

1. **公開の最終確認。** 公開の許可が出ていても、Release を作る直前にもう一度確認する。
2. **名前（scope）を確かめる。** 名前は `@ceviora/cli`（2026-12-23 に決定）。
   - `npm view @ceviora/cli` が 404 で、npm の organization `ceviora` を自分たちが作れる / 持っていること（`npm org ls ceviora`）。取れなければ名前を変える（`cli/package.json` の `name`・overlay の `cli/package.json`・README・この runbook・テストの `@ceviora/` を置換）。
   - scope の無い名前（`ceviora`・`ceviora-cli` と、`cli/package.json` の `bin` と同じ名前）は押さえない（ADR-0030 §5 の 8）。publish の前と後に、それぞれ `npm view <名前> name` が E404 であることを確かめる。package があっても publish は止めない。中身を確かめ、害のあるコードなら malware として npm に報告し、README の警告に名前を足して記録する。名前が紛らわしいだけの package は残りうる（npm は登録商標を求める）ので、そのときは警告が主な守りになる。
   - 名前は 2026-12-14 に商標のデータベースで確かめた。法的な保証ではない。名前を変えるときは調べ直す。
3. **ライセンスの著作権者。** `cli/LICENSE` とリポジトリ直下の `LICENSE` はどちらも MIT で、著作権者は `Ceviora contributors`。公開の前に、この 2 つの表記が一致していることを確かめる（年は違ってよい）。
4. **provenance の前提。** npm の provenance は公開リポジトリから、GitHub-hosted runner で出す必要がある。リポジトリが private のままなら provenance は付かず、`npm publish --provenance` は失敗する。
5. **npm 側の権限と tag の保護、初回の版。**
   - npm organization `ceviora` の **2FA を強制**し、全 maintainer が 2FA を有効にしている（`npm org ls ceviora`、`npm access list collaborators @ceviora/cli`）。maintainer は最小にする。
   - **GitHub の organization `ceviora` と npm の organization `ceviora` は、改名も削除もしない。** 「設定」タブの CI の設定例は `ceviora/ceviora` を checkout して、プロジェクトのトークンを渡して動かす。名前が空くと、それを登録した他人がトークンを受け取れる。
   - Trusted Publisher の登録（npmjs.com > package > Settings > Trusted Publisher に、公開 repo・workflow ファイル名 `publish.yml`・environment `npm-publish`）。動作を確かめた後に、package の Publishing access を **「Require two-factor authentication and disallow tokens」** にする。これで workflow の OIDC 以外に publish の経路が残らない。
   - **初回の版を出す経路。** まだ npm に無い package に Trusted Publisher は先に登録できない（2026-12-23 に受容を決定）。そのため、最初の足がかりの版 `0.0.1` を 1 つだけ、最初の push と同じ日に手で出す。2 版目は `0.1.0`。その日に workflow が落ちたら、原因を private で直して snapshot し直す。日をまたいでもよいが、`publish.yml` が作ったもの以外の tarball は出さない。「手元から `npm publish` しない」の唯一の例外。
     1. 公開 repo の release の commit で、`publish.yml` を手動で動かす（`workflow_dispatch`。build と test だけで、公開はしない）。tarball の artifact を取り、sha512 が job の summary の `integrity` と一致し、ファイルの名前が `ceviora-cli-0.0.1.tgz` であることを確かめる。
     2. その tarball だけを置いた空のディレクトリで、`npm login`（対話。2FA あり）の後に `npm publish ./<tgz> --access public --ignore-scripts --provenance=false` を実行する。最後の指定は必須: package の `publishConfig` が provenance を on にしていて、GitHub Actions の外では npm が失敗する。終わったら `npm logout`。代わりに token を使うときは、package がまだ無いので scope 単位までしか絞れない。期限を最短にし、直後に revoke する。
     3. Trusted Publisher を登録し、「token を許さない」設定にする。
     4. 2 版目は package の作成から 2 日以内に OIDC で出す（npm CLI 11.5.1 以上・Node 22.14.0 以上・`id-token: write` が要る）。それ以降は provenance が自動で付く。その後に、初回の版を `npm deprecate` する。利用の案内と release notes が名指しするのは 2 版目から。初回の版は `dist.attestations` が空で、それが正常（§3 の 2 の例外）。
   - **`cli-v*` tag を保護する。** GitHub の tag ruleset（`cli-v*`）で、作成・更新・削除ができる人を release owner に限り、force push と削除を禁止する。environment `npm-publish` は、必須のレビュアーを置き、deployment の対象を tag `cli-v*` だけにする。
6. **incidents の一覧（publish の条件）。** `cli/incidents/` の package 一覧が部分的な定義（`match.partial: true`）のものは、`ceviora-replay` のカードを未完了にする。その定義も publish する（2026-12-29 に変更。ADR-0025）。ただし、一覧が部分的な理由を `unverified` に書く（`match.partial is true: ...`。カードに表示される）。workflow の build job は、pack した tarball に理由の無い部分的な定義があれば失敗する（`scripts/check-cli-tarball.mjs`）。
7. **ローカルの確認**（worktree で）:

   ```sh
   pnpm build:cli
   pnpm exec vitest run tests/unit/cli tests/unit/scripts/check-cli-tarball.test.ts
   out="$(mktemp -d)"
   (cd cli && npm pack --pack-destination "$out" --ignore-scripts)   # ネットワークに出ない
   node scripts/check-cli-tarball.mjs "$out"/*.tgz
   ```

   `scripts/check-cli-tarball.mjs` が、許可した形のファイルだけであること（`LICENSE`・`README.md`・`package.json`・`ceviora-check.mjs`・`bin/*`・`lib/*`・`dist/ceviora-workflows.mjs`・`dist/ceviora-replay.mjs`・`dist/LICENSE.yaml`・`incidents/*.json`）、link が無いこと、`LICENSE` と `dist/LICENSE.yaml` があること、bin 6 本が起動すること、`incidents/` に部分的な定義が無いことを確かめる。ここで出たものは、止めて直す（`incidents` の部分的な定義は 6 の条件）。

   あわせて `dist/*.mjs`（第三者の依存を含む bundle）を走査し、`child_process`・HTTP client と socket の module（`http`・`https`・`http2`・`net`・`tls`・`dgram`・`dns`・`undici`）・`WebSocket`・`XMLHttpRequest` が無いこと、`process.binding` が無いこと、build の banner の 2 行以外の `createRequire` が無いこと、名前 `fetch` は `ceviora-replay.mjs` にだけ（1 件まで。TypeScript の parser で数えるので、別名・既定値の引数・property の key も数える。意図して間接に組んだ参照（`const g = globalThis; g.fetch`、`"fe" + "tch"`、banner の `require` の別名（`const q = require; q("net")`）、`require("module")._load`）は拾わない）あることを確かめる。数えには typescript が要る（test job は入れる）。`--no-fetch-count` は数えを省く（build job はこれを付ける）。`cli/README.md` の「What is sent, and what is not」と食い違えば publish しない。

8. `pnpm audit --audit-level=high` と `trivy fs --severity HIGH,CRITICAL .` が baseline から増えていない。`cli/` に実行時の依存は無い（`dependencies: {}`）。bundle に入る `yaml`（ISC）は `pnpm-lock.yaml` で固定され、`dist/LICENSE.yaml` に licence が入る。
9. **同じ事案を扱う LP の記事の監査が済んでいる。** 記事と定義は同じ事実を扱い、公開した版は差し替えられない。公開 repo へ push する前に両方を監査し、両方を直す。

## 1. 版の付け方

- SemVer。0.x の間は、仕様の変更（終了コードの意味、`--findings-out` の形、サーバーの契約 `contractVersion`）を minor、修正を patch で上げる。見逃しや、誤って安心させる答えの修正は、そのために検出が増えたり終了コードが厳しくなったりしても patch にし（範囲で指定する利用者にも届けるため）、変更履歴に書く。検査を緩める変更は minor。1.0.0 は、終了コードとサーバーの契約を凍結する判断の後。
- 版は `cli/package.json` の `version` が唯一の正典（リポジトリ直下の `package.json` のアプリの版とは独立）。公開物では overlay の `cli/package.json` が入るので、版を上げるときは `oss/overlay/cli/package.json` も同じ版にする（書き出しは、元の `cli/package.json` が変わると overlay の追随を求めて失敗する）。
- tag は `cli-v<version>`（例 `cli-v0.1.0`）。workflow は tag の版と `cli/package.json` の `version` が一致することを確かめる。同じ版を再 publish することはできない（npm は不可）。誤って出した版は `npm deprecate` で警告し、直した patch を出す。`npm unpublish` は依存する人の CI を壊すので、秘密の混入など緊急のときだけ（72 時間以内）。

## 2. 公開の流れ

1. **private の repo で版を上げる**（通常の変更として、`chore(cli): release <version>`）。同じ変更で、`oss/overlay/CHANGELOG.md` の `[Unreleased]` の項目を見出し `[<version>]`（`cli/package.json` の版。日付は書かない）に移す。その前に、`npm view @ceviora/cli version --registry=https://registry.npmjs.org/` が `scripts/cli-released.json` の最後の版と同じことを確かめる。違えば、公開の後の更新（4）を忘れている。ただし、取り下げた版（Rollback）のために違うときは足さない。`cli/README.md`（と `oss/overlay/` の写し）と `cli/docs/guide.ja.md` の、integrity の値を並べて書いていない版（`@ceviora/cli@...` と `V=`）も新しい版にする。この README は npm に出す package に入り、自分の版を案内するため。GitHub Actions の例は公開の後まで変えない（4）。上の 0 を確かめ、merge する。`0.1.0` は、`0.0.1` を npm に出した後にだけ merge する。手動で実行した workflow は `cli/package.json` の版をそのまま作るので、`0.1.0` を手で出すと、その版には provenance がずっと付かない。
2. **snapshot を公開 repo に反映する**（ADR-0030 §1。3 つの digest の一致を確かめてから push する）。
3. **公開 repo で GitHub Release を作る。** tag は `cli-v<version>`、対象は反映した commit。prerelease にしない（prerelease は publish しない）。
4. **workflow が動く。** build（最小の木で tarball を 1 回作り、`scripts/check-cli-tarball.mjs` で検査）→ test（同じ bytes を確かめ、検査し、CLI の test）→ publish。publish job は environment `npm-publish` の承認を待つ。**承認は release owner が GitHub の画面で行う。** 承認の前に、job summary の tarball と integrity を見る。
5. **公開した後の確認**（次の 3）と、**利用案内の更新**（次の 4）を行う。

workflow の流れの詳細は workflow ファイルが正典で、ここには写さない。手動の実行（`workflow_dispatch`）は build と test だけを流し、publish しない（Release の前の試運転に使う）。

**publish の前に落ちた release。** build か test が失敗したら、npm には何も出ていない。tag は動かさない（動かすと、provenance の commit と tag が食い違う）。原因を private で直し、版を上げて snapshot → 新しい tag の Release で出し直す。落ちた Release は、削除せず、注記を付けて残す。

## 3. publish した後の確認（integrity と provenance）

```sh
V=0.1.0   # the version you published: 0.0.1 the first time, then 0.1.0
npm view @ceviora/cli@$V version dist.integrity dist.tarball dist.attestations   # integrity は sha512-...
```

1. **integrity が workflow で作った tarball と同じ。** workflow の job summary に出した `integrity`（build job の出力）と、registry から **実際に落とした tarball のバイト**のハッシュを比べる（`dist.integrity` は metadata なので、それだけを比べない）:

   ```sh
   mkdir "$(mktemp -d)" && cd "$_"
   npm pack "@ceviora/cli@$V" --ignore-scripts --registry=https://registry.npmjs.org/
   echo "sha512-$(openssl dgst -sha512 -binary ./*.tgz | base64 -w0)"   # job summary の値と同じこと
   ```

   違えば deprecate して調べる。

2. **provenance。** まず **attestation が付いている**ことを明示して確かめる。`npm view @ceviora/cli@$V dist.attestations` が **空でない**（`url` と `provenance` の predicateType がある）こと。空なら provenance は付いていないので、publish の手順を止めて調べる（例外: package の初回の版を 0 の 5 のとおり手で出したときは、`dist.attestations` が空で正常。その版ではこの確認と、この項の provenance の確認を省き、2 版目から確かめる）（`npm audit signatures` は attestation が無いだけでは失敗しないため、これだけでは見落とす）。次に新しい空の directory で:

   ```sh
   mkdir "$(mktemp -d)" && cd "$_"
   npm init -y >/dev/null
   npm install --ignore-scripts @ceviora/cli@$V
   npm audit signatures        # "verified attestations" と出ること
   ```

   `npm audit signatures` は registry の署名と、attestation が **ある** package の attestation を検証する。署名や attestation の内容が不正なら失敗するが、attestation が無い package では失敗しない（「verified registry signatures」だけが出る）。出力に `verified attestations` の行があることも見る。npm のパッケージページに provenance のバッジと、source の commit・workflow へのリンクが出ること。commit が tag の commit と同じこと。

3. **中身と起動。** 1. で取った tarball に `node scripts/check-cli-tarball.mjs <tgz>` を流し、RC 0 であること（許可した形のファイルだけ・link なし・license あり・bin 6 本が起動する）。加えて `package.json` に `scripts` と `dependencies` の中身が無いこと。

## 4. 利用案内の固定（SHA / integrity）

案内では CLI を npx で動かさない（ADR-0030 §5 の 8）。

案内は **版と integrity** で固定する。`latest` や範囲（`^0.1`）を案内しない。

- 先に、公開した版と integrity を `scripts/cli-released.json` の最後に足す（すべての文書をそろえるまでテストが落ちる）。`cli/README.md` の GitHub Actions の例にある `CEVIORA_CLI_VERSION` と `CEVIORA_CLI_INTEGRITY` を、公開した版の値に更新する。例の前に、例がまだ持っていた版を名指しした文があれば（最後の項目）、同じ変更で外す（その節の、例の外の文が、例の版でも package の版でもない版を書いている間は、テストが落ちる）。integrity は **公開後に、実際に落とした tarball から計算した値**（上の 3-1: `npm pack "@ceviora/cli@<V>"` の tgz を `openssl dgst -sha512 -binary <tgz> | base64 -w0` したもの。workflow の job summary の値と同じこと）を使う。`npm view ... dist.integrity`（registry の metadata）をそのまま写さない。publish の前に推測で書かない。
- 利用者側の例は、`$RUNNER_TEMP` で `npm pack` した tgz のハッシュを `CEVIORA_CLI_INTEGRITY` と比べ、一致したときだけ、その tgz を `npm install --prefix "$RUNNER_TEMP/ceviora" --ignore-scripts` で入れる形にしてある（リポジトリ直下には入れない。`.npmrc` と `package.json` の依存を持ち込まないため）。
- README の action の SHA（`actions/checkout` など）は、利用者が自分で確認した SHA に置き換える placeholder のまま。Ceviora が SHA を保証するものではない、と案内に書く。
- 版は、`README.md`・`README.ja.md` の「試す」のコマンド（と `oss/overlay/` の写し）にもあり、公開の後に更新する。`cli/README.md` と、その日本語版の `cli/docs/guide.ja.md` には GitHub Actions の例が 2 つずつあり、ほかの版は版を上げる変更で先に直してある（2 の 1）。`git grep -nE "@ceviora/cli@[0-9]|CEVIORA_CLI_(VERSION|INTEGRITY):|V=[0-9]"` ですべて見つける。
- LP は、版・デモの出力・侵害の定義を公開済みのパッケージから取る。`scripts/cli-released.json` が main に入った後、LP を出し直す（`pnpm landing:release`）。
- 版を上げるたびに、案内の版と integrity を更新する PR を出す（Dependabot / Renovate の対象にしない: integrity の更新を人が確かめる）。
- 利用者向けの周知（リリースノート）には、版、integrity（上の形で計算した値）、provenance の確認コマンド（`npm view ... dist.attestations` と `npm audit signatures`）、変更点を書く。
- 前の版の見逃しを直した版では、3 の確認の後、release owner の承認を得て、影響する版の利用者に知らせる。影響するすべての版のリリースノートの先頭に、直した版を名指しした注意書きを置き、`npm deprecate` の文もすべての版で改める（古い文が、影響する版を案内していることがある）。主になるのは注意書き。案内で使う `npm pack` は非推奨の警告を出さない。版を上げる変更では、まだ影響する版のままの `cli/README.md` と `cli/docs/guide.ja.md` の GitHub Actions の例の前に、その版を名指しで書く。例を更新するときに外す。

## 5. 失敗したとき

| 症状                                                                                  | 対応                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `403` / scope が無い                                                                  | organization と権限を確認する。名前を変えるなら 0. の 2                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| provenance のエラー（`Unsupported GitHub Actions source repository visibility` など） | リポジトリが private。0. の 4                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 版の重複（`cannot publish over the previously published versions`）                   | 版を上げる。同じ版は出せない                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| tarball の中身が違う                                                                  | publish しない。`cli/package.json` の `files`・`tests/unit/cli/package.test.ts`・`scripts/check-cli-tarball.mjs` の `ALLOWED` を同時に直し、verify からやり直す                                                                                                                                                                                                                                                                                                                                                       |
| publish の step が出力なしで exit 1                                                   | 原因は 3 つ: checkout の root に `.npmrc` がある、`pack/` の tgz が 1 個でない、tarball の hash が build の出力と違う。`.npmrc` なら、消す前に、表の下のコマンドで token や鍵の行があるかを形だけで確かめる（値は表示しない）。あれば、まずその token を失効させ、どの commit で入ったかを確かめてから、`.npmrc` を消して release をやり直す。tgz が 1 個でないなら、build の job の artifact と、checkout（tag の tree）に `pack/` が commit されていないかを調べる。hash の違いなら publish せず、artifact を調べる |
| 誤った版・秘密が入った版を出した                                                      | まず該当の secret を失効する。`npm deprecate @ceviora/cli@<v> "<reason>"`、直した版を出す。秘密が入ったときだけ `npm unpublish`（72 時間以内）                                                                                                                                                                                                                                                                                                                                                                        |

`.npmrc` に token や鍵の行があるかの確かめ方（件数だけを出し、値は表示しない。1 以上なら失効の対象。ただし `_authToken=${NODE_AUTH_TOKEN}` のように環境変数を参照するだけの行は値を含まないので、失効は要らない。その場合も `.npmrc` は消す。すべての行が参照だけだと値を見ずに言い切れないときは、失効する）:

```sh
grep -cE '_auth|_password|^[[:space:]]*(key|cert)[[:space:]]*=' .npmrc
```

## Rollback

- Trigger: 利用者の CI が壊れる、配布物に秘密や不要なファイルが入った、integrity が合わない。
- Steps: `npm deprecate`、直した patch 版の publish、案内を前の版へ戻す PR（`scripts/cli-released.json` の最後の行、GitHub Actions の例の版と integrity、`README.md`・`README.ja.md` の版。`oss/overlay/` の写しも）。`cli/README.md` と `cli/docs/guide.ja.md` の自分の版は戻さない。`cli/package.json` の版と同じでなければならず、直した patch 版で改まる。リリースノートの先頭の注意書きか `npm deprecate` の文が取り下げた版を名指ししている版は、すべて、直した patch 版が出るまで、その版が見逃すものと手で確かめることを書いた文に改める。この PR を merge したら LP も出し直す（LP のインストールのコマンドは `scripts/cli-released.json` の最後の版を案内する）。build がその版の出力を受け付けないときは、LP の build から古い出力の読み取りを消した変更を先に戻す。dist-tag の付け替え（`npm dist-tag add @ceviora/cli@<good> latest`）で `latest` を戻せるが、案内は版で固定しているので、利用者は自分で版を上げるまで影響を受けない。
- Validation: 3 の確認を、戻した版で行う。

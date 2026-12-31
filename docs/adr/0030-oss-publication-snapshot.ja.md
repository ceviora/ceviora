[English](./0030-oss-publication-snapshot.md) | 日本語

# ADR-0030: OSS 公開は private の repo からの一方向の snapshot で行う

- 状態: **承認**（2026-11-22。提案は 2026-11-21）。方針は、今の repo の履歴は公開せず、整理したツリーから新しい repo を作ること、公開する repo は organization の下に置くこと（`ceviora/ceviora`。2026-12-23 に決定）。公開そのもの（repo の作成・push）は User が決める。
- 関連: `scripts/oss-export.sh`、`scripts/oss-verify.sh`、`oss/`

## 背景

この repo は private で、運用の仕組み（エージェント用の設定、hook、merge の gate）、内部の記録、開発の履歴を持つ。履歴には過去の資格情報や個人の識別情報が残りうる。そのまま公開すると、これらが一緒に出る。

## 決定

### 1. private が正で、公開は一方向の snapshot

- 開発・レビュー・merge は private の repo で行う。公開 repo は private の `main` のある commit の **snapshot**（履歴を持たない木）で、公開 repo の側で開発しない。公開側だけで行う変更は、外部の PR の merge だけ（§2）。
- 最初の公開は、書き出した木を `git init` した新しい repo の最初の commit にする。2 回目以降は公開 repo の clone に対して `scripts/oss-export.sh --into <clone>` を流し（`.git` 以外を置き換える）、差分を 1 commit にする。commit message には、元の commit と木の digest（書き出しの要約が出す）を書く。
- **commit の後に確かめる**: `git ls-files | wc -l` が書き出しの要約のファイル数と一致し、木の digest（`git ls-files -z | sed -z 's|^|./|' | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum`。要約と同じ求め方）が要約の digest と一致すること。**3 つの digest（書き出しの要約、`oss-verify.sh` の表の末尾、commit の後の `git ls-files` からの値）が一致する**ことを、push の前に確かめる（`scripts/lib/oss-tree-digest.sh` が要約と verify の求め方を 1 つにしている）。木自身の `.gitignore` が無視するファイルは `git add -A` で黙って commit から落ちるので、書き出し（`oss-export.sh`）と検証（`oss-verify.sh`）は、無視されるファイルが 1 つでもあれば失敗する。
- **push の前に、公開の履歴も検査する**: clone の中で `node cli/bin/ceviora-credentials.mjs --public --history` を実行し、終了コードが 0 になることを確かめる。書き出しと `oss-verify.sh` はファイルしか見ない。fingerprint を消した場合や新しい規則が公開済みの古い commit に当たる場合は、ここで検査しないと push の後の失敗で初めて気づくことになる。
- **push の後に、push した commit で、定期実行のある 2 つの workflow（Security と CodeQL）が動いたことを確かめる。** 実行が無ければ `gh workflow list --all` で状態を見る。GitHub が無効にしていたら（§7）、`gh workflow enable <ファイル名>` で有効に戻す。`security.yml` は続けて手動で 1 回動かす。`codeql.yml` は手動では動かせず、次の push か定期実行で動く。
- 公開 repo の `main` への直接の push は、snapshot の commit だけにする（branch 保護で、管理者以外の push を禁止する）。

### 2. 外部からの PR の取り込み

- **外部の PR は公開 repo で merge する**（User の決定 2027-01-01。それまでは close し、snapshot だけで反映していた）。貢献者には「Merged」と表示され、commit は本人のものとして残る。開発は private の repo で続ける。
- 順序:
  1. PR を読む。除外したパスに触れていないこと、理由の無い workflow の変更が無いこと、ほかのプロジェクトから写したコードが無いことを確かめる。overlay が置き換えるファイルに触れる PR は受けてよい（手順 4）。commit のメールアドレスが noreply でないときは、公開の履歴に残ってよいかを本人に確かめる（§5 の 9）。
  2. 同じ変更を作者を保って private の repo の branch に当て（`git am`）、通常の分類・gate・監査を通す。
  3. その PR について User の了承を得て、公開 repo で **Squash and merge** で merge する（1 つの commit にするため）。この commit は GitHub が作るので、作者のアドレスが PR のものと違うことがある。確定する前に、画面に出る作者のアドレスと、本文の `Co-authored-by:` の行を確かめる。noreply でも、本人が了承したアドレスでもなければ、止めて本人に確かめる。コメントにアドレスそのものは書かない。
  4. private の branch の commit の本文に `Public-commit: <公開側の commit の id>` の行を足し（空の commit でよい）、その HEAD で gate と監査をやり直して merge する。squash の commit はこの行を本文から引き継ぐ。overlay が置き換えるファイルの変更は overlay の写しに入れ、当てはまるものは private の元のファイルにも入れる。新しい文書は `scripts/oss-export-exclude.txt` に `!` の行を足す。
- **snapshot で merge 済みの PR を消さない。** snapshot は木の全体を置き換えるので、`oss-export.sh --into` は書き込む前に `scripts/oss-public-changes.sh` を実行する。次のときに止まる: 最後の snapshot より後の commit に対応する `Public-commit:` の行が private に無い、その commit の変更が新しい木に無い（同じ行を後で変えたファイルも含む。一覧を読んだうえで通すときは `OSS_PUBLIC_UNDO_OK=1`）、clone が浅いか origin より遅れている、判断できない。別の方法で木を写すときは、clone で `git pull --ff-only` をしてから `scripts/oss-public-changes.sh <clone> <木>` を手で実行し、0 で終わることを確かめる。
- 脆弱性を直す PR は公開の場で扱わず、非公開の報告を案内する（`SECURITY.md`）。

### 3. 書き出しの規則

- **除外は allowlist 方式。** `docs/` は丸ごと除外し、現行の文書だけを `scripts/oss-export-exclude.txt` の `!` で exact path に列挙する（この ADR も入れる）。直下の entry は `oss/allowlist-root.txt` に無いものがあれば書き出しが失敗する。新しい文書・entry は、確認してから足すまで公開されない。
- **公開する workflow は overlay だけ。** `.github/workflows/` は丸ごと除外し、公開する `ci.yml`・`codeql.yml`・`publish.yml`・`scorecard.yml`・`security.yml` は `oss/overlay/.github/workflows/` から入れる。action は commit SHA で固定し、`permissions` は job ごとの最小にする（§7）。
- **overlay**（`oss/overlay/`）は、書き出した木に被せる公開用の版（README・`README.ja.md`・SECURITY・CONTRIBUTING・`ci.yml`・`cli/package.json` の `repository`・`cli/README.md`・`e2e/global-setup.ts`）と、公開 repo にだけある文書と設定（§7 の一覧）。置き換える元のファイルの sha256 を `oss/overlay-sources.txt` に記録し、元が変わったら書き出しが失敗する（overlay の追随を確かめ、記録を更新する）。private の repo の運用は変えず、公開用の差分は書き出しの側で足す。
- **検査**（失敗するとパスだけを表示し、出力先に何も書かない）:
  - 構造: `oss/allowlist-root.txt` が無いこと、直下の entry が一覧に無いこと、除外したパスの残り、必須のファイル（一覧は `oss/required-files.txt`）の欠け、symlink（1 件でもあれば失敗）、制御文字を含むパス（名前は表示せず件数だけ。改行がパスの一覧を壊すため）。
  - `.gitignore`: 木自身の `.gitignore` が無視するファイル、index とディスクの件数の不一致（`scripts/lib/oss-gitignore-check.sh`。export と verify が同じ関数で、global・system・XDG の除外と環境変数の設定を切って行う）。
  - 文書: 公開物の Markdown（`.md`・`.mdx`・`.markdown`）の絵文字（User の規則。パスと件数だけを出す）。
  - 内部への参照: `.claude/`・`CLAUDE.md`・`tracked-issues/`・外したファイルの名前（短い形を含む）を指すファイルは、`oss/accepted-refs.txt` に理由つきで載せたものだけを許す（一覧の外は失敗。一覧にあるのにもう参照されていない行も失敗。件数は要約に出す）。
  - 秘密と個人: 旧い Redis の値の hash（`_PUBLISHED_REDIS_PASSWORD_SHA256` に 64 桁の 16 進数が入っていないこと）、個人の絶対パス、private の repo の名前（大文字小文字を区別しない）、資格情報らしい文字列（DB・Redis の URL、秘密鍵、GitHub・npm・Slack・Anthropic・AWS の形。8〜15 文字の DB のパスワードは警告だけ）、ローカルの `.env*` の値の完全一致（`.env.example` にある値も除外しない）、`trivy fs --scanners secret`。偽物の除外は行ではなく一致した部分に対して行い、テンプレートの印は URL の password 全体が `__NAME__`（大文字の語を 1 個の `_` でつないだ形）のときだけ通す。
  - バイナリ: NUL を 1 つでも含むファイル（grep は先頭しか見ないので、後ろに NUL がある文字のファイルも含む）と、grep が読めないファイルは、`strings -a -n 8`（UTF-16 の little / big endian の `-e l` / `-e b` を含む）の出力に同じ資格情報の規則と `.env` の値の照合を当てる。`strings` が動かないときは失敗にする。
- `oss/required-files.txt` と `oss/accepted-refs.txt` が HEAD に無ければ警告だけにする（理由: 既存のテストの fixture が持たない）。一覧の存在はテストが守り、公開の手順では export の warning の行（`is missing in HEAD`）が出ていないことを確かめる。
- 書き出しは、元の commit・ファイル数・合計サイズ・木の digest・外した `package.json` の scripts・木に無いものを参照するファイルの件数を出す。
- **公開物は、内部の記録（判断の記録・課題の一覧・内部の作業ツール）を指さない。** 文書の中の内部の参照は、private 側で中立の説明に置き換える（置き換えが済まない既存のテストなどは、`oss/accepted-refs.txt` に理由つきで載せる）。

### 4. 検証

`scripts/oss-verify.sh` が、書き出した木を別の場所に複製し、offline の install・typecheck・lint・test（baseline を認めない）・DB / Redis のテスト（使い捨てコンテナ）・build・起動確認・相対リンク・公開する workflow の監査（`ceviora-workflows --public --fail-on low`）・ファイルの中の秘密の検査（`ceviora-credentials --public`）を流す。

### 5. 公開前の確認

repo は **public で、空で**作る（README やライセンスを自動で作らない。無料の organization の private の repo では、ruleset・secret scanning・private vulnerability reporting が使えない。そのときに確かめる）。作った時点で名前は公開になるので、その操作も User が確認する。続けて、**最初の push の前に**次を済ませ、team `@ceviora/maintainers` に repo の write の権限を付ける（無いと CODEOWNERS が効かない）。

1. private vulnerability reporting を有効にする（`SECURITY.md` の主な窓口。2027-01-01 から、これを使えない人は ceviora@regalia-jp.io へメールで報告できる）。
2. 既定の workflow の権限を read にする（fork からの PR の workflow に承認を求める設定も有効にする）。
3. secret scanning と push protection を有効にする。
4. `main` の branch 保護（force push・削除の禁止、PR 必須、status check の必須）。snapshot の直接の push と「PR 必須」を両立させるため、ruleset の bypass に管理者（または限った team）を入れる。
5. reported content を有効にする（`CODE_OF_CONDUCT.md` の窓口の「Report to repository admins」はこれが前提で、organization の repo で使える）。
6. CodeQL の default setup は有効にしない（overlay の `codeql.yml`（advanced setup）と衝突する）。Dependabot の alerts と security updates は有効にする。
7. environment `npm-publish` を作り、必須のレビュアーを置き、deployment の対象を tag `cli-v*` だけにする。npm 側に Trusted Publisher（この repo・`publish.yml`・`npm-publish`）を登録し、tag `cli-v*` の作成を release owner に限る。まだ存在しない package に Trusted Publisher は先に登録できないので、初回の版は別の経路にする: `publish.yml` が build した tarball を手で出し（`--provenance=false`）、直後に Trusted Publisher を登録し、2 版目から OIDC で provenance 付きで出す（npm CLI 11.5.1 以上と `id-token: write` が要る）。初回の版は `dist.attestations` が空で、それが正常。2 版目を出したら deprecate し、どの案内も名指ししない（`docs/runbooks/cli-publish.ja.md`）。

8. **organization**: 最初の push の前に、GitHub の organization `ceviora`（repo は `ceviora/ceviora`、team `@ceviora/maintainers` を作る）と、npm の organization `ceviora`（`@ceviora/cli` の scope）を確保する。文書がその名前を名乗った後で、第三者が同じ名前の package を出せてしまうため（User の判断、2026-12-23）。scope の無い npm の名前（`ceviora`・`ceviora-cli` と、コマンドと同じ名前）は押さえない。npm の規約は、名前を確保するためだけの package を認めず、違反した account を予告なく削除・改名できる（Open Source Terms と Dispute Policy。2026-12-23 に確認）。`@ceviora/cli` を出す account と organization を危険にさらすことになる。代わりに、(a) 正規の package は `@ceviora/cli` だけと README に書き、(b) 案内では CLI を npx で動かさない: scope の無い名前は他人のものかもしれず、scope 付きの名前でも、リポジトリの中で動かす npx は、そのリポジトリの `.npmrc` と `node_modules` に従う。案内は、版を固定してリポジトリの外に入れ、integrity を照らす形にし、(c) リリースのたびに、そうした名前の package が現れていないかを確かめる（`docs/runbooks/cli-publish.ja.md`）。現れたら中身を確かめ、害のあるコードは malware として npm に報告し、README の警告にその名前を足す。第三者がこれらの名前で package を出すことは防げない。名前が紛らわしいだけの package は残りうる（npm は、商標の申立てに登録商標を求めるため）。これが残る危険。`@ceviora/cli` を呼ぶだけの別名の package も出さない（公開の経路が増え、「scope 付きだけが正規」の規則が崩れる）。package の無い organization も名前の占有とみなされうるので、初回の版は最初の push と同じ日に出す。
9. **commit の名義**: 公開用の clone で `user.name` / `user.email` を公開用の名義（organization の名義か GitHub の noreply）にし、push の前に `git log --format='%an <%ae> / %cn <%ce>'` で、snapshot のすべての commit が公開用の名義であることを確かめる（private の作業用の名義を出さない）。名義は決まっている: 権利者の名前と GitHub の noreply（User、2026-12-23）。merge した外部の PR は、両方の repo で作者を保つ（§2）。貢献者の commit と、GitHub が作る squash の commit のメールアドレスは公開の履歴に残るので、noreply でないときは merge の前に本人に確かめる。

そのうえで、公開の直前に User が次を確認する: 公開物に organization の名前の仮置きが 0 件（`ceviora` に置き換え済み）、`pnpm oss:export` と `scripts/oss-verify.sh` が全 step 通っている、SEC・LCC の監査に H が残っていない、公開前に入れ替える資格情報（記録用 DB・dev の Redis・seed の admin）が済んでいる、別の PR で直す項目（private 側の作業の一覧）が済んでいる、organization と repo の名前・著作権者の名義・商標の一文が決まっている（決まっている。§7）。

### 6. 公開した後に秘密や個人の情報が見つかったとき

1. **先に値を無効にする**（資格情報の rotate・失効。公開から消すより先）。公開から消しても、取得済みの値は無効にならない。
2. 公開 repo を private に戻すか、履歴を書き換える（snapshot を作り直して force push する）かは、User が判断する。private に戻すと、「設定」タブの CI の設定例で commit の SHA を固定した人の CI は止まる（checkout が失敗するので、トークンは送られない）。書き換えでは、止まるとは限らない。古い commit は、fork や GitHub の cache に残るあいだ SHA で取得でき、その人は古い snapshot のまま使い続ける。先に値を無効にし、書き換えるときは、新しい snapshot の SHA に固定し直すよう release notes と README で知らせる。
3. 履歴を書き換えるときは、`main` の branch 保護（force push の禁止）を一時的に解除し、作業の後に戻して設定を確かめる。解除は作業の間だけで、記録を残す。
4. fork・clone・GitHub の cache・第三者のミラーには残る前提で、値の無効化を主な対策とする。必要なら GitHub のサポートに cache の削除を依頼する。
5. 第三者の個人データなら、知った時点で時刻を記録し、本人への通知と監督機関（個人情報保護委員会・EU の監督機関）への報告が要るかを User が判断する（個人情報保護法 第 26 条、GDPR 第 33・34 条。開発者本人だけの情報なら対象外）。

### 7. 公開物の形（公開済みの別の OSS の repo の構成を参考にする。2026-11-22）

公開済みの別の OSS の repo の構成を読んだうえで、次の形にそろえた。ライセンス（MIT）と、書き出しの方式（allowlist と overlay）は変えない。参考にした repo の名前は、公開物に出さない（書き出しが検査する。private 側の記録にある）。

- **README**: 本文は英語で、日本語版は root の `README.ja.md`（`README.md` の隣）に置く（2026-11-23 の更新: `<details>` の日本語の概要と `docs/README.ja.md` をやめ、2 つの 1 行目が互いにリンクする。各英語の文書 `X.md` の隣に `X.ja.md` を置く規則（CONTRIBUTING.md）に従う）。private では root の `README.ja.md`、公開の木では `oss/overlay/README.ja.md` に置く（URL の organization は `ceviora`）。節は、要約・badge（License・CI・npm）・What it does・Why・Quickstart・Documentation の表・Known limitations・License・Contributing・Security。事実は package.json と今の README から書く。 2026-12-27 の更新: README は短く保ち（何か・試す 1 行・画面・できること・サーバー・知っておくこと・リンク）、残りは `docs/after-a-breach.md`・`docs/development.md`・`docs/limitations.md` へ移した。
- **足した文書と設定**（すべて overlay）: `CODE_OF_CONDUCT.md`（Contributor Covenant 2.1 の英語。CC-BY-4.0 なので出典を書き、`THIRD_PARTY_NOTICES.md` にも節を足した。報告の窓口は GitHub の「Report content」から「Report to repository admins」か、maintainer への連絡で、2027-01-01 からは ceviora@regalia-jp.io でも受け付ける）、`CHANGELOG.md`（Keep a Changelog。`[0.1.0]` に最初の版の機能の要約）、`.github/CODEOWNERS`（`* @ceviora/maintainers`）、`.github/ISSUE_TEMPLATE/{bug_report,feature_request,security_contact,config}.yml`（脆弱性は Security タブへ案内。`security_contact.yml` は自由記述の欄を持たず、private の経路が無いときの連絡の依頼だけ）、`.github/pull_request_template.md`（PR のその後を書く。maintainer が返事をし、テストして merge する）、`.github/dependabot.yml`（npm は `groups` で 1 本にまとめる。github-actions。weekly）。`NOTICE`（MIT なので不要。`THIRD_PARTY_NOTICES.md` で足りる）は作らない。`TRADEMARK.md` は置く（商標は出願しない。権利者は User）。
- **公開の CI**: `ci.yml` は変えない。`codeql.yml` を足す（action は SHA 固定、`permissions` は job で `contents: read` と `security-events: write` だけ）。`scorecard.yml` を足す。OpenSSF Scorecard でリポジトリを測る workflow で、手動でだけ動き、権限は `contents: read` だけ、`cache-mode: none`。結果は実行の記録に残すだけで、Scorecard の API には送らない（`publish_results: false`）。action は SHA で固定しているが、action が指す Docker イメージは tag の指定。`publish.yml` を足す。GitHub Release（prerelease ではない）`cli-v<version>` の publish で動き、手動の実行（`workflow_dispatch`）は build と test だけで publish しない。npm の Trusted Publishing（OIDC）と `--provenance`、environment `npm-publish` を使い、`NPM_TOKEN` は使わない。流れは次のとおり（正典は workflow 自身）。
  1. build: esbuild と yaml だけを入れた最小の木で（版は checkout した `package.json` から読み、`pnpm-lock.yaml` の integrity と照合する）tarball を 1 回作り、`scripts/check-cli-tarball.mjs` で、許可した形のファイルだけであること・bin 6 本が起動すること・`incidents/` に部分的な定義（`match.partial: true`）が無いことを確かめる。build job は `--no-fetch-count` を付けて流す（typescript を入れないため）。
  2. test: 同じ bytes の sha512 を確かめ、`pnpm install` の後で同じ check を流し（fetch の数えを含む。`dist/*.mjs` を TypeScript の parser で読み、名前 `fetch` を数える。持てるのは `ceviora-replay.mjs` だけ）、CLI の test を流す。
  3. publish: sha512 を確かめ、tarball を一時ディレクトリへ複製して再度 sha512 を確かめ、`--provenance --access public --ignore-scripts` を付けて公開する（正典は workflow）。
     publish の前に落ちた release は、tag を動かさず、版を上げて出し直す。`cli/incidents/` の部分的な定義が残るあいだは build が失敗する（publish の条件。`incidents` を `files` から外すか、一覧を完全にする）。公開する workflow は `ceviora-workflows --public --fail-on low` を通す（verify の workflows の step）。
- **`security.yml`**（2026-12-31 に `ci.yml` とは別に追加）には job が 2 つある。どちらも権限は `contents: read` だけ、`cache-mode: none` で、必須の check にはしない。手動で実行すると両方が動く。
  - `audit` は `pnpm audit --audit-level=high` を毎日 1 回と `main` への push のたびに実行する。新しい advisory は PR の変更と関係がないので、PR では実行しない。失敗したら private の repo で依存を更新し、snapshot を公開する。定期実行が失敗したときの通知は、その設定を最後に変えたアカウントに GitHub から届く（無効になった workflow を有効に戻した後は、戻したアカウントに届く）。
  - `self-scan` は、この製品の `ceviora-credentials --public --history` と `ceviora-workflows --public --fail-on low` を、`main` への push と PR のたびにソースから実行する。公開のログには見つかった場所が出ないので、信頼できるマシンにある公開 repo の clone の中で `node cli/bin/ceviora-credentials.mjs --history --show-details` を実行して調べる（private の repo は履歴が違い、overlay のファイルはパスも違う）。PR を調べるときは PR 側のコードを実行しない。`main` を checkout した場所から、`--path <PR を取り込んだ clone>` を付けて実行する。本物の秘密なら §6 に従う。まだ公開していない偽の値なら、その行のコメントに `ceviora-credentials-ignore` と書く。公開の履歴に残っている行や変えられない行なら、private の repo の `.ceviora-credentials-ignore` に fingerprint を足し（glob は使わない）、次の snapshot で反映する。
  - PR では検査のコードも除外の一覧も PR 側のものが使われるので、合格しても問題が無いことの証明にはならない。`cli/`・`.ceviora-credentials-ignore`・この workflow への変更は、中身を読んで確かめる。`ceviora-credentials-ignore` のコメントがあれば、前後の行も読む。このコメントはその行にある値をすべて隠し、`ceviora-credentials-ignore-next-line` と書くと次の行を隠す。秘密鍵のヘッダー行に効くと、鍵の全体が隠れる。
  - repo に 60 日動きが無いと、GitHub は定期実行のある workflow を無効にする。GitHub の文書を読むかぎり、無効になるのは workflow 全体なので、push と PR での検査も止まると考えられる（試してはいない）。push の後に確かめる手順は §1 にある。
- **Dependabot の PR は公開 repo では merge しない。** private で直し、次の snapshot で反映する（CONTRIBUTING に書く）。
- **貢献の条件は inbound = outbound にする（CLA も DCO も求めない）。** 複数の有名な MIT ライセンスの OSS の貢献の規則を、2026-11-22 に調べた（下の表）。判定できた 11 件のうち 7 件は CLA も DCO も使っていない（明記して「同じライセンスで提供される」とするもの 2 件と、黙示のもの 5 件）。CLA は 3 件（Angular・jQuery・.NET）、DCO は 1 件（Node.js）。小さなチームに近い Vue・Bootstrap・Svelte・Rails は、一文か無記載のどちらかだった。そこで CONTRIBUTING の License の節に、貢献は MIT ライセンスで提供することに同意したものとする、という一文を置き、PR template には CLA のチェックを置かない。

  | プロジェクト            | 方式                         | 根拠（repo のファイル。取得日 2026-11-22） |
  | ----------------------- | ---------------------------- | ------------------------------------------ |
  | Node.js                 | DCO                          | nodejs/node の CONTRIBUTING.md             |
  | Angular                 | CLA                          | angular/angular の CONTRIBUTING.md         |
  | jQuery                  | CLA                          | jquery/jquery の CONTRIBUTING.md           |
  | .NET runtime            | CLA                          | dotnet/runtime の CONTRIBUTING.md          |
  | Bootstrap               | 無し（明記）                 | twbs/bootstrap の .github/CONTRIBUTING.md  |
  | Svelte                  | 無し（明記）                 | sveltejs/svelte の CONTRIBUTING.md         |
  | Next.js                 | 無し（黙示）                 | vercel/next.js の contributing.md          |
  | Vue                     | 無し（黙示）                 | vuejs/core の .github/contributing.md      |
  | Rails                   | 無し（黙示）                 | rails/rails の CONTRIBUTING.md             |
  | Electron                | 無し（黙示）                 | electron/electron の CONTRIBUTING.md       |
  | Deno                    | 無し（黙示）                 | denoland/deno の .github/CONTRIBUTING.md   |
  | React・Express・VS Code | 判定できず（件数に入れない） | 未確認                                     |

- **参考にした repo にそろえなかったもの**: (1) その repo が公開している開発の運用の規則（エージェント用の設定にあたるもの）は出さない。この repo では運用の仕組みを丸ごと除外する（§3）。(2) `ci.yml` に security の job は無い。依存の audit は `security.yml` にある（2026-12-31 に追加。§7）。ライセンスの検査はローカルの gate だけで、SBOM の job は無い。(3) `SECURITY.md` は 2027-01-01 までメールの窓口を持たなかった（§5）。(4) 公開 repo の Actions は無料なので、private の repo の「GitHub Actions に課金しない」方針には当たらない。

決まったこと（User、2026-12-23）: (1) owner は専用の GitHub organization `ceviora` の repo `ceviora`（CODEOWNERS の `@ceviora/maintainers` は、その team を作れば有効になる）、(2) 商標は出願せず、`TRADEMARK.md` を置き、権利者は User、(3) license は MIT のまま、(4) commit の名義は権利者の名前と GitHub の noreply、npm の organization `ceviora` は push の前に確保し、初回の版の provenance 無しを受け入れる。公開のときの設定（§5 の一覧）は公開のときに行う。残る User の判断は、公開そのものの go / no-go だけ。

## 結果

- 履歴・内部の運用・個人の識別情報は公開に出ない。公開に出るものは、許可したものだけになる。
- 公開 repo と private の repo の差は、書き出しの除外と overlay だけで、digest で確かめられる。
- 外部の貢献は両方の repo で 1 回ずつ merge する。手間がかかり、private 側の merge を忘れると次の snapshot が止まる。

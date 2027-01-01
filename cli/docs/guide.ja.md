[English](../README.md) | 日本語

# @ceviora/cli

**侵害された npm パッケージや GitHub Actions のアクションの影響を調べ、ローテーションすべき CI のシークレットを洗い出します。** [Ceviora](https://github.com/ceviora/ceviora) のコマンドラインツールです。GitHub Actions のワークフローの監査・コミットされたシークレットの検出・lockfile の照合もできます。コマンドは 6 つで、実行時の依存パッケージもインストールスクリプトもありません。Ceviora のサーバーが必要なのは `ceviora-check` だけです。

| コマンド              | 機能                                                                                     | 通信先                               |
| --------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------ |
| `ceviora-check`       | 侵害が判明しているバージョンが lockfile にあればジョブを失敗させる                       | 自分の Ceviora サーバー              |
| `ceviora-issues`      | 検出結果に応じて GitHub の Issue を作成・更新・クローズする                              | GitHub API（ジョブのトークンを使用） |
| `ceviora-workflows`   | `.github/workflows` にある危険な設定を検出する                                           | なし                                 |
| `ceviora-credentials` | リポジトリにコミットされたシークレットを検出する（オプションで履歴も対象）               | なし                                 |
| `ceviora-vendors`     | リポジトリが利用している SaaS ベンダーを推測する                                         | なし                                 |
| `ceviora-replay`      | 事案のカードを作成する（影響を受けた実行・対象のシークレットの名前・失効すべき認証情報） | GitHub API（自分のトークンを使用）   |

Node.js は 22 系の 22.23.4 以降、24 系の 24.22.1 以降、または 26.15.1 以降が必要です。使用する系列の最新版を使ってください。これより前のリリースには重大な脆弱性があります。**26 系の 26.15.1 より前では、不正な形式の JSON によってプロセスのメモリが破壊されることがあります**（[CVE-2026-143945](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability)）。この CLI が読み取る lockfile は、プルリクエストで書き換えられる可能性のあるファイルです。

どのコマンドも `--help` で使い方を表示します（終了コード 0）。`ceviora-check` と `ceviora-issues` では、引数が `--help` だけのときに表示します。ほかの引数と一緒に渡すと、未知のオプションか、直前のオプションの値として扱います。

## 試す

自分のリポジトリの外にあるディレクトリで次のコマンドを実行します。サーバー・アカウント・トークンは不要です。

```sh
npm install --prefix ./ceviora-cli --ignore-scripts --registry=https://registry.npmjs.org/ @ceviora/cli@0.2.4 && ./ceviora-cli/node_modules/.bin/ceviora-replay demo
```

上のコマンドには、このガイドが対象とするバージョンを指定しています。最新のバージョンは `npm view @ceviora/cli version --registry=https://registry.npmjs.org/` で確認できます。

0.2.3 以前の `ceviora-credentials` でシークレットを調べたことがある場合は、`--history` も付けて調べ直してください。これらのバージョンは一部の秘密鍵を見逃し、シークレットは見つからなかったと表示します。見逃す鍵には `.p12` や `.der` などの鍵ファイルと、ヘッダーのない base64 の鍵が含まれます。0.2.2 以前はパスフレーズのない OpenSSH 形式の鍵も見逃します。見つかった鍵はすべて交換し、ワークフローに書いたバージョンと integrity も更新してください。

0.2.3 以前の `ceviora-replay card --inventory` で作ったカードは作り直してください。更新されたかどうかを確認できないシークレットにも `rotated` と表示することがあり、古い値が使われたままの可能性があります。

デモは架空のデータを使い、ネットワークには接続しません。続けて自分のリポジトリを調べられます。次の 2 つのコマンドはどちらも何も送信しません。

```sh
./ceviora-cli/node_modules/.bin/ceviora-workflows --dir /path/to/repo/.github/workflows
./ceviora-cli/node_modules/.bin/ceviora-credentials --path /path/to/repo
```

この方法は動作を試すためのもので、パッケージを記録済みの integrity と照合しません。CI や日常的な利用では次の手順でインストールしてください。

## インストール

npm パッケージは `@ceviora/cli` だけです。`npx ceviora-check` のようにスコープのない名前で実行しないでください。その名前のパッケージは誰でも公開でき、自分のトークンを読み取れる環境で実行されてしまいます。npx ではスコープ付きの名前を指定しても十分ではありません。リポジトリの中で実行した npx はそのリポジトリの `.npmrc` と `node_modules` に従うため、別のコードに差し替えられる可能性があります。以下の手順でインストールしてください。

バージョンは完全に固定し、ダウンロードしたファイルを記録済みの integrity と照合します（[バージョンの固定](#バージョンの固定)を参照）。`EXPECTED` に設定する値は各バージョンの[リリースノート](https://github.com/ceviora/ceviora/releases)にあります。値を設定しないまま実行すると `integrity mismatch` と表示されて止まります。CI では `latest` やバージョンの範囲指定を使わないでください。後述の CI の例に書いてあるのは、この文書の執筆時点で integrity を記録済みだった最後のバージョンです。このガイドが対象とするバージョンの 1 つ前になっている場合があるので、リリースノートで最新のバージョンとその integrity を確認して書き換えてください。

インストール先はリポジトリではなく専用のディレクトリにします。リポジトリの `.npmrc`（レジストリの上書き）や `package.json` の影響を受けないようにするためです。途中の手順が失敗した場合や tarball の integrity が一致しない場合は何もインストールせずに止まります。完了するとインストール先のディレクトリが表示されます。ほかのコマンドもその中の `node_modules/.bin/` にあります。

```sh
(
  set -e
  V=0.2.4
  EXPECTED='sha512-<the value you recorded when you reviewed this version>'
  dir="$(mktemp -d)"; cd "$dir"
  npm pack "@ceviora/cli@${V}" --json --ignore-scripts --registry=https://registry.npmjs.org/ > pack.json
  tgz="$(ls ./*.tgz)"
  actual="sha512-$(openssl dgst -sha512 -binary "$tgz" | openssl base64 -A)"
  [ "$actual" = "$EXPECTED" ] || { echo "integrity mismatch: $actual" >&2; exit 1; }
  npm install --prefix "$dir" --ignore-scripts --no-save --no-audit --no-fund --registry=https://registry.npmjs.org/ "$tgz"
  echo "installed in $dir"
  "$dir/node_modules/.bin/ceviora-workflows" --dir /path/to/repo/.github/workflows
)
```

## コマンドと終了コード

### `ceviora-check`

```sh
CEVIORA_URL=https://ceviora.example CEVIORA_TOKEN=cvr_... ceviora-check [--fail-on-vulnerable] [--fail-on critical|high|moderate|low] [--on-error fail|warn]
```

`CEVIORA_URL` には https の URL を指定します（http は localhost だけ）。リダイレクトには従いません。

`--fail-on <severity>` を付けると、アドバイザリの深刻度が指定した値以上の既知の脆弱性でもジョブが失敗します。指定できる値は `critical`・`high`・`moderate`・`low` です。深刻度にはアドバイザリに付いた GitHub のラベルを使い、ラベルがなければ最も新しい CVSS の基本スコアから Ceviora が求めた区分を使います。深刻度が不明な脆弱性でも失敗します。しきい値に指定するのはラベルで、スコアは指定できません。`--fail-on-vulnerable` と併用した場合はどちらか一方に該当すれば失敗します。サーバーが古くしきい値を適用できないときは照合できなかったものとして扱い、終了コードは 2（`--on-error warn` を付けた場合は 0）になります。

| コード | 意味                                                                                                                                                                                                                                                                                                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0      | 合格（照合できず `--on-error warn` を付けていた場合を含む）                                                                                                                                                                                                                                                                                                                                |
| 1      | 侵害されたバージョンを検出した（`--fail-on-vulnerable` では既知の脆弱性、`--fail-on` では指定した深刻度以上か深刻度が不明の脆弱性も対象）                                                                                                                                                                                                                                                  |
| 2      | 照合できなかった（サーバーに接続できない、アドバイザリのデータが古い、照合の上限に達した、判定できないバージョンがあった、応答の内容が矛盾している、サーバーが要求を拒否した、使い方の誤り、サーバーが `--fail-on` を適用しなかった）。`--on-error warn` を付けない限り失敗として扱う。32 MiB を超える応答・未知のオプション・オプションの不正な値は `--on-error warn` を付けても 2 になる |

GitHub Actions と GitLab CI の外で実行するときは `--ref <branch>` が必須です（`--dry-run` でも必要）。`--commit <sha>` は任意で指定できます。CI ではどちらも環境変数から読み取ります。

`--dry-run` を付けると、送信する内容をそのまま表示して何も送信しません。

`--findings-out <file>` は `ceviora-issues` に渡す検出結果をファイルに書き出します。書き出すのは完全な結果が得られたときだけです。サーバーが 1 回の照合の上限に達したと応答した場合や、検出結果の一覧に足りないものがある場合（重複を除くと件数に届かない、侵害ありと応答したのに侵害されたバージョンが一覧にない）は一覧が完全ではないためファイルを作らず、その実行では Issue の作成・更新・クローズも行われません。その場合も、見つかった侵害されたバージョンは CI のログ（終了コード 1）と Ceviora の受信箱で確認できます。

サーバーが要求を拒否したときはステータスと一緒に理由を表示します（例: ref の最新の照合とエコシステムが異なる lockfile を送ったときの 422）。

対応する lockfile は `pnpm-lock.yaml`（lockfileVersion 6 と 9）・`package-lock.json`（lockfileVersion 2 と 3）・`yarn.lock`（以上 npm）、`uv.lock`・`poetry.lock`（PyPI）、`Cargo.lock`（crates.io）です。`--lockfile` を省略するとカレントディレクトリから `pnpm-lock.yaml`・`package-lock.json`・Python・`Cargo.lock`・`yarn.lock` の順に探し、最初に見つかったファイルを読み取ります。複数ある場合に照合するのは最初の 1 つだけで、照合しなかったファイルの名前を標準エラー出力に 1 行で表示します。ただし `pnpm-lock.yaml` と `package-lock.json` の 2 つだけのときは表示しません（どちらを使うかは `--lockfile` で指定）。種類はファイル名で判定するため、別の場所にある lockfile も `uv.lock`・`poetry.lock`・`Cargo.lock`・`yarn.lock` という名前のままにしてください。

- 送信するのは公開インデックスのパッケージだけです。PyPI は `https://pypi.org/simple`、npm は `https://registry.npmjs.org/` とそのミラーの `https://registry.yarnpkg.com/` が対象です（`pnpm-lock.yaml` と yarn 3・4 はレジストリの設定から分かる範囲で判定。[送信する情報と送信しない情報](#送信する情報と送信しない情報)を参照）。PyPI を同じ名前でミラーするパッケージインデックス（Artifactory・Nexus・devpi）は `--index-mirror <url>` で宣言します（複数指定可。http か https で、認証情報は含められません）。npm では `--registry-mirror` が同じ役割です。tarball の URL で指定された npm パッケージは、その tarball が公開レジストリか宣言済みのミラーにあるときに名前とバージョンを送信します。ほかのインデックス・git・その他の URL・ローカルのパッケージは件数だけを数え、送信しません。
- 直接の依存ではないパッケージについては、どの直接の依存パッケージから入ったかをログに表示します（`via a, b, c and others`。最大 3 つ）。侵害されたバージョンの Issue にも同じ情報を載せます。`poetry.lock` と yarn 1 の `yarn.lock` はどれが直接の依存かを記録しないため、何も表示しません。リクエストではこの情報を送信するパッケージの一覧の中の位置で表すので、送信しないパッケージの名前は含まれません。ただし送信しないパッケージがあること自体は分かります。送信しないパッケージからも入るパッケージには「others」の印が付き、送信しないパッケージだけを通じて入るパッケージには `via` がなく、Ceviora にもそのとおり表示されます。この情報を加えるとリクエストがサーバーの上限（2 MiB）を超える場合や処理中にエラーが起きた場合は、情報を省いて標準エラー出力に 1 行表示します。lockfile の依存関係をたどれない場合（該当するエントリがない、パッケージマネージャーの書式と異なる）と、直接の依存パッケージを 1 つも送信しない場合は表示なしで省きます。このとき Ceviora にはパッケージがどこから入ったかが表示されません。いずれの場合もパッケージの照合は通常どおり行います。
- `yarn.lock` は 2 つの形式に対応しています。yarn 1（`# yarn lockfile v1`）と、yarn 3.2 以降・yarn 4（`__metadata.version` が 6〜10）です。yarn 2・3.0・3.1 の形式と、この CLI が対応していない新しい形式はエラーになります。解釈できない行もエラーです（終了コード 2）。yarn 1 の lockfile にはパッケージごとの取得元が記録されています。送信するのは公開レジストリ（か `--registry-mirror` で宣言したミラー）の tarball だけで、名前は tarball のものを使います。yarn 3・4 の lockfile にはレジストリの記録がないため、yarn と同じ場所からレジストリの設定を読み取ります。対象は `YARN_NPM_REGISTRY_SERVER` と `.yarnrc.yml`（`YARN_RC_FILENAME` があればその名前）です。ファイルは `$HOME` と、ルートから lockfile のディレクトリ・作業ディレクトリまでの各階層で探し、シンボリックリンクの先も調べます。いずれかの設定で既定のレジストリが非公開になる場合は照合を中止します。非公開レジストリを使うスコープのパッケージは送信しません。読み取れない設定や、未設定の環境変数を参照する設定はエラーです。`.env.yarn` か `injectEnvironmentFiles` があるときは、変数を含むレジストリの設定もエラーになります（これらのファイルは読み取りません）。別のマシンで lockfile を作成したときに yarn がほかの場所から読み取った設定は確認できないので、該当するスコープを `--exclude-scope` で宣言してください。`direct` は yarn 3・4 ではワークスペースが依存するパッケージです（その依存のうち 1 つでもパッケージを 1 つに特定できなければ、すべて false）。yarn 1 には記録がなく、Issue には不明と記載されます。`dev` は常に false です。パッチを当てたパッケージは元のパッケージとして照合します。
- `uv.lock`（`version = 1`）からは `direct`（プロジェクトとワークスペースのメンバーが依存するパッケージ。dev グループを含む）と `dev`（プロジェクトとメンバーの dependencies や extras からたどれないパッケージ）が分かります。レジストリのパッケージで、ファイルが `files.pythonhosted.org`（か宣言済みのミラー）にない場合やファイル名が別のパッケージのものである場合はエラーになります。
- `poetry.lock`（`lock-version` 1.1・2.0・2.1）からは `direct` が分かりません。`pyproject.toml` は読み取らないため、直接の依存かどうかは Issue に不明と記載されます。`dev` は lock-version に応じた方法で判定します。
- `Cargo.lock`（`version = 3` か `4`。1・2・5 などほかのバージョンはエラー）では、`source` が `registry+https://github.com/rust-lang/crates.io-index` か `sparse+https://index.crates.io/` と完全に一致するパッケージだけを送信します。該当するパッケージに 64 桁の 16 進数の `checksum` がなければ lockfile をエラーとします。別のレジストリ・git・source なし（ワークスペースのメンバーやパス依存）のパッケージは件数だけを数え、名前は送信しません。`[replace]` で置き換えられた crates.io のエントリ（`replace` キーがあるもの）は送信せず `replaced` として数え、置き換え先はその source に応じて数えます。名前付きレジストリ（`[registries]`）は lockfile に固有の source で記録されるため送信しません。`direct` は source のないパッケージ（ワークスペースのメンバー・パス依存）が依存するパッケージです。その依存のうち 1 つでもパッケージを 1 つに特定できなければどのパッケージにも印を付けず、Issue には不明と記載します。`dev` は常に false です。lockfile に記録がなく、`Cargo.toml` も読み取らないためです。
- **Cargo の source replacement。** Cargo が source を置き換えると（`replace-with`）、置き換え先のクレートも crates.io の source で lockfile に記録されます。このため社内クレートの名前が crates.io のクレートに見えてしまいます。そこで `ceviora-check` は、送信するクレートがある `Cargo.lock` では Cargo の設定に `replace-with` がないかを調べます。対象は lockfile のディレクトリと作業ディレクトリのそれぞれからルートまでの `.cargo/config.toml` と `.cargo/config`、および `CARGO_HOME`（未設定なら `~/.cargo`）の `config.toml` と `config` です。確認するのは `replace-with` の有無だけです（コメント行は無視）。ファイルの構文は解析せず、値の読み取りも表示もしません。`replace-with` が見つかった場合と、ファイルを読み取れない場合（通常のファイルでない、1 MiB を超える、読み取り不可）は終了コード 2 で中止します。行頭に `include` キーがある設定でも同じように中止します。include されたファイルは調べませんが、stable の Cargo は `include` 経由の `replace-with` も適用するためです。`include` の値も読み取りません。Unicode エスケープで書かれたキー（`include` や `replace-with` を `\u` で表記したものなど）は検出できません。検出できる `include` の形式は `include = ...` と `[[include]]`、およびキーを引用符で囲んだ同じ形式です。先頭の BOM は無視します。置き換え先にあるのが crates.io のクレートだけで名前も同じ場合（ミラーや `cargo vendor` のディレクトリ）は `--crates-io-mirror`（値なし）を付けてください。この場合は名前を送信し、設定ファイルは開きません。別のマシンやジョブの `CARGO_HOME`・`cargo --config`・lockfile より下のディレクトリの設定・lockfile を作成した環境だけにある設定は確認できません。これらに該当すると置き換え先にしかないクレートの名前も送信されるため、`--dry-run` で確認してください。
- TOML は、これらのツールが出力する範囲の構文だけを受け付ける厳格なパーサーで読み取ります。それ以外の構文は推測せずエラーにします（終了コード 2）。`--registry-mirror` と `--exclude-scope` は Python の lockfile と `Cargo.lock` で、`--index-mirror` は npm の lockfile と `Cargo.lock` でエラーになります。`--crates-io-mirror` は `Cargo.lock` 以外でエラーになります。Python の lockfile では `.npmrc` を読み取りません。
- 1 つのリポジトリで npm と Python の両方の lockfile を照合するには、別々のプロジェクト（トークンもそれぞれ用意）として送るか、`--ref` に異なる値を指定します。ref のエコシステムは最新の照合のものから変えられません。CI では自動の検索に頼らず `--lockfile` を明示してください。

### `ceviora-issues sync`

```sh
GITHUB_TOKEN=... ceviora-issues sync --input findings.json --source dependencies [--bot-login <login>] [--allow-public]
```

`--source` には `dependencies`・`workflows`・`secrets` のいずれかを指定します。

| コード | 意味                                                                       |
| ------ | -------------------------------------------------------------------------- |
| 0      | 完了、スキップ、または同期の失敗（警告だけを出し、ジョブの結果は変えない） |
| 2      | 使い方の誤り                                                               |

- Issue を作成するのは**非公開**リポジトリだけです。公開か非公開かはイベントのペイロードではなく GitHub API で判定します。公開リポジトリの Issue は誰でも読めるため、`--allow-public` を付けない限り作成しません。
- Issue を作成するのは既定のブランチでの実行（push / schedule）だけです。プルリクエストでは作成しません。
- 読み取る既存の Issue は、`ceviora` ラベルが付いていて bot が作成したものだけです。bot が `github-actions[bot]` でない場合は `--bot-login` で指定します（例: GitHub App の `my-app[bot]`）。
- 作成・再オープン・クローズ・更新は 1 回の実行につき合計 20 件までです。
- 検出されなくなった項目の Issue は自動でクローズします。`--source secrets` は例外です。ファイルからシークレットを削除しても失効はしないため、シークレットを失効して Issue を手動でクローズするまで開いたままになります（重複した Issue はクローズします）。

### `ceviora-workflows`

```sh
ceviora-workflows [--dir .github/workflows] [--format text|json|sarif] [--out <path>] [--fail-on high] [--public]
```

| コード | 意味                                                                             |
| ------ | -------------------------------------------------------------------------------- |
| 0      | `--fail-on` のしきい値に該当する検出結果がない                                   |
| 1      | しきい値以上の検出結果がある                                                     |
| 2      | 監査できなかった（読み取りや解析ができない入力を合格にはしない）か、使い方の誤り |

再利用可能なワークフロー（`uses: ./.github/workflows/x.yml`）は、呼び出し元のワークフローにある特権トリガー（`pull_request_target`・`workflow_run`・`issue_comment`・`pull_request_review_comment`）を引き継ぐものとして判定します。呼び出しが何段あってもたどります。`secrets-exposure` を呼び出し先に適用するのは、特権トリガーを持つ呼び出し元がシークレットを渡すときだけです。

特権トリガーを持つ呼び出し元が入力にプルリクエストの head を設定し、呼び出し先がそれをチェックアウトする場合は critical として報告します。値を追跡できない入力なら medium です。`run:` のスクリプトで使う入力は、攻撃者が書けるテキストなら high、追跡できなければ medium になります。特権トリガーのワークフローにある `./` の参照が、読み取ったワークフローファイルのどれにも当たらない場合（`x.yml@main` も該当）は medium です。

外部の人が書けるテキスト（Issue のタイトルやコミットメッセージ）を呼び出し元が `with:` で渡す場合は、呼び出し元のトリガーにかかわらず、呼び出し先の `run:` スクリプトで high になります。`on.workflow_call.inputs` の既定値がそのテキストを読む場合も同じです。

この判定には、`--dir` がリポジトリの `.github/workflows` を指している必要があります。ほかのリポジトリの再利用可能なワークフローはたどりません。

### `ceviora-credentials`

```sh
ceviora-credentials [--path .] [--history] [--entropy] [--format text|json|sarif] [--out <file>] [--baseline <file>]
```

| コード | 意味                                                                                                                                                                                                                                                                                |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0      | シークレットを検出しなかった（ルールが対応するのは特定の形式だけなので、シークレットがないことの証明にはならない）                                                                                                                                                                  |
| 1      | シークレットを検出した                                                                                                                                                                                                                                                              |
| 2      | スキャンできなかったか不完全（読み取れないファイル、1 MiB を超えるファイル、`--history` での shallow clone や partial clone、履歴のバイナリファイルが 100,000 件または合計 1 GiB を超える場合、つなぎ合わせられる量を超える base64 を含むファイル、git の失敗）、または使い方の誤り |

既定で出力するのは件数とルール ID だけです。パスと行番号の表示には `--show-details` が必要です（`--public` とは併用できません）。SARIF 形式のレポートには常にパスと行番号が含まれます（`--out` が必須で、`--public` を付けると拒否されます）。シークレットの値・値の一部・ハッシュ・シークレットを含む行の内容は出力しません。

検出できる秘密鍵は、`ssh-keygen`・`openssl`・`gpg`・PuTTYgen・`age-keygen`・`wg genkey` が出力する形式と JSON Web Key です。パスフレーズの有無は問いません。鍵のファイルはバイナリ（`.der`・OpenPGP）やキーストア（`.p12`・`.jks`・`.jceks`）も調べます。ソースコード・JSON・URL・スクリプトの文字列に埋め込まれた鍵も検出します。`JWT_PRIVATE_KEY=MII...` や Kubernetes の Secret のような、ヘッダーのない base64 の鍵も対象です。WireGuard の設定・JSON Web Key・設定ファイルなど、鍵を含むテキスト全体を 1 つの base64 文字列にしたものも読み取ります。`--history` は履歴にあるバイナリファイルも 1 つ 1 MiB まで読み取ります。それより大きいファイルは対象外で、「over 1024 KiB」の件数に含めます。キーストアのルール ID は `private-key-store` です。テスト専用のキーストアは、パスを `.ceviora-credentials-ignore` に書くと除外できます。バイナリの鍵の fingerprint は、内容ではなくパスと種類から作ります。一度除外すると、同じパスに別の鍵を置いても報告しません。検出できない形式もあります。たとえば OpenVPN と minisign の鍵、16 進数表記の鍵、アーカイブや圧縮ファイルの中の鍵、別の種類を示す拡張子（`.bin`・`.png` など）のファイルに入った鍵、BOM のない UTF-16 のテキスト、履歴にある UTF-16 のテキストです。鍵を含むテキストの base64 が `-w 0` を付けない `base64` の出力のように複数行に折り返されていると、検出できないことがあります。ただし元のファイルが鍵か証明書の PEM ヘッダーで始まる場合は、折り返しがあっても検出します。折り返しのために検出できないファイルは、デコードした結果をスキャンしてください。

### `ceviora-vendors`

```sh
ceviora-vendors [--dir <path>] [--format text|json]
```

| コード | 意味                         |
| ------ | ---------------------------- |
| 0      | 完了（候補がない場合を含む） |
| 2      | 使い方の誤り                 |

表示されるのは推測による候補で、利用している事実を示すものではありません。ベンダーの登録は Ceviora サーバーの「ベンダー」画面で行います。

### `ceviora-replay`

事案のカード（ADR-0025）を作成します。サプライチェーンの事案の後に、自分の GitHub の履歴から次のことを調べます。事案の期間中に侵害されたバージョンやアクションを使った実行、該当するジョブが使っていたシークレットの**名前**、対象から外したものとその理由、失効の順序と確認項目です。失効の操作は自動では行わず、Ceviora には何も送信しません。

`ceviora-replay demo` は実際に起きた侵害を題材に、架空のリポジトリのカードを表示します。題材は CLI のバージョンによって異なります。0.2.0 以降は npm パッケージ tensorlake 0.5.144 の侵害（2026 年 10 月）、0.1.0 は tj-actions/changed-files の侵害（2025 年 3 月）です。トークンもネットワークも使わず、ファイルも書き出しません。`ceviora-replay demo --inputs` は同じデータを答えなしで表示するので、先に自分で判定してから結果と見比べられます。カードに載るのは読み取られた可能性のあるシークレットです。漏えいの証明にはなりません。

自分のリポジトリを調べるときは、読み取り専用の fine-grained personal access token を `GITHUB_TOKEN` に設定します。必要な権限は対象リポジトリの Actions（read）・Contents（read）・Metadata（read）です。`gh` のログインで使うトークンは使わないでください。通常は書き込みもできますが、このツールに必要なのは読み取りだけです。

事案が起きたら早めに `collect` を実行してください。GitHub がワークフローの実行履歴を保持する期間には限りがあります。既定は 90 日で、上限は公開リポジトリが 90 日、非公開リポジトリが 400 日です。事案より前の実行が 1 件も残っていないとカードは未完了（終了コード 2）になります。後で必要になりそうなら collection ファイルを保存しておいてください。

```sh
export GITHUB_TOKEN=...
ceviora-replay collect --incident <id> --repo owner/name --out collection.json
ceviora-replay card --collection collection.json --incident <id>
```

`--incident` には、このパッケージに付属する定義の ID（`incidents/` にあります）か JSON ファイルのパスを指定します。`card` には `--inventory secrets.json` も指定できます。

- `collect` が取得するのは次の情報だけです。リポジトリの情報、実行の一覧（日ごとに分割。過去の実行の再実行も見つけられるように事案の 30 日前から）、各実行のジョブ（すべての試行）、ファイルの内容です。ファイルはコミットごとに取得し、プルリクエストではベースのコミットも対象にします。対象のファイルは、ワークフローとそこから呼ばれるローカルの再利用可能なワークフロー、`package-lock.json` / `pnpm-lock.yaml` / `yarn.lock`、アクションの `action.yml` です。lockfile はルートと、ワークフローが Node.js のツールを実行する各ディレクトリ（`working-directory`・`cd <dir> &&`・`--prefix`）から取得します。`action.yml` はローカルのアクション（`uses: ./dir`）と、ほかのリポジトリのアクション（`uses: owner/repo@ref`。そのリポジトリの該当する ref から取得）が対象です。要求するのはこれらのファイル名と検査済みの形式のパスだけで、`..` や想定外の文字を含むパスと階層が深すぎるパスは要求しません。ログ・シークレットの値・実行者のログイン名は読み取りません。トークンの送信先は `GITHUB_API_URL` だけで、リダイレクトには従いません。レート制限に達すると解除まで待ちます（最長 10 分）。応答はサイズの上限付きで読み取り、400 日を超える期間は拒否します。
- リクエスト数の目安は次のとおりです。リポジトリの情報と保持期間の確認に 1 回ずつ。実行の一覧は対象期間の 1 日につき 1 回（100 件ごとに 1 回で、1,000 件を超える日はさらに増加）。ジョブは実行ごとに 1 回（ジョブが 100 件を超える実行では増加）。ファイルはコミットごとに最大 4 回（ワークフローと 3 種類の lockfile）です。これに、ワークフローが Node.js のツールを実行するディレクトリごとに lockfile の 3 回（1 回の実行につき 20 ディレクトリ、lockfile の取得は全体で 300 回まで）と、ローカルのアクションごとに 1〜2 回が加わります。プルリクエストではベースのコミットの分も必要です。ほかのリポジトリのアクションは、アクションごとに 1〜2 回（全実行で共有）とリポジトリごとにメタデータの取得が 1 回で、アクションのファイルは全体で 300 個までです。たとえば実行が 1,000 件でコミットが 500 個の期間では約 3,000 回になります。トークンの上限は 1 時間あたり 5,000 回なので、期間が長いと 1 時間以上かかることがあります。上限に達すると、リセットまで 1 回につき最長 10 分待ちます。途中で止まるとカードは未完了（終了コード 2）になりますが、`collect --resume <collection.json>` で続きから再開できます。取得済みのファイルは再取得しません（ジョブと実行の一覧は取得し直します）。再開には同じ事案・リポジトリ・期間の指定が必要です。条件の異なるファイルは拒否し、上書きもしません（既定の出力先も同様に拒否するので `--out` で指定してください）。
- composite action は中身も調べます（ローカルのアクションと、ほかのリポジトリのアクション。後者は 1 回の実行につき 3 階層・30 個まで）。中の `uses` と `run` をワークフロー自体の記述と同じように判定するため、侵害されたアクションを内部で呼ぶアクションも見つかります。読み取るのは `collect` を実行した時点のファイルで、ワークフローを実行した時点のものとは限りません（その後にタグが動いた可能性があります）。そのためタグやブランチで参照されたアクションは手動での確認の対象とし（`external-action-ref-mutable`）、その中でコミットに固定されていても安全の根拠とはみなしません。ほかのリポジトリのアクションは**自分のトークンで**読み取ります（`action.yml` だけ）。対象は、調査するリポジトリと所有者が同じリポジトリ（Actions が実行できる非公開アクションはこれだけです）か公開リポジトリに限ります。1 つのリポジトリに限定した fine-grained token では、同じ organization のほかのリポジトリにある非公開アクションを読み取れません。その場合はアクションを開かず、実行を手動での確認の対象とします（`external-action-not-opened`）。JavaScript アクションと Docker アクションのコードはバンドルやイメージの中にあります。その内部は**確認できません。これはこのツールの恒久的な制限です**。読み取れないもの（存在しない、非公開、YAML ではない、上限を超える）は `local-action-not-opened`・`external-action-not-opened`・`subdir-lockfile-unread` として手動での確認の対象とします。Node.js のツールを実行するディレクトリは、そのディレクトリの lockfile で判定します。lockfile がない場合にルートのもので判定するのは、ルートの lockfile に載っているワークスペースのメンバー（npm は `packages["<dir>"]`、pnpm は `importers`、berry の yarn は `@workspace:<dir>`）だけで、それ以外は手動での確認の対象とします（`no-lockfile`）。ディレクトリは `working-directory`・`cd`・`--prefix` を順につなげて求め、つなげられない形式は不明とします。JavaScript アクションと Docker アクションの内部の依存パッケージを確認できないことは、npm とアクションの事案のカードに必ず記載します。
- 定義に書くパッケージの一覧は、このリポジトリのスクリプトで OSV のアドバイザリから作成できます（`pnpm replay:osv MAL-... GHSA-... [--out list.json]`。公開している npm パッケージには**含まれません**）。Ceviora サーバーの OSV 同期と同じ OSV のバケットを読み取り、`match.npm` を出力します。バージョンの範囲しか分からないパッケージがあると終了コード 3 で終了します（この場合の一覧は下限です）。
- 実行が期間内かどうかは、ジョブの試行のどれかが期間中に動いていたかで判定します（ジョブの開始時刻と終了時刻を使い、終了時刻がなければ実行の最終更新まで続いたとみなします）。メタデータの最終更新日時では判定しません。時刻のないジョブは、実行の作成時刻から始まる実行自体の時刻で判定します（`run_started_at` は最後の試行の開始時刻なので使いません）。
- `--until <time>` を付けると、`collect` は期間の終わりより後の実行も調べます。npm の事案では、期間より後の実行で lockfile に影響を受けるバージョンが入るものを手動での確認の対象として一覧に載せます（`lockfile-hit-after-period`）。ローテーションの確認では、一覧にある最後の実行と比較します。
- `card` が読み取るのはファイルだけです。`ceviora-card.json` と `ceviora-card.txt` を書き出します（`--stdout` なら標準出力）。公開リポジトリの場合、公開か非公開かが分からない場合、`CI` が true の場合は、`--show-names` を付けない限りシークレットの名前の代わりに件数を表示します。**`collection.json` と `--inventory` のファイルは伏せ字になりません。名前と実行のデータがそのまま入っています。読み取ったワークフロー・lockfile・アクションのファイルも、ほかのリポジトリの `action.yml` を含めて全文が入っています。リポジトリの外に保存し、共有しないでください。** 出力ファイルはモード 0600 で書き込み、シンボリックリンクを経由した書き込みはしません。
- `--inventory` には、GitHub の「list secrets」の出力を `{"repository": [...], "environments": {"name": [...]}, "organization": [...], "dependabot": [...]}` の形にまとめた JSON ファイルを指定します。使うのは名前と `updated_at` だけです。作成には管理者の権限が必要で、たとえば `gh api "repos/OWNER/NAME/actions/secrets?per_page=100"` で取得できます（100 件を超えるときは全ページの `secrets` を結合）。このファイルを渡すと、ランナーのメモリを読み取る種類の攻撃について、読み取られた可能性のあるシークレットの上限が分かります。各シークレットが事案の後に更新されたかどうかも確認します（同じ名前が複数の場所にあるときは最も古い `updated_at` を使用）。ワークフローで使う environment の一覧は、空の場合も含めてすべて渡してください。`updated_at` のない項目がある場合や、影響を受けたジョブが使った environment の一覧がない場合は、カードに `updated_at unknown` とその場所を表示して終了コード 3 で終了します（ほかの理由でカードが未完了なら 2）。environment の名前をワークフローが式で決める場合も、どの environment が使われたかを判断できないため同じ扱いです。organization のリポジトリでは organization の一覧も渡してください。渡さないと、そこにある同じ名前のシークレットを確認していないことをカードに表示しますが、更新が不明なシークレットには数えません。organization の Dependabot シークレットは GitHub では別の一覧になっています（`orgs/ORG/dependabot/secrets`）。影響を受けた実行を Dependabot が開始していた場合は、`dependabot` の一覧に結合してください。どの一覧にもない名前は、削除済みか未設定と表示します。ただし organization のリポジトリの Dependabot シークレットは不明とします。`organization` の一覧が空のときは、organization がないものとして扱います。結合した後もどの一覧にもない名前は、結合済みかどうかをカードから判断できないため不明のままです。手動で確認してください。個人アカウントのリポジトリでは `"organization": []` と書いてください。API の出力をそのまま保存したファイルなど形式が異なるものと、名前の数が `total_count` より少ない一覧は拒否します（終了コード 2）。
- Dependabot の実行もほかの実行と同じように判定します。使われるのは同じ名前の Dependabot シークレットなので、その旨の印を付けます。フォークからのプルリクエストを対象から外すのは公開リポジトリだけで、それ以外では理由 `fork-pull-request` を付けて一覧に載せます。
- 事案の定義は `incidents/` にあります（訓練用のテンプレートも含む）。パッケージの一覧が部分的な定義（`match.partial`）もあり、理由を `unverified` に記載しています。**付属の定義は参考情報で、不完全な場合があります。公式のアドバイザリと照らし合わせてください。** 一部のパッケージは開発元の公表が見つからず、一覧は OSV と npm registry の記録に基づいています（定義に明記）。定義はパッケージが受けた攻撃の記録で、開発元の過失を示すものではありません。誤りを見つけたら issue で報告してください。検証できなかった値は `unverified` に記載し、カードにも表示します。一覧が部分的な定義（`match.partial`）で作成したカードは、検出の有無にかかわらず未完了（終了コード 2）になります。先に手元のアドバイザリの情報で一覧を補ってください。各定義の出典は `sources` に記載しています。パッケージの一覧・コミットの識別子・時刻は出典から抜き出して整形したものです。出典は、GitHub Advisory Database（[CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/)）と OpenSSF Malicious Packages リポジトリ（Apache-2.0）（どちらも OSV.dev 経由を含む）、npm registry のメタデータ、影響を受けたプロジェクトや企業の公表、影響を受けたプロジェクトが回答した issue での第三者の報告、政府機関（CISA）の告知です。使っているのはパッケージ名・バージョン・コミットの識別子・時刻などの事実だけです。詳しくはリポジトリの [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) を参照してください。
- カードに載るのは GitHub のシークレットだけです。OIDC・self-hosted runner のディスク・外部の vault などほかの経路でジョブが取得した認証情報は含みません。`id-token: write` を持つジョブは別の行に表示し、そのジョブを信頼するクラウドアカウントでの確認事項を示します。「updated on GitHub」は GitHub 上でシークレットが更新されたことを示します。古い値の失効は確認しておらず、カードにもそう表示します。
- ファイルから判断できないことは、除外せずに手動での確認の対象とします。プルリクエストのベースのコミット、`pull_request_target` と `workflow_run` の実行（動いたワークフローがそのコミットのものではないため）、解決できない再利用可能なワークフロー、動的な `uses`、lockfile を使わないインストールが該当します。JavaScript アクションと Docker アクションのバンドルやイメージに含まれるパッケージは確認できず、手動での確認の対象にもなりません（恒久的な制限）。

| コード | 意味                                                                                                                                             |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0      | カードが完成し、手動での確認が必要なものがない。対応が完了したという意味ではない                                                                 |
| 2      | 未完了（収集が途中で止まった、期間を網羅していない、事案より前の実行がない、定義の一覧が部分的）か使い方の誤り。結果を判断の根拠にしないこと     |
| 3      | カードは完成したが、手動での確認が必要なものがある（`status: needs-review`）。対象は実行か、`--inventory` を渡しても更新が分からないシークレット |

## 送信する情報と送信しない情報

| コマンド              | 送信する情報                                                                                                                                                                                                                                                                                                          | 送信しない情報                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ceviora-check`       | 公開の npm registry・PyPI・crates.io のパッケージの `{ecosystem, name, version, direct, dev}`、ほかのパッケージがどの直接の依存から入ったか（`paths`。一覧の中の位置で表す）、ref、コミット、lockfile の種類、送信しなかったパッケージの件数、失敗条件のオプション。送信先は `CEVIORA_URL` で、`CEVIORA_TOKEN` を使用 | lockfile 自体。git・tarball（公開レジストリと宣言済みのミラーのものを除く）・ローカル・非公開レジストリのパッケージの名前（送信するのは件数と、一覧のパッケージの一部がそのいずれかから入ることだけで、どれかは送信しない。`Cargo.lock` では lockfile に記録された source で判定する（前述の「Cargo の source replacement」を参照）。`pnpm-lock.yaml` と yarn 3・4 の `yarn.lock` はレジストリを記録しないため、このマシンのレジストリの設定で判定する。読み取る設定は表の下を参照）。`.npmrc` と `.yarnrc.yml` の内容（レジストリの設定だけをこのマシンの中で使用。`uv.lock`・`poetry.lock`・`Cargo.lock` では読み取らない）。ソースコード |
| `ceviora-issues`      | 検出結果から作成した Issue のタイトルと本文。送信先は `GITHUB_API_URL`（https で、`api.github.com` か自分の GHES のホスト）だけで、`GITHUB_TOKEN` を使用                                                                                                                                                              | トークン（ほかのホストに対して）。Ceviora のトークン                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ceviora-workflows`   | なし                                                                                                                                                                                                                                                                                                                  | すべてマシンの中で処理                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ceviora-credentials` | なし                                                                                                                                                                                                                                                                                                                  | すべてマシンの中で処理                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ceviora-vendors`     | なし                                                                                                                                                                                                                                                                                                                  | すべてマシンの中で処理                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ceviora-replay`      | GitHub API への読み取り専用のリクエスト（実行の一覧・ジョブ・ワークフローと lockfile の内容）。送信先は `GITHUB_API_URL` だけで、`GITHUB_TOKEN` を使用。Ceviora には何も送信しない                                                                                                                                    | ログ・シークレットの値・値のハッシュ・実行者のログイン名。トークン（ほかのホストに対して）。collection とカードのファイル                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

このバージョンにはテレメトリがなく、Ceviora サーバーのアドレスも組み込まれていません。`ceviora-check` の送信先は自分で設定した `CEVIORA_URL` だけで、`CEVIORA_TOKEN` を使います（どちらかが未設定なら中止）。`ceviora-issues` と `ceviora-replay` の通信先は `GITHUB_API_URL`（未設定なら `https://api.github.com`）の GitHub API だけで、`GITHUB_TOKEN` を使います。GitHub にはユーザーエージェント `ceviora-issues` か `ceviora-replay` が伝わります。Ceviora プロジェクトやメンテナーに情報を送信するコマンドはありません。

コマンドが起動する外部プログラムはローカルの `git` だけです。`ceviora-credentials` がファイルの一覧と履歴を読み取るために、固定の引数でシェルを介さずに実行します。git の遅延取得は無効にしているため（`GIT_NO_LAZY_FETCH=1`）、ネットワークには接続しません。

`ceviora-check --dry-run` でリクエストの本文が表示されるので、送信する前に内容を確認できます。

非公開とみなす npm パッケージは次のように決まります。

- `package-lock.json` と yarn 1 の `yarn.lock` にはパッケージごとの取得元（`resolved`）が記録されています。送信するのは公開レジストリか `--registry-mirror` で宣言したミラーの tarball だけです。`package-lock.json` で `resolved` のないエントリは既定のレジストリから取得したものとみなし、そのレジストリが非公開なら送信せずに件数だけを数えます。npm は `omit-lockfile-registry-resolved` を設定した場合と、別のパッケージの tarball に同梱されたパッケージの場合に `resolved` を書きません。
- `pnpm-lock.yaml` と yarn 3・4 の `yarn.lock` にはレジストリの記録がないため、照合を実行するマシンのレジストリの設定で決まります。非公開レジストリを使うスコープのパッケージは送信しません。既定のレジストリが非公開の場合は、公開 npm のミラーであることを `--registry-mirror` で宣言するまで照合を中止します（終了コード 2）。
- npm・pnpm・yarn 1 で読み取る設定は、作業ディレクトリ・lockfile と同じディレクトリ・`$HOME` の `.npmrc`、`NPM_CONFIG_USERCONFIG` が指すファイル、環境変数 `npm_config_registry` と `npm_config_@scope:registry` です。`NPM_CONFIG_USERCONFIG` のファイルは `actions/setup-node` が `registry-url` の指定時に作成します（パスに `${VARIABLE}` が残っているとエラー）。yarn 3・4 では前述のとおり `.yarnrc.yml` を読み取ります。
- `pnpm-workspace.yaml` の `registries`・pnpm のグローバルな `config.yaml`・環境変数 `pnpm_config_*`・npm のグローバルな `npmrc`（`$PREFIX/etc/npmrc`、`NPM_CONFIG_GLOBALCONFIG`）・lockfile を作成したマシンだけにある設定は読み取りません。非公開のスコープがこれらだけで設定されていると、名前とバージョンが**送信されます**。該当するスコープは `--exclude-scope @scope` で指定してください。これらだけで設定された非公開の既定のレジストリも認識できず、スコープのないパッケージは `--exclude-scope` では除外できません。`npm_config_registry`（yarn 3・4 では `YARN_NPM_REGISTRY_SERVER`）にそのレジストリを設定すると送信されなくなります。
- 非公開パッケージの tarball に同梱されたパッケージは公開の tarball に同梱されたものと区別できず、既定のレジストリが公開なら送信されます。

公開 npm のミラーは `--registry-mirror <url>` で宣言します。

## GitHub Actions の例

### サーバーを使わない場合

何も送信せずシークレットも必要としない 2 つの検査です。`<40-character commit SHA>` はそれぞれ自分で確認したコミットの SHA（40 桁）に置き換えてください。integrity は `CEVIORA_CLI_VERSION` のバージョンの値です。[リリースノート](https://github.com/ceviora/ceviora/releases)の値と同じことを確かめてください。例のバージョンは 0.2.3 のままです。0.2.3 は一部の秘密鍵を見逃します（[試す](#試す)を参照）。バージョンを 0.2.4 以降に書き換え、integrity もリリースノートにあるそのバージョンの値に書き換えてください。

```yaml
name: ceviora
on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

env:
  CEVIORA_CLI_VERSION: '0.2.3'
  CEVIORA_CLI_INTEGRITY: 'sha512-W27rt9dPyZsnn/kJ/Ca7niAZLCMr/pUmv9aLRoOgENBeWWMrL6hnaxJlQXcy03d1gakEcI55uzpOSl4uBOn7vg=='

jobs:
  ceviora:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<40-character commit SHA> # vX.Y.Z
        with:
          persist-credentials: false
      - uses: actions/setup-node@<40-character commit SHA> # vX.Y.Z
        with:
          node-version: '24'
      - name: Install the CLI (pinned, byte-checked, no install scripts)
        run: |
          set -euo pipefail
          dir="$RUNNER_TEMP/ceviora"
          mkdir -p "$dir"
          cd "$dir"
          npm pack "@ceviora/cli@${CEVIORA_CLI_VERSION}" --json --ignore-scripts --registry=https://registry.npmjs.org/ > pack.json
          set -- ./*.tgz
          [ "$#" -eq 1 ] || { echo "expected exactly one tarball" >&2; exit 1; }
          actual="sha512-$(openssl dgst -sha512 -binary "$1" | base64 -w0)"
          if [ "$actual" != "$CEVIORA_CLI_INTEGRITY" ]; then
            echo "integrity mismatch for @ceviora/cli@${CEVIORA_CLI_VERSION}" >&2
            exit 1
          fi
          npm install --prefix "$dir" --ignore-scripts --no-save --no-audit --no-fund --registry=https://registry.npmjs.org/ "$1"
      - name: Workflow audit
        run: '"$RUNNER_TEMP/ceviora/node_modules/.bin/ceviora-workflows" --fail-on high'
      - name: Committed secrets
        if: ${{ !cancelled() }}
        run: '"$RUNNER_TEMP/ceviora/node_modules/.bin/ceviora-credentials"'
```

### Ceviora のサーバーを使う場合

依存パッケージの照合と、検出結果からの GitHub Issue の作成を加えた例です。この例のバージョンも 0.2.3 のままで、一部の秘密鍵を見逃します。バージョンを 0.2.4 以降に書き換え、integrity もリリースノートにあるそのバージョンの値に書き換えてください。

この例は次の方針で書いています。

- アクションはすべて完全なコミット SHA に固定します（タグは後から動かせるため）。プレースホルダーは自分で確認した SHA に置き換えてください。
- ワークフローの既定の権限は `permissions: {contents: read}` です。`issues: write` は Issue 用のジョブだけに与え、このジョブではリポジトリをチェックアウトしません。自分のコードを扱い Ceviora のトークンを持つジョブには書き込み権限がありません。
- `persist-credentials: false` を指定し、チェックアウト後の `.git/config` にトークンを残しません。
- トリガーには `pull_request_target` ではなく `pull_request` を使います。フォークからのプルリクエストにはシークレットが渡らず、Ceviora のトークンを使うのは同じリポジトリからのプルリクエストのときだけです。
- Issue の同期は既定のブランチへの push と定期実行のときだけ行います（プルリクエストでは `issues` ジョブをスキップ）。検出結果はアーティファクトで渡します。
- CLI はチェックアウト先の外（`$RUNNER_TEMP/ceviora`）にインストールします。`--ignore-scripts` を付け、公開レジストリと正確なバージョンを明示します。ダウンロードした tarball のハッシュを照合してからインストールし、`npx` を使わずにそのディレクトリから CLI を実行します。

```yaml
name: ceviora
on:
  push:
    branches: [main] # 自分のリポジトリの既定のブランチ
  pull_request:
  schedule:
    - cron: '17 3 * * *'

permissions:
  contents: read

env:
  CEVIORA_CLI_VERSION: '0.2.3'
  # そのバージョンを確認したときに記録した値（リリースノートの値か、中身を確認した tarball から計算した値）
  CEVIORA_CLI_INTEGRITY: 'sha512-W27rt9dPyZsnn/kJ/Ca7niAZLCMr/pUmv9aLRoOgENBeWWMrL6hnaxJlQXcy03d1gakEcI55uzpOSl4uBOn7vg=='

jobs:
  ceviora:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<40-character commit SHA> # vX.Y.Z
        with:
          persist-credentials: false
          fetch-depth: 0 # ceviora-credentials --history を使う場合だけ必要

      - uses: actions/setup-node@<40-character commit SHA> # vX.Y.Z
        with:
          node-version: '24'

      - name: Install the CLI (pinned, byte-checked, no install scripts)
        run: |
          set -euo pipefail
          dir="$RUNNER_TEMP/ceviora"
          mkdir -p "$dir"
          cd "$dir"
          npm pack "@ceviora/cli@${CEVIORA_CLI_VERSION}" --json --ignore-scripts --registry=https://registry.npmjs.org/ > pack.json
          set -- ./*.tgz
          [ "$#" -eq 1 ] || { echo "expected exactly one tarball" >&2; exit 1; }
          actual="sha512-$(openssl dgst -sha512 -binary "$1" | base64 -w0)"
          if [ "$actual" != "$CEVIORA_CLI_INTEGRITY" ]; then
            echo "integrity mismatch for @ceviora/cli@${CEVIORA_CLI_VERSION}" >&2
            exit 1
          fi
          npm install --prefix "$dir" --ignore-scripts --no-save --no-audit --no-fund --registry=https://registry.npmjs.org/ "$1"

      - name: Workflow audit (local, sends nothing)
        run: '"$RUNNER_TEMP/ceviora/node_modules/.bin/ceviora-workflows" --format json --out workflows-findings.json --fail-on high'

      - name: Dependency check
        # フォークからの PR では実行しない（シークレットが渡らず、トークンも渡してはならない）
        # 上のワークフローの監査が失敗しても実行する（片方の検出でもう片方の検査を省略しない）
        if: ${{ !cancelled() && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) }}
        env:
          CEVIORA_URL: ${{ vars.CEVIORA_URL }}
          CEVIORA_TOKEN: ${{ secrets.CEVIORA_TOKEN }}
        run: '"$RUNNER_TEMP/ceviora/node_modules/.bin/ceviora-check" --findings-out dependencies-findings.json'

      - name: Hand the findings to the Issue job
        if: always() && github.event_name != 'pull_request'
        uses: actions/upload-artifact@<40-character commit SHA> # vX.Y.Z
        with:
          name: ceviora-findings
          path: |
            workflows-findings.json
            dependencies-findings.json
          if-no-files-found: ignore
          retention-days: 1

  issues:
    # 既定のブランチだけ（push / schedule）。プルリクエストでは Issue を作成しない
    needs: ceviora
    if: ${{ !cancelled() && github.event_name != 'pull_request' }}
    runs-on: ubuntu-latest
    permissions:
      contents: read
      issues: write # 書き込み権限を持つ唯一のジョブ。リポジトリはチェックアウトしない
    steps:
      - uses: actions/setup-node@<40-character commit SHA> # vX.Y.Z
        with:
          node-version: '24'

      - name: Install the CLI (pinned, byte-checked, no install scripts)
        run: |
          set -euo pipefail
          dir="$RUNNER_TEMP/ceviora"
          mkdir -p "$dir"
          cd "$dir"
          npm pack "@ceviora/cli@${CEVIORA_CLI_VERSION}" --json --ignore-scripts --registry=https://registry.npmjs.org/ > pack.json
          set -- ./*.tgz
          [ "$#" -eq 1 ] || { echo "expected exactly one tarball" >&2; exit 1; }
          actual="sha512-$(openssl dgst -sha512 -binary "$1" | base64 -w0)"
          if [ "$actual" != "$CEVIORA_CLI_INTEGRITY" ]; then
            echo "integrity mismatch for @ceviora/cli@${CEVIORA_CLI_VERSION}" >&2
            exit 1
          fi
          npm install --prefix "$dir" --ignore-scripts --no-save --no-audit --no-fund --registry=https://registry.npmjs.org/ "$1"

      - uses: actions/download-artifact@<40-character commit SHA> # vX.Y.Z
        continue-on-error: true # 最初のジョブが検出結果のファイルを作らなければアーティファクトはない
        with:
          name: ceviora-findings
          path: findings

      - name: Sync Issues
        env:
          GITHUB_TOKEN: ${{ github.token }}
        run: |
          cli="$RUNNER_TEMP/ceviora/node_modules/.bin/ceviora-issues"
          [ -f findings/workflows-findings.json ] && "$cli" sync --input findings/workflows-findings.json --source workflows || true
          [ -f findings/dependencies-findings.json ] && "$cli" sync --input findings/dependencies-findings.json --source dependencies || true
```

補足:

- **公開リポジトリでは Issue を作成しません。** 公開リポジトリの Issue は誰でも読めるため、侵害された依存パッケージや危険なワークフローのような検出結果を修正前に公表することになります。`ceviora-issues` は公開かどうかを GitHub API で確認し、ログには件数だけを出力します。`--allow-public` は Issue を公開してもよい場合にだけ付けてください。
- Issue の作成者が `github-actions[bot]` 以外（GitHub App や別のトークン）の場合は `--bot-login <login>` が必要です。指定しないと `ceviora-issues` は自分が作成した Issue を認識できず、更新もクローズもしません。
- マージの可否を決めるのは `ceviora-check` のステップです（終了コードは前述）。Issue の同期がジョブの結果を変えることはありません。
- このパッケージには `scripts` も依存パッケージもないため、`--ignore-scripts` を付けても支障はありません。以後のバージョンに誤って `scripts` が入った場合の備えにもなります。
- **公開リポジトリでは Actions のログも公開されます。** コマンドの出力もアップロードしたアーティファクトも誰でも読めます。`ceviora-credentials` と `ceviora-workflows` には `--public` を付けてください。`ceviora-credentials` は件数とルール ID だけを出力し、`--show-details` と SARIF を拒否します。`ceviora-workflows` は self-hosted runner の深刻度を medium から high に上げます（出力する検出結果は公開済みのファイルに関するものです）。公開リポジトリの CI では `ceviora-credentials --show-details` を実行しないでください。

## バージョンの固定

インストール手順にはバージョン**と** integrity の両方を記載してください。後からの再公開やレジストリ側の変更に気づけるようになります。ダウンロードした tarball の integrity（[インストール](#インストール)の手順と同じく `npm pack` の後に `openssl dgst -sha512 -binary <tgz> | openssl base64 -A` で計算）を記録済みの値と比較します。レジストリの `npm view ... dist.integrity` は tarball についてのメタデータにすぎず、受け取ったファイルが一致することの証明にはなりません。

リリースは GitHub Actions から npm provenance 付きで公開します。最初のバージョンだけは例外です。npm の Trusted Publishing は既存のパッケージにしか設定できないためです。そのバージョンは非推奨なので、以降のバージョンを使ってください。

provenance を確認するには `npm view @ceviora/cli@<version> dist.attestations` が空でないことを確かめます（attestation のないパッケージでも npm 自体はエラーにしません）。さらに、パッケージをインストールしたプロジェクトで `npm audit signatures` を実行して attestation が検証済みと表示されることを確かめるか、レジストリのパッケージのページを確認します。リリースの手順はリポジトリの [`docs/runbooks/cli-publish.md`](../../docs/runbooks/cli-publish.ja.md) にあります。

## ライセンス

MIT。`dist/LICENSE.yaml` は同梱している `yaml` パッケージのライセンス（ISC）です。このパッケージに含まれる第三者のコードは `yaml` だけです。

ほかの企業やプロジェクトの名称は、それぞれの権利者の商標である場合があります。Ceviora はこれらの権利者と提携していません。

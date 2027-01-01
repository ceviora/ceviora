[English](./after-a-breach.md) | 日本語

# 侵害が起きたときの対応: ローテーションするシークレットを調べる

依存パッケージや GitHub Actions のアクションが侵害されたとき、アドバイザリで分かるのは影響の有無までです。どのシークレットが読み取られた可能性があるかは自分で調べる必要があります。`ceviora-replay` は GitHub Actions の実行履歴から次の情報をまとめた「カード」を作成します。

- 侵害されたバージョンやアクションが出回っていた期間にそれを使った実行
- 該当するジョブが使っていたシークレットの**名前**（値は読み取りません）
- 失効の手順（順番付き）と各シークレットのその後の更新状況
- 自動で判定できず手動での確認が必要な実行

[README](../README.ja.md#試す) の最初のコマンドを実行済みなら CLI は `./ceviora-cli/node_modules/.bin/` に入っています。はじめにデモで出力を確認してください。`--inputs` を付けると入力データだけを表示するので、先に自分で判定してから結果と見比べられます。

```sh
ceviora-replay demo --inputs
ceviora-replay demo
```

カードに載るのは読み取られた可能性のあるシークレットです。漏えいの証明にはならず、失効も自動では行いません。

次は自分のリポジトリでの訓練です。使用中のアクションが先週侵害されたと仮定してローテーションが必要になるシークレットを調べます。

まず [`drill-template.json`](../cli/incidents/drill-template.json) を `my-drill.json` にコピーし、期間とアクションをリポジトリで実際に実行したものに書き換えます。環境変数 `GITHUB_TOKEN` には対象リポジトリの fine-grained personal access token を設定します。権限は Actions・Contents・Metadata の読み取りだけにしてください。準備ができたら次のコマンドを実行します。

```sh
ceviora-replay collect --incident my-drill.json --repo owner/name --out ../collection.json
ceviora-replay card --collection ../collection.json --incident my-drill.json --out ../ceviora-card
```

実際の事案でもその事案の定義ファイルを指定して同じ 2 つのコマンドを実行します。

**事案が起きたら早めに実行してください。** GitHub が実行履歴を保持する期間は既定で 90 日です（上限は公開リポジトリは 90 日、非公開リポジトリは 400 日）。事案より前の実行が 1 件も見つからない場合はカードに不完全と表示されます。

出力ファイルにはシークレットの名前が含まれ、`collection.json` にはワークフローの内容も入ります。どちらもリポジトリの外に保存し、共有しないでください。

次の例は 2026 年 10 月に起きた npm パッケージ tensorlake 0.5.144 の侵害を題材に、架空の非公開リポジトリで作成したカードの一部です。`--inventory` には、シークレットの名前と更新日時を記録した[所定の形式](../cli/docs/guide.ja.md#ceviora-replay)のファイルを渡しています。このファイルは管理者が作成します。公開リポジトリや CI では `--show-names` を付けない限り名前の代わりに件数が表示されます。

```text
Runs: 3 collected, 2 affected, 0 to check by hand
  [affected] run 1001 .github/workflows/build.yml (push) aaaaaaaaaa 2026-10-08T01:30:00.000Z
      job build: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
  [affected] run 1002 .github/workflows/release.yml (push) aaaaaaaaaa 2026-10-08T02:20:00.000Z
      job publish: NPM_TOKEN

Secrets in scope, referenced (certain): AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, NPM_TOKEN
Secrets in scope, could have been read (upper bound): DOCS_TOKEN

Revoke, in this order (nothing is revoked automatically):
  1. Stop new CI runs and installs from the affected repositories until the affected versions are gone from the lockfile and the CI cache.
  2. Do not revoke a GitHub token yet. Take the machine off the network, then stop and remove gh-token-monitor (Linux: the systemd user service gh-token-monitor.service, ~/.config/gh-token-monitor and ~/.local/bin/gh-token-monitor.sh; macOS: ~/Library/LaunchAgents/com.user.gh-token-monitor.plist; Windows: the scheduled task gh-token-monitor and %LOCALAPPDATA%\gh-token-monitor): it deletes the home directory when a GitHub token it stole stops working. Revoke the tokens from another machine after that. https://github.com/tensorlakeai/tensorlake/security/advisories/GHSA-8g63-53c9-65j2
  3. Take tensorlake 0.5.143 or 0.5.145, the versions the advisory names, and rebuild the lockfile and the CI cache.

Check that it is done:
  - secret AWS_ACCESS_KEY_ID (certain): updated on GitHub 2026-10-09T08:00:00.000Z
  - secret AWS_SECRET_ACCESS_KEY (certain): updated on GitHub 2026-10-09T08:00:00.000Z
  - secret NPM_TOKEN (certain): NOT updated since 2026-05-02T08:00:00.000Z
  - secret DOCS_TOKEN (possible): NOT updated since 2026-05-02T08:00:00.000Z
```

利用する前に次の制限を確認してください。

- 対象は GitHub Actions だけです。パッケージの照合は npm の lockfile（`package-lock.json`・`pnpm-lock.yaml`・`yarn.lock`）に限ります。
- 付属する事案の定義（[`cli/incidents`](../cli/incidents)）は 49 件です。2026 年の 48 件と、2025 年 3 月の tj-actions/changed-files を収録していますが、この期間の事案をすべて網羅しているわけではありません。うち 24 件はバージョンの一覧が完全ではない可能性があります。その定義で作成したカードは必ず未完了（終了コード 2）になり、該当が 0 件でも影響がなかったとは言えません。内容は参考情報であり、出典と検証できなかった項目も定義に記載しています。すべての定義の表は[事案の定義の一覧](./incident-definitions.ja.md)にあります。一部のパッケージは開発元の公表が見つからず、バージョンの一覧は OSV と npm registry の記録に基づいています（定義に明記）。定義はパッケージが受けた攻撃の記録であり、開発元の過失を示すものではありません。誤りがあれば [Issue](https://github.com/ceviora/ceviora/issues) でお知らせください。ほかの事案の定義はテンプレートから作成してください。
- 一覧に載るのは GitHub のシークレットだけです。OIDC・self-hosted runner のディスク・外部の vault などほかの経路でジョブが取得した認証情報は含みません。
- `updated on GitHub` は GitHub 上でシークレットが更新されたことを示します。古い値が失効済みであることは示さないため、発行元のサービスで確認してください。
- JavaScript アクションと Docker アクションの内部は確認できません。
- ローカルで自分のトークンを使って動作します。Ceviora のサーバーには何も送信せず、失効の操作も行いません。

詳しくは [CLI ガイド](../cli/docs/guide.ja.md#ceviora-replay)を参照してください。

## その他の機能

Ceviora には侵害を検知する機能と侵害時に読み取られるシークレットを減らすための機能もあります。

1. 侵害された依存パッケージの CI での照合（`ceviora-check`）: lockfile で解決されたバージョンに侵害が判明しているものがあれば CI のジョブを失敗させます。サーバーは OSV のデータを同期し、新しいアドバイザリが届くと再照合して通知します。対応する lockfile は `pnpm-lock.yaml`・`package-lock.json`・`yarn.lock`（npm）と `uv.lock`・`poetry.lock`（PyPI）と `Cargo.lock`（crates.io）です。GitHub App はリポジトリごとにルートにある 1 つだけを読み取ります（1 インストールにつき 50 リポジトリまで）。アドバイザリの同期は既定で npm だけが対象です。ほかのエコシステムを追加するには `OSV_SYNC_ECOSYSTEMS` に `npm,pypi` のようにカンマ区切りで指定します（Rust は `crates.io`）。
2. SaaS ベンダーの侵害通知: セキュリティニュースのフィード（RSS と Atom）を取り込み、チームが利用しているベンダーの事案をチームに通知します。既定では無効です。有効にする手順は[サーバーガイド](./docker.ja.md#ベンダーの通知を有効にする)を参照してください。
3. CI の設定の監査（`ceviora-workflows`）: `.github/workflows` にある危険な設定を検出します。ローカルで動作し、外部とは通信しません。
4. シークレットの検出（`ceviora-credentials`）: リポジトリにコミットされたシークレットを検出します。オプションでコミット履歴も調べられます。ローカルで動作し、外部とは通信しません。

npm パッケージは `@ceviora/cli` だけです。`npx ceviora-check` のようにスコープのない名前で実行しないでください。その名前のパッケージは誰でも公開でき、自分のトークンを読み取れる環境で実行されてしまいます。CLI は [CLI ガイドのインストール手順](../cli/docs/guide.ja.md#インストール)に従って検査対象のリポジトリの外にインストールしてください。

通知はアプリ内に表示されます（Socket.IO で届きます）。そのうちメールでも届くのは次の 3 つだけです: 侵害された依存パッケージ、ベンダー自身のフィードで発表された侵害（Docker Compose の構成ではこのフィードを取得しません）、不審な送信（プルリクエストからのものはアプリ内だけ）。宛先はメールアドレスを確認済みのチームのオーナーと管理者です。**ニュースから見つけたベンダーの侵害と既知の脆弱性はメールでは届きません。** メールは設定画面でオフにできますが、「不審な送信」のメールはオフにできません。このほか、チームへの招待と設定画面のテスト送信もメールで送ります。Slack と Webhook は送信先の保存とテスト送信ができます。事案の通知も送るには運用者が `EXTERNAL_NOTIFY_ENABLED` をオンにする必要があります（既定はオフ）。

ダッシュボードでは対応が必要な検出結果の確認のほか、プロジェクトとトークンの管理・ベンダーの購読・通知の設定ができます。

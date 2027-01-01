[English](./README.md) | 日本語

# Ceviora

**依存パッケージが侵害された。どのシークレットを交換すべきか？**

Ceviora は GitHub Actions の実行履歴を調べ、侵害されたパッケージやアクションの影響を受けた可能性のある実行と、そのジョブが使っていたシークレットを一覧にします。オープンソース（MIT ライセンス）で、手元の PC で動きます。Ceviora への登録は不要です。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![CI](https://github.com/ceviora/ceviora/actions/workflows/ci.yml/badge.svg)](https://github.com/ceviora/ceviora/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@ceviora/cli.svg)](https://www.npmjs.com/package/@ceviora/cli)

## 調査結果の例

デモでは、実際に起きた npm パッケージ tensorlake 0.5.144 の侵害（2026 年 10 月）を題材に架空のリポジトリを調べます。調べた実行は 3 件で、うち 2 件に影響を受けた可能性があります。

```text
Before you revoke a token, follow the order of the steps in the card below: this malware deletes the home
directory when a GitHub token that it stole stops working.

Answer:
  To be rotated (an affected job used it, not updated since): NPM_TOKEN
  Consider too, to be safe (no affected job refers to it; upper bound, not updated since): DOCS_TOKEN
  Already updated after the incident: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
```

ここに挙がるのは読み取れる状態にあったシークレットです。漏えいの証明にはならず、Ceviora が自動で失効や交換を行うこともありません。

<details>
<summary>この結果の元になったカード: 実行・ジョブ・対応の順番（抜粋）</summary>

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

手順 2 が済んだら、lockfile の更新やマシンの作り直しを待たずに別のマシンから失効と交換を始めてください。

</details>

## 試す

デモはトークンが不要で、ネットワークにも接続しません。通信するのは、インストール時に npm からパッケージをダウンロードするときだけです。[Node.js](https://nodejs.org/) 22・24・26（各系列の最新版）のいずれかを用意し、新しい空のディレクトリで実行します。

```sh
npm install --prefix ./ceviora-cli --ignore-scripts \
  --registry=https://registry.npmjs.org/ @ceviora/cli@0.2.4 \
  && ./ceviora-cli/node_modules/.bin/ceviora-replay demo
```

同じ事例の調査結果を [ceviora.regalia-jp.io](https://ceviora.regalia-jp.io/ja/) に図で掲載しています。

## 自分のリポジトリを調べる

侵害が起きたら、対象リポジトリの[読み取り専用トークン](./docs/after-a-breach.ja.md)を `GITHUB_TOKEN` に設定します。`--incident` には[付属の事案](./cli/incidents)か自分で書いた定義を指定し、同じディレクトリで実行します。

```sh
./ceviora-cli/node_modules/.bin/ceviora-replay collect --incident tensorlake-2026-10 --repo owner/name --out collection.json
./ceviora-cli/node_modules/.bin/ceviora-replay card --incident tensorlake-2026-10 --collection collection.json
```

早めに実行してください。GitHub が実行履歴を保持する期間は既定で 90 日です。シークレットの一覧を `--inventory` で渡すと、その後に更新されたシークレットと、ほかに読み取られた可能性のあるシークレットも分かります。公開リポジトリを調べた場合や CI で実行した場合は、カードにシークレットの名前の代わりに件数を表示します。名前を表示するには `--show-names` を付けてください。カードの形式は、上の折りたたみにある例と同じです。`Answer:` の行はデモでだけ表示されます。詳しい手順は[侵害が起きたときの対応](./docs/after-a-breach.ja.md)にあります。

侵害が起きる前には、ワークフローの危険な設定とコミットされたシークレットを調べておけます。どちらのコマンドも何も送信しません。

```sh
./ceviora-cli/node_modules/.bin/ceviora-workflows --dir /path/to/repo/.github/workflows
./ceviora-cli/node_modules/.bin/ceviora-credentials --path /path/to/repo
```

## 読み取る情報と制限

- `ceviora-replay` は GitHub API に読み取り専用のリクエストを送ります。Ceviora の開発元には何も送信しません。シークレットは名前だけを読み取り、値は読み取りません。テレメトリもありません。[各コマンドが送信する情報](./cli/docs/guide.ja.md#送信する情報と送信しない情報)
- 作成したファイルの保存先は手元のディスクだけです。シークレットの名前とワークフローの内容を含むため、リポジトリの外に置いてください。
- GitHub 上で更新済みでも、古い値が無効になったとは限りません。発行元のサービスで失効させてください。
- 該当する実行がなくても、影響がなかったとは限りません。調査の対象は GitHub Actions と npm・pnpm・yarn の lockfile で、照合するのは定義に載っているバージョンやアクションだけです。
- CI や日常的な利用では、[パッケージを記録済みの integrity と照合](./cli/docs/guide.ja.md#インストール)してください。
- `ceviora-check` が侵害されたパッケージを検出できるのは、公開データベースの [OSV](https://osv.dev/) に登録された後です。侵害されたアクションは照合しません。[既知の制限の一覧](./docs/limitations.ja.md)

## ツールの一覧

依存パッケージのアラートは、パッケージが侵害されたことを知らせます。`ceviora-replay` はその次の段階として、侵害されたパッケージが CI で何を読み取れる状態にあったかを調べます。

| 用途                                                      | コマンド / 画面       | サーバー |
| --------------------------------------------------------- | --------------------- | -------- |
| 侵害後に交換すべきシークレットの洗い出し                  | `ceviora-replay`      | 不要     |
| ワークフローの危険な設定の検出                            | `ceviora-workflows`   | 不要     |
| リポジトリにコミットされたシークレットの検出              | `ceviora-credentials` | 不要     |
| 侵害が判明している依存パッケージの検出（CI を失敗させる） | `ceviora-check`       | 必要     |
| SaaS ベンダーの侵害通知（既定は無効。設定が必要）         | ダッシュボード        | 必要     |

## サーバーを立てる

ダッシュボードと `ceviora-check` を使うには、自分で運用するサーバーが必要です。サンプルデータ入りのデモは Git と Docker があれば試せます（Linux で動作確認済み。macOS と WSL は未確認）。

```sh
git clone https://github.com/ceviora/ceviora && cd ceviora && ./ceviora demo
```

![デモの概要画面。プロジェクトごとに、侵害された依存と必要な対応が表示される](./docs/images/overview.ja.png)

Chrome・Edge・Firefox で開いてください。Safari では `http://localhost` のログインが維持されないことがあります。デモの停止は `./ceviora demo --stop`、削除は `./ceviora demo --reset` です。実際に運用するサーバーは、クローンしたディレクトリで次のコマンドを実行して構築します。

```sh
./ceviora setup
```

| 操作                 | コマンド                                     |
| -------------------- | -------------------------------------------- |
| 初回の起動           | `./ceviora setup`                            |
| 停止（データは残る） | `docker compose -f docker-compose.yml down`  |
| 再開                 | `docker compose -f docker-compose.yml up -d` |

`./ceviora setup` を実行するのは初回だけです。脆弱性データの初回ダウンロードには 3 時間以上かかる見込みで、完了するまで照合結果は `stale` になります。CI で使うには、サーバーに CI のランナーから届く https のアドレスが必要です。動かしたままコンピューターを再起動した場合は Docker が起動すると自動で再開します。ダッシュボードのログインは 2 要素認証に未対応です。VPN や認証付きプロキシなどを前段に置かずにインターネットへ公開しないでください。続きは[サーバーガイド](./docs/docker.ja.md)、ダッシュボードにデータを表示するための [GitHub の接続](./docs/github-app.ja.md)、[CI への組み込み](./cli/docs/guide.ja.md#github-actions-の例)を参照してください。

## 関連情報

- [CLI ガイド](./cli/docs/guide.ja.md)・[サーバーガイド](./docs/docker.ja.md)・[運用者向けプライバシー情報](./docs/operator-privacy.ja.md)・[開発ガイド](./docs/development.ja.md)・[設計記録](./docs/adr/)
- [コントリビューションガイド](./CONTRIBUTING.ja.md)・[脆弱性の報告](./SECURITY.ja.md)・[変更履歴](./CHANGELOG.md)
- お問い合わせ: 質問は [Discussions](https://github.com/ceviora/ceviora/discussions) へ、不具合の報告は [issue](https://github.com/ceviora/ceviora/issues/new/choose) へお寄せください。メールの宛先は ceviora@regalia-jp.io です。
- [リポジトリ](https://github.com/ceviora/ceviora)に Star を付けておくと後から見つけやすくなります。新しい事案の定義は新しいバージョンに入るため、リリースの Watch も利用できます。
- ライセンス: [MIT](./LICENSE)・[サードパーティのライセンス表示](./THIRD_PARTY_NOTICES.md)。名称とロゴは[商標](./TRADEMARK.ja.md)です。

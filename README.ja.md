[English](./README.md) | 日本語

# Ceviora

**侵害された依存パッケージや GitHub Actions のアクションの影響を調べ、ローテーションすべきシークレットを洗い出します。**

影響を受けた実行とそこで使われていたシークレットを GitHub Actions の実行履歴から一覧にします。オープンソース（MIT ライセンス）で、手元の PC で動きます。Ceviora への登録は不要です。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![CI](https://github.com/ceviora/ceviora/actions/workflows/ci.yml/badge.svg)](https://github.com/ceviora/ceviora/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@ceviora/cli.svg)](https://www.npmjs.com/package/@ceviora/cli)

## 試す

[Node.js](https://nodejs.org/) 22・24・26（各系列の最新版）のいずれかを用意して空のディレクトリで実行します。

```sh
npm install --prefix ./ceviora-cli --ignore-scripts --registry=https://registry.npmjs.org/ @ceviora/cli@0.2.4 && ./ceviora-cli/node_modules/.bin/ceviora-replay demo
```

架空のリポジトリを調べた結果が表示されます。デモは何も送信せず、トークンも不要です。
同じ事例の調査結果を [ceviora.regalia-jp.io](https://ceviora.regalia-jp.io/ja/) に図で掲載しています。

サンプルデータ入りのダッシュボードも試せます。Git と Docker が必要です（Linux で動作確認済み。macOS と WSL は未確認）。

```sh
git clone https://github.com/ceviora/ceviora && cd ceviora && ./ceviora demo
```

![デモの概要画面。プロジェクトごとに、侵害された依存と必要な対応が表示される](./docs/images/overview.ja.png)

Chrome・Edge・Firefox で開いてください。Safari では `http://localhost` のログインが維持されないことがあります。デモの停止は `./ceviora demo --stop`、再開は `./ceviora demo`、削除は `./ceviora demo --reset` です。

## 機能

| 用途                                                      | コマンド / 画面       | サーバー |
| --------------------------------------------------------- | --------------------- | -------- |
| 侵害後にローテーションすべきシークレットの洗い出し        | `ceviora-replay`      | 不要     |
| ワークフローの危険な設定の検出                            | `ceviora-workflows`   | 不要     |
| リポジトリにコミットされたシークレットの検出              | `ceviora-credentials` | 不要     |
| 侵害が判明している依存パッケージの検出（CI を失敗させる） | `ceviora-check`       | 必要     |
| SaaS ベンダーの侵害通知（既定は無効。設定が必要）         | ダッシュボード        | 必要     |

## 自分のリポジトリで使う

CLI をインストールしたディレクトリで実行します。

```sh
./ceviora-cli/node_modules/.bin/ceviora-workflows --dir /path/to/repo/.github/workflows
./ceviora-cli/node_modules/.bin/ceviora-credentials --path /path/to/repo
```

どちらもローカルで動作し、外部には何も送信しません。

侵害が起きたら `ceviora-replay` で次のような一覧を作成します。GitHub Actions の実行履歴を GitHub API から読み取るため、自分で作成した[読み取り専用のトークン](./docs/after-a-breach.ja.md)が必要です。

<details>
<summary>出力例（抜粋）</summary>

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

</details>

作成手順は[侵害が起きたときの対応](./docs/after-a-breach.ja.md)、CI への組み込みは [CLI ガイド](./cli/docs/guide.ja.md#github-actions-の例)を参照してください。

## サーバーを立てる

クローンしたディレクトリで実行します（Docker が必要）。

```sh
./ceviora setup
```

質問に日本語か英語で答えるとサーバーが起動します。ログインしてチーム・プロジェクト・トークンを作成したら [CI で](./cli/docs/guide.ja.md#github-actions-の例) `ceviora-check` を実行します。

脆弱性データの初回ダウンロード（3 時間以上かかる見込み）が完了するまで照合結果は `stale` になります。CI で使うには、サーバーに CI のランナーから届く https のアドレスが必要です。システム要件・更新・バックアップは[サーバーガイド](./docs/docker.ja.md)を参照してください。

起動・停止・再開は同じディレクトリで行います。

| 操作                 | コマンド                                     |
| -------------------- | -------------------------------------------- |
| 初回の起動           | `./ceviora setup`                            |
| 停止（データは残る） | `docker compose -f docker-compose.yml down`  |
| 再開                 | `docker compose -f docker-compose.yml up -d` |

`./ceviora setup` を実行するのは初回だけです。`.env` を変更したときは再開のコマンドで反映します。ただしデータベースのパスワードは変更しないでください（接続できなくなります）。動かしたままコンピューターを再起動した場合は Docker が起動すると自動で再開します。

### GitHub を接続してダッシュボードを使う

GitHub を接続してリポジトリを選ぶと、既定のブランチへの push のたびに Ceviora が lockfile を読み取り、侵害された依存をダッシュボードに表示します。CI の変更は不要です。

1. 読み取り専用の GitHub App を自分で作成します。
2. App の鍵と設定値をサーバーに渡します。
3. ダッシュボードの「設定」→「GitHub 連携」で「GitHub を接続」を押します。

詳しい手順は [GitHub を接続する](./docs/github-app.ja.md)にあります。GitHub から届かないサーバーでの設定も説明しています。

### Ceviora を開発する

Ceviora 自体を開発する場合は次のコマンドから始めます。

```sh
pnpm install
```

続きは[開発ガイド](./docs/development.ja.md)にあります。

## 注意点

- 一覧に載るのは読み取られた可能性のあるシークレットです。漏えいの証明にはならず、ローテーションも自動では行いません。
- 侵害されたパッケージを検出できるのは [OSV](https://osv.dev/) に登録された後です。アクションの侵害は自動では検出できず、新しい事案には[定義ファイル](./docs/after-a-breach.ja.md)の作成が必要です。
- ダッシュボードのログインは 2 要素認証に未対応です。VPN や認証付きプロキシを前段に置かずにインターネットへ公開しないでください。

その他は[既知の制限](./docs/limitations.ja.md)にあります。

## ドキュメント

- [CLI ガイド](./cli/docs/guide.ja.md)・[サーバーガイド](./docs/docker.ja.md)・[運用者向けプライバシー情報](./docs/operator-privacy.ja.md)・[設計記録](./docs/adr/)
- [コントリビューションガイド](./CONTRIBUTING.ja.md)・[脆弱性の報告](./SECURITY.ja.md)・[変更履歴](./CHANGELOG.md)
- お問い合わせ: 質問は [Discussions](https://github.com/ceviora/ceviora/discussions) へ、不具合の報告は [issue](https://github.com/ceviora/ceviora/issues/new/choose) へお寄せください。メールの宛先は ceviora@regalia-jp.io です。
- ライセンス: [MIT](./LICENSE)・[サードパーティのライセンス表示](./THIRD_PARTY_NOTICES.md)。名称とロゴは[商標](./TRADEMARK.ja.md)です。

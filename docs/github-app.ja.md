[English](./github-app.md) | 日本語

# GitHub を接続する

GitHub を接続すると、ダッシュボードにデータが自動で入ります。Ceviora は選んだリポジトリの lockfile を読み取ってリポジトリごとにプロジェクトを作り、侵害された依存を受信箱に表示します。CI の変更もプロジェクトのトークンも不要です。

サーバーが使うのは**自分で作成した GitHub App** です。インストールするだけで使える共用の App はありません。Ceviora の開発元がコードにアクセスできるようになることもありません。作業時間の目安は約 15 分です。

## 始める前に

- サーバーが起動していて、ログインできること（[サーバーガイド](./docker.ja.md)）。
- 依存の照合が有効になっていること。`./ceviora setup` の質問で設定できます。後から設定する場合は[依存の照合を有効にする](./docker.ja.md#依存の照合を有効にする)を参照してください。アドバイザリの初回ダウンロードが完了するまで、結果は完全ではありません。
- Ceviora のチームのオーナーまたは管理者であること。組織のリポジトリを接続する場合は、GitHub でその組織の Owner であることも必要です。

## 1. GitHub App を作成する

GitHub で Settings → Developer settings → GitHub Apps → New GitHub App の順に開きます。組織を接続する場合は、その組織の Settings から始めてください。非公開の App をインストールできるのは、App を所有するアカウントだけです。

| 項目                                                   | 値                                                                                                                                             |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub App name                                        | GitHub で使われていない 34 文字以内の名前。例: 自分のアカウント名に `-dependency-check` を続けたもの                                           |
| Homepage URL                                           | サーバーのアドレス（`.env` の `APP_URL`）                                                                                                      |
| Callback URL                                           | `APP_URL` に `/api/github/install/callback` を続けたもの。例: `https://ceviora.example.com/api/github/install/callback`。登録するのは 1 つだけ |
| Expire user authorization tokens                       | オン                                                                                                                                           |
| Request user authorization (OAuth) during installation | オン                                                                                                                                           |
| Webhook の Active                                      | GitHub からサーバーに届く場合はオン。届かない場合はオフ（[GitHub から届かないサーバー](#github-から届かないサーバー)を参照）                   |
| Webhook URL                                            | `APP_URL` に `/api/github/webhook` を続けたもの                                                                                                |
| Webhook secret                                         | `openssl rand -hex 32` の出力。手順 2 でも使います                                                                                             |
| Repository permissions                                 | Contents: Read-only。Metadata: Read-only は GitHub が自動で追加します。ほかは追加しません                                                      |
| Organization permissions                               | Members: Read-only。接続する本人が Owner であることの確認だけに使います。メンバーの一覧は読み取りも保存もしません                              |
| Subscribe to events                                    | Push                                                                                                                                           |
| Where can this GitHub App be installed?                | Only on this account                                                                                                                           |

作成した App のページで App ID と Client ID を控えます。続けて「Generate a new client secret」、「Generate a private key」の順に押してください。秘密鍵は `.pem` ファイルとしてダウンロードされます。

## 2. サーバーに値を設定する

**秘密鍵。** この鍵を持つ人は、接続したリポジトリのコードと組織のメンバーの一覧を読み取れます。クローンしたディレクトリの外に置いてください。読み取れるのはワーカーだけにします。コンテナの中のワーカーはユーザー 1001 で動きます。ホスト側にもユーザー 1001 がいる場合があるため、ディレクトリは root だけが開けるようにします。次の手順は、Linux で Docker を root で動かしている場合のものです。rootless の Docker と Docker Desktop では確認していません。

```sh
sudo install -d -m 700 /etc/ceviora
sudo install -o 1001 -m 400 ~/Downloads/<the downloaded file>.pem /etc/ceviora/github-app.pem
rm ~/Downloads/<the downloaded file>.pem
```

**設定値。** クローンしたディレクトリの `.env` に追加します。

```sh
GITHUB_APP_ID=<App ID>
GITHUB_APP_SLUG=<the last part of the App's address, github.com/apps/...>
GITHUB_APP_CLIENT_ID=<Client ID>
GITHUB_APP_CLIENT_SECRET=<client secret>
GITHUB_APP_WEBHOOK_SECRET=<webhook secret>
GITHUB_APP_SYNC_ENABLED=true
GITHUB_APP_PRIVATE_KEY_HOST_FILE=/etc/ceviora/github-app.pem
```

次のコマンドで反映します。Docker Compose が鍵を渡すのはワーカーだけです。

```sh
docker compose -f docker-compose.yml up -d
```

## 3. 接続する

1. Ceviora で「設定」→「GitHub 連携」を開き、チームを選びます。
2. 「GitHub を接続」を押します。GitHub の画面でアカウントを選び、「Only select repositories」で照合するリポジトリだけを選んで「Install」を押します。
3. Ceviora に戻ると、「接続の一覧」にアカウントが表示されます。数分後に各リポジトリの状態が表示され、「概要」にプロジェクトが表示されます。

リポジトリのルートに lockfile が必要です。対応しているのは `pnpm-lock.yaml`・`package-lock.json`・`yarn.lock` です。それぞれのエコシステムを有効にしている場合は `uv.lock`・`poetry.lock`・`Cargo.lock` にも対応します。それ以外のリポジトリでは、CI で [`ceviora-check`](../cli/docs/guide.ja.md#github-actions-の例) を実行してください。照合するリポジトリは、接続したアカウント 1 つにつき最大 50 件です。

Ceviora は、アカウント名・接続した人の GitHub ユーザー ID・リポジトリと既定のブランチの名前・依存パッケージの名前とバージョンを保存します。lockfile とコードは保存しません。詳細は[運用者向けプライバシー情報](./operator-privacy.ja.md)を参照してください。

## GitHub から届かないサーバー

手元の PC やプライベートネットワークにあるサーバーには、Webhook が届きません。App の「Active」をオフにし、サーバーから GitHub に問い合わせるようにします。次の例では 10 分ごとに問い合わせます。

```sh
GITHUB_APP_POLL_INTERVAL_MS=600000
```

この行を `.env` に追加し、手順 2 の最後のコマンドをもう一度実行します。この場合も、ブラウザーから Callback URL を開ける必要があります。`http://localhost:33000/api/github/install/callback` でも動作します。

## うまくいかないとき

| 症状                                                             | 対処                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 「この環境では GitHub の接続が設定されていません。」と表示される | `.env` に `GITHUB_APP_SLUG`・`GITHUB_APP_CLIENT_ID`・`GITHUB_APP_CLIENT_SECRET` のどれかがないか、`up -d` でコンテナを再作成していません                                                                                                                                                                                                                                           |
| リポジトリの一覧が表示されない                                   | `docker compose -f docker-compose.yml logs worker` でログを確認します。多くの場合、`GITHUB_APP_PRIVATE_KEY_HOST_FILE` が未設定か、鍵の所有者かモードが誤っているか、`GITHUB_APP_ID` がありません。`GITHUB_APP_PRIVATE_KEY_FILE` は空のままにします（値があるとこちらが優先されます）。直した後は `docker compose -f docker-compose.yml up -d --force-recreate worker` を実行します |
| 接続の操作が終わってもアカウントが表示されない                   | 「GitHub に導入済みの account を接続」を押します。組織の場合は、GitHub でその組織の Owner である必要があります                                                                                                                                                                                                                                                                     |
| push しても何も変わらない                                        | 対象は既定のブランチへの push だけです。App のページの Advanced → Recent Deliveries で、Webhook が届いたかを確認します                                                                                                                                                                                                                                                             |
| `up` で bind source path does not exist と表示される             | `GITHUB_APP_PRIVATE_KEY_HOST_FILE` のパスが誤っています。絶対パスで指定してください                                                                                                                                                                                                                                                                                                |

鍵が漏えいした場合は、App のページで新しい鍵を作り、すぐに古い鍵を削除してください。App に 1 つしかない鍵は GitHub で削除できないため、先に新しい鍵を作ります。サーバーの設定はその後で変更します。同じページで Webhook URL が自分のサーバーのままかを確認し、Webhook secret も作り直します。その後で手順 2 をやり直します。ワーカーは読み込んだ鍵を使い続けるため、コンテナも作り直してください。

```sh
docker compose -f docker-compose.yml up -d --force-recreate worker
```

接続を解除するには、GitHub で App をアンインストールします。30 日後に、ワーカーが接続とそこから作られたプロジェクトを削除します。それまでは鍵と `GITHUB_APP_*` の設定を残してください。これらがないとデータは削除されません。削除が終わったら、`.env` の `GITHUB_APP_PRIVATE_KEY_HOST_FILE` を空にして手順 2 の `up` のコマンドを実行し、最後に鍵のファイルを消します。

各シークレットの交換・メトリクス・サーバーでの GitHub Actions ワークフローの点検については、[運用手順書](./runbooks/github-app.ja.md)を参照してください。

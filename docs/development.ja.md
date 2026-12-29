[English](./development.md) | 日本語

# Ceviora を開発する

Ceviora を使うだけならこのガイドを読む必要はありません。ここでは Ceviora 自体を変更するためにソースから動かす手順を説明します。

必要なもの: Node.js（[`.nvmrc`](../.nvmrc) のバージョン）、pnpm 10（`npm install -g pnpm@10`）、PostgreSQL 16（拡張機能は不要）、Redis。PostgreSQL と Redis は `docker-compose.dev.yml` でまとめて起動でき、その場合は Docker と Docker Compose も必要です。Node.js の対応範囲は `package.json` の `engines` にあります。セキュリティ修正を含む 22.23.4・24.22.1・26.15.1 が各系列の下限です。使用する系列の最新版を使ってください。

```bash
git clone https://github.com/ceviora/ceviora
cd ceviora
pnpm install

cp .env.example .env
```

`.env` の `POSTGRES_PASSWORD`・`CEVIORA_APP_DB_PASSWORD`・`REDIS_PASSWORD` にランダムな値を設定します（例: `openssl rand -hex 24`）。`DATABASE_URL` のパスワードには `CEVIORA_APP_DB_PASSWORD` の値を使います。シークレット（`JWT_SECRET` と `JWT_REFRESH_SECRET`）にある `change-in-production` のプレースホルダーはすべて 32 文字以上のランダムな値に置き換えてください（`openssl rand -hex 32`）。値はシークレットごとに変えます。`JWT_SECRET` と `JWT_REFRESH_SECRET` がプレースホルダーのままの場合や短すぎる場合はサーバーが拒否します。ほかのシークレットも同じように注意して設定してください。`.env` は絶対にコミットしないでください。

```bash
docker compose -f docker-compose.dev.yml up -d postgres redis
pnpm db:generate
pnpm db:push
pnpm db:seed
```

`pnpm db:seed` は開発専用のコマンドで、サンプルデータと開発用ユーザーを追加します。パスワードには `SEED_ADMIN_PASSWORD` と `SEED_USER_PASSWORD` の値を使います。未設定の場合は自動生成して `.env.seed.local` に保存します（モード 600、git の管理対象外）。PostgreSQL は 127.0.0.1:35433、Redis は 127.0.0.1:36379 で待ち受けます。

続いてアプリを起動します。URL は http://localhost:33000 です。別のターミナルで `pnpm worker:dev` を実行するとバックグラウンドジョブも動きます。

```bash
pnpm dev
```

ブラウザでは `localhost` で開いてください。`127.0.0.1` を含むほかのアドレスでは `.env` の `ALLOWED_DEV_ORIGINS` と `APP_URL` で許可するまで開発サーバーにログインできません（どちらも `.env.example` に説明があります）。

`pnpm dev` はすべてのネットワークインターフェースで待ち受けるため、同じネットワークにいるほかの人も開けます。自分のマシンだけに限定するには `.env` に `BIND_HOST=127.0.0.1` を設定します。

アプリのポートは `PORT` で指定します（既定は 33000）。PostgreSQL と Redis のポートは Compose ファイルにあります。そちらを変更したら `.env` の `DATABASE_URL` と `REDIS_URL` も変更してください。

シードで作成される `admin@ceviora.local` のロールは `ADMIN` です。ベンダーカタログ・手動で登録する事案・ニュースのフィードの管理には `SUPER_ADMIN` が必要です。このロールは対象環境のデータベースを `DATABASE_URL` に指定してコマンドラインで付与します。`--apply` を付けなければ変更内容の表示だけを行います。`--apply` は環境変数の `DATABASE_URL` だけを使い、`.env` を自動では読み込みません。開発用データベースでは先に `.env` をサブシェルに読み込みます（デプロイ環境については [`docs/docker.ja.md`](./docker.ja.md) を参照）。

```bash
( set -a; . ./.env; set +a; pnpm -s user:role admin@ceviora.local SUPER_ADMIN --apply )
```

新しいユーザーを作成する場合は次のコマンドを実行します（パスワードは 2 回入力します）。

```bash
( set -a; . ./.env; set +a; pnpm -s user:create you@example.com --role SUPER_ADMIN --apply )
```

本番環境にはシードもサインアップ画面もないため、最初のユーザーは `pnpm user:create` で作成します（[`docs/docker.ja.md`](./docker.ja.md) を参照）。そのユーザーがログインしてチームを作成し、ほかのメンバーを追加します。招待する相手のアカウントも事前に同じ方法で作成しておく必要があります。

### 照合を有効にする

データの取得・送信・行の削除を行うジョブは有効にするまで動きません。例外はニュースのクローラー（`SUPER_ADMIN` が登録したフィードだけを取得し、90 日を過ぎたニュースと 365 日を過ぎた「疑い」の事案を削除）と通知の配信です。`.env` がコピーしたままでも画面は動きますが、アドバイザリの取得・プロジェクトトークンの発行・通知は行われません。依存パッケージの照合を使うには `.env` に次の値を設定します。

```dotenv
UNIFIED_RATE_LIMITING=true                # the write limit of the management API
SUPPLY_CHAIN_TOKEN_ISSUE_ENABLED=true     # issue project tokens for CI
OSV_SYNC_ENABLED=true                     # mirror the OSV advisories (npm unless OSV_SYNC_ECOSYSTEMS says otherwise)
SUPPLY_CHAIN_REMATCH_ENABLED=true         # match new advisories against projects that were checked earlier
SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED=true  # tell the team about findings
```

次に、通知を有効にした時刻を追加します。過去の検出結果が一斉に送信されないように、この時刻より前のものは通知されません。

```bash
printf '\nSUPPLY_CHAIN_FINDING_NOTIFY_SINCE=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> .env
```

その後 `pnpm dev` と `pnpm worker:dev` の両方を再起動します。

この時刻が未設定の場合やタイムゾーン（`Z` または `+09:00`）がない場合、検出結果は一切通知されません。通知やベンダーの確認が無効なときと、ベンダー侵害の情報源を 1 つも読み取れなかったときは、概要と受信箱にその旨が表示されます。ワーカーも無効になっている機能を起動時のログに出力します。

1. 最初の取り込みが終わるまで待ちます。npm のデータは約 23 万件あり、15 分間隔の実行が 10 回ほど必要なので**約 3 時間以上**かかります。その間にプロジェクトとトークンを作成できます。取り込みが終わるまで照合は `stale` を返して終了コード 2 で終わります。結果が空でも問題なしと誤解されないようにするためです。進捗は `ADMIN` か `SUPER_ADMIN` が「管理」の「OSV の同期の状態」で確認できます。
2. プロジェクトを作成して「トークン」タブでトークンを発行し、リポジトリを照合します。

   ```bash
   cd /path/to/your/repository
   CEVIORA_URL=http://localhost:33000 CEVIORA_TOKEN=<the token> node /path/to/ceviora/cli/ceviora-check.mjs --ref main --commit "$(git rev-parse HEAD)"
   ```

3. ベンダーの通知を使うには、`SUPER_ADMIN` が「管理」の「ベンダーカタログ」で標準のカタログを追加し「ニュースのフィード」でフィードを登録します（`CEVIORA_CONTACT_URL` の設定が必要。登録できるのは画面に表示されるドメインだけです）。続いて各チームが「ベンダー」画面で利用中のベンダーを選びます。`VENDOR_INCIDENT_JOB_ENABLED=true` を設定すると照合が始まります。

ほかの設定（GitHub App、Slack と Webhook への送信、古い行を削除する保持期間のジョブ）は [`.env.example`](../.env.example) で説明しています。本番環境で有効にする前に [ADR-0023 の 4 節](./adr/0023-supply-chain-dependency-check.ja.md)と [ADR-0024](./adr/0024-saas-vendor-ci-config-repo-scan.ja.md) の条件を確認してください。

### テストとビルド

```bash
pnpm typecheck
pnpm typecheck:server
pnpm typecheck:full
pnpm lint
pnpm exec vitest run
pnpm test:e2e
pnpm build
pnpm start
```

`pnpm test:e2e` には、起動中のアプリ・Playwright のブラウザ・開発用とは別の Redis も必要です。[`e2e/README.ja.md`](../e2e/README.ja.md) を参照してください。

`tests/integration/**/*.db.test.ts` のテストは実際の PostgreSQL に接続します。接続先は `*_IT_DATABASE_URL` の環境変数（例: `SUPPLY_CHAIN_IT_DATABASE_URL`）から読み取るので、必ず使い捨てのデータベースを指定してください。設定の全体は [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) が参考になります。

技術スタックは次のとおりです（バージョンは `package.json` を参照）。Web は Next.js 16（App Router・React Server Components）とカスタムサーバー（`server.ts`: Node `http`・Next.js・Socket.IO）で、React 19・TypeScript・Tailwind CSS 4 を使います。ワーカー（`worker.ts`）は BullMQ と Redis で動きます。データベースは Prisma 7 と PostgreSQL 16、入力の検証は Zod、テストは Vitest と Playwright です。

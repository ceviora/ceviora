[English](./docker.md) | 日本語

# Ceviora Docker セットアップガイド

以下のコードブロックにはコメントが含まれ、対話モードの zsh はそのままでは受け付けません。macOS や zsh を使う場合は先にそのターミナルで `setopt interactive_comments` を 1 回実行してください。

## コマンド 1 つで試す・構築する

- **サンプルデータで試す**: `./ceviora demo` は架空の会社とパッケージが入った独立した環境を起動します。使えるのは起動したコンピューターからだけです。`.env` は使わず、同じコンピューターにあるほかの Ceviora にも影響しません。
- **自分のサーバーを構築する**: `./ceviora setup` はいくつかの質問に答えると[本番の deploy](#本番の-deploy) の手順を最初のユーザーの作成まで代行します。

どちらも必要なのは Docker（Docker Compose v2.24 以上）だけです。Node.js と pnpm は要りません。最初に表示言語を日本語と英語から選びます（`--lang ja` か `--lang en` で省略可）。オプションの一覧は `./ceviora --help` で確認できます。

`http://localhost` で開く場合は Chrome・Edge・Firefox を使ってください。ログインの Cookie に Secure 属性が付くため Safari ではログインが維持されないことがあります。

## 開発のクイックスタート

Ceviora 自体を開発する人向けの手順です。使うだけなら前の節を参照してください。

1. **リポジトリをクローンしてプロジェクトのディレクトリに移動する**

   ```bash
   git clone https://github.com/ceviora/ceviora
   cd ceviora
   ```

2. **環境ファイルをコピーする**

   ```bash
   cp .env.example .env
   ```

   続けて[開発ガイド](./development.ja.md)に挙げた値を設定します。`POSTGRES_PASSWORD` か `REDIS_PASSWORD` が未設定だと Compose は停止します。`CEVIORA_APP_DB_PASSWORD` が未設定でも停止しませんが、アプリ用のロールが無いデータベースができます。後から値を設定してもロールは追加されません（後述の「既存のボリューム」を参照）。

3. **開発環境を起動する**

   ```bash
   docker compose -f docker-compose.dev.yml up -d postgres redis
   # or
   ./start-dev.sh
   ```

   1 つ目のコマンドで起動するのは PostgreSQL と Redis だけです。続きは[開発ガイド](./development.ja.md)にあります。`./start-dev.sh` はパッケージのインストール・空のデータベースの初期化・アプリの起動もまとめて行います。ポート 33000 を使っているプロセスは確認なしに終了させます。

## 開発環境

開発用の Docker 構成には次のものが含まれます。

- ホットリロード対応の **Next.js 16** アプリケーション
- **PostgreSQL 16**（拡張機能は不要）
- BullMQ のキュー管理に使う **Redis 7**

### サービスの URL

| サービス    | URL                    | ポート |
| ----------- | ---------------------- | ------ |
| Next.js App | http://localhost:33000 | 33000  |
| PostgreSQL  | localhost:35433        | 35433  |
| Redis       | localhost:36379        | 36379  |

Compose のポートはすべてループバックだけに公開されます。`./start-dev.sh` が実行する `pnpm dev` は、`.env` に `BIND_HOST=127.0.0.1` を設定しない限りすべてのネットワークインターフェースで待ち受けます。`app` コンテナの公開先は `APP_PUBLISH_ADDRESS` で決まります（既定は `127.0.0.1`。`docker-compose.yml` と同じ `.env` から読み込みます）。設定するのは開発環境のアプリを別のホストから開く場合だけにしてください。そのホストからはスタックトレースが見えます。

### 既定の認証情報

- **PostgreSQL**: ロールは 2 つあります。アプリは **`ceviora_app`** で接続します（`NOSUPERUSER` で DB の所有者。`.env` の `DATABASE_URL` で指定）。**`ceviora`** はブートストラップ用のスーパーユーザーで、管理用に残しています。パスワードは `.env` の `CEVIORA_APP_DB_PASSWORD` と `POSTGRES_PASSWORD` です。どちらも必須で固定値や既定値はありません。ハードリセットを実行すると乱数で生成されます。

  **初回に `.env` を手動で作る場合**は `openssl rand -hex 24` を 2 回実行し、結果を `CEVIORA_APP_DB_PASSWORD` と `POSTGRES_PASSWORD` に書きます。`DATABASE_URL` のパスワードを `CEVIORA_APP_DB_PASSWORD` の値に揃えてから `docker compose -f docker-compose.dev.yml up -d postgres redis` と `pnpm db:push` を実行してください。手間を省くには `./start-dev.sh --reset-hard` を使います。DB・`.env`・node_modules を削除するため、データが無い環境でだけ実行してください。

- **Redis**: パスワードは `.env` の `REDIS_PASSWORD` です（必須）。`config/redis.conf` には書かれておらず、`docker-compose.dev.yml` が `--requirepass` で渡します。未設定だと Compose は停止します。`./start-dev.sh` と `./reset-dev.sh` は値が無ければ乱数で生成します。値を変えたら Redis のコンテナを再作成してください（`docker compose -f docker-compose.dev.yml up -d redis`。`redis_data` は残ります）。
- **ロールの作成**: 空のボリュームで初めて起動すると `config/postgres/init-db.sql` が `ceviora_app` を作成して DB の所有者にします（マウント先は `/docker-entrypoint-initdb.d/10-init-db.sql`）。`CEVIORA_APP_DB_PASSWORD` が空だとロールは作成されません（ログに出ます）。

  スキーマにベクトルの列は無く、PostgreSQL の拡張機能は不要です。以前のバージョンで入った `vector` 拡張はそのまま残ります。`prisma db push` は削除せず、ここにも削除する処理はありません。

- **既存のボリューム**では初期化スクリプトが動かないため、`scripts/dev-db-migrate-role.sh` で移行します。リポジトリの `.env` を読み書きする**開発環境専用**のスクリプトです。本番構成と pilot は Compose の変数で認証情報を渡しており、移行するデータがありません。

  既定はドライランで、拒否条件の判定も行います。`--apply` の前にアプリとワーカーを停止してください。この名前の systemd ユーザーサービスで動かしている場合は `systemctl --user stop ceviora-dev ceviora-worker-dev` を実行します。`--apply` の後には `docker compose -f docker-compose.dev.yml up -d --no-deps postgres` と `systemctl --user start ...` を実行します。

  `--apply` は pg_dump を取ってからロール・全オブジェクトの所有者・`DATABASE_URL` を切り替えます。その後 `ceviora_app` で TCP 接続（scram）して検証します。`.env` に `POSTGRES_PASSWORD` が無ければ生成して管理用のロールに設定します。何度実行しても結果は同じです（冪等）。管理用のセッションは `search_path` を `pg_catalog` に固定します。`public` は `ceviora_app` の所有なので、スーパーユーザーがそこにある演算子やビューを実行しないようにするためです。

- migrate dev のシャドー DB は `CREATEDB` 権限が必要なため `ceviora_app` では作成できません。このリポジトリでは `pnpm db:push`（`prisma db push`）でスキーマを反映します。

## 主なコマンド

### Docker の管理

`pnpm docker:*` のスクリプトはありません。Docker Compose を直接使ってください。

```bash
# Start the development services (PostgreSQL and Redis; add `app` to run the app in a container too, after `pnpm install`
# on the host: the container uses the host's lib/ with the generated Prisma client)
docker compose -f docker-compose.dev.yml up -d postgres redis

# Stop all services
docker compose -f docker-compose.dev.yml down

# View logs
docker compose -f docker-compose.dev.yml logs -f

# Execute a command in the app container
docker compose -f docker-compose.dev.yml exec app <command>

# Rebuild the app image
docker compose -f docker-compose.dev.yml build app
```

（`down -v` はデータのボリュームも削除します。空の DB が必要な場合以外は `-v` を付けないでください。）

### データベースの管理

```bash
# Create or update the tables (on the host, with DATABASE_URL in .env)
pnpm db:push

# Seed the database (development only)
pnpm db:seed

# Open Prisma Studio
pnpm db:studio
```

### テスト

```bash
pnpm exec vitest run    # unit tests
pnpm test:e2e           # E2E tests (what they need: e2e/README.md)
```

## 本番の deploy

**必要なもの**: Docker（Docker Compose v2.24 以上）、約 2 GB の空きメモリと約 5 GB のディスク、ローカルのポート 33000・35432・46379。ほかの人も使う場合は TLS 対応のリバースプロキシも必要です。

`./ceviora setup` は手順 1〜3 と最初のユーザーの作成を行います。手動で進める場合、最初のユーザーは `tools` サービス（[後述](#最初のユーザー本番構成)）か、ホストの Node.js（`.nvmrc` のバージョン）と pnpm 10（`npm install -g pnpm@10`）で作成します。

プロキシを置かずこのコンピューターだけで使う場合は手順 1 で `APP_URL=http://localhost:33000` と `TRUSTED_PROXY_HOPS=0` を設定し、必ずそのアドレスで開いてください。ログに `APP_URL` のエラーが 1 件出ますが想定どおりの動作です。http のアドレスではチームへの招待を送れず、メールにリンクも付きません。どちらも https の `APP_URL` が必要です。

1. **本番用の `.env` を作る**

   Compose は次の値を読み込みます。足りない値があると停止しますが、`POSTGRES_*` と `JWT_*` は警告だけで空の値になり、`TRUSTED_PROXY_HOPS` は警告なしで `0` になります。`.env.example` はコピーしないでください。開発用のファイルで、JWT の値は本番の起動時に拒否される仮の値です。`APP_URL` にはアプリを開くオリジンを設定します。次のコマンドは既存の `.env` を上書きしません。

   データの取得・送信・削除を行うジョブは対応するスイッチを追加するまで動きません（説明は `.env.example`）。例外はニュースのクローラー（`SUPER_ADMIN` が登録したフィードだけを取得し、90 日を過ぎたニュースと 365 日を過ぎた「疑い」の事案を削除）と通知の配送です。メールの送信には `SMTP_HOST` が必要です。

   `TRUSTED_PROXY_HOPS` はアプリの前段で `X-Forwarded-For` に追記するリバースプロキシの数です。アプリは 127.0.0.1 だけに公開され `APP_URL` は https なので、通常は 1 です。プロキシがあるのに `0` にすると全員が同じ接続元とみなされます。その状態では成功も含めて全員の合計で 15 分に 5 回ログインがあると、誰もログインできなくなります。実際の数より大きくしないでください。クライアントがこのヘッダで自分の接続元を偽れるようになります。前段にプロキシが無い場合は `0` です。

   ```bash
   ( set -C; umask 077; cat > .env <<EOF
   APP_URL=https://ceviora.example.com
   TRUSTED_PROXY_HOPS=1
   POSTGRES_USER=ceviora
   POSTGRES_DB=ceviora
   POSTGRES_PASSWORD=$(openssl rand -hex 32)
   CEVIORA_APP_DB_PASSWORD=$(openssl rand -hex 32)
   CEVIORA_MIGRATE_DB_PASSWORD=$(openssl rand -hex 32)
   REDIS_PASSWORD=$(openssl rand -hex 32)
   JWT_SECRET=$(openssl rand -hex 32)
   JWT_REFRESH_SECRET=$(openssl rand -hex 32)
   CEVIORA_PROD_POSTGRES_VOLUME=ceviora-prod_postgres_data
   CEVIORA_PROD_REDIS_VOLUME=ceviora-prod_redis_data
   EOF
   )
   ```

   このファイルは保管してください。DB のパスワードは空のボリュームで初めて起動したときに決まります。後から別の値に変えても DB は開けません。

2. **本番のイメージをビルドする**

   ```bash
   docker compose -f docker-compose.yml --profile migrate build --pull --no-cache app migrate
   ```

   必ず `--pull --no-cache` を付けてください。Dockerfile は `apk upgrade` を実行しますが、Docker は命令文とベースイメージが同じ間は以前のビルド結果を再利用します。そのためキャッシュから作ったイメージには修正済みの脆弱性を含むパッケージが残ることがあります。手順 3 で `--build` を使わないのも同じ理由です。

3. **本番用の docker-compose で起動する**

   ```bash
   docker compose -f docker-compose.yml up -d postgres redis
   docker compose -f docker-compose.yml --profile migrate run --rm -T migrate
   docker compose -f docker-compose.yml up -d
   ```

   **`APP_URL` は必須です。** アプリを開くオリジン（`https://app.example.com`）を指定します。未設定だと `up` も `config` も停止します。この値はメールのリンク・ログインの同一オリジン確認・Socket.IO の CORS オリジンに使われます。**`APP_URL` が無い既存の `.env` では Compose が停止する**ので、次の `up` の前に追加してください。

   本番で `APP_URL` が有効な https のオリジンでない場合や `SMTP_HOST` が未設定の場合は、サーバーとワーカーが起動時にエラーを 1 行出力します。起動はしますが、`SMTP_HOST` が無いとメールは送信されません。`development` と `test` 以外の環境では 465 以外のポートの SMTP に STARTTLS が必須です。対応していないリレーには送信しません。`NEXTAUTH_*` は読み込む処理が無くなったため不要です。

   統合レート制限（unified rate limiter）は `app` で既定で有効です。既存の `.env` に `UNIFIED_RATE_LIMITING=false` があれば削除してください（古い `.env.example` をコピーした場合など）。`true` でない間は本番の起動時にエラーが 1 行出ます。

   `up -d` の前に `docker compose -f docker-compose.yml config | grep VENDOR_INCIDENT` を実行し、`VENDOR_INCIDENT_JOB_ENABLED` が `app` と `worker` の両方で意図した値になっていることを確認してください。有効化の条件を満たすまでは `false` です。2026-11-18 のバージョンから Compose はこの値を `.env` から渡します。開発環境の `.env` を使い回すと、誰も有効にしていないのにジョブが動き出します。

   Compose が `.env` から渡すスイッチは以前より増えています。アップグレード後の最初の `up` の前には `docker compose -f docker-compose.yml config | grep -E '_ENABLED|UNIFIED_RATE_LIMITING|SMTP_HOST|host_ip'` も実行してください。すべてのスイッチが意図した値でレート制限が `true` であることを確認します。`SMTP_HOST` が意図したリレーであることとポートの公開先が意図どおりであることも確認してください。

   **`ceviora_migrate` が表のロックを待つのは最大 5 秒です**（`lock_timeout`。`config/postgres/init-db-prod.sql` で設定）。`migrate` が `canceling statement due to lock timeout`（55P03）で終わった場合は、その表に長いトランザクションがありました。タイムアウトした文は何も変更していないため、`migrate` を再実行すれば残りが反映されます。同期・再照合・保持期間の処理が動いていない時間帯に実行することを推奨します。

   この上限が無いと、長いトランザクションを待つ `ALTER TABLE` の後ろにその表へのすべての読み書きが並びます。その結果アプリ（自身の `lock_timeout` は 10 秒）は CI の照合に 503 を返します。上限は `ceviora_migrate` でログインするすべてのセッションに適用されます。`CONCURRENTLY` のインデックスを手動で作る手順（後述）も対象で、その手順では自分のセッションに限り上限を外します。

   2026-12-12 より前に作った DB にこの設定を入れる方法は 2 つあります。1 つは `init-db-prod.sql` の再実行です（後述。アプリを停止します）。もう 1 つは管理用のロールで `ALTER ROLE ceviora_migrate SET lock_timeout = '5s';` を実行する方法です。こちらは表のロックを取らないためアプリを停止する必要がなく、その後に始まるセッションから有効になります。`SELECT rolconfig FROM pg_roles WHERE rolname = 'ceviora_migrate';` が `{lock_timeout=5s}` を返せば設定済みです。解除するには `ALTER ROLE ceviora_migrate RESET lock_timeout;` を実行します。

   **`up -d` では `migrate` は実行されません。デプロイのたびに、アプリを入れ替える前に必ず `migrate` を実行してください。** その前に手順 2 でイメージをビルドします。`migrate` のイメージにはデプロイするバージョンの `schema.prisma` が入るため、ビルドしないと古いスキーマが push されます。

   `db push` はデータを失う変更を拒否します（データの削除を許可するフラグは付けていません）。手順 3 のとおり `-T` を付けた場合はエラーで終了し、何も変更しません。**`-T` を付けないと確認を求められ、`y` と答えるとその場で削除されます。**

   拒否された場合は**まず `prisma migrate diff` で実行される文を確認してください**。削除されるものがすべて自分で削除すると決めたものである場合に限り、次の (a) か (b) に進みます。

   (a) 削除だけの場合: 新しいアプリに入れ替えます（手順 3 の最後のコマンド）。次にバックアップを取り、`-T` なしで `migrate` を 1 回実行します。警告に出る列を照らし合わせてから答えてください。

   (b) 列や表の追加も含む場合: 拒否されたときは追加も反映されていないため、新しいアプリも新旧を混ぜた構成も動きません。まずアプリとワーカーを停止し、その後でバックアップを取ります。(a) と同じように `-T` なしで `migrate` を 1 回実行し、`up -d` で新しいバージョンを起動します。

   ただし空の表とすべての行が null の列は確認なしで削除されます。そのため**列や表を削除するだけのバージョンでは先にアプリを入れ替え、その後で `migrate` を実行してください**（古いアプリは削除された列を読んで失敗します）。削除と追加の両方があるバージョンでは拒否されなかった場合も (b) に従ってください。

   **そのバージョンから戻すときは順序が逆です。** 先に古いスキーマを push し、その後で古いアプリに戻します。列は戻りますが値は戻りません。`vector` 拡張が無い DB を 2026-12-24 より前のバージョンに戻す場合は、先に管理用のロールで `CREATE EXTENSION vector` を実行する必要があります（pgvector 入りのイメージも必要）。

   `migrate` のイメージはビルド時に schema engine を取り込みます。`PRISMA_ENGINES_MIRROR` を無効にしているため実行時には何もダウンロードせず、ネットワークが無くても動きます。`scripts/smoke-image.sh` は `--network none` での `prisma --version`、`ceviora_migrate` での実際の `db push`、`ceviora_app` で DML は実行でき DDL と `TRUNCATE` は拒否されることを確認します（非公開リポジトリでは `pnpm ci:local --docker` から実行します。公開リポジトリにはこのスクリプトだけがあり、`ci:local` はありません）。

**デプロイ前に手動で作成する部分インデックス（`project_findings_open_key`）**: `prisma db push` は通常の `CREATE INDEX` でインデックスを作成し、その間 `project_findings` への書き込みをブロックします。すでに行がある DB では書き込みをブロックしない方法で先に作成しておきます。`migrate` は作成済みのインデックスを見つけると何もしません。

このインデックスが `schema.prisma` にあるバージョンの `migrate` より前に、表を所有するロール（`ceviora_migrate`）でトランザクションの外で実行します。**そのセッションでは最初に `SET lock_timeout = 0;` を実行してください。** `ceviora_migrate` はロックを最大 5 秒しか待ちません。一方 `CONCURRENTLY` での作成は、どの表のものであっても古いトランザクションがすべて終わるのを待ちます。`CONCURRENTLY` での削除は `project_findings` を使うトランザクションがすべて終わるのを待ちます。そのため同期・再照合・保持期間の処理が 5 秒より長く動いていると `canceling statement due to lock timeout` で失敗し、INVALID のインデックスが残ります。上限を外せば終わるまで待つだけになり、後続の読み書きも止めません。

もう 1 つの部分インデックス `set_components_direct` にこの手順は不要です。`migrate` がその場で作成し、所要時間は 500 万行で約 0.3 秒です。その間 `set_components` への書き込みは待たされます。

```sql
SET lock_timeout = 0;
```

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS project_findings_open_key
  ON project_findings ("projectId", "advisoryId", ecosystem, name, version)
  WHERE "resolvedAt" IS NULL;
-- 有効でなければならない: CONCURRENTLY の作成に失敗すると INVALID の index が残る。消して作り直す
SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE indexrelid = 'project_findings_open_key'::regclass;
```

`migrate` を実行する前に `indisvalid` が `t` であることを確認してください。`f` の場合、`CREATE INDEX` を再実行しても何も起きません（`IF NOT EXISTS` が INVALID のインデックスを見つけてスキップするため）。同じセッション（`lock_timeout` は 0）で `DROP INDEX CONCURRENTLY IF EXISTS project_findings_open_key;` を実行してから `CREATE INDEX` を再実行します。

ロールバックするには、そのセッションで `SET lock_timeout = 0;` を実行した後に `DROP INDEX CONCURRENTLY IF EXISTS project_findings_open_key;` を実行します。このインデックスを名前で参照する処理はありません。ただしこのインデックスを前提に SQL を書いたバージョン（`openFindingsOfProjects` の後続の変更）はインデックスが無いと遅くなります。先にその変更を revert し、その後でインデックスを削除してください。

`partialIndexes` の preview フラグが無いバージョンの `migrate` はこのインデックスを削除しません。そのようなバージョンにロールバックするときは `DROP INDEX CONCURRENTLY` を使って手動で削除してください。このバージョン以降の `migrate` は `schema.prisma` に無い部分インデックスを削除します。

`migrate` の前に読み取り専用の事前チェックでインデックスが存在し有効であることを確認します。デプロイするバージョンをチェックアウトし、`DATABASE_URL` を本番の DB に向けて `pnpm db:preflight` を手動で実行してください。`migrate` のイメージには prisma CLI とスキーマしか無いため、事前チェックは Compose のサービスに含めていません。`DATABASE_URL` は起動前に環境変数で設定しておく必要があります。`.env` ファイルにしか無い値は接続前に終了コード 1 で拒否されます。

`project_findings` に行がある場合、`project_findings_open_key` が無いか INVALID か `schema.prisma` と定義が違えば終了コードは 1 です。表が空（または存在しない）かインデックスが有効なら 0 です。終了コードが 1 のときは `migrate` を実行しないでください。

**リバースプロキシの前提**: リバースプロキシでは `Host` を書き換えず、元の Host のままアプリに渡してください。ログインでは Origin を `NEXT_PUBLIC_APP_URL` / `APP_URL` のオリジンと比較し、どちらも未設定の場合だけ Host と比較します。その場合に Host を書き換えるとログインが 403 になります。クライアント IP の解決には `TRUSTED_PROXY_HOPS` を使います（`.env.example`）。

招待リンクはクエリにシークレットを含みます（`/teams/accept-invitation?token=...`）。ログイン画面へリダイレクトするときの `next` にも入ります。`/teams/accept-invitation` と `/login` ではクエリ全体をログに残さないでください。この 2 つのパスでは Referer 欄のクエリも削除するか、Referer 欄自体を記録しないでください。

### 依存の照合を有効にする

`./ceviora setup` では質問に答えるだけで設定できます。手順 1 の `.env` のままではアドバイザリはダウンロードされず、プロジェクトのトークンも発行できません。[照合を有効にする](./development.ja.md#照合を有効にする)にある設定を `.env` に追加してコンテナを再作成してください（`restart` では `.env` は再読み込みされません）。

```bash
docker compose -f docker-compose.yml up -d
```

続いてログインし、チーム・プロジェクト・トークンを作成します。アドバイザリの初回ダウンロードには約 3 時間以上かかります。完了するまで照合の結果は `stale` で終了コードは 2 です。

既定の対象は npm だけです。`uv.lock`・`poetry.lock`・`Cargo.lock` を照合するには `OSV_SYNC_ECOSYSTEMS` に `npm`・`pypi`・`crates.io` の 3 つをカンマ区切りで設定します。設定しないと、これらの照合結果は `stale` になります。

本番では [ADR-0023 の 4 節](./adr/0023-supply-chain-dependency-check.ja.md)の条件も確認してください。条件にある `SUPPLY_CHAIN_RETENTION_ENABLED=true` と `USER_NOTIFICATION_RETENTION_ENABLED=true` は `./ceviora setup` では設定されません。`.env` に自分で追加してください（古い行を削除する設定です）。

### ベンダーの通知を有効にする

`./ceviora setup` の直後は無効です。次の設定を終えるまでベンダーの侵害は通知されません。

1. `.env` に `CEVIORA_CONTACT_URL`（クローラーの運用者を示す https のページ）と `VENDOR_INCIDENT_JOB_ENABLED=true` を設定し、`docker compose -f docker-compose.yml up -d` を実行します。
2. `SUPER_ADMIN` でログインし、「管理」の「ベンダーカタログ」で標準のカタログを追加して「ニュースのフィード」でフィードを登録します。登録できるのは画面に表示されるドメインだけです。各フィードの利用規約は自分で確認してください。
3. 各チームが「ベンダー」の画面で利用中のベンダーを選びます。

### 日常の操作

| 操作                               | コマンド                                                                                                                |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 稼働状況の確認                     | `docker compose -f docker-compose.yml ps`                                                                               |
| ログの表示                         | `docker compose -f docker-compose.yml logs -f app worker`                                                               |
| 停止（データは残る）               | `docker compose -f docker-compose.yml down`                                                                             |
| 再度の起動、`.env` の変更の反映    | `docker compose -f docker-compose.yml up -d`                                                                            |
| データベースのバックアップ         | `( umask 077; docker compose -f docker-compose.yml exec -T postgres pg_dump -U ceviora -Fc ceviora > ../ceviora.dump )` |
| **データベースも含めてすべて削除** | `docker compose -f docker-compose.yml down -v`                                                                          |

更新するときはバックアップを取り、`git pull` してから手順 2 と 3 をもう一度実行します。バックアップはイメージに取り込まれないようにこのディレクトリの外に置いてください。`.env` のコピーも一緒に保管します。`.env` のパスワードが無いとデータベースを開けません。

### 本番寄りの DB の role（SEC-6。dev・pilot とは別の構成）

- **2 つのロールに分けています**（`config/postgres/init-db-prod.sql`。空のボリュームで初めて起動したときに実行されます）。
  - `ceviora_migrate`: DB とスキーマ `public` の所有者です（`NOSUPERUSER` / `NOCREATEDB` / `NOCREATEROLE` / `NOREPLICATION` / `NOBYPASSRLS`）。このロールで動くのは `prisma db push`（Compose の `migrate` サービス）と、前述の `CONCURRENTLY` のインデックスを手動で作る手順です。`migrate` サービスはプロファイル `migrate` に属するため `up` では起動しません。イメージは `Dockerfile` の `migrate` ステージで、prisma CLI と `schema.prisma` だけを含みます。実行用のイメージには入りません。
  - `ceviora_app`: アプリが実行時に使うロールです。所有者ではなく、`public` の表への `SELECT / INSERT / UPDATE / DELETE` とシーケンスへの `USAGE / SELECT` だけを持ちます。今後 `db push` が作る表とシーケンスにも `ALTER DEFAULT PRIVILEGES FOR ROLE ceviora_migrate` で同じ権限が付きます。`CREATE`（表・インデックス・スキーマ・一時表）・`ALTER` / `DROP`・`TRUNCATE` は実行できません。
  - ブートストラップ用のスーパーユーザー（`POSTGRES_USER`）は管理用です。
- **アプリが DDL と `TRUNCATE` を必要としないこと**は `tests/unit/scripts/app-raw-sql-no-ddl.test.ts` で検査しています。`app/`・`lib/`・`worker.ts`・`server.ts` の raw SQL の先頭が `CREATE` / `ALTER` / `DROP` / `TRUNCATE` / `COPY` / `GRANT` / `REVOKE` / `VACUUM` / `REINDEX` / `REFRESH` なら失敗します。`$*RawUnsafe` の使用は 0 件でなければなりません。

  この前提は `app/`・`lib/`・`worker.ts`・`server.ts` の raw SQL（`$queryRaw` / `$executeRaw`）を調べて確認しました。使っていたのは `SELECT` / `INSERT` / `UPDATE` / `DELETE` と `pg_advisory_xact_lock` と `set_config` だけです。`CREATE` / `ALTER` / `DROP` / `TRUNCATE` / `COPY` はありませんでした。**この前提を崩す変更（新しい raw SQL に DDL や `TRUNCATE` を入れるなど）は `migrate` の側に移します。**

- パスワードは `CEVIORA_APP_DB_PASSWORD` と `CEVIORA_MIGRATE_DB_PASSWORD` の別々の変数で、どちらも必須です。URL に入るため 16 進数にします。どちらかが空の場合や両方が同じ値の場合は初期化が失敗し、コンテナは起動しません（fail closed）。
- **既存の DB（分離前に作ったボリューム。初期化スクリプトは動きません）**: 所有者の変更はロックを取るため、**先にアプリを停止してください**。次に `pg_dump` を取り、管理用のロールで同じ SQL を実行します。SQL は全体が 1 つのトランザクションで、失敗した場合は何も変わりません。何度実行しても結果は同じです（冪等）。

  `ceviora_app` が所有していた DB と表は `ceviora_migrate` に移り、`ceviora_app` に残る権限は DML だけになります。`ceviora_app` がほかの DB を所有していれば、それも `ceviora_migrate` に移ります（本番構成のクラスタには DB が 1 つしかありません）。
  - **停止する条件（fail closed）**: `ceviora_app` が所有する関数、`SECURITY DEFINER` の関数、演算子、ビュー、`ceviora_app` の表のトリガー / ルール / ポリシー、`public` のリレーションで PUBLIC に付与された権限のいずれかが残っている場合です。所有者を移すとこれらは `ceviora_migrate` の権限で動きます。内容を確認して自分で削除してから再実行してください。
  - **所有者が `ceviora_migrate` にならない表が残る場合**も最後に停止します。`ceviora_app` を使い始める前からスーパーユーザーが所有している表などが該当し、そのままでは次の `db push` が `must be owner` で失敗します。`ALTER TABLE <表> OWNER TO ceviora_migrate` で移してから再実行してください（型は `ALTER TYPE`、シーケンスは `ALTER SEQUENCE`）。
  - **管理用の psql で本番構成の DB に接続するときは `PGOPTIONS='-c search_path=pg_catalog,pg_temp'` を付けてください。** `public` を所有するロールが仕込んだ演算子や関数をスーパーユーザーが実行しないようにするためです。

  ```bash
  ( umask 077; docker exec ceviora-postgres-prod sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' > ../ceviora-before-split.dump )
  docker exec -i -e PGOPTIONS='-c search_path=pg_catalog,pg_temp' ceviora-postgres-prod \
    sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < config/postgres/init-db-prod.sql
  ```

  コンテナに `CEVIORA_MIGRATE_DB_PASSWORD` を渡すため、先に新しい変数でコンテナを再作成します（`up -d --no-deps postgres`。ボリュームは残ります）。両方のパスワードに使えるのは英数字と `_` `-` だけです（16 進数）。

- ロールバック: 所有者を `ceviora_app` に戻すには管理用のロールで `REASSIGN OWNED BY ceviora_migrate TO ceviora_app` を実行し、Compose を前のバージョンに戻します。`ceviora_migrate` は残しても構いません（`ALTER ROLE ceviora_migrate NOLOGIN` でログインを止めます）。削除する場合は所有物を戻した後に `REASSIGN OWNED BY ceviora_migrate TO <戻す先>; DROP OWNED BY ceviora_migrate; DROP ROLE ceviora_migrate` を実行します。dev と pilot は 1 つのロール（`init-db.sql`）のままで、この構成の影響を受けません。

### Project 名と volume

- プロジェクト名は `docker-compose.yml` が `name: ceviora-prod`、`docker-compose.pilot.yml` が `name: ceviora-pilot` です。dev（`docker-compose.dev.yml`）には**付けていません**。付けると、ワークツリーのディレクトリ名のプロジェクトから稼働中の dev のプロジェクトを名前で操作できてしまうためです。以前はどれもディレクトリ名（`ceviora`）がプロジェクト名で、ボリュームとネットワークが混ざる可能性がありました（本番構成と dev がどちらも `ceviora_postgres_data` を指していました）。
- データが別のボリュームに移らないようにボリューム名は `name:` で固定しています。pilot は従来の `ceviora_<volume 名>` を使います（`ceviora_postgres-pilot-data` など）。本番構成では `CEVIORA_PROD_POSTGRES_VOLUME` / `CEVIORA_PROD_REDIS_VOLUME` が**必須**です。気づかないうちに空の新しいボリュームへ切り替わるのを防ぎます。新しいホストでは `ceviora-prod_postgres_data` / `ceviora-prod_redis_data` を指定します。

  **ディレクトリ名のプロジェクトで本番構成を動かしてきたホスト**では `docker volume ls` で既存のボリュームを確認し、その名前（例 `ceviora_legacy_prod_postgres`）を設定してから `up` を実行してください。**dev のボリューム（`ceviora_postgres_data`）は指定しないでください。** dev の DB に対して本番構成の Compose を実行してはいけません。

  `CEVIORA_APP_DB_PASSWORD`・`CEVIORA_MIGRATE_DB_PASSWORD`・`REDIS_PASSWORD` も必須です。`REDIS_PASSWORD` が未設定か空だと Compose は停止します。`openssl rand -hex 24` などの英数字で作成し、変更したら `redis`・`app`・`worker` を再作成してください。`app` と `migrate` の `DATABASE_URL` は Compose が組み立てるため、環境変数で渡す必要はありません。

- プロジェクト名を変えた後の最初の `up` の前に、古いプロジェクトのコンテナをコンテナ名で削除します。`container_name` が固定なので、残っていると名前が衝突します。**`-v` は付けないでください。`-p ceviora ... down` も使わないでください。** プロジェクト名が dev と同じホストでは稼働中の dev のコンテナとネットワークまで削除されます。
  - 本番構成: `docker rm -f ceviora-postgres-prod ceviora-redis-prod ceviora-app-prod ceviora-worker-prod`（ボリュームは残ります）。
  - 以前に dev で全サービスを `up` したホストの掃除（replica / sentinel は構成から外しました）: `docker rm -f ceviora-redis-replica-1 ceviora-redis-replica-2 ceviora-redis-sentinel` または `docker compose -f docker-compose.dev.yml up -d --remove-orphans postgres redis`。孤立したボリューム（`redis_replica1_data`・`redis_replica2_data`）の削除は User の承認の後に行います。
- Compose のネットワーク名は変えていません（本番構成は `ceviora-network-prod`）。pilot のネットワークはプロジェクト名が付くため再作成されます。

### 本番イメージの構成（2026-11-10）

- アプリはカスタムサーバー（`server.ts`: Next.js + Socket.IO）で動きます。`pnpm build` は `next build`（`.next`）と `scripts/build-server.mjs` を実行します。後者は esbuild で `dist/server.js` / `dist/worker.js` をバンドルし、`@/` のエイリアスを解決します。node_modules はバンドルしません。バンドルしなかったパッケージがすべて `dependencies` にあることもビルド時に検査します。
- runner ステージは `node dist/server.js` を起動します。アプリのファイルは root の所有で読み取り専用です。実行ユーザー（nextjs）が書き込めるのは `.next/cache` だけです。prisma は `prisma/schema.prisma` だけを含みます。このリポジトリにマイグレーションファイルは無く、`prisma db push` でスキーマを反映します。seed は含みません。npm / npx / corepack は削除しています。
- **サーバーだけでは足りません。** 柱 1・2 のワーカーの処理（OSV の同期・再照合・通知・保持期間、ベンダーの事案、通知の保持期間）は `node dist/worker.js` でしか動きません。ワーカーのコンテナが必要で、`docker-compose.yml` には `worker` サービスがあります。
  - イメージは `app` がビルドする `ceviora-prod-runtime:local` を共有します（`worker` に `build:` は無く、同じタグを 2 回ビルドしません）。**先に `app` をビルドしてください**（手順 2）。イメージが無いと `worker` は起動に失敗します（`pull_policy: never`）。
  - 環境変数は `x-runtime-env` で両方のサービスに渡します。対象は DB・Redis・`CEVIORA_CONTACT_URL`・`VENDOR_INCIDENT_JOB_ENABLED`・`APP_URL`・`SMTP_*`・`EMAIL_FROM`・supply-chain のスイッチ・GitHub App のスイッチと ID です。`x-auth-env`（`JWT_*`）は `app` だけが受け取ります。ワーカーは JWT の値を読みません（`dist/worker.js` のバンドルで確認）。

    **ベンダーの事案のジョブ**: ADR-0024 のスイッチ `VENDOR_INCIDENT_JOB_ENABLED` は既定で無効です。ジョブは `worker` が動かしますが、どちらで読んでも食い違わないように `app` と `worker` に同じ値を渡します。有効にするときは Compose のファイルを編集せず、Compose 用の `.env` で `true` にしてください。`worker` の environment に直接書くと `app` と値が食い違います。

    有効にするときも無効に戻すときも、`.env` を変えてからサービス名を付けずに `docker compose -f docker-compose.yml up -d` を実行して `app` と `worker` を一緒に再作成します。`restart` では環境変数は変わりません。片方だけ再作成すると値が食い違います。外部フィードを取得するスイッチ `VENDOR_INCIDENT_FETCH_ENABLED` は、各ベンダーの規約を確認するまで Compose から渡しません。

    **ワーカーが読む値**: 次の値は `worker` が読み、Compose 用の `.env` から渡します。メールの配送（`SMTP_*`・`EMAIL_FROM`）とメールのリンク（`APP_URL`）、明示的に有効にするジョブ（`OSV_SYNC_ENABLED`・`OSV_SYNC_ECOSYSTEMS`・`SUPPLY_CHAIN_*`・`GITHUB_APP_SYNC_ENABLED`）、任意のポーリング間隔 `GITHUB_APP_POLL_INTERVAL_MS`（ミリ秒。空なら無効）です。スイッチは設定しなければすべて `false` で、`SMTP_*` は空です。スイッチが有効になるのは値が正確に `true` のときだけです。**既定で動くのはクローラー（古いニュースの日次の削除を含む）と通知の配送のジョブだけです。**

    `GITHUB_APP_SYNC_ENABLED` は `app` も読みます。無効の間 `app` はリポジトリ一覧の手動の再取得を 409 `SYNC_STOPPED` で拒否します。

    **同期するエコシステム**: `OSV_SYNC_ECOSYSTEMS` には同期する `npm` / `pypi` / `crates.io` をカンマ区切りですべて書きます。空なら npm です。PyPI を追加するときは `npm` と `pypi` の両方を書いてください。`pypi` だけにすると npm の同期が止まります。本番で PyPI を有効にするかどうかは User が判断します（ADR-0032）。

    GitHub App の同期も同じワーカーで動き、この変数を共有します。`uv.lock` と `poetry.lock` を読むのは `pypi` が一覧にあるときだけで、`Cargo.lock` を読むのは `crates.io` が一覧にあるときだけです。それ以外は `ecosystem-off` を記録します（ADR-0032 §7）。値はワーカーの起動時に 1 度だけ読むため、変更したら `docker compose -f docker-compose.yml up -d` でコンテナを再作成してください。

    エコシステムを有効にした直後は、その最初の OSV の同期が終わるまで App の照合が検出 0 件を返すことがあります。同期後の再照合で検出が追加されます。`app` は管理画面に対象のエコシステムを一覧表示します。

    **GitHub App のシークレット**: 秘密鍵は `worker` だけに渡します。`.env` の `GITHUB_APP_PRIVATE_KEY_HOST_FILE` にホスト側の絶対パスを書くと、Compose がそのファイルを `worker` に読み取り専用でマウントします（手順は [GitHub を接続する](./github-app.ja.md)）。Web のプロセスから秘密鍵が見えると `server.ts` は起動を拒否します。Web 側のシークレット（`GITHUB_APP_CLIENT_SECRET`・`GITHUB_APP_WEBHOOK_SECRET*`）は `app` だけに渡します。

    **両方のサービスに渡す値**: 次の値は `.env` から `app` と `worker` の両方に渡します。保持期間のスイッチ（`AUDIT_LOG_RETENTION_ENABLED`・`CONTACT_DATA_RETENTION_ENABLED`・`SESSION_RETENTION_ENABLED`・`USER_NOTIFICATION_RETENTION_ENABLED`）、クローラーのメトリクスのスイッチ、データベースのタイムアウト、`GITHUB_APP_WORKFLOW_SCAN_ENABLED`、supply-chain の通知の停止スイッチ `SUPPLY_CHAIN_NOTIFY_QUEUE` です。保持期間のスイッチは `true` 以外なら `false` とみなします。監査ログの期間は空ならコードの既定値です。

    `SUPPLY_CHAIN_NOTIFY_QUEUE` は空なら有効です。`app` と `worker` の両方が読むため、`off` にすると `app` のキューへの投入と `worker` の配送・sweep がすべて止まります。行は残ります。再び有効にすると sweep が 24 時間以内の suspicious を配送し、それより古いものは expired として閉じます。

    **`app` だけに渡す値**: `UNIFIED_RATE_LIMITING`（Compose での既定は `true`、コードの既定は無効）、`TRUSTED_PROXY_HOPS`（既定 0）、`CI_CHECK_MAX_CONCURRENCY`、`WS_RATE_LIMIT_*`、`RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS`、`METRICS_SCRAPE_TOKEN*`、`JWT_KEY_ID`、`CEVIORA_DEFAULT_LOCALE`（言語をまだ選んでいないブラウザの表示言語）です。

    `CI_CHECK_MAX_CONCURRENCY` はインスタンスごとの CI チェックの同時処理数です（空なら 4）。スケールアウトする前に、接続プール `DATABASE_CONNECTION_LIMIT`（既定 25）より十分小さい値に設定してください。Compose は `DATABASE_CONNECTION_LIMIT` を渡さないため、この構成のプールは 25 です。同時処理数がプールの半分を超えると `app` は起動時に警告を出します。

    `RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS` はレート制限とアカウントロックが Redis の応答 1 つを待つ時間です（50〜5000 ms、既定 300）。各クライアントの最初の接続を待つ時間の上限も兼ねます。そのため起動後の最初のチェックでは接続にこの時間まで待ち、続けて応答にもこの時間まで待つことがあります。

    **`app` のポートは既定でループバックに公開します**（`APP_PUBLISH_ADDRESS` の既定は `127.0.0.1`）。同じホストのリバースプロキシからはそのまま接続できます。別のホストのプロキシから接続させる場合に限り、そのプロキシだけが到達できるインターフェースのアドレスを `APP_PUBLISH_ADDRESS` に設定してください。`0.0.0.0` にするとポートに直接接続したクライアントが独自の `X-Forwarded-For` を送れます。Docker の公開ポートは ufw を通りません。

    Compose が意図的に渡さない変数（`DEV_AUTH_BYPASS`・`EMAIL_DEV_TRANSPORT`・`VENDOR_INCIDENT_FETCH_ENABLED`）と別の形で読まれる 3 つの変数は、理由付きで `scripts/env-example-exempt.txt` に一覧があります。

  - ワーカーは HTTP を提供しないためイメージの HEALTHCHECK は使わず、Compose の healthcheck で `node dist/worker-healthcheck.js` を実行します。ワーカーは 15 秒ごとにハートビートのファイル（`WORKER_HEARTBEAT_FILE`、既定 `/tmp/ceviora-worker.heartbeat`）を更新します。60 秒より古いかファイルが無ければ終了コードは 1 です。イベントループが止まったワーカーは unhealthy になります。BullMQ に接続できているかは確認しません。
  - `stop_grace_period: 60s` は実行中のジョブを終わらせるための猶予です。ワーカーは SIGTERM を受けると新しいジョブの受け取りをやめ、実行中のジョブを最大 50 秒待ちます。その後データベースを閉じて終了します。途中で打ち切られたジョブは 30〜60 秒後に最初からやり直されます。

    サーバーも同じ動作で上限は 8 秒です（`app/lib/shutdown.ts`）。ただし待つのはサーバー自身が動かしているジョブだけで、この Compose にはありません。処理中の HTTP リクエストと Socket.IO の接続は切断されます。別のオーケストレーターで動かす場合もワーカーには 60 秒以上の猶予を与えてください。

- **クローラー（RSS のスケジューラーとワーカー）は `worker` だけで動かします。** RSS の同期で行う解析（8 MiB で約 0.3 秒）を API / Socket.IO と同じイベントループで実行しないように、`docker-compose.yml` の `app` には `ENABLE_CRAWLER_WORKER=false` と `ENABLE_SCHEDULER=false` を設定しています。
  - `ENABLE_CRAWLER_WORKER=false` の場合 `server.ts` はクローラーのワーカーを起動せず、起動時の確認もそれに従います（無効にした部品は失敗とみなしません。`startCrawlerComponents`）。両方が false なら起動時に「このプロセスはクロールしない。`worker.ts` のプロセスが必要」という警告を 1 回出します。
  - `worker.ts` は `ENABLE_CRAWLER_WORKER` を読まず、常にクローラーのワーカーを起動します。スケジューラーは `ENABLE_SCHEDULER` に従います。
  - 有効な値は `true` / `false` だけで、未設定は true です。**`NODE_ENV=production` では不正な値（`0`・`no` など）を false として扱い、エラーをログに出します**（fail closed。ほかの環境では警告を出して true として扱います）。
  - dev は変えていません（どちらも未設定）。`ceviora-dev` と `ceviora-worker-dev` の両方がクローラーを動かし、スケジューラーの重複はキュー投入時の重複排除で防ぎます。
  - **`app` は `depends_on` で `worker` を起動します。** `up -d app` だけを実行してもクローラーの無い構成にはなりません。ただし `worker` が unhealthy でも `app` は停止しないため、`docker compose ps` で `ceviora-worker-prod` の状態を確認してください。`app` の 2 行を削除すると `app` もクローラーを動かします（`worker` のクローラーと二重になりますが重複排除で防ぎます）。切り替えたら `docker compose up -d app worker` を実行します。
  - **ロールバック（この構成の導入前に戻す）**: 変更を revert した後に `docker compose up -d --remove-orphans` を実行し、Compose に定義の無くなった `worker` のコンテナを削除します。
- 起動に必要な環境変数:
  - `NODE_ENV=production`（`development` / `test` 以外は本番として扱い、検査に通らなければ起動しません）
  - `DATABASE_URL`
  - Redis: `REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD`。本番構成の Compose では `REDIS_PASSWORD` が必須で、Redis にも同じ値を `--requirepass` で渡します。Socket.IO のアダプター・`/api/health`・BullMQ・レート制限はすべて `lib/config/redis.config.ts` の `resolveRedisConnection()` を使います。`REDIS_URL` があれば優先し、URL にパスワードが無ければ `REDIS_PASSWORD` を使います。Compose は `REDIS_URL` にパスワードを入れず `REDIS_PASSWORD` を別に渡します。パスワードの `/`・`#`・`?`・`%` で URL が壊れないようにするためです。
  - `JWT_SECRET`: 32 文字以上で、プレースホルダー（`change-me` など）でない値。`app/lib/auth/jwt-key-policy.ts` で検査し、満たさなければ起動を拒否します。
- ビルドにシークレットは不要です。JWT の鍵は初回利用時に検査します。
- Node.js 25 以降は corepack を同梱しないため、pnpm は `npm install -g` でインストールします。
- 確認方法:
  - ローカル gate の `server-start` ステップは毎回 `node dist/server.js` を本番モードと使い捨ての値で起動します。
  - イメージそのものは `scripts/smoke-image.sh` で確認します（docker build → `trivy image` → サーバーとワーカーのコンテナの起動）。非公開リポジトリでは `pnpm ci:local --docker` で実行します。公開リポジトリに `ci:local` はありません。Dockerfile・依存パッケージ・起動経路を変えた PR では必ず結果を付けてください。

### ビルドしたイメージを配布するとき

イメージには再配布に条件のあるライセンスのサードパーティソフトウェアが含まれます。libvips（LGPL-3.0-or-later。cairo は MPL-1.1）や elkjs（EPL-2.0）などの npm パッケージと、ベースイメージの OS の層です。OS の層は Alpine のパッケージで、busybox など GPL-2.0 のものがあります。

イメージを他の人に渡すときはライセンスの本文を含め、イメージに入っているバージョンに対応するソースを提供してください。ソースはライセンスの求めに応じてイメージと一緒に渡すか、入手できる状態を保つ書面の申し出で提供します。`scripts/license-exceptions.json` が対象にするのは npm の本番の依存パッケージだけで、OS の層は対象外です。

イメージの `/app` には `LICENSE` と `THIRD_PARTY_NOTICES.md` が入っています。コンパイル済みのコードに BSD-2-Clause のコード（FIRST の CVSS v4.0 calculator）が含まれ、バイナリ形式で配布するときも著作権表示・ライセンスの条件・免責事項を添える必要があるためです。イメージを作り直して配布する場合もこの 2 つのファイルを残してください。

ほかの人のためにインスタンスを運用する場合は[運用者向けプライバシー情報](./operator-privacy.ja.md)を参照してください。保存する情報とその期間、外部に送信する内容をまとめています。

### 最初のユーザー（本番構成）

`./ceviora setup` を使うとこのユーザーは自動で作成されます。ホストに Node.js が無い場合は `tools` サービスを使って同じことを手動で行えます。稼働中のバージョンに合わせるため、先にビルドします。

```bash
docker compose -f docker-compose.yml --profile tools build --pull --no-cache tools
docker compose -f docker-compose.yml --profile tools run --rm tools scripts/user-create.ts admin@example.com --name 'First Admin' --role SUPER_ADMIN --apply
```

この場合 `audit_logs` の操作者はコンテナの名前になります。`tools` のイメージにはソース全体が入っているので、レジストリに push しないでください。以下はホストの Node.js を使う手順です。

新しく構築した環境にはユーザーがいません。seed は本番では実行を拒否し、登録画面は無く、招待には既存のユーザーが必要です。最初の `SUPER_ADMIN` はこのリポジトリをチェックアウトした環境から作成します（イメージに `scripts/` は入っていません）。

`DATABASE_URL` には対象環境の DB を指定します（`ceviora_app` の URL）。Compose は PostgreSQL を 127.0.0.1 だけに公開するため、SSH トンネルを使うかホスト上で実行してください。`--apply` を付けるまではドライランです。出力される DB の情報はホストと名前だけです。

最初の行は接続先の URL を画面に表示せずに尋ねるため、シェルの履歴に残りません。`postgresql://ceviora_app:<password>@127.0.0.1:35432/ceviora` の形式で入力します。`<password>` は `CEVIORA_APP_DB_PASSWORD` の値です。1 つ目の `user:create` はドライランです。2 つ目では作成するユーザーのパスワードを 2 回尋ねます。

```bash
pnpm install --frozen-lockfile
(
  printf 'DATABASE_URL: '; read -rs DATABASE_URL || exit 1; echo; export DATABASE_URL
  pnpm -s user:create admin@example.com --name 'First Admin' --role SUPER_ADMIN &&
  pnpm -s user:create admin@example.com --name 'First Admin' --role SUPER_ADMIN --apply
)
```

- パスワードは引数でも環境変数でも受け付けません（シェルの履歴や `ps` に残るため）。ターミナルでは表示せずに 2 回尋ね、パイプの場合は標準入力の 1 行目を使います（`pass show ceviora/admin | pnpm -s user:create ... --apply`）。アプリのパスワード規則（12 文字以上で大文字・小文字・数字・記号を含む）を満たす必要があります。
- メールアドレスは入力したとおりに保存されます。ログインでも大文字と小文字を同じように入力してください。既存のアドレスと大文字・小文字だけが違うアドレスや削除済みユーザーのアドレスは拒否されます。ユーザーは確認済みのアドレスで作成されるため、招待の承諾とメール通知の受信ができます。
- 作成は `audit_logs` に `user.create` として記録されます。実行した OS のユーザーとホストを記録し、メールアドレスとパスワードは記録しません。終了コードは成功なら 0、エラーなら 1 です。
- `--apply` が使うのは環境変数の `DATABASE_URL` だけです（`.env` の値は使いません）。接続先を確実に判別できない URL は拒否します。その場合はパスワードの記号をパーセントエンコードし、ホストとポートを `@` の後ろに書いてください。メールアドレスは引数なのでシェルの履歴と `ps` に残ります。
- 最初のログインの後、管理者が画面でチームを作成します（`ADMIN` と `SUPER_ADMIN` が作成できます）。ほかの人は先に同じコマンドでアカウントを作成してから招待します（ロールの既定は `USER`）。既存のユーザーのロールは `pnpm -s user:role <email> <role> --apply` で変更します。どちらも `DATABASE_URL` を入力したうえで、上の例と同じ括弧の中で実行してください。括弧の外では `--apply` は拒否され、ドライランは `.env` の DB を読みます。
- 間違えて作成した場合は、同じように括弧の中で `pnpm -s user:role <email> USER --apply` を実行してロールを下げます。`database:` の行が対象環境の DB であることを確認してください。アカウントを削除するコマンドはありません。行を無効にするのは DB の管理者の作業です。対象の ID は `audit_logs` の `user.create` の `resourceId` で分かります。

### アカウントを止める

画面もコマンドもありません。DB の管理者として対象環境の DB で次の SQL を実行します。メールアドレスは 2 か所とも停止するアカウントのものに書き換えてください。`UPDATE` はそれぞれ変更した行数を表示します。1 つ目は 1 でなければなりません。

```sql
BEGIN;
UPDATE users
   SET "lockedUntil" = '2999-12-31',
       "failedLoginAttempts" = 0,
       "tokensValidAfter" = now() AT TIME ZONE 'utc'
 WHERE email = 'person@example.com';
UPDATE sessions
   SET "isActive" = false,
       "revokedAt" = now() AT TIME ZONE 'utc'
 WHERE "userId" = (SELECT id FROM users WHERE email = 'person@example.com')
   AND "revokedAt" IS NULL;
COMMIT;
```

- 新しいログインを拒否し、セッションと発行済みのアクセストークンを終了させます。アカウントのデータは残ります。すでに開いているリアルタイム更新の接続は切れません。それも切断するにはアプリを再起動してください。
- `"failedLoginAttempts" = 0` も必要です。失敗回数が 5 以上で残り時間が 15 分以下のロックはパスワードの間違いによるものとみなされ、セッションを終了させません（[ADR-0027](./adr/0027-session-refresh.ja.md)）。
- 通知とプロジェクトのトークンは止まりません。チームのメンバーである間は本人宛てのメールが届き、本人が設定した Slack・webhook の宛先への送信も続きます。画面ですべてのチームからも外してください。最後の OWNER は外せないため、先に別の人を OWNER にします。本人が作成したトークンと控えた可能性のあるトークンも失効させてください。

再びログインできるようにするには次の SQL を実行します。以前のセッションは終了したままです。

```sql
UPDATE users
   SET "lockedUntil" = NULL,
       "tokensValidAfter" = now() AT TIME ZONE 'utc'
 WHERE email = 'person@example.com';
```

## トラブルシューティング

### ポートの衝突

ポートの衝突のエラーが出た場合:

1. ポートを使っているプロセスを確認する: `lsof -i :PORT`
2. 衝突しているサービスを停止するか `ports:` の左側のポートを変更する。開発環境は `docker-compose.dev.yml`、本番は `docker-compose.yml`。`./ceviora setup` は既定のポートでしか使えないため、変更した場合は[本番の deploy](#本番の-deploy) を手動で進める。デモは `./ceviora demo --port 18080`

### データベースに接続できない

1. PostgreSQL のコンテナが healthy であることを確認する: `docker ps`
2. `.env` の DATABASE_URL を確認する
3. DB が存在し接続できることを確認する: `docker exec ceviora-postgres psql -U ceviora -d ceviora_dev -c "SELECT current_database();"`（拡張機能は不要。導入済みの拡張は `SELECT * FROM pg_extension;` で確認できます）

### 権限の問題

権限のエラーが出た場合:

1. スクリプトに実行権限を付ける: `chmod +x scripts/*.sh`
2. Docker デーモンが適切な権限で動いていることを確認する

### メモリの問題

コンテナのメモリが不足する場合:

1. Docker Desktop のメモリの割り当てを増やす
2. アプリケーションにメモリリークが無いか確認する
3. `docker stats` で監視する

ワーカーのコンテナ（`node dist/worker.js`）は GitHub App の同期で顧客の lockfile を読むとき、専用のヒープ上限を持つワーカースレッドで 1 つずつ処理します。上限は `PARSE_HEAP_MB` で、old generation 192 MB と young generation 32 MB の合計です（`app/lib/github-app/lockfile.ts`）。

同期は同時に最大 2 つ動きます。解析に使うメモリは最大 2 x 224 MB = 448 MB で、ワーカー自身の使用量（約 200 MB）に加算されます。ワーカーのメモリ上限は 1 GB 以上にしてください（`docker-compose.yml` は 1G）。ヒープの上限を超える lockfile は `unsupported-lockfile` として報告され、ワーカーは動き続けます。`dist/lockfile-parse-thread.js` は `dist/worker.js` と同じディレクトリに置く必要があります（`pnpm build:server` が両方を出力します）。

## 環境変数

主な環境変数は次のとおりです（ほかの主な変数は `.env.example`）。

- `DATABASE_URL`: PostgreSQL の接続文字列
- `REDIS_URL`: Redis の接続文字列
- `APP_URL`: アプリを開くオリジン（`docker-compose.yml` では必須）
- `JWT_SECRET`: JWT の署名用シークレット
- `NODE_TLS_REJECT_UNAUTHORIZED`: 本番では `0` にしないでください。開発環境以外でこの変数が TLS 証明書の検証を無効にしていると、サーバーとワーカーは起動を拒否します。

## Pilot の PostgreSQL イメージ

pilot も dev と同じ構成です。`config/postgres/init-db.sql` をマウントし、アプリは `ceviora_app` で接続します（`PILOT_APP_DB_PASSWORD`、必須）。`PILOT_POSTGRES_PASSWORD` は管理用のスーパーユーザー `ceviora` のパスワードです。

pilot の Redis は `PILOT_REDIS_PASSWORD` で認証します（必須。英数字）。`--requirepass` と `app-pilot` の `REDIS_PASSWORD` に同じ値が入り、`REDIS_URL` には入れません。変更したら `redis-pilot` と `app-pilot` を再作成してください。`PILOT_JWT_SECRET`（`openssl rand -hex 32`）も設定してください（`JWT_PRIVATE_KEY_FILE` を使う場合は不要）。無くても Compose は何も警告しませんが、アプリは起動しません。Compose は `.env.pilot` もアプリの `.env.local` としてマウントします。空でもよいので先に作成してください。無いと Docker が同じ名前のディレクトリを作ります。

pilot に実データは無い（2026-11-13 確認）ため移行は不要です。将来データのあるボリュームを引き継ぐ場合は、Compose を変える前にロールと所有者を移す手順を別に用意します。先に Compose だけを変えるとアプリが接続できなくなります。`scripts/dev-db-migrate-role.sh` は開発環境専用なので使いません。

`docker-compose.pilot.yml` の PostgreSQL は `postgres:16-alpine`（musl）から `pgvector/pgvector:pg16`（Debian / glibc）に変わりました。C ライブラリが違うため照合順序も変わります。既存の `postgres-pilot-data` ボリュームを引き継ぐ場合は、最初の起動の後に 1 度だけ次を実行してください（新しく作るボリュームでは不要）。

```bash
docker exec ceviora-postgres-pilot psql -U ceviora -d ceviora_pilot -c 'REINDEX DATABASE ceviora_pilot;'
```

ホストのポートは 127.0.0.1:35434 です（dev は 35433、`docker-compose.yml` は 35432）。

## Pilot の監視（Prometheus）: イメージとアラートの確認

Prometheus（メトリクスとアラートルール）は Prometheus 自身の UI（http://127.0.0.1:39091）で確認します。別のマシンからは `ssh -L 39091:127.0.0.1:39091 <host>` を使ってください。Prometheus には認証が無いため、ループバックの外には決して公開しないでください。Prometheus の待ち受けアドレスは 127.0.0.1 のままにします（認証が無く lifecycle API が有効なため）。

pilot にダッシュボードは付属しません。グラフが必要な場合は自分の Grafana を同じホストでホストネットワークを使って起動し（または SSH トンネルで Prometheus に接続し）、Prometheus のデータソースを http://127.0.0.1:39091 に向けます。ホストネットワークでは既定の待ち受けアドレスにネットワークから到達できます。その Grafana もループバックで待ち受けさせ（`GF_SERVER_HTTP_ADDR=127.0.0.1`）、最初に管理者のパスワードを変更してください。

Grafana を含む以前の構成で起動したホストでは、先に残ったコンテナを `docker rm -f ceviora-grafana-pilot` で削除します（前述のプロジェクト名の注意を参照）。

`docker-compose.pilot.yml` の `prom/prometheus` は `latest` を使わず、バージョンとダイジェスト（`<tag>@sha256:...`）で固定しています（SEC-2）。バージョンを上げるときは公開から 2 週間以上たったものを選びます。`docker pull` の後に `trivy image --severity HIGH,CRITICAL --ignore-unfixed` を実行し、件数を PR に書いてください。

Prometheus はホストネットワークで `127.0.0.1:33001`（`app-pilot`）の `/api/metrics` を収集します。認証には `METRICS_SCRAPE_TOKEN_HOST_FILE` のトークンを使います。dev の 33000 は収集しません。

`config/prometheus-*.yml` を変える PR では、gate とは別の手順として、固定したイメージ（`<image>`）で次の 2 つのコマンドを実行して RC を PR 本文に書きます（CRO-2）。`--network none` は外部への通信を防ぎます。トークンのマウントに `/dev/null` を指定しているのは `credentials_file` を読めるようにするためです。

```bash
docker run --rm --network none --entrypoint promtool \
  -v "$PWD/config/prometheus-pilot.yml:/etc/prometheus/prometheus.yml:ro" \
  -v "$PWD/config/prometheus-supply-chain-alerts.yml:/etc/prometheus/rules/supply-chain-alerts.yml:ro" \
  -v "$PWD/config/prometheus-news-alerts.yml:/etc/prometheus/rules/news-alerts.yml:ro" \
  -v /dev/null:/etc/prometheus/metrics-scrape-token:ro \
  <image> check config /etc/prometheus/prometheus.yml
docker run --rm --network none --entrypoint promtool \
  -v "$PWD/config/prometheus-supply-chain-alerts.yml:/r/a.yml:ro" \
  -v "$PWD/config/prometheus-news-alerts.yml:/r/b.yml:ro" \
  <image> check rules /r/a.yml /r/b.yml
```

起動後は 127.0.0.1:39091 で次の API を確認します。`/api/v1/targets` では health が up であること、`/api/v1/rules` ではルールの数と `CevioraRefreshTokenReuseReview` の health を確認します。`/api/v1/query` では `ceviora_auth_refresh_total` と再利用の 30 日の式がエラーにならないことを確認します。

Prometheus が `/api/metrics` を収集できず 401 になる場合は認証を確認してください。`GET /api/metrics` は `Authorization: Bearer <token>`（`METRICS_SCRAPE_TOKEN` / `METRICS_SCRAPE_TOKEN_FILE`）か ADMIN のセッションが無いと 401 を返します。`config/prometheus-pilot.yml` の `ceviora-app` ジョブはトークンファイル（コンテナ内の `/etc/prometheus/metrics-scrape-token`）を送ります。ファイルを 1 つ作成すると Compose が `app` と Prometheus の両方にマウントします（ファイルが無いと `up` は失敗します）。

```bash
openssl rand -hex 32 | tr -d '\n' > config/metrics-scrape-secret
chmod 0644 config/metrics-scrape-secret   # Prometheus は nobody で動くので、読める必要がある。親ディレクトリで制限する
```

**収集用トークンのローテーション**: アプリは現在のトークンに加えて以前のトークンも受け付けます。以前のトークンは `METRICS_SCRAPE_TOKEN_PREVIOUS_FILE` か `METRICS_SCRAPE_TOKEN_PREVIOUS` で指定し、両方あればファイルを優先します。32 文字未満の場合や現在のトークンが無い場合は無視します。

以前のトークンを受け付けるのは `METRICS_SCRAPE_TOKEN_PREVIOUS_EXPIRES_AT` までです。ISO 8601 形式で 7 日先までの未来の日時を指定します。未指定・不正・過去・7 日より先のいずれかなら以前のトークンは使われません。7 日より先の日時を指定しても使われないのは残り 7 日以内になるまでで、恒久的な無効化にはなりません。無効にするにはファイルと日時の両方を削除してください。

値は初回利用時に読み込むためアプリの再起動が必要です。再起動している間は収集に失敗します（認証の 401 は発生しませんがデータも取得できません）。この pilot では Prometheus とアプリが 1 つのトークンファイルを共有します。そのファイルを `>` で上書きして `app-pilot` を 1 回再作成するだけで足ります。以前のトークンは Prometheus が別のコピーを持つ構成のための機能です。

以前のトークンを使ってローテーションする手順は次のとおりです。Compose は以前のトークンのファイル（`METRICS_SCRAPE_TOKEN_PREVIOUS_HOST_FILE`）と期限をアプリに渡します。

```bash
# (1) 旧い値を previous の file に、期限は 7 日以内
cp config/metrics-scrape-secret config/metrics-scrape-secret-previous
export METRICS_SCRAPE_TOKEN_PREVIOUS_HOST_FILE=$PWD/config/metrics-scrape-secret-previous
export METRICS_SCRAPE_TOKEN_PREVIOUS_EXPIRES_AT=$(date -u -d '+2 days' +%FT%TZ)
# (2) 新しい値: 一時ファイルに書いて mv で置き換え、app を作り直す
openssl rand -hex 32 | tr -d '\n' > config/metrics-scrape-secret.new && chmod 0644 config/metrics-scrape-secret.new
mv config/metrics-scrape-secret.new config/metrics-scrape-secret
docker compose -f docker-compose.pilot.yml up -d app-pilot
# (3) Prometheus に新しい file を読ませる（置き換えた file への mount は、再起動して初めて追従する）
docker compose -f docker-compose.pilot.yml restart prometheus-pilot
sha256sum config/metrics-scrape-secret   # 次の行と一致を確かめる（値は出さない）
docker exec ceviora-prometheus-pilot sha256sum /etc/prometheus/metrics-scrape-token
# 127.0.0.1:39091 の /api/v1/targets で job が up であることを確かめる
# (4) 前の token を外し、app を作り直し、もう一度 /api/v1/targets を確かめる（旧い値は 401 になる）
unset METRICS_SCRAPE_TOKEN_PREVIOUS_HOST_FILE METRICS_SCRAPE_TOKEN_PREVIOUS_EXPIRES_AT
rm config/metrics-scrape-secret-previous
docker compose -f docker-compose.pilot.yml up -d app-pilot
```

### Pilot のイメージの更新方針とロールバック

- 更新のきっかけは月 1 回の見直しと High の修正版のリリースです。公開から 2 週間以上たったバージョンを選びます。ベースイメージは 30 日以内に更新されたものを使う方針です。固定したバージョンが 30 日を超えて古いままになる間は、理由と期限を tracked に書きます。
- タグとダイジェストは必ず同時に変更します。`docker pull` の後に `docker inspect --format '{{index .RepoDigests 0}}' <tag>` のダイジェストと一致することを確認してください。
- 対象は prometheus です。grafana は 2026-11-22 に pilot から外しました。pilot の mailhog は `SMTP_HOST` が設定されておらず使う人もいなかったため 2026-11-21 に削除しました。pilot でメールの受信先が必要になったら、保守されているイメージを User の承認を得て追加します。postgres（`pg16`）と redis（`7-alpine`）はメジャーバージョンに追従するタグで、パッチの更新を受け取るために固定していません。メジャーバージョンを上げるときは別の移行手順を作ります。
- ロールバック: `git revert` で戻るのは Compose のイメージだけでボリュームの中身は戻りません。古いバージョンには戻さず、固定したバージョンのまま修正を進めてください。

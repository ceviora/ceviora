[English](./README.md) | 日本語

# Ceviora E2E テスト

Ceviora のダッシュボードの E2E テストです。Playwright で書いています。

## 対象

- サインイン、サインアウト、サインイン中のセッション（`e2e/tests/auth.spec.ts`、`simple-login.spec.ts`）
- smoke の確認: アプリが開くこと、サインイン画面に行けること（`smoke.spec.ts`、`basic-connectivity.spec.ts`）
- ダッシュボードのヘッダ（`dashboard-header.spec.ts`）
- 概要: プロジェクトごとの件数と次にやること（`overview-projects.spec.ts`）
- プロジェクト画面: 検出（`project-findings.spec.ts`）と、workflow の指摘のスクロール（`project-workflow-scroll.spec.ts`）
- スクリプトで確かめられるアクセシビリティの点検。全画面が対象（`a11y.spec.ts`）
- 招待のリンク（`invitation-accept.spec.ts`）
- GitHub App の接続画面と、workflow の点検の画面（`github-connection.spec.ts`、`github-workflow.spec.ts`）

この suite には、見た目の回帰（スクリーンショットの比較）も性能のテストもありません。性能は k6（`k6/`）で確かめます。

## Quick Start

### 前提

- Node.js（`.nvmrc` の版）と pnpm 10
- 33000 番で動いている Ceviora のアプリ（`pnpm dev`）
- `pnpm db:seed` のサンプルデータ。どのテストも最初に `admin@ceviora.local` でサインインする
- PostgreSQL と、開発用ではない使い捨ての Redis。サインインのテストがログインの回数制限をリセットするため。アプリも
  その Redis で起動し、`E2E_REDIS_URL` にアプリの `REDIS_URL` と同じ値を設定する（このマシンのアドレスに限る。compose の
  ファイルにあるポートは拒否される）
- アクセシビリティの点検（`a11y.spec.ts`）では、サインインするアカウントが SUPER_ADMIN で、そのチームにプロジェクトが
  1 件以上あること。どちらも seed では用意されない。seed の `admin@ceviora.local` は `ADMIN` なので `pnpm user:role` で
  上げ（`docs/development.ja.md` を参照）、プロジェクトは「プロジェクト」の画面で追加する

### インストール

```bash
# Install dependencies
pnpm install

# Install Playwright browsers
pnpm exec playwright install
```

### テストの実行

```bash
# Run all tests
pnpm test:e2e

# Run tests with UI mode
pnpm test:e2e:ui

# Run tests in debug mode
pnpm test:e2e:debug

# Run one browser
pnpm test:e2e:chrome
pnpm test:e2e:firefox
pnpm test:e2e:webkit

# Run the mobile projects
pnpm test:e2e:mobile

# View the test report
pnpm test:e2e:show-report
```

## テストの構成

```
e2e/
├── fixtures/           # Test data
│   └── test-data.ts
├── helpers/            # Login rate limit reset, seed password, form readiness, accessibility checks
├── pages/              # Page Object Models
│   ├── base.page.ts
│   ├── dashboard.page.ts
│   └── login.page.ts
├── setup/              # Authentication setup (saves the signed-in state)
│   └── auth.setup.ts
├── tests/              # Test specifications (*.spec.ts)
└── utils/              # Test utilities
    └── test-helpers.ts
```

## 設定

### 環境変数

```bash
E2E_BASE_URL=http://localhost:33000  # Application URL
E2E_REDIS_URL=redis://127.0.0.1:<port>  # Redis of the server under test (same value as the server's REDIS_URL)
CI=true                               # CI environment flag
```

ログインのレート制限: 15 分に 5 回より多くサインインする spec は、login route のカウンターをリセットします（`e2e/helpers/login-rate-limit.ts`）。サーバーは `REDIS_URL` を設定して起動してください（設定が無いと、カウンターはサーバーのメモリにあり、リセットできません）。`E2E_REDIS_URL` には、サーバーの `REDIS_URL` と同じ値を設定します。読むのは `E2E_REDIS_URL` だけです（`.env` は Playwright が読み込み、その `REDIS_URL` は常時起動の開発用 Redis です）。既定値はなく、開発用の Redis（6379 + `BASE_PORT_OFFSET`、既定では 36379。`.env`・`.env.local`・`.env.development`・`.env.development.local` の `REDIS_PORT` も同じ。shell で export した `REDIS_PORT` は読まないので、runner はそこに使い捨てのポートを export してよい）は拒否し、`127.0.0.1`・`::1`・`localhost` 以外の host も拒否します。URL は `redis(s)://host[:port][/db]` の形で、query string は付けられません。
compose のファイルが公開する Redis のポート（開発用の 36379、pilot の 36382、本番寄りの構成の 46379）も拒否します。

### Playwright の設定（`playwright.config.ts`）

- project: setup の project、続いて Chromium、Firefox、WebKit、Mobile Chrome、Mobile Safari
- テストは並列に動き、CI では 2 回まで再試行します
- 失敗したテストのスクリーンショットと動画を残します。trace は最初の再試行のときだけ残します（retries のある CI など）
- テストの timeout は 30 秒、全体は 10 分です
- HTML・JUnit・JSON の reporter

## 新しいテストを書く

### Page Object Model の例

```typescript
export class NewPage extends BasePage {
  readonly element: Locator;

  constructor(page: Page) {
    super(page);
    this.element = page.getByTestId('element');
  }

  async performAction() {
    await this.element.click();
  }
}
```

### テストの例

```typescript
test('new feature test', async ({ page }) => {
  const newPage = new NewPage(page);
  await newPage.goto();
  await newPage.performAction();
  await expect(page).toHaveURL('/expected-url');
});
```

## デバッグ

### 1 つのテストをデバッグする

```bash
PWDEBUG=1 pnpm test:e2e path/to/test.spec.ts
```

### trace を見る

```bash
pnpm exec playwright show-trace trace.zip
```

### Codegen

```bash
pnpm test:e2e:codegen
```

## ベストプラクティス

1. **Page Object を使う**: selector は page のクラスに置く
2. **データを分ける**: テストごとに、作ったデータを片付ける
3. **明示的に待つ**: 適切な待ち条件を使う
4. **意味のある名前**: テストと変数の名前を分かりやすくする
5. **テストを独立させる**: 1 つのテストが他に依存しない

## トラブルシューティング

### よくある問題

1. **接続できない**
   - アプリが動いていることを確かめる
   - 33000 番に届くことを確かめる

2. **timeout**
   - 個別のテストで timeout を延ばす
   - ネットワークの状態を確かめる
   - selector が合っているか確かめる

3. **DB に接続できない**
   - PostgreSQL が 35433 番で動いていることを確かめる
   - 環境の DATABASE_URL を確かめる

## サポート

- テストのログは `test-results/` にあります
- HTML の report は `pnpm test:e2e:show-report` で開きます

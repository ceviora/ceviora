[English](./0022-jwt-rs256-signing.md) | 日本語

# ADR-0022: JWT の署名を RS256 に移し、鍵をデプロイで入れ替えられるようにする

- 状態: 採用（2026-11-11）
- 関連: JWT 鍵は KMS / Vault を前提にし、ローテーション用に JWKS を提供する方針（RS256 の項）

## 背景

- access / refresh / websocket の 3 種類のトークンは、どれも `JWT_SECRET`（HS256 の共有鍵）で署名と検証をしていた。
  - 署名する側と検証する側が同じ秘密を持つので、検証だけを行う側（将来の別サービス・監視・外部の連携先）にも署名の能力を渡すことになる。
  - 鍵を入れ替えると、全員のセッションが一度に切れる。古い鍵での検証を続ける仕組みが無かった。
- RS256 の実装（`app/lib/auth/jwt-rs256.ts`・`jwt-secure.ts`）はあったが、どちらもプロセスのメモリで鍵を作るだけだった。実際の署名には使われず、JWKS の 2 つの route は、どのトークンの検証にも使えない公開鍵を返していた。
- dev の起動スクリプトが固定の `JWT_SECRET` を書いていた（2026-11-11 に修正、#77）。弱い共有鍵は検証の経路でも拒否する必要がある。

## 決定

1. **鍵の置き場所は `app/api/_lib/auth/jwt-keys.ts` の 1 か所。** 署名（`signJwt`）と検証（`verifyJwt`）は、すべてここを通す。`token-claims.ts`（検証）と `app/api/_lib/auth.ts`（署名）は、ここを呼ぶだけにする。
2. **RS256 は、RSA の秘密鍵を設定したときに有効になる。** `JWT_PRIVATE_KEY_FILE`（推奨。secret のマウント）、なければ `JWT_PRIVATE_KEY`（PEM。`\n` のエスケープ可）。
   - 2048 bit 未満の鍵や RSA 以外の鍵は拒否する。
   - ヘッダの `kid` は、公開鍵の RFC 7638 thumbprint を使う（`JWT_KEY_ID` で上書きできる）。
3. **検証は `kid` と `alg` で鍵を選ぶ。**
   - RS256: `kid` が、今の鍵か `JWT_PREVIOUS_JWKS_FILE`（引退した公開鍵の JWKS）にある鍵と一致したときだけ検証する。`kid` が無いトークンは拒否する。
   - HS256: `JWT_SECRET` が設定され、かつ強度の基準（`jwt-key-policy.ts`）を満たすあいだだけ受け付ける。
   - それ以外（`none`、HS512 など）は拒否する。
   - アルゴリズムごとに鍵の種類を固定する（RS256 は RSA の公開鍵 `KeyObject`、HS256 は共有鍵）。トークンが `alg` を選んで、公開鍵を HMAC の秘密として使わせる攻撃（algorithm confusion）を防ぐ。
4. **設定した鍵が読めないときは fail-closed。** HS256 には黙って戻らない。署名は throw し、本番の起動時の検査（`server.ts` の `jwtKeyConfigProblem()`）は起動を止める。
5. **JWKS** は `/api/auth/.well-known/jwks.json`（と互換のための `/api/auth/jwks`）で返す。中身は今の鍵と、まだ受け付けている引退した鍵の公開成分（`kty` / `n` / `e` / `kid` / `alg` / `use`）だけにする。HS256 のあいだは空。
6. **鍵の入れ替えは HTTP では行わない。** `/api/auth/rotate-jwt` は 501 のまま。1 つのプロセスの鍵だけを変えても、ほかのプロセスは古い鍵で署名と検証を続けてしまう。
7. レポートのダウンロード用トークン（`lib/reports/security/ReportSecurity.ts`）は、`REPORT_DOWNLOAD_SECRET`、なければ `JWT_SECRET` で HMAC 署名する。どちらも無いか弱いときは発行も検証もしない。以前の固定の `'fallback-secret'` は削除した。署名の比較も定数時間にした。（2026-11-13 追記: ダウンロード用トークンは、旧機能のレポートとともに #125 で `ReportSecurity.ts` ごと削除した。`REPORT_DOWNLOAD_SECRET` は compose と `.env.example` からも外した。）

## 本番の切り替え手順

前提:

- 鍵の設定を変えたら、必ず**全プロセスを再起動**する。鍵はプロセスごとに最初の利用時に読み、同じ設定のあいだはキャッシュする。マウントしたファイルの中身を同じパスのまま差し替えても、再起動するまでは反映されない。
- **署名を切り替える前に、新しい公開鍵を全プロセスへ配る。** 複数のレプリカや rolling deploy、JWKS をキャッシュする外部の検証者（`Cache-Control: max-age=300`）があると、新しい鍵で発行したトークンを、古い設定のプロセスが `unknown signing key` で 401 にする。refresh token も同じ鍵なので、利用者はログアウトされる。
- `JWT_PREVIOUS_JWKS_FILE` は、秘密鍵が無くても読まれる。そのため、上の順序はコードを変えずに取れる。

### RS256 への切り替え

0. このコードを deploy する。鍵はまだ設定しない（HS256 のまま。動作は変わらない）。
1. 鍵を作る: `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out jwt-private.pem`
2. **公開鍵を先に配る。**
   - 公開鍵を JWKS の形にして `JWT_PREVIOUS_JWKS_FILE` に入れ、全プロセスに deploy する。
   - JWKS の形は、`kid` 付きの `{ "keys": [{ "kty": "RSA", "n": ..., "e": ..., "kid": ... }] }`。`kid` は `JWT_KEY_ID` を使うならその値、使わないなら thumbprint。
   - 外部の検証者がいれば、5 分（JWKS の max-age）以上待つ。
3. **署名を切り替える。**
   - 秘密鍵を secret としてマウントし、`JWT_PRIVATE_KEY_FILE` を設定して全プロセスに deploy する。
   - `JWT_SECRET` / `JWT_REFRESH_SECRET` は残す。
   - 新しいトークンは RS256 で発行される。それまでの HS256 のセッションも有効なまま。
   - 起動時に「HS256 tokens are still accepted」の警告が出る。これは移行中であることの印。
4. **HS256 を終える。**
   - いちばん長いトークンの寿命（`REFRESH_TOKEN_EXPIRES_IN`、既定 30 日）が過ぎたら、`JWT_SECRET` と `JWT_REFRESH_SECRET` の**両方**を外して deploy する。
   - 片方でも残っていると HS256 を受け付け続ける（警告は出続ける）。
   - 終わらせる日（切り替えた日 + 寿命）は、tracked issue に期限付きで書く。
5. **確認する。**
   - `/api/auth/.well-known/jwks.json` が鍵を返す。
   - ログイン後の `access_token` のヘッダが `alg: RS256` で、`kid` が JWKS の鍵と一致する。
   - 起動ログに移行中の警告が出ていない（手順 4 の後）。

### 鍵の入れ替え（rotation）

1. 新しい鍵を作る。`JWT_KEY_ID` を使うなら、新しい値にする。同じ `kid` が違う鍵を指すと、起動を拒否する。
2. 新しい公開鍵を `JWT_PREVIOUS_JWKS_FILE` に足して、全プロセスに deploy する（公開鍵を先に配る）。
3. `JWT_PRIVATE_KEY_FILE` を新しい鍵にし、古い鍵の公開鍵を `JWT_PREVIOUS_JWKS_FILE` に残して deploy する。今の JWKS の出力を、そのまま使える。
4. いちばん長いトークンの寿命が過ぎたら、古い鍵を `JWT_PREVIOUS_JWKS_FILE` から外す。

### rollback

- **署名を HS256 に戻す。**
  - `JWT_PRIVATE_KEY_FILE` を外し、その鍵の公開鍵を `JWT_PREVIOUS_JWKS_FILE` に入れて deploy する。
  - こうすると、発行済みの RS256 のトークンは寿命まで有効なまま、新しいトークンは HS256（`JWT_SECRET` が必要）で発行される。
  - 公開鍵を入れずに秘密鍵の設定だけを外すと、発行済みの RS256 のトークンは 401 になる。
- **コードを revert するときの注意。**
  - 旧コードは HS256 しか検証しない。RS256 を有効にした後でこの変更を `git revert` すると、RS256 のセッションがすべて 401 になる。
  - 先に上の手順で署名を HS256 に戻し、RS256 のトークンの寿命が過ぎてから revert する。

## その他

- レポートのダウンロード用トークン（`ReportSecurity.generateSecureToken` / `verifySecureToken`）は、今は本番のコードから呼ばれていない。将来ダウンロードのリンクを使うなら、`JWT_SECRET` を外す前に `REPORT_DOWNLOAD_SECRET` を設定する。設定しないと、手順 4 の後で発行が失敗する。（2026-11-13 追記: #125 でダウンロード用トークンごと削除したので、この注意はもう当てはまらない。）
- KMS / Vault での署名（鍵をプロセスに置かない方式）は扱っていない。鍵はファイルとしてマウントする。KMS の署名は非同期なので、移るときは `signJwt` と、その呼び出し元（`signAccessToken` → `setAuthCookies` など）を async にする必要がある。分岐を差し替えるだけでは済まない。

## 結果と残り

- 検証だけを行う側には、公開鍵（JWKS）だけを渡せばよくなった。
- 鍵を入れ替えても、既存のセッションは切れない。
- KMS / Vault での署名は 後の作業。

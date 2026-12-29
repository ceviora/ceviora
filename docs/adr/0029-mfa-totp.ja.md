[English](./0029-mfa-totp.md) | 日本語

# ADR-0029: 2 要素認証（TOTP と回復コード）

- 状態: **提案**（2026-11-18）。User の判断「MFA を製品に入れる。ADR から」を受けた TPA の草案。主要な 4 点は User が回答した（下の「User の回答」）。残りの点は ADR の案で進め、運用者による解除の本人確認は PR C の前に決める。
- 関連: ADR-0004（二重 token の認証）、ADR-0022（RS256）、ADR-0027（session の更新）、#187（効かなかった旧い MFA の表示・API・依存の削除と、運用者の `user:role` CLI）

## 背景

旧い実装（`/api/user/mfa`、`app/lib/auth/mfa.ts`、`speakeasy`）は、TOTP の secret を平文の base32 で `users.twoFactorSecret` に保存し、登録の API はパスワードの確認を外したままで、login は MFA を一度も確かめていなかった。設定の画面は「2 要素認証 無効 / 有効」と出していたが、何も守っていなかった。#187 で表示・API・依存を削除した。`users` の 3 列（`twoFactorEnabled` / `twoFactorSecret` / `twoFactorBackupCodes`）は残っている。

## 決定

### 1. 方式と依存

- TOTP（RFC 6238。SHA-1・6 桁・30 秒・secret 160 bit・許容 ±1 step）と回復コード 10 個。WebAuthn / passkey は第 2 段階（dev サーバーは LAN の IP + http で secure context ではなく、rpID の固定に本番の origin の確定が要るため）。
- TOTP は `node:crypto` の HMAC で自前に実装する（約 60 行、依存 0）。RFC 6238 Appendix B と RFC 4226 Appendix D のベクタを必須のテストにし、時刻は注入する。次点は `otpauth`（MIT）。`otplib`（依存の木が大きい）・`@oslojs/otp`（deprecated）・`speakeasy`（保守停止）は採らない。
- QR は `qrcode-generator`（MIT、依存 0）で server が SVG を作る。base32 の secret を必ず併記し、外部の QR サービスに送らない。

### 2. login の 2 段目

- 1 段目（`POST /api/auth/login`）: confirmed の factor が無い利用者は今のまま。ある利用者は、パスワードが通った後に session を発行せず、短命の pending token（既存の `signJwt`、`type: 'mfa'`、`aud: 'ceviora-mfa'`、5 分）を HttpOnly cookie（本番 `__Host-mfa_pending`、SameSite=Strict）に置き、`{ mfaRequired: true, methods: ['totp', 'recovery'] }` を返す。`failedLoginAttempts` / `lastLoginAt` は 2 段目の成功で更新する。
- 2 段目（新設 `POST /api/auth/login/mfa`、body は strict な Zod で `{ code }` か `{ recoveryCode }`）: same-origin と JSON（403 / 415）→ pending cookie（無ければ 401）→ IP のレート制限 → token の検証 → `resolveUserById` → 試行の予約 → 照合 → `setAuthCookies`。`SESSION_MINTING_PATHS` に足し、proxy と route の両方で確かめる。
- 試行回数は factor の行に持つ（`AccountLockout` の read-modify-write は並列の推測を数え落とす。`users.lockedUntil` は、login の失敗による lock と読まれるとき（ADR-0027）を除いて、生きている session まで止める）。照合の前に 1 文の UPDATE で試行を予約し、5 回の失敗で lock、15 分から連続するたびに 2 倍、上限 24 時間。回復コードも同じ回数を共有する。
- 再利用の拒否: 一致した step を `lastUsedStep` に CAS で書く。
- 不変条件: パスワードから session を新しく発行する入口（login）は、confirmed の factor がある利用者に必ず 2 段目を通す。refresh（ADR-0027）は 2 段目を通った session の継続なので、2 段目を求めない。`setAuthCookies(` の呼び出し元を固定する inventory のテストを足す。

### 3. 登録・無効化・回復

- 登録: session とパスワードの再確認 → secret を暗号化して未確認で保存（10 分で無効）→ code で確認すると、同じ transaction で確認・回復コードの発行（平文は 1 回だけ返す）・自分以外の session の失効・監査ログ。
- 回復コード: 80 bit の乱数、保存は SHA-256、消費は `usedAt IS NULL` の CAS。使っても MFA は無効にしない。
- 無効化・回復コードの再発行: パスワードと（TOTP か回復コード）。必須の利用者は無効化を 403。
- 運用者による解除: `pnpm user:mfa <email> reset [--apply]`（`user:role` と同じ形。画面や API にはしない）。
- 通知（有効化・無効化・回復コードの使用・2 段目の lock・運用者の解除）はアプリ内の通知だけにする（メールは送らない。下の「User の回答」）。BullMQ の job で作り、要求の中で待たない。

### 4. secret の保存

- AES-256-GCM、IV 96 bit、AAD `mfa:totp:v1|<userId>`、形式 `v1.<kid>.<iv>.<ct+tag>`。鍵は専用（JWT の鍵とは分ける）。本番は `MFA_KEYRING_FILE`（web のプロセスだけ、chmod 600、repo の外）、本番以外は `MFA_ENCRYPTION_KEY` も可。組み込みの既定の鍵は置かない。
- 鍵が読めないとき: 登録も 2 段目も 503（fail-closed）。MFA の無い利用者には影響しない。
- 回転は kid で行い、成功した照合のときに再暗号化する。暗号化・復号の関数は最初から async にする（KMS への移行のため）。

### 5. schema

- 新しい 2 表 `user_totp`（userId を主キー、`secretEnc`・`keyId`・`confirmedAt`・`lastUsedStep`・`failedAttempts`・`lockCount`・`lockedUntil`）と `user_recovery_codes`（`codeHash` は unique、`usedAt`）。加算だけ。
- 既存の 3 列は再利用しない（再利用の検出・登録途中の状態・鍵の版・試行回数を置けず、旧い平文の secret を読む経路が残るため）。#187 の後に値を初期化し（本番のデータを変える操作なので User の確認が要る）、2 リリース後に列を削除する単独の PR を出す。

### 6. 強制の範囲

- v1: 全員は任意。global の ADMIN / SUPER_ADMIN は必須。`resolveUserById` で、特権 role なのに confirmed の factor が無い利用者の role を USER として返す（login・登録はでき、登録した次の要求から権限が戻る）。`/api/auth/me` に `mfaEnrollmentRequired` を足す。`user:role` は、必須化の flag が on のときだけ、MFA の無い利用者の昇格を拒否する（off のときは今のまま昇格できる）。切り替えは `MFA_REQUIRED_FOR_GLOBAL_ADMINS`（既定 off、期限付きで tracked）。
- team の OWNER への必須・team ごとの設定は第 2 段階（team の役割の確認が各 handler に散っており、先に集約が要る）。
- `MFA_ENROLLMENT_ENABLED`（既定 false）は新規の登録だけを止める。login の 2 段目は flag で切らない。ただし必須の利用者（必須化の flag が on のときの global の ADMIN / SUPER_ADMIN）の登録は、`MFA_ENROLLMENT_ENABLED` に関係なく常に許す（両方の flag の組み合わせで、管理者が登録も管理もできなくなるのを防ぐ）。

### 7. PR の分け方

直列に積まず、前の PR の merge の後に次を始める。

| PR  | 内容                                                                                                           | 分類・監査                        |
| --- | -------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| A   | この ADR                                                                                                       | docs                              |
| B   | schema の 2 表                                                                                                 | 重要・単独。TPA / SEC / CRO / TDA |
| C   | 暗号化・TOTP・回復コード・登録 / 無効化の API・login の 2 段目・回数・監査ログ・metric・通知の job・`user:mfa` | 重要。4 本 + LCC                  |
| D   | 画面（login の 2 段目、`/dashboard/settings/security`、i18n、E2E）                                             | 重要。4 本 + PDA                  |
| E   | global の ADMIN / SUPER_ADMIN の必須化                                                                         | 重要。4 本                        |
| F   | 旧い 3 列の削除（2 リリース後）                                                                                | 重要・単独                        |

- 設定の MFA の画面は別のページ（`/dashboard/settings/security`）に置く。#187 の `tests/components/settings-no-mfa.test.tsx` は設定のページに「2 要素認証」の文字が無いことを固定しているので、改変せずに通る。新しい `GET /api/user/mfa` を `{ enabled: boolean }` の形にすれば `readMfaEnabled` に呼び出し元が戻り、tracked の L を改変なしで閉じられる。
- metric `ceviora_auth_mfa_total{result}`（ok / invalid / replay / locked / recovery / expired / error）。`error` と `locked` の急増を警報にする。

## 却下した案

- 既存の 3 列の再利用（上の理由）。
- login を 1 回の要求にする（login の IP の枠を 2 段で食い合い、client がパスワードを持ち続ける）。
- サーバー側の challenge の行や Redis（回数は利用者ごとに数える必要があり、Redis は login の単一障害点を増やす）。
- Session の行に未完了の状態を持つ（半分だけ認証された行を完全な session と扱う危険）。
- 2 段目の失敗で `users.lockedUntil` を立てる（login の失敗による lock と読まれるとき（ADR-0027）を除いて、生きた session まで止まる）。
- メールでの自己回復（メールボックスが実質の 2 要素目になる）。
- WebAuthn だけ / 両方を同時に（dev で検証できない、PR が大きすぎる）。
- 全員に必須（pilot の導入の障壁、回復の運用がまだ無い）。

## RISKS

| リスク                                        | 影響                                | 対処                                                                                               |
| --------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------- |
| 暗号鍵の喪失                                  | 全員の TOTP が無効                  | 回復コードと CLI で復旧。鍵の backup を runbook に書く                                             |
| 登録者が出た後に C を revert                  | パスワードだけの login に黙って戻る | User の判断にする。表は残り、再 deploy で戻る                                                      |
| パスワードを知る攻撃者が 2 段目の lock を維持 | 持ち主が新しい端末で入れない        | 運用者に連絡し、本人確認の後に `user:mfa` で解除。session があればアプリ内の通知とパスワードの変更 |
| TOTP の中継フィッシング                       | 2 段目の突破                        | 第 2 段階の WebAuthn                                                                               |
| 必須化の時点で未登録の運用者                  | 管理の画面が 403                    | 仕様どおり。on にする前に `user:mfa <email> status` で確かめる                                     |

## User の回答（2026-11-18）

- 方式と必須の範囲: v1 は TOTP と回復コード。global の ADMIN / SUPER_ADMIN だけ必須、他は任意。passkey と team の OWNER への必須は第 2 段階（案のとおり）。
- 鍵の保管: `MFA_KEYRING_FILE` は JWT・GitHub App の鍵と同じ場所・同じ backup の手順で持ち、KMS への移行は GitHub App の鍵と同時（外部の利用者に開ける前）。
- 旧い列の初期化: 件数を数えて報告してから判断する。dev の DB（2026-11-18）は `twoFactorEnabled` 0 件・`twoFactorSecret` 0 件・`twoFactorBackupCodes` 0 件（利用者 5 人）。本番寄りの環境では同じ SQL で数えて報告する。
- 通知: **メールは送らない。画面（アプリ内）の通知だけ**にする。上の「3. 登録・無効化・回復」の通知はアプリ内の通知に読み替える（BullMQ の job で作る点は同じ）。

## 残りの点（ADR の案で進める。変えるときは User が指示する）

- 運用者による解除の本人確認（誰が、何をもって本人と認めるか）: PR C の runbook を書く前に User に確かめる。
- `POST /api/auth/login/mfa` は既知の guard を呼ばない公開の route なので、`tests/unit/security/route-auth-inventory.test.ts` の許可リストへの追記が要る。既存のテストの変更に当たるため、PR C を始める前に User に扱いを確かめる。
- 「2 リリース」の数え方（版が 0.1.0 のまま）: PR F の前に決める。
- MFA の画面は別ページ（`/dashboard/settings/security`）。「この端末を記憶」は v1 では入れない。依存は TOTP を自前、QR に `qrcode-generator` を 1 本。

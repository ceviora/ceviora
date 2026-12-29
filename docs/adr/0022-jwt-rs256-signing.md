English | [日本語](./0022-jwt-rs256-signing.ja.md)

# ADR-0022: Move JWT signing to RS256 so that keys can be replaced by a deploy

- Status: Accepted (2026-11-11)
- Related: the policy that JWT keys assume KMS / Vault and that a JWKS is provided for rotation (the RS256 item)

## Context

- The three token types (access, refresh, and websocket) were all signed and verified with `JWT_SECRET` (an HS256 shared key).
  - The signing side and the verifying side hold the same secret. A party that only verifies (a future separate service, monitoring, or an external integration) would therefore also receive the ability to sign.
  - Replacing the key cut every session at once. There was no mechanism to keep verifying with the old key.
- An RS256 implementation existed (`app/lib/auth/jwt-rs256.ts` and `jwt-secure.ts`), but both only generated a key in process memory. It was not used for real signing, and the two JWKS routes returned a public key that could not verify any token.
- The dev start-up script wrote a fixed `JWT_SECRET` (fixed on 2026-11-11, #77). A weak shared key must also be rejected on the verification path.

## Decision

1. **Keys live in one place: `app/api/_lib/auth/jwt-keys.ts`.** All signing (`signJwt`) and verification (`verifyJwt`) go through it. `token-claims.ts` (verification) and `app/api/_lib/auth.ts` (signing) only call it.
2. **RS256 is enabled when an RSA private key is configured.** Use `JWT_PRIVATE_KEY_FILE` (recommended; a mounted secret). If it is not set, use `JWT_PRIVATE_KEY` (PEM; `\n` escapes are allowed).
   - Keys shorter than 2048 bits and non-RSA keys are rejected.
   - The `kid` in the header is the RFC 7638 thumbprint of the public key (it can be overridden with `JWT_KEY_ID`).
3. **Verification selects the key by `kid` and `alg`.**
   - RS256: the token is verified only when its `kid` matches the current key or a key in `JWT_PREVIOUS_JWKS_FILE` (the JWKS of retired public keys). A token without a `kid` is rejected.
   - HS256: accepted only while `JWT_SECRET` is set and meets the strength criteria (`jwt-key-policy.ts`).
   - Anything else (`none`, HS512, and so on) is rejected.
   - The key type is fixed per algorithm (an RSA public `KeyObject` for RS256, a shared key for HS256). This prevents the attack where a token chooses the `alg` and makes the server use a public key as an HMAC secret (algorithm confusion).
4. **Fail closed when a configured key cannot be read.** It does not silently fall back to HS256. Signing throws, and the production start-up check (`jwtKeyConfigProblem()` in `server.ts`) stops the start-up.
5. **The JWKS** is served at `/api/auth/.well-known/jwks.json` (and `/api/auth/jwks` for compatibility). Its content is only the public components (`kty` / `n` / `e` / `kid` / `alg` / `use`) of the current key and of the retired keys that are still accepted. It is empty while HS256 is in use.
6. **Keys are not replaced over HTTP.** `/api/auth/rotate-jwt` stays at 501. If the key of one process alone were changed, the other processes would keep signing and verifying with the old key.
7. The report download token (`lib/reports/security/ReportSecurity.ts`) is HMAC-signed with `REPORT_DOWNLOAD_SECRET`, or with `JWT_SECRET` if that is not set. If neither is set, or the secret is weak, the token is neither issued nor verified. The former fixed `'fallback-secret'` was removed. The signature comparison is now constant time. (Added 2026-11-13: the download token was removed in #125 together with the whole of `ReportSecurity.ts`, along with the reports of the old feature. `REPORT_DOWNLOAD_SECRET` was also removed from compose and `.env.example`.)

## Production switch-over procedure

Prerequisites:

- After you change the key configuration, always **restart all processes**. Each process reads the key at its first use and caches it as long as the configuration is the same. Replacing the content of a mounted file at the same path does not take effect until a restart.
- **Distribute the new public key to all processes before you switch signing.** With several replicas, a rolling deploy, or an external verifier that caches the JWKS (`Cache-Control: max-age=300`), a process with the old configuration answers 401 `unknown signing key` for a token issued with the new key. The refresh token uses the same key, so users are logged out.
- `JWT_PREVIOUS_JWKS_FILE` is read even when there is no private key. For that reason the order above can be followed without changing the code.

### Switching to RS256

0. Deploy this code. Do not configure a key yet (it stays on HS256; behaviour does not change).
1. Create a key: `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out jwt-private.pem`
2. **Distribute the public key first.**
   - Put the public key into `JWT_PREVIOUS_JWKS_FILE` in JWKS form and deploy to all processes.
   - The JWKS form is `{ "keys": [{ "kty": "RSA", "n": ..., "e": ..., "kid": ... }] }` with a `kid`. The `kid` is the value of `JWT_KEY_ID` if you use it, otherwise the thumbprint.
   - If there are external verifiers, wait at least 5 minutes (the JWKS max-age).
3. **Switch signing.**
   - Mount the private key as a secret, set `JWT_PRIVATE_KEY_FILE`, and deploy to all processes.
   - Keep `JWT_SECRET` / `JWT_REFRESH_SECRET`.
   - New tokens are issued with RS256. Existing HS256 sessions stay valid.
   - At start-up the warning "HS256 tokens are still accepted" appears. It is a sign that the migration is in progress.
4. **End HS256.**
   - After the longest token lifetime (`REFRESH_TOKEN_EXPIRES_IN`, default 30 days) has passed, remove **both** `JWT_SECRET` and `JWT_REFRESH_SECRET` and deploy.
   - If either one remains, HS256 is still accepted (the warning keeps appearing).
   - Write the date on which this ends (switch date + lifetime) in a tracked issue with a due date.
5. **Verify.**
   - `/api/auth/.well-known/jwks.json` returns the key.
   - After login, the header of the `access_token` has `alg: RS256` and its `kid` matches a key in the JWKS.
   - The start-up log shows no migration warning (after step 4).

### Key replacement (rotation)

1. Create a new key. If you use `JWT_KEY_ID`, give it a new value. If the same `kid` points to a different key, start-up is refused.
2. Add the new public key to `JWT_PREVIOUS_JWKS_FILE` and deploy to all processes (distribute the public key first).
3. Set `JWT_PRIVATE_KEY_FILE` to the new key, keep the public key of the old key in `JWT_PREVIOUS_JWKS_FILE`, and deploy. The current JWKS output can be used as it is.
4. After the longest token lifetime has passed, remove the old key from `JWT_PREVIOUS_JWKS_FILE`.

### Rollback

- **Return signing to HS256.**
  - Remove `JWT_PRIVATE_KEY_FILE`, put the public key of that key into `JWT_PREVIOUS_JWKS_FILE`, and deploy.
  - Then the RS256 tokens already issued stay valid until their lifetime ends, and new tokens are issued with HS256 (`JWT_SECRET` is required).
  - If you remove only the private key setting without adding the public key, the RS256 tokens already issued get 401.
- **Caution when you revert the code.**
  - The old code verifies only HS256. If you `git revert` this change after RS256 has been enabled, all RS256 sessions get 401.
  - First return signing to HS256 with the steps above, and revert after the lifetime of the RS256 tokens has passed.

## Other

- The report download token (`ReportSecurity.generateSecureToken` / `verifySecureToken`) is not called from production code now. If download links are used in the future, set `REPORT_DOWNLOAD_SECRET` before you remove `JWT_SECRET`. If you do not, issuing fails after step 4. (Added 2026-11-13: it was removed together with the download token in #125, so this caution no longer applies.)
- Signing with KMS / Vault (a method where the key is not held in the process) is not covered. The key is mounted as a file. KMS signing is asynchronous, so a move to it requires making `signJwt` and its callers (`signAccessToken` -> `setAuthCookies` and so on) async. Swapping a branch is not enough.

## Consequences and remaining work

- A party that only verifies now needs only the public key (JWKS).
- Replacing a key does not cut existing sessions.
- Signing with KMS / Vault is later work.

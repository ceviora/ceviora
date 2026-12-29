English | [日本語](./0029-mfa-totp.ja.md)

# ADR-0029: Two-factor authentication (TOTP and recovery codes)

- Status: **Proposed** (2026-11-18). A TPA draft that follows the User's decision "put MFA in the product; start with an ADR". The User answered the four main points (see "User's answers" below). The remaining points proceed as this ADR proposes, and the identity check for operator reset is decided before PR C.
- Related: ADR-0004 (dual-token authentication), ADR-0022 (RS256), ADR-0027 (session refresh), #187 (removal of the old MFA display, API, and dependency that did not work, and the operator `user:role` CLI)

## Background

The old implementation (`/api/user/mfa`, `app/lib/auth/mfa.ts`, `speakeasy`) stored the TOTP secret as plaintext base32 in `users.twoFactorSecret`, left the enrollment API without a password re-check, and login never checked MFA. The settings screen showed "Two-factor authentication: disabled / enabled", but it protected nothing. #187 removed the display, API, and dependency. The three columns on `users` (`twoFactorEnabled` / `twoFactorSecret` / `twoFactorBackupCodes`) remain.

## Decision

### 1. Method and dependencies

- TOTP (RFC 6238; SHA-1, 6 digits, 30 seconds, 160-bit secret, tolerance of +/-1 step) and 10 recovery codes. WebAuthn / passkey is stage 2 (the dev server runs on a LAN IP over http, which is not a secure context, and fixing the rpID needs the production origin to be settled).
- TOTP is implemented in-house with HMAC from `node:crypto` (about 60 lines, 0 dependencies). The vectors of RFC 6238 Appendix B and RFC 4226 Appendix D are required tests, and the time is injected. The runner-up is `otpauth` (MIT). `otplib` (large dependency tree), `@oslojs/otp` (deprecated), and `speakeasy` (unmaintained) are not used.
- The QR code is made as SVG on the server with `qrcode-generator` (MIT, 0 dependencies). The base32 secret is always shown with it, and nothing is sent to an external QR service.

### 2. The second step of login

- First step (`POST /api/auth/login`): a user with no confirmed factor is handled as now. For a user with one, after the password passes, no session is issued. Instead, a short-lived pending token (the existing `signJwt`, `type: 'mfa'`, `aud: 'ceviora-mfa'`, 5 minutes) is placed in an HttpOnly cookie (`__Host-mfa_pending` in production, SameSite=Strict), and the response is `{ mfaRequired: true, methods: ['totp', 'recovery'] }`. `failedLoginAttempts` / `lastLoginAt` are updated when the second step succeeds.
- Second step (the new `POST /api/auth/login/mfa`; the body is `{ code }` or `{ recoveryCode }` under a strict Zod schema): same-origin and JSON (403 / 415) -> pending cookie (401 if missing) -> IP rate limit -> token verification -> `resolveUserById` -> reserve the attempt -> check -> `setAuthCookies`. The path is added to `SESSION_MINTING_PATHS` and checked in both the proxy and the route.
- The attempt count is kept on the factor row (a read-modify-write on `AccountLockout` misses parallel guesses, and `users.lockedUntil` would stop live sessions too, unless it reads as a lock of failed logins (ADR-0027)). Before checking, the attempt is reserved with a single-statement UPDATE. Five failures lock the factor, from 15 minutes, doubling at each consecutive lock, up to 24 hours. Recovery codes share the same count.
- Replay rejection: the matched step is written to `lastUsedStep` with a CAS.
- Invariant: the entry point that issues a new session from a password (login) always makes a user with a confirmed factor go through the second step. Refresh (ADR-0027) continues a session that already went through the second step, so it does not ask for it. An inventory test that pins the callers of `setAuthCookies(` is added.

### 3. Enrollment, disabling, and recovery

- Enrollment: session and password re-check -> store the secret encrypted as unconfirmed (invalid after 10 minutes) -> when it is confirmed with a code, in the same transaction: confirm, issue the recovery codes (the plaintext is returned only once), revoke the sessions other than the current one, and write the audit log.
- Recovery codes: 80-bit random values, stored as SHA-256, consumed with a CAS on `usedAt IS NULL`. Using one does not disable MFA.
- Disabling and reissuing recovery codes: the password and (TOTP or a recovery code). A user for whom MFA is required gets 403 when disabling.
- Operator reset: `pnpm user:mfa <email> reset [--apply]` (the same shape as `user:role`. It is not a screen or an API).
- Notifications (enable, disable, recovery code use, second-step lock, operator reset) are in-app notifications only (no e-mail is sent. See "User's answers" below). They are created by a BullMQ job and the request does not wait for them.

### 4. Secret storage

- AES-256-GCM, 96-bit IV, AAD `mfa:totp:v1|<userId>`, format `v1.<kid>.<iv>.<ct+tag>`. The key is dedicated (separate from the JWT keys). In production it is `MFA_KEYRING_FILE` (only the web process, chmod 600, outside the repo). Outside production `MFA_ENCRYPTION_KEY` is also allowed. No built-in default key is provided.
- When the key cannot be read: enrollment and the second step both return 503 (fail-closed). Users without MFA are not affected.
- Rotation is done by kid, and a secret is re-encrypted on a successful check. The encrypt and decrypt functions are async from the start (for the move to a KMS).

### 5. Schema

- Two new tables: `user_totp` (userId as primary key, `secretEnc`, `keyId`, `confirmedAt`, `lastUsedStep`, `failedAttempts`, `lockCount`, `lockedUntil`) and `user_recovery_codes` (`codeHash` is unique, `usedAt`). Additive only.
- The three existing columns are not reused (they cannot hold reuse detection, the in-progress enrollment state, the key version, or the attempt count, and a path that reads the old plaintext secret would remain). After #187, the values are reset (an operation that changes production data, so the User's confirmation is needed), and a separate PR that drops the columns is made 2 releases later.

### 6. Scope of enforcement

- v1: optional for everyone. Required for global ADMIN / SUPER_ADMIN. `resolveUserById` returns the role USER for a user with a privileged role but no confirmed factor (login and enrollment work, and the role returns from the next request after enrolling). `mfaEnrollmentRequired` is added to `/api/auth/me`. `user:role` refuses to promote a user without MFA only when the enforcement flag is on (when it is off, promotion works as now). The switch is `MFA_REQUIRED_FOR_GLOBAL_ADMINS` (default off, tracked with a deadline).
- Requiring MFA for a team OWNER and per-team settings are stage 2 (team role checks are scattered across handlers and need to be consolidated first).
- `MFA_ENROLLMENT_ENABLED` (default false) stops only new enrollment. The second step of login is not switched by a flag. However, enrollment by a user for whom MFA is required (global ADMIN / SUPER_ADMIN while the enforcement flag is on) is always allowed regardless of `MFA_ENROLLMENT_ENABLED` (this prevents the combination of the two flags from leaving administrators unable to enroll or to manage).

### 7. How the PRs are split

PRs are not stacked in series. The next one starts after the previous one is merged.

| PR  | Content                                                                                                                                    | Class and audit                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| A   | This ADR                                                                                                                                   | docs                                        |
| B   | The two schema tables                                                                                                                      | Critical, standalone. TPA / SEC / CRO / TDA |
| C   | Encryption, TOTP, recovery codes, enroll / disable APIs, the second step of login, counts, audit log, metric, notification job, `user:mfa` | Critical. 4 auditors + LCC                  |
| D   | Screens (the second step of login, `/dashboard/settings/security`, i18n, E2E)                                                              | Critical. 4 auditors + PDA                  |
| E   | Enforcement for global ADMIN / SUPER_ADMIN                                                                                                 | Critical. 4 auditors                        |
| F   | Dropping the three old columns (2 releases later)                                                                                          | Critical, standalone                        |

- The MFA screen in settings goes on a separate page (`/dashboard/settings/security`). `tests/components/settings-no-mfa.test.tsx` from #187 pins that the settings page has no text "2 要素認証" (two-factor authentication), so it passes without being modified. If the new `GET /api/user/mfa` has the shape `{ enabled: boolean }`, `readMfaEnabled` gets its caller back, and the tracked L can be closed without modifying tests.
- Metric `ceviora_auth_mfa_total{result}` (ok / invalid / replay / locked / recovery / expired / error). A spike in `error` and `locked` raises an alert.

## Rejected alternatives

- Reusing the three existing columns (for the reasons above).
- Making login a single request (the two steps would compete for the login IP quota, and the client would keep holding the password).
- A server-side challenge row or Redis (attempts must be counted per user, and Redis would add a single point of failure to login).
- Keeping an incomplete state in the Session row (the risk of treating a half-authenticated row as a full session).
- Setting `users.lockedUntil` on a second-step failure (it would stop live sessions too, unless it reads as a lock of failed logins: ADR-0027).
- Self-recovery by e-mail (the mailbox would become the real second factor).
- WebAuthn only, or both at once (it cannot be verified in dev, and the PR would be too large).
- Required for everyone (a barrier to pilot adoption, and there is no recovery operation yet).

## RISKS

| Risk                                                             | Impact                                     | Response                                                                                                                                          |
| ---------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Loss of the encryption key                                       | Everyone's TOTP becomes invalid            | Recover with recovery codes and the CLI. Write the key backup in the runbook                                                                      |
| C is reverted after some users have enrolled                     | Login silently returns to password only    | Left to the User's decision. The tables remain, and a redeploy restores it                                                                        |
| An attacker who knows the password keeps the second-step lock on | The owner cannot sign in from a new device | Contact the operator, and after an identity check reset with `user:mfa`. If a session exists, use the in-app notification and change the password |
| TOTP relay phishing                                              | The second step is bypassed                | WebAuthn in stage 2                                                                                                                               |
| An operator who has not enrolled when enforcement starts         | The admin screens return 403               | As specified. Check with `user:mfa <email> status` before turning it on                                                                           |

## User's answers (2026-11-18)

- Method and scope of enforcement: v1 is TOTP and recovery codes. Only global ADMIN / SUPER_ADMIN are required, others are optional. Passkey and requiring MFA for a team OWNER are stage 2 (as proposed).
- Key custody: `MFA_KEYRING_FILE` is kept in the same place and with the same backup procedure as the JWT and GitHub App keys, and the move to a KMS happens at the same time as for the GitHub App key (before opening to external users).
- Resetting the old columns: count the rows and report before deciding. The dev DB (2026-11-18) has `twoFactorEnabled` 0 rows, `twoFactorSecret` 0 rows, and `twoFactorBackupCodes` 0 rows (5 users). In a production-like environment, count with the same SQL and report.
- Notifications: **no e-mail is sent. In-app (screen) notifications only.** The notifications in "3. Enrollment, disabling, and recovery" above are read as in-app notifications (they are still created by a BullMQ job).

## Remaining points (proceed as this ADR proposes. The User gives an instruction to change them)

- The identity check for operator reset (who confirms the owner, and on what basis): confirm with the User before writing the PR C runbook.
- `POST /api/auth/login/mfa` is a public route that does not call a known guard, so it needs an addition to the allowlist in `tests/unit/security/route-auth-inventory.test.ts`. That counts as a change to an existing test, so confirm the handling with the User before starting PR C.
- How to count "2 releases" (the version is still 0.1.0): decide before PR F.
- The MFA screen is a separate page (`/dashboard/settings/security`). "Remember this device" is not included in v1. As for dependencies, TOTP is in-house and `qrcode-generator` is the single one for QR.

/**
 * Environment of the GitHub App's web side (ADR-0026 §5). The web process holds only the webhook secrets and the OAuth
 * client secret; the App's private key belongs to the worker and is never read here. Read on every call so that a
 * test (or a rotation followed by a restart) sees the current value. A value that is unset or too short reads as
 * unset, and the callers then refuse (fail-closed).
 */
import { previousSecretIfWithinWindow } from '@/app/api/_lib/auth/rotation-window';
import { normalizeSharedSecret } from '@/app/api/_lib/auth/safe-equal';

/** The App's URL name: lowercase letters, digits and hyphens (GitHub's slug rule). Anything else reads as unset. */
const SLUG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?$/;
/** The OAuth client id of a GitHub App ("Iv1.…" or "Iv23…"): printable, no separators that could reach a URL. */
const CLIENT_ID = /^[A-Za-z0-9._-]{4,64}$/;

/**
 * The state lives 10 minutes. The connect screen rotates the session just before leaving for GitHub, so the return
 * finds a valid access token only while the access token lives at least this long (15 minutes by default,
 * `JWT_EXPIRES_IN`; ADR-0027 section 4).
 */
export const INSTALL_STATE_TTL_MS = 10 * 60 * 1000;

type Env = NodeJS.ProcessEnv;

export function appSlug(env: Env = process.env): string | null {
  const value = (env['GITHUB_APP_SLUG'] ?? '').trim();
  return SLUG.test(value) ? value : null;
}

export function oauthCredentials(
  env: Env = process.env
): { clientId: string; clientSecret: string } | null {
  const clientId = (env['GITHUB_APP_CLIENT_ID'] ?? '').trim();
  const clientSecret = (env['GITHUB_APP_CLIENT_SECRET'] ?? '').trim();
  if (!CLIENT_ID.test(clientId) || clientSecret.length < 16) return null;
  return { clientId, clientSecret };
}

/**
 * Whether a team can start an install here: the App's name (for the install URL) and the OAuth client (the callback
 * cannot finish without it). The start route and the connection screen share this, so "not set up" reads the same.
 */
export function installConfigured(env: Env = process.env): boolean {
  return appSlug(env) !== null && oauthCredentials(env) !== null;
}

/**
 * How long an access token must live for the install round trip (ADR-0027 section 4): the install state's lifetime
 * while the App is configured here, else null (nothing to compare with).
 */
export function installRequiredLifetimeMs(
  env: Env = process.env
): number | null {
  return installConfigured(env) ? INSTALL_STATE_TTL_MS : null;
}

/**
 * The flag of the workflow check of stage 2 (ADR-0028 section 5): the worker and the web read it with the same function
 * (`workflowScanFlagEnabled` of eligibility.ts). While it is off the web side shows no workflow finding, status or
 * vendor candidate, and says the check is stopped.
 */
export { workflowScanFlagEnabled as workflowScanEnabled } from '@/app/lib/github-app/eligibility';

/** The flag of the repository sync (ADR-0026 section 3): the same function the worker reads. Off refuses a list request. */
export { githubAppSyncFlagEnabled as githubAppSyncEnabled } from '@/app/lib/github-app/eligibility';

/**
 * The webhook secrets that may sign a delivery: the current one and, during a rotation, the previous one. The
 * previous one counts only when `GITHUB_APP_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT` (ISO 8601) is set, is in the future
 * and is at most 7 days away; a missing, unreadable, past or too distant date drops it (fail-closed). A date more
 * than 7 days away is only ignored until it comes within 7 days, so it does not disable the previous secret for good:
 * remove both PREVIOUS variables to do that.
 */
export function webhookSecrets(
  env: Env = process.env,
  now = new Date()
): string[] {
  const secrets: string[] = [];
  const current = normalizeSharedSecret(env['GITHUB_APP_WEBHOOK_SECRET']);
  if (current) secrets.push(current);
  const previous = previousSecretIfWithinWindow(
    env['GITHUB_APP_WEBHOOK_SECRET_PREVIOUS'],
    current,
    env['GITHUB_APP_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT'],
    now
  );
  if (previous) secrets.push(previous);
  return secrets;
}

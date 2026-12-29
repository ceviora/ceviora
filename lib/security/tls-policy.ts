/**
 * Startup check shared by server.ts and worker.ts: certificate verification of outbound TLS must stay on.
 *
 * `NODE_TLS_REJECT_UNAUTHORIZED=0` turns the certificate check off for every https connection of the process. The
 * pinned outbound fetch (lib/security/outbound-url.ts) fixes WHICH address is connected to and sets
 * `rejectUnauthorized: true` itself, so it does not depend on this variable. The startup refusal guards the other https
 * connections of the process: PostgreSQL, Redis, SMTP and any non-pinned client, where anyone on the path could
 * otherwise be the peer. So outside development / test the process refuses to start.
 * "Development" here is the same rule as server.ts: NODE_ENV unset, `development` or `test`; anything else (production,
 * pilot, staging) fails closed. No Next.js imports: usable from the server and the worker.
 */

export class InsecureTlsConfigError extends Error {
  constructor() {
    super(
      'NODE_TLS_REJECT_UNAUTHORIZED=0 disables TLS certificate verification; refusing to start outside development. ' +
        'Unset it (or trust your CA with NODE_EXTRA_CA_CERTS).'
    );
    this.name = 'InsecureTlsConfigError';
  }
}

export function isDevelopmentLike(nodeEnv: string | undefined): boolean {
  const value = nodeEnv ?? '';
  return value === '' || value === 'development' || value === 'test';
}

/** True when the environment turns certificate verification off (node treats the value `0` as off). */
export function tlsVerificationDisabled(
  env: Readonly<Record<string, string | undefined>>
): boolean {
  return (env['NODE_TLS_REJECT_UNAUTHORIZED'] ?? '').trim() === '0';
}

/** Throws InsecureTlsConfigError when verification is off and the environment is not development / test. */
export function assertTlsVerificationEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): void {
  if (tlsVerificationDisabled(env) && !isDevelopmentLike(env['NODE_ENV']))
    throw new InsecureTlsConfigError();
}

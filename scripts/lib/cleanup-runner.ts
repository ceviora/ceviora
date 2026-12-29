/**
 * What the one-time cleanup scripts share (scripts/notification-credentials-cleanup.ts,
 * scripts/notification-legacy-settings-cleanup.ts): the `DATABASE_URL` the process started with, the refusal of an
 * `--apply` without it, and the skeleton of main (connect, run, print a code only on failure, disconnect).
 * scripts/lib/operator.ts (user-create, user-role: permanent commands) uses `explicitDatabaseUrl` and `planRun`: they stay
 * when the cleanups go.
 * scripts/db-preflight-open-key.ts uses `runCleanup` too, as a read-only user that has no `--apply`: it refuses an
 * implicit target itself (`explicitDatabaseUrl`) before it calls this.
 */
import type { PrismaClient } from '../../lib/generated/prisma/client';
import { errorCode } from '../../app/lib/monitoring/error-code';
import { describeTarget } from './db-target';

/** Taken before lib/load-env runs (the scripts load .env files later, and those must not decide an `--apply` target). */
export const explicitDatabaseUrl = process.env['DATABASE_URL'];

/** What to do for the arguments and the environment the process started with: refuse an `--apply` without a target. */
export function planRun(
  argv: string[],
  explicitUrl: string | undefined
): { apply: boolean; refusal: string | null } {
  const apply = argv.includes('--apply');
  return {
    apply,
    refusal:
      apply && !explicitUrl
        ? 'DATABASE_URL must be set in the environment for --apply (a .env file alone is not enough)'
        : null,
  };
}

export interface CleanupSpec {
  argv: string[];
  /** Does the cleanup and returns the line to print; gets the client and whether to apply */
  run: (client: PrismaClient, apply: boolean) => Promise<string>;
  /** Printed (with the error code, if any) for a failure that is not the cleanup's own */
  failureMessage: string;
  /** `name` of the cleanup's own "rows are left" error; its message holds no value and is printed as it is */
  ownErrorName: string;
}

export async function runCleanup(spec: CleanupSpec): Promise<number> {
  const { apply, refusal } = planRun(spec.argv, explicitDatabaseUrl);
  if (refusal) {
    console.error(refusal);
    return 1;
  }
  let db: { $disconnect: () => Promise<void> } | undefined;
  try {
    await import('../../lib/load-env');
    const { createPrismaClient } = await import('../../lib/prisma-client');
    console.log(
      `Target: ${describeTarget(process.env['DATABASE_URL']) ?? 'unknown'}`
    );
    const client = createPrismaClient();
    db = client;
    console.log(await spec.run(client, apply));
    return 0;
  } catch (error) {
    // Any other failure shows its code only (a Prisma message can quote the statement or a value)
    const code = errorCode(error);
    console.error(
      error instanceof Error && error.name === spec.ownErrorName
        ? error.message
        : `${spec.failureMessage}${code ? ` (${code})` : ''}`
    );
    return 1;
  } finally {
    // a failing disconnect must not replace the result (and its error can quote the connection)
    await db?.$disconnect().catch(() => undefined);
  }
}

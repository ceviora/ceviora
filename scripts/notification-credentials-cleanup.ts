/**
 * Removes credentials and contact data that older versions stored: the Slack / webhook destination URLs in
 * notification_logs.recipient are masked, the headers of the saved webhooks are emptied, and the invitee's email is
 * removed from the invitation events of audit_logs. Idempotent (a second run changes nothing); after `--apply` what is
 * left is counted and anything left is a failure (exit 1). Dry-run is the default.
 *
 *   DATABASE_URL=<the database> pnpm notifications:credentials-cleanup            # count the rows that would change
 *   DATABASE_URL=<the database> pnpm notifications:credentials-cleanup --apply    # change them
 *
 * Run once per environment. `--apply` needs DATABASE_URL in the environment before the script starts (a value that only
 * a .env file supplies is refused: it may be a different database from the one you mean). The output holds the host and
 * database name and counts only.
 */
import { describeTarget } from './lib/db-target';
import { planRun, runCleanup } from './lib/cleanup-runner';

export { describeTarget, planRun };

export function main(argv: string[]): Promise<number> {
  return runCleanup({
    argv,
    failureMessage: 'Cleaning up the notification credentials failed',
    ownErrorName: 'CleanupIncompleteError',
    run: async (client, apply) => {
      const { cleanupNotificationCredentials } =
        await import('../app/lib/notifications/credentials-cleanup');
      const { recipients, headers, auditEmails } =
        await cleanupNotificationCredentials(client, apply);
      return `${recipients} log recipient(s), ${headers} webhook header set(s) and ${auditEmails} audit email(s) ${apply ? 'changed' : 'would change (dry-run; pass --apply)'}`;
    },
  });
}

/* v8 ignore next 2 -- the entry point when run with tsx (one test runs it for real); main() is what the unit tests call */
if (process.argv[1]?.endsWith('notification-credentials-cleanup.ts'))
  void main(process.argv.slice(2)).then(code => process.exit(code));

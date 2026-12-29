/**
 * Removes what older versions stored for notifications and that nothing reads any more (ADR-0031): the whole
 * `settings` of the EMAIL, SMS and IN_APP rows of notification_settings (these channels have no settings, so every key
 * goes, whatever it is called) and the SLACK keys `channel`, `username` and `iconEmoji` (the `webhookUrl` stays); and
 * the rows of the SMS channel of `notification_logs` (older versions wrote the recipient phone number there).
 * Idempotent (a second run changes nothing); after `--apply` what is left is counted and anything left is a failure
 * (exit 1). Dry-run is the default.
 *
 *   DATABASE_URL=<the database> pnpm notifications:legacy-settings-cleanup            # count the rows that would change
 *   DATABASE_URL=<the database> pnpm notifications:legacy-settings-cleanup --apply    # change them
 *
 * Run once per environment, after this version is the only one serving (an older version would write the values
 * again). `--apply` needs DATABASE_URL in the environment before the script starts (a value that only a .env file
 * supplies is refused: it may be a different database from the one you mean). The output holds the host and database
 * name and counts only (never an address). Removed values cannot be restored.
 */
import { describeTarget } from './lib/db-target';
import { planRun, runCleanup } from './lib/cleanup-runner';

export { describeTarget, planRun };

export function main(argv: string[]): Promise<number> {
  return runCleanup({
    argv,
    failureMessage: 'Cleaning up the legacy notification settings failed',
    ownErrorName: 'LegacySettingsLeftError',
    run: async (client, apply) => {
      const { cleanupLegacyNotificationSettings } =
        await import('../app/lib/notifications/legacy-settings-cleanup');
      const { rows, slackRows, smsRows, inAppRows, smsLogRows } =
        await cleanupLegacyNotificationSettings(client, apply);
      const verb = apply ? 'changed' : 'would change (dry-run; pass --apply)';
      // the delivery log rows are deleted, not changed
      const logVerb = apply
        ? 'deleted'
        : 'would delete (dry-run; pass --apply)';
      return [
        `${rows} e-mail setting row(s) ${verb}`,
        `${slackRows} Slack setting row(s) ${verb}`,
        `${smsRows} SMS setting row(s) ${verb}`,
        `${inAppRows} in-app setting row(s) ${verb}`,
        `${smsLogRows} SMS delivery log row(s) ${logVerb}`,
      ].join('\n');
    },
  });
}

/* v8 ignore next 2 -- the entry point when run with tsx; main() is what the unit tests call */
if (process.argv[1]?.endsWith('notification-legacy-settings-cleanup.ts'))
  void main(process.argv.slice(2)).then(code => process.exit(code));

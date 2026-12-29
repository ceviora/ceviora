/**
 * Converts the raw bearer tokens still stored in team_invitations to their SHA-256 (`sha256:<hex>`), in one UPDATE.
 * A link already emailed stays valid (the same token matches through its hash). Idempotent. Dry-run is the default.
 *
 *   pnpm exec tsx scripts/invitation-hash-backfill.ts            # count the rows that still hold a raw token
 *   pnpm exec tsx scripts/invitation-hash-backfill.ts --apply    # convert them
 *
 * Run once per environment with DATABASE_URL pointing at its database. The output holds counts only, never a token.
 */
import '../lib/load-env';
import { errorCode } from '../app/lib/monitoring/error-code';
import { createPrismaClient } from '../lib/prisma-client';
import {
  INVITATION_TOKEN_PREFIX,
  hashStoredInvitationTokens,
} from '../app/lib/teams/invitation-digest';

async function main(): Promise<number> {
  const apply = process.argv.includes('--apply');
  const db = createPrismaClient();
  try {
    const pending = await db.teamInvitation.count({
      where: { NOT: { token: { startsWith: INVITATION_TOKEN_PREFIX } } },
    });
    if (!apply) {
      console.log(
        `${pending} invitation(s) hold a raw token (dry-run; pass --apply)`
      );
      return 0;
    }
    const converted = await hashStoredInvitationTokens(db);
    console.log(`${converted} invitation(s) converted`);
    return 0;
  } catch (error) {
    // The code only (a Prisma message can quote the statement or a value)
    const code = errorCode(error);
    console.error(
      `Converting the invitation tokens failed${code !== undefined ? ` (${code})` : ''}`
    );
    return 1;
  } finally {
    await db.$disconnect();
  }
}

main().then(code => process.exit(code));

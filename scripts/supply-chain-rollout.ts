/**
 * One-off rollout steps (ADR-0023 §5「反映の手順」, ADR-0032 section 5). Dry-run is the default.
 *
 *   pnpm supply-chain:rollout opened-at --at <ISO time T>          # count rows still holding the push time T
 *   pnpm supply-chain:rollout opened-at --at <ISO time T> --apply  # set openedAt = firstSeenAt on those rows
 *   pnpm supply-chain:rollout check                                # rows that would be notified again (expect 0)
 *   pnpm supply-chain:rollout mark-runs [--apply]                  # mark existing sync runs as re-matched
 *   pnpm supply-chain:rollout resync --ecosystem <key> [--apply]   # make one ecosystem's advisories pending again (ADR-0032)
 *     Until the runs catch up no run of that ecosystem succeeds, so its CI checks answer stale after
 *     SUPPLY_CHAIN_STALE_AFTER_MS (npm: about 10 runs); the command prints the estimate.
 *   pnpm supply-chain:rollout severity [--apply]                   # compute the advisories' severity and copy it to findings
 *     (ADR-0023 section 5): only after every process runs the code that writes it; run --apply again until a dry-run reports 0 and 0,
 *     and again after a deploy that changes app/lib/supply-chain/cvss.
 *
 * Find T with: SELECT "openedAt", count(*) FROM project_findings GROUP BY 1 ORDER BY 2 DESC LIMIT 1
 * Exit code: 0 on success, 1 on a usage error or a database error.
 */
import '../lib/load-env';
import { createPrismaClient } from '../lib/prisma-client';
import {
  backfillOpenedAt,
  backfillSeverity,
  countOpenedAtGaps,
  markExistingRunsRematched,
  resyncCatchUpNote,
  resyncEcosystem,
} from '../app/lib/supply-chain/rollout';
import { ECOSYSTEMS, ecosystemByKey } from '../app/lib/supply-chain/ecosystems';

const [command, ...rest] = process.argv.slice(2);
const apply = rest.includes('--apply');
const atFlag = rest.indexOf('--at');
const atRaw = atFlag >= 0 ? rest[atFlag + 1] : undefined;
const ecosystemFlag = rest.indexOf('--ecosystem');
const ecosystemRaw = ecosystemFlag >= 0 ? rest[ecosystemFlag + 1] : undefined;

async function main(): Promise<number> {
  const db = createPrismaClient();
  try {
    if (command === 'opened-at') {
      const at = atRaw ? new Date(atRaw) : null;
      if (!at || Number.isNaN(at.getTime())) {
        console.error('opened-at needs --at <ISO time of the push>');
        return 1;
      }
      const n = await backfillOpenedAt(db, at, apply);
      console.log(
        `${n} finding(s) ${apply ? 'updated' : 'would be updated'} (openedAt = ${at.toISOString()})`
      );
      return 0;
    }
    if (command === 'check') {
      const n = await countOpenedAtGaps(db);
      console.log(
        `${n} open finding(s) notified before their openedAt (expect 0)`
      );
      return n === 0 ? 0 : 1;
    }
    if (command === 'mark-runs') {
      const n = await markExistingRunsRematched(db, apply);
      console.log(
        `${n} sync run(s) ${apply ? 'marked' : 'would be marked'} as re-matched`
      );
      return 0;
    }
    if (command === 'resync') {
      // A registry key only: the value goes into SQL as a parameter, and an unknown one is refused, not folded into npm
      const descriptor = ecosystemRaw
        ? ecosystemByKey(ecosystemRaw)
        : undefined;
      if (!descriptor) {
        console.error(
          `resync needs --ecosystem <key> (${Object.keys(ECOSYSTEMS).join(' or ')})`
        );
        return 1;
      }
      const n = await resyncEcosystem(db, descriptor.key, apply);
      console.log(
        `${n} ${descriptor.key} advisory mapping(s) ${apply ? 'made pending again' : 'would be made pending again'}`
      );
      console.log(resyncCatchUpNote(n));
      return 0;
    }
    if (command === 'severity') {
      const n = await backfillSeverity(db, apply);
      console.log(
        `${n.advisories} advisory severity value(s) and ${n.findings} finding rank(s) ${apply ? 'written; rows another writer held are skipped, so check with a run without --apply' : 'would be written (0 and 0 when complete)'}`
      );
      return 0;
    }
    console.error(
      'usage: supply-chain:rollout <opened-at --at T | check | mark-runs | resync --ecosystem <key> | severity> [--apply]'
    );
    return 1;
  } finally {
    await db.$disconnect();
  }
}

main().then(
  code => process.exit(code),
  err => {
    console.error(err instanceof Error ? err.message : 'rollout failed');
    process.exit(1);
  }
);

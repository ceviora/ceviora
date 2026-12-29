/** Types and pure rules of the supply-chain Projects screens. The wire shapes are those of app/lib/supply-chain/management.ts. */

import type { Locale } from '@/app/lib/i18n/locale';
import { format, type Messages } from '@/app/lib/i18n/messages';
import type { ProjectCoverage } from '@/app/lib/supply-chain/coverage';
import type { TeamRole } from '../_shared/team';

export type { TeamRole };

export interface ProjectSummary {
  id: string;
  teamId: string;
  name: string;
  slug: string;
  createdAt: string;
  team: { id: string; name: string };
  /** The GitHub repository the project is synced from; absent or null for a project made by hand */
  githubRepository?: { fullName: string } | null;
  /** Whether the project is really being checked; absent in an answer of an older server */
  coverage?: ProjectCoverage;
}

export interface ProjectListItem extends ProjectSummary {
  role: TeamRole;
}

export interface TokenItem {
  id: string;
  prefix: string;
  name: string;
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  /** The issuer left the team: the token should be reviewed */
  issuerLeft: boolean;
}

export interface TeamOption {
  id: string;
  name: string;
}

export type ProjectMessages = Messages['projects'];

export const roleLabel = (role: TeamRole, m: ProjectMessages): string =>
  m.roles[role] ?? role;

export { formatDateTime } from '@/app/lib/i18n/format';

/** Same limits as CreateProjectSchema / IssueTokenSchema (the server stays the authority) */
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SLUG_MAX = 100;
export const NAME_MAX = 255;
export const TOKEN_NAME_MAX = 100;
export const DEFAULT_EXPIRES_DAYS = 90;
export const MIN_EXPIRES_DAYS = 1;
export const MAX_EXPIRES_DAYS = 365;

export function validateProjectForm(
  input: {
    teamId: string;
    name: string;
    slug: string;
  },
  m: ProjectMessages
): { team?: string; name?: string; slug?: string } {
  const errors: { team?: string; name?: string; slug?: string } = {};
  if (!input.teamId) errors.team = m.errTeam;
  const name = input.name.trim();
  if (!name) errors.name = m.errNameRequired;
  else if (name.length > NAME_MAX)
    errors.name = format(m.errNameMax, { max: NAME_MAX });
  if (!input.slug) errors.slug = m.errSlugRequired;
  else if (input.slug.length > SLUG_MAX)
    errors.slug = format(m.errSlugMax, { max: SLUG_MAX });
  else if (!SLUG_PATTERN.test(input.slug)) errors.slug = m.errSlugFormat;
  return errors;
}

export function validateTokenForm(
  input: { name: string; days: string },
  m: ProjectMessages
): {
  name?: string;
  days?: string;
} {
  const errors: { name?: string; days?: string } = {};
  const name = input.name.trim();
  if (!name) errors.name = m.errTokenNameRequired;
  else if (name.length > TOKEN_NAME_MAX)
    errors.name = format(m.errTokenNameMax, { max: TOKEN_NAME_MAX });
  const days = Number(input.days);
  if (
    input.days.trim() === '' ||
    !Number.isInteger(days) ||
    days < MIN_EXPIRES_DAYS ||
    days > MAX_EXPIRES_DAYS
  )
    errors.days = format(m.errDays, {
      min: MIN_EXPIRES_DAYS,
      max: MAX_EXPIRES_DAYS,
    });
  return errors;
}

export type TokenStatus = 'active' | 'revoked' | 'expired';

/** Revoked wins over expired: a revoked token is not "just old" */
export function tokenStatus(token: TokenItem, now: Date): TokenStatus {
  if (token.revokedAt) return 'revoked';
  return new Date(token.expiresAt).getTime() <= now.getTime()
    ? 'expired'
    : 'active';
}

/**
 * The workflow shown on the Setup tab. Variable names are the ones cli/ceviora-check.mjs reads: CEVIORA_URL (https,
 * from the environment only) and CEVIORA_TOKEN; --ref and --commit default to GITHUB_REF_NAME and GITHUB_SHA. Exit
 * codes: 0 pass, 1 compromised, 2 could not be checked (fails the job unless --on-error warn).
 *
 * The CLI is not published yet (tracked: PTL-6), so the workflow fetches it from Ceviora's own repository, pinned to
 * a commit. It must never be run from the user's repository or from `npx` of a name nobody controls: both put the
 * token in the environment of code that a PR, or whoever registers the name, can change. The commit of the CLI stays a
 * placeholder: it is the one the reader reviewed. The repository is the
 * public one (ADR-0030), whose organization is held: naming one that nobody holds would send the token to whoever
 * registers it, so the organization is never renamed or deleted (docs/runbooks/cli-publish.md).
 */
export const CLI_PATH = '.ceviora-cli/cli/ceviora-check.mjs';
export const CLI_COMMAND = `node ${CLI_PATH}`;

export const CHECKOUT_PIN =
  'actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5 # v4.3.1';

export const WORKFLOW_SNIPPET = `on:
  pull_request:
  push:
    branches: [main]

jobs:
  ceviora-check:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: ${CHECKOUT_PIN}
        with:
          persist-credentials: false
      - name: Fetch the Ceviora CLI (pinned)
        uses: ${CHECKOUT_PIN}
        with:
          repository: ceviora/ceviora
          ref: <40-char-sha>
          path: .ceviora-cli
          persist-credentials: false
      - name: Check dependencies against known compromised versions
        env:
          CEVIORA_URL: \${{ vars.CEVIORA_URL }}
          CEVIORA_TOKEN: \${{ secrets.CEVIORA_TOKEN }}
        run: ${CLI_COMMAND}`;

/** The most active tokens a project may have. Same value as PROJECT_TOKEN_MAX_ACTIVE on the server (the server decides). */
export const MAX_ACTIVE_TOKENS = 2;

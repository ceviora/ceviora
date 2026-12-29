import { NextResponse } from 'next/server';
import { errorCode } from '@/app/lib/monitoring/error-code';

import { TEAM_NAME_UNAVAILABLE } from '@/app/lib/teams/team-name-unavailable';

/** The fields a unique violation names (`meta.target`, or the pg adapter's `constraint.fields` / `index`), as one lower-case string. */
function violatedFields(error: unknown): string {
  const meta = (error as { meta?: unknown }).meta as
    | {
        target?: unknown;
        driverAdapterError?: {
          cause?: { constraint?: { fields?: unknown; index?: unknown } };
        };
      }
    | undefined;
  const constraint = meta?.driverAdapterError?.cause?.constraint;
  return [meta?.target, constraint?.fields, constraint?.index]
    .flatMap(value => (Array.isArray(value) ? value : [value]))
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase();
}

/**
 * `Team.name` is unique across all teams. A unique violation (P2002) of a team write is a 409 with one neutral text, not
 * a 500, whatever the name: the 500 told that a name is taken by someone else's team. A violation of the slug is not
 * this one: it is left to the caller (null).
 */
export function teamNameConflictResponse(error: unknown): NextResponse | null {
  if (errorCode(error) !== 'P2002') return null;
  if (violatedFields(error).includes('slug')) return null;
  return NextResponse.json(
    { error: TEAM_NAME_UNAVAILABLE, code: 'TEAM_NAME_UNAVAILABLE' },
    { status: 409 }
  );
}

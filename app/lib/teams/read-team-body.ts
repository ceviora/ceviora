/**
 * The limits of the team routes (create, update, invite, change a member): each takes a few small fields, so the body
 * is read up to 64 KiB through the general `readJsonBody`, and `description` is capped.
 */
import type { NextResponse } from 'next/server';
import { readJsonBody } from '@/app/lib/http/read-json-body';

export const TEAM_BODY_MAX_BYTES = 64 * 1024;
export const TEAM_DESCRIPTION_MAX_LENGTH = 2000;

/** The parsed JSON (`{ value }`), or the refusal to return as is (408, 413, or 400 for a body that is not JSON) */
export const readTeamJsonBody = (
  req: Request
): Promise<{ value: unknown } | NextResponse> =>
  readJsonBody(req, TEAM_BODY_MAX_BYTES);

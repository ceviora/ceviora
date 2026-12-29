/**
 * The web process's calls to GitHub (ADR-0026 §3 / §5), kept small and closed: two fixed origins, no redirect is
 * followed, every response is read with a byte cap and a timeout, and what comes back is validated with Zod before
 * anything uses it. User tokens live in memory for the length of one callback and are never logged.
 *
 *   https://github.com/login/oauth/access_token        code -> user token
 *   https://api.github.com/user, /user/installations,  who the user is and what they may bind
 *   /user/memberships/orgs/{org}, /applications/{client_id}/grant (revoke)
 */
import { z } from 'zod';
import { readLimitedResponse } from '@/lib/http/read-limited-response';
import { oauthCredentials } from './config';
import { isTemporaryLimit } from './temporary-limit';
import { GITHUB_HEADERS, GithubIdSchema } from './schemas';

const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const API = 'https://api.github.com';
const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** `GET /user/installations` pages followed at most (100 per page). */
const MAX_INSTALLATION_PAGES = 5;

/** A GitHub login (user or organization): letters, digits and single hyphens, at most 39 characters. */
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

/** Why a call failed; never carries a response body, a token or a URL. */
export class GithubWebError extends Error {
  constructor(
    readonly kind: 'network' | 'http' | 'invalid' | 'not-configured',
    readonly status?: number
  ) {
    super(`github-web:${kind}${status ? `:${status}` : ''}`);
    this.name = 'GithubWebError';
  }
}

const InstallationSchema = z.object({
  id: GithubIdSchema,
  account: z
    .object({
      id: GithubIdSchema,
      login: z.string().regex(GITHUB_LOGIN),
      type: z.string().max(32),
    })
    .nullable(),
  repository_selection: z.enum(['all', 'selected']),
  permissions: z.record(z.string(), z.string()).default({}),
  suspended_at: z.iso.datetime({ offset: true }).nullable().default(null),
});
export type UserInstallation = z.infer<typeof InstallationSchema>;

const InstallationsPageSchema = z.object({
  total_count: z.number().int().nonnegative().optional(),
  installations: z.array(InstallationSchema).max(100),
});
const TokenSchema = z.object({ access_token: z.string().min(1).max(512) });
const UserSchema = z.object({ id: GithubIdSchema });
const MembershipSchema = z.object({
  state: z.string().max(32),
  role: z.string().max(32),
  organization: z.object({ id: GithubIdSchema }),
});
export type OrgMembership = z.infer<typeof MembershipSchema>;

/** `signal`: the caller's overall deadline, on top of this call's own timeout. */
export interface CallOptions {
  signal?: AbortSignal;
}

async function send(
  url: string,
  init: RequestInit,
  options: CallOptions = {}
): Promise<{ status: number; body: unknown; headers: Headers }> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: 'manual',
      signal: options.signal
        ? AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), options.signal])
        : AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new GithubWebError('network');
  }
  // A redirect is never followed: the targets are fixed, and a 3xx is a refusal here
  if (response.status >= 300 && response.status < 400)
    throw new GithubWebError('http', response.status);
  let bytes: Buffer;
  try {
    bytes = await readLimitedResponse(
      response,
      MAX_RESPONSE_BYTES,
      () => new GithubWebError('invalid')
    );
  } catch (error) {
    throw error instanceof GithubWebError
      ? error
      : new GithubWebError('network');
  }
  const { headers } = response;
  if (bytes.length === 0)
    return { status: response.status, body: null, headers };
  try {
    return {
      status: response.status,
      body: JSON.parse(bytes.toString('utf8')),
      headers,
    };
  } catch {
    if (response.status >= 400)
      return { status: response.status, body: null, headers };
    throw new GithubWebError('invalid');
  }
}

const apiHeaders = (token: string): Record<string, string> => ({
  ...GITHUB_HEADERS,
  authorization: `Bearer ${token}`,
});

async function apiGet<T>(
  path: string,
  token: string,
  schema: z.ZodType<T>,
  options: CallOptions
): Promise<T> {
  const { status, body } = await send(
    `${API}${path}`,
    { method: 'GET', headers: apiHeaders(token) },
    options
  );
  if (status !== 200) throw new GithubWebError('http', status);
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new GithubWebError('invalid');
  return parsed.data;
}

/** `code` (from the callback's query) -> a user-to-server token. */
export async function exchangeCode(
  code: string,
  options: CallOptions = {}
): Promise<string> {
  const credentials = oauthCredentials();
  if (!credentials) throw new GithubWebError('not-configured');
  const { status, body } = await send(
    TOKEN_URL,
    {
      method: 'POST',
      headers: {
        ...GITHUB_HEADERS,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        code,
      }),
    },
    options
  );
  // GitHub answers 200 with {error: ...} for a bad code; the shape check covers it
  const parsed = TokenSchema.safeParse(body);
  if (status !== 200 || !parsed.success)
    throw new GithubWebError('http', status);
  return parsed.data.access_token;
}

export async function getAuthenticatedUserId(
  token: string,
  options: CallOptions = {}
): Promise<number> {
  return (await apiGet('/user', token, UserSchema, options)).id;
}

/** Every installation the user's token can see (bounded). The caller looks for its one installation in this list. */
export async function listUserInstallations(
  token: string,
  options: CallOptions = {}
): Promise<UserInstallation[]> {
  const all: UserInstallation[] = [];
  for (let page = 1; page <= MAX_INSTALLATION_PAGES; page++) {
    const result = await apiGet(
      `/user/installations?per_page=100&page=${page}`,
      token,
      InstallationsPageSchema,
      options
    );
    all.push(...result.installations);
    if (result.installations.length < 100) break;
  }
  return all;
}

/**
 * The user's membership of an organization, or null when GitHub refuses. Null means "do not bind" (fail-closed).
 * Spike result (2026-12-04, dev App): with the App holding Organizations > Members: Read-only, this endpoint works
 * with the App's user token and an organization installed again was bound (ADR-0026 §2). A 403 means the App lacks
 * that permission (the `not-authorized` wording names it), the organization requires SAML SSO and the token has
 * no SSO authorization, or the organization blocked the App; a 404 means the user is not a member.
 */
export async function getOrgMembership(
  token: string,
  login: string,
  options: CallOptions = {}
): Promise<OrgMembership | null> {
  if (!GITHUB_LOGIN.test(login)) return null;
  const { status, body, headers } = await send(
    `${API}/user/memberships/orgs/${encodeURIComponent(login)}`,
    { method: 'GET', headers: apiHeaders(token) },
    options
  );
  // A 403 that is a temporary limit (retry-after, an empty rate limit, or a secondary limit named in the message) is
  // not a refusal: the caller may try again
  const message = (body as { message?: unknown } | null)?.message;
  if (
    status === 403 &&
    isTemporaryLimit(
      status,
      headers,
      typeof message === 'string' ? message : undefined
    )
  )
    throw new GithubWebError('http', 403);
  if (status === 403 || status === 404) return null;
  if (status !== 200) throw new GithubWebError('http', status);
  const parsed = MembershipSchema.safeParse(body);
  if (!parsed.success) throw new GithubWebError('invalid');
  return parsed.data;
}

/**
 * Revokes the user's whole authorization of the App (`DELETE /applications/{client_id}/grant`): the access token and
 * its refresh token, and the grant itself. Ceviora does not use the user's authorization after the callback, and
 * dropping the token would leave it valid at GitHub for up to 8 hours.
 */
export async function revokeUserGrant(token: string): Promise<void> {
  const credentials = oauthCredentials();
  if (!credentials) throw new GithubWebError('not-configured');
  const basic = Buffer.from(
    `${credentials.clientId}:${credentials.clientSecret}`
  ).toString('base64');
  const { status } = await send(
    `${API}/applications/${encodeURIComponent(credentials.clientId)}/grant`,
    {
      method: 'DELETE',
      headers: {
        ...GITHUB_HEADERS,
        authorization: `Basic ${basic}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ access_token: token }),
    }
  );
  if (status !== 204 && status !== 404)
    throw new GithubWebError('http', status);
}

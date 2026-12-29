/**
 * Calls a route handler with a built NextRequest (shared by the route-level tests). `Handler` types the context of a
 * dynamic route (`{ params: Promise<...> }`); `callerFor(users)` resolves `as: 'name'` to that user's Bearer JWT.
 */
import { NextRequest } from 'next/server';
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';

// The requests stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

export type Handler = (
  request: NextRequest,
  context: { params: Promise<any> }
) => Promise<Response>;

export interface CallOptions {
  /** A Bearer JWT. */
  bearer?: string;
  /** Send `bearer` as the `access_token` cookie instead of the Authorization header. */
  cookie?: boolean;
  /** The response may have no body (a redirect, a 204): `body` is then null. Without it, an empty body throws. */
  allowEmptyBody?: boolean;
  body?: unknown;
  params?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface CallResult {
  status: number;
  headers: Headers;
  body: any;
}

export async function call(
  handler: Handler,
  method: string,
  path: string,
  options: CallOptions = {}
): Promise<CallResult> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-ceviora-client-ip': '198.51.100.30',
    ...options.headers,
  };
  if (options.bearer && options.cookie)
    headers['cookie'] = `access_token=${options.bearer}`;
  else if (options.bearer)
    headers['authorization'] = `Bearer ${options.bearer}`;
  const response = await handler(
    new NextRequest(`http://localhost:33000${path}`, {
      method,
      headers,
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
    { params: Promise.resolve(options.params ?? {}) }
  );
  if (options.allowEmptyBody) {
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text ? JSON.parse(text) : null,
    };
  }
  return {
    status: response.status,
    headers: response.headers,
    body: await response.json(),
  };
}

/**
 * `call` with `as: '<name>'` meaning the Bearer JWT of `users[name]` (looked up at call time); an explicit `bearer` is
 * used when there is no `as`. `clientIp` is the file's own `x-ceviora-client-ip` (the rate-limit buckets are per IP, so
 * test files that count requests keep distinct ones). `allowEmptyBody` is for a file whose routes redirect.
 */
export function callerFor(
  users: Record<string, { jwt: string }>,
  defaults: { clientIp?: string; allowEmptyBody?: boolean } = {}
) {
  return (
    handler: Handler,
    method: string,
    path: string,
    options: CallOptions & { as?: string | null } = {}
  ) => {
    const { as, ...rest } = options;
    return call(handler, method, path, {
      ...rest,
      ...(defaults.clientIp
        ? {
            headers: {
              'x-ceviora-client-ip': defaults.clientIp,
              ...rest.headers,
            },
          }
        : {}),
      ...(defaults.allowEmptyBody ? { allowEmptyBody: true } : {}),
      ...(as ? { bearer: users[as]!.jwt } : {}),
    });
  };
}

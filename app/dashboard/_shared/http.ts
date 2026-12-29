import { sessionFetch } from '@/app/lib/http/session-fetch';

/** Outcome of an API call; `status` 0 means the request never got an answer */
export type ApiResult<T> =
  | { ok: true; status: number; data: T; code?: undefined }
  | { ok: false; status: number; code?: string; data?: undefined };

/** The request helper the dashboard screens' api modules share: one fetch, one `ApiResult`. */
type Body = any;

export async function call<T>(
  url: string,
  init: RequestInit,
  pick: (body: Body) => T | undefined
): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await sessionFetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...init,
    });
  } catch {
    return { ok: false, status: 0 };
  }
  let body: Body = null;
  try {
    body = await response.json();
  } catch {
    /* an empty or non-JSON body */
  }
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      code: typeof body?.code === 'string' ? body.code : undefined,
    };
  }
  let data: T | undefined;
  try {
    data = pick(body);
  } catch {
    // A body of an unexpected shape is an error, not a crash
    data = undefined;
  }
  // A 2xx that does not have the expected shape is not trusted
  return data === undefined
    ? { ok: false, status: response.status }
    : { ok: true, status: response.status, data };
}

/** A non-null object, for checking the shape of a response body. */
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export const JSON_HEADERS = { 'content-type': 'application/json' };
export const enc = encodeURIComponent;

/** A server view as it arrives over JSON: a Date is an ISO string (nothing else changes). */
export type Wire<T> = T extends Date
  ? string
  : T extends readonly (infer U)[]
    ? Wire<U>[]
    : T extends object
      ? { [K in keyof T]: Wire<T[K]> }
      : T;

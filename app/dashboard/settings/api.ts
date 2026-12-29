import { sessionFetch } from '@/app/lib/http/session-fetch';
import { JSON_HEADERS, call, type ApiResult } from '../_shared/http';
import {
  readPreferenceList,
  readSessions,
  type PreferenceInput,
  type PreferenceList,
  type SessionItem,
} from './model';

/** One answer of a change request. `status` 0: the request never got an answer. */
export interface Reply {
  status: number;
  body: unknown;
  /** Retry-After, in seconds, when the server sent one */
  retryAfter: number | null;
}

async function request(url: string, init: RequestInit): Promise<Reply> {
  let response: Response;
  try {
    response = await sessionFetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...init,
    });
  } catch {
    return { status: 0, body: null, retryAfter: null };
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    /* an empty or non-JSON body */
  }
  const wait = Number(response.headers.get('retry-after'));
  return {
    status: response.status,
    body,
    retryAfter: Number.isFinite(wait) && wait > 0 ? wait : null,
  };
}

const send = (url: string, method: string, body?: unknown) =>
  request(url, {
    method,
    headers: body === undefined ? undefined : JSON_HEADERS,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** Calls to /api/user/* and /api/notifications/*. The same-origin cookie is the session. */
export const settingsApi = {
  updateName: (name: string) => send('/api/user/profile', 'PATCH', { name }),
  changePassword: (currentPassword: string, newPassword: string) =>
    send('/api/user/profile', 'POST', { currentPassword, newPassword }),
  listSessions: (signal?: AbortSignal): Promise<ApiResult<SessionItem[]>> =>
    call('/api/user/sessions', { signal }, readSessions),
  endSession: (id: string) =>
    send(`/api/user/sessions/${encodeURIComponent(id)}`, 'DELETE'),
  endAllSessions: () => send('/api/user/sessions', 'DELETE'),
  listPreferences: (signal?: AbortSignal): Promise<ApiResult<PreferenceList>> =>
    call('/api/notifications/preferences', { signal }, readPreferenceList),
  savePreference: (preference: PreferenceInput) =>
    send('/api/notifications/preferences', 'POST', {
      preferences: [preference],
    }),
  resetPreferences: () => send('/api/notifications/preferences', 'DELETE'),
  sendTest: (channel: string) =>
    send('/api/notifications/test', 'POST', { channel }),
};

export type SettingsApi = typeof settingsApi;

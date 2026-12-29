/**
 * What an action of the vendors screen and the inbox resolves to: a bare boolean (success or not) or the HTTP status
 * of the failure, so the screen can say why it failed (`failureKind`: 401 sign in, 403 / 404 the permission or the
 * target is gone, 429 wait). Anything else keeps the screen's own "try again" text.
 */
export type ActionOutcome = boolean | { ok: boolean; status?: number };

export interface ActionErrorTexts {
  unauthorized: string;
  forbidden: string;
  rateLimited: string;
}

/** What the user can do about a failed request, from its HTTP status; `other` keeps the caller's own text. */
export type FailureKind =
  'unauthorized' | 'forbidden' | 'rate-limited' | 'other';

/** The one place a status becomes a kind of failure (the screens turn the kind into a sentence). */
export function failureKind(status: number | undefined): FailureKind {
  switch (status) {
    case 401:
      return 'unauthorized';
    case 403:
    case 404:
      return 'forbidden';
    case 429:
      return 'rate-limited';
    default:
      return 'other';
  }
}

export const isOk = (outcome: ActionOutcome): boolean =>
  typeof outcome === 'boolean' ? outcome : outcome.ok;

/** The text for a failed outcome: by status when the status is one the user can act on, else `fallback`. */
export function failureText(
  outcome: ActionOutcome,
  fallback: string,
  texts: ActionErrorTexts
): string {
  if (typeof outcome === 'boolean') return fallback;
  return kindText(failureKind(outcome.status), fallback, texts);
}

/** The sentence for a kind of failure (`other`: the caller's fallback). */
export function kindText(
  kind: FailureKind,
  fallback: string,
  texts: ActionErrorTexts
): string {
  switch (kind) {
    case 'unauthorized':
      return texts.unauthorized;
    case 'forbidden':
      return texts.forbidden;
    case 'rate-limited':
      return texts.rateLimited;
    default:
      return fallback;
  }
}

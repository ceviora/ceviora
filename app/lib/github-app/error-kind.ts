/**
 * What an error of the sync is, in one place: the text that may be logged (`errorKind`) and whether the failure is worth
 * retrying (`isTransient`). Nothing but a fixed kind or an error's name is ever returned: the message of a library error
 * can carry a path, a response or a token, so it is not logged.
 */
import {
  DbTimeoutError,
  EcosystemMismatchError,
  FindingsNotRecordedError,
  RefLimitError,
} from '@/app/lib/supply-chain/check-service';
import { AppKeyError } from './app-jwt';
import { GithubApiError } from './client';
import { LockfileParseError } from './lockfile';

/** The whole sync of one repository ran past its deadline. */
export class SyncDeadlineError extends Error {
  constructor() {
    super('the sync passed its deadline');
  }
}

export function errorKind(error: unknown): string {
  if (error instanceof GithubApiError) return `github:${error.kind}`;
  if (error instanceof AppKeyError) return 'app-key';
  if (error instanceof SyncDeadlineError) return 'deadline';
  if (error instanceof LockfileParseError)
    return `lockfile-parse:${error.reason}`;
  if (error instanceof DbTimeoutError) return 'db-timeout';
  if (error instanceof FindingsNotRecordedError) return 'findings-not-recorded';
  if (error instanceof RefLimitError) return 'ref-limit';
  if (error instanceof EcosystemMismatchError) return 'ecosystem-mismatch';
  return error instanceof Error ? error.name : 'unknown';
}

/** A failure that is likely to pass by itself: the mark stays and the pickup tries again after a pause. */
export function isTransient(error: unknown): boolean {
  if (error instanceof GithubApiError)
    return ['timeout', 'network', 'server', 'rate-limited'].includes(
      error.kind
    );
  return (
    error instanceof AppKeyError ||
    error instanceof SyncDeadlineError ||
    error instanceof LockfileParseError ||
    error instanceof DbTimeoutError ||
    error instanceof FindingsNotRecordedError
  );
}

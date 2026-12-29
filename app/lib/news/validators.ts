/**
 * Forget a feed's stored ETag / Last-Modified (a feed that is unregistered, or a legacy row whose URL changed). Best
 * effort: the store logs a Redis failure, and the validators expire by themselves (VALIDATOR_TTL_SECONDS).
 */
import {
  RedisFeedValidatorStore,
  type FeedValidatorStore,
} from './rss-validator-store';

let shared: FeedValidatorStore | undefined;

/** One store per process; no connection is made until the first use. */
export function sharedValidatorStore(): FeedValidatorStore {
  shared ??= new RedisFeedValidatorStore();
  return shared;
}

export async function forgetFeedValidators(
  url: string | null,
  store: FeedValidatorStore = sharedValidatorStore()
): Promise<void> {
  if (!url) return;
  try {
    await store.delete(url);
  } catch {
    // the validators expire by themselves
  }
}

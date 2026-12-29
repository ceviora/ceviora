/**
 * Reject with `makeError()` when `work` has not settled in `ms`. Used by the news code (the queue, the validator
 * store, the network phase of a fetch) and by other code that needs a deadline on a promise (the external
 * notification queue add). The work itself is not cancelled here (give it an AbortSignal for
 * that); a late rejection of it is swallowed so it does not become an unhandled rejection.
 */
export async function withTimeout<T>(
  work: Promise<T>,
  ms: number,
  makeError: () => Error
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(makeError()), ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
    work.catch(() => undefined);
  }
}

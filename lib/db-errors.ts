/**
 * Classification of database errors (pure functions; no Next.js / Prisma runtime imports, so the custom server,
 * the worker and API routes can all use them).
 *
 * Prisma 7's pg driver adapter exposes the SQLSTATE at meta.driverAdapterError.cause.code; for raw queries the
 * code only appears in the message ("Code: `57014`").
 */
type DbErrorLike = {
  code?: unknown;
  name?: unknown;
  message?: unknown;
  meta?: {
    driverAdapterError?: { cause?: { code?: unknown; message?: unknown } };
  };
};

function sqlState(error: unknown): string | undefined {
  const e = error as DbErrorLike | null | undefined;
  const code = e?.meta?.driverAdapterError?.cause?.code;
  return typeof code === 'string' ? code : undefined;
}

function messageOf(error: unknown): string {
  const m = (error as DbErrorLike | null | undefined)?.message;
  return typeof m === 'string' ? m : '';
}

/**
 * True for PostgreSQL's statement timeout (SQLSTATE 57014). The message is only consulted for errors that come from
 * Prisma / the driver (isDatabaseError), so an application error whose text mentions "statement timeout" is not one.
 */
export function isStatementTimeoutError(error: unknown): boolean {
  if (sqlState(error) === '57014') return true;
  return (
    isDatabaseError(error) &&
    /\b57014\b|statement timeout/i.test(messageOf(error))
  );
}

/** True for PostgreSQL's lock timeout (SQLSTATE 55P03, "canceling statement due to lock timeout"); see above. */
export function isLockTimeoutError(error: unknown): boolean {
  if (sqlState(error) === '55P03') return true;
  return (
    isDatabaseError(error) && /\b55P03\b|lock timeout/i.test(messageOf(error))
  );
}

/**
 * True for Prisma's interactive-transaction timeouts (P2028): no connection within `maxWait` ("Unable to start a
 * transaction in the given time") or a transaction past its `timeout` ("... on an expired transaction"). The other
 * P2028 errors (already committed or rolled back, transaction not found) are bugs in the caller, not a busy database.
 */
export function isTransactionTimeoutError(error: unknown): boolean {
  const e = error as DbErrorLike | null | undefined;
  if (e?.code !== 'P2028') return false;
  return /Unable to start a transaction in the given time|on an expired transaction/.test(
    messageOf(error)
  );
}

const POOL_TIMEOUT_MESSAGE = 'timeout exceeded when trying to connect';

/**
 * True when the connection pool had no free connection in time (pg-pool's `connectionTimeoutMillis`, the wait for a
 * free connection). Prisma passes it on as a plain Error with exactly this message and no code, or inside the driver
 * adapter's error. The match is exact, so an error that merely mentions the words (or carries a code of its own) is
 * not one. A timeout while a new connection is being established ("Connection terminated due to connection timeout")
 * is not covered: that is a database that does not answer, and stays a 500.
 */
export function isPoolTimeoutError(error: unknown): boolean {
  const e = error as DbErrorLike | null | undefined;
  if (!e || typeof e !== 'object') return false;
  if (e.code === undefined && messageOf(error) === POOL_TIMEOUT_MESSAGE)
    return true;
  return e.meta?.driverAdapterError?.cause?.message === POOL_TIMEOUT_MESSAGE;
}

/**
 * Statement, lock, transaction or pool timeout: the request can be retried later (503), it is not a bug in the request.
 */
export function isDbTimeoutError(error: unknown): boolean {
  // These two carry text from the request in their message (an unknown key of a strict schema, a snippet of invalid
  // JSON), so a caller can write "57014" or "driverAdapterError" into it. They are never a database error.
  const name = (error as DbErrorLike | null | undefined)?.name;
  if (name === 'ZodError' || name === 'SyntaxError') return false;
  return (
    isStatementTimeoutError(error) ||
    isLockTimeoutError(error) ||
    isTransactionTimeoutError(error) ||
    isPoolTimeoutError(error)
  );
}

/**
 * True for errors that come from Prisma / the driver and whose message carries SQL, table or column names
 * (CWE-209). Matches Prisma's error classes, P-codes, the "Invalid `prisma.x()` invocation" preamble and raw
 * query failures.
 */
export function isDatabaseError(error: unknown): boolean {
  const e = error as DbErrorLike | null | undefined;
  if (!e || typeof e !== 'object') return false;
  if (typeof e.name === 'string' && /^PrismaClient/.test(e.name)) return true;
  if (typeof e.code === 'string' && /^P\d{4}$/.test(e.code)) return true;
  if (sqlState(error) !== undefined) return true;
  return /Invalid `prisma\.|Raw query failed|\bprisma\.\$|driverAdapterError|Code: `[0-9A-Z]{5}`/.test(
    messageOf(error)
  );
}

/**
 * The message that may be returned to a client. Database errors become a fixed generic text (the details go to the
 * server log); other errors keep their message, as before.
 */
export function safeErrorMessage(
  error: unknown,
  fallback = 'Unknown error'
): string {
  if (isDatabaseError(error)) return 'Internal server error';
  return error instanceof Error && error.message ? error.message : fallback;
}

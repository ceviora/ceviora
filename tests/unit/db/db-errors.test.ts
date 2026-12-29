/**
 * Database error classification (CWE-209: no SQL / table names in responses).
 * @vitest-environment node
 */
import { describe, it, expect } from 'vitest';

import {
  isDatabaseError,
  isDbTimeoutError,
  isLockTimeoutError,
  isStatementTimeoutError,
  safeErrorMessage,
} from '@/lib/db-errors';
import { isPoolTimeoutError, isTransactionTimeoutError } from '@/lib/db-errors';

const adapterError = (code: string, message = 'boom') =>
  Object.assign(new Error(message), {
    meta: { driverAdapterError: { cause: { code } } },
  });
const LEAKY =
  'Invalid `prisma.alert.findMany()` invocation: column "alerts.secretColumn" does not exist';

describe('timeout classification', () => {
  it('57014 is a statement timeout (adapter code, raw-query message, server message)', () => {
    expect(isStatementTimeoutError(adapterError('57014'))).toBe(true);
    expect(
      isStatementTimeoutError(new Error('Raw query failed. Code: `57014`'))
    ).toBe(true);
    expect(
      isStatementTimeoutError(
        Object.assign(
          new Error('canceling statement due to statement timeout'),
          { code: 'P2010' }
        )
      )
    ).toBe(true);
    // an application error that merely mentions the words is not a database timeout
    expect(
      isStatementTimeoutError(
        new Error('report generation hit a statement timeout')
      )
    ).toBe(false);
    expect(isStatementTimeoutError(adapterError('23505'))).toBe(false);
  });

  it('55P03 is a lock timeout', () => {
    expect(isLockTimeoutError(adapterError('55P03'))).toBe(true);
    expect(
      isLockTimeoutError(
        Object.assign(new Error('canceling statement due to lock timeout'), {
          code: 'P2010',
        })
      )
    ).toBe(true);
    expect(
      isLockTimeoutError(
        new Error('waited for a lock timeout in the job queue')
      )
    ).toBe(false);
    expect(isLockTimeoutError(adapterError('57014'))).toBe(false);
    expect(isDbTimeoutError(adapterError('55P03'))).toBe(true);
    expect(isDbTimeoutError(adapterError('57014'))).toBe(true);
    expect(isDbTimeoutError(new Error('unique constraint'))).toBe(false);
  });

  it.each([null, undefined, 'text', 42, {}])(
    'is false for non-errors (%j)',
    value => {
      expect(isDbTimeoutError(value)).toBe(false);
      expect(isDatabaseError(value)).toBe(false);
    }
  );
});

describe('isDatabaseError / safeErrorMessage', () => {
  it('recognizes Prisma and driver errors', () => {
    expect(
      isDatabaseError(
        Object.assign(new Error('x'), { name: 'PrismaClientKnownRequestError' })
      )
    ).toBe(true);
    expect(
      isDatabaseError(Object.assign(new Error('x'), { code: 'P2002' }))
    ).toBe(true);
    expect(isDatabaseError(adapterError('42703'))).toBe(true);
    expect(isDatabaseError(new Error(LEAKY))).toBe(true);
    expect(
      isDatabaseError(
        new Error(
          'Raw query failed. Code: `42883`. Message: `function x() does not exist`'
        )
      )
    ).toBe(true);
    expect(isDatabaseError(new Error('Target not found'))).toBe(false);
  });

  it('hides database error details and keeps other messages', () => {
    expect(safeErrorMessage(new Error(LEAKY))).toBe('Internal server error');
    expect(
      safeErrorMessage(
        adapterError('57014', 'canceling statement due to statement timeout')
      )
    ).toBe('Internal server error');
    expect(safeErrorMessage(new Error('Target not found'))).toBe(
      'Target not found'
    );
    expect(safeErrorMessage('not an error', 'Fallback')).toBe('Fallback');
    expect(safeErrorMessage(new Error(''), 'Fallback')).toBe('Fallback');
  });
});

describe('transaction timeout classification (P2028)', () => {
  const p2028 = (message: string) =>
    Object.assign(new Error(message), { code: 'P2028' });
  const START =
    'Transaction API error: Unable to start a transaction in the given time.';
  const EXPIRED =
    'Transaction API error: A query cannot be executed on an expired transaction. The timeout for this transaction was 10 ms, however 55 ms passed since the start of the transaction. Consider increasing the interactive transaction timeout or doing less work in the transaction.';

  it('no connection within maxWait, and a transaction past its timeout, are timeouts', () => {
    for (const message of [START, EXPIRED]) {
      expect(isTransactionTimeoutError(p2028(message))).toBe(true);
      expect(isDbTimeoutError(p2028(message))).toBe(true);
    }
  });

  it('the other P2028 errors are not timeouts', () => {
    for (const message of [
      'Transaction API error: Transaction already closed: A query cannot be executed on a committed transaction.',
      'Transaction API error: Transaction already closed: A query cannot be executed on a transaction that was rolled back.',
      "Transaction API error: Transaction not found. Transaction ID is invalid, refers to an old closed transaction Prisma doesn't have information about anymore, or was obtained before disconnecting.",
    ]) {
      expect(isTransactionTimeoutError(p2028(message))).toBe(false);
      expect(isDbTimeoutError(p2028(message))).toBe(false);
    }
  });

  it('the debug-log text about a transaction that was already committed or rolled back stays a 500', () => {
    // In Prisma's runtime this is only the text of a debug log, never thrown as an error. If a later version throws it,
    // it still is not a database that is too busy, so it must not become a 503.
    expect(
      isDbTimeoutError(
        p2028(
          'Transaction already committed or rolled back when timeout happened.'
        )
      )
    ).toBe(false);
  });

  it('the same words without the P2028 code are not a timeout, and neither is a ZodError', () => {
    expect(isTransactionTimeoutError(new Error(START))).toBe(false);
    expect(isDbTimeoutError(new Error(EXPIRED))).toBe(false);
    expect(
      isDbTimeoutError(
        Object.assign(new Error(START), { name: 'ZodError', code: 'P2028' })
      )
    ).toBe(false);
    expect(isTransactionTimeoutError(null)).toBe(false);
  });
});

describe('pool timeout classification', () => {
  const MESSAGE = 'timeout exceeded when trying to connect';

  it('the plain Error that pg gives when the pool has no connection in time is a timeout', () => {
    expect(isPoolTimeoutError(new Error(MESSAGE))).toBe(true);
    expect(isDbTimeoutError(new Error(MESSAGE))).toBe(true);
  });

  it('the same message inside the driver adapter error is a timeout', () => {
    const wrapped = Object.assign(new Error('adapter failed'), {
      meta: { driverAdapterError: { cause: { message: MESSAGE } } },
    });
    expect(isDbTimeoutError(wrapped)).toBe(true);
  });

  it('a timeout while a new connection is being established is not a pool wait and stays a 500', () => {
    const establishing = new Error(
      'Connection terminated due to connection timeout',
      { cause: new Error(MESSAGE) }
    );
    expect(isPoolTimeoutError(establishing)).toBe(false);
    expect(isDbTimeoutError(establishing)).toBe(false);
  });

  it('only the exact message counts: other text, a code of its own, a ZodError and non-errors are not timeouts', () => {
    expect(isDbTimeoutError(new Error(`${MESSAGE} for a report`))).toBe(false);
    expect(isDbTimeoutError(new Error(`a ${MESSAGE}`))).toBe(false);
    expect(
      isDbTimeoutError(
        Object.assign(new Error(MESSAGE), { code: 'ECONNREFUSED' })
      )
    ).toBe(false);
    expect(
      isDbTimeoutError(Object.assign(new Error(MESSAGE), { name: 'ZodError' }))
    ).toBe(false);
    expect(isPoolTimeoutError(null)).toBe(false);
    expect(isPoolTimeoutError(MESSAGE)).toBe(false);
  });
});

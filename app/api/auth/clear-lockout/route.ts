/**
 * Clear account lockout for testing purposes
 * This endpoint should only be available in development mode
 */

import { NextRequest, NextResponse } from 'next/server';
import { AccountLockout } from '@/app/lib/auth/accountLockout';
import { logger } from '@/app/lib/monitoring/logger';
import { getErrorMessage } from '@/app/lib/type-utils';

export async function POST(request: NextRequest) {
  // Only allow in development mode
  if (process.env.NODE_ENV !== 'development') {
    return NextResponse.json(
      { error: 'This endpoint is only available in development mode' },
      { status: 403 }
    );
  }

  try {
    const lockout = new AccountLockout();

    // Clear lockout for common test IPs
    await lockout.clearLockout(undefined, '::1');
    await lockout.clearLockout(undefined, '127.0.0.1');

    return NextResponse.json({
      message: 'Lockout state cleared successfully',
      cleared: ['::1', '127.0.0.1'],
    });
  } catch (error) {
    logger.error('Failed to clear lockout', {
      error: getErrorMessage(error),
    });
    return NextResponse.json(
      { error: 'Failed to clear lockout state' },
      { status: 500 }
    );
  }
}

import { NextRequest, NextResponse } from 'next/server';
import { verifyAuthWithBearer } from '../../_lib/auth';
import { notificationService } from '../../_lib/notifications/notification-service';
import { classifySendFailure } from '@/app/lib/notifications/send-failure';
import { z } from 'zod';
import { logger } from '@/app/lib/monitoring/logger';
import { authErrorResponse } from '@/app/api/_lib/auth/request-auth';
import { rateLimiterService } from '@/app/api/_lib/middleware/rateLimiter';
import { rateLimitedResponse } from '@/app/api/_lib/middleware/rate-limited-response';

const TestNotificationSchema = z.object({
  channel: z.enum(['EMAIL', 'SLACK', 'WEBHOOK', 'SMS', 'IN_APP']),
});

/** Test sends per person and channel: a test reaches a third party (an inbox, a Slack channel, a URL) */
const TEST_LIMIT = 5;
const TEST_WINDOW = '10m';

const tooManyTests = (retryAfter: number | undefined) =>
  rateLimitedResponse(
    'Too many test notifications. Try again later.',
    retryAfter,
    60
  );

function failure(error: unknown): NextResponse {
  const authResponse = authErrorResponse(error);
  if (authResponse) return authResponse;
  if (error instanceof z.ZodError) {
    return NextResponse.json(
      { error: 'Invalid request data', details: error.issues },
      { status: 400 }
    );
  }
  // A closed code and a fixed sentence: nothing the destination answered, and no reason a destination was refused.
  // A destination's own failure is a 422 (not our 5xx); a setting of the person that cannot work is a 400.
  const failed = classifySendFailure(error);
  if (failed.status === 400)
    return NextResponse.json(
      { error: 'The test notification cannot be sent', code: failed.code },
      { status: 400 }
    );
  if (failed.status === 422) {
    logger.warn('Test notification failed at the destination', {
      // upstreamStatus: what the destination answered (or null), for this log only; never in the response
      metadata: {
        code: failed.code,
        upstreamStatus: failed.upstreamStatus ?? null,
      },
    });
    return NextResponse.json(
      { error: 'The destination did not accept the test', code: failed.code },
      { status: 422 }
    );
  }
  logger.error('Failed to send test notification:', error);
  return NextResponse.json(
    {
      error: 'Failed to send test notification',
      message:
        'The test notification could not be sent. Check the channel settings and try again.',
    },
    { status: 500 }
  );
}

/**
 * POST /api/notifications/test
 * Send a test notification to verify channel configuration
 */
export async function POST(request: NextRequest) {
  try {
    const user = await verifyAuthWithBearer(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { channel } = TestNotificationSchema.parse(await request.json());

    // The counter is per user (the session) and per channel (a value of the enum above)
    const limit = await rateLimiterService.check(request, {
      limit: TEST_LIMIT,
      window: TEST_WINDOW,
      keyPath: `/api/notifications/test/${channel}`,
      userId: user.id,
    });
    if (!limit.success) return tooManyTests(limit.retryAfter);

    const sent = await notificationService.sendTestNotification(
      user.id,
      channel
    );

    return NextResponse.json({
      message: `Test ${channel} notification sent successfully`,
      channel,
      timestamp: new Date(),
      // The mail was rendered on this machine and nothing went out (no SMTP_HOST outside production)
      ...(sent?.local === true && { delivery: 'local' }),
    });
  } catch (error: unknown) {
    return failure(error);
  }
}

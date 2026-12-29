import { cookies } from 'next/headers';
import { NextRequest, NextResponse } from 'next/server';
import { signWebSocketToken, verifyAuth } from '@/app/api/_lib/auth';
import { logger } from '@/app/lib/monitoring/logger';
import { authErrorResponse } from '@/app/api/_lib/auth/request-auth';
import { readSessionCookie } from '@/app/api/_lib/auth/session-cookie';
import { verifyAccessTokenClaims } from '@/app/api/_lib/auth/token-claims';

const WEBSOCKET_TOKEN_SECONDS = 3600;

/** The access token cookie of this request, or undefined (none: the development bypass; no request scope: a unit test). */
async function accessTokenCookie(): Promise<string | undefined> {
  try {
    return readSessionCookie(await cookies(), 'access_token');
  } catch {
    return undefined;
  }
}

interface WebSocketTokenWindow {
  /** `iat` to sign with, seconds. */
  iat: number;
  /** Seconds from `iat` to the expiry (the lifetime to sign with). */
  expiresIn: number;
  /** Seconds from now to the expiry (what the client is told). */
  remaining: number;
}

/**
 * The window of the websocket token.
 *
 * It takes the `iat` of the access token it was requested with and never outlives that token: signing it with the
 * time of the signature would let a request that passed the access check just before a sign-out get a token issued
 * after the cut-off (`tokensValidAfter`) that lives for an hour. It expires at the earlier of the access token's
 * `exp` and now + one hour (an access token can live longer than an hour). The browser asks again when it needs more.
 *
 * Without an access token cookie (the development bypass) there is nothing to carry over: now, for one hour. With a
 * cookie that yields no claims, or one that has already run out, there is no window (null): the caller answers 401.
 */
function websocketTokenWindow(
  accessToken: string | undefined,
  nowSec: number = Math.floor(Date.now() / 1000)
): WebSocketTokenWindow | null {
  if (accessToken === undefined) {
    return {
      iat: nowSec,
      expiresIn: WEBSOCKET_TOKEN_SECONDS,
      remaining: WEBSOCKET_TOKEN_SECONDS,
    };
  }
  const claims = verifyAccessTokenClaims(accessToken);
  if (
    !claims ||
    typeof claims.iat !== 'number' ||
    typeof claims.exp !== 'number'
  )
    return null;
  const expSec = Math.min(claims.exp, nowSec + WEBSOCKET_TOKEN_SECONDS);
  if (expSec <= nowSec || expSec <= claims.iat) return null;
  return {
    iat: claims.iat,
    expiresIn: expSec - claims.iat,
    remaining: expSec - nowSec,
  };
}

/**
 * POST /api/auth/websocket-token
 * Generate a WebSocket-specific JWT token for real-time connections
 * This token has a shorter lifespan and limited scope for WebSocket use only
 */
export async function POST(request: NextRequest) {
  try {
    // Verify user is authenticated
    const user = await verifyAuth();
    if (!user) {
      logger.warn('Unauthorized WebSocket token request', {
        component: 'websocket-auth',
        operation: 'generate-token',
      });

      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Signed like every other token (RS256 or HS256, auth/jwt-keys.ts); a missing key throws and answers 500 below
    const window = websocketTokenWindow(await accessTokenCookie());
    if (!window) {
      logger.warn(
        'WebSocket token refused: the access token is unreadable or about to expire',
        {
          component: 'websocket-auth',
          operation: 'generate-token',
        }
      );
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const wsToken = signWebSocketToken(
      {
        sub: user.sub,
        email: user.email,
        ...(user.role ? { role: user.role } : {}),
      },
      {
        expiresIn: window.expiresIn,
        iat: window.iat,
        claims: { purpose: 'dashboard-metrics' },
      }
    );

    logger.info('WebSocket token generated', {
      component: 'websocket-auth',
      operation: 'generate-token',
      metadata: {
        userId: user.sub,
        tokenType: 'websocket',
        expiresIn: window.remaining,
      },
    });

    // Return the token
    return NextResponse.json({
      token: wsToken,
      expiresIn: window.remaining, // seconds
      type: 'websocket',
    });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    logger.error(
      'Error generating WebSocket token',
      {
        component: 'websocket-auth',
        operation: 'generate-token',
      },
      error instanceof Error ? error : new Error(String(error))
    );

    return NextResponse.json(
      { error: 'Failed to generate WebSocket token' },
      { status: 500 }
    );
  }
}

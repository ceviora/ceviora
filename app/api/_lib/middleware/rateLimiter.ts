/**
 * Rate limiting for login and refresh (`rateLimiter`) and for the routes that count by a fixed limit
 * (`rateLimiterService`). Uses a sliding window with Redis for distributed rate limiting (in-memory when Redis is
 * not available).
 */

import { NextRequest, NextResponse } from 'next/server';
import type { Redis } from 'ioredis';
import crypto from 'crypto';
import { logger } from '@/app/lib/monitoring/logger';
import {
  getClientIp,
  rateLimitCoarseIpKey,
  rateLimitIpKey,
} from '@/lib/client-ip';
import { LOGIN_RATE_LIMIT } from './rate-limit-identity';
import {
  checkWindow,
  createFailFastRedisClient,
  reportFallback,
} from './redis-window';
import {
  LOGIN_PATH,
  REFRESH_PATH,
  decodedPath,
} from '@/app/api/_lib/auth/auth-paths';

type LimitResult = { allowed: boolean; remaining: number; resetAt: number };

// Initialize Redis client (fallback to in-memory if Redis not available)
let redisClient: Redis | null = null;
const memoryStore = new Map<string, { count: number; resetAt: number }>();

// Maximum memory store size to prevent memory leaks
const MAX_MEMORY_STORE_SIZE = 10000;
const MEMORY_STORE_CLEANUP_INTERVAL = 60 * 1000; // 1 minute

try {
  if (process.env['REDIS_URL']) {
    redisClient = createFailFastRedisClient('rate-limiter');
    // No 'error' listener of its own: createFailFastRedisClient() logs connection errors (once per message), and the client is
    // kept. While Redis is unreachable each command fails at once (no offline queue; only the first check waits for the
    // first connection, up to the command timeout), the check counts in memory and reports the fallback; once ioredis
    // reconnects, checks go back to Redis.
  }
} catch (error) {
  logger.warn('Redis not available, using in-memory rate limiting');
}

// Rate limit configurations per endpoint. The paths that rateLimiter() serves (login, refresh) are counted by client
// address, so only the `anonymous` limit exists (the login row is shared with the unified table, see
// rate-limit-identity.ts).
export const rateLimitConfigs = {
  // Authentication endpoints
  '/api/auth/login': LOGIN_RATE_LIMIT,
  // Session refresh: per client address. Every open tab refreshes about once per access
  // token lifetime, so this is generous for a person and still bounds an address replaying stolen tokens.
  [REFRESH_PATH]: {
    windowMs: 60 * 1000,
    maxRequests: { anonymous: 30 },
    message: 'Too many refresh attempts, please try again later',
  },
  // Default for other endpoints. No route reaches it today; it is the fallback that keeps a path without a config of
  // its own from being unlimited (it gets this limit instead).
  default: {
    windowMs: 60 * 1000, // 1 minute
    maxRequests: { anonymous: 30 }, // 30 requests/minute per client address
    message: 'Too many requests, please slow down',
  },
};

/** Logins per IPv6 /48 in one window (6 times the allowance of one address; a /48 holds 65536 /64s). */
const LOGIN_WIDE_MAX_REQUESTS = 30;

// The first 16 hex characters of the SHA-256 of an address key (the IP is not kept in the counter's name)
const hashAddressKey = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex').substring(0, 16);

// Get client identifier (IP + user ID if authenticated)
function getClientIdentifier(req: NextRequest, userId?: string): string {
  // An IPv6 address counts as its /64 (an IPv4 address as itself); the hash is for privacy
  const hashedIp = hashAddressKey(rateLimitIpKey(getClientIp(req)));

  // Include user ID if authenticated
  return userId ? `user:${userId}` : `ip:${hashedIp}`;
}

// Check rate limit using Redis
async function checkRedisRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): Promise<LimitResult> {
  if (!redisClient) {
    throw new Error('Redis client not available');
  }

  const { allowed, remaining, resetAt } = await checkWindow(redisClient, {
    key,
    maxRequests,
    windowMs,
    ttlSeconds: Math.ceil(windowMs / 1000),
  });
  return { allowed, remaining, resetAt };
}

// Check rate limit using in-memory store
function checkMemoryRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): LimitResult {
  const now = Date.now();

  // Prevent memory store from growing too large
  if (memoryStore.size >= MAX_MEMORY_STORE_SIZE) {
    // Remove oldest entries
    const entriesToDelete = Math.floor(MAX_MEMORY_STORE_SIZE * 0.1); // Remove 10%
    const entries = Array.from(memoryStore.entries()).sort(
      (a, b) => a[1].resetAt - b[1].resetAt
    );

    for (let i = 0; i < entriesToDelete; i++) {
      const entry = entries[i];
      if (entry && entry[0]) {
        memoryStore.delete(entry[0]);
      }
    }

    logger.warn('Memory store size limit reached, cleaned old entries', {
      removedCount: entriesToDelete,
      remainingSize: memoryStore.size,
    });
  }

  const record = memoryStore.get(key);

  if (!record || record.resetAt < now) {
    // A limit of 0 refuses from the first request, like the Redis window (current <= maxRequests)
    // `!(x >= 1)`, not `x < 1`: a limit that is not a number refuses too
    if (!(maxRequests >= 1)) {
      return { allowed: false, remaining: 0, resetAt: now + windowMs };
    }
    // New window
    memoryStore.set(key, {
      count: 1,
      resetAt: now + windowMs,
    });

    return {
      allowed: true,
      remaining: maxRequests - 1,
      resetAt: now + windowMs,
    };
  }

  // Existing window
  if (record.count < maxRequests) {
    record.count++;
    return {
      allowed: true,
      remaining: maxRequests - record.count,
      resetAt: record.resetAt,
    };
  }

  // Rate limit exceeded
  return {
    allowed: false,
    remaining: 0,
    resetAt: record.resetAt,
  };
}

// Clean up old entries from memory store periodically
const cleanupInterval = setInterval(() => {
  const now = Date.now();
  let deletedCount = 0;

  for (const [key, record] of memoryStore.entries()) {
    if (record.resetAt < now) {
      memoryStore.delete(key);
      deletedCount++;
    }
  }

  if (deletedCount > 0) {
    logger.debug('Rate limiter memory cleanup', {
      deletedEntries: deletedCount,
      remainingEntries: memoryStore.size,
    });
  }

  // Also check memory store size
  if (memoryStore.size > MAX_MEMORY_STORE_SIZE * 0.8) {
    logger.warn('Memory store approaching size limit', {
      currentSize: memoryStore.size,
      maxSize: MAX_MEMORY_STORE_SIZE,
    });
  }
}, MEMORY_STORE_CLEANUP_INTERVAL);

// Cleanup on process exit
if (process.env.NODE_ENV !== 'test') {
  process.on('exit', () => {
    clearInterval(cleanupInterval);
    memoryStore.clear();
  });
}

/**
 * Login also counts the /48 of an IPv6 address: one site spreads a flood over its /64s, each with its own allowance.
 * Only a request that the /64 let through is counted there, so refused requests of one /64 do not use up the allowance
 * of its neighbours (a source that owns 6 /64s can still use the whole /48 allowance; ADR-0027 section 3).
 * Returns the /48 result when it refuses the request, otherwise null.
 */
async function countLoginWide(
  req: NextRequest,
  pathname: string,
  result: LimitResult,
  count: (key: string, limit: number) => Promise<LimitResult>
): Promise<LimitResult | null> {
  const coarse =
    pathname === LOGIN_PATH ? rateLimitCoarseIpKey(getClientIp(req)) : null;
  if (!coarse || !result.allowed) {
    return null;
  }
  const wide = await count(
    `rate_limit:${pathname}:wide:ip:${hashAddressKey(coarse)}`,
    LOGIN_WIDE_MAX_REQUESTS
  );
  return wide.allowed ? null : wide;
}

const configFor = (pathname: string) =>
  rateLimitConfigs[pathname as keyof typeof rateLimitConfigs] ||
  rateLimitConfigs.default;

/** Every request here is counted by its client address with the `anonymous` limit. */
const POLICY = 'anonymous';

/** The 429 answer, with the rate limit headers. */
function limitedResponse(
  config: { message: string },
  result: LimitResult,
  limit: number
): NextResponse {
  const retryAfter = Math.ceil((result.resetAt - Date.now()) / 1000);
  const headers = new Headers();
  headers.set('X-RateLimit-Limit', limit.toString());
  headers.set('X-RateLimit-Remaining', result.remaining.toString());
  headers.set('X-RateLimit-Reset', new Date(result.resetAt).toISOString());
  headers.set('X-RateLimit-Policy', POLICY);
  headers.set('Retry-After', retryAfter.toString());
  return NextResponse.json(
    { error: config.message, retryAfter, policy: POLICY, limit },
    { status: 429, headers }
  );
}

/**
 * The limiter itself failed (Redis alone does not get here: it falls back to memory inside `count`). The paths it
 * serves are the only guard before a password check or a session refresh, so the request is counted by the in-memory
 * limiter instead of passing; if that cannot be done either it gets a 503.
 */
function failedLimiterResponse(req: NextRequest): NextResponse | null {
  try {
    const pathname = decodedPath(new URL(req.url).pathname);
    const config = configFor(pathname);
    const limit = config.maxRequests.anonymous;
    const result = checkMemoryRateLimit(
      `rate_limit:${pathname}:${getClientIdentifier(req)}`,
      limit,
      config.windowMs
    );
    return result.allowed ? null : limitedResponse(config, result, limit);
  } catch {
    return NextResponse.json(
      { error: 'Service temporarily unavailable' },
      { status: 503, headers: { 'Retry-After': '5' } }
    );
  }
}

// Rate limiter for login and refresh. A request is always counted by its client address with the `anonymous` limit,
// whatever token it carries (an identity path must not move to an account's counter).
export async function rateLimiter(
  req: NextRequest
): Promise<NextResponse | null> {
  try {
    // Get endpoint-specific config
    // Decoded, so `/api/auth/%72efresh` and `/api/auth/refresh` share one config and one counter (the route is the same)
    const pathname = decodedPath(new URL(req.url).pathname);
    const config = configFor(pathname);

    const maxRequests = config.maxRequests.anonymous;

    // Get client identifier
    const clientId = getClientIdentifier(req);
    const key = `rate_limit:${pathname}:${clientId}`;

    // Check rate limit
    const count = async (counterKey: string, limit: number) => {
      try {
        return redisClient
          ? await checkRedisRateLimit(counterKey, limit, config.windowMs)
          : checkMemoryRateLimit(counterKey, limit, config.windowMs);
      } catch (error) {
        reportFallback('route', error);
        // Fail safe, not open: fall back to the in-memory limiter so a Redis outage cannot disable rate limiting
        return checkMemoryRateLimit(counterKey, limit, config.windowMs);
      }
    };
    let result = await count(key, maxRequests);

    const wide = await countLoginWide(req, pathname, result, count);
    if (wide) {
      result = wide;
    }
    const limit = wide ? LOGIN_WIDE_MAX_REQUESTS : maxRequests;

    if (!result.allowed) {
      return limitedResponse(config, result, limit);
    }

    // Add headers to successful response (will be merged by the handler)
    req.headers.set('X-RateLimit-Limit', maxRequests.toString());
    req.headers.set('X-RateLimit-Remaining', result.remaining.toString());
    req.headers.set(
      'X-RateLimit-Reset',
      new Date(result.resetAt).toISOString()
    );
    req.headers.set('X-RateLimit-Policy', POLICY);

    return null; // Allow request to proceed
  } catch (error) {
    logger.error('Rate limiter error', {
      error: error as Error,
      timestamp: new Date().toISOString(),
    });
    return failedLimiterResponse(req);
  }
}

/** '30s' / '1m' / '2h' to milliseconds. Throws on anything else instead of silently using a default. */
export function parseWindowMs(window: string): number {
  const match = /^([1-9]\d*)([smh])$/.exec(window);
  if (!match) {
    throw new Error(`Invalid rate limit window: ${JSON.stringify(window)}`);
  }
  const unit = { s: 1000, m: 60_000, h: 3_600_000 }[
    match[2] as 's' | 'm' | 'h'
  ];
  return Number(match[1]) * unit;
}

/** The Retry-After of a check that failed (the catch of `rateLimiterService.check`). */
const SERVICE_FAILURE_RETRY_AFTER_S = 5;

// Simple rate limit check for use in API routes
export const rateLimiterService = {
  async check(
    req: NextRequest,
    options: {
      limit: number;
      window: string;
      /**
       * The route's template (e.g. `/api/github/installations/:id/sync`) for a route with a dynamic segment. The counter is keyed
       * by it instead of the pathname, so that changing the id does not give a new counter (SEC-4).
       */
      keyPath?: string;
      /**
       * Count per this user instead of per client address. Pass only a value the server resolved (the user that a guard
       * (`verifyAuthWithBearer` / `requireRequestUser`) resolved), never one read from the request: a caller chooses those freely and would get a new counter each time.
       */
      userId?: string;
    }
  ): Promise<{
    success: boolean;
    retryAfter?: number;
    /** Set when the check itself failed (refused without counting), so a caller can tell it from the limit */
    failed?: true;
  }> {
    // Outside the try: a window that cannot be read is a programming error, not a reason to let the request through
    const windowMs = parseWindowMs(options.window);
    try {
      // Get client identifier
      const clientId = getClientIdentifier(req, options.userId);
      const pathname = new URL(req.url).pathname;
      // `svc:` keeps it apart from the counter of rateLimiter() for the same route and client
      const key = `rate_limit:svc:${options.keyPath ?? pathname}:${clientId}`;

      // Check rate limit
      let result;
      if (redisClient) {
        try {
          result = await checkRedisRateLimit(key, options.limit, windowMs);
        } catch (redisError) {
          reportFallback('route_service', redisError);
          result = checkMemoryRateLimit(key, options.limit, windowMs);
        }
      } else {
        result = checkMemoryRateLimit(key, options.limit, windowMs);
      }

      if (!result.allowed) {
        return {
          success: false,
          retryAfter: Math.ceil((result.resetAt - Date.now()) / 1000),
        };
      }

      return { success: true };
    } catch (error) {
      logger.error('Rate limit check error', {
        error: error as Error,
        timestamp: new Date().toISOString(),
      });
      // Fail closed: a check that cannot be made does not let the request through uncounted (the password change
      // relies on it; the unified limiter takes the same side). Redis errors never get here: they
      // are counted in memory above.
      return {
        success: false,
        retryAfter: SERVICE_FAILURE_RETRY_AFTER_S,
        failed: true,
      };
    }
  },
};

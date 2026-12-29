/**
 * Unified Rate Limiting Middleware (SRP5 Implementation)
 * Consolidates three existing implementations into a single, Redis-based solution
 * with role-based control
 */

import { NextRequest, NextResponse } from 'next/server';
import type { Redis } from 'ioredis';
import crypto from 'crypto';
import { logger } from '@/app/lib/monitoring/logger';
import { errorCode, errorName } from '@/app/lib/monitoring/error-code';
import { resolveRequestUser } from '@/app/api/_lib/auth/request-auth';
import { getClientIp, rateLimitIpKey } from '@/lib/client-ip';
import {
  LOGIN_RATE_LIMIT,
  isIpOnlyPath,
  rateLimitRole,
} from './rate-limit-identity';
import {
  checkWindow,
  createFailFastRedisClient,
  reportFallback,
} from './redis-window';

// Feature flag for gradual migration
const USE_UNIFIED_RATE_LIMITING =
  process.env['UNIFIED_RATE_LIMITING'] === 'true';

// Initialize Redis client with fallback to in-memory
let redisClient: Redis | null = null;
const memoryStore = new Map<
  string,
  { count: number; resetAt: number; requests: number[] }
>();

// Memory store management
const MAX_MEMORY_STORE_SIZE = 10000;
const MEMORY_STORE_CLEANUP_INTERVAL = 60 * 1000; // 1 minute

// Redis connection setup
try {
  if (process.env['REDIS_URL']) {
    redisClient = createFailFastRedisClient('unified-rate-limiter');
    // No 'error' listener of its own: createFailFastRedisClient() logs connection errors (once per message), and the client is
    // kept. While Redis is unreachable each command fails at once (no offline queue; only the first check waits for the
    // first connection, up to the command timeout), the check counts in memory and reports the fallback; once ioredis
    // reconnects, checks go back to Redis.
    logger.info('Unified rate limiter: Redis client initialized');
  } else {
    logger.warn(
      'Unified rate limiter: Redis URL not configured, using memory store'
    );
  }
} catch (error) {
  logger.warn(
    'Unified rate limiter: Redis initialization failed, using memory store'
  );
}

// =================================================================
// RATE LIMIT CONFIGURATIONS
// =================================================================

interface RateLimitRule {
  windowMs: number;
  maxRequests: {
    ADMIN: number;
    USER: number;
    anonymous: number;
  };
  message: string;
  priority: 'high' | 'medium' | 'low';
}

// Unified rate limit configurations combining all three legacy implementations
export const UNIFIED_RATE_LIMIT_CONFIGS: Record<string, RateLimitRule> = {
  // Authentication endpoints - Special handling
  // No route reaches this row (login uses rateLimiter.ts). It is a guard: if the login path ever reaches this
  // limiter, the same per-address limit as in rateLimiter.ts applies. The IPv6 /48 limit (`countLoginWide`) exists
  // only in rateLimiter.ts: move it here first if login ever moves to this limiter.
  '/api/auth/login': { ...LOGIN_RATE_LIMIT, priority: 'high' },

  // Default configuration
  default: {
    windowMs: 60 * 1000,
    maxRequests: {
      ADMIN: 1000,
      USER: 100,
      anonymous: 30,
    },
    message: 'API rate limit exceeded',
    priority: 'low',
  },
};

// =================================================================
// USER AUTHENTICATION & ROLE EXTRACTION
// =================================================================

/**
 * The user (and so the bucket) of a request, from the same resolver the routes use (resolveRequestUser: Bearer or the
 * dashboard cookie -> claims -> the user in the database). The role is the database role. A request without a valid
 * identity (no token, forged, expired, revoked by a password change, deleted, locked) and a lookup that failed are
 * counted by the client address with the anonymous limits: a revoked token keeps no role's allowance, and a failed
 * resolution is never a 503 (the limiter answers 503 only for its own fault, the last catch of `unifiedRateLimiter`).
 * Within one Request the resolution is memoized, so a route that authenticates as well does not query the database
 * twice.
 */
async function extractUserFromRequest(req: NextRequest): Promise<{
  userId?: string;
  role: string;
}> {
  try {
    // Login / refresh: always the client address, whatever token comes with the request. No route sends them here
    // today; this keeps the address count if one does.
    if (isIpOnlyPath(new URL(req.url).pathname)) {
      return { role: 'anonymous' };
    }
    const resolution = await resolveRequestUser(req);
    if (resolution.ok === false) {
      // Also when the lookup failed (`unavailable`): that says nothing about the user, so it is counted by address with
      // the anonymous limits like any anonymous request (the limiter does not leave it to the route)
      return { role: 'anonymous' };
    }
    const { id, role } = resolution.user;
    return { userId: id, role: rateLimitRole(role) };
  } catch (error) {
    // Not an answer about the user: count by address
    // Only the kind and the code are logged: the message can carry a token, a URL or a database detail
    logger.debug('User resolution failed in rate limiter', {
      errorKind: errorName(error),
      errorCode: errorCode(error),
    });
    return { role: 'anonymous' };
  }
}

/**
 * Get client identifier with privacy protection
 */
function getClientIdentifier(req: NextRequest, userId?: string): string {
  // An IPv6 address counts as its /64 (an IPv4 address as itself)
  const ip = rateLimitIpKey(getClientIp(req));

  // Hash the IP for privacy compliance
  const hashedIp = crypto
    .createHash('sha256')
    .update(ip)
    .digest('hex')
    .substring(0, 16);

  // Include user ID if authenticated for more granular limiting
  const identifier = userId ? `user:${userId}` : `ip:${hashedIp}`;

  return identifier;
}

/**
 * Get rate limit configuration for endpoint
 */
function getRateLimitConfig(pathname: string): RateLimitRule {
  // Check for exact match first
  const exactMatch = UNIFIED_RATE_LIMIT_CONFIGS[pathname];
  if (exactMatch) {
    return exactMatch;
  }

  // Check for pattern matches (longest match first)
  const patterns = Object.keys(UNIFIED_RATE_LIMIT_CONFIGS)
    .filter(pattern => pattern !== 'default' && pathname.startsWith(pattern))
    .sort((a, b) => b.length - a.length);

  if (patterns.length > 0) {
    const firstPattern = patterns[0]!; // Safe because patterns.length > 0
    if (firstPattern in UNIFIED_RATE_LIMIT_CONFIGS) {
      return UNIFIED_RATE_LIMIT_CONFIGS[firstPattern] as RateLimitRule;
    }
  }

  // Return default configuration
  return UNIFIED_RATE_LIMIT_CONFIGS['default'] as RateLimitRule;
}

// =================================================================
// REDIS-BASED RATE LIMITING (Sliding Window)
// =================================================================

/**
 * Check rate limit using Redis with sliding window algorithm
 */
async function checkRedisRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): Promise<{
  allowed: boolean;
  remaining: number;
  resetAt: number;
  current: number;
}> {
  if (!redisClient) {
    throw new Error('Redis client not available');
  }

  return checkWindow(redisClient, {
    key,
    maxRequests,
    windowMs,
    // 10 seconds past the window, so the key outlives its last entry
    ttlSeconds: Math.ceil(windowMs / 1000) + 10,
  });
}

// =================================================================
// MEMORY-BASED RATE LIMITING (Fallback)
// =================================================================

/**
 * Check rate limit using in-memory store with sliding window
 */
function checkMemoryRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): { allowed: boolean; remaining: number; resetAt: number; current: number } {
  const now = Date.now();

  // Prevent memory store from growing too large
  if (memoryStore.size >= MAX_MEMORY_STORE_SIZE) {
    const entriesToDelete = Math.floor(MAX_MEMORY_STORE_SIZE * 0.1); // Remove 10%
    const entries = Array.from(memoryStore.entries()).sort(
      (a, b) => a[1].resetAt - b[1].resetAt
    );

    for (let i = 0; i < entriesToDelete && i < entries.length; i++) {
      const entry = entries[i];
      if (entry && entry[0]) {
        memoryStore.delete(entry[0]);
      }
    }

    logger.warn('Memory rate limiter: cleaned old entries', {
      removedCount: entriesToDelete,
      remainingSize: memoryStore.size,
    });
  }

  let record = memoryStore.get(key);

  // Initialize or clean expired window
  if (!record || record.resetAt < now) {
    record = {
      count: 0,
      resetAt: now + windowMs,
      requests: [],
    };
  }

  // Clean old requests from sliding window
  const windowStart = now - windowMs;
  record.requests = record.requests.filter(
    timestamp => timestamp > windowStart
  );

  // Add current request
  record.requests.push(now);
  record.count = record.requests.length;

  // Update store
  memoryStore.set(key, record);

  const current = record.count;
  const allowed = current <= maxRequests;
  const remaining = Math.max(0, maxRequests - current);
  const resetAt = now + windowMs;

  return { allowed, remaining, resetAt, current };
}

// =================================================================
// MAIN UNIFIED RATE LIMITER
// =================================================================

/** Seconds a client is told to wait when the limiter itself failed. */
const LIMITER_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

/** The answer when the limiter itself failed: the body names nothing of the failure (CWE-209). */
function limiterUnavailableResponse(requestId: string): NextResponse {
  return NextResponse.json(
    {
      error: 'Service temporarily unavailable',
      code: 'RATE_LIMITER_UNAVAILABLE',
      requestId,
    },
    {
      status: 503,
      headers: {
        'Retry-After': String(LIMITER_UNAVAILABLE_RETRY_AFTER_SECONDS),
        'Cache-Control': 'no-store',
      },
    }
  );
}

/**
 * Unified rate limiter middleware
 */
export async function unifiedRateLimiter(
  req: NextRequest,
  options?: {
    customLimits?: Partial<RateLimitRule>;
    /**
     * The path the counter is keyed by, instead of the request's own path. A route with a dynamic segment
     * (`/api/x/<id>/read`) passes its template (`/api/x/:id/read`): keyed by the real path, a client that changes the
     * id gets a new counter for every request and is never limited.
     */
    keyPath?: string;
  }
): Promise<NextResponse | null> {
  const requestId = crypto.randomUUID().substring(0, 8);
  const startTime = Date.now();

  try {
    // Skip if feature flag is disabled (gradual migration)
    if (!USE_UNIFIED_RATE_LIMITING) {
      logger.debug('Unified rate limiter: disabled by feature flag');
      return null;
    }

    // Get user information from request
    const userInfo = await extractUserFromRequest(req);
    const userRole = userInfo.role;

    // Get endpoint configuration
    const pathname = new URL(req.url).pathname;
    const config = options?.customLimits
      ? { ...getRateLimitConfig(pathname), ...options.customLimits }
      : getRateLimitConfig(pathname);

    // The allowance of the role; a role without one (`??`, not `||`) counts with the anonymous one.
    // 0 is a limit like any other: every request is refused with 429, never a 401 or a pass. A failed user lookup is
    // counted as anonymous by address (rate-limit-key-resolution T-A). Change this only through a design review.
    const maxRequests =
      config.maxRequests[userRole as keyof typeof config.maxRequests] ??
      config.maxRequests.anonymous;

    // Generate rate limiting key
    const clientId = getClientIdentifier(req, userInfo.userId);
    const rateLimitKey = `ceviora:rate_limit:v2:${options?.keyPath ?? pathname}:${clientId}`;

    // Check rate limit
    let result;
    try {
      if (redisClient) {
        result = await checkRedisRateLimit(
          rateLimitKey,
          maxRequests,
          config.windowMs
        );
        // Not the key: it carries the hashed client address (#400 SEC-1)
        logger.debug('Rate limit checked via Redis', {
          requestId,
          pathname,
          userRole,
          result,
        });
      } else {
        result = checkMemoryRateLimit(
          rateLimitKey,
          maxRequests,
          config.windowMs
        );
        logger.debug('Rate limit checked via memory', {
          requestId,
          pathname,
          userRole,
          result,
        });
      }
    } catch (error) {
      reportFallback('unified', error);
      // Fail safe, not open: fall back to the in-memory limiter so a Redis outage cannot disable rate limiting
      result = checkMemoryRateLimit(rateLimitKey, maxRequests, config.windowMs);
    }

    const processingTime = Date.now() - startTime;

    // Prepare response headers
    const headers = new Headers();
    headers.set('X-RateLimit-Limit', maxRequests.toString());
    headers.set('X-RateLimit-Remaining', result.remaining.toString());
    headers.set('X-RateLimit-Reset', new Date(result.resetAt).toISOString());
    headers.set('X-RateLimit-Policy', `unified-v2-${userRole.toLowerCase()}`);
    headers.set('X-RateLimit-Priority', config.priority);
    headers.set('X-RateLimit-Window', (config.windowMs / 1000).toString());
    headers.set('X-Processing-Time', processingTime.toString());

    if (!result.allowed) {
      // Rate limit exceeded
      const retryAfter = Math.ceil((result.resetAt - Date.now()) / 1000);
      headers.set('Retry-After', retryAfter.toString());

      // Log rate limit violation
      logger.warn('Rate limit exceeded', {
        requestId,
        pathname,
        userRole,
        userId: userInfo.userId,
        current: result.current,
        limit: maxRequests,
        retryAfter,
        processingTime,
      });

      return NextResponse.json(
        {
          error: config.message,
          code: 'RATE_LIMIT_EXCEEDED',
          retryAfter,
          policy: {
            role: userRole,
            limit: maxRequests,
            window: config.windowMs / 1000,
            current: result.current,
          },
          requestId,
        },
        {
          status: 429,
          headers,
        }
      );
    }

    // Request allowed - add headers for response
    req.headers.set('X-RateLimit-Limit', maxRequests.toString());
    req.headers.set('X-RateLimit-Remaining', result.remaining.toString());
    req.headers.set(
      'X-RateLimit-Reset',
      new Date(result.resetAt).toISOString()
    );
    req.headers.set(
      'X-RateLimit-Policy',
      `unified-v2-${userRole.toLowerCase()}`
    );

    logger.debug('Rate limit check passed', {
      requestId,
      pathname,
      userRole,
      current: result.current,
      limit: maxRequests,
      remaining: result.remaining,
      processingTime,
    });

    return null; // Allow request to proceed
  } catch (error) {
    const processingTime = Date.now() - startTime;

    // Only the kind of the error is logged: its message can carry a request URL or a database detail
    logger.error('Unified rate limiter error', {
      requestId,
      processingTime,
      errorKind: errorName(error),
      errorCode: errorCode(error),
    });

    // Fail closed: an exception the limiter did not expect (Redis alone does not get here, it falls back to the
    // in-memory limiter above) says nothing about whether the caller is within its limit, and passing every such
    // request would turn a limiter fault into no limit at all. 503 + Retry-After, like the other "try again" answers.
    // A webhook delivery refused here is not lost for good: the daily reconcile asks GitHub about every installation
    // and repository (ADR-0026 section 3); the opt-in poll makes up only for pushes (an installation that was removed
    // or suspended is found by the daily reconcile only).
    return limiterUnavailableResponse(requestId);
  }
}

// =================================================================
// MIGRATION HELPERS & UTILITIES
// =================================================================

/**
 * Middleware wrapper for API routes
 */
export function withUnifiedRateLimit(
  handler: Function,
  options?: Parameters<typeof unifiedRateLimiter>[1]
) {
  return async (req: NextRequest, ...args: unknown[]) => {
    // Check rate limit
    const rateLimitResponse = await unifiedRateLimiter(req, options);
    if (rateLimitResponse) {
      return rateLimitResponse;
    }

    // Proceed with the original handler
    return handler(req, ...args);
  };
}

// =================================================================
// CLEANUP AND HEALTH CHECK
// =================================================================

// Periodic cleanup for memory store
let cleanupInterval: NodeJS.Timeout | null = null;

if (
  !cleanupInterval &&
  typeof process !== 'undefined' &&
  process.env.NODE_ENV !== 'test'
) {
  cleanupInterval = setInterval(() => {
    const now = Date.now();
    let deletedCount = 0;

    for (const [key, record] of memoryStore.entries()) {
      if (record.resetAt < now) {
        memoryStore.delete(key);
        deletedCount++;
      }
    }

    if (deletedCount > 0) {
      logger.debug('Unified rate limiter memory cleanup', {
        deletedEntries: deletedCount,
        remainingEntries: memoryStore.size,
      });
    }

    // Memory usage warning
    if (memoryStore.size > MAX_MEMORY_STORE_SIZE * 0.8) {
      logger.warn('Unified rate limiter: memory store approaching size limit', {
        currentSize: memoryStore.size,
        maxSize: MAX_MEMORY_STORE_SIZE,
      });
    }
  }, MEMORY_STORE_CLEANUP_INTERVAL);
}

/**
 * Cleanup function for graceful shutdown
 */
export function cleanupUnifiedRateLimiter() {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
  }

  memoryStore.clear();

  if (redisClient) {
    redisClient.disconnect();
  }

  logger.info('Unified rate limiter: cleanup completed');
}

// Export for testing
export {
  checkRedisRateLimit,
  checkMemoryRateLimit,
  extractUserFromRequest,
  getClientIdentifier,
};

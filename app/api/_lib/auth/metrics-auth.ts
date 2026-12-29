import { readFileSync } from 'node:fs';
import type { NextRequest, NextResponse } from 'next/server';
import { logger } from '@/app/lib/monitoring/logger';
import { previousSecretIfWithinWindow } from './rotation-window';
import { requireRequestUser } from './request-auth';
import { normalizeSharedSecret, safeEqual } from './safe-equal';

export { safeEqual } from './safe-equal';

const fileCache = new Map<string, string>();

/**
 * The raw value of a scrape token: `<name>_FILE` (read on first use, not at import; the file wins over the env
 * value) or `<name>`. When a file is configured but cannot be read there is no token (fail-closed), never the env
 * value; the failure is cached per path and logged once. Changing the file needs a restart.
 */
function readScrapeSecret(name: string): string {
  const file = (process.env[`${name}_FILE`] ?? '').trim();
  if (!file) return process.env[name] ?? '';
  let content = fileCache.get(file);
  if (content === undefined) {
    try {
      content = readFileSync(file, 'utf8');
    } catch {
      content = '';
      logger.warn(`${name}_FILE cannot be read; this scrape token is disabled`);
    }
    fileCache.set(file, content);
  }
  return content;
}

/** The Prometheus scrape token: METRICS_SCRAPE_TOKEN_FILE (wins) or METRICS_SCRAPE_TOKEN. '' when unset or too short. */
export function getMetricsScrapeToken(): string {
  return normalizeSharedSecret(readScrapeSecret('METRICS_SCRAPE_TOKEN'));
}

/**
 * The previous scrape token, accepted during rotation: METRICS_SCRAPE_TOKEN_PREVIOUS_FILE (wins) or
 * METRICS_SCRAPE_TOKEN_PREVIOUS. It counts only while METRICS_SCRAPE_TOKEN_PREVIOUS_EXPIRES_AT (ISO 8601) is in the
 * future and at most 7 days away (same rule as the webhook secret); otherwise '' (fail-closed).
 */
export function getMetricsScrapePreviousToken(now = new Date()): string {
  return previousSecretIfWithinWindow(
    readScrapeSecret('METRICS_SCRAPE_TOKEN_PREVIOUS'),
    getMetricsScrapeToken(),
    process.env['METRICS_SCRAPE_TOKEN_PREVIOUS_EXPIRES_AT'],
    now
  );
}

/**
 * Guard of GET /api/metrics: the Prometheus scrape token, or an ADMIN session.
 *
 * - `Authorization: Bearer <token>` (what config/prometheus-pilot.yml sends), compared in constant time. With no
 *   token configured (see getMetricsScrapeToken) the token path never matches (fail-closed), and a previous token
 *   alone is ignored. During rotation the previous token (getMetricsScrapePreviousToken, time-limited) is accepted too; both
 *   comparisons always run, so the time does not tell which one matched.
 * - Otherwise requireRequestUser(ADMIN): 401 without a session, 403 for another role or a cross-origin cookie.
 *
 * Returns the response to send, or null when the request may proceed.
 */
export async function authorizeMetricsScrape(
  request: NextRequest
): Promise<NextResponse | null> {
  const expected = getMetricsScrapeToken();
  const authorization = request.headers.get('authorization') ?? '';
  if (expected && authorization.startsWith('Bearer ')) {
    const presented = authorization.slice('Bearer '.length).trim();
    const previous = getMetricsScrapePreviousToken();
    const matchesCurrent = safeEqual(presented, expected);
    const equalsPrevious = safeEqual(presented, previous);
    const matchesPrevious = equalsPrevious && previous !== '';
    if (presented && (matchesCurrent || matchesPrevious)) return null;
  }
  const { response } = await requireRequestUser(request, { roles: ['ADMIN'] });
  return response ?? null;
}

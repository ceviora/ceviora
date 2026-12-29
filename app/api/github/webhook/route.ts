/**
 * POST /api/github/webhook  GitHub App deliveries (ADR-0026 §3 / §5)
 *
 * No session: the caller is GitHub, authenticated by the HMAC-SHA256 of the raw body (`X-Hub-Signature-256` only;
 * the sha1 header is not read) under the current or the previous webhook secret. Before a body is read the request
 * must have the right headers and a free slot (a process-wide cap, 503 + Retry-After). The signature is checked
 * before the body is parsed, the size is capped at 5 MiB, and nothing of the payload is stored: a delivery only
 * writes a mark that the sync worker picks up. Duplicates (`X-GitHub-Delivery`) are dropped.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { logger } from '@/app/lib/monitoring/logger';
import { withUnifiedRateLimit } from '@/app/api/_lib/middleware/unified-rate-limiter';
import {
  TIMED_OUT,
  readLimitedBodyBytes,
} from '@/app/lib/http/read-limited-body';
import { json } from '@/app/lib/supply-chain/management-http';
import { webhookSecrets } from '@/app/lib/github/config';
import { redisDeliveryStore } from '@/app/lib/github/delivery-dedupe';
import {
  WEBHOOK_RETRY_AFTER_SECONDS,
  tryAcquireWebhookSlot,
} from '@/app/lib/github/webhook-capacity';
import {
  DELIVERY_ID,
  WEBHOOK_MAX_BYTES,
  applyWebhook,
  isEventName,
  verifySignature,
} from '@/app/lib/github/webhook';

export const dynamic = 'force-dynamic';

/** GitHub's deliveries come from many addresses and are signed: the limit is a ceiling for junk, not a quota. */
const LIMITS = {
  customLimits: {
    windowMs: 60_000,
    maxRequests: { ADMIN: 600, USER: 600, anonymous: 600 },
    message: 'Too many requests',
    priority: 'high' as const,
  },
};

const busy = () =>
  NextResponse.json(
    { error: 'Too many requests' },
    {
      status: 503,
      headers: {
        'retry-after': String(WEBHOOK_RETRY_AFTER_SECONDS),
        'cache-control': 'no-store',
      },
    }
  );

/** The signature and the delivery of one request, once its body was read (and a slot is held). */
async function verifyAndApply(
  request: NextRequest,
  body: Buffer,
  event: string,
  delivery: string,
  secrets: string[]
): Promise<Response> {
  if (
    !verifySignature(body, request.headers.get('x-hub-signature-256'), secrets)
  )
    return json({ error: 'Unauthorized' }, 401);
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return json({ error: 'Invalid request' }, 400);
  }
  if (!(await redisDeliveryStore.claim(delivery)))
    return json({ ok: true, duplicate: true }, 200);
  try {
    const outcome = await applyWebhook(prisma, event, payload, new Date());
    logger.info('GitHub webhook handled', { event, outcome });
    return json({ ok: true }, 202);
  } catch (error) {
    // Release, so that GitHub's redelivery of this id is handled instead of dropped as a duplicate
    await redisDeliveryStore.release(delivery);
    logger.error('GitHub webhook failed', { event }, error as Error);
    return json({ error: 'Internal server error' }, 500);
  }
}

async function handle(request: NextRequest): Promise<Response> {
  const secrets = webhookSecrets();
  if (secrets.length === 0)
    return json({ error: 'Webhook is not configured' }, 503);

  // Cheap checks first, before a slot or a byte of the body
  if (!request.headers.get('x-hub-signature-256'))
    return json({ error: 'Unauthorized' }, 401);
  const event = request.headers.get('x-github-event');
  const delivery = request.headers.get('x-github-delivery');
  if (!isEventName(event) || !delivery || !DELIVERY_ID.test(delivery))
    return json({ error: 'Invalid request' }, 400);
  if (Number(request.headers.get('content-length') ?? '0') > WEBHOOK_MAX_BYTES)
    return json({ error: 'Payload too large' }, 413);

  const release = tryAcquireWebhookSlot();
  if (!release) return busy();
  try {
    let body: Buffer | null | typeof TIMED_OUT;
    try {
      body = await readLimitedBodyBytes(request, WEBHOOK_MAX_BYTES);
    } catch {
      return json({ error: 'Invalid request' }, 400);
    }
    if (body === null) return json({ error: 'Payload too large' }, 413);
    if (body === TIMED_OUT) return json({ error: 'Request timeout' }, 408);
    return await verifyAndApply(request, body, event, delivery, secrets);
  } finally {
    release();
  }
}

export const POST = withUnifiedRateLimit(handle, LIMITS) as (
  request: NextRequest
) => Promise<Response>;

import { NextResponse } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { logger } from '@/app/lib/monitoring/logger';
import { createRedisClient } from '@/lib/config/redis.config';

// Force Node.js runtime to avoid Edge Runtime issues with Node.js APIs
export const runtime = 'nodejs';

const REDIS_PING_TIMEOUT_MS = 1000;

export async function GET() {
  const health: any = {
    status: 'healthy',
    timestamp: new Date().toISOString(),
    services: {},
  };

  // Check PostgreSQL
  try {
    await prisma.$queryRaw`SELECT 1`;
    health.services.database = { status: 'healthy' };
  } catch (error) {
    logger.error('Database health check failed', {}, error as Error);
    health.services.database = {
      status: 'unhealthy',
      // The driver message can carry SQL / connection details (CWE-209): it goes to the log only
      error: 'Database unavailable',
    };
    health.status = 'degraded';
  }

  // Check Redis
  try {
    const redis = createRedisClient({
      label: 'health-route',
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
      // A Redis that accepts and never answers must not hold the health check: ping fails and the answer is unhealthy
      commandTimeout: REDIS_PING_TIMEOUT_MS,
    });

    try {
      await redis.ping();
      health.services.redis = { status: 'healthy' };
    } finally {
      redis.disconnect();
    }
  } catch (error) {
    logger.error('Redis health check failed', {}, error as Error);
    health.services.redis = {
      status: 'unhealthy',
      error: 'Redis unavailable',
    };
    health.status = 'degraded';
  }

  // Check Socket.IO (simplified check)
  health.services.socketio = { status: 'healthy' }; // Assume healthy if server is running

  return NextResponse.json(health, {
    status: health.status === 'healthy' ? 200 : 503,
  });
}

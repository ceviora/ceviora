/**
 * Prisma Middleware for Database Performance Monitoring
 * Tracks query execution time and errors
 */

import type { PrismaClient } from '@/lib/generated/prisma/client';
import { dbQueryDuration, dbConnectionPool } from './metrics';
import { traceDatabase } from './tracing';

/**
 * Prisma middleware type definition
 */
type PrismaMiddleware = (params: any, next: (params: any) => Promise<any>) => Promise<any>;

/**
 * Create Prisma middleware for monitoring
 */
export function createPrismaMetricsMiddleware(): PrismaMiddleware {
  return async (params, next) => {
    const startTime = Date.now();
    const model = params.model || 'unknown';
    const action = params.action;
    
    try {
      // Execute query with tracing
      const result = await traceDatabase(action, model, async () => {
        return await next(params);
      });
      
      // Record successful query metrics
      const duration = (Date.now() - startTime) / 1000;
      dbQueryDuration.observe(
        { operation: action, table: model },
        duration
      );
      
      return result;
    } catch (error) {
      // Record failed query metrics
      const duration = (Date.now() - startTime) / 1000;
      dbQueryDuration.observe(
        { operation: action, table: model },
        duration
      );
      
      throw error;
    }
  };
}

/**
 * Monitor database connection pool
 * This should be called periodically
 */
export function updateConnectionPoolMetrics(metrics: {
  active: number;
  idle: number;
  waiting: number;
  total: number;
}) {
  dbConnectionPool.set({ state: 'active' }, metrics.active);
  dbConnectionPool.set({ state: 'idle' }, metrics.idle);
  dbConnectionPool.set({ state: 'waiting' }, metrics.waiting);
  dbConnectionPool.set({ state: 'total' }, metrics.total);
}
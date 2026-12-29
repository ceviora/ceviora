/**
 * HTTP Metrics Middleware
 * Collects RED metrics (Rate, Errors, Duration) for all HTTP requests
 */

import { httpRequestsTotal, httpRequestErrors, httpRequestDuration } from './metrics';

/**
 * Normalize route paths to avoid high cardinality
 * Replaces dynamic segments with placeholders
 */
function normalizeRoute(pathname: string): string {
  return pathname
    // Replace UUIDs
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    // Replace numeric IDs
    .replace(/\/\d+/g, '/:id')
    // Replace session IDs and tokens
    .replace(/\/[a-zA-Z0-9]{20,}/g, '/:token')
    // Normalize trailing slashes
    .replace(/\/$/, '')
    || '/';
}

/**
 * Express middleware for collecting metrics on API routes
 */
export function createExpressMetricsMiddleware() {
  return (req: any, res: any, next: any) => {
    const startTime = Date.now();
    const method = req.method;
    const route = normalizeRoute(req.path);

    // Intercept response finish
    const originalEnd = res.end;
    res.end = function(...args: any[]) {
      const duration = (Date.now() - startTime) / 1000; // Convert to seconds
      const statusCode = res.statusCode.toString();

      // Record metrics
      httpRequestsTotal.inc({ 
        method, 
        route, 
        status_code: statusCode 
      });

      httpRequestDuration.observe(
        { method, route, status_code: statusCode },
        duration
      );

      // Record errors (4xx and 5xx)
      if (res.statusCode >= 400) {
        const errorType = res.statusCode >= 500 ? 'server_error' : 'client_error';
        httpRequestErrors.inc({ 
          method, 
          route, 
          error_type: errorType 
        });
      }

      // Call original end
      return originalEnd.apply(res, args);
    };

    next();
  };
}

/**
 * Wrapper for API route handlers to collect metrics
 */
export function withMetrics<T extends (...args: any[]) => any>(
  handler: T,
  routeName?: string
): T {
  return (async (...args: any[]) => {
    const startTime = Date.now();
    const [req] = args;
    const method = req.method || 'UNKNOWN';
    const route = routeName || normalizeRoute(req.url || '/');

    try {
      const result = await handler(...args);
      
      // Record success metrics
      const duration = (Date.now() - startTime) / 1000;
      const statusCode = result?.status || '200';
      
      httpRequestsTotal.inc({ 
        method, 
        route, 
        status_code: statusCode 
      });
      
      httpRequestDuration.observe(
        { method, route, status_code: statusCode },
        duration
      );

      return result;
    } catch (error) {
      // Record error metrics
      const duration = (Date.now() - startTime) / 1000;
      
      httpRequestsTotal.inc({ 
        method, 
        route, 
        status_code: '500' 
      });
      
      httpRequestErrors.inc({ 
        method, 
        route, 
        error_type: 'server_error' 
      });
      
      httpRequestDuration.observe(
        { method, route, status_code: '500' },
        duration
      );

      throw error;
    }
  }) as T;
}
/**
 * Isomorphic Logger Implementation with PII Sanitization
 * Provides structured logging with different log levels and security features
 * Compatible with both server and browser environments
 */

// Re-export everything from isomorphic logger for compatibility
export * from './isomorphic-logger';

// Additional compatibility exports for existing code
import { IsomorphicLogger } from './isomorphic-logger';

// Factory function to create loggers (for compatibility)
export function createLogger(defaultContext?: any): IsomorphicLogger {
  return new IsomorphicLogger(defaultContext);
}

// Default exports for compatibility
export const logger = new IsomorphicLogger();
export const authLogger = new IsomorphicLogger({ component: 'auth' });
export const queueLogger = new IsomorphicLogger({ component: 'queue' });
export const crawlerLogger = new IsomorphicLogger({ component: 'crawler' });
export const alertLogger = new IsomorphicLogger({ component: 'alert' });

// Default export
export default logger;
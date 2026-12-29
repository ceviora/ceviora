/**
 * Global Logger Initialization - Emergency Bridge
 * Initializes global logger variable for legacy compatibility
 * Must be imported early in application lifecycle
 */

import { logger } from './loggerShim';

// Initialize global logger variable for backward compatibility
if (typeof globalThis !== 'undefined') {
  (globalThis as any).logger = logger;
}

// Initialize for Node.js global object
if (typeof global !== 'undefined') {
  (global as any).logger = logger;
}

// Development logging
export { logger };
export default logger;

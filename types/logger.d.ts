/**
 * Logger global type definitions - Emergency TypeScript Remediation
 * Provides global logger instance typing
 */

// LogContext type for structured logging - flexible interface
export interface LogContext extends Record<string, any> {
  // Core request identification
  requestId?: string;
  userId?: string;
  sessionId?: string;
  action?: string;
  timestamp?: Date | string;

  // Request details
  method?: string;
  path?: string;
  ip?: string;
  clientIp?: string;
  userAgent?: string;

  // Context and metadata
  component?: string;
  operation?: string;
  correlationId?: string;
  metadata?: Record<string, any>;

  // User and role information
  userRole?: string;
  role?: string;
  requiredRoles?: string[];

  // Security and error handling
  lockedUntil?: string | Date;
  reason?: string;
  rsError?: string;
  hsError?: string;
  lockoutDuration?: number;
}

declare global {
  // Winston-compatible logger interface - permissive and backward compatible
  interface Logger {
    // Core logging methods - Winston-compatible signatures
    error(message: string, ...meta: any[]): void;
    warn(message: string, ...meta: any[]): void;
    info(message: string, ...meta: any[]): void;
    debug(message: string, ...meta: any[]): void;
    
    // Additional Winston methods
    verbose?(message: string, meta?: any): void;
    silly?(message: string, meta?: any): void;
    log?(level: string, message: string, meta?: any): void;
    
    // Performance timing helper
    time?(label: string): () => void;
    timeEnd?(label: string): void;
  }

  // Global logger instance
  const logger: Logger;
}

export {};
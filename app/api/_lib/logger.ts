import { NextRequest } from 'next/server';
import { randomUUID } from 'crypto';
import type { LogContext } from '@/types/logger';
import {
  redact,
  redactError,
  redactString,
} from '@/app/lib/monitoring/log-redaction';
import { getClientIp } from '@/lib/client-ip';

/**
 * Centralized logging module for consistent error and info logging
 * Uses console methods in development and structured logging in production
 */

type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

class Logger {
  private readonly isDevelopment = process.env.NODE_ENV === 'development';
  private readonly isProduction = process.env.NODE_ENV === 'production';

  private formatMessage(
    level: LogLevel,
    message: string,
    rawContext?: LogContext,
    rawError?: Error
  ): string {
    const timestamp = new Date().toISOString();
    // Mask secrets and PII in everything that reaches the line (SEC-5)
    message = redactString(message);
    const context =
      rawContext === undefined ? undefined : (redact(rawContext) as LogContext);
    const error = rawError ? redactError(rawError) : undefined;

    if (this.isDevelopment) {
      // Simple format for development
      let formatted = `[${timestamp}] [${level.toUpperCase()}] ${message}`;
      if (context) {
        formatted += ` | Context: ${JSON.stringify(context)}`;
      }
      if (error) {
        formatted += ` | Error: ${error.message}`;
        if (error.stack) {
          formatted += `\nStack: ${error.stack}`;
        }
      }
      return formatted;
    }

    // Structured JSON for production
    return JSON.stringify({
      timestamp,
      level,
      message,
      context,
      error: error
        ? {
            message: error.message,
            name: error.name,
            stack: this.isProduction ? undefined : error.stack,
          }
        : undefined,
    });
  }

  private log(
    level: LogLevel,
    message: string,
    context?: LogContext,
    error?: Error
  ): void {
    const formatted = this.formatMessage(level, message, context, error);

    switch (level) {
      case 'debug':
        if (this.isDevelopment) {
          // eslint-disable-next-line no-console -- logger implementation; the line is redacted in formatMessage
          console.debug(formatted);
        }
        break;
      case 'info':
        // eslint-disable-next-line no-console -- logger implementation; the line is redacted in formatMessage
        console.info(formatted);
        break;
      case 'warn':
        // eslint-disable-next-line no-console -- logger implementation; the line is redacted in formatMessage
        console.warn(formatted);
        break;
      case 'error':
      case 'fatal':
        // formatMessage already leaves the stack out in production. (Spreading the Error here, as this used to,
        // also dropped its non-enumerable `message`.)
        // eslint-disable-next-line no-console -- logger implementation; the line is redacted in formatMessage
        console.error(formatted);
        break;
    }
  }

  debug(message: string, ...meta: any[]): void {
    const context = meta.find(
      m => m && typeof m === 'object' && !Array.isArray(m)
    ) as LogContext;
    this.log('debug', message, context);
  }

  info(message: string, ...meta: any[]): void {
    const context = meta.find(
      m => m && typeof m === 'object' && !Array.isArray(m)
    ) as LogContext;
    this.log('info', message, context);
  }

  warn(message: string, ...meta: any[]): void {
    const context = meta.find(
      m => m && typeof m === 'object' && !Array.isArray(m)
    ) as LogContext;
    this.log('warn', message, context);
  }

  error(message: string, ...meta: any[]): void {
    // Handle multiple parameter signatures for compatibility
    const error = meta.find(m => m instanceof Error);
    const context = meta.find(
      m =>
        m && typeof m === 'object' && !Array.isArray(m) && !(m instanceof Error)
    ) as LogContext;
    const errorObj =
      error ||
      (meta.length > 0 && typeof meta[0] === 'string'
        ? new Error(meta[0])
        : undefined);
    this.log('error', message, context, errorObj);
  }

  fatal(message: string, error?: Error | unknown, context?: LogContext): void {
    const errorObj = error instanceof Error ? error : new Error(String(error));
    this.log('fatal', message, context, errorObj);
  }

  /**
   * Extract context from NextRequest for consistent logging
   * PTL Phase 2B: Unified LogContext Interface implementation
   */
  getRequestContext(request: NextRequest): LogContext {
    const headers = request.headers;
    return {
      requestId: headers.get('x-request-id') || randomUUID(),
      // never from a header: nothing trustworthy sets one (server.ts removes x-user-id)
      userId: undefined,
      action: `${request.method} ${request.nextUrl.pathname}`,
      timestamp: new Date(),
      method: request.method,
      path: request.nextUrl.pathname,
      ip: getClientIp({ headers }),
      userAgent: headers.get('user-agent') || 'unknown',
      metadata: {
        component: 'api',
      },
    };
  }

  /**
   * Create a child logger with persistent context
   */
  child(context: LogContext): LoggerWithContext {
    return new LoggerWithContext(this, context);
  }
}

class LoggerWithContext {
  constructor(
    private readonly parent: Logger,
    private readonly baseContext: LogContext
  ) {}

  private mergeContext(context?: LogContext): LogContext {
    return { ...this.baseContext, ...context };
  }

  debug(message: string, ...meta: any[]): void {
    const context = meta.find(
      m => m && typeof m === 'object' && !Array.isArray(m)
    ) as LogContext;
    this.parent.debug(message, this.mergeContext(context));
  }

  info(message: string, ...meta: any[]): void {
    const context = meta.find(
      m => m && typeof m === 'object' && !Array.isArray(m)
    ) as LogContext;
    this.parent.info(message, this.mergeContext(context));
  }

  warn(message: string, ...meta: any[]): void {
    const context = meta.find(
      m => m && typeof m === 'object' && !Array.isArray(m)
    ) as LogContext;
    this.parent.warn(message, this.mergeContext(context));
  }

  error(message: string, ...meta: any[]): void {
    const error = meta.find(m => m instanceof Error);
    const context = meta.find(
      m =>
        m && typeof m === 'object' && !Array.isArray(m) && !(m instanceof Error)
    ) as LogContext;
    this.parent.error(message, error, this.mergeContext(context));
  }

  fatal(message: string, error?: Error | unknown, context?: LogContext): void {
    this.parent.fatal(message, error, this.mergeContext(context));
  }
}

// Export singleton instance
export const logger = new Logger();

// Export the Logger class for services that need custom instances
export { Logger };

// Export types for external use
export type { LogLevel, LogContext };

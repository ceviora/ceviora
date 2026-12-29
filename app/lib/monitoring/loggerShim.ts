/**
 * Logger Infrastructure Shim - Emergency Tactical Fix
 * Provides global logger instance for compatibility with existing codebase
 * Single responsibility: Bridge existing logger calls to compatible implementation
 */

import { redact, redactString } from './log-redaction';

interface LogLevel {
  TRACE: 'trace';
  DEBUG: 'debug';
  INFO: 'info';
  WARN: 'warn';
  ERROR: 'error';
  FATAL: 'fatal';
}

interface ILogger {
  trace(msg: string, ...args: any[]): void;
  debug(msg: string, ...args: any[]): void;
  info(msg: string, ...args: any[]): void;
  warn(msg: string, ...args: any[]): void;
  error(msg: string, ...args: any[]): void;
  fatal(msg: string, ...args: any[]): void;
}

/**
 * Development-safe logger implementation
 * Provides structured logging with console fallback
 */
class LoggerShim implements ILogger {
  private isDevelopment: boolean;
  private isProduction: boolean;

  constructor() {
    this.isDevelopment = process.env.NODE_ENV === 'development';
    this.isProduction = process.env.NODE_ENV === 'production';
  }

  private formatMessage(level: string, msg: string, args: any[]): void {
    const timestamp = new Date().toISOString();
    // Everything that reaches the output goes through the shared masking rules (SEC-5), in development too
    const safeMsg = redactString(msg);
    const safeArgs = args.map(arg => redact(arg));
    const formattedMsg =
      safeArgs.length > 0
        ? `${safeMsg} ${safeArgs.map(a => JSON.stringify(a)).join(' ')}`
        : safeMsg;

    if (this.isDevelopment) {
      // Development: Console logging with colors and structure
      const prefix = `[${timestamp}] [${level.toUpperCase()}]`;
      // eslint-disable-next-line no-console -- logger implementation; the message and args are redacted above
      console.log(prefix, formattedMsg);
    } else if (this.isProduction) {
      // Production: Structured JSON logging (minimal)
      const logEntry = {
        timestamp,
        level: level.toLowerCase(),
        message: safeMsg,
        data: safeArgs.length > 0 ? safeArgs : undefined,
      };
      // eslint-disable-next-line no-console -- logger implementation; the message and args are redacted above
      console.log(JSON.stringify(logEntry));
    }
  }

  trace(msg: string, ...args: any[]): void {
    if (this.isDevelopment) {
      this.formatMessage('trace', msg, args);
    }
  }

  debug(msg: string, ...args: any[]): void {
    if (this.isDevelopment) {
      this.formatMessage('debug', msg, args);
    }
  }

  info(msg: string, ...args: any[]): void {
    this.formatMessage('info', msg, args);
  }

  warn(msg: string, ...args: any[]): void {
    this.formatMessage('warn', msg, args);
  }

  error(msg: string, ...args: any[]): void {
    this.formatMessage('error', msg, args);
  }

  fatal(msg: string, ...args: any[]): void {
    this.formatMessage('fatal', msg, args);
    // In production, fatal errors should be handled by monitoring systems
    if (this.isProduction) {
      // Could integrate with OpenTelemetry or monitoring here
    }
  }
}

// Global logger instance - compatible with existing codebase
export const logger = new LoggerShim();

// Export for TypeScript module resolution
export default logger;

// Export type for dependency injection
export type { ILogger };

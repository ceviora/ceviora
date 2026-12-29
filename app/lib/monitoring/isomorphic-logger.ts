/**
 * Isomorphic Logger - Works in both server and client environments
 * Replaces Winston for browser compatibility
 */

/// <reference lib="dom" />
import type { LogContext } from '@/types/logger';
import { redact, redactString } from './log-redaction';
import {
  CLIENT_IP_HEADER,
  clientIpHeadersTrusted,
  looksLikeIp,
} from '../../../lib/client-ip-header';

export enum LogLevel {
  DEBUG = 0,
  INFO = 1,
  WARN = 2,
  ERROR = 3,
}

// LogContext is now imported from types/logger.d.ts

/**
 * The characters that end a line: CR, LF, U+2028, U+2029 and U+0085. One definition for escapeControls() (which writes
 * them as escapes) and indentContinuation() (which splits a stack on them), as the inside of a RegExp class.
 */
const LINE_SEPARATOR_CLASS = '\\r\\n\\u2028\\u2029\\u0085';

/**
 * Every Cc code point except TAB (C0, DEL and C1), plus U+2028 / U+2029. A superset of LINE_SEPARATOR_CLASS. Built
 * from a string so that no control character is written in a regex literal.
 */
const CONTROL_CHARS = new RegExp(
  '[\\u0000-\\u0008\\u000A-\\u001F\\u007F-\\u009F\\u2028\\u2029]',
  'g'
);

/**
 * A control character in an external string can forge a log line (CR, LF, U+2028 ...: CWE-117) or drive the terminal
 * of whoever reads the log (ESC, CSI: CWE-150), so each is written as an escape: \r and \n as such, the rest as
 * \uXXXX. TAB stays. A backslash in the input is written as two, so a literal `\u001b` in the input is told from the
 * escape of an ESC. JSON text (`jsonText`) already doubles its own backslashes and writes C0 as \uXXXX, so it keeps them.
 */
function escapeControls(text: string, jsonText = false): string {
  const input = jsonText ? text : text.replace(/\\/g, '\\\\');
  return input.replace(CONTROL_CHARS, ch =>
    ch === '\r'
      ? '\\r'
      : ch === '\n'
        ? '\\n'
        : '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')
  );
}

/**
 * A field of the `[k=v ...]` block. The line is `<ts> <level> [host] [fields]: message`.
 * - The first `]: ` is the boundary of the message, so the `]` of a `]:` inside a key or a value is written `\u005d`
 *   (a `]` alone stays: `[Unloggable]` is a value).
 * - The fields are separated by a space, and a field is the token that contains `=`: a `=` inside a value is written
 *   `\u003d` (also valid inside a JSON string, where `=` can only occur), and every whitespace character of a key (`/\s/u` and
 *   U+FEFF: U+0020, TAB, NBSP, U+2000-U+200A, U+3000 ...; a parser that splits on `\s+` must not see a second token) is
 *   written `\uXXXX` (a key already has its `=` written so). A value may hold spaces, but no token of it contains `=`, so it cannot start a field.
 */
function escapeField(text: string, jsonText = false, key = false): string {
  const escaped = escapeControls(text, jsonText)
    .replace(/\]:/g, '\\u005d:')
    .replace(/=/g, '\\u003d');
  return key
    ? escaped.replace(
        /[\s\uFEFF]/gu,
        ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
      )
    : escaped;
}

const STACK_LINE_BREAK = new RegExp(`\\r\\n|[${LINE_SEPARATOR_CLASS}]`);

/**
 * The stack of an Error stays multi-line, but every continuation line starts with whitespace, so no line of it can look
 * like the start of a log line (a V8 stack begins with `${name}: ${message}`, which repeats an external message). The
 * other control characters of each line are escaped.
 */
function indentContinuation(text: string): string {
  return text
    .split(STACK_LINE_BREAK)
    .map(line => escapeControls(line))
    .join('\n    ');
}

/**
 * JSON for a log line. The value has been through redact(), which turns circular references and BigInt into strings,
 * but a function value (kept as is) with a throwing toJSON passes through it, so JSON.stringify can still throw (or
 * return undefined): the logger must not.
 */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '[Unloggable]';
  } catch {
    return '[Unloggable]';
  }
}

/** A context value as text: objects as JSON, never `[object Object]`; no raw line separator in either case. */
function contextValueText(value: unknown): string {
  if (value === null || typeof value !== 'object')
    return escapeField(String(value));
  return escapeField(safeJson(value), true);
}

export class IsomorphicLogger {
  private hostname: string;

  constructor(private defaultContext?: LogContext) {
    this.hostname =
      typeof window === 'undefined'
        ? process.env.HOSTNAME || 'localhost'
        : 'browser';
  }

  private normalizeContext(
    context?: LogContext | any[] | string
  ): LogContext | undefined {
    if (!context) return undefined;

    if (typeof context === 'string') {
      return { metadata: { rawString: context } };
    }

    if (Array.isArray(context)) {
      return { metadata: { arrayData: context } };
    }

    return context as LogContext;
  }

  private formatMessage(
    level: string,
    message: string,
    rawContext?: LogContext | any[] | string,
    error?: Error
  ): string {
    const timestamp = new Date().toISOString();
    try {
      // Every value that reaches a log line goes through the shared masking rules (SEC-5)
      // normalizeContext() reads the value (Array.isArray throws on a revoked Proxy), so it runs inside the try
      const context = this.normalizeContext(rawContext);
      const sanitizedMessage = escapeControls(redactString(message));
      const sanitizedContext = redact({
        ...this.defaultContext,
        ...context,
      });

      let logLine = `${timestamp} ${level.toLowerCase()} [${escapeField(this.hostname)}]`;

      if (typeof sanitizedContext !== 'object' || sanitizedContext === null) {
        // redact() could not read the context and answered with one string: print it as one value
        logLine += ` [${contextValueText(sanitizedContext)}]`;
      } else if (Object.keys(sanitizedContext).length > 0) {
        logLine += ` [${Object.entries(sanitizedContext)
          .map(
            ([k, v]) => `${escapeField(k, false, true)}=${contextValueText(v)}`
          )
          .join(' ')}]`;
      }

      logLine += `: ${sanitizedMessage}`;

      if (error) {
        logLine += `\nError: ${escapeControls(redactString(String(error.message ?? '')))}`;
        if (error.stack) {
          logLine += `\nStack: ${indentContinuation(redactString(String(error.stack)))}`;
        }
      }

      return logLine;
    } catch {
      // A hostile input (a throwing getter, toString or stack; a Proxy) must not make the logger throw, and the
      // fallback line carries nothing of the input.
      return `${timestamp} ${level.toLowerCase()} [logger]: [Unloggable log entry]`;
    }
  }

  debug(
    message: string,
    context?: LogContext | any[] | string,
    error?: Error
  ): void;
  debug(message: string, meta?: LogContext): void;
  debug(infoObject: object): void;
  debug(
    messageOrObject: string | object,
    contextOrMeta?: LogContext | any[] | string,
    error?: Error
  ): void {
    if (typeof messageOrObject === 'object') {
      const formattedMessage = this.formatMessage(
        'DEBUG',
        safeJson(redact(messageOrObject)),
        undefined
      );
      if (typeof console !== 'undefined') {
        // eslint-disable-next-line no-console -- logger implementation; the line is redacted in formatMessage
        console.debug(formattedMessage);
      }
      return;
    }

    const formattedMessage = this.formatMessage(
      'DEBUG',
      messageOrObject,
      contextOrMeta,
      error
    );
    if (typeof console !== 'undefined') {
      // eslint-disable-next-line no-console -- logger implementation; the line is redacted in formatMessage
      console.debug(formattedMessage);
    }
  }

  info(
    message: string,
    context?: LogContext | any[] | string,
    error?: Error
  ): void;
  info(message: string, meta?: LogContext): void;
  info(infoObject: object): void;
  info(
    messageOrObject: string | object,
    contextOrMeta?: LogContext | any[] | string,
    error?: Error
  ): void {
    if (typeof messageOrObject === 'object') {
      const formattedMessage = this.formatMessage(
        'INFO',
        safeJson(redact(messageOrObject)),
        undefined
      );
      if (typeof console !== 'undefined') {
        // eslint-disable-next-line no-console -- logger implementation; the line is redacted in formatMessage
        console.info(formattedMessage);
      }
      return;
    }

    const formattedMessage = this.formatMessage(
      'INFO',
      messageOrObject,
      contextOrMeta,
      error
    );
    if (typeof console !== 'undefined') {
      // eslint-disable-next-line no-console -- logger implementation; the line is redacted in formatMessage
      console.info(formattedMessage);
    }
  }

  warn(
    message: string,
    context?: LogContext | any[] | string,
    error?: Error
  ): void;
  warn(message: string, meta?: LogContext): void;
  warn(infoObject: object): void;
  warn(
    messageOrObject: string | object,
    contextOrMeta?: LogContext | any[] | string,
    error?: Error
  ): void {
    if (typeof messageOrObject === 'object') {
      const formattedMessage = this.formatMessage(
        'WARN',
        safeJson(redact(messageOrObject)),
        undefined
      );
      if (typeof console !== 'undefined') {
        // eslint-disable-next-line no-console -- logger implementation; the line is redacted in formatMessage
        console.warn(formattedMessage);
      }
      return;
    }

    const formattedMessage = this.formatMessage(
      'WARN',
      messageOrObject,
      contextOrMeta,
      error
    );
    if (typeof console !== 'undefined') {
      // eslint-disable-next-line no-console -- logger implementation; the line is redacted in formatMessage
      console.warn(formattedMessage);
    }
  }

  error(
    message: string,
    context?: LogContext | any[] | string,
    error?: Error
  ): void;
  error(message: string, meta?: LogContext): void;
  error(infoObject: object): void;
  error(
    messageOrObject: string | object,
    contextOrMeta?: LogContext | any[] | string,
    error?: Error
  ): void {
    if (typeof messageOrObject === 'object') {
      const formattedMessage = this.formatMessage(
        'ERROR',
        safeJson(redact(messageOrObject)),
        undefined
      );
      if (typeof console !== 'undefined') {
        // eslint-disable-next-line no-console -- logger implementation; the line is redacted in formatMessage
        console.error(formattedMessage);
      }
      return;
    }

    const formattedMessage = this.formatMessage(
      'ERROR',
      messageOrObject,
      contextOrMeta,
      error
    );
    if (typeof console !== 'undefined') {
      // eslint-disable-next-line no-console -- logger implementation; the line is redacted in formatMessage
      console.error(formattedMessage);
    }
  }

  // Additional methods for Winston compatibility
  verbose(message: string, context?: LogContext | any[] | string): void {
    // Treat verbose as debug in this implementation
    this.debug(message, context);
  }

  silly(message: string, context?: LogContext | any[] | string): void {
    // Treat silly as debug in this implementation
    this.debug(message, context);
  }

  log(
    level: string,
    message: string,
    context?: LogContext | any[] | string
  ): void {
    // Only the four level methods are reachable by name ('constructor', 'time' ... and a non-string level are not)
    const name = typeof level === 'string' ? level.toLowerCase() : '';
    const method =
      name === 'debug' || name === 'info' || name === 'warn' || name === 'error'
        ? name
        : 'info';
    this[method](message, context);
  }

  // Performance timing helpers
  time(label: string): () => void {
    const start = Date.now();
    return () => {
      const duration = Date.now() - start;
      this.info(`Timer [${label}] completed`, { duration });
    };
  }

  timeEnd(label: string): void {
    // This is a compatibility method - actual timing handled by time() return value
    this.debug(`Timer [${label}] end called`);
  }

  /**
   * Extract context from NextRequest for consistent logging
   * Compatible with API Logger implementation
   */
  getRequestContext(request: any): LogContext {
    // Check if we're in server environment and have NextRequest
    if (typeof window === 'undefined' && request?.headers && request?.method) {
      const headers = request.headers;
      // The address is believed only when server.ts normalizes the headers (it deletes what a client sends).
      const rawIp = clientIpHeadersTrusted()
        ? headers.get?.(CLIENT_IP_HEADER)
        : undefined;
      return {
        requestId: headers.get?.('x-request-id') || this.generateRequestId(),
        // never from a header: nothing trustworthy sets one (server.ts removes x-user-id)
        userId: undefined,
        action: `${request.method} ${request.nextUrl?.pathname || request.url || 'unknown'}`,
        timestamp: new Date(),
        method: request.method,
        path: request.nextUrl?.pathname || request.url || 'unknown',
        ip: looksLikeIp(rawIp) ? rawIp : 'unknown',
        userAgent: headers.get?.('user-agent') || 'unknown',
        metadata: {
          component: this.defaultContext?.component || 'api',
        },
      };
    }

    // Fallback for other environments or invalid requests
    return {
      requestId: this.generateRequestId(),
      action: 'unknown',
      timestamp: new Date(),
      metadata: {
        component: this.defaultContext?.component || 'unknown',
        environment: typeof window !== 'undefined' ? 'browser' : 'server',
      },
    };
  }

  /**
   * Generate a simple request ID for correlation
   */
  private generateRequestId(): string {
    return `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }
}

// Default logger instance
export const logger = new IsomorphicLogger();

// Named loggers for specific components
export const authLogger = new IsomorphicLogger({ component: 'auth' });
export const queueLogger = new IsomorphicLogger({ component: 'queue' });
export const crawlerLogger = new IsomorphicLogger({ component: 'crawler' });
export const alertLogger = new IsomorphicLogger({ component: 'alert' });

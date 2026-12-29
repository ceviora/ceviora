import winston from 'winston';
import type { LogContext } from '@/types/logger';
import { redactEntry, redactString } from '@/app/lib/monitoring/log-redaction';

const isDevelopment = process.env.NODE_ENV !== 'production';

// Masks secrets and PII in every record, including those written through the default export (SEC-5).
// Runs after format.errors(), so an Error's message and stack are already plain fields here.
const redactSecrets = winston.format(info => {
  for (const key of Object.keys(info)) {
    if (key === 'level') continue;
    const value = info[key];
    info[key] =
      key === 'message' && typeof value === 'string'
        ? redactString(value)
        : redactEntry(key, value);
  }
  return info;
});

// Create logger instance
const logger = winston.createLogger({
  level: isDevelopment ? 'debug' : 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    redactSecrets(),
    winston.format.json()
  ),
  defaultMeta: {
    service: 'ceviora',
    environment: process.env.NODE_ENV || 'development',
  },
  transports: [],
});

// Console transport for development
if (isDevelopment) {
  logger.add(
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.simple()
      ),
    })
  );
} else {
  // Production: JSON logs only
  logger.add(
    new winston.transports.Console({
      format: winston.format.json(),
    })
  );
}

// Type-safe logging context interface (using global definition)

// Enhanced Type-Safe Logger Interface (eliminates overload conflicts)
interface TypeSafeLogger {
  debug(message: string): void;
  debug(message: string, meta: LogContext): void;
  info(message: string): void;
  info(message: string, meta: LogContext): void;
  warn(message: string): void;
  warn(message: string, meta: LogContext): void;
  error(message: string): void;
  error(message: string, meta: LogContext): void;
  error(message: string, error: Error): void;
  error(message: string, meta: LogContext, error: Error): void;
}

// Type-safe logger wrapper that eliminates overload conflicts
const createTypeSafeLogger = (): TypeSafeLogger => {
  return {
    debug(message: string, meta?: LogContext): void {
      if (meta !== undefined) {
        logger.debug(message, meta);
      } else {
        logger.debug(message);
      }
    },

    info(message: string, meta?: LogContext): void {
      if (meta !== undefined) {
        logger.info(message, meta);
      } else {
        logger.info(message);
      }
    },

    warn(message: string, meta?: LogContext): void {
      if (meta !== undefined) {
        logger.warn(message, meta);
      } else {
        logger.warn(message);
      }
    },

    error(
      message: string,
      metaOrError?: LogContext | Error,
      error?: Error
    ): void {
      if (arguments.length === 1) {
        logger.error(message);
        return;
      }

      if (arguments.length === 2) {
        if (metaOrError instanceof Error) {
          logger.error(message, {
            error: metaOrError.message,
            stack: metaOrError.stack,
            name: metaOrError.name,
          });
        } else if (metaOrError && typeof metaOrError === 'object') {
          logger.error(message, metaOrError as LogContext);
        } else {
          logger.error(message, { error: String(metaOrError) });
        }
        return;
      }

      if (arguments.length === 3 && error instanceof Error) {
        logger.error(message, {
          ...(metaOrError as LogContext),
          error: error.message,
          stack: error.stack,
          name: error.name,
        });
        return;
      }

      // Fallback
      logger.error(message, { error: String(metaOrError) });
    },
  };
};

// Export the type-safe logger instance
export const typeSafeLogger = createTypeSafeLogger();

// Utility functions for common error handling patterns
export const logError = (
  message: string,
  errorOrMeta?: Error | LogContext,
  error?: Error
): void => {
  if (errorOrMeta && error) {
    // Use the 3-parameter overload method from typeSafeLogger
    typeSafeLogger.error(message, errorOrMeta as LogContext, error);
  } else if (errorOrMeta) {
    typeSafeLogger.error(message, errorOrMeta);
  } else {
    typeSafeLogger.error(message);
  }
};

export const logInfo = (message: string, meta?: LogContext): void => {
  if (meta) {
    typeSafeLogger.info(message, meta);
  } else {
    typeSafeLogger.info(message);
  }
};

export const logDebug = (message: string, meta?: LogContext): void => {
  if (meta) {
    typeSafeLogger.debug(message, meta);
  } else {
    typeSafeLogger.debug(message);
  }
};

export const logWarn = (message: string, meta?: LogContext): void => {
  if (meta) {
    typeSafeLogger.warn(message, meta);
  } else {
    typeSafeLogger.warn(message);
  }
};

export default logger;

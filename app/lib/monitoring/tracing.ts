/**
 * OpenTelemetry Tracing Configuration
 * Provides distributed tracing for the Ceviora platform
 */

import { trace, SpanStatusCode, SpanKind, type Span } from '@opentelemetry/api';
import { logger } from '@/app/lib/monitoring/logger';
import { redactError, redactString } from '@/app/lib/monitoring/log-redaction';

// Tracer instance for manual instrumentation
const tracer = trace.getTracer('ceviora', '0.1.0');

/**
 * Mark a span as failed without sending the raw error to the trace backend: the status message, the exception
 * message and the stack all go through the shared log redaction (tokens, e-mail addresses, secret-looking fields).
 */
export function recordSpanError(
  span: Span,
  error: unknown,
  fallbackMessage: string
): void {
  if (error instanceof Error) {
    const redacted = redactError(error);
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: redacted.message,
    });
    const code = redacted['code'];
    span.recordException({
      name: redacted.name,
      message: redacted.message,
      ...(redacted.stack ? { stack: redacted.stack } : {}),
      // A Prisma / Node error code (P2002, ECONNREFUSED) says what failed and carries no secret
      ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
    });
    return;
  }
  span.setStatus({ code: SpanStatusCode.ERROR, message: fallbackMessage });
  // String(error) throws for Object.create(null) and for a throwing toString()
  let text: string;
  try {
    text = redactString(String(error));
  } catch {
    text = '[Unloggable]';
  }
  span.recordException(text);
}

/**
 * Initialize OpenTelemetry SDK
 * Note: Simplified version due to dependency compatibility issues
 * Full OpenTelemetry setup can be added when dependencies are resolved
 */
export function initializeTracing() {
  // For now, we'll use the basic tracer without full SDK initialization
  // This still allows manual tracing but without auto-instrumentation
  logger.debug('OpenTelemetry tracing initialized (basic mode)');
  return null;
}

/**
 * Trace database queries
 */
export function traceDatabase<T>(
  operation: string,
  table: string,
  queryFn: () => Promise<T>
): Promise<T> {
  return tracer.startActiveSpan(
    `db.${operation}`,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        'db.system': 'postgresql',
        'db.operation': operation,
        'db.sql.table': table,
      },
    },
    async span => {
      const startTime = Date.now();
      try {
        const result = await queryFn();
        const duration = Date.now() - startTime;

        span.setAttributes({
          'db.response.duration_ms': duration,
        });
        span.setStatus({ code: SpanStatusCode.OK });

        return result;
      } catch (error) {
        recordSpanError(span, error, 'Database error');
        throw error;
      } finally {
        span.end();
      }
    }
  );
}

/**
 * Enhanced queue operation tracing
 */
export function traceQueueOperation<T>(
  operation: string,
  queueName: string,
  jobId: string,
  jobType: string,
  operationFn: () => Promise<T>,
  metadata?: Record<string, any>
): Promise<T> {
  return tracer.startActiveSpan(
    `queue.${operation}`,
    {
      kind: SpanKind.PRODUCER,
      attributes: {
        'queue.name': queueName,
        'queue.operation': operation,
        'queue.job.id': jobId,
        'queue.job.type': jobType,
        ...metadata,
      },
    },
    async span => {
      const startTime = Date.now();
      try {
        const result = await operationFn();
        const duration = Date.now() - startTime;

        span.setAttributes({
          'queue.operation.duration_ms': duration,
          'queue.operation.status': 'success',
        });
        span.setStatus({ code: SpanStatusCode.OK });

        return result;
      } catch (error) {
        span.setAttributes({
          'queue.operation.status': 'error',
          'queue.error.type':
            error instanceof Error ? error.constructor.name : 'UnknownError',
        });
        recordSpanError(span, error, 'Queue operation failed');
        throw error;
      } finally {
        span.end();
      }
    }
  );
}

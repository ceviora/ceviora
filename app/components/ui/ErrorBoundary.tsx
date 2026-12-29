/**
 * General-purpose ErrorBoundary component for catching UI crashes
 * Provides accessible error UI with recovery options
 * WCAG 2.2 AA compliant with proper focus management
 */

'use client';

import React, { Component, ReactNode, ErrorInfo } from 'react';
import {
  ExclamationTriangleIcon,
  ArrowPathIcon,
  HomeIcon,
  ChevronDownIcon,
} from '@heroicons/react/24/outline';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';
import { useI18nOrDefault } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';

const logger = new IsomorphicLogger({ component: 'ErrorBoundary' });

interface Props {
  children: ReactNode;
  fallback?: ReactNode | undefined;
  onReset?: (() => void) | undefined;
  showDetails?: boolean | undefined;
  componentName?: string | undefined;
  autoRetry?: boolean | undefined;
  maxRetries?: number | undefined;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
  retryCount: number;
  isRetrying: boolean;
  showDetails: boolean;
}

// Error categories for better user messaging (the text is in app/lib/i18n/messages/errors.ts)
type ErrorCategory =
  'network' | 'auth' | 'notFound' | 'server' | 'chunkLoad' | 'unexpected';

const ERROR_PATTERNS: readonly (readonly [
  Exclude<ErrorCategory, 'unexpected'>,
  RegExp,
])[] = [
  ['network', /fetch|network|connection|timeout|cors|ERR_NETWORK/i],
  ['auth', /401|403|unauthorized|forbidden|authentication|permission/i],
  ['notFound', /404|not found/i],
  ['server', /500|502|503|504|server error|internal/i],
  ['chunkLoad', /chunk|module|loading chunk|failed to fetch dynamically/i],
];

function categorizeError(error: Error): ErrorCategory {
  const errorString = `${error.message} ${error.name}`;
  for (const [key, pattern] of ERROR_PATTERNS) {
    if (pattern.test(errorString)) return key;
  }
  return 'unexpected';
}

interface ErrorFallbackViewProps {
  category: ErrorCategory;
  error: Error | null;
  errorInfo: ErrorInfo | null;
  componentName: string | undefined;
  isRetrying: boolean;
  retryCount: number;
  maxRetries: number;
  showDetailsSection: boolean;
  detailsOpen: boolean;
  isDevelopment: boolean;
  onReset: () => void;
  onRefresh: () => void;
  onGoHome: () => void;
  onToggleDetails: () => void;
}

/** The crash screen, in the viewer's language (English outside an I18nProvider). */
function ErrorFallbackView(props: ErrorFallbackViewProps) {
  const t = useI18nOrDefault().m.errors;
  const text = t[props.category];
  return (
    <div
      className="min-h-[400px] flex items-center justify-center p-6"
      role="alert"
      aria-live="assertive"
      aria-atomic="true"
    >
      <div className="max-w-2xl w-full">
        <div className="rounded-xl border border-danger/30 bg-danger-subtle p-8">
          {/* Error Icon and Title */}
          <div className="flex items-start gap-4 mb-6">
            <div
              className="rounded-lg bg-danger/10 p-3 shrink-0"
              aria-hidden="true"
            >
              <ExclamationTriangleIcon className="h-8 w-8 text-danger" />
            </div>
            <div className="flex-1">
              <h2 className="text-xl font-semibold text-danger mb-2">
                {text.message}
              </h2>
              {props.componentName && (
                <p className="text-sm text-fg-muted mb-1">
                  {format(t.component, { name: props.componentName })}
                </p>
              )}
              <p className="text-sm text-fg-muted">{text.suggestion}</p>
            </div>
          </div>

          {/* Retry status */}
          {props.isRetrying && (
            <div
              className="mb-6 px-4 py-3 bg-warning-subtle border border-warning/30 rounded-lg"
              role="status"
              aria-live="polite"
            >
              <div className="flex items-center gap-2">
                <ArrowPathIcon className="h-4 w-4 text-warning animate-spin" />
                <span className="text-sm text-warning">
                  {format(t.retrying, {
                    count: props.retryCount + 1,
                    max: props.maxRetries,
                  })}
                </span>
              </div>
            </div>
          )}

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center gap-3 mb-6">
            <button
              onClick={props.onReset}
              disabled={props.isRetrying}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-danger bg-danger-subtle hover:bg-danger/10 border border-danger/40 rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-danger focus:ring-offset-2 focus:ring-offset-canvas"
              aria-label={t.retryLabel}
            >
              <ArrowPathIcon className="h-4 w-4" aria-hidden="true" />
              {t.retry}
            </button>

            <button
              onClick={props.onRefresh}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-fg-muted hover:text-fg border border-line-strong hover:border-fg-muted rounded-lg transition-all hover:bg-raised focus:outline-none focus:ring-2 focus:ring-focus focus:ring-offset-2 focus:ring-offset-canvas"
              aria-label={t.refreshLabel}
            >
              {t.refresh}
            </button>

            <button
              onClick={props.onGoHome}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-fg-muted hover:text-fg border border-line-strong hover:border-fg-muted rounded-lg transition-all hover:bg-raised focus:outline-none focus:ring-2 focus:ring-focus focus:ring-offset-2 focus:ring-offset-canvas"
              aria-label={t.homeLabel}
            >
              <HomeIcon className="h-4 w-4" aria-hidden="true" />
              {t.home}
            </button>
          </div>

          {/* Error Details (Collapsible) */}
          {props.showDetailsSection && props.error && (
            <div className="border-t border-line pt-4">
              <button
                onClick={props.onToggleDetails}
                className="flex items-center gap-2 text-sm text-fg-muted hover:text-fg transition-colors mb-3"
                aria-expanded={props.detailsOpen}
                aria-controls={props.detailsOpen ? 'error-details' : undefined}
              >
                <ChevronDownIcon
                  className={`h-4 w-4 transition-transform ${props.detailsOpen ? 'rotate-180' : ''}`}
                  aria-hidden="true"
                />
                {t.details} {props.isDevelopment && t.development}
              </button>

              {props.detailsOpen && (
                <div
                  id="error-details"
                  className="mt-2 p-4 text-xs text-fg-muted bg-raised rounded-lg overflow-auto max-h-48 font-mono"
                >
                  <div className="mb-2">
                    <strong>Error:</strong> {props.error.toString()}
                  </div>
                  {props.error.stack && (
                    <div className="mb-2">
                      <strong>Stack:</strong>
                      <pre className="whitespace-pre-wrap break-words mt-1">
                        {props.error.stack}
                      </pre>
                    </div>
                  )}
                  {props.errorInfo?.componentStack && (
                    <div>
                      <strong>Component Stack:</strong>
                      <pre className="whitespace-pre-wrap break-words mt-1">
                        {props.errorInfo.componentStack}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Retry History */}
          {props.retryCount > 0 && !props.isRetrying && (
            <div className="mt-4 text-xs text-fg-muted">
              {format(t.retryCount, { count: props.retryCount })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export class ErrorBoundary extends Component<Props, State> {
  static displayName = 'ErrorBoundary';
  private retryTimeoutId: NodeJS.Timeout | null = null;

  constructor(props: Props) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      errorInfo: null,
      retryCount: 0,
      isRetrying: false,
      showDetails: false,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return {
      hasError: true,
      error,
    };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    // Log error with context
    logger.error(
      'Component error caught',
      {
        component: this.props.componentName || 'Unknown',
        operation: 'error-boundary-catch',
        metadata: {
          errorMessage: error.message,
          errorStack: error.stack,
          componentStack: errorInfo.componentStack,
        },
      },
      error
    );

    this.setState({
      error,
      errorInfo,
    });

    // Auto-retry if enabled and within retry limit
    if (
      this.props.autoRetry &&
      this.state.retryCount < (this.props.maxRetries ?? 3)
    ) {
      this.scheduleRetry();
    }
  }

  componentWillUnmount() {
    if (this.retryTimeoutId) {
      clearTimeout(this.retryTimeoutId);
    }
  }

  private scheduleRetry = () => {
    // Exponential backoff: 1s, 2s, 4s
    const delay = Math.min(1000 * Math.pow(2, this.state.retryCount), 4000);

    this.setState({
      isRetrying: true,
    });

    logger.info('Scheduling error boundary retry', {
      component: this.props.componentName,
      operation: 'error-boundary-retry',
      metadata: {
        retryCount: this.state.retryCount + 1,
        delay,
      },
    });

    this.retryTimeoutId = setTimeout(() => {
      this.handleReset();
    }, delay);
  };

  private handleReset = () => {
    this.setState(prevState => ({
      hasError: false,
      error: null,
      errorInfo: null,
      retryCount: prevState.retryCount + 1,
      isRetrying: false,
      showDetails: false,
    }));

    // Call parent's onReset if provided
    this.props.onReset?.();
  };

  private handleManualReset = () => {
    if (this.retryTimeoutId) {
      clearTimeout(this.retryTimeoutId);
    }

    logger.info('Manual error boundary reset', {
      component: this.props.componentName,
      operation: 'error-boundary-manual-reset',
    });

    this.setState(
      {
        retryCount: 0,
      },
      () => {
        this.handleReset();
      }
    );
  };

  private handleGoHome = () => {
    window.location.href = '/dashboard';
  };

  private handleRefresh = () => {
    window.location.reload();
  };

  private toggleDetails = () => {
    this.setState(prev => ({ showDetails: !prev.showDetails }));
  };

  render() {
    if (this.state.hasError) {
      // Use custom fallback if provided
      if (this.props.fallback) {
        return this.props.fallback;
      }

      const isDevelopment = process.env.NODE_ENV === 'development';
      return (
        <ErrorFallbackView
          category={
            this.state.error ? categorizeError(this.state.error) : 'unexpected'
          }
          error={this.state.error}
          errorInfo={this.state.errorInfo}
          componentName={this.props.componentName}
          isRetrying={this.state.isRetrying}
          retryCount={this.state.retryCount}
          maxRetries={this.props.maxRetries ?? 3}
          showDetailsSection={this.props.showDetails ?? isDevelopment}
          detailsOpen={this.state.showDetails}
          isDevelopment={isDevelopment}
          onReset={this.handleManualReset}
          onRefresh={this.handleRefresh}
          onGoHome={this.handleGoHome}
          onToggleDetails={this.toggleDetails}
        />
      );
    }

    return this.props.children;
  }
}

// Hook for using error boundary programmatically
export function useErrorHandler() {
  const [error, setError] = React.useState<Error | null>(null);

  React.useEffect(() => {
    if (error) {
      throw error;
    }
  }, [error]);

  return setError;
}

export default ErrorBoundary;

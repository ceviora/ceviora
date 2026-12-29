/**
 * Centralized Security Configuration
 * Consolidates all security-related configuration values
 */

export const SECURITY_CONFIG = {
  // Rate limiting configuration
  rateLimits: {
    crawler: {
      maxRequests: 100,
      windowMs: 60 * 1000, // 1 minute
    },
    api: {
      maxRequests: 50,
      windowMs: 60 * 1000, // 1 minute
    },
    websocket: {
      maxConnections: 5,
      maxMessagesPerMinute: 100,
    },
  },

  // Resource limits to prevent exhaustion
  resourceLimits: {
    maxResponseSize: 10 * 1024 * 1024, // 10MB
    maxExecutionTime: 5 * 60 * 1000, // 5 minutes
    maxConcurrentCrawlers: 5,
    maxItemsPerCrawl: 1000,
    maxMemoryUsage: 500 * 1024 * 1024, // 500MB
    maxFeedItems: 1000,
    maxRetryAttempts: 3,
    requestTimeout: 30000, // 30 seconds
  },

  // Timeout configuration
  timeouts: {
    httpRequest: 30000, // 30 seconds
    databaseQuery: 10000, // 10 seconds
    crawlerExecution: 5 * 60 * 1000, // 5 minutes
  },

  // Blocked hosts and protocols for SSRF prevention
  ssrfProtection: {
    blockedHosts: [
      'localhost',
      '127.0.0.1',
      '0.0.0.0',
      '::1',
      '[::1]', // IPv6 localhost with brackets
      '::',
      'metadata.google.internal',
      '169.254.169.254', // AWS metadata
    ],
    blockedProtocols: [
      'file:',
      'ftp:',
      'ssh:',
      'telnet:',
      'gopher:',
      'data:',
      'javascript:',
    ],
    allowedDomains: [
      // Security feed domains
      'cisa.gov',
      'nvd.nist.gov',
      'github.com',
      'krebsonsecurity.com',
      'schneier.com',
      'darkreading.com',
      'thehackernews.com',
      'feedburner.com',
      'threatpost.com',
      'www.securityweek.com',
      'securityweek.com',
      'bleepingcomputer.com',
      // Package registries
      'registry.npmjs.org',
      'pypi.org',
      'rubygems.org',
      'crates.io',
      'pkg.go.dev',
    ],
    privateIpRanges: [
      /^127\./,                    // Loopback
      /^10\./,                     // Private Class A
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./, // Private Class B
      /^192\.168\./,               // Private Class C
      /^169\.254\./,               // Link-local
      /^::1$/,                     // IPv6 loopback
      /^fc00:/,                    // IPv6 private
      /^fe80:/,                    // IPv6 link-local
    ],
  },

  // HTML sanitization configuration
  htmlSanitization: {
    allowedTags: [
      'p', 'br', 'strong', 'em', 'u', 'a', 'ul', 'ol', 'li',
      'blockquote', 'code', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    ],
    allowedAttributes: {
      a: ['href', 'title', 'target', 'rel'],
      code: ['class'],
      pre: ['class'],
    },
  },

  // Security headers
  headers: {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-XSS-Protection': '1; mode=block',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline';",
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  },

  // Safe error messages
  errorMessages: {
    unauthorized: 'Authentication required',
    forbidden: 'Insufficient permissions',
    notFound: 'Resource not found',
    validation: 'Invalid request data',
    rateLimit: 'Too many requests, please try again later',
    serverError: 'An error occurred processing your request',
    timeout: 'Request timed out',
    resourceLimit: 'Resource limit exceeded',
  },

  // Crawler-specific rate limits
  crawlerRateLimits: new Map<string, { requests: number; window: number }>([
    ['nvd.nist.gov', { requests: 10, window: 60000 }], // 10 requests per minute
    ['api.github.com', { requests: 30, window: 60000 }], // 30 requests per minute (authenticated)
    ['www.cisa.gov', { requests: 5, window: 60000 }], // 5 requests per minute
    ['default', { requests: 20, window: 60000 }], // Default: 20 requests per minute
  ]),

  // HTTP client configuration
  httpClient: {
    userAgent: 'Ceviora Security Platform Crawler/1.0',
    acceptHeaders: 'application/json, application/xml, text/xml, application/rss+xml',
    acceptEncoding: 'gzip, deflate',
    cacheControl: 'no-cache',
  },

  // Security audit configuration
  audit: {
    maxLogsInMemory: 10000,
    logCriticalToConsole: true,
  },
} as const;

/**
 * Get environment-specific security configuration
 */
export function getSecurityConfig() {
  const env = process.env.NODE_ENV ?? 'development';
  
  return {
    ...SECURITY_CONFIG,
    isProduction: env === 'production',
    isDevelopment: env === 'development',
    allowDetailedErrors: env === 'development',
  };
}

const HOST_NAME = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*$/;

function isIpLiteral(value: string): boolean {
  return /^[\d.]+$/.test(value) || value.includes(':');
}

/**
 * Validate security configuration at startup
 */
export function validateSecurityConfig(): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const config = getSecurityConfig();

  // Validate rate limits
  if (config?.rateLimits.api?.maxRequests <= 0) {
    errors.push('API rate limit maxRequests must be positive');
  }

  // Validate resource limits
  if (config?.resourceLimits.maxResponseSize <= 0) {
    errors.push('Max response size must be positive');
  }

  // Validate timeouts
  if (config?.timeouts.httpRequest <= 0) {
    errors.push('HTTP request timeout must be positive');
  }

  // Validate SSRF protection
  if (!config?.ssrfProtection.allowedDomains || (config?.ssrfProtection.allowedDomains?.length ?? 0) < 1) {
    errors.push('At least one allowed domain must be configured');
  }

  // Every host entry must be a host name: a malformed entry (e.g. 'cisa?.gov' from a code rewrite) matches nothing,
  // which silently blocked every feed and un-blocked the metadata host for 14 months.
  const hostEntries = [
    ...(config?.ssrfProtection.allowedDomains ?? []),
    ...(config?.ssrfProtection.blockedHosts ?? []).filter(h => !isIpLiteral(h)),
    ...[...(config?.crawlerRateLimits?.keys() ?? [])].filter(k => k !== 'default'),
  ];
  for (const host of hostEntries) {
    if (!HOST_NAME.test(host)) errors.push(`Invalid host name in security config: ${host}`);
  }

  return {
    valid: (errors?.length ?? 0) === 0,
    errors,
  };
}

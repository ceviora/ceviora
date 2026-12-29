import { NextResponse, NextRequest } from 'next/server';
import { verifyAccessToken, verifyRefreshSession } from './app/api/_lib/auth';
import { readSessionCookie } from './app/api/_lib/auth/session-cookie';
import { LOGIN_PATH, LOGOUT_PATH } from './app/api/_lib/auth/auth-paths';
import {
  describeCrossOrigin,
  isCrossOriginCookieWrite,
  isCrossOriginSessionMint,
} from './app/api/_lib/auth/same-origin';
import { authLogger } from './app/lib/monitoring/logger';

const PUBLIC_PATHS = [
  '/',
  '/login',
  LOGIN_PATH,
  LOGOUT_PATH,
  '/_next',
  '/favicon',
  '/public',
];

/**
 * Security Headers Configuration
 * Implements comprehensive security headers for XSS protection
 */
const SECURITY_HEADERS = {
  // XSS Protection
  'X-XSS-Protection': '1; mode=block',

  // Content Type Sniffing Prevention
  'X-Content-Type-Options': 'nosniff',

  // Frame Protection
  'X-Frame-Options': 'DENY',

  // Referrer Policy
  'Referrer-Policy': 'strict-origin-when-cross-origin',

  // HSTS (HTTP Strict Transport Security)
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',

  // Permissions Policy (formerly Feature Policy)
  'Permissions-Policy': [
    'camera=()',
    'microphone=()',
    'geolocation=()',
    'interest-cohort=()',
    'payment=()',
    'usb=()',
  ].join(', '),

  // Content Security Policy (production). No 'unsafe-eval' and no third-party script hosts: unpkg serves any
  // published npm package, so one HTML injection would load attacker JS with the CSP's blessing. The app loads no
  // scripts from CDNs; the Swagger UI page (/api/docs) is an API response and is not covered by this page CSP.
  // 'unsafe-inline' stays only as the fallback for browsers without nonce support (they ignore it when a nonce is set).
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https: blob:",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss: https:",
    "media-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    'upgrade-insecure-requests',
    'block-all-mixed-content',
  ].join('; '),
} as const;

/**
 * Development CSP (more permissive for development tools)
 */
const DEV_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.tailwindcss.com https://unpkg.com",
  "style-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com",
  "img-src 'self' data: https: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss: https: http://localhost:* http://127.0.0.1:*",
  "media-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function isPublicPath(pathname: string) {
  return PUBLIC_PATHS.some(p => pathname === p || pathname.startsWith(p + '/'));
}

/**
 * Generate CSP nonce for inline scripts
 */
function generateNonce(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
    'base64'
  );
}

/**
 * Build the CSP for this request (development CSP in dev mode, nonce added when provided)
 */
function buildCsp(nonce?: string): string {
  const isDevelopment = process.env.NODE_ENV === 'development';
  let csp = isDevelopment
    ? DEV_CSP
    : (SECURITY_HEADERS['Content-Security-Policy'] as string);
  if (nonce) {
    csp = csp.replace("'unsafe-inline'", `'unsafe-inline' 'nonce-${nonce}'`);
  }
  return csp;
}

/**
 * Continue the request with the nonce and CSP on the *request* headers as well.
 * Next.js reads the nonce from the request's Content-Security-Policy header and adds it to the
 * scripts it renders; without this, browsers that honour nonces ignore 'unsafe-inline' and block
 * Next.js' inline scripts. https://nextjs.org/docs/app/guides/content-security-policy
 */
function nextWithNonce(req: NextRequest, nonce: string): NextResponse {
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', buildCsp(nonce));
  return NextResponse.next({ request: { headers: requestHeaders } });
}

/**
 * Apply security headers to response
 */
function applySecurityHeaders(
  response: NextResponse,
  nonce?: string
): NextResponse {
  const isDevelopment = process.env.NODE_ENV === 'development';

  // Apply all security headers
  Object.entries(SECURITY_HEADERS).forEach(([key, value]) => {
    if (key === 'Content-Security-Policy') {
      response.headers.set(key, buildCsp(nonce));
    } else {
      response.headers.set(key, value);
    }
  });

  // Additional security headers for production
  if (!isDevelopment) {
    response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    response.headers.set('X-Permitted-Cross-Domain-Policies', 'none');
    response.headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
    response.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    response.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  }

  return response;
}

/**
 * Security headers for API responses (JSON / streams). Pages get the full set in applySecurityHeaders; API
 * responses had none because /api was outside the proxy.
 */
function applyApiSecurityHeaders(response: NextResponse): NextResponse {
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  if (process.env['NODE_ENV'] === 'production') {
    response.headers.set(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains'
    );
  }
  return response;
}

/**
 * Check for security threats in request
 */
function detectSecurityThreats(req: NextRequest): boolean {
  const url = req.url;
  const userAgent = req.headers.get('user-agent') || '';
  const referer = req.headers.get('referer') || '';

  // Common attack patterns
  const maliciousPatterns = [
    /<script/i,
    /javascript:/i,
    /vbscript:/i,
    /on\w+=/i,
    /data:text\/html/i,
    /\.\.\//,
    /\/etc\/passwd/,
    /\/proc\/self\/environ/,
    /\0/,
  ];

  // Check URL for malicious patterns
  if (maliciousPatterns.some(pattern => pattern.test(url))) {
    authLogger.warn('Malicious URL pattern detected', {
      url,
      userAgent,
      referer,
    });
    return true;
  }

  // Check for suspicious user agents
  const suspiciousUAPatterns = [
    /sqlmap/i,
    /nikto/i,
    /nmap/i,
    /masscan/i,
    /nessus/i,
    /openvas/i,
    /w3af/i,
  ];

  if (suspiciousUAPatterns.some(pattern => pattern.test(userAgent))) {
    authLogger.warn('Suspicious user agent detected', {
      userAgent,
      url,
    });
    return true;
  }

  return false;
}

/**
 * API routes: only the CSRF check, in one place for every route and auth helper (verifyAuth,
 * verifyAuthWithBearer, withRBAC, requireRequestUser, ...). A state change authenticated by the session cookie must come
 * from this origin (same-origin.ts). Everything else is left to the route handlers.
 */
function apiResponse(req: NextRequest): NextResponse {
  if (isCrossOriginCookieWrite(req) || isCrossOriginSessionMint(req)) {
    authLogger.warn('Cross-origin request refused', describeCrossOrigin(req));
    return applyApiSecurityHeaders(
      NextResponse.json(
        { error: 'Forbidden', code: 'CROSS_ORIGIN_REQUEST' },
        { status: 403 }
      )
    );
  }
  return applyApiSecurityHeaders(NextResponse.next());
}

/**
 * Whether the dashboard may be opened: a valid access token, or, once it has expired, a refresh token that verifies
 * (signature, audience, type, expiry, sid / jti; no database here). The page's first API call then gets a 401 and
 * refreshes the session (ADR-0027). A revoked session is found by /api/auth/refresh, which clears the cookies.
 */
function hasDashboardSession(req: NextRequest): boolean {
  const access = readSessionCookie(req.cookies, 'access_token');
  if (access && verifyAccessToken(access)) return true;
  const refresh = readSessionCookie(req.cookies, 'refresh_token');
  return !!refresh && !!verifyRefreshSession(refresh);
}

function loginRedirect(req: NextRequest, nonce: string): NextResponse {
  const url = req.nextUrl.clone();
  url.pathname = '/login';
  // Keep the query (`/dashboard/inbox?team=x`) so a deep link survives the sign-in. safeNextPath (app/login/next.ts)
  // still decides at the login page whether it is a path of this site's dashboard.
  url.search = '';
  url.searchParams.set('next', `${req.nextUrl.pathname}${req.nextUrl.search}`);
  return applySecurityHeaders(NextResponse.redirect(url), nonce);
}

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (pathname.startsWith('/api/')) return apiResponse(req);

  // Security threat detection
  if (detectSecurityThreats(req)) {
    // Block the request
    return new NextResponse('Forbidden', { status: 403 });
  }

  // Generate nonce for CSP
  const nonce = generateNonce();

  // Protect dashboard and other app pages (public paths first)
  if (
    !isPublicPath(pathname) &&
    pathname.startsWith('/dashboard') &&
    !hasDashboardSession(req)
  ) {
    return loginRedirect(req, nonce);
  }

  // Apply security headers to all responses
  return applySecurityHeaders(nextWithNonce(req, nonce), nonce);
}

export const config = {
  // Pages, plus /api for the CSRF check only (see the top of proxy(); API routes authorize in their own handlers).
  // The previous pattern '/((?!_next|.*\.).*)' lost its backslash in the string literal and matched nothing but
  // '/', so the dashboard gate and security headers never ran on other paths.
  matcher: ['/((?!_next/static|_next/image|favicon\\.ico).*)'],
};

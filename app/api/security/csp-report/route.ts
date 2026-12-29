/**
 * CSP Report API Endpoint
 *
 * Handles Content Security Policy violation reports
 * for security monitoring and analysis.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getClientIp, rateLimitIpKey } from '@/lib/client-ip';
import { logger } from '@/app/lib/monitoring/logger';
import { getErrorMessage } from '@/app/lib/type-utils';
import { readJsonBody } from '@/app/lib/http/read-json-body';

/** A report is a few hundred bytes; the policy it quotes can be some KB. Anyone can post here. */
const MAX_REPORT_BYTES = 64 * 1024;

/**
 * CSP Report Schema for validation
 */
const CSPReportSchema = z.object({
  blockedURI: z.string().optional(),
  documentURI: z.string().optional(),
  effectiveDirective: z.string().optional(),
  originalPolicy: z.string().optional(),
  referrer: z.string().optional(),
  statusCode: z.number().optional(),
  violatedDirective: z.string().optional(),
  timestamp: z.string().optional(),
});

const CSPReportRequestSchema = z
  .object({
    'csp-report': CSPReportSchema.optional(),
  })
  .or(CSPReportSchema);

/**
 * Rate limiting for CSP reports (in-memory, production should use Redis)
 */
const reportCounts = new Map<string, { count: number; resetTime: number }>();

function isRateLimited(clientIP: string): boolean {
  const now = Date.now();
  const windowMs = 60000; // 1 minute
  const maxReports = 50; // Max 50 reports per minute per IP

  const current = reportCounts.get(clientIP);

  if (!current || now > current.resetTime) {
    reportCounts.set(clientIP, { count: 1, resetTime: now + windowMs });
    return false;
  }

  if (current.count >= maxReports) {
    return true;
  }

  current.count++;
  return false;
}

/**
 * Log CSP violation for security monitoring
 */
function logCSPViolation(
  report: z.infer<typeof CSPReportSchema>,
  clientInfo: {
    ip: string;
    userAgent?: string;
    referer?: string;
  }
) {
  const logEntry = {
    type: 'csp_violation',
    timestamp: new Date().toISOString(),
    report,
    client: clientInfo,
    severity: 'medium',
  };

  // In development, log to console
  if (process.env.NODE_ENV === 'development') {
    logger.warn(`CSP violation ${JSON.stringify(logEntry)}`);
  }

  // In production, send to logging service
  // This could be integrated with your logging infrastructure
  // Example: await sendToSecurityLogger(logEntry);
}

/**
 * Analyze CSP violation for potential threats
 */
function analyzeViolation(report: z.infer<typeof CSPReportSchema>): {
  threatLevel: 'low' | 'medium' | 'high';
  description: string;
} {
  const blockedURI = report.blockedURI || '';
  const violatedDirective = report.violatedDirective || '';

  // High threat indicators
  if (
    blockedURI.includes('javascript:') ||
    blockedURI.includes('data:') ||
    blockedURI.includes('vbscript:') ||
    violatedDirective.includes('script-src') ||
    violatedDirective.includes('unsafe-inline')
  ) {
    return {
      threatLevel: 'high',
      description: 'Potential XSS attempt detected',
    };
  }

  // Medium threat indicators
  if (
    violatedDirective.includes('img-src') ||
    violatedDirective.includes('connect-src') ||
    blockedURI.includes('http:') // Mixed content
  ) {
    return {
      threatLevel: 'medium',
      description: 'Resource loading violation detected',
    };
  }

  // Low threat - likely configuration issue
  return {
    threatLevel: 'low',
    description: 'CSP configuration violation',
  };
}

export async function POST(request: NextRequest) {
  try {
    // Get client information
    const clientIP = getClientIp(request);
    const userAgent = request.headers.get('user-agent');
    const referer = request.headers.get('referer');

    // Rate limiting
    if (isRateLimited(rateLimitIpKey(clientIP))) {
      return NextResponse.json({ error: 'Too many reports' }, { status: 429 });
    }

    // Parse request body
    const contentType = request.headers.get('content-type') || '';
    if (
      !contentType.includes('application/csp-report') &&
      !contentType.includes('application/json')
    ) {
      return NextResponse.json(
        { error: 'Invalid content type' },
        { status: 400 }
      );
    }
    const read = await readJsonBody(request, MAX_REPORT_BYTES);
    if (read instanceof NextResponse) return read;

    // Validate report data
    const validationResult = CSPReportRequestSchema.safeParse(read.value);

    if (!validationResult.success) {
      logger.warn('CSP report has an invalid format', {
        error: validationResult.error.message,
      });
      return NextResponse.json(
        { error: 'Invalid report format' },
        { status: 400 }
      );
    }

    // Extract report data
    const reportData = validationResult.data;
    const cspReport =
      'csp-report' in reportData ? reportData['csp-report'] : reportData;

    if (!cspReport) {
      return NextResponse.json(
        { error: 'No report data found' },
        { status: 400 }
      );
    }

    // Analyze violation
    const analysis = analyzeViolation(cspReport);

    // Log the violation
    logCSPViolation(cspReport, {
      ip: clientIP,
      userAgent: userAgent || undefined,
      referer: referer || undefined,
    });

    // For high-threat violations, could trigger additional security measures
    if (analysis.threatLevel === 'high') {
      logger.error('High-threat CSP violation detected', {
        blockedURI: cspReport.blockedURI,
        violatedDirective: cspReport.violatedDirective,
        clientIP,
        userAgent,
        analysis: analysis.description,
      });

      // In production, you might want to:
      // - Block the IP temporarily
      // - Send alerts to security team
      // - Increase monitoring for this client
    }

    return NextResponse.json({
      status: 'received',
      threatLevel: analysis.threatLevel,
    });
  } catch (error) {
    logger.error('CSP report processing failed', {
      error: getErrorMessage(error),
    });

    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * Handle GET requests for CSP report endpoint info
 */
export async function GET() {
  return NextResponse.json({
    endpoint: '/api/security/csp-report',
    description: 'Content Security Policy violation reporting endpoint',
    methods: ['POST'],
    contentType: 'application/csp-report',
  });
}

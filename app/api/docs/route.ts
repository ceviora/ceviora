/**
 * API Documentation Routes
 * Serves OpenAPI/Swagger documentation
 */

import { NextRequest, NextResponse } from 'next/server';
import { randomBytes } from 'node:crypto';
import { apiDocsEnabled, generateSwaggerHtml, swaggerCsp } from '../_lib/docs/openapi';
import { logger } from '@/app/lib/monitoring/logger';

/**
 * GET /api/docs
 * Serves the Swagger UI documentation page
 */
export async function GET(_request: NextRequest) {
  if (!apiDocsEnabled()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  try {
    const nonce = randomBytes(16).toString('base64');
    const html = generateSwaggerHtml(nonce);

    return new NextResponse(html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': swaggerCsp(nonce),
        // per-response nonce: must not be cached
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    logger.error('Error serving API documentation:', error);
    return NextResponse.json(
      { error: 'Failed to generate API documentation' },
      { status: 500 }
    );
  }
}

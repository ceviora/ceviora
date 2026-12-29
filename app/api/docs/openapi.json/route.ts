/**
 * OpenAPI JSON Endpoint
 * Serves the OpenAPI specification as JSON
 */

import { NextRequest, NextResponse } from 'next/server';
import { apiDocsEnabled, generateOpenApiJson } from '../../_lib/docs/openapi';
import { logger } from '@/app/lib/monitoring/logger';

/**
 * GET /api/docs/openapi.json
 * Serves the OpenAPI specification as JSON
 */
export async function GET(_request: NextRequest) {
  if (!apiDocsEnabled()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  try {
    const json = generateOpenApiJson();
    
    return new NextResponse(json, {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=3600', // Cache for 1 hour
      },
    });
  } catch (error) {
    logger.error('Error generating OpenAPI JSON:', error);
    return NextResponse.json(
      { error: 'Failed to generate OpenAPI specification' },
      { status: 500 }
    );
  }
}

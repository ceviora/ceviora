/**
 * OpenAPI Documentation Generator
 * Basic setup for API documentation
 */

// Simple OpenAPI type definitions to avoid external dependency
interface OpenAPIV3Document {
  openapi: string;
  info: {
    title: string;
    description: string;
    version: string;
    contact?: {
      name: string;
      email: string;
    };
    license?: {
      name: string;
      url: string;
    };
  };
  servers: Array<{
    url: string;
    description: string;
  }>;
  components?: {
    securitySchemes?: Record<string, any>;
    schemas?: Record<string, any>;
    responses?: Record<string, any>;
  };
  security?: Array<Record<string, string[]>>;
  paths: Record<string, any>;
  tags?: Array<{
    name: string;
    description: string;
  }>;
}

/**
 * Base OpenAPI specification for Ceviora API
 */
export const openApiSpec: OpenAPIV3Document = {
  openapi: '3.0.3',
  info: {
    title: 'Ceviora Security Platform API',
    description: 'API documentation for the Ceviora Security Platform',
    version: '1.0.0',
    license: {
      name: 'MIT',
      url: 'https://opensource.org/licenses/MIT',
    },
  },
  servers: [
    {
      url: '/',
      description: 'This instance',
    },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      Error: {
        type: 'object',
        properties: {
          error: {
            type: 'string',
            description: 'Error message',
          },
          code: {
            type: 'string',
            description: 'Error code',
          },
          details: {
            type: 'object',
            description: 'Additional error details',
          },
        },
        required: ['error'],
      },
    },
    responses: {
      UnauthorizedError: {
        description: 'Authentication information is missing or invalid',
        content: {
          'application/json': {
            schema: {
              $ref: '#/components/schemas/Error',
            },
          },
        },
      },
      NotFoundError: {
        description: 'The specified resource was not found',
        content: {
          'application/json': {
            schema: {
              $ref: '#/components/schemas/Error',
            },
          },
        },
      },
      ValidationError: {
        description: 'Validation error',
        content: {
          'application/json': {
            schema: {
              $ref: '#/components/schemas/Error',
            },
          },
        },
      },
      ServerError: {
        description: 'Internal server error',
        content: {
          'application/json': {
            schema: {
              $ref: '#/components/schemas/Error',
            },
          },
        },
      },
    },
  },
  security: [
    {
      bearerAuth: [],
    },
  ],
  paths: {
    '/api/health': {
      get: {
        summary: 'Health check',
        description: 'Check API health status',
        tags: ['System'],
        security: [],
        responses: {
          '200': {
            description: 'API is healthy',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: {
                      type: 'string',
                      example: 'ok',
                    },
                    timestamp: {
                      type: 'string',
                      format: 'date-time',
                    },
                    version: {
                      type: 'string',
                      example: '1.0.0',
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  tags: [
    {
      name: 'System',
      description: 'System health and status',
    },
  ],
};

/**
 * Generate OpenAPI JSON
 */
export function generateOpenApiJson(): string {
  return JSON.stringify(openApiSpec, null, 2);
}

/**
 * Generate Swagger UI HTML
 */
// Swagger UI assets, pinned by version and Subresource Integrity (sha384 of the exact files on unpkg).
// Without SRI a compromised CDN would run its own JavaScript on this origin (SEC audit, csp-and-db-timeouts).
export const SWAGGER_UI_BASE = 'https://unpkg.com/swagger-ui-dist@4.15.5/';
const SWAGGER_UI_SRI = {
  css: 'sha384-2/StnWvcTFa+ulN5XGsmRCRCHlS3w55zYM2opgTX9cGDkOHlC2PJMND08SWG4Bag',
  bundle:
    'sha384-GJoyyEnbeIyINXWDkEzUHpPPCZPcP2KrAg83c6DGAkTPr2tDHQ59DuqMRwAwsJwV',
  preset:
    'sha384-LPIWB4adMa/c1eVa/Jc8ShfB3GG4sxupb/nSFLbjiIhnM78eY2zgZImCSGhpdBJA',
} as const;

/** Content-Security-Policy for the Swagger UI page: only the pinned assets and the nonce'd inline script. */
export function swaggerCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src ${SWAGGER_UI_BASE} 'nonce-${nonce}'`,
    // Swagger UI sets style attributes at runtime
    `style-src ${SWAGGER_UI_BASE} 'unsafe-inline'`,
    "img-src 'self' data:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

export function generateSwaggerHtml(nonce: string): string {
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Ceviora API Documentation</title>
  <link rel="stylesheet" type="text/css" href="${SWAGGER_UI_BASE}swagger-ui.css" integrity="${SWAGGER_UI_SRI.css}" crossorigin="anonymous" />
  <style>
    html {
      box-sizing: border-box;
      overflow: -moz-scrollbars-vertical;
      overflow-y: scroll;
    }
    *, *:before, *:after {
      box-sizing: inherit;
    }
    body {
      margin:0;
      background: #fafafa;
    }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="${SWAGGER_UI_BASE}swagger-ui-bundle.js" integrity="${SWAGGER_UI_SRI.bundle}" crossorigin="anonymous"></script>
  <script src="${SWAGGER_UI_BASE}swagger-ui-standalone-preset.js" integrity="${SWAGGER_UI_SRI.preset}" crossorigin="anonymous"></script>
  <script nonce="${nonce}">
    window.onload = function() {
      const ui = SwaggerUIBundle({
        url: '/api/docs/openapi.json',
        dom_id: '#swagger-ui',
        deepLinking: true,
        presets: [
          SwaggerUIBundle.presets.apis,
          SwaggerUIStandalonePreset
        ],
        plugins: [
          SwaggerUIBundle.plugins.DownloadUrl
        ],
        layout: "StandaloneLayout"
      });
    };
  </script>
</body>
</html>
`;
}

/**
 * Update OpenAPI paths dynamically
 */
export function addPathToSpec(path: string, methods: Record<string, any>) {
  openApiSpec.paths[path] = methods;
}

/**
 * Add a schema to the OpenAPI spec
 */
export function addSchemaToSpec(name: string, schema: any) {
  if (!openApiSpec.components?.schemas) {
    openApiSpec.components = { ...openApiSpec.components, schemas: {} };
  }
  if (openApiSpec.components?.schemas) {
    openApiSpec.components.schemas[name] = schema;
  }
}

/**
 * The API documentation is a development aid: in production it is served only with API_DOCS_ENABLED=true
 * (it was public and cacheable, and loads third-party scripts).
 */
export function apiDocsEnabled(): boolean {
  return (
    process.env['NODE_ENV'] !== 'production' ||
    process.env['API_DOCS_ENABLED'] === 'true'
  );
}

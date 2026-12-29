#!/usr/bin/env node
/**
 * OpenAPI Documentation Generator
 * Converts Zod schemas to OpenAPI specification
 * Auto-generates documentation from route handlers
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { openApiSpec } from '../docs/openapi';
import { logger } from '@/app/lib/monitoring/logger';

/** One route file, as the generator reads it: its path under app/api (posix) and its source. */
export interface RouteSource {
  relativePath: string;
  content: string;
}

interface Operation {
  summary: string;
  description: string;
  tags: string[];
  responses: Record<string, unknown>;
  security?: Array<Record<string, string[]>>;
  requestBody?: unknown;
  parameters?: unknown[];
}

type OpenApiDocument = typeof openApiSpec;

/**
 * Extract the API path from a route file path under app/api
 */
function extractApiPath(relativePath: string): string {
  const parts = relativePath.split('/').filter(p => p !== 'route.ts');
  let apiPath = '/api';
  for (const part of parts) {
    apiPath +=
      part.startsWith('[') && part.endsWith(']')
        ? `/{${part.slice(1, -1)}}`
        : `/${part}`;
  }
  return apiPath;
}

/** The calls that read a JSON body: the request's own method, and the helpers that read it up to a limit. */
const READS_BODY =
  /\breq(?:uest)?\.json\(\)|\b(?:readLimitedBody|readLimitedBodyBytes|readJsonBody|readTeamJsonBody|parseBody|respondToInvitationRequest)\(/;

/**
 * The calls that read a Bearer credential. bearerAuth is declared only for a route that reads one: the word "Bearer"
 * in a comment is not enough (the refresh route says it never reads one). The shared spec has a document-wide default
 * `security: [{ bearerAuth: [] }]` that an operation without `security` inherits (OpenAPI 3.0), so every other
 * operation says `security: []` to cancel it: the cookie routes (login, refresh, logout, websocket-token), the routes
 * that read no credential (csp-report, clear-lockout) and the public ones. `resolveRequestUser` and `requireRequestUser`
 * (and `createProtectedHandler` of rbac.ts, which calls `resolveRequestUser`) read the Authorization header before the cookie (request-auth.ts), and so does the
 * supply-chain `authenticate` of management-http.ts, which wraps `requireRequestUser`. A bare `verifyAuth()` reads the
 * cookie only. A route whose way of authenticating cannot be told from its source gets none: documenting a credential
 * the route does not read is worse than documenting none.
 */
export const BEARER_READERS = [
  'verifyAuthWithBearer(',
  'bearerToken(',
  'authorizeMetricsScrape(',
  'resolveRequestUser(request',
  'requireRequestUser(',
  'createProtectedHandler(',
];
const MANAGEMENT_HTTP_IMPORT = "@/app/lib/supply-chain/management-http'";

export function readsBearerCredential(content: string): boolean {
  if (BEARER_READERS.some(call => content.includes(call))) return true;
  return (
    content.includes(MANAGEMENT_HTTP_IMPORT) &&
    content.includes('authenticate(')
  );
}

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const METHOD_NAME = HTTP_METHODS.join('|');
// at the start of a line, so a comment or an indented (not exported) declaration does not count
const EXPORTED_FUNCTION = new RegExp(
  `^export\\s+(?:async\\s+)?function\\s+(${METHOD_NAME})\\s*\\(`,
  'gm'
);
// `export const GET = rateLimited(...)`, `export const GET: Handler = ...`, `export const GET = notImplemented;`
// (the name must end there: `export const GETTER` is not a handler)
const EXPORTED_CONST = new RegExp(
  `^export\\s+const\\s+(${METHOD_NAME})\\s*[:=]`,
  'gm'
);
// `export { GET } from '...'` and `export { handler as GET }`
const EXPORT_LIST = /^export\s*\{([^}]*)\}/gm;

/**
 * The HTTP methods a route file exports: an exported (async) function, an exported const, or a name in an export list
 * (a re-export included).
 */
export function exportedMethods(content: string): Set<string> {
  const found = new Set<string>();
  for (const pattern of [EXPORTED_FUNCTION, EXPORTED_CONST]) {
    for (const match of content.matchAll(pattern)) found.add(match[1]!);
  }
  for (const match of content.matchAll(EXPORT_LIST)) {
    for (const item of match[1]!.split(',')) {
      const name = item
        .trim()
        .split(/\s+as\s+/)
        .pop()
        ?.trim();
      if (name && (HTTP_METHODS as readonly string[]).includes(name))
        found.add(name);
    }
  }
  return found;
}

/** The methods a route exports as the stub `notImplemented` (`export const GET = notImplemented;`): they answer 501 only */
export function notImplementedMethods(content: string): Set<string> {
  const stub = new RegExp(
    `^export\\s+const\\s+(${METHOD_NAME})\\s*=\\s*notImplemented\\s*;`,
    'gm'
  );
  return new Set([...content.matchAll(stub)].map(match => match[1]!));
}

/**
 * Build the operations of a single route file
 */
function buildPathMethods(
  apiPath: string,
  content: string
): Record<string, Operation> {
  const pathMethods: Record<string, Operation> = {};
  const exported = exportedMethods(content);
  const stubs = notImplementedMethods(content);

  for (const method of HTTP_METHODS) {
    if (!exported.has(method)) continue;

    const operation: Operation = {
      summary: `${method} ${apiPath}`,
      description: `Auto-generated documentation for ${method} ${apiPath}`,
      tags: [apiPath.split('/')[2] || 'default'],
      // A stub that always answers 501 has no success response (the 501 body is the only answer)
      responses: stubs.has(method)
        ? { '501': { description: 'Not implemented' } }
        : {
            '200': {
              description: 'Success',
              content: {
                'application/json': {
                  schema: { type: 'object' },
                },
              },
            },
          },
    };

    // Authentication: 401 unless the route is public; bearerAuth only when the route reads a Bearer credential,
    // and `security: []` otherwise so the operation does not inherit the document-wide bearerAuth default
    operation.security = [];
    if (
      !stubs.has(method) &&
      !content.includes('// @public') &&
      !apiPath.includes('/health') &&
      !apiPath.includes('/docs')
    ) {
      if (readsBearerCredential(content)) {
        operation.security = [{ bearerAuth: [] }];
      }
      operation.responses['401'] = {
        $ref: '#/components/responses/UnauthorizedError',
      };
    }

    // Check for validation errors
    if (
      content.includes('validateRequestBody') ||
      content.includes('z.object')
    ) {
      operation.responses['400'] = {
        $ref: '#/components/responses/ValidationError',
      };
    }

    // Check for request body (POST, PUT, PATCH)
    if (['POST', 'PUT', 'PATCH'].includes(method)) {
      if (content.includes('validateRequestBody') || READS_BODY.test(content)) {
        operation.requestBody = {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                description: 'Request body schema',
              },
            },
          },
        };
      }
    }

    // Check for query parameters
    if (
      content.includes('searchParams') ||
      content.includes('url.searchParams')
    ) {
      operation.parameters = operation.parameters || [];

      // Common query parameters
      const queryParams = [
        { name: 'limit', pattern: /limit/i },
        { name: 'offset', pattern: /offset/i },
        { name: 'page', pattern: /page/i },
        { name: 'sort', pattern: /sort/i },
        { name: 'filter', pattern: /filter/i },
        { name: 'search', pattern: /search/i },
        { name: 'status', pattern: /status/i },
        { name: 'type', pattern: /type/i },
        { name: 'startDate', pattern: /startDate/i },
        { name: 'endDate', pattern: /endDate/i },
      ];

      for (const param of queryParams) {
        if (param.pattern.test(content)) {
          operation.parameters.push({
            name: param.name,
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: `Filter by ${param.name}`,
          });
        }
      }
    }

    // Check for path parameters
    if (apiPath.includes('{')) {
      const paramMatches = apiPath.match(/{(\w+)}/g);
      if (paramMatches) {
        operation.parameters = operation.parameters || [];
        for (const match of paramMatches) {
          const paramName = match.slice(1, -1);
          operation.parameters.push({
            name: paramName,
            in: 'path',
            required: true,
            schema: { type: 'string' },
            description: `${paramName} parameter`,
          });
        }
      }
    }

    // Add server error response
    operation.responses['500'] = { $ref: '#/components/responses/ServerError' };

    pathMethods[method.toLowerCase()] = operation;
  }

  return pathMethods;
}

/**
 * Build the OpenAPI document from the route sources. Pure: it does not read or write a file and does not touch the
 * shared `openApiSpec` (it works on a copy), so a test can call it as often as it likes.
 */
export function buildOpenApiSpec(
  routes: RouteSource[],
  version: string
): OpenApiDocument {
  const spec: OpenApiDocument = structuredClone(openApiSpec);

  for (const route of routes) {
    const apiPath = extractApiPath(route.relativePath);
    const pathMethods = buildPathMethods(apiPath, route.content);
    if (Object.keys(pathMethods).length > 0) {
      spec.paths[apiPath] = { ...(spec.paths[apiPath] ?? {}), ...pathMethods };
    }
  }

  spec.info.version = version;

  // Sort paths alphabetically
  const sortedPaths: Record<string, unknown> = {};
  for (const key of Object.keys(spec.paths).sort()) {
    sortedPaths[key] = spec.paths[key];
  }
  spec.paths = sortedPaths;

  // Extract unique tags from paths
  const tags = new Set<string>();
  for (const pathObj of Object.values(spec.paths) as Array<
    Record<string, Partial<Operation>>
  >) {
    for (const operation of Object.values(pathObj)) {
      if (
        operation &&
        typeof operation === 'object' &&
        Array.isArray(operation.tags)
      ) {
        operation.tags.forEach(tag => tags.add(tag));
      }
    }
  }

  spec.tags = Array.from(tags)
    .sort()
    .map(tag => ({
      name: tag,
      description: `${tag.charAt(0).toUpperCase() + tag.slice(1)} operations`,
    }));

  return spec;
}

/**
 * Scan directory for route files
 */
async function scanDirectory(dir: string): Promise<string[]> {
  const files: string[] = [];

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        // Skip _lib and node_modules directories
        if (entry.name !== '_lib' && entry.name !== 'node_modules') {
          const subFiles = await scanDirectory(fullPath);
          files.push(...subFiles);
        }
      } else if (entry.name === 'route.ts') {
        files.push(fullPath);
      }
    }
  } catch (error) {
    logger.error(`Error scanning directory ${dir}:`, {
      error: (error as Error).message,
      dir,
    });
  }

  return files;
}

/**
 * Read the route files under `root` (the repository root) and build the document
 */
export async function generateOpenAPISpec(
  root: string = process.cwd()
): Promise<OpenApiDocument> {
  const apiDir = path.join(root, 'app/api');
  const routeFiles = await scanDirectory(apiDir);
  logger.debug(`Found ${routeFiles.length} route files`);

  const routes: RouteSource[] = [];
  for (const file of routeFiles) {
    try {
      routes.push({
        relativePath: path.relative(apiDir, file).split(path.sep).join('/'),
        content: await fs.readFile(file, 'utf-8'),
      });
    } catch (error) {
      logger.error(`Error processing ${file}:`, {
        error: (error as Error).message,
        filePath: file,
      });
    }
  }

  const packageJson = JSON.parse(
    await fs.readFile(path.join(root, 'package.json'), 'utf-8')
  );
  return buildOpenApiSpec(routes, packageJson.version || '1.0.0');
}

/** The committed file, and the text it is written as (the test compares the parsed JSON, not this text). */
export const GENERATED_SPEC_PATH = 'app/api/docs/openapi.generated.json';

async function writeGeneratedSpec(): Promise<void> {
  const spec = await generateOpenAPISpec();
  const outputPath = path.join(process.cwd(), GENERATED_SPEC_PATH);
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, `${JSON.stringify(spec, null, 2)}\n`, 'utf-8');

  logger.debug(`OpenAPI spec generated at: ${outputPath}`);
  logger.debug(`Endpoints: ${Object.keys(spec.paths).length}`);
  logger.debug(`Tags: ${spec.tags?.length || 0}`);
}

// Run if called directly (a vitest import has no `require.main === module`)
if (typeof require !== 'undefined' && require.main === module) {
  writeGeneratedSpec()
    .then(() => process.exit(0))
    .catch(error => {
      logger.error('Failed to generate OpenAPI spec:', {
        error: (error as Error).message,
      });
      process.exit(1);
    });
}

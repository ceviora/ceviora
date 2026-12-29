import { logger } from '@/app/lib/monitoring/logger';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import {
  authFailureResponse,
  resolutionFailureStatus,
  resolveRequestUser,
} from '@/app/api/_lib/auth/request-auth';
import {
  hasPermission,
  getRolePermissions,
  type Permission,
} from './permissions';
import { AuditService } from '../services/audit';
import { getClientIp } from '@/lib/client-ip';
import type { Prisma } from '@/lib/generated/prisma/client';

export interface AuthUser {
  id: string;
  email: string;
  role: string;
  permissions: string[];
}

/**
 * What the permissions of a user are computed from: the direct permissions still in force at `now`. Built per request:
 * a constant would fix `now` at import time and keep a direct permission that expired after the process started.
 */
const userPermissionInclude = (now: Date) =>
  ({
    userPermissions: {
      where: {
        granted: true,
        OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
      },
      include: {
        permission: true,
      },
    },
  }) satisfies Prisma.UserInclude;

/**
 * Combine role permissions and direct user permissions of a user loaded with `userPermissionInclude`. A team role is
 * not a global permission (SEC-6): what a member may do in a team is decided by each route from the membership of the
 * path's team, and the user attached to the request carries no team memberships.
 * Direct permissions only add: the query reads the granted rows alone, so a `granted=false` row revokes nothing. To
 * support revoking, drop `granted: true` from the query and subtract those rows here.
 */
function computePermissions(user: {
  role: string;
  userPermissions: Array<{
    granted: boolean;
    permission: { resource: string; action: string };
  }>;
}): string[] {
  const permissions = new Set<string>();

  // Add role-based permissions
  const rolePerms = getRolePermissions(user.role as any);
  rolePerms.forEach(perm => permissions.add(perm));

  // Add direct user permissions
  user.userPermissions.forEach(up => {
    // Kept although the query reads granted rows only: a looser query must not turn a denied row into a grant
    if (up.granted)
      permissions.add(`${up.permission.resource}:${up.permission.action}`);
  });

  return Array.from(permissions);
}

/**
 * RBAC middleware for API routes
 * Checks if user has required permissions for the resource
 */
export async function withRBAC(
  request: NextRequest,
  requiredPermissions?: Permission | Permission[],
  options?: {
    allowSelf?: boolean;
    userIdParam?: string;
  }
) {
  try {
    // The one place that resolves a user (request-auth.ts): Bearer header or the dashboard's `access_token` cookie
    // (a cookie on a cross-origin state-changing request is rejected: 403) -> claims -> user in the database (not
    // deleted, not locked) -> database role. A failed user lookup is 503, not 401.
    const resolution = await resolveRequestUser(request);
    if (resolution.ok === false) {
      return authFailureResponse(resolutionFailureStatus(resolution.reason));
    }

    // Permissions of the resolved user, in one query (the user itself was checked by resolveRequestUser: 2 queries
    // per request in all)
    const user = await prisma.user.findUnique({
      where: { id: resolution.user.id },
      include: userPermissionInclude(new Date()),
    });

    if (!user) {
      return authFailureResponse(401);
    }

    const userPermissions = computePermissions(user);

    // Check if user has required permissions
    if (requiredPermissions) {
      const hasRequiredPermission = hasPermission(
        userPermissions,
        requiredPermissions
      );

      if (!hasRequiredPermission) {
        // Check if user can access their own resource
        if (options?.allowSelf && options.userIdParam) {
          const targetUserId = request.nextUrl.searchParams.get(
            options.userIdParam
          );
          if (targetUserId !== user.id) {
            await AuditService.log({
              userId: user.id,
              action: 'PERMISSION_DENIED',
              resource: request.nextUrl.pathname,
              details: {
                requiredPermissions,
                userPermissions: userPermissions.slice(0, 10), // Log first 10 for brevity
              },
              ipAddress: getClientIp(request),
              userAgent: request.headers.get('user-agent') ?? undefined,
            });

            return NextResponse.json(
              { error: 'Insufficient permissions' },
              { status: 403 }
            );
          }
        } else {
          await AuditService.log({
            userId: user.id,
            action: 'PERMISSION_DENIED',
            resource: request.nextUrl.pathname,
            details: { requiredPermissions },
            ipAddress: getClientIp(request),
            userAgent: request.headers.get('user-agent') ?? undefined,
          });

          return NextResponse.json(
            { error: 'Insufficient permissions' },
            { status: 403 }
          );
        }
      }
    }

    // Attach user info to request for downstream use
    (request as any).user = {
      id: user.id,
      email: user.email,
      role: user.role,
      permissions: userPermissions,
    } as AuthUser;

    return null; // Continue to the actual handler
  } catch (error) {
    // Not an answer about the user (database or audit store failed): fail closed with 503, not 401
    logger.error('RBAC middleware error:', error);
    return authFailureResponse(503);
  }
}

/**
 * Create an RBAC-protected API route handler
 */
export function createProtectedHandler(
  handler: (req: NextRequest, context: any) => Promise<NextResponse>,
  permissions?: Permission | Permission[],
  options?: Parameters<typeof withRBAC>[2]
) {
  return async (req: NextRequest, context: any) => {
    const rbacResponse = await withRBAC(req, permissions, options);
    if (rbacResponse) {
      return rbacResponse;
    }
    return handler(req, context);
  };
}

import { prisma } from '@/app/lib/prisma';
import type { Prisma } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import {
  isString,
  isObject,
  safeExecute,
  safeAsyncExecute,
  safeGet,
  getErrorMessage,
} from '../type-utils';

export interface AuditLogEntry {
  userId?: string;
  action: string;
  resource: string;
  resourceId?: string;
  details?: any;
  ipAddress?: string;
  userAgent?: string;
}

export class AuditService {
  /**
   * Log an audit entry - Template B Enhanced
   */
  static async log(entry: AuditLogEntry): Promise<void> {
    await safeAsyncExecute(
      async () => {
        // Type-safe input validation
        if (!isObject(entry)) {
          logger.warn('Invalid audit entry format - entry must be an object');
          return;
        }

        const action = safeGet<string>(entry, 'action');
        const resource = safeGet<string>(entry, 'resource');

        if (!isString(action) || !isString(resource)) {
          logger.warn('Invalid audit entry - action and resource are required');
          return;
        }

        const userId = safeGet<string>(entry, 'userId');
        const resourceId = safeGet<string>(entry, 'resourceId');
        const details = safeGet<unknown>(entry, 'details');
        const ipAddress = safeGet<string>(entry, 'ipAddress');
        const userAgent = safeGet<string>(entry, 'userAgent');

        // Safe JSON serialization for details
        const safeDetails = details
          ? safeExecute(
              () => JSON.parse(JSON.stringify(details)),
              undefined,
              error => {
                logger.warn(
                  'Failed to serialize audit details:',
                  getErrorMessage(error)
                );
                return {
                  error: 'Failed to serialize details',
                  originalType: typeof details,
                };
              }
            )
          : undefined;

        await prisma.auditLog.create({
          data: {
            userId,
            action,
            resource,
            resourceId,
            details: safeDetails,
            ipAddress,
            userAgent,
          },
        });
      },
      undefined,
      error => {
        logger.error('Failed to create audit log:', getErrorMessage(error));
        // Don't throw - audit logging should not break the application
      }
    );
  }

  /**
   * Log a successful authentication
   */
  static async logAuthentication(
    userId: string,
    success: boolean,
    details?: any,
    ipAddress?: string,
    userAgent?: string
  ): Promise<void> {
    await this.log({
      userId,
      action: success ? 'LOGIN_SUCCESS' : 'LOGIN_FAILED',
      resource: 'authentication',
      details,
      ipAddress,
      userAgent,
    });
  }

  /**
   * Log a permission check
   */
  static async logPermissionCheck(
    userId: string,
    resource: string,
    granted: boolean,
    requiredPermissions: string[],
    ipAddress?: string
  ): Promise<void> {
    await this.log({
      userId,
      action: granted ? 'PERMISSION_GRANTED' : 'PERMISSION_DENIED',
      resource,
      details: { requiredPermissions },
      ipAddress,
    });
  }

  /**
   * Log data access
   */
  static async logDataAccess(
    userId: string,
    resource: string,
    resourceId: string,
    action: 'VIEW' | 'CREATE' | 'UPDATE' | 'DELETE',
    details?: any,
    ipAddress?: string
  ): Promise<void> {
    await this.log({
      userId,
      action: `DATA_${action}`,
      resource,
      resourceId,
      details,
      ipAddress,
    });
  }

  /**
   * Log security events
   */
  static async logSecurityEvent(
    event: 'PASSWORD_CHANGED' | 'SESSION_REVOKED',
    userId: string,
    details?: any,
    ipAddress?: string
  ): Promise<void> {
    await this.log({
      userId,
      action: event,
      resource: 'security',
      details,
      ipAddress,
    });
  }

  /**
   * Log team events
   */
  static async logTeamEvent(
    event:
      | 'TEAM_CREATED'
      | 'TEAM_UPDATED'
      | 'TEAM_DELETED'
      | 'MEMBER_ADDED'
      | 'MEMBER_REMOVED'
      | 'MEMBER_ROLE_CHANGED'
      | 'INVITATION_SENT'
      | 'INVITATION_CANCELLED',
    userId: string,
    teamId: string,
    details?: any,
    ipAddress?: string
  ): Promise<void> {
    await this.log({
      userId,
      action: event,
      resource: 'team',
      resourceId: teamId,
      details,
      ipAddress,
    });
  }

  /**
   * Query audit logs
   */
  static async query(filters: {
    userId?: string;
    action?: string;
    resource?: string;
    resourceId?: string;
    startDate?: Date;
    endDate?: Date;
    limit?: number;
    offset?: number;
  }): Promise<{
    logs: any[];
    total: number;
  }> {
    const where: Prisma.AuditLogWhereInput = {};

    if (filters.userId) where.userId = filters.userId;
    if (filters.action) where.action = filters.action;
    if (filters.resource) where.resource = filters.resource;
    if (filters.resourceId) where.resourceId = filters.resourceId;

    if (filters.startDate || filters.endDate) {
      where.createdAt = {};
      if (filters.startDate) where.createdAt.gte = filters.startDate;
      if (filters.endDate) where.createdAt.lte = filters.endDate;
    }

    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              email: true,
              name: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: filters.limit || 100,
        skip: filters.offset || 0,
      }),
      prisma.auditLog.count({ where }),
    ]);

    return { logs, total };
  }

  /**
   * Get user activity summary
   */
  static async getUserActivitySummary(
    userId: string,
    days: number = 30
  ): Promise<{
    totalActions: number;
    actionsByType: Record<string, number>;
    recentActivity: any[];
  }> {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    const logs = await prisma.auditLog.findMany({
      where: {
        userId,
        createdAt: { gte: startDate },
      },
      orderBy: { createdAt: 'desc' },
    });

    const actionsByType: Record<string, number> = {};
    logs.forEach(log => {
      actionsByType[log.action] = (actionsByType[log.action] || 0) + 1;
    });

    return {
      totalActions: logs.length,
      actionsByType,
      recentActivity: logs.slice(0, 10),
    };
  }
}

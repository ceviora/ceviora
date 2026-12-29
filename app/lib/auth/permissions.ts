/**
 * Permission definitions for RBAC system
 * Each permission follows the format: RESOURCE_ACTION
 */

export const PERMISSIONS = {
  // Team permissions
  TEAM_VIEW: 'team:view',
  TEAM_CREATE: 'team:create',
  TEAM_UPDATE: 'team:update',
  TEAM_DELETE: 'team:delete',
  TEAM_INVITE: 'team:invite',
  TEAM_MANAGE_MEMBERS: 'team:manage_members',

  // User permissions
  USER_VIEW: 'user:view',
  USER_UPDATE: 'user:update',
  USER_DELETE: 'user:delete',
  USER_MANAGE: 'user:manage',
  USER_IMPERSONATE: 'user:impersonate',

  // Notification permissions
  NOTIFICATION_VIEW: 'notification:view',
  NOTIFICATION_MANAGE: 'notification:manage',

  // System permissions
  SYSTEM_VIEW_METRICS: 'system:view_metrics',
  SYSTEM_VIEW_LOGS: 'system:view_logs',
  SYSTEM_MANAGE: 'system:manage',
  SYSTEM_VIEW_AUDIT: 'system:view_audit',

  // Security news permissions
  NEWS_VIEW: 'news:view',
  NEWS_MANAGE_SOURCES: 'news:manage_sources',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

/**
 * Role-based permission mappings
 * Defines default permissions for each role
 */
export const ROLE_PERMISSIONS = {
  SUPER_ADMIN: Object.values(PERMISSIONS),

  ADMIN: [
    // Team management
    PERMISSIONS.TEAM_VIEW,
    PERMISSIONS.TEAM_CREATE,
    PERMISSIONS.TEAM_UPDATE,
    PERMISSIONS.TEAM_INVITE,
    PERMISSIONS.TEAM_MANAGE_MEMBERS,

    // User management (limited)
    PERMISSIONS.USER_VIEW,
    PERMISSIONS.USER_UPDATE,

    // Notifications
    PERMISSIONS.NOTIFICATION_VIEW,
    PERMISSIONS.NOTIFICATION_MANAGE,

    // System (limited)
    PERMISSIONS.SYSTEM_VIEW_METRICS,
    PERMISSIONS.SYSTEM_VIEW_LOGS,
    PERMISSIONS.SYSTEM_VIEW_AUDIT,

    // News
    PERMISSIONS.NEWS_VIEW,
    PERMISSIONS.NEWS_MANAGE_SOURCES,
  ],

  USER: [
    // Team (view only)
    PERMISSIONS.TEAM_VIEW,

    // Own user management
    PERMISSIONS.USER_VIEW,
    PERMISSIONS.USER_UPDATE,

    // Notifications (own)
    PERMISSIONS.NOTIFICATION_VIEW,
    PERMISSIONS.NOTIFICATION_MANAGE,

    // News
    PERMISSIONS.NEWS_VIEW,
  ],
} as const;

/**
 * The permissions each team role stands for. No production code reads this since a team role stopped being a global
 * permission (SEC-6): what a member may do in a team is decided by each route from the membership of the path's team.
 * It is kept as the definition of the "team-only" permissions (a team role lists them, the USER role does not), which
 * routes may not pass to the RBAC middleware. The test that reads it:
 * tests/unit/security/team-routes-membership-inventory.test.ts
 */
export const TEAM_ROLE_PERMISSIONS = {
  OWNER: [
    PERMISSIONS.TEAM_VIEW,
    PERMISSIONS.TEAM_UPDATE,
    PERMISSIONS.TEAM_DELETE,
    PERMISSIONS.TEAM_INVITE,
    PERMISSIONS.TEAM_MANAGE_MEMBERS,
  ],

  ADMIN: [
    PERMISSIONS.TEAM_VIEW,
    PERMISSIONS.TEAM_UPDATE,
    PERMISSIONS.TEAM_INVITE,
    PERMISSIONS.TEAM_MANAGE_MEMBERS,
  ],

  MEMBER: [PERMISSIONS.TEAM_VIEW],

  VIEWER: [PERMISSIONS.TEAM_VIEW],
} as const;

/**
 * Check if a user has a specific permission
 */
export function hasPermission(
  userPermissions: string[],
  requiredPermission: string | string[]
): boolean {
  const required = Array.isArray(requiredPermission)
    ? requiredPermission
    : [requiredPermission];

  return required.some(perm => userPermissions.includes(perm));
}

/**
 * Get permissions for a user role
 */
export function getRolePermissions(
  role: keyof typeof ROLE_PERMISSIONS
): readonly string[] {
  return ROLE_PERMISSIONS[role] || [];
}

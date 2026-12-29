/**
 * Role checks shared by the API routes and the custom server (server.ts, Socket.IO handlers).
 *
 * Keep this module free of Next.js imports: request-auth.ts imports `next/headers`, and loading that in
 * dist/server.js before Next.js has started fails with "AsyncLocalStorage accessed in runtime where it is not
 * available" (scripts/build-server.mjs rejects such a bundle).
 */

/** The roles of the database enum (UserRole), lowest first. The role of a user is always one of these. */
const ROLE_RANK: Record<string, number> = { USER: 0, ADMIN: 1, SUPER_ADMIN: 2 };

/**
 * The one role check. A role satisfies `required` when it ranks at least as high as the lowest role in the list that
 * exists in the enum (USER < ADMIN < SUPER_ADMIN), so `['ADMIN']` also admits SUPER_ADMIN. Names that are not in the
 * enum (ANALYST, 'admin') are ignored; a list with none left admits nobody (fail closed). An empty list admits any
 * user. The comparison is case-sensitive: the database stores upper case.
 */
export function hasRequiredRole(userRole: string | null | undefined, required: readonly string[]): boolean {
  if (required.length === 0) return true;
  const own = userRole ? ROLE_RANK[userRole] : undefined;
  if (own === undefined) return false;
  const ranks = required.map(r => ROLE_RANK[r]).filter((r): r is number => r !== undefined);
  return ranks.length > 0 && own >= Math.min(...ranks);
}

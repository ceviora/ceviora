/**
 * A team that can take members in: not deleted and not stopped. Both fields are required, so a caller that forgets to
 * select one of them fails the type check instead of reading the team as live (SEC-6). The column is a non-null
 * Boolean, so the runtime test `!== false` reads every database row the same as `=== true`.
 */
export function isLiveTeam(team: {
  isActive: boolean;
  deletedAt: Date | null;
}): boolean {
  return !team.deletedAt && team.isActive !== false;
}

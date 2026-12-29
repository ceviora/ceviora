/**
 * Invitations one person may send: 20 an hour, counted per inviting user (not per team and not per address) under one
 * counter, before the body is read. A new invitation and a resend share it: both send a mail to an address. A request
 * that is refused for any reason counts as much as one that sends a mail, so the 400 for an address with no account (a
 * different answer from the 201) cannot be asked for without a limit. The limiter acts when UNIFIED_RATE_LIMITING is
 * on. SUPER_ADMIN is counted in the ADMIN allowance; a caller the limiter cannot identify is counted per address under
 * the `anonymous` allowance.
 */
export const INVITE_LIMITS = {
  customLimits: {
    windowMs: 60 * 60_000,
    maxRequests: { ADMIN: 20, USER: 20, anonymous: 20 },
    message: 'Too many invitations',
    priority: 'high' as const,
  },
  keyPath: '/api/teams/:teamId/members#invite',
};

/**
 * The refusals of an invitation that the service and the route share (the route maps each to a status and the screen to
 * a text: app/dashboard/settings/team/model.ts). No imports: the settings screen reads this module, so it must not pull
 * zod or server code into the browser bundle. The `code` is what a client can switch on.
 */
export const INVITATION_MAIL_FAILED = 'Invitation e-mail could not be sent';
export const INVITATION_MAIL_NOT_CONFIGURED =
  'Invitation e-mail is not configured';
export const INVITATION_NO_ACCOUNT = 'No account exists for this email address';
export const INVITATION_CREATE_FAILED = 'Failed to create invitation';

/** The team of the invitation does not exist, is deleted or stopped (a 404 for the caller) */
export const TEAM_NOT_FOUND = 'Team not found';

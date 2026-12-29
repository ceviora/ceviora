/**
 * ADR-0031: the closed vocabulary of failure codes of a test send, in one place (no node imports: the server's
 * classifier, the settings screen and its messages all derive from it).
 */

/** The person's own settings are the problem: HTTP 400 */
export const CONFIG_FAILURE_CODES = [
  'CHANNEL_NOT_ENABLED',
  'DESTINATION_MISSING',
  'CHANNEL_NOT_SUPPORTED',
  'WEBHOOK_URL_IS_SLACK',
  'TEST_EMAIL_NOT_VERIFIED',
  'TEST_EMAIL_OWN_ADDRESS_ONLY',
] as const;

/** The destination refused, limited or did not answer: HTTP 422, so that it is not counted as our own 5xx */
export const DESTINATION_FAILURE_CODES = [
  'DESTINATION_NOT_ALLOWED',
  'DESTINATION_REJECTED',
  'DESTINATION_RATE_LIMITED',
  'DESTINATION_UNAVAILABLE',
] as const;

export type ConfigFailureCode = (typeof CONFIG_FAILURE_CODES)[number];
export type DestinationFailureCode = (typeof DESTINATION_FAILURE_CODES)[number];
export type SendFailureCode =
  ConfigFailureCode | DestinationFailureCode | 'UNKNOWN';

/** The issue message of a webhook URL on Slack's Incoming Webhook host (a save is refused with it) */
export const WEBHOOK_URL_IS_SLACK: ConfigFailureCode = 'WEBHOOK_URL_IS_SLACK';

/**
 * The codes the screen has a sentence for under `testFailures`. TEST_EMAIL_OWN_ADDRESS_ONLY has its own sentence
 * (`testEmailOwnOnly`): a test mail now always goes to the account address, so no current server sends it.
 */
export const TEST_FAILURE_CODES = [
  ...CONFIG_FAILURE_CODES.filter(c => c !== 'TEST_EMAIL_OWN_ADDRESS_ONLY'),
  ...DESTINATION_FAILURE_CODES,
] as const;
export type TestFailureCode = Exclude<
  ConfigFailureCode | DestinationFailureCode,
  'TEST_EMAIL_OWN_ADDRESS_ONLY'
>;

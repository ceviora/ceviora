import { SendConfigError } from '@/app/lib/notifications/send-failure';

/**
 * A test notification goes to the account's own destination. There is no confirmation of another address yet, so an
 * email test to any saved address other than the account's own would let a person send mail to a stranger.
 */
export class TestRecipientNotAllowedError extends SendConfigError {
  constructor(
    code:
      | 'TEST_EMAIL_OWN_ADDRESS_ONLY'
      | 'TEST_EMAIL_NOT_VERIFIED' = 'TEST_EMAIL_OWN_ADDRESS_ONLY'
  ) {
    super(code);
    this.name = 'TestRecipientNotAllowedError';
  }
}

/** The account address is not verified: like the product's own mail, a test mail goes only to a verified address */
export class TestEmailNotVerifiedError extends TestRecipientNotAllowedError {
  constructor() {
    super('TEST_EMAIL_NOT_VERIFIED');
    this.name = 'TestEmailNotVerifiedError';
  }
}

/**
 * The recipient to send a test to. For email it is checked against the account address and the account address is
 * what is returned (the value that was checked is the value that is sent); a value that is not a string is refused.
 * Other channels pass through. A test mail now always goes to the account address, so this refusal is not reached
 * from the service; it stays as a second layer, so that no future caller can send a test mail to another address.
 */
export function checkTestRecipient(
  channel: string,
  recipient: unknown,
  accountEmail: string
): string {
  if (channel !== 'EMAIL') return recipient as string;
  if (
    typeof recipient !== 'string' ||
    recipient.trim().toLowerCase() !== accountEmail.trim().toLowerCase()
  )
    throw new TestRecipientNotAllowedError();
  return accountEmail;
}

/**
 * Where a test of a channel goes. E-mail always goes to the account address (a saved `settings.email` is never read:
 * there is no confirmation of another address). Slack and webhook use the saved URL. SMS and in-app have no
 * destination: a test of either is refused before a recipient is chosen (`service.ts`, CHANNEL_NOT_SUPPORTED), and
 * there is no in-app test send.
 */
export function getTestRecipient(
  setting: { channel: string; settings: unknown },
  user: { id: string; email: string }
): string {
  const settings = (setting.settings ?? {}) as Record<string, unknown>;
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  switch (setting.channel) {
    case 'EMAIL':
      return user.email;
    case 'SLACK':
      return text(settings['webhookUrl']);
    case 'WEBHOOK':
      return text(settings['url']);
    default:
      return '';
  }
}

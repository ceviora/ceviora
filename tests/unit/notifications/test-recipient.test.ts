import { describe, expect, it } from 'vitest';
import {
  TestRecipientNotAllowedError,
  checkTestRecipient,
} from '@/app/api/_lib/notifications/test-recipient';

describe('checkTestRecipient', () => {
  it.each(['me@example.com', ' ME@Example.com '])(
    'the account address (%j) is accepted, and the account address is what is returned',
    recipient => {
      expect(checkTestRecipient('EMAIL', recipient, 'Me@Example.com')).toBe(
        'Me@Example.com'
      );
    }
  );

  it.each([
    'victim@example.org',
    'me@example.com.evil.test',
    '',
    null,
    undefined,
    42,
    ['me@example.com'],
    { toString: () => 'me@example.com' },
  ])('refuses %j (fail-closed)', recipient => {
    expect(() =>
      checkTestRecipient('EMAIL', recipient, 'me@example.com')
    ).toThrow(TestRecipientNotAllowedError);
  });

  it('other channels pass through', () => {
    expect(checkTestRecipient('SLACK', 'x', 'me@example.com')).toBe('x');
  });
});

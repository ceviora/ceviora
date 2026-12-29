/** The rule for what a delivery log keeps as the recipient, on every channel */
import { describe, expect, it } from 'vitest';
import {
  SECRET_KEYS,
  loggedRecipient,
  maskDestination,
} from '@/app/lib/notifications/preference-redact';

const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXX';
const HOOK = 'https://hooks.example.com/notify/abcdef123456';

describe('loggedRecipient', () => {
  it.each(Object.keys(SECRET_KEYS))(
    'a %s destination is kept only in its masked form',
    channel => {
      for (const value of [SLACK, HOOK]) {
        const kept = loggedRecipient(channel, value);
        expect(kept).toBe(maskDestination(value));
        expect(kept).not.toContain('T000/B000');
        expect(kept).not.toContain('abcdef12');
      }
    }
  );

  it('covers exactly the channels whose destination is a secret', () => {
    expect(Object.keys(SECRET_KEYS).sort()).toEqual(['SLACK', 'WEBHOOK']);
  });

  it.each([
    ['EMAIL', 'me@example.com'],
    ['SMS', '+810000000000'],
    ['IN_APP', 'u1'],
  ])('a %s recipient is kept as it is', (channel, value) => {
    expect(loggedRecipient(channel, value)).toBe(value);
  });

  it('a name from the object prototype is masked (fail closed), never kept in full', () => {
    for (const channel of ['toString', 'constructor'])
      expect(loggedRecipient(channel, SLACK)).toBe(maskDestination(SLACK));
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an array holding the URL', [SLACK]],
    ['an object', { url: SLACK }],
    ['a number', 1234567],
  ])(
    'a secret channel given %s (not a string) logs nothing of it and does not throw',
    (_name, value) => {
      for (const channel of Object.keys(SECRET_KEYS)) {
        const kept = loggedRecipient(channel, value as unknown as string);
        expect(kept).toBe('…');
        expect(kept).not.toContain('T000');
        expect(kept).not.toContain('hooks.slack.com');
      }
    }
  );
});

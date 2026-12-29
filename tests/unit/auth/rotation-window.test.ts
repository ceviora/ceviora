import { describe, it, expect } from 'vitest';
import {
  PREVIOUS_SECRET_MAX_WINDOW_MS,
  previousSecretIfWithinWindow,
} from '@/app/api/_lib/auth/rotation-window';

const NOW = new Date('2026-12-01T00:00:00Z');
const CURRENT = 'a'.repeat(64);
const PREVIOUS = 'b'.repeat(64);
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

describe('previousSecretIfWithinWindow', () => {
  it('returns the previous secret inside the window', () => {
    expect(previousSecretIfWithinWindow(PREVIOUS, CURRENT, at(1000), NOW)).toBe(
      PREVIOUS
    );
    expect(
      previousSecretIfWithinWindow(
        PREVIOUS,
        CURRENT,
        at(PREVIOUS_SECRET_MAX_WINDOW_MS),
        NOW
      )
    ).toBe(PREVIOUS);
  });

  it('drops it when the date is missing, invalid, now, past or beyond 7 days', () => {
    for (const raw of [
      undefined,
      '',
      'x',
      at(0),
      at(-1000),
      at(PREVIOUS_SECRET_MAX_WINDOW_MS + 1),
    ]) {
      expect(previousSecretIfWithinWindow(PREVIOUS, CURRENT, raw, NOW)).toBe(
        ''
      );
    }
  });

  it('drops a short, empty or current-equal previous secret', () => {
    for (const p of [undefined, '', 'short', CURRENT]) {
      expect(previousSecretIfWithinWindow(p, CURRENT, at(1000), NOW)).toBe('');
    }
  });
});

'use client';
import { flushSync } from 'react-dom';

/**
 * Replace the pressed control (a "Change" button by its URL field, a "Keep" button's field by the "Change" button) and
 * move the focus to the replacement in the same event (WCAG 2.4.3: otherwise the focus drops to <body> with the
 * pressed control).
 *
 * The update is rendered synchronously (`flushSync`), so the replacement is in the page when this returns and is
 * focused at once. There is no request left for a later effect to take: an effect that runs after every commit can run
 * before the swap is rendered (under load, the passive effects of an earlier render are still pending when the click
 * arrives, and React runs them first), and then focused the control that was about to go, or kept a request that a
 * later, unrelated render could take. Call it from an event handler only (not while rendering).
 */
export function swapAndFocus(id: string, update: () => void): void {
  flushSync(update);
  document.getElementById(id)?.focus();
}

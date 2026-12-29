/**
 * swapAndFocus (the "Change" / "Keep" swap of the notification destinations): the replacement is rendered in the same
 * event and focused, in both directions, and nothing is left for a later render to take. The old version left the
 * focus to an effect that ran after every commit; an effect of an earlier render that was still pending when the click
 * arrived ran first and focused the control that was about to go, so the focus fell to <body> (a flaky wcag-sweep-3
 * case in the gate). #fix/notify-swap-focus CRO-1 / CRO-2.
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { swapAndFocus } from '@/app/lib/a11y/focus-after-swap';

function Harness({ onCommit }: { onCommit?: () => void }) {
  const [editing, setEditing] = useState(false);
  const [, setTick] = useState(0);
  // An effect that runs after every commit, like the one that took the focus request in the old version
  useEffect(() => {
    onCommit?.();
  });
  return (
    <div>
      {editing ? (
        <div>
          <input id="dest" aria-label="URL" />
          <button
            type="button"
            onClick={() => swapAndFocus('dest', () => setEditing(false))}
          >
            Keep
          </button>
        </div>
      ) : (
        <button
          type="button"
          id="dest"
          onClick={() => swapAndFocus('dest', () => setEditing(true))}
        >
          Change
        </button>
      )}
      <button type="button" onClick={() => setTick(n => n + 1)}>
        other
      </button>
    </div>
  );
}

describe('swapAndFocus', () => {
  it('Change: the URL field replaces the button and has the focus when the handler returns', () => {
    render(<Harness />);
    const change = screen.getByRole('button', { name: 'Change' });
    change.focus();
    fireEvent.click(change);

    expect(document.activeElement).toBe(
      screen.getByRole('textbox', { name: 'URL' })
    );
  });

  it('Keep: the Change button replaces the field (the id named the field when pressed) and has the focus', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    const keep = screen.getByRole('button', { name: 'Keep' });
    keep.focus();
    fireEvent.click(keep);

    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Change' })
    );
  });

  it('an effect that runs after every commit does not take the focus, and a later render does not move it', () => {
    let commits = 0;
    render(<Harness onCommit={() => (commits += 1)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    expect(commits).toBeGreaterThan(1);
    const field = screen.getByRole('textbox', { name: 'URL' });
    expect(document.activeElement).toBe(field);

    const other = screen.getByRole('button', { name: 'other' });
    other.focus();
    fireEvent.click(other);
    expect(document.activeElement).toBe(other);
  });
});

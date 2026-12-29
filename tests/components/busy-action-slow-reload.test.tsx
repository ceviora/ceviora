/**
 * The focus watch after Retry outlasts a slow reload (WCAG 2.4.3). Retry swaps the error box
 * for a loading state and the focus drops to the page; the page's heading is built again only when the data comes. The
 * watch used to stop after 5 seconds, so a reload that took longer left the focus on the page. It now goes on while a
 * loading state (`aria-busy="true"`) is on the page, up to a cap, and stops at 5 seconds as before when nothing loads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchFocusLoss } from '@/app/lib/a11y/busy-action';

function el(html: string): HTMLElement {
  const box = document.createElement('div');
  box.innerHTML = html;
  const node = box.firstElementChild as HTMLElement;
  document.body.appendChild(node);
  return node;
}

describe('watchFocusLoss and a slow reload', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('gives the focus to the heading that is built after a reload longer than 5 seconds', async () => {
    const retry = el('<button type="button">Retry</button>');
    retry.focus();
    let heading: HTMLElement | null = null;
    const stop = watchFocusLoss(null, () => heading);
    // Retry: the error box goes, a loading state comes, the focus drops to the page
    retry.remove();
    const loading = el('<div role="status" aria-busy="true">Loading</div>');
    await vi.advanceTimersByTimeAsync(8000);
    expect(document.activeElement).toBe(document.body);
    // The data comes after 8 seconds: the loading state goes and the heading is built
    loading.remove();
    heading = el('<h1 tabindex="-1">Project</h1>');
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(heading);
    stop();
  });

  it('stops at 5 seconds as before when nothing is loading', async () => {
    const retry = el('<button type="button">Retry</button>');
    retry.focus();
    let heading: HTMLElement | null = null;
    watchFocusLoss(null, () => heading);
    retry.remove();
    await vi.advanceTimersByTimeAsync(6000);
    heading = el('<h1 tabindex="-1">Project</h1>');
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(document.body);
  });

  it('stops at the cap even when the loading state never goes', async () => {
    const retry = el('<button type="button">Retry</button>');
    retry.focus();
    let heading: HTMLElement | null = null;
    watchFocusLoss(null, () => heading);
    retry.remove();
    el('<div role="status" aria-busy="true">Loading</div>');
    await vi.advanceTimersByTimeAsync(31000);
    heading = el('<h1 tabindex="-1">Project</h1>');
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(document.body);
  });

  it('is still watching just before the cap (a reload of 29.5 seconds gives the focus to the heading)', async () => {
    const retry = el('<button type="button">Retry</button>');
    retry.focus();
    let heading: HTMLElement | null = null;
    const stop = watchFocusLoss(null, () => heading);
    retry.remove();
    const loading = el('<div role="status" aria-busy="true">Loading</div>');
    await vi.advanceTimersByTimeAsync(29500);
    loading.remove();
    heading = el('<h1 tabindex="-1">Project</h1>');
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(heading);
    stop();
  });

  it('stops at the cap even when the clock is set back during the watch (the cap counts polls, not the clock)', async () => {
    const retry = el('<button type="button">Retry</button>');
    retry.focus();
    let heading: HTMLElement | null = null;
    watchFocusLoss(null, () => heading);
    retry.remove();
    el('<div role="status" aria-busy="true">Loading</div>');
    await vi.advanceTimersByTimeAsync(10000);
    vi.setSystemTime(Date.now() - 60_000);
    await vi.advanceTimersByTimeAsync(21000);
    heading = el('<h1 tabindex="-1">Project</h1>');
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(document.body);
  });

  // The person moves on during the extended watch: by a focus change, a key or a click. Then the control they went to is
  // removed too (so the focus is lost again): a watch that still ran would give it to the heading; an ended one does not.
  for (const [how, act] of [
    ['a focus change', (other: HTMLElement) => other.focus()],
    [
      'a key',
      // (an event only: the focus stays lost, so only the key ends the watch)
      () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' })),
    ],
    ['a click', () => document.dispatchEvent(new Event('pointerdown'))],
  ] as const)
    it(`ends when the person moves on during a slow reload (${how})`, async () => {
      const retry = el('<button type="button">Retry</button>');
      retry.focus();
      let heading: HTMLElement | null = null;
      watchFocusLoss(null, () => heading);
      retry.remove();
      const loading = el('<div role="status" aria-busy="true">Loading</div>');
      await vi.advanceTimersByTimeAsync(6000);
      const other = el('<button type="button">Other</button>');
      act(other);
      await vi.advanceTimersByTimeAsync(1000);
      other.remove();
      loading.remove();
      heading = el('<h1 tabindex="-1">Project</h1>');
      await vi.advanceTimersByTimeAsync(0);
      expect(document.activeElement).toBe(document.body);
    });
});

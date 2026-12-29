'use client';

import { useEffect } from 'react';

/** Below lg the dashboard has a fixed tab bar at the bottom (and the sticky top bar) */
const NARROW = '(max-width: 1023.98px)';

/**
 * Keeps the focused element clear of the bars that stay on screen below lg (WCAG 2.4.11; 2.4.12 for the whole of it).
 *
 * `scroll-padding` on the root keeps a focused element clear of the bars when the browser scrolls it into view, but
 * Firefox does not always honour it for the scroll that follows a focus move (Tab), and the lower part of the control
 * stays under the tab bar. After the browser's own scroll, a focused element that is still under a bar is scrolled
 * with `scrollIntoView({ block: 'nearest' })`, which does honour the padding. Nothing moves when the element is clear
 * (Chromium already put it there), at lg and up, for the bars themselves, inside a dialog (the page behind is inert),
 * and for an element taller than the room between the bars (it cannot fit; the page would jump).
 *
 * The bars are the elements with `data-obscures="top"` or `data-obscures="bottom"`.
 */
export function useFocusClearOfBars(): void {
  useEffect(() => {
    const narrow = window.matchMedia?.(NARROW);
    if (!narrow) return;
    let frame = 0;
    const onFocusIn = (event: FocusEvent) => {
      const el = event.target;
      if (!narrow.matches || !(el instanceof HTMLElement)) return;
      if (el.closest('[data-obscures], [role="dialog"]')) return;
      cancelAnimationFrame(frame);
      // (after the scroll that the browser does for the focus move)
      frame = requestAnimationFrame(() => {
        if (document.activeElement !== el) return;
        let top = 0;
        let bottom = window.innerHeight;
        for (const bar of document.querySelectorAll<HTMLElement>(
          '[data-obscures]'
        )) {
          const box = bar.getBoundingClientRect();
          if (box.height === 0) continue;
          if (bar.dataset.obscures === 'top') top = Math.max(top, box.bottom);
          else bottom = Math.min(bottom, box.top);
        }
        const r = el.getBoundingClientRect();
        if (r.height > bottom - top) return;
        if (r.top < top || r.bottom > bottom)
          el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      });
    };
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      cancelAnimationFrame(frame);
    };
  }, []);
}

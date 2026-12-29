'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';

/**
 * Keeping the keyboard focus while an action is out (WCAG 2.4.3, 3.3.1).
 *
 * A button that is `disabled` while its request is out drops the focus to the page: the next Tab starts from the top
 * and a screen reader hears nothing. These hooks keep the control focusable (`aria-disabled`, which does not stop a
 * click, so a second press is ignored in `run`) and, when the action is over, give the focus back if it was lost.
 */

/** The element a press came from: the element itself, or an event that has one (`currentTarget`) */
export type PressSource =
  Element | { currentTarget: EventTarget | null } | null | undefined;

function toElement(source: PressSource): HTMLElement | null {
  const el =
    source && 'currentTarget' in source ? source.currentTarget : source;
  // (the currentTarget of a submit is the form, which cannot hold the focus: the focused control is the one pressed)
  if (el instanceof HTMLElement && !(el instanceof HTMLFormElement)) return el;
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body
    ? active
    : null;
}

/**
 * True when nothing holds the focus: it is on the page itself, or on a control that went away or was disabled (some
 * browsers keep a disabled control as the active element although no key reaches it). The only case in which it is
 * given back.
 */
function focusIsLost(): boolean {
  const active = document.activeElement;
  return (
    !active ||
    active === document.body ||
    !active.isConnected ||
    active.matches(':disabled')
  );
}

/** Last resort when neither the control nor its fallback is there: the page heading */
const pageHeading = () => document.querySelector<HTMLElement>('main h1, h1');

/** Focus an element that is not a control (a heading, a status text): it takes `tabindex="-1"` first */
function focusTarget(el: HTMLElement): void {
  if (!el.hasAttribute('tabindex') && el.tabIndex < 0)
    el.setAttribute('tabindex', '-1');
  el.focus();
}

/**
 * Give the focus back to `target`, or to `fallback` when `target` is gone (it was replaced by the result: say a row that
 * was acknowledged, or is disabled now), or to the page heading when that is gone too. Nothing moves when the focus is
 * somewhere else already (the person went on).
 */
export function restoreFocus(
  target: HTMLElement | null,
  fallback?: HTMLElement | null
): void {
  if (!focusIsLost()) return;
  if (target?.isConnected && !target.matches(':disabled')) {
    target.focus();
    // (a control that cannot take the focus after all, say a hidden one: the fallback is next)
    if (document.activeElement === target) return;
  }
  const next = fallback?.isConnected ? fallback : pageHeading();
  if (next) focusTarget(next);
}

/** How long after an action the focus is watched: a list that reloads after the answer takes a moment */
const WATCH_MS = 5000;
/**
 * While a loading state is on the page (`aria-busy="true"`, the skeletons and spinners) the watch goes on past
 * WATCH_MS, up to this cap: a retried load that takes longer builds the heading again only when the data comes, and the
 * focus would stay on the page (WCAG 2.4.3)
 */
const WATCH_LOADING_MAX_MS = 30000;
const LOADING_POLL_MS = 500;
const isLoading = () => document.querySelector('[aria-busy="true"]') !== null;

/**
 * Watch for the focus being lost after an action (the pressed control is removed or disabled by a re-render that comes
 * later than the action itself: a list that reloads after the answer) and give it back then. It goes on after it has given
 * the focus back (the control it gave it to may go too). Stops when the person moves on by themselves (a focus change,
 * a click, a key), or after WATCH_MS (longer while the page shows a loading state, up to WATCH_LOADING_MAX_MS). Returns the
 * stop function.
 */
export function watchFocusLoss(
  target: HTMLElement | null,
  getFallback: () => HTMLElement | null | undefined
): () => void {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let first: ReturnType<typeof setTimeout> | undefined;
  // (the focus that this watch gives back is not "the person went on": it must not end the watch, as the control that was
  // given it may be removed by a reload that is still to come)
  let giving = false;
  const observer = new MutationObserver(() => check());
  const onFocusIn = () => {
    if (!giving) stop();
  };
  const stop = () => {
    if (done) return;
    done = true;
    observer.disconnect();
    document.removeEventListener('focusin', onFocusIn);
    document.removeEventListener('pointerdown', stop, true);
    document.removeEventListener('keydown', stop, true);
    clearTimeout(timer);
    clearTimeout(first);
  };
  function check() {
    if (done || !focusIsLost()) return;
    giving = true;
    try {
      restoreFocus(target, getFallback());
    } finally {
      giving = false;
    }
  }
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled'],
  });
  // The person went on by themselves: a focus change, a click on the page (the focus may drop to the page by that), a key
  document.addEventListener('focusin', onFocusIn);
  document.addEventListener('pointerdown', stop, true);
  document.addEventListener('keydown', stop, true);
  // (counted in polls, not by the clock, so a clock that is set back cannot stretch it)
  let polls = Math.ceil((WATCH_LOADING_MAX_MS - WATCH_MS) / LOADING_POLL_MS);
  const expire = () => {
    if (isLoading() && polls > 0) {
      polls -= 1;
      timer = setTimeout(expire, LOADING_POLL_MS);
      return;
    }
    stop();
  };
  timer = setTimeout(expire, WATCH_MS);
  first = setTimeout(check, 0);
  return stop;
}

const ARRIVAL_MS = 6000;
let headingFocusAt = 0;
/** Call before navigating away after a success: the next page's heading (`useArrivalFocus`) takes the focus */
export function requestHeadingFocus(): void {
  headingFocusAt = Date.now();
}
/**
 * A callback ref for the main heading of a page that people arrive at after a success (a project was created or
 * deleted): the heading takes the focus when it mounts right after `requestHeadingFocus()`, so it does not stay on
 * the page that is gone (every heading that mounts within a few seconds takes it, so the real one follows the
 * loading one) (WCAG 2.4.3).
 */
export function arrivalFocusRef(el: HTMLElement | null): void {
  // (not used up by the first heading: a page that loads shows a loading heading first, then the real one)
  if (!el || Date.now() - headingFocusAt > ARRIVAL_MS) return;
  focusTarget(el);
}

let arrivalNotice: { text: string; at: number } | null = null;
/**
 * Call before navigating away after a success that removes the page (a project was deleted): the page it leads to says
 * `text` in its status (`takeArrivalNotice`), so the result is not lost with the page that is gone (WCAG 4.1.3).
 */
export function requestArrivalNotice(text: string): void {
  arrivalNotice = { text, at: Date.now() };
}
/** The text left by `requestArrivalNotice` within the last few seconds, once ('' when there is none) */
export function takeArrivalNotice(): string {
  const notice = arrivalNotice;
  arrivalNotice = null;
  return notice && Date.now() - notice.at <= ARRIVAL_MS ? notice.text : '';
}

/**
 * For a dialog that does not close while `keepOpen` (an answer is out, or it holds the only copy of a secret). Spread on
 * the `Dialog`. Headless UI blurs the focused element on Escape before it asks the dialog to close, so a dialog that
 * stays open would leave the focus on the page (WCAG 2.4.3). Escape is marked as handled here while `keepOpen`, and
 * Headless UI then leaves it alone (it skips a key press whose default was prevented); the focus stays where it was.
 */
export function keepFocusOnEscape(keepOpen: boolean): {
  onKeyDown: (event: { key: string; preventDefault: () => void }) => void;
} {
  return {
    onKeyDown: event => {
      if (keepOpen && event.key === 'Escape') event.preventDefault();
    },
  };
}

export type BusyAction = {
  busy: boolean;
  /**
   * Run `fn` once at a time: a call while another is out is ignored (and returns undefined). The press is recorded
   * (pass the click event, or nothing to take the focused element) so the focus can come back to it. `fn` may throw;
   * the busy state is cleared and the error goes on to the caller.
   */
  run: <T>(
    fn: () => Promise<T>,
    source?: PressSource,
    /** Where the focus goes for this press when the control is gone afterwards (overrides `fallbackRef`) */
    fallback?: () => HTMLElement | null
  ) => Promise<T | undefined>;
  /** Spread on the control: `aria-disabled` while busy (the control stays focusable). Style it with `aria-disabled:` */
  buttonProps: { 'aria-disabled': true | undefined };
};

/**
 * @param fallbackRef where the focus goes when the pressed control is gone after the action (a status text or a
 *   heading with `tabIndex={-1}`)
 */
export function useBusyAction(options?: {
  fallbackRef?: RefObject<HTMLElement | null>;
}): BusyAction {
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const pressed = useRef<HTMLElement | null>(null);
  const pending = useRef(false);
  const fallbackFn = useRef<(() => HTMLElement | null) | undefined>(undefined);
  const fallbackRef = options?.fallbackRef;

  const run = useCallback(
    async <T>(
      fn: () => Promise<T>,
      source?: PressSource,
      fallback?: () => HTMLElement | null
    ): Promise<T | undefined> => {
      if (inFlight.current) return undefined;
      inFlight.current = true;
      pressed.current = toElement(source);
      fallbackFn.current = fallback;
      setBusy(true);
      try {
        return await fn();
      } finally {
        inFlight.current = false;
        pending.current = true;
        setBusy(false);
      }
    },
    []
  );

  // After the render that follows the end of the action: give the focus back now if it is lost, and keep watching for a
  // while (the pressed control may be removed by a reload that comes later)
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (busy || !pending.current) return;
    pending.current = false;
    stop.current?.();
    stop.current = watchFocusLoss(
      pressed.current,
      () => fallbackFn.current?.() ?? fallbackRef?.current
    );
  }, [busy, fallbackRef]);
  useEffect(() => () => stop.current?.(), []);

  return {
    busy,
    run,
    buttonProps: { 'aria-disabled': busy ? true : undefined },
  };
}

/**
 * For a control whose busy state comes from elsewhere (a select, which stays `disabled` because `aria-disabled` would
 * not stop the browser from changing it; a "load more" button whose request a hook runs): when `busy` ends, put the
 * focus back on the control if it had the focus when `busy` began and nothing holds the focus now. When the control is
 * gone by then (the last page was loaded and the button went), the focus goes to `fallbackRef`.
 *
 * `scopeRef` is for a form that is sent from a field too (Enter): the focus counts when it is on the control or anywhere
 * inside the scope, and it is the focused element that is given back (or the fallback, when it is gone). While busy, the
 * element that has the focus is taken again at each render, so the last one pressed is the one that gets it back when
 * two requests overlap.
 */
export function useRestoreFocus(
  busy: boolean,
  ref: RefObject<HTMLElement | null>,
  fallbackRef?: RefObject<HTMLElement | null>,
  scopeRef?: RefObject<HTMLElement | null>
): void {
  const held = useRef<HTMLElement | null>(null);
  const wasBusy = useRef(false);
  const stop = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!busy) return;
    const active = document.activeElement;
    if (ref.current && active === ref.current) held.current = ref.current;
    else if (
      scopeRef?.current &&
      active instanceof HTMLElement &&
      scopeRef.current.contains(active)
    )
      held.current = active;
    else if (!wasBusy.current) held.current = null;
  });
  useEffect(() => {
    if (busy) {
      wasBusy.current = true;
      return;
    }
    if (!wasBusy.current) return;
    wasBusy.current = false;
    const target = held.current;
    if (!target) return;
    held.current = null;
    stop.current?.();
    stop.current = watchFocusLoss(target, () => fallbackRef?.current);
  }, [busy, fallbackRef]);
  useEffect(() => () => stop.current?.(), []);
}

/**
 * For a result that the focus tells when it lands on the result's element (a notice that replaced the form): the live
 * region is used only when the focus did not end up there (the person moved it elsewhere during the request and it is
 * still on a control that stays), so the result is told once, never twice. Returns the text for the live region
 * ('' while the focus told it or nothing is to be said). Decided a moment after `message` appears: the focus is given
 * back just after the render.
 */
export function useAnnounceUnlessFocused(
  message: string,
  ref: RefObject<HTMLElement | null>
): string {
  const [said, setSaid] = useState({ message: '', text: '' });
  // The judgement belongs to one appearance of the message: when it goes away, the judgement goes too (the same text
  // may come again, and must be judged again)
  if (!message && said.message) setSaid({ message: '', text: '' });
  useEffect(() => {
    if (!message) return;
    const id = setTimeout(() => {
      const el = ref.current;
      setSaid({
        message,
        text: el && el.contains(document.activeElement) ? '' : message,
      });
    }, 400);
    return () => clearTimeout(id);
  }, [message, ref]);
  return message && said.message === message ? said.text : '';
}

/**
 * For a question (a dialog) that closes after its answer: the dialog gives the focus back to the control that opened it,
 * and that control may go with the answer (a row that was removed, a screen that was read again). A moment after the
 * dialog is closed (when its own hand-back is done) the focus is watched for a while; if it is lost it goes to the
 * fallback, else to the page heading. Nothing moves when the person has taken the focus somewhere else.
 */
export function useWatchAfterClose(
  open: boolean,
  getFallback: () => HTMLElement | null | undefined,
  delayMs = 100
): void {
  const wasOpen = useRef(open);
  const stop = useRef<(() => void) | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(getFallback);
  useEffect(() => {
    latest.current = getFallback;
  });
  useEffect(() => {
    if (wasOpen.current && !open) {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        stop.current?.();
        stop.current = watchFocusLoss(null, () => latest.current());
      }, delayMs);
    }
    wasOpen.current = open;
  }, [open, delayMs]);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      stop.current?.();
    },
    []
  );
}

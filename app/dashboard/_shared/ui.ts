/**
 * Class strings shared by the dashboard screens (the design tokens of app/globals.css). A button that is busy gets
 * `aria-disabled` (useBusyAction), not `disabled`, so it keeps the focus: it looks the same and ignores hover.
 */
export const BTN =
  'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md border border-line-strong bg-panel px-3 text-sm font-medium text-fg hover:bg-raised disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 aria-disabled:hover:bg-panel';
export const BTN_PRIMARY =
  'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-on-primary hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 aria-disabled:hover:bg-primary';
export const BTN_DANGER =
  'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md bg-danger-solid px-3 text-sm font-medium text-danger-on hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 aria-disabled:hover:brightness-100';
/** A dangerous action that is not the main one on the screen: danger text on a danger border, no fill */
export const BTN_DANGER_OUTLINE =
  'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md border border-danger bg-panel px-3 text-sm font-medium text-danger hover:bg-danger-subtle disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 aria-disabled:hover:bg-panel';
export const INPUT =
  'block min-h-9 w-full min-w-0 rounded-md border border-line-strong bg-panel px-2.5 text-sm text-fg placeholder:text-fg-muted aria-[invalid=true]:border-danger';
/** `INPUT` without `w-full`: a select that is as wide as its content (a `w-auto` added to `INPUT` loses to `w-full`) */
export const SELECT_INLINE =
  'block min-h-9 min-w-0 rounded-md border border-line-strong bg-panel px-2.5 text-sm text-fg aria-[invalid=true]:border-danger';
export const LABEL = 'block text-sm font-medium text-fg';
export const HINT = 'mt-1 text-sm text-fg-muted';
export const FIELD_ERROR = 'mt-1 text-sm text-danger';
/** A block bounded by hairline rules above and below (no box, no fill) */
export const PANEL = 'border-y border-line';
/** A table: the head is small muted text on a rule, rows are separated by rules */
export const TH = 'px-3 py-2 text-left text-xs font-medium text-fg-muted';
export const TD = 'px-3 py-2 align-top text-sm';
/**
 * A box that scrolls sideways. `relative` is required: without it an sr-only (absolute) element inside escapes the clip
 * and the whole page scrolls at 320px (WCAG 1.4.10). Do not write overflow-x-auto anywhere else (a test checks).
 */
export const SCROLL_X = 'relative overflow-x-auto';

/**
 * A link that passes a long list (its target is the part after it, with `tabIndex={-1}`). Hidden until it has the
 * keyboard focus, like the "skip to content" link; then it is a plain link in the flow, at least 24 px high (2.5.8).
 */
export const SKIP_LINK =
  'sr-only focus:not-sr-only focus:inline-flex focus:min-h-6 focus:items-center focus:rounded focus:text-sm focus:text-link focus:underline focus:underline-offset-2';

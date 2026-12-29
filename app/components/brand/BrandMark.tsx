/**
 * The Ceviora mark: three concentric rings, the inner two open on the right. The geometry is the same as
 * public/brand/ceviora-mark.svg. It draws with currentColor, so the text color decides the ink (text-fg
 * switches with the theme). It is decoration next to the wordmark, so it is hidden from assistive technology.
 */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 409 409"
      fill="none"
      stroke="currentColor"
      strokeWidth={32}
      aria-hidden="true"
      focusable="false"
      className={className ?? 'size-7'}
    >
      <circle cx="204.5" cy="204.5" r="188.5" />
      <path d="M311.89 142.5A124 124 0 1 0 311.89 266.5" />
      <path d="M255.6 175A59 59 0 1 0 255.6 234" />
    </svg>
  );
}

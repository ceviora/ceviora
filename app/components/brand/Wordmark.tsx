/**
 * "CEVIORA" in Inter Bold capitals, as in the logo. The capitals are drawn text; screen readers get the name
 * in normal case ("Ceviora") so they do not spell it out.
 */
export function Wordmark({
  className,
  textClassName = '',
}: {
  className?: string;
  /** Extra classes for the drawn capitals only (e.g. `hidden sm:inline`); the screen reader name always stays. */
  textClassName?: string;
}) {
  return (
    <span className={className ?? 'text-[15px]'}>
      <span
        aria-hidden="true"
        className={`font-bold tracking-[0.02em] ${textClassName}`.trim()}
      >
        CEVIORA
      </span>
      <span className="sr-only">Ceviora</span>
    </span>
  );
}

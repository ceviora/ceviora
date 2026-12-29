import { BrandMark } from './BrandMark';
import { Wordmark } from './Wordmark';

const SIZES = {
  sm: { mark: 'size-6', word: 'text-[15px]', gap: 'gap-2' },
  md: { mark: 'size-9', word: 'text-2xl', gap: 'gap-3' },
  lg: { mark: 'size-14', word: 'text-4xl sm:text-5xl', gap: 'gap-4' },
} as const;

/** Mark + wordmark in the text color of the parent (ink on paper, paper on ink). */
export function BrandLockup({
  size = 'sm',
  className = '',
  markOnlyBelowSm = false,
}: {
  size?: keyof typeof SIZES;
  className?: string;
  /** Narrow screens show the mark alone (the name is still read out). */
  markOnlyBelowSm?: boolean;
}) {
  const s = SIZES[size];
  return (
    <span
      className={`inline-flex items-center text-fg ${s.gap} ${className}`.trim()}
    >
      <BrandMark className={`${s.mark} shrink-0`} />
      <Wordmark
        className={s.word}
        textClassName={markOnlyBelowSm ? 'hidden sm:inline' : ''}
      />
    </span>
  );
}

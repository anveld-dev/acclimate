// The Acclimate mark: a surveyor's bench mark, an upward arrow under the level line that records
// a measured height.
export function AcclimateMark({
  className,
  levelClassName,
  'aria-hidden': ariaHidden = true,
}: {
  className?: string;
  levelClassName?: string;
  'aria-hidden'?: boolean | 'true' | 'false';
}) {
  return (
    <svg
      viewBox="0 0 40 40"
      aria-hidden={ariaHidden}
      className={className ? `acclimate-mark ${className}` : 'acclimate-mark'}
    >
      <path
        d="M7.5 7.5H32.5"
        className={
          levelClassName ? `acclimate-mark-level ${levelClassName}` : 'acclimate-mark-level'
        }
        stroke="var(--signal, #f25733)"
        strokeWidth="5"
        strokeLinecap="round"
      />
      <path
        d="M7.5 32.5L20 15L32.5 32.5M20 15V32.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

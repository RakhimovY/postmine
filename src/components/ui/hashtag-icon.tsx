/**
 * Hugeicons HashtagIcon, Stroke Rounded, MIT (@hugeicons/core-free-icons 4.3.5): paths inlined, no package dependency.
 * Each caller sets its size and colour (stroke is currentColor); strokeWidth defaults to the shipped 1.5.
 */
export function HashtagIcon({ size = 18, strokeWidth = 1.5, className }: { size?: number; strokeWidth?: number; className?: string }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <path d="M14 21L18 3" />
    <path d="M6 21L10 3" />
    <path d="M5 8H21" />
    <path d="M3 16H19" />
  </svg>;
}

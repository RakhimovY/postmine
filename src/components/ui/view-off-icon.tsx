/**
 * Hugeicons ViewOffIcon, Stroke Rounded, MIT (@hugeicons/core-free-icons 4.3.5): paths inlined, no package dependency.
 * Each caller sets its size and colour (stroke is currentColor); strokeWidth defaults to the shipped 1.5.
 */
export function ViewOffIcon({ size = 18, strokeWidth = 1.5, className }: { size?: number; strokeWidth?: number; className?: string }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <path d="M22 8C22 8 18 14 12 14C6 14 2 8 2 8" />
    <path d="M15 13.5L16.5 16" />
    <path d="M20 11L22 13" />
    <path d="M2 13L4 11" />
    <path d="M9 13.5L7.5 16" />
  </svg>;
}

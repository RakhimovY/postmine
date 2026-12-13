/**
 * Hugeicons ItalicIcon, Stroke Rounded, MIT (@hugeicons/core-free-icons 4.3.5): paths inlined, no package dependency.
 * Each caller sets its size and colour (stroke is currentColor); strokeWidth defaults to the shipped 1.5.
 */
export function ItalicIcon({ size = 18, strokeWidth = 1.5, className }: { size?: number; strokeWidth?: number; className?: string }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <path d="M10.6667 4H20" />
    <path d="M7.99872 20L15.9987 4" />
    <path d="M3.99872 20L13.3321 20" />
  </svg>;
}

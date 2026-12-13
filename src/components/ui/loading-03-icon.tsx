/**
 * Hugeicons Loading03Icon, Stroke Rounded, MIT (@hugeicons/core-free-icons 4.3.5): paths inlined, no package dependency.
 * Each caller sets its size and colour (stroke is currentColor); strokeWidth defaults to the shipped 1.5.
 */
export function Loading03Icon({ size = 18, strokeWidth = 1.5, className }: { size?: number; strokeWidth?: number; className?: string }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <path d="M12 3V6" />
    <path d="M12 18V21" />
    <path d="M21 12L18 12" />
    <path d="M6 12L3 12" />
    <path d="M18.3635 5.63672L16.2422 7.75804" />
    <path d="M7.75804 16.2422L5.63672 18.3635" />
    <path d="M18.3635 18.3635L16.2422 16.2422" />
    <path d="M7.75804 7.75804L5.63672 5.63672" />
  </svg>;
}

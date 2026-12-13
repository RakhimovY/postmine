/**
 * Repost glyph: two opposed arrows in the same 24px, 1.5-stroke, rounded style as ReplyIcon. Own geometry (no icon package).
 * Each caller sets its size and colour (stroke is currentColor).
 */
export function RepostIcon({ size = 18, className }: { size?: number; className?: string }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <path d="M17 3.5L20 6.5L17 9.5" />
    <path d="M4 11V9.5A3 3 0 0 1 7 6.5H20" />
    <path d="M7 20.5L4 17.5L7 14.5" />
    <path d="M20 13V14.5A3 3 0 0 1 17 17.5H4" />
  </svg>;
}

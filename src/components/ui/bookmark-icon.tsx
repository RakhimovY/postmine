/**
 * Bookmark glyph: a ribbon with a notched foot, same 24px, 1.5-stroke, rounded style as ReplyIcon. Own geometry (no icon package).
 * Each caller sets its size and colour (stroke is currentColor).
 */
export function BookmarkIcon({ size = 18, className }: { size?: number; className?: string }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    <path d="M6.5 3.5H17.5V20.5L12 16.5L6.5 20.5Z" />
  </svg>;
}

/** The credit rules glyphs (post, reply, ai, help, link, voice): one inline set, stroke is currentColor. */
export function RuleGlyph({ kind }: { kind: 'post' | 'reply' | 'ai' | 'help' | 'link' | 'voice' }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {kind === 'post' ? <><path d="M21 7v10c0 3-1.5 5-5 5H8c-3.5 0-5-2-5-5V7c0-3 1.5-5 5-5h8c3.5 0 5 2 5 5Z" /><path d="M14.5 4.5v2c0 1.1.9 2 2 2h2M8 13h4M8 17h8" /></> : null}
    {kind === 'reply' ? <><path d="M8.5 19H8c-4 0-6-1-6-6V8c0-4 2-6 6-6h8c4 0 6 2 6 6v5c0 4-2 6-6 6h-.5c-.31 0-.61.15-.8.4l-1.5 2c-.66.88-1.74.88-2.4 0l-1.5-2c-.16-.22-.53-.4-.8-.4Z" /><path d="M15.996 11h.01M11.995 11h.01M7.995 11h.008" strokeWidth="2" /></> : null}
    {kind === 'ai' ? <><ellipse cx="12" cy="7" rx="7" ry="5" /><path d="M5 7v5c0 3 3 5 7 5s7-2 7-5V7M5 12v5c0 3 3 5 7 5s7-2 7-5v-5" /></> : null}
    {kind === 'voice' ? <><rect x="9" y="2" width="6" height="13" rx="3" /><path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3" /></> : null}
    {kind === 'link' ? <path d="M14.99 17.5h1.51c3.02 0 5.5-2.47 5.5-5.5 0-3.02-2.47-5.5-5.5-5.5h-1.51M9 6.5H7.5A5.51 5.51 0 0 0 2 12c0 3.02 2.47 5.5 5.5 5.5H9M8 12h8" /> : null}
    {kind === 'help' ? <><path d="M17 18.43h-4l-4.45 2.96A.997.997 0 0 1 7 20.56v-2.13c-3 0-5-2-5-5v-6c0-3 2-5 5-5h10c3 0 5 2 5 5v6c0 3-2 5-5 5Z" /><path d="M12 11.36v-.21c0-.68.42-1.04.84-1.33.41-.28.82-.64.82-1.3 0-.92-.74-1.66-1.66-1.66-.92 0-1.66.74-1.66 1.66M11.995 13.75h.01" /></> : null}
  </svg>;
}

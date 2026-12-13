/**
 * Blog motion tokens (JS side). The CSS side mirrors them as --blog-motion-* in the blog token block of
 * src/app/globals.css. Every blog block imports these instead of hard-coding timings.
 */
export const MOTION = {
  /** Count-up numbers (Stats, Chart values, Table numeric cells). */
  countMs: 900,
  /** Count-ups and bars start when this share of the element is visible. */
  countThreshold: 0.25,
  /** Scramble label settle time, in ms. */
  scrambleMs: 600,
  /** Typing: milliseconds per character, and the most one line may take. */
  typeCharMs: 20,
  typeCapMs: 500,
  /** A margin note types in over the same span as its arrow draw: the most the whole note may take. */
  typeNoteCapMs: 900,
  /** Table cells type faster: milliseconds per character, the most one cell may take, and the gap between rows. */
  cellCharMs: 12,
  cellCapMs: 300,
  tableRowGapMs: 120,
  /** A typed line already in view on load starts this long after mount. */
  typeHeroStartMs: 600,
  /** Reveal trigger zone: the top 85% of the viewport. */
  revealRootMargin: '0px 0px -15% 0px',
  /** Key phrase highlights trigger at the middle of the viewport. */
  midRootMargin: '0px 0px -40% 0px',
  /** Stagger between list items, in ms. */
  staggerMs: 40,
  /** Stagger between words, in ms. */
  wordStaggerMs: 70,
} as const;

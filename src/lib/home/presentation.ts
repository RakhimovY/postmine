import type { HomeCardView, HomeSource } from './contract';

const SOURCE_PRIORITY: Record<HomeSource, number> = { mentions: 0, niche: 1, own: 2, lead: 3 };

/** Presentation only: new exposures lead their source group; wire positions, handling and card identities stay frozen. */
export function orderHomeCardsForPresentation(cards: readonly HomeCardView[]): HomeCardView[] {
  return cards.filter(card => card.status === 'active').sort((a, b) => {
    const source = SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source];
    if (source !== 0) return source;
    // Home's schema normalizes firstShownAt to fixed UTC ISO, so ordinal comparison needs no repeated date parsing.
    if (a.firstShownAt !== b.firstShownAt) return a.firstShownAt < b.firstShownAt ? 1 : -1;
    // A single exposure pass shares one timestamp; its immutable sequence resolves ties newest first.
    return b.position - a.position;
  });
}

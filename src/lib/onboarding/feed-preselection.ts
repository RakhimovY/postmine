import { FEED_PRESETS } from '@/lib/feeds/presets';
import type { ContextSections } from '@/lib/ai-context/types';

/** Initialization hints only; this adapter never creates or updates a Feed. */
export function feedPreselection(interests: ContextSections['interests']): string[] {
  if (interests.source === 'absent' || interests.state === 'unavailable' || interests.state === 'empty') return [];
  const selected: string[] = [];
  for (const niche of interests.niches) {
    if (FEED_PRESETS.some((preset) => preset.slug === niche) && !selected.includes(niche)) selected.push(niche);
    if (selected.length === 3) break;
  }
  return selected;
}

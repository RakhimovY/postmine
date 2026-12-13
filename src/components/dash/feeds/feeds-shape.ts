

export type FeedsShapeMode = 'chooser' | 'feeds';

export function feedsShapeMode(feedsCount: number | null): FeedsShapeMode | null {
  if (feedsCount === null) return null;
  return feedsCount > 0 ? 'feeds' : 'chooser';
}

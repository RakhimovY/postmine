

export const POST_LIBRARY_NICHES = [
  'artificial-intelligence',
  'build-in-public',
  'startups',
  'technology',
  'design',
  'software-development',
  'marketing',
  'science',
  'career',
] as const;

export type PostLibraryNiche = (typeof POST_LIBRARY_NICHES)[number];

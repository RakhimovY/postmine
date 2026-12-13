


export const EXCLUDE_TOPICS = ['crypto', 'politics', 'nsfw', 'selfpromo'] as const;
export type ExcludeTopic = (typeof EXCLUDE_TOPICS)[number];

export interface FeedPreset {
  slug: string;
  name: string;
  keywords: readonly string[];
  excludeTopics: readonly ExcludeTopic[];
  relevanceFloor: number;
}

const ALL: readonly ExcludeTopic[] = EXCLUDE_TOPICS;

export const FEED_PRESETS: readonly FeedPreset[] = [
  { slug: 'artificial-intelligence', name: 'Artificial Intelligence', keywords: ['AI', 'artificial intelligence', 'LLM', 'ChatGPT', 'machine learning'], excludeTopics: ALL, relevanceFloor: 0.30 },
  { slug: 'build-in-public', name: 'Build in Public', keywords: ['build in public', 'buildinpublic', 'indie hacker', 'solopreneur', 'MRR'], excludeTopics: ALL, relevanceFloor: 0.30 },
  { slug: 'startups', name: 'Startups', keywords: ['startup', 'founder', 'YC', 'fundraising', 'seed round'], excludeTopics: ALL, relevanceFloor: 0.30 },
  { slug: 'technology', name: 'Technology', keywords: ['technology', 'tech news', 'gadgets', 'open source', 'Apple'], excludeTopics: ALL, relevanceFloor: 0.20 },
  { slug: 'design', name: 'Design', keywords: ['design', 'UI design', 'UX', 'Figma', 'product design'], excludeTopics: ALL, relevanceFloor: 0.30 },
  { slug: 'software-development', name: 'Software Development', keywords: ['software development', 'programming', 'developer', 'coding', 'JavaScript'], excludeTopics: ALL, relevanceFloor: 0.30 },
  { slug: 'marketing', name: 'Marketing', keywords: ['marketing', 'SEO', 'growth marketing', 'content marketing', 'copywriting'], excludeTopics: ALL, relevanceFloor: 0.30 },
  { slug: 'science', name: 'Science', keywords: ['science', 'physics', 'biology', 'scientific research', 'astronomy'], excludeTopics: ALL, relevanceFloor: 0.20 },
  { slug: 'career', name: 'Career', keywords: ['career', 'job search', 'hiring', 'resume', 'remote work'], excludeTopics: ALL, relevanceFloor: 0.30 },
];

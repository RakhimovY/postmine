 

export type OpportunityLane = 'lead' | 'conversation';

export const OPPORTUNITY_SOURCES = ['x', 'reddit', 'hn', 'threads'] as const;
export type OpportunitySource = (typeof OPPORTUNITY_SOURCES)[number];

/** Provider thread metadata captured once and reused by Find, Chat, and demo projection. */
export interface OpportunityThread {
  externalId: string;
  author: string;
  authorUsername: string | null;
  url: string | null;
  snippet: string;
  ageHours: number;
  metrics: {
    like_count?: number;
    reply_count?: number;
    retweet_count?: number;
    quote_count?: number;
  };
  createdAt: string | null;
  lane?: OpportunityLane;
  subreddit?: string | null;
  unavailable?: boolean;
  commentContext?: { parentTitle: string; parentUrl: string | null } | null;
  reasons: string[];
   
  matchedKeyword?: string;
  projectLinkAllowed?: true;
  voiceProvenance?: import('@/lib/tone/provenance').GenerationToneProvenance;
}

/** One opportunity row from agents_feed, projected for live application callers. */
export interface AgentFeedItem {
  id: string;
  workspaceId: string;
  projectId: string;
  platform: OpportunitySource;
  type: 'opportunity';
  content: string;
  score: number | null;
  tier: string | null;
  status: 'current' | 'posted' | 'dismissed';
  engagedAt: string | null;
  locale: string | null;
  sourceExternalId: string | null;
  draftMissing?: boolean;
  sourceThread: OpportunityThread | null;
  source?: OpportunitySource | null;
  authorName: string | null;
  authorAvatarUrl: string | null;
  authorVerified: boolean | null;
  likeCount: number | null;
  replyCount: number | null;
  repostCount: number | null;
  viewCount: number | null;
  judgeReason?: string | null;
  createdAt: string;
}

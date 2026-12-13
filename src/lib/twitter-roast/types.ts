


import type { SourceTextEntity } from '@/lib/replies/display-text';

/** Verdict an assessed post receives. `context` = NEEDS CONTEXT, `error` = assessment failed (no stamp). */
export type RoastOutcome = 'pass' | 'mixed' | 'slop' | 'context' | 'error';



export type RoastWireVerdict = 'ai_slop' | 'not_ai_slop';

export type RoastMedia =
  | {
      kind: 'video';
      previewSrc: string | null;
      alt: string;
      

      duration?: string;
    }
  | { kind: 'image'; src: string; alt: string };

 
export type RoastQuotedPost = {
  id: string;
  text: string;
  authorHandle: string | null;
  authorName: string | null;
  /** The provider's own permalink for the quoted post; null when the row carried none. */
  url: string | null;
};

/** One post in the demo timeline. `permalink` is set ONLY for known real originals. */
export type RoastPost = {
  id: string;
  text: string;
  timeLabel: string;
  replies: number;
  reposts: number;
  likes: number;
  views: number;
  pinned?: boolean;
  /** The real media the run collected; absent when the post carries none (no placeholder). */
  media?: RoastMedia;
  /** Real x.com permalink for known donor originals; synthetic demo posts carry none. */
  permalink: string | null;
  

  urlEntities?: SourceTextEntity[] | null;
   
  quotedPost?: RoastQuotedPost | null;
  /** Fixture-assessed deterministic outcome for this post. */
  outcome: RoastOutcome;
};

export type RoastProfile = {
  name: string;
  handle: string;
  verified: boolean;
  bio: string;
  

  bioUrlEntities: SourceTextEntity[] | null;
  bioLink: string | null;
  /** Real x.com profile URL for the Open-profile control; null for demo personas (no fabricated external links). */
  profileUrl: string | null;
  metaLines: string[];
  following: number;
  followers: number;
  postsCount: string;
  avatarUrl: string;
  /** Cover image URL; null renders the same-height gradient block (geometry stays stable). */
  coverUrl: string | null;
};

/** Deterministic fixture sets selectable via the `?demo=` query parameter. */
export type FixtureKey = 'default' | 'empty' | 'mixed-context' | 'failing' | 'alt';

/** One fixture set: a sample profile, its posts, and an optional failure point. */
export type RoastFixture = {
  key: FixtureKey;
  profile: RoastProfile;
  posts: RoastPost[];
  /** failing fixture: the run degrades to partial after this many assessments. */
  failureAfter?: number;
};

export type RoastTally = { pass: number; mixed: number; slop: number; context: number; error: number };



export type RoastRefusal = 'daily_limit' | 'monthly_limit' | 'unavailable' | 'not_retryable' | 'retry_failed';



export type RoastRunFailure = { code: string; handle: string };

export type RoastMockEvent =
  | { type: 'profile_loaded'; profile: RoastProfile }
  | { type: 'posts_page_loaded'; posts: RoastPost[] }
  | { type: 'analysis_started' }
  | { type: 'post_assessed'; id: string; outcome: RoastOutcome }
  | { type: 'completed'; tally: RoastTally; score: number | null }
  | { type: 'partial'; tally: RoastTally; score: number | null; assessed: number; total: number }
  | {
      type: 'failed';
      tally: RoastTally;
      assessed: number;
      total: number;
      refusal?: RoastRefusal;
      failure?: RoastRunFailure;
    }
  | { type: 'cancelled' };

export type RoastRunHandle = {
  cancel(): void;
  /** True once this run has been cancelled (or asked to cancel). */
  readonly cancelled: boolean;
};

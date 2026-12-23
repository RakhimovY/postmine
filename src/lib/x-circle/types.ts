export type CircleErrorCode = 'bad_handle' | 'not_found' | 'private' | 'suspended' | 'empty' | 'no_one' | 'rate_limited' | 'unavailable' | 'aborted';

export class CircleError extends Error {
  constructor(public readonly code: CircleErrorCode, public readonly timedOut = false) {
    super(code);
    this.name = 'CircleError';
  }
}

export interface Person {
  handle: string;
  name: string;
  avatar: string;
  id?: string;
  /** Owner-only profile details, present when FxTwitter served the profile; the fallback leaves them undefined. */
  bio?: string;
  banner?: string;
  followers?: number;
  following?: number;
  location?: string;
  /** The account creation instant as the provider sent it. */
  joined?: string;
  verified?: boolean;
}

export interface Interaction {
  tweetId: string;
  other: Person;
  direction: 'out' | 'in';
  kind: 'reply' | 'quote' | 'mention' | 'repost';
  at: number;
}

export interface Member extends Person {
  score: number;
  counts: Record<Interaction['kind'], number>;
  fromYou: number;
  fromThem: number;
}

export interface CircleResult {
  owner: Person;
  members: Member[];
  postsRead: number;
  oldest: number | null;
  mentionsRead: 'full' | 'partial' | 'none';
  source: 'fxtwitter' | 'fallback';
  /** Epoch ms by which the final picture's avatars must be in (else initials); set on the FxTwitter path. */
  imagesBy?: number;
}

export interface FxPerson {
  screen_name: string;
  name?: string;
  avatar_url?: string;
  id?: string;
  protected?: boolean;
  description?: string;
  /** The bio as authored, with raw t.co links; `description` is its expanded form. */
  raw_description?: { text?: string } | null;
  banner_url?: string;
  followers?: number;
  following?: number;
  location?: string;
  joined?: string;
  verification?: { verified?: boolean } | null;
}

export interface FxTweet {
  id: string;
  created_timestamp: number;
  author: FxPerson;
  reposted_by?: FxPerson | null;
  replying_to?: { screen_name: string } | null;
  quote?: { author: FxPerson } | null;
  raw_text?: {
    display_text_range?: number[];
    facets?: { type: string; indices?: number[]; original?: string; screen_name?: string; name?: string; id?: string }[];
  };
}

export interface ApiPerson {
  id: string;
  userName: string;
  name: string | null;
  profilePicture: string | null;
}

export interface ApiTweet {
  id: string;
  createdAt: string;
  text: string;
  isReply: boolean;
  inReplyToUsername: string | null;
  inReplyToUserId: string | null;
  displayTextRange: number[] | null;
  author: ApiPerson;
  entities: { user_mentions: { id_str: string; screen_name: string; name: string | null; indices: number[] | null }[] };
  quoted_tweet: { author: ApiPerson } | null;
  retweeted_tweet: { author: ApiPerson } | null;
}

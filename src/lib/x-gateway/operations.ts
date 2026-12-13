import { TWITTERAPI_ENDPOINTS as endpoints } from '@/lib/services/twitterapi-replies';
import type { TwitterApiOperation, UsageEstimateBasis } from './types';
import { twitterApiCreditUsd } from '@/lib/spend/prices';

export type OfficialOperation = 'oauth_token' | 'oauth_revoke' | 'users_me'
  | 'tweet_create' | 'media_upload' | 'media_metadata' | 'tweet_delete';
export type TwitterApiReadOperation = TwitterApiOperation;
export type XOperation = TwitterApiReadOperation | OfficialOperation;
export interface OperationContract {
  provider: 'twitterapi' | 'official';
  endpoints: readonly string[];
  credits: number;
  basis: UsageEstimateBasis;
  ref: string;
  batchSize?: number;
  pageSize?: number;
  maxAttempts: 1 | 2;
}
const tweetRate = { provider: 'twitterapi', credits: 300, basis: 'pilot_observed', ref: '/tmp/twitterapi-replies-pilot/INTEGRATION.md:7', pageSize: 20, maxAttempts: 2 } as const;
const userRate = { provider: 'twitterapi', credits: 18, basis: 'documented', ref: 'https://docs.twitterapi.io/api-reference/endpoint/get_user_by_username', maxAttempts: 2 } as const;
const official = { provider: 'official', credits: 0, basis: 'unknown', ref: 'official keep operation: vendor credits not applicable', maxAttempts: 1 } as const;

/** No provider switch: public reads cannot fall back to official X. */
export const X_OPERATIONS: Record<XOperation, OperationContract> = {
  advanced_search: { ...tweetRate, endpoints: [endpoints.advancedSearch.path] },
  tweet_replies: { ...tweetRate, endpoints: [endpoints.tweetReplies.path] },
  tweets_by_ids: { ...tweetRate, endpoints: [endpoints.tweetsByIds.path], credits: 750, batchSize: 50 },
  users_by_ids: { ...userRate, endpoints: [endpoints.usersByIds.path], credits: 900, batchSize: 50 },
  user_info: { ...userRate, endpoints: [endpoints.userInfo.path] },
  user_search: { ...userRate, endpoints: [endpoints.userSearch.path], credits: 360, basis: 'unknown', pageSize: 20 },
  user_tweet_timeline: { ...tweetRate, endpoints: [endpoints.userTweetTimeline.path] },
  user_followers: { ...userRate, endpoints: [endpoints.userFollowers.path], credits: 398, pageSize: 200, ref: 'https://docs.twitterapi.io/api-reference/endpoint/get_user_followers' },
  user_followers_preview: { ...userRate, endpoints: [endpoints.userFollowers.path], credits: 60, pageSize: 20, ref: 'https://docs.twitterapi.io/api-reference/endpoint/get_user_followers' },
  user_mentions: { ...tweetRate, endpoints: [endpoints.userMentions.path] },
  user_followings: { ...userRate, endpoints: [endpoints.userFollowings.path], credits: 398, pageSize: 200, ref: 'https://docs.twitterapi.io/api-reference/endpoint/get_user_followings' },
  list_members: { ...userRate, endpoints: [endpoints.listMembers.path], credits: 510, pageSize: 20, ref: 'https://twitterapi.io/pricing (profiles 18 credits each + list call premium from 2026-10-01)' },
  oauth_token: { ...official, endpoints: ['/2/oauth2/token'] },
  oauth_revoke: { ...official, endpoints: ['/2/oauth2/revoke'] },
  users_me: { ...official, endpoints: ['/2/users/me'] },
  tweet_create: { ...official, endpoints: ['/2/tweets'] },
  media_upload: { ...official, endpoints: ['/2/media/upload/initialize', '/2/media/upload/:id/append', '/2/media/upload/:id/finalize', '/2/media/upload'] },
  media_metadata: { ...official, endpoints: ['/2/media/metadata'] },
  tweet_delete: { ...official, endpoints: ['/2/tweets/:id'] },
};

/** Documented vendor credit price, read from the single price table (spend/prices.ts). */
export const X_CREDIT_ESTIMATE_USD = twitterApiCreditUsd();
/** Fifteen credits per returned public tweet. */
export const X_TWEET_ESTIMATE_USD = 15 * X_CREDIT_ESTIMATE_USD;

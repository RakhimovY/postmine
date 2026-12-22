import { TWITTERAPI_CALL_CREDITS as CALL_CREDITS, TWITTERAPI_ENDPOINTS as endpoints } from '@/lib/services/twitterapi-replies';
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
const rate = { provider: 'twitterapi', credits: CALL_CREDITS, basis: 'documented', ref: 'https://tweetapi.com/pricing', maxAttempts: 2 } as const;
const official = { provider: 'official', credits: 0, basis: 'unknown', ref: 'official keep operation: vendor credits not applicable', maxAttempts: 1 } as const;

/** No provider switch: public reads cannot fall back to official X. */
export const X_OPERATIONS: Record<XOperation, OperationContract> = {
  advanced_search: { ...rate, endpoints: [endpoints.advancedSearch.path], pageSize: 20 },
  tweet_replies: { ...rate, endpoints: [endpoints.tweetReplies.path] },
  tweets_by_ids: { ...rate, endpoints: [endpoints.tweetsByIds.path], batchSize: 50 },
  users_by_ids: { ...rate, endpoints: [endpoints.usersByIds.path], batchSize: 50 },
  user_info: { ...rate, endpoints: [endpoints.userInfo.path] },
  user_search: { ...rate, endpoints: [endpoints.userSearch.path], pageSize: 20 },
  user_tweet_timeline: { ...rate, endpoints: [endpoints.userTweetTimeline.path, endpoints.userTweetTimeline.withRepliesPath], pageSize: 20 },
  user_followers: { ...rate, endpoints: [endpoints.userFollowers.path], pageSize: 200 },
  user_followers_preview: { ...rate, endpoints: [endpoints.userFollowers.path], pageSize: 20 },
  user_mentions: { ...rate, endpoints: [endpoints.userMentions.path], pageSize: 20 },
  user_followings: { ...rate, endpoints: [endpoints.userFollowings.path], pageSize: 200 },
  list_members: { ...rate, endpoints: [endpoints.listMembers.path] },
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

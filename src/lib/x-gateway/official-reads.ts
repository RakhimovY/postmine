import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { logWarn } from '@/lib/log';
import type { GatewayAdmin } from './ledger';
import type { OfficialReadTransport } from './reads';
import { buildXQuery, X_HANDLE, type XQueryInput } from './query';
import { toXTimestamp, type TwitterApiRawAuthor, type TwitterApiRawTweet, type TwitterApiUserProfile } from './types';

// Fixture-only adapter. Nothing here chooses a provider or knows how to send a request.
type PageOp = 'advanced_search' | 'user_tweet_timeline';
type CursorPrefix = `official:${PageOp}:${string}:`;
type OfficialCursor = `${CursorPrefix}${string}`;
const gaps = {
  user_followers: 'follows.read',
  user_followers_preview: 'follows.read',
  user_followings: 'follows.read',
  list_members: 'list.read',
  user_search: 'access_unproven',
  tweet_replies: 'deferred',
  user_mentions: 'deferred',
  archive: 'archive',
} as const;

export type OfficialReadInput =
  | { op: 'tweets_by_ids' | 'users_by_ids'; ids: readonly string[] }
  | { op: 'user_info'; username: string }
  | { op: 'user_tweet_timeline'; userId: string; includeReplies?: boolean; cursor?: OfficialCursor }
  | { op: 'advanced_search'; query: XQueryInput; queryType?: 'Latest' | 'Top'; cursor?: OfficialCursor }
  | { op: keyof typeof gaps };

type Params = Record<string, string>;
type ReadRequest = { path: `/2/${string}`; params: Params; maxPosts: number; maxUsers: number };
export type { OfficialReadTransport };
const requiredText = z.string().regex(/\S/);
const usd = z.number().positive();
const budget = z.object({
  attemptId: z.uuid().toLowerCase(),
  scope: z.object({ feature: requiredText, scopeId: requiredText, xAccountId: requiredText, userId: z.uuid(), workspaceId: z.uuid() }),
  capUsd: usd, postUsd: usd, userUsd: usd, priceRef: requiredText,
});
type ReadBudget = z.infer<typeof budget> & { admin: Pick<GatewayAdmin, 'rpc'> };
type Usage = { outcome: 'ok' | 'failed'; posts: number; users: number; actual_usd: number };
type Unsupported = { kind: 'unsupported'; gap: typeof gaps[keyof typeof gaps] | 'invalid_request' | 'query_too_long' | 'foreign_cursor' };
type Unavailable = { id: string; reason: 'not_found' | 'no_access' | 'unavailable' | 'not_returned' | 'missing_author' | 'missing_reference' };
type Profile = Omit<TwitterApiUserProfile, 'ok' | 'availability'> & { protected: boolean | null };
type Rows = { tweets: TwitterApiRawTweet[] } | { users: TwitterApiRawAuthor[] } | { profile: Profile | null };
export type OfficialReadResult =
  | ({ kind: 'ok' | 'partial' | 'empty'; nextCursor: OfficialCursor | null; unavailable: Unavailable[] } & Rows)
  | { kind: 'no_access'; status: number; unavailable: Unavailable[] }
  | { kind: 'credits'; status: 402 }
  | { kind: 'quota'; status: 429; resetAtSeconds: number | null }
  | { kind: 'http_error'; status: number | null }
  | { kind: 'invalid_response' }
  | { kind: 'pause'; reason: 'invalid_budget' | 'duplicate' | 'daily_usd_cap' | 'ledger_unavailable' }
  | Unsupported;

const userFields = 'id,username,name,description,profile_image_url,profile_banner_url,location,created_at,protected,verified,public_metrics';
const postParams = {
  'tweet.fields': 'id,text,note_tweet,author_id,created_at,conversation_id,in_reply_to_user_id,referenced_tweets,public_metrics,possibly_sensitive,entities',
  expansions: 'author_id',
  'user.fields': userFields,
};
const id = z.string().regex(/^[0-9]{1,19}$/);
const invalidRequest = { kind: 'unsupported', gap: 'invalid_request' } as const;

function requestFor(input: OfficialReadInput): ReadRequest | Unsupported {
  switch (input.op) {
    case 'tweets_by_ids':
    case 'users_by_ids': {
      const { ids } = input;
      if (!Array.isArray(ids) || !ids.length || ids.length > 50 || new Set(ids).size !== ids.length
        || !Array.from(ids).every(value => id.safeParse(value).success)) return invalidRequest;
      return input.op === 'tweets_by_ids'
        ? { path: '/2/tweets', params: { ids: ids.join(','), ...postParams }, maxPosts: ids.length, maxUsers: ids.length }
        : { path: '/2/users', params: { ids: ids.join(','), 'user.fields': userFields }, maxPosts: 0, maxUsers: ids.length };
    }
    case 'user_info':
      if (typeof input.username !== 'string' || !X_HANDLE.test(input.username)) return invalidRequest;
      return { path: `/2/users/by/username/${input.username}`, params: { 'user.fields': userFields }, maxPosts: 0, maxUsers: 1 };
    case 'user_tweet_timeline':
    case 'advanced_search':
      break;
    default:
      return Object.hasOwn(gaps, input.op) ? { kind: 'unsupported', gap: gaps[input.op] } : invalidRequest;
  }

  const pageSize = 20;
  const params: Params = { ...postParams, max_results: String(pageSize) };
  if (input.op === 'user_tweet_timeline') {
    if (!id.safeParse(input.userId).success || (input.includeReplies !== undefined && typeof input.includeReplies !== 'boolean')) return invalidRequest;
    if (!input.includeReplies) params.exclude = 'replies';
    return { path: `/2/users/${input.userId}/tweets`, params, maxPosts: pageSize, maxUsers: pageSize };
  }

  if (input.queryType !== undefined && input.queryType !== 'Top' && input.queryType !== 'Latest') return invalidRequest;
  const built = buildXQuery(input.query);
  if (!built.ok) return invalidRequest;
  const { since, until } = input.query;
  const now = Math.floor(Date.now() / 1000);
  const earliest = now - 7 * 86400;
  if ((since !== undefined && since < earliest) || (until !== undefined && until < earliest)) return { kind: 'unsupported', gap: 'archive' };
  if ((until ?? now) > now || (since !== undefined && since >= (until ?? now))) return invalidRequest;
  if (since !== undefined) params.start_time = toXTimestamp(since * 1000);
  if (until !== undefined) params.end_time = toXTimestamp(until * 1000);
  // Only generated operators contain colons. Preserve the builder's sanitized literals, groups and order.
  params.query = built.query.replace(/(?:^| )(?:since|until)_time:\d+/g, '').trim()
    .replaceAll('filter:replies', 'is:reply').replaceAll('filter:nativeretweets', 'is:retweet')
    .replaceAll('filter:quote', 'is:quote').replaceAll('min_faves:', 'min_likes:');
  if (!params.query.split(' ').some(term => term && !/^(?:-|is:|lang:)/.test(term))) return invalidRequest;
  if (Array.from(params.query).length > 512) return { kind: 'unsupported', gap: 'query_too_long' };
  params.sort_order = input.queryType === 'Top' ? 'relevancy' : 'recency';
  return { path: '/2/tweets/search/recent', params, maxPosts: pageSize, maxUsers: pageSize };
}

const metrics = z.record(z.string(), z.unknown()).nullish();
const user = z.object({
  id, username: z.string().regex(X_HANDLE), name: z.string().nullish(), description: z.string().nullish(),
  profile_image_url: z.string().nullish(), profile_banner_url: z.string().nullish(), location: z.string().nullish(),
  created_at: z.string().nullish(), protected: z.boolean().nullish(), verified: z.boolean().nullish(), public_metrics: metrics,
});
const post = z.object({
  id, text: z.string(), author_id: id.nullish(), created_at: z.string().nullish(), conversation_id: id.nullish(),
  in_reply_to_user_id: id.nullish(), public_metrics: metrics, possibly_sensitive: z.boolean().nullish(),
  note_tweet: z.object({ text: z.string() }).nullish(),
  referenced_tweets: z.array(z.object({ type: z.enum(['quoted', 'replied_to', 'retweeted']), id })).nullish(),
  entities: z.object({ urls: z.array(z.record(z.string(), z.unknown())).optional(),
    mentions: z.array(z.object({ id: id.optional(), username: z.string().optional() })).optional() }).nullish(),
});
// A resource can be countable even when its fields cannot be projected.
const resource = z.looseObject({});
const expansions = z.object({ users: z.array(user).optional(), tweets: z.array(post).optional() }).optional();
const envelope = z.strictObject({
  data: z.union([resource, z.array(resource)]).optional(),
  includes: z.strictObject({ users: z.array(resource).optional(), tweets: z.array(resource).optional() }).optional(),
  errors: z.array(z.object({ type: z.string().optional(), resource_id: z.string().optional(), value: z.string().optional() })).optional(),
  meta: z.object({ result_count: z.int().nonnegative().optional(), next_token: z.string().min(1).optional() }).optional(),
});

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function authorOf(row: z.infer<typeof user>) {
  return {
    id: row.id, userName: row.username, name: row.name ?? null, description: row.description ?? null,
    profilePicture: row.profile_image_url ?? null, coverPicture: row.profile_banner_url ?? null,
    location: row.location ?? null, createdAt: row.created_at ?? null,
    protected: row.protected ?? null, isVerified: row.verified ?? null,
    followers: count(row.public_metrics?.followers_count), following: count(row.public_metrics?.following_count),
    statusesCount: count(row.public_metrics?.tweet_count),
  };
}

function profileOf(row: z.infer<typeof user>): Profile {
  const author = authorOf(row);
  return {
    id: author.id, username: author.userName, name: author.name, bio: author.description,
    avatarUrl: author.profilePicture, coverUrl: author.coverPicture, location: author.location,
    joinedAt: author.createdAt, verified: author.isVerified, protected: author.protected,
    followers: author.followers, following: author.following, tweets: author.statusesCount,
  };
}

function mapPosts(rows: z.infer<typeof post>[], includes: z.infer<typeof expansions>, missing: Map<string, Unavailable['reason']>) {
  const authors = new Map(includes?.users?.map(row => [row.id, authorOf(row)]));
  const references = new Map(includes?.tweets?.map(row => [row.id, row]));
  function project(row: z.infer<typeof post>): TwitterApiRawTweet {
    const author = row.author_id ? authors.get(row.author_id) : null;
    const authorKey = row.author_id ?? row.id;
    if (!author && !missing.has(authorKey)) missing.set(authorKey, 'missing_author');
    const counts = row.public_metrics;
    return {
      id: row.id, text: row.note_tweet?.text ?? row.text, note_tweet: row.note_tweet,
      author: author ?? (row.author_id ? { id: row.author_id } : null),
      createdAt: row.created_at ?? null, conversationId: row.conversation_id ?? null,
      inReplyToUserId: row.in_reply_to_user_id ?? null, possiblySensitive: row.possibly_sensitive ?? null,
      entities: { urls: row.entities?.urls, user_mentions: row.entities?.mentions?.map(m => ({ id_str: m.id, screen_name: m.username })) },
      likeCount: count(counts?.like_count), replyCount: count(counts?.reply_count), retweetCount: count(counts?.retweet_count),
      quoteCount: count(counts?.quote_count), viewCount: count(counts?.impression_count), bookmarkCount: count(counts?.bookmark_count),
    };
  }
  return rows.map(row => {
    const tweet = project(row);
    for (const ref of row.referenced_tweets ?? []) {
      const expanded = references.get(ref.id);
      if (!expanded && !missing.has(ref.id)) missing.set(ref.id, 'missing_reference');
      const related = expanded ? project(expanded) : { id: ref.id };
      if (ref.type === 'quoted') tweet.quoted_tweet = related;
      if (ref.type === 'retweeted') tweet.retweeted_tweet = related;
      if (ref.type === 'replied_to') {
        tweet.replied_to_tweet = related;
        tweet.inReplyToId = ref.id;
        tweet.isReply = true;
      }
    }
    return tweet;
  });
}

function projectResponse(input: OfficialReadInput, status: number, items: z.infer<typeof resource>[],
  { errors, includes, meta }: z.infer<typeof envelope>, cursorPrefix: CursorPrefix | null): OfficialReadResult {
  const expanded = expansions.safeParse(includes);
  if (!expanded.success) return { kind: 'invalid_response' };
  const missing = new Map<string, Unavailable['reason']>();
  for (const error of errors ?? []) {
    const key = id.safeParse(error.resource_id ?? error.value);
    if (key.success) missing.set(key.data, error.type?.endsWith('/resource-not-found') ? 'not_found'
      : error.type?.endsWith('/not-authorized-for-resource') ? 'no_access' : 'unavailable');
  }
  const unavailable = () => Array.from(missing, ([id, reason]) => ({ id, reason }));
  const nextCursor = cursorPrefix && meta?.next_token ? `${cursorPrefix}${meta.next_token}` as const : null;
  const ids = 'ids' in input ? input.ids : undefined;
  if (!items.length && !ids?.every(key => missing.has(key))) {
    if (errors?.length) return { kind: 'no_access', status, unavailable: unavailable() };
    if (meta?.result_count !== 0) return { kind: 'invalid_response' };
  }
  let rows: Rows;
  if (input.op === 'user_info' || input.op === 'users_by_ids') {
    const users = z.array(user).safeParse(items);
    if (!users.success) return { kind: 'invalid_response' };
    rows = input.op === 'user_info' ? { profile: users.data.length ? profileOf(users.data[0]) : null } : { users: users.data.map(authorOf) };
  } else {
    const posts = z.array(post).safeParse(items);
    if (!posts.success) return { kind: 'invalid_response' };
    rows = { tweets: mapPosts(posts.data, expanded.data, missing) };
  }
  if (ids) {
    const returned = new Set(items.map(row => row.id));
    if (items.some(row => typeof row.id !== 'string' || !ids.includes(row.id))) return { kind: 'invalid_response' };
    for (const key of ids) if (!returned.has(key) && !missing.has(key)) missing.set(key, 'not_returned');
  }
  const kind = !items.length ? 'empty' : errors?.length || missing.size ? 'partial' : 'ok';
  return { kind, ...rows, nextCursor, unavailable: unavailable() };
}

// Add at a shared decimal scale so e.g. 0.1 + 0.2 fits a numeric cap of 0.3.
function resourceCost(postUsd: number, userUsd: number) {
  const rates = [postUsd, userUsd].map(rate => {
    const [coefficient, power] = rate.toExponential().split('e');
    const digits = coefficient.replace('.', '');
    return { digits, exponent: Number(power) + 1 - digits.length };
  });
  const scale = Math.min(rates[0].exponent, rates[1].exponent);
  const [postUnits, userUnits] = rates.map(({ digits, exponent }) => BigInt(digits + '0'.repeat(exponent - scale)));
  return (posts: number, users: number) => Number(`${BigInt(posts) * postUnits + BigInt(users) * userUnits}e${scale}`);
}

async function settle(admin: ReadBudget['admin'], attemptId: string, usage: Usage | null) {
  const args = { p_attempt_id: attemptId, p_usage: usage };
  for (let i = 0; i < 2; i++) {
    try {
      const { data, error } = await admin.rpc('x_official_read_settle', args);
      if (!error && data === (usage ? 'settled' : 'ambiguous')) return;
      if (error?.code !== '40P01') break;
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== '40P01') break;
    }
  }
  logWarn('x-gateway', 'official_read_settle_failed', { attemptId });
}

export async function officialRead(input: OfficialReadInput, transport: OfficialReadTransport, context: ReadBudget,
  beforeSend?: () => Promise<boolean>,
  controls?: { signal?: AbortSignal; deadlineAtMs?: number; now: () => number },
): Promise<OfficialReadResult | { kind: 'unavailable' }> {
  let request: ReadRequest | Unsupported;
  try { request = requestFor(input); }
  catch { return invalidRequest; }
  if ('kind' in request) return request;
  const policy = budget.safeParse(context);
  const invalidBudget = { kind: 'pause', reason: 'invalid_budget' } as const;
  if (!policy.success) return invalidBudget;
  const { admin } = context;
  const { attemptId, scope, capUsd, postUsd, userUsd, priceRef } = policy.data;
  const cost = resourceCost(postUsd, userUsd);
  const hold = cost(request.maxPosts, request.maxUsers);
  if (!Number.isFinite(hold) || hold <= 0) return invalidBudget;

  let cursorPrefix: CursorPrefix | null = null;
  if (input.op === 'advanced_search' || input.op === 'user_tweet_timeline') {
    // Detect mismatched internal pages using the normalized request before adding its opaque token.
    const { op, cursor } = input;
    const digest = createHash('sha256').update(JSON.stringify([
      'official', op, scope.workspaceId.toLowerCase(), scope.userId.toLowerCase(), scope.xAccountId, request.path, request.params,
    ])).digest('hex');
    cursorPrefix = `official:${op}:${digest}:`;
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || !cursor.startsWith(cursorPrefix) || cursor.length === cursorPrefix.length) {
        return { kind: 'unsupported', gap: 'foreign_cursor' };
      }
      request.params[op === 'advanced_search' ? 'next_token' : 'pagination_token'] = cursor.slice(cursorPrefix.length);
    }
  }

  const unavailable = { kind: 'pause', reason: 'ledger_unavailable' } as const;
  try {
    const { data, error } = await admin.rpc('x_official_read_reserve', {
      p_attempt_id: attemptId, p_op: input.op, p_feature: scope.feature, p_scope_id: scope.scopeId,
      p_x_account_id: scope.xAccountId, p_user_id: scope.userId, p_workspace_id: scope.workspaceId,
      p_price_ref: priceRef, p_hold_usd: hold, p_cap_usd: capUsd,
    });
    if (error) return unavailable;
    if (data?.kind === 'duplicate') return { kind: 'pause', reason: 'duplicate' };
    if (data?.kind === 'pause' && data.reason === 'daily_usd_cap') return { kind: 'pause', reason: 'daily_usd_cap' };
    if (data?.kind !== 'reserved' || data.id !== attemptId) return unavailable;
  } catch { return unavailable; }

  let usage: Usage | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let signal = controls?.signal;
    if (controls?.deadlineAtMs !== undefined) {
      const deadline = new AbortController();
      timer = setTimeout(() => deadline.abort(), Math.max(0, controls.deadlineAtMs - controls.now()));
      signal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    }
    let allowed = !beforeSend;
    if (beforeSend) {
      try { allowed = await beforeSend(); } catch { /* No transport call was made. */ }
    }
    // Cancellation can land between the async identity check and this continuation.
    if (!allowed || signal?.aborted || (controls?.deadlineAtMs !== undefined && controls.now() >= controls.deadlineAtMs)) {
      usage = { outcome: 'failed', posts: 0, users: 0, actual_usd: 0 };
      return { kind: 'unavailable' };
    }
    const response = await transport(request.path, request.params, signal);
    const { status } = response;
    if (status === 401 || status === 403) return { kind: 'no_access', status, unavailable: [] };
    if (status === 402) return { kind: 'credits', status };
    if (status === 429) {
      const reset = response.headers.get('x-rate-limit-reset');
      return { kind: 'quota', status, resetAtSeconds: reset && /^\d+$/.test(reset) ? count(Number(reset)) : null };
    }
    if (!response.ok) return { kind: 'http_error', status };
    if (status === 206) return { kind: 'invalid_response' };

    const parsed = envelope.safeParse(await response.json().catch(() => null));
    if (!parsed.success) return { kind: 'invalid_response' };
    const { data, includes, meta, errors } = parsed.data;
    if (data !== undefined && Array.isArray(data) === (input.op === 'user_info')) return { kind: 'invalid_response' };
    const items = data === undefined ? [] : Array.isArray(data) ? data : [data];
    if (meta?.result_count !== undefined && meta.result_count !== items.length) return { kind: 'invalid_response' };

    // Only a confirmed empty page proves zero. Error-only responses keep the full hold.
    if (items.length || (meta?.result_count === 0 && !errors?.length)) {
      const posts = (request.maxPosts ? items.length : 0) + (includes?.tweets?.length ?? 0);
      const users = (request.maxPosts ? 0 : items.length) + (includes?.users?.length ?? 0);
      const actual_usd = cost(posts, users);
      if (Number.isFinite(actual_usd)) usage = { outcome: 'failed', posts, users, actual_usd };
    }
    const result = projectResponse(input, status, items, parsed.data, cursorPrefix);
    if (usage && result.kind !== 'invalid_response') usage.outcome = 'ok';
    return result;
  } catch {
    return { kind: 'http_error', status: null };
  } finally {
    clearTimeout(timer);
    await settle(admin, attemptId, usage);
  }
}

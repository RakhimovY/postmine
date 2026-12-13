


import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import { EXCLUDE_TOPICS, type ExcludeTopic, type FeedPreset } from './presets';

export type FeedsAdmin = Pick<SupabaseClient, 'from'>;

export interface FeedScope {
  workspaceId: string;
  userId: string;
  xAccountId: string;
}

export const PEOPLE_SOURCES = ['followers', 'following', 'engaged', 'x_list'] as const;
export type PeopleSource = (typeof PEOPLE_SOURCES)[number];
export type FeedKind = 'topic' | 'people';

export interface Feed {
  id: string;
  name: string;
  kind: FeedKind;
  keywords: string[];
  presetSlug: string | null;
  peopleSource: PeopleSource | null;
  xListId: string | null;
  excludeTopics: ExcludeTopic[];
   
  productId: string | null;
  position: number;
  createdAt: string;
}

// ─── request contracts ───────────────────────────────────────────────────────

const MAX_KEYWORDS = 5;
const MAX_KEYWORD_LENGTH = 60;
const MAX_NAME_LENGTH = 40;
/** PATCH input domain: a JSON int32. The bigint column leaves appends unbounded in practice. */
const MAX_POSITION = 2_147_483_647;

/**
 * Whether `value` has at most `limit` Unicode code points, as SQL `char_length` counts (not UTF-16
 * code units). Walks code points in place and stops as soon as the limit is exceeded.
 */
function withinCodePoints(value: string, limit: number): boolean {
  let count = 0;
  for (let i = 0; i < value.length; i += value.codePointAt(i)! > 0xffff ? 2 : 1) {
    if (++count > limit) return false;
  }
  return true;
}

const nameSchema = z.string().trim().min(1).refine((name) => withinCodePoints(name, MAX_NAME_LENGTH));

/** Trimmed, empties dropped, deduplicated case-insensitively (first spelling wins), then 1..5 of 1..60 chars. */
export const keywordsSchema = z
  .array(z.string())
  .transform((raw) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of raw) {
      const keyword = entry.trim();
      const key = keyword.toLowerCase();
      if (keyword.length === 0 || seen.has(key)) continue;
      seen.add(key);
      out.push(keyword);
    }
    return out;
  })
  .pipe(z.array(z.string().refine((keyword) => withinCodePoints(keyword, MAX_KEYWORD_LENGTH))).min(1).max(MAX_KEYWORDS));

/** Any subset of the four filter topics, stored in canonical order. */
const excludeTopicsSchema = z
  .array(z.enum(EXCLUDE_TOPICS))
  .transform((list) => EXCLUDE_TOPICS.filter((topic) => list.includes(topic)));

export const createFeedBodySchema = z.union([
  z.object({ presetSlugs: z.array(z.string()).min(1).max(14) }).strict(),
  z.object({
    kind: z.literal('topic'),
    name: nameSchema,
    keywords: keywordsSchema,
    excludeTopics: excludeTopicsSchema.optional(),
    productId: z.string().uuid().optional(),
  }).strict(),
  z.object({
    kind: z.literal('people'),
    name: nameSchema,
    source: z.enum(PEOPLE_SOURCES),
    xListId: z.string().regex(/^\d{1,20}$/).optional(),
  }).strict().refine((body) => (body.source === 'x_list') === (body.xListId !== undefined)),
]);

export const updateFeedBodySchema = z.object({
  name: nameSchema.optional(),
  keywords: keywordsSchema.optional(),
  excludeTopics: excludeTopicsSchema.optional(),
  position: z.number().int().min(0).max(MAX_POSITION).optional(),
}).strict().refine((body) => Object.keys(body).length > 0);

export type FeedPatch = z.output<typeof updateFeedBodySchema>;

export type NewFeed =
  | { kind: 'topic'; name: string; keywords: string[]; excludeTopics: ExcludeTopic[]; productId?: string }
  | { kind: 'people'; name: string; peopleSource: PeopleSource; xListId: string | null };

// ─── persistence ─────────────────────────────────────────────────────────────

const COLUMNS = 'id,name,kind,keywords,preset_slug,people_source,x_list_id,exclude_topics,product_id,position,created_at';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface FeedRow {
  id: string;
  name: string;
  kind: FeedKind;
  keywords: string[];
  preset_slug: string | null;
  people_source: PeopleSource | null;
  x_list_id: string | null;
  exclude_topics: ExcludeTopic[];
  product_id: string | null;
  position: number;
  created_at: string;
}

function toFeed(row: FeedRow): Feed {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    keywords: row.keywords,
    presetSlug: row.preset_slug,
    peopleSource: row.people_source,
    xListId: row.x_list_id,
    excludeTopics: row.exclude_topics,
    productId: row.product_id,
    position: row.position,
    createdAt: row.created_at,
  };
}

function tenant(scope: FeedScope) {
  return { workspace_id: scope.workspaceId, user_id: scope.userId, x_account_id: scope.xAccountId };
}

export async function listFeeds(admin: FeedsAdmin, scope: FeedScope): Promise<Feed[]> {
  const { data, error } = await admin
    .from('feeds')
    .select(COLUMNS)
    .match(tenant(scope))
    .order('position', { ascending: true })
    .order('created_at', { ascending: true });
  if (error) throw new Error(`feeds list failed: ${error.message}`);
  return (data as FeedRow[]).map(toFeed);
}

export async function getFeed(admin: FeedsAdmin, scope: FeedScope, id: string): Promise<Feed | null> {
  if (!UUID_RE.test(id)) return null;
  const { data, error } = await admin
    .from('feeds')
    .select(COLUMNS)
    .match({ ...tenant(scope), id })
    .maybeSingle();
  if (error) throw new Error(`feeds get failed: ${error.message}`);
  return data ? toFeed(data as FeedRow) : null;
}

/** Position after the tenant's last feed: new feeds are appended (bigint, cannot overflow). */
async function nextPosition(admin: FeedsAdmin, scope: FeedScope): Promise<number> {
  const { data, error } = await admin
    .from('feeds')
    .select('position')
    .match(tenant(scope))
    .order('position', { ascending: false })
    .limit(1);
  if (error) throw new Error(`feeds position read failed: ${error.message}`);
  const last = (data as Array<{ position: number }>)[0];
  return last ? last.position + 1 : 0;
}

/**
 * One topic feed per preset, appended in the given (catalogue) order. Idempotent: a preset the
 * tenant already has is returned as-is, never duplicated - the partial unique index settles a
 * concurrent insert, after which the existing rows are read back.
 */
export async function createPresetFeeds(
  admin: FeedsAdmin,
  scope: FeedScope,
  presets: readonly FeedPreset[],
): Promise<Feed[]> {
  const existing = await listFeeds(admin, scope);
  const bySlug = new Map(existing.filter((feed) => feed.presetSlug).map((feed) => [feed.presetSlug!, feed]));
  const missing = presets.filter((preset) => !bySlug.has(preset.slug));
  if (missing.length > 0) {
    const last = existing.at(-1);
    const start = last ? last.position + 1 : 0;
    const { data, error } = await admin
      .from('feeds')
      .insert(missing.map((preset, index) => ({
        ...tenant(scope),
        name: preset.name,
        kind: 'topic',
        keywords: preset.keywords,
        preset_slug: preset.slug,
        exclude_topics: preset.excludeTopics,
        position: start + index,
      })))
      .select(COLUMNS);
    if (error?.code === '23505') return createPresetFeeds(admin, scope, presets);
    if (error) throw new Error(`feeds preset insert failed: ${error.message}`);
    for (const feed of (data as FeedRow[]).map(toFeed)) bySlug.set(feed.presetSlug!, feed);
  }
  return presets.map((preset) => bySlug.get(preset.slug)!);
}

export async function createFeed(admin: FeedsAdmin, scope: FeedScope, input: NewFeed): Promise<Feed> {
  const position = await nextPosition(admin, scope);
  const shape = input.kind === 'topic'
    ? { keywords: input.keywords, exclude_topics: input.excludeTopics, product_id: input.productId ?? null }
    : { keywords: [], people_source: input.peopleSource, x_list_id: input.xListId };
  const { data, error } = await admin
    .from('feeds')
    .insert({ ...tenant(scope), name: input.name, kind: input.kind, position, ...shape })
    .select(COLUMNS)
    .single();
  if (error) throw new Error(`feeds insert failed: ${error.message}`);
  return toFeed(data as FeedRow);
}

/** Scoped update of the mutable fields; null when the id is not this tenant's feed. */
export async function updateFeed(
  admin: FeedsAdmin,
  scope: FeedScope,
  id: string,
  patch: FeedPatch,
): Promise<Feed | null> {
  if (!UUID_RE.test(id)) return null;
  const { data, error } = await admin
    .from('feeds')
    .update({
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.keywords !== undefined && { keywords: patch.keywords }),
      ...(patch.excludeTopics !== undefined && { exclude_topics: patch.excludeTopics }),
      ...(patch.position !== undefined && { position: patch.position }),
      updated_at: new Date().toISOString(),
    })
    .match({ ...tenant(scope), id })
    .select(COLUMNS)
    .maybeSingle();
  if (error) throw new Error(`feeds update failed: ${error.message}`);
  return data ? toFeed(data as FeedRow) : null;
}

/** Scoped delete; false when the id is not this tenant's feed. */
export async function deleteFeed(admin: FeedsAdmin, scope: FeedScope, id: string): Promise<boolean> {
  if (!UUID_RE.test(id)) return false;
  const { data, error } = await admin
    .from('feeds')
    .delete()
    .match({ ...tenant(scope), id })
    .select('id');
  if (error) throw new Error(`feeds delete failed: ${error.message}`);
  return (data as Array<{ id: string }>).length > 0;
}

 
export async function feedRelevanceAnchor(admin: FeedsAdmin, feed: Feed): Promise<string | undefined> {
  if (feed.productId === null) return undefined;
  const { data, error } = await admin.from('products').select('description, problem').eq('id', feed.productId).maybeSingle();
  if (error) throw new Error(`products anchor failed: ${error.message}`);
  return [data?.description, data?.problem].filter(Boolean).join('\n') || undefined;
}
